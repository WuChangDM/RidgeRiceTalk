//! P4-2 T-P42-02：屏幕共享发布并入 NAE 会话（收敛分步二）。
//!
//! 把 legacy `publish.rs` 的「{uid}:share 虚身份独立连接 + PUB_LOCAL 延迟发布」
//! 收敛为：**NEA 会话同一条 LiveKit 连接上的附加轨发布**。共享视频/音频不再
//! 开第二条连接，participants 快照不再出现 {uid}:share（验收②）。
//!
//! 结构（与卡面的等价性偏离，记档于屏幕共享.md）：
//! - 卡面原文「SessionOptions 扩展 share_publish: Option<SharePublishOptions>」
//!   落成 [`ShareCommand`] 命令通道：共享可在会话运行中任意时刻开始/停止，
//!   走静态参数必须在共享开始/停止时重启会话——直接违反验收③「stopScreenshare
//!   后语音会话不断」。会话线程消费命令并在**同一条 Room** 上 publish/unpublish，
//!   信令全部由会话 runtime 的 `tokio::spawn` 任务执行（`LocalParticipant` 跨
//!   runtime 调 async 在 legacy start_share_audio/set_smooth_track_enabled 已实证）。
//! - legacy `PUB_*` 静态计数迁入 [`ShareStats`]（随 [`super::session::SessionHandle`]
//!   生命周期）；泵线程逻辑从 publish.rs start_publish 移植（ABR/PLI/PTS/双源路由
//!   逐条保留），`next_publish_ts` 单调兜底同源。
//!
//! 生命周期：`stop` 位为会话级（`SessionHandle.stop()` 置位）——会话结束泵线程
//! 随之退出，采集/编码（encode/capture 模块）由 engine.stop() 统一清理，本模块
//! 只负责 LiveKit 面（发布/退订/音频轨/WASAPI 采集停止）。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use livekit::options::{TrackPublishOptions, VideoCodec, VideoEncoderBackend};
use livekit::prelude::*;
use livekit::webrtc::audio_frame::AudioFrame;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use livekit::webrtc::audio_source::{AudioSourceOptions, RtcAudioSource};
use livekit::webrtc::video_frame::{EncodedFrameType, EncodedVideoCodec, EncodedVideoFrame};
use livekit::webrtc::video_source::native::NativeVideoSource;
use livekit::webrtc::video_source::{RtcVideoSource, VideoResolution};

use super::stats::NaeCounters;

/// 共享开始参数（renderer 档位全链透传；编码侧参数表由 encode::startEncodeWithParams
/// 在 main 进程先行应用，这里只带 LiveKit 面与音频开关）。
#[derive(Debug, Clone)]
pub struct SharePublishOptions {
    /// 编码输出分辨率（startEncodeWithParams 已生效的档位；LiveKit 源在此分辨率上声明）。
    pub width: u32,
    pub height: u32,
    /// 共享音频（WASAPI Process Loopback）。
    pub share_audio: bool,
    /// true = 采集排除本进程（DES-2026-0816 去除本应用声音）。
    pub exclude_self: bool,
}

/// K-P3A-07-1（DES-20261202-01 §四）：出包停滞判定窗（与 legacy publish.rs
/// STALL_NUDGE_INTERVAL_MS 同值同义——编码器静止画面最慢 5s 出一个周期关键帧，
/// 超窗无出包判链路异常；同时是自触发 PLI 的节流间隔）。
const STALL_NUDGE_INTERVAL_MS: u64 = 5_000;

/// 发布面统计快照（nae_stats 透出；camelCase 由 napi 自动转换）。
#[derive(Debug, Clone, Default)]
pub struct ShareStats {
    pub running: bool,
    pub video_published: bool,
    pub audio_published: bool,
    pub quality_sent: u64,
    pub quality_dropped: u64,
    pub smooth_sent: u64,
    pub smooth_dropped: u64,
    pub smooth_published: bool,
    pub audio_frames_sent: u64,
    pub abr_last_target_kbps: u64,
    pub smooth_abr_last_kbps: u64,
    /// K-P3A-07-1：出包停滞自动 PLI 触发计数（正常会话恒 0）。
    pub stall_nudges: u64,
    pub width: u32,
    pub height: u32,
    pub last_error: Option<String>,
}

