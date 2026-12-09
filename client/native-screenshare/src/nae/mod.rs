//! NAE（Native Audio Engine）模块入口。
//!
//! M1 骨架 = engine / ring / capture / publish / stats 五块 + napi 契约。
//! 设计稿：`tests/2026-11-03-P1音频引擎/design-M1.md`（根仓 `b30cd22`）。
//!
//! napi 契约（camelCase，Rust 字段沿用 snake_case 导出自动转换）：
//! - `naeProbe() -> NaeProbe`
//! - `naeStartCapture(opts) -> NaeStartResult`（2.2.0 P1 起 opts 增
//!   `renderDeviceId/downlink/aecRef`；`aecRef=render` 启用自产参考）
//! - `naeReadFrame(opts?) -> NaeFrame?`  （仅 `RRT_NAE_TEST=1` + capture-only）
//! - `naeStopCapture() -> NaeStopResult`
//! - `naeStats() -> NaeStats?`（2.2.0 P1 增 render/downlink/session/mixer 字段）
//! - `naeSetUserGain(identity, gain) -> u32` / `naeSetUserMuted(identity, muted) -> u32`
//! - `naeSetBusGain(bus, gain) -> bool` / `naeSetBusMuted(bus, muted) -> bool`
//! - `naeLevels() -> NaeLevels`（读取即重置窗口）
//!
//! 错误码不抛裸错误：消息形如 `[NAE_NO_DEVICE] detail`，TS 侧
//! `parseNaeError()` 提取 code，避免字符串撞车。

pub mod aec_ref;

/// M4 S2：显式降级级——WASAPI 默认渲染端点的 shared-mode 回环采集。
/// 参考里含其它应用音频，ERLE 不可全信；只在 `RRT_NAE_AEC_REF=device` 时启用。
pub mod aec_ref_device;

/// 2.2.0 P1：自产 `render` 参考源（输出回调双写 master mix）。
pub mod aec_ref_render;

/// 2.2.0 P1：下行订阅登记（TrackSubscribed → TrackFeed → Mixer）。
pub mod downlink;

/// P4-2 T-P42-02：会话内屏幕共享发布（命令通道 + 编码泵 + 统计；同一条
/// LiveKit 连接承载共享轨，{uid}:share 虚身份退役）。
pub mod share_publish;

/// 2.2.0 P1：电平表（五总线 + 每用户）。
pub mod levels;

/// 2.2.0 P1：下行混音核心（有界队列 / 漂移补偿 / soft limiter）。
pub mod mixer;

/// 2.2.0 P1：cpal 输出拉取式渲染（输出设备时钟为唯一 master）。
pub mod render;

/// 2.2.0 P1：会话编排（连接重试 / 上行 pump / 下行订阅 / 渲染生命周期）。
pub mod session;

/// T-P42-05：E2EE 状态面（E2eeStateChanged → naeStats.e2ee 快照）。
pub mod e2ee;

/// 测试串行闸门（M2-2）：NAE 的帧计数/占位状态是进程级原子量，
/// 默认 cargo test 多线程并行会让「计数 == N」类断言互相干扰。
/// 所有触碰这些全局量的测试都必须先调用 test_guard::lock()。
#[cfg(test)]
pub(crate) mod test_guard {
    use std::sync::{Mutex, MutexGuard, OnceLock};

    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();

    pub fn lock() -> MutexGuard<'static, ()> {
        let m = LOCK.get_or_init(|| Mutex::new(()));
        // 中毒说明前一个用例 panic，这里继续持有锁以保证后续用例仍串行
        m.lock().unwrap_or_else(|e| e.into_inner())
    }
}


/// M2-3：参考（render）通路时基——帧契约、参考 ring、原因优先级与健康锁存。
///
/// CP1-partial：只有纯逻辑单测；WASAPI 进程树回环采集与消费接线在 CP2 落地。
pub mod aec_timebase;
/// M2-3：进程回环参考通路（WASAPI process loopback → 参考帧环）。
pub mod aec_ref_win;

/// M2-2：sonora APM 处理链（AEC3 → NS → AGC2），48 kHz / 10 ms / mono。
pub mod apm;
pub mod capture;
pub mod engine;
pub mod publish;
/// M2-3：重采样（设备原生率 → 48 kHz 参考帧）。
pub mod resample;
pub mod ring;
pub mod stats;
/// P4-1 T-P41-01：视频订阅面（NativeVideoStream 注册表+计数；off 态零行为）。
pub mod video;
/// P4-3 T-P43-01：解码帧 → D3D11 NV12 双纹理上传（additive；呈现并轨在 T-P43-02）。
pub mod video_d3d;
/// M3：调试 tap（`RRT_AUDIO_TAP_DIR` → 三路 WAV + evt.json）；未设置 env 时零行为变化。
pub mod tap;
/// M3 A2：离线 WAV 注入 harness（test-only，`RRT_NAE_TEST=1` 门控）。
pub mod offline;

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

use self::share_publish::ShareCommand;

/// NAE 错误码（与 TS 侧 `NaeErrorCode` 一一对应）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NaeErrorCode {
    NotSupported,
    NoDevice,
    DeviceBusy,
    AlreadyRunning,
    LegacyActive,
    ConnectFailed,
    TokenExpired,
    InvalidOptions,
    /// 2.2.0 P1：下行输出设备/流打开失败（`NAE_RENDER_FAILED`）。
    RenderFailed,
}

impl NaeErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            NaeErrorCode::NotSupported => "NAE_NOT_SUPPORTED",
            NaeErrorCode::NoDevice => "NAE_NO_DEVICE",
            NaeErrorCode::DeviceBusy => "NAE_DEVICE_BUSY",
            NaeErrorCode::AlreadyRunning => "NAE_ALREADY_RUNNING",
            NaeErrorCode::LegacyActive => "NAE_LEGACY_ACTIVE",
            NaeErrorCode::ConnectFailed => "NAE_CONNECT_FAILED",
            NaeErrorCode::TokenExpired => "NAE_TOKEN_EXPIRED",
            NaeErrorCode::InvalidOptions => "NAE_INVALID_OPTIONS",
            NaeErrorCode::RenderFailed => "NAE_RENDER_FAILED",
        }
    }
}

