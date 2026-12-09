//! NAE 语音会话编排（2.2.0 P1，设计文档 §4.1 / §5.1 / §7.2）。
//!
//! 单一入口：连接（含重试/退避）、上行发布、下行订阅、渲染设备、停止清理。
//! 取代 M1 的「publish 线程只发不收」模型，但保留 [`super::publish`] 的纯逻辑
//! （节奏规划器 / 校验 / f32→i16），会话层只负责生命周期与事件。
//!
//! 状态机（§7.2，无 fallback）：
//! ```text
//! Idle → Connecting → Active → Reconnecting → Active
//!                        └──失败→ Failed（≤3 次重试，指数退避）
//! Active → Stopping → Idle
//! ```
//!
//! 线程模型（§5.2）：一个 current-thread tokio runtime 承载 Room 事件、每轨
//! `NativeAudioStream` 轮询与上行 pump；cpal 输出回调独立线程，只经 mixer 的
//! `try_lock` 取混音结果。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use livekit::options::{AudioEncoding, TrackPublishOptions};
use livekit::prelude::*;
use livekit::webrtc::video_stream::native::NativeVideoStream as VideoStreamForMap;
use livekit::webrtc::audio_frame::AudioFrame;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use livekit::webrtc::audio_source::{AudioSourceOptions, RtcAudioSource};
use livekit::webrtc::audio_stream::native::{
    NativeAudioStream, NativeAudioStreamOptions,
};
use livekit::{Room, RoomOptions};
use tokio_stream::{StreamExt, StreamMap};

use super::aec_ref;
use super::aec_ref_render;
use super::downlink::{classify_bus, DownlinkShared, DownlinkStatsSnapshot, VideoDownlinkMode};
use super::mixer::{Mixer, TrackFeed, TrackId, TrackInfo};
use super::publish::{
    f32_frame_to_i16, validate_publish_options, PublishOptions, PublishPlanner,
};
use super::render::{self, RenderHandle, RenderStatsSnapshot};
use super::ring::{PcmRing, NAE_FRAME_SAMPLES, NAE_SAMPLE_RATE};
use super::share_publish::{ShareCommand, ShareState};
use super::stats::NaeCounters;
use super::{NaeError, NaeErrorCode};

/// 连接重试上限（§7.2：≤3 次，指数退避）。
pub const MAX_CONNECT_RETRIES: u32 = 3;
/// 单个 10 ms tick 最多发送的帧数。
///
/// 固定 1 帧/tick：采集与发布同处 48 kHz 域，长期时钟偏差由 40 ms 采集 ring
/// 吸收（满则丢最旧、空则补静音）；追帧会把 ring 瞬间抽干，导致周期性欠载。
const PUMP_FRAMES_PER_TICK: usize = 1;

/// 会话阶段（§7.2；无 `fallback`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionPhase {
    Idle,
    Connecting,
    Active,
    Reconnecting,
    Failed,
    Stopping,
}

impl SessionPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            SessionPhase::Idle => "idle",
            SessionPhase::Connecting => "connecting",
            SessionPhase::Active => "active",
            SessionPhase::Reconnecting => "reconnecting",
            SessionPhase::Failed => "failed",
            SessionPhase::Stopping => "stopping",
        }
    }

    fn as_u8(self) -> u8 {
        match self {
            SessionPhase::Idle => 0,
            SessionPhase::Connecting => 1,
            SessionPhase::Active => 2,
            SessionPhase::Reconnecting => 3,
            SessionPhase::Failed => 4,
            SessionPhase::Stopping => 5,
        }
    }

    fn from_u8(v: u8) -> SessionPhase {
        match v {
            1 => SessionPhase::Connecting,
            2 => SessionPhase::Active,
            3 => SessionPhase::Reconnecting,
            4 => SessionPhase::Failed,
            5 => SessionPhase::Stopping,
            _ => SessionPhase::Idle,
        }
    }
}

/// 纯逻辑会话状态机（可单测；时间由调用方驱动）。
#[derive(Debug, Clone)]
pub struct SessionMachine {
    phase: SessionPhase,
    attempts: u32,
    max_retries: u32,
}

impl SessionMachine {
    pub fn new(max_retries: u32) -> Self {
        Self {
            phase: SessionPhase::Idle,
            attempts: 0,
            max_retries,
        }
    }

    pub fn phase(&self) -> SessionPhase {
        self.phase
    }

    pub fn attempts(&self) -> u32 {
        self.attempts
    }

    pub fn on_connect_start(&mut self) {
        self.phase = SessionPhase::Connecting;
    }

    pub fn on_connected(&mut self) {
        self.phase = SessionPhase::Active;
        self.attempts = 0;
    }

    /// 连接失败：返回下一次重试延迟（ms）；`None` = 重试耗尽，进入 Failed。
    pub fn on_connect_failed(&mut self) -> Option<u64> {
        self.attempts = self.attempts.saturating_add(1);
        if self.attempts > self.max_retries {
            self.phase = SessionPhase::Failed;
            None
        } else {
            self.phase = SessionPhase::Connecting;
            // 500 ms → 1 s → 2 s（上限 4 s）。
            let delay = 500u64.saturating_mul(1u64 << (self.attempts - 1).min(3));
            Some(delay.min(4_000))
        }
    }

    pub fn on_reconnecting(&mut self) {
        if self.phase == SessionPhase::Active {
            self.phase = SessionPhase::Reconnecting;
        }
    }

    pub fn on_reconnected(&mut self) {
        if self.phase == SessionPhase::Reconnecting || self.phase == SessionPhase::Active {
            self.phase = SessionPhase::Active;
        }
    }

    pub fn on_stopping(&mut self) {
        self.phase = SessionPhase::Stopping;
    }

    pub fn on_stopped(&mut self) {
        self.phase = SessionPhase::Idle;
    }

    pub fn on_failed(&mut self) {
        self.phase = SessionPhase::Failed;
    }
}

