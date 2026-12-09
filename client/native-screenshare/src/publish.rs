//! B4 PreEncoded 发布：原生模块以 {uid}:share 虚身份连接 LiveKit，
//! 单轨发布 `screen-quality`（分辨率随档位，P3-2 起不再恒双轨），
//! 后台线程从 B3 编码队列取 H.264 包喂 capture_encoded_frame。
//!
//! ⚠️ T-P42-02 起本模块 **deprecated（保留一版）**：主链路（voiceStore
//! startScreenshare）已改走 NAE 会话内共享发布（`nae::share_publish`），
//! 同一条 LiveKit 连接承载共享轨，{uid}:share 虚身份退役。本模块仅为
//! 兼容期旧调用方保留：
//!
//! - `renderer/lib/remoteAssistShare.ts`（远程协助，独立链路）
//! - `main.ts` 的 native-screenshare:* IPC 群（旧 .node 契约）
//!
//! 新代码不得新增调用；服务端 {uid}:share token 签发保留至兼容期结束
//! （ShareIdentitySuffix 已标 deprecated）。

use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use livekit::options::{TrackPublishOptions, VideoCodec, VideoEncoderBackend};
use livekit::prelude::*;
use livekit::webrtc::audio_frame::AudioFrame;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use livekit::webrtc::audio_source::{AudioSourceOptions, RtcAudioSource};
use livekit::webrtc::video_frame::{EncodedFrameType, EncodedVideoCodec, EncodedVideoFrame};
use livekit::webrtc::video_source::native::NativeVideoSource;
use livekit::webrtc::video_source::{RtcVideoSource, VideoResolution};
use livekit::{Room, RoomOptions};
use napi_derive::napi;

static PUB_RUNNING: AtomicBool = AtomicBool::new(false);
static PUB_QUALITY_SENT: AtomicU64 = AtomicU64::new(0);
/// K-P3A-07-1：出包停滞自动 PLI 触发计数（诊断佐证；正常会话应恒 0）。
static PUB_STALL_NUDGES: AtomicU64 = AtomicU64::new(0);
/// K-P3A-07-1：停滞判定窗——编码器静止画面最慢 5s 出一个周期关键帧，超过
/// 该窗无出包判链路异常（SFU 停转发悬挂）。同时是触发节流间隔。
const STALL_NUDGE_INTERVAL_MS: u64 = 5_000;
/// `capture_encoded_frame` 返回 false（被 LiveKit 丢弃）的帧数；只统计真正入队成功的帧。
static PUB_QUALITY_DROPPED: AtomicU64 = AtomicU64::new(0);
static PUB_SMOOTH_SENT: AtomicU64 = AtomicU64::new(0);
/// T-P3B-08：motion 包到达但 smooth 轨未发布（被丢弃）的帧数——诊断「编码侧
/// 已开、发布侧未开」的窗口期丢帧。
static PUB_SMOOTH_DROPPED: AtomicU64 = AtomicU64::new(0);
/// T-P3B-08：screen-smooth 轨当前是否已发布（JS setSmoothTrackEnabled 同步置位，
/// 发布线程路由据此决定 motion 包喂源还是丢弃）。
static PUB_SMOOTH_PUBLISHED: AtomicBool = AtomicBool::new(false);
static PUB_LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);
static PUB_STOP: AtomicBool = AtomicBool::new(false);
/// 最近一次发布的 PTS（微秒）：同帧多包/重排时保证单调递增。
static PUB_LAST_TS_US: AtomicI64 = AtomicI64::new(0);
/// 当前发布房间的本地参与者（用于共享音频轨的延迟发布，LocalParticipant 可 Clone）。
static PUB_LOCAL: Mutex<Option<LocalParticipant>> = Mutex::new(None);
/// T-P3B-08：screen-smooth 轨的 PreEncoded 源与已发布轨 SID。
/// source 由发布线程持有（喂帧），sid 供 unpublish；两者成对更新于
/// set_smooth_track_enabled，发布线程只读克隆 source（NativeVideoSource 内部
/// Arc 共享，clone 廉价且指向同一 webrtc 源）。
static SMOOTH_SOURCE: Mutex<Option<NativeVideoSource>> = Mutex::new(None);
static SMOOTH_SID: Mutex<Option<TrackSid>> = Mutex::new(None);
/// 共享音频发布线程停止标志与句柄。
static AUD_PUB_STOP: AtomicBool = AtomicBool::new(false);
static AUD_PUB_THREAD: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);
static AUD_PUB_SENT: AtomicU64 = AtomicU64::new(0);
/// T-P3B-05：ABR 最近一次映射目标（kbps，诊断用；0=尚未收到 rate-control 样本）。
static PUB_ABR_LAST_TARGET_KBPS: AtomicU64 = AtomicU64::new(0);
/// T-P3B-08：smooth 源最近一次 rate-control 原始 target（kbps，诊断用；0=尚无样本）。
/// 只记录不消费：smooth 轨可能无订阅者（观看端按需选轨），估计值不代表真实拥塞。
static PUB_SMOOTH_ABR_LAST_KBPS: AtomicU64 = AtomicU64::new(0);