/// 带错误码的内部错误。
#[derive(Debug, Clone)]
pub struct NaeError {
    pub code: NaeErrorCode,
    pub detail: String,
}

impl NaeError {
    pub fn new(code: NaeErrorCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }

    /// napi 错误消息：`[CODE] detail`（TS 侧解析 code）。
    pub fn message(&self) -> String {
        format!("[{}] {}", self.code.as_str(), self.detail)
    }

    pub fn into_napi(self) -> napi::Error {
        napi::Error::from_reason(self.message())
    }
}

impl std::fmt::Display for NaeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message())
    }
}

impl std::error::Error for NaeError {}

/// 探针结果。
#[napi(object)]
pub struct NaeProbe {
    pub enabled: bool,
    pub version: String,
    pub sample_rate: u32,
    pub frame_ms: u32,
    pub channels: u32,
    pub has_capture_device: bool,
    /// 0=none / 1=legacy / 2=nae
    pub active_engine: u8,
    pub test_mode: bool,
    pub reason: Option<String>,
}

/// 启动参数（JS 侧 camelCase；napi-rs 按 `to_case(Case::Camel)` 生成属性名）。
///
/// 2.2.0 W3 修正：字段名必须与 JS 实参严格一致。此前 TS 按 snake_case 传
/// `device_id/max_bitrate/queue_size_ms/gain_db`，napi 侧实际读取的是 camelCase，
/// 导致这些参数被**静默忽略**（设备选择/码率/队列/增益全部回默认）。设备字段
/// 语义为 cpal 设备名（WASAPI friendly name），不是浏览器 `deviceId`。
#[napi(object)]
pub struct NaeStartOptions {
    /// LiveKit ws url；空字符串 + RRT_NAE_TEST=1 = capture-only 自测模式
    pub url: String,
    pub token: String,
    pub identity: String,
    /// 采集设备名（cpal `description().name()` 精确匹配）；`None` = 系统默认输入。
    #[napi(js_name = "deviceName")]
    pub device_id: Option<String>,
    /// 编码码率上限 bps（默认 64000，收敛 8000..512000）
    pub max_bitrate: Option<u32>,
    /// Opus DTX（默认 true）
    pub dtx: Option<bool>,
    /// NativeAudioSource 本地队列 ms（默认 20，收敛 10..200）
    pub queue_size_ms: Option<u32>,
    /// 采集增益 dB（M1 仅记录，M2 在 sonora 前级生效）
    pub gain_db: Option<f64>,
    /// 2.2.0 P1：下行输出设备名；`None` = 系统默认输出。
    #[napi(js_name = "renderDeviceName")]
    pub render_device_id: Option<String>,
    /// 2.2.0 P1：是否启用下行（默认 true；capture-only 忽略）。
    pub downlink: Option<bool>,
    /// 2.2.0 P1/W3：本会话 AEC 参考源（`render|process-loopback|device-loopback|off`；
    /// `tap` 已于 W3 删除，传旧值按非法 env 落 `off`）；`None` = 读 `RRT_NAE_AEC_REF`。
    pub aec_ref: Option<String>,
    /// P4-1 T-P41-01：是否订阅远端视频（默认 false=立即退订，行为同 2.2.x）。
    pub video_downlink: Option<bool>,
    /// T-P42-05（DES-20261124-01）：E2EE 密钥（64 字符 hex 字符串；非空=本会话
    /// RoomOptions.encryption=Gcm 全轨加密）。`None`/空 = 明文会话（2.2.x 行为）。
    pub e2ee_key: Option<String>,
}

/// 启动结果。
#[napi(object)]
pub struct NaeStartResult {
    pub engine: String,
    pub capture_only: bool,
    pub sample_rate: u32,
    pub frame_ms: u32,
    pub channels: u32,
    pub max_bitrate: u32,
    pub dtx: bool,
    pub queue_size_ms: u32,
    pub device_name: String,
    pub device_rate: u32,
    pub device_channels: u32,
    /// 采集端点原生采样格式（`f32`|`i16`；i16 = DES-20261112-01 回退生效）。
    pub capture_format: String,
    /// DES-20261112-01 §9 方案 B：`mic` = 普通输入端点；`loopback` = 渲染端点 loopback 采集。
    pub capture_mode: String,
    pub gain_db: f64,
}

/// 测试取帧。
#[napi(object)]
pub struct NaeFrame {
    /// 单调递增的样本序号（第 n 帧 = n-1，时间 = seq*10ms）
    pub seq: u32,
    pub capture_ms: f64,
    pub samples: Buffer,
    pub dropped_before: u32,
}

/// 停止结果。
#[napi(object)]
pub struct NaeStopResult {
    pub stopped: bool,
    /// 帧数（napi 2.x 对象字段不支持 u64，统一 f64）
    pub frames_captured: f64,
    pub frames_published: f64,
    pub underruns: f64,
}

/// 统计快照。
#[napi(object)]
pub struct NaeStats {
    pub running: bool,
    pub connected: bool,
    pub frames_captured: f64,
    pub frames_published: f64,
    pub frames_dropped: f64,
    /// 补的静音帧数（补帧也计入 framesPublished）
    pub frames_silence: f64,
    /// 采集侧可恢复流告警数（cpal underrun/overrun），与发布侧欠载分开
    pub stream_warnings: f64,
    /// 最近一次采集侧流告警原文（不含前缀，仅诊断用）
    pub last_stream_warning: String,
    pub underruns: f64,
    pub capture_errors: f64,
    pub publish_errors: f64,
    pub last_error: Option<String>,
    pub sample_rate: u32,
    pub frame_ms: u32,
    pub channels: u32,

