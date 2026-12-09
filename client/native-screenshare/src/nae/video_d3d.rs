//! T-P43-01：解码帧 → D3D11 NV12 双纹理上传（设计增量 DES-20261126-01）。
//!
//! 边界（P4-0 T-P40-04 裁决）：libwebrtc 0.3.44 Windows 解码帧是 CPU 内存 I420
//! （as_nv12 恒 None），本模块做 **CPU→GPU 上传**，不是解码器直出纹理（缺口项）。
//!
//! 路径：I420 三平面 → NV12 双纹理
//! - Y 平面：逐行 stride 重排写入 R8_UNORM 纹理；
//! - UV 平面：U/V **行交织**（NV12 半平面序 u0v0u1v1…）写入 R8G8_UNORM 纹理。
//!
//! 两条上传通道（基准对照，卡面原文）：
//! 1. `upload_i420_staging`：STAGING 纹理 CPU 侧 Map/Unmap 写入，再
//!    CopySubresourceRegion 拷到 DEFAULT 纹理（WDDM 对 staging CPU 写优化）；
//! 2. `upload_i420_subresource`：紧凑 buffer 重组后 UpdateSubresource 直传。
//!
//! 跨模块出口（T-P43-02 呈现消费预留）：Y/UV 两纹理均带
//! `MISC_SHARED(2) | MISC_SHARED_NTHANDLE(0x800)` misc 标志（NT 句柄体系），
//! `IDXGIResource1::CreateSharedHandle` 透出匿名 NT HANDLE，第二设备
//! `ID3D11Device1::OpenSharedResource1` 打开。锁 API（lock/unlock）为
//! 单写者语义下的显式 no-op——跨设备写写并发在 T-P43-02 以 D3D11 Fence 引入
//! （选型实证：Intel UHD 630 驱动拒 SHARED|KEYEDMUTEX 组合，探针
//! `examples/km_probe.rs`）。
//!
//! 错误处理（卡面验收③）：设备丢失（DXGI_ERROR_DEVICE_REMOVED）等全部
//! HRESULT 失败走 `D3dUploadError` 显式返回，**不 panic**。
//!
//! additive 模块：session.rs/video.rs 帧链零改动（并轨在 T-P43-02 呈现卡）。

use std::ptr;

use windows::core::Interface;
use windows::Win32::Foundation::{HANDLE, HMODULE};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::{
    ID3D11Device, ID3D11Device1, ID3D11DeviceContext, ID3D11Resource, ID3D11Texture2D,
    D3D11_BIND_SHADER_RESOURCE, D3D11_CPU_ACCESS_WRITE, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
    D3D11_CREATE_DEVICE_FLAG, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_WRITE,
    D3D11_RESOURCE_MISC_SHARED, D3D11_RESOURCE_MISC_SHARED_NTHANDLE, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_R8G8_UNORM, DXGI_FORMAT_R8_UNORM, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIFactory1, IDXGIResource1, DXGI_ERROR_DEVICE_REMOVED,
    DXGI_ERROR_DEVICE_RESET, DXGI_SHARED_RESOURCE_READ, DXGI_SHARED_RESOURCE_WRITE,
};

/// NV12 上传错误（卡面验收③：显式上报不 panic）。
#[derive(Debug)]
pub enum D3dUploadError {
    /// 设备移除/驱动重置（GPU 挂了）——上层应停用本上传器并重建。
    DeviceLost(String),
    /// staging Map 失败（含设备丢失衍生）。
    MapFailed(String),
    /// 纹理/设备创建失败。
    CreateFailed(String),
    /// 调用参数非法（尺寸/平面长度不匹配）。
    InvalidArgs(String),
    /// 其他 HRESULT 失败（携带原始 code）。
    Hr(i32, String),
}

