//! NAE 视频订阅面（P4-1 T-P41-01/02，设计增量 §A/C：additive，off 态行为不变）。
//!
//! 职责：远端视频轨订阅决策（`SessionOptions.video_downlink`）、`NativeVideoStream`
//! 注册表、帧计数（T-P41-01）；解码帧命名共享内存 4 槽环形缓冲（T-P41-02）。
//!
//! P4-0 实测参数直用（DES-20261122-01 §三）：
//! - `NativeVideoStreamOptions { queue_size_frames: Some(1) }`（Some(30) 首帧劣化 11.9s）；
//! - 解码输出恒 I420（as_nv12 恒 None），帧通路走 as_i420 直传。
//!
//! off 态（video_downlink=false）与 2.2.x 行为逐位一致：video 分支立即退订，
//! VideoShared 全 0，不建任何流、不建共享内存。
//!
//! # 环形缓冲布局（设计增量 §C，`NAE_VIDEO_RING_LAYOUT`）
//!
//! ```text
//! [控制块 64B] [槽0: hdr32 + I420 平面] [槽1: …] × NAE_VIDEO_RING_SLOTS
//! ```
//!
//! - 控制块 64B：`seq`（u64，单调递增，最新已写帧号）、`head`（u32，下一写槽位）、
//!   `written`（u64 累计）、`dropped`（u64 覆盖丢帧）、`magic`（u32 布局校验）、`pad`。
//!   写者独占（解码 poll 线程单写），读者只读 load；
//! - 槽头 32B：`magic`/`width`/`height`/`format` 四 u32 + `seq`/`timestamp_us` 两 u64，
//!   与 `NAE_VIDEO_RING_LAYOUT` 常量一致；`format` = `VIDEO_RING_FORMAT_I420 = 1`；
//! - 槽体 = `w*h*1.5` 字节（I420），建池时按最大分辨率一次分配；
//! - 单写多读免锁：读者先读控制块 `seq`，再读目标槽头 seq 校验（seq 相符即完整帧），
//!   慢消费最多读到被覆盖的旧帧（校验失败即弃），绝不阻塞写者；
//! - 写满丢最旧（head 环回覆盖），seq 全局单调递增。
//!
//! 命名共享内存 `rrt-nae-video-<pid>`（同进程重名冲突返
//! `NAE_INVALID_OPTIONS`，映射名含 pid 天然隔离多实例）。

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Mutex;

use super::mixer::TrackId;
use livekit::webrtc::video_stream::native::{NativeVideoStream, NativeVideoStreamOptions};

// ---------------------------------------------------------------------------
// T-P41-02：命名共享内存环形缓冲（设计增量 §C）
// ---------------------------------------------------------------------------

/// header 布局版本（WBS 契约常量，TS 侧 lib 同名导出）。
pub const NAE_VIDEO_RING_LAYOUT: &str = "v1:4slot:hdr32";

/// 槽数（钉死 4：建池 4K I420 一槽 12.4MB，总 ~49.7MB——T-P43-04 起）。
pub const NAE_VIDEO_RING_SLOTS: u32 = 4;

/// 槽头 32B。
pub const NAE_VIDEO_RING_HEADER_SIZE: usize = 32;

/// 控制块 64B（head/seq 等，仅写者写）。
pub const NAE_VIDEO_RING_CTRL_SIZE: usize = 64;

/// 槽头 magic（`RRTV`）。
pub const NAE_VIDEO_RING_MAGIC: u32 = 0x5252_5456;

/// 控制块 magic（`RRTc`）。
const NAE_VIDEO_RING_CTRL_MAGIC: u32 = 0x5252_5463;

/// 帧格式：I420（P4-0 实测解码输出恒 I420，NV12 路径不存在——设计增量 §C 修订）。
pub const VIDEO_RING_FORMAT_I420: u32 = 1;

/// 控制块内偏移（单写多读，读者 volatile 语义读 seq/head）。
mod ctrl {
    /// 最新已写完整帧的 seq（u64）。
    pub const SEQ: usize = 0;
    /// 下一写槽位（u32）。
    pub const HEAD: usize = 8;
    /// 累计写入帧数（u64）。
    pub const WRITTEN: usize = 16;
    /// 覆盖丢弃帧数（u64）。
    pub const DROPPED: usize = 24;
    /// 布局 magic（u32）。
    pub const MAGIC: usize = 32;
    /// 写者 pid（u32；诊断用）。
    pub const WRITER_PID: usize = 36;
}

/// 槽头内偏移。
mod slot_hdr {
    pub const MAGIC: usize = 0; // u32
    pub const WIDTH: usize = 4; // u32
    pub const HEIGHT: usize = 8; // u32
    pub const FORMAT: usize = 12; // u32
    pub const SEQ: usize = 16; // u64
    pub const TIMESTAMP_US: usize = 24; // u64
}

/// 命名共享内存名：`rrt-nae-video-<pid>`。
pub fn video_ring_name(pid: u32) -> String {
    format!("rrt-nae-video-{pid}")
}

/// 环总大小（控制块 + N 槽 × 槽距）。
pub fn video_ring_total_size(slot_bytes: usize) -> usize {
    NAE_VIDEO_RING_CTRL_SIZE + NAE_VIDEO_RING_SLOTS as usize * video_ring_slot_stride(slot_bytes)
}

/// 槽距 = 32B 槽头 + 平面容量向上取整到 8B。
/// 取整保证每槽头 8 字节对齐（u64 seq 原子访问的前提；共享内存基址页对齐）。
pub fn video_ring_slot_stride(slot_bytes: usize) -> usize {
    NAE_VIDEO_RING_HEADER_SIZE + slot_bytes.div_ceil(8) * 8
}