    // ---- 2.2.0 P1 下行 / 渲染 / 会话（additive；既有字段语义不变）----
    /// 输出流是否在跑（无下行/capture-only 为 false）。
    pub render_running: bool,
    pub render_device_name: String,
    pub render_device_rate: u32,
    /// 输出回调已渲染的帧数（设备率）。
    pub render_frames: f64,
    /// 输出回调 `try_lock` 失败次数（拿不到混音锁时输出静音，不等待）。
    pub render_lock_misses: f64,
    pub render_underruns: f64,
    /// 当前已订阅的远端音频轨数。
    pub downlink_tracks: u32,
    /// 下行 poller 收到的帧数。
    pub downlink_frames: f64,
    /// 下行有界队列丢弃的帧数（慢消费/重连积压）。
    pub downlink_dropped: f64,
    /// 超过 `MAX_TRACKS` 被拒绝的轨道数。
    pub downlink_rejected: f64,
    /// `idle|connecting|active|reconnecting|failed|stopping`。
    pub session_phase: String,
    /// Room 重连次数（累计）。
    pub session_reconnects: f64,
    /// 下行/订阅侧最近错误（`None` = 无）。
    pub session_last_error: Option<String>,
    /// 混音器已混出的帧数。
    pub mixer_frames: f64,
    /// 混音欠载帧数（某轨供给不足按静音处理）。
    pub mixer_underruns: f64,
    /// 混音锁竞争次数（输出回调侧）。
    pub mixer_lock_misses: f64,

    // ---- P4-1 T-P41-01 视频订阅面（additive；off/capture-only 全 0）----
    pub video: NaeVideoStats,

    // ---- P4-2 T-P42-02 会话内共享发布面（additive；旧产物无此字段=undefined）----
    /// 共享视频是否在发（会话内 ShareState；未挂共享能力/未启动 → false）。
    pub share_video_published: bool,
    pub share_audio_published: bool,
    pub share_quality_sent: f64,
    pub share_quality_dropped: f64,
    pub share_smooth_sent: f64,
    pub share_smooth_dropped: f64,
    pub share_smooth_published: bool,
    pub share_audio_frames_sent: f64,
    pub share_abr_last_target_kbps: f64,
    pub share_smooth_abr_last_kbps: f64,
    pub share_width: u32,
    pub share_height: u32,
    pub share_last_error: Option<String>,

    // ---- P4-2 T-P42-05 E2EE 状态面（additive；明文会话 enabled=false）----
    pub e2ee: NaeE2eeStats,
}

/// E2EE 统计面（T-P42-05）：FrameCryptor 状态快照（JSONL/验收「FrameCryptor Ok」取数点）。
#[napi(object)]
#[derive(Clone)]
pub struct NaeE2eeStats {
    /// 本会话是否启用 E2EE。
    pub enabled: bool,
    /// 本端（local）最新状态（None=未收到事件；`Ok`=加解密正常）。
    pub local_state: Option<String>,
    /// 状态迁移累计（state→count），如 {"Ok": 6}；键为 SDK EncryptionState Debug 形态。
    pub transitions: Vec<String>,
    /// 最近一次状态变化的 Unix 毫秒（0=从未）。
    pub last_state_at_ms: f64,
}

/// 视频订阅面统计（设计增量 §A）。
#[napi(object)]
pub struct NaeVideoStats {
    /// 当前订阅的视频轨数。
    pub tracks: u32,
    /// 解码回调累计帧数。
    pub frames: f64,
    /// 注册表清理窗口竞态丢弃帧数。
    pub dropped: f64,
    /// 最近一帧分辨率（未收到帧时 0）。
    pub last_width: u32,
    pub last_height: u32,
}

/// 单总线电平（线性 + dBFS）。
#[napi(object)]
#[derive(Clone)]
pub struct NaeBusLevel {
    /// `voice|music|tts|ss|sfx`。
    pub bus: String,
    pub rms: f64,
    pub peak: f64,
    /// 静音时为 -120。
    pub rms_db: f64,
    pub peak_db: f64,
    /// 本窗口累计样本数。
    pub samples: f64,
}

/// 单用户电平。
#[napi(object)]
pub struct NaeUserLevel {
    pub identity: String,
    pub rms: f64,
    pub peak: f64,
    pub rms_db: f64,
    pub peak_db: f64,
    pub samples: f64,
}

/// 一次电平读取（读取即重置窗口；建议 JS 侧 ≤30 Hz）。
#[napi(object)]
pub struct NaeLevels {
    /// 固定 5 项，顺序 `voice|music|tts|ss|sfx`。
    pub buses: Vec<NaeBusLevel>,
    /// 当前有轨道的用户（无轨道后不再出现）。
    pub users: Vec<NaeUserLevel>,
    /// 是否处于会话中（`false` 时全部为 0）。
    pub active: bool,
}

/// 测试取帧参数。
#[napi(object)]
pub struct NaeReadFrameOptions {
    /// 最多取多少帧（默认 1，上限 50，避免一次搬空 ring 掩盖欠载）
    pub max_frames: Option<u32>,
}

/// 探针（只读，不启动线程）。
#[napi]
pub fn nae_probe() -> NaeProbe {
    let p = engine::probe();
    NaeProbe {
        enabled: p.enabled,
        version: p.version.to_string(),
        sample_rate: p.sample_rate,
        frame_ms: p.frame_ms,
        channels: p.channels,
        has_capture_device: p.has_capture_device,
        active_engine: p.active_engine,
        test_mode: p.test_mode,
        reason: p.reason,
    }
}

/// 启动采集（+可选发布）。
#[napi]
pub fn nae_start_capture(options: NaeStartOptions) -> napi::Result<NaeStartResult> {
    let opts = engine::EngineOptions {
        url: options.url,
        token: options.token,
        identity: options.identity,
        device_id: options.device_id,
        max_bitrate: options.max_bitrate,
        dtx: options.dtx,
        queue_size_ms: options.queue_size_ms,
        render_device_id: options.render_device_id,
        downlink: options.downlink,
        aec_ref: options.aec_ref,
        video_downlink: options.video_downlink,
        e2ee_key: options.e2ee_key,
    };
    let out = engine::start(opts).map_err(|e| e.into_napi())?;
    Ok(NaeStartResult {
        engine: out.engine.to_string(),
        capture_only: out.capture_only,
        sample_rate: out.sample_rate,
        frame_ms: out.frame_ms,
        channels: out.channels,
        max_bitrate: out.max_bitrate as u32,
        dtx: out.dtx,
        queue_size_ms: out.queue_size_ms,
        device_name: out.device_name,
        device_rate: out.device_rate,
        device_channels: out.device_channels as u32,
        capture_format: out.capture_format.to_string(),
        capture_mode: if out.is_loopback { "loopback" } else { "mic" }.to_string(),
        gain_db: options.gain_db.unwrap_or(0.0),
    })
}