/// 一次会话的共享状态（engine 持有；napi 统计与调参入口经此访问）。
pub struct SessionShared {
    pub counters: Arc<NaeCounters>,
    pub mixer: Arc<Mixer>,
    pub downlink: Arc<DownlinkShared>,
    /// P4-1 T-P41-01：视频订阅计数（additive；off 态全 0）。
    pub video: Arc<super::video::VideoShared>,
    /// P4-1 T-P41-02：共享内存环形缓冲信息（连接成功且 video_downlink 时填充；
    /// napi `nae_video_shared_memory()` 读此，None=未创建）。
    video_ring: Mutex<Option<super::video::RingInfo>>,
    /// P4-1 T-P41-03：同进程读侧句柄（与 video_ring 同生命周期：建环填、撤环清）。
    /// 生命周期安全：reader 只持写者映射内指针，会话收尾先撤环（Drop 释放映射）
    /// 再清本字段——napi 泵经本字段克隆 reader 的窗口内映射必存活。
    video_ring_reader: Mutex<Option<super::video::VideoRingReader>>,
    video_downlink: AtomicBool,
    /// T-P42-01：视频下行三态（决策函数入参；bool 归并后写入）。
    video_mode: Mutex<VideoDownlinkMode>,
    /// T-P42-01：音频下行总开关（downlink=false 时音频也不订）。
    audio_downlink: AtomicBool,
    /// T-P42-02：会话内屏幕共享发布（命令通道 + 统计；None=该会话未挂共享能力，
    /// capture-only/引擎构造时占位——命令入口返回 false）。
    share: Mutex<Option<Arc<ShareState>>>,
    /// T-P42-05：E2EE 状态面（E2eeStateChanged 落点；明文会话恒 enabled=false）。
    pub e2ee: Arc<super::e2ee::E2eeShared>,
    phase_bits: AtomicU8,
    reconnect_attempts: AtomicU32,
    last_disconnect_reason: Mutex<Option<String>>,
}

impl SessionShared {
    fn new(counters: Arc<NaeCounters>, mixer: Arc<Mixer>) -> Self {
        let downlink = DownlinkShared::new(Arc::clone(&mixer));
        Self {
            counters,
            mixer,
            downlink,
            video: Arc::new(super::video::VideoShared::new()),
            e2ee: Arc::new(super::e2ee::E2eeShared::new()),
            video_ring: Mutex::new(None),
            video_ring_reader: Mutex::new(None),
            video_downlink: AtomicBool::new(false),
            video_mode: Mutex::new(VideoDownlinkMode::Off),
            audio_downlink: AtomicBool::new(true),
            share: Mutex::new(None),
            phase_bits: AtomicU8::new(SessionPhase::Idle.as_u8()),
            reconnect_attempts: AtomicU32::new(0),
            last_disconnect_reason: Mutex::new(None),
        }
    }

    /// T-P42-02：会话线程建连成功后登记共享状态（命令入口由此可用）。
    fn set_share_state(&self, share: Arc<ShareState>) {
        *self.share.lock().unwrap_or_else(|e| e.into_inner()) = Some(share);
    }

    /// T-P42-02：会话收尾撤登记（stop 后命令入口失效，napi 返回 false）。
    fn clear_share_state(&self) {
        *self.share.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    /// T-P42-02：共享统计快照（未挂共享能力/未启动会话 → None）。
    pub fn share_stats(&self) -> Option<super::share_publish::ShareStats> {
        self.share
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|s| s.stats())
    }

    /// P4-1 T-P41-02：会话线程建环成功后登记（napi 读）。
    fn set_video_ring_info(&self, info: super::video::RingInfo, reader: super::video::VideoRingReader) {
        *self
            .video_ring
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(info);
        *self
            .video_ring_reader
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(reader);
    }

    /// P4-1：会话启动时写入（连接前；会话生命周期内只写一次）。
    pub fn set_video_downlink(&self, v: bool) {
        self.video_downlink.store(v, Ordering::Relaxed);
    }

    pub fn video_downlink(&self) -> bool {
        self.video_downlink.load(Ordering::Relaxed)
    }