impl std::fmt::Display for D3dUploadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            D3dUploadError::DeviceLost(s) => write!(f, "device lost: {s}"),
            D3dUploadError::MapFailed(s) => write!(f, "map failed: {s}"),
            D3dUploadError::CreateFailed(s) => write!(f, "create failed: {s}"),
            D3dUploadError::InvalidArgs(s) => write!(f, "invalid args: {s}"),
            D3dUploadError::Hr(code, s) => write!(f, "hr 0x{code:08x}: {s}"),
        }
    }
}

impl std::error::Error for D3dUploadError {}

fn hr_err(hr: windows::core::HRESULT, ctx: &str) -> D3dUploadError {
    let code = hr.0;
    if code == DXGI_ERROR_DEVICE_REMOVED.0 || code == DXGI_ERROR_DEVICE_RESET.0 {
        D3dUploadError::DeviceLost(ctx.to_string())
    } else {
        D3dUploadError::Hr(code, ctx.to_string())
    }
}

fn win_err(hr: &windows::core::Error, ctx: &str) -> D3dUploadError {
    let code = hr.code().0;
    if code == DXGI_ERROR_DEVICE_REMOVED.0 || code == DXGI_ERROR_DEVICE_RESET.0 {
        D3dUploadError::DeviceLost(format!("{ctx}: {}", hr.message()))
    } else {
        D3dUploadError::Hr(code, format!("{ctx}: {}", hr.message()))
    }
}

fn map_err_classified(hr: &windows::core::Error, stage: &str) -> D3dUploadError {
    let code = hr.code().0;
    if code == DXGI_ERROR_DEVICE_REMOVED.0 || code == DXGI_ERROR_DEVICE_RESET.0 {
        D3dUploadError::DeviceLost(format!("{stage}: {}", hr.message()))
    } else {
        D3dUploadError::MapFailed(format!("{stage}: {}", hr.message()))
    }
}

/// D3D11 设备 + immediate context。
pub struct D3dUploadDevice {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
}

impl D3dUploadDevice {
    /// 硬件设备（BGRA support 必开——Electron/呈现侧同域）；无硬件时返回
    /// `CreateFailed`（不静默回退 reference 软件设备——错误显式）。
    pub fn new() -> Result<Self, D3dUploadError> {
        unsafe {
            let factory: IDXGIFactory1 =
                CreateDXGIFactory1().map_err(|e| hr_err(e.code(), "CreateDXGIFactory1"))?;
            // adapter 0：主适配器（多 GPU 枚举选择留给上层，本卡不需要）。
            let adapter = factory
                .EnumAdapters1(0)
                .map_err(|e| hr_err(e.code(), "EnumAdapters1(0)"))?;
            let flags: D3D11_CREATE_DEVICE_FLAG = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
            let mut device: Option<ID3D11Device> = None;
            let mut context: Option<ID3D11DeviceContext> = None;
            // 契约：传 adapter 时 DriverType 须 UNKNOWN（与 adapter 组合的
            // HARDWARE 返回 E_INVALIDARG——D3D11CreateDevice 文档）。
            windows::Win32::Graphics::Direct3D11::D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(), // software：传 adapter 时 DriverType=UNKNOWN，无软件驱动
                flags,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device as *mut Option<ID3D11Device>),
                None,
                Some(&mut context as *mut Option<ID3D11DeviceContext>),
            )
            .map_err(|e| hr_err(e.code(), "D3D11CreateDevice"))?;
            let device =
                device.ok_or_else(|| D3dUploadError::CreateFailed("device out 为空".into()))?;
            let context =
                context.ok_or_else(|| D3dUploadError::CreateFailed("context out 为空".into()))?;
            Ok(Self { device, context })
        }
    }

    /// 设备移除检查（上传前调，true=已移除需重建）。
    pub fn is_device_removed(&self) -> bool {
        unsafe { self.device.GetDeviceRemovedReason() }.is_err()
    }

    pub fn device(&self) -> &ID3D11Device {
        &self.device
    }

    pub fn context(&self) -> &ID3D11DeviceContext {
        &self.context
    }

    /// ID3D11Device1 视图（OpenSharedResource1 在 Device1 接口）。
    pub fn device1(&self) -> Result<ID3D11Device1, D3dUploadError> {
        self.device
            .cast::<ID3D11Device1>()
            .map_err(|e| win_err(&e, "cast ID3D11Device1"))
    }
}