/// 取一帧（仅测试模式）；无帧返回 null。
#[napi]
pub fn nae_read_frame(options: Option<NaeReadFrameOptions>) -> Option<NaeFrame> {
    let max = options
        .and_then(|o| o.max_frames)
        .unwrap_or(1)
        .clamp(1, 50);
    if max > 1 {
        // M1 契约：一次一帧（多帧留给 M1-b soak 再扩），保证 seq 与帧一一对应
        return engine::read_frame().map(to_napi_frame);
    }
    engine::read_frame().map(to_napi_frame)
}

fn to_napi_frame(f: engine::TestFrame) -> NaeFrame {
    let samples: Vec<f32> = f.samples;
    let bytes: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
    NaeFrame {
        seq: f.seq as u32,
        capture_ms: (f.seq * ring::NAE_FRAME_MS as u64) as f64,
        samples: Buffer::from(bytes),
        dropped_before: f.dropped_before as u32,
    }
}

/// 停止（幂等）。
#[napi]
pub fn nae_stop_capture() -> NaeStopResult {
    let out = engine::stop();
    NaeStopResult {
        stopped: out.stopped,
        frames_captured: out.frames_captured as f64,
        frames_published: out.frames_published as f64,
        underruns: out.underruns as f64,
    }
}

/// 统计（未启动返回 null）。
#[napi]
pub fn nae_stats() -> Option<NaeStats> {
    let session = engine::session_shared();
    let ss = session.as_ref().map(|s| s.stats()).unwrap_or_default();
    // T-P42-02：会话内共享发布统计（None → 全零/false，napi 面恒有字段）。
    let share = session.as_ref().and_then(|s| s.share_stats());
    let share_default = share_publish::ShareStats::default();
    let share = share.unwrap_or(share_default);
    engine::stats().map(|s| NaeStats {
        running: s.running,
        connected: s.connected,
        frames_captured: s.frames_captured as f64,
        frames_published: s.frames_published as f64,
        frames_dropped: s.frames_dropped as f64,
        frames_silence: s.frames_silence as f64,
        stream_warnings: s.stream_warnings as f64,
        last_stream_warning: s.last_stream_warning,
        underruns: s.underruns as f64,
        capture_errors: s.capture_errors as f64,
        publish_errors: s.publish_errors as f64,
        last_error: s.last_error,
        sample_rate: s.sample_rate,
        frame_ms: s.frame_ms,
        channels: s.channels,
        render_running: ss.render.running,
        render_device_name: ss.render.device_name.clone(),
        render_device_rate: ss.render.device_rate,
        render_frames: ss.render.frames_rendered as f64,
        render_lock_misses: ss.render.mix_lock_misses as f64,
        render_underruns: ss.render.underruns as f64,
        downlink_tracks: ss.downlink.tracks_current as u32,
        downlink_frames: ss.downlink.frames_received as f64,
        downlink_dropped: ss.downlink.frames_dropped as f64,
        downlink_rejected: ss.downlink.tracks_rejected as f64,
        session_phase: ss.phase,
        session_reconnects: ss.downlink.reconnects as f64,
        session_last_error: ss.downlink.last_error,
        mixer_frames: ss.downlink.mixer.frames_mixed as f64,
        mixer_underruns: ss.downlink.mixer.frames_underrun as f64,
        mixer_lock_misses: ss.downlink.mixer.lock_misses as f64,
        video: NaeVideoStats {
            tracks: ss.video.tracks,
            frames: ss.video.frames as f64,
            dropped: ss.video.dropped as f64,
            last_width: ss.video.last_width,
            last_height: ss.video.last_height,
        },
        share_video_published: share.video_published,
        share_audio_published: share.audio_published,
        share_quality_sent: share.quality_sent as f64,
        share_quality_dropped: share.quality_dropped as f64,
        share_smooth_sent: share.smooth_sent as f64,
        share_smooth_dropped: share.smooth_dropped as f64,
        share_smooth_published: share.smooth_published,
        share_audio_frames_sent: share.audio_frames_sent as f64,
        share_abr_last_target_kbps: share.abr_last_target_kbps as f64,
        share_smooth_abr_last_kbps: share.smooth_abr_last_kbps as f64,
        share_width: share.width,
        share_height: share.height,
        share_last_error: share.last_error,
        e2ee: {
            let e = &ss.e2ee;
            let mut transitions: Vec<(String, u64)> =
                e.transitions.iter().map(|(k, v)| (k.clone(), *v)).collect();
            transitions.sort();
            NaeE2eeStats {
                enabled: e.enabled,
                local_state: e.local_state.clone(),
                transitions: transitions
                    .into_iter()
                    .map(|(k, v)| format!("{k}={v}"))
                    .collect(),
                last_state_at_ms: e.last_state_at_ms as f64,
            }
        },
    })
}

// ---------------------------------------------------------------------------
// P4-2 T-P42-02：会话内屏幕共享发布命令（napi 面）
// ---------------------------------------------------------------------------

/// 共享开始参数（renderer → napi camelCase 透传）。
///
/// T-P42-04（D2-A 语义对齐）：`share_audio=true` 时音频采集走 WASAPI Process
/// Loopback（audio.rs `start_audio_capture(exclude_self)`），上游 **恒不做 AEC**
/// （AudioSourceOptions{echo_cancellation:false,..}——系统音转发无回声风险）；
/// 观看端该轨 TrackSource=`screenshare-audio` 经 `classify_bus` 恒落 `Bus::Ss`
/// （downlink.rs 优先级：共享音频 > 音乐机器人 > TTS > 语音），ss 总线增益/静音
/// 独立于语音总线（`naeSetBusGain('ss')` / `naeSetBusMuted('ss')`）。
/// 注意 `exclude_app_audio=false` 是 INCLUDE 本进程树（只采本应用播放的声音），
/// 并非全系统混音——台架注音源须在 electron 进程树内播放。
#[napi(object)]
pub struct NaeShareStartOptions {
    /// 编码输出分辨率（startEncodeWithParams 已应用的档位）。
    pub width: u32,
    pub height: u32,
    /// 共享音频（WASAPI Process Loopback）。
    pub share_audio: bool,
    /// true = 采集排除本进程（DES-2026-0816）。
    pub exclude_app_audio: Option<bool>,
}