/// 发布状态（P3B-08 起双轨：smooth_sent/smooth_published 真值）。
#[napi(object)]
pub struct PublishStats {
    pub running: bool,
    pub quality_sent: u32,
    pub smooth_sent: u32,
    /// `capture_encoded_frame` 拒绝的帧数（此前这类帧被错误计入 quality_sent）。
    pub dropped_frames: u32,
    /// T-P3B-08：motion 包到达但 screen-smooth 轨未发布被丢弃的帧数。
    pub smooth_dropped: u32,
    /// T-P3B-08：screen-smooth 轨当前是否已发布。
    pub smooth_published: bool,
    pub profile: Option<String>,
    pub width: u32,
    pub height: u32,
    pub last_error: Option<String>,
    /// T-P3B-05：ABR 调整总次数（fps 类 + 码率类）。
    pub abr_adjusts: u32,
    /// T-P3B-05：ABR 触发的编码器重开次数（码率类）。
    pub abr_reopens: u32,
    /// T-P3B-05：最近一次 libwebrtc 映射目标码率（kbps；0=尚无样本）。
    pub abr_last_target_kbps: u32,
    /// T-P3B-08：smooth 源最近一次 rate-control 原始 target（kbps；0=尚无样本）。
    /// 验收③「双源均被 poll」佐证字段；仅诊断记录不参与 ABR 决策。
    pub smooth_abr_last_kbps: u32,
}

#[napi]
pub fn publish_stats() -> PublishStats {
    let (w, h) = crate::encode::current_publish_resolution();
    let (adjusts, reopens) = crate::encode::abr_stats();
    PublishStats {
        running: PUB_RUNNING.load(Ordering::Relaxed),
        quality_sent: PUB_QUALITY_SENT.load(Ordering::Relaxed) as u32,
        smooth_sent: PUB_SMOOTH_SENT.load(Ordering::Relaxed) as u32,
        dropped_frames: PUB_QUALITY_DROPPED.load(Ordering::Relaxed) as u32,
        smooth_dropped: PUB_SMOOTH_DROPPED.load(Ordering::Relaxed) as u32,
        smooth_published: PUB_SMOOTH_PUBLISHED.load(Ordering::Relaxed),
        profile: crate::encode::encode_stats().profile,
        width: w,
        height: h,
        last_error: PUB_LAST_ERROR.lock().unwrap().clone(),
        abr_adjusts: adjusts as u32,
        abr_reopens: reopens as u32,
        abr_last_target_kbps: PUB_ABR_LAST_TARGET_KBPS.load(Ordering::Relaxed) as u32,
        smooth_abr_last_kbps: PUB_SMOOTH_ABR_LAST_KBPS.load(Ordering::Relaxed) as u32,
    }
}

/// 取本帧发布 PTS：采集时间戳 + 单调兜底。
/// 采集时间戳缺失（0/负数，理论上不会发生）时才退回当前墙钟，避免被 rust-sdks 丢弃。
fn next_publish_ts(capture_ts_us: i64) -> i64 {
    let raw = if capture_ts_us > 0 {
        capture_ts_us
    } else {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_micros() as i64)
            .unwrap_or(0)
    };
    let last = PUB_LAST_TS_US.load(Ordering::Relaxed);
    let ts = if raw <= last { last.saturating_add(1) } else { raw };
    PUB_LAST_TS_US.store(ts, Ordering::Relaxed);
    ts
}