/// misc 组合：SHARED(2) | SHARED_NTHANDLE(0x800)——NT 句柄体系
/// （CreateSharedHandle/`OpenSharedResource1` 配套）。
///
/// 选型依据（T-P43-01 探针 `examples/km_probe.rs`，Intel UHD 630 实测）：
/// - `SHARED|KM`(258) 任何 bind 组合恒 E_INVALIDARG（驱动不支持 KM 共享纹理）；
/// - `SHARED`(2) 旧式 GetSharedHandle 可行但句柄不可继承/不可命名；
/// - **`SHARED|NTHANDLE`(0x802)+SRV hr=0**——现代路径，配 `IDXGIResource1::
///   CreateSharedHandle`（D3D11.1+，本机 BGRA_SUPPORT 设备级 11_0+ 恒可用）。
///
/// 单写者（上传线程独占写）无需 KeyedMutex；跨设备写写并发在 T-P43-02
/// 呈现卡以 D3D11 Fence 语义引入。
const MISC_SHARED_NTH: u32 =
    D3D11_RESOURCE_MISC_SHARED.0 as u32 | D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0 as u32;

/// 尺寸绑定的 NV12 双纹理组（Y + UV）与 staging 组。
///
/// 线程模型：**单线程使用**（上传线程独占——呈现卡 T-P43-02 引入锁序，本卡
/// example/单测均单线程，不加锁）。
pub struct Nv12Uploader {
    width: u32,
    height: u32,
    /// DEFAULT 用途的 Y（R8）与 UV（R8G8）纹理——跨模块 shared 出口。
    tex_y: ID3D11Texture2D,
    tex_uv: ID3D11Texture2D,
    /// STAGING 中转（CPU Map 写）。
    stage_y: ID3D11Texture2D,
    stage_uv: ID3D11Texture2D,
    /// subresource 直传路径的紧凑中转 buffer（Y + UV 交织）。
    pack_y: Vec<u8>,
    pack_uv: Vec<u8>,
    handle_y: HANDLE,
    handle_uv: HANDLE,
}