    /// T-P42-01：TrackPublished 决策入参（三态）。
    pub fn video_mode(&self) -> VideoDownlinkMode {
        *self
            .video_mode
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    /// T-P42-01：音频下行总开关。
    pub fn audio_downlink(&self) -> bool {
        self.audio_downlink.load(Ordering::Relaxed)
    }

    pub fn phase(&self) -> SessionPhase {
        SessionPhase::from_u8(self.phase_bits.load(Ordering::Relaxed))
    }

    pub fn reconnect_attempts(&self) -> u32 {
        self.reconnect_attempts.load(Ordering::Relaxed)
    }

    pub fn last_disconnect_reason(&self) -> Option<String> {
        self.last_disconnect_reason
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn publish_phase(&self, machine: &SessionMachine) {
        self.phase_bits.store(machine.phase().as_u8(), Ordering::Relaxed);
        self.reconnect_attempts
            .store(machine.attempts(), Ordering::Relaxed);
    }

    fn set_disconnect_reason(&self, reason: impl Into<String>) {
        *self
            .last_disconnect_reason
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(reason.into());
    }

    /// T-P42-02：共享命令入口（napi 面经 engine::session_shared 调此）。
    /// true = 已入队（会话线程在下一个 tick 消费）；false = 无会话/共享能力未挂。
    /// 命令处理与信令执行都在会话线程/其 runtime 上，本入口只投递、不阻塞。
    pub fn share_send_command(&self, cmd: ShareCommand) -> bool {
        let guard = self.share.lock().unwrap_or_else(|e| e.into_inner());
        match guard.as_ref() {
            Some(s) => s.tx.try_send(cmd).is_ok(),
            None => false,
        }
    }

    /// 统计快照（napi 1 Hz）。
    pub fn stats(&self) -> SessionStatsSnapshot {
        SessionStatsSnapshot {
            phase: self.phase().as_str().to_string(),
            reconnect_attempts: self.reconnect_attempts(),
            disconnect_reason: self.last_disconnect_reason(),
            downlink: self.downlink.stats(),
            render: render::stats(),
            ref_render: aec_ref_render::stats(),
            video: super::video::VideoStatsSnapshot::from(&*self.video),
            e2ee: super::e2ee::E2eeStatsSnapshot::from(&*self.e2ee),
        }
    }

    /// P4-1 T-P41-02：共享内存环信息（None=未创建：off 态/capture-only/创建失败）。
    pub fn video_ring_info(&self) -> Option<super::video::RingInfo> {
        self.video_ring
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// P4-1 T-P41-02：会话收尾撤登记（napi 读回 None）。
    fn clear_video_ring_info(&self) {
        self.video_ring
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        // T-P41-03：读侧句柄同步撤（先撤 reader 再 Drop 映射由调用方保证顺序）。
        self.video_ring_reader
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
    }

    /// P4-1 T-P41-03：napi 泵读环入口（None=未建环/capture-only/off）。
    pub fn video_ring_reader(&self) -> Option<super::video::VideoRingReader> {
        self.video_ring_reader
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

/// 会话统计快照。
#[derive(Debug, Clone, Default)]
pub struct SessionStatsSnapshot {
    pub phase: String,
    pub reconnect_attempts: u32,
    pub disconnect_reason: Option<String>,
    pub downlink: DownlinkStatsSnapshot,
    pub render: RenderStatsSnapshot,
    pub ref_render: aec_ref_render::RenderRefStats,
    /// P4-1 T-P41-01：视频订阅面（additive）。
    pub video: super::video::VideoStatsSnapshot,
    /// T-P42-05：E2EE 状态面（明文会话 enabled=false）。
    pub e2ee: super::e2ee::E2eeStatsSnapshot,
}

/// 会话启动参数。
#[derive(Clone)]
pub struct SessionOptions {
    pub url: String,
    pub token: String,
    pub publish: PublishOptions,
    pub render_device_id: Option<String>,
    /// 是否启用下行（连接模式下默认 true；capture-only 不创建会话）。
    pub downlink: bool,
    /// P4-1 T-P41-01：是否订阅远端视频（默认 false=2.2.x 立即退订语义）。
    /// T-P42-01：收口归并进 [`Self::video_downlink_mode`]——bool true→On、
    /// false→Off；显式 Shadow 由调用方直接填 mode（bool 字段保留兼容旧构造方）。
    pub video_downlink: bool,
    /// T-P42-01：视频下行三态（Off/Shadow/On）。默认从 [`Self::video_downlink`]
    /// 归并（见 [`SessionOptions::effective_video_mode`]）。
    pub video_downlink_mode: Option<VideoDownlinkMode>,
    /// T-P42-05（DES-20261124-01）：E2EE 密钥（hex 字符串 UTF8 字节，64 字符=256bit）。
    /// Some(非空) → RoomOptions.encryption = Gcm + KeyProvider::with_shared_key；
    /// None/空串 → 明文（与 2.2.x 行为逐位一致）。与 livekit-client
    /// `ExternalE2EEKeyProvider.setKey(hexString)` 字符串路径同语义。
    pub e2ee_key: Option<String>,
}

impl SessionOptions {
    /// 三态收口：显式 mode 优先，否则按 bool 归并（true→On/false→Off）。
    pub fn effective_video_mode(&self) -> VideoDownlinkMode {
        self.video_downlink_mode
            .unwrap_or_else(|| VideoDownlinkMode::from_bool(self.video_downlink))
    }
}

impl SessionOptions {
    pub fn validate(&self) -> Result<(), NaeError> {
        if self.url.trim().is_empty() {
            return Err(NaeError::new(
                NaeErrorCode::InvalidOptions,
                "会话模式需要非空 url",
            ));
        }
        if self.token.trim().is_empty() {
            return Err(NaeError::new(
                NaeErrorCode::InvalidOptions,
                "会话模式需要非空 token",
            ));
        }
        // T-P42-05：E2EE 密钥形态校验——Some 时必须为 64 字符 hex（256bit hex 字符串）。
        if let Some(key) = &self.e2ee_key {
            let k = key.trim();
            if k.len() != 64 || !k.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err(NaeError::new(
                    NaeErrorCode::InvalidOptions,
                    "e2ee_key 必须是 64 字符 hex（256bit）",
                ));
            }
        }
        validate_publish_options(&self.publish)
    }
}

/// 会话句柄（engine 持有；`stop` 会置停止位并 join 线程）。
pub struct SessionHandle {
    pub shared: Arc<SessionShared>,
    stop: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl SessionHandle {
    pub fn stop(mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }
}

/// 启动会话线程；线程内自建 current-thread tokio runtime。
pub fn spawn_session(
    ring: Arc<PcmRing>,
    stop: Arc<AtomicBool>,
    counters: Arc<NaeCounters>,
    opts: SessionOptions,
) -> Result<SessionHandle, NaeError> {
    opts.validate()?;
    let mixer = Arc::new(Mixer::new());
    let shared = Arc::new(SessionShared::new(Arc::clone(&counters), mixer));
    let shared_thread = Arc::clone(&shared);
    let stop_thread = Arc::clone(&stop);
    let join = std::thread::Builder::new()
        .name("nae-session".to_string())
        .spawn(move || {
            let rt = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(e) => {
                    counters.set_last_error(format!("NAE_CONNECT_FAILED: 建 runtime 失败: {e}"));
                    counters.bump_publish_error();
                    counters.set_running(false);
                    return;
                }
            };
            rt.block_on(run_session(shared_thread, ring, stop_thread, opts));
        })
        .map_err(|e| {
            NaeError::new(
                NaeErrorCode::ConnectFailed,
                format!("启动会话线程失败: {e}"),
            )
        })?;
    Ok(SessionHandle {
        shared,
        stop,
        join: Some(join),
    })
}

/// 会话 Room 选项：SDK 内建重试归零（重试统一由 [`SessionMachine`] 管理），
/// 单次连接 5 s 超时（网络调用必须有界）。`RoomOptions` 是 `non_exhaustive`，
/// 只能 `default()` 后改字段。
///
/// T-P42-01：`auto_subscribe` 恒 false——订阅全部显式化，`TrackPublished` 时按
/// [`super::downlink::handle_track_published`] 决策（音/视频/未知 × 三态），
/// 取代「auto 全订 + 视频在 TrackSubscribed 后再退订」的两跳行为。downlink=false
/// 时音频决策分支不执行订阅（保留参数位以显式表达「关下行」语义）。
#[allow(clippy::field_reassign_with_default)]
fn session_room_options(_downlink: bool) -> RoomOptions {
    let mut opts = RoomOptions::default();
    opts.join_retries = 0;
    opts.connect_timeout = Duration::from_secs(5);
    opts.auto_subscribe = false;
    opts
}

/// T-P42-05：装配 E2EE——密钥非空时在既有 [`session_room_options`] 之上追加
/// `encryption = Some(E2eeOptions { encryption_type: Gcm, key_provider })`。
/// livekit 0.8.2 房间级全轨加密：publish_track 按 room encryption_type 自动挂
/// FrameCryptor（e2ee/manager.rs on_local_track_published），上行代码零改动。
/// 明文（None/空串）逐位保持 2.2.x 行为。
fn session_room_options_full(base: RoomOptions, e2ee_key: Option<&str>) -> RoomOptions {
    let key = match e2ee_key {
        Some(k) if !k.trim().is_empty() => k,
        _ => return base,
    };
    use livekit::e2ee::key_provider::{KeyProvider, KeyProviderOptions};
    let key_provider = KeyProvider::with_shared_key(KeyProviderOptions::default(), key.as_bytes().to_vec());
    let mut opts = base;
    opts.encryption = Some(livekit::e2ee::E2eeOptions {
        encryption_type: livekit::e2ee::EncryptionType::Gcm,
        key_provider,
    });
    opts
}

/// T-P42-03：对全部远端既有 publication 重跑订阅决策。
///
/// auto_subscribe=false 后 SDK 不代管订阅，而 LiveKit 对**新 join 者不重放房间内
/// 既有轨的 `TrackPublished`**（该事件只通知会话期内新发布的轨）——后进会话必须
/// 在连接成功后遍历 `remote_participants` 显式补订，否则听不到先到者（台架实证：
/// B 后进会话 downlinkTracks=0 恒零，重启会话复现）。`Reconnected` 分支复用本函数
/// （T-P42-01 的重订阅遍历即同一段逻辑，抽出防漂移）。
fn resubscribe_all(room: &Room, shared: &SessionShared) {
    for (_id, p) in room.remote_participants() {
        for pub_ in p.track_publications().values() {
            let name = pub_.name();
            let source = track_source_str(pub_.source());
            let kind = match pub_.kind() {
                TrackKind::Audio => "audio",
                TrackKind::Video => "video",
            };
            let (subscribe, _reason) = super::downlink::handle_track_published(
                &p.identity().0,
                &name,
                source,
                kind,
                shared.video_mode(),
            );
            let subscribe = subscribe && (kind != "audio" || shared.audio_downlink());
            if subscribe {
                pub_.set_subscribed(true);
            } else if pub_.is_subscribed() {
                pub_.set_subscribed(false);
            }
        }
    }
}

async fn run_session(
    shared: Arc<SessionShared>,
    ring: Arc<PcmRing>,
    stop: Arc<AtomicBool>,
    opts: SessionOptions,
) {
    let counters = Arc::clone(&shared.counters);
    // P4-1：video_downlink 经 shared 传给事件分支（SessionShared 无此字段时事件
    // 分支拿不到 opts；Arc 共享后 handle_room_event 直读）。
    shared.set_video_downlink(opts.video_downlink);
    // T-P42-01：三态与音频总开关同源写入（TrackPublished 决策入参）。
    *shared
        .video_mode
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = opts.effective_video_mode();
    shared
        .audio_downlink
        .store(opts.downlink, Ordering::Relaxed);
    // T-P42-05：E2EE 会话标记（naeStats.e2ee.enabled）+ 加密房 IDR slice_type 重写
    // 开关（rust-sdks#1573 对冲；会话收尾清）。重写只作用于 encode.rs 的共享视频
    // 编码出口，语音上行（Opus）不受影响。
    let e2ee_on = opts.e2ee_key.as_deref().is_some_and(|k| !k.trim().is_empty());
    shared.e2ee.set_enabled(e2ee_on);
    crate::encode::set_e2ee_slice_rewrite(e2ee_on);
    let mut machine = SessionMachine::new(MAX_CONNECT_RETRIES);

    // ---------- 连接（≤3 次重试，指数退避） ----------
    let (room, events) = loop {
        machine.on_connect_start();
        shared.publish_phase(&machine);
        // SDK 内建 join_retries 归零：重试与退避由本模块的 SessionMachine 统一管理，
        // 否则 3×3 次尝试会把停止等待拉长到分钟级。单次连接 5 s 超时（网络调用必须可超时）。
        let room_options =
            session_room_options_full(session_room_options(opts.downlink), opts.e2ee_key.as_deref());
        match Room::connect(&opts.url, &opts.token, room_options).await {
            Ok(pair) => break pair,
            Err(e) => match machine.on_connect_failed() {
                Some(delay_ms) => {
                    shared.publish_phase(&machine);
                    counters.set_last_error(format!(
                        "NAE_CONNECT_FAILED: {e}（{}ms 后重试，{}/{}）",
                        delay_ms,
                        machine.attempts(),
                        MAX_CONNECT_RETRIES
                    ));
                    if stop.load(Ordering::Relaxed) {
                        machine.on_stopped();
                        shared.publish_phase(&machine);
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                }
                None => {
                    shared.publish_phase(&machine);
                    counters.set_last_error(format!(
                        "NAE_CONNECT_FAILED: {e}（已重试 {} 次）",
                        MAX_CONNECT_RETRIES
                    ));
                    counters.bump_publish_error();
                    counters.set_running(false);
                    return;
                }
            },
        }
    };
    machine.on_connected();
    shared.publish_phase(&machine);
    shared.set_disconnect_reason("");

    // ---------- T-P42-02：会话内共享发布状态（命令通道挂上） ----------
    // 共享命令经 napi → shared.share_send_command() 投递，本线程消费后于同一条
    // Room 执行 publish/unpublish（participants 快照不再出现 {uid}:share 虚身份）。
    let share = ShareState::new(Arc::clone(&stop));
    shared.set_share_state(Arc::clone(&share));
    let mut share_rx = share.take_rx();

    // ---------- 下行渲染（失败不静默：进 lastError/统计，但不断开上行） ----------
    // 2.2.0 W3：render 参考的看门狗以「输出流启动信号」为起点——启动失败/下行关闭
    // 必须显式告知参考层，否则 AEC 会一直以静音参考运行（无帧且无降级）。
    let render_handle: Option<RenderHandle> = if opts.downlink {
        // 新会话：清掉上一轮 render 统计，避免把旧设备信息当成本轮。
        render::reset_stats();
        match render::start(Arc::clone(&shared.mixer), opts.render_device_id.clone()) {
            Ok(h) => {
                aec_ref_render::note_stream_running();
                Some(h)
            }
            Err(e) => {
                counters.set_last_error(e.message());
                counters.bump_publish_error();
                aec_ref_render::note_stream_failed(format!(
                    "{}: {}",
                    aec_ref::REASON_RENDER_STREAM_FAILED,
                    e.message()
                ));
                None
            }
        }
    } else {
        aec_ref_render::note_stream_failed(aec_ref::REASON_RENDER_DOWNLINK_OFF);
        None
    };

    // ---------- 上行发布 ----------
    let source = NativeAudioSource::new(
        AudioSourceOptions {
            echo_cancellation: false,
            noise_suppression: false,
            auto_gain_control: false,
        },
        opts.publish.sample_rate,
        1,
        opts.publish.queue_size_ms,
    );
    let track = LocalAudioTrack::create_audio_track(
        "rrt-nae",
        RtcAudioSource::Native(source.clone()),
    );
    let publish_opts = TrackPublishOptions {
        source: TrackSource::Microphone,
        dtx: opts.publish.dtx,
        audio_encoding: Some(AudioEncoding {
            max_bitrate: opts.publish.max_bitrate,
        }),
        ..Default::default()
    };
    if let Err(e) = room
        .local_participant()
        .publish_track(LocalTrack::Audio(track), publish_opts)
        .await
    {
        counters.set_last_error(format!("NAE_PUBLISH_FAILED: {e}"));
        counters.bump_publish_error();
        counters.set_running(false);
        machine.on_failed();
        shared.publish_phase(&machine);
        let _ = room.close().await;
        return;
    }
    counters.set_connected(true);
    counters.set_running(true);

    // ---------- P4-1 T-P41-02：解码帧共享内存环形缓冲 ----------
    // video_downlink 且真连会话才建环；capture-only/off 态不建（行为不变）。
    // 容量按 4K 预分配（T-P43-04 4K 场景验证：一槽 12.4MB 总 ~49.7MB 共享内存）——
    // 首帧前无法知道实际分辨率；T-P41-02 原按 1080p 建（一槽 3.1MB 总 ~12.6MB），
    // 4K/2K 帧写环容量校验失败全量丢弃（台架实证 B 端 4K canvas 不切换）。
    // 4K 槽容量向下兼容：1080p/720p 帧按实际分辨率写入（槽头 w/h 供读者按实际
    // 尺寸绘制，pad 清零防 ghost）；超 4K 的帧仍走丢弃计数（VideoShared.dropped，
    // 不阻塞不 panic）。
    let mut video_ring: Option<super::video::VideoRingWriter> = if shared.video_downlink() {
        match super::video::VideoRingWriter::create(3840, 2160) {
            Ok(w) => {
                shared.set_video_ring_info(w.info(), super::video::VideoRingReader::from_writer(&w));
                Some(w)
            }
            Err(e) => {
                // 确定性失败降级：视频面回「只计数」模式，音频会话不受影响。
                counters.set_last_error(format!(
                    "NAE_INVALID_OPTIONS: 视频环形缓冲创建失败（{}），降级只计数",
                    e.describe()
                ));
                None
            }
        }
    } else {
        None
    };

    // ---------- 会话主循环 ----------
    let mut events = events;
    let mut streams: StreamMap<TrackId, NativeAudioStream> = StreamMap::new();
    let mut feeds: HashMap<TrackId, Arc<TrackFeed>> = HashMap::new();
    // P4-1 T-P41-01：视频解码流注册表（video_downlink=false 时恒空，零开销）。
    let mut video_streams: StreamMap<TrackId, VideoStreamForMap> = StreamMap::new();
    let mut planner = PublishPlanner::new();
    let mut frame = [0f32; NAE_FRAME_SAMPLES];
    let mut pcm: Vec<i16> = Vec::with_capacity(NAE_FRAME_SAMPLES);
    let mut pump = tokio::time::interval(Duration::from_millis(10));
    pump.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut stop_poll = tokio::time::interval(Duration::from_millis(100));
    stop_poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut fatal: Option<String> = None;
    // 2.2.0 P1：render 参考首帧后把 `naeAecRefStatus` 从 waiting 翻到 healthy。
    // 在控制循环（非实时回调）里做，避免输出回调取状态锁。
    let mut render_ref_marked = false;

    // T-P42-03：连接成功后对房间既有轨补订阅（`resubscribe_all` 注释里的台架实证
    // ——后进者收不到既有轨的 TrackPublished 事件，不遍历则 downlinkTracks 恒 0）。
    // TrackSubscribed 流在此后建立：feeds/streams 注册走 handle_room_event 的
    // TrackSubscribed 分支，本调用只触发订阅决策。
    resubscribe_all(&room, &shared);

    loop {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        tokio::select! {
            _ = pump.tick() => {
                if !pump_uplink(
                    &ring,
                    &source,
                    &mut planner,
                    &mut frame,
                    &mut pcm,
                    &counters,
                ).await {
                    fatal = Some("NAE_CAPTURE_FRAME: 上行发送失败".to_string());
                    break;
                }
            }
            ev = events.recv() => {
                match ev {
                    Some(event) => {
                        if !handle_room_event(
                            event,
                            &room,
                            &shared,
                            &mut streams,
                            &mut feeds,
                            &mut video_streams,
                            &mut machine,
                        ) {
                            break;
                        }
                    }
                    None => break,
                }
            }
            Some((key, audio)) = streams.next() => {
                if let Some(feed) = feeds.get(&key) {
                    feed.push_interleaved_i16(audio.data.as_ref(), audio.num_channels);
                    shared.downlink.note_frame();
                }
            }
            // T-P42-02：共享命令消费（start/stop/smooth；信令在同一条 Room 执行）。
            // 队列空时 recv() 悬挂，该分支不就绪，不占 select 语义；guard 保证
            // share_rx 已取走（Some）才轮询（future 惰性，None 时 unwrap 不执行）。
            Some(cmd) = async { share_rx.as_mut().unwrap().recv().await }, if share_rx.is_some() => {
                super::share_publish::handle_share_command(cmd, &room, &share, &counters).await;
            }
            // P4-1 T-P41-02：解码帧计数 + 写入共享内存环形缓冲。
            // StreamMap.next() 在无活动流时永不就绪，不占 select 语义。
            Some((key, vf)) = video_streams.next(), if !video_streams.is_empty() => {
                let (w, h) = (vf.buffer.width(), vf.buffer.height());
                shared.video.bump_frame(w, h);
                if let Some(ring) = video_ring.as_mut() {
                    // 解码输出恒 I420（P4-0 实证）；as_i420 None 即异常格式，
                    // 丢弃计数不写环。平面拷贝 ~3MB p95≤1ms（T-P41-02 验收②基准）。
                    let planes = match vf.buffer.as_i420() {
                        Some(i420) => {
                            let (y, u, v) = i420.data();
                            // 解码器 stride 可能大于 width（对齐填充）：
                            // 逐平面按紧凑 w*h*3/2 布局重排（Y 行拷 + U/V 行拷），
                            // TS 侧按紧凑布局读。
                            let (stride_y, stride_u, stride_v) = {
                                let (sy, su, sv) = i420.strides();
                                (sy as usize, su as usize, sv as usize)
                            };
                            let (cw, ch) = (
                                (w as usize).div_ceil(2),
                                (h as usize).div_ceil(2),
                            );
                            let mut packed =
                                Vec::with_capacity(super::video::i420_slot_bytes(w, h));
                            for row in 0..h as usize {
                                packed.extend_from_slice(
                                    &y[row * stride_y..row * stride_y + w as usize],
                                );
                            }
                            for row in 0..ch {
                                packed.extend_from_slice(
                                    &u[row * stride_u..row * stride_u + cw],
                                );
                            }
                            for row in 0..ch {
                                packed.extend_from_slice(
                                    &v[row * stride_v..row * stride_v + cw],
                                );
                            }
                            Some(packed)
                        }
                        None => None,
                    };
                    match planes {
                        // T-P41-03：write_frame 按实际分辨率校验（≤建池容量可写，
                        // pad 清零）——小分辨率帧不再误丢；超容量/长度不符返 Err。
                        Some(packed) => {
                            if ring
                                .write_frame(&super::video::RingFrame {
                                    width: w,
                                    height: h,
                                    timestamp_us: vf.timestamp_us,
                                    planes: &packed,
                                })
                                .is_err()
                            {
                                // 分辨率超出 1080p 池容量：丢弃计数（确定性降级）。
                                shared.video.bump_dropped();
                            }
                        }
                        None => {
                            shared.video.bump_dropped();
                        }
                    }
                }
                let _ = key;
            }
            _ = stop_poll.tick() => {
                // T-AUD-01：参考环装/卸已变为运行中可热切换，改用动态判定——
                // 本会话请求过 render 且环内已实际产帧，即翻 healthy。
                if !render_ref_marked
                    && aec_ref::requested() == aec_ref::AecRefSource::Render
                    && aec_ref_render::stats().frames_pushed > 0
                {
                    aec_ref::mark_render_active();
                    render_ref_marked = true;
                }
            }
        }
    }

    // ---------- 清理 ----------
    machine.on_stopping();
    shared.publish_phase(&machine);
    // T-P42-02：先停共享（WASAPI 采集/泵线程 + 全部共享轨退订），再撤登记——
    // 泵线程的退出位是会话级 stop（已置位），这里退订保证轨不悬挂到 close 前。
    super::share_publish::stop_share(&room, &share).await;
    shared.clear_share_state();
    super::share_publish::cleanup_registrations();
    streams.clear();
    feeds.clear();
    video_streams.clear();
    // T-P41-02：先撤环（owner Drop 释放映射），再清登记，napi 读到 None。
    drop(video_ring.take());
    shared.clear_video_ring_info();
    shared.video.clear();
    shared.downlink.clear();
    // T-P42-05：E2EE 会话收尾——清 per-participant 状态（transitions 统计累计保留），
    // 关 IDR slice_type 重写开关（非加密会话复用本进程编码器时零改动）。
    shared.e2ee.clear();
    crate::encode::set_e2ee_slice_rewrite(false);
    drop(render_handle);
    counters.set_connected(false);
    counters.set_running(false);
    if let Some(err) = fatal {
        counters.set_last_error(err);
        counters.bump_publish_error();
        machine.on_failed();
    } else {
        machine.on_stopped();
    }
    shared.publish_phase(&machine);
    let _ = room.close().await;
}

/// 上行一个 10 ms tick：从采集 ring 取帧（最多补发 2 帧），欠载按既有
/// `PublishPlanner` 语义补静音。返回 `false` 表示发布失败、会话应结束。
async fn pump_uplink(
    ring: &PcmRing,
    source: &NativeAudioSource,
    planner: &mut PublishPlanner,
    frame: &mut [f32; NAE_FRAME_SAMPLES],
    pcm: &mut Vec<i16>,
    counters: &NaeCounters,
) -> bool {
    for _ in 0..PUMP_FRAMES_PER_TICK {
        // 2.2.0 W3：上行静音只把发出去的帧换成静音，采集/下行/会话继续跑
        // （旧的「静音=停引擎」会连带停掉下行播放，删 JS 播放后用户会失聪）。
        let muted = counters.uplink_muted();
        let has_pcm = ring.pop_frame(frame);
        let tick = planner.tick(has_pcm && !muted);
        if !has_pcm {
            counters.bump_underrun();
        }
        if !has_pcm && !muted && !tick.silence {
            break;
        }
        if has_pcm && !muted {
            f32_frame_to_i16(frame, pcm);
        } else {
            pcm.clear();
            pcm.resize(NAE_FRAME_SAMPLES, 0);
            counters.bump_silence();
        }
        let af = AudioFrame {
            data: pcm.clone().into(),
            sample_rate: NAE_SAMPLE_RATE,
            num_channels: 1,
            samples_per_channel: NAE_FRAME_SAMPLES as u32,
        };
        if let Err(e) = source.capture_frame(&af).await {
            counters.bump_publish_error();
            counters.set_last_error(format!("NAE_CAPTURE_FRAME: {e}"));
            return false;
        }
        counters.bump_published();
    }
    true
}

fn track_source_str(source: TrackSource) -> &'static str {
    match source {
        TrackSource::Microphone => "microphone",
        TrackSource::Camera => "camera",
        TrackSource::Screenshare => "screenshare",
        TrackSource::ScreenshareAudio => "screenshare-audio",
        TrackSource::Unknown => "unknown",
    }
}

/// 处理一个 Room 事件；返回 `false` = 会话结束（Disconnected）。
///
/// T-P42-01：`room` 供 `TrackPublished` 显式订阅与 `Reconnected` 重订阅遍历
/// （auto_subscribe=false 后 SDK 不再代管订阅，重连侧需自恢复）。
#[allow(clippy::too_many_arguments)]
fn handle_room_event(
    event: RoomEvent,
    room: &Room,
    shared: &Arc<SessionShared>,
    streams: &mut StreamMap<TrackId, NativeAudioStream>,
    feeds: &mut HashMap<TrackId, Arc<TrackFeed>>,
    video_streams: &mut StreamMap<TrackId, VideoStreamForMap>,
    machine: &mut SessionMachine,
) -> bool {
    match event {
        RoomEvent::TrackPublished {
            publication,
            participant,
        } => {
            // T-P42-01 验收①：订阅决策显式化（纯函数）——音频恒订（downlink 开时）、
            // 视频按三态、未知 kind 保守不订。两跳→一跳：决策即订阅，不再等
            // TrackSubscribed 后退订。
            let identity = participant.identity().0.clone();
            let name = publication.name();
            let source = track_source_str(publication.source());
            let kind = match publication.kind() {
                TrackKind::Audio => "audio",
                TrackKind::Video => "video",
            };
            let (subscribe, reason) = super::downlink::handle_track_published(
                &identity,
                &name,
                source,
                kind,
                shared.video_mode(),
            );
            // downlink=false（关下行）时音频决策也归零——决策函数只管「该轨在
            // 当前视频三态下要不要」，总开关在会话层收口。
            let subscribe = subscribe && (kind != "audio" || shared.audio_downlink());
            if subscribe {
                publication.set_subscribed(true);
            } else if publication.is_subscribed() {
                publication.set_subscribed(false);
            }
            shared.downlink.note_decision(&identity, &name, reason, subscribe);
        }
        RoomEvent::TrackSubscribed {
            track,
            publication,
            participant,
        } => {
            let identity = participant.identity().0.clone();
            let sid = publication.sid().as_str().to_string();
            match track {
                RemoteTrack::Audio(audio) => {
                    let name = audio.name();
                    let bus = classify_bus(&identity, &name, track_source_str(audio.source()));
                    let info = TrackInfo {
                        id: TrackId::new(identity.clone(), sid.clone()),
                        name,
                        bus,
                    };
                    if let Some(feed) = shared.downlink.add_track(info) {
                        // 有界队列 Some(4) ≈ 40 ms（§4.3-2），满时由 NativeAudioStream 丢最旧。
                        let stream = NativeAudioStream::with_options(
                            audio.rtc_track(),
                            NAE_SAMPLE_RATE as i32,
                            1,
                            NativeAudioStreamOptions {
                                queue_size_frames: Some(super::mixer::TARGET_DEPTH_FRAMES),
                            },
                        );
                        let key = TrackId::new(identity, sid);
                        streams.insert(key.clone(), stream);
                        feeds.insert(key, feed);
                    }
                }
                RemoteTrack::Video(vt) => {
                    // P4-1 T-P41-01：按 video_downlink 决策（设计增量 §A）。
                    // false = 2.2.x 语义（L650-656 立即退订，行为逐位不变）；
                    // true = 保留订阅并建解码流（队列 Some(1)，P4-0 实测参数）。
                    let key = TrackId::new(identity, sid);
                    if super::video::should_subscribe_video(
                        shared.video_downlink(),
                        publication.is_subscribed(),
                    ) {
                        let stream = super::video::build_video_stream(vt.rtc_track());
                        video_streams.insert(key.clone(), stream);
                        shared.video.add_track(key);
                    } else if publication.is_subscribed() {
                        publication.set_subscribed(false);
                    }
                }
            }
        }
        RoomEvent::TrackUnsubscribed {
            publication,
            participant,
            ..
        } => {
            let key = TrackId::new(
                participant.identity().0.clone(),
                publication.sid().as_str(),
            );
            streams.remove(&key);
            feeds.remove(&key);
            video_streams.remove(&key);
            shared.downlink.remove_track(&key);
            shared.video.remove_track(&key);
        }
        RoomEvent::ParticipantDisconnected(participant) => {
            let identity = participant.identity().0.clone();
            let keys: Vec<TrackId> = feeds
                .keys()
                .filter(|k| k.identity == identity)
                .cloned()
                .collect();
            for key in keys {
                streams.remove(&key);
                feeds.remove(&key);
                video_streams.remove(&key);
                shared.video.remove_track(&key);
            }
            shared.downlink.remove_participant(&identity);
        }
        RoomEvent::Reconnecting => {
            machine.on_reconnecting();
            shared.publish_phase(machine);
            shared.downlink.set_reconnecting(true);
        }
        RoomEvent::Reconnected => {
            machine.on_reconnected();
            shared.publish_phase(machine);
            shared.downlink.set_reconnecting(false);
            // T-P42-01：auto_subscribe=false 下重连后 SDK 不恢复订阅——按当前
            // 三态对全部远端 publication 重跑决策（T-P42-03 抽出共用遍历）。
            resubscribe_all(room, shared);
        }
        RoomEvent::Disconnected { reason } => {
            shared.set_disconnect_reason(format!("{reason:?}"));
            return false;
        }
        RoomEvent::TrackSubscriptionFailed {
            error, track_sid, ..
        } => {
            shared
                .downlink
                .note_subscribe_failure(format!("NAE_SUBSCRIBE_FAILED: {track_sid} {error:?}"));
        }
        // T-P42-05：E2EE 加解密状态落 naeStats.e2ee（验收「FrameCryptor Ok(JSONL)」
        // 取数点）。local participant 记 identity "local"（快照 local_state 取此）。
        RoomEvent::E2eeStateChanged { participant, state } => {
            let identity = participant.identity().0.clone();
            let key = if identity == room.local_participant().identity().0 {
                "local".to_string()
            } else {
                identity
            };
            let state_str = format!("{state:?}");
            shared.e2ee.note_state(&key, &state_str);
        }
        _ => {}
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_machine_retries_with_exponential_backoff_then_fails() {
        let mut m = SessionMachine::new(3);
        assert_eq!(m.phase(), SessionPhase::Idle);
        m.on_connect_start();
        assert_eq!(m.phase(), SessionPhase::Connecting);
        assert_eq!(m.on_connect_failed(), Some(500));
        assert_eq!(m.on_connect_failed(), Some(1_000));
        assert_eq!(m.on_connect_failed(), Some(2_000));
        assert_eq!(m.phase(), SessionPhase::Connecting);
        assert_eq!(m.on_connect_failed(), None, "第 4 次失败必须进 Failed");
        assert_eq!(m.phase(), SessionPhase::Failed);
        // 成功后 attempts 归零
        let mut m2 = SessionMachine::new(3);
        m2.on_connect_start();
        let _ = m2.on_connect_failed();
        m2.on_connected();
        assert_eq!(m2.phase(), SessionPhase::Active);
        assert_eq!(m2.attempts(), 0);
        assert_eq!(m2.on_connect_failed(), Some(500));
    }

    #[test]
    fn session_machine_reconnect_and_stop_transitions() {
        let mut m = SessionMachine::new(3);
        m.on_connect_start();
        m.on_connected();
        m.on_reconnecting();
        assert_eq!(m.phase(), SessionPhase::Reconnecting);
        m.on_reconnected();
        assert_eq!(m.phase(), SessionPhase::Active);
        m.on_stopping();
        assert_eq!(m.phase(), SessionPhase::Stopping);
        m.on_stopped();
        assert_eq!(m.phase(), SessionPhase::Idle);
        // Reconnecting 只在 Active 时生效（Connecting 中不得覆盖）
        let mut m2 = SessionMachine::new(3);
        m2.on_connect_start();
        m2.on_reconnecting();
        assert_eq!(m2.phase(), SessionPhase::Connecting);
    }

    #[test]
    fn session_phase_round_trips_all_variants() {
        for p in [
            SessionPhase::Idle,
            SessionPhase::Connecting,
            SessionPhase::Active,
            SessionPhase::Reconnecting,
            SessionPhase::Failed,
            SessionPhase::Stopping,
        ] {
            assert_eq!(SessionPhase::from_u8(p.as_u8()), p);
            assert!(!p.as_str().is_empty());
        }
    }

    #[test]
    fn session_options_validate_rejects_empty_url_and_bad_publish() {
        let mut o = SessionOptions {
            url: "ws://x".into(),
            token: "t".into(),
            publish: PublishOptions::default(),
            render_device_id: None,
            downlink: true,
            video_downlink: false,
            video_downlink_mode: None,
            e2ee_key: None,
        };
        assert!(o.validate().is_ok());
        o.url = "  ".into();
        assert_eq!(o.validate().unwrap_err().code, NaeErrorCode::InvalidOptions);
        o.url = "ws://x".into();
        o.token = "".into();
        assert!(o.validate().is_err());
        o.token = "t".into();
        o.publish.sample_rate = 44_100;
        assert_eq!(o.validate().unwrap_err().code, NaeErrorCode::NotSupported);
        // T-P42-05：e2ee_key 形态校验（None 放行 / 64hex 放行 / 非 64hex 拒绝）。
        o.publish.sample_rate = 48_000;
        o.e2ee_key = None;
        assert!(o.validate().is_ok());
        o.e2ee_key = Some("ab12".into());
        assert_eq!(o.validate().unwrap_err().code, NaeErrorCode::InvalidOptions);
        o.e2ee_key = Some("zz".repeat(32));
        assert_eq!(o.validate().unwrap_err().code, NaeErrorCode::InvalidOptions);
        o.e2ee_key = Some("ab".repeat(32));
        assert!(o.validate().is_ok());
    }

    // T-P42-05：E2EE 装配纯函数——有密钥 Gcm + KeyProvider，无密钥逐位保持明文。
    #[test]
    fn session_room_options_e2ee_gcm_when_key_present_and_plain_when_absent() {
        let enc = session_room_options_full(session_room_options(true), Some("ab12"));
        let e = enc.encryption.as_ref().expect("带密钥必须构造 encryption");
        assert_eq!(e.encryption_type, livekit::e2ee::EncryptionType::Gcm);
        // 既有契约不漂移（T-P42-01 收口的三件）
        assert_eq!(enc.join_retries, 0);
        assert_eq!(enc.connect_timeout, Duration::from_secs(5));
        assert!(!enc.auto_subscribe);
        // KeyProvider 持 hex 字符串 UTF8 字节（与 livekit-client setKey(hexString) 同语义）
        assert_eq!(e.key_provider.get_latest_key_index(), 0);

        assert!(session_room_options_full(session_room_options(true), None).encryption.is_none());
        assert!(
            session_room_options_full(session_room_options(true), Some(""))
                .encryption
                .is_none()
        );
        assert!(
            session_room_options_full(session_room_options(true), Some("  "))
                .encryption
                .is_none()
        );
    }
}
