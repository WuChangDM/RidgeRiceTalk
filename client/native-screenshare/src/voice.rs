//! T28 原生语音发布（DES-20261001-01 §13.4）：
//! 以 {uid}:voice-native 虚身份独立连接 LiveKit，发布一条麦克风音频轨
//! （NativeAudioSource PCM 喂入，与 publish.rs 的 screenshare-audio 同 API 面）。
//!
//! 数据流（main 进程编排，本模块只负责「连接 + 发布」）：
//!   audio-processor.startCapture → readOutput (f32 LE mono 48k)
//!     → push_voice_pcm(Buffer) → 转换 i16 + 凑满 480 样本(10ms) → capture_frame
//!
//! 设计约束：
//! - napi 导出面与 publish.rs 同风格（start_*/stop_*/..._stats 单例模式，
//!   同时只允许一个语音发布会话——一个麦克风一个发布端）。
//! - Cargo.toml 零新依赖：队列用 std Mutex<VecDeque>（有界、满丢新），
//!   不引入 crossbeam，避免触碰已编译依赖树。
//! - Room 保活：连接后存入 static，stop 时 take + disconnect，避免
//!   「Room drop 即断连」的隐患（publish.rs 靠 LocalParticipant 强引用保活，
//!   这里显式持有更直白）。
//! - stop 幂等；连接断开经事件线程感知并落 connected=false + last_error。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use livekit::options::{AudioEncoding, TrackPublishOptions};
use livekit::prelude::*;
use livekit::webrtc::audio_frame::AudioFrame;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use livekit::webrtc::audio_source::{AudioSourceOptions, RtcAudioSource};
use livekit::{Room, RoomOptions};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

/// 48kHz 单声道 10ms 帧的样本数。libwebrtc AudioFrame 按 10ms 消费，
/// push 进来的样本先累积、凑满 480 才发一帧（audio-processor 的 readOutput
/// 返回任意 480 整数倍长度的块，可能含尾段残样本）。
pub const VOICE_SAMPLES_PER_10MS: usize = 480;
pub const VOICE_SAMPLE_RATE: u32 = 48000;
pub const VOICE_CHANNELS: u32 = 1;

/// 语音默认编码码率上限（bps）。DES-20261103-01 P0-1：SDK 在
/// audio_encoding=None 时会回退 MUSIC 预设（48kbps），设置页的档位因此
/// 完全失效；这里显式下发 AudioEncoding，语音档默认 48kbps。
const VOICE_DEFAULT_MAX_BITRATE: u64 = 48_000;
/// 码率上限允许范围（bps）：低于 8k 语音不可懂，高于 512k 无意义。
const VOICE_MIN_MAX_BITRATE: u64 = 8_000;
const VOICE_MAX_MAX_BITRATE: u64 = 512_000;
/// NativeAudioSource 本地队列默认长度（ms）。P0-7：50ms 队列本身即固定
/// 延迟，收敛到 20ms（= 2 帧 10ms）；启动参数可覆盖。
const VOICE_QUEUE_MS_DEFAULT: u32 = 20;
const VOICE_QUEUE_MS_MIN: u32 = 10;
const VOICE_QUEUE_MS_MAX: u32 = 200;
/// 静音块判定阈值（块内峰值低于该值视为静音，用于静音占比统计）。
const VOICE_SILENCE_PEAK: f32 = 1e-3;