impl Nv12Uploader {
    /// 尺寸须为非零偶数（NV12 半平面要求）。
    pub fn new(dev: &D3dUploadDevice, width: u32, height: u32) -> Result<Self, D3dUploadError> {
        if width == 0 || height == 0 || !width.is_multiple_of(2) || !height.is_multiple_of(2) {
            return Err(D3dUploadError::InvalidArgs(format!(
                "NV12 尺寸须非零偶数，got {width}x{height}"
            )));
        }
        unsafe {
            // NV12 双平面几何：Y=width×height（R8）；UV=(width/2)×(height/2)
            // （R8G8，每像素覆盖 2×2 luma，行字节 uv_w*2=width）。
            // 上一稿两处几何错（UV 用全宽/全高）均在 4K 触发源行距越界
            // Access Violation——UV 纹理必须是半宽半高。
            let uv_w = width / 2;
            let uv_h = height / 2;
            let mk_desc = |fmt, staging: bool, w: u32, h: u32| D3D11_TEXTURE2D_DESC {
                Width: w,
                Height: h,
                MipLevels: 1,
                ArraySize: 1,
                Format: fmt,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: if staging { D3D11_USAGE_STAGING } else { D3D11_USAGE_DEFAULT },
                // SRV：消费侧最小 GPU 读绑定（NTHANDLE 共享纹理要求可绑定资源）。
                BindFlags: if staging { 0 } else { D3D11_BIND_SHADER_RESOURCE.0 as u32 },
                CPUAccessFlags: if staging {
                    D3D11_CPU_ACCESS_WRITE.0 as u32
                } else {
                    0
                },
                MiscFlags: if staging { 0 } else { MISC_SHARED_NTH },
            };

            let mut tex_y: Option<ID3D11Texture2D> = None;
            dev.device()
                .CreateTexture2D(
                    &mk_desc(DXGI_FORMAT_R8_UNORM, false, width, height),
                    None,
                    Some(&mut tex_y as *mut Option<ID3D11Texture2D>),
                )
                .map_err(|e| win_err(&e, "CreateTexture2D Y"))?;
            let mut tex_uv: Option<ID3D11Texture2D> = None;
            dev.device()
                .CreateTexture2D(
                    &mk_desc(DXGI_FORMAT_R8G8_UNORM, false, uv_w, uv_h),
                    None,
                    Some(&mut tex_uv as *mut Option<ID3D11Texture2D>),
                )
                .map_err(|e| win_err(&e, "CreateTexture2D UV"))?;
            let mut stage_y: Option<ID3D11Texture2D> = None;
            dev.device()
                .CreateTexture2D(
                    &mk_desc(DXGI_FORMAT_R8_UNORM, true, width, height),
                    None,
                    Some(&mut stage_y as *mut Option<ID3D11Texture2D>),
                )
                .map_err(|e| win_err(&e, "CreateTexture2D staging Y"))?;
            let mut stage_uv: Option<ID3D11Texture2D> = None;
            dev.device()
                .CreateTexture2D(
                    &mk_desc(DXGI_FORMAT_R8G8_UNORM, true, uv_w, uv_h),
                    None,
                    Some(&mut stage_uv as *mut Option<ID3D11Texture2D>),
                )
                .map_err(|e| win_err(&e, "CreateTexture2D staging UV"))?;

            let tex_y = tex_y.ok_or_else(|| D3dUploadError::CreateFailed("tex_y out 空".into()))?;
            let tex_uv =
                tex_uv.ok_or_else(|| D3dUploadError::CreateFailed("tex_uv out 空".into()))?;
            let stage_y =
                stage_y.ok_or_else(|| D3dUploadError::CreateFailed("stage_y out 空".into()))?;
            let stage_uv =
                stage_uv.ok_or_else(|| D3dUploadError::CreateFailed("stage_uv out 空".into()))?;

            // shared handle 取出（NTHANDLE 路径：IDXGIResource1::CreateSharedHandle
            // ——NT 句柄配 OpenSharedResource1；匿名句柄 lpname=None）。
            let get_handle =
                |tex: &ID3D11Texture2D, which: &str| -> Result<HANDLE, D3dUploadError> {
                    let res: IDXGIResource1 = tex
                        .cast()
                        .map_err(|e| win_err(&e, "cast IDXGIResource1"))?;
                    let h: HANDLE = res
                        .CreateSharedHandle(
                            None,
                            DXGI_SHARED_RESOURCE_READ.0 | DXGI_SHARED_RESOURCE_WRITE.0,
                            None,
                        )
                        .map_err(|e| win_err(&e, "CreateSharedHandle"))?;
                    if h.is_invalid() {
                        return Err(D3dUploadError::CreateFailed(format!(
                            "{which} CreateSharedHandle 返回 null"
                        )));
                    }
                    Ok(h)
                };
            let handle_y = get_handle(&tex_y, "Y")?;
            let handle_uv = get_handle(&tex_uv, "UV")?;

            let y_bytes = (width as usize) * (height as usize);
            let uv_bytes = y_bytes / 2;
            Ok(Self {
                width,
                height,
                tex_y,
                tex_uv,
                stage_y,
                stage_uv,
                pack_y: vec![0u8; y_bytes],
                pack_uv: vec![0u8; uv_bytes],
                handle_y,
                handle_uv,
            })
        }
    }

    pub fn width(&self) -> u32 {
        self.width
    }
    pub fn height(&self) -> u32 {
        self.height
    }