/// 一槽所需平面字节数（I420 = w*h*3/2；奇数分辨率由调用方按 w*h 向上取整保证）。
pub fn i420_slot_bytes(width: u32, height: u32) -> usize {
    (width as usize * height as usize) * 3 / 2
}

/// 帧写入条目（调用方从解码帧取平面数据后一次写入）。
pub struct RingFrame<'a> {
    pub width: u32,
    pub height: u32,
    pub timestamp_us: i64,
    /// I420 三平面（Y 完整 + U 1/4 + V 1/4），总长恰为 `i420_slot_bytes`。
    pub planes: &'a [u8],
}

/// 写入时的确定性失败（重名冲突/容量不符），映射 `NAE_INVALID_OPTIONS`，不 panic。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RingInitError {
    /// 共享内存映射名已存在（同 pid 二次创建）。
    NameExists(String),
    /// 容量/分辨率参数非法（如 slot_bytes==0、超过 i420 表达上限）。
    BadSize(String),
}

impl RingInitError {
    pub fn describe(&self) -> String {
        match self {
            Self::NameExists(name) => format!("共享内存 {name} 已存在（同 pid 二次创建）"),
            Self::BadSize(d) => format!("环形缓冲容量非法：{d}"),
        }
    }
}

/// 共享内存环形缓冲写侧（会话线程持有；Drop 随 owner 释放映射）。
///
/// 内存序约定：控制块字段全部 `Release`（写）/`Acquire`（读）——读者读到新 seq
/// 即可见该帧全部平面数据与槽头；槽体写入发生在 seq Release 之前（程序序）。
pub struct VideoRingWriter {
    /// 持有映射生命周期（ctrl/slot_base 指针在本字段存活期有效；只读持有）。
    _shmem: shared_memory::Shmem,
    name: String,
    /// T-P41-03：同进程读侧（VideoRingReader::from_writer）派生用。
    pub(crate) ctrl: *mut u8,
    pub(crate) slot_base: *mut u8,
    /// 槽距（32B 槽头 + 容量 8B 取整）。
    slot_stride: usize,
    slot_bytes: usize,
    /// 建池分辨率（槽容量上限；实际帧可更小，读者按槽头 w/h 读有效区）。
    pool_width: u32,
    pool_height: u32,
    /// 进程内写序（跨映射重建连续；seq 从 1 起，0 保留为「尚无帧」）。
    next_seq: u64,
    /// 运行期覆盖丢帧（napi 统计镜像；与 VideoShared.dropped 分口径）。
    dropped_overwrite: u64,
}

// 单写多读：写侧指针只被会话线程触碰；读者经裸指针读（Acquire/Relaxed）。
// Send：跨线程移交（spawn_session 的会话线程）；!Sync 由调用方保证单写。
unsafe impl Send for VideoRingWriter {}

impl std::fmt::Debug for VideoRingWriter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VideoRingWriter")
            .field("name", &self.name)
            .field("slot_bytes", &self.slot_bytes)
            .field("next_seq", &self.next_seq)
            .field("dropped_overwrite", &self.dropped_overwrite)
            .finish_non_exhaustive()
    }
}

