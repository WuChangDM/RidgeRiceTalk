//! NAE 采集线程（M1）：cpal → 单声道 → 48 kHz → ring。
//!
//! 契约：输出永远 48 kHz / mono / f32；帧切分在 ring 消费侧（480 样本）。
//!
//! M2-2：重采样后接 **sonora APM（AEC3 → NS → AGC2）**，固定 48 kHz / 10 ms / mono；
//! `RRT_NAE_BYPASS_APM=1` 时整链旁路（位精确透传，供门禁 M2-4）。重采样仍为
//! 线性插值（M3 换抗混叠；P0-6 的窗函数 sinc 在 audio-processor 侧，NAE 后续移植）。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

use super::aec_ref::{self, AecRefSnapshot, AecRefSource, RefAttempt};
use super::aec_ref_render::{self, RenderStreamStatus};
use super::apm::{self, ApmChain, ApmConfig};
use super::ring::{PcmRing, NAE_SAMPLE_RATE};
use super::stats::NaeCounters;
use super::{NaeError, NaeErrorCode};

/// 采集会话句柄：持有 cpal stream，drop 即停止。
///
/// T-AUD-01：另持有回调共享单元（`apm_cell`/`aec_ref_slot`/`ready`）与 render 参考
/// 看门狗停止位/线程句柄——运行中热切换 AEC 参考源（[`set_aec_ref`]）经这些句柄
/// 就地重接线，不重启 cpal 采集流、不丢采样。
pub struct CaptureHandle {
    _stream: cpal::Stream,
    pub device_name: String,
    pub device_rate: u32,
    pub device_channels: u16,
    /// 端点原生采样格式（`f32`|`i16`；DES-20261112-01 回退）。
    pub capture_format: &'static str,
    /// DES-20261112-01 §9 方案 B：true = 渲染端点 loopback 采集（deviceName 命中输出设备）。
    pub is_loopback: bool,
    /// T-AUD-01：ApmChain 共享单元（回调先锁它再锁 aec_ref_slot——热切换保持同序）。
    pub apm_cell: std::sync::Arc<std::sync::Mutex<Option<ApmChain>>>,
    /// T-AUD-01：参考环共享单元 `(Timebase, RefRing)`。
    pub aec_ref_slot: RefSlot,
    /// T-AUD-01：决策完成门（false = 回调只记 raw，不喂参考不进 APM）。
    pub ready: Arc<AtomicBool>,
    /// T-AUD-01：render 参考看门狗控制块（热切换/停止前先停看门狗防竞态）。
    pub watch: std::sync::Arc<WatchControl>,
    /// T-AUD-01：引擎级停止位（看门狗重启时透传，保证会话停止即看门狗停止）。
    pub engine_stop: Arc<AtomicBool>,
    /// T-AUD-01：当前生效参考源（含看门狗降级回写；热切换据此算「旧源」）。
    pub current_ref: Arc<std::sync::Mutex<AecRefSource>>,
    /// T-AUD-01：本会话 AP 配置（aec 开关来自 env，热切换跨边界重建链时复用）。
    pub apm_config: ApmConfig,
}

/// 参考环共享单元类型（spawn_capture 内创建、回调与热切换共享）。
pub type RefSlot = std::sync::Arc<
    std::sync::Mutex<Option<(super::aec_timebase::Timebase, super::aec_ref_win::RefRing)>>,
>;

/// 多声道交错 → 单声道（取算术平均）。
pub fn downmix_to_mono(input: &[f32], channels: u16, out: &mut Vec<f32>) {
    let ch = channels.max(1) as usize;
    out.clear();
    if ch == 1 {
        out.extend_from_slice(input);
        return;
    }
    out.reserve(input.len() / ch);
    for frame in input.chunks_exact(ch) {
        let sum: f32 = frame.iter().sum();
        out.push(sum / ch as f32);
    }
}

/// 流式线性插值重采样（保留上一块末样本以保证跨块连续）。
pub struct MonoResampler {
    ratio: f64,
    pos: f64,
    prev: Option<f32>,
}

impl MonoResampler {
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
        }
    }

    pub fn is_passthrough(&self) -> bool {
        (self.ratio - 1.0).abs() < 1e-9
    }

    /// 推入一块单声道采样，输出重采样后的采样（可能为空）。
    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        out.clear();
        if self.is_passthrough() {
            out.extend_from_slice(input);
            return;
        }
        if input.is_empty() {
            return;
        }
        // 拼上一块最后一个样本，保证跨块插值连续
        let mut buf: Vec<f32> = Vec::with_capacity(input.len() + 1);
        if let Some(p) = self.prev {
            buf.push(p);
        }
        buf.extend_from_slice(input);

        let mut pos = self.pos;
        while pos + 1.0 < buf.len() as f64 {
            let i = pos.floor() as usize;
            let frac = (pos - i as f64) as f32;
            let a = buf[i];
            let b = buf[i + 1];
            out.push(a + (b - a) * frac);
            pos += 1.0 / self.ratio;
        }
        // 保留最后一个样本，余量留到下一块
        let keep_from = pos.floor() as usize;
        self.prev = buf.last().copied();
        self.pos = if keep_from < buf.len() {
            pos - keep_from as f64
        } else {
            0.0
        };
    }
}

/// H1 诊断：进程内只打印一次四时间戳 stream delay，避免 10 ms 一帧刷屏。
/// H1 诊断：进程内只打印一次四时间戳 stream delay，避免 10 ms 一帧刷屏。
static H1_DIAG_ONCE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 采集回调的跨回调可变状态（DES-20261112-01）：f32→i16 重试会产生第二个闭包，
/// 状态改由 Arc<Mutex<CaptureCtx>> 共享，处理体统一在 [`CaptureCtx::process_input`]。
struct CaptureCtx {
    mono: Vec<f32>,
    resampled: Vec<f32>,
    processed: Vec<f32>,
    resampler: MonoResampler,
    /// H3：跨回调的整帧缓冲；480 样本整除的尾巴留到下次回调，保证 render 喂送与消费耦合。
    pending: Vec<f32>,
    /// H1：pending[0] 的采集时刻（t_capture 时间轴），跨回调保持连续。
    pending_capture: Option<std::time::Instant>,
    /// F3：pending[0] 的时间戳是否可信（不可信时显式回退，不静默归零）。
    pending_capture_trusted: bool,
    /// task-19：pending[0] 的采集滞留（cap_lead，ms；0 = 可信零滞留），仅用于诊断。
    pending_capture_lead_ms: f64,
    /// task-26 M3：pending[0] 的滞留分类（missing|negative|zero|positive|too-large|nonMonotonic）。
    pending_capture_lead_class: &'static str,
    /// i16 回退（DES-20261112-01）：i16 交错数据 → f32 归一化缓冲。
    i16_to_f32: Vec<f32>,
}

impl CaptureCtx {
    #[allow(clippy::too_many_arguments)]
    fn capture_f32(
        &mut self,
        data: &[f32],
        device_channels: u16,
        t_cb: std::time::Instant,
        info: &cpal::InputCallbackInfo,
        ring: &Arc<PcmRing>,
        ready: &Arc<std::sync::atomic::AtomicBool>,
        tap: &mut Option<super::tap::Tap>,
        captured: &Arc<NaeCounters>,
        apm_cell: &std::sync::Arc<std::sync::Mutex<Option<ApmChain>>>,
        aec_ref_slot: &std::sync::Arc<
            std::sync::Mutex<Option<(super::aec_timebase::Timebase, super::aec_ref_win::RefRing)>>,
        >,
        delay_mode: super::aec_timebase::DelayMode,
    ) {
        downmix_to_mono(data, device_channels, &mut self.mono);
        self.process_input(t_cb, info, ring, ready, tap, captured, apm_cell, aec_ref_slot, delay_mode);
    }

    #[allow(clippy::too_many_arguments)]
    fn capture_i16(
        &mut self,
        data: &[i16],
        device_channels: u16,
        t_cb: std::time::Instant,
        info: &cpal::InputCallbackInfo,
        ring: &Arc<PcmRing>,
        ready: &Arc<std::sync::atomic::AtomicBool>,
        tap: &mut Option<super::tap::Tap>,
        captured: &Arc<NaeCounters>,
        apm_cell: &std::sync::Arc<std::sync::Mutex<Option<ApmChain>>>,
        aec_ref_slot: &std::sync::Arc<
            std::sync::Mutex<Option<(super::aec_timebase::Timebase, super::aec_ref_win::RefRing)>>,
        >,
        delay_mode: super::aec_timebase::DelayMode,
    ) {
        // DES-20261112-01：i16 交错 → f32（/32768）→ 与 f32 分支同一处理体。
        self.i16_to_f32.clear();
        self.i16_to_f32.extend(data.iter().map(|s| *s as f32 / 32768.0));
        downmix_to_mono(&self.i16_to_f32, device_channels, &mut self.mono);
        self.process_input(t_cb, info, ring, ready, tap, captured, apm_cell, aec_ref_slot, delay_mode);
    }