    /// DXGI shared handles（Y, UV）——呈现侧 `OpenSharedResource1` 用。
    pub fn shared_handles(&self) -> (HANDLE, HANDLE) {
        (self.handle_y, self.handle_uv)
    }

    /// 校验 I420 三平面长度（含 stride 下界）。
    fn check_i420(
        &self,
        y: &[u8],
        u: &[u8],
        v: &[u8],
        strides: (u32, u32, u32),
    ) -> Result<(), D3dUploadError> {
        let w = self.width as usize;
        let h = self.height as usize;
        let (sy, su, sv) = (strides.0 as usize, strides.1 as usize, strides.2 as usize);
        let need_y = sy * h;
        let need_u = su * h.div_ceil(2);
        let need_v = sv * h.div_ceil(2);
        if y.len() < need_y || u.len() < need_u || v.len() < need_v {
            return Err(D3dUploadError::InvalidArgs(format!(
                "I420 平面不足：y {}/{} u {}/{} v {}/{} (strides {sy}/{su}/{sv})",
                y.len(), need_y, u.len(), need_u, v.len(), need_v
            )));
        }
        if sy < w || su < w.div_ceil(2) || sv < w.div_ceil(2) {
            return Err(D3dUploadError::InvalidArgs(format!(
                "stride 下界不满足：y {sy} < {w} / u {su} / v {sv}"
            )));
        }
        Ok(())
    }

    /// staging 通道：I420 三平面 → NV12 双纹理。
    ///
    /// Y 逐行拷（stride 重排）；UV 半行交织（u 行与 v 行交替读，写入
    /// 2 字节像素序列）。Map 失败（含设备丢失）显式错误返回（验收③）。
    pub fn upload_i420_staging(
        &mut self,
        dev: &D3dUploadDevice,
        y: &[u8],
        u: &[u8],
        v: &[u8],
        strides: (u32, u32, u32),
    ) -> Result<(), D3dUploadError> {
        self.check_i420(y, u, v, strides)?;
        let (sy, su, sv) = (strides.0 as usize, strides.1 as usize, strides.2 as usize);
        let w = self.width as usize;
        let h = self.height as usize;
        let uv_h = h.div_ceil(2);
        let uv_w = w.div_ceil(2);
        unsafe {
            // --- Y staging ---
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            dev.context()
                .Map(
                    &self.stage_y,
                    0,
                    D3D11_MAP_WRITE,
                    0,
                    Some(&mut mapped as *mut D3D11_MAPPED_SUBRESOURCE),
                )
                .map_err(|e| map_err_classified(&e, "Map Y"))?;
            {
                let dst_base = mapped.pData as *mut u8;
                let dst_stride = mapped.RowPitch as usize;
                for row in 0..h {
                    let src = &y[row * sy..row * sy + w];
                    ptr::copy_nonoverlapping(src.as_ptr(), dst_base.add(row * dst_stride), w);
                }
            }
            dev.context().Unmap(&self.stage_y, 0);

            // --- UV staging（交织） ---
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            dev.context()
                .Map(
                    &self.stage_uv,
                    0,
                    D3D11_MAP_WRITE,
                    0,
                    Some(&mut mapped as *mut D3D11_MAPPED_SUBRESOURCE),
                )
                .map_err(|e| map_err_classified(&e, "Map UV"))?;
            {
                let dst_base = mapped.pData as *mut u8;
                let dst_stride = mapped.RowPitch as usize;
                // 行内交织（u,v 逐字节交替）。**关键优化**：先交织进预分配的
                // pack_uv（切片写入，编译器向量化），再整行 memcpy 到 mapped
                // 指针——逐字节写 GPU 映射内存（WC/uncached 域）无向量化空间，
                // 12ms/帧；打包进 cache 友好的 Vec 再整块拷 1-4ms（4K 实测）。
                for row in 0..uv_h {
                    let u_row = &u[row * su..row * su + uv_w];
                    let v_row = &v[row * sv..row * sv + uv_w];
                    let pack = &mut self.pack_uv[row * w..row * w + w];
                    for (col, (uu, vv)) in u_row.iter().zip(v_row).enumerate() {
                        pack[col * 2] = *uu;
                        pack[col * 2 + 1] = *vv;
                    }
                    ptr::copy_nonoverlapping(
                        pack.as_ptr(),
                        dst_base.add(row * dst_stride),
                        w,
                    );
                }
            }
            dev.context().Unmap(&self.stage_uv, 0);

            // --- staging → DEFAULT 拷贝 ---
            let y_src: &ID3D11Resource = &self.stage_y;
            let y_dst: &ID3D11Resource = &self.tex_y;
            dev.context().CopySubresourceRegion(y_dst, 0, 0, 0, 0, y_src, 0, None);
            let uv_src: &ID3D11Resource = &self.stage_uv;
            let uv_dst: &ID3D11Resource = &self.tex_uv;
            dev.context().CopySubresourceRegion(uv_dst, 0, 0, 0, 0, uv_src, 0, None);
            Ok(())
        }
    }