#[napi]
pub fn nae_share_start(options: NaeShareStartOptions) -> napi::Result<bool> {
    let Some(session) = engine::session_shared() else {
        return Err(NaeError::new(
            NaeErrorCode::InvalidOptions,
            "NAE 会话未运行（先 naeStartCapture）",
        )
        .into_napi());
    };
    let opts = share_publish::SharePublishOptions {
        width: options.width,
        height: options.height,
        share_audio: options.share_audio,
        exclude_self: options.exclude_app_audio.unwrap_or(true),
    };
    let sent = session.share_send_command(ShareCommand::Start(opts));
    if sent {
        Ok(true)
    } else {
        Err(NaeError::new(
            NaeErrorCode::InvalidOptions,
            "共享命令投递失败（无会话/命令通道满）",
        )
        .into_napi())
    }
}

/// 停止共享（视频+音频+smooth 全部退订；语音会话保持）。false = 无会话/已停。
#[napi]
pub fn nae_share_stop() -> bool {
    engine::session_shared()
        .map(|s| s.share_send_command(ShareCommand::Stop))
        .unwrap_or(false)
}

/// screen-smooth 轨发布/退订（T-P3B-08 语义；motion 编码须已开）。
#[napi]
pub fn nae_share_set_smooth(enabled: bool) -> bool {
    engine::session_shared()
        .map(|s| s.share_send_command(ShareCommand::SetSmooth(enabled)))
        .unwrap_or(false)
}

/// 设置某用户增益（0–200%；返回受影响轨道数，0 = 该用户当前无轨道）。
#[napi]
pub fn nae_set_user_gain(identity: String, gain: f64) -> napi::Result<u32> {
    if !gain.is_finite() || !(0.0..=2.0).contains(&gain) {
        return Err(NaeError::new(
            NaeErrorCode::InvalidOptions,
            format!("用户增益需在 0..2（0–200%），收到 {gain}"),
        )
        .into_napi());
    }
    let Some(session) = engine::session_shared() else {
        return Ok(0);
    };
    Ok(session.mixer.set_user_gain(&identity, gain as f32) as u32)
}

/// 设置某用户静音（返回受影响轨道数，0 = 该用户当前无轨道）。
#[napi]
pub fn nae_set_user_muted(identity: String, muted: bool) -> u32 {
    let Some(session) = engine::session_shared() else {
        return 0;
    };
    session.mixer.set_user_muted(&identity, muted) as u32
}

/// 2.2.0 W3：上行静音（true = 不再发送麦克风内容；采集/下行/会话保持运行）。
///
/// 与 `nae_stop_capture` 的区别：后者会停整个引擎（含下行播放），在
/// 「Rust 独占播放」架构下会导致静音即失聪。返回 false 表示当前无会话。
#[napi]
pub fn nae_set_uplink_muted(muted: bool) -> bool {
    let Some(session) = engine::session_shared() else {
        return false;
    };
    session.counters.set_uplink_muted(muted);
    true
}

/// 设置总线增益（0–200%）。总线名非法返回 `NAE_INVALID_OPTIONS`。
///
/// T-P42-04：五总线 `voice|music|tts|ss|sfx` 各自独立增益/静音，共享音频
/// （TrackSource=`screenshare-audio`，`classify_bus` 恒判 `Bus::Ss`）走 ss 总线，
/// 与语音总线互不影响；总电平经 `naeLevels().buses[].{rmsDb,peakDb}` 观测
/// （读即重置窗口）。
#[napi]
pub fn nae_set_bus_gain(bus: String, gain: f64) -> napi::Result<bool> {
    let bus = mixer::Bus::parse_name(&bus).ok_or_else(|| {
        NaeError::new(
            NaeErrorCode::InvalidOptions,
            format!("未知总线 `{bus}`（voice|music|tts|ss|sfx）"),
        )
        .into_napi()
    })?;
    if !gain.is_finite() || !(0.0..=2.0).contains(&gain) {
        return Err(NaeError::new(
            NaeErrorCode::InvalidOptions,
            format!("总线增益需在 0..2（0–200%），收到 {gain}"),
        )
        .into_napi());
    }
    if let Some(session) = engine::session_shared() {
        session.mixer.set_bus_gain(bus, gain as f32);
        Ok(true)
    } else {
        // 未启动时不是错误（UI 允许预调）；返回 false 表示未生效。
        Ok(false)
    }
}

/// 设置总线静音。总线名非法返回 `NAE_INVALID_OPTIONS`。
#[napi]
pub fn nae_set_bus_muted(bus: String, muted: bool) -> napi::Result<bool> {
    let bus = mixer::Bus::parse_name(&bus).ok_or_else(|| {
        NaeError::new(
            NaeErrorCode::InvalidOptions,
            format!("未知总线 `{bus}`（voice|music|tts|ss|sfx）"),
        )
        .into_napi()
    })?;
    if let Some(session) = engine::session_shared() {
        session.mixer.set_bus_muted(bus, muted);
        Ok(true)
    } else {
        Ok(false)
    }
}

/// 读取并重置电平窗口（五总线 + 每用户）。
#[napi]
pub fn nae_levels() -> NaeLevels {
    let Some(session) = engine::session_shared() else {
        return NaeLevels {
            buses: mixer::Bus::ALL
                .iter()
                .map(|b| NaeBusLevel {
                    bus: b.as_str().to_string(),
                    rms: 0.0,
                    peak: 0.0,
                    rms_db: -120.0,
                    peak_db: -120.0,
                    samples: 0.0,
                })
                .collect(),
            users: Vec::new(),
            active: false,
        };
    };
    let (buses, users) = session.mixer.take_levels();
    let mut bus_out: Vec<NaeBusLevel> = buses
        .into_iter()
        .map(|(bus, v)| NaeBusLevel {
            bus: bus.as_str().to_string(),
            rms: v.rms as f64,
            peak: v.peak as f64,
            rms_db: v.rms_db() as f64,
            peak_db: v.peak_db() as f64,
            samples: v.samples as f64,
        })
        .collect();
    // 契约：固定 5 项、顺序稳定（缺项补静音），JS 侧可按索引读。
    if bus_out.len() != levels::BUS_COUNT {
        bus_out = mixer::Bus::ALL
            .iter()
            .map(|b| {
                bus_out
                    .iter()
                    .find(|l| l.bus == b.as_str())
                    .cloned()
                    .unwrap_or(NaeBusLevel {
                        bus: b.as_str().to_string(),
                        rms: 0.0,
                        peak: 0.0,
                        rms_db: -120.0,
                        peak_db: -120.0,
                        samples: 0.0,
                    })
            })
            .collect();
    }
    let users = users
        .into_iter()
        .map(|(identity, v)| NaeUserLevel {
            identity,
            rms: v.rms as f64,
            peak: v.peak as f64,
            rms_db: v.rms_db() as f64,
            peak_db: v.peak_db() as f64,
            samples: v.samples as f64,
        })
        .collect();
    NaeLevels {
        buses: bus_out,
        users,
        active: true,
    }
}