/// 队列上限（块数），由 queue_size_ms / 10 推导（1 块 = 10ms），启动时写入。
static VOICE_QUEUE_MAX_CHUNKS: AtomicU64 = AtomicU64::new(2);
/// 当前会话的编码码率上限（bps），启动时写入，供统计上报。
static VOICE_MAX_BITRATE: AtomicU64 = AtomicU64::new(VOICE_DEFAULT_MAX_BITRATE);
/// 当前会话是否启用 Opus DTX。
static VOICE_DTX: AtomicBool = AtomicBool::new(true);
/// 当前会话本地队列长度（ms）。
static VOICE_QUEUE_MS: AtomicU64 = AtomicU64::new(VOICE_QUEUE_MS_DEFAULT as u64);
/// 已入队的 PCM 块数 / 静音块数 / 累计样本数（统计用）。
static VOICE_PCM_CHUNKS: AtomicU64 = AtomicU64::new(0);
static VOICE_SILENT_CHUNKS: AtomicU64 = AtomicU64::new(0);
static VOICE_PCM_SAMPLES: AtomicU64 = AtomicU64::new(0);

/// 发布线程待发帧队列元素：一段 i16 单声道 48kHz 样本。
type PcmChunk = Vec<i16>;

static VOICE_RUNNING: AtomicBool = AtomicBool::new(false);
static VOICE_STOP: AtomicBool = AtomicBool::new(false);
static VOICE_PUBLISHED_FRAMES: AtomicU64 = AtomicU64::new(0);
static VOICE_DROPPED_CHUNKS: AtomicU64 = AtomicU64::new(0);
static VOICE_CONNECTED: AtomicBool = AtomicBool::new(false);
static VOICE_LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);
static VOICE_STARTED_AT: Mutex<Option<Instant>> = Mutex::new(None);

/// 待发 PCM 队列 + 房间/源句柄。Mutex<Option<Room>> 保活连接；
/// VoiceState 里的 pending 缓冲由发布线程独占（从队列取出的累积），不进 Mutex。
struct VoiceShared {
    queue: VecDeque<PcmChunk>,
    room: Option<Room>,
}

static VOICE_SHARED: Mutex<Option<VoiceShared>> = Mutex::new(None);
static VOICE_PUB_THREAD: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);
static VOICE_EVT_THREAD: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);

fn set_last_error(msg: impl Into<String>) {
    *VOICE_LAST_ERROR.lock().unwrap() = Some(msg.into());
}

/// f32 [-1,1] → i16（clamp 饱和，与常见转换约定一致）。
fn f32_to_i16(sample: f32) -> i16 {
    let v = sample * 32767.0;
    if v >= 32767.0 {
        32767
    } else if v <= -32768.0 {
        -32768
    } else {
        v as i16
    }
}

/// 把一段 f32 LE 样本切成 10ms 帧序列（纯逻辑，cargo test 覆盖）。
/// 返回所有完整帧拼接后的样本序列长度必为 n_frames * 480。
fn chunk_frames(samples: &[f32]) -> Vec<Vec<i16>> {
    let mut out = Vec::with_capacity(samples.len() / VOICE_SAMPLES_PER_10MS + 1);
    let mut chunk = Vec::with_capacity(VOICE_SAMPLES_PER_10MS);
    for s in samples {
        chunk.push(f32_to_i16(*s));
        if chunk.len() == VOICE_SAMPLES_PER_10MS {
            out.push(std::mem::take(&mut chunk));
        }
    }
    if !chunk.is_empty() {
        // 尾段残样本：零填充到一帧（发布端保持 10ms 节奏，避免 jitter buffer 抖动）
        chunk.resize(VOICE_SAMPLES_PER_10MS, 0);
        out.push(chunk);
    }
    out
}

/// 语音发布启动参数（DES-20261103-01 P0-1/P0-5/P0-7）。
#[napi(object)]
pub struct VoiceStartOptions {
    /// LiveKit ws url
    pub url: String,
    /// 服务端签发的 {uid}:voice-native token（含 identity）
    pub token: String,
    /// 诊断用 identity（token 内已含，此处仅日志对齐）
    pub identity: String,
    /// 编码码率上限 bps（P0-1；省略 = 48000，越界自动收敛到 8k~512k）
    pub max_bitrate: Option<u32>,
    /// Opus DTX（P0-5；省略 = true，静音时停止发送）
    pub dtx: Option<bool>,
    /// NativeAudioSource 本地队列 ms（P0-7；省略 = 20，收敛到 10~200）
    pub queue_size_ms: Option<u32>,
}

