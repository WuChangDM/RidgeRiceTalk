//! 屏幕共享 H.264 编码（P3-1 / P3-2）。
//!
//! 设计要点（DES-20261103-01 §3.6 / §9 P3）：
//! - **编码器降级链**：NVENC → QSV → AMF → h264_mf（Media Foundation 系统编码）
//!   → 明确报错；任一步失败必须输出诊断日志并写入 `last_error`，回退时记录
//!   `fallback_reason`，绝不静默降级。项目携带的 LGPL FFmpeg 不含 libx264，
//!   无 NVENC/QSV/AMF 的机器靠 h264_mf 兜底（`RRT_SS_FORCE_SW=1` 可强制走该路径）。
//! - **h264_mf 码控边界**：MF 没有 x264 CRF / NVENC CQ 那种恒定质量码控；
//!   本机「H264 Encoder MFT」虽接受 `rate_control=quality` 但不出包（0 包 =
//!   静默黑屏），因此 h264_mf 固定 `pc_vbr` + target/max 码率（实际模式写入
//!   `EncodeStats.rate_control` 并打日志）。该路径画质受码率上限约束，
//!   文字边缘不如硬编 CQ 锐利，属可用的兜底而非等质替换。
//! - **质量模式**：不再只用固定 bitrate + preset。NVENC 用 `rc=vbr + cq`，
//!   x264 用 `crf`，QSV 用 `global_quality`，AMF 用 `rc=cqp`，并统一设置
//!   maxrate/bufsize 上限与 1 秒 GOP（关键帧间隔另有 2 秒兜底）。
//! - **按档位单轨**：profile 决定唯一的分辨率/帧率/码率（detail 默认 1080p30），
//!   不再恒双轨 7Mbps 上行。
//! - **内容自适应**：采集回调内做 64×36 网格变化检测，静态 1fps、低变化半帧率、
//!   动态满帧率；静态转动态/每 2 秒强制 IDR。
//! - **零拷贝**：采集回调直接把 `FrameBuffer` 的 BGRA 指针（含 row_pitch）交给
//!   sws 转成池化 NV12，H.264 编码在独立 worker 线程完成；采集回调不做编码。
//!
//! FFmpeg 函数调用全部经显式 LoadLibrary + GetProcAddress 函数指针。
//! 原因：libwebrtc 静态链接了自己的 FFmpeg（只注册 VP8/VP9/OpenH264），
//! 直接静态链接会符号劫持，让我们的动态 avcodec-62.dll 编码器注册表失效。

use std::ffi::{c_char, c_int, CString};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use core::ffi::c_void;
use ffmpeg_sys_next as ff;
use napi_derive::napi;
use windows::core::PCSTR;
use windows::Win32::Foundation::HMODULE;
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryA, SetDllDirectoryA};

// ===== 函数指针类型 =====
type FFindEncoder = unsafe extern "C" fn(*const c_char) -> *mut ff::AVCodec;
type FAllocContext = unsafe extern "C" fn(*mut ff::AVCodec) -> *mut ff::AVCodecContext;
type FOpen = unsafe extern "C" fn(*mut ff::AVCodecContext, *mut ff::AVCodec, *mut *mut ff::AVDictionary) -> c_int;
type FSendFrame = unsafe extern "C" fn(*mut ff::AVCodecContext, *mut ff::AVFrame) -> c_int;
type FRecvPacket = unsafe extern "C" fn(*mut ff::AVCodecContext, *mut ff::AVPacket) -> c_int;
type FPktAlloc = unsafe extern "C" fn() -> *mut ff::AVPacket;
type FPktUnref = unsafe extern "C" fn(*mut ff::AVPacket);
type FPktFree = unsafe extern "C" fn(*mut *mut ff::AVPacket);
type FFrameAlloc = unsafe extern "C" fn() -> *mut ff::AVFrame;
type FFrameFree = unsafe extern "C" fn(*mut *mut ff::AVFrame);
type FCodecFree = unsafe extern "C" fn(*mut *mut ff::AVCodecContext);
type FOptSet = unsafe extern "C" fn(*mut core::ffi::c_void, *const c_char, *const c_char, c_int) -> c_int;
type FSwsGetCtx = unsafe extern "C" fn(c_int, c_int, c_int, c_int, c_int, c_int, c_int, *mut c_void, *mut c_void, *mut c_void) -> *mut ff::SwsContext;
type FSwsScale = unsafe extern "C" fn(*mut ff::SwsContext, *const *const u8, *const c_int, c_int, c_int, *const *mut u8, *const c_int) -> c_int;
type FSwsFree = unsafe extern "C" fn(*mut ff::SwsContext);
type FStrerror = unsafe extern "C" fn(c_int, *mut c_char, usize) -> c_int;

#[allow(non_snake_case)]
pub struct Ffm {
    find_encoder: FFindEncoder,
    alloc_context: FAllocContext,
    open: FOpen,
    send_frame: FSendFrame,
    recv_packet: FRecvPacket,
    pkt_alloc: FPktAlloc,
    pkt_unref: FPktUnref,
    pkt_free: FPktFree,
    frame_alloc: FFrameAlloc,
    frame_free: FFrameFree,
    codec_free: FCodecFree,
    opt_set: FOptSet,
    sws_get_ctx: FSwsGetCtx,
    sws_scale: FSwsScale,
    sws_free: FSwsFree,
    strerror: FStrerror,
    _h_avcodec: isize,
    _h_avutil: isize,
    _h_swscale: isize,
}

unsafe fn sym<T: Copy>(h: isize, name: &str) -> Result<T, String> {
    let c = CString::new(name).map_err(|_| "bad name")?;
    let p = GetProcAddress(HMODULE(h as _), PCSTR(c.as_ptr() as _));
    p.ok_or_else(|| format!("GetProcAddress {name}")).map(|f| std::mem::transmute_copy::<_, T>(&f))
}

fn err_str(f: &Ffm, code: c_int) -> String {
    let mut buf = [0i8; 256];
    unsafe { (f.strerror)(code, buf.as_mut_ptr(), buf.len()) };
    let cs = unsafe { std::ffi::CStr::from_ptr(buf.as_ptr()) };
    cs.to_string_lossy().into_owned()
}

static FFM: Mutex<Option<&'static Ffm>> = Mutex::new(None);

fn load_ffmpeg() -> Result<&'static Ffm, String> {
    if let Some(f) = *FFM.lock().unwrap() {
        return Ok(f);
    }
    unsafe {
        // 候选目录（按可靠性排序）：
        // 1. 环境变量显式指定（开发/打包侧注入）
        // 2. 本 .node 所在目录（通过 GetModuleHandleEx 定位模块路径）
        // 3. 当前工作目录
        let mut dirs: Vec<std::path::PathBuf> = Vec::new();
        if let Ok(custom) = std::env::var("RRT_NATIVE_SHARE_DIR") {
            dirs.push(custom.into());
        }
        // 从本模块句柄取路径（最可靠：FFmpeg DLL 与 .node 同目录分发）
        let mut h_mod: HMODULE = HMODULE(std::ptr::null_mut());
        let marker = probe_encoders as *const ();
        if windows::Win32::System::LibraryLoader::GetModuleHandleExA(
            windows::Win32::System::LibraryLoader::GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS
                | windows::Win32::System::LibraryLoader::GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            PCSTR(marker as _),
            &mut h_mod,
        )
        .is_ok() && !h_mod.0.is_null() {
            let mut buf = [0u8; 1024];
            let n = windows::Win32::System::LibraryLoader::GetModuleFileNameA(Some(h_mod), &mut buf);
            if n > 0 {
                let path = String::from_utf8_lossy(&buf[..n as usize]).into_owned();
                if let Some(parent) = std::path::Path::new(&path).parent() {
                    dirs.push(parent.to_path_buf());
                }
            }
        }
        if let Ok(cwd) = std::env::current_dir() {
            dirs.push(cwd);
        }
        // 兜底：current_exe 目录（打包态 resources 旁）
        if let Ok(exe) = std::env::current_exe() {
            if let Some(p) = exe.parent() {
                dirs.push(p.to_path_buf());
            }
        }

        let mut result: Option<Ffm> = None;
        let mut last_err = String::new();
        for dir in &dirs {
            let avc = dir.join("avcodec-62.dll");
            let avu = dir.join("avutil-60.dll");
            let sws = dir.join("swscale-9.dll");
            if !(avc.exists() && avu.exists() && sws.exists()) {
                last_err = format!("dlls not in {}", dir.display());
                continue;
            }
            // 关键：先把 DLL 目录加入加载搜索路径，并先加载 avutil（无依赖）再加载
            // avcodec（依赖 avutil）——否则 avcodec 的 avutil 依赖解析会失败
            // （打包版 resources/native-screenshare/ 不在系统默认搜索路径里）。
            let dir_c = CString::new(dir.to_string_lossy().as_bytes()).map_err(|_| "bad dir")?;
            // 返回值无需检查：失败时后续 LoadLibraryA 会给出明确错误。
            let _ = SetDllDirectoryA(PCSTR(dir_c.as_ptr() as _));
            // Windows API 要求 NUL 结尾：Rust 的 &str 不带 NUL，直接传 as_ptr()
            // 会让 LoadLibraryA 读到越界内存（实测报 ERROR_MOD_NOT_FOUND 0x7E）。
            let avu_c = CString::new(avu.to_string_lossy().as_bytes())
                .map_err(|_| "bad avutil path")?;
            let sws_c = CString::new(sws.to_string_lossy().as_bytes())
                .map_err(|_| "bad swscale path")?;
            let avc_c = CString::new(avc.to_string_lossy().as_bytes())
                .map_err(|_| "bad avcodec path")?;
            let h_avu = LoadLibraryA(PCSTR(avu_c.as_ptr() as _))
                .map_err(|e| format!("load avutil: {e}"))?;
            let h_sws = LoadLibraryA(PCSTR(sws_c.as_ptr() as _))
                .map_err(|e| format!("load swscale: {e}"))?;
            let h_avc = LoadLibraryA(PCSTR(avc_c.as_ptr() as _))
                .map_err(|e| format!("load avcodec: {e}"))?;
            let (la, lu, ls) = (h_avc.0 as isize, h_avu.0 as isize, h_sws.0 as isize);
            macro_rules! s { ($l:expr, $n:expr) => { sym($l, $n)? } }
            let f = Ffm {
                find_encoder: s!(la, "avcodec_find_encoder_by_name"),
                alloc_context: s!(la, "avcodec_alloc_context3"),
                open: s!(la, "avcodec_open2"),
                send_frame: s!(la, "avcodec_send_frame"),
                recv_packet: s!(la, "avcodec_receive_packet"),
                pkt_alloc: s!(la, "av_packet_alloc"),
                pkt_unref: s!(la, "av_packet_unref"),
                pkt_free: s!(la, "av_packet_free"),
                frame_alloc: s!(lu, "av_frame_alloc"),
                frame_free: s!(lu, "av_frame_free"),
                codec_free: s!(la, "avcodec_free_context"),
                opt_set: s!(lu, "av_opt_set"),
                sws_get_ctx: s!(ls, "sws_getContext"),
                sws_scale: s!(ls, "sws_scale"),
                sws_free: s!(ls, "sws_freeContext"),
                strerror: s!(lu, "av_strerror"),
                _h_avcodec: la,
                _h_avutil: lu,
                _h_swscale: ls,
            };
            result = Some(f);
            break;
        }
        match result {
            Some(f) => {
                let leaked: &'static Ffm = Box::leak(Box::new(f));
                *FFM.lock().unwrap() = Some(leaked);
                Ok(leaked)
            }
            None => Err(last_err),
        }
    }
}

// ===== 档位（profile）=====
// 每档只发布一条轨（P3-2：不再恒双轨）。码率以「文字可辨」为第一优先级：
// detail 1080p30 目标 3.0Mbps / 上限 3.5Mbps（0.145 bit/px）；
// 1440p 若仍用 4.5M 只有 0.041 bit/px，文字必糊，因此 detail 档固定 1080p。
#[derive(Clone, Copy, Debug)]
pub struct ShareProfile {
    pub name: &'static str,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub target_kbps: u32,
    pub max_kbps: u32,
    pub static_fps: u32,
    /// T-P3A-05：内容分档（text=文本优先锐度 / motion=运动优先流畅），
    /// 影响编码器参数表与 GOP 策略；缺省 text（与既有行为兼容）。
    pub content_kind: ContentKind,
}

/// T-P3A-05：内容类型两档（调研 §4 文本/运动参数表）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContentKind {
    /// 文本/静态内容优先：高 preset + spatial-AQ + 长 GOP（g=60）省码率保文字锐度。
    Text,
    /// 运动内容优先：低延迟 preset + temporal-AQ + 短 GOP（g=fps，1 秒 IDR）
    /// 保证运动帧间连贯与切台快速出全帧。
    Motion,
}

impl ContentKind {
    fn from_opt_str(s: Option<&str>) -> Self {
        match s.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
            Some("motion") => ContentKind::Motion,
            _ => ContentKind::Text,
        }
    }
    fn as_str(&self) -> &'static str {
        match self {
            ContentKind::Text => "text",
            ContentKind::Motion => "motion",
        }
    }
}

/// T-P3A-05：GOP 策略（纯函数，单测钉死）。
/// - 文本：g=60（调研 §4 文本 1080p30 g 60，2 秒 IDR）；fps<30 档用 2×fps（等价 2 秒周期）。
/// - 运动：g=fps（1 秒 IDR，与 P3-1 既有行为一致——运动内容帧间相关性低，
///   长 GOP 的 P 帧链在快速运动下误差累积，短 GOP 换取随时入流的画面质量）。
/// - keyint_min 取 gop/2（x264 语义：防止场景切换插入过密 IDR）。
fn gop_for_fps(fps: u32, kind: ContentKind) -> (u32, u32) {
    let fps = fps.clamp(5, 120);
    let gop = match kind {
        ContentKind::Text => {
            if fps >= 30 {
                60
            } else {
                fps.saturating_mul(2)
            }
        }
        ContentKind::Motion => fps,
    };
    (gop, (gop / 2).max(1))
}

const PROFILE_DETAIL: ShareProfile = ShareProfile {
    name: "detail",
    width: 1920,
    height: 1080,
    fps: 30,
    target_kbps: 3_000,
    max_kbps: 3_500,
    static_fps: 1,
    content_kind: ContentKind::Text,
};
const PROFILE_DETAIL60: ShareProfile = ShareProfile {
    name: "detail60",
    width: 1920,
    height: 1080,
    fps: 60,
    target_kbps: 4_500,
    max_kbps: 5_000,
    static_fps: 1,
    content_kind: ContentKind::Text,
};
const PROFILE_SMOOTH: ShareProfile = ShareProfile {
    name: "smooth",
    width: 1280,
    height: 720,
    fps: 30,
    target_kbps: 1_500,
    max_kbps: 2_000,
    static_fps: 1,
    content_kind: ContentKind::Text,
};
const PROFILE_SMOOTH60: ShareProfile = ShareProfile {
    name: "smooth60",
    width: 1280,
    height: 720,
    fps: 60,
    target_kbps: 2_000,
    max_kbps: 2_500,
    static_fps: 1,
    content_kind: ContentKind::Text,
};
const PROFILE_2K: ShareProfile = ShareProfile {
    name: "2k",
    width: 2560,
    height: 1440,
    fps: 30,
    target_kbps: 5_000,
    max_kbps: 6_000,
    static_fps: 1,
    content_kind: ContentKind::Text,
};

/// 前端下发的显式档位参数（P3-4）。
///
/// 前端 6 档（720p30/720p60/1080p30/1080p60/2K30/2K60）的 width/height/fps/码率
/// 必须与「档位名」解耦：档位名只用于日志/统计，真正生效的是这四个数值，
/// 避免前端档位表与 Rust 常量表各写一份导致元数据虚标（P3 真机实测根因）。
#[napi(object)]
pub struct ShareParams {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    /// 目标码率（kbps），缺省按 1080p30 的 3 Mbps。
    pub target_kbps: Option<u32>,
    /// 码率上限（kbps），缺省 = target × 1.2。
    pub max_kbps: Option<u32>,
    /// T-P3A-05：内容分档（"text"/"motion"），缺省/未知值按 text（向后兼容）。
    pub content_kind: Option<String>,
}

/// 由显式参数构造运行期档位（name 固定 "custom"，便于统计区分「前端下发」与「预设常量」）。
fn profile_from_params(params: &ShareParams) -> ShareProfile {
    let width = params.width.clamp(320, 7680);
    let height = params.height.clamp(180, 4320);
    let fps = params.fps.clamp(5, 120);
    let target = params.target_kbps.unwrap_or(3_000).clamp(300, 60_000);
    let max = params
        .max_kbps
        .unwrap_or((target as f64 * 1.2) as u32)
        .clamp(target, 80_000);
    ShareProfile {
        name: "custom",
        width,
        height,
        fps,
        target_kbps: target,
        max_kbps: max,
        static_fps: 1,
        content_kind: ContentKind::from_opt_str(params.content_kind.as_deref()),
    }
}

fn profile_by_name(name: &str) -> Option<ShareProfile> {
    match name.trim().to_ascii_lowercase().as_str() {
        "detail" | "1080p30" | "1080p" | "quality" => Some(PROFILE_DETAIL),
        "detail60" | "1080p60" => Some(PROFILE_DETAIL60),
        "smooth" | "720p30" | "720p" => Some(PROFILE_SMOOTH),
        "smooth60" | "720p60" => Some(PROFILE_SMOOTH60),
        "2k" | "2k30" | "1440p30" | "1440p" => Some(PROFILE_2K),
        _ => None,
    }
}

/// 环境变量 `RRT_SHARE_PROFILE` 便于在 JS 尚未接线时演示/联调档位切换。
fn profile_from_env() -> ShareProfile {
    std::env::var("RRT_SHARE_PROFILE")
        .ok()
        .and_then(|v| profile_by_name(&v))
        .unwrap_or(PROFILE_DETAIL)
}

// ===== 编码统计 =====
static ENC_QUALITY_FRAMES: AtomicU64 = AtomicU64::new(0);
static ENC_QUALITY_BYTES: AtomicU64 = AtomicU64::new(0);
static ENC_SMOOTH_FRAMES: AtomicU64 = AtomicU64::new(0);
static ENC_SMOOTH_BYTES: AtomicU64 = AtomicU64::new(0);
static ENC_SKIPPED: AtomicU64 = AtomicU64::new(0);
/// T-P3B-01：哈希门控抑制数——脏区低于阈值且采样哈希与上一送编帧一致，
/// 完全不投递编码的帧数（与节流 SKIPPED 语义互斥）。
static ENC_SUPPRESSED: AtomicU64 = AtomicU64::new(0);
static ENC_STATIC_FRAMES: AtomicU64 = AtomicU64::new(0);
static ENC_LOW_FRAMES: AtomicU64 = AtomicU64::new(0);
static ENC_ACTIVE_FRAMES: AtomicU64 = AtomicU64::new(0);
/// K-P43-A C-2：抑制地板强制放行帧数（诊断佐证——时钟页漏帧场景观测）。
static ENC_FORCE_EMITS: AtomicU64 = AtomicU64::new(0);
static ENC_KEYFRAMES: AtomicU64 = AtomicU64::new(0);
/// T-P42-05：加密房 IDR slice_type 7→2 重写开关（NAE 会话启动时置位；E2EE 房
/// 共享视频必命中 rust-sdks#1573 qsv 死锁，重写后 spike 10/10 joins）。
static ENC_E2EE_REWRITE: AtomicBool = AtomicBool::new(false);
/// T-P42-05：重写计数（诊断/JSONL 佐证）。
pub static ENC_E2EE_REWRITTEN: AtomicU64 = AtomicU64::new(0);
// task-204：PLI/关键帧请求（发布线程置位、采集回调消费），只对下一次送编帧生效。
static FORCE_KEY_PENDING: AtomicBool = AtomicBool::new(false);
/// T-P3B-08：motion 轨 per-track 关键帧请求（发布线程取走 screen-smooth 轨的 PLI
/// 后置位，feed_capture_pixels 双投段消费）。与 quality 的 FORCE_KEY_PENDING 完全
/// 独立：观看端对 screen-smooth 的 PLI 经此通道直达下一帧 motion 双投（不混入
/// quality 路径）；motion 首帧 force_key（sent_any 语义）不变。
static MOTION_KEY_PENDING: AtomicBool = AtomicBool::new(false);
/// T-P3B-04（R10-KL1）：QSV 忽略 pict_type=I 进入 GOP=1 兜底后，兜底帧曾被采集侧
/// 节流（静态档 750ms 窗）拦住，PLI→IDR 长尾 773-811ms。worker 首次置位 force_idr_active 时
/// 同步置本位，采集回调把它当 PLI 即时放行（绕节流+绕哈希抑制门）；该帧成功送编后清零，
/// 队列满回滚（对齐 PLI 写法）。一次性语义：兜底解除（saw_key 恢复 nominal_gop）后不得常开。
static FORCE_IDR_PENDING: AtomicBool = AtomicBool::new(false);
static ENC_KEYFRAME_REQUESTS: AtomicU64 = AtomicU64::new(0);
static ENC_FORCE_KEY_MISSES: AtomicU64 = AtomicU64::new(0);
static ENC_ENCODE_ERRORS: AtomicU64 = AtomicU64::new(0);
/// T-P3B-05：ABR 调整计数（fps_cap 或码率生效次数）与编码器重开次数。
/// 调整含 fps 类（不重开）与码率类（重开）；重开是 adjusts 的子集。
static PUB_ABR_ADJUSTS: AtomicU64 = AtomicU64::new(0);
static PUB_ABR_REOPENS: AtomicU64 = AtomicU64::new(0);
/// T-P3B-05：ABR 帧率上限（None=不限制，跟随 profile.fps）。发布线程写入，
/// feed_capture_pixels 节流消费；只影响 target_fps 上限，不重开编码器。
static ABR_FPS_CAP: AtomicU32 = AtomicU32::new(0);
static ENC_RUNNING: AtomicBool = AtomicBool::new(false);
/// T-P3B-07：motion 轨当前后端是否 h264_mf（motion 侧 MF 预热判定用：
/// 首包前按全帧率喂，避免静态 10fps 下 MFT ~16 帧缓冲把首包推到 1.6s+）。
static ENC_MOTION_MF: AtomicBool = AtomicBool::new(false);
static ENC_HARDWARE: AtomicBool = AtomicBool::new(false);
/// 当前后端是否为 h264_mf；MF 软编 MFT 需要约 16 帧才会吐出首个包，
/// 静态桌面 1fps 输入会导致首包延迟 12s+（用户视角黑屏）。启动期用它
/// 触发「预热」：在首包产出前保持全帧率输入。
static ENC_MF: AtomicBool = AtomicBool::new(false);
static ENC_START_MS: AtomicU64 = AtomicU64::new(0);

static ENC_BACKEND: Mutex<Option<String>> = Mutex::new(None);
/// 实际生效的码控模式（如 `nvenc-cq` / `mf-quality70` / `mf-pc_vbr`），供 stats 与日志对账。
static ENC_RATE_CONTROL: Mutex<Option<String>> = Mutex::new(None);
static ENC_LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);
static ENC_FALLBACK: Mutex<Option<String>> = Mutex::new(None);
static ENC_PROFILE_INFO: Mutex<Option<ShareProfile>> = Mutex::new(None);
static ENC_SRC_DIMS: Mutex<(u32, u32)> = Mutex::new((0, 0));
static ENC_JOB_TX: Mutex<Option<SyncSender<FrameJob>>> = Mutex::new(None);
static FREE_BUFS: Mutex<Vec<Nv12Buf>> = Mutex::new(Vec::new());
static CAP_CTX: Mutex<Option<CaptureCtx>> = Mutex::new(None);

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// wall-clock 微秒：仅用于兼容入口（JS 推帧）没有采集时间戳时兜底。
fn wall_now_us() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_micros() as i64).unwrap_or(0)
}

fn has_encoder(f: &Ffm, name: &str) -> bool {
    let c = CString::new(name).unwrap();
    unsafe { !(f.find_encoder)(c.as_ptr()).is_null() }
}

/// 强制无硬编验证开关：禁用 NVENC/QSV/AMF，只允许 h264_mf。
/// 取值 1/true/yes/on（大小写不敏感），其余视为关闭；每次调用现读，便于
/// 冒烟脚本在加载模块前设置、也便于诊断时热切换（下次 startEncode 生效）。
const FORCE_SW_ENV: &str = "RRT_SS_FORCE_SW";
/// Media Foundation 系统 H.264 编码器（兜底档）。
const MF_CODEC: &str = "h264_mf";

fn force_software() -> bool {
    match std::env::var(FORCE_SW_ENV) {
        Ok(v) => matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"),
        Err(_) => false,
    }
}

/// 编码后端探测结果。
#[napi(object)]
pub struct EncoderProbe {
    pub nvenc: bool,
    pub qsv: bool,
    pub amf: bool,
    /// Windows Media Foundation H.264（系统 MFT，可能硬编也可能软编）。
    /// 字段名显式固定为 `h264_mf`，与 startEncode 的 backend 名称一致。
    #[napi(js_name = "h264_mf")]
    pub h264_mf: bool,
    /// 仅诊断用：当前 LGPL FFmpeg 不含 x264，且 libx264 不在降级链中。
    pub libx264: bool,
    pub chosen: Option<String>,
    /// `RRT_SS_FORCE_SW=1` 时为 true：NVENC/QSV/AMF 被禁用，chosen 只会是 h264_mf。
    pub forced_software: bool,
}

/// 探测各编码器可用性并选定最优后端。
/// 注意：`nvenc/qsv/amf` 表示 FFmpeg 注册表里是否存在该编码器，不代表本机
/// 一定有对应 GPU；真正是否可用以 startEncode 的逐档打开结果为准。
#[napi]
pub fn probe_encoders() -> EncoderProbe {
    let forced = force_software();
    match load_ffmpeg() {
        Ok(f) => {
            let nvenc = has_encoder(f, "h264_nvenc");
            let qsv = has_encoder(f, "h264_qsv");
            let amf = has_encoder(f, "h264_amf");
            let h264_mf = has_encoder(f, MF_CODEC);
            let libx264 = has_encoder(f, "libx264");
            // 选择链与 start_impl 保持一致：NVENC → QSV → AMF → h264_mf → 无。
            let chosen = if !forced && nvenc {
                Some("h264_nvenc".into())
            } else if !forced && qsv {
                Some("h264_qsv".into())
            } else if !forced && amf {
                Some("h264_amf".into())
            } else if h264_mf {
                Some(MF_CODEC.into())
            } else {
                None
            };
            EncoderProbe { nvenc, qsv, amf, h264_mf, libx264, chosen, forced_software: forced }
        }
        Err(_) => EncoderProbe {
            nvenc: false,
            qsv: false,
            amf: false,
            h264_mf: false,
            libx264: false,
            chosen: None,
            forced_software: forced,
        },
    }
}

// ===== NV12 池化缓冲（零拷贝：采集回调写入，worker 编码后归还）=====
/// 64 字节对齐的 NV12 帧缓冲。`Vec<u8>` 移动不会移动堆内存，因此指针稳定。
pub struct Nv12Buf {
    data: Vec<u8>,
    off: usize,
    width: u32,
    height: u32,
}

impl Nv12Buf {
    fn new(width: u32, height: u32) -> Self {
        let len = (width as usize) * (height as usize) * 3 / 2;
        let data = vec![0u8; len + 64];
        let base = data.as_ptr() as usize;
        let off = ((base + 63) & !63) - base;
        Self { data, off, width, height }
    }

    fn plane0(&self) -> *mut u8 {
        unsafe { self.data.as_ptr().add(self.off) as *mut u8 }
    }

    fn plane1(&self) -> *mut u8 {
        unsafe { self.plane0().add((self.width as usize) * (self.height as usize)) }
    }
}

unsafe impl Send for Nv12Buf {}

fn checkout_buf(width: u32, height: u32) -> Nv12Buf {
    let mut pool = FREE_BUFS.lock().unwrap();
    while let Some(b) = pool.pop() {
        if b.width == width && b.height == height {
            return b;
        }
    }
    Nv12Buf::new(width, height)
}

fn return_buf(b: Nv12Buf) {
    let mut pool = FREE_BUFS.lock().unwrap();
    if pool.len() < 6 {
        pool.push(b);
    }
}

// ===== 采集侧转换 + 变化检测（在采集回调内执行，不做 H.264 编码）=====
const SAMPLE_GX: usize = 64;
const SAMPLE_GY: usize = 36;
const SAMPLE_N: usize = SAMPLE_GX * SAMPLE_GY;

/// T-P3B-01 哈希门控的脏区阈值：采样逐格差 >6 的格子占比低于该值、
/// 且整帧采样哈希与上一「送编」帧一致 → 完全不投递编码。
const SUPPRESS_DIRTY_RATIO: f32 = 0.02;
/// K-P43-A C-2（DES-20261202-01 §三）：低动态档滑窗时长——窗内取 dirty_ratio 峰值
/// 判档，防逐帧 0.0015 边界抖动造成的档位振荡（时钟页 4.63fps 根因之一）。
const LOW_DYNAMIC_WINDOW: Duration = Duration::from_millis(500);
/// K-P43-A C-2：哈希抑制地板——连续抑制超过此时长强制放行一帧（防「高频小变化
/// 采样点间 hash 稳态不变」被误判逐字节静止，4.6fps 封顶；真静态画面不受影响——
/// 其 dirty_ratio <0.0015 走静态 1fps 档，且 5s 关键帧周期独立兜底）。
const MIN_SUPPRESS_FORCE_EMIT: Duration = Duration::from_millis(200);

/// K-P43-A C-2：滑窗+三档目标帧率（纯函数，单测钉语义）。输入 = 当前帧
/// dirty_ratio 与窗内峰值 win_peak；输出 = (目标帧率, 档位 0=static/1=low/2=active)。
/// 提取为纯函数供单测：热路径内联成本可忽略（一次比较+乘法）。
fn tiered_target_fps(ratio: f32, win_peak: f32, profile_fps: u32, static_fps: u32, mf_warmup: bool) -> (u32, u8) {
    if mf_warmup {
        return (profile_fps, 2);
    }
    if ratio >= 0.02 || win_peak >= 0.02 {
        (profile_fps, 2)
    } else if ratio >= 0.0015 || win_peak >= 0.0015 {
        ((profile_fps / 2).max(10), 1)
    } else {
        (static_fps.max(1), 0)
    }
}
/// 简化 Sobel 的边缘判定阈值（十字差分 |Gx|+|Gy|，G 通道 0-255）。
/// 逐格变化判定用的是 >6；边缘是「梯度」而非「变化」，阈值取 4×变化档。
const EDGE_GRAD_THRESHOLD: i32 = 24;

