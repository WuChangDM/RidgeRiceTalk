//! NAE 下行混音器（2.2.0 P1，设计文档 §4.5 / §5.1）。
//!
//! 职责：
//! - 五总线（voice / music / tts / ss / sfx）求和 + 每用户 gain/mute + 总线 gain/mute；
//! - per-track 抖动缓冲（有界队列，满时**丢最旧**，drop-on-latency）；
//! - drift 补偿（主时钟 vs 轨道供给时钟，>10ms 偏差时整帧丢弃/插入，每秒最多 1 次）；
//! - soft-knee 限幅（目标 -1 dBFS，逐样本纯函数）；
//! - 电平统计（交给 [`levels::LevelBank`]）。
//!
//! 实时纪律（§5.2）：混音在 cpal 输出回调里执行，使用 `try_lock`——
//! **绝不等待锁**；拿不到锁时本帧输出静音并计入 `lock_misses`，由下一次回调补上。
//! 回调路径不做 Vec 扩容（轨道表容量在注册时已预分配）与日志 IO。
//!
//! 纯逻辑：本模块不依赖 cpal/livekit，全部行为可在 `cargo test` 下验证。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};

use crossbeam_channel::{bounded, Receiver, Sender, TryRecvError, TrySendError};

use super::levels::{LevelBank, LevelsSnapshot};

/// 混音帧样本数（48 kHz / 10 ms / mono）。
pub const MIX_FRAME_SAMPLES: usize = 480;
/// 目标抖动缓冲深度（帧）；40 ms。
pub const TARGET_DEPTH_FRAMES: usize = 4;
/// 单轨队列上限（帧）；200 ms，满时丢最旧。
pub const MAX_DEPTH_FRAMES: usize = 20;
/// 同时混音的远端轨上限（实时路径不扩容）。
pub const MAX_TRACKS: usize = 32;
/// 用户增益范围（0–200%）。
pub const GAIN_MIN: f32 = 0.0;
pub const GAIN_MAX: f32 = 2.0;
/// 限幅目标（dBFS）。
pub const LIMITER_THRESHOLD_DB: f32 = -1.0;
/// drift 容差（帧）：10 ms。
pub const DRIFT_TOLERANCE_FRAMES: i64 = 1;
/// drift 修正最小间隔（主时钟帧数 = 100 × 10 ms = 1 s）。
pub const DRIFT_MIN_INTERVAL_FRAMES: u64 = 100;
/// 单轨 pending 缓冲上限（样本），防止异常网络流把内存撑爆。
pub const PENDING_MAX_SAMPLES: usize = MIX_FRAME_SAMPLES * 8;

/// 混音帧（单声道 48 kHz）。
pub type AudioChunk = [f32; MIX_FRAME_SAMPLES];

/// 五总线（与 `voiceAudioGraph` 的五总线语义一致，§4.5）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum Bus {
    #[default]
    Voice,
    Music,
    Tts,
    Ss,
    Sfx,
}

impl Bus {
    pub const ALL: [Bus; 5] = [Bus::Voice, Bus::Music, Bus::Tts, Bus::Ss, Bus::Sfx];

    pub fn index(self) -> usize {
        match self {
            Bus::Voice => 0,
            Bus::Music => 1,
            Bus::Tts => 2,
            Bus::Ss => 3,
            Bus::Sfx => 4,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Bus::Voice => "voice",
            Bus::Music => "music",
            Bus::Tts => "tts",
            Bus::Ss => "ss",
            Bus::Sfx => "sfx",
        }
    }

    /// 总线名解析（`voice|music|tts|ss|screenshare|share|sfx`，大小写不敏感）。
    ///
    /// 有意不实现 `std::str::FromStr`：非法值由 napi 层映射为 `NAE_INVALID_OPTIONS`，
    /// 调用方需要 `Option` 而不是 `Err` 类型参数化。
    pub fn parse_name(raw: &str) -> Option<Bus> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "voice" => Some(Bus::Voice),
            "music" => Some(Bus::Music),
            "tts" => Some(Bus::Tts),
            "ss" | "screenshare" | "share" => Some(Bus::Ss),
            "sfx" => Some(Bus::Sfx),
            _ => None,
        }
    }
}

/// 轨道标识：参与者身份 + 轨道 SID（LiveKit 在重连后可能重签 SID）。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TrackId {
    pub identity: String,
    pub track_sid: String,
}

impl TrackId {
    pub fn new(identity: impl Into<String>, track_sid: impl Into<String>) -> Self {
        Self {
            identity: identity.into(),
            track_sid: track_sid.into(),
        }
    }
}

/// 轨道元数据（注册时确定，混音路径只读）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackInfo {
    pub id: TrackId,
    /// 轨道名（LiveKit track name；音乐/TTS 身份判定的补充依据）。
    pub name: String,
    pub bus: Bus,
}

/// 每轨运行时增益 / 本地静音（控制线程写，混音回调读原子量）。
#[derive(Debug)]
pub struct TrackGain {
    gain_bits: AtomicU32,
    muted: AtomicBool,
}

impl TrackGain {
    fn new(gain: f32) -> Self {
        Self {
            gain_bits: AtomicU32::new(gain.clamp(GAIN_MIN, GAIN_MAX).to_bits()),
            muted: AtomicBool::new(false),
        }
    }

    pub fn gain(&self) -> f32 {
        f32::from_bits(self.gain_bits.load(Ordering::Relaxed))
    }

    pub fn set_gain(&self, gain: f32) {
        let v = if gain.is_finite() {
            gain.clamp(GAIN_MIN, GAIN_MAX)
        } else {
            1.0
        };
        self.gain_bits.store(v.to_bits(), Ordering::Relaxed);
    }