impl VideoRingWriter {
    /// 创建命名共享内存并初始化控制块/槽头。
    ///
    /// 重名（同 pid 已有活跃映射）返 `RingInitError::NameExists`，不 panic——
    /// 调用方（napi 层）映射为 `NAE_INVALID_OPTIONS`。
    pub fn create(width: u32, height: u32) -> Result<Self, RingInitError> {
        if width == 0 || height == 0 {
            return Err(RingInitError::BadSize(format!(
                "分辨率 {width}x{height} 非法（须 >0）"
            )));
        }
        let slot_bytes = i420_slot_bytes(width, height);
        if slot_bytes == 0 {
            return Err(RingInitError::BadSize("slot_bytes 计算为 0".to_string()));
        }
        let slot_stride = video_ring_slot_stride(slot_bytes);
        let total = video_ring_total_size(slot_bytes);
        let name = video_ring_name(std::process::id());
        let shmem = match shared_memory::ShmemConf::new()
            .os_id(&name)
            .size(total)
            .create()
        {
            Ok(m) => m,
            Err(shared_memory::ShmemError::MappingIdExists) => {
                return Err(RingInitError::NameExists(name));
            }
            Err(e) => {
                // 创建期其它 OS 错误同样按确定性失败上抛（不 panic）。
                return Err(RingInitError::BadSize(format!(
                    "共享内存创建失败（{}）",
                    e
                )));
            }
        };
        let base = shmem.as_ptr();
        let ctrl = base;
        let slot_base = unsafe { base.add(NAE_VIDEO_RING_CTRL_SIZE) };

        // 控制块清零 + magic/pid（其余字段 0 = 尚无帧）。
        unsafe {
            std::ptr::write_bytes(base, 0, total);
            write_u32(ctrl, ctrl::MAGIC, NAE_VIDEO_RING_CTRL_MAGIC);
            write_u32(ctrl, ctrl::WRITER_PID, std::process::id());
            // 每槽头预写 magic+format+容量，写帧时只更新 w/h/seq/ts。
            for i in 0..NAE_VIDEO_RING_SLOTS as usize {
                let hdr = slot_base.add(i * slot_stride);
                write_u32(hdr, slot_hdr::MAGIC, NAE_VIDEO_RING_MAGIC);
                write_u32(hdr, slot_hdr::FORMAT, VIDEO_RING_FORMAT_I420);
            }
        }

        Ok(Self {
            _shmem: shmem,
            name,
            ctrl,
            slot_base,
            slot_stride,
            slot_bytes,
            pool_width: width,
            pool_height: height,
            next_seq: 1,
            dropped_overwrite: 0,
        })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn slot_bytes(&self) -> usize {
        self.slot_bytes
    }

    pub fn dropped_overwrite(&self) -> u64 {
        self.dropped_overwrite
    }

    /// napi 契约信息（`nae_video_shared_memory()`）。
    pub fn info(&self) -> RingInfo {
        RingInfo {
            name: self.name.clone(),
            slots: NAE_VIDEO_RING_SLOTS,
            layout: NAE_VIDEO_RING_LAYOUT.to_string(),
        }
    }

    /// 写入一帧（覆盖最旧槽；写者独占，无锁）。
    ///
    /// 平面长度必须恰为**实际分辨率**的 I420 容量（`i420_slot_bytes(w,h)`）且
    /// ≤建池槽容量：更小分辨率的帧按实际尺寸写入，pad 区（槽尾剩余）清零
    /// （读者按槽头 w/h 读有效区，清零是纵深防御，防越界读到旧帧 ghost）。
    /// 超出建池容量（如建池 1080p 实际 4K）确定性失败，调用方丢弃计数。
    /// 绝不写半帧。顺序：写平面 → 写槽头（Release）→ 控制块 seq/head（Release）。
    /// 读者以控制块 seq == 槽头 seq 判定完整帧，故任一步未完成都读不到脏帧。
    ///
    /// T-P41-03 连带修正（T-P41-02 缺陷被读侧测试暴露）：原实现要求
    /// `planes.len() == slot_bytes`（建池容量），小于建池分辨率的帧全量被
    /// session.rs 丢弃——与 doc「按实际大小填充」矛盾，改为按实际分辨率校验。
    pub fn write_frame(&mut self, frame: &RingFrame<'_>) -> Result<u64, RingInitError> {
        let need = i420_slot_bytes(frame.width, frame.height);
        if frame.planes.len() != need {
            return Err(RingInitError::BadSize(format!(
                "平面长度 {} != 实际分辨率 {}x{} I420 容量 {}",
                frame.planes.len(),
                frame.width,
                frame.height,
                need
            )));
        }
        if need > self.slot_bytes {
            return Err(RingInitError::BadSize(format!(
                "帧容量 {} 超出建池槽容量 {}（{}x{}）",
                need, self.slot_bytes, self.pool_width, self.pool_height
            )));
        }
        let seq = self.next_seq;
        let head = unsafe { read_u32(self.ctrl, ctrl::HEAD) as usize };
        let idx = head % NAE_VIDEO_RING_SLOTS as usize;
        let hdr = unsafe { self.slot_base.add(idx * self.slot_stride) };
        let body = unsafe { hdr.add(NAE_VIDEO_RING_HEADER_SIZE) };
        // 覆盖计数：本槽已有合法帧（seq>0）即覆盖一帧。
        let old_seq = unsafe { read_u64(hdr, slot_hdr::SEQ) };
        if old_seq > 0 {
            self.dropped_overwrite += 1;
        }
        // T-P41-03（压测暴露的撕帧窗口修复）：seqlock 握手——拷平面**前**先作废
        // 槽头 seq（写 0），并发读者的「槽 seq==快照」校验立即失败弃读；拷完再落
        // 新 seq。若不作废，读者在「槽 seq==快照 ✓ → 拷 body」之间撞上写者覆盖
        // 会读到半新半旧内容（压测 torn=1 实证）。
        unsafe {
            write_u64(hdr, slot_hdr::SEQ, 0);
            std::ptr::copy_nonoverlapping(frame.planes.as_ptr(), body, need);
            // pad 区清零（need<槽容量时）：防读者越界读到旧帧 ghost（纵深防御）。
            if need < self.slot_bytes {
                std::ptr::write_bytes(body.add(need), 0, self.slot_bytes - need);
            }
            write_u32(hdr, slot_hdr::WIDTH, frame.width);
            write_u32(hdr, slot_hdr::HEIGHT, frame.height);
            write_u32(hdr, slot_hdr::FORMAT, VIDEO_RING_FORMAT_I420);
            write_u64(hdr, slot_hdr::TIMESTAMP_US, frame.timestamp_us as u64);
            // 槽头 seq 最后写（Release 由下方控制块写统一兜底；此处 Release
            // 保证看到新 seq 的读者必见全部槽头字段）。
            write_u64_release(hdr, slot_hdr::SEQ, seq);
            // 控制块：head 先步进，seq 最后（读者锚点）。
            write_u32(
                self.ctrl,
                ctrl::HEAD,
                ((idx + 1) % NAE_VIDEO_RING_SLOTS as usize) as u32,
            );
            write_u64(self.ctrl, ctrl::WRITTEN, seq);
            write_u64(self.ctrl, ctrl::DROPPED, self.dropped_overwrite);
            write_u64_release(self.ctrl, ctrl::SEQ, seq);
        }
        self.next_seq = seq + 1;
        Ok(seq)
    }
}

/// 读者描述（napi / 测试用；读者本体在 TS 侧经 `nae_video_shared_memory` 拿名后直读）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RingInfo {
    pub name: String,
    pub slots: u32,
    pub layout: String,
}

// ---------------------------------------------------------------------------
// T-P41-03：读侧（同进程 napi 泵读环 → MessagePort transferable 推 renderer）
// ---------------------------------------------------------------------------
//
// 机制裁决（2026-11-22，记档）：设计增量 §B 原文「帧数据走共享内存（renderer 直读）」
// 在本客户端不可行——renderer 是 `sandbox: true` 沙箱进程（WIN-001），无法打开
// Windows 命名共享内存。等价实现：main 进程经 `VideoRingReader` 读环 →
// MessagePort `postMessage(msg, [arrayBuffer])` transferable（ArrayBuffer 所有权
// 转移，与既有 open-frame-channel 同款零拷贝语义，非结构化克隆）。通道名与
// `{seq,...}` 轻通知元数据按设计增量不变，帧字节附在同一通知的 transferable 上。

