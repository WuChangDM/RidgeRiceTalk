//! NAE 下行订阅（2.2.0 P1，设计文档 §4.1 / §5.1）。
//!
//! 职责：
//! - 把 LiveKit `TrackSubscribed` 的远端音频轨登记为混音器的一条 [`TrackFeed`]；
//! - `TrackUnsubscribed` / `ParticipantDisconnected` / `Disconnected` 时准确注销
//!   （**泄漏防护**：注销即断开通道，poller 的 push 变为 no-op）；
//! - 按 §4.5 把轨道归类到五总线；
//! - 汇总下行统计（订阅数、收帧、丢帧、拒绝、重连）。
//!
//! 本模块不直接依赖 livekit：Room 事件到本模块的映射在 `session.rs`；
//! 因此全部行为可在 `cargo test` 下用合成轨道验证。
//!
//! 线程模型：
//! - 控制线程（Room 事件循环）调用 `add/remove/clear`；
//! - 每条轨的 poller（同一 tokio runtime）调用 `TrackFeed::push_*`；
//! - cpal 输出回调只读 [`Mixer`]，不触碰本模块的轨道表。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use super::mixer::{Bus, Mixer, MixerStatsSnapshot, TrackFeed, TrackId, TrackInfo, MAX_TRACKS};

/// T-P42-01：视频下行三态（与 TS 侧 nativeVideoV2 逐字对应；napi 面保持 bool
/// 兼容——false=Off，true=On；Shadow 由 TS 展开为 true 传入，行为与 On 相同：
/// 订阅建流进共享内存环，呈现走 renderer）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VideoDownlinkMode {
    #[default]
    Off,
    Shadow,
    On,
}

impl VideoDownlinkMode {
    /// bool 兼容口（T-P41-01 的 video_downlink: bool 语义）。
    pub fn from_bool(v: bool) -> Self {
        if v { Self::On } else { Self::Off }
    }

    pub fn subscribes_video(self) -> bool {
        matches!(self, Self::Shadow | Self::On)
    }
}

/// T-P42-01 验收①：`TrackPublished` 订阅决策（纯函数，可单测）。
///
/// auto_subscribe=false 语义下的显式决策：
/// - 音频：voice/music/tts/ss 总线（`classify_bus`）恒订阅——本会话的全部下行职责；
/// - 视频：按 [`VideoDownlinkMode`]——Off 不订（且若已订则退订），Shadow/On 订阅建流；
/// - 未知 kind（未来 SDK 新增）：保守不订（记原因，不静默）。
///
/// 返回 `(subscribe, reason)`：subscribe=true 调用方 `set_subscribed(true)`；
/// false 时若 publication 已订则调用方 `set_subscribed(false)`（退订旧 auto 订阅）。
pub fn handle_track_published(
    identity: &str,
    track_name: &str,
    source: &str,
    kind: &str,
    mode: VideoDownlinkMode,
) -> (bool, &'static str) {
    match kind {
        "audio" => {
            let bus = classify_bus(identity, track_name, source);
            (true, match bus {
                Bus::Voice => "audio-voice",
                Bus::Music => "audio-music",
                Bus::Tts => "audio-tts",
                Bus::Ss => "audio-ss",
                Bus::Sfx => "audio-sfx",
            })
        }
        "video" => {
            if mode.subscribes_video() {
                (true, "video-mode-shadow-or-on")
            } else {
                (false, "video-mode-off")
            }
        }
        _ => (false, "unknown-kind"),
    }
}

/// 下行统计（原子量 + 短临界区错误文本）。
#[derive(Debug)]
pub struct DownlinkCounters {
    tracks_current: AtomicU64,
    tracks_registered: AtomicU64,
    tracks_removed: AtomicU64,
    tracks_rejected: AtomicU64,
    frames_received: AtomicU64,
    reconnects: AtomicU64,
    subscribe_failures: AtomicU64,
    reconnecting: AtomicBool,
    last_error: Mutex<Option<String>>,
}

impl Default for DownlinkCounters {
    fn default() -> Self {
        Self::new()
    }
}