/// 开始单轨发布：连接 LiveKit 房间（虚身份 {uid}:share），发布
/// screen-quality 一条 PreEncoded 轨（分辨率随编码档位，P3-2 起不再恒双轨），
/// 后台线程从 B3 队列取帧发布。运行中切换档位会改变编码分辨率；LiveKit 源的
/// 分辨率在 start_publish 时固定，真机切换档位建议 stop/start 一次发布。
/// token 由服务端签发（含正确 identity），原生模块直接透传，不本地重签。
/// 参数：url, token（服务端签发的 {uid}:share token）, room（LiveKit room 名）, identity。
#[napi]
pub async fn start_publish(
    url: String,
    token: String,
    _room: String,
    identity: String,
) -> bool {
    stop_publish();
    PUB_RUNNING.store(false, Ordering::Relaxed);
    *PUB_LAST_ERROR.lock().unwrap() = None;
    PUB_QUALITY_SENT.store(0, Ordering::Relaxed);
    PUB_QUALITY_DROPPED.store(0, Ordering::Relaxed);
    PUB_SMOOTH_SENT.store(0, Ordering::Relaxed);
    PUB_SMOOTH_DROPPED.store(0, Ordering::Relaxed);
    // 重发布 = 房间重建，旧 smooth 轨随旧房间消失：同步清发布态与源/sid 注册。
    // （编码侧 MOTION_ENABLED 不动——setMotionTrackEnabled 的用户意图跨重发布保留，
    // JS 侧重新协商后需再次调 setSmoothTrackEnabled(true) 发布新轨。）
    PUB_SMOOTH_PUBLISHED.store(false, Ordering::Relaxed);
    *SMOOTH_SOURCE.lock().unwrap() = None;
    *SMOOTH_SID.lock().unwrap() = None;
    PUB_LAST_TS_US.store(0, Ordering::Relaxed);

    // token 已由服务端签发（含正确 identity），直接使用，不再本地重签
    let _ = identity; // identity 已含在 token 里，此处仅文档化

    // 连接
    let (room_obj, mut events) = match Room::connect(&url, &token, RoomOptions::default()).await {
        Ok(r) => r,
        Err(e) => {
            *PUB_LAST_ERROR.lock().unwrap() = Some(format!("connect: {e}"));
            return false;
        }
    };

    // 单轨（P3-2）：分辨率跟随编码档位（detail 默认 1080p），不再恒定双轨 7Mbps。
    let (vw, vh) = crate::encode::current_publish_resolution();
    let (vw, vh) = (vw.max(320), vh.max(180));
    let quality_source = NativeVideoSource::new_encoded(VideoResolution { width: vw, height: vh });

    let quality_track = LocalVideoTrack::create_video_track(
        "screen-quality",
        RtcVideoSource::Native(quality_source.clone()),
    );

    let opts = TrackPublishOptions {
        video_codec: VideoCodec::H264,
        source: TrackSource::Screenshare,
        simulcast: false,
        // 关键：PreEncoded 源必须显式指定 passthrough 编码后端。默认 Auto 会走
        // 自动回退，而 video_encoder_factory 把 PreEncoded 排除在自动回退之外，
        // 最终创建真实编码器收到 EncodedVideoFrameBuffer（native buffer）——
        // 无法当原始帧编码，输出垃圾/黑帧（黑屏根因，2026-08-16 定位）。
        video_encoder: VideoEncoderBackend::PreEncoded,
        ..Default::default()
    };

    // 发布（仅一条轨，观看端默认模式订阅 screen-quality）
    if let Err(e) = room_obj
        .local_participant()
        .publish_track(LocalTrack::Video(quality_track), opts)
        .await
    {
        *PUB_LAST_ERROR.lock().unwrap() = Some(format!("publish quality: {e}"));
        return false;
    }

    PUB_RUNNING.store(true, Ordering::Relaxed);
    PUB_STOP.store(false, Ordering::Relaxed);
    // 保存本地参与者句柄：供 start_share_audio 延迟发布音频轨。
    *PUB_LOCAL.lock().unwrap() = Some(room_obj.local_participant());

    // 后台事件打印（调试用，避免空 receiver 阻塞）
    tokio::spawn(async move {
        while let Some(_ev) = events.recv().await {}
    });

    // 发布线程：从 B3 编码队列取包喂给 PreEncoded 源。
    // 用 std::thread（非 tokio），循环同步取包，避免 napi 上下文的 block_in_place。
    std::thread::spawn(move || {
        // PTS 唯一来源是采集时间戳：capture.rs 把 WGC SystemRelativeTime（DXGI 呈现时刻，
        // QPC 100ns）映射成 wall-clock 微秒后随包透传，帧间隔不再受编码/排队抖动影响。
        // 该值仍需落在 wall-clock "现在"附近（rust-sdks 会丢弃 0 / 未来 / 过旧时间戳），
        // 这里再做一次单调兜底（同帧多包、极端重排时不倒退）。
        // T-P3B-05：ABR 决策器（迟滞内不动；慢升=连续 2 越上带样本；
        // 快降=越下带持久性降确认；冷却窗 30s 切断重开探针回声）。
        let mut abr = crate::encode::AbrDecider::new(2);
        // T-P3B-08：screen-smooth 源的线程内克隆（set_smooth_track_enabled 更新
        // SMOOTH_SOURCE 后，这里每帧重新读取——避免跨线程持快照导致 unpublish 后
        // 仍向旧源喂帧）。
        let pub_started = std::time::Instant::now();
        // K-P3A-07-1（DES-20261202-01 §四）：出包停滞自动 PLI 止血。语义：编码器
        // 运行中的会话静止画面最慢也有 5s 周期关键帧（key_iv 兜底 + key_bypass
        // 豁免抑制门），出包停滞 >5s = 链路异常（SFU 停转发/队列悬挂）——周期性
        // 自触发 request_keyframe（IDR 重注入；台架实证发布端扰动 ~3.5s 救活）。
        // 节流：每 STALL_NUDGE_INTERVAL_MS 最多一次；正常流恒不触发（出包即刷新锚）。
        let mut stall_last_packet_ms: u64 = 0; // 0 = 尚未出包（冷启动不触发）
        let mut stall_last_nudge_ms: u64 = 0;
        while !PUB_STOP.load(Ordering::Relaxed) {
            // task-204：观看端重订阅会连发 PLI，SDK 在 pass-through 源上置位该标志；
            // 取走并转成「下一次送编帧 force_key」，否则只能等周期 IDR（gop=fps ⇒ 静态 ~22s 黑屏）。
            if quality_source.take_keyframe_request() {
                crate::encode::request_keyframe();
                stall_last_packet_ms = 0; // 有真实订阅信令：重置停滞锚（冷启动语义）
            }
            // K-P3A-07-1：出包停滞监视（编译器运行中、已出过包、>5s 无新包）→
            // 自触发 PLI。take_internal_packet 出包侧刷新 stall_last_packet_ms。
            if stall_last_packet_ms > 0 {
                let now_wall_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                if now_wall_ms.saturating_sub(stall_last_packet_ms) > STALL_NUDGE_INTERVAL_MS
                    && now_wall_ms.saturating_sub(stall_last_nudge_ms) > STALL_NUDGE_INTERVAL_MS
                {
                    stall_last_nudge_ms = now_wall_ms;
                    PUB_STALL_NUDGES.fetch_add(1, Ordering::Relaxed);
                    eprintln!("[screenshare] K-P3A-07-1 stall watchdog: >{}ms 无出包，自动 PLI 唤醒", STALL_NUDGE_INTERVAL_MS);
                    crate::encode::request_keyframe();
                }
            }
            // T-P3B-08：screen-smooth 轨的 PLI 同样直达——per-track 请求（encode 侧
            // MOTION_KEY_PENDING），smooth 轨观看端请求不混入 quality 路径。
            {
                let smooth = SMOOTH_SOURCE.lock().unwrap().clone();
                if let Some(src) = smooth {
                    if src.take_keyframe_request() {
                        crate::encode::request_keyframe_track("motion");
                    }
                }
            }
            // T-P3B-05/08：libwebrtc 依接收端 REMB/TWCC 反馈给出的码率目标——
            // 映射为视频上限（min(8000, ×0.8−音频预留128)），经 20% 迟滞+慢升快降
            // 决策后：帧率类走 set_abr_fps_cap（不重开），码率类走 apply_abr_bitrate
            // （重开编码器，衔接帧由首帧自然 IDR 保证）。
            // 预热窗（ABR_WARMUP_MS）内只记录样本不消费：冷启动 REMB 高位探底
            // 不是拥塞信号，消费它会把爬坡误判成连环快降（重开风暴）。
            // T-P3B-08 双源 poll：quality 源是 ABR 唯一驱动（与 T-P3B-05 决策链完全
            // 一致）；smooth 源样本只做诊断记录——smooth 轨可能无订阅者（观看端
            // T-P3A-01 按需选轨），其 rate-control 估计会塌到低值，min 合并把 quality
            // ABR 拖崩（台架实证 qTgt 2272→272），不参与决策。「两轨合计预算」由
            // 放行值扣减实现：motion 轨预留 motion_track_budget_kbps()（关闭时 0，
            // 即回归 T-P3B-05 单轨口径），quality 编码器按剩余预算重开。
            {
                let mut smooth_rc_seen: Option<(u64, f64)> = None;
                if let Some(rc) = quality_source.take_rate_control_request() {
                    let cap = crate::encode::abr_video_cap_kbps(rc.target_bitrate_bps);
                    PUB_ABR_LAST_TARGET_KBPS.store(cap as u64, Ordering::Relaxed);
                    if pub_started.elapsed().as_millis() as u64 >= crate::encode::ABR_WARMUP_MS {
                        let now_ms = pub_started.elapsed().as_millis() as u64;
                        // K-P3B-05-1（DES-20261202-01 §四）：帧率上限改为**每样本刷新**
                        //（原只在 abr.feed 放行 Some 时写——带内/迟滞忽略样本不回抬，
                        // 弱网恢复期 cap 30→5 钉住直到下次放行，动态内容画质骤降）。
                        // 解耦依据：set_abr_fps_cap 是纯原子写、无重开成本，帧率抖动
                        // 由编码侧三档节流 + min_iv 25% 容差窗天然吸收（码率迟滞
                        // 语义完整保留在 abr.feed 内，不受本改动影响）。
                        // 帧率目标映射：clamp 5..profile.fps；NaN/无穷/零目标忽略。
                        let pmax = crate::encode::encode_stats().fps.max(5);
                        if rc.framerate_fps.is_finite() && rc.framerate_fps > 0.0 {
                            crate::encode::set_abr_fps_cap((rc.framerate_fps as u32).clamp(5, pmax));
                        }
                        if let Some(eff) = abr.feed(cap, now_ms) {
                            // 码率类（两轨合计预算）：motion 轨预留份额先扣，
                            // quality 轨编码器按剩余预算重开；motion 轨码率固定
                            // PROFILE_SMOOTH60（2.0M/2.5M），不随 ABR 重开（独立
                            // 编码器，重开由 T-P3B-10 内容联动管理）。
                            let motion_budget = crate::encode::motion_track_budget_kbps();
                            let q_eff = eff
                                .saturating_sub(motion_budget)
                                .clamp(200, crate::encode::ABR_VIDEO_CAP_MAX_KBPS);
                            let _ = crate::encode::apply_abr_bitrate(q_eff, (q_eff as f64 * 1.2) as u32);
                        }
                    }
                }
                // smooth 源 poll：PLI 旁路（上方已做）+ rate-control 诊断记录
                //（不消费——避免无订阅者低估计污染 ABR；PUB_SMOOTH_ABR_LAST_KBPS
                // 透出供验收③「两源均被 poll」佐证）。
                let smooth_src = SMOOTH_SOURCE.lock().unwrap().clone();
                if let Some(src) = smooth_src {
                    if let Some(rc) = src.take_rate_control_request() {
                        smooth_rc_seen =
                            Some((rc.target_bitrate_bps, rc.framerate_fps));
                    }
                }
                if let Some((bps, _fps)) = smooth_rc_seen {
                    PUB_SMOOTH_ABR_LAST_KBPS.store(bps / 1000, Ordering::Relaxed);
                }
            }
            match crate::encode::take_internal_packet() {
                Some(p) => {
                    // K-P3A-07-1：出包即刷新停滞锚（墙钟 ms）。
                    stall_last_packet_ms = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    // T-P3B-12 ⑤：采集→发布链路时延打点（出包时刻−采集时间戳；
                    // 覆盖编码器排队+编码耗时+OUT_QUEUE 排队+本线程轮询间隔）。
                    let now_us = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_micros() as i64)
                        .unwrap_or(0);
                    crate::encode::cap2pub_record(now_us - p.capture_ts_us);
                    if p.track == "motion" {
                        // T-P3B-08：motion 包固定 720p（PROFILE_SMOOTH60 参数表恒定，
                        // 不随 quality 档位切换——current_publish_resolution 仅供
                        // quality 轨，此处刻意不用）。
                        let smooth = SMOOTH_SOURCE.lock().unwrap().clone();
                        match smooth {
                            Some(src) if PUB_SMOOTH_PUBLISHED.load(Ordering::Relaxed) => {
                                let timestamp_us = next_publish_ts(p.capture_ts_us);
                                let frame = EncodedVideoFrame {
                                    codec: EncodedVideoCodec::H264,
                                    payload: &p.data,
                                    timestamp_us,
                                    frame_type: if p.is_key { EncodedFrameType::Key } else { EncodedFrameType::Delta },
                                    resolution: VideoResolution { width: 1280, height: 720 },
                                    frame_metadata: None,
                                };
                                if src.capture_encoded_frame(&frame) {
                                    PUB_SMOOTH_SENT.fetch_add(1, Ordering::Relaxed);
                                } else {
                                    PUB_SMOOTH_DROPPED.fetch_add(1, Ordering::Relaxed);
                                }
                            }
                            _ => {
                                // 编码侧 motion 已开、发布侧 smooth 未发布（或已
                                // unpublish）：窗口期丢帧单独计数。
                                PUB_SMOOTH_DROPPED.fetch_add(1, Ordering::Relaxed);
                            }
                        }
                    } else {
                        let timestamp_us = next_publish_ts(p.capture_ts_us);
                        // 档位可能在运行中切换，逐帧读取当前分辨率。
                        let (w, h) = crate::encode::current_publish_resolution();
                        let frame = EncodedVideoFrame {
                            codec: EncodedVideoCodec::H264,
                            payload: &p.data,
                            timestamp_us,
                            frame_type: if p.is_key { EncodedFrameType::Key } else { EncodedFrameType::Delta },
                            resolution: VideoResolution { width: w, height: h },
                            frame_metadata: None,
                        };
                        // livekit 0.8.2 的 EncodedVideoSource::capture_encoded_frame 返回 bool
                        // （false = 帧被丢弃），不是 Result；此前按 Result 处理导致 E0308。
                        // 统计口径：只有真正入队成功的帧才计入 quality_sent，被拒帧单独计数
                        // （此前 fetch_add 在 if 外，被丢弃的帧也被算作"已发送"）。
                        if quality_source.capture_encoded_frame(&frame) {
                            PUB_QUALITY_SENT.fetch_add(1, Ordering::Relaxed);
                        } else {
                            PUB_QUALITY_DROPPED.fetch_add(1, Ordering::Relaxed);
                            *PUB_LAST_ERROR.lock().unwrap() =
                                Some("capture_encoded_frame rejected frame".to_string());
                        }
                    }
                }
                None => std::thread::sleep(Duration::from_millis(2)),
            }
        }
    });

    true
}