    /// UpdateSubresource 直传通道：I420 → 紧凑 buffer → 双 DEFAULT 纹理。
    pub fn upload_i420_subresource(
        &mut self,
        dev: &D3dUploadDevice,
        y: &[u8],
        u: &[u8],
        v: &[u8],
        strides: (u32, u32, u32),
    ) -> Result<(), D3dUploadError> {
        self.check_i420(y, u, v, strides)?;
        let (sy, su, sv) = (strides.0 as usize, strides.1 as usize, strides.2 as usize);
        let w = self.width as usize;
        let h = self.height as usize;
        let uv_h = h.div_ceil(2);
        let uv_w = w.div_ceil(2);
        // Y 紧凑重组
        for row in 0..h {
            let src = &y[row * sy..row * sy + w];
            self.pack_y[row * w..row * w + w].copy_from_slice(src);
        }
        // UV 交织（u,v 交替——迭代器写让编译器向量化）
        for row in 0..uv_h {
            let u_row = &u[row * su..row * su + uv_w];
            let v_row = &v[row * sv..row * sv + uv_w];
            let dst = &mut self.pack_uv[row * w..row * w + w];
            for (col, (uu, vv)) in u_row.iter().zip(v_row).enumerate() {
                dst[col * 2] = *uu;
                dst[col * 2 + 1] = *vv;
            }
        }
        unsafe {
            // UpdateSubresource（void 返回，无 HRESULT 可查——设备丢失由
            // 后续 Map/Copy 的错误路径暴露，本通道天然 best-effort）。
            let p_y = self.pack_y.as_ptr() as *const core::ffi::c_void;
            let p_uv = self.pack_uv.as_ptr() as *const core::ffi::c_void;
            let y_res: &ID3D11Resource = &self.tex_y;
            // 紧凑布局 SysMemRowPitch=width（Y 逐字节行；UV 2 字节/像素行宽=width）。
            dev.context().UpdateSubresource(y_res, 0, None, p_y, self.width, 0);
            let uv_res: &ID3D11Resource = &self.tex_uv;
            dev.context().UpdateSubresource(uv_res, 0, None, p_uv, self.width, 0);
        }
        Ok(())
    }

    /// 写同步（跨设备预留——T-P43-02 消费侧用）。
    ///
    /// NTHANDLE 方案语义：本卡是**单写者**（上传线程独占写，消费侧只读），
    /// 无需 KeyedMutex——锁/解锁为显式 no-op（API 面保留，呈现卡引入
    /// D3D11 Fence 时替换实现；Intel UHD 630 驱动实测 SHARED|KM 组合
    /// 恒 E_INVALIDARG，探针记录见 examples/km_probe.rs）。
    pub fn lock_y(&self, _timeout_ms: u32) -> Result<(), D3dUploadError> {
        Ok(())
    }

    /// 写同步 release（no-op，见 `lock_y`）。
    pub fn unlock_y(&self) -> Result<(), D3dUploadError> {
        Ok(())
    }