impl DownlinkCounters {
    pub fn new() -> Self {
        Self {
            tracks_current: AtomicU64::new(0),
            tracks_registered: AtomicU64::new(0),
            tracks_removed: AtomicU64::new(0),
            tracks_rejected: AtomicU64::new(0),
            frames_received: AtomicU64::new(0),
            reconnects: AtomicU64::new(0),
            subscribe_failures: AtomicU64::new(0),
            reconnecting: AtomicBool::new(false),
            last_error: Mutex::new(None),
        }
    }

    pub fn set_last_error(&self, msg: impl Into<String>) {
        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(msg.into());
    }

    pub fn last_error(&self) -> Option<String> {
        self.last_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

/// 下行统计快照（napi 层转 object）。
#[derive(Debug, Clone, Default)]
pub struct DownlinkStatsSnapshot {
    pub tracks_current: u64,
    pub tracks_registered: u64,
    pub tracks_removed: u64,
    pub tracks_rejected: u64,
    pub frames_received: u64,
    pub frames_dropped: u64,
    pub reconnects: u64,
    pub subscribe_failures: u64,
    pub reconnecting: bool,
    pub last_error: Option<String>,
    pub mixer: MixerStatsSnapshot,
}

/// 按 §4.5 判定轨道所属总线。
///
/// `source` 使用 LiveKit `TrackSource` 的规范化字符串
/// （`microphone|camera|screenshare|screenshare-audio|unknown`）；
/// `track_name` 是发布端轨道名（`music` / `tts` / `rrt-nae` 等）。
/// 判定顺序：共享音频 > 音乐机器人 > TTS 机器人 > 普通语音。
pub fn classify_bus(identity: &str, track_name: &str, source: &str) -> Bus {
    let source = source.trim().to_ascii_lowercase();
    if source == "screenshare-audio" || source == "screenshare_audio" || source == "ss-audio" {
        return Bus::Ss;
    }
    let id = identity.trim().to_ascii_lowercase();
    let name = track_name.trim().to_ascii_lowercase();
    if id.starts_with("bot-music") || name.contains("music") {
        return Bus::Music;
    }
    if id.starts_with("bot-tts") || id.starts_with("bottts") || name.contains("tts") {
        return Bus::Tts;
    }
    if id.starts_with("bot-") && (name.contains("share") || source == "screenshare") {
        return Bus::Ss;
    }
    Bus::Voice
}

/// 下行订阅表：TrackKey → TrackFeed。
pub struct DownlinkShared {
    mixer: Arc<Mixer>,
    tracks: Mutex<HashMap<TrackId, Arc<TrackFeed>>>,
    counters: Arc<DownlinkCounters>,
}

impl DownlinkShared {
    pub fn new(mixer: Arc<Mixer>) -> Arc<Self> {
        Arc::new(Self {
            mixer,
            tracks: Mutex::new(HashMap::new()),
            counters: Arc::new(DownlinkCounters::new()),
        })
    }

    pub fn counters(&self) -> Arc<DownlinkCounters> {
        Arc::clone(&self.counters)
    }

    pub fn mixer(&self) -> Arc<Mixer> {
        Arc::clone(&self.mixer)
    }

    fn lock_tracks(&self) -> std::sync::MutexGuard<'_, HashMap<TrackId, Arc<TrackFeed>>> {
        self.tracks.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 登记一条远端音频轨。
    ///
    /// - 同 ID 重复订阅（重连/重订阅）先移除旧轨；
    /// - 超过 [`MAX_TRACKS`] 返回 `None` 并计 `tracks_rejected`（不静默）。
    pub fn add_track(&self, info: TrackInfo) -> Option<Arc<TrackFeed>> {
        let mut tracks = self.lock_tracks();
        if tracks.remove(&info.id).is_some() {
            self.mixer.unregister_track(&info.id);
            self.counters.tracks_removed.fetch_add(1, Ordering::Relaxed);
        }
        let feed = self.mixer.register_track(info.clone());
        match feed {
            Some(feed) => {
                tracks.insert(info.id.clone(), Arc::clone(&feed));
                self.counters
                    .tracks_registered
                    .fetch_add(1, Ordering::Relaxed);
                self.counters
                    .tracks_current
                    .store(tracks.len() as u64, Ordering::Relaxed);
                Some(feed)
            }
            None => {
                self.counters
                    .tracks_rejected
                    .fetch_add(1, Ordering::Relaxed);
                self.counters.set_last_error(format!(
                    "NAE_DOWNLINK_TRACK_LIMIT: 下行轨道超过上限 {MAX_TRACKS}（identity={}）",
                    info.id.identity
                ));
                None
            }
        }
    }

    /// 注销一条轨（幂等）。
    pub fn remove_track(&self, id: &TrackId) -> bool {
        let mut tracks = self.lock_tracks();
        let removed = tracks.remove(id).is_some();
        if removed {
            self.mixer.unregister_track(id);
            self.counters.tracks_removed.fetch_add(1, Ordering::Relaxed);
            self.counters
                .tracks_current
                .store(tracks.len() as u64, Ordering::Relaxed);
        }
        removed
    }

    /// 注销某参与者的全部轨（ParticipantDisconnected）。
    pub fn remove_participant(&self, identity: &str) -> usize {
        let mut tracks = self.lock_tracks();
        let ids: Vec<TrackId> = tracks
            .keys()
            .filter(|id| id.identity == identity)
            .cloned()
            .collect();
        for id in &ids {
            tracks.remove(id);
            self.mixer.unregister_track(id);
            self.counters.tracks_removed.fetch_add(1, Ordering::Relaxed);
        }
        self.counters
            .tracks_current
            .store(tracks.len() as u64, Ordering::Relaxed);
        ids.len()
    }

    /// 清空全部（Disconnected / 停止）。
    pub fn clear(&self) {
        let mut tracks = self.lock_tracks();
        tracks.clear();
        self.mixer.clear_tracks();
        self.counters.tracks_current.store(0, Ordering::Relaxed);
        self.counters.reconnecting.store(false, Ordering::Relaxed);
    }

    /// poller 每收到一帧调用一次（与 TrackFeed 的统计互补）。
    pub fn note_frame(&self) {
        self.counters.frames_received.fetch_add(1, Ordering::Relaxed);
    }

    pub fn note_subscribe_failure(&self, detail: impl Into<String>) {
        self.counters
            .subscribe_failures
            .fetch_add(1, Ordering::Relaxed);
        self.counters.set_last_error(detail);
    }

    /// T-P42-01：TrackPublished 决策记档（订阅拒绝/未知 kind 不静默——
    /// 退订与未知源写入 last_error 供 naeStats 面读）。
    pub fn note_decision(&self, identity: &str, track_name: &str, reason: &str, subscribed: bool) {
        if !subscribed {
            self.counters.set_last_error(format!(
                "NAE_TRACK_DECLINED: {identity}/{track_name} reason={reason}"
            ));
        }
    }

    pub fn set_reconnecting(&self, value: bool) {
        self.counters
            .reconnecting
            .store(value, Ordering::Relaxed);
        if value {
            self.counters.reconnects.fetch_add(1, Ordering::Relaxed);
        }
    }

    pub fn track_count(&self) -> usize {
        self.lock_tracks().len()
    }

    pub fn stats(&self) -> DownlinkStatsSnapshot {
        let tracks = self.lock_tracks();
        let dropped: u64 = tracks.values().map(|f| f.dropped_frames()).sum();
        DownlinkStatsSnapshot {
            tracks_current: tracks.len() as u64,
            tracks_registered: self.counters.tracks_registered.load(Ordering::Relaxed),
            tracks_removed: self.counters.tracks_removed.load(Ordering::Relaxed),
            tracks_rejected: self.counters.tracks_rejected.load(Ordering::Relaxed),
            frames_received: self.counters.frames_received.load(Ordering::Relaxed),
            frames_dropped: dropped,
            reconnects: self.counters.reconnects.load(Ordering::Relaxed),
            subscribe_failures: self.counters.subscribe_failures.load(Ordering::Relaxed),
            reconnecting: self.counters.reconnecting.load(Ordering::Relaxed),
            last_error: self.counters.last_error(),
            mixer: self.mixer.stats(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nae::mixer::MIX_FRAME_SAMPLES;

    fn info(identity: &str, sid: &str, bus: Bus) -> TrackInfo {
        TrackInfo {
            id: TrackId::new(identity, sid),
            name: sid.to_string(),
            bus,
        }
    }

    /// T-P42-04 验收①：卡面精确调用形态——共享音频轨 source 即为 "screenshare-audio"
    /// （LiveKit TrackSource 规范化名，与 track_name 无关），必须命中 Bus::Ss。
    #[test]
    fn classify_bus_screenshare_audio_explicit() {
        assert_eq!(classify_bus("alice", "screenshare-audio", "screenshare-audio"), Bus::Ss);
        assert_eq!(classify_bus("bob", "screenshare_audio", "screenshare-audio"), Bus::Ss);
        assert_eq!(classify_bus("carol", "ss-audio", "screenshare-audio"), Bus::Ss);
        // 反例：普通语音轨同 identity 同名不误入 Ss
        assert_eq!(classify_bus("alice", "screenshare-audio", "microphone"), Bus::Voice);
    }

    #[test]
    fn classify_bus_precedence() {
        assert_eq!(
            classify_bus("alice", "rrt-nae", "screenshare-audio"),
            Bus::Ss,
            "共享音频优先于身份"
        );
        assert_eq!(classify_bus("bot-music-1", "music", "microphone"), Bus::Music);
        assert_eq!(classify_bus("alice", "background-music", "microphone"), Bus::Music);
        assert_eq!(classify_bus("bot-tts", "tts", "microphone"), Bus::Tts);
        assert_eq!(classify_bus("bob", "my-tts-voice", "microphone"), Bus::Tts);
        assert_eq!(classify_bus("alice", "rrt-nae", "microphone"), Bus::Voice);
        // 大小写不敏感
        assert_eq!(classify_bus("BOT-MUSIC", "X", "microphone"), Bus::Music);
    }

    #[test]
    fn add_remove_track_updates_counts_and_mixer() {
        let mixer = Arc::new(Mixer::new());
        let dl = DownlinkShared::new(Arc::clone(&mixer));
        let feed = dl.add_track(info("alice", "TR_1", Bus::Voice)).unwrap();
        assert_eq!(dl.track_count(), 1);
        assert_eq!(dl.stats().tracks_current, 1);
        assert_eq!(mixer.stats().tracks_current, 1);
        // 喂一帧并混音
        feed.push_mono(&[0.5f32; MIX_FRAME_SAMPLES]);
        let mut out = [0.0f32; MIX_FRAME_SAMPLES];
        mixer.mix_frame(&mut out);
        assert!((out[0] - 0.5).abs() < 1e-6);
        assert!(dl.remove_track(&TrackId::new("alice", "TR_1")));
        assert_eq!(dl.track_count(), 0);
        assert_eq!(mixer.stats().tracks_current, 0);
        assert!(!dl.remove_track(&TrackId::new("alice", "TR_1")));
    }

    #[test]
    fn duplicate_subscription_replaces_old_feed() {
        let dl = DownlinkShared::new(Arc::new(Mixer::new()));
        let first = dl.add_track(info("alice", "TR_1", Bus::Voice)).unwrap();
        let second = dl.add_track(info("alice", "TR_1", Bus::Voice)).unwrap();
        assert_eq!(dl.track_count(), 1, "同 ID 必须只保留一条");
        // 旧 feed 的队列接收端已断开：push 只累计 dropped，不影响新轨
        first.push_mono(&[1.0f32; MIX_FRAME_SAMPLES]);
        assert!(first.dropped_frames() >= 1);
        second.push_mono(&[0.25f32; MIX_FRAME_SAMPLES]);
        let mut out = [0.0f32; MIX_FRAME_SAMPLES];
        dl.mixer().mix_frame(&mut out);
        assert!((out[0] - 0.25).abs() < 1e-6, "混音必须来自新 feed");
    }

    #[test]
    fn participant_disconnect_removes_all_their_tracks() {
        let mixer = Arc::new(Mixer::new());
        let dl = DownlinkShared::new(Arc::clone(&mixer));
        dl.add_track(info("alice", "TR_1", Bus::Voice));
        dl.add_track(info("alice", "TR_2", Bus::Ss));
        dl.add_track(info("bob", "TR_3", Bus::Voice));
        assert_eq!(dl.remove_participant("alice"), 2);
        assert_eq!(dl.track_count(), 1);
        assert_eq!(mixer.stats().tracks_current, 1);
        // bob 不受影响
        assert_eq!(dl.remove_participant("nobody"), 0);
    }

    #[test]
    fn clear_removes_everything_and_resets_reconnecting() {
        let mixer = Arc::new(Mixer::new());
        let dl = DownlinkShared::new(Arc::clone(&mixer));
        dl.add_track(info("alice", "TR_1", Bus::Voice));
        dl.set_reconnecting(true);
        dl.clear();
        assert_eq!(dl.track_count(), 0);
        assert_eq!(mixer.stats().tracks_current, 0);
        assert!(!dl.stats().reconnecting);
        assert_eq!(dl.stats().reconnects, 1, "重连次数是累计量，clear 不清零");
    }

    #[test]
    fn track_limit_is_reported_not_silent() {
        let dl = DownlinkShared::new(Arc::new(Mixer::new()));
        for i in 0..MAX_TRACKS {
            assert!(dl
                .add_track(info(&format!("u{i}"), &format!("TR_{i}"), Bus::Voice))
                .is_some());
        }
        assert!(dl.add_track(info("overflow", "TR_X", Bus::Voice)).is_none());
        let stats = dl.stats();
        assert_eq!(stats.tracks_rejected, 1);
        assert!(stats.last_error.unwrap().contains("NAE_DOWNLINK_TRACK_LIMIT"));
    }

    #[test]
    fn stats_aggregate_dropped_frames_across_tracks() {
        let dl = DownlinkShared::new(Arc::new(Mixer::new()));
        let f1 = dl.add_track(info("alice", "TR_1", Bus::Voice)).unwrap();
        let f2 = dl.add_track(info("bob", "TR_2", Bus::Voice)).unwrap();
        // 各灌 25 帧（上限 20），必定产生丢弃
        for _ in 0..25 {
            f1.push_mono(&[0.1f32; MIX_FRAME_SAMPLES]);
            f2.push_mono(&[0.1f32; MIX_FRAME_SAMPLES]);
        }
        let stats = dl.stats();
        assert!(stats.frames_dropped >= 10, "dropped={}", stats.frames_dropped);
    }

    // ---- T-P42-01 验收①：handle_track_published 决策矩阵（音/视频/未知源 ×
    // off/shadow/on），3×3=9 用例 + 兜底/归并/记档锚 ----

    /// 音频恒订：reason 带 bus 名（四总线各锚一次）。
    fn assert_audio_subscribes(mode: VideoDownlinkMode) {
        let (sub, reason) =
            handle_track_published("alice", "rrt-nae", "microphone", "audio", mode);
        assert!(sub, "音频 {mode:?} 恒订");
        assert_eq!(reason, "audio-voice");

        let (sub, reason) =
            handle_track_published("bot-music-1", "music", "microphone", "audio", mode);
        assert!(sub, "音频 {mode:?} 恒订");
        assert_eq!(reason, "audio-music");

        let (sub, reason) =
            handle_track_published("bot-tts", "tts", "microphone", "audio", mode);
        assert!(sub, "音频 {mode:?} 恒订");
        assert_eq!(reason, "audio-tts");

        let (sub, reason) = handle_track_published(
            "alice",
            "rrt-nae",
            "screenshare-audio",
            "audio",
            mode,
        );
        assert!(sub, "音频 {mode:?} 恒订");
        assert_eq!(reason, "audio-ss");
    }

    /// 未知 kind 恒不订：保守拒绝 + reason 记档不静默。
    fn assert_unknown_kind_declines(mode: VideoDownlinkMode) {
        let (sub, reason) = handle_track_published("alice", "x", "unknown", "mystery", mode);
        assert!(!sub, "未知 kind {mode:?} 恒不订");
        assert_eq!(reason, "unknown-kind");
    }

    #[test]
    fn tp42_matrix_audio_off() {
        assert_audio_subscribes(VideoDownlinkMode::Off);
    }

    #[test]
    fn tp42_matrix_audio_shadow() {
        assert_audio_subscribes(VideoDownlinkMode::Shadow);
    }

    #[test]
    fn tp42_matrix_audio_on() {
        assert_audio_subscribes(VideoDownlinkMode::On);
    }

    #[test]
    fn tp42_matrix_video_off() {
        let (sub, reason) =
            handle_track_published("alice", "camera", "camera", "video", VideoDownlinkMode::Off);
        assert!(!sub, "off 不订视频");
        assert_eq!(reason, "video-mode-off");
    }

    #[test]
    fn tp42_matrix_video_shadow() {
        let (sub, reason) = handle_track_published(
            "alice",
            "camera",
            "camera",
            "video",
            VideoDownlinkMode::Shadow,
        );
        assert!(sub, "shadow 订视频（建流进环，呈现走 renderer）");
        assert_eq!(reason, "video-mode-shadow-or-on");
    }

    #[test]
    fn tp42_matrix_video_on() {
        let (sub, reason) =
            handle_track_published("alice", "camera", "camera", "video", VideoDownlinkMode::On);
        assert!(sub, "on 订视频");
        assert_eq!(reason, "video-mode-shadow-or-on");
    }

    #[test]
    fn tp42_matrix_unknown_off() {
        assert_unknown_kind_declines(VideoDownlinkMode::Off);
    }

    #[test]
    fn tp42_matrix_unknown_shadow() {
        assert_unknown_kind_declines(VideoDownlinkMode::Shadow);
    }

    #[test]
    fn tp42_matrix_unknown_on() {
        assert_unknown_kind_declines(VideoDownlinkMode::On);
    }

    #[test]
    fn tp42_unknown_source_audio_still_subscribes_as_voice() {
        // 未知 source 的音频轨：classify_bus 兜底 Voice → 恒订
        let (sub, reason) = handle_track_published(
            "carol",
            "weird-track",
            "some-future-source",
            "audio",
            VideoDownlinkMode::Off,
        );
        assert!(sub, "未知 source 音频兜底 voice 总线仍订");
        assert_eq!(reason, "audio-voice");
    }

    #[test]
    fn tp42_video_downlink_mode_from_bool_merges_legacy_switch() {
        // bool 归并锚：napi 面保持 bool（false=Off、true=On），Shadow 由 TS 展开为 true
        assert_eq!(VideoDownlinkMode::from_bool(false), VideoDownlinkMode::Off);
        assert_eq!(VideoDownlinkMode::from_bool(true), VideoDownlinkMode::On);
        assert!(VideoDownlinkMode::default() == VideoDownlinkMode::Off);
        // 旧 bool 语义经归并后决策不变
        let (sub_off, _) = handle_track_published(
            "alice",
            "camera",
            "camera",
            "video",
            VideoDownlinkMode::from_bool(false),
        );
        let (sub_on, _) = handle_track_published(
            "alice",
            "camera",
            "camera",
            "video",
            VideoDownlinkMode::from_bool(true),
        );
        assert!(!sub_off && sub_on);
    }

    #[test]
    fn tp42_note_decision_records_declined_not_silent() {
        // 拒绝决策记档（不静默）：last_error 可读；订阅成功不写
        let dl = DownlinkShared::new(Arc::new(Mixer::new()));
        dl.note_decision("alice", "camera", "video-mode-off", false);
        let err = dl.stats().last_error.unwrap();
        assert!(err.contains("NAE_TRACK_DECLINED"));
        assert!(err.contains("alice/camera"));
        assert!(err.contains("reason=video-mode-off"));

        let dl2 = DownlinkShared::new(Arc::new(Mixer::new()));
        dl2.note_decision("bob", "music", "audio-music", true);
        assert!(dl2.stats().last_error.is_none(), "订阅成功不写 last_error");
    }

    #[test]
    fn tp42_session_options_effective_video_mode_merge() {
        // SessionOptions::effective_video_mode：None→from_bool(video_downlink)、
        // Some→显式三态优先
        use crate::nae::publish::PublishOptions;
        use super::super::session::SessionOptions;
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
        assert_eq!(o.effective_video_mode(), VideoDownlinkMode::Off);
        o.video_downlink = true;
        assert_eq!(o.effective_video_mode(), VideoDownlinkMode::On);
        o.video_downlink_mode = Some(VideoDownlinkMode::Shadow);
        assert_eq!(o.effective_video_mode(), VideoDownlinkMode::Shadow);
    }
}