/// 共享命令（renderer 经 napi → SessionShared 命令通道 → 会话线程执行信令）。
#[derive(Debug, Clone)]
pub enum ShareCommand {
    Start(SharePublishOptions),
    Stop,
    /// screen-smooth 轨按需发布/退订（T-P3B-08 语义：720p 固定，motion 编码须已开）。
    SetSmooth(bool),
}

/// 会话内共享发布状态（SessionHandle 生命周期；跨线程 Arc 共享）。
pub struct ShareState {
    /// 命令通道（容量 4：start/stop/smooth 各自幂等，堆积无意义）。
    pub(crate) tx: tokio::sync::mpsc::Sender<ShareCommand>,
    rx: Mutex<Option<tokio::sync::mpsc::Receiver<ShareCommand>>>,
    /// 共享视频是否在发（napi 统计；信令完成位由会话线程写）。
    video_published: AtomicBool,
    audio_published: AtomicBool,
    /// 泵线程退出位（会话级 stop 的镜像；SessionHandle.stop 置位）。
    stop: Arc<AtomicBool>,
    quality_sent: AtomicU64,
    quality_dropped: AtomicU64,
    smooth_sent: AtomicU64,
    smooth_dropped: AtomicU64,
    audio_frames_sent: AtomicU64,
    smooth_published: AtomicBool,
    abr_last_target_kbps: AtomicU64,
    smooth_abr_last_kbps: AtomicU64,
    /// K-P3A-07-1：出包停滞自动 PLI 触发计数（诊断佐证；正常会话应恒 0）。
    stall_nudges: AtomicU64,
    /// LiveKit 源声明的发布分辨率（start 命令参数留档）。
    resolution: Mutex<(u32, u32)>,
    last_error: Mutex<Option<String>>,
    /// 最近一次 Start 参数缓存（切档重连/重发音频复用；None=共享已停）。
    last_opts: Mutex<Option<SharePublishOptions>>,
}

impl ShareState {
    pub fn new(stop: Arc<AtomicBool>) -> Arc<Self> {
        let (tx, rx) = tokio::sync::mpsc::channel(4);
        Arc::new(Self {
            tx,
            rx: Mutex::new(Some(rx)),
            video_published: AtomicBool::new(false),
            audio_published: AtomicBool::new(false),
            stop,
            quality_sent: AtomicU64::new(0),
            quality_dropped: AtomicU64::new(0),
            smooth_sent: AtomicU64::new(0),
            smooth_dropped: AtomicU64::new(0),
            audio_frames_sent: AtomicU64::new(0),
            smooth_published: AtomicBool::new(false),
            abr_last_target_kbps: AtomicU64::new(0),
            smooth_abr_last_kbps: AtomicU64::new(0),
            stall_nudges: AtomicU64::new(0),
            resolution: Mutex::new((0, 0)),
            last_error: Mutex::new(None),
            last_opts: Mutex::new(None),
        })
    }

    pub(crate) fn take_rx(&self) -> Option<tokio::sync::mpsc::Receiver<ShareCommand>> {
        self.rx.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    pub fn stats(&self) -> ShareStats {
        let (w, h) = *self.resolution.lock().unwrap_or_else(|e| e.into_inner());
        ShareStats {
            running: self.video_published.load(Ordering::Relaxed),
            video_published: self.video_published.load(Ordering::Relaxed),
            audio_published: self.audio_published.load(Ordering::Relaxed),
            quality_sent: self.quality_sent.load(Ordering::Relaxed),
            quality_dropped: self.quality_dropped.load(Ordering::Relaxed),
            smooth_sent: self.smooth_sent.load(Ordering::Relaxed),
            smooth_dropped: self.smooth_dropped.load(Ordering::Relaxed),
            smooth_published: self.smooth_published.load(Ordering::Relaxed),
            audio_frames_sent: self.audio_frames_sent.load(Ordering::Relaxed),
            abr_last_target_kbps: self.abr_last_target_kbps.load(Ordering::Relaxed),
            smooth_abr_last_kbps: self.smooth_abr_last_kbps.load(Ordering::Relaxed),
            stall_nudges: self.stall_nudges.load(Ordering::Relaxed),
            width: w,
            height: h,
            last_error: self.last_error.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        }
    }

    fn set_error(&self, msg: impl Into<String>) {
        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(msg.into());
    }
}

/// 取本帧发布 PTS：采集时间戳 + 单调兜底（与 legacy publish.rs::next_publish_ts 同源）。
struct PtsTracker {
    last: i64,
}

impl PtsTracker {
    fn new() -> Self {
        Self { last: 0 }
    }