/// T-P3B-01：64×36 采样帧指标——脏区比例 / 简化 Sobel 边缘密度 / 采样哈希。
/// hash64 供静态哈希门控比对；edge_density/dirty_band_ratio/scroll_dir 供
/// T-P3B-03 内容分类器消费（feed_capture_pixels 逐帧喂入 content 模块）。
struct FrameMetrics {
    dirty_ratio: f32,
    edge_density: f32,
    hash64: u64,
    /// T-P3B-02：WGC 竖向脏带高度占比（0..1；脏区不可用时 0）。
    dirty_band_ratio: f32,
    /// T-P3B-02：滚动方向（0=无 1=向下 2=向上；脏区不可用时 0）。
    scroll_dir: u32,
}

/// FNV-1a 64 位：对采样字节流做内容指纹（std 内实现，不引入新依赖）。
fn fnv1a64(data: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in data {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// 简化 Sobel：64×36 网格上十字差分 |Gx|+|Gy|>EDGE_GRAD_THRESHOLD 的内部格子占比。
/// 完整 3×3 Sobel 在 2304 个采样点上收益有限，十字差分足以满足内容识别
/// 对边缘密度量级的需求（T-P3B-03 分类器在此值上加迟滞）。
fn sobel_edge_density(sample: &[u8]) -> f32 {
    if sample.len() != SAMPLE_N {
        return 0.0;
    }
    let g = |gx: usize, gy: usize| -> i32 { sample[gy * SAMPLE_GX + gx] as i32 };
    let mut edges = 0usize;
    let mut cells = 0usize;
    for gy in 1..SAMPLE_GY - 1 {
        for gx in 1..SAMPLE_GX - 1 {
            let dx = (g(gx + 1, gy) - g(gx - 1, gy)).abs();
            let dy = (g(gx, gy + 1) - g(gx, gy - 1)).abs();
            cells += 1;
            if dx + dy > EDGE_GRAD_THRESHOLD {
                edges += 1;
            }
        }
    }
    if cells == 0 { 0.0 } else { edges as f32 / cells as f32 }
}

/// T-P3B-01 哈希门控判定：静态帧（脏区低于阈值且采样哈希与上一「送编」帧一致）
/// 完全不投递编码。首帧（`sent_any=false`）、MF 预热期、PLI pending 帧一律不抑制
/// ——首帧是画面起点；预热必须全帧率喂帧填 MFT 管线；关键帧请求必须兑现。
fn should_suppress(
    dirty_ratio: f32,
    hash_cur: u64,
    hash_sent: u64,
    sent_any: bool,
    pli_pending: bool,
    mf_warmup: bool,
) -> bool {
    sent_any
        && !pli_pending
        && !mf_warmup
        && dirty_ratio < SUPPRESS_DIRTY_RATIO
        && hash_cur == hash_sent
}

/// KV-2601：关键帧装配判定（纯函数，单测钉语义）。
/// force_key 条件（任一即真）：首帧（`sent_any=false`）/ key_iv 周期到期 /
/// 静态→动态切换 / PLI 请求 / 兜底 pending（T-P3B-04 绕行帧，KV-2601 起带
/// pict_type=I 重试——qsv-icq 忽略 pict_type 且 GOP 运行时改写无效，兜底帧
/// 不带 I 请求只会编成 delta、请求永不兑现）。
fn should_force_key(
    sent_any: bool,
    since_last_key_us: i64,
    key_iv_us: i64,
    static_to_motion: bool,
    pli_requested: bool,
    idr_pending: bool,
) -> bool {
    !sent_any
        || since_last_key_us >= key_iv_us
        || static_to_motion
        || pli_requested
        || idr_pending
}

struct CaptureCtx {
    sws: *mut ff::SwsContext,
    /// T-P3B-07：motion 轨第二份 sws 上下文（BGRA→720p60 的 NV12）。None=未启用；
    /// recreate_sws 与 resize_src 同步重建（src 尺寸变化时两份一起换）。
    motion_sws: *mut ff::SwsContext,
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    sample: Vec<u8>,
    thumb: Vec<u8>,
    last_emit: Instant,
    /// 会话首帧的采集时间戳（µs）；`0` = 尚未确定。编码器 PTS 用采集时间相对它计算。
    capture_origin_us: i64,
    last_key_us: i64,
    last_pts_us: i64,
    /// PTS 抖动统计用：上一次「通过节流、准备送编码」的帧 PTS（-1 = 尚无）。
    last_pts_stat_us: i64,
    sent_any: bool,
    was_static: bool,
    /// T-P3B-01：上一「成功送编」帧的采样哈希。`sent_any=false` 期间不参与比较
    /// （首帧永不抑制），因此初始化 0 无歧义。
    last_encoded_hash: u64,
    /// T-P3B-03：网格侧滚动回退——上一帧每行变化数（64×36 网格，Win10 无 WGC
    /// 脏带时用行分布的竖向质心位移判滚动方向与脏带占比）。
    row_changed_prev: [u32; SAMPLE_GY],
    /// 竖向质心历史（千分比；判同向连续）。
    band_centroid_prev: Option<i64>,
    /// T-P3B-07：motion 轨独立节流状态（与 quality 的 last_emit/sent_any/last_pts_us
    /// 完全独立——motion 不随静态 1fps 抑制/节流，最低保 MOTION_MIN_FPS）。
    motion_last_emit: Instant,
    motion_sent_any: bool,
    motion_last_pts_us: i64,
    motion_last_key_us: i64,
    /// K-P43-A C-2（DES-20261202-01 §三）：低动态档 500ms 滑窗判定状态。
    /// 窗内 dirty_ratio 峰值（瞬时抖动不打断低帧率档；峰值超 0.02 提满帧档）。
    low_win_peak_ratio: f32,
    /// 滑窗起点（采样比较基准；每 LOW_DYNAMIC_WINDOW_MS 重置）。
    low_win_start: Instant,
    /// 连续抑制时长计数起点（地板放行用；None=不在连续抑制期）。
    suppress_streak_since: Option<Instant>,
    /// 上一帧档位（低动态档进/出滑窗的日志降噪）。
    last_tier: u8,
}

unsafe impl Send for CaptureCtx {}

impl CaptureCtx {
    fn new(f: &'static Ffm, src_w: u32, src_h: u32, dst_w: u32, dst_h: u32) -> Result<Self, String> {
        let sws = unsafe {
            (f.sws_get_ctx)(
                src_w as c_int,
                src_h as c_int,
                ff::AVPixelFormat::AV_PIX_FMT_BGRA as c_int,
                dst_w as c_int,
                dst_h as c_int,
                ff::AVPixelFormat::AV_PIX_FMT_NV12 as c_int,
                ff::SwsFlags::SWS_BICUBIC as c_int,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if sws.is_null() {
            return Err(format!("sws_getContext {src_w}x{src_h} -> {dst_w}x{dst_h} 失败"));
        }
        Ok(Self {
            sws,
            motion_sws: std::ptr::null_mut(),
            src_w,
            src_h,
            dst_w,
            dst_h,
            sample: vec![0u8; SAMPLE_N],
            thumb: Vec::new(),
            last_emit: Instant::now(),
            capture_origin_us: 0,
            last_key_us: 0,
            last_pts_us: -1,
            last_pts_stat_us: -1,
            sent_any: false,
            was_static: false,
            last_encoded_hash: 0,
            row_changed_prev: [0; SAMPLE_GY],
            band_centroid_prev: None,
            motion_last_emit: Instant::now(),
            motion_sent_any: false,
            motion_last_pts_us: -1,
            motion_last_key_us: 0,
            low_win_peak_ratio: 0.0,
            low_win_start: Instant::now(),
            suppress_streak_since: None,
            last_tier: 0,
        })
    }

    fn recreate_sws(&mut self, f: &Ffm) -> Result<(), String> {
        unsafe {
            if !self.sws.is_null() {
                (f.sws_free)(self.sws);
            }
            // motion 的 sws 同源同生命周期：src 变化时一起重建（目标尺寸不变 720p）。
            if !self.motion_sws.is_null() {
                (f.sws_free)(self.motion_sws);
                self.motion_sws = std::ptr::null_mut();
            }
        }
        let sws = unsafe {
            (f.sws_get_ctx)(
                self.src_w as c_int,
                self.src_h as c_int,
                ff::AVPixelFormat::AV_PIX_FMT_BGRA as c_int,
                self.dst_w as c_int,
                self.dst_h as c_int,
                ff::AVPixelFormat::AV_PIX_FMT_NV12 as c_int,
                ff::SwsFlags::SWS_BICUBIC as c_int,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if sws.is_null() {
            self.sws = std::ptr::null_mut();
            return Err("重建 sws 失败".into());
        }
        self.sws = sws;
        Ok(())
    }

    /// 采样 64×36 网格（只读 BGRA，不拷贝整帧），返回帧指标：
    /// 脏区比例（与上一回调帧逐格比较）、边缘密度与哈希均取自本帧采样
    /// （swap 之前），供 T-P3B-01 哈希门控与 T-P3B-03 内容分类使用。
    fn frame_metrics(&mut self, ptr: *const u8, w: u32, h: u32, stride: i32) -> FrameMetrics {
        // thumb/sample 会互换；互换后 sample 长度归零，必须重新补齐，否则下一帧越界。
        if self.sample.len() != SAMPLE_N {
            self.sample.resize(SAMPLE_N, 0);
        }
        let stride = stride.max(4) as usize;
        let total = stride * h as usize;
        let bytes = unsafe { std::slice::from_raw_parts(ptr, total) };
        for gy in 0..SAMPLE_GY {
            let y = (gy * h as usize / SAMPLE_GY).min(h as usize - 1);
            for gx in 0..SAMPLE_GX {
                let x = (gx * w as usize / SAMPLE_GX).min(w as usize - 1);
                let idx = y * stride + x * 4;
                self.sample[gy * SAMPLE_GX + gx] = bytes[idx + 1];
            }
        }
        let ratio = if self.thumb.is_empty() {
            1.0
        } else {
            let mut changed = 0usize;
            for i in 0..SAMPLE_N {
                if (self.sample[i] as i32 - self.thumb[i] as i32).abs() > 6 {
                    changed += 1;
                }
            }
            changed as f32 / SAMPLE_N as f32
        };
        let edge_density = sobel_edge_density(&self.sample);
        let hash64 = fnv1a64(&self.sample);
        // T-P3B-02：WGC 脏区可用时优先系统脏区比（帧级精确、无 64×36 网格欠采样），
        // 不可用时保留网格值（capture 侧 set_wgc_dirty 只在 DIRTY_ENABLED=1 时写）。
        let (wgc_dirty, band_ratio, scroll_dir) = crate::capture::wgc_dirty_snapshot();
        let dirty_ratio = if wgc_dirty >= 0.0 { wgc_dirty } else { ratio };
        // T-P3B-03：WGC 脏带不可用（Win10 无 DirtyRegionMode）时的网格回退——
        // 行变化分布（每 64 格行内变化格数）给出竖向带占比；质心位移方向给出
        // scroll_dir。带占比口径 = 有变化行数 / 36（对整栏滚动 ≈1.0）。
        let (band_ratio, scroll_dir) = if wgc_dirty >= 0.0 {
            (band_ratio, scroll_dir)
        } else if self.thumb.is_empty() {
            // 首帧无差分基准：带 0、无方向（与 ratio=1.0 的首帧口径独立，
            // band 语义是「连续帧间的竖向分布」，首帧无意义）。
            (0.0, 0)
        } else {
            let mut row_changed = [0u32; SAMPLE_GY];
            for (gy, row) in row_changed.iter_mut().enumerate() {
                let base = gy * SAMPLE_GX;
                for gx in 0..SAMPLE_GX {
                    if (self.sample[base + gx] as i32 - self.thumb[base + gx] as i32).abs() > 6 {
                        *row += 1;
                    }
                }
            }
            let band_rows = row_changed.iter().filter(|&&c| c >= 4).count();
            let band_fallback = band_rows as f32 / SAMPLE_GY as f32;
            // 质心：变化格数的加权平均行（千分比），位移 ≥4 行判方向。
            let total_changed: u32 = row_changed.iter().sum();
            let dir_fallback = if total_changed >= 64 {
                let centroid = row_changed
                    .iter()
                    .enumerate()
                    .map(|(gy, &c)| gy as u32 * c)
                    .sum::<u32>() as i64
                    * 1000
                    / total_changed as i64;
                let dir = match self.band_centroid_prev {
                    Some(prev) if centroid - prev >= 4_000 => 1,
                    Some(prev) if prev - centroid >= 4_000 => 2,
                    _ => 0,
                };
                self.band_centroid_prev = Some(centroid);
                dir
            } else {
                self.band_centroid_prev = None;
                0
            };
            self.row_changed_prev = row_changed;
            (band_fallback, dir_fallback)
        };
        std::mem::swap(&mut self.thumb, &mut self.sample);
        FrameMetrics { dirty_ratio, edge_density, hash64, dirty_band_ratio: band_ratio, scroll_dir }
    }

    fn convert(&self, f: &Ffm, ptr: *const u8, stride: i32, buf: &Nv12Buf) {
        let src_data: [*const u8; 4] = [ptr, std::ptr::null(), std::ptr::null(), std::ptr::null()];
        let src_stride: [c_int; 4] = [stride, 0, 0, 0];
        let dst_data: [*mut u8; 4] = [buf.plane0(), buf.plane1(), std::ptr::null_mut(), std::ptr::null_mut()];
        let dst_stride: [c_int; 4] = [buf.width as c_int, buf.width as c_int, 0, 0];
        unsafe {
            (f.sws_scale)(
                self.sws,
                src_data.as_ptr(),
                src_stride.as_ptr(),
                0,
                self.src_h as c_int,
                dst_data.as_ptr(),
                dst_stride.as_ptr(),
            );
        }
    }

    fn resize_src(&mut self, f: &Ffm, w: u32, h: u32) -> Result<(), String> {
        if self.src_w == w && self.src_h == h {
            return Ok(());
        }
        self.src_w = w;
        self.src_h = h;
        // src 变了，motion sws 作废（惰性重建：下一次 motion_convert 时补建）。
        unsafe {
            if !self.motion_sws.is_null() {
                (f.sws_free)(self.motion_sws);
            }
        }
        self.motion_sws = std::ptr::null_mut();
        self.recreate_sws(f)
    }

    /// T-P3B-07：motion 轨 sws 惰性创建（首个 motion 帧时按当前 src 尺寸建 720p 目标）。
    fn motion_ensure_sws(&mut self, f: &Ffm, mw: u32, mh: u32) -> Result<(), String> {
        if !self.motion_sws.is_null() {
            return Ok(());
        }
        let sws = unsafe {
            (f.sws_get_ctx)(
                self.src_w as c_int,
                self.src_h as c_int,
                ff::AVPixelFormat::AV_PIX_FMT_BGRA as c_int,
                mw as c_int,
                mh as c_int,
                ff::AVPixelFormat::AV_PIX_FMT_NV12 as c_int,
                ff::SwsFlags::SWS_BICUBIC as c_int,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if sws.is_null() {
            return Err(format!("motion sws_getContext {}x{} -> {mw}x{mh} 失败", self.src_w, self.src_h));
        }
        self.motion_sws = sws;
        Ok(())
    }

    /// T-P3B-07：BGRA→motion NV12 转换（用独立 motion_sws，不与 quality 共享上下文——
    /// sws_scale 内部有状态（缩放缓存），两轨同帧各转一次必须各持上下文）。
    fn motion_convert(&mut self, f: &Ffm, ptr: *const u8, stride: i32, buf: &Nv12Buf) -> Result<(), String> {
        self.motion_ensure_sws(f, buf.width, buf.height)?;
        let src_data: [*const u8; 4] = [ptr, std::ptr::null(), std::ptr::null(), std::ptr::null()];
        let src_stride: [c_int; 4] = [stride, 0, 0, 0];
        let dst_data: [*mut u8; 4] =
            [buf.plane0(), buf.plane1(), std::ptr::null_mut(), std::ptr::null_mut()];
        let dst_stride: [c_int; 4] = [buf.width as c_int, buf.width as c_int, 0, 0];
        unsafe {
            (f.sws_scale)(
                self.motion_sws,
                src_data.as_ptr(),
                src_stride.as_ptr(),
                0,
                self.src_h as c_int,
                dst_data.as_ptr(),
                dst_stride.as_ptr(),
            );
        }
        Ok(())
    }
}

impl Drop for CaptureCtx {
    fn drop(&mut self) {
        if let Some(f) = *FFM.lock().unwrap() {
            unsafe {
                if !self.sws.is_null() {
                    (f.sws_free)(self.sws);
                }
                if !self.motion_sws.is_null() {
                    (f.sws_free)(self.motion_sws);
                }
            }
        }
    }
}

// ===== 单轨编码器 =====
/// 打开编码器所需的参数集（避免 `open` 巨量参数，便于 clippy 与阅读）。
#[derive(Clone, Copy)]
struct EncoderSpec<'a> {
    codec: &'a str,
    width: u32,
    height: u32,
    fps: u32,
    target_kbps: u32,
    max_kbps: u32,
    tune: QualityTune,
    hardware: bool,
    /// T-P3A-05：内容分档（参数表与 GOP 策略的输入）。
    content_kind: ContentKind,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum QualityTune {
    /// CQ/CRF/global_quality 质量目标模式（首选）。
    Cq,
    /// 仅 VBR + maxrate 兜底（硬编不支持质量参数时使用，必须在日志中说明）。
    BitrateOnly,
}

// ===== T-P3A-05 参数表（codec × contentKind → 选项集）=====
/// 一条编码器选项：(key, value, 被拒时是否可静默降级)。
/// `degradable=true` 的选项被编码器拒绝不算 fatal（老驱动/新参数组合），
/// 只记入 rejected 列表供日志与 rate_control 标识；false 的拒绝沿用既有
/// 「CQ 被拒 → 降 BitrateOnly」语义。
#[derive(Clone, Copy)]
struct Opt<'a> {
    k: &'a str,
    v: &'a str,
    degradable: bool,
}

impl<'a> Opt<'a> {
    const fn required(k: &'a str, v: &'a str) -> Self {
        Opt { k, v, degradable: false }
    }
    const fn soft(k: &'a str, v: &'a str) -> Self {
        Opt { k, v, degradable: true }
    }
}

/// T-P3A-05 参数表：按 codec × contentKind 输出基础选项集（不含 tune 专属项
/// ——cq/global_quality 等质量参数由 open 内按 QualityTune 追加，保持
/// 「质量参数被拒 → 降 BitrateOnly」既有语义不进参数表）。
///
/// 调研 §4 口径：
/// - NVENC 文本 = preset p6 + tune hq + spatial-aq 1 + temporal-aq 0 + aq-strength 8
///   + multipass fullres + forced-idr 1（文本锐度优先，容忍稍高延迟）。
/// - NVENC 运动 = preset p5 + tune ll + spatial-aq 1 + temporal-aq 1（低延迟 +
///   时域 AQ 追运动块）。AQ/multipass 等全 soft：参数被拒只记 rejected 不失败。
/// - QSV 补 scenario displayremoting + extbrc 1 + low_delay_brc 1（文本/运动同表；
///   extbrc 依赖驱动版本，被拒降级去掉——调研 §4 回退口径）。
/// - AMF 补 vbaq 1 + preanalysis 1 + async_depth 1；老驱动拒 preanalysis 时
///   降 usage=lowlatency（soft 项自动覆盖）。
/// - h264_mf / libopenh264 / libx264 不分内容档（MF 系统编码器选项面窄，
///   软编仅在显式指定时走，维持原参数集）。
fn encoder_opt_table(codec: &str, kind: ContentKind) -> Vec<Opt<'static>> {
    match codec {
        "h264_nvenc" => {
            let mut v = vec![Opt::required("rc", "vbr"), Opt::required("zerolatency", "1")];
            match kind {
                ContentKind::Text => {
                    v.push(Opt::required("preset", "p6"));
                    v.push(Opt::required("tune", "hq"));
                    v.push(Opt::soft("spatial-aq", "1"));
                    v.push(Opt::soft("temporal-aq", "0"));
                    v.push(Opt::soft("aq-strength", "8"));
                    v.push(Opt::soft("multipass", "fullres"));
                    v.push(Opt::soft("forced-idr", "1"));
                }
                ContentKind::Motion => {
                    v.push(Opt::required("preset", "p5"));
                    v.push(Opt::required("tune", "ll"));
                    v.push(Opt::soft("spatial-aq", "1"));
                    v.push(Opt::soft("temporal-aq", "1"));
                }
            }
            v.push(Opt::soft("rc-lookahead", "0"));
            v
        }
        "h264_qsv" => {
            let mut v = vec![
                Opt::required("preset", "fast"),
                Opt::required("look_ahead", "0"),
                // 异步深度默认 4：静态 1fps 时首帧要等约 4 秒才出包（首屏黑屏），
                // 压到 1 保证每次 send 立即产出。
                Opt::required("async_depth", "1"),
                // KV-2601：qsv-icq 下 MFX 忽略 frame.pict_type=I（首帧/PLI/周期
                // key_iv 全部不出 IDR，台架实证 1334 条「关键帧请求未兑现」；
                // mfx 参数 open 后固化，GOP=1 运行时改写同样无效）。FFmpeg 的
                // forced_idr=1 把 pict_type 请求升级为 MFX mfxEncodeFrame 的
                // MFX_ENCODING ForcedIDR 语义，IDR 请求必兑现。NVENC 表已有对称
                // 的 forced-idr 先例。失败可降级（老 FFmpeg 无此选项）——上游还有
                // GOP=1 兜底 + 本帧 force_key 直通兜底（feed_capture_pixels）。
                Opt::soft("forced_idr", "1"),
            ];
            // T-P3A-05：displayremoting 场景优化 + extbrc；均为 soft——
            // 旧驱动/裸 MFX 运行时不支持 scenario 时按调研 §4 口径降级去掉，
            // 不允许因新参数被拒而启动失败。
            v.push(Opt::soft("scenario", "displayremoting"));
            v.push(Opt::soft("extbrc", "1"));
            if kind == ContentKind::Motion {
                v.push(Opt::soft("low_delay_brc", "1"));
            }
            v
        }
        "h264_amf" => {
            let mut v = vec![Opt::required("usage", "lowlatency_high_quality"), Opt::required("quality", "quality")];
            v.push(Opt::soft("vbaq", "1"));
            v.push(Opt::soft("preanalysis", "1"));
            if kind == ContentKind::Motion {
                v.push(Opt::soft("async_depth", "1"));
            }
            v
        }
        "h264_mf" => vec![Opt::soft("scenario", "display_remoting")],
        _ => vec![],
    }
}

/// 一条编码轨（NV12 输入 → H.264 Annex-B 输出）。
pub struct TrackEncoder {
    ctx: *mut ff::AVCodecContext,
    frame: *mut ff::AVFrame,
    pkt: *mut ff::AVPacket,
    width: u32,
    height: u32,
    fps: u32,
    codec: String,
    hardware: bool,
    /// 实际生效的码控模式（写入 EncodeStats.rate_control 并打日志）。
    /// T-P3A-05 起带内容档后缀（如 `qsv-icq28-text`），soft 参数被拒时再追加
    /// `-no-<参数名列表>`（验收③与 share-bench.log 的核对口径）。
    rate_control: String,
    /// 连续「send 成功但 recv 无包」次数；用于发现 MF quality 等静默 0 帧路径。
    recv_misses: u32,
    /// task-204 硬编兜底：请求了 IDR 但编码器没出 key 时，临时把 GOP 压到 1。
    force_idr_active: bool,
    /// 原 GOP（恢复用，来自档位 fps）。
    nominal_gop: c_int,
    /// T-P3B-06：本编码器实例的 SPS/PPS（Annex-B 字节，含起始码）。
    /// 随编码器实例存——重开编码器（切档/ABR）后重新捕获，勿跨代复用旧 SPS。
    /// None = 尚未捕获（等首个含 NAL 7/8 的关键帧或 extradata）。
    sps_pps_cache: Option<Vec<u8>>,
}

unsafe impl Send for TrackEncoder {}

impl TrackEncoder {
    unsafe fn set_opt(f: &Ffm, ctx: *mut ff::AVCodecContext, k: &str, v: &str) -> bool {
        let ck = CString::new(k).unwrap();
        let cv = CString::new(v).unwrap();
        (f.opt_set)((*ctx).priv_data, ck.as_ptr(), cv.as_ptr(), 0) == 0
    }

    /// 打开编码器。质量参数被拒绝时返回 Err，由调用方记录诊断并进入下一档位，
    /// 不能「参数没生效但继续用默认值」。
    unsafe fn open(f: &Ffm, spec: EncoderSpec<'_>) -> Result<Self, String> {
        let EncoderSpec { codec, width, height, fps, target_kbps, max_kbps, tune, hardware, content_kind } = spec;
        let cname = CString::new(codec).map_err(|_| "bad codec".to_string())?;
        let enc = (f.find_encoder)(cname.as_ptr());
        if enc.is_null() {
            return Err(format!("encoder {codec} not found"));
        }
        let ctx = (f.alloc_context)(enc);
        if ctx.is_null() {
            return Err("alloc_context3 failed".into());
        }
        (*ctx).width = width as c_int;
        (*ctx).height = height as c_int;
        (*ctx).bit_rate = target_kbps as i64 * 1000;
        (*ctx).rc_max_rate = max_kbps as i64 * 1000;
        (*ctx).rc_buffer_size = (max_kbps as c_int) * 2000;
        // 微秒时间基支持可变帧率（静态 1fps 与动态 30fps 混发）。
        (*ctx).time_base = ff::AVRational { num: 1, den: 1_000_000 };
        (*ctx).framerate = ff::AVRational { num: fps as c_int, den: 1 };
        // T-P3A-05：GOP 档位化——文本 g=60（fps<30 用 2×fps）、运动 g=fps
        //（1 秒 IDR，P3-1 既有语义）；PLI 兜底（task-204）不受影响。
        let (gop, keyint_min) = gop_for_fps(fps, content_kind);
        (*ctx).gop_size = gop as c_int;
        (*ctx).keyint_min = keyint_min as c_int;
        (*ctx).max_b_frames = 0;
        (*ctx).pix_fmt = ff::AVPixelFormat::AV_PIX_FMT_NV12;

        let mut quality_ok = true;
        // T-P3A-05：soft 参数（AQ/multipass/scenario/extbrc 等）被拒不 fatal，
        // 收集进 rejected 供日志与 rate_control 标识（验收③核对口径）。
        let mut rejected: Vec<&str> = Vec::new();
        // 实际生效的码控模式：写入日志/统计，避免「参数没生效但按 CQ 宣传」。
        let mut rate_control = "bitrate";
        // 参数表基础项（preset/tune/AQ/scenario 等，按 codec × contentKind）。
        for opt in encoder_opt_table(codec, content_kind) {
            let ok = Self::set_opt(f, ctx, opt.k, opt.v);
            if !ok {
                if opt.degradable {
                    rejected.push(opt.k);
                } else {
                    quality_ok = false;
                }
            }
        }
        if !rejected.is_empty() {
            eprintln!(
                "[screenshare] {codec} 拒绝可降级参数（已跳过，不影响启动）: {}（content={}）",
                rejected.join(","), content_kind.as_str()
            );
        }
        match codec {
            "h264_nvenc" => {
                if tune == QualityTune::Cq {
                    // NVENC 的 CQ 只在该值配合 rc=vbr 时生效（cq 28 ≈ x264 crf 23~25）。
                    quality_ok &= Self::set_opt(f, ctx, "cq", "28");
                }
                rate_control = if tune == QualityTune::Cq { "nvenc-vbr-cq28" } else { "nvenc-vbr" };
            }
            "h264_qsv" => {
                if tune == QualityTune::Cq {
                    // global_quality 是 AVCodecContext 级选项（不在 priv_data），
                    // 直接写字段才生效；配合 ICQ 模式实现恒定质量。
                    (*ctx).global_quality = 28;
                }
                rate_control = if tune == QualityTune::Cq { "qsv-icq28" } else { "qsv-bitrate" };
            }
            "h264_amf" => {
                if tune == QualityTune::Cq {
                    quality_ok &= Self::set_opt(f, ctx, "rc", "cqp");
                    quality_ok &= Self::set_opt(f, ctx, "qp_i", "26");
                    quality_ok &= Self::set_opt(f, ctx, "qp_p", "28");
                }
                rate_control = if tune == QualityTune::Cq { "amf-cqp26/28" } else { "amf-bitrate" };
            }
            "h264_mf" => {
                // Windows Media Foundation：系统级编码器（可能落到硬编，也可能纯软编）。
                // MF 没有 x264 CRF / NVENC CQ 的等价物；实测本机 MFT 接受
                // rate_control=quality 后 recv 永远无包（静默黑屏），故固定
                // pc_vbr + target/max 码率，让「实际模式」可见、画质预期可解释。
                rate_control = if Self::set_opt(f, ctx, "rate_control", "pc_vbr") {
                    "mf-pc_vbr-bitrate"
                } else {
                    "mf-default-bitrate"
                };
            }
            "libopenh264" => {
                // OpenH264 只有码率模式；质量由 target/max 码率约束。
                if tune == QualityTune::Cq {
                    quality_ok = false;
                }
                rate_control = "openh264-bitrate";
            }
            "libx264" => {
                quality_ok &= Self::set_opt(f, ctx, "preset", "veryfast");
                quality_ok &= Self::set_opt(f, ctx, "tune", "zerolatency");
                quality_ok &= Self::set_opt(f, ctx, "sc_threshold", "0");
                if tune == QualityTune::Cq {
                    // CRF 23 是 1080p 文字可读的起点；maxrate 3.5M 兜底上行成本。
                    quality_ok &= Self::set_opt(f, ctx, "crf", "23");
                }
                rate_control = if tune == QualityTune::Cq { "x264-crf23" } else { "x264-bitrate" };
            }
            _ => {
                quality_ok = false;
            }
        }
        if tune == QualityTune::Cq && !quality_ok {
            let mut c = ctx;
            (f.codec_free)(&mut c);
            return Err(format!("{codec} 拒绝质量控制参数（cq/crf/global_quality）"));
        }

        let ret = (f.open)(ctx, enc, std::ptr::null_mut());
        if ret < 0 {
            let msg = err_str(f, ret);
            let mut c = ctx;
            (f.codec_free)(&mut c);
            return Err(format!("avcodec_open2 {codec} ({tune:?}): {msg}"));
        }

        let frame = (f.frame_alloc)();
        if frame.is_null() {
            let mut c = ctx;
            (f.codec_free)(&mut c);
            return Err("frame alloc failed".into());
        }
        (*frame).format = ff::AVPixelFormat::AV_PIX_FMT_NV12 as c_int;
        (*frame).width = width as c_int;
        (*frame).height = height as c_int;

        let pkt = (f.pkt_alloc)();
        if pkt.is_null() {
            let mut fr = frame;
            (f.frame_free)(&mut fr);
            let mut c = ctx;
            (f.codec_free)(&mut c);
            return Err("packet alloc failed".into());
        }
        let nominal_gop = (*ctx).gop_size;
        // T-P3A-05：码控标识带内容档 + soft 参数拒绝清单（如 `qsv-icq28-text` /
        // `qsv-icq28-text-no-extbrc`），share-bench.log 与 EncodeStats 同源可核对。
        let mut rc_full = format!("{rate_control}-{}", content_kind.as_str());
        if !rejected.is_empty() {
            rc_full.push_str(&format!("-no-{}", rejected.join("_")));
        }
        // T-P3B-06：编码器打开后 extradata 常已含 SPS/PPS（FFmpeg 硬编尤其中间件
        // 后端），立即解析缓存——首个关键帧即可前置，中途入会不必等首个含 7/8 的包。
        let sps_pps_cache = extradata_sps_pps(ctx);
        if let Some(ref s) = sps_pps_cache {
            eprintln!("[screenshare] extradata 捕获 SPS/PPS：{} 字节（{}）", s.len(), codec);
        }
        Ok(Self {
            ctx, frame, pkt, width, height, fps,
            codec: codec.to_string(), hardware, rate_control: rc_full,
            recv_misses: 0, force_idr_active: false, nominal_gop,
            sps_pps_cache,
        })
    }

    /// 编码一帧 NV12（缓冲由采集侧填充），把 Annex-B 包推入输出队列。
    /// `capture_ts_us` 为该帧的采集时间戳（wall-clock µs），随包透传给发布线程做 PTS。
    /// `track` 决定统计原子（frames/bytes）与 EncodedPacket.track 值（T-P3B-07 双轨）。
    /// 注意：`ENC_KEYFRAMES` 与 `FORCE_IDR_PENDING`（节流绕行信号）保持 quality 轨
    /// 口径——全局单原子，motion 不置位不消费，避免 motion 的 GOP=1 兜底请求被
    /// quality 采集路径误吃（motion 60fps 节流窗极小，兜底帧最多迟 100ms，可接受）。
    #[allow(clippy::too_many_arguments)] // T-P3B-07：track 参数是双轨最小侵入（8 参）
    unsafe fn encode_nv12(
        &mut self,
        f: &Ffm,
        buf: &Nv12Buf,
        pts_us: i64,
        capture_ts_us: i64,
        force_key: bool,
        track: TrackKind,
        out: &std::sync::mpsc::Sender<EncodedPacket>,
    ) -> Result<(), String> {
        if buf.width != self.width || buf.height != self.height {
            return Err(format!(
                "buffer {}x{} 与编码器 {}x{} 不匹配",
                buf.width, buf.height, self.width, self.height
            ));
        }
        (*self.frame).pts = pts_us;
        // MF 的 H.264 MFT 依据 sample duration 做码率预算；duration=0 时
        // 静态桌面（1fps 输入、时间戳间隔 750ms）会一直 NEED_MORE_INPUT，
        // 表现为首帧永远不出包（静默黑屏）。这里补上标准帧间隔。
        (*self.frame).duration = 1_000_000 / self.fps.max(1) as i64;
        (*self.frame).format = ff::AVPixelFormat::AV_PIX_FMT_NV12 as c_int;
        (*self.frame).width = self.width as c_int;
        (*self.frame).height = self.height as c_int;
        (*self.frame).sample_aspect_ratio = ff::AVRational { num: 1, den: 1 };
        (*self.frame).pict_type = if force_key {
            ff::AVPictureType::AV_PICTURE_TYPE_I
        } else {
            ff::AVPictureType::AV_PICTURE_TYPE_NONE
        };
        (*self.frame).data[0] = buf.plane0();
        (*self.frame).linesize[0] = self.width as c_int;
        (*self.frame).data[1] = buf.plane1();
        (*self.frame).linesize[1] = self.width as c_int;
        (*self.frame).data[2] = std::ptr::null_mut();
        (*self.frame).linesize[2] = 0;
        (*self.frame).data[3] = std::ptr::null_mut();
        (*self.frame).linesize[3] = 0;

        let ret = (f.send_frame)(self.ctx, self.frame);
        (*self.frame).pict_type = ff::AVPictureType::AV_PICTURE_TYPE_NONE;
        if ret < 0 {
            return Err(format!("send_frame: {}", err_str(f, ret)));
        }
        let mut produced = false;
        let mut saw_key = false;
        loop {
            let ret = (f.recv_packet)(self.ctx, self.pkt);
            if ret < 0 {
                // EAGAIN 表示「还要更多输入」，属正常；其余错误（尤其 MF 在
                // quality 码控下可能返回 EINVAL）必须暴露，否则表现为静默 0 帧。
                let eagain = ff::AVERROR(11);
                if ret != eagain && ret != ff::AVERROR_EOF {
                    return Err(format!("recv_packet: {}", err_str(f, ret)));
                }
                break;
            }
            produced = true;
            let mut data = std::slice::from_raw_parts((*self.pkt).data, (*self.pkt).size as usize).to_vec();
            let is_key = (*self.pkt).flags & ff::AV_PKT_FLAG_KEY as c_int != 0;
            // T-P3B-06：关键帧自含 SPS/PPS——缺失时前置缓存、自含时刷新缓存
            //（缓存随本编码器实例存，重开后由 extradata 或首个自含关键帧重新捕获）。
            if is_key {
                let prepended = ensure_sps_pps(&mut data, &mut self.sps_pps_cache);
                if prepended {
                    eprintln!("[screenshare] 关键帧前置缓存 SPS/PPS（{} 字节）", self.sps_pps_cache.as_ref().map_or(0, |c| c.len()));
                }
                // T-P42-05：加密房 IDR slice_type 7→2（rust-sdks#1573 对冲；
                // 非加密房 ENC_E2EE_REWRITE=false 零改动）。
                if ENC_E2EE_REWRITE.load(Ordering::Relaxed)
                    && rewrite_idr_slice_types(&mut data)
                {
                    ENC_E2EE_REWRITTEN.fetch_add(1, Ordering::Relaxed);
                }
            }
            let len = data.len() as u64;
            track.frames_atom().fetch_add(1, Ordering::Relaxed);
            track.bytes_atom().fetch_add(len, Ordering::Relaxed);
            if is_key {
                saw_key = true;
                // keyframes 统计保持 quality 轨口径（PLI 对账、avg_kbps 同源）；
                // motion 的 key 由 ENC_SMOOTH_* 路径隐含，不进全局 keyframes。
                if track == TrackKind::Quality {
                    ENC_KEYFRAMES.fetch_add(1, Ordering::Relaxed);
                }
            }
            // 同一采集帧可能切出多个包（如大帧分片），全部使用同一采集时间戳。
            let _ = out.send(EncodedPacket { track: track.as_str(), data, is_key, capture_ts_us });
            (f.pkt_unref)(self.pkt);
        }
        // task-204 硬编兜底：h264_qsv / mf 可能忽略 frame.pict_type=I。
        // 以「真出 key」为准：请求了却没出 key，就把 GOP 压到 1（下一帧必 IDR），
        // 出到 key 后恢复原 GOP。不能只改计数或写「应该生效」。
        if force_key && produced && !saw_key {
            ENC_FORCE_KEY_MISSES.fetch_add(1, Ordering::Relaxed);
            if !self.force_idr_active {
                unsafe { (*self.ctx).gop_size = 1; }
                self.force_idr_active = true;
                // T-P3B-04：兜底帧必须绕过采集侧节流/抑制门，否则静态档下
                // 下一帧被 750ms 窗拦住 → PLI→IDR 长尾 773-811ms（R10-KL1）。
                // Release 与采集线程 Acquire 配对；此处只在 worker 线程写。
                // 仅 quality 轨置位：该 pending 由采集路径的 idr_pending_gate 消费，
                // motion 置位会被 quality 的下一帧误吃（且 motion 节流窗小无需绕行）。
                if track == TrackKind::Quality {
                    FORCE_IDR_PENDING.store(true, Ordering::Release);
                }
                eprintln!("[screenshare] 关键帧请求未兑现（{}），临时 GOP=1 兜底", self.codec);
            }
        } else if saw_key && self.force_idr_active {
            unsafe { (*self.ctx).gop_size = self.nominal_gop; }
            self.force_idr_active = false;
            // 兜底解除与 pending 清零必须同笔：pending 残留 = 常开绕过节流。
            if track == TrackKind::Quality {
                FORCE_IDR_PENDING.store(false, Ordering::Release);
            }
        }

        if produced {
            self.recv_misses = 0;
        } else {
            if self.recv_misses < 3 {
                eprintln!(
                    "[screenshare] 诊断: {} send 成功但 recv 无输出（连续 {} 帧，rc={}）",
                    self.codec,
                    self.recv_misses + 1,
                    self.rate_control
                );
            }
            self.recv_misses = self.recv_misses.saturating_add(1);
        }
        Ok(())
    }

    fn params_summary(&self) -> String {
        format!(
            "codec={} {}x{}@{} hardware={} rc={}",
            self.codec, self.width, self.height, self.fps, self.hardware, self.rate_control
        )
    }
}

impl Drop for TrackEncoder {
    fn drop(&mut self) {
        if let Some(f) = *FFM.lock().unwrap() {
            unsafe {
                if !self.ctx.is_null() {
                    let mut c = self.ctx;
                    (f.codec_free)(&mut c);
                }
                if !self.frame.is_null() {
                    let mut fr = self.frame;
                    (f.frame_free)(&mut fr);
                }
                if !self.pkt.is_null() {
                    let mut p = self.pkt;
                    (f.pkt_free)(&mut p);
                }
            }
        }
    }
}

/// T-P3B-07：编码轨标识——EncodedPacket.track 的取值与统计原子的唯一映射。
/// quality=主轨（随档位），motion=720p60 运动轨（PROFILE_SMOOTH60，按需启停）。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum TrackKind {
    Quality,
    Motion,
}

impl TrackKind {
    fn as_str(self) -> &'static str {
        match self {
            TrackKind::Quality => "quality",
            TrackKind::Motion => "motion",
        }
    }
    /// 该轨的帧计数原子：quality=ENC_QUALITY_FRAMES，motion=ENC_SMOOTH_FRAMES
    /// （后者即 EncodeStats.motion_frames 的数据源，历史名 smooth 保留）。
    fn frames_atom(self) -> &'static AtomicU64 {
        match self {
            TrackKind::Quality => &ENC_QUALITY_FRAMES,
            TrackKind::Motion => &ENC_SMOOTH_FRAMES,
        }
    }
    /// 该轨的字节计数原子（同 frames_atom 映射）。
    fn bytes_atom(self) -> &'static AtomicU64 {
        match self {
            TrackKind::Quality => &ENC_QUALITY_BYTES,
            TrackKind::Motion => &ENC_SMOOTH_BYTES,
        }
    }
}

// ===== 编码 worker（采集回调只投递 NV12，编码在此线程）=====
struct FrameJob {
    buf: Nv12Buf,
    pts_us: i64,
    /// 采集侧时间戳（wall-clock µs），供发布线程生成 LiveKit PTS。
    capture_ts_us: i64,
    force_key: bool,
}

struct EncoderState {
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
    codec: String,
    src_w: u32,
    src_h: u32,
}

static ENC_STATE: Mutex<Option<EncoderState>> = Mutex::new(None);

/// 一帧编码输出（publish 线程取包喂 LiveKit PreEncoded）。
pub struct EncodedPacket {
    pub track: &'static str,
    pub data: Vec<u8>,
    pub is_key: bool,
    /// 采集时间戳（wall-clock µs）：LiveKit PreEncoded 的帧 PTS 唯一来源。
    pub capture_ts_us: i64,
}

static OUT_QUEUE: Mutex<Option<std::sync::mpsc::Receiver<EncodedPacket>>> = Mutex::new(None);

/// T-P3B-07：编码输出 channel 的发送端共享注册表。quality 与 motion 两条 worker
/// 都把包 send 到**同一个** mpsc channel（OUT_QUEUE 单接收端不变，take_internal_packet
/// 按 track 字段天然分流）。quality 的 start_impl 每次重开（切档/ABR bitrate）都
/// 重建 channel，这条 static 是 motion worker 每帧现取 Sender 的依据——motion 不持
/// Sender 快照，避免 quality 重开后往断掉旧 channel 静默丢包。
static ENCODER_OUT_TX: Mutex<Option<std::sync::mpsc::Sender<EncodedPacket>>> = Mutex::new(None);

/// T-P3B-07：motion 轨运行态（worker 停止标志 + join 句柄 + 作业队列发送端）。
/// None = 轨未开启。stop_encode 与 start_impl 重开路径负责清理/重建。
struct MotionState {
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
    tx: SyncSender<FrameJob>,
}

static MOTION_ENABLED: AtomicBool = AtomicBool::new(false);
static MOTION_STATE: Mutex<Option<MotionState>> = Mutex::new(None);

// ===== T-P3B-10：内容态→编码策略联动 =====
/// 内容自适应总开关（main.ts `contentAdaptive` 透传；默认开）。
/// 关闭时不做任何内容态联动（motion 开关/帧率提档全部维持用户手动语义）。
static CONTENT_ADAPTIVE: AtomicBool = AtomicBool::new(true);
/// 上次策略应用的 (motion_track, fps_cap)——幂等去重：状态不变不重复调
///（分类器已含 2s 迟滞+5s 防抖，这里只挡 napi/联动层的重复触发）。
static CONTENT_LAST_MOTION: AtomicBool = AtomicBool::new(false);
static CONTENT_LAST_FPS_CAP: AtomicU32 = AtomicU32::new(0);
/// 内容联动计数（与 ENC_CONTENT_SWITCHES 分类器切换数一一对应核对用）。
static CONTENT_POLICY_APPLIES: AtomicU64 = AtomicU64::new(0);

/// motion 轨是否处于开启状态（编码侧）。
pub fn motion_track_enabled() -> bool {
    MOTION_ENABLED.load(Ordering::Relaxed)
}

/// motion 轨档位（纯函数，单测钉死）：固定 PROFILE_SMOOTH60（720p60 2.0M/2.5M）。
pub fn motion_profile() -> ShareProfile {
    PROFILE_SMOOTH60
}

/// motion 轨独立节流的下限帧率：不随静态降到 1fps，最低保 10fps。
/// 「静态停发由启停开关承担」——开关关就是不做第二份 sws/checkout，不开就不发。
pub const MOTION_MIN_FPS: u32 = 10;

// ===== T-P3B-10 内容态→编码策略 =====

/// 策略评估输出（卡面口径）：motion_track=运动轨期望开关；fps_cap=quality 轨
/// 帧率覆盖目标（0=不干预，跟随既有三档节流；>0=提档到该值，上限 profile.fps）。
/// 注意语义方向：内容 fps_cap 是「提档解锁」（滚动/游戏满帧，瞬时静止不降帧），
/// ABR fps_cap 是「拥塞压制」（min）；消费点先内容 max 再 ABR min，网络优先。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContentPolicy {
    pub motion_track: bool,
    pub fps_cap: u32,
}

/// 策略表（纯函数，单测钉死；调研 §4 + DES-20261116-01 P3-b 第 5 条）：
/// - 文本：仅 quality 轨（关 motion），帧率不干预（静态哈希门控+1fps 节流承担省流）；
/// - 滚动：quality 帧率提到 profile.fps 满档（不重开编码器，解除静态降帧）+motion 关；
/// - 视频：开 motion 轨（T-P3B-07 编码 + T-P3B-08 发布），帧率不干预（高 dirty 自走 active 档）；
/// - 游戏：开 motion 轨 + quality 帧率提满。
///
/// `current` = 当前编码侧 motion 开关态（本函数不消费，只供调用方比较去重；
/// 策略表本身与 current 无关——保留参数以钉住卡面签名 evaluate_content_policy(kind, current)）。
pub fn evaluate_content_policy(kind: crate::content::ScreenContent, current: bool) -> ContentPolicy {
    let _ = current;
    match kind {
        crate::content::ScreenContent::Text => ContentPolicy { motion_track: false, fps_cap: 0 },
        crate::content::ScreenContent::Scroll => ContentPolicy { motion_track: false, fps_cap: PROFILE_SMOOTH60.fps.max(30) },
        crate::content::ScreenContent::Video => ContentPolicy { motion_track: true, fps_cap: 0 },
        crate::content::ScreenContent::Game => ContentPolicy { motion_track: true, fps_cap: PROFILE_SMOOTH60.fps.max(30) },
    }
}

/// 内容策略期望的帧率覆盖（0=不干预）。编码线程 tick 写，feed_capture_pixels 读。
static CONTENT_FPS_CAP: AtomicU32 = AtomicU32::new(0);
/// 内容自适应总开关读取口。
pub fn content_adaptive_enabled() -> bool {
    CONTENT_ADAPTIVE.load(Ordering::Relaxed)
}
/// 当前内容策略帧率覆盖（0=不干预）。
pub fn content_fps_cap() -> u32 {
    CONTENT_FPS_CAP.load(Ordering::Relaxed)
}

/// 内容态字符串 → ScreenContent（content_stats().current 反向映射；未知串归 Text）。
fn content_kind_from_str(s: &str) -> crate::content::ScreenContent {
    match s {
        "scroll" => crate::content::ScreenContent::Scroll,
        "video" => crate::content::ScreenContent::Video,
        "game" => crate::content::ScreenContent::Game,
        _ => crate::content::ScreenContent::Text,
    }
}

/// motion 启停异步化：编码线程（采集回调）只置标志+spawn 线程执行
/// set_motion_track——motion 编码器初始化（NVENC session/sws）可达数百 ms，
/// 绝不能卡采集回调（卡面硬约束「只切参数不重开」的姊妹约束：不卡采集）。
/// 失败回滚标志（下一内容态切换会重试；不做周期重试避免风暴）。
fn content_apply_motion_async(desired: bool) {
    CONTENT_LAST_MOTION.store(desired, Ordering::Relaxed);
    CONTENT_POLICY_APPLIES.fetch_add(1, Ordering::Relaxed);
    eprintln!("[screenshare] content policy: motion -> {desired}（异步启停）");
    std::thread::spawn(move || {
        let ok = set_motion_track(desired);
        if !ok && desired {
            CONTENT_LAST_MOTION.store(false, Ordering::Relaxed);
        }
        eprintln!("[screenshare] content policy: motion {desired} done ok={ok}");
    });
}

/// 内容策略 tick（feed_capture_pixels 每帧调用，content_feed 之后）：
/// 读分类器当前态 → evaluate_content_policy → 与上次应用态幂等比较 → 变化才动作。
/// 幂等基准是 CONTENT_LAST_*（上次策略应用值）而非 MOTION_ENABLED 实际值：
/// 用户手动 setMotionTrackEnabled 后，LAST 与期望不变 ⇒ tick 不动作，手动选择被尊重，
/// 直到内容态真实切换时自动接管（T-P3B-10「手动优先、自动接续」语义）。
/// 开销注记：每帧一次 content_stats()（Mutex lock + 短 String 分配 ~8B），
/// 相对同线程每帧整帧 sws 缩放可忽略。
pub fn content_policy_tick() {
    if !CONTENT_ADAPTIVE.load(Ordering::Relaxed) {
        return;
    }
    if !ENC_RUNNING.load(Ordering::Relaxed) {
        return;
    }
    let st = crate::content::content_stats();
    let kind = content_kind_from_str(&st.current);
    let policy = evaluate_content_policy(kind, MOTION_ENABLED.load(Ordering::Relaxed));
    // fps_cap：变化即应用（纯 atomic store，无阻塞）
    if CONTENT_LAST_FPS_CAP.swap(policy.fps_cap, Ordering::Relaxed) != policy.fps_cap {
        CONTENT_FPS_CAP.store(policy.fps_cap, Ordering::Relaxed);
        eprintln!(
            "[screenshare] content policy: {} -> motion={} fps_cap={}（{}）",
            st.current,
            policy.motion_track,
            policy.fps_cap,
            if policy.fps_cap == 0 { "帧率不干预" } else { "quality 满帧提档" }
        );
    }
    // motion：与上次应用态比较，变化才异步启停
    if CONTENT_LAST_MOTION.load(Ordering::Relaxed) != policy.motion_track {
        content_apply_motion_async(policy.motion_track);
    }
}

/// T-P3B-10：内容自适应总开关（main.ts `contentAdaptive` 透传；默认开）。
/// 关闭：tick 直接返回（不做内容联动）；已开的 motion 不自动关（保持手动语义）；
/// 已生效的 fps_cap 撤销（恢复既有三档节流）。
#[napi]
pub fn set_content_adaptive(enabled: bool) {
    CONTENT_ADAPTIVE.store(enabled, Ordering::Relaxed);
    if !enabled {
        CONTENT_FPS_CAP.store(0, Ordering::Relaxed);
        CONTENT_LAST_FPS_CAP.store(0, Ordering::Relaxed);
    }
    eprintln!("[screenshare] content adaptive -> {enabled}");
}

/// 新编码会话重置策略应用态（start_impl 内 content_session_reset 同点调用；
/// 仅 was_running=false 的新会话清零，档位切换保留连续性）。
pub fn content_policy_session_reset() {
    CONTENT_LAST_MOTION.store(false, Ordering::Relaxed);
    CONTENT_LAST_FPS_CAP.store(0, Ordering::Relaxed);
    CONTENT_FPS_CAP.store(0, Ordering::Relaxed);
    CONTENT_POLICY_APPLIES.store(0, Ordering::Relaxed);
}

fn start_impl(src_w: u32, src_h: u32, backend: Option<String>, profile: ShareProfile) -> Option<String> {
    // T-P3B-07：start_impl 内部 stop_encode 会清 MOTION_ENABLED（全局开关归零）。
    // motion 轨正在运行时切档/ABR 重开 quality 不该暗杀双轨——先保存意图，
    // quality 重开成功后在尾部按意图重建 motion worker（保证重开连续性）。
    let motion_was = MOTION_ENABLED.load(Ordering::Relaxed);
    // 档位切换会复用本函数重启编码器：保留会话计时，避免 measured_fps/avg_kbps 被重置后虚高。
    let was_running = ENC_RUNNING.load(Ordering::Relaxed);
    // task-194：只有「从停止态启动」才是新会话，必须从零累计。
    // 档位切换复用本函数（was_running=true），不能清零——否则切档后
    // measured_fps/avg_kbps 会被“小分母”算法虚高（pre.2 实测 84055 kbps 的成因之一）。
    if !was_running {
        reset_encode_stats();
        // T-P3B-03：新编码会话重置内容分类器（迟滞窗口/切换计数/会话时钟归零）；
        // 档位切换（was_running=true）不清零，分类跨切档连续。
        crate::content::content_session_reset();
        // T-P3B-10：新会话策略应用态归零（fps_cap 撤销+LAST_MOTION 归 false——
        // stop_encode 已把 MOTION_ENABLED 清掉，LAST 与实际重新对齐）。
        content_policy_session_reset();
    }
    let prev_start_ms = ENC_START_MS.load(Ordering::Relaxed);
    stop_encode();
    *ENC_LAST_ERROR.lock().unwrap() = None;
    *ENC_FALLBACK.lock().unwrap() = None;
    let f = match load_ffmpeg() {
        Ok(f) => f,
        Err(e) => {
            let msg = format!("加载 FFmpeg 失败: {e}");
            eprintln!("[screenshare] {msg}");
            *ENC_LAST_ERROR.lock().unwrap() = Some(msg);
            return None;
        }
    };

    // 降级链（P3）：NVENC → QSV → AMF → h264_mf（Media Foundation 系统编码）→ 明确报错。
    // 项目携带的 LGPL FFmpeg 不含 libx264；libopenh264/libx264 即使存在也不入链，
    // 保证最后一档是系统 MFT，失败即返回「无可用编码器」，绝不静默黑屏。
    let forced_sw = force_software();
    let mut order: Vec<&'static str> = if forced_sw {
        eprintln!("[screenshare] {FORCE_SW_ENV}=1：禁用 NVENC/QSV/AMF，仅尝试 {MF_CODEC}");
        vec![MF_CODEC]
    } else {
        vec!["h264_nvenc", "h264_qsv", "h264_amf", MF_CODEC]
    };
    if let Some(pref) = backend.as_deref() {
        let pref = if forced_sw && matches!(pref, "h264_nvenc" | "h264_qsv" | "h264_amf") {
            eprintln!("[screenshare] 强制无硬编：忽略 backend={pref}");
            MF_CODEC
        } else {
            pref
        };
        match order.iter().position(|c| *c == pref) {
            Some(pos) => {
                let c = order.remove(pos);
                order.insert(0, c);
            }
            None => {
                eprintln!("[screenshare] 未知/已禁用后端 {pref}，按 NVENC→QSV→AMF→h264_mf 顺序重新选择");
            }
        }
    }

    let mut fallback_reason = String::new();
    let mut chosen: Option<(TrackEncoder, String, bool)> = None;
    for codec in &order {
        if !has_encoder(f, codec) {
            fallback_reason.push_str(&format!("{codec}: 未编译/不可用; "));
            continue;
        }
        let hardware = matches!(*codec, "h264_nvenc" | "h264_qsv" | "h264_amf");
        let tunes: Vec<QualityTune> = match *codec {
            // h264_mf 实测：Windows「H264 Encoder MFT」接受 rate_control=quality 并
            // 成功打开，但 recv_packet 永远 EAGAIN（0 包 = 静默黑屏），故不进入 CQ
            // 路径，固定 VBR + target/max 码率，并在日志/统计中标注实际模式。
            "h264_mf" => vec![QualityTune::BitrateOnly],
            // 硬编：先恒定质量，再退码率约束；两档都失败才换下一个编码器。
            "h264_nvenc" | "h264_qsv" | "h264_amf" => {
                vec![QualityTune::Cq, QualityTune::BitrateOnly]
            }
            _ => vec![QualityTune::BitrateOnly],
        };
        for tune in tunes {
            match unsafe {
                TrackEncoder::open(
                    f,
                    EncoderSpec {
                        codec,
                        width: profile.width,
                        height: profile.height,
                        fps: profile.fps,
                        target_kbps: profile.target_kbps,
                        max_kbps: profile.max_kbps,
                        tune,
                        hardware,
                        content_kind: profile.content_kind,
                    },
                )
            } {
                Ok(enc) => {
                    let summary = enc.params_summary();
                    let (gop, _kmin) = gop_for_fps(profile.fps, profile.content_kind);
                    eprintln!(
                        "[screenshare] 编码器就绪: {summary} profile={} content={} gop={}（fps={}） cq={:?} maxrate={}kbps",
                        profile.name, profile.content_kind.as_str(), gop, profile.fps, tune, profile.max_kbps
                    );
                    if *codec == MF_CODEC {
                        eprintln!(
                            "[screenshare] h264_mf 实际码控={}（MF 无 CQ/CRF；Quality 模式在本机 MFT 上不出包，已固定 VBR+bitrate target={}kbps max={}kbps；画质受码率上限约束，文字边缘弱于硬编 CQ）",
                            enc.rate_control, profile.target_kbps, profile.max_kbps
                        );
                    }
                    chosen = Some((enc, (*codec).to_string(), hardware));
                    break;
                }
                Err(e) => {
                    let msg = format!("{codec} ({tune:?}) 打开失败: {e}");
                    eprintln!("[screenshare] 编码器诊断: {msg}");
                    *ENC_LAST_ERROR.lock().unwrap() = Some(msg.clone());
                    fallback_reason.push_str(&msg);
                    fallback_reason.push_str("; ");
                }
            }
        }
        if chosen.is_some() {
            break;
        }
    }

    let (enc, codec_name, hardware) = match chosen {
        Some(v) => v,
        None => {
            let msg = format!("无可用编码器（尝试顺序 {order:?}）：{fallback_reason}");
            eprintln!("[screenshare] {msg}");
            *ENC_LAST_ERROR.lock().unwrap() = Some(msg);
            return None;
        }
    };
    // 启动成功即清理「尝试失败」的 last_error：CQ 被拒后降级 VBR 属预期路径，
    // 真正的诊断已记在 fallback_reason 与日志里。
    *ENC_LAST_ERROR.lock().unwrap() = None;
    if !hardware {
        let reason = if forced_sw {
            format!("{FORCE_SW_ENV}=1 强制禁用 NVENC/QSV/AMF，使用 {codec_name}")
        } else if fallback_reason.is_empty() {
            format!("显式选择 {codec_name}")
        } else {
            fallback_reason.trim_end_matches("; ").to_string()
        };
        eprintln!("[screenshare] 使用系统/软编 {codec_name}（rc={}），原因: {reason}", enc.rate_control);
        *ENC_FALLBACK.lock().unwrap() = Some(reason);
    } else if !fallback_reason.is_empty() {
        eprintln!("[screenshare] 首选硬编不可用，改用 {codec_name}: {fallback_reason}");
        *ENC_FALLBACK.lock().unwrap() = Some(fallback_reason.trim_end_matches("; ").to_string());
    }
    *ENC_RATE_CONTROL.lock().unwrap() = Some(enc.rate_control.to_string());

    let (tx, rx) = sync_channel::<FrameJob>(2);
    let (out_tx, out_rx) = std::sync::mpsc::channel::<EncodedPacket>();
    // T-P3B-07：共享注册表的 Sender 克隆在 move 闭包之前取（out_tx 本体随 worker）。
    let out_tx_shared = out_tx.clone();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_worker = stop.clone();
    let worker = std::thread::Builder::new()
        .name("share-enc".into())
        .spawn(move || {
            let mut enc = enc;
            let mut errs = 0u64;
            let mut submitted = 0u64;
            let started = Instant::now();
            let mut stall_warned = false;
            while !stop_worker.load(Ordering::Relaxed) {
                let job = match rx.recv_timeout(Duration::from_millis(100)) {
                    Ok(j) => j,
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                };
                let FrameJob { buf, pts_us, capture_ts_us, force_key } = job;
                let res =
                    unsafe { enc.encode_nv12(f, &buf, pts_us, capture_ts_us, force_key, TrackKind::Quality, &out_tx) };
                submitted += 1;
                if let Err(e) = res {
                    errs += 1;
                    if errs <= 5 {
                        eprintln!("[screenshare] 编码错误: {e}");
                        *ENC_LAST_ERROR.lock().unwrap() = Some(format!("encode: {e}"));
                    }
                    ENC_ENCODE_ERRORS.fetch_add(1, Ordering::Relaxed);
                }
                // 兜底：编码器接受了帧却长时间不吐包 = 静默黑屏（MF quality 模式
                // 实测如此）。必须显式报错，让上层看到 lastError，而不是一直黑屏。
                if !stall_warned
                    && ENC_QUALITY_FRAMES.load(Ordering::Relaxed) == 0
                    && submitted >= 30
                    && started.elapsed() >= Duration::from_secs(8)
                {
                    stall_warned = true;
                    let msg = format!(
                        "{} 已提交 {submitted} 帧，8s 内无任何输出（编码器不回包，避免静默黑屏）",
                        enc.codec
                    );
                    eprintln!("[screenshare] 编码卡死: {msg}");
                    *ENC_LAST_ERROR.lock().unwrap() = Some(msg);
                }
                return_buf(buf);
            }
            eprintln!("[screenshare] 编码 worker 退出（已处理 {} 帧）", ENC_QUALITY_FRAMES.load(Ordering::Relaxed));
        })
        .ok()?;

    *OUT_QUEUE.lock().unwrap() = Some(out_rx);
    // T-P3B-07：共享发送端注册表随新 channel 刷新（motion worker 每帧现取，
    // quality 重开（切档/ABR bitrate）后 motion 包继续流入新 OUT_QUEUE）。
    *ENCODER_OUT_TX.lock().unwrap() = Some(out_tx_shared);
    *ENC_JOB_TX.lock().unwrap() = Some(tx);
    *ENC_BACKEND.lock().unwrap() = Some(codec_name.clone());
    *ENC_PROFILE_INFO.lock().unwrap() = Some(profile);
    *ENC_SRC_DIMS.lock().unwrap() = (src_w, src_h);
    ENC_HARDWARE.store(hardware, Ordering::Relaxed);
    ENC_MF.store(codec_name == MF_CODEC, Ordering::Relaxed);
    ENC_START_MS.store(
        if was_running && prev_start_ms > 0 { prev_start_ms } else { now_ms() },
        Ordering::Relaxed,
    );
    ENC_RUNNING.store(true, Ordering::Relaxed);
    *ENC_STATE.lock().unwrap() = Some(EncoderState {
        stop,
        handle: Some(worker),
        codec: codec_name.clone(),
        src_w,
        src_h,
    });
    // T-P3B-07：quality 重开成功后按「进入本函数前的意图」重建 motion worker。
    // 失败不阻断 quality（motion 编码器可独立失败，记 last_error 供诊断）。
    if motion_was && motion_start_worker(f).is_none() {
        MOTION_ENABLED.store(false, Ordering::Relaxed);
        eprintln!("[screenshare] motion 轨重开失败（quality 保持运行）");
    }
    Some(codec_name)
}