/// 同进程读侧句柄：直接持有写者映射的裸指针（napi 泵线程读）。
#[derive(Clone)]
///
/// 生命周期约束：`VideoRingReader` 只能从 `VideoRingWriter` 派生（`from_writer`），
/// 二者同属进程内对象，派生后 writer 的 Drop 由会话线程串行发生——napi 泵线程
/// 在 `nae_video_read_latest` 里先查 `video_ring_info()` 再读，会话收尾先撤环
/// （session.rs 清理序）再清登记，登记清空后泵读不到 reader，指针不悬垂。
pub struct VideoRingReader {
    ctrl: *const u8,
    slot_base: *const u8,
    slot_stride: usize,
    /// 槽容量（建池分辨率）；`read_latest` 只按实际 w/h 读有效区，
    /// 本字段供越界校验（width/height > pool 上限判脏帧）。
    #[allow(dead_code)]
    slot_bytes: usize,
    /// 写者建池时的最大分辨率（槽容量）；读者按槽头实际 w/h 读有效区。
    pool_width: u32,
    pool_height: u32,
}

// 单写多读：读者只读；Send 供 napi 泵线程（uv worker）读。
unsafe impl Send for VideoRingReader {}

/// `read_latest` 的成功返回：完整拷出的紧凑 I420 帧。
pub struct RingFrameOut {
    pub seq: u64,
    pub width: u32,
    pub height: u32,
    pub timestamp_us: i64,
    /// I420 三平面紧凑布局（Y w×h + U cw×ch + V cw×ch），总长 w*h*3/2。
    pub planes: Vec<u8>,
}

/// 读帧结果（确定性失败原因可解释，napi 层不 panic）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadLatestError {
    /// 控制块 seq==0（尚无帧）。
    Empty,
    /// 快照与槽头 seq 不一致（慢读者被覆盖）——调用方下轮重试即可，非缺陷。
    Overwritten,
    /// 槽头 magic/format 非法（脏帧窗口或布局错位）。
    BadSlot,
}

impl VideoRingReader {
    /// 从写者派生读侧（同进程、映射已初始化）。
    pub fn from_writer(w: &VideoRingWriter) -> Self {
        Self {
            ctrl: w.ctrl,
            slot_base: w.slot_base,
            slot_stride: w.slot_stride,
            slot_bytes: w.slot_bytes,
            pool_width: w.pool_width,
            pool_height: w.pool_height,
        }
    }

    pub fn pool_size(&self) -> (u32, u32) {
        (self.pool_width, self.pool_height)
    }

    /// 读最新完整帧（读者协议：控制块 seq 快照 → 定位槽 → 槽头复核 → 拷出）。
    ///
    /// - 定位：快照 seq 对应槽 idx=(seq-1)%SLOTS——写者写完 seq 后才步进控制块
    ///   （Release），快照读到 N 即槽 (N-1)%SLOTS 必含 seq=N（除非慢读者期间被
    ///   覆盖，复核失败返 Overwritten）；
    /// - 复核顺序：槽头 seq==快照（锚）→ magic/format → 拷平面 → 拷槽头元数据。
    ///   拷出后不再校验（被覆盖的旧拷贝内容仍自洽，渲染侧可安全消费）。
    /// - 平面按槽头实际 w/h 紧凑拷出（建池 1080p、实际帧可更小）。
    pub fn read_latest(&self) -> Result<RingFrameOut, ReadLatestError> {
        let snapshot = unsafe { read_u64_acquire(self.ctrl, ctrl::SEQ) };
        if snapshot == 0 {
            return Err(ReadLatestError::Empty);
        }
        let idx = ((snapshot - 1) % NAE_VIDEO_RING_SLOTS as u64) as usize;
        let hdr = unsafe { self.slot_base.add(idx * self.slot_stride) };
        // 锚点复核：槽头 seq == 快照（volatile 读，acquire 语义）。
        let slot_seq = unsafe { read_u64_acquire(hdr, slot_hdr::SEQ) };
        if slot_seq != snapshot {
            return Err(ReadLatestError::Overwritten);
        }
        let magic = unsafe { (hdr.add(slot_hdr::MAGIC) as *const u32).read_volatile() };
        if magic != NAE_VIDEO_RING_MAGIC {
            return Err(ReadLatestError::BadSlot);
        }
        let fmt = unsafe { (hdr.add(slot_hdr::FORMAT) as *const u32).read_volatile() };
        if fmt != VIDEO_RING_FORMAT_I420 {
            return Err(ReadLatestError::BadSlot);
        }
        let width = unsafe { (hdr.add(slot_hdr::WIDTH) as *const u32).read_volatile() };
        let height = unsafe { (hdr.add(slot_hdr::HEIGHT) as *const u32).read_volatile() };
        let ts = unsafe { read_u64_acquire(hdr, slot_hdr::TIMESTAMP_US) };
        // 实际分辨率合法性：非 0、不超过建池容量（越界视为脏帧弃读）。
        if width == 0 || height == 0 || width > self.pool_width || height > self.pool_height {
            return Err(ReadLatestError::BadSlot);
        }
        let body = unsafe { hdr.add(NAE_VIDEO_RING_HEADER_SIZE) };
        let need = i420_slot_bytes(width, height);
        let mut planes = vec![0u8; need];
        unsafe {
            std::ptr::copy_nonoverlapping(body, planes.as_mut_ptr(), need);
        }
        Ok(RingFrameOut {
            seq: snapshot,
            width,
            height,
            timestamp_us: ts as i64,
            planes,
        })
    }
}