/// 归一化启动参数 → (码率, DTX, 队列 ms, 队列上限块数)。纯函数，单测覆盖。
fn normalize_voice_options(
    max_bitrate: Option<u32>,
    dtx: Option<bool>,
    queue_size_ms: Option<u32>,
) -> (u64, bool, u32, usize) {
    let bitrate = max_bitrate
        .map(|v| v as u64)
        .unwrap_or(VOICE_DEFAULT_MAX_BITRATE)
        .clamp(VOICE_MIN_MAX_BITRATE, VOICE_MAX_MAX_BITRATE);
    let dtx = dtx.unwrap_or(true);
    let queue_ms = queue_size_ms
        .unwrap_or(VOICE_QUEUE_MS_DEFAULT)
        .clamp(VOICE_QUEUE_MS_MIN, VOICE_QUEUE_MS_MAX);
    // 1 块 = 10ms；至少 1 块，避免上限为 0 时永远丢包
    let max_chunks = ((queue_ms / 10) as usize).max(1);
    (bitrate, dtx, queue_ms, max_chunks)
}

/// 入队并保持「最新优先」：超过上限时丢最旧块，返回丢弃块数。
/// P0-7 要求队列满丢最旧（实时语音宁可丢历史也不累积延迟）。
fn enqueue_keep_freshest(
    queue: &mut VecDeque<PcmChunk>,
    chunk: PcmChunk,
    max_chunks: usize,
) -> u32 {
    let mut dropped = 0u32;
    while queue.len() >= max_chunks.max(1) {
        if queue.pop_front().is_some() {
            dropped += 1;
        } else {
            break;
        }
    }
    queue.push_back(chunk);
    dropped
}