    pub fn muted(&self) -> bool {
        self.muted.load(Ordering::Relaxed)
    }

    pub fn set_muted(&self, muted: bool) {
        self.muted.store(muted, Ordering::Relaxed);
    }
}

/// 收帧端：下行 poller 用 `push_*` 写入有界队列。
///
/// 队列满时丢最旧（`trim_rx` 与混音端共享同一个通道的消费者视图；只在满时
/// 触发一次竞争性 `try_recv`，最坏多丢一帧，不影响正确性）。
pub struct TrackFeed {
    pub info: TrackInfo,
    tx: Sender<AudioChunk>,
    trim_rx: Receiver<AudioChunk>,
    supplied: Arc<AtomicU64>,
    dropped: Arc<AtomicU64>,
    /// 注册仍有效（注销/替换后为 false）：此后 push 只计 dropped，不再入队。
    ///
    /// 不能依赖通道断开判断——`trim_rx` 与混音端共享同一通道，旧 feed 存活时
    /// 通道保持连接（crossbeam 多消费者语义），注销后 push 仍会成功。
    alive: Arc<AtomicBool>,
    pending: Mutex<Vec<f32>>,
}

impl TrackFeed {
    pub fn info(&self) -> &TrackInfo {
        &self.info
    }

    /// 已送入队列的帧数（drift 控制的供给时钟）。
    pub fn supplied_frames(&self) -> u64 {
        self.supplied.load(Ordering::Relaxed)
    }

    /// 因队列满被丢弃的帧数（诊断）。
    pub fn dropped_frames(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    /// 写入一段 mono 48 kHz 样本；不足一帧的尾巴留待下次（跨包连续）。
    pub fn push_mono(&self, samples: &[f32]) {
        if samples.is_empty() {
            return;
        }
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        pending.extend_from_slice(samples);
        while pending.len() >= MIX_FRAME_SAMPLES {
            let mut chunk = [0.0f32; MIX_FRAME_SAMPLES];
            chunk.copy_from_slice(&pending[..MIX_FRAME_SAMPLES]);
            pending.drain(..MIX_FRAME_SAMPLES);
            self.send_chunk(chunk);
        }
        // 上限保护：异常流（采样率不匹配/重复推送）不得让 pending 无界增长；
        // 只保留最近一帧的尾巴，宁可丢旧也不让延迟无限累积。
        if pending.len() > PENDING_MAX_SAMPLES {
            let keep = MIX_FRAME_SAMPLES;
            let drop_n = pending.len() - keep;
            pending.drain(..drop_n);
            self.dropped
                .fetch_add((drop_n / MIX_FRAME_SAMPLES) as u64, Ordering::Relaxed);
        }
    }

    /// 写入一帧交错 i16（LiveKit `AudioFrame.data`），下混为 mono f32。
    pub fn push_interleaved_i16(&self, data: &[i16], channels: u32) {
        let ch = channels.max(1) as usize;
        if data.is_empty() {
            return;
        }
        let mut mono: Vec<f32> = Vec::with_capacity(data.len() / ch + 1);
        for frame in data.chunks_exact(ch) {
            let sum: f32 = frame.iter().map(|v| *v as f32 / 32768.0).sum();
            mono.push(sum / ch as f32);
        }
        self.push_mono(&mono);
    }

    fn send_chunk(&self, chunk: AudioChunk) {
        if !self.alive.load(Ordering::Relaxed) {
            // 已注销（TrackUnsubscribed/ParticipantDisconnected）：poller 在途帧只计丢弃。
            self.dropped.fetch_add(1, Ordering::Relaxed);
            self.supplied.fetch_add(1, Ordering::Relaxed);
            return;
        }
        match self.tx.try_send(chunk) {
            Ok(()) => {}
            Err(TrySendError::Full(chunk)) => {
                // 满：丢最旧，再尝试一次（§4.3 drop-on-latency = true）。
                let _ = self.trim_rx.try_recv();
                self.dropped.fetch_add(1, Ordering::Relaxed);
                if self.tx.try_send(chunk).is_err() {
                    self.dropped.fetch_add(1, Ordering::Relaxed);
                }
            }
            Err(TrySendError::Disconnected(_)) => {
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
        }
        self.supplied.fetch_add(1, Ordering::Relaxed);
    }
}

/// drift 补偿决策（每轨每混音帧最多一次）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DriftCorrection {
    None,
    /// 供给快于主时钟：丢弃一帧（防止延迟累积）。
    DropOne,
    /// 供给慢于主时钟：本 tick 不消费（等效插入一帧静音）。
    InsertOne,
}

/// 主时钟（混音帧序号）与供给时钟（已送入帧数）的偏差控制器。
#[derive(Debug, Default)]
pub struct DriftController {
    baseline: Option<(u64, u64)>,
    last_correction: Option<u64>,
    corrections: u64,
}

impl DriftController {
    pub fn corrections(&self) -> u64 {
        self.corrections
    }