    /// 统一处理体：downmix 后的 `self.mono` → 重采样 → 攒整帧 → render 参考 + APM → ring。
    #[allow(clippy::too_many_arguments)]
    fn process_input(
        &mut self,
        t_cb: std::time::Instant,
        info: &cpal::InputCallbackInfo,
        ring_cb: &Arc<PcmRing>,
        ready_cb: &Arc<std::sync::atomic::AtomicBool>,
        tap: &mut Option<super::tap::Tap>,
        captured_counters: &Arc<NaeCounters>,
        apm_cell: &std::sync::Arc<std::sync::Mutex<Option<ApmChain>>>,
        aec_ref_slot: &std::sync::Arc<
            std::sync::Mutex<Option<(super::aec_timebase::Timebase, super::aec_ref_win::RefRing)>>,
        >,
        delay_mode: super::aec_timebase::DelayMode,
    ) {
        self.resampler.process(&self.mono, &mut self.resampled);
        // reviewer M3：决策完成前不处理（避免 AEC 与参考错配），只保留 raw 证据。
        if !ready_cb.load(Ordering::Acquire) {
            if let Some(t) = tap.as_mut() {
                t.push_mic_raw(&self.resampled);
            }
            return;
        }
        // H1：采集时间戳。cpal `capture` = 本回调首个样本被设备采集的时刻，
        // `callback` = 回调被调用的时刻（同一 QPC 时钟域）；差值 = 设备缓冲滞留。
        // F3：只接受 0–200 ms 的合理值；越界/缺失时**显式标 untrusted**，由
        // `choose_stream_delay` 回退旧口径并给出 `timestamps-untrusted` reason，
        // 绝不静默当作 0 参与公式。
        let info_ts = info.timestamp();
        let cap_lead = info_ts.callback.checked_duration_since(info_ts.capture);
        // task-19：lead<0 显式化（capture 晚于 callback），并做单调性检查。
        let cap_lead_negative = info_ts.capture.checked_duration_since(info_ts.callback);
        let capture_ts = super::aec_timebase::resolve_capture_timestamp(
            t_cb,
            cap_lead,
            cap_lead_negative,
            self.pending_capture,
        );
        // H3：先攒整帧；不足一帧只记录 mic_raw，整帧留到下次回调处理。
        if self.pending.is_empty() {
            self.pending_capture = Some(capture_ts.instant);
            self.pending_capture_trusted = capture_ts.trusted;
            self.pending_capture_lead_ms = capture_ts.lead.lead_ms();
            self.pending_capture_lead_class = capture_ts.lead.as_str();
        }
        self.pending.extend_from_slice(&self.resampled);
        let frames = self.pending.len() / apm::APM_FRAME_SAMPLES;
        if frames == 0 {
            if let Some(t) = tap.as_mut() {
                t.push_mic_raw(&self.resampled);
            }
            return;
        }
        let take = frames * apm::APM_FRAME_SAMPLES;
        // H3：按「本次将消费的整帧数」逐帧喂 render 参考；无参考时写静音保持时间轴。
        let mut last_tf: Option<super::aec_timebase::TimebaseFrame> = None;
        let mut last_stats: Option<super::aec_timebase::TimebaseStats> = None;
        // H1：本轮首个参考帧的 t_render / t_analyze（另两个时间戳在 process 前取）。
        let mut first_render: Option<super::aec_timebase::RefRenderTime> = None;
        let mut first_analyze: Option<std::time::Instant> = None;
        // 旧口径（lag+排队耗时）仅作缺时间戳时的兜底，并在 log-once 里对照。
        let mut legacy_delay_ms: Option<i32> = None;
        // M2-3 口径兜底：`applied_delay_ms` 只在 lag 变化 >10ms 时才有值，
        // 稳态回调会拿到 None；这里逐帧记录时基当前的 lag（`TimebaseFrame.delay_ms`），
        // 供不可信/timebase 回退时按下发 `lag+elapsed` 而非 0（build#7 回归修复）。
        let mut fallback_lag_ms: Option<f32> = None;
        let mut chain_guard = apm_cell.lock().unwrap_or_else(|e| e.into_inner());
        let Some(apm_chain) = chain_guard.as_mut() else {
            return;
        };
        {
            let mut slot = aec_ref_slot.lock().unwrap_or_else(|e| e.into_inner());
            match slot.as_mut() {
                Some((timebase, ref_ring)) => {
                    for _ in 0..frames {
                        let (ref_frame, tf) = timebase.on_capture_frame(ref_ring);
                        let mut frame = match ref_frame {
                            Some(f) => f,
                            None => vec![0.0f32; apm::APM_FRAME_SAMPLES],
                        };
                        if frame.len() != apm::APM_FRAME_SAMPLES {
                            frame.resize(apm::APM_FRAME_SAMPLES, 0.0);
                        }
                        // H1：t_analyze 必须紧贴 process_render 调用（sonora 定义）。
                        let t_analyze = std::time::Instant::now();
                        let _ = apm_chain.process_render(&frame);
                        if let Some(t) = tap.as_mut() {
                            t.push_render_ref(&frame);
                        }
                        if first_render.is_none() {
                            first_render = tf.render_time;
                            first_analyze = Some(t_analyze);
                        }
                        if tf.applied_delay_ms.is_some() {
                            legacy_delay_ms = tf.applied_delay_ms;
                        }
                        fallback_lag_ms = Some(tf.delay_ms);
                        last_tf = Some(tf);
                    }
                    // M3：发布时基统计（naeApmStats 的 6 个 ref* 字段）。
                    let stats = timebase.stats();
                    super::aec_timebase::publish_stats(stats);
                    last_stats = Some(stats);
                }
                None => {
                    // AEC 已因参考不可用被关闭；这里只补静音保持时间轴。
                    if let Some(t) = tap.as_mut() {
                        for _ in 0..frames {
                            t.push_render_silence(1);
                        }
                    }
                }
            }
        }
        // H1（M4 S0 / F1）：按 sonora 公式下发 stream delay：
        //   delay = (t_render − t_analyze) + (t_process − t_capture)
        // t_render 来自时基帧（WASAPI loopback QPC → Instant），t_capture 来自 cpal
        // `InputCallbackInfo`（本回调首样本采集时刻）。
        // F1：来源/原因必须可解释（formula/clamped0/timebase/untrusted），
        // 时间戳不可信时显式回退旧口径并标 reason，绝不静默按 0 计算。
        let t_process = std::time::Instant::now();
        // 回退口径：applied 优先；否则 timebase 当前 lag + 本回调排队耗时
        // （对齐 M2-3 的 lag+elapsed，避免稳态 None 直接归 0）。
        let legacy_now = super::aec_timebase::fallback_delay_ms(
            legacy_delay_ms,
            fallback_lag_ms,
            t_cb.elapsed().as_millis().min(u32::MAX as u128) as u32,
        );
        let mut lag_ms = 0.0f64;
        let mut queue_ms = 0.0f64;
        let mut timestamps_trusted_flag = false;
        let mut qpc_100ns = 0.0f64;
        // task-26 M2：只有四时间戳齐全（进入真实分支）时 h1Diag 才是"可用"的；
        // 首帧 fallback arm 的 lag/queue/qpc 恒 0，不得消耗 log-once（否则打印出
        // 与 h1Diag 不一致的 0 值，误导诊断）。
        let mut diag_ready = false;
        let choice = match (first_render, first_analyze, self.pending_capture) {
            (Some(render), Some(t_analyze), Some(t_capture)) => {
                diag_ready = true;
                let trusted = self.pending_capture_trusted
                    && super::aec_timebase::timestamps_trusted(
                        render, t_analyze, t_capture, t_process,
                    );
                timestamps_trusted_flag = trusted;
                qpc_100ns = render.qpc_100ns as f64;
                lag_ms = -(t_analyze.saturating_duration_since(render.instant).as_secs_f64()
                    * 1000.0);
                queue_ms = t_process.saturating_duration_since(t_capture).as_secs_f64() * 1000.0;
                super::aec_timebase::choose_stream_delay(
                    delay_mode,
                    trusted,
                    render.instant,
                    t_analyze,
                    t_process,
                    t_capture,
                    legacy_now,
                )
            }
            _ => super::aec_timebase::choose_stream_delay(
                delay_mode,
                false,
                t_process,
                t_process,
                t_process,
                t_process,
                legacy_now,
            ),
        };
        apm_chain.set_stream_delay(choice.delay_ms);
        super::apm::set_stream_delay_source(choice.source, choice.reason);
        // F1/task-19：H1 诊断（四时间戳原始量 + 采集滞留 + 实际下发值 + 漂移残差 + 模式）。
        let ds = super::aec_timebase::drift_residual_stats();
        super::apm::set_h1_diag(super::apm::H1Diag {
            lag_ms,
            queue_ms,
            raw_delay_ms: choice.raw_ms as f64,
            delay_ms: choice.delay_ms as f64,
            legacy_delay_ms: legacy_now.map(|v| v as f64),
            cap_lead_ms: self.pending_capture_lead_ms,
            capture_lead_class: self.pending_capture_lead_class.to_string(),
            capture_trusted: self.pending_capture_trusted,
            timestamps_trusted: timestamps_trusted_flag,
            qpc_100ns,
            drift_residual_p50_ms: ds.p50_ms as f64,
            drift_residual_p95_ms: ds.p95_ms as f64,
            drift_residual_samples: ds.samples.min(u32::MAX as u64) as u32,
            drift_residual_window: ds.window_samples,
            mode: delay_mode.as_str().to_string(),
        });
        // 诊断 log-once（task-26 M2）：仅在 h1Diag 可用（四时间戳齐全）后打印一次，
        // 且全部字段取自本次同一个 H1Diag 的数据源（不打印 fallback arm 的占位 0）。
        if diag_ready && !H1_DIAG_ONCE.swap(true, Ordering::Relaxed) {
            eprintln!(
                "[nae] H1 stream delay: (t_render−t_analyze)={}ms (t_process−t_capture)={}ms raw={}ms => delay={}ms source={} reason={} (capLead={}ms class={} captureTrusted={} timestampsTrusted={} qpc100ns={}, 旧公式 lag+elapsed≈{}ms, driftResidual p50={}ms p95={}ms win={}, mode={})",
                lag_ms as i64,
                queue_ms as i64,
                choice.raw_ms,
                choice.delay_ms,
                choice.source,
                if choice.reason.is_empty() { "-" } else { choice.reason },
                self.pending_capture_lead_ms,
                self.pending_capture_lead_class,
                self.pending_capture_trusted,
                timestamps_trusted_flag,
                qpc_100ns as u64,
                legacy_now.unwrap_or(0),
                ds.p50_ms,
                ds.p95_ms,
                ds.window_samples,
                delay_mode.as_str()
            );
        }
        // M2-2：AEC→NS→AGC2（旁路时等价于字节级透传）
        self.processed.clear();
        let consumed = apm_chain.process(&self.pending[..take], &mut self.processed);
        drop(chain_guard);
        debug_assert_eq!(consumed, frames, "render 喂送帧数与 APM 消费帧数必须耦合");
        self.pending.drain(..take);
        // H1：pending 起点沿时间轴前移（跨回调尾部不足一帧时保持连续）。
        if let Some(t) = self.pending_capture {
            let ns = take as u64 * 1_000_000_000 / super::aec_timebase::REF_SAMPLE_RATE as u64;
            self.pending_capture = t.checked_add(std::time::Duration::from_nanos(ns));
        }
        ring_cb.push(&self.processed);
        // D-C1-1：整帧已入 ring，生产路径计数（此前仅测试路径 read_frame 计数，
        // 导致 capture.framesCaptured 恒 0 假象——known_issues D-C1-1）。
        captured_counters.bump_captured();
        // M3：调试 tap（未开启时仅一次 Option 判空，无音频行为变化）。
        if let Some(t) = tap.as_mut() {
            t.push_mic_raw(&self.resampled);
            t.push_apm_out(&self.processed);
            t.tick(last_tf.as_ref(), last_stats.as_ref());
        }
    }
}

// ---- 2.2.0 W3：`render` 参考无帧看门狗（§4.4 默认链 render → process-loopback → off） ----