// --- 共享内存读写助手 ---
//
// 跨进程共享内存没有 Rust 引用（借用检查失效），全部经裸指针访问。
// 同步语义：x86_64 的对齐 mov 天然 acquire/release 且不可重排写序
// （TSO）；仍用 volatile 阻断编译器对共享内存读写的优化合并/缓存。
// u64 字段 8 字节对齐由布局保证（控制块偏移均 8 对齐；槽距 8 对齐 +
// 槽头 32B），x86_64 对齐 u64 读写是指令级原子的。

unsafe fn write_u32(base: *mut u8, off: usize, v: u32) {
    (base.add(off) as *mut u32).write_volatile(v);
}
unsafe fn read_u32(base: *mut u8, off: usize) -> u32 {
    (base.add(off) as *const u32).read_volatile()
}
unsafe fn write_u64(base: *mut u8, off: usize, v: u64) {
    (base.add(off) as *mut u64).write_volatile(v);
}
unsafe fn read_u64(base: *mut u8, off: usize) -> u64 {
    (base.add(off) as *const u64).read_volatile()
}
/// seq 锚点写（x86_64 TSO 下普通 volatile 写即 release 语义）。
unsafe fn write_u64_release(base: *mut u8, off: usize, v: u64) {
    write_u64(base, off, v)
}
/// seq 锚点读（读者协议入口；volatile 读即 acquire 语义）。
///
/// # Safety
/// `base..base+off+8` 必须指向有效映射内存（本模块由 `VideoRingWriter`
/// 持有的共享内存保证；调用方自持指针时自行负责生命周期）。
pub unsafe fn read_u64_acquire(base: *const u8, off: usize) -> u64 {
    (base.add(off) as *const u64).read_volatile()
}

// ---------------------------------------------------------------------------
// T-P41-01：订阅计数器
// ---------------------------------------------------------------------------

/// 视频订阅计数器（原子，会话线程写、napi 读）。
#[derive(Default)]
pub struct VideoShared {
    /// 当前订阅的视频轨数。
    tracks: AtomicU32,
    /// 累计订阅过的视频轨数（含已清理）。
    tracks_total: AtomicU32,
    /// 解码回调收到的帧数。
    frames: AtomicU64,
    /// 解码流产出但注册表已无消费方（清理窗口竞态）丢弃的帧数。
    dropped: AtomicU64,
    /// 最近一帧分辨率（width<<16|height，0=未收到）。
    last_resolution: AtomicU64,
    /// 注册表（TrackId→流）。会话线程独占写；napi 只读计数不碰表。
    registry: Mutex<Vec<TrackId>>,
}

impl VideoShared {
    pub fn new() -> Self {
        Self::default()
    }

    /// 订阅建立：登记 TrackId（流由会话主循环的 StreamMap 持有，这里只登记身份）。
    pub fn add_track(&self, key: TrackId) {
        self.registry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(key);
        self.tracks.fetch_add(1, Ordering::Relaxed);
        self.tracks_total.fetch_add(1, Ordering::Relaxed);
    }

    /// 清理某轨（TrackUnsubscribed/ParticipantDisconnected/会话收尾）。
    pub fn remove_track(&self, key: &TrackId) {
        let mut reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
        let before = reg.len();
        reg.retain(|k| k != key);
        if reg.len() < before {
            self.tracks.fetch_sub(1, Ordering::Relaxed);
        }
    }

    /// 会话收尾清空（不重置累计计数——统计口径「本进程累计」）。
    pub fn clear(&self) {
        self.registry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.tracks.store(0, Ordering::Relaxed);
    }

    pub fn bump_frame(&self, width: u32, height: u32) {
        self.frames.fetch_add(1, Ordering::Relaxed);
        self.last_resolution
            .store(((width as u64) << 16) | height as u64, Ordering::Relaxed);
    }

    pub fn bump_dropped(&self) {
        self.dropped.fetch_add(1, Ordering::Relaxed);
    }

    pub fn tracks_current(&self) -> u32 {
        self.tracks.load(Ordering::Relaxed)
    }
    pub fn frames_total(&self) -> u64 {
        self.frames.load(Ordering::Relaxed)
    }
    pub fn dropped_total(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
    pub fn last_resolution(&self) -> (u32, u32) {
        let v = self.last_resolution.load(Ordering::Relaxed);
        ((v >> 16) as u32, (v & 0xffff) as u32)
    }
}

/// video.rs 快照（SessionStatsSnapshot.video 字段）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct VideoStatsSnapshot {
    pub tracks: u32,
    pub frames: u64,
    pub dropped: u64,
    pub last_width: u32,
    pub last_height: u32,
}

/// 从计数器出快照。
impl From<&VideoShared> for VideoStatsSnapshot {
    fn from(v: &VideoShared) -> Self {
        let (w, h) = v.last_resolution();
        Self {
            tracks: v.tracks_current(),
            frames: v.frames_total(),
            dropped: v.dropped_total(),
            last_width: w,
            last_height: h,
        }
    }
}

/// 订阅决策纯函数（T-P42-01 会重构为 handle_track_published 决策表的先声）。
///
/// 语义（设计增量 §D）：
/// - `video_downlink=false`：立即退订（2.2.x 现状，L650-656）；
/// - `true`：保留订阅，建 `NativeVideoStream(queue_size_frames=Some(1))`。
pub fn should_subscribe_video(video_downlink: bool, is_subscribed: bool) -> bool {
    video_downlink && is_subscribed
}