/// task-204：发布线程收到 PLI（取走 take_keyframe_request）后调用；
/// 只对下一次真正送编的帧生效并立即清零，不允许常开（常开会每帧 IDR 爆码率）。
pub fn request_keyframe() {
    FORCE_KEY_PENDING.store(true, Ordering::Release);
}

/// T-P3B-08：per-track 关键帧请求（与 T-P3B-07/08 协商接口，卡面 ③）。
/// track="quality" → FORCE_KEY_PENDING（既有 PLI 语义）；
/// track="motion" → MOTION_KEY_PENDING（screen-smooth 轨观看端 PLI 直达双投段）。
/// 未知轨名返回 false（诊断用）。
pub fn request_keyframe_track(track: &str) -> bool {
    match track {
        "quality" => {
            request_keyframe();
            true
        }
        "motion" => {
            MOTION_KEY_PENDING.store(true, Ordering::Release);
            true
        }
        _ => false,
    }
}

// ===== T-P3B-07：动态双轨——720p60 运动轨按需启停（编码半部）=====
// 应用层 simulcast 的编码侧：motion 轨固定 PROFILE_SMOOTH60（720p60 2.0M/2.5M），
// 在 start_impl 之外独立持有第二个 TrackEncoder + sync_channel(2) + worker 线程，
// 与 quality 轨共用降级链/QualityTune 选择逻辑与同一个 OUT_QUEUE 接收端
//（EncodedPacket.track 分流，publish 侧 T-P3B-08 接真路由）。