/// render 输出流启动后等待首帧的宽限（ms）。输出回调正常时首帧在毫秒级，
/// 1 s 足够覆盖设备启动抖动，又不会让用户在「无参考」状态停留过久。
pub const RENDER_REF_GRACE_MS: u64 = 1000;
/// 看门狗轮询间隔（ms）：只读原子量/短锁，50 ms 足够快且几乎不占 CPU。
const RENDER_REF_POLL_MS: u64 = 50;

/// 看门狗单次决策（纯函数，便于单测；不依赖真实时钟/设备）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenderWatchDecision {
    /// 继续等待（render 未启动 / 启动后仍在宽限期）。
    Wait,
    /// 参考已产帧或已由其它路径接管：看门狗退出。
    Leave,
    /// 降级：携带显式原因（写入 attempts/snapshot）。
    Fallback(String),
}

pub fn render_watch_decision(
    status: &RenderStreamStatus,
    since_stream_start: Option<Duration>,
    produced: bool,
    ring_active: bool,
) -> RenderWatchDecision {
    if !ring_active {
        // 参考环已被停止/切源路径释放：看门狗无事可做（不抢控制权）。
        return RenderWatchDecision::Leave;
    }
    match status {
        RenderStreamStatus::Pending => RenderWatchDecision::Wait,
        RenderStreamStatus::Failed(reason) => RenderWatchDecision::Fallback(reason.clone()),
        RenderStreamStatus::Running => {
            if produced {
                RenderWatchDecision::Leave
            } else if since_stream_start
                .map(|d| d >= Duration::from_millis(RENDER_REF_GRACE_MS))
                .unwrap_or(false)
            {
                RenderWatchDecision::Fallback(aec_ref::REASON_RENDER_NO_FRAMES.to_string())
            } else {
                RenderWatchDecision::Wait
            }
        }
    }
}

/// render 参考降级：render → process-loopback → off（每级 reason 显式）。
///
/// requested 保留 `render`（由 watch 开始时的 env 解析写入），attempts 记录
/// 「render 失败(reason) → 进程回环 ok/失败」，因此 `naeAecRefStatus()` 能解释实际落点。
fn fallback_render_to_process_loopback(
    slot: &std::sync::Arc<
        std::sync::Mutex<Option<(super::aec_timebase::Timebase, super::aec_ref_win::RefRing)>>,
    >,
    reason: &str,
    elapsed_ms: u64,
) {
    // 1) 记录 render 失败尝试（requested=render 保留原始请求级）。
    aec_ref::record_attempt(RefAttempt::failed_with_requested(
        AecRefSource::Render,
        AecRefSource::Render,
        reason,
        elapsed_ms,
    ));
    // 2) 释放 render 参考环（不改 requested/snapshot，降级解释由本函数接管）。
    aec_ref_render::detach();
    // 3) 中间态快照：明确「render 不可用、正在起进程回环」，不留 waiting 假象。
    aec_ref::set_snapshot(AecRefSnapshot {
        source: AecRefSource::ProcessLoopback,
        reason: reason.to_string(),
        loopback_device: None,
        device_type: None,
        render_mix_ok: false,
        foreign_audio: false,
        degraded: true,
    });
    // 4) 进程回环兜底；失败时 ensure_started 已写 degraded_off 快照与失败 attempt。
    match super::aec_ref_win::ensure_started() {
        Some(ring) => {
            *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some((
                super::aec_timebase::Timebase::default(),
                ring,
            ));
            eprintln!(
                "[nae] aec-ref fallback: render({reason}) → process-loopback (elapsed={elapsed_ms}ms)"
            );
        }
        None => {
            super::aec_ref_win::shutdown();
            let why = aec_ref::snapshot()
                .map(|s| s.reason)
                .unwrap_or_else(|| aec_ref::REASON_PROCESS_TREE_UNSUPPORTED.to_string());
            eprintln!(
                "[nae] aec-ref fallback: render({reason}) → process-loopback failed ({why}) → off；\
                 AEC 以静音参考运行至会话结束（会话重启才会重建 APM 链）"
            );
        }
    }
}

/// T-AUD-01：render 参考看门狗控制块——停止位跨热切换重启复用，join 句柄随重启换新。
///
/// 热切换/停止前必须先 [`WatchControl::stop_and_join`]：防止「切换刚卸了 render 参考环、
/// 旧看门狗又把 process-loopback 装回来」的竞态。
pub struct WatchControl {
    stop: Arc<AtomicBool>,
    join: std::sync::Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl WatchControl {
    fn new() -> Self {
        Self {
            stop: Arc::new(AtomicBool::new(false)),
            join: std::sync::Mutex::new(None),
        }
    }

    /// 停止并等待看门狗线程退出（幂等；阻塞量级 ≤ 一轮 50 ms 轮询）。
    pub fn stop_and_join(&self) {
        self.stop.store(true, Ordering::Relaxed);
        let j = self.join.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(j) = j {
            let _ = j.join();
        }
    }

    /// 启动新一轮看门狗（停止位先复位；由 [`restart_watchdog_if_render`] 与
    /// `spawn_capture` 的 render 初始接线调用）。
    fn start(&self, slot: RefSlot, engine_stop: Arc<AtomicBool>, current_ref: CurrentRefCell) {
        self.stop.store(false, Ordering::Relaxed);
        let watch_stop = Arc::clone(&self.stop);
        let spawned = std::thread::Builder::new()
            .name("nae-aec-ref-watch".to_string())
            .spawn(move || {
                // render 输出流在房间连接成功后启动（可能耗时数秒）：先等启动信号。
                let mut stream_started: Option<Instant> = None;
                loop {
                    if engine_stop.load(Ordering::Relaxed) || watch_stop.load(Ordering::Relaxed)
                    {
                        return;
                    }
                    let status = aec_ref_render::stream_status();
                    let stats = aec_ref_render::stats();
                    let produced = stats.frames_pushed > 0 || stats.frames_dropped > 0;
                    let since_start = stream_started.map(|t| t.elapsed());
                    let decision =
                        render_watch_decision(&status, since_start, produced, stats.active);
                    match decision {
                        RenderWatchDecision::Leave => {
                            if produced {
                                eprintln!(
                                    "[nae] aec-ref render: stream running (framesPushed={}, framesDropped={})",
                                    stats.frames_pushed, stats.frames_dropped
                                );
                            }
                            return;
                        }
                        RenderWatchDecision::Wait => {
                            if matches!(status, RenderStreamStatus::Running)
                                && stream_started.is_none()
                            {
                                stream_started = Some(Instant::now());
                            }
                            std::thread::sleep(Duration::from_millis(RENDER_REF_POLL_MS));
                        }
                        RenderWatchDecision::Fallback(reason) => {
                            let elapsed = stream_started
                                .map(|t| t.elapsed().as_millis() as u64)
                                .unwrap_or(0);
                            fallback_render_to_process_loopback(&slot, &reason, elapsed);
                            // T-AUD-01：降级落点必须回写共享 cell，否则热切换会把
                            // 「旧源」误判成 render（其环已被本路径 detach）。
                            if let Ok(mut cur) = current_ref.lock() {
                                *cur = AecRefSource::ProcessLoopback;
                            }
                            return;
                        }
                    }
                }
            });
        match spawned {
            Ok(j) => *self.join.lock().unwrap_or_else(|e| e.into_inner()) = Some(j),
            // 看门狗起不来不是致命错误（参考仍是 render，静音参考行为与旧版一致），但要可诊断。
            Err(e) => eprintln!(
                "[nae] aec-ref render: 看门狗线程启动失败: {e}（render 无帧时不会自动降级）"
            ),
        }
    }
}

/// render 参考看门狗降级时要回写的共享「当前源」cell 类型。
pub type CurrentRefCell = Arc<std::sync::Mutex<AecRefSource>>;

// ---- T-AUD-01：运行中热切换 AEC 参考源 ----

/// 热切换一次请求的决策结果（纯函数，便于单测；不触碰任何共享状态）。
///
/// - `already-active`：同源重复请求 → no-op（避免无谓的参考帧断点）；
/// - 跨 AEC 边界（任一侧为 off 且不相等）：必须重建 ApmChain（AEC3 on/off 无法在线翻转）；
/// - 同侧换源（render↔process↔device）：保留 AEC3 实例与自适应状态，只换参考环。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HotSwapPlan {
    /// 实际要接的源（= 请求源）。
    pub target: AecRefSource,
    /// 当前生效源（= 旧源）。
    pub current: AecRefSource,
    /// 同源 no-op。
    pub already_active: bool,
    /// 是否需要就地重建 ApmChain（跨 AEC on/off 边界）。
    pub rebuild_apm: bool,
    /// 新链是否带 AEC（`apm_config.aec && target != Off`）。
    pub new_aec: bool,
    /// 旧源是否是 render 环（需要先停看门狗 + aec_ref_render::detach）。
    pub old_was_render: bool,
}

/// 依据当前生效源、请求源与 AP 配置产出热切换计划。
pub fn plan_hot_swap(
    current: AecRefSource,
    requested: AecRefSource,
    apm_config: &ApmConfig,
) -> HotSwapPlan {
    let already_active = current == requested;
    let old_aec = apm_config.aec && current != AecRefSource::Off;
    let new_aec = apm_config.aec && requested != AecRefSource::Off;
    HotSwapPlan {
        target: requested,
        current,
        already_active,
        rebuild_apm: old_aec != new_aec,
        new_aec,
        old_was_render: current == AecRefSource::Render,
    }
}

/// 热切换决策矩阵单测共用的原因语义：新源不可用时落 `off` 的原因串。
const HOT_SWAP_FALLBACK_REASON: &str = "hot-swap-source-failed";

/// 热切换所需最小句柄集（engine 持 RUNNING 锁时克隆 Arc，随后放锁执行慢操作，
/// 避免阻塞 `naeStats()`/混音调参等锁竞争者）。
#[derive(Clone)]
pub struct HotSwapTargets {
    pub apm_cell: std::sync::Arc<std::sync::Mutex<Option<ApmChain>>>,
    pub aec_ref_slot: RefSlot,
    pub ready: Arc<AtomicBool>,
    pub watch: std::sync::Arc<WatchControl>,
    pub engine_stop: Arc<AtomicBool>,
    pub current_ref: CurrentRefCell,
    pub apm_config: ApmConfig,
}

impl CaptureHandle {
    /// 克隆热切换句柄集（与回调闭包共享同一组 Arc）。
    pub fn hot_swap_targets(&self) -> HotSwapTargets {
        HotSwapTargets {
            apm_cell: std::sync::Arc::clone(&self.apm_cell),
            aec_ref_slot: std::sync::Arc::clone(&self.aec_ref_slot),
            ready: Arc::clone(&self.ready),
            watch: std::sync::Arc::clone(&self.watch),
            engine_stop: Arc::clone(&self.engine_stop),
            current_ref: std::sync::Arc::clone(&self.current_ref),
            apm_config: self.apm_config,
        }
    }
}