/// 开始语音发布：以服务端签发的 {uid}:voice-native token 独立连接 LiveKit，
/// 发布一条 "rrt-voice-native" 麦克风轨。成功后调用方经 push_voice_pcm 喂 PCM。
#[napi]
pub async fn start_voice_publish(options: VoiceStartOptions) -> bool {
    let VoiceStartOptions { url, token, identity, max_bitrate, dtx, queue_size_ms } = options;
    let (bitrate, dtx, queue_ms, queue_max_chunks) =
        normalize_voice_options(max_bitrate, dtx, queue_size_ms);
    VOICE_MAX_BITRATE.store(bitrate, Ordering::Relaxed);
    VOICE_DTX.store(dtx, Ordering::Relaxed);
    VOICE_QUEUE_MS.store(queue_ms as u64, Ordering::Relaxed);
    VOICE_QUEUE_MAX_CHUNKS.store(queue_max_chunks as u64, Ordering::Relaxed);
    stop_voice_publish();
    VOICE_RUNNING.store(false, Ordering::Relaxed);
    VOICE_CONNECTED.store(false, Ordering::Relaxed);
    VOICE_PUBLISHED_FRAMES.store(0, Ordering::Relaxed);
    VOICE_DROPPED_CHUNKS.store(0, Ordering::Relaxed);
    VOICE_PCM_CHUNKS.store(0, Ordering::Relaxed);
    VOICE_SILENT_CHUNKS.store(0, Ordering::Relaxed);
    VOICE_PCM_SAMPLES.store(0, Ordering::Relaxed);
    *VOICE_LAST_ERROR.lock().unwrap() = None;
    *VOICE_STARTED_AT.lock().unwrap() = Some(Instant::now());

    // 连接（token 已含 identity，与 screenshare 同约定：原生模块不本地重签）
    let (room_obj, mut events) = match Room::connect(&url, &token, RoomOptions::default()).await {
        Ok(r) => r,
        Err(e) => {
            set_last_error(format!("voice connect: {e}"));
            return false;
        }
    };

    // 麦克风源：处理（RNNoise 等）已在 audio-processor 完成，这里关闭所有浏览器侧
    // 等价处理（libwebrtc 内置 AEC/NS/AGC），保持 PCM 透传。
    let source = NativeAudioSource::new(
        AudioSourceOptions {
            echo_cancellation: false,
            noise_suppression: false,
            auto_gain_control: false,
        },
        VOICE_SAMPLE_RATE,
        VOICE_CHANNELS,
        queue_ms, // P0-7：50ms → 20ms（可配置，收敛 10~200）
    );
    let track = LocalAudioTrack::create_audio_track(
        "rrt-voice-native",
        RtcAudioSource::Native(source.clone()),
    );

    let local = room_obj.local_participant();
    let opts = TrackPublishOptions {
        source: TrackSource::Microphone,
        // P0-5：语音开启 DTX（静音时停止发包，节省上行）；音乐 profile 的
        // dtx=false 属 P2 预留，不在 P0 范围。
        dtx,
        // P0-1：显式下发码率上限，否则 SDK 回退 MUSIC 预设（48kbps），
        // 设置页 32/64/96/128k 档位全部失效。
        audio_encoding: Some(AudioEncoding { max_bitrate: bitrate }),
        ..Default::default()
    };
    if let Err(e) = local.publish_track(LocalTrack::Audio(track), opts).await {
        set_last_error(format!("voice publish track: {e}"));
        return false;
    }

    VOICE_SHARED.lock().unwrap().replace(VoiceShared {
        queue: VecDeque::new(),
        room: Some(room_obj),
    });
    VOICE_STOP.store(false, Ordering::Relaxed);
    VOICE_CONNECTED.store(true, Ordering::Relaxed);
    VOICE_RUNNING.store(true, Ordering::Relaxed);

    // 事件线程：感知断连（连接断开/被踢/网络失败）。recv 返回 None 即通道关闭。
    // 用独立 std::thread + 借用 publish.rs 同款做法：livekit events receiver 是
    // UnboundedReceiver，block_on 轮询即可，不需要独占 runtime。
    let evt = std::thread::spawn(move || {
        let rt = tokio::runtime::Runtime::new().expect("voice event runtime");
        rt.block_on(async move {
            // RoomEvent / ConnectionState 均经 livekit::prelude 导入（见文件头）
            while let Some(ev) = events.recv().await {
                match ev {
                    RoomEvent::Disconnected { .. } => {
                        VOICE_CONNECTED.store(false, Ordering::Relaxed);
                        set_last_error("voice room disconnected");
                        break;
                    }
                    RoomEvent::ConnectionStateChanged(state) => {
                        let connected = matches!(state, ConnectionState::Connected);
                        VOICE_CONNECTED.store(connected, Ordering::Relaxed);
                    }
                    _ => {}
                }
                if VOICE_STOP.load(Ordering::Relaxed) {
                    break;
                }
            }
        });
    });
    *VOICE_EVT_THREAD.lock().unwrap() = Some(evt);

    // 发布线程：从队列取 PCM 块，累积凑满 480 样本发 10ms 帧。
    let pub_thread = std::thread::spawn(move || {
        let rt = tokio::runtime::Runtime::new().expect("voice publish runtime");
        rt.block_on(async move {
            let mut pending: Vec<i16> = Vec::with_capacity(VOICE_SAMPLES_PER_10MS * 4);
            loop {
                if VOICE_STOP.load(Ordering::Relaxed) {
                    break;
                }
                let chunk = {
                    let mut shared = VOICE_SHARED.lock().unwrap();
                    match shared.as_mut() {
                        Some(s) => s.queue.pop_front(),
                        None => None, // 已 stop（shared 被 take）→ 退出
                    }
                };
                match chunk {
                    Some(pcm) => {
                        pending.extend_from_slice(&pcm);
                        while pending.len() >= VOICE_SAMPLES_PER_10MS {
                            let frame_data: Vec<i16> =
                                pending.drain(..VOICE_SAMPLES_PER_10MS).collect();
                            let frame = AudioFrame {
                                data: frame_data.into(),
                                sample_rate: VOICE_SAMPLE_RATE,
                                num_channels: VOICE_CHANNELS,
                                samples_per_channel: VOICE_SAMPLES_PER_10MS as u32,
                            };
                            let _ = source.capture_frame(&frame).await;
                            VOICE_PUBLISHED_FRAMES.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    None => {
                        // 队列空：若连接已断且已停止则退出；否则短睡等待新数据
                        if !VOICE_CONNECTED.load(Ordering::Relaxed)
                            && VOICE_STOP.load(Ordering::Relaxed)
                        {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(2)).await;
                    }
                }
            }
        });
    });
    *VOICE_PUB_THREAD.lock().unwrap() = Some(pub_thread);

    let _ = identity; // identity 已含在 token 里，参数仅为日志/诊断对齐
    true
}

/// 喂一段处理后的 PCM（f32 LE 单声道 48kHz，来自 audio-processor readOutput）。
/// 队列满时丢**最旧**块并计 droppedChunks（P0-7：宁可丢历史不累积延迟）。
/// 同时累计静音占比与样本数，供 P0-9 统计上报。
#[napi]
pub fn push_voice_pcm(data: Buffer) -> u32 {
    if !VOICE_RUNNING.load(Ordering::Relaxed) {
        return 0;
    }
    let samples: &[f32] = {
        // Buffer 内部即字节切片；f32 长度必须是 4 的倍数
        let bytes = data.as_ref();
        let usable = bytes.len() - (bytes.len() % 4);
        // 安全性：f32 对齐 4 字节，Buffer 来自 Node ArrayBuffer（对齐保证）
        unsafe { std::slice::from_raw_parts(bytes.as_ptr() as *const f32, usable / 4) }
    };
    // 静音统计：块内峰值 < 阈值视为静音（与统计口径一致：静音时停止推帧）
    let mut silent = 0u64;
    let mut samples_total = 0u64;
    for s in samples.iter() {
        if s.abs() > VOICE_SILENCE_PEAK {
            samples_total += 1;
        }
    }
    let frames = chunk_frames(samples);
    let max_chunks = VOICE_QUEUE_MAX_CHUNKS.load(Ordering::Relaxed) as usize;
    let mut dropped: u32 = 0;
    let mut shared = VOICE_SHARED.lock().unwrap();
    if let Some(s) = shared.as_mut() {
        for f in frames {
            if f.iter().all(|v| (*v as f32 / 32767.0).abs() <= VOICE_SILENCE_PEAK) {
                silent += 1;
            }
            dropped += enqueue_keep_freshest(&mut s.queue, f, max_chunks);
        }
    }
    VOICE_PCM_CHUNKS.fetch_add(1, Ordering::Relaxed);
    VOICE_PCM_SAMPLES.fetch_add(samples_total, Ordering::Relaxed);
    VOICE_SILENT_CHUNKS.fetch_add(silent, Ordering::Relaxed);
    if dropped > 0 {
        VOICE_DROPPED_CHUNKS.fetch_add(dropped as u64, Ordering::Relaxed);
    }
    dropped
}

/// 停止语音发布（幂等）：停喂线程 → undepublish（disconnect 隐式撤轨）→ 断连。
/// 与 screenshare 的 stop_publish 不同，这里显式断开房间：虚身份连接不应残留。
///
/// M2-7：成功停止后必须把本进程计数清零（含早退分支），否则进程级全局计数会把
/// 上一轮会话的 publishedFrames/droppedChunks 读成「当前轮」，与 state.status 互相矛盾。
#[napi]
pub fn stop_voice_publish() {
    if !VOICE_RUNNING.swap(false, Ordering::Relaxed) && VOICE_SHARED.lock().unwrap().is_none() {
        // 从未启动或已停止：仍走一遍清理保证幂等
        VOICE_STOP.store(true, Ordering::Relaxed);
        join_threads();
        reset_voice_counters();
        return;
    }
    VOICE_STOP.store(true, Ordering::Relaxed);
    // 排空队列并 take 房间（drop 前显式 disconnect）
    let room = {
        let mut shared = VOICE_SHARED.lock().unwrap();
        match shared.take() {
            Some(mut s) => {
                s.queue.clear();
                s.room.take()
            }
            None => None,
        }
    };
    join_threads();
    if let Some(room) = room {
        // livekit 0.8.2 断连方法是 Room::close（非 disconnect）；2s 超时防挂。
        // P0-1 回归修复：本函数会被 `start_voice_publish`（async fn，运行在 napi 的 tokio
        // runtime 线程上）同步调用；若在此直接 `Runtime::new().block_on(...)` 就会嵌套建
        // runtime 而 panic（"Cannot start a runtime from within a runtime"），真实用户路径是
        // 切频道/重开麦时的第二次 start。改为在独立 OS 线程里建 runtime，线程内没有 runtime
        // 上下文，既避免嵌套、又不阻塞调用方 runtime 的调度器。
        let closer = std::thread::Builder::new()
            .name("voice-stop-close".into())
            .spawn(move || {
                if let Ok(rt) = tokio::runtime::Runtime::new() {
                    rt.block_on(async move {
                        let _ = tokio::time::timeout(Duration::from_secs(2), room.close()).await;
                    });
                }
            });
        if let Ok(handle) = closer {
            let _ = handle.join();
        }
    }
    VOICE_CONNECTED.store(false, Ordering::Relaxed);
    reset_voice_counters();
}

/// M2-7：清零本进程的语音发布计数与会话元数据（stop 成功路径 + 早退路径都调用）。
/// 保留 max_bitrate/dtx/queue_size_ms 等「下一次会重新写入的配置回声」，避免清空后
/// 旧值被误读成默认值；只清「属于某一轮会话」的累积量。
fn reset_voice_counters() {
    VOICE_PUBLISHED_FRAMES.store(0, Ordering::Relaxed);
    VOICE_DROPPED_CHUNKS.store(0, Ordering::Relaxed);
    VOICE_PCM_CHUNKS.store(0, Ordering::Relaxed);
    VOICE_SILENT_CHUNKS.store(0, Ordering::Relaxed);
    VOICE_PCM_SAMPLES.store(0, Ordering::Relaxed);
    *VOICE_LAST_ERROR.lock().unwrap() = None;
    *VOICE_STARTED_AT.lock().unwrap() = None;
}

fn join_threads() {
    if let Some(t) = VOICE_PUB_THREAD.lock().unwrap().take() {
        let _ = t.join();
    }
    if let Some(t) = VOICE_EVT_THREAD.lock().unwrap().take() {
        let _ = t.join();
    }
}

/// 语音发布统计（轮询面：main 编排器定时拉取后经 IPC onStats 推给 renderer）。
#[napi(object)]
pub struct VoicePublishStats {
    pub running: bool,
    pub connected: bool,
    pub published_frames: f64,
    pub dropped_chunks: f64,
    /// 会话时长 ms（自 start_voice_publish 起）
    pub duration_ms: f64,
    pub last_error: Option<String>,
    /// P0-9：编码码率上限（bps），验证档位是否真正下发
    pub max_bitrate: f64,
    /// P0-9：本会话是否启用 DTX
    pub dtx: bool,
    /// P0-9：本地队列长度（ms）与当前积压（块数 / 毫秒）
    pub queue_size_ms: f64,
    pub queue_chunks: f64,
    pub queue_depth_ms: f64,
    /// P0-9：静音块数 / 入队块数 / 静音占比（0~1）
    pub silent_chunks: f64,
    pub pcm_chunks: f64,
    pub silence_ratio: f64,
    /// P0-9：非静音样本数（用于估算有效上行）
    pub voiced_samples: f64,
    /// M2-7：实际在跑的发布实现（`"legacy-native"` / `"nae"` / `"none"`）。
    /// 与 `running` 必须能互相解释：`running=false` 时恒为 `"none"`。
    pub active_engine: String,
}

#[napi]
pub fn voice_publish_stats() -> VoicePublishStats {
    let duration_ms = match VOICE_STARTED_AT.lock().unwrap().as_ref() {
        Some(t) => t.elapsed().as_millis() as f64,
        None => 0.0,
    };
    let queue_chunks = VOICE_SHARED
        .lock()
        .unwrap()
        .as_ref()
        .map(|s| s.queue.len())
        .unwrap_or(0) as f64;
    let queue_ms = VOICE_QUEUE_MS.load(Ordering::Relaxed) as f64;
    let pcm_chunks = VOICE_PCM_CHUNKS.load(Ordering::Relaxed) as f64;
    let silent_chunks = VOICE_SILENT_CHUNKS.load(Ordering::Relaxed) as f64;
    let running = VOICE_RUNNING.load(Ordering::Relaxed);
    VoicePublishStats {
        running,
        connected: VOICE_CONNECTED.load(Ordering::Relaxed),
        published_frames: VOICE_PUBLISHED_FRAMES.load(Ordering::Relaxed) as f64,
        dropped_chunks: VOICE_DROPPED_CHUNKS.load(Ordering::Relaxed) as f64,
        duration_ms,
        last_error: VOICE_LAST_ERROR.lock().unwrap().clone(),
        max_bitrate: VOICE_MAX_BITRATE.load(Ordering::Relaxed) as f64,
        dtx: VOICE_DTX.load(Ordering::Relaxed),
        queue_size_ms: queue_ms,
        queue_chunks,
        queue_depth_ms: queue_chunks * 10.0,
        silent_chunks,
        pcm_chunks,
        silence_ratio: if pcm_chunks > 0.0 { silence_pct(silent_chunks, pcm_chunks) } else { 0.0 },
        voiced_samples: VOICE_PCM_SAMPLES.load(Ordering::Relaxed) as f64,
        // M2-7：本函数只描述 legacy 原生发布链路；NAE 接管后由 `nae::engine` 自己报。
        active_engine: if running { "legacy-native".to_string() } else { "none".to_string() },
    }
}

/// Unix 毫秒时间戳（测试辅助：核对 duration 语义）。
#[napi]
pub fn voice_unix_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// 静音占比（0~1）；单独抽函数便于单测边界（分母 0 时返回 0）。
fn silence_pct(silent: f64, total: f64) -> f64 {
    if total <= 0.0 {
        0.0
    } else {
        (silent / total).clamp(0.0, 1.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_voice_options_defaults_and_clamps() {
        // 默认：48kbps / DTX 开 / 20ms 队列（2 块）
        assert_eq!(normalize_voice_options(None, None, None), (48_000, true, 20, 2));
        // 档位原样下发（P0-1 的 32/64/96/128k）
        assert_eq!(normalize_voice_options(Some(32_000), None, None).0, 32_000);
        assert_eq!(normalize_voice_options(Some(128_000), None, None).0, 128_000);
        // 越界收敛，防误配打爆上行
        assert_eq!(normalize_voice_options(Some(1_000), None, None).0, 8_000);
        assert_eq!(normalize_voice_options(Some(999_999), None, None).0, 512_000);
        // DTX 可关（音乐 profile 预留）
        assert!(!normalize_voice_options(None, Some(false), None).1);
        // 队列 ms 收敛到 10~200，且块数 = ms/10（至少 1）
        assert_eq!(normalize_voice_options(None, None, Some(1)), (48_000, true, 10, 1));
        assert_eq!(normalize_voice_options(None, None, Some(500)).2, 200);
        assert_eq!(normalize_voice_options(None, None, Some(50)), (48_000, true, 50, 5));
    }

    #[test]
    fn enqueue_drops_oldest_when_full() {
        let mut q: VecDeque<PcmChunk> = VecDeque::new();
        for i in 0..3 {
            let dropped = enqueue_keep_freshest(&mut q, vec![i as i16], 2);
            if i < 2 {
                assert_eq!(dropped, 0);
            } else {
                // 第 3 块入队时丢最旧的第 0 块
                assert_eq!(dropped, 1);
            }
        }
        assert_eq!(q.len(), 2);
        assert_eq!(q.front().unwrap()[0], 1, "队列头必须是最旧但仍在窗口内的块");
        assert_eq!(q.back().unwrap()[0], 2);
    }

    #[test]
    fn silence_pct_boundaries() {
        assert_eq!(silence_pct(0.0, 0.0), 0.0);
        assert_eq!(silence_pct(5.0, 10.0), 0.5);
        assert_eq!(silence_pct(20.0, 10.0), 1.0, "占比必须 clamp 到 1");
    }

    #[test]
    fn f32_to_i16_saturates() {
        assert_eq!(f32_to_i16(0.0), 0);
        assert_eq!(f32_to_i16(1.0), 32767);
        assert_eq!(f32_to_i16(-1.0), -32767);
        assert_eq!(f32_to_i16(2.0), 32767);
        assert_eq!(f32_to_i16(-2.0), -32768);
        assert_eq!(f32_to_i16(0.5), 16383); // 32767*0.5 = 16383.5 截断
    }

    #[test]
    fn chunk_frames_exact_multiple() {
        // 960 样本 = 2 帧
        let samples: Vec<f32> = vec![0.5; 960];
        let frames = chunk_frames(&samples);
        assert_eq!(frames.len(), 2);
        assert!(frames.iter().all(|f| f.len() == VOICE_SAMPLES_PER_10MS));
        assert!(frames.iter().all(|f| f[0] == 16383));
    }

    #[test]
    fn chunk_frames_partial_tail_zero_padded() {
        // 480 + 100 尾样本 → 2 帧，第二帧 100 个有效 + 380 个 0
        let mut samples = vec![0.25f32; 480];
        samples.extend(vec![0.5f32; 100]);
        let frames = chunk_frames(&samples);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[1][99], f32_to_i16(0.5));
        assert_eq!(frames[1][100], 0);
        assert_eq!(frames[1].len(), VOICE_SAMPLES_PER_10MS);
    }

    #[test]
    fn chunk_frames_empty_is_empty() {
        assert!(chunk_frames(&[]).is_empty());
    }

    #[test]
    fn chunk_frames_discards_trailing_partial_bytes_via_caller() {
        // 非整 4 字节由 push_voice_pcm 的 usable 截断处理，这里验证 f32 序列正常路径
        let samples: Vec<f32> = vec![1.0; 480];
        let frames = chunk_frames(&samples);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0][0], 32767);
    }

    /// M2-7：stop 之后统计必须自洽（running=false / 计数清零 / activeEngine="none"），
    /// 防止上一轮残留被读成当前轮（T1-a 的「设置页 disabled 但 publishedFrames 在涨」）。
    #[test]
    fn stop_clears_session_counters_and_engine() {
        // 未启动场景走早退分支，同样必须清零
        stop_voice_publish();
        let s = voice_publish_stats();
        assert!(!s.running);
        assert_eq!(s.published_frames, 0.0);
        assert_eq!(s.dropped_chunks, 0.0);
        assert_eq!(s.pcm_chunks, 0.0);
        assert_eq!(s.active_engine, "none");
        assert!(s.last_error.is_none());
        assert_eq!(s.duration_ms, 0.0);
    }
}