    pub fn observe(&mut self, master_frame: u64, supplied_frames: u64) -> DriftCorrection {
        let (m0, s0) = match self.baseline {
            Some(v) => v,
            None => {
                self.baseline = Some((master_frame, supplied_frames));
                return DriftCorrection::None;
            }
        };
        let drift = (supplied_frames as i64 - s0 as i64) - (master_frame as i64 - m0 as i64);
        if drift.abs() <= DRIFT_TOLERANCE_FRAMES {
            return DriftCorrection::None;
        }
        // 每秒最多修正 1 帧（§4.3-4）。
        if let Some(last) = self.last_correction {
            if master_frame.saturating_sub(last) < DRIFT_MIN_INTERVAL_FRAMES {
                return DriftCorrection::None;
            }
        }
        self.last_correction = Some(master_frame);
        self.corrections += 1;
        // 重新对表：一次修正后不允许残余 drift 立即再次触发。
        self.baseline = Some((master_frame, supplied_frames));
        if drift > 0 {
            DriftCorrection::DropOne
        } else {
            DriftCorrection::InsertOne
        }
    }
}

/// soft-knee 限幅器（§4.5：目标 -1 dBFS 起，软拐点）。
///
/// 低于拐点严格线性（bit-exact 直通）；高于拐点用 `knee + d·(1−e^(−(a−knee)/d))`
/// 渐近到 threshold，处处连续且一阶连续，输出恒小于 threshold（不可能削到 1.0）。
#[derive(Debug, Clone, Copy)]
pub struct SoftLimiter {
    threshold: f32,
    knee: f32,
}

/// 软拐点相对 threshold 的线性比例（0.75 ≈ threshold 下方 2.5 dB）。
///
/// 拐点必须在正常节目电平之上：若取 0.5（−7 dBFS），-6 dBFS 的人声也会被
/// 持续压缩 2%，限幅器变成压缩器且破坏路由/电平单测的直通假设。
const KNEE_RATIO: f32 = 0.75;

impl SoftLimiter {
    pub fn new(threshold_db: f32) -> Self {
        let threshold = 10f32
            .powf(threshold_db / 20.0)
            .clamp(0.1, 1.0);
        Self {
            threshold,
            knee: threshold * KNEE_RATIO,
        }
    }

    pub fn threshold(&self) -> f32 {
        self.threshold
    }

    pub fn process(&self, x: f32) -> f32 {
        if !x.is_finite() {
            return 0.0;
        }
        let a = x.abs();
        if a <= self.knee {
            return x;
        }
        let d = (self.threshold - self.knee).max(1e-6);
        let y = self.knee + d * (1.0 - (-(a - self.knee) / d).exp());
        if x.is_sign_negative() {
            -y
        } else {
            y
        }
    }
}

impl Default for SoftLimiter {
    fn default() -> Self {
        Self::new(LIMITER_THRESHOLD_DB)
    }
}

/// 混音计数器（原子量，napi 读取不加锁）。
#[derive(Debug)]
pub struct MixCounters {
    frames_mixed: AtomicU64,
    chunks_received: AtomicU64,
    frames_underrun: AtomicU64,
    drift_corrections: AtomicU64,
    lock_misses: AtomicU64,
    tracks_registered: AtomicU64,
    tracks_current: AtomicU64,
    max_depth_frames: AtomicU64,
}

impl Default for MixCounters {
    fn default() -> Self {
        Self::new()
    }
}

impl MixCounters {
    pub fn new() -> Self {
        Self {
            frames_mixed: AtomicU64::new(0),
            chunks_received: AtomicU64::new(0),
            frames_underrun: AtomicU64::new(0),
            drift_corrections: AtomicU64::new(0),
            lock_misses: AtomicU64::new(0),
            tracks_registered: AtomicU64::new(0),
            tracks_current: AtomicU64::new(0),
            max_depth_frames: AtomicU64::new(0),
        }
    }
}

/// 一次混音帧的结果（诊断；不参与音频决策）。
#[derive(Debug, Clone, Copy, Default)]
pub struct MixFrameReport {
    /// 本帧实际消费到的轨道帧数。
    pub chunks: u32,
    /// 本帧供给不足的轨道数（该轨按静音处理，不阻塞其它轨）。
    pub underruns: u32,
    /// drift 插入的静音帧数（0/1）。
    pub inserted: u32,
    /// 本帧峰值（限幅后）。
    pub peak: f32,
    /// `true` = 混音锁被占用，本帧输出静音（try_lock 不等待）。
    pub lock_miss: bool,
}

/// 混音统计快照。
#[derive(Debug, Clone, Default)]
pub struct MixerStatsSnapshot {
    pub frames_mixed: u64,
    pub chunks_received: u64,
    pub frames_underrun: u64,
    pub drift_corrections: u64,
    pub lock_misses: u64,
    pub tracks_registered: u64,
    pub tracks_current: u64,
    pub max_depth_frames: u64,
    pub limiter_threshold: f32,
}

/// 单轨诊断快照。
#[derive(Debug, Clone)]
pub struct MixTrackSnapshot {
    pub identity: String,
    pub track_sid: String,
    pub name: String,
    pub bus: Bus,
    pub gain: f32,
    pub muted: bool,
    pub queued_frames: usize,
    pub underruns: u64,
    pub drift_corrections: u64,
}

struct MixerTrack {
    info: TrackInfo,
    rx: Receiver<AudioChunk>,
    gain: Arc<TrackGain>,
    drift: DriftController,
    supplied: Arc<AtomicU64>,
    alive: Arc<AtomicBool>,
    underruns: u64,
    dead: bool,
}

struct MixerCore {
    tracks: Vec<MixerTrack>,
    levels: LevelBank,
    limiter: SoftLimiter,
    frame_index: u64,
}

impl MixerCore {
    fn new() -> Self {
        Self {
            // 预分配：实时路径不扩容（MAX_TRACKS 之外的轨道在注册时被拒绝）。
            tracks: Vec::with_capacity(MAX_TRACKS),
            levels: LevelBank::new(),
            limiter: SoftLimiter::default(),
            frame_index: 0,
        }
    }

