//! NAE 下行渲染（2.2.0 P1，设计文档 §4.3 / §5.1）。
//!
//! 输出设备时钟是**唯一 master**：cpal 输出回调每次触发时 `pull` 混音结果，
//! 严禁 sleep 轮询、严禁把 `SystemTime::now()` 当音频时间戳。
//!
//! 回调内纪律（§5.2）：
//! - 混音器用 `try_lock`（见 [`Mixer::mix_frame`]），拿不到锁输出静音，**不等待**；
//! - 重采样用本模块的流式线性插值（缓冲预分配，不扩容、不分配）；
//! - 参考环写入用 `try_push`（见 [`aec_ref_render::push_frame`]），不等待；
//! - 不做日志 IO（错误只进原子计数与短错误串）。
//!
//! 设备采样率 ≠ 48 kHz 时由 [`StreamResampler`] 转换（48 kHz 混音 → 设备率），
//! 声道数任意：单声道混音复制到所有声道（WASAPI 共享混音格式常见 2ch）。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

use super::aec_ref_render;
use super::mixer::{AudioChunk, Mixer, MIX_FRAME_SAMPLES};
use super::ring::NAE_SAMPLE_RATE;
use super::{NaeError, NaeErrorCode};

/// 输出回调预分配的 pending 容量（样本）；足够容纳 4 个 48 kHz 帧。
const PENDING_CAPACITY: usize = MIX_FRAME_SAMPLES * 8;

/// 流式线性插值重采样（48 kHz → 设备率）。
///
/// `pos` 以「当前输入块」为坐标系；`i=-1` 表示上一块最后一个样本（用 `prev`），
/// 因此跨回调相位连续。`Vec` 由调用方复用，`process` 内不分配（容量足够时）。
#[derive(Debug, Clone)]
pub struct StreamResampler {
    ratio: f64,
    pos: f64,
    prev: Option<f32>,
    passthrough: bool,
}

impl StreamResampler {
    pub fn new(from_rate: u32, to_rate: u32) -> Self {
        let ratio = if from_rate == 0 {
            1.0
        } else {
            to_rate as f64 / from_rate as f64
        };
        Self {
            ratio,
            pos: 0.0,
            prev: None,
            passthrough: (ratio - 1.0).abs() < 1e-9,
        }
    }

    pub fn is_passthrough(&self) -> bool {
        self.passthrough
    }

    /// 处理一块输入，`out` 先清空再写入（复用容量，不依赖分配）。
    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        out.clear();
        if self.passthrough {
            out.extend_from_slice(input);
            return;
        }
        let n = input.len();
        if n == 0 {
            return;
        }
        let mut pos = self.pos;
        let step = 1.0 / self.ratio;
        while pos + 1.0 < n as f64 {
            let i = pos.floor() as isize;
            let frac = (pos - i as f64) as f32;
            let a = if i < 0 {
                self.prev.unwrap_or(0.0)
            } else {
                input[i as usize]
            };
            let b = input[(i + 1) as usize];
            out.push(a + (b - a) * frac);
            pos += step;
        }
        self.prev = input.last().copied().or(self.prev);
        // 换到下一块的坐标系：pos 可能落在 [-1, step) 内，i=-1 分支衔接 prev。
        self.pos = pos - n as f64;
    }
}

/// 渲染计数器（全局单例 `LAST` 持有，napi 读取）。
#[derive(Debug)]
pub struct RenderCounters {
    running: AtomicBool,
    device_name: Mutex<String>,
    device_rate: AtomicU64,
    channels: AtomicU64,
    frames_rendered: AtomicU64,
    callbacks: AtomicU64,
    mix_lock_misses: AtomicU64,
    underruns: AtomicU64,
    ref_pushes: AtomicU64,
    ref_drops: AtomicU64,
    errors: AtomicU64,
    last_error: Mutex<Option<String>>,
}

impl RenderCounters {
    fn new(device_name: String, device_rate: u32, channels: u16) -> Self {
        Self {
            running: AtomicBool::new(true),
            device_name: Mutex::new(device_name),
            device_rate: AtomicU64::new(device_rate as u64),
            channels: AtomicU64::new(channels as u64),
            frames_rendered: AtomicU64::new(0),
            callbacks: AtomicU64::new(0),
            mix_lock_misses: AtomicU64::new(0),
            underruns: AtomicU64::new(0),
            ref_pushes: AtomicU64::new(0),
            ref_drops: AtomicU64::new(0),
            errors: AtomicU64::new(0),
            last_error: Mutex::new(None),
        }
    }

    fn set_error(&self, msg: impl Into<String>) {
        self.errors.fetch_add(1, Ordering::Relaxed);
        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(msg.into());
    }
}