/// 一次参考源尝试（M4 S1：env 请求 → 实际落点；S3 状态机全量维护）。
#[napi(object)]
pub struct NaeAecRefAttempt {
    /// env 最初请求的源（canonical）；与 `source` 不同表示发生了降级（如 process→off）。
    pub requested: String,
    /// 尝试的源（canonical：`render|process-loopback|device-loopback|off`）。
    pub source: String,
    /// 是否成功。
    pub ok: bool,
    /// 失败原因（成功为 `""`）。
    pub reason: String,
    /// 本次尝试耗时（毫秒；env 解析/骨架路径为 0）。
    pub elapsed_ms: u32,
}

#[napi(object)]
pub struct NaeAecRefStatus {
    /// 实际参考来源（canonical：`render|process-loopback|device-loopback|off`）。
    pub source: String,
    /// env 最初请求的源（additive；M7-4）。与 `source` 不同表示被降级/未启用。
    pub requested: String,
    /// 不可用原因；`""` = 健康。
    pub reason: String,
    /// 回环设备名；未打开/未知时为 `""`（字段始终存在，避免 JSON 里被省略后调用方误判）。
    pub loopback_device: String,
    /// 端点回环的设备类型（`speaker|headset|bt`）；进程树回环为 `""`。
    pub device_type: String,
    /// 参考是否健康可用（帧率/RMS 判据在 M2-2 接线）。
    pub render_mix_ok: bool,
    /// 进程树采到能量但本进程未播放（阴性格，M2-2 判定）。
    pub foreign_audio: bool,
    /// 实际源弱于 env 请求（落 off，或本身是降级级 device-loopback）。
    pub degraded: bool,
    /// 本次会话尝试过的源/结果/耗时（S3 状态机诊断；最多保留 16 条）。
    pub attempts: Vec<NaeAecRefAttempt>,
}

/// F1/task-19：H1 诊断（四时间戳原始量 / 采集滞留判定 / 实际下发值 / 漂移残差 / 模式）。
#[napi(object)]
pub struct NaeH1Diag {
    /// `(t_render − t_analyze)`（ms，通常为负）。
    pub lag_ms: f64,
    /// `(t_process − t_capture)`：采集排队（ms）。
    pub queue_ms: f64,
    /// 公式原始值（ms，可负）。
    pub raw_delay_ms: f64,
    /// 本帧实际下发的 stream delay（ms，0–500）。
    pub delay_ms: f64,
    /// 旧口径值（ms）；`None` = 本轮未产生旧口径值（区别于 `Some(0)`）。
    pub legacy_delay_ms: Option<f64>,
    /// 采集滞留 `callback − capture`（ms，可为 0 = 可信零滞留）。
    pub cap_lead_ms: f64,
    /// task-26 M3：采集滞留分类（`missing|negative|zero|positive|too-large|nonMonotonic`）。
    pub capture_lead_class: String,
    /// 采集时间戳是否可信（F3）。
    pub capture_trusted: bool,
    /// 四时间戳是否可用于公式（F1）。
    pub timestamps_trusted: bool,
    /// 参考帧首样本 WASAPI QPC（100ns；0 = 无）。
    pub qpc100ns: f64,
    /// 漂移残差 ΔInstant − ΔQPC 的 p50（ms；正常≈0）。
    pub drift_residual_p50_ms: f64,
    /// 漂移残差 p95（ms）。
    pub drift_residual_p95_ms: f64,
    /// 漂移残差累计样本数。
    pub drift_residual_samples: u32,
    /// 漂移残差窗口样本数（≤256）。
    pub drift_residual_window: u32,
    /// `auto|formula|timebase`。
    pub mode: String,
}

/// 处理链快照（M2-2：sonora APM 的旁路/档位/帧计数/错误）。
///
/// 只读快照，**不改 `NaeStats` 既有字段语义**；与 `nae_aec_ref_status()` 同思路，
/// 新增能力单独开导出，避免 M2-7 刚冻结的主结构继续漂移。
#[napi(object)]
pub struct NaeApmStats {
    /// 是否整链旁路（`RRT_NAE_BYPASS_APM=1`）。旁路时输出与输入字节级相同。
    pub bypass: bool,
    /// 降噪档位：`off|low|moderate|high|veryhigh`（未注册配置时为空串）。
    pub ns_level: String,
    /// AGC2 模式：`adaptive|off`（未注册配置时为空串）。
    pub agc_mode: String,
    /// M3 H1：最近一次下发给 AEC3 的 stream delay（毫秒；未接线/未启用为 0）。
    pub stream_delay_ms: f64,
    /// F1：stream delay 数值来源（`none|formula|clamped0|timebase|untrusted`）。
    pub stream_delay_source: String,
    /// F1：非健康原因（健康为 `""`）：`formula-clamped0|formula-clamped500|timestamps-untrusted|mode-timebase`。
    pub stream_delay_reason: String,
    /// F1：H1 诊断；未采集/未下发时为 `undefined`。
    pub h1_diag: Option<NaeH1Diag>,
    /// 已处理整帧数（480 样本/帧）。
    pub frames_processed: f64,
    /// 处理失败帧数（失败帧退回原始样本，不静默吞音频）。
    pub process_errors: f64,
    /// 输入被丢弃的样本数（正常为 0）。
    pub dropped_samples: f64,
    /// 当前累加器中未成帧的样本数。
    pub pending_samples: f64,
    /// 最近一次处理错误文本。
    pub last_error: Option<String>,
    /// env 非法值被回落时的说明（不静默）。
    pub notes: Vec<String>,