    fn mix_frame(
        &mut self,
        out: &mut AudioChunk,
        bus_gain: &[AtomicU32; 5],
        bus_muted: &[AtomicBool; 5],
        counters: &MixCounters,
    ) -> MixFrameReport {
        out.fill(0.0);
        let master = self.frame_index;
        self.frame_index = self.frame_index.wrapping_add(1);
        let mut report = MixFrameReport::default();
        let mut max_depth = 0usize;

        for track in self.tracks.iter_mut() {
            let bus_index = track.info.bus.index();
            let bg = f32::from_bits(bus_gain[bus_index].load(Ordering::Relaxed));
            let bus_muted = bus_muted[bus_index].load(Ordering::Relaxed);
            let user_gain = track.gain.gain();
            let muted = bus_muted || track.gain.muted() || user_gain == 0.0;

            max_depth = max_depth.max(track.rx.len());

            match track
                .drift
                .observe(master, track.supplied.load(Ordering::Relaxed))
            {
                DriftCorrection::DropOne => {
                    let _ = track.rx.try_recv();
                    counters.drift_corrections.fetch_add(1, Ordering::Relaxed);
                }
                DriftCorrection::InsertOne => {
                    counters.drift_corrections.fetch_add(1, Ordering::Relaxed);
                    report.inserted += 1;
                    continue;
                }
                DriftCorrection::None => {}
            }

            match track.rx.try_recv() {
                Ok(chunk) => {
                    if muted {
                        // 静音仍消费（保持时间轴），但电平必须为 0。
                        self.levels
                            .add_user_scaled(&track.info.id.identity, &chunk, 0.0);
                        self.levels.add_bus_scaled(track.info.bus, &chunk, 0.0);
                    } else {
                        let bus_scale = user_gain * bg;
                        for (o, s) in out.iter_mut().zip(chunk.iter()) {
                            *o += *s * bus_scale;
                        }
                        self.levels
                            .add_user_scaled(&track.info.id.identity, &chunk, user_gain);
                        self.levels.add_bus_scaled(track.info.bus, &chunk, bus_scale);
                    }
                    report.chunks += 1;
                    counters.chunks_received.fetch_add(1, Ordering::Relaxed);
                }
                Err(TryRecvError::Empty) => {
                    track.underruns += 1;
                    report.underruns += 1;
                    counters.frames_underrun.fetch_add(1, Ordering::Relaxed);
                }
                Err(TryRecvError::Disconnected) => {
                    track.dead = true;
                }
            }
        }
        self.tracks.retain(|t| !t.dead);

        // 限幅（逐样本纯函数）。
        for s in out.iter_mut() {
            *s = self.limiter.process(*s);
            let a = s.abs();
            if a > report.peak {
                report.peak = a;
            }
        }

        counters.frames_mixed.fetch_add(1, Ordering::Relaxed);
        counters
            .max_depth_frames
            .fetch_max(max_depth as u64, Ordering::Relaxed);
        counters
            .tracks_current
            .store(self.tracks.len() as u64, Ordering::Relaxed);
        report
    }
}

/// 混音器：控制线程注册/调参，cpal 输出回调 `try_lock` 混音。
/// 每用户控制偏好：跨轨道重订阅/重连保留（重连后音量不得跳回 100%）。
#[derive(Debug, Clone, Copy)]
struct UserPrefs {
    gain: f32,
    muted: bool,
}

impl Default for UserPrefs {
    fn default() -> Self {
        Self {
            gain: 1.0,
            muted: false,
        }
    }
}

pub struct Mixer {
    core: Mutex<MixerCore>,
    /// 用户偏好（控制线程读写；锁序：`core` → `user_prefs`，与 `register_track` 一致）。
    user_prefs: Mutex<HashMap<String, UserPrefs>>,
    bus_gain: [AtomicU32; 5],
    bus_muted: [AtomicBool; 5],
    counters: Arc<MixCounters>,
}

impl Default for Mixer {
    fn default() -> Self {
        Self::new()
    }
}

impl Mixer {
    pub fn new() -> Self {
        Self {
            core: Mutex::new(MixerCore::new()),
            user_prefs: Mutex::new(HashMap::new()),
            bus_gain: std::array::from_fn(|_| AtomicU32::new(1.0f32.to_bits())),
            bus_muted: std::array::from_fn(|_| AtomicBool::new(false)),
            counters: Arc::new(MixCounters::new()),
        }
    }

    pub fn counters(&self) -> Arc<MixCounters> {
        Arc::clone(&self.counters)
    }

    fn lock_core(&self) -> MutexGuard<'_, MixerCore> {
        self.core.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 注册一条远端轨；超过 [`MAX_TRACKS`] 返回 `None`（不静默丢轨）。
    /// 同 ID 重复注册时先移除旧轨（重连后同一 track 重新订阅）。
    pub fn register_track(&self, info: TrackInfo) -> Option<Arc<TrackFeed>> {
        let mut core = self.lock_core();
        if let Some(pos) = core.tracks.iter().position(|t| t.info.id == info.id) {
            // 旧注册（重订阅/重连）立即失效：在途 poller 的 push 只计 dropped。
            core.tracks[pos].alive.store(false, Ordering::Relaxed);
            core.tracks.remove(pos);
        }
        if core.tracks.len() >= MAX_TRACKS {
            core.levels.remove_user(&info.id.identity);
            return None;
        }
        let prefs = self
            .user_prefs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&info.id.identity)
            .copied()
            .unwrap_or_default();
        let (tx, rx) = bounded::<AudioChunk>(MAX_DEPTH_FRAMES);
        let trim_rx = rx.clone();
        let gain = Arc::new(TrackGain::new(prefs.gain));
        gain.set_muted(prefs.muted);
        let supplied = Arc::new(AtomicU64::new(0));
        let dropped = Arc::new(AtomicU64::new(0));
        let alive = Arc::new(AtomicBool::new(true));
        core.levels.ensure_user(&info.id.identity);
        core.tracks.push(MixerTrack {
            info: info.clone(),
            rx,
            gain,
            drift: DriftController::default(),
            supplied: Arc::clone(&supplied),
            alive: Arc::clone(&alive),
            underruns: 0,
            dead: false,
        });
        self.counters.tracks_registered.fetch_add(1, Ordering::Relaxed);
        self.counters
            .tracks_current
            .store(core.tracks.len() as u64, Ordering::Relaxed);
        Some(Arc::new(TrackFeed {
            info,
            tx,
            trim_rx,
            supplied,
            dropped,
            alive,
            pending: Mutex::new(Vec::with_capacity(MIX_FRAME_SAMPLES * 2)),
        }))
    }