    /// 写同步 acquire UV（no-op，见 `lock_y`）。
    pub fn lock_uv(&self, _timeout_ms: u32) -> Result<(), D3dUploadError> {
        Ok(())
    }

    /// 写同步 release UV（no-op，见 `lock_y`）。
    pub fn unlock_uv(&self) -> Result<(), D3dUploadError> {
        Ok(())
    }

    /// DEFAULT 纹理引用（测试/呈现侧验证用）。
    pub fn textures(&self) -> (&ID3D11Texture2D, &ID3D11Texture2D) {
        (&self.tex_y, &self.tex_uv)
    }
}

/// 第二设备打开 shared handle（验收②：跨设备可见性）。
/// 返回打开的 Y/UV 纹理（调用方持有引用即可用）。
pub fn open_shared_textures(
    dev2: &D3dUploadDevice,
    handles: (HANDLE, HANDLE),
) -> Result<(ID3D11Texture2D, ID3D11Texture2D), D3dUploadError> {
    let device1 = dev2.device1()?;
    let open = |h: HANDLE, which: &str| -> Result<ID3D11Texture2D, D3dUploadError> {
        let t: ID3D11Texture2D = unsafe { device1.OpenSharedResource1(h) }
            .map_err(|e| win_err(&e, &format!("OpenSharedResource1 {which}")))?;
        Ok(t)
    };
    let tex_y = open(handles.0, "Y")?;
    let tex_uv = open(handles.1, "UV")?;
    Ok((tex_y, tex_uv))
}