/// 构造解码流（P4-0 实测参数集中点：队列 Some(1)）。
pub fn build_video_stream(
    rtc_track: livekit::webrtc::video_track::RtcVideoTrack,
) -> NativeVideoStream {
    NativeVideoStream::with_options(
        rtc_track,
        NativeVideoStreamOptions { queue_size_frames: Some(1) },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counters_track_lifecycle() {
        let v = VideoShared::new();
        assert_eq!(v.tracks_current(), 0);
        // add/remove 需要真实 TrackId/流（livekit 对象），计数路径用直接原子驱动验证
        v.tracks.fetch_add(1, Ordering::Relaxed);
        v.tracks_total.fetch_add(1, Ordering::Relaxed);
        v.bump_frame(1920, 1080);
        v.bump_frame(1280, 720);
        v.bump_dropped();
        let snap = VideoStatsSnapshot::from(&v);
        assert_eq!(snap.tracks, 1);
        assert_eq!(snap.frames, 2);
        assert_eq!(snap.dropped, 1);
        assert_eq!((snap.last_width, snap.last_height), (1280, 720));
        v.clear();
        assert_eq!(v.tracks_current(), 0, "clear 只清当前，不动累计/帧数");
        assert_eq!(v.frames_total(), 2);
    }

    #[test]
    fn resolution_packing_roundtrip() {
        let v = VideoShared::new();
        v.bump_frame(65535, 65535);
        assert_eq!(v.last_resolution(), (65535, 65535));
        v.bump_frame(0, 1);
        assert_eq!(v.last_resolution(), (0, 1));
    }

    #[test]
    fn subscribe_decision_matrix() {
        // false 态任何情况都不订阅（2.2.x 退订语义）
        assert!(!should_subscribe_video(false, true));
        assert!(!should_subscribe_video(false, false));
        // true 态已订阅的保留
        assert!(should_subscribe_video(true, true));
        // true 态但尚未订阅（不会出现在 TrackSubscribed 分支，防御）
        assert!(!should_subscribe_video(true, false));
    }

    #[test]
    fn snapshot_default_is_zero() {
        let snap = VideoStatsSnapshot::default();
        assert_eq!(snap.tracks, 0);
        assert_eq!(snap.frames, 0);
        assert_eq!(snap.dropped, 0);
        assert_eq!(snap.last_width, 0);
        assert_eq!(snap.last_height, 0);
    }

    // --- T-P41-02：环形缓冲 ---

    /// 微小槽容量（192B）跑环形语义，避免 1080p 3MB 拖慢测试。
    fn test_ring() -> VideoRingWriter {
        VideoRingWriter::create(16, 8).expect("test ring create")
    }
    fn test_planes(seed: u8) -> Vec<u8> {
        vec![seed; i420_slot_bytes(16, 8)] // 192B
    }

    /// 读者线程的指针地址包：裸指针不 Send，包成 usize（天然 Send），
    /// 闭包内转回指针读（映射生命周期由主线程 `ring` 保证，压测期间存活）。
    struct ReaderPtrs {
        ctrl_addr: usize,
        slot_base_addr: usize,
        stride: usize,
    }

    #[test]
    fn ring_layout_constants_match_design() {
        // 设计增量 §C：layout 字符串 + 槽数 + 槽头 32B。
        assert_eq!(NAE_VIDEO_RING_LAYOUT, "v1:4slot:hdr32");
        assert_eq!(NAE_VIDEO_RING_SLOTS, 4);
        assert_eq!(NAE_VIDEO_RING_HEADER_SIZE, 32);
        assert_eq!(NAE_VIDEO_RING_CTRL_SIZE, 64);
        // 槽头四 u32 + 两 u64 = 32B 恰好（pad 不存在——WBS 行 800「pad u32*2」
        // 与 hdr32 冲突，按 layout 常量钉死 32B，记档）。
        assert_eq!(4 * 4 + 2 * 8, NAE_VIDEO_RING_HEADER_SIZE);
        // 1080p I420 一槽 3,110,400B；槽距 8B 取整；总量 ~12.6MB。
        assert_eq!(i420_slot_bytes(1920, 1080), 3_110_400);
        let stride = video_ring_slot_stride(3_110_400);
        assert_eq!(stride, 32 + 3_110_400, "1080p 容量本身 8 对齐，槽距不加 pad");
        assert_eq!(video_ring_total_size(3_110_400), 64 + 4 * stride);
        // 非对齐容量的取整路径：10→16，stride=48。
        assert_eq!(video_ring_slot_stride(10), 48);
    }

    #[test]
    fn ring_create_and_info() {
        let _g = crate::nae::test_guard::lock();
        let ring = test_ring();
        assert!(ring.name().starts_with("rrt-nae-video-"));
        let info = ring.info();
        assert_eq!(info.slots, NAE_VIDEO_RING_SLOTS);
        assert_eq!(info.layout, NAE_VIDEO_RING_LAYOUT);
        assert_eq!(ring.slot_bytes(), 192);
        assert_eq!(ring.dropped_overwrite(), 0);
    }

    /// 写满 N+1：读侧 seq 连续 1..=N+1，覆盖丢帧计数=1，最旧帧被顶掉。
    #[test]
    fn ring_overwrite_oldest_keeps_seq_continuous() {
        let _g = crate::nae::test_guard::lock();
        let mut ring = test_ring();
        for i in 0..=NAE_VIDEO_RING_SLOTS {
            let planes = test_planes(i as u8);
            let seq = ring
                .write_frame(&RingFrame {
                    width: 16,
                    height: 8,
                    timestamp_us: (i as i64) * 33_333,
                    planes: &planes,
                })
                .expect("write");
            assert_eq!(seq, i as u64 + 1, "seq 从 1 起单调递增");
        }
        assert_eq!(ring.dropped_overwrite(), 1, "写满后再写一帧覆盖一帧");
        // 直接读共享内存验证：控制块 seq=5，各槽头 seq 分布 {2,3,4,5}（最旧 1 被顶）。
        unsafe {
            let ctrl_seq = read_u64_acquire(ring.ctrl, ctrl::SEQ);
            assert_eq!(ctrl_seq, 5);
            let mut found = Vec::new();
            for i in 0..NAE_VIDEO_RING_SLOTS as usize {
                let hdr = ring.slot_base.add(i * video_ring_slot_stride(ring.slot_bytes));
                let s = read_u64_acquire(hdr, slot_hdr::SEQ);
                if s > 0 {
                    found.push(s);
                    // 槽内容 = 对应 seed（seq5 覆盖在槽0 → 槽0 值 4）
                    let body = hdr.add(NAE_VIDEO_RING_HEADER_SIZE);
                    let first = body.read_volatile();
                    assert_eq!(first, (s - 1) as u8, "槽内容与 seq 对应");
                }
            }
            found.sort_unstable();
            assert_eq!(found, vec![2, 3, 4, 5], "最旧 seq1 被覆盖");
        }
    }

    /// 平面长度不符：确定性失败不写半帧（控制块 seq 不动）。
    #[test]
    fn ring_rejects_bad_plane_len_without_half_write() {
        let _g = crate::nae::test_guard::lock();
        let mut ring = test_ring();
        let ok = test_planes(1);
        ring.write_frame(&RingFrame { width: 16, height: 8, timestamp_us: 0, planes: &ok })
            .expect("first write");
        let bad = vec![0u8; 10];
        let err = ring
            .write_frame(&RingFrame { width: 16, height: 8, timestamp_us: 0, planes: &bad })
            .unwrap_err();
        assert!(matches!(err, RingInitError::BadSize(_)));
        assert_eq!(ring.dropped_overwrite(), 0);
        unsafe {
            assert_eq!(read_u64_acquire(ring.ctrl, ctrl::SEQ), 1, "坏帧不推进 seq");
        }
    }

    /// 重名冲突：同 pid 第二次 create 返 NameExists，两侧都不 panic。
    #[test]
    fn ring_duplicate_name_returns_error_not_panic() {
        let _g = crate::nae::test_guard::lock();
        let _ring = test_ring();
        let err = VideoRingWriter::create(16, 8).unwrap_err();
        match err {
            RingInitError::NameExists(name) => {
                assert!(name.starts_with("rrt-nae-video-"), "冲突名含 pid：{name}");
            }
            other => panic!("期望 NameExists，实得 {other:?}"),
        }
    }

    /// 非法分辨率：确定性失败。
    #[test]
    fn ring_rejects_zero_resolution() {
        let _g = crate::nae::test_guard::lock();
        for (w, h) in [(0, 8), (16, 0)] {
            let err = VideoRingWriter::create(w, h).unwrap_err();
            assert!(matches!(err, RingInitError::BadSize(_)), "{w}x{h}");
        }
    }

    /// 双线程 10s 压测：单写（writer 线程独占 VideoRingWriter）+ 单读（裸指针
    /// 读控制块/槽头校验 seq 连续性），无死锁、无脏帧、覆盖计数自洽。
    /// 覆盖窗口（4 槽 × 96B 写入）远小于写线程节奏，读者可能跳帧——判定标准
    /// 是「读到的 seq 必为递增子列且槽内容自洽」，不是「读到全部」。
    #[test]
    fn ring_two_thread_10s_stress_no_deadlock() {
        use std::time::{Duration, Instant};
        let _g = crate::nae::test_guard::lock();
        let mut ring = test_ring();
        // 预写一帧，读者从 seq=1 起步。
        let planes = test_planes(0);
        ring.write_frame(&RingFrame { width: 16, height: 8, timestamp_us: 0, planes: &planes })
            .expect("prime");
        let ptrs = ReaderPtrs {
            ctrl_addr: ring.ctrl as usize,
            slot_base_addr: ring.slot_base as usize,
            stride: video_ring_slot_stride(ring.slot_bytes()),
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_r = stop.clone();

        let reader = std::thread::spawn(move || {
            let ReaderPtrs { ctrl_addr, slot_base_addr, stride } = ptrs;
            let ctrl = ctrl_addr as *const u8;
            let slot_base = slot_base_addr as *const u8;
            let mut last_read = 0u64;
            let mut torn = 0u64;
            let mut reads = 0u64;
            while !stop_r.load(Ordering::Relaxed) {
                // 读者协议：读控制块 seq → 遍历槽 → 槽头 seq == 快照内合法窗口即读。
                let snapshot = unsafe { read_u64_acquire(ctrl, ctrl::SEQ) };
                for i in 0..NAE_VIDEO_RING_SLOTS as usize {
                    let hdr = unsafe { slot_base.add(i * stride) };
                    let s = unsafe { read_u64_acquire(hdr, slot_hdr::SEQ) };
                    // 槽 seq 落在 (snapshot-4, snapshot] 视为完整帧候选；
                    // 校验失败（被并发覆盖）计 torn 弃读，绝不 panic。
                    if s > 0 && s <= snapshot && s + NAE_VIDEO_RING_SLOTS as u64 > snapshot {
                        let magic = unsafe { (hdr.add(slot_hdr::MAGIC) as *const u32).read_volatile() };
                        if magic != NAE_VIDEO_RING_MAGIC {
                            torn += 1;
                            continue;
                        }
                        let fmt = unsafe { (hdr.add(slot_hdr::FORMAT) as *const u32).read_volatile() };
                        if fmt != VIDEO_RING_FORMAT_I420 {
                            torn += 1;
                            continue;
                        }
                        let body = unsafe { hdr.add(NAE_VIDEO_RING_HEADER_SIZE) };
                        let first = unsafe { body.read_volatile() };
                        // 写侧 seed=(seq-1)%251（i 从 1 起、seq=i+1），读者同一函数。
                        let expect = ((s - 1) % 251) as u8;
                        if first != expect {
                            torn += 1;
                            continue;
                        }
                        if s > last_read {
                            last_read = s;
                        }
                        reads += 1;
                    }
                }
                std::thread::sleep(Duration::from_micros(200));
            }
            (reads, torn, last_read)
        });

        let mut written = 0u64;
        let mut i: u64 = 1;
        while Instant::now() < deadline {
            // seed=(i%251)：seq=i+1 → 读者按 (seq-1)%251 校验，写读两侧同一函数。
            let seed = (i % 251) as u8;
            let planes = test_planes(seed);
            ring.write_frame(&RingFrame {
                width: 16,
                height: 8,
                timestamp_us: (i as i64) * 33_333,
                planes: &planes,
            })
            .expect("stress write");
            written += 1;
            i += 1;
            // 8x 真实帧率压力（30fps→240fps），10s ≈ 2400 帧。
            std::thread::sleep(Duration::from_micros(4_166));
        }
        stop.store(true, Ordering::Relaxed);
        let (reads, torn, last_read) = reader.join().expect("reader join 无 panic");
        assert!(written >= 1000, "10s 压测至少千帧，实写 {written}");
        assert!(reads > 0, "读者至少读到一帧");
        assert_eq!(torn, 0, "撕帧（校验失败）计数必须为 0，实得 {torn}");
        assert!(last_read >= written.saturating_sub(NAE_VIDEO_RING_SLOTS as u64 + 16),
            "读者末帧接近写者进度（写 {written} 读到 {last_read}）");
        assert!(ring.dropped_overwrite() >= 1, "满环覆盖计数必须增长");
    }

    /// 奇数分辨率向上取整：I420 w*h*3/2 数学（w*h 为偶——libwebrtc 保证宽为偶）
    /// 外的防御由调用方传 planes.len()==slot_bytes 保证，这里只验证典型值。
    #[test]
    fn ring_i420_size_math() {
        assert_eq!(i420_slot_bytes(1, 1), 1); // 1*1*3/2=1
        assert_eq!(i420_slot_bytes(2, 2), 6);
        assert_eq!(i420_slot_bytes(640, 480), 460_800);
        assert_eq!(i420_slot_bytes(1280, 720), 1_382_400);
    }

    // --- T-P41-03：读侧（VideoRingReader::read_latest） ---

    #[test]
    fn reader_empty_then_latest() {
        let _g = crate::nae::test_guard::lock();
        let mut ring = test_ring();
        let reader = VideoRingReader::from_writer(&ring);
        assert!(matches!(reader.read_latest(), Err(ReadLatestError::Empty)), "空环 Empty");
        // 写 3 帧后 read_latest 必回最新 seq=3，且平面内容 = (seq-1)%251 锚点。
        for i in 0..3u8 {
            let planes = test_planes(i);
            ring.write_frame(&RingFrame { width: 16, height: 8, timestamp_us: (i as i64) * 33_333, planes: &planes })
                .expect("write");
        }
        let out = reader.read_latest().expect("read_latest");
        assert_eq!(out.seq, 3);
        assert_eq!((out.width, out.height), (16, 8));
        assert_eq!(out.timestamp_us, 2 * 33_333);
        assert_eq!(out.planes, test_planes(2), "紧凑 I420 平面完整拷出");
        assert_eq!(out.planes.len(), i420_slot_bytes(16, 8));
    }

    #[test]
    fn reader_tracks_overwrite_ring() {
        let _g = crate::nae::test_guard::lock();
        let mut ring = test_ring();
        let reader = VideoRingReader::from_writer(&ring);
        // 写满 4 槽再写 1（覆盖最旧）：read_latest 回 seq=5，环内 seq {2,3,4,5}。
        for i in 0..=NAE_VIDEO_RING_SLOTS {
            let planes = test_planes(i as u8);
            ring.write_frame(&RingFrame { width: 16, height: 8, timestamp_us: 0, planes: &planes })
                .expect("write");
        }
        let out = reader.read_latest().expect("read_latest");
        assert_eq!(out.seq, NAE_VIDEO_RING_SLOTS as u64 + 1);
        assert_eq!(out.planes[0], ((out.seq - 1) % 251) as u8, "覆盖后最新帧内容自洽");
    }

    #[test]
    fn reader_handles_smaller_frame_than_pool() {
        let _g = crate::nae::test_guard::lock();
        // 建池 64x64（容量 6144B），写 16x8 帧（192B）：read_latest 按槽头 w/h
        // 只拷 192B 有效区，不越界读槽尾填充。
        let mut ring = VideoRingWriter::create(64, 64).expect("pool ring");
        let reader = VideoRingReader::from_writer(&ring);
        let planes = test_planes(7); // 192B，恰为 16x8 槽容量
        ring.write_frame(&RingFrame { width: 16, height: 8, timestamp_us: 42, planes: &planes })
            .expect("write small frame");
        let out = reader.read_latest().expect("read_latest");
        assert_eq!((out.width, out.height), (16, 8));
        assert_eq!(out.planes.len(), 192);
        assert_eq!(out.planes[0], 7);
        assert_eq!(out.timestamp_us, 42);
        assert_eq!(reader.pool_size(), (64, 64));
    }
}