    /// 注销一条轨（TrackUnsubscribed / ParticipantDisconnected）。
    pub fn unregister_track(&self, id: &TrackId) -> bool {
        let mut core = self.lock_core();
        let before = core.tracks.len();
        for t in core.tracks.iter().filter(|t| &t.info.id == id) {
            t.alive.store(false, Ordering::Relaxed);
        }
        core.tracks.retain(|t| &t.info.id != id);
        let removed = core.tracks.len() != before;
        if removed {
            // 该身份可能仍有其它轨（屏幕共享音频 + 麦克风）：只在无轨时移除电平条目。
            let still_exists = core
                .tracks
                .iter()
                .any(|t| t.info.id.identity == id.identity);
            if !still_exists {
                core.levels.remove_user(&id.identity);
            }
        }
        self.counters
            .tracks_current
            .store(core.tracks.len() as u64, Ordering::Relaxed);
        removed
    }

    /// 清空全部轨（Disconnected / 停止）。
    pub fn clear_tracks(&self) {
        let mut core = self.lock_core();
        for t in core.tracks.iter() {
            t.alive.store(false, Ordering::Relaxed);
        }
        core.tracks.clear();
        // 重建电平库：清空旧身份条目（不保留上一会话的"幽灵用户"）。
        core.levels = LevelBank::new();
        self.counters.tracks_current.store(0, Ordering::Relaxed);
    }

    /// 设置某身份所有轨道的用户增益（0–2.0），返回命中的轨道数。
    ///
    /// 偏好同时记入 `user_prefs`：该用户之后重新订阅（重连/切设备）的轨道
    /// 注册时直接带上该增益，音量不会跳回 100%。
    pub fn set_user_gain(&self, identity: &str, gain: f32) -> usize {
        let v = if gain.is_finite() {
            gain.clamp(GAIN_MIN, GAIN_MAX)
        } else {
            1.0
        };
        let core = self.lock_core();
        self.user_prefs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(identity.to_string())
            .or_default()
            .gain = v;
        let mut hit = 0;
        for t in core.tracks.iter() {
            if t.info.id.identity == identity {
                t.gain.set_gain(v);
                hit += 1;
            }
        }
        hit
    }

    /// 设置某身份所有轨道的本地静音，返回命中的轨道数（偏好同样跨重订阅保留）。
    pub fn set_user_muted(&self, identity: &str, muted: bool) -> usize {
        let core = self.lock_core();
        self.user_prefs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(identity.to_string())
            .or_default()
            .muted = muted;
        let mut hit = 0;
        for t in core.tracks.iter() {
            if t.info.id.identity == identity {
                t.gain.set_muted(muted);
                hit += 1;
            }
        }
        hit
    }

    pub fn set_bus_gain(&self, bus: Bus, gain: f32) {
        let v = if gain.is_finite() {
            gain.clamp(GAIN_MIN, GAIN_MAX)
        } else {
            1.0
        };
        self.bus_gain[bus.index()].store(v.to_bits(), Ordering::Relaxed);
    }

    pub fn bus_gain(&self, bus: Bus) -> f32 {
        f32::from_bits(self.bus_gain[bus.index()].load(Ordering::Relaxed))
    }

    pub fn set_bus_muted(&self, bus: Bus, muted: bool) {
        self.bus_muted[bus.index()].store(muted, Ordering::Relaxed);
    }

    pub fn bus_muted(&self, bus: Bus) -> bool {
        self.bus_muted[bus.index()].load(Ordering::Relaxed)
    }

    /// 实时拉取一帧混音结果。`try_lock` 失败时输出静音并计数，**绝不等待**。
    pub fn mix_frame(&self, out: &mut AudioChunk) -> MixFrameReport {
        match self.core.try_lock() {
            Ok(mut core) => core.mix_frame(out, &self.bus_gain, &self.bus_muted, &self.counters),
            Err(TryLockError::Poisoned(e)) => {
                // 中毒：恢复内部状态继续出声（音频线程不得 panic）。
                let mut core = e.into_inner();
                core.mix_frame(out, &self.bus_gain, &self.bus_muted, &self.counters)
            }
            Err(TryLockError::WouldBlock) => {
                self.counters.lock_misses.fetch_add(1, Ordering::Relaxed);
                out.fill(0.0);
                MixFrameReport {
                    lock_miss: true,
                    ..Default::default()
                }
            }
        }
    }

    /// 取走电平窗口（控制线程/1 Hz）。
    pub fn take_levels(&self) -> LevelsSnapshot {
        let mut core = self.lock_core();
        core.levels.take_all()
    }