    /// M3：参考帧累计数（`aec_timebase::TimebaseStats`；未启用 R2 参考时为 0）。
    pub ref_frames: f64,
    /// M3：参考帧缺失累计数（含启动预热期）。
    pub ref_gap_frames: f64,
    /// M3：预热完成后的参考帧缺失累计数（迟到/欠载；evt.json 每 100 ms 同源）。
    pub ref_late_frames: f64,
    /// M3：当前目标滞后（ms）。
    pub ref_delay_ms: f64,
    /// M3：长期均值口径漂移（ms）。
    pub ref_drift_ms: f64,
    /// M3：参考重同步次数（stale-reference 恢复）。
    pub ref_resyncs: f64,
}

/// 读取 APM 处理链统计（只读；不启动/停止任何线程）。
#[napi]
pub fn nae_apm_stats() -> NaeApmStats {
    let s = apm::apm_stats();
    // M3：参考时基统计由采集回调每帧发布；未启用 R2 参考时 latest_stats() 为 None。
    let tb = aec_timebase::latest_stats().unwrap_or_default();
    NaeApmStats {
        bypass: s.bypass,
        ns_level: s.ns_level,
        agc_mode: s.agc_mode,
        stream_delay_ms: s.stream_delay_ms as f64,
        stream_delay_source: s.stream_delay_source.clone(),
        stream_delay_reason: s.stream_delay_reason.clone(),
        h1_diag: s.h1_diag.as_ref().map(|d| NaeH1Diag {
            lag_ms: d.lag_ms,
            queue_ms: d.queue_ms,
            raw_delay_ms: d.raw_delay_ms,
            delay_ms: d.delay_ms,
            legacy_delay_ms: d.legacy_delay_ms,
            cap_lead_ms: d.cap_lead_ms,
            capture_lead_class: d.capture_lead_class.clone(),
            capture_trusted: d.capture_trusted,
            timestamps_trusted: d.timestamps_trusted,
            qpc100ns: d.qpc_100ns,
            drift_residual_p50_ms: d.drift_residual_p50_ms,
            drift_residual_p95_ms: d.drift_residual_p95_ms,
            drift_residual_samples: d.drift_residual_samples,
            drift_residual_window: d.drift_residual_window,
            mode: d.mode.clone(),
        }),
        frames_processed: s.frames_processed as f64,
        process_errors: s.process_errors as f64,
        dropped_samples: s.dropped_samples as f64,
        pending_samples: s.pending_samples as f64,
        last_error: s.last_error,
        notes: s.notes,
        ref_frames: tb.ref_frames as f64,
        ref_gap_frames: tb.gap_frames as f64,
        ref_late_frames: tb.late_frames as f64,
        ref_delay_ms: tb.delay_ms as f64,
        ref_drift_ms: tb.drift_ms as f64,
        ref_resyncs: tb.resyncs as f64,
    }
}

/// 读取 AEC 参考状态（只读快照，不启动采集线程、不改接线）。
///
/// T-P42-04（D2-A 裁决契约，capture.rs 决策块同源）：**loopback 采集**且无显式
/// `aecRef`（napi 入参 / `RRT_NAE_AEC_REF` env 皆无）时 requested 恒解析为
/// `off`——render 参考=mic 信号本体（loopback 采的正是本端渲染混音），完美
/// 自对消上行静音。`off` 为**显式选择不构成降级**（`degraded=false`，与
/// `AecRefSnapshot::off` 构造一致；仅「请求级落空」走 `degraded_off` 才为 true）。
/// 显式指定恒被尊重：loopback 会话传 `aecRef='render'` 时 source 保持 `render`。
/// 真机三形态实证见 `原生音频处理.md` T-P42-04 小节。
#[napi]
pub fn nae_aec_ref_status() -> NaeAecRefStatus {
    let snap = match aec_ref::snapshot() {
        Some(s) => s,
        None => {
            let env_value = std::env::var(aec_ref::AEC_REF_ENV).ok();
            aec_ref::refresh_skeleton(env_value.as_deref())
        }
    };
    NaeAecRefStatus {
        source: snap.source.as_str().to_string(),
        requested: aec_ref::requested().as_str().to_string(),
        reason: snap.reason,
        loopback_device: snap.loopback_device.unwrap_or_default(),
        device_type: snap.device_type.unwrap_or_default(),
        render_mix_ok: snap.render_mix_ok,
        foreign_audio: snap.foreign_audio,
        degraded: snap.degraded,
        attempts: aec_ref::attempts()
            .into_iter()
            .map(|a| NaeAecRefAttempt {
                requested: a.requested.as_str().to_string(),
                source: a.source.as_str().to_string(),
                ok: a.ok,
                reason: a.reason,
                elapsed_ms: a.elapsed_ms.min(u32::MAX as u64) as u32,
            })
            .collect(),
    }
}

/// T-AUD-01：运行中热切换 AEC 参考源的结果。
#[napi(object)]
pub struct NaeSetAecRefResult {
    /// 是否已应用到当前采集链（no-op/未启动为 false）。
    pub applied: bool,
    /// 实际生效的参考源（canonical）；未启动时为 `""`。
    pub source: String,
    /// 未生效原因：`not-running`（引擎未启动）；no-op 时为 `""`。
    pub reason: String,
    /// 切换前的实际源（canonical）；未启动时为 `""`。
    pub previous: String,
    /// 是否因跨 AEC on/off 边界重建了 APM 链。
    pub rebuild_apm: bool,
}