/// 停止发布。
#[napi]
pub fn stop_publish() {
    stop_share_audio();
    PUB_STOP.store(true, Ordering::Relaxed);
    PUB_RUNNING.store(false, Ordering::Relaxed);
    PUB_LOCAL.lock().unwrap().take();
    // T-P3B-08：房间关闭，smooth 轨随房间消失——清发布态与源/sid 注册。
    // （编码侧 motion 是否关闭由调用方/内容联动决定：stopNativeShare 主链路会
    // stop_encode 连带停 motion；仅 stop_publish 重发布场景 MOTION_ENABLED 保留。）
    PUB_SMOOTH_PUBLISHED.store(false, Ordering::Relaxed);
    *SMOOTH_SOURCE.lock().unwrap() = None;
    *SMOOTH_SID.lock().unwrap() = None;
}

/// T-P3B-08：screen-smooth 轨按需发布/退订（卡面 ①）。
/// 启用：从 PUB_LOCAL 取 LocalParticipant（start_share_audio 同款模式），建
/// PreEncoded 源（分辨率 720p 固定）+ LocalVideoTrack "screen-smooth" 并发布；
/// 停用：按 SID unpublish 并清注册。发布线程每帧读 SMOOTH_SOURCE 决定 motion
/// 包路由（PUB_SMOOTH_PUBLISHED 为门），无需跨线程通知。
/// 前置：start_publish 已建房间（PUB_LOCAL 在位）+ 编码侧 motion 已开
///（setMotionTrackEnabled(true)）——否则无包可发，发布成功也只会空转。
#[napi]
pub async fn set_smooth_track_enabled(enabled: bool) -> bool {
    if !enabled {
        let sid = SMOOTH_SID.lock().unwrap().take();
        *SMOOTH_SOURCE.lock().unwrap() = None;
        PUB_SMOOTH_PUBLISHED.store(false, Ordering::Relaxed);
        if let Some(sid) = sid {
            let local = PUB_LOCAL.lock().unwrap().clone();
            if let Some(local) = local {
                match local.unpublish_track(&sid).await {
                    Ok(_) => {
                        eprintln!("[screenshare] screen-smooth 轨已退订");
                        true
                    }
                    Err(e) => {
                        *PUB_LAST_ERROR.lock().unwrap() = Some(format!("unpublish smooth: {e}"));
                        false
                    }
                }
            } else {
                // 房间已不在：注册清理即完成（unpublish 无处可发）。
                true
            }
        } else {
            true // 幂等：本来就没发布
        }
    } else {
        if PUB_SMOOTH_PUBLISHED.load(Ordering::Relaxed) {
            return true; // 幂等
        }
        let local = match PUB_LOCAL.lock().unwrap().clone() {
            Some(l) => l,
            None => {
                *PUB_LAST_ERROR.lock().unwrap() =
                    Some("set_smooth_track_enabled: no active publish room".into());
                return false;
            }
        };
        if !crate::encode::motion_track_running() {
            *PUB_LAST_ERROR.lock().unwrap() =
                Some("set_smooth_track_enabled: motion 编码未开启（先 setMotionTrackEnabled(true)）".into());
            return false;
        }
        // 分辨率固定 720p：motion 轨参数表 PROFILE_SMOOTH60 恒定，与 quality 档位
        // 切换解耦（卡面 ④：current_publish_resolution 仅供 quality 轨）。
        let source = NativeVideoSource::new_encoded(VideoResolution { width: 1280, height: 720 });
        let track = LocalVideoTrack::create_video_track("screen-smooth", RtcVideoSource::Native(source.clone()));
        let opts = TrackPublishOptions {
            video_codec: VideoCodec::H264,
            source: TrackSource::Screenshare,
            simulcast: false,
            // PreEncoded 源必须显式 passthrough 后端（黑屏根因注释同 start_publish）。
            video_encoder: VideoEncoderBackend::PreEncoded,
            ..Default::default()
        };
        match local.publish_track(LocalTrack::Video(track), opts).await {
            Ok(publication) => {
                *SMOOTH_SOURCE.lock().unwrap() = Some(source);
                *SMOOTH_SID.lock().unwrap() = Some(publication.sid());
                PUB_SMOOTH_PUBLISHED.store(true, Ordering::Relaxed);
                eprintln!(
                    "[screenshare] screen-smooth 轨已发布（sid {}）",
                    publication.sid()
                );
                true
            }
            Err(e) => {
                *PUB_LAST_ERROR.lock().unwrap() = Some(format!("publish smooth: {e}"));
                false
            }
        }
    }
}