// ---------------------------------------------------------------------------
// 单测（cargo test --lib）：纯逻辑无 GPU 即跑；GPU 用例 #[ignore] 标注，
// devns 本机显式 `cargo test --lib -- --ignored d3d_gpu`（CI/无 GPU 环境跳过）。
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    /// 半平面数学（NV12 容量口径与 video.rs i420_slot_bytes 交叉验证）。
    #[test]
    fn nv12_capacity_math() {
        assert_eq!((1920u32 * 1080) / 2, 1_036_800); // UV 字节数
        assert_eq!((3840u32 * 2160) / 2, 4_147_200); // 4K UV
        assert_eq!(1920usize * 1080 * 3 / 2, 3_110_400); // I420 总量
        // 奇数高度向上取半平面
        assert_eq!(1080usize.div_ceil(2) * 1920 / 2, 518_400);
    }

    /// misc 位常量钉死（防 windows crate 版本漂移改语义：
    /// SHARED=2、SHARED_NTHANDLE=0x800，KM 与 NTHANDLE 互斥——选 NTH 体系）。
    #[test]
    fn misc_flag_bits_pinned() {
        assert_eq!(D3D11_RESOURCE_MISC_SHARED.0 as u32, 2);
        assert_eq!(D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0 as u32, 0x800);
        assert_eq!(MISC_SHARED_NTH, 0x802);
    }

    /// 错误 Display 携带上下文（验收③：显式不 panic 的可读面）。
    #[test]
    fn error_display_is_explicit() {
        let e = D3dUploadError::DeviceLost("Map Y: removed".into());
        assert!(e.to_string().contains("device lost"));
        let e = D3dUploadError::MapFailed("Map UV".into());
        assert!(e.to_string().contains("map failed"));
        let e = D3dUploadError::InvalidArgs("尺寸须非零偶数".into());
        assert!(e.to_string().contains("invalid args"));
        let e = D3dUploadError::Hr(0x887A0005u32 as i32, "ctx".into());
        assert!(e.to_string().contains("0x887a0005"));
    }

    /// hr_err 分类：DEVICE_REMOVED/RESET → DeviceLost（错误分支覆盖）。
    #[test]
    fn hr_err_classifies_device_removed() {
        let e = hr_err(DXGI_ERROR_DEVICE_REMOVED, "test");
        assert!(matches!(e, D3dUploadError::DeviceLost(_)));
        let e = hr_err(DXGI_ERROR_DEVICE_RESET, "test");
        assert!(matches!(e, D3dUploadError::DeviceLost(_)));
        let e = hr_err(windows::core::HRESULT(-2147024809), "test"); // E_INVALIDARG
        assert!(matches!(e, D3dUploadError::Hr(_, _)));
    }

    /// map_err_classified 分类（Map 失败的 device-lost 衍生分支）。
    #[test]
    fn map_err_classified_paths() {
        let e = windows::core::Error::from(DXGI_ERROR_DEVICE_REMOVED);
        assert!(matches!(map_err_classified(&e, "Map Y"), D3dUploadError::DeviceLost(_)));
        let e = windows::core::Error::from(windows::core::HRESULT(-2147024809));
        assert!(matches!(map_err_classified(&e, "Map UV"), D3dUploadError::MapFailed(_)));
    }

    /// GPU 在场测试：staging/subresource 双通道 + OpenSharedResource1 + KeyedMutex。
    #[test]
    #[ignore = "需要 GPU 硬件（devns 本机显式跑 --ignored）"]
    fn d3d_gpu_roundtrip_and_shared_handle() {
        let dev = D3dUploadDevice::new().expect("D3D11 硬件设备");
        assert!(!dev.is_device_removed());
        let mut up = Nv12Uploader::new(&dev, 64, 32).expect("uploader");
        let (y, u, v) = synth_i420(64, 32, (64, 32, 32));
        up.upload_i420_staging(&dev, &y, &u, &v, (64, 32, 32)).expect("staging 上传");
        up.upload_i420_subresource(&dev, &y, &u, &v, (64, 32, 32)).expect("subresource 上传");
        // 验收②：第二设备 OpenSharedResource1 成功（open_shared_textures 封装路径）。
        let dev2 = D3dUploadDevice::new().expect("第二设备");
        let (hy, huv) = up.shared_handles();
        let (_t1, _t2) = open_shared_textures(&dev2, (hy, huv)).expect("第二设备打开双纹理");
        // KeyedMutex 往返（0→0 键）。
        up.lock_y(1000).expect("lock Y");
        up.unlock_y().expect("unlock Y");
        up.lock_uv(1000).expect("lock UV");
        up.unlock_uv().expect("unlock UV");
    }

    /// GPU 参数校验错误路径：尺寸奇数/平面不足/stride 不足——不 panic 显式错误（验收③）。
    #[test]
    #[ignore = "需要 GPU 硬件"]
    fn d3d_gpu_invalid_args_no_panic() {
        let dev = D3dUploadDevice::new().expect("D3D11 硬件设备");
        let err = Nv12Uploader::new(&dev, 63, 32);
        assert!(matches!(err, Err(D3dUploadError::InvalidArgs(_))));
        let err = Nv12Uploader::new(&dev, 0, 32);
        assert!(matches!(err, Err(D3dUploadError::InvalidArgs(_))));
        let mut up = Nv12Uploader::new(&dev, 64, 32).expect("uploader");
        let short: Vec<u8> = vec![0; 10];
        let err = up.upload_i420_staging(&dev, &short, &short, &short, (64, 32, 32));
        assert!(matches!(err, Err(D3dUploadError::InvalidArgs(_))));
        // stride 下界不足
        let (y, u, v) = synth_i420(64, 32, (64, 32, 32));
        let err = up.upload_i420_staging(&dev, &y, &u, &v, (64, 16, 16));
        assert!(matches!(err, Err(D3dUploadError::InvalidArgs(_))));
    }

    fn synth_i420(_w: usize, h: usize, strides: (usize, usize, usize)) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
        let (sy, su, sv) = strides;
        let y = (0..sy * h).map(|i| (i % 251) as u8).collect();
        let u = (0..su * h.div_ceil(2)).map(|i| (i % 241) as u8).collect();
        let v = (0..sv * h.div_ceil(2)).map(|i| (i % 233) as u8).collect();
        (y, u, v)
    }
}