/// T-AUD-01：运行中热切换 AEC 参考源（`render|process-loopback|device|off` 及
/// 既有别名）。与 env 重启切换不同：不改会话参数、不断 LiveKit 连接、
/// 跨 AEC on/off 边界时就地重建 APM 链。
///
/// - 非法值 → `NAE_INVALID_OPTIONS`（与 env 路径的 `invalid-env` 同口径）；
/// - 引擎未启动 / capture-only → `{applied: false, reason: "not-running"}`；
/// - 与当前源相同 → no-op（`applied: false`，视为成功——幂等）；
/// - 每次成功切换等同一次显式参考请求：回写 requested/snapshot/attempts，
///   不受「只降不升」约束。
#[napi]
pub fn nae_set_aec_ref(ref_: String) -> napi::Result<NaeSetAecRefResult> {
    // 先解析：非法值在这里拦下，不触碰运行状态。
    let parsed = aec_ref::parse_aec_ref_env(Some(ref_.trim()));
    if parsed.reason == aec_ref::REASON_INVALID_ENV {
        return Err(NaeError::new(
            NaeErrorCode::InvalidOptions,
            format!(
                "未知 AEC 参考源 `{ref_}`（可选: render|process-loopback|device|off|auto）"
            ),
        )
        .into_napi());
    }
    let target = parsed.requested;
    match engine::set_aec_ref(target.as_str()) {
        None => Ok(NaeSetAecRefResult {
            applied: false,
            source: String::new(),
            reason: "not-running".to_string(),
            previous: String::new(),
            rebuild_apm: false,
        }),
        Some(Err(e)) => Err(e.into_napi()),
        Some(Ok(plan)) => Ok(NaeSetAecRefResult {
            applied: !plan.already_active,
            source: plan.target.as_str().to_string(),
            reason: String::new(),
            // 切换前的**实际**生效源（看门狗降级后 requested 可能仍是 render，
            // 用 plan.current 才如实）。
            previous: plan.current.as_str().to_string(),
            rebuild_apm: plan.rebuild_apm,
        }),
    }
}

// ---------------------------------------------------------------------------
// P4-1 T-P41-02：解码帧共享内存环形缓冲（napi 面，设计增量 §A）
// ---------------------------------------------------------------------------

/// 视频环形缓冲信息（`nae_video_shared_memory()` 返回体）。
#[napi(object)]
pub struct NaeVideoSharedMemory {
    /// Windows 共享内存映射名 `rrt-nae-video-<pid>`。
    pub name: String,
    /// 槽数（恒 4）。
    pub slots: u32,
    /// 布局版本 `v1:4slot:hdr32`（TS 侧按此解析）。
    pub layout: String,
}

/// 视频环形缓冲布局常量（供 TS 侧在拿不到 napi 实例时静态引用）。
#[napi]
pub fn nae_video_ring_layout() -> String {
    video::NAE_VIDEO_RING_LAYOUT.to_string()
}

/// 当前会话的视频共享内存信息。
///
/// - 引擎未启动 / capture-only / off 态 / 环创建失败 → `null`；
/// - shadow/on 态且会话已连上 → `{name, slots, layout}`。
#[napi]
pub fn nae_video_shared_memory() -> Option<NaeVideoSharedMemory> {
    let session = engine::session_shared()?;
    session.video_ring_info().map(|info| NaeVideoSharedMemory {
        name: info.name,
        slots: info.slots,
        layout: info.layout,
    })
}

/// T-P41-03：读环帧（main 进程 IPC 泵消费 → MessagePort transferable 推 renderer）。
///
/// - 未建环（capture-only/off/创建失败）→ `null`；
/// - 环空（尚无帧）→ `pending: false` 空对象（泵据此保持节流）；
/// - 慢读被覆盖 → `pending: false`（下轮重试，非缺陷）；
/// - 读到完整帧 → `{pending: true, seq, width, height, timestampUs, planes: Buffer}`。
///
/// planes 是紧凑 I420（Y w×h + U cw×ch + V cw×ch）；napi `Buffer::from(Vec)`
/// 接管 Vec 所有权，无二次拷贝。
#[napi(object)]
pub struct NaeVideoFrameOut {
    /// true=planes 有效；false=本轮无帧（环空/被覆盖）。
    pub pending: bool,
    pub seq: f64,
    pub width: u32,
    pub height: u32,
    pub timestamp_us: f64,
    pub planes: Option<Buffer>,
}

#[napi]
pub fn nae_video_read_latest() -> Option<NaeVideoFrameOut> {
    let session = engine::session_shared()?;
    let reader = session.video_ring_reader()?;
    let out = match reader.read_latest() {
        Ok(f) => f,
        Err(video::ReadLatestError::Empty)
        | Err(video::ReadLatestError::Overwritten)
        | Err(video::ReadLatestError::BadSlot) => {
            return Some(NaeVideoFrameOut {
                pending: false,
                seq: 0.0,
                width: 0,
                height: 0,
                timestamp_us: 0.0,
                planes: None,
            });
        }
    };
    Some(NaeVideoFrameOut {
        pending: true,
        seq: out.seq as f64,
        width: out.width,
        height: out.height,
        timestamp_us: out.timestamp_us as f64,
        planes: Some(Buffer::from(out.planes)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_code_maps_to_stable_string_and_message() {
        let e = NaeError::new(NaeErrorCode::NoDevice, "系统无默认输入设备");
        assert_eq!(e.code.as_str(), "NAE_NO_DEVICE");
        assert_eq!(e.message(), "[NAE_NO_DEVICE] 系统无默认输入设备");
        assert_eq!(e.to_string(), e.message());
        // 九个错误码互不重复（TS 侧按字符串分派）
        let all = [
            NaeErrorCode::NotSupported,
            NaeErrorCode::NoDevice,
            NaeErrorCode::DeviceBusy,
            NaeErrorCode::AlreadyRunning,
            NaeErrorCode::LegacyActive,
            NaeErrorCode::ConnectFailed,
            NaeErrorCode::TokenExpired,
            NaeErrorCode::InvalidOptions,
            NaeErrorCode::RenderFailed,
        ];
        let mut names: Vec<&str> = all.iter().map(|c| c.as_str()).collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), 9);
    }

    #[test]
    fn apm_stats_bypass_is_explainable() {
        apm::reset_counters();
        apm::register_config(
            apm::ApmConfig {
                bypass: true,
                ..Default::default()
            },
            vec![],
        );
        let st = nae_apm_stats();
        assert!(st.bypass, "旁路配置必须如实上报 bypass=true");
        assert_eq!(st.ns_level, "moderate");
        assert_eq!(st.agc_mode, "off");
        assert_eq!(st.frames_processed, 0.0);
        assert_eq!(st.process_errors, 0.0);
    }

    #[test]
    fn aec_ref_status_obeys_explainable_rule() {
        let st = nae_aec_ref_status();
        assert!(
            ["render", "process-loopback", "device-loopback", "off"]
                .contains(&st.source.as_str()),
            "unexpected source {}",
            st.source
        );
        if !st.render_mix_ok {
            assert!(!st.reason.is_empty(), "renderMixOk=false 时 reason 必须非空");
        }
    }
}