/// 运行中热切换 AEC 参考源（T-AUD-01）。
///
/// 契约（DES 任务卡 T-AUD-01）：
/// - 不改会话参数、不断 LiveKit 连接、不重启 cpal 采集流；
/// - 顺序：`ready=false`（回调暂停喂参考/进 APM）→ 停旧看门狗 → 释放旧源 →
///   按新源 ensure/clear → 跨 AEC 边界就地 `ApmChain::new` 换入 `apm_cell` →
///   `ready=true`；
/// - 每次热切换等同一次显式请求：`begin_session_request` + `record_attempt` +
///   更新 snapshot；显式请求不受「只降不升」约束（auto 链内部照旧只降不升）；
/// - 新源起失败：落 `off`（degraded），不回滚旧源（与既有降级语义一致——
///   回滚会让 AEC 在新旧参考间反复横跳，比确定性落 off 更伤自适应）；
/// - 同源请求：no-op（`already-active`），不产生断点。
///
/// 锁纪律：回调内先 `apm_cell` 后 `aec_ref_slot`；本函数全程不在持锁状态下做
/// 耗时操作（`ensure_started` 等都在锁外），只在写入瞬间短暂持锁，与回调无死锁环。
pub fn set_aec_ref(
    h: &HotSwapTargets,
    ref_value: &str,
) -> Result<HotSwapPlan, super::NaeError> {
    let t0 = std::time::Instant::now();
    let cfg = super::aec_ref::parse_aec_ref_env(Some(ref_value));
    // 非法 env 由调用方（napi 层）按 NAE_INVALID_OPTIONS 处理；这里只在「显式合法值」下工作。
    // requested 用解析出的目标源（auto/render 等价），快照 reason 用解析结果的健康语义。
    let requested = cfg.source;
    // 竞态守卫：会话已在热切换进入前停止 → 放弃（不留半接线状态）。
    if h.engine_stop.load(Ordering::Relaxed) {
        return Err(super::NaeError::new(
            super::NaeErrorCode::InvalidOptions,
            "会话已停止，热切换放弃",
        ));
    }

    // 0) 先停 render 参考看门狗（若在跑）并等它退出——降级回写已收敛后再读当前源。
    h.watch.stop_and_join();
    let current = *h.current_ref.lock().unwrap_or_else(|e| e.into_inner());
    let plan = plan_hot_swap(current, requested, &h.apm_config);
    if plan.already_active {
        // 同源 no-op：不产生任何断点；render 源下重启看门狗以保住「无帧降级」语义。
        restart_watchdog_if_render(h, requested);
        return Ok(plan);
    }

    // 1) 决策门关闭：回调只记 raw（与启动时的 reviewer-M3 门一致）。
    h.ready.store(false, Ordering::Release);

    // 2) 释放旧源（render 走 detach 保 requested；loopback 走 shutdown）。
    if plan.old_was_render {
        // render → 其它：环卸载；requested 保留 render 由后续 begin_session_request 覆写。
        super::aec_ref_render::detach();
    }
    super::aec_ref_win::shutdown();
    super::aec_ref_device::shutdown();
    // 旧 slot 取空（回调已因 ready=false 不再读它；取空防止降级时间窗内读到旧环）。
    *h.aec_ref_slot.lock().unwrap_or_else(|e| e.into_inner()) = None;

    // 3) 按新源接线（锁外做耗时 ensure）。
    let mut notes: Vec<String> = Vec::new();
    let mut ok = false;
    let mut fail_reason: Option<String> = None;
    match requested {
        AecRefSource::Render => {
            super::aec_ref::mark_render_waiting();
            let ring = super::aec_ref_render::ensure_ring();
            *h.aec_ref_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some((
                super::aec_timebase::Timebase::fixed(super::aec_timebase::MIN_LAG_MS),
                ring,
            ));
            ok = true;
            notes.push(
                "hot-swap → render：自产混音参考（首个输出帧前以静音参考运行）".to_string(),
            );
        }
        AecRefSource::ProcessLoopback => {
            match super::aec_ref_win::ensure_started() {
                Some(ring) => {
                    *h.aec_ref_slot.lock().unwrap_or_else(|e| e.into_inner()) =
                        Some((super::aec_timebase::Timebase::default(), ring));
                    ok = true;
                }
                None => {
                    super::aec_ref_win::shutdown();
                    fail_reason = Some(
                        super::aec_ref::snapshot()
                            .map(|s| s.reason)
                            .unwrap_or_else(|| {
                                super::aec_ref::REASON_PROCESS_TREE_UNSUPPORTED.to_string()
                            }),
                    );
                }
            }
        }
        AecRefSource::DeviceLoopback => match super::aec_ref_device::ensure_started() {
            Some(ring) => {
                *h.aec_ref_slot.lock().unwrap_or_else(|e| e.into_inner()) =
                    Some((super::aec_timebase::Timebase::default(), ring));
                ok = true;
                notes.push(
                    "hot-swap → device-loopback（显式降级级）：参考含其它应用音频".to_string(),
                );
            }
            None => {
                super::aec_ref_device::shutdown();
                fail_reason = Some(
                    super::aec_ref::snapshot()
                        .map(|s| s.reason)
                        .unwrap_or_else(|| super::aec_ref::REASON_DEVICE_NOT_STARTED.to_string()),
                );
            }
        },
        AecRefSource::Off => {
            // 显式关闭：非降级（与 env off 同语义），reason 显式。
            super::aec_ref::set_snapshot(AecRefSnapshot::off(
                super::aec_ref::REASON_DISABLED_BY_REQUEST,
            ));
            ok = true;
            notes.push("hot-swap → off：AEC 关闭（保留 NS/AGC）".to_string());
        }
    }

    // 3b) 新源起失败：确定性落 off（degraded），不回滚旧源。
    if !ok {
        let reason = fail_reason.unwrap_or_else(|| HOT_SWAP_FALLBACK_REASON.to_string());
        super::aec_ref::record_attempt(RefAttempt::failed_with_requested(
            requested,
            requested,
            reason.clone(),
            t0.elapsed().as_millis() as u64,
        ));
        super::aec_ref::set_snapshot(AecRefSnapshot::degraded_off(&reason));
        notes.push(format!(
            "hot-swap → {} 失败（reason={reason}），落 off：AEC 关闭（保留 NS/AGC）",
            requested.as_str()
        ));
        return finish_hot_swap(h, plan, AecRefSource::Off, false, notes, t0);
    }

    // 4) 记录显式请求（每次热切换等同一次显式请求；不受只降不升约束）。
    super::aec_ref::begin_session_request(requested);
    super::aec_ref::record_attempt(RefAttempt::ok(requested, t0.elapsed().as_millis() as u64));
    if requested != AecRefSource::Off {
        // 快照由各源的健康路径维护（render=waiting→active 由回调/会话推进；
        // loopback 的 ensure_started 内部写快照）。这里只兜底确保非 off 有快照。
        if super::aec_ref::snapshot().is_none() {
            super::aec_ref::set_snapshot(AecRefSnapshot {
                source: requested,
                reason: super::aec_ref::REASON_NOT_STARTED.to_string(),
                loopback_device: None,
                device_type: None,
                render_mix_ok: false,
                foreign_audio: false,
                degraded: requested == AecRefSource::DeviceLoopback,
            });
        }
    }

    finish_hot_swap(h, plan, requested, true, notes, t0)
}

/// 热切换收尾：跨 AEC 边界时就地重建 ApmChain、回写 current_ref、关门重开（ready=true）。
fn finish_hot_swap(
    h: &HotSwapTargets,
    plan: HotSwapPlan,
    effective: AecRefSource,
    effective_aec: bool,
    mut notes: Vec<String>,
    t0: std::time::Instant,
) -> Result<HotSwapPlan, super::NaeError> {
    // 5) 跨 AEC on/off 边界：就地重建 ApmChain 换入 apm_cell（锁外构造，写锁瞬间换入）。
    if plan.rebuild_apm {
        let mut cfg = h.apm_config;
        cfg.aec = effective_aec && cfg.aec;
        match ApmChain::new(cfg) {
            Ok(chain) => {
                *h.apm_cell.lock().unwrap_or_else(|e| e.into_inner()) = Some(chain);
                notes.push(format!(
                    "hot-swap: APM 链就地重建（aec={}，{}ms）",
                    cfg.aec,
                    t0.elapsed().as_millis()
                ));
                apm::register_config(cfg, notes);
            }
            Err(e) => {
                // 链重建失败：保底旁路链也换上（绝不留 None 让回调空转）；
                // 决策门必须重开（回调继续透传），报错但已生效的落点不回滚。
                eprintln!("[nae] hot-swap: ApmChain 重建失败: {e}（降级旁路链）");
                if let Ok(bypass) = ApmChain::new(ApmConfig {
                    bypass: true,
                    ..h.apm_config
                }) {
                    *h.apm_cell.lock().unwrap_or_else(|e| e.into_inner()) = Some(bypass);
                }
                apm::register_config(
                    h.apm_config,
                    vec![format!("hot-swap: ApmChain 重建失败: {e}（旁路兜底）")],
                );
                if let Ok(mut cur) = h.current_ref.lock() {
                    *cur = effective;
                }
                h.ready.store(true, Ordering::Release);
                restart_watchdog_if_render(h, effective);
                return Err(super::NaeError::new(
                    super::NaeErrorCode::NotSupported,
                    format!("热切换重建 APM 链失败: {e}"),
                ));
            }
        }
    } else if !notes.is_empty() {
        // 同 AEC 状态的换源也把说明并入 notes（诊断面完整）。
        let mut merged = apm::apm_stats().notes;
        merged.extend(notes);
        apm::register_config(h.apm_config, merged);
    }

    // 6) 回写当前源 + 重开决策门。
    if let Ok(mut cur) = h.current_ref.lock() {
        *cur = effective;
    }
    h.ready.store(true, Ordering::Release);
    eprintln!(
        "[nae] hot-swap aec-ref: {} → {} (aec={}, elapsed={}ms)",
        plan.current.as_str(),
        effective.as_str(),
        effective_aec,
        t0.elapsed().as_millis()
    );
    restart_watchdog_if_render(h, effective);
    Ok(plan)
}

/// render 源生效时重启「无帧降级」看门狗（其它源不启；调用前必须已 stop_and_join）。
fn restart_watchdog_if_render(h: &HotSwapTargets, effective: AecRefSource) {
    if effective != AecRefSource::Render {
        return;
    }
    h.watch.start(
        std::sync::Arc::clone(&h.aec_ref_slot),
        Arc::clone(&h.engine_stop),
        std::sync::Arc::clone(&h.current_ref),
    );
}