/// motion 轨编码器开档：复用与 start_impl 同构的降级链 + QualityTune 逻辑
///（NVENC→QSV→AMF→h264_mf；硬编先 CQ 后 BitrateOnly）。强制软编
///（RRT_SS_FORCE_SW=1）同样只允许 h264_mf。失败返回 Err（诊断串）。
/// 成功返回 (TrackEncoder, codec_name, is_mf)——is_mf 供 ENC_MOTION_MF 预热判定。
fn motion_open_encoder(f: &Ffm) -> Result<(TrackEncoder, String, bool), String> {
    let profile = motion_profile();
    let forced_sw = force_software();
    let order: Vec<&'static str> = if forced_sw {
        vec![MF_CODEC]
    } else {
        vec!["h264_nvenc", "h264_qsv", "h264_amf", MF_CODEC]
    };
    let mut fallback_reason = String::new();
    for codec in &order {
        if !has_encoder(f, codec) {
            fallback_reason.push_str(&format!("{codec}: 未编译/不可用; "));
            continue;
        }
        let hardware = matches!(*codec, "h264_nvenc" | "h264_qsv" | "h264_amf");
        let tunes: Vec<QualityTune> = match *codec {
            "h264_mf" => vec![QualityTune::BitrateOnly],
            "h264_nvenc" | "h264_qsv" | "h264_amf" => {
                vec![QualityTune::Cq, QualityTune::BitrateOnly]
            }
            _ => vec![QualityTune::BitrateOnly],
        };
        for tune in tunes {
            match unsafe {
                TrackEncoder::open(
                    f,
                    EncoderSpec {
                        codec,
                        width: profile.width,
                        height: profile.height,
                        fps: profile.fps,
                        target_kbps: profile.target_kbps,
                        max_kbps: profile.max_kbps,
                        tune,
                        hardware,
                        // 运动内容档：低延迟参数表 + 短 GOP（g=fps，1s IDR）。
                        content_kind: ContentKind::Motion,
                    },
                )
            } {
                Ok(enc) => {
                    eprintln!(
                        "[screenshare] motion 编码器就绪: {} profile={} content=motion gop 对齐 fps={}（g={}）",
                        enc.params_summary(),
                        profile.name,
                        profile.fps,
                        gop_for_fps(profile.fps, ContentKind::Motion).0
                    );
                    let name = (*codec).to_string();
                    let is_mf = name == MF_CODEC;
                    return Ok((enc, name, is_mf));
                }
                Err(e) => {
                    let msg = format!("{codec} ({tune:?}) motion 打开失败: {e}");
                    eprintln!("[screenshare] 编码器诊断: {msg}");
                    fallback_reason.push_str(&msg);
                    fallback_reason.push(';');
                }
            }
        }
    }
    Err(format!("motion 无可用编码器（尝试顺序 {order:?}）：{fallback_reason}"))
}

/// 启动 motion worker 线程（encoder 打开 + 队列 + 线程组装），写入 MOTION_STATE。
/// 返回 Some(()) 成功；None 失败（调用方负责清 MOTION_ENABLED/记诊断）。
/// `f` 必须 'static（FFM 注册表里的引用即 static，闭包要带它进线程）。
fn motion_start_worker(f: &'static Ffm) -> Option<()> {
    let (mut enc, codec_name, is_mf) = motion_open_encoder(f).ok()?;
    ENC_MOTION_MF.store(is_mf, Ordering::Relaxed);
    let (tx, rx) = sync_channel::<FrameJob>(2);
    let stop = Arc::new(AtomicBool::new(false));
    let stop_worker = stop.clone();
    let handle = std::thread::Builder::new()
        .name("share-enc-motion".into())
        .spawn(move || {
            let mut errs = 0u64;
            while !stop_worker.load(Ordering::Relaxed) {
                let job = match rx.recv_timeout(Duration::from_millis(100)) {
                    Ok(j) => j,
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                };
                let FrameJob { buf, pts_us, capture_ts_us, force_key } = job;
                // 每帧现取共享 OUT 发送端：quality 重开（切档/ABR）会重建 channel，
                // 持旧 Sender 快照会静默丢包（Receiver 已换，旧 channel 无人收）。
                let out = ENCODER_OUT_TX.lock().unwrap().clone();
                let res = match out {
                    Some(out) => unsafe {
                        enc.encode_nv12(f, &buf, pts_us, capture_ts_us, force_key, TrackKind::Motion, &out)
                    },
                    None => Err("OUT 发送端未注册（quality 未运行）".to_string()),
                };
                if let Err(e) = res {
                    errs += 1;
                    if errs <= 5 {
                        eprintln!("[screenshare] motion 编码错误: {e}");
                    }
                    ENC_ENCODE_ERRORS.fetch_add(1, Ordering::Relaxed);
                }
                return_buf(buf);
            }
            eprintln!(
                "[screenshare] motion 编码 worker 退出（motion 帧数 {}）",
                ENC_SMOOTH_FRAMES.load(Ordering::Relaxed)
            );
        })
        .ok()?;
    *MOTION_STATE.lock().unwrap() = Some(MotionState { stop, handle: Some(handle), tx });
    eprintln!("[screenshare] motion worker 就绪（后端 {codec_name}）");
    Some(())
}

/// motion 轨启停（内部）：启动=开编码器+worker；停止=置 stop+join+清态。
/// enable=true 但 quality 未运行时拒绝（motion 依附 quality 会话存在）。
/// 已开启时重复 enable=true 返回 true（幂等）；worker 崩溃后自动重建。
fn set_motion_track(enabled: bool) -> bool {
    if !enabled {
        let state = MOTION_STATE.lock().unwrap().take();
        MOTION_ENABLED.store(false, Ordering::Relaxed);
        ENC_MOTION_MF.store(false, Ordering::Relaxed);
        // T-P3B-08：清残留 per-track PLI（unpublish 竞态时发布线程可能已置位；
        // 不清会悬挂到下次开启首帧误触发 IDR）。
        MOTION_KEY_PENDING.store(false, Ordering::Release);
        if let Some(s) = state {
            s.stop.store(true, Ordering::Relaxed);
            if let Some(h) = s.handle {
                let _ = h.join();
            }
        }
        return true;
    }
    if !ENC_RUNNING.load(Ordering::Relaxed) {
        eprintln!("[screenshare] motion 启动被拒：quality 编码未运行");
        return false;
    }
    {
        let st = MOTION_STATE.lock().unwrap();
        if st.is_some() && MOTION_ENABLED.load(Ordering::Relaxed) {
            return true; // 已开启，幂等
        }
    }
    let f = match *FFM.lock().unwrap() {
        Some(f) => f,
        None => return false,
    };
    match motion_start_worker(f) {
        Some(()) => {
            MOTION_ENABLED.store(true, Ordering::Relaxed);
            eprintln!(
                "[screenshare] motion 轨开启：{}x{}@{} target={}kbps max={}kbps（独立节流最低 {}fps）",
                PROFILE_SMOOTH60.width,
                PROFILE_SMOOTH60.height,
                PROFILE_SMOOTH60.fps,
                PROFILE_SMOOTH60.target_kbps,
                PROFILE_SMOOTH60.max_kbps,
                MOTION_MIN_FPS
            );
            true
        }
        None => {
            eprintln!("[screenshare] motion 轨开启失败（编码器全链不可用）");
            false
        }
    }
}

/// T-P3B-07：motion 轨按需启停（JS/内容联动驱动）。启停幂等；quality 未运行时
/// 拒绝启动。motion 首帧 force_key 由 worker 侧 per-track sent_any 语义保证
///（motion_start_worker 每次重建 worker 即全新 sent_any=false ⇒ 首帧必 IDR），
/// 配合 T-P3B-06 SPS/PPS 前置中途可解。
#[napi]
pub fn set_motion_track_enabled(enabled: bool) -> bool {
    set_motion_track(enabled)
}

/// task-204 调试验证钩子：显式置位一次关键帧请求（仅 env RRT_SS_KEYFRAME_DEBUG=1 时可用）。
/// 生产链路走 publish.rs 的 PLI 取走逻辑；本钩子只用于本地「请求 → 真 IDR」取证。
#[napi]
pub fn debug_request_keyframe() -> bool {
    if std::env::var("RRT_SS_KEYFRAME_DEBUG").ok().as_deref() != Some("1") {
        return false;
    }
    request_keyframe();
    true
}

/// T-P3A-06：主进程切档编排用——startPublish 协商完成后的下一帧强制 IDR。
///
/// 切档 stop→start 重建编码器后，编码器首帧（sent_any=false ⇒ 强制 IDR）往往在
/// publish 轨道协商完成**之前**产生，被 capture_encoded_frame 拒收（dropped）；
/// 协商完成后只能等 key_iv 周期（动态 2s / 静态 5s）或观看端 PLI 往返，观看端
/// 黑屏实测 3-4.8s（>2s 门槛）。startPublish 返回后由主进程显式补一次关键帧
/// 请求，把「新轨首个可解码帧」从周期 IDR 提前到下一帧回调（≈16-80ms）。
/// 语义与 PLI 相同（FORCE_KEY_PENDING 一次性消费，不常开）。
#[napi]
pub fn request_keyframe_now() {
    request_keyframe();
}

// ===== T-P3B-05：ABR——libwebrtc take_rate_control_request → 编码参数自适应 =====
// 发布线程 poll 到 EncodedRateControl{target_bitrate_bps, framerate_fps} 后：
// - 帧率类：set_abr_fps_cap 只压 feed_capture_pixels 的 target_fps 上限（不重开）；
// - 码率类：apply_abr_bitrate 复用 start_impl 重开编码器（码率是 x264/硬编
//   av_opt，只能重建；「只切参数不重开」约束约束的是内容态切换，见 T-P3B-10）。
// 决策纯函数（abr_video_cap_kbps/abr_should_adjust/AbrDecider）供单测钉语义。

/// 音频预留（kbps）：Opus 64k + 冗余；常量化便于调。
pub const AUDIO_RESERVE_KBPS: u32 = 128;
/// 视频码率硬上限（kbps）：超过即截断（上行总预算保护）。
pub const ABR_VIDEO_CAP_MAX_KBPS: u32 = 8_000;
/// 迟滞阈值：目标码率相对当前生效值变化超过 20% 才动（防抖动重开）。
pub const ABR_HYSTERESIS_NUM: u32 = 4; // 4/5 = 0.8, 6/5 = 1.2
pub const ABR_HYSTERESIS_DEN: u32 = 5;
/// ABR 消费预热窗（ms）：发布刚建立时 libwebrtc 的 REMB/TWCC 估计处于冷启动
/// 高位探底阶段（实测可从 ~10Mbps 一路下探到稳态 ~3Mbps），这段样本只记录
/// （abr_last_target）不消费——否则快降路径把爬坡误当拥塞，触发码率重开风暴
/// （P3B-05 台架实测 37s/113 次重开的根因）。第二轮台架复跑发现 15s 不够：
/// 重开探针回声在 15-30s 仍有 3 次重开，加长到 45s（>37s 探底期+余量）。
pub const ABR_WARMUP_MS: u64 = 45_000;
/// ABR 重开冷却窗（ms）：任一方向放行（重开编码器）后，该时长内的样本只记录
/// 不消费。重开本身会让 libwebrtc 重新探测，REMB 出现鞭击回声（第二轮台架实测：
/// t≈80s 10 秒内 3 连开、t≈185s 降+升回声对，编码器码率在 1072/2036/2272 间
/// 跳变不收敛）——冷却窗切断「重开→探针→误判→再重开」的反馈环。
pub const ABR_REOPEN_COOLDOWN_MS: u64 = 30_000;
/// 降确认持久性间隔（ms）：越下带放行要求两个越下带样本间隔 ≥ 此值。
/// 瞬时塌陷毛刺（静态桌面 TWCC 周期性塌陷）两个样本间隔远小于 3s，
/// 永不放行；真实拥塞是持续状态，样本间隔自然 ≥3s。
pub const ABR_DOWN_MIN_GAP_MS: u64 = 3_000;

/// ABR 消费预热窗判定（纯函数）：发布开始后 elapsed_ms 是否仍在预热窗内。
pub fn abr_in_warmup(elapsed_ms: u64) -> bool {
    elapsed_ms < ABR_WARMUP_MS
}

/// 映射规则（纯函数）：video_cap = min(8000, target_kbps × 0.8 − 128)，下限 200。
/// libwebrtc 的 target_bitrate_bps 是整条连接的上行预算；×0.8 留重传/FEC 头开销，
/// −128 为共享音频预留。
pub fn abr_video_cap_kbps(target_bitrate_bps: u64) -> u32 {
    let kbps = (target_bitrate_bps / 1000) as u32;
    let scaled = ((kbps as u64) * 8 / 10) as u32;
    scaled
        .saturating_sub(AUDIO_RESERVE_KBPS)
        .clamp(200, ABR_VIDEO_CAP_MAX_KBPS)
}

/// 迟滞判定（纯函数）：new 相对 cur 变化超出 [0.8, 1.2] 才算需要调整。
pub fn abr_should_adjust(cur: u32, new: u32) -> bool {
    if cur == 0 {
        return true;
    }
    let lo = (cur as u64) * (ABR_HYSTERESIS_NUM as u64) / (ABR_HYSTERESIS_DEN as u64);
    let hi = (cur as u64) * (6) / (ABR_HYSTERESIS_DEN as u64);
    !(new as u64 >= lo && new as u64 <= hi)
}

/// ABR 决策状态机（发布线程持有，单线程消费）：迟滞内不动 + 慢升 + 持久性降确认
/// + 塌底保护 + 重开冷却窗。
///
/// 基线 `current_kbps` 不是「上一个样本」，而是「当前生效码率」：
/// - 带内样本（[0.8, 1.2]×cur）：完全不动基线、不触发（迟滞本意——
///   20% 内的抖动连基线都不挪，否则锯齿爬升会逐格漏过迟滞带）。
/// - 越下带（<0.8×cur）：需两个越下带样本、间隔 ≥ABR_DOWN_MIN_GAP_MS（3s）
///   才生效（持久性降确认——静态桌面几乎零码率时 TWCC 估计会周期性塌陷出
///   瞬时毛刺，毫秒级采样下「连续 2 样本」挡不住；真实拥塞是持续状态，
///   样本间隔自然拉长，3s 间隔不损失时效）。
/// - 塌底（<ABR_COLLAPSE_KBPS 且 cur 远高于它）：直接忽略，不计数不建基线
///   （静态零流量下 REMB 可塌到映射下限 200，据此重开等于把码率钉死在底）。
/// - 越上带（>1.2×cur）：需连续 `up_confirm` 个越上带样本才生效（慢升——
///   拥塞恢复往往暂态，任何一步回落即清计数）。
/// - 冷却窗：任一方向放行（重开编码器）后 ABR_REOPEN_COOLDOWN_MS（30s）内
///   全部样本只记录不消费——重开探针回声期（REMB 鞭击）不做决策，
///   切断「重开→探针→误判→再重开」反馈环（P3B-05 第二轮台架实测根因）。
#[derive(Debug, Default)]
pub struct AbrDecider {
    /// 当前生效码率（kbps；0=未知，首样本直接采纳建基线）。
    pub current_kbps: u32,
    /// 越上带连续样本计数。
    up_streak: u32,
    /// 慢升确认所需连续越上带样本数。
    up_confirm: u32,
    /// 越下带样本计数（持久性降确认：配 last_down_ms 判间隔）。
    down_count: u32,
    /// 上一个越下带样本的时间戳（调用方时钟，ms；0=无）。
    last_down_ms: u64,
    /// 上次放行（重开）的时间戳（调用方时钟，ms；0=从未）。
    last_action_ms: u64,
    /// 持续塌底样本计数（≥ABR_COLLAPSE_SUSTAIN_COUNT 判真拥塞放行）。
    collapse_streak: u32,
}

/// 塌底判定阈值（kbps）：目标低于它且当前生效值远高（≥3×）时视为估计塌陷。
/// 映射下限是 200；真实 2Mbps 弱网的映射目标 ~1472——cur=2272（P3B-05 台架稳态）
/// 即满足 3× 保护，而 cur=1400（真实拥塞）不满足、塌底当真拥塞处理。
pub const ABR_COLLAPSE_KBPS: u32 = 500;
/// 持续塌底放行阈值（连续样本数）：塌底样本连续出现达到该数即判真拥塞、放行降码率。
/// 第三轮弱网台架实证（200kbit 限速 40s）：SFU 在持续积压下把 REMB 直接压到映射
/// 下限 200 并保持——单样本塌底保护把真拥塞也忽略了（reo 不动）。毛刺是零星单样本，
/// 真拥塞每个样本都塌底；4 连判别下毛刺凑不齐、真拥塞必放行。
pub const ABR_COLLAPSE_SUSTAIN_COUNT: u32 = 4;

impl AbrDecider {
    pub fn new(up_confirm: u32) -> Self {
        Self { current_kbps: 0, up_streak: 0, down_count: 0, last_down_ms: 0, last_action_ms: 0, collapse_streak: 0, up_confirm: up_confirm.max(1) }
    }

    /// 喂入一个映射后的目标码率（now_ms = 调用方单调时钟，ms），
    /// 返回 Some(生效值) = 需要调整（apply 由调用方执行）。
    /// 返回 None = 维持现状（含带内样本/毛刺/冷却窗）。喂入后内部状态自更新。
    pub fn feed(&mut self, target_kbps: u32, now_ms: u64) -> Option<u32> {
        let cur = self.current_kbps;
        if cur == 0 {
            // 首样本只建基线，不触发调整。
            self.current_kbps = target_kbps;
            self.up_streak = 0;
            self.down_count = 0;
            return None;
        }
        // 冷却窗：上次放行后 ABR_REOPEN_COOLDOWN_MS 内只记录不决策
        // （重开探针回声期，REMB 鞭击不可信）。
        if self.last_action_ms != 0 && now_ms.saturating_sub(self.last_action_ms) < ABR_REOPEN_COOLDOWN_MS {
            self.up_streak = 0;
            self.down_count = 0;
            return None;
        }
        if target_kbps < ABR_COLLAPSE_KBPS && cur >= ABR_COLLAPSE_KBPS.saturating_mul(3) {
            // 塌底：先累计连续塌底数；连续 ≥ABR_COLLAPSE_SUSTAIN_COUNT 判真拥塞放行
            // （毛刺零星凑不齐；SFU 持续积压时每样本都塌底必凑齐——弱网台架实证）。
            self.up_streak = 0;
            self.collapse_streak += 1;
            if self.collapse_streak >= ABR_COLLAPSE_SUSTAIN_COUNT {
                self.collapse_streak = 0;
                self.down_count = 0;
                self.current_kbps = target_kbps;
                self.last_action_ms = now_ms;
                return Some(target_kbps);
            }
            return None;
        }
        self.collapse_streak = 0;
        if target_kbps as u64 >= (cur as u64) * (ABR_HYSTERESIS_NUM as u64) / (ABR_HYSTERESIS_DEN as u64)
            && target_kbps as u64 <= (cur as u64) * 6 / (ABR_HYSTERESIS_DEN as u64)
        {
            // 带内：基线不动、双向计数清零（迟滞防抖的核心：不挪基线）。
            self.up_streak = 0;
            self.down_count = 0;
            return None;
        }
        if target_kbps < cur {
            // 越下带：持久性降确认——两个越下带样本间隔 ≥ABR_DOWN_MIN_GAP_MS
            // 才放行；间隔过短视为毛刺，只更新锚点不触发。
            self.up_streak = 0;
            if self.down_count == 0 {
                self.down_count = 1;
                self.last_down_ms = now_ms;
                return None;
            }
            let gap = now_ms.saturating_sub(self.last_down_ms);
            if gap >= ABR_DOWN_MIN_GAP_MS {
                self.down_count = 0;
                self.last_down_ms = 0;
                self.current_kbps = target_kbps;
                self.last_action_ms = now_ms;
                return Some(target_kbps);
            }
            // 间隔不足：保持 down_count=1、last_down_ms 不挪（等更晚样本拉间距）。
            return None;
        }
        // 越上带：累计连续样本，够 up_confirm 才放行（慢升）。
        self.down_count = 0;
        self.up_streak += 1;
        if self.up_streak >= self.up_confirm {
            self.up_streak = 0;
            self.current_kbps = target_kbps;
            self.last_action_ms = now_ms;
            return Some(target_kbps);
        }
        None
    }
}

/// 当前生效的 ABR 帧率上限（0=无上限）。
pub fn abr_fps_cap() -> u32 {
    ABR_FPS_CAP.load(Ordering::Relaxed)
}

/// T-P3B-05：ABR 帧率类调整——只压 feed_capture_pixels 的 target_fps 上限，
/// 不重开编码器。cap=0 解除限制。clamp 到 [5, profile.fps]。
pub fn set_abr_fps_cap(cap: u32) {
    // 台架环境缺陷最小修复（T-P41-03 记档）：同机双客户端资源竞争下接收端
    // REMB 低估 → ABR fps_cap 只压不升（round10/11 实证 cap=5/7，发布物理上
    // 到不了 25fps 判据）。RRT_ABR_DISABLE=1 时忽略帧率类调整；默认不设=
    // 产品行为不变。
    if std::env::var("RRT_ABR_DISABLE").ok().as_deref() == Some("1") {
        return;
    }
    let eff = if cap == 0 {
        0
    } else {
        let pmax = ENC_PROFILE_INFO
            .lock()
            .unwrap()
            .map(|p| p.fps)
            .unwrap_or(30);
        cap.clamp(5, pmax)
    };
    ABR_FPS_CAP.store(eff, Ordering::Relaxed);
    PUB_ABR_ADJUSTS.fetch_add(1, Ordering::Relaxed);
    eprintln!("[screenshare] ABR fps_cap -> {eff}（0=解除）");
}

/// T-P3B-05：ABR 码率类调整——按新 target/max 重开编码器（复用 start_impl，
/// 与 set_share_profile 同路径：stop→start 重建，不泄漏线程/缓冲；衔接帧由
/// stop 后 sent_any=false 首帧自然 IDR 保证，不动 PTS 锚定逻辑）。
/// 返回 false = 未运行或重开失败。
pub fn apply_abr_bitrate(target_kbps: u32, max_kbps: u32) -> bool {
    // 台架环境缺陷最小修复（T-P41-03 记档）：同 RRT_ABR_DISABLE 口径，忽略
    // 码率类重开（round11 实证 1800→893kbps 重开把 measuredFps 拖到 13.7）。
    if std::env::var("RRT_ABR_DISABLE").ok().as_deref() == Some("1") {
        return false;
    }
    // MF 软编预热期禁重开：MFT 首包前有 ~16 帧内部缓冲，预热期重开会把首包
    // 再推 12s+（用户视角黑屏延长）。预热完成（首包产出）后才允许码率重开。
    if ENC_MF.load(Ordering::Relaxed) && ENC_QUALITY_FRAMES.load(Ordering::Relaxed) == 0 {
        eprintln!("[screenshare] ABR bitrate 重开被拒：h264_mf 预热期（首包未产出）");
        return false;
    }
    let (src_w, src_h, backend, mut profile) = {
        let guard = ENC_STATE.lock().unwrap();
        match guard.as_ref() {
            Some(s) => (
                s.src_w,
                s.src_h,
                Some(s.codec.clone()),
                match *ENC_PROFILE_INFO.lock().unwrap() {
                    Some(p) => p,
                    None => return false,
                },
            ),
            None => return false,
        }
    };
    let old = (profile.target_kbps, profile.max_kbps);
    // 分辨率/帧率/内容档不变，只改码率两参；保持 name 便于统计对账。
    profile.target_kbps = target_kbps.clamp(200, ABR_VIDEO_CAP_MAX_KBPS);
    profile.max_kbps = max_kbps.clamp(profile.target_kbps, ABR_VIDEO_CAP_MAX_KBPS + 1_000);
    let ok = start_impl(src_w, src_h, backend, profile).is_some();
    if ok {
        PUB_ABR_REOPENS.fetch_add(1, Ordering::Relaxed);
        PUB_ABR_ADJUSTS.fetch_add(1, Ordering::Relaxed);
        // KV-2601：热重开换 SPS/PPS（台架实证 51↔50 字节），观看端解码器在本轨
        // 不重初始化 → 后续 delta 全部失同步伪影。重开帧首帧虽 sent_any=false 带
        // force_key，但 qsv-icq 忽略 pict_type=I 时 IDR 会缺席；置位 T-P3B-04
        // 兜底 pending：下一帧绕抑制/节流并带 pict_type=I 重试（本文件 feed 侧
        // idr_pending_gate 联动），直到 worker saw_key 解除。首屏链三重保险
        // （首帧 force_key / 本置位 / forced_idr=1）互不依赖。
        FORCE_IDR_PENDING.store(true, Ordering::Release);
        eprintln!(
            "[screenshare] ABR bitrate {}->{}kbps（max {}->{}）重开编码器完成",
            old.0, profile.target_kbps, old.1, profile.max_kbps
        );
    } else {
        eprintln!("[screenshare] ABR bitrate 重开失败（编码器保持旧参数）");
    }
    ok
}