    pub fn stats(&self) -> MixerStatsSnapshot {
        MixerStatsSnapshot {
            frames_mixed: self.counters.frames_mixed.load(Ordering::Relaxed),
            chunks_received: self.counters.chunks_received.load(Ordering::Relaxed),
            frames_underrun: self.counters.frames_underrun.load(Ordering::Relaxed),
            drift_corrections: self.counters.drift_corrections.load(Ordering::Relaxed),
            lock_misses: self.counters.lock_misses.load(Ordering::Relaxed),
            tracks_registered: self.counters.tracks_registered.load(Ordering::Relaxed),
            tracks_current: self.counters.tracks_current.load(Ordering::Relaxed),
            max_depth_frames: self.counters.max_depth_frames.load(Ordering::Relaxed),
            limiter_threshold: SoftLimiter::default().threshold(),
        }
    }

    /// 每轨诊断快照（控制线程）。
    pub fn track_snapshots(&self) -> Vec<MixTrackSnapshot> {
        let core = self.lock_core();
        core.tracks
            .iter()
            .map(|t| MixTrackSnapshot {
                identity: t.info.id.identity.clone(),
                track_sid: t.info.id.track_sid.clone(),
                name: t.info.name.clone(),
                bus: t.info.bus,
                gain: t.gain.gain(),
                muted: t.gain.muted(),
                queued_frames: t.rx.len(),
                underruns: t.underruns,
                drift_corrections: t.drift.corrections(),
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(identity: &str, sid: &str, bus: Bus) -> TrackInfo {
        TrackInfo {
            id: TrackId::new(identity, sid),
            name: sid.to_string(),
            bus,
        }
    }

    fn constant(v: f32) -> AudioChunk {
        [v; MIX_FRAME_SAMPLES]
    }

    #[test]
    fn bus_names_round_trip() {
        for b in Bus::ALL {
            assert_eq!(Bus::parse_name(b.as_str()), Some(b));
        }
        assert_eq!(Bus::parse_name("screenshare"), Some(Bus::Ss));
        assert_eq!(Bus::parse_name("nope"), None);
        // index 与 ALL 顺序必须一致
        for (i, b) in Bus::ALL.iter().enumerate() {
            assert_eq!(b.index(), i);
        }
    }

    #[test]
    fn soft_limiter_is_linear_below_knee_and_bounded_above() {
        let lim = SoftLimiter::default();
        let knee = lim.threshold() * KNEE_RATIO;
        // 拐点以下严格直通（bit-exact）；含正常节目电平 0.5（不应被压缩）。
        for x in [-0.5f32, -0.3, -0.1, 0.0, 0.1, 0.5, knee] {
            assert_eq!(lim.process(x), x);
        }
        // 拐点以上有界（不超过 threshold < 1.0；极端输入下 f32 会精确等于 threshold）
        for x in [knee + 0.01, 0.85, 1.0, 5.0, 1000.0] {
            let y = lim.process(x);
            assert!(y > 0.0 && y <= lim.threshold(), "x={x} y={y}");
            assert!((lim.process(-x) + y).abs() < 1e-6, "奇对称");
        }
        assert_eq!(lim.process(f32::NAN), 0.0);
        assert_eq!(lim.process(f32::INFINITY), 0.0);
        // 单调不减
        let mut prev = f32::NEG_INFINITY;
        for i in 0..1000 {
            let x = i as f32 / 100.0;
            let y = lim.process(x);
            assert!(y >= prev - 1e-6);
            prev = y;
        }
    }

    #[test]
    fn drift_controller_rate_limits_and_resets_baseline() {
        let mut d = DriftController::default();
        // 首帧建基线
        assert_eq!(d.observe(0, 0), DriftCorrection::None);
        // 供给快 3 帧 → 丢一帧
        assert_eq!(d.observe(10, 13), DriftCorrection::DropOne);
        assert_eq!(d.corrections(), 1);
        // 1 秒内再次漂移不修正（每秒最多 1 帧）
        assert_eq!(d.observe(20, 25), DriftCorrection::None);
        // 超过 100 帧后可再次修正；基线已重置，累计 drift 重新计算
        assert_eq!(d.observe(110, 118), DriftCorrection::DropOne);
        assert_eq!(d.corrections(), 2);
        // 负漂移 → 插入
        assert_eq!(d.observe(220, 220), DriftCorrection::InsertOne);
        assert_eq!(d.corrections(), 3);
    }

    #[test]
    fn drift_within_tolerance_never_corrects() {
        let mut d = DriftController::default();
        d.observe(0, 100);
        for i in 1..1000 {
            let correction = d.observe(i, 100 + i);
            assert_eq!(correction, DriftCorrection::None, "i={i}");
        }
        assert_eq!(d.corrections(), 0);
    }

    #[test]
    fn feed_assembles_partial_packets_across_pushes() {
        let mixer = Mixer::new();
        let feed = mixer
            .register_track(info("alice", "TR_1", Bus::Voice))
            .unwrap();
        feed.push_mono(&[0.25f32; 300]);
        assert_eq!(feed.supplied_frames(), 0, "不足一帧不得送出");
        feed.push_mono(&[0.25f32; 180]);
        assert_eq!(feed.supplied_frames(), 1);
        feed.push_mono(&[0.5f32; 960]);
        assert_eq!(feed.supplied_frames(), 3);
    }

    #[test]
    fn feed_drops_oldest_when_queue_full() {
        let mixer = Mixer::new();
        let feed = mixer
            .register_track(info("alice", "TR_1", Bus::Voice))
            .unwrap();
        // 不消费，连续灌 25 帧（队列上限 20）
        for i in 0..25 {
            feed.push_mono(&[i as f32; MIX_FRAME_SAMPLES]);
        }
        assert!(feed.dropped_frames() >= 5, "必须丢最旧 5 帧以上");
        // 第一帧必须是第 5 帧（0..4 被裁掉）
        let mut out = constant(0.0);
        let report = mixer.mix_frame(&mut out);
        assert_eq!(report.chunks, 1);
        // 未限幅前输出 5.0（gain=1），限幅后必须落在 (0, threshold]
        // （极端输入下 f32 的 exp 下溢会让输出精确等于 threshold）
        assert!(out[0] > 0.0);
        assert!(out[0] <= SoftLimiter::default().threshold());
    }

    #[test]
    fn mix_sums_gain_and_respects_mutes() {
        let mixer = Mixer::new();
        let a = mixer
            .register_track(info("alice", "TR_1", Bus::Voice))
            .unwrap();
        let b = mixer
            .register_track(info("bob", "TR_2", Bus::Tts))
            .unwrap();
        a.push_mono(&constant(0.1));
        b.push_mono(&constant(0.2));
        let mut out = constant(0.0);
        let report = mixer.mix_frame(&mut out);
        assert_eq!(report.chunks, 2);
        assert!((out[0] - 0.3).abs() < 1e-6, "out={}", out[0]);
    }

    #[test]
    fn user_mute_and_gain_only_affect_that_user() {
        let mixer = Mixer::new();
        let a = mixer
            .register_track(info("alice", "TR_1", Bus::Voice))
            .unwrap();
        let b = mixer
            .register_track(info("bob", "TR_2", Bus::Voice))
            .unwrap();
        assert_eq!(mixer.set_user_gain("alice", 0.5), 1);
        assert_eq!(mixer.set_user_muted("bob", true), 1);
        a.push_mono(&constant(0.4));
        b.push_mono(&constant(0.2));
        let mut out = constant(0.0);
        mixer.mix_frame(&mut out);
        assert!((out[0] - 0.2).abs() < 1e-6, "alice*0.5 + bob(mute)");
        // 电平：mute 的 bob 必须为 0
        let (_, users) = mixer.take_levels();
        let bob = users.iter().find(|(k, _)| k == "bob").unwrap().1;
        assert_eq!(bob.peak, 0.0);
    }

    #[test]
    fn bus_gain_and_mute_are_independent() {
        let mixer = Mixer::new();
        let a = mixer
            .register_track(info("alice", "TR_1", Bus::Music))
            .unwrap();
        let b = mixer
            .register_track(info("bob", "TR_2", Bus::Voice))
            .unwrap();
        mixer.set_bus_gain(Bus::Music, 0.5);
        mixer.set_bus_muted(Bus::Voice, true);
        a.push_mono(&constant(0.4));
        b.push_mono(&constant(0.4));
        let mut out = constant(0.0);
        mixer.mix_frame(&mut out);
        assert!((out[0] - 0.2).abs() < 1e-6, "music 0.4*0.5，voice 被总线静音");
        assert_eq!(mixer.bus_gain(Bus::Music), 0.5);
        assert!(mixer.bus_muted(Bus::Voice));
        // 还原总线状态，避免影响其它用例（同一实例）
        mixer.set_bus_muted(Bus::Voice, false);
        mixer.set_bus_gain(Bus::Music, 1.0);
    }

    #[test]
    fn underrun_counts_per_track_and_does_not_block_others() {
        let mixer = Mixer::new();
        let a = mixer
            .register_track(info("alice", "TR_1", Bus::Voice))
            .unwrap();
        let b = mixer
            .register_track(info("bob", "TR_2", Bus::Music))
            .unwrap();
        b.push_mono(&constant(0.3));
        let mut out = constant(0.0);
        let report = mixer.mix_frame(&mut out);
        assert_eq!(report.chunks, 1);
        assert_eq!(report.underruns, 1, "alice 无数据只影响她自己");
        assert!((out[0] - 0.3).abs() < 1e-6);
        let _ = a;
        assert_eq!(mixer.stats().frames_underrun, 1);
    }

    #[test]
    fn limiter_prevents_clipping_with_many_loud_tracks() {
        let mixer = Mixer::new();
        let mut feeds = Vec::new();
        for i in 0..4 {
            let f = mixer
                .register_track(info(&format!("u{i}"), &format!("TR_{i}"), Bus::Voice))
                .unwrap();
            f.push_mono(&constant(0.9));
            feeds.push(f);
        }
        let mut out = constant(0.0);
        mixer.mix_frame(&mut out);
        let peak = out.iter().fold(0.0f32, |a, s| a.max(s.abs()));
        assert!(peak < 1.0, "限幅后不得削顶，peak={peak}");
        assert!(peak <= SoftLimiter::default().threshold() + 1e-6);
        let _ = feeds;
    }

    #[test]
    fn user_gain_survives_track_resubscription() {
        let mixer = Mixer::new();
        // 轨道尚未出现时设置：只记偏好，命中 0 条。
        assert_eq!(mixer.set_user_gain("alice", 0.5), 0);
        let feed = mixer
            .register_track(info("alice", "TR_1", Bus::Voice))
            .unwrap();
        feed.push_mono(&[0.4f32; MIX_FRAME_SAMPLES]);
        let mut out = constant(0.0);
        mixer.mix_frame(&mut out);
        assert!(
            (out[0] - 0.2).abs() < 1e-6,
            "注册时必须带上已保存的 0.5 增益，out={}",
            out[0]
        );
        // 重连重订阅（同身份、新 track sid）不得把音量打回 100%。
        mixer.unregister_track(&TrackId::new("alice", "TR_1"));
        let feed2 = mixer
            .register_track(info("alice", "TR_2", Bus::Voice))
            .unwrap();
        feed2.push_mono(&[0.4f32; MIX_FRAME_SAMPLES]);
        mixer.mix_frame(&mut out);
        assert!((out[0] - 0.2).abs() < 1e-6, "重订阅后增益丢失: {}", out[0]);
    }

    #[test]
    fn user_mute_survives_track_resubscription_and_can_be_cleared() {
        let mixer = Mixer::new();
        assert_eq!(mixer.set_user_muted("alice", true), 0);
        let feed = mixer
            .register_track(info("alice", "TR_1", Bus::Voice))
            .unwrap();
        feed.push_mono(&[0.4f32; MIX_FRAME_SAMPLES]);
        let mut out = constant(0.0);
        mixer.mix_frame(&mut out);
        assert_eq!(out[0], 0.0, "偏好静音必须在新轨道上生效");
        // 解除静音后立即可听
        assert_eq!(mixer.set_user_muted("alice", false), 1);
        feed.push_mono(&[0.4f32; MIX_FRAME_SAMPLES]);
        mixer.mix_frame(&mut out);
        assert!((out[0] - 0.4).abs() < 1e-6);
        // 重订阅仍保持解除后的状态
        mixer.unregister_track(&TrackId::new("alice", "TR_1"));
        let feed2 = mixer
            .register_track(info("alice", "TR_2", Bus::Voice))
            .unwrap();
        feed2.push_mono(&[0.4f32; MIX_FRAME_SAMPLES]);
        mixer.mix_frame(&mut out);
        assert!((out[0] - 0.4).abs() < 1e-6);
    }

    #[test]
    fn unregister_stops_receiving_and_counts_tracks() {
        let mixer = Mixer::new();
        let id = TrackId::new("alice", "TR_1");
        let feed = mixer
            .register_track(TrackInfo {
                id: id.clone(),
                name: "mic".into(),
                bus: Bus::Voice,
            })
            .unwrap();
        assert_eq!(mixer.stats().tracks_current, 1);
        assert!(mixer.unregister_track(&id));
        assert_eq!(mixer.stats().tracks_current, 0);
        // 注销后 push 仍安全（接收端已断开，计入 dropped）
        feed.push_mono(&constant(0.1));
        assert!(feed.dropped_frames() >= 1);
        assert!(!mixer.unregister_track(&id), "重复注销返回 false");
    }

    #[test]
    fn register_replaces_same_track_id() {
        let mixer = Mixer::new();
        let info1 = info("alice", "TR_1", Bus::Voice);
        let _first = mixer.register_track(info1.clone()).unwrap();
        let _second = mixer.register_track(info1).unwrap();
        assert_eq!(mixer.stats().tracks_current, 1, "同 ID 重订阅必须替换旧轨");
    }

    #[test]
    fn max_tracks_is_enforced_without_silent_drop_of_existing() {
        let mixer = Mixer::new();
        for i in 0..MAX_TRACKS {
            assert!(mixer
                .register_track(info(&format!("u{i}"), &format!("TR_{i}"), Bus::Voice))
                .is_some());
        }
        assert!(mixer
            .register_track(info("overflow", "TR_X", Bus::Voice))
            .is_none());
        assert_eq!(mixer.stats().tracks_current, MAX_TRACKS as u64);
    }

    #[test]
    fn interleaved_stereo_i16_downmixes_to_mono() {
        let mixer = Mixer::new();
        let feed = mixer
            .register_track(info("alice", "TR_1", Bus::Voice))
            .unwrap();
        // 2 声道，480 帧：左 16384（0.5）、右 -16384（-0.5）→ 平均 0
        let mut data = Vec::with_capacity(960);
        for _ in 0..480 {
            data.push(16384i16);
            data.push(-16384i16);
        }
        feed.push_interleaved_i16(&data, 2);
        assert_eq!(feed.supplied_frames(), 1);
        let mut out = constant(1.0);
        mixer.mix_frame(&mut out);
        assert!(out.iter().all(|v| v.abs() < 1e-3), "左右相消必须为 0");
    }

    #[test]
    fn non_finite_input_does_not_poison_output() {
        let mixer = Mixer::new();
        let feed = mixer
            .register_track(info("alice", "TR_1", Bus::Voice))
            .unwrap();
        feed.push_mono(&[f32::NAN; MIX_FRAME_SAMPLES]);
        let mut out = constant(0.0);
        mixer.mix_frame(&mut out);
        assert!(out.iter().all(|v| v.is_finite() && *v == 0.0));
    }

    #[test]
    fn try_lock_contention_outputs_silence_and_counts() {
        let mixer = Mixer::new();
        let feed = mixer
            .register_track(info("alice", "TR_1", Bus::Voice))
            .unwrap();
        feed.push_mono(&constant(0.5));
        // 手动持锁模拟控制线程临界区
        let guard = mixer.core.lock().unwrap();
        let mut out = constant(0.7);
        let report = mixer.mix_frame(&mut out);
        assert!(report.lock_miss);
        assert!(out.iter().all(|v| *v == 0.0), "拿不到锁时必须输出静音");
        drop(guard);
        assert_eq!(mixer.stats().lock_misses, 1);
        // 下一帧正常
        let mut out2 = constant(0.0);
        let r2 = mixer.mix_frame(&mut out2);
        assert!(!r2.lock_miss);
        assert!((out2[0] - 0.5).abs() < 1e-6);
    }
}