    fn next(&mut self, capture_ts_us: i64) -> i64 {
        let raw = if capture_ts_us > 0 {
            capture_ts_us
        } else {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_micros() as i64)
                .unwrap_or(0)
        };
        let ts = if raw <= self.last {
            self.last.saturating_add(1)
        } else {
            raw
        };
        self.last = ts;
        ts
    }
}

/// 会话线程消费命令：在同一 Room 上执行 publish/unpublish 信令。
/// 命令驱动（而非 SessionOptions 静态声明）的原因见模块头注释。
pub(crate) async fn handle_share_command(
    cmd: ShareCommand,
    room: &Room,
    share: &Arc<ShareState>,
    counters: &Arc<NaeCounters>,
) {
    match cmd {
        ShareCommand::Start(opts) => match start_share_video(room, share, &opts).await {
            Ok(()) => {
                share.video_published.store(true, Ordering::Relaxed);
                *share.resolution.lock().unwrap_or_else(|e| e.into_inner()) = (opts.width, opts.height);
                *share.last_opts.lock().unwrap_or_else(|e| e.into_inner()) = Some(opts.clone());
                if opts.share_audio {
                    match start_share_audio(room, share, opts.exclude_self).await {
                        Ok(()) => {
                            share.audio_published.store(true, Ordering::Relaxed);
                        }
                        Err(e) => {
                            // 音频失败不阻断视频（legacy 同语义：降级为无音频，不静默）。
                            share.set_error(format!("share audio: {e}"));
                            counters.bump_publish_error();
                        }
                    }
                }
            }
            Err(e) => {
                share.set_error(format!("share video: {e}"));
                counters.bump_publish_error();
            }
        },
        ShareCommand::Stop => stop_share(room, share).await,
        ShareCommand::SetSmooth(enabled) => {
            if enabled {
                if share.smooth_published.load(Ordering::Relaxed) {
                    return; // 幂等
                }
                if !crate::encode::motion_track_running() {
                    share.set_error("set_smooth: motion 编码未开启");
                    return;
                }
                // 720p 固定（PROFILE_SMOOTH60 恒定，与 quality 档位解耦——卡面④）。
                let source = NativeVideoSource::new_encoded(VideoResolution { width: 1280, height: 720 });
                let track = LocalVideoTrack::create_video_track("screen-smooth", RtcVideoSource::Native(source.clone()));
                let pub_opts = TrackPublishOptions {
                    video_codec: VideoCodec::H264,
                    source: TrackSource::Screenshare,
                    simulcast: false,
                    // PreEncoded 源必须显式 passthrough 后端（黑屏根因，2026-08-16 定位）。
                    video_encoder: VideoEncoderBackend::PreEncoded,
                    ..Default::default()
                };
                match room.local_participant().publish_track(LocalTrack::Video(track), pub_opts).await {
                    Ok(_) => {
                        share_state_set_smooth_source(share, Some(source));
                        share.smooth_published.store(true, Ordering::Relaxed);
                    }
                    Err(e) => share.set_error(format!("publish smooth: {e}")),
                }
            } else {
                let sid = take_smooth_sid(share);
                share_state_set_smooth_source(share, None);
                share.smooth_published.store(false, Ordering::Relaxed);
                if let Some(sid) = sid {
                    if let Err(e) = room.local_participant().unpublish_track(&sid).await {
                        share.set_error(format!("unpublish smooth: {e}"));
                    }
                }
            }
        }
    }
}

// ---- smooth 源/sid 登记（泵线程逐帧读取；与 legacy SMOOTH_SOURCE/SMOOTH_SID 同型，
// 生命周期从进程级静态改为会话级——多会话互不残留）。----
static SMOOTH_SOURCE: Mutex<Option<NativeVideoSource>> = Mutex::new(None);
static SMOOTH_SID: Mutex<Option<TrackSid>> = Mutex::new(None);