/// ABR 统计（供 PublishStats/EncodeStats 汇总）。
pub fn abr_stats() -> (u64, u64) {
    (
        PUB_ABR_ADJUSTS.load(Ordering::Relaxed),
        PUB_ABR_REOPENS.load(Ordering::Relaxed),
    )
}

/// T-P3B-08：motion 轨标称预算（kbps）——ABR「两轨合计预算」口径下发布线程
/// 从 video cap 中为 motion 轨预留的份额（卡面 ③）。motion 未开启时为 0
///（单轨预算口径与 T-P3B-05 完全一致，不回归）。
pub fn motion_track_budget_kbps() -> u32 {
    if MOTION_ENABLED.load(Ordering::Relaxed) {
        PROFILE_SMOOTH60.target_kbps
    } else {
        0
    }
}

/// T-P3B-08：motion 轨编码是否在跑（发布线程判断 smooth 轨是否该订/喂帧）。
pub fn motion_track_running() -> bool {
    MOTION_ENABLED.load(Ordering::Relaxed)
}

/// 启动编码（兼容旧签名，默认档位 detail=1080p30 单轨）。
#[napi]
pub fn start_encode(src_width: u32, src_height: u32, backend: Option<String>) -> Option<String> {
    start_impl(src_width, src_height, backend, profile_from_env())
}

/// 启动编码（兼容旧接口）。
/// mode: "dual" 使用默认档位（单轨）；"smooth-only" 使用 720p 档。
#[napi]
pub fn start_encode_with_mode(src_width: u32, src_height: u32, backend: Option<String>, mode: String) -> Option<String> {
    let profile = if mode == "smooth-only" { PROFILE_SMOOTH } else { profile_from_env() };
    start_impl(src_width, src_height, backend, profile)
}

/// 启动编码并显式指定档位（P3-2；JS 接线前可通过 RRT_SHARE_PROFILE 或本接口切换）。
#[napi]
pub fn start_encode_with_profile(
    src_width: u32,
    src_height: u32,
    backend: Option<String>,
    profile: Option<String>,
) -> Option<String> {
    let p = match profile.as_deref() {
        Some(name) => match profile_by_name(name) {
            Some(p) => p,
            None => {
                *ENC_LAST_ERROR.lock().unwrap() = Some(format!("未知档位: {name}"));
                eprintln!("[screenshare] 未知档位 {name}，拒绝启动（Fail-Fast）");
                return None;
            }
        },
        None => profile_from_env(),
    };
    start_impl(src_width, src_height, backend, p)
}

/// 启动编码并显式指定档位参数（P3-4 主入口）。
///
/// `params` 为空时退化为旧行为（等价 `start_encode`）；`src_width/src_height` 是
/// **采集源尺寸**，编码输出尺寸由 `params.width/height` 决定（内部做缩放）。
/// 切档复用 `start_impl`（stop→start 重建编码器），不会泄漏线程/缓冲。
#[napi]
pub fn start_encode_with_params(
    src_width: u32,
    src_height: u32,
    backend: Option<String>,
    params: Option<ShareParams>,
) -> Option<String> {
    match params {
        Some(p) => {
            let profile = profile_from_params(&p);
            eprintln!(
                "[screenshare] startEncodeWithParams src={}x{} out={}x{}@{}fps target={}kbps max={}kbps",
                src_width, src_height, profile.width, profile.height, profile.fps,
                profile.target_kbps, profile.max_kbps
            );
            start_impl(src_width, src_height, backend, profile)
        }
        None => start_impl(src_width, src_height, backend, profile_from_env()),
    }
}

/// 运行中切换档位：重建编码器（分辨率/帧率/码率真实变化，不是只改统计）。
#[napi]
/// T-P42-05：置加密房 IDR 重写开关（NAE 会话启动时调；会话收尾清）。
pub fn set_e2ee_slice_rewrite(enabled: bool) {
    ENC_E2EE_REWRITE.store(enabled, Ordering::Relaxed);
}

/// 重写计数（诊断/JSONL）。
pub fn e2ee_slice_rewrites() -> u64 {
    ENC_E2EE_REWRITTEN.load(Ordering::Relaxed)
}

pub fn set_share_profile(profile: String) -> bool {
    let p = match profile_by_name(&profile) {
        Some(p) => p,
        None => {
            *ENC_LAST_ERROR.lock().unwrap() = Some(format!("未知档位: {profile}"));
            eprintln!("[screenshare] 拒绝切换到未知档位 {profile}");
            return false;
        }
    };
    let (src_w, src_h, backend) = {
        let guard = ENC_STATE.lock().unwrap();
        match guard.as_ref() {
            Some(s) => (s.src_w, s.src_h, Some(s.codec.clone())),
            None => return false,
        }
    };
    start_impl(src_w, src_h, backend, p).is_some()
}

/// 停止编码。
#[napi]
pub fn stop_encode() {
    // T-P3B-07：quality 停止连带停 motion（先取 motion 态 join，再清全局开关；
    // start_impl 的 stop_encode→motion 重建由 motion_was 意图恢复）。
    let motion = MOTION_STATE.lock().unwrap().take();
    MOTION_ENABLED.store(false, Ordering::Relaxed);
    ENC_MOTION_MF.store(false, Ordering::Relaxed);
    MOTION_KEY_PENDING.store(false, Ordering::Release);
    if let Some(s) = motion {
        s.stop.store(true, Ordering::Relaxed);
        if let Some(h) = s.handle {
            let _ = h.join();
        }
    }
    *ENCODER_OUT_TX.lock().unwrap() = None;
    let state = ENC_STATE.lock().unwrap().take();
    ENC_RUNNING.store(false, Ordering::Relaxed);
    *ENC_JOB_TX.lock().unwrap() = None;
    if let Some(s) = state {
        s.stop.store(true, Ordering::Relaxed);
        if let Some(h) = s.handle {
            let _ = h.join();
        }
    }
    *OUT_QUEUE.lock().unwrap() = None;
    *ENC_BACKEND.lock().unwrap() = None;
    *ENC_RATE_CONTROL.lock().unwrap() = None;
    ENC_HARDWARE.store(false, Ordering::Relaxed);
    ENC_MF.store(false, Ordering::Relaxed);
    *ENC_PROFILE_INFO.lock().unwrap() = None;
    *ENC_SRC_DIMS.lock().unwrap() = (0, 0);
    FREE_BUFS.lock().unwrap().clear();
    *CAP_CTX.lock().unwrap() = None;
}

/// 采集回调入口（零拷贝）：`ptr` 为 BGRA 帧首地址，`stride` 为行跨度（字节）。
/// `capture_ts_us` 是采集侧时间戳（wall-clock µs），编码器 PTS 与发布 PTS 都以它为源。
/// 只做变化检测 + sws 转 NV12 + 投递；H.264 编码在 worker 线程。
/// R10：帧率节流判定（纯函数，供单测钉死语义）。
/// 常规路径：上一帧已发出且距其不足 `min_iv`（含 25% 容差）则跳过；
/// 第 4 参 `key_pending`：PLI pending **或** T-P3B-04 GOP=1 兜底 pending
/// （FORCE_IDR_PENDING）均即时放行——观看端关键帧请求与兜底 IDR 都不得等节流窗。
/// 首帧（`sent_any=false`）永不跳过。
fn should_skip_frame(sent_any: bool, since_emit: Duration, min_iv: Duration, key_pending: bool) -> bool {
    sent_any && !key_pending && since_emit < min_iv
}

// ===== T-P3B-06：SPS/PPS extradata——关键帧 Annex-B 自含 NAL 7/8 =====
// libwebrtc 0.3.44 EncodedVideoFrame 无 extradata 字段（容器级通道不存在），
// 中途入会的观看端只能从首个关键帧 payload 拿参数集；若编码器把 SPS/PPS 只放
// extradata（FFmpeg 硬编常见），首个关键帧就是纯 IDR 裸帧 → 观看端 30s 不出画。
// 策略：关键帧缺 NAL 7/8 时把缓存前置；含 7/8 时刷新缓存。纯函数供单测钉语义。

/// 按 Annex-B 起始码（00 00 00 01 / 00 00 01）切 NAL，返回 (起始码长, NAL 体) 序列。
/// 纯函数：输入任意切片，容错非起始码垃圾前缀（跳到首个起始码）。
fn annexb_split(data: &[u8]) -> Vec<(usize, &[u8])> {
    let mut nals = Vec::new();
    let mut i = 0usize;
    // 找第一个起始码
    while i + 2 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            break;
        }
        i += 1;
    }
    if i + 2 >= data.len() {
        return nals;
    }
    let mut sc_len = 3usize;
    if i > 0 && data[i - 1] == 0 {
        // 4 字节起始码（i 指向 00 00 01 的最后 0 前一位已在 data[i-1]==0）
        sc_len = 4usize;
    }
    let mut pos = i + 3;
    let mut body_start = i + 3;
    let mut body_sc_len = sc_len;
    while pos + 2 < data.len() {
        if data[pos] == 0 && data[pos + 1] == 0 && data[pos + 2] == 1 {
            nals.push((body_sc_len, &data[body_start..pos - if data[pos - 1] == 0 { 1 } else { 0 }]));
            // 下一个起始码可能扩展为 4 字节
            body_sc_len = if pos > 0 && data[pos - 1] == 0 { 4 } else { 3 };
            body_start = pos + 3;
            pos += 3;
        } else {
            pos += 1;
        }
    }
    if body_start <= data.len() {
        let end = data.len();
        // 去掉末尾 trailing zero（属于下一起始码前导）——保守保留，解码器兼容
        nals.push((body_sc_len, &data[body_start..end]));
    }
    nals
}

/// 切出的 NAL 是否 SPS/PPS（nal_header 首字节 & 0x1F：7=SPS、8=PPS）。
fn nal_types(data: &[u8]) -> Vec<u8> {
    annexb_split(data)
        .iter()
        .filter(|(_, n)| !n.is_empty())
        .map(|(_, n)| n[0] & 0x1F)
        .collect()
}

/// 抽取 data 中的 SPS+PPS 字节（含各自起始码，按流内顺序拼接）；任一缺失返回 None。
fn extract_sps_pps_bytes(data: &[u8]) -> Option<Vec<u8>> {
    let nals = annexb_split(data);
    let mut sps: Option<(usize, usize)> = None; // (start, end) 含起始码
    let mut pps: Option<(usize, usize)> = None;
    let mut cursor = 0usize;
    for (sc_len, n) in &nals {
        let start = cursor;
        let end = cursor + sc_len + n.len();
        cursor = end;
        if n.is_empty() {
            continue;
        }
        match n[0] & 0x1F {
            7 => sps = Some((start, end)),
            8 => pps = Some((start, end)),
            _ => {}
        }
    }
    match (sps, pps) {
        (Some((s0, e0)), Some((s1, e1))) => {
            let (a0, a1, b0, b1) = if s0 <= s1 { (s0, e0, s1, e1) } else { (s1, e1, s0, e0) };
            let mut out = data[a0..a1].to_vec();
            out.extend_from_slice(&data[b0..b1]);
            Some(out)
        }
        _ => None,
    }
}

/// 关键帧 payload 自含化：缺 SPS/PPS 时前置缓存；含时刷新缓存。
/// 返回 true 表示发生过前置（payload 被改写）。
fn ensure_sps_pps(keyframe_payload: &mut Vec<u8>, cache: &mut Option<Vec<u8>>) -> bool {
    let types = nal_types(keyframe_payload);
    let has7 = types.contains(&7);
    let has8 = types.contains(&8);
    if has7 && has8 {
        // 已自含：刷新缓存（编码器参数可能随重开变化，以流内为准）
        if let Some(c) = extract_sps_pps_bytes(keyframe_payload) {
            *cache = Some(c);
        }
        return false;
    }
    if let Some(c) = cache {
        if !c.is_empty() {
            let mut out = c.clone();
            out.extend_from_slice(keyframe_payload);
            *keyframe_payload = out;
            return true;
        }
    }
    false
}

/// 从 AVCodecContext.extradata 抽 SPS/PPS（Annex-B 格式；AVCC 前缀长度格式不在
/// 本项目出现——FFmpeg 硬编输出走 Annex-B 打包器路径）。
/// 安全性：ctx 由 TrackEncoder::open 持有且刚完成分配，extradata 生命周期同 ctx；
/// extradata_size 为非负时 from_raw_parts 界内读取。
unsafe fn extradata_sps_pps(ctx: *mut ff::AVCodecContext) -> Option<Vec<u8>> {
    let ed = (*ctx).extradata;
    if ed.is_null() || (*ctx).extradata_size <= 0 {
        return None;
    }
    let data = std::slice::from_raw_parts(ed, (*ctx).extradata_size as usize);
    extract_sps_pps_bytes(data)
}

/// T-P42-05（DES-20261124-01）：IDR slice header 的 slice_type 重写 7→2（仅加密房）。
///
/// 对冲 rust-sdks#1573：libwebrtc FrameCryptor 解密后交 H.264 解析器找 IDR 参数集，
/// 而 qsv 编码的 IDR slice_type=7（I+所有非参考片段）slice header 明文区不含
/// pic_parameter_set_id，接收侧解密后帧永不进解码器（frames=0 死锁，spike 六轮矩阵
/// 实证，DES-20261122-01）。slice_type=2（I）语义为「全部 slice 是 I slice」，
/// ue(v) 编码 7=0001000(7bit) → 2=011(3bit)，单 slice IDR 语义等价且 bit 流其余位不动。
/// 只改首个 slice NAL（nal_unit_type=5）首 mb_type 前的 slice_type；非加密房零改动。
///
/// 改写安全边界：只动 slice header 头几个 bit（ue(v) 前缀），后续 bit 整体左移，
/// rbsp 尾字节补齐——slice header 之后是熵编码数据，左移不改变解码语义
/// （bit 流是自描述的 ue/se 序列，起点一致即可）—— spike 台架 10/10 joins 实证。
pub fn rewrite_idr_slice_types(payload: &mut Vec<u8>) -> bool {
    // 先把 NAL 体偏移/长度提取成 owned 值（annexb_split 返回借用切片，
    // 重写 payload 前必须终止借用）。
    let idr_nal_offsets: Vec<usize> = annexb_split(payload)
        .iter()
        .filter(|(_, n)| n.len() >= 2 && n[0] & 0x1F == 5)
        .map(|(_, n)| {
            // NAL 体（含 1B nal header）在 payload 内的绝对起点；
            // slice header 从 NAL 头 1B 后开始。
            (unsafe { n.as_ptr().offset_from(payload.as_ptr()) }) as usize
        })
        .collect();
    for body_off in idr_nal_offsets {
        // 读 NAL 体（跳过 1B NAL header）的 bit 流：跳过 first_mb_in_slice ue(v)
        // 后重写 slice_type。
        if let Some(new_payload) = rewrite_slice_type_ue(payload, body_off + 1) {
            *payload = new_payload;
            return true; // 单 slice IDR：只改第一个 slice（qsv/screenshare 恒单 slice）
        }
    }
    false
}

/// 在 `payload[start_bit_area..]`（NAL 体首字节）读 bit 流：跳过 first_mb_in_slice
/// ue(v)，把紧随的 slice_type ue(v) 从 7 重写为 2，返回重写后的完整 payload。
/// bit 读取按 H.264 惯例：字节内 MSB first。
fn rewrite_slice_type_ue(payload: &[u8], start: usize) -> Option<Vec<u8>> {
    // bit 流展开（只展开需要的头部区域：first_mb_in_slice + slice_type 均在首字节附近）
    // ue(v) 解码：数前导 1 前（含）的 0 个数 n，读 n 位后缀。
    let mut bit_pos = start * 8usize; // 绝对 bit 位置
    let read_bit = |p: &mut usize| -> Option<u32> {
        let byte = payload.get(*p / 8)?;
        let bit = (byte >> (7 - (*p % 8))) & 1;
        *p += 1;
        Some(bit as u32)
    };
    // first_mb_in_slice ue(v)：单 slice 恒 0（bit '1'）。
    let mut leading_zeros = 0u32;
    while read_bit(&mut bit_pos)? == 0 {
        leading_zeros += 1;
        if leading_zeros > 31 {
            return None; // 防御：非合法 ue
        }
    }
    for _ in 0..leading_zeros {
        read_bit(&mut bit_pos)?;
    }
    // slice_type ue(v) 原值 = leading_zeros2*2^... - 1（ue 解码公式 info=2^n-1+k）。
    let mut lz2 = 0u32;
    while read_bit(&mut bit_pos)? == 0 {
        lz2 += 1;
        if lz2 > 31 {
            return None;
        }
    }
    let mut suffix: u32 = 0;
    for _ in 0..lz2 {
        suffix = (suffix << 1) | read_bit(&mut bit_pos)?;
    }
    let slice_type = (1u32 << lz2) - 1 + suffix;
    // 只重写 7（I+所有非参考片段）→ 2（I）；其他值原样返回 None（不重写）。
    if slice_type != 7 {
        return None;
    }
    // slice_type 字段的 bit 区间：起始 = slice_type 起始 bit，长度 = lz2*2+1 位。
    let st_start = bit_pos - (lz2 * 2 + 1) as usize;
    let st_bits = (lz2 * 2 + 1) as usize;
    // 新 ue(v)=2 → 编码 '011'（3bit；ue: v=2+1=3=0b11，前导 0 一个）。
    let new_bits: Vec<u32> = vec![0, 1, 1];
    let total_bits = payload.len() * 8;
    let mut out = vec![0u8; payload.len()];
    // 重排：[0, st_start) 原样；插入 new_bits；[st_start+st_bits, total) 左移 diff 位；
    // 尾部补 0（rbsp trailing 允许 cabac_zero_words 语义上的尾部 0 填充——
    // 实际 slice 尾部本就有 rbsp_stop_bit 后的 alignment bit，左移后尾部多 4 个 0
    // 由 rbsp 尾字节 0x80 模式吸收，spike 实证解码器兼容）。
    let mut ob = 0usize;
    let write_bit = |out: &mut [u8], ob: &mut usize, b: u32| {
        if b == 1 {
            out[*ob / 8] |= 1 << (7 - (*ob % 8));
        }
        *ob += 1;
    };
    for i in 0..st_start {
        let byte = payload[i / 8];
        let bit = (byte >> (7 - (i % 8))) & 1;
        write_bit(&mut out, &mut ob, bit as u32);
    }
    for b in &new_bits {
        write_bit(&mut out, &mut ob, *b);
    }
    let src_end = total_bits;
    let mut sp = st_start + st_bits;
    while sp < src_end {
        let byte = payload[sp / 8];
        let bit = (byte >> (7 - (sp % 8))) & 1;
        write_bit(&mut out, &mut ob, bit as u32);
        sp += 1;
    }
    Some(out)
}

pub fn feed_capture_pixels(ptr: *const u8, width: u32, height: u32, stride: i32, capture_ts_us: i64) {
    if !ENC_RUNNING.load(Ordering::Relaxed) || ptr.is_null() || width < 16 || height < 16 {
        return;
    }
    let profile = match *ENC_PROFILE_INFO.lock().unwrap() {
        Some(p) => p,
        None => return,
    };
    let f = match *FFM.lock().unwrap() {
        Some(f) => f,
        None => return,
    };

    let mut cap_guard = CAP_CTX.lock().unwrap();
    if cap_guard.is_none() {
        match CaptureCtx::new(f, width, height, profile.width, profile.height) {
            Ok(c) => *cap_guard = Some(c),
            Err(e) => {
                *ENC_LAST_ERROR.lock().unwrap() = Some(e.clone());
                eprintln!("[screenshare] 采集转换初始化失败: {e}");
                return;
            }
        }
    }
    let cap = cap_guard.as_mut().unwrap();
    if let Err(e) = cap.resize_src(f, width, height) {
        *ENC_LAST_ERROR.lock().unwrap() = Some(e.clone());
        eprintln!("[screenshare] sws 重建失败: {e}");
        return;
    }

    let metrics = cap.frame_metrics(ptr, width, height, stride);
    // T-P3B-03：内容四态分类器喂入——放在门控/节流之前，采集回调每一帧都喂
    // （分类观测独立于编码投递；被抑制的静态帧正是 text 态证据）。
    // hash_changed 与「上一送编帧」比较：抑制帧哈希==last_encoded_hash → false。
    crate::content::content_feed(crate::content::ContentSample {
        t_ms: crate::content::content_now_ms(),
        dirty_ratio: metrics.dirty_ratio,
        edge_density: metrics.edge_density,
        hash_changed: metrics.hash64 != cap.last_encoded_hash,
        dirty_band_ratio: metrics.dirty_band_ratio,
        scroll_dir: metrics.scroll_dir,
    });
    // T-P3B-10：内容策略 tick——分类器每帧推进后评估策略（motion 启停异步、
    // fps_cap 原子写），变化才动作（幂等去重在 tick 内）。
    content_policy_tick();
    let ratio = metrics.dirty_ratio;
    let static_fps = profile.static_fps.max(1);
    // MF 软编 MFT 在首包前有约 16 帧的内部缓冲；若静态桌面直接按 1fps 喂帧，
    // 首包要 12s 后才出现（用户视角就是黑屏）。首包产出前按全帧率预热，
    // 产出后立即恢复内容自适应节流（静态 1fps）。
    let mf_warmup = ENC_MF.load(Ordering::Relaxed) && ENC_QUALITY_FRAMES.load(Ordering::Relaxed) == 0;
    // T-P3B-01 哈希门控：静态帧（脏区 <2% 且采样哈希与上一「送编」帧一致）完全不投递
    // 编码——省掉 checkout_buf/convert/sws 的整帧缩放开销，采集回调只留采样比较。
    // 首帧/MF 预热/PLI pending 不抑制（判定函数内保证）。抑制比节流更前置：
    // 节流仍按 target_fps 留住低频参考帧（5s 关键帧周期经 last_key_us 兑现），
    // 门控拦的是「画面逐字节没变」的帧——参考帧也无需重发。
    let pli_pending_gate = FORCE_KEY_PENDING.load(Ordering::Acquire);
    // T-P3B-04：GOP=1 兜底 pending 的帧同样豁免哈希抑制门——否则静态画面下
    // 兜底帧被抑制门拦住，FORCE_IDR_PENDING 永不清零 → 常开绕过节流（悬挂态）。
    let idr_pending_gate = FORCE_IDR_PENDING.load(Ordering::Acquire);
    let key_bypass = pli_pending_gate || idr_pending_gate;
    let suppressed = !key_bypass
        && should_suppress(
            metrics.dirty_ratio,
            metrics.hash64,
            cap.last_encoded_hash,
            cap.sent_any,
            pli_pending_gate,
            mf_warmup,
        );
    if suppressed {
        ENC_SUPPRESSED.fetch_add(1, Ordering::Relaxed);
        // K-P43-A C-2：连续抑制计时——时钟类内容（秒针扫过 64×36 网格的
        // 采样点之间）hash 稳态不变被逐帧抑制，叠加静态档 1fps 节流，
        // 实发 4.63fps 封顶（A4 5400s 实证）。地板：连续抑制 >200ms 强制
        // 放行一帧（hash 门是「省流」手段，不是「限帧」手段——真静态画面
        // 5s 关键帧周期仍然成立，地板只影响 200ms 级漏帧场景）。
        let streak_since = cap.suppress_streak_since.get_or_insert_with(Instant::now);
        if streak_since.elapsed() >= MIN_SUPPRESS_FORCE_EMIT {
            cap.suppress_streak_since = None; // 消费（下一帧重新计时）
            ENC_FORCE_EMITS.fetch_add(1, Ordering::Relaxed);
        } else {
            return;
        }
    } else {
        cap.suppress_streak_since = None;
    }
    // K-P43-A C-2：低动态档 500ms 滑窗——原逐帧判定下 dirty_ratio 在 0.0015
    // 边界抖动（时钟页 0.0015~0.02），静态档/低档逐帧切换造成节流窗抖动丢帧。
    // 滑窗取窗内峰值：窗峰 <0.02 才进低动态档（瞬时小尖不提档），
    // 窗峰 <0.0015 才进静态档（窗内出现过任何有效变化即按低动态处理）。
    let low_win_elapsed = cap.low_win_start.elapsed();
    if low_win_elapsed >= LOW_DYNAMIC_WINDOW {
        cap.low_win_peak_ratio = ratio;
        cap.low_win_start = Instant::now();
    } else if ratio > cap.low_win_peak_ratio {
        cap.low_win_peak_ratio = ratio;
    }
    let win_peak = cap.low_win_peak_ratio;
    let (tiered_fps, tier) = tiered_target_fps(ratio, win_peak, profile.fps, static_fps, mf_warmup);
    match tier {
        2 => {
            ENC_ACTIVE_FRAMES.fetch_add(1, Ordering::Relaxed);
        }
        1 => {
            ENC_LOW_FRAMES.fetch_add(1, Ordering::Relaxed);
        }
        _ => {
            ENC_STATIC_FRAMES.fetch_add(1, Ordering::Relaxed);
        }
    }
    if tier != cap.last_tier {
        // 档位切换诊断（含滑窗来源）：C-2 台架判读依据——时钟页预期稳定
        // 停在 low 档（win_peak 0.0015~0.02），不再 static/low 逐帧振荡。
        eprintln!(
            "[screenshare] tier win_peak={:.4} ratio={:.4} -> {} ({}fps)",
            win_peak, ratio, tier, tiered_fps
        );
        cap.last_tier = tier;
    }
    let mut target_fps = tiered_fps;
    // T-P3B-10：内容策略帧率提档（滚动态/游戏态解除静态降帧，quality 满帧）——
    // 只抬不压（max），方向与节流三档正交：文本/视频态 cap=0 不干预。
    // mf_warmup 期间不消费（首包优先，与 ABR cap 同口径）。
    let content_cap = content_fps_cap();
    if !mf_warmup && content_cap > 0 {
        let cmax = content_cap.min(profile.fps); // 内容 cap 也不越过档位满帧
        if target_fps < cmax {
            target_fps = cmax;
        }
    }
    // T-P3B-05：ABR 帧率上限（发布线程依 libwebrtc rate-control 写入）——
    // 只压上限不抬升，取 min；0=无限制。mf_warmup 期间不消费（首包优先）。
    // 合并次序（卡面「与 ABR 的 set_abr_fps_cap 合并取 min」）：先内容提档（max）
    // 后 ABR 压制（min）——网络拥塞时 ABR 仍然说了算。
    let abr_cap = abr_fps_cap();
    let target_fps = if !mf_warmup && abr_cap > 0 { target_fps.min(abr_cap) } else { target_fps };
    // 目标帧率节流：留 25% 容差，避免采集回调抖动（33ms 变成 34ms）时直接掉一半帧率。
    let min_iv = Duration::from_micros(750_000u64 / target_fps.max(1) as u64);
    let now = Instant::now();
    // R10：PLI 即时放行——观看端请求关键帧时绕过 min_iv 节流窗（静态 1fps 档的
    // 750ms 窗是 PLI→IDR 826-833ms 未达 ≤2 帧目标的主因）。swap 消费仍在通过节流、
    // 成功送编之后（队列满回滚 pending），task-204「节流丢帧不消耗请求」语义不变。
    // load 与 swap 之间即便有新请求置位，本帧 swap 也会拿到并消费，不会错位。
    let since_emit = now.duration_since(cap.last_emit);
    // 本帧若通过，是「PLI/兜底绕过」帧（否则本会被节流拦截）——后面抖动统计要剔除。
    // T-P3B-04：兜底 pending 同样即时放行（should_skip_frame 第 4 参）。
    let pli_bypass = key_bypass && cap.sent_any && since_emit < min_iv;
    if should_skip_frame(cap.sent_any, since_emit, min_iv, key_bypass) {
        ENC_SKIPPED.fetch_add(1, Ordering::Relaxed);
        return;
    }

    // 编码器 PTS 由采集时间戳派生（相对会话首帧），不再用 feed 时刻；仍保证单调递增。
    if cap.capture_origin_us == 0 {
        cap.capture_origin_us = capture_ts_us;
    }
    let elapsed_us = capture_ts_us.saturating_sub(cap.capture_origin_us);
    let pts_us = if elapsed_us <= cap.last_pts_us { cap.last_pts_us + 1 } else { elapsed_us };
    // 关键帧：静态桌面 5s 一次（降低静态上行），动态画面 2s 一次（新观看者快速出画）。
    let key_iv_us = if target_fps <= static_fps { 5_000_000 } else { 2_000_000 };
    // task-204：PLI 请求只在下一次「真正送编」的帧上兑现（节流丢帧不消耗请求）。
    // R10：PLI pending 的帧已在上方绕过节流（should_skip_frame），此处 swap 即消费；
    // 消费仍在「通过节流之后」——常规节流路径 return 于 swap 之前，pending 不受影响。
    let pli_requested = FORCE_KEY_PENDING.swap(false, Ordering::AcqRel);
    if pli_requested {
        ENC_KEYFRAME_REQUESTS.fetch_add(1, Ordering::Relaxed);
    }
    // KV-2601：兜底放行帧（idr_pending_gate）必须带 pict_type=I 重试——qsv-icq
    // 忽略 pict_type=I 且 mfx 参数 open 后固化（worker 的 GOP=1 运行时改写是
    // no-op），兜底帧若只绕门控不带 I 请求，只会编成 delta、请求永不兑现
    // （台架实证 1334 条循环「关键帧请求未兑现」）。生命周期受 force_idr_active
    // latch 限界：saw_key 解除后 idr_pending_gate 不再为 true，不会常开。
    let force_key = should_force_key(
        cap.sent_any,
        pts_us - cap.last_key_us,
        key_iv_us,
        cap.was_static && target_fps > static_fps,
        pli_requested,
        idr_pending_gate,
    );
    cap.was_static = target_fps <= static_fps;

    let buf = checkout_buf(profile.width, profile.height);
    // T-P43-03：CPU 拷贝占比量化打点——sws BGRA→NV12 整帧转换是发送链最大 CPU 段
    // （4K 线性外推基数），与 cap2pub 同风格直方图（0..=100ms）。
    let sws_t0 = std::time::Instant::now();
    cap.convert(f, ptr, stride, &buf);
    sws_record(sws_t0.elapsed().as_micros() as i64);
    let tx = ENC_JOB_TX.lock().unwrap().clone();
    let mut sent = false;
    if let Some(tx) = tx {
        if tx.try_send(FrameJob { buf, pts_us, capture_ts_us, force_key }).is_ok() {
            sent = true;
        }
    }
    if !sent {
        // 队列满/未启动：丢帧并计数，绝不能阻塞采集回调。
        ENC_SKIPPED.fetch_add(1, Ordering::Relaxed);
        if pli_requested {
            FORCE_KEY_PENDING.store(true, Ordering::Release);
        }
        // T-P3B-04：本帧已消费兜底 pending（读自 idr_pending_gate）但没送出去，
        // 回滚置位，与 PLI 回滚写法对齐——否则兜底帧丢失后 pending 悬空（等待依赖
        // worker 的下一次 force_key 请求才补，静态下 key_iv 5s）。
        if idr_pending_gate {
            FORCE_IDR_PENDING.store(true, Ordering::Release);
        }
        return;
    }
    // T-P3B-04：兜底帧成功送编，消费 pending（一次性语义；若此后 QSV 仍不吐
    // key，worker 下一轮 force_key miss 会重新置位，不会悬挂）。
    if idr_pending_gate {
        FORCE_IDR_PENDING.store(false, Ordering::Release);
    }
    // ===== T-P3B-07：motion 轨双投 =====
    // 前提：quality 已成功投递本帧（sent=true 路径才到这里）。
    // 独立语义（卡面 ③）：motion 不吃 quality 的静态 1fps 节流与哈希抑制门
    //（上面 suppressed/should_skip_frame 拦掉即整帧 return，motion 无从投递——
    // 这是设计内行为：静态停发由启停开关承担，开启 motion 即隐含「内容在动」
    // 或「动态参考帧在流」；真静态 + motion 开启时 motion 跟随 quality 节流
    // 帧率（此时 quality 至少 1fps/5s 参考帧），不单独造 10fps 空转）。motion
    // 只做自己的 60fps 窗节流（25% 容差同款）与自己的首帧 force_key。
    // 注意 motion 不消费 FORCE_KEY_PENDING（PLI 是 quality 轨的请求）。
    // T-P3B-08：motion 自己的 PLI 走 MOTION_KEY_PENDING（screen-smooth 轨观看端
    // 请求），在本段内独立消费——绕节流窗即时放行（对齐 quality PLI 旁路口径），
    // 队列满时回滚置位。
    let motion_pli_pending = MOTION_KEY_PENDING.load(Ordering::Acquire);
    if MOTION_ENABLED.load(Ordering::Relaxed) {
        let mprof = motion_profile();
        // MF 预热期按全帧率喂（同 quality 口径：MFT 首包前 ~16 帧内部缓冲）。
        let m_warmup = ENC_MOTION_MF.load(Ordering::Relaxed)
            && ENC_SMOOTH_FRAMES.load(Ordering::Relaxed) == 0;
        let m_target = if m_warmup { mprof.fps } else { mprof.fps.max(MOTION_MIN_FPS) };
        let m_min_iv = Duration::from_micros(750_000u64 / m_target.max(1) as u64);
        let m_since = now.duration_since(cap.motion_last_emit);
        let m_pass = !cap.motion_sent_any || m_since >= m_min_iv || motion_pli_pending;
        if m_pass {
            // motion 首帧 force_key（per-track sent_any），后续按 1s IDR（g=fps 语义由
            // 编码器 gop 承担，这里只保首帧）：PTS 复用 quality 本帧的（同源单调）。
            // T-P3B-08：motion PLI 到达时本帧强制 IDR（一次性消费）。
            let m_force = !cap.motion_sent_any
                || motion_pli_pending
                || pts_us - cap.motion_last_key_us >= 1_000_000;
            let mbuf = checkout_buf(mprof.width, mprof.height);
            match cap.motion_convert(f, ptr, stride, &mbuf) {
                Ok(()) => {
                    let mtx = MOTION_STATE.lock().unwrap().as_ref().map(|s| s.tx.clone());
                    let mut sent_m = false;
                    if let Some(tx) = mtx {
                        // try_send 失败时 FrameJob 连同 buf 一起丢弃（与 quality 路径
                        // 队列满语义一致：缓冲不回池，池会按需新分配）。
                        sent_m = tx
                            .try_send(FrameJob { buf: mbuf, pts_us, capture_ts_us, force_key: m_force })
                            .is_ok();
                    }
                    if sent_m {
                        cap.motion_sent_any = true;
                        cap.motion_last_emit = now;
                        cap.motion_last_pts_us = pts_us;
                        if m_force {
                            cap.motion_last_key_us = pts_us;
                        }
                        if motion_pli_pending {
                            MOTION_KEY_PENDING.store(false, Ordering::Release);
                        }
                    } else if motion_pli_pending {
                        // 队列满回滚（对齐 quality PLI 队列满回滚写法）。
                        MOTION_KEY_PENDING.store(true, Ordering::Release);
                    }
                }
                Err(e) => {
                    // 转换失败：缓冲归还池，节流窗不重臂（下帧立即重试）。
                    return_buf(mbuf);
                    ENC_ENCODE_ERRORS.fetch_add(1, Ordering::Relaxed);
                    if ENC_ENCODE_ERRORS.load(Ordering::Relaxed) % 100 == 1 {
                        eprintln!("[screenshare] motion sws 转换失败: {e}");
                    }
                }
            }
        }
    }
    // PTS 抖动：与「上一帧通过节流的时间戳」比较名义间隔（1/fps）。
    // 口径说明：统计点在帧率节流之后、编码队列之前——包含因编码队列满被丢弃的帧，
    // 这样即使编码器吞吐异常（如本机 QSV 软回退）也能得到足量样本；
    // 真实输出帧的 PTS 序列是该序列的子集（丢帧只会拉长间隔，由 p95/max 反映）。
    // R10：PLI 绕过帧是有意越权放行（间隔可低至一个回调周期），计入会把 p95 拉低、
    // 掩盖真实节流异常，故双向剔除（本帧不计、last_pts_stat_us 不推进）。
    if !pli_bypass {
        if cap.last_pts_stat_us >= 0 {
            let nominal_us = 1_000_000i64 / target_fps.max(1) as i64;
            pts_record(pts_us - cap.last_pts_stat_us, nominal_us);
        }
        cap.last_pts_stat_us = pts_us;
    }
    cap.last_emit = now;
    cap.last_pts_us = pts_us;
    cap.sent_any = true;
    // T-P3B-01：只有真正送编成功的帧才刷新「已送编码哈希」——被门控/节流拦下的帧
    // 不更新，画面恢复时哈希必然不同，下一帧放行。
    cap.last_encoded_hash = metrics.hash64;
    if force_key {
        cap.last_key_us = pts_us;
    }
}

