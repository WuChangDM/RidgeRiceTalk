//! RidgeRiceTalk screenshare native module (napi-rs).
//!
//! 屏幕共享发布端原生模块（P3 起单轨）：
//! WGC 原生采集 → 变化检测/降帧 → FFmpeg H.264 编码
//! （NVENC → QSV → AMF → h264_mf 系统兜底，CQ/质量/码率按后端能力降级）
//! → LiveKit PreEncoded 发布（rust-sdks PR#1223），
//! 以 {uid}:share 虚身份加入房间。轨道名固定 `screen-quality`，分辨率/帧率/
//! 码率由档位（detail 1080p30 / smooth 720p / 2k）决定，见 encode::Profile。

#![deny(clippy::all)]

use std::sync::atomic::{AtomicU64, Ordering};

use napi::bindgen_prelude::*;
use napi_derive::napi;

mod audio;
mod capture;
// NAE 原生音频引擎（task-177 M1）：独立采集/发布链路，与 legacy voice 互斥。
// `pub`：napi 导出面在 JS 侧调用，Rust 侧无内部引用；私有模块会触发 dead_code 级联误报。
// T-P42-02 起 NAE 会话内共享发布（nae::share_publish）为主链路；本文件顶层的
// legacy publish.rs（{uid}:share 虚身份）为兼容期保留（remoteAssistShare/main.ts）。
pub mod nae;
// T-P3B-03 内容识别四态分类器：纯函数状态机 + 迟滞防抖 + napi 只读快照。
mod content;
mod encode;
mod publish;
mod voice;
pub use audio::*;
pub use capture::*;
pub use content::*;
pub use encode::*;
pub use publish::*;
pub use voice::*;

/// 模块版本，供主进程校验加载到的是预期产物。
#[napi]
pub fn module_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// 返回本机可用的编码后端列表（实际降级链顺序）。
/// P3-1：不再固定返回 libx264，改为真实探测，便于主进程展示/诊断。
/// 顺序与 encode.rs 选择链一致：NVENC → QSV → AMF → h264_mf；libx264 仅诊断。
#[napi]
pub fn probe_encoder_backends() -> Vec<String> {
    let p = probe_encoders();
    let mut out = Vec::new();
    if p.nvenc {
        out.push("h264_nvenc".to_string());
    }
    if p.qsv {
        out.push("h264_qsv".to_string());
    }
    if p.amf {
        out.push("h264_amf".to_string());
    }
    if p.h264_mf {
        out.push("h264_mf".to_string());
    }
    if p.libx264 {
        out.push("libx264".to_string());
    }
    out
}

/// 一次性自检：livekit/libwebrtc 链接是否随模块加载成功。
/// 只要本函数能被调用，即说明 cdylib 内链接的 webrtc 静态库加载正常。
#[napi]
pub fn self_check() -> bool {
    true
}

// ===== B2 采集层：跨进程帧传输接收端 =====

static FRAMES_RECEIVED: AtomicU64 = AtomicU64::new(0);
static BYTES_RECEIVED: AtomicU64 = AtomicU64::new(0);
static LAST_WIDTH: AtomicU64 = AtomicU64::new(0);
static LAST_HEIGHT: AtomicU64 = AtomicU64::new(0);
static LAST_FORMAT_LEN: AtomicU64 = AtomicU64::new(0);
static LAST_TIMESTAMP_US: AtomicU64 = AtomicU64::new(0);

/// 接收一帧屏幕画面（NV12/I420 原始字节）。B2 阶段仅统计与回读校验，
/// 不送编码器——编码在 B3 接入 FFmpeg 后打开。
///
/// 返回模块已接收的总帧数，供渲染进程核对"发出的帧都到了"。
#[napi]
pub fn push_screen_frame(
    data: Buffer,
    width: u32,
    height: u32,
    format: String,
    timestamp_us: i64,
) -> u32 {
    let n = FRAMES_RECEIVED.fetch_add(1, Ordering::Relaxed) + 1;
    BYTES_RECEIVED.fetch_add(data.len() as u64, Ordering::Relaxed);
    LAST_WIDTH.store(width as u64, Ordering::Relaxed);
    LAST_HEIGHT.store(height as u64, Ordering::Relaxed);
    LAST_FORMAT_LEN.store(format.len() as u64, Ordering::Relaxed);
    LAST_TIMESTAMP_US.store(timestamp_us.max(0) as u64, Ordering::Relaxed);
    n as u32
}

/// 帧接收统计（B2 验证用）：帧数/字节数/最后一帧的分辨率。
#[napi(object)]
pub struct FrameIngressStats {
    pub frames: u32,
    pub bytes: f64,
    pub last_width: u32,
    pub last_height: u32,
    pub last_timestamp_us: f64,
}

#[napi]
pub fn frame_ingress_stats() -> FrameIngressStats {
    FrameIngressStats {
        frames: FRAMES_RECEIVED.load(Ordering::Relaxed) as u32,
        bytes: BYTES_RECEIVED.load(Ordering::Relaxed) as f64,
        last_width: LAST_WIDTH.load(Ordering::Relaxed) as u32,
        last_height: LAST_HEIGHT.load(Ordering::Relaxed) as u32,
        last_timestamp_us: LAST_TIMESTAMP_US.load(Ordering::Relaxed) as f64,
    }
}

/// 清零统计（每次基准测试前调用）。
#[napi]
pub fn reset_frame_ingress() {
    FRAMES_RECEIVED.store(0, Ordering::Relaxed);
    BYTES_RECEIVED.store(0, Ordering::Relaxed);
    LAST_WIDTH.store(0, Ordering::Relaxed);
    LAST_HEIGHT.store(0, Ordering::Relaxed);
    LAST_FORMAT_LEN.store(0, Ordering::Relaxed);
    LAST_TIMESTAMP_US.store(0, Ordering::Relaxed);
}

/// T-P43-04 台架入口：外部合成 4K BGRA 帧直入编码链（绕开 1080p 屏幕物理限制）。
/// 与 capture.rs 的 on_frame_arrived 同语义：BGRA 指针→feed_capture_pixels。
#[napi]
pub fn bench_feed_bgra(data: Buffer, width: u32, height: u32, stride: i32, timestamp_us: i64) -> u32 {
    let n = FRAMES_RECEIVED.fetch_add(1, Ordering::Relaxed) + 1;
    crate::encode::feed_capture_pixels(data.as_ptr(), width, height, stride, timestamp_us);
    n as u32
}