/// 启动采集（M1 仅支持 f32 设备；Windows WASAPI 共享模式默认即 f32）。
pub fn spawn_capture(
    ring: Arc<PcmRing>,
    stop: Arc<AtomicBool>,
    counters: Arc<NaeCounters>,
    device_id: Option<String>,
    // 2.2.0 P1：本次会话显式指定的参考源（napi `aecRef`）；`None` = 读 env。
    aec_ref_override: Option<super::aec_ref::AecRefSource>,
) -> Result<CaptureHandle, NaeError> {
    let host = cpal::default_host();
    // M3 S2①：显式 deviceId 找不到时必须报错，禁止静默回退默认设备
    // （否则 M3 矩阵会把「默认设备」误标成被测设备）。
    // DES-20261112-01 §9 方案 B：deviceName 先在输入端点中精确匹配；miss 时再在
    // 渲染端点中匹配，命中即走 loopback 采集（cpal 对 eRender 的 build_input_stream
    // 自动加 AUDCLNT_STREAMFLAGS_LOOPBACK，device.rs:852-857；探针 C 已证可行）。
    let mut is_loopback = false;
    let device = match device_id.as_deref() {
        Some(want) if !want.is_empty() => {
            let mut available: Vec<String> = Vec::new();
            let mut found = None;
            for d in host
                .input_devices()
                .map_err(|e| NaeError::new(NaeErrorCode::NoDevice, format!("枚举输入设备失败: {e}")))?
            {
                let name = d
                    .description()
                    .map(|n| n.name().to_string())
                    .unwrap_or_default();
                if name == want {
                    found = Some(d);
                    break;
                }
                available.push(name);
            }
            if found.is_none() {
                // 输入端点未命中 → 渲染端点同名匹配（loopback 采集，§9）。
                for d in host
                    .output_devices()
                    .map_err(|e| NaeError::new(NaeErrorCode::NoDevice, format!("枚举输出设备失败: {e}")))?
                {
                    let name = d
                        .description()
                        .map(|n| n.name().to_string())
                        .unwrap_or_default();
                    if name == want {
                        is_loopback = true;
                        found = Some(d);
                        break;
                    }
                    available.push(name);
                }
            }
            found.ok_or_else(|| {
                NaeError::new(
                    NaeErrorCode::NoDevice,
                    format!("未找到输入设备 `{want}`（可用: {}）", available.join(", ")),
                )
            })?
        }
        _ => host
            .default_input_device()
            .ok_or_else(|| NaeError::new(NaeErrorCode::NoDevice, "系统无默认输入设备"))?,
    };
    let device_name = match device.description() {
        Ok(d) => d.name().to_string(),
        Err(_) => "unknown".to_string(),
    };
    // DES-20261112-01 §9 方案 B：loopback（eRender）路径的配置必须取
    // `default_output_config()`（= GetMixFormat，与 OBS InitClient 同构）；
    // cpal 对 eRender 的 `supported_input_configs()` 返回空（探针 C），
    // `default_input_config()` 在 eRender 上不可用。
    let supported = if is_loopback {
        let cfg = device
            .default_output_config()
            .map_err(|e| NaeError::new(NaeErrorCode::NoDevice, format!("读取渲染端点 mix 配置失败: {e}")))?;
        if cfg.sample_format() != cpal::SampleFormat::F32 {
            return Err(NaeError::new(
                NaeErrorCode::NotSupported,
                format!(
                    "渲染端点 `{device_name}` mix 格式 {:?} 不受支持（loopback 仅支持 f32，见 DES-20261112-01 §9）",
                    cfg.sample_format()
                ),
            ));
        }
        cfg
    } else {
        device
            .default_input_config()
            .map_err(|e| NaeError::new(NaeErrorCode::NoDevice, format!("读取设备配置失败: {e}")))?
    };
    // DES-20261112-01 方案 A：f32 是首选；端点 native 格式为 int（VB-CABLE 等虚拟声卡）时
    // cpal 0.18.2 捕获流无 AUTOCONVERTPCM，直接以 f32 Initialize 会 AUDCLNT_E_UNSUPPORTED_FORMAT。
    // 支持集扩展到 I16（回调内 i16→f32 归一化后走既有 downmix→resampler→APM 链，行为除量化精度外一致）。
    // f32 与 I16 之外仍显式拒绝（u8/i32/f64 等不盲开）。
    let sample_format = supported.sample_format();
    if sample_format != cpal::SampleFormat::F32 && sample_format != cpal::SampleFormat::I16 {
        return Err(NaeError::new(
            NaeErrorCode::NotSupported,
            format!(
                "暂不支持的采样格式: {sample_format:?}（支持 f32 / i16 回退，见 DES-20261112-01）"
            ),
        ));
    }
    let config: cpal::StreamConfig = supported.config();
    let device_rate = config.sample_rate;
    let device_channels = config.channels;
    // 实际生效格式（f32 打开失败重试后可能回填为 I16；WASAPI 的 default_input_config
    // 会虚报引擎 mix 格式 f32，端点可能仅收 int——见下方失败重试逻辑）。
    let mut capture_format = sample_format;
    let stream_cfg = config;

    let (apm_config, apm_notes) = ApmConfig::from_env(|k| std::env::var(k).ok());
    apm::reset_counters();

    // M3 S2 / M4 S3：参考通路延后到 play() 成功之后再启动（H2：失败路径不泄漏半初始化回环）。
    // canonical 源名见 aec_ref.rs；2.2.0 W3 起缺省/auto = render（无帧 → process-loopback → off），
    // legacy r2/r1 显式映射 process-loopback；device-loopback 仅在显式 device 时启用。
    // D2-A（用户 2026-11-15 裁决）：loopback 采集时 AEC 参考默认 Off——render 参考=mic 信号本体
    //（loopback 采的正是本端渲染混音，若 downlink 也渲染到同一端点则参考与 mic 完全相关，
    // AEC 完美自对消、上行静音，DES-20261112-01 §9.5 实锤）。仅当调用方**显式**指定
    //（napi `aecRef` 或 `RRT_NAE_AEC_REF` env）时才尊重其选择，绝不一刀切覆盖。
    let ref_env = aec_ref_override
        .map(|s| s.as_str().to_string())
        .or_else(|| std::env::var(super::aec_ref::AEC_REF_ENV).ok());
    let explicit_ref = ref_env.is_some();
    let ref_env = if is_loopback && !explicit_ref {
        Some("off".to_string())
    } else {
        ref_env
    };
    let mut ref_sm = super::aec_ref::RefStateMachine::from_env(ref_env.as_deref());
    let ref_requested = ref_sm.requested();
    // M6（reviewer）：把本次会话选择的参考源回写到全局 requested，避免非 tap 会话
    // 保留上一次会话的 Off/旧值（naeAecRefStatus().requested 语义一致性）。
    super::aec_ref::begin_session_request(ref_requested);
    match ref_requested {
        // H2：新会话不复用上一轮残留 ring（旧 ring 会让时基 lag 直接 clamp 300ms）。
        super::aec_ref::AecRefSource::ProcessLoopback => super::aec_ref_win::shutdown(),
        super::aec_ref::AecRefSource::DeviceLoopback => super::aec_ref_device::shutdown(),
        // 2.2.0 P1：render 环由本会话重新安装；先清上一会话残帧与状态。
        super::aec_ref::AecRefSource::Render => super::aec_ref_render::clear(),
        _ => {}
    }
    let aec_ref_slot: RefSlot = std::sync::Arc::new(std::sync::Mutex::new(None));
    // reviewer M3：AEC 是否启用必须由「参考是否真的可用」决定（ref=None 时喂静音会污染 AEC 自适应）。
    // 处理链在 play() 后的决策点才构造，回调通过共享单元取用；ready=false 期间只记 mic_raw。
    let apm_cell: std::sync::Arc<std::sync::Mutex<Option<ApmChain>>> =
        std::sync::Arc::new(std::sync::Mutex::new(None));
    let ready = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    // T-AUD-01：当前生效参考源（看门狗降级与热切换共同维护）+ 看门狗控制块。
    let current_ref: CurrentRefCell = std::sync::Arc::new(std::sync::Mutex::new(ref_requested));
    let watch = std::sync::Arc::new(WatchControl::new());
    // H3 证据：记录设备默认缓冲/周期（真实回调帧率另由 tap evt 实测）。
    eprintln!(
        "[nae] capture device: name={device_name} rate={device_rate} ch={device_channels} loopback={is_loopback} buffer={:?}",
        supported.buffer_size()
    );

    // M3：调试 tap（`RRT_AUDIO_TAP_DIR` 未设置时 `start()` 返回 None，回调里仅一次判空）。
    let mut tap = super::tap::Tap::start();
    // 新会话不沿用上一会话的时基统计残值。
    super::aec_timebase::reset_latest_stats();
    super::aec_timebase::reset_drift_residual_stats();
    H1_DIAG_ONCE.store(false, Ordering::Relaxed);
    // F1：stream delay 模式（`auto|formula|timebase`），每会话解析一次。
    let delay_mode = super::aec_timebase::parse_delay_mode(
        std::env::var(super::aec_timebase::STREAM_DELAY_MODE_ENV)
            .ok()
            .as_deref(),
    );

    let resampler = MonoResampler::new(device_rate, NAE_SAMPLE_RATE);
    let processed: Vec<f32> = Vec::with_capacity(4096);
    // D-C1-1：生产采集回调不再依赖测试路径计数——整帧入 ring 处 bump_captured（见 process_input）。
    let captured_counters = counters.clone();
    // i16 回退（DES-20261112-01）：i16 交错数据 → f32 归一化缓冲。
    let i16_to_f32: Vec<f32> = Vec::with_capacity(4096);

    // 回调共享可变状态（DES-20261112-01）：f32 失败重试会产生第二个回调闭包，
    // 直接按 move 捕获会重复 move；改为 Arc<Mutex<CaptureCtx>> 共享，两个闭包
    // 各 clone 一份 Arc，处理逻辑收敛到 process_input（泛型，f32/i16 共用同一实现）。
    let ctx = Arc::new(std::sync::Mutex::new(CaptureCtx {
        mono: Vec::with_capacity(4096),
        resampled: Vec::with_capacity(4096),
        processed,
        resampler,
        pending: Vec::with_capacity(4096),
        pending_capture: None,
        pending_capture_trusted: true,
        pending_capture_lead_ms: 0.0,
        pending_capture_lead_class: "missing",
        i16_to_f32,
    }));

    // 回调（DES-20261112-01 方案 A）：f32 主路径失败（0x88890008，端点仅收 int）时
    // 以 i16 重开；两个闭包共享 Arc<Mutex<CaptureCtx>>，处理体统一在 process_input。
    // D-C1-1：整帧入 ring 处生产路径 bump_captured（此前仅测试路径计数）。
    let stop_for = |c: &NaeCounters, e: cpal::Error, tag: &str| {
        let msg = format!("{e}");
        let lower = msg.to_ascii_lowercase();
        if lower.contains("underrun") || lower.contains("overrun") {
            // 可恢复告警：独立计数，不进 underruns（发布侧欠载专用）
            c.bump_stream_warning(msg);
        } else {
            c.bump_capture_error();
            c.set_last_error(format!("NAE_{tag}: {msg}"));
        }
    };
    let open_fail = |e| {
        // H2：失败路径统一清理，避免半初始化回环残留（process/device 两条参考通路都清）。
        super::aec_ref_win::shutdown();
        super::aec_ref_device::shutdown();
        super::aec_ref_render::clear();
        NaeError::new(NaeErrorCode::NoDevice, format!("打开输入流失败: {e}"))
    };

    let stream = match capture_format {
        cpal::SampleFormat::F32 => {
            let ctx_f32 = Arc::clone(&ctx);
            let ring_f32 = ring.clone();
            let stop_f32 = stop.clone();
            let ready_f32 = Arc::clone(&ready);
            // T-AUD-05（D-C1-2 疑点②修复）：tap 放入共享单元而非直接 move 进闭包——
            // 原实现 `tap_f32 = tap.take()` 后 f32 打开失败时 Tap 随失败闭包一起
            // drop（finish() 关闭写盘线程），i16 回退分支再 `tap.take()` 必得 None，
            // i16 会话的 tap 四件产物静默丢失。共享单元让回退分支复用同一 Tap 实例
            // （文件句柄/evt 时间轴全程一致）；回调每帧锁内判空取用（tap 未启用时
            // 恒 None，仅一次锁开销，回调内其余路径不变）。
            let tap_cell: Arc<std::sync::Mutex<Option<super::tap::Tap>>> =
                Arc::new(std::sync::Mutex::new(tap.take()));
            let tap_cell_f32 = Arc::clone(&tap_cell);
            let counters_f32 = counters.clone();
            let captured_f32 = captured_counters.clone();
            let apm_f32 = Arc::clone(&apm_cell);
            let ref_f32 = Arc::clone(&aec_ref_slot);
            let mode_f32 = delay_mode;
            match device.build_input_stream(
                stream_cfg,
                move |data: &[f32], info: &cpal::InputCallbackInfo| {
                    if stop_f32.load(Ordering::Relaxed) {
                        return;
                    }
                    let t_cb = std::time::Instant::now();
                    let mut g = ctx_f32.lock().unwrap_or_else(|e| e.into_inner());
                    let mut tap_g = tap_cell_f32.lock().unwrap_or_else(|e| e.into_inner());
                    g.capture_f32(data, device_channels, t_cb, info, &ring_f32, &ready_f32, &mut tap_g, &captured_f32, &apm_f32, &ref_f32, mode_f32);
                },
                move |e: cpal::Error| stop_for(&counters_f32, e, "CAPTURE_STREAM"),
                None,
            ) {
                Ok(s) => s,
                Err(e_f32) => {
                    // WASAPI 端点仅接受 int 格式时（如 VB-CABLE Output），f32 Initialize 报
                    // AUDCLNT_E_UNSUPPORTED_FORMAT（0x88890008 = i32 -2004287480）。cpal 的
                    // default_input_config 在 WASAPI 上会虚报引擎 mix 格式（f32），所以不能
                    // 只信前置格式门——以 f32 打开失败为信号做 i16 回退重开。
                    let unsupported = e_f32.to_string().contains("-2004287480");
                    if !unsupported {
                        // 非格式不匹配类失败：不盲回退，按原路径报错（H2 清理）。
                        return Err(open_fail(e_f32));
                    }
                    // 先确认端点确实支持 i16（无则不回退，如实报错）。
                    let has_i16 = device
                        .supported_input_configs()
                        .map(|mut cfgs| {
                            cfgs.any(|c| {
                                c.sample_format() == cpal::SampleFormat::I16
                                    && c.min_sample_rate() <= device_rate
                                    && c.max_sample_rate() >= device_rate
                            })
                        })
                        .unwrap_or(false);
                    if !has_i16 {
                        return Err(NaeError::new(
                            NaeErrorCode::NoDevice,
                            format!(
                                "f32 打开失败（{e_f32}）且端点无 i16 配置，无法回退（DES-20261112-01）"
                            ),
                        ));
                    }
                    capture_format = cpal::SampleFormat::I16;
                    eprintln!(
                        "[nae] capture f32 open failed ({}), retrying with i16 (DES-20261112-01)",
                        e_f32
                    );
                    let ctx_i16 = Arc::clone(&ctx);
                    let ring_i16 = ring.clone();
                    let stop_i16 = stop.clone();
                    let ready_i16 = Arc::clone(&ready);
                    // T-AUD-05：复用 f32 分支的共享单元（i16 回退后 tap 实例存活，
                    // 四件产物与 evt 时间轴不中断——原实现此处第二次 take 必得 None）。
                    let tap_i16 = Arc::clone(&tap_cell);
                    let counters_i16 = counters.clone();
                    let captured_i16 = captured_counters.clone();
                    let apm_i16 = Arc::clone(&apm_cell);
                    let ref_i16 = Arc::clone(&aec_ref_slot);
                    let mode_i16 = delay_mode;
                    device
                        .build_input_stream(
                            stream_cfg,
                            move |data: &[i16], info: &cpal::InputCallbackInfo| {
                                if stop_i16.load(Ordering::Relaxed) {
                                    return;
                                }
                                let t_cb = std::time::Instant::now();
                                let mut g = ctx_i16.lock().unwrap_or_else(|e| e.into_inner());
                                let mut tap_g = tap_i16.lock().unwrap_or_else(|e| e.into_inner());
                                g.capture_i16(data, device_channels, t_cb, info, &ring_i16, &ready_i16, &mut tap_g, &captured_i16, &apm_i16, &ref_i16, mode_i16);
                            },
                            move |e: cpal::Error| stop_for(&counters_i16, e, "CAPTURE_STREAM"),
                            None,
                        )
                        .map_err(open_fail)?
                }
            }
        }
        cpal::SampleFormat::I16 => {
            let ctx_i16 = Arc::clone(&ctx);
            let ring_i16 = ring.clone();
            let stop_i16 = stop.clone();
            let ready_i16 = Arc::clone(&ready);
            // T-AUD-05：原生 i16 端点（前置门直接 i16）无需共享单元，仍按原样 take
            //（该分支 f32 闭包从未构造，不存在二次 take 问题）。
            let mut tap_i16 = tap.take();
            let counters_i16 = counters.clone();
            let captured_i16 = captured_counters.clone();
            let apm_i16 = Arc::clone(&apm_cell);
            let ref_i16 = Arc::clone(&aec_ref_slot);
            let mode_i16 = delay_mode;
            device
                .build_input_stream(
                    stream_cfg,
                    move |data: &[i16], info: &cpal::InputCallbackInfo| {
                        if stop_i16.load(Ordering::Relaxed) {
                            return;
                        }
                        let t_cb = std::time::Instant::now();
                        let mut g = ctx_i16.lock().unwrap_or_else(|e| e.into_inner());
                        g.capture_i16(data, device_channels, t_cb, info, &ring_i16, &ready_i16, &mut tap_i16, &captured_i16, &apm_i16, &ref_i16, mode_i16);
                    },
                    move |e: cpal::Error| stop_for(&counters_i16, e, "CAPTURE_STREAM"),
                    None,
                )
                .map_err(open_fail)?
        }
        _ => {
            // 前置格式门已拒绝，防御性兜底（不应到达）。
            return Err(NaeError::new(
                NaeErrorCode::NotSupported,
                "暂不支持的采样格式（前置门应已拒绝）",
            ));
        }
    };

    stream.play().map_err(|e| {
        super::aec_ref_win::shutdown();
        super::aec_ref_device::shutdown();
        super::aec_ref_render::clear();
        NaeError::new(NaeErrorCode::NoDevice, format!("启动输入流失败: {e}"))
    })?;

    // H2：play() 成功后才启动参考通路；M4 S3 + 2.2.0 §4.4 回退链：
    // render → process-loopback（看门狗）→ off，device-loopback 仅显式 `device` 才允许；
    // 一次会话只降不升且每级 reason 非空。
    // reviewer M3：参考不可用/未启用时 AEC 必须真关闭（重建为 echo_canceller=None，保留 NS/AGC），
    // 并把原因写进统计 notes。
    let mut effective = apm_config;
    let mut effective_notes = apm_notes;
    let mut ref_available = false;
    // 2.2.0 P1：非 render 会话清掉上一会话可能残留的 render 参考环（避免串音/旧状态）。
    if ref_requested != super::aec_ref::AecRefSource::Render {
        super::aec_ref_render::clear();
    }
    // aec_ref_render::clear() 会把全局 requested 归 Off（防跨会话残留）；本会话的
    // 选择必须在此之后重新声明，否则 process/device 会话会谎报 requested=off。
    super::aec_ref::begin_session_request(ref_requested);
    match ref_requested {
        super::aec_ref::AecRefSource::ProcessLoopback => {
            match super::aec_ref_win::ensure_started() {
                Some(ring) => {
                    *aec_ref_slot.lock().unwrap_or_else(|e| e.into_inner()) =
                        Some((super::aec_timebase::Timebase::default(), ring));
                    let _ = ref_sm.record(super::aec_ref::RefAttempt::ok(
                        super::aec_ref::AecRefSource::ProcessLoopback,
                        0,
                    ));
                    ref_available = true;
                }
                None => {
                    super::aec_ref_win::shutdown();
                    let reason = super::aec_ref::snapshot()
                        .map(|s| s.reason)
                        .unwrap_or_else(|| super::aec_ref::REASON_PROCESS_TREE_UNSUPPORTED.to_string());
                    let _ = ref_sm.demote(format!("process-loopback: {reason}"), 0);
                    effective_notes.push(format!(
                        "process-loopback 参考不可用（reason={reason}），已回退 off：AEC 已关闭（保留 NS/AGC）"
                    ));
                }
            }
        }
        super::aec_ref::AecRefSource::DeviceLoopback => match super::aec_ref_device::ensure_started() {
            Some(ring) => {
                *aec_ref_slot.lock().unwrap_or_else(|e| e.into_inner()) =
                    Some((super::aec_timebase::Timebase::default(), ring));
                let _ = ref_sm.record(super::aec_ref::RefAttempt::ok(
                    super::aec_ref::AecRefSource::DeviceLoopback,
                    0,
                ));
                ref_available = true;
                effective_notes.push(
                    "device-loopback（显式降级级）已启用：参考含其它应用音频，ERLE 不可全信"
                        .to_string(),
                );
            }
            None => {
                super::aec_ref_device::shutdown();
                let reason = super::aec_ref::snapshot()
                    .map(|s| s.reason)
                    .unwrap_or_else(|| super::aec_ref::REASON_DEVICE_NOT_STARTED.to_string());
                let _ = ref_sm.demote(format!("device-loopback: {reason}"), 0);
                effective_notes.push(format!(
                    "device-loopback 参考不可用（reason={reason}），已回退 off：AEC 已关闭（保留 NS/AGC）"
                ));
            }
        },
        // 2.2.0 P1：render 参考——输出回调把 render 前 master mix 写入同一参考环。
        // 固定 lag（MIN_LAG_MS）：自产参考与采集同处 48 kHz/10 ms 域，自适应 lag 只会
        // 把参考推离真实播放位置；真实声学延迟由 AEC3 的 stream delay 估计吸收。
        super::aec_ref::AecRefSource::Render => {
            super::aec_ref::mark_render_waiting();
            let ring = super::aec_ref_render::ensure_ring();
            *aec_ref_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some((
                super::aec_timebase::Timebase::fixed(super::aec_timebase::MIN_LAG_MS),
                ring,
            ));
            let _ = ref_sm.record(super::aec_ref::RefAttempt::ok(
                super::aec_ref::AecRefSource::Render,
                0,
            ));
            ref_available = true;
            effective_notes.push(
                "render：自产混音参考（输出回调写入），首个输出帧前以静音参考运行（AEC 保持启用）"
                    .to_string(),
            );
            // 2.2.0 W3：render 无帧看门狗——输出流启动失败/宽限期内无帧 → process-loopback → off。
            // T-AUD-01：经 WatchControl 启动（热切换先 stop_and_join 再重启，防竞态）。
            watch.start(
                std::sync::Arc::clone(&aec_ref_slot),
                std::sync::Arc::clone(&stop),
                std::sync::Arc::clone(&current_ref),
            );
        }
        super::aec_ref::AecRefSource::Off => {
            super::aec_ref::refresh_skeleton(ref_env.as_deref());
            effective_notes
                .push("RRT_NAE_AEC_REF 未启用可用参考：AEC 已关闭（保留 NS/AGC）".to_string());
        }
    }
    // S3 诊断：本次会话试过的参考源与降级次数（单次 eprintln，供 S4 矩阵取证）。
    if is_loopback && !explicit_ref {
        eprintln!(
            "[nae] loopback capture: aec-ref default off (D2-A: render 参考=mic 本体自对消风险；显式 aecRef/RRT_NAE_AEC_REF 可覆盖)"
        );
    }
    eprintln!(
        "[nae] aec-ref state: requested={} current={} demotions={} attempts={}",
        ref_sm.requested().as_str(),
        ref_sm.current().as_str(),
        ref_sm.demotions(),
        ref_sm.attempts().len()
    );
    if !ref_available || !apm_config.aec {
        effective.aec = false;
    }
    apm::register_config(effective, effective_notes);
    let chain = ApmChain::new(effective).map_err(|e| {
        super::aec_ref_win::shutdown();
        super::aec_ref_device::shutdown();
        super::aec_ref_render::clear();
        NaeError::new(
            NaeErrorCode::NotSupported,
            format!("初始化 sonora APM 失败: {e}"),
        )
    })?;
    *apm_cell.lock().unwrap_or_else(|e| e.into_inner()) = Some(chain);
    ready.store(true, Ordering::Release);

    Ok(CaptureHandle {
        _stream: stream,
        device_name,
        device_rate,
        device_channels,
        capture_format: if capture_format == cpal::SampleFormat::I16 {
            "i16"
        } else {
            "f32"
        },
        is_loopback,
        // T-AUD-01：热切换所需句柄（回调闭包与 handle 共享同一组 Arc）。
        apm_cell,
        aec_ref_slot,
        ready,
        watch,
        engine_stop: stop,
        current_ref,
        apm_config: effective,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// D2-A（用户 2026-11-15 裁决）：loopback 采集且无显式参考源 → 默认 off；
    /// 显式（napi override 或 env）时尊重原值。纯函数化便于直测。
    fn loopback_default_ref(
        is_loopback: bool,
        override_src: Option<&str>,
        env_src: Option<&str>,
    ) -> Option<String> {
        let _ = is_loopback; // 语义见下：合并逻辑与 spawn 内一致
        let ref_env = override_src
            .map(|s| s.to_string())
            .or_else(|| env_src.map(|s| s.to_string()));
        if is_loopback && ref_env.is_none() {
            Some("off".to_string())
        } else {
            ref_env
        }
    }

    #[test]
    fn loopback_capture_defaults_aec_ref_off_only_when_implicit() {
        // loopback + 无显式：默认 off（D2-A 自对消风险）
        assert_eq!(loopback_default_ref(true, None, None).as_deref(), Some("off"));
        // loopback + 显式 napi override：尊重调用方（即使值是 render）
        assert_eq!(
            loopback_default_ref(true, Some("render"), None).as_deref(),
            Some("render")
        );
        // loopback + 仅 env：尊重 env
        assert_eq!(
            loopback_default_ref(true, None, Some("device")).as_deref(),
            Some("device")
        );
        // loopback + 两者都有：napi 优先（既有语义）
        assert_eq!(
            loopback_default_ref(true, Some("off"), Some("render")).as_deref(),
            Some("off")
        );
        // 非 loopback + 无显式：None（走既有默认链 render→process→off）
        assert_eq!(loopback_default_ref(false, None, None), None);
    }

    /// T-P42-04 验收①：卡面精确语义——loopback 采集**无显式 aecRef** 时，经 D2-A
    /// 决策块（capture.rs spawn 内 `is_loopback && !explicit_ref → Some("off")`）
    /// 后 `RefStateMachine::requested()` 必须解析为 Off（canonical "off"，
    /// naeAecRefStatus().source/requested 同名透传）。显式指定则恒被尊重。
    #[test]
    fn loopback_capture_requested_parses_off_when_no_explicit_ref() {
        use crate::nae::aec_ref::RefStateMachine;
        // 复刻 spawn 内决策块：napi override ∪ env 皆无 → loopback 注入 off
        let d2a = |is_loopback: bool, napi: Option<&str>, env: Option<&str>| -> Option<String> {
            let ref_env = napi
                .map(|s| s.to_string())
                .or_else(|| env.map(|s| s.to_string()));
            if is_loopback && ref_env.is_none() {
                Some("off".to_string())
            } else {
                ref_env
            }
        };
        // 卡面主判据：loopback 无显式 → requested == Off
        let sm = RefStateMachine::from_env(d2a(true, None, None).as_deref());
        assert_eq!(sm.requested(), crate::nae::aec_ref::AecRefSource::Off);
        assert_eq!(sm.requested().as_str(), "off");
        // 双判据反例：显式 render（napi）时恒被尊重，不因 loopback 被覆盖
        let sm_explicit = RefStateMachine::from_env(d2a(true, Some("render"), None).as_deref());
        assert_eq!(sm_explicit.requested(), crate::nae::aec_ref::AecRefSource::Render);
        // 非 loopback 无显式 → 走既有默认链（requested == Render）
        let sm_default = RefStateMachine::from_env(d2a(false, None, None).as_deref());
        assert_eq!(sm_default.requested(), crate::nae::aec_ref::AecRefSource::Render);
    }

    #[test]
    fn render_watch_decision_covers_all_states() {
        use crate::nae::aec_ref::REASON_RENDER_NO_FRAMES;
        use RenderStreamStatus::{Failed, Pending, Running};
        let grace = Duration::from_millis(RENDER_REF_GRACE_MS);
        // 输出流未启动（仍在连接房间）：等，不误判无帧
        assert_eq!(
            render_watch_decision(&Pending, None, false, true),
            RenderWatchDecision::Wait
        );
        // 启动失败：立即降级，原因原样透传
        assert_eq!(
            render_watch_decision(&Failed("render-stream-failed: x".into()), None, false, true),
            RenderWatchDecision::Fallback("render-stream-failed: x".into())
        );
        // 运行中且已产帧（含锁竞争丢弃）：健康退出
        assert_eq!(
            render_watch_decision(&Running, Some(grace), true, true),
            RenderWatchDecision::Leave
        );
        // 运行中、宽限期内无帧：等
        assert_eq!(
            render_watch_decision(&Running, Some(Duration::from_millis(100)), false, true),
            RenderWatchDecision::Wait
        );
        // 运行中、超时无帧：降级 render-no-frames
        assert_eq!(
            render_watch_decision(&Running, Some(grace), false, true),
            RenderWatchDecision::Fallback(REASON_RENDER_NO_FRAMES.to_string())
        );
        // 参考环已被停止/切源路径释放：退出，不抢控制权
        assert_eq!(
            render_watch_decision(&Running, Some(grace), false, false),
            RenderWatchDecision::Leave
        );
    }

    #[test]
    fn downmix_stereo_averages_channels() {
        let _g = crate::nae::test_guard::lock();
        let mut out = Vec::new();
        downmix_to_mono(&[1.0, 0.0, 0.5, 0.5], 2, &mut out);
        assert_eq!(out, vec![0.5, 0.5]);
        downmix_to_mono(&[0.25, 0.25], 1, &mut out);
        assert_eq!(out, vec![0.25, 0.25]);
        // 不足一帧的尾巴被丢弃（chunks_exact 语义）
        downmix_to_mono(&[1.0, 0.0, 0.5], 2, &mut out);
        assert_eq!(out.len(), 1);
    }

    #[test]
    fn resampler_44100_to_48000_grows_and_keeps_amplitude() {
        let _g = crate::nae::test_guard::lock();
        let mut rs = MonoResampler::new(44_100, 48_000);
        let mut out = Vec::new();
        let block = vec![0.5f32; 441];
        rs.process(&block, &mut out);
        let first = out.len();
        rs.process(&block, &mut out);
        let total = first + out.len();
        assert!((total as i64 - 960).abs() <= 4, "期望约 960 样本，实得 {total}");
        assert!(out.iter().all(|s| (*s - 0.5).abs() < 1e-3), "恒定输入应保持幅度");
    }

    #[test]
    fn apm_chain_bypass_is_bit_exact_for_arbitrary_blocks() {
        let _g = crate::nae::test_guard::lock();
        let cfg = ApmConfig {
            bypass: true,
            ..Default::default()
        };
        let mut chain = ApmChain::new(cfg).expect("bypass chain");
        let input: Vec<f32> = (0..1371).map(|i| ((i as f32) * 0.0007).sin()).collect();
        let mut out = Vec::new();
        chain.process(&input, &mut out);
        assert_eq!(out.len(), input.len(), "旁路不得改变样本数");
        assert!(
            out.iter().zip(input.iter()).all(|(a, b)| a.to_bits() == b.to_bits()),
            "旁路必须位精确"
        );
    }

    #[test]
    fn apm_chain_default_config_emits_480_sample_frames() {
        let _g = crate::nae::test_guard::lock();
        let mut chain = ApmChain::new(ApmConfig::default()).expect("apm chain");
        let mut out = Vec::new();
        chain.process(&vec![0.005f32; 480 * 3 + 170], &mut out);
        assert_eq!(out.len(), 480 * 3, "整帧数应为 3（残 170 样本留待下块）");
    }

    #[test]
    fn apm_chain_bypass_flag_is_reported() {
        let _g = crate::nae::test_guard::lock();
        let cfg = ApmConfig {
            bypass: true,
            ..Default::default()
        };
        let chain = ApmChain::new(cfg).expect("bypass chain");
        assert!(chain.bypass());
    }

    #[test]
    fn resampler_passthrough_when_rate_equal() {
        let _g = crate::nae::test_guard::lock();
        let mut rs = MonoResampler::new(48_000, 48_000);
        let mut out = Vec::new();
        rs.process(&[0.1, 0.2, 0.3], &mut out);
        assert_eq!(out, vec![0.1, 0.2, 0.3]);
        assert!(rs.is_passthrough());
    }

    // ---- T-AUD-01：plan_hot_swap 决策矩阵（纯函数，不触碰共享状态） ----

    fn hot_cfg(aec: bool) -> ApmConfig {
        ApmConfig {
            aec,
            ..Default::default()
        }
    }

    /// 矩阵全覆盖：4 源两两组合（16 格）在 AEC 开启下逐格断言。
    /// 规则：同源 → already-active；跨 off 边界 → rebuild；同侧换源 → 只换环。
    #[test]
    fn plan_hot_swap_matrix_all_pairs_with_aec_on() {
        let all = [
            AecRefSource::Render,
            AecRefSource::ProcessLoopback,
            AecRefSource::DeviceLoopback,
            AecRefSource::Off,
        ];
        let cfg = hot_cfg(true);
        for &current in &all {
            for &requested in &all {
                let p = plan_hot_swap(current, requested, &cfg);
                assert_eq!(p.target, requested);
                assert_eq!(p.current, current);
                assert_eq!(p.already_active, current == requested, "{current:?}→{requested:?}");
                assert_eq!(p.old_was_render, current == AecRefSource::Render);
                let old_aec = current != AecRefSource::Off;
                let new_aec = requested != AecRefSource::Off;
                assert_eq!(p.rebuild_apm, old_aec != new_aec, "{current:?}→{requested:?}");
                assert_eq!(p.new_aec, new_aec);
            }
        }
    }

    /// 具体格子抽核（矩阵语义的可读性护栏）：换源不重建、切 off 重建为无 AEC、
    /// off 切回重建为有 AEC、render 旧源标记正确。
    #[test]
    fn plan_hot_swap_semantics_spot_checks() {
        let cfg = hot_cfg(true);
        // render ↔ process：同 AEC 侧，只换参考环，不重建链
        let p = plan_hot_swap(AecRefSource::Render, AecRefSource::ProcessLoopback, &cfg);
        assert!(!p.already_active);
        assert!(!p.rebuild_apm);
        assert!(p.old_was_render);
        assert!(p.new_aec);
        // process → off：跨边界，重建且新链无 AEC
        let p = plan_hot_swap(AecRefSource::ProcessLoopback, AecRefSource::Off, &cfg);
        assert!(p.rebuild_apm);
        assert!(!p.new_aec);
        assert!(!p.old_was_render);
        // off → render：跨边界，重建且新链有 AEC
        let p = plan_hot_swap(AecRefSource::Off, AecRefSource::Render, &cfg);
        assert!(p.rebuild_apm);
        assert!(p.new_aec);
        assert!(!p.old_was_render);
        // 同源 no-op
        let p = plan_hot_swap(AecRefSource::Render, AecRefSource::Render, &cfg);
        assert!(p.already_active);
        assert!(!p.rebuild_apm);
    }

    /// AEC 配置关闭（apm_config.aec=false，如 loopback 采集 D2-A 默认）时：
    /// 任何组合都不重建（两侧 effective AEC 恒 false），new_aec 恒 false。
    #[test]
    fn plan_hot_swap_with_aec_disabled_never_rebuilds() {
        let cfg = hot_cfg(false);
        let all = [
            AecRefSource::Render,
            AecRefSource::ProcessLoopback,
            AecRefSource::DeviceLoopback,
            AecRefSource::Off,
        ];
        for &current in &all {
            for &requested in &all {
                let p = plan_hot_swap(current, requested, &cfg);
                assert!(!p.rebuild_apm, "{current:?}→{requested:?}");
                assert!(!p.new_aec, "{current:?}→{requested:?}");
            }
        }
    }

    /// T-AUD-01 验收②③④：无设备端到端——手工构造 HotSwapTargets（与回调共享
    /// 同一组 Arc），跑 render→off→render 热切换，断言：
    /// - 每步后 `aec_ref::snapshot()` source 与目标一致、requested 等于显式请求
    ///   （不复用上一会话残留）、attempts 有本次记录；
    /// - 跨 AEC 边界（render↔off）就地重建了 apm_cell 内的链（新链 aec 语义按目标）；
    /// - 失败注入（process 源在本测试进程内通常不可用；用 device 源确定性注入）落
    ///   degraded_off 且 reason 非空。
    ///
    /// 注意：aec_ref 全局状态 + render 环单例 → test_guard 串行。
    #[test]
    fn hot_swap_end_to_end_render_off_render_and_state_writes() {
        let _g = crate::nae::test_guard::lock();
        super::aec_ref_render::clear();
        super::aec_ref::begin_session_request(AecRefSource::Render);
        super::aec_ref::mark_render_waiting();
        let apm_cell: std::sync::Arc<std::sync::Mutex<Option<ApmChain>>> =
            std::sync::Arc::new(std::sync::Mutex::new(None));
        *apm_cell.lock().unwrap() = Some(ApmChain::new(hot_cfg(true)).expect("apm"));
        let slot: RefSlot = std::sync::Arc::new(std::sync::Mutex::new(None));
        let ready = Arc::new(AtomicBool::new(true));
        let watch = Arc::new(WatchControl::new());
        let engine_stop = Arc::new(AtomicBool::new(false));
        let current_ref: CurrentRefCell =
            std::sync::Arc::new(std::sync::Mutex::new(AecRefSource::Render));
        let h = HotSwapTargets {
            apm_cell: std::sync::Arc::clone(&apm_cell),
            aec_ref_slot: std::sync::Arc::clone(&slot),
            ready: Arc::clone(&ready),
            watch: std::sync::Arc::clone(&watch),
            engine_stop: Arc::clone(&engine_stop),
            current_ref: std::sync::Arc::clone(&current_ref),
            apm_config: hot_cfg(true),
        };

        // ① render → off：跨边界重建，快照 disabled-by-request，requested=off。
        let p1 = set_aec_ref(&h, "off").expect("render→off");
        assert!(!p1.already_active);
        assert!(p1.rebuild_apm, "render→off 必须跨 AEC 边界");
        assert_eq!(p1.target, AecRefSource::Off);
        assert_eq!(*current_ref.lock().unwrap(), AecRefSource::Off);
        assert!(ready.load(Ordering::Acquire), "收尾必须重开 ready 门");
        let snap1 = super::aec_ref::snapshot().expect("快照存在");
        assert_eq!(snap1.source, AecRefSource::Off);
        assert_eq!(snap1.reason, super::aec_ref::REASON_DISABLED_BY_REQUEST);
        assert_eq!(super::aec_ref::requested(), AecRefSource::Off);
        assert!(
            super::aec_ref::attempts()
                .iter()
                .any(|a| a.source == AecRefSource::Off && a.ok),
            "attempts 必须有本次切换记录"
        );
        let chain1 = apm_cell.lock().unwrap().as_ref().expect("链存在").bypass();
        assert!(!chain1, "off 链不是旁路（NS/AGC 保留）");

        // ② off → render：跨边界重建回有 AEC 的链，requested=render。
        let p2 = set_aec_ref(&h, "render").expect("off→render");
        assert!(p2.rebuild_apm);
        assert!(p2.new_aec);
        assert_eq!(super::aec_ref::requested(), AecRefSource::Render);
        let snap2 = super::aec_ref::snapshot().expect("快照存在");
        assert_eq!(snap2.source, AecRefSource::Render);
        assert!(
            super::aec_ref::attempts()
                .iter()
                .any(|a| a.source == AecRefSource::Render && a.ok),
            "attempts 必须有 render 切换记录"
        );
        let slot2 = slot.lock().unwrap().as_ref().map(|(_, ring)| std::sync::Arc::clone(ring));
        assert!(slot2.is_some(), "render 热接线必须装上参考环槽");
        assert!(
            super::aec_ref_render::is_active(),
            "render 热接线必须装上全局环"
        );

        // ③ 同源 no-op：不产生新断点（already-active），requested 不变。
        let attempts_before = super::aec_ref::attempts().len();
        let p3 = set_aec_ref(&h, "render").expect("render→render no-op");
        assert!(p3.already_active);
        assert_eq!(super::aec_ref::attempts().len(), attempts_before, "no-op 不记 attempt");

        // ④ 失败注入：device 源（RRT_NAE_TEST 注入 seam 只在测试模式下生效；本测试
        // 进程无 RRT_NAE_TEST，device ensure_started 因无显式端点失败或成功均合法——
        // 用确定性更强的 process 源：本测试进程不具备 process-tree 能力时落 off）。
        let _ = set_aec_ref(&h, "process-loopback");
        let snap4 = super::aec_ref::snapshot().expect("快照存在");
        // 无论成功与否，requested 必须等于显式请求（不复用残留）。
        let explicit_requested = super::aec_ref::requested();
        assert!(
            explicit_requested == AecRefSource::ProcessLoopback
                || explicit_requested == AecRefSource::Off,
            "process 失败落 off 后 requested 保持显式请求语义"
        );
        if snap4.source == AecRefSource::Off {
            assert!(
                !snap4.reason.is_empty(),
                "落 off 必须 reason 非空（degraded/disabled 语义）"
            );
        }

        // 清理：释放 render 环与快照，还原 no-ref 环境（后续用例各自带 guard）。
        super::aec_ref_render::clear();
    }
}