/// 启动共享音频（DES-2026-0816 去除本应用声音）。
/// 在已建立的视频发布房间上增发一条 "screenshare-audio" 轨（ScreenShareAudio），
/// 音频来自 audio.rs 的 WASAPI Process Loopback 采集（exclude_self 控制是否排除本进程）。
/// 采集与发布解耦：启动 WASAPI 采集线程产 10ms PCM 帧，本函数起发布线程喂 capture_frame。
#[napi]
pub fn start_share_audio(exclude_self: bool) -> bool {
    stop_share_audio();
    let local = match PUB_LOCAL.lock().unwrap().clone() {
        Some(l) => l,
        None => {
            *PUB_LAST_ERROR.lock().unwrap() = Some("start_share_audio: no active publish room".into());
            return false;
        }
    };
    // 1. 启动 WASAPI 采集（排除/包含本进程）
    if !crate::audio::start_audio_capture(exclude_self) {
        *PUB_LAST_ERROR.lock().unwrap() = Some("start_audio_capture failed".into());
        return false;
    }

    // 2. 建 NativeAudioSource（48k/2ch，10ms 帧，无 AEC/降噪/AGC——这是系统音转发）
    let source = NativeAudioSource::new(
        AudioSourceOptions {
            echo_cancellation: false,
            noise_suppression: false,
            auto_gain_control: false,
        },
        crate::audio::OUT_SAMPLE_RATE,
        crate::audio::OUT_CHANNELS,
        50, // queue_size_ms
    );
    let track = LocalAudioTrack::create_audio_track(
        "screenshare-audio",
        RtcAudioSource::Native(source.clone()),
    );
    // 用专用 runtime 完成异步发布（保存供复用，避免 runtime drop 断开连接）
    let rt = tokio::runtime::Runtime::new().expect("audio publish runtime");
    {
        let local2 = local.clone();
        let track2 = track.clone();
        rt.block_on(async move { publish_audio_track(local2, track2).await });
    }

    AUD_PUB_STOP.store(false, Ordering::Relaxed);
    AUD_PUB_SENT.store(0, Ordering::Relaxed);

    // 3. 发布线程：从采集队列取 10ms PCM 帧喂 capture_frame（复用上面的 runtime）
    let handle = std::thread::spawn(move || {
        rt.block_on(async move {
            while !AUD_PUB_STOP.load(Ordering::Relaxed) {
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
                        AUD_PUB_SENT.fetch_add(1, Ordering::Relaxed);
                    }
                    None => tokio::time::sleep(Duration::from_millis(2)).await,
                }
            }
        });
    });
    *AUD_PUB_THREAD.lock().unwrap() = Some(handle);
    true
}

/// 在当前房间发布音频轨（async 辅助）。
async fn publish_audio_track(local: LocalParticipant, track: LocalAudioTrack) {
    let opts = TrackPublishOptions {
        source: TrackSource::ScreenshareAudio,
        dtx: false,
        ..Default::default()
    };
    if let Err(e) = local.publish_track(LocalTrack::Audio(track), opts).await {
        *PUB_LAST_ERROR.lock().unwrap() = Some(format!("publish audio track: {e}"));
    }
}

/// 停止共享音频（采集 + 发布）。
#[napi]
pub fn stop_share_audio() {
    AUD_PUB_STOP.store(true, Ordering::Relaxed);
    if let Some(t) = AUD_PUB_THREAD.lock().unwrap().take() {
        let _ = t.join();
    }
    crate::audio::stop_audio_capture();
}

/// 共享音频发布统计。
#[napi(object)]
pub struct ShareAudioStats {
    pub frames_sent: u32,
    pub capture: crate::audio::AudioCaptureStats,
}

#[napi]
pub fn share_audio_stats() -> ShareAudioStats {
    ShareAudioStats {
        frames_sent: AUD_PUB_SENT.load(Ordering::Relaxed) as u32,
        capture: crate::audio::audio_capture_stats(),
    }
}