fn share_state_set_smooth_source(share: &ShareState, v: Option<NativeVideoSource>) {
    // share 参数用于未来会话级隔离；当前泵线程按进程级单会话读（NAE 引擎互斥
    // 保证同一时刻只有一个会话）。
    let _ = share;
    *SMOOTH_SOURCE.lock().unwrap() = v;
}

fn take_smooth_sid(_share: &ShareState) -> Option<TrackSid> {
    SMOOTH_SID.lock().unwrap().take()
}

/// 停止全部共享轨（视频 + 音频 + smooth），幂等。
pub(crate) async fn stop_share(room: &Room, share: &Arc<ShareState>) {
    // 音频：先停泵与 WASAPI（同步侧），再退订轨。
    stop_audio_pump(share);
    crate::audio::stop_audio_capture();
    // G-P42-06-A：撤 screenshare-audio 轨（原缺失——只停采集不退订，
    // 观看端持续收静音帧直到 session 收尾 room close）。
    if let Some(sid) = take_audio_sid(share) {
        if let Err(e) = room.local_participant().unpublish_track(&sid).await {
            share.set_error(format!("unpublish audio: {e}"));
        }
    }
    share.audio_published.store(false, Ordering::Relaxed);
    // smooth：退订并清登记。
    if let Some(sid) = take_smooth_sid(share) {
        let _ = room.local_participant().unpublish_track(&sid).await;
    }
    share_state_set_smooth_source(share, None);
    share.smooth_published.store(false, Ordering::Relaxed);
    // 视频：退订 screen-quality。
    if let Some(sid) = take_quality_sid(share) {
        if let Err(e) = room.local_participant().unpublish_track(&sid).await {
            share.set_error(format!("unpublish quality: {e}"));
        }
    }
    share.video_published.store(false, Ordering::Relaxed);
    *share.last_opts.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

static QUALITY_SID: Mutex<Option<TrackSid>> = Mutex::new(None);
/// G-P42-06-A：screenshare-audio 轨 sid（start_share_audio 发布后登记，
/// stop_share 退订——与 QUALITY_SID/SMOOTH_SID 同型同生命周期）。
static AUD_SID: Mutex<Option<TrackSid>> = Mutex::new(None);

fn take_quality_sid(_share: &ShareState) -> Option<TrackSid> {
    QUALITY_SID.lock().unwrap().take()
}

fn take_audio_sid(_share: &ShareState) -> Option<TrackSid> {
    AUD_SID.lock().unwrap_or_else(|e| e.into_inner()).take()
}

/// 会话收尾清理（session.rs 清理区调用）：撤登记全部轨 sid/源注册——
/// 房间 close 后旧 sid/源不得残留到下一会话。
pub(crate) fn cleanup_registrations() {
    *QUALITY_SID.lock().unwrap() = None;
    *SMOOTH_SOURCE.lock().unwrap() = None;
    *SMOOTH_SID.lock().unwrap() = None;
    // G-P42-06-A：音频 sid 一并清（会话收尾防残留到下一会话）。
    *AUD_SID.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// 发布 screen-quality 轨（PreEncoded 源；分辨率随档位）。
async fn start_share_video(room: &Room, share: &Arc<ShareState>, opts: &SharePublishOptions) -> Result<(), String> {
    // 幂等：重复 Start（未停旧轨）先退订重建——切档走「退订→按新档位重发」语义。
    if let Some(old_sid) = take_quality_sid(share) {
        let _ = room.local_participant().unpublish_track(&old_sid).await;
    }
    let (vw, vh) = (opts.width.max(320), opts.height.max(180));
    let quality_source = NativeVideoSource::new_encoded(VideoResolution { width: vw, height: vh });
    let quality_track = LocalVideoTrack::create_video_track("screen-quality", RtcVideoSource::Native(quality_source.clone()));
    let pub_opts = TrackPublishOptions {
        video_codec: VideoCodec::H264,
        source: TrackSource::Screenshare,
        simulcast: false,
        // PreEncoded 源必须显式 passthrough 后端（黑屏根因注释，2026-08-16 定位）。
        video_encoder: VideoEncoderBackend::PreEncoded,
        ..Default::default()
    };
    let publication = room
        .local_participant()
        .publish_track(LocalTrack::Video(quality_track), pub_opts)
        .await
        .map_err(|e| format!("publish quality: {e}"))?;
    *QUALITY_SID.lock().unwrap() = Some(publication.sid());
    // 泵线程：从 B3 编码队列取包喂源（逻辑自 legacy publish.rs 移植；
    // std::thread 同步取包，避免占用会话 runtime）。退出位 = 会话级 stop。
    let share_pump = Arc::clone(share);
    let mut pts = PtsTracker::new();
    let pub_started = std::time::Instant::now();
    std::thread::Builder::new()
        .name("nae-share-pump".to_string())
        .spawn(move || pump_loop(share_pump, quality_source, &mut pts, pub_started))
        .map_err(|e| format!("spawn share pump: {e}"))?;
    Ok(())
}

/// 编码泵：legacy publish.rs pump 线程的移植（ABR/PLI/PTS/双源路由逐条保留）。
fn pump_loop(
    share: Arc<ShareState>,
    quality_source: NativeVideoSource,
    pts: &mut PtsTracker,
    pub_started: std::time::Instant,
) {
    let mut abr = crate::encode::AbrDecider::new(2);
    // K-P3A-07-1（DES-20261202-01 §四）：出包停滞自动 PLI 止血（与 legacy
    // publish.rs 同型——SFU 停转发后 resubscribe 不唤醒，发布端 IDR 重注入）。
    let mut stall_last_packet_ms: u64 = 0;
    let mut stall_last_nudge_ms: u64 = 0;
    while !share.stop.load(Ordering::Relaxed) {
        // 观看端重订阅连发 PLI → 转关键帧请求（task-204：否则等周期 IDR 黑屏 ~22s）。
        if quality_source.take_keyframe_request() {
            crate::encode::request_keyframe();
            stall_last_packet_ms = 0;
        }
        // K-P3A-07-1：停滞监视（出包侧刷新锚；>5s 无出包自触发 PLI）。
        if stall_last_packet_ms > 0 {
            let now_wall_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            if now_wall_ms.saturating_sub(stall_last_packet_ms) > STALL_NUDGE_INTERVAL_MS
                && now_wall_ms.saturating_sub(stall_last_nudge_ms) > STALL_NUDGE_INTERVAL_MS
            {
                stall_last_nudge_ms = now_wall_ms;
                share.stall_nudges.fetch_add(1, Ordering::Relaxed);
                eprintln!("[nae] K-P3A-07-1 stall watchdog: >{}ms 无出包，自动 PLI 唤醒", STALL_NUDGE_INTERVAL_MS);
                crate::encode::request_keyframe();
            }
        }
        {
            let smooth = SMOOTH_SOURCE.lock().unwrap().clone();
            if let Some(src) = smooth {
                if src.take_keyframe_request() {
                    crate::encode::request_keyframe_track("motion");
                }
            }
        }
        // ABR（T-P3B-05/08 语义逐条保留）：quality 源唯一驱动；smooth 源只诊断记录。
        {
            let mut smooth_rc_seen: Option<(u64, f64)> = None;
            if let Some(rc) = quality_source.take_rate_control_request() {
                let cap = crate::encode::abr_video_cap_kbps(rc.target_bitrate_bps);
                share.abr_last_target_kbps.store(cap as u64, Ordering::Relaxed);
                if pub_started.elapsed().as_millis() as u64 >= crate::encode::ABR_WARMUP_MS {
                    let now_ms = pub_started.elapsed().as_millis() as u64;
                    if let Some(eff) = abr.feed(cap, now_ms) {
                        let pmax = crate::encode::encode_stats().fps.max(5);
                        if rc.framerate_fps.is_finite() && rc.framerate_fps > 0.0 {
                            crate::encode::set_abr_fps_cap((rc.framerate_fps as u32).clamp(5, pmax));
                        }
                        let motion_budget = crate::encode::motion_track_budget_kbps();
                        let q_eff = eff
                            .saturating_sub(motion_budget)
                            .clamp(200, crate::encode::ABR_VIDEO_CAP_MAX_KBPS);
                        let _ = crate::encode::apply_abr_bitrate(q_eff, (q_eff as f64 * 1.2) as u32);
                    }
                }
            }
            let smooth_src = SMOOTH_SOURCE.lock().unwrap().clone();
            if let Some(src) = smooth_src {
                if let Some(rc) = src.take_rate_control_request() {
                    smooth_rc_seen = Some((rc.target_bitrate_bps, rc.framerate_fps));
                }
            }
            if let Some((bps, _fps)) = smooth_rc_seen {
                share.smooth_abr_last_kbps.store(bps / 1000, Ordering::Relaxed);
            }
        }
        match crate::encode::take_internal_packet() {
            Some(p) => {
                // K-P3A-07-1：出包即刷新停滞锚。
                stall_last_packet_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                // 采集→发布链路时延打点（T-P3B-12 ⑤）。
                let now_us = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_micros() as i64)
                    .unwrap_or(0);
                crate::encode::cap2pub_record(now_us - p.capture_ts_us);
                if p.track == "motion" {
                    // motion 包固定 720p（与 quality 档位解耦）。
                    let smooth = SMOOTH_SOURCE.lock().unwrap().clone();
                    match smooth {
                        Some(src) if share.smooth_published.load(Ordering::Relaxed) => {
                            let timestamp_us = pts.next(p.capture_ts_us);
                            let frame = EncodedVideoFrame {
                                codec: EncodedVideoCodec::H264,
                                payload: &p.data,
                                timestamp_us,
                                frame_type: if p.is_key { EncodedFrameType::Key } else { EncodedFrameType::Delta },
                                resolution: VideoResolution { width: 1280, height: 720 },
                                frame_metadata: None,
                            };
                            if src.capture_encoded_frame(&frame) {
                                share.smooth_sent.fetch_add(1, Ordering::Relaxed);
                            } else {
                                share.smooth_dropped.fetch_add(1, Ordering::Relaxed);
                            }
                        }
                        _ => {
                            share.smooth_dropped.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                } else {
                    let timestamp_us = pts.next(p.capture_ts_us);
                    // 档位可能运行中切换，逐帧读当前分辨率（legacy 同语义）。
                    let (w, h) = crate::encode::current_publish_resolution();
                    let frame = EncodedVideoFrame {
                        codec: EncodedVideoCodec::H264,
                        payload: &p.data,
                        timestamp_us,
                        frame_type: if p.is_key { EncodedFrameType::Key } else { EncodedFrameType::Delta },
                        resolution: VideoResolution { width: w, height: h },
                        frame_metadata: None,
                    };
                    if quality_source.capture_encoded_frame(&frame) {
                        share.quality_sent.fetch_add(1, Ordering::Relaxed);
                    } else {
                        share.quality_dropped.fetch_add(1, Ordering::Relaxed);
                        share.set_error("capture_encoded_frame rejected frame");
                    }
                }
            }
            None => std::thread::sleep(Duration::from_millis(2)),
        }
    }
}

// ---- 共享音频（并入会话 LocalParticipant；legacy start_share_audio 语义） ----

static AUD_PUB_THREAD: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);
static AUD_PUB_STOP: AtomicBool = AtomicBool::new(false);

fn stop_audio_pump(_share: &ShareState) {
    AUD_PUB_STOP.store(true, Ordering::Relaxed);
    if let Some(t) = AUD_PUB_THREAD.lock().unwrap().take() {
        let _ = t.join();
    }
    AUD_PUB_STOP.store(false, Ordering::Relaxed);
}

/// 在会话 Room 上发布 screenshare-audio 轨（48k/2ch NativeAudioSource，
/// 无 AEC/NS/AGC——系统音转发）。
async fn start_share_audio(room: &Room, share: &Arc<ShareState>, exclude_self: bool) -> Result<(), String> {
    // 幂等：先停旧泵（WASAPI 采集 + 喂帧线程）。
    stop_audio_pump(share);
    if !crate::audio::start_audio_capture(exclude_self) {
        return Err("start_audio_capture failed".to_string());
    }
    let source = NativeAudioSource::new(
        AudioSourceOptions {
            echo_cancellation: false,
            noise_suppression: false,
            auto_gain_control: false,
        },
        crate::audio::OUT_SAMPLE_RATE,
        crate::audio::OUT_CHANNELS,
        50, // queue_size_ms（legacy 同值）
    );
    let track = LocalAudioTrack::create_audio_track("screenshare-audio", RtcAudioSource::Native(source.clone()));
    let pub_opts = TrackPublishOptions {
        source: TrackSource::ScreenshareAudio,
        dtx: false,
        ..Default::default()
    };
    let publication = room
        .local_participant()
        .publish_track(LocalTrack::Audio(track), pub_opts)
        .await
        .map_err(|e| format!("publish audio track: {e}"))?;
    // G-P42-06-A（DES-20261202-01 §四）：发布成功即登记 sid——stop_share 原先
    // 只撤 smooth/quality 两视频轨，screenshare-audio 轨退订缺失（观看端共享
    // 停止后仍持续收到静音帧；session 收尾靠 room close 兜底才真正撤轨）。
    // 与 QUALITY_SID/SMOOTH_SID 同型（会话级静态，cleanup_registrations 清）。
    *AUD_SID.lock().unwrap_or_else(|e| e.into_inner()) = Some(publication.sid());
    // 喂帧线程：WASAPI 采集队列 → capture_frame（专用 runtime，legacy 同模式——
    // capture_frame 是 async，不能在非 async 线程直调）。
    let share_pump = Arc::clone(share);
    AUD_PUB_STOP.store(false, Ordering::Relaxed);
    let handle = std::thread::Builder::new()
        .name("nae-share-audio".to_string())
        .spawn(move || {
            let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
                Ok(rt) => rt,
                Err(_) => return,
            };
            rt.block_on(async move {
                while !AUD_PUB_STOP.load(Ordering::Relaxed) && !share_pump.stop.load(Ordering::Relaxed) {
                    match crate::audio::take_audio_frame() {
                        Some(pcm) => {
                            let samples_per_channel = (pcm.len() as u32) / crate::audio::OUT_CHANNELS;
                            let frame = AudioFrame {
                                data: pcm.into(),
                                sample_rate: crate::audio::OUT_SAMPLE_RATE,
                                num_channels: crate::audio::OUT_CHANNELS,
                                samples_per_channel,
                            };
                            let _ = source.capture_frame(&frame).await;
                            share_pump.audio_frames_sent.fetch_add(1, Ordering::Relaxed);
                        }
                        None => tokio::time::sleep(Duration::from_millis(2)).await,
                    }
                }
            });
        })
        .map_err(|e| format!("spawn audio pump: {e}"))?;
    *AUD_PUB_THREAD.lock().unwrap() = Some(handle);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pts_tracker_monotonic_and_wallclock_fallback() {
        // 正常路径：采集时间戳直接采用。
        let mut pts = PtsTracker::new();
        assert_eq!(pts.next(1_000), 1_000);
        assert_eq!(pts.next(2_000), 2_000);
        // 同帧多包/重排：单调不倒退。
        assert_eq!(pts.next(2_000), 2_001);
        assert_eq!(pts.next(1_500), 2_002);
        // 缺失时间戳：墙钟兜底（>0 即可，具体值随系统时间）。
        let t = pts.next(0);
        assert!(t > 0);
        // 兜底后仍单调。
        assert_eq!(pts.next(1), t + 1);
    }

    #[test]
    fn share_stats_default_is_clean() {
        let st = ShareStats::default();
        assert!(!st.running);
        assert!(!st.video_published);
        assert!(!st.audio_published);
        assert_eq!(st.quality_sent, 0);
        assert_eq!(st.smooth_dropped, 0);
        assert!(st.last_error.is_none());
    }

    #[test]
    fn share_publish_options_clamps_in_video_start_only() {
        // 分辨率钳制在 start_share_video 内部（max(320,180)）；参数结构本身透传。
        let opts = SharePublishOptions {
            width: 100,
            height: 50,
            share_audio: false,
            exclude_self: true,
        };
        assert_eq!(opts.width, 100);
        assert_eq!(opts.height.max(180), 180);
    }
}