/// 兼容旧入口：BGRA 切片（`encode_frame` napi 使用）。
/// 该路径没有采集层时间戳，退化用调用入口的 wall-clock 微秒（仅调试用，主链路走原生采集）。
pub fn feed_capture_frame(bgra: &[u8], width: u32, height: u32) {
    let capture_ts_us = wall_now_us();
    if width == 0 || height == 0 {
        let (w, h) = *ENC_SRC_DIMS.lock().unwrap();
        if w == 0 || h == 0 {
            return;
        }
        feed_capture_pixels(bgra.as_ptr(), w, h, (w * 4) as i32, capture_ts_us);
        return;
    }
    feed_capture_pixels(bgra.as_ptr(), width, height, (width * 4) as i32, capture_ts_us);
}

/// 兼容旧 napi：由 JS 推入一整帧 BGRA（主链路已改为原生采集，保留供调试）。
#[napi]
pub fn encode_frame(bgra: napi::bindgen_prelude::Buffer) {
    let (w, h) = *ENC_SRC_DIMS.lock().unwrap();
    if w == 0 || h == 0 {
        return;
    }
    feed_capture_pixels(bgra.as_ptr(), w, h, (w * 4) as i32, wall_now_us());
}

/// 本帧编码器使用的分辨率（publish 侧创建 PreEncoded 源时使用）。
pub fn current_publish_resolution() -> (u32, u32) {
    match *ENC_PROFILE_INFO.lock().unwrap() {
        Some(p) => (p.width, p.height),
        None => (PROFILE_DETAIL.width, PROFILE_DETAIL.height),
    }
}

/// 取一条已编码 H.264 包（B4 发布线程用）。
#[napi]
pub fn take_encoded_packet() -> Option<EncodedPacketOut> {
    let rx = OUT_QUEUE.lock().unwrap().as_ref()?.try_recv().ok()?;
    Some(EncodedPacketOut { track: rx.track.to_string(), data: rx.data.into(), is_key: rx.is_key })
}

/// B4 内部取包：非 napi 版本（std::thread 发布线程用）。
pub fn take_internal_packet() -> Option<EncPkt> {
    let rx = OUT_QUEUE.lock().unwrap().as_ref()?.try_recv().ok()?;
    Some(EncPkt { track: rx.track, data: rx.data, is_key: rx.is_key, capture_ts_us: rx.capture_ts_us })
}

/// 内部编码包（B3→B4 桥接）。
pub struct EncPkt {
    pub track: &'static str,
    pub data: Vec<u8>,
    pub is_key: bool,
    /// 采集时间戳（wall-clock µs），发布线程直接用作 PTS。
    pub capture_ts_us: i64,
}

#[napi(object)]
pub struct EncodedPacketOut {
    pub track: String,
    pub data: napi::bindgen_prelude::Buffer,
    pub is_key: bool,
}

// ===== 采集→发布链路时延统计（T-P3B-12 验收⑤：p95 < 80ms）=====
// publish 线程从 take_internal_packet 取出编码包的时刻 − 该帧 capture_ts_us
// （采集侧 wall-clock µs）。覆盖「编码器内部排队 + 编码耗时 + OUT_QUEUE 排队 +
// publish 线程轮询间隔」，不含 capture 回调自身与网络。直方图 0..=200ms 201 桶。
const CAP2PUB_HIST_BUCKETS: usize = 201; // 0..=200ms，末桶表示 >=200ms
static CAP2PUB_HIST: [AtomicU64; CAP2PUB_HIST_BUCKETS] =
    [const { AtomicU64::new(0) }; CAP2PUB_HIST_BUCKETS];
static CAP2PUB_SAMPLES: AtomicU64 = AtomicU64::new(0);
static CAP2PUB_MAX_US: AtomicU64 = AtomicU64::new(0);
static CAP2PUB_OVER80: AtomicU64 = AtomicU64::new(0); // >80ms 样本数（验收线）

/// publish 线程出包时打点（T-P3B-12 ⑤）。latency_us < 0 视为时钟回拨样本，丢弃。
pub fn cap2pub_record(latency_us: i64) {
    if latency_us < 0 {
        return;
    }
    let bucket = ((latency_us / 1000) as usize).min(CAP2PUB_HIST_BUCKETS - 1);
    CAP2PUB_HIST[bucket].fetch_add(1, Ordering::Relaxed);
    CAP2PUB_SAMPLES.fetch_add(1, Ordering::Relaxed);
    CAP2PUB_MAX_US.fetch_max(latency_us as u64, Ordering::Relaxed);
    if latency_us > 80_000 {
        CAP2PUB_OVER80.fetch_add(1, Ordering::Relaxed);
    }
}

fn cap2pub_percentile_ms(p: f64) -> f64 {
    let total: u64 = CAP2PUB_HIST.iter().map(|b| b.load(Ordering::Relaxed)).sum();
    if total == 0 {
        return 0.0;
    }
    let target = ((total as f64) * p).ceil() as u64;
    let mut acc = 0u64;
    for (i, b) in CAP2PUB_HIST.iter().enumerate() {
        acc += b.load(Ordering::Relaxed);
        if acc >= target {
            return i as f64;
        }
    }
    (CAP2PUB_HIST_BUCKETS - 1) as f64
}

fn cap2pub_reset() {
    for b in CAP2PUB_HIST.iter() {
        b.store(0, Ordering::Relaxed);
    }
    CAP2PUB_SAMPLES.store(0, Ordering::Relaxed);
    CAP2PUB_MAX_US.store(0, Ordering::Relaxed);
    CAP2PUB_OVER80.store(0, Ordering::Relaxed);
}

// ===== T-P43-03：发送链 CPU 拷贝分段打点（sws BGRA→NV12 整帧转换）=====
// 与 cap2pub 同风格：0..=100ms 直方图 + 累计样本/最大值；p95 走 encode_stats 面。
const SWS_HIST_BUCKETS: usize = 101; // 0..=100ms，末桶表示 >=100ms
static SWS_HIST: [AtomicU64; SWS_HIST_BUCKETS] = [const { AtomicU64::new(0) }; SWS_HIST_BUCKETS];
static SWS_SAMPLES: AtomicU64 = AtomicU64::new(0);
static SWS_MAX_US: AtomicU64 = AtomicU64::new(0);

fn sws_record(elapsed_us: i64) {
    if elapsed_us < 0 {
        return;
    }
    let bucket = ((elapsed_us / 1000) as usize).min(SWS_HIST_BUCKETS - 1);
    SWS_HIST[bucket].fetch_add(1, Ordering::Relaxed);
    SWS_SAMPLES.fetch_add(1, Ordering::Relaxed);
    SWS_MAX_US.fetch_max(elapsed_us as u64, Ordering::Relaxed);
}

fn sws_percentile_ms(p: f64) -> f64 {
    let total: u64 = SWS_HIST.iter().map(|b| b.load(Ordering::Relaxed)).sum();
    if total == 0 {
        return 0.0;
    }
    let target = ((total as f64) * p).ceil() as u64;
    let mut acc = 0u64;
    for (i, b) in SWS_HIST.iter().enumerate() {
        acc += b.load(Ordering::Relaxed);
        if acc >= target {
            return i as f64;
        }
    }
    (SWS_HIST_BUCKETS - 1) as f64
}

fn sws_reset() {
    for b in SWS_HIST.iter() {
        b.store(0, Ordering::Relaxed);
    }
    SWS_SAMPLES.store(0, Ordering::Relaxed);
    SWS_MAX_US.store(0, Ordering::Relaxed);
}

// ===== T-P43-03：采集侧 GPU→CPU Map 读出分段（capture.rs on_frame_arrived 打点）=====
const CAPMAP_HIST_BUCKETS: usize = 101; // 0..=100ms，末桶表示 >=100ms
static CAPMAP_HIST: [AtomicU64; CAPMAP_HIST_BUCKETS] =
    [const { AtomicU64::new(0) }; CAPMAP_HIST_BUCKETS];
static CAPMAP_SAMPLES: AtomicU64 = AtomicU64::new(0);
static CAPMAP_MAX_US: AtomicU64 = AtomicU64::new(0);

/// 采集 Map 读出耗时（µs）。capture 回调逐帧调用。
pub fn cap_map_record(elapsed_us: i64) {
    if elapsed_us < 0 {
        return;
    }
    let bucket = ((elapsed_us / 1000) as usize).min(CAPMAP_HIST_BUCKETS - 1);
    CAPMAP_HIST[bucket].fetch_add(1, Ordering::Relaxed);
    CAPMAP_SAMPLES.fetch_add(1, Ordering::Relaxed);
    CAPMAP_MAX_US.fetch_max(elapsed_us as u64, Ordering::Relaxed);
}

fn capmap_percentile_ms(p: f64) -> f64 {
    let total: u64 = CAPMAP_HIST.iter().map(|b| b.load(Ordering::Relaxed)).sum();
    if total == 0 {
        return 0.0;
    }
    let target = ((total as f64) * p).ceil() as u64;
    let mut acc = 0u64;
    for (i, b) in CAPMAP_HIST.iter().enumerate() {
        acc += b.load(Ordering::Relaxed);
        if acc >= target {
            return i as f64;
        }
    }
    (CAPMAP_HIST_BUCKETS - 1) as f64
}

/// 编码统计（P3 验收自证：档位、码率、帧率、硬编/回退原因）。
// ===== PTS 间隔抖动统计（Lead 判据：相邻输出帧 PTS 间隔与 1/fps 名义间隔的偏差）=====
// 只统计真正提交给编码器的帧（节流/队列满丢弃的帧不计），口径与「持续变化内容」一致。
const PTS_HIST_BUCKETS: usize = 101; // 0..=100ms，末桶表示 >=100ms
static PTS_HIST: [AtomicU64; PTS_HIST_BUCKETS] = [const { AtomicU64::new(0) }; PTS_HIST_BUCKETS];
static PTS_SAMPLES: AtomicU64 = AtomicU64::new(0);
static PTS_MAX_US: AtomicU64 = AtomicU64::new(0);
static PTS_OVER5: AtomicU64 = AtomicU64::new(0);

fn pts_record(interval_us: i64, nominal_us: i64) {
    let dev = (interval_us - nominal_us).unsigned_abs();
    let bucket = ((dev / 1000) as usize).min(PTS_HIST_BUCKETS - 1);
    PTS_HIST[bucket].fetch_add(1, Ordering::Relaxed);
    PTS_SAMPLES.fetch_add(1, Ordering::Relaxed);
    PTS_MAX_US.fetch_max(dev, Ordering::Relaxed);
    if dev > 5_000 {
        PTS_OVER5.fetch_add(1, Ordering::Relaxed);
    }
}

fn pts_percentile_ms(p: f64) -> f64 {
    let total: u64 = PTS_HIST.iter().map(|b| b.load(Ordering::Relaxed)).sum();
    if total == 0 {
        return 0.0;
    }
    let target = ((total as f64) * p).ceil() as u64;
    let mut acc = 0u64;
    for (i, b) in PTS_HIST.iter().enumerate() {
        acc += b.load(Ordering::Relaxed);
        if acc >= target {
            return i as f64;
        }
    }
    (PTS_HIST_BUCKETS - 1) as f64
}

fn pts_reset() {
    for b in PTS_HIST.iter() {
        b.store(0, Ordering::Relaxed);
    }
    PTS_SAMPLES.store(0, Ordering::Relaxed);
    PTS_MAX_US.store(0, Ordering::Relaxed);
    PTS_OVER5.store(0, Ordering::Relaxed);
}

#[napi(object)]
pub struct EncodeStats {
    pub backend: Option<String>,
    pub profile: Option<String>,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub target_kbps: u32,
    pub hardware: bool,
    pub quality_frames: u32,
    pub smooth_frames: u32,
    pub quality_bytes: f64,
    pub smooth_bytes: f64,
    /// T-P3B-07：motion 轨帧数（=smooth_frames 同源别名，卡面命名口径）。
    pub motion_frames: u32,
    /// T-P3B-07：motion 轨字节数（=smooth_bytes 同源别名）。
    pub motion_bytes: f64,
    /// T-P3B-07：motion 轨是否开启（编码侧；发布侧见 publish_stats.smooth_sent）。
    pub motion_enabled: bool,
    /// T-P3B-07：motion 轨实测输出分辨率宽（开启=1280，未开=0；验收② params 佐证）。
    pub motion_width: u32,
    /// T-P3B-07：motion 轨实测输出分辨率高（开启=720，未开=0）。
    pub motion_height: u32,
    pub skipped_frames: u32,
    /// T-P3B-01：哈希门控抑制数——脏区<2% 且采样哈希与上一送编帧一致、
    /// 完全不投递编码的帧数（与节流 skipped_frames 互斥）。
    pub suppressed_frames: u32,
    /// K-P43-A C-2：抑制地板强制放行数（连续抑制>200ms 的强制投递帧——
    /// 时钟页 4.6fps 封顶场景的修复佐证；真静态画面应恒 0）。
    pub force_emits: u32,
    pub static_frames: u32,
    pub low_frames: u32,
    pub active_frames: u32,
    pub keyframes: u32,
    /// task-204：收到并兑现的 PLI/关键帧请求数（跨线程 AtomicBool 消费次数）。
    pub keyframe_requests: u32,
    /// task-204：请求了但硬编没出 key 的次数（触发 GOP=1 兜底/诊断）。
    pub force_key_misses: u32,
    pub encode_errors: u32,
    /// T-P3B-05：ABR 调整总次数（fps 类 + 码率类）。
    pub abr_adjusts: u32,
    /// T-P3B-05：ABR 触发的编码器重开次数（码率类，adjusts 子集）。
    pub abr_reopens: u32,
    /// T-P3B-05：当前 ABR 帧率上限（0=无限制）。
    pub abr_fps_cap: u32,
    pub measured_fps: f64,
    pub avg_kbps: f64,
    pub last_error: Option<String>,
    pub fallback_reason: Option<String>,
    /// 实际生效的码控模式（如 `nvenc-cq`、`mf-quality70`、`mf-pc_vbr`）。
    pub rate_control: Option<String>,
    /// PTS 相邻帧间隔相对名义间隔（1000/fps ms）的偏差统计（仅统计提交编码的帧）。
    pub pts_samples: u32,
    pub pts_nominal_ms: f64,
    pub pts_p50_ms: f64,
    pub pts_p95_ms: f64,
    pub pts_max_ms: f64,
    /// 偏差 >5ms 的样本占比。
    pub pts_over5_ratio: f64,
    /// T-P3B-12 ⑤：采集→发布链路时延样本数（publish 线程出包时打点）。
    pub cap2pub_samples: u32,
    /// T-P3B-12 ⑤：链路时延 p50（ms；0=无样本）。
    pub cap2pub_p50_ms: f64,
    /// T-P3B-12 ⑤：链路时延 p95（ms；验收线 <80ms）。
    pub cap2pub_p95_ms: f64,
    /// T-P3B-12 ⑤：链路时延最大值（ms）。
    pub cap2pub_max_ms: f64,
    /// T-P43-03：sws BGRA→NV12 转换样本数（编码投递帧逐帧打点）。
    pub sws_samples: u32,
    /// T-P43-03：sws 转换 p50（ms；0=无样本）。
    pub sws_p50_ms: f64,
    /// T-P43-03：sws 转换 p95（ms）。
    pub sws_p95_ms: f64,
    /// T-P43-03：sws 转换最大值（ms）。
    pub sws_max_ms: f64,
    /// T-P43-03：采集 Map 读出样本数。
    pub cap_map_samples: u32,
    /// T-P43-03：Map 读出 p50（ms）。
    pub cap_map_p50_ms: f64,
    /// T-P43-03：Map 读出 p95（ms）。
    pub cap_map_p95_ms: f64,
}

#[napi]
pub fn encode_stats() -> EncodeStats {
    let profile = *ENC_PROFILE_INFO.lock().unwrap();
    let p = profile.unwrap_or(PROFILE_DETAIL);
    let frames = ENC_QUALITY_FRAMES.load(Ordering::Relaxed);
    let bytes = ENC_QUALITY_BYTES.load(Ordering::Relaxed);
    let elapsed_ms = now_ms().saturating_sub(ENC_START_MS.load(Ordering::Relaxed));
    let elapsed_s = (elapsed_ms as f64 / 1000.0).max(0.001);
    EncodeStats {
        backend: ENC_BACKEND.lock().unwrap().clone(),
        profile: profile.map(|p| p.name.to_string()),
        width: p.width,
        height: p.height,
        fps: p.fps,
        target_kbps: p.target_kbps,
        hardware: ENC_HARDWARE.load(Ordering::Relaxed),
        quality_frames: frames as u32,
        smooth_frames: ENC_SMOOTH_FRAMES.load(Ordering::Relaxed) as u32,
        quality_bytes: bytes as f64,
        smooth_bytes: ENC_SMOOTH_BYTES.load(Ordering::Relaxed) as f64,
        motion_frames: ENC_SMOOTH_FRAMES.load(Ordering::Relaxed) as u32,
        motion_bytes: ENC_SMOOTH_BYTES.load(Ordering::Relaxed) as f64,
        motion_enabled: MOTION_ENABLED.load(Ordering::Relaxed),
        motion_width: if MOTION_ENABLED.load(Ordering::Relaxed) { motion_profile().width } else { 0 },
        motion_height: if MOTION_ENABLED.load(Ordering::Relaxed) { motion_profile().height } else { 0 },
        skipped_frames: ENC_SKIPPED.load(Ordering::Relaxed) as u32,
        suppressed_frames: ENC_SUPPRESSED.load(Ordering::Relaxed) as u32,
        force_emits: ENC_FORCE_EMITS.load(Ordering::Relaxed) as u32,
        static_frames: ENC_STATIC_FRAMES.load(Ordering::Relaxed) as u32,
        low_frames: ENC_LOW_FRAMES.load(Ordering::Relaxed) as u32,
        active_frames: ENC_ACTIVE_FRAMES.load(Ordering::Relaxed) as u32,
        keyframes: ENC_KEYFRAMES.load(Ordering::Relaxed) as u32,
        keyframe_requests: ENC_KEYFRAME_REQUESTS.load(Ordering::Relaxed) as u32,
        force_key_misses: ENC_FORCE_KEY_MISSES.load(Ordering::Relaxed) as u32,
        encode_errors: ENC_ENCODE_ERRORS.load(Ordering::Relaxed) as u32,
        abr_adjusts: PUB_ABR_ADJUSTS.load(Ordering::Relaxed) as u32,
        abr_reopens: PUB_ABR_REOPENS.load(Ordering::Relaxed) as u32,
        abr_fps_cap: ABR_FPS_CAP.load(Ordering::Relaxed),
        measured_fps: frames as f64 / elapsed_s,
        avg_kbps: (bytes as f64 * 8.0) / elapsed_s / 1000.0,
        last_error: ENC_LAST_ERROR.lock().unwrap().clone(),
        fallback_reason: ENC_FALLBACK.lock().unwrap().clone(),
        rate_control: ENC_RATE_CONTROL.lock().unwrap().clone(),
        pts_samples: PTS_SAMPLES.load(Ordering::Relaxed) as u32,
        pts_nominal_ms: 1000.0 / p.fps.max(1) as f64,
        pts_p50_ms: pts_percentile_ms(0.50),
        pts_p95_ms: pts_percentile_ms(0.95),
        pts_max_ms: (PTS_MAX_US.load(Ordering::Relaxed) as f64) / 1000.0,
        pts_over5_ratio: {
            let n = PTS_SAMPLES.load(Ordering::Relaxed);
            if n == 0 {
                0.0
            } else {
                PTS_OVER5.load(Ordering::Relaxed) as f64 / n as f64
            }
        },
        cap2pub_samples: CAP2PUB_SAMPLES.load(Ordering::Relaxed) as u32,
        cap2pub_p50_ms: cap2pub_percentile_ms(0.50),
        cap2pub_p95_ms: cap2pub_percentile_ms(0.95),
        cap2pub_max_ms: (CAP2PUB_MAX_US.load(Ordering::Relaxed) as f64) / 1000.0,
        sws_samples: SWS_SAMPLES.load(Ordering::Relaxed) as u32,
        sws_p50_ms: sws_percentile_ms(0.50),
        sws_p95_ms: sws_percentile_ms(0.95),
        sws_max_ms: (SWS_MAX_US.load(Ordering::Relaxed) as f64) / 1000.0,
        cap_map_samples: CAPMAP_SAMPLES.load(Ordering::Relaxed) as u32,
        cap_map_p50_ms: capmap_percentile_ms(0.50),
        cap_map_p95_ms: capmap_percentile_ms(0.95),
    }
}

#[napi]
pub fn reset_encode_stats() {
    ENC_QUALITY_FRAMES.store(0, Ordering::Relaxed);
    ENC_QUALITY_BYTES.store(0, Ordering::Relaxed);
    ENC_SMOOTH_FRAMES.store(0, Ordering::Relaxed);
    ENC_SMOOTH_BYTES.store(0, Ordering::Relaxed);
    ENC_SKIPPED.store(0, Ordering::Relaxed);
    ENC_SUPPRESSED.store(0, Ordering::Relaxed);
    ENC_FORCE_EMITS.store(0, Ordering::Relaxed);
    ENC_STATIC_FRAMES.store(0, Ordering::Relaxed);
    ENC_LOW_FRAMES.store(0, Ordering::Relaxed);
    ENC_ACTIVE_FRAMES.store(0, Ordering::Relaxed);
    ENC_KEYFRAMES.store(0, Ordering::Relaxed);
    ENC_KEYFRAME_REQUESTS.store(0, Ordering::Relaxed);
    ENC_FORCE_KEY_MISSES.store(0, Ordering::Relaxed);
    ENC_ENCODE_ERRORS.store(0, Ordering::Relaxed);
    // T-P3B-05：新会话清 ABR 计数与帧率上限（发布线程重建时决策器随新会话重启）。
    PUB_ABR_ADJUSTS.store(0, Ordering::Relaxed);
    PUB_ABR_REOPENS.store(0, Ordering::Relaxed);
    ABR_FPS_CAP.store(0, Ordering::Relaxed);
    ENC_START_MS.store(now_ms(), Ordering::Relaxed);
    ENC_LAST_ERROR.lock().unwrap().take();
    pts_reset();
    cap2pub_reset();
    sws_reset();
}

/// 当前档位信息（P3-3 观看侧选层/诊断接口预留）。
#[napi(object)]
pub struct ShareProfileInfo {
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub target_kbps: u32,
    pub max_kbps: u32,
    pub static_fps: u32,
    pub codec: Option<String>,
    pub hardware: bool,
    /// 实际码控模式；无硬编兜底到 h264_mf 时用于向 UI/日志标注画质口径。
    pub rate_control: Option<String>,
}

#[napi]
pub fn share_profile_info() -> ShareProfileInfo {
    let p = (*ENC_PROFILE_INFO.lock().unwrap()).unwrap_or(PROFILE_DETAIL);
    ShareProfileInfo {
        name: p.name.to_string(),
        width: p.width,
        height: p.height,
        fps: p.fps,
        target_kbps: p.target_kbps,
        max_kbps: p.max_kbps,
        static_fps: p.static_fps,
        codec: ENC_BACKEND.lock().unwrap().clone(),
        hardware: ENC_HARDWARE.load(Ordering::Relaxed),
        rate_control: ENC_RATE_CONTROL.lock().unwrap().clone(),
    }
}

/// P3-3 接口预留：按观看窗口尺寸建议订阅层。
/// 当前只发布单轨 `screen-quality`，返回值用于后续多档位/多轨时的选层，
/// 观感选择逻辑（setVideoQuality）在 renderer，需 Lead 派单后才能接线。
#[napi]
pub fn share_layer_for_viewport(width: u32, height: u32) -> String {
    if width >= 1600 || height >= 900 {
        "detail".to_string()
    } else {
        "smooth".to_string()
    }
}