/// 最后一次 render 会话的统计快照（napi 层转 object）。
#[derive(Debug, Clone, Default)]
pub struct RenderStatsSnapshot {
    pub running: bool,
    pub device_name: String,
    pub device_rate: u32,
    pub channels: u32,
    pub frames_rendered: u64,
    pub callbacks: u64,
    pub mix_lock_misses: u64,
    pub underruns: u64,
    pub ref_pushes: u64,
    pub ref_drops: u64,
    pub errors: u64,
    pub last_error: Option<String>,
}

static LAST: Mutex<Option<Arc<RenderCounters>>> = Mutex::new(None);

/// 设备句柄：drop 即停止输出流；`Drop` 同时把 running 置 false。
pub struct RenderHandle {
    _stream: cpal::Stream,
    counters: Arc<RenderCounters>,
}

impl Drop for RenderHandle {
    fn drop(&mut self) {
        self.counters.running.store(false, Ordering::Relaxed);
    }
}

impl RenderHandle {
    pub fn device_name(&self) -> String {
        self.counters
            .device_name
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

fn find_output_device(
    device_id: Option<&str>,
) -> Result<(cpal::Device, String), NaeError> {
    let host = cpal::default_host();
    let device = match device_id {
        Some(want) if !want.trim().is_empty() => {
            let mut available: Vec<String> = Vec::new();
            let mut found = None;
            for d in host
                .output_devices()
                .map_err(|e| NaeError::new(NaeErrorCode::RenderFailed, format!("枚举输出设备失败: {e}")))?
            {
                let name = d.description().map(|n| n.name().to_string()).unwrap_or_default();
                if name == want {
                    found = Some(d);
                    break;
                }
                available.push(name);
            }
            found.ok_or_else(|| {
                NaeError::new(
                    NaeErrorCode::RenderFailed,
                    format!("未找到输出设备 `{want}`（可用: {}）", available.join(", ")),
                )
            })?
        }
        _ => host
            .default_output_device()
            .ok_or_else(|| NaeError::new(NaeErrorCode::NoDevice, "系统无默认输出设备"))?,
    };
    let name = device
        .description()
        .map(|d| d.name().to_string())
        .unwrap_or_else(|_| "unknown".to_string());
    Ok((device, name))
}

/// 启动下行渲染。返回的句柄 drop 即停止（session 停止时显式 drop）。
///
/// T-AUD-01：参考环不再在启动时 move 进闭包（`ref_ring` 参数已删）——输出回调内
/// 经 [`aec_ref_render::try_ring`] 动态取环，运行中热切换装/卸参考环对回调即时生效。
pub fn start(mixer: Arc<Mixer>, device_id: Option<String>) -> Result<RenderHandle, NaeError> {
    let (device, device_name) = find_output_device(device_id.as_deref())?;
    let supported = device
        .default_output_config()
        .map_err(|e| NaeError::new(NaeErrorCode::RenderFailed, format!("读取输出设备配置失败: {e}")))?;
    if supported.sample_format() != cpal::SampleFormat::F32 {
        return Err(NaeError::new(
            NaeErrorCode::RenderFailed,
            format!(
                "输出设备 `{device_name}` 采样格式 {:?} 不受支持（需 f32）",
                supported.sample_format()
            ),
        ));
    }
    let config: cpal::StreamConfig = supported.config();
    let device_rate = config.sample_rate;
    let channels = config.channels;
    if channels == 0 {
        return Err(NaeError::new(
            NaeErrorCode::RenderFailed,
            format!("输出设备 `{device_name}` 声道数为 0"),
        ));
    }

    let counters = Arc::new(RenderCounters::new(
        device_name.clone(),
        device_rate,
        channels,
    ));
    *LAST.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(&counters));

    let counters_cb = Arc::clone(&counters);
    let counters_err = Arc::clone(&counters);
    let mut resampler = StreamResampler::new(NAE_SAMPLE_RATE, device_rate);
    let mut pending: VecDeque<f32> = VecDeque::with_capacity(PENDING_CAPACITY);
    let mut chunk: AudioChunk = [0.0f32; MIX_FRAME_SAMPLES];
    // 预分配覆盖 48k→192k 的最坏上采样（4×480），回调内不扩容。
    let mut scratch: Vec<f32> = Vec::with_capacity(MIX_FRAME_SAMPLES * 4 + 16);
    let ch = channels as usize;

    let stream = device
        .build_output_stream(
            config,
            move |data: &mut [f32], _info: &cpal::OutputCallbackInfo| {
                counters_cb.callbacks.fetch_add(1, Ordering::Relaxed);
                fill_output(
                    data,
                    ch,
                    &mixer,
                    &mut resampler,
                    &mut pending,
                    &mut chunk,
                    &mut scratch,
                    &counters_cb,
                );
            },
            move |e: cpal::Error| {
                let msg = format!("{e}");
                let lower = msg.to_ascii_lowercase();
                if lower.contains("underrun") || lower.contains("overrun") {
                    // 可恢复告警：只计数，不占 lastError（与采集侧同口径）。
                    counters_err.underruns.fetch_add(1, Ordering::Relaxed);
                } else {
                    counters_err.set_error(format!("NAE_RENDER_STREAM: {msg}"));
                }
            },
            None,
        )
        .map_err(|e| NaeError::new(NaeErrorCode::RenderFailed, format!("打开输出流失败: {e}")))?;
    stream
        .play()
        .map_err(|e| NaeError::new(NaeErrorCode::RenderFailed, format!("启动输出流失败: {e}")))?;
    eprintln!(
        "[nae] render device: name={device_name} rate={device_rate} ch={channels} resample={}",
        device_rate != NAE_SAMPLE_RATE
    );

    Ok(RenderHandle {
        _stream: stream,
        counters,
    })
}

/// 输出回调主体（抽成纯函数便于无设备单测）。
///
/// T-AUD-01：参考环在每次混帧时经 [`aec_ref_render::try_ring`] 动态获取——
/// 控制路径（热切换装/卸环、clear/detach）短暂持锁时返回 `None`，本帧不写参考
/// （回调纪律 §5.2：绝不等待；丢一帧参考只影响对齐质量，不炸音频）。
#[allow(clippy::too_many_arguments)]
fn fill_output(
    data: &mut [f32],
    channels: usize,
    mixer: &Mixer,
    resampler: &mut StreamResampler,
    pending: &mut VecDeque<f32>,
    chunk: &mut AudioChunk,
    scratch: &mut Vec<f32>,
    counters: &RenderCounters,
) {
    let ch = channels.max(1);
    let frames = data.len() / ch;
    if frames == 0 {
        return;
    }
    while pending.len() < frames {
        let report = mixer.mix_frame(chunk);
        if report.lock_miss {
            counters.mix_lock_misses.fetch_add(1, Ordering::Relaxed);
        }
        if report.underruns > 0 {
            counters
                .underruns
                .fetch_add(report.underruns as u64, Ordering::Relaxed);
        }
        // render 前 master mix 双写参考环（post-limiter，与实际播放一致）。
        if let Some(ring) = aec_ref_render::try_ring() {
            if aec_ref_render::push_frame(&ring, chunk) {
                counters.ref_pushes.fetch_add(1, Ordering::Relaxed);
            } else {
                counters.ref_drops.fetch_add(1, Ordering::Relaxed);
            }
        }
        resampler.process(chunk, scratch);
        pending.extend(scratch.iter().copied());
    }
    for frame in data.chunks_mut(ch) {
        let v = pending.pop_front().unwrap_or(0.0);
        for s in frame.iter_mut() {
            *s = v;
        }
    }
    counters
        .frames_rendered
        .fetch_add(frames as u64, Ordering::Relaxed);
}

/// 最近一次 render 会话统计（未启动过返回默认值）。
pub fn stats() -> RenderStatsSnapshot {
    let guard = LAST.lock().unwrap_or_else(|e| e.into_inner());
    match guard.as_ref() {
        Some(c) => RenderStatsSnapshot {
            running: c.running.load(Ordering::Relaxed),
            device_name: c
                .device_name
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
            device_rate: c.device_rate.load(Ordering::Relaxed) as u32,
            channels: c.channels.load(Ordering::Relaxed) as u32,
            frames_rendered: c.frames_rendered.load(Ordering::Relaxed),
            callbacks: c.callbacks.load(Ordering::Relaxed),
            mix_lock_misses: c.mix_lock_misses.load(Ordering::Relaxed),
            underruns: c.underruns.load(Ordering::Relaxed),
            ref_pushes: c.ref_pushes.load(Ordering::Relaxed),
            ref_drops: c.ref_drops.load(Ordering::Relaxed),
            errors: c.errors.load(Ordering::Relaxed),
            last_error: c
                .last_error
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
        },
        None => RenderStatsSnapshot::default(),
    }
}

/// 清除统计（新会话开始前调用，避免把上一轮 device 信息当成本轮）。
pub fn reset_stats() {
    *LAST.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nae::mixer::{Bus, TrackId, TrackInfo};

    fn counters_for() -> RenderCounters {
        RenderCounters::new("test".into(), NAE_SAMPLE_RATE, 2)
    }

    fn info() -> TrackInfo {
        TrackInfo {
            id: TrackId::new("alice", "TR_1"),
            name: "mic".into(),
            bus: Bus::Voice,
        }
    }

    #[test]
    fn stream_resampler_passthrough_is_bit_exact() {
        let mut r = StreamResampler::new(48_000, 48_000);
        assert!(r.is_passthrough());
        let mut out = Vec::new();
        let input: Vec<f32> = (0..480).map(|i| (i as f32 * 0.01).sin()).collect();
        r.process(&input, &mut out);
        assert_eq!(out, input);
    }

    #[test]
    fn stream_resampler_44100_outputs_right_count_and_keeps_dc() {
        let mut r = StreamResampler::new(48_000, 44_100);
        let mut out = Vec::new();
        r.process(&[0.5f32; 480], &mut out);
        // 480 × 44100/48000 = 441
        assert!((out.len() as i64 - 441).abs() <= 1, "len={}", out.len());
        let steady = &out[10..out.len() - 2];
        assert!(steady.iter().all(|v| (v - 0.5).abs() < 1e-5));
    }

    #[test]
    fn stream_resampler_is_continuous_across_blocks() {
        let mut r = StreamResampler::new(48_000, 24_000);
        let mut out = Vec::new();
        // 常数 0.25 分两块处理，跨界不应出现 0 或跳变
        r.process(&[0.25f32; 480], &mut out);
        let first = out.clone();
        r.process(&[0.25f32; 480], &mut out);
        assert!(first.iter().all(|v| (v - 0.25).abs() < 1e-5));
        assert!(out.iter().all(|v| (v - 0.25).abs() < 1e-5));
    }

    #[test]
    fn fill_output_mixes_into_all_channels() {
        let mixer = Arc::new(Mixer::new());
        let feed = mixer.register_track(info()).unwrap();
        feed.push_mono(&[0.5f32; MIX_FRAME_SAMPLES]);
        let counters = counters_for();
        let mut r = StreamResampler::new(48_000, 48_000);
        let mut pending: VecDeque<f32> = VecDeque::with_capacity(PENDING_CAPACITY);
        let mut chunk = [0.0f32; MIX_FRAME_SAMPLES];
        let mut scratch = Vec::with_capacity(1024);
        let mut data = [0.0f32; 960]; // 480 帧 × 2 声道
        fill_output(
            &mut data,
            2,
            &mixer,
            &mut r,
            &mut pending,
            &mut chunk,
            &mut scratch,
            &counters,
        );
        for frame in data.as_chunks::<2>().0 {
            assert!((frame[0] - 0.5).abs() < 1e-6);
            assert_eq!(frame[0], frame[1], "单声道混音必须复制到所有声道");
        }
        assert_eq!(counters.frames_rendered.load(Ordering::Relaxed), 480);
    }

    #[test]
    fn fill_output_reports_underrun_and_outputs_silence() {
        let mixer = Arc::new(Mixer::new());
        let _feed = mixer.register_track(info()).unwrap();
        let counters = counters_for();
        let mut r = StreamResampler::new(48_000, 48_000);
        let mut pending: VecDeque<f32> = VecDeque::with_capacity(PENDING_CAPACITY);
        let mut chunk = [0.0f32; MIX_FRAME_SAMPLES];
        let mut scratch = Vec::with_capacity(1024);
        let mut data = [1.0f32; 480];
        fill_output(
            &mut data,
            1,
            &mixer,
            &mut r,
            &mut pending,
            &mut chunk,
            &mut scratch,
            &counters,
        );
        assert!(data.iter().all(|v| *v == 0.0));
        assert!(counters.underruns.load(Ordering::Relaxed) >= 1);
    }

    #[test]
    fn fill_output_pushes_reference_frames_when_ring_active() {
        let _g = crate::nae::test_guard::lock();
        aec_ref_render::clear();
        // T-AUD-01：回调内动态取环——装上环后 fill_output 应自动写到它（无需传参）。
        let ring = aec_ref_render::ensure_ring();
        let mixer = Arc::new(Mixer::new());
        let feed = mixer.register_track(info()).unwrap();
        feed.push_mono(&[0.2f32; MIX_FRAME_SAMPLES]);
        let counters = counters_for();
        let mut r = StreamResampler::new(48_000, 48_000);
        let mut pending: VecDeque<f32> = VecDeque::with_capacity(PENDING_CAPACITY);
        let mut chunk = [0.0f32; MIX_FRAME_SAMPLES];
        let mut scratch = Vec::with_capacity(1024);
        let mut data = [0.0f32; 480];
        fill_output(
            &mut data,
            1,
            &mixer,
            &mut r,
            &mut pending,
            &mut chunk,
            &mut scratch,
            &counters,
        );
        assert_eq!(counters.ref_pushes.load(Ordering::Relaxed), 1);
        assert_eq!(ring.len_samples(), MIX_FRAME_SAMPLES);
        aec_ref_render::clear();
    }
}