/// 硬编能力检测：枚举编码器 + 实际打开结果由 start_encode 日志/统计体现。
#[napi]
pub fn detect_encode_capability() -> String {
    let probe = probe_encoders();
    if probe.chosen.is_none() {
        return "none".to_string();
    }
    // 强制无硬编时，即使 h264_mf 由系统 MFT 硬件实现，也按软件路径如实上报。
    if probe.forced_software {
        return "software".to_string();
    }
    let has_hw = probe.nvenc || probe.qsv || probe.amf;
    if !has_hw {
        return "software".to_string();
    }
    "hardware".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

    // ---- T-P42-05：IDR slice_type 7→2 重写器（纯函数，无全局量） ----

    /// 构造一个含 IDR slice（nal_type=5，slice_type=7）的最小 Annex-B 帧。
    /// NAL 体：[05][1 0001000 ...]——first_mb_in_slice='1'(0)，slice_type=7
    /// ue(v)=0001000，其后填充任意比特模拟 slice data。
    fn make_idr_payload(slice_type: u32) -> Vec<u8> {
        // slice_type 的 ue(v) 编码
        let bits = ue_bits(slice_type);
        // nal header (nal_ref_idc=3<<5 | 5) + first_mb_in_slice='1' + slice_type bits + 填充
        let mut nal_body: Vec<bool> = vec![];
        nal_body.push(true); // first_mb_in_slice=0 → bit '1'
        nal_body.extend(bits.iter().copied());
        // 填充 24bit 伪 slice data（1 与 0 混合，验证左移保真）
        for i in 0..24usize {
            nal_body.push(i % 3 != 0);
        }
        let mut body = vec![0u8; nal_body.len().div_ceil(8)];
        for (i, b) in nal_body.iter().enumerate() {
            if *b {
                body[i / 8] |= 1 << (7 - (i % 8));
            }
        }
        let mut payload = vec![0u8, 0, 0, 1]; // 4B 起始码
        payload.push(0x65); // nal_ref_idc=3, nal_unit_type=5 (IDR)
        payload.extend_from_slice(&body);
        payload
    }

    /// ue(v) 编码（k≥0 → 前导 0 数 = floor(log2(k+1))，后缀 = k+1 的二进制去首位）。
    fn ue_bits(k: u32) -> Vec<bool> {
        let v = k + 1;
        let n_bits = 32 - v.leading_zeros() as usize;
        let zeros = n_bits - 1;
        let mut out = vec![false; zeros];
        for i in (0..n_bits).rev() {
            out.push((v >> i) & 1 == 1);
        }
        out
    }

    fn read_ue(payload: &[u8], start_byte: usize) -> (u32, usize) {
        read_ue_at_bit(payload, start_byte * 8)
    }

    /// 从绝对 bit 位读 ue(v)（MSB first）。
    fn read_ue_at_bit(payload: &[u8], start_bit: usize) -> (u32, usize) {
        let mut pos = start_bit;
        let read = |p: &mut usize| -> u32 {
            let byte = payload[*p / 8];
            let bit = (byte >> (7 - (*p % 8))) & 1;
            *p += 1;
            bit as u32
        };
        let mut lz = 0;
        while read(&mut pos) == 0 {
            lz += 1;
        }
        let mut v = 1u32;
        for _ in 0..lz {
            v = (v << 1) | read(&mut pos);
        }
        (v - 1, pos)
    }

    #[test]
    fn rewrite_idr_slice_type_7_to_2() {
        let mut payload = make_idr_payload(7);
        assert!(rewrite_idr_slice_types(&mut payload), "slice_type=7 必须触发重写");
        // 重写后：first_mb_in_slice 之后读到 slice_type=2
        let body_start = 5; // 4B 起始码 + 1B nal header
        let (first_mb, pos) = read_ue(&payload, body_start);
        assert_eq!(first_mb, 0, "first_mb_in_slice 必须仍为 0");
        // 从 first_mb 结束的 bit 位继续读 slice_type
        let (slice_type, _) = read_ue_at_bit(&payload, pos);
        assert_eq!(slice_type, 2, "slice_type 必须重写为 2");
        // 伪 slice data 语义位保真：重写前后 payload 长度不变（尾 0 填充吸收 4bit 缩短）
        assert_eq!(payload.len(), make_idr_payload(2).len());
    }

    #[test]
    fn rewrite_idr_skips_non_7_slice_type() {
        for st in [0u32, 1, 2, 5, 9] {
            let mut payload = make_idr_payload(st);
            let before = payload.clone();
            assert!(!rewrite_idr_slice_types(&mut payload), "slice_type={st} 不应重写");
            assert_eq!(payload, before, "非 7 的 IDR 必须逐位不动");
        }
    }

    #[test]
    fn rewrite_idr_ignores_non_idr_nals() {
        // 只有 SPS(7)/PPS(8) 的关键帧前置段：无 IDR，零改动
        let mut payload = vec![0u8, 0, 0, 1, 0x67, 0xAB, 0xCD, 0, 0, 0, 1, 0x68, 0xEF];
        let before = payload.clone();
        assert!(!rewrite_idr_slice_types(&mut payload));
        assert_eq!(payload, before);
    }

    #[test]
    fn ue_bits_roundtrip() {
        for k in [0u32, 1, 2, 3, 6, 7] {
            let bits = ue_bits(k);
            let mut bytes = vec![0u8; bits.len().div_ceil(8) + 1];
            for (i, b) in bits.iter().enumerate() {
                if *b {
                    bytes[i / 8] |= 1 << (7 - (i % 8));
                }
            }
            let (v, _) = read_ue(&bytes, 0);
            assert_eq!(v, k, "ue_bits({k}) roundtrip");
        }
    }



    /// encode.rs 的全局原子（FORCE_KEY_PENDING / ENC_* 计数器）无会话隔离，
    /// 测试默认并行会互相污染（2.1.1 R10 新增用例放大了既有竞争：
    /// encode_stats_read_does_not_reset 的 store(90) 漏进 reset 测试、
    /// r10 用例末尾的 store(false) 清掉过 keyframe_request_is_one_shot 的请求位）。
    /// 凡触碰这些全局原子的测试统一持此锁串行；poisoned 时容忍继续（避免连锁 panic
    /// 掩盖首个真实失败）。
    static TEST_ATOMIC_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    fn lock_test_atomics() -> std::sync::MutexGuard<'static, ()> {
        TEST_ATOMIC_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// K-P43-A C-2：tiered_target_fps 滑窗三档语义（纯函数钉死）。
    #[test]
    fn kp43a_c2_tiered_target_fps_window_semantics() {
        // 常量口径先钉：窗 500ms / 地板 200ms（改值需同步台账与设计）。
        assert_eq!(LOW_DYNAMIC_WINDOW, Duration::from_millis(500));
        assert_eq!(MIN_SUPPRESS_FORCE_EMIT, Duration::from_millis(200));

        // 时钟页主场景：ratio 0.0015~0.02 窗内波动，win_peak≈0.01 → 恒 low 档
        //（1080p30：30/2=15 ≥10 → 15fps，4.63fps 封顶解除的直接判据）。
        assert_eq!(tiered_target_fps(0.005, 0.008, 30, 1, false), (15, 1));
        assert_eq!(tiered_target_fps(0.0199, 0.0199, 30, 1, false), (15, 1));
        // 瞬时小尖（ratio 0.01，<0.02）窗峰未及 0.02 → low 档（滑窗防抖语义：
        // 单帧小波动不提满帧档）。注意 ratio≥0.02 的帧是「本帧确有大变化」，
        // 即时提档 active（滑窗只防降档抖动，不遮蔽当帧大变化）。
        assert_eq!(tiered_target_fps(0.01, 0.005, 30, 1, false), (15, 1));
        // 窗峰到 0.02 → active 满帧（窗内持续小变化累积成真动态）。
        assert_eq!(tiered_target_fps(0.01, 0.02, 30, 1, false), (30, 2));
        // 当帧大变化 → 即时 active（不等待滑窗）。
        assert_eq!(tiered_target_fps(0.03, 0.005, 30, 1, false), (30, 2));
        // 真静态：ratio 与窗峰都 <0.0015 → static 档 1fps（C-2 不破坏省流语义）。
        assert_eq!(tiered_target_fps(0.0001, 0.0001, 30, 1, false), (1, 0));
        // 窗内曾有过变化、当前帧静止 → low 档（静态判定需全窗静止）。
        assert_eq!(tiered_target_fps(0.0001, 0.005, 30, 1, false), (15, 1));
        // mf_warmup 恒满帧（首包优先语义不变）。
        assert_eq!(tiered_target_fps(0.0001, 0.0001, 30, 1, true), (30, 2));
        // 低帧率 profile 的低档下限 10 兜底（profile.fps/2 < 10 时）。
        assert_eq!(tiered_target_fps(0.005, 0.005, 15, 1, false), (10, 1));
        assert_eq!(tiered_target_fps(0.005, 0.005, 12, 1, false), (10, 1));
    }

    /// K-P43-A C-2：force_emits 计数器入 reset 面（新会话归零，防跨会话污染判读）。
    #[test]
    fn kp43a_c2_force_emits_reset_surface() {
        let _g = lock_test_atomics();
        ENC_FORCE_EMITS.store(42, Ordering::Relaxed);
        reset_encode_stats();
        assert_eq!(encode_stats().force_emits, 0);
    }

    /// task-194 验收①：新会话计数器全 0（reset 后所有会话态字段归零）。
    #[test]
    fn reset_encode_stats_zeroes_session_counters() {
        let _g = lock_test_atomics();
        ENC_QUALITY_FRAMES.store(1234, Ordering::Relaxed);
        ENC_QUALITY_BYTES.store(9_999_999, Ordering::Relaxed);
        ENC_KEYFRAMES.store(7, Ordering::Relaxed);
        ENC_ENCODE_ERRORS.store(3, Ordering::Relaxed);
        reset_encode_stats();
        let st = encode_stats();
        assert_eq!(st.quality_frames, 0);
        assert_eq!(st.quality_bytes, 0.0);
        assert_eq!(st.keyframes, 0);
        assert_eq!(st.encode_errors, 0);
        assert!(st.measured_fps < 1.0, "清零后 elapsed 从此刻算起，fps 不应虚高");
        assert_eq!(st.avg_kbps, 0.0);
    }

    // ===== T-P3B-10：evaluate_content_policy 策略表（卡面点名单测）=====

    /// 滚动态：quality 帧率提到满档（PROFILE_SMOOTH60.fps=60 ≥ 档位 fps 上限由
    /// 消费点 min(profile.fps) 兜底），motion 保持关（滚动文本由 quality 满帧承载）。
    #[test]
    fn policy_scroll_full_fps() {
        let p = evaluate_content_policy(crate::content::ScreenContent::Scroll, false);
        assert!(!p.motion_track, "滚动态 motion 必须关");
        assert_eq!(p.fps_cap, 60, "滚动态 quality 帧率提到满档（60）");
        assert!(p.fps_cap >= 30, "提档不得低于 30fps");
    }

    /// 文本态：仅 quality 轨——motion 关 + 帧率不干预（0，静态门控/1fps 节流承担省流）。
    #[test]
    fn policy_text_motion_off() {
        let p = evaluate_content_policy(crate::content::ScreenContent::Text, false);
        assert!(!p.motion_track, "文本态 motion 必须关");
        assert_eq!(p.fps_cap, 0, "文本态不干预帧率（静态节流语义保持）");
    }

    /// 游戏态：motion 开 + quality 帧率提满。
    #[test]
    fn policy_game_motion_on() {
        let p = evaluate_content_policy(crate::content::ScreenContent::Game, false);
        assert!(p.motion_track, "游戏态 motion 必须开");
        assert_eq!(p.fps_cap, 60, "游戏态 quality 帧率提满");
    }

    /// 视频态：motion 开（T-P3B-07/T-P3B-08 双轨承载动态），帧率不干预
    /// （高 dirty 自走 active 档满帧，无需内容 cap）。
    #[test]
    fn policy_video_motion_on_no_fps_override() {
        let p = evaluate_content_policy(crate::content::ScreenContent::Video, false);
        assert!(p.motion_track, "视频态 motion 必须开");
        assert_eq!(p.fps_cap, 0, "视频态不干预帧率");
    }

    /// 策略表与 current 参数无关（current 供调用方比较去重，卡面签名钉住）。
    #[test]
    fn policy_table_independent_of_current() {
        for kind in [
            crate::content::ScreenContent::Text,
            crate::content::ScreenContent::Scroll,
            crate::content::ScreenContent::Video,
            crate::content::ScreenContent::Game,
        ] {
            assert_eq!(evaluate_content_policy(kind, false), evaluate_content_policy(kind, true));
        }
    }

    /// content_kind_from_str 反向映射：content_stats().current 串 → 态（未知归 Text）。
    #[test]
    fn content_kind_roundtrip() {
        use crate::content::ScreenContent as K;
        assert_eq!(content_kind_from_str("text"), K::Text);
        assert_eq!(content_kind_from_str("scroll"), K::Scroll);
        assert_eq!(content_kind_from_str("video"), K::Video);
        assert_eq!(content_kind_from_str("game"), K::Game);
        assert_eq!(content_kind_from_str(""), K::Text);
        assert_eq!(content_kind_from_str("bogus"), K::Text);
        // 与 as_str 严格互逆
        for k in [K::Text, K::Scroll, K::Video, K::Game] {
            assert_eq!(content_kind_from_str(k.as_str()), k);
        }
    }


    /// task-204 验收：请求是一次性的（下一帧消费后清零，不得常开）。
    #[test]
    fn keyframe_request_is_one_shot() {
        let _g = lock_test_atomics();
        request_keyframe();
        assert!(FORCE_KEY_PENDING.swap(false, Ordering::AcqRel), "请求必须由下一帧消费");
        assert!(!FORCE_KEY_PENDING.swap(false, Ordering::AcqRel), "只对一帧生效，不得常开");
    }

    /// R10 验收：节流判定语义——常规间隔不足即拦、PLI pending 即时放行、
    /// 首帧永不拦、PLI 绕过帧之后 min_iv 从绕过帧时刻重臂（紧邻常规帧仍被拦）。
    #[test]
    fn r10_should_skip_frame_semantics() {
        let min_iv = Duration::from_millis(750);
        // 常规节流：上一帧已发出、间隔不足 → 跳过。
        assert!(should_skip_frame(true, Duration::from_millis(100), min_iv, false));
        // 间隔达到 min_iv（含 25% 容差的设计值）→ 放行。
        assert!(!should_skip_frame(true, Duration::from_millis(750), min_iv, false));
        // 首帧（sent_any=false）永不跳过。
        assert!(!should_skip_frame(false, Duration::from_millis(0), min_iv, false));
        // R10 核心：PLI pending 时即便间隔仅 1ms 也即时放行（绕过 750ms 节流窗）。
        assert!(!should_skip_frame(true, Duration::from_millis(1), min_iv, true));
        // 绕过帧成功送编后 cap.last_emit 更新（尾段 `cap.last_emit = now`），
        // 紧邻常规帧从绕过帧起算 min_iv → 仍被拦（不得连环放行）。
        assert!(should_skip_frame(true, Duration::from_millis(100), min_iv, false));
        // PLI 已被绕过帧消费（pending=false），下一帧回归常规节流。
        assert!(should_skip_frame(true, Duration::from_millis(200), min_iv, false));
    }

    /// R10 验收：未放行帧不消耗请求——节流拦截路径 return 于 swap 消费之前，
    /// pending 保持置位（与 task-204「节流丢帧不消耗请求」一致）。
    /// 这里以纯函数钉住判定：skip=true 时调用方在 swap 前返回，pending 不受影响。
    #[test]
    fn r10_skip_path_returns_before_pending_consumption() {
        let _g = lock_test_atomics();
        let min_iv = Duration::from_millis(750);
        // 模拟静态 1fps 会话中 PLI 刚被消费后的下一帧：间隔不足、无 pending → 拦截。
        assert!(should_skip_frame(true, Duration::from_millis(50), min_iv, false));
        // PLI 置位（观看端重订阅）→ 同样间隔立即放行。
        assert!(!should_skip_frame(true, Duration::from_millis(50), min_iv, true));
        // 放行帧消费后 pending 清零，模拟队列满回滚路径：store(true) 后下帧再绕过。
        FORCE_KEY_PENDING.store(false, Ordering::Release);
        request_keyframe();
        assert!(FORCE_KEY_PENDING.load(Ordering::Acquire), "请求置位必须可见");
        FORCE_KEY_PENDING.store(false, Ordering::Release); // 测试隔离。
    }

    /// T-P3B-04（R10-KL1）验收：FORCE_IDR_PENDING 置位时，即便距上一帧仅 10ms
    /// （静态档 750ms 节流窗内）也必须放行——兜底 IDR 帧不得等节流窗（修复前长尾
    /// 773-811ms）。并钉住全生命周期：置位→放行→消费清零→（模拟 QSV 仍不吐 key）
    /// worker 重置位→再次放行→兜底解除清零，pending 不得悬挂常开。
    #[test]
    fn force_idr_bypasses_throttle() {
        let _g = lock_test_atomics();
        let min_iv = Duration::from_millis(750);
        FORCE_IDR_PENDING.store(false, Ordering::Release);
        // 置位前：间隔 10ms 被常规节流拦截（对照组）。
        assert!(should_skip_frame(true, Duration::from_millis(10), min_iv, false));
        // worker 首次进入 GOP=1 兜底（模拟 encode_nv12 中 force_key miss 分支）。
        FORCE_IDR_PENDING.store(true, Ordering::Release);
        // 置位后：同样 10ms 间隔即时放行（should_skip_frame=false=不跳过）——修复点本体。
        let bypass = !should_skip_frame(true, Duration::from_millis(10), min_iv, FORCE_IDR_PENDING.load(Ordering::Acquire));
        assert!(bypass, "兜底 pending 必须绕过 750ms 静态节流窗（R10-KL1）");
        // 该帧成功送编 → 采集侧消费 pending（一次性）。
        FORCE_IDR_PENDING.store(false, Ordering::Release);
        // pending 清零后紧邻帧回归常规节流，不得常开。
        assert!(
            should_skip_frame(true, Duration::from_millis(10), min_iv, FORCE_IDR_PENDING.load(Ordering::Acquire)),
            "兜底消费后不得继续绕过节流（悬挂=常开绕行）"
        );
        // 模拟 QSV 仍不吐 key：worker 下一轮 force_key miss 重新置位 → 再次放行。
        FORCE_IDR_PENDING.store(true, Ordering::Release);
        assert!(!should_skip_frame(true, Duration::from_millis(5), min_iv, FORCE_IDR_PENDING.load(Ordering::Acquire)));
        // 兜底解除（saw_key 恢复 nominal_gop）→ worker 同笔清零 → 回归常规。
        FORCE_IDR_PENDING.store(false, Ordering::Release);
        assert!(should_skip_frame(true, Duration::from_millis(10), min_iv, FORCE_IDR_PENDING.load(Ordering::Acquire)));
    }

    /// KV-2601 验收①：should_force_key 五条件装配语义——
    /// 兜底 pending（idr_pending_gate）放行帧必须带 pict_type=I 重试；其余
    /// 四条件（首帧/key_iv 周期/静态→动态切换/PLI 请求）回归钉住不被本次改动破坏。
    #[test]
    fn kv2601_force_key_assembly() {
        let key_iv = 5_000_000i64; // 静态档 5s
        // 常规 delta 帧：非首帧、周期未到、无切换、无请求 → 不 force。
        assert!(!should_force_key(true, 1_000_000, key_iv, false, false, false));
        // 首帧必 force。
        assert!(should_force_key(false, 0, key_iv, false, false, false));
        // key_iv 周期到期必 force。
        assert!(should_force_key(true, key_iv, key_iv, false, false, false));
        // 静态→动态切换必 force（新观看者快速出画）。
        assert!(should_force_key(true, 1_000_000, key_iv, true, false, false));
        // PLI 请求必 force（task-204 既有语义）。
        assert!(should_force_key(true, 1_000_000, key_iv, false, true, false));
        // KV-2601 修复点本体：兜底 pending 放行帧必 force——qsv-icq 忽略
        // pict_type=I 时兜底帧若编成 delta，请求永不兑现（1334 条循环 miss）。
        assert!(
            should_force_key(true, 1_000_000, key_iv, false, false, true),
            "兜底放行帧必须带 pict_type=I 重试（KV-2601）"
        );
    }

    /// KV-2601 验收②：兜底 force 重试的收敛与限界——兜底周期内（force_idr_active
    /// latch 置位期间）idr_pending_gate 为 true → 每个放行帧都带 I 请求重试；
    /// saw_key 解除（模拟 qsv forced_idr=1 兑现或周期 IDR 到来）后 gate=false →
    /// 回归 delta，不会常开（防饿死：重试消耗由 latch 生命周期限定）。
    #[test]
    fn kv2601_force_key_retry_bounded_by_idr_latch() {
        // 兜底周期内：PLI 未再请求，但 gate=true → 重试 force。
        assert!(should_force_key(true, 100_000, 5_000_000, false, false, true));
        // 同一时刻 latch 解除（saw_key）：gate=false → 不再 force（回归常规装配）。
        assert!(!should_force_key(true, 100_000, 5_000_000, false, false, false));
        // 周期 60 帧 × 1fps = 60s 上限语义不受影响（qsv forced_idr 被拒时的
        // 退化路径仍由 key_iv 周期兜底）。
        assert!(should_force_key(true, 60_000_000, 5_000_000, false, false, false));
    }

    /// T-P3B-08：per-track 关键帧请求语义——request_keyframe_track("motion") 置位
    /// MOTION_KEY_PENDING 且不影响 quality 的 FORCE_KEY_PENDING；两轨 pending 互相
    /// 独立（screen-smooth 观看端 PLI 不触发 quality IDR）；未知轨名被拒绝。
    /// set_motion_track(false) 清残留 pending（不悬挂）。
    #[test]
    fn request_keyframe_track_routes_per_track() {
        let _g = lock_test_atomics();
        FORCE_KEY_PENDING.store(false, Ordering::Release);
        MOTION_KEY_PENDING.store(false, Ordering::Release);
        // motion 路由：只置 motion 位。
        assert!(request_keyframe_track("motion"));
        assert!(MOTION_KEY_PENDING.load(Ordering::Acquire), "motion PLI 必须置位");
        assert!(!FORCE_KEY_PENDING.load(Ordering::Acquire), "不得污染 quality PLI 位");
        MOTION_KEY_PENDING.store(false, Ordering::Release);
        // quality 路由：只置 quality 位。
        assert!(request_keyframe_track("quality"));
        assert!(FORCE_KEY_PENDING.load(Ordering::Acquire), "quality PLI 必须置位");
        assert!(!MOTION_KEY_PENDING.load(Ordering::Acquire), "不得污染 motion PLI 位");
        FORCE_KEY_PENDING.store(false, Ordering::Release);
        // 未知轨名拒绝（返回 false，两位均不动）。
        assert!(!request_keyframe_track("bogus"));
        assert!(!FORCE_KEY_PENDING.load(Ordering::Acquire));
        assert!(!MOTION_KEY_PENDING.load(Ordering::Acquire));
        // 残留清零：模拟 unpublish 竞态置位后 stop 路径清 pending。
        MOTION_KEY_PENDING.store(true, Ordering::Release);
        set_motion_track(false); // 幂等关闭（本就未开启），仍须清 motion pending。
        assert!(!MOTION_KEY_PENDING.load(Ordering::Acquire), "停用路径必须清残留 pending");
    }

    /// T-P3B-08：motion 预算暴露语义——未开启时 0（ABR 预算口径回归 T-P3B-05 单轨）；
    /// 开启（需 quality 编码在跑，用 motion_track_running 门模拟拒绝路径）时等于
    /// PROFILE_SMOOTH60.target_kbps=2000。motion_track_running 与 MOTION_ENABLED
    /// 同源（编码未跑时 set_motion_track(true) 被拒 ⇒ budget 保持 0）。
    #[test]
    fn motion_track_budget_zero_when_disabled() {
        let _g = lock_test_atomics();
        // 无 quality 会话（测试进程默认态）：启动被拒 → MOTION_ENABLED 保持 false。
        assert!(!set_motion_track(true), "无编码会话时 motion 启动必须被拒");
        assert!(!motion_track_running());
        assert_eq!(
            motion_track_budget_kbps(),
            0,
            "motion 未开启时预算必须为 0（单轨口径）"
        );
        // 预算常量钉住：PROFILE_SMOOTH60.target_kbps=2000（ABR 扣减份额）。
        assert_eq!(motion_profile().target_kbps, 2000);
    }

    /// task-194 验收②：同一会话内重复读取必须稳定（读取不得清零）。
    #[test]
    fn encode_stats_read_does_not_reset() {
        let _g = lock_test_atomics();
        reset_encode_stats();
        ENC_QUALITY_FRAMES.store(90, Ordering::Relaxed);
        ENC_QUALITY_BYTES.store(1_000_000, Ordering::Relaxed);
        let a = encode_stats();
        let b = encode_stats();
        assert_eq!(a.quality_frames, 90);
        assert_eq!(b.quality_frames, 90, "第二次读取不得归零");
        assert!(b.quality_bytes >= 1_000_000.0);
        assert!(b.avg_kbps > 0.0);
    }

    /// T-P3A-05 验收：contentKind 解析——缺省/未知值回落 text，motion 精确匹配。
    #[test]
    fn p3a05_content_kind_parsing() {
        assert_eq!(ContentKind::from_opt_str(None), ContentKind::Text);
        assert_eq!(ContentKind::from_opt_str(Some("")), ContentKind::Text);
        assert_eq!(ContentKind::from_opt_str(Some("text")), ContentKind::Text);
        assert_eq!(ContentKind::from_opt_str(Some("TEXT")), ContentKind::Text, "大小写不敏感");
        assert_eq!(ContentKind::from_opt_str(Some(" motion ")), ContentKind::Motion, "trim 后匹配");
        assert_eq!(ContentKind::from_opt_str(Some("unknown")), ContentKind::Text, "未知值回落 text（向后兼容）");
    }

    /// T-P3A-05 验收：ShareParams.content_kind 透传到 ShareProfile。
    #[test]
    fn p3a05_content_kind_passthrough() {
        let mut p = ShareParams {
            width: 1920, height: 1080, fps: 30,
            target_kbps: Some(5000), max_kbps: Some(6000),
            content_kind: Some("motion".to_string()),
        };
        let prof = profile_from_params(&p);
        assert_eq!(prof.content_kind, ContentKind::Motion);
        p.content_kind = None;
        let prof = profile_from_params(&p);
        assert_eq!(prof.content_kind, ContentKind::Text, "缺省 text");
    }

    /// T-P3A-05 验收：GOP 档位化——文本 g=60 / fps<30 用 2×fps；运动 g=fps；keyint_min=gop/2。
    #[test]
    fn p3a05_gop_for_fps_semantics() {
        // 文本 1080p30/60：固定 g=60（2 秒 IDR）。
        assert_eq!(gop_for_fps(30, ContentKind::Text), (60, 30));
        assert_eq!(gop_for_fps(60, ContentKind::Text), (60, 30));
        // 文本低帧率档（如 15fps）：g=2×fps=30（仍 2 秒周期）。
        assert_eq!(gop_for_fps(15, ContentKind::Text), (30, 15));
        // 运动：g=fps（1 秒 IDR，P3-1 既有语义）。
        assert_eq!(gop_for_fps(30, ContentKind::Motion), (30, 15));
        assert_eq!(gop_for_fps(60, ContentKind::Motion), (60, 30));
        assert_eq!(gop_for_fps(15, ContentKind::Motion), (15, 7));
        // 边界 clamp：fps 下限 5。
        assert_eq!(gop_for_fps(1, ContentKind::Motion), (5, 2));
    }

    /// T-P3A-05 验收：NVENC 文本/运动参数集差异——preset/tune 分档、
    /// 文本独有 multipass/forced-idr/aq-strength，运动独有 temporal-aq=1。
    #[test]
    fn p3a05_nvenc_opt_table_text_vs_motion() {
        fn get<'a>(opts: &[Opt<'a>], k: &str) -> Option<&'a str> { opts.iter().find(|o| o.k == k).map(|o| o.v) }
        let text = encoder_opt_table("h264_nvenc", ContentKind::Text);
        let motion = encoder_opt_table("h264_nvenc", ContentKind::Motion);
        // 共同基线。
        assert_eq!(get(&text, "rc"), Some("vbr"));
        assert_eq!(get(&motion, "rc"), Some("vbr"));
        // 文本：p6 + hq。
        assert_eq!(get(&text, "preset"), Some("p6"));
        assert_eq!(get(&text, "tune"), Some("hq"));
        assert_eq!(get(&text, "temporal-aq"), Some("0"));
        assert!(get(&text, "multipass").is_some(), "文本档独有 multipass");
        assert!(get(&text, "forced-idr").is_some(), "文本档独有 forced-idr");
        assert!(get(&text, "aq-strength").is_some());
        // 运动：p5 + ll + temporal-aq 1；无 multipass。
        assert_eq!(get(&motion, "preset"), Some("p5"));
        assert_eq!(get(&motion, "tune"), Some("ll"));
        assert_eq!(get(&motion, "temporal-aq"), Some("1"));
        assert!(get(&motion, "multipass").is_none(), "运动档无 multipass");
        // AQ 系全是 soft（被拒不 fatal）。
        for o in &text {
            if o.k.contains("aq") || o.k == "multipass" || o.k == "forced-idr" {
                assert!(o.degradable, "{} 必须 soft", o.k);
            }
        }
    }

    /// T-P3A-05 验收：QSV/AMF/MF 参数表——scenario/extbrc/vbaq 均 soft（老驱动降级不失败）。
    #[test]
    fn p3a05_qsv_amf_soft_options() {
        let qsv = encoder_opt_table("h264_qsv", ContentKind::Text);
        let amf = encoder_opt_table("h264_amf", ContentKind::Text);
        let mf = encoder_opt_table("h264_mf", ContentKind::Text);
        fn soft<'a>(opts: &[Opt<'a>], k: &str) -> Option<bool> { opts.iter().find(|o| o.k == k).map(|o| o.degradable) }
        assert_eq!(soft(&qsv, "scenario"), Some(true), "QSV scenario 必须 soft");
        assert_eq!(soft(&qsv, "extbrc"), Some(true), "QSV extbrc 必须 soft");
        assert_eq!(soft(&qsv, "async_depth"), Some(false), "async_depth=1 是首屏不黑屏的关键，保持 required");
        assert_eq!(soft(&amf, "vbaq"), Some(true));
        assert_eq!(soft(&amf, "preanalysis"), Some(true));
        assert_eq!(soft(&mf, "scenario"), Some(true));
        // 运动档 QSV 才有 low_delay_brc。
        let qsv_m = encoder_opt_table("h264_qsv", ContentKind::Motion);
        assert!(qsv_m.iter().any(|o| o.k == "low_delay_brc"));
        assert!(!qsv.iter().any(|o| o.k == "low_delay_brc"));
    }

    // ===== T-P3B-01：脏区/哈希门控 =====

    /// 构造一份 64×36 采样：base 全 128；rect 可在 [x0,x1)×[y0,y1) 区域填 value。
    fn sample_with(rect: Option<(usize, usize, usize, usize, u8)>) -> Vec<u8> {
        let mut s = vec![128u8; SAMPLE_N];
        if let Some((x0, y0, x1, y1, v)) = rect {
            for gy in y0..y1.min(SAMPLE_GY) {
                for gx in x0..x1.min(SAMPLE_GX) {
                    s[gy * SAMPLE_GX + gx] = v;
                }
            }
        }
        s
    }

    /// T-P3B-01 验收①（前半）：门控判定语义——
    /// 静态相同帧抑制；首帧 / PLI pending / MF 预热 / 脏区超阈 / 哈希变化 均不抑制。
    #[test]
    fn frame_metrics_gate() {
        // 前提：帧指标计算本身可用——静态样本边缘密度 0，矩形样本有边缘。
        let m_static = FrameMetrics { dirty_ratio: 0.0, edge_density: sobel_edge_density(&sample_with(None)), hash64: fnv1a64(&sample_with(None)), dirty_band_ratio: 0.0, scroll_dir: 0 };
        let m_moved = FrameMetrics { dirty_ratio: 0.30, edge_density: sobel_edge_density(&sample_with(Some((10, 5, 40, 20, 255)))), hash64: fnv1a64(&sample_with(Some((10, 5, 40, 20, 255)))), dirty_band_ratio: 0.0, scroll_dir: 0 };
        assert!(m_static.edge_density < 0.001, "纯平场无边缘");
        assert!(m_moved.edge_density > 0.0, "矩形边界必须有边缘");
        assert_ne!(m_static.hash64, m_moved.hash64, "不同内容哈希必须不同");

        // 静态且哈希一致 → 抑制。
        assert!(should_suppress(0.005, m_static.hash64, m_static.hash64, true, false, false));
        // 首帧永不抑制。
        assert!(!should_suppress(0.0, m_static.hash64, m_static.hash64, false, false, false));
        // PLI pending 不抑制（关键帧请求必须兑现）。
        assert!(!should_suppress(0.0, m_static.hash64, m_static.hash64, true, true, false));
        // MF 预热期不抑制（全帧率填 MFT 管线）。
        assert!(!should_suppress(0.0, m_static.hash64, m_static.hash64, true, false, true));
        // 脏区超阈值不抑制。
        assert!(!should_suppress(SUPPRESS_DIRTY_RATIO, m_static.hash64, m_static.hash64, true, false, false));
        // 哈希变化（画面有变）不抑制——即便脏区比值低于阈值（如规则渐变 <2% 格子变化）。
        assert!(!should_suppress(0.01, m_moved.hash64, m_static.hash64, true, false, false));
    }

    /// T-P3B-01 验收①（中）：哈希不变不编码——静态帧序列经 gate 后 FNV 哈希
    /// 稳定（同一画面两次采样哈希逐位一致），画面微变（单格）哈希必变。
    /// 这钉住「哈希相等 ⇒ 内容逐字节相同」的门控前提。
    #[test]
    fn hash_unchanged_no_encode() {
        let a = sample_with(None);
        let b = sample_with(None); // 同一静态画面两次采样
        assert_eq!(fnv1a64(&a), fnv1a64(&b), "相同内容哈希必须一致");
        // 单格 1 级灰度差（128→129）：脏区判定（>6）看不见，但哈希必须看见。
        let mut c = sample_with(None);
        c[SAMPLE_N / 2] = 129;
        assert_ne!(fnv1a64(&a), fnv1a64(&c), "任何采样字节变化都必须改变哈希");
        // 与 FNV-1a 64 标准测试向量对齐（"foobar" → 0x85944171f73967e8），钉住实现正确性。
        assert_eq!(fnv1a64(b"foobar"), 0x85944171f73967e8);
        // 「只有送编成功的帧才刷新 last_encoded_hash」的序列语义（复刻 feed_capture_pixels
        // 的判定顺序）：首帧放行并建立基准 → 同画面帧被抑制（基准不刷新）→ 画面变化放行
        // 并刷新基准 → 画面切回旧内容（哈希≠基准）放行 → 稳定在新画面后再次被抑制。
        let h1 = fnv1a64(&a);
        let h2 = fnv1a64(&c);
        let mut last_sent_hash = 0u64;
        let mut sent_any = false;
        // 首帧：永不抑制。
        assert!(!should_suppress(1.0, h1, last_sent_hash, sent_any, false, false));
        sent_any = true;
        last_sent_hash = h1; // 送编成功，刷新基准。
        // 静态帧（同画面重采样，哈希必然一致）→ 抑制，且基准不刷新（保持 h1）。
        assert!(should_suppress(0.0, h1, last_sent_hash, sent_any, false, false));
        assert_eq!(last_sent_hash, h1);
        // 画面变化（脏区 30%）→ 放行。
        assert!(!should_suppress(0.30, h2, last_sent_hash, sent_any, false, false));
        last_sent_hash = h2;
        // 画面切回内容 1：哈希与基准（h2）不同 → 放行（哈希门控不误伤内容切换）。
        assert!(!should_suppress(0.30, h1, last_sent_hash, sent_any, false, false));
        last_sent_hash = h1;
        // 稳定回画面 1 → 再次抑制。
        assert!(should_suppress(0.0, h1, last_sent_hash, sent_any, false, false));
    }

    /// T-P3B-01 验收①（后）+②：ENC_SUPPRESSED 原子纳入 stats 与 reset——
    /// 计数可见、reset 归零、EncodeStats.suppressed_frames 字段可读。
    #[test]
    fn static_supp_counter() {
        let _g = lock_test_atomics();
        reset_encode_stats();
        assert_eq!(encode_stats().suppressed_frames, 0, "reset 后抑制计数为 0");
        ENC_SUPPRESSED.store(4321, Ordering::Relaxed);
        let st = encode_stats();
        assert_eq!(st.suppressed_frames, 4321, "stats 必须能读到抑制计数");
        // 重复读稳定（不因读取清零）。
        assert_eq!(encode_stats().suppressed_frames, 4321);
        reset_encode_stats();
        assert_eq!(encode_stats().suppressed_frames, 0, "reset 必须清零抑制计数");
    }

    // ===== T-P3B-06：SPS/PPS 解析与前置 =====

    /// 合成最小合法 NAL 头字节（nal_header：forbidden_zero=0, nal_ref_idc=3, type）。
    const fn nal(type_: u8) -> u8 {
        0x60 | type_
    }

    /// T-P3B-06 验收①：SPS/PPS 存在性判定——喂带/不带参数集的关键帧样本，
    /// annexb_split/nal_types/extract_sps_pps_bytes 三层都钉住。
    #[test]
    fn sps_pps_present_detect() {
        // 合成 Annex-B：IDR(5) 裸帧 = [00 00 00 01][IDR 头+体]
        let idr_only = [0u8, 0, 0, 1, nal(5), 0xAA, 0xBB];
        assert_eq!(nal_types(&idr_only), vec![5], "裸 IDR 只有一个 NAL 5");
        assert!(extract_sps_pps_bytes(&idr_only).is_none(), "裸 IDR 抽不出参数集");
        // 自含流：SPS(7)+PPS(8)+IDR(5)
        let mut full = vec![0u8, 0, 0, 1, nal(7), 0x01, 0x02, 0x03];
        full.extend_from_slice(&[0, 0, 0, 1, nal(8), 0x04]);
        full.extend_from_slice(&[0, 0, 0, 1, nal(5), 0xAA]);
        assert_eq!(nal_types(&full), vec![7, 8, 5], "三 NAL 依次判定");
        let got = extract_sps_pps_bytes(&full).expect("自含流必抽出 SPS+PPS");
        // SPS 段 [0001 67 010203] 8B + PPS 段 [0001 68 04] 6B = 14B（按流内序拼接）
        assert_eq!(got, &full[0..14], "抽取=SPS 段+PPS 段（含起始码，按流内序）");
        // 3 字节起始码（00 00 01）同样识别
        let sc3 = [0u8, 0, 1, nal(7), 0x11, 0, 0, 1, nal(8), 0x22];
        let got3 = extract_sps_pps_bytes(&sc3).expect("3 字节起始码兼容");
        assert_eq!(got3.len(), 10);
        // 只有 SPS 缺 PPS → None（前置条件要求两者齐备）
        let sps_only = [0u8, 0, 0, 1, nal(7), 0x01];
        assert!(extract_sps_pps_bytes(&sps_only).is_none());
    }

    /// T-P3B-06 验收①：ensure_sps_pps 幂等——已含 NAL 7/8 的关键帧不得重复前置；
    /// 缺失时前置缓存一次；前置后的帧再次进入判定不产生双重前缀。
    #[test]
    fn sps_prepend_idempotent() {
        let mut cache: Option<Vec<u8>> = Some(vec![0, 0, 0, 1, nal(7), 0x01, 0x02, 0, 0, 0, 1, nal(8), 0x04]);
        // 裸 IDR + 缓存 → 前置发生
        let mut pkt = vec![0, 0, 0, 1, nal(5), 0xAA];
        assert!(ensure_sps_pps(&mut pkt, &mut cache), "缺失参数集必须触发前置");
        assert!(pkt.starts_with(&[0, 0, 0, 1, nal(7)]), "前置后必须以 SPS 起始");
        assert_eq!(nal_types(&pkt), vec![7, 8, 5], "前置后三 NAL 完整");
        // 幂等：前置后的帧再进一遍（模拟同一 payload 重入/下一自含帧）不再增长
        let len1 = pkt.len();
        assert!(!ensure_sps_pps(&mut pkt, &mut cache), "已自含帧不得再次前置");
        assert_eq!(pkt.len(), len1, "幂等：长度不变");
        // 自含帧会刷新缓存——缓存内容应与帧内参数集一致
        assert_eq!(cache.as_ref().unwrap(), &pkt[0..13], "自含帧刷新缓存");
        // 无缓存 + 裸 IDR：不前置不报错（等 extradata 或首个自含关键帧）
        let mut bare = vec![0, 0, 0, 1, nal(5), 0xBB];
        let mut no_cache: Option<Vec<u8>> = None;
        assert!(!ensure_sps_pps(&mut bare, &mut no_cache), "无缓存时不得前置");
        assert_eq!(bare.len(), 6, "payload 原样保留");
    }

    /// T-P3B-06 验收③：真实素材驱动——clips/detail-1080p30.h264 关键帧流
    /// 必须被解析出 NAL 7/8（解析器对真实编码器输出成立，非只对合成样本）。
    #[test]
    fn sps_pps_parse_real_clip_keyframes() {
        let clip = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .map(|p| p.join("tests").join("2026-11-03-P3屏幕共享").join("clips").join("detail-1080p30.h264"))
            .find(|p| p.exists())
            .expect("素材库 detail-1080p30.h264 必须存在（仓库相对布局）");
        let data = std::fs::read(&clip).expect("素材可读");
        let nals = annexb_split(&data);
        assert!(nals.len() > 10, "真实流 NAL 数量合理（got {}）", nals.len());
        let types: Vec<u8> = nal_types(&data);
        assert!(types.contains(&7), "真实流必含 SPS（NAL 7）");
        assert!(types.contains(&8), "真实流必含 PPS（NAL 8）");
        assert!(types.contains(&5), "真实流必含 IDR（NAL 5）");
        // 抽取出的参数集字节可再解析回 7/8（往返一致）
        let sps_pps = extract_sps_pps_bytes(&data).expect("真实流抽参数集");
        assert_eq!(nal_types(&sps_pps), vec![7, 8], "参数集往返一致");
        // 用真实参数集走一遍前置链路
        let mut cache: Option<Vec<u8>> = Some(sps_pps);
        let mut pkt = vec![0, 0, 0, 1, nal(5), 0xCC];
        assert!(ensure_sps_pps(&mut pkt, &mut cache));
        assert_eq!(nal_types(&pkt), vec![7, 8, 5]);
    }
    // ===== T-P3B-05：ABR 公式/迟滞/慢升快降 =====

    /// 验收①：映射公式 min(8000, ×0.8−128)——三边界+常例。
    #[test]
    fn abr_cap_formula() {
        // 常例：2Mbps → 1600−128=1472
        assert_eq!(abr_video_cap_kbps(2_000_000), 1_472);
        // 硬上限：100Mbps → min(8000, 80000−128)=8000
        assert_eq!(abr_video_cap_kbps(100_000_000), ABR_VIDEO_CAP_MAX_KBPS);
        // 下限保护：50kbps → 40−128 饱和到 200
        assert_eq!(abr_video_cap_kbps(50_000), 200);
        // 恰好等于上限边界：10Mbps → 8000−128=7872（未触顶）
        assert_eq!(abr_video_cap_kbps(10_000_000), 7_872);
        assert_eq!(AUDIO_RESERVE_KBPS, 128);
    }

    /// 验收①：20% 迟滞——±20% 内不动、越界才动、零基线视为需建基。
    #[test]
    fn abr_hysteresis_20pct() {
        assert!(!abr_should_adjust(1_000, 1_000), "不变不动");
        assert!(!abr_should_adjust(1_000, 800), "−20% 恰在界内不动");
        assert!(!abr_should_adjust(1_000, 1_200), "+20% 恰在界内不动");
        assert!(abr_should_adjust(1_000, 799), "−20.1% 越界");
        assert!(abr_should_adjust(1_000, 1_201), "+20.1% 越界");
        assert!(abr_should_adjust(0, 500), "零基线（会话首样本）视为需建基");
    }

    /// 验收①：慢升快降——带内样本完全不动（迟滞前移进决策器：基线不挪）；
    /// 越下带需持久性降确认（两样本间隔 ≥3s，挡静态桌面 TWCC 塌陷毛刺）；
    /// 越上带需连续 2 样本，任何带内回落清计数。
    #[test]
    fn abr_down_fast_up_slow() {
        let mut d = AbrDecider::new(2);
        // 首样本只建基线（时钟从 0 起）
        assert_eq!(d.feed(1_000, 0), None);
        assert_eq!(d.current_kbps, 1_000);
        // 带内抖动（800..1200）：基线不动、不触发、计数清零
        assert_eq!(d.feed(1_100, 100), None, "带内上升不动基线");
        assert_eq!(d.current_kbps, 1_000);
        assert_eq!(d.feed(850, 200), None, "带内下降不动基线");
        assert_eq!(d.current_kbps, 1_000);
        // 锯齿爬升逐格漏过旧实现的场景：1000→1100→1210→1330——
        // 每一步相对上一格都在迟滞带内，相对基线已越上带；带内样本清计数，
        // 只有连续越上带样本才放行。
        assert_eq!(d.feed(1_210, 300), None, "越上带第一步不生效");
        assert_eq!(d.current_kbps, 1_000, "越上带未确认前基线不挪");
        assert_eq!(d.feed(1_330, 400), Some(1_330), "连续越上带第二样本放行");
        assert_eq!(d.current_kbps, 1_330);
        // 放行（t=400）进入 30s 冷却窗：窗内降样本忽略（回声期不决策）
        assert_eq!(d.feed(900, 500), None, "冷却窗内越下带忽略");
        assert_eq!(d.current_kbps, 1_330);
        // 冷却窗满（≥30_400）后：越下带第一步只计数不生效（降确认锚点）
        assert_eq!(d.feed(900, 30_500), None, "窗满后越下带第一步计数");
        assert_eq!(d.current_kbps, 1_330, "降未确认基线不挪");
        // 间隔 100ms < 3s：毛刺，不放行（锚点不挪，等更晚样本拉间距）
        assert_eq!(d.feed(900, 30_600), None, "间隔不足视为毛刺");
        assert_eq!(d.current_kbps, 1_330);
        // 间隔 ≥3s：真实拥塞持续，放行
        assert_eq!(d.feed(900, 33_700), Some(900), "间隔≥3s 放行");
        assert_eq!(d.current_kbps, 900);
        // 带内不动
        assert_eq!(d.feed(950, 33_800), None);
        assert_eq!(d.current_kbps, 900);
    }

    /// 验收③防抖口径：静态桌面 REMB 塌陷毛刺被降确认+塌底保护挡住。
    /// P3B-05 台架实测轨迹（7min/9 次重开）：2272 稳态 → 单样本 200 塌底 →
    /// 回升 2272 → 慢升确认触发重开。修复后：单样本塌陷被降确认挡住；
    /// 塌底样本被塌底保护忽略。
    #[test]
    fn abr_collapse_guard() {
        let mut d = AbrDecider::new(2);
        assert_eq!(d.feed(2_272, 0), None);
        assert_eq!(d.current_kbps, 2_272);
        // 单样本塌底（<500 且 cur≥3×500=1500）：忽略——不触发、不计数
        assert_eq!(d.feed(200, 100), None, "塌底毛刺忽略");
        assert_eq!(d.current_kbps, 2_272, "塌底不动基线");
        // 回升稳态：带内不动
        assert_eq!(d.feed(2_272, 200), None);
        assert_eq!(d.current_kbps, 2_272);
        // 零星塌底毛刺（1-3 连）不动（塌底保护；连续计数被带内样本清零）
        assert_eq!(d.feed(200, 300), None, "单样本塌底忽略");
        assert_eq!(d.feed(200, 400), None, "连续 2 塌底忽略");
        assert_eq!(d.feed(2_272, 500), None, "带内清塌底计数");
        assert_eq!(d.current_kbps, 2_272);
        assert_eq!(d.feed(200, 600), None);
        assert_eq!(d.feed(200, 700), None);
        assert_eq!(d.feed(200, 800), None, "连续 3 塌底仍忽略");
        assert_eq!(d.current_kbps, 2_272, "毛刺凑不齐 4 连");
        // 持续塌底 4 连放行（弱网台架实证：SFU 持续积压把 REMB 钉在映射下限 200——
        // 这是真拥塞，必须降码率而不是忽略）
        assert_eq!(d.feed(200, 900), Some(200), "持续塌底 4 连判真拥塞放行");
        assert_eq!(d.current_kbps, 200);
        // 放行后进入 30s 冷却窗 + 基线已降到 200
        assert_eq!(d.feed(200, 1_000), None, "冷却窗内忽略");
        // 真实拥塞（持续越下带但未塌底，样本间隔 ≥3s）：降确认放行
        // （基线 200，cur=200；500 以下塌底保护要求 cur≥1500 不命中；
        // 构造：先让 REMB 回升（慢升确认），再走越下带路径）
        // 冷却窗满（30_000+1_000）：REMB 回升到 2272，慢升两连放行
        assert_eq!(d.feed(2_272, 31_100), None, "越上带第一步");
        assert_eq!(d.feed(2_272, 31_200), Some(2_272), "越上带第二样本放行");
        assert_eq!(d.current_kbps, 2_272);
        // 冷却窗 30s（至 61_200）……越下带两样本间隔 ≥3s 放行
        assert_eq!(d.feed(1_400, 65_000), None, "越下带第一步");
        assert_eq!(d.feed(1_400, 68_100), Some(1_400), "间隔≥3s 放行");
        assert_eq!(d.current_kbps, 1_400);
        // 拥塞加深到塌底区（cur=1400 < 3×500=1500 不满足塌底保护倍率——
        // cur 远高时才保护；cur 低时塌底直接走越下带持久性降确认；
        // 放行 t=68_100，冷却窗满 98_100，从窗后起算）
        assert_eq!(d.feed(200, 98_200), None, "低基线时塌底走降确认第一步");
        assert_eq!(d.feed(200, 101_300), Some(200), "低基线时塌底间隔≥3s 生效");
        assert_eq!(d.current_kbps, 200);
        // 交替毛刺：塌底与正常交替——降确认计数被塌底保持、被带内清零
        // （放行 t=71_300，冷却窗满 101_300，从窗后起算）
        let mut e = AbrDecider::new(2);
        assert_eq!(e.feed(2_272, 0), None);
        assert_eq!(e.feed(1_000, 10_000), None, "越下带第一步计数");
        assert_eq!(e.feed(200, 10_100), None, "塌底毛刺不触发（保持计数）");
        assert_eq!(e.feed(1_000, 13_200), Some(1_000), "计数保持，间隔≥3s 放行");
        assert_eq!(e.current_kbps, 1_000);
    }

    /// 第三轮台架迭代新增：重开冷却窗——任一方向放行后 30s 内样本只记录不决策
    /// （切断重开探针回声反馈环；P3B-05 iter2 实测 t≈80s 3 连开、t≈185s 降+升回声对）。
    #[test]
    fn abr_reopen_cooldown() {
        let mut d = AbrDecider::new(2);
        assert_eq!(d.feed(2_272, 0), None);
        // 越下带第一步+第二步（间隔≥3s）放行：last_action=13_000
        assert_eq!(d.feed(1_000, 10_000), None);
        assert_eq!(d.feed(1_000, 13_000), Some(1_000));
        assert_eq!(d.current_kbps, 1_000);
        // 冷却窗内（13_000..43_000）：越下带再降、越上带回弹全部忽略
        assert_eq!(d.feed(500, 20_000), None, "冷却窗内越下带忽略");
        assert_eq!(d.feed(200, 20_100), None, "冷却窗内塌底忽略");
        assert_eq!(d.feed(3_000, 30_000), None, "冷却窗内越上带忽略");
        assert_eq!(d.current_kbps, 1_000, "冷却窗基线不挪");
        assert_eq!(d.feed(1_000, 42_999), None, "冷却窗最后一毫秒仍忽略");
        // 冷却窗满（≥43_000）：恢复决策——越下带正常两步放行
        assert_eq!(d.feed(700, 50_000), None, "窗满后第一步");
        assert_eq!(d.feed(700, 53_100), Some(700), "窗满后间隔≥3s 放行");
        assert_eq!(d.current_kbps, 700);
    }

    /// 第三轮台架迭代新增：持久性降确认——瞬时双样本毛刺（间隔 <3s）永不放行。
    /// iter2 实测毫秒级采样下「连续 2 样本」被瞬时塌陷击穿（10s 内 3 连开）。
    #[test]
    fn abr_down_persistence_gap() {
        let mut d = AbrDecider::new(2);
        assert_eq!(d.feed(2_272, 0), None);
        // 高频抖动场景：每 100ms 一个越下带样本、连打 10 个（1 秒内）——
        // 「连续计数」语义下第 2 个就放行；持久性语义下全部因间隔 <3s 拒绝。
        for i in 1..=10u32 {
            let now = i as u64 * 100;
            let expect = None;
            assert_eq!(d.feed(1_000, now), expect, "第{i}个高频毛刺样本须拒绝");
        }
        assert_eq!(d.current_kbps, 2_272, "毛刺风暴基线不挪");
        // 停 3s 后再来一个：与最后锚点间隔 ≥3s，放行
        assert_eq!(d.feed(1_000, 3_200), Some(1_000), "持久拥塞放行");
        assert_eq!(d.current_kbps, 1_000);
    }

    /// 验收③防抖口径：预热窗判定——45s 内不消费样本（abr_in_warmup）。
    #[test]
    fn abr_warmup_window() {
        assert!(abr_in_warmup(0), "发布刚建立：预热中");
        assert!(abr_in_warmup(ABR_WARMUP_MS - 1), "恰在窗内");
        assert!(!abr_in_warmup(ABR_WARMUP_MS), "窗满即消费");
        assert!(!abr_in_warmup(ABR_WARMUP_MS + 1));
        // 预热窗常量与实测对齐：首轮冷启动探底 ~37s，第二轮复跑发现 15s 不够
        // （15-30s 仍有 3 次回声重开），第三轮加长到 45s。
        assert_eq!(ABR_WARMUP_MS, 45_000);
    }

    // ===== T-P3B-07：动态双轨编码侧 =====

    /// motion 档位固定 PROFILE_SMOOTH60：720p60 2.0M/2.5M（卡面口径，防漂移）。
    #[test]
    fn motion_profile_is_smooth60() {
        let p = motion_profile();
        assert_eq!(p.name, "smooth60");
        assert_eq!(p.width, 1280);
        assert_eq!(p.height, 720);
        assert_eq!(p.fps, 60);
        assert_eq!(p.target_kbps, 2_000);
        assert_eq!(p.max_kbps, 2_500);
    }

    /// TrackKind → 统计原子/track 字符串映射：motion 计数落 ENC_SMOOTH_*
    ///（EncodeStats.motion_frames 数据源），包 track 字段 "quality"/"motion"。
    #[test]
    fn track_kind_maps_stats_and_names() {
        assert_eq!(TrackKind::Quality.as_str(), "quality");
        assert_eq!(TrackKind::Motion.as_str(), "motion");
        // 指针同一性：motion 的 frames/bytes 原子必须就是 ENC_SMOOTH_*。
        let m_frames = TrackKind::Motion.frames_atom() as *const AtomicU64;
        let m_bytes = TrackKind::Motion.bytes_atom() as *const AtomicU64;
        assert_eq!(m_frames, &ENC_SMOOTH_FRAMES as *const AtomicU64, "motion frames 原子=ENC_SMOOTH_FRAMES");
        assert_eq!(m_bytes, &ENC_SMOOTH_BYTES as *const AtomicU64, "motion bytes 原子=ENC_SMOOTH_BYTES");
        let q_frames = TrackKind::Quality.frames_atom() as *const AtomicU64;
        assert_eq!(q_frames, &ENC_QUALITY_FRAMES as *const AtomicU64);
    }

    /// motion 独立节流下限：MOTION_MIN_FPS=10（不随静态降 1fps），
    /// 由「静态停发由启停开关承担」设计承担语义。
    #[test]
    fn motion_min_fps_floor() {
        assert_eq!(MOTION_MIN_FPS, 10);
        // 60fps 窗（含 25% 容差 = 750000/60 µs ≈ 12.5ms）：motion 独立窗计算口径。
        let m_target = motion_profile().fps.max(MOTION_MIN_FPS);
        let m_min_iv = Duration::from_micros(750_000u64 / m_target.max(1) as u64);
        assert_eq!(m_min_iv, Duration::from_micros(12_500));
        // 下限语义：即使某天 profile.fps 被调低，m_target 也不低于 10。
        let floor_target = 5u32.max(MOTION_MIN_FPS);
        assert_eq!(floor_target, MOTION_MIN_FPS, "fps=5 时下限兜到 10");
        assert_eq!(15u32.max(MOTION_MIN_FPS), 15, "fps=15 时不抬升");
    }

    /// EncodeStats 透出 motion 字段与开关/分辨率佐证（验收②的 stats 口径）。
    #[test]
    fn encode_stats_motion_fields() {
        let _g = lock_test_atomics();
        ENC_SMOOTH_FRAMES.store(42, Ordering::Relaxed);
        ENC_SMOOTH_BYTES.store(84_000, Ordering::Relaxed);
        MOTION_ENABLED.store(true, Ordering::Relaxed);
        let st = encode_stats();
        assert_eq!(st.motion_frames, 42);
        assert_eq!(st.motion_bytes, 84_000.0);
        assert_eq!(st.smooth_frames, 42, "motion 与 smooth 同源");
        assert!(st.motion_enabled);
        assert_eq!(st.motion_width, 1280);
        assert_eq!(st.motion_height, 720);
        // 关闭态：enabled=false、分辨率归 0，计数保留（关闭不停累计≠清零语义）。
        MOTION_ENABLED.store(false, Ordering::Relaxed);
        let st2 = encode_stats();
        assert!(!st2.motion_enabled);
        assert_eq!(st2.motion_width, 0);
        assert_eq!(st2.motion_height, 0);
        assert_eq!(st2.motion_frames, 42, "关闭开关不清计数（停止累计由无投递保证）");
        MOTION_ENABLED.store(false, Ordering::Relaxed);
        reset_encode_stats();
    }

    /// stop 后 sent_any=false 首帧自然 IDR 的 per-track 语义（motion 重建 worker
    /// 即全新状态 ⇒ 首帧必 IDR），配合 T-P3B-06 SPS/PPS 前置中途可解。
    #[test]
    fn motion_first_frame_force_key_semantics() {
        // 纯逻辑钉死：force 条件 = !sent_any || 距上次 key ≥1s。
        let sent_any = false;
        let last_key: i64 = 0;
        let pts: i64 = 500_000; // 0.5s
        assert!(!sent_any || pts - last_key >= 1_000_000, "首帧必 force_key");
        let sent_any2 = true;
        let pts2: i64 = 900_000; // 距 key 0.9s
        assert!(!(sent_any2 && pts2 - last_key >= 1_000_000), "0.9s < 1s 不强推");
        let pts3: i64 = 1_100_000; // 距 key 1.1s
        assert!(sent_any2 && pts3 - last_key >= 1_000_000, "≥1s 周期 IDR");
    }

    /// motion 启停的全局开关语义：未运行 quality 时拒绝启动（MOTION_ENABLED 保持 false）。
    /// 不真开 worker（编码器打开依赖 FFmpeg DLL 环境，单测只验门控）。
    #[test]
    fn motion_enable_requires_running_quality() {
        let _g = lock_test_atomics();
        MOTION_ENABLED.store(false, Ordering::Relaxed);
        let was_running = ENC_RUNNING.load(Ordering::Relaxed);
        ENC_RUNNING.store(false, Ordering::Relaxed);
        let ok = set_motion_track(true);
        assert!(!ok, "quality 未运行时 motion 启动必须被拒");
        assert!(!MOTION_ENABLED.load(Ordering::Relaxed), "拒绝后开关不置位");
        assert!(set_motion_track(false), "停止路径幂等恒 true");
        assert!(!motion_track_enabled());
        ENC_RUNNING.store(was_running, Ordering::Relaxed);
    }
}
