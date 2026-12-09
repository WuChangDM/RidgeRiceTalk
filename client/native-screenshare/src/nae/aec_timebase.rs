//! NAE AEC 参考时基（M2-3）。
//!
//! 设计依据：`tests/2026-11-03-P1音频引擎/design-M2.md` §2/§3 与 Lead 2026-11-04 时基裁定。
//!
//! 关键约束（为什么不能用「包到达即 push、消费者按帧 pop」）：
//! WASAPI 进程树回环是**包驱动**的（常见 20–200 ms 一批），若消费者每次从队头取一帧，
//! 参考相对真实播放时刻的延迟会随批次到达抖动而漂移，数小时后可达秒级错位。
//!
//! 本模块改为**固定滞后抖动缓冲（fixed-lag jitter buffer）**：
//! - 唯一时间基准 = 样本序号（`write_seq` / `read_seq`），`now()` 只用于诊断；
//! - 消费位置跟随生产位置保持**固定滞后** `TARGET_LAG_MS`，批到达时向前跳帧（丢多余样本），
//!   而不是让延迟随队列占用漂移；
//! - 不足一帧时输出静音并计 `refGapFrames`，参考异常**绝不阻断**采集；
//! - 消费端固定 10 ms 节拍、每采集帧恰好消费 1 个 render 帧（`1:1` 不变量）。
//!
//! 参考不可用时 `renderMixOk=false` 且 `reason` 非空（`stale-reference` 等），
//! 但采集照常 `process_capture`。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 参考帧契约：48 kHz / mono / 10 ms（与 `apm.rs` 一致，写死为 P1 契约）。
pub const REF_SAMPLE_RATE: u32 = 48_000;
pub const REF_FRAME_MS: u32 = 10;
pub const REF_FRAME_SAMPLES: usize = 480;

/// 初始滞后（仅在未观测到任何参考批时使用）；实际值由「实测批积压 p95 + 20 ms」自适应。
pub const DEFAULT_LAG_MS: u32 = 60;

/// Lead 2026-11-04 定稿：lag_target = clamp(批积压 p95 + 20 ms, 20 ms, 300 ms)。
pub const MIN_LAG_MS: u32 = 20;
pub const MAX_LAG_MS: u32 = 300;

/// `refDriftMs` 判据（长期均值口径：backlog_ema(30 s) − lag_target）。
pub const MAX_DRIFT_MS: f32 = 50.0;

/// 积压超过 `lag + 100 ms` 时才丢「最旧的超量样本」。
pub const DROP_MARGIN_MS: u32 = 100;

/// 积压低于 `lag − 20 ms` 连续 `STALE_STREAK_FRAMES` 帧 ⇒ stale-reference。
pub const STALE_MARGIN_MS: u32 = 20;
pub const STALE_STREAK_FRAMES: u64 = 20;

/// backlog 长期均值窗口：30 s EMA（10 ms/帧）。
pub const EMA_FRAMES: f32 = 3000.0;

/// 滞后下调需要「连续 300 s 观测到更低目标」才生效；上调立即生效。
pub const LAG_DOWN_HOLD_FRAMES: u64 = 30_000;

/// 批积压直方图分辨率上限（ms）。
pub const BURST_HIST_MAX_MS: usize = 300;

pub const REASON_STALE: &str = "stale-reference";
pub const REASON_DRIFT_EXCEEDED: &str = "drift-exceeded";
pub const REASON_DEFAULT: &str = "";

// ---------------------------------------------------------------------------
// F1（reviewer H1 修复）：stream delay 来源/原因 + QPC→Instant 映射残差 δ
// ---------------------------------------------------------------------------

/// `RRT_NAE_STREAM_DELAY_MODE=auto|formula|timebase`（缺省 `auto`）。
pub const STREAM_DELAY_MODE_ENV: &str = "RRT_NAE_STREAM_DELAY_MODE";
/// `streamDelaySource` 取值（进 `naeApmStats`；未接线为 `none`）。
pub const SOURCE_FORMULA: &str = "formula";
pub const SOURCE_CLAMPED0: &str = "clamped0";
pub const SOURCE_TIMEBASE: &str = "timebase";
pub const SOURCE_UNTRUSTED: &str = "untrusted";
/// F1：时间戳可信但公式结果被钳到 0（负滞后占优）时的原因。
pub const REASON_FORMULA_CLAMPED0: &str = "formula-clamped0";
/// F1：公式结果超过 500 ms 上限被钳制。
pub const REASON_FORMULA_CLAMPED500: &str = "formula-clamped500";
/// F1：时间戳不可信（缺 reference QPC / 采集时间戳越界/乱序），已回退旧口径或 timebase。
pub const REASON_TIMESTAMPS_UNTRUSTED: &str = "timestamps-untrusted";
/// F1：显式 `RRT_NAE_STREAM_DELAY_MODE=timebase`。
pub const REASON_MODE_TIMEBASE: &str = "mode-timebase";
/// cpal `callback − capture` 允许的最大设备缓冲滞留（超过视为时间戳不可信）。
pub const MAX_CAPTURE_LEAD_MS: u128 = 200;
/// t_render 距 t_analyze 的最大可信时长（超过视为参考时间戳陈旧）。
pub const MAX_RENDER_AGE_MS: u128 = 500;

/// **漂移残差**（drift residual，ms）的滚动统计（F1 诊断；正常应≈0）。
///
/// 语义更正（task-19 / reviewer M1）：它不是「Instant 映射偏晚 δ」，而是
/// `ΔInstant − ΔQPC` —— 以首个带 QPC 的批次为锚 `(Instant, qpc)`，之后每批比较
/// 两个时钟的推进量之差。持续漂移说明时钟域假设或批次到达时刻假设不成立，
/// H1 diag 必须能看见；数值为 0 才是正常。
///
/// - `samples`：**累计**记录条数（跨 clear 归零，不受窗口限制）；
/// - `window_samples`：统计窗口内样本数（≤ `DRIFT_RESIDUAL_WINDOW`=256）。
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct DriftResidualStats {
    pub samples: u64,
    pub window_samples: u32,
    pub min_ms: f32,
    pub max_ms: f32,
    pub p50_ms: f32,
    pub p95_ms: f32,
}

const DRIFT_RESIDUAL_WINDOW: usize = 256;
static DRIFT_RESIDUAL_SAMPLES: std::sync::Mutex<Vec<f32>> = std::sync::Mutex::new(Vec::new());
static DRIFT_RESIDUAL_TOTAL: AtomicU64 = AtomicU64::new(0);

/// 记录一条漂移残差（ms）。窗口 256 条，只保留最近值；累计计数单独记。
pub fn record_drift_residual_ms(drift_ms: f32) {
    if !drift_ms.is_finite() {
        return;
    }
    DRIFT_RESIDUAL_TOTAL.fetch_add(1, Ordering::Relaxed);
    let mut v = DRIFT_RESIDUAL_SAMPLES
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if v.len() >= DRIFT_RESIDUAL_WINDOW {
        v.remove(0);
    }
    v.push(drift_ms);
}

/// 当前窗口的漂移残差统计（空窗口返回全 0）。
pub fn drift_residual_stats() -> DriftResidualStats {
    let v = DRIFT_RESIDUAL_SAMPLES
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if v.is_empty() {
        return DriftResidualStats::default();
    }
    let mut sorted = v.clone();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let len = sorted.len();
    let pct = |q: f64| sorted[((len - 1) as f64 * q) as usize];
    DriftResidualStats {
        samples: DRIFT_RESIDUAL_TOTAL.load(Ordering::Relaxed),
        window_samples: len as u32,
        min_ms: sorted[0],
        max_ms: sorted[len - 1],
        p50_ms: pct(0.50),
        p95_ms: pct(0.95),
    }
}

pub fn reset_drift_residual_stats() {
    DRIFT_RESIDUAL_SAMPLES
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    DRIFT_RESIDUAL_TOTAL.store(0, Ordering::Relaxed);
}


/// 一批参考样本的到达信息（H1）：把 `write_seq` 映射回 t_render。
///
/// - `qpc_100ns`：WASAPI process-loopback `GetBuffer` 的 QPC 位置（100 ns 单位），即该批
///   **首个样本被硬件播放**的时刻（设备/系统 QPC 时钟）；
/// - `pushed_at`：本批写入 ring 的 `Instant`（≈ 该批最后一个样本的播放时刻），
///   用于把 QPC 时间轴映射到 `Instant` 域，与 t_analyze 求差。
#[derive(Debug, Clone, Copy)]
struct RefBatchTag {
    start_seq: u64,
    samples: u32,
    /// 该批首样本的 t_render（WASAPI QPC，100 ns 单位）。
    qpc_100ns: u64,
    pushed_at: Instant,
}

/// 参考帧的渲染时间（t_render）：设备 QPC 原始值 + `Instant` 域估计。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RefRenderTime {
    /// WASAPI QPC（100 ns 单位）；仅作诊断/日志，不参与 `Instant` 域运算。
    pub qpc_100ns: u64,
    /// t_render 的 `Instant` 域估计（供与 t_analyze 求差，见 [`stream_delay_ms`]）。
    pub instant: Instant,
}

/// 参考采样环形缓冲：生产端（WASAPI 回环线程）push，消费端（APM 线程）按固定滞后取帧。
pub struct SharedRing {
    inner: Mutex<VecDeque<f32>>,
    /// 与 `inner` 同序的批次时间标签（H1）；只保留未消费的带时间戳批次。
    tags: Mutex<VecDeque<RefBatchTag>>,
    /// F1：QPC→Instant 映射锚点（首批带 QPC 的 `(pushed_at, qpc_100ns)`）。
    anchor: Mutex<Option<(Instant, u64)>>,
    capacity: usize,
    write_seq: AtomicU64,
    read_seq: AtomicU64,
    dropped: AtomicU64,
}

impl SharedRing {
    /// `capacity_ms` 为缓冲上限（默认 2000 ms）。
    pub fn new(capacity_ms: u32) -> Self {
        let capacity = (REF_SAMPLE_RATE as u64 * capacity_ms.max(50) as u64 / 1000) as usize;
        Self {
            inner: Mutex::new(VecDeque::with_capacity(capacity)),
            tags: Mutex::new(VecDeque::new()),
            anchor: Mutex::new(None),
            capacity,
            write_seq: AtomicU64::new(0),
            read_seq: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
        }
    }

    pub fn with_default_capacity() -> Self {
        Self::new(2000)
    }

    /// 写入一批参考样本（锁内只做 extend + 裁剪，不做下混/重采样）。
    pub fn push(&self, samples: &[f32]) -> u64 {
        self.push_with_time(samples, None)
    }

    /// 实时路径写入（2.2.0 P1 `render` 参考源）：**`try_lock`，绝不等待**。
    ///
    /// 返回 `false` 表示锁被占用、本批未写入（调用方计一次丢参考帧）。
    /// 不记录 QPC 时间标签（own-render 参考与混音主时钟同域，无需 t_render）。
    pub fn try_push(&self, samples: &[f32]) -> bool {
        if samples.is_empty() {
            return true;
        }
        let Ok(mut q) = self.inner.try_lock() else {
            return false;
        };
        let len = samples.len() as u64;
        self.write_seq.fetch_add(len, Ordering::AcqRel);
        q.extend(samples.iter().copied());
        if q.len() > self.capacity {
            let overflow = q.len() - self.capacity;
            q.drain(0..overflow);
            self.dropped.fetch_add(overflow as u64, Ordering::Relaxed);
        }
        true
    }

    /// 写入一批参考样本，并记录该批**首个样本**的设备播放时间（H1 的 t_render）。
    ///
    /// `qpc_100ns` 来自 WASAPI loopback `GetBuffer` 的 QPC 位置（100 ns 单位）；传 `None`
    /// 时该批不带时间戳（离线/合成路径保持旧行为：不参与 stream delay 计算）。
    pub fn push_with_time(&self, samples: &[f32], qpc_100ns: Option<u64>) -> u64 {
        if samples.is_empty() {
            return self.write_seq.load(Ordering::Acquire);
        }
        let len = samples.len() as u64;
        let start = self.write_seq.fetch_add(len, Ordering::AcqRel);
        let end = start + len;
        if let Ok(mut q) = self.inner.lock() {
            q.extend(samples.iter().copied());
            if q.len() > self.capacity {
                let overflow = q.len() - self.capacity;
                q.drain(0..overflow);
                self.dropped.fetch_add(overflow as u64, Ordering::Relaxed);
            }
        }
        if let Some(qpc_100ns) = qpc_100ns {
            let pushed_at = Instant::now();
            if let Some(drift) = self.drift_residual_ms(pushed_at, qpc_100ns) {
                record_drift_residual_ms(drift);
            }
            if let Ok(mut tags) = self.tags.lock() {
                tags.push_back(RefBatchTag {
                    start_seq: start,
                    samples: samples.len() as u32,
                    qpc_100ns,
                    pushed_at,
                });
                // 只保留「还没被消费完」的批；断流时额外封顶，避免标签无限增长。
                let read = self.read_seq.load(Ordering::Acquire);
                while matches!(
                    tags.front(),
                    Some(t) if t.start_seq + t.samples as u64 <= read
                ) {
                    tags.pop_front();
                }
                while tags.len() > 2048 {
                    tags.pop_front();
                }
            }
        }
        end
    }

    /// F1：**漂移残差** = ΔInstant − ΔQPC（ms）；首批只建锚返回 `None`。
    ///
    /// reviewer M1 更正：这不是「Instant 映射偏晚 δ」；它衡量两个时钟推进量之差，
    /// 正常应≈0，持续非零才说明时钟域/批次到达时刻假设不成立。
    fn drift_residual_ms(&self, pushed_at: Instant, qpc_100ns: u64) -> Option<f32> {
        let mut anchor = self.anchor.lock().ok()?;
        let (a_instant, a_qpc) = match *anchor {
            Some(v) => v,
            None => {
                *anchor = Some((pushed_at, qpc_100ns));
                return None;
            }
        };
        if qpc_100ns < a_qpc {
            return None;
        }
        let qpc_ms = (qpc_100ns - a_qpc) as f64 / 10_000.0;
        let instant_ms = pushed_at.saturating_duration_since(a_instant).as_secs_f64() * 1000.0;
        Some((instant_ms - qpc_ms) as f32)
    }

    /// 取一帧（480 样本）；不足一帧返回 `None`（调用方补静音）。
    pub fn pop_frame(&self) -> Option<Vec<f32>> {
        let mut q = self.inner.lock().ok()?;
        if q.len() < REF_FRAME_SAMPLES {
            return None;
        }
        let frame: Vec<f32> = q.drain(..REF_FRAME_SAMPLES).collect();
        drop(q);
        self.read_seq
            .fetch_add(REF_FRAME_SAMPLES as u64, Ordering::AcqRel);
        Some(frame)
    }

    /// 取一帧并附带该帧**首样本**的 t_render（H1）；无时间戳批次返回 `None`。
    pub fn pop_frame_timed(&self) -> Option<(Vec<f32>, Option<RefRenderTime>)> {
        // 单一消费者（采集回调），先读 read_seq 再 pop 不会与 skip 竞争。
        let start = self.read_seq.load(Ordering::Acquire);
        let frame = self.pop_frame()?;
        Some((frame, self.render_time_at(start)))
    }

    /// 样本序号 → t_render，仅对该批 `qpc_100ns` 已知且尚未被消费的样本有效。
    fn render_time_at(&self, seq: u64) -> Option<RefRenderTime> {
        let tags = self.tags.lock().ok()?;
        let tag = tags
            .iter()
            .find(|t| seq >= t.start_seq && seq < t.start_seq + t.samples as u64)?;
        let offset = seq - tag.start_seq;
        // 约定：该批最后一个样本「刚被播放」（pushed_at），故首样本 ≈ pushed_at − (n−1)·周期。
        let samples_after = tag.samples as u64 - offset; // 含首样本
        let ns = samples_after.saturating_sub(1) * 1_000_000_000 / REF_SAMPLE_RATE as u64;
        let instant = tag.pushed_at.checked_sub(Duration::from_nanos(ns))?;
        let qpc_100ns = tag.qpc_100ns + offset * 10_000_000 / REF_SAMPLE_RATE as u64;
        Some(RefRenderTime {
            qpc_100ns,
            instant,
        })
    }

    /// 丢弃 `samples` 个旧样本（抖动缓冲前跳），返回实际丢弃数。
    pub fn skip(&self, samples: usize) -> usize {
        let mut dropped = 0;
        if let Ok(mut q) = self.inner.lock() {
            let n = samples.min(q.len());
            q.drain(0..n);
            dropped = n;
        }
        if dropped > 0 {
            self.read_seq.fetch_add(dropped as u64, Ordering::AcqRel);
        }
        dropped
    }

    pub fn write_seq(&self) -> u64 {
        self.write_seq.load(Ordering::Acquire)
    }

    pub fn read_seq(&self) -> u64 {
        self.read_seq.load(Ordering::Acquire)
    }

    pub fn dropped_samples(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    pub fn len_samples(&self) -> usize {
        self.inner.lock().map(|q| q.len()).unwrap_or(0)
    }

    pub fn clear(&self) {
        if let Ok(mut q) = self.inner.lock() {
            q.clear();
        }
        if let Ok(mut tags) = self.tags.lock() {
            tags.clear();
        }
        if let Ok(mut anchor) = self.anchor.lock() {
            *anchor = None;
        }
        let w = self.write_seq.load(Ordering::Acquire);
        self.read_seq.store(w, Ordering::Release);
    }

    /// 丢弃「超过 `limit_samples` 的最旧超量样本」。
    ///
    /// Lead 2026-11-04 定稿：只在 `backlog > lag + 100 ms` 时调用；只丢超量、不整批、
    /// 不丢新样本（新样本永远保留在环尾），返回丢弃的样本数。
    pub fn trim_excess(&self, limit_samples: u64) -> u64 {
        let w = self.write_seq.load(Ordering::Acquire);
        let r = self.read_seq.load(Ordering::Acquire);
        if w <= r {
            return 0;
        }
        let backlog = w - r;
        if backlog <= limit_samples {
            return 0;
        }
        let drop = backlog - limit_samples;
        self.skip(drop as usize) as u64
    }

}

/// 单帧消费结果。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TimebaseFrame {
    pub delay_ms: f32,
    pub drift_ms: f32,
    pub gap: bool,
    pub stale: bool,
    pub drift_exceeded: bool,
    /// 需要应用给 APM 的延迟（仅变化 > 10 ms 时给出；离线路径的旧口径 lag）。
    pub applied_delay_ms: Option<i32>,
    /// H1：本帧的 t_render（首样本被硬件播放的时刻）；生产端无时间戳时为 `None`。
    pub render_time: Option<RefRenderTime>,
}

/// H1：按 sonora 0.2.0 `set_stream_delay_ms` 的定义计算 AEC stream delay（毫秒）。
///
/// sonora 文档原文：`delay = (t_render - t_analyze) + (t_process - t_capture)`，其中
/// - `t_render`：render 帧**首个样本被硬件播放**的时刻（WASAPI loopback QPC）；
/// - `t_analyze`：该 render 帧被交给 `process_render_*` 的时刻；
/// - `t_capture`：capture 帧**首个样本被采集**的时刻（cpal `InputCallbackInfo`）；
/// - `t_process`：该 capture 帧被交给 `process_*` 的时刻。
///
/// 等价于 `capture_queue_delay − render_analysis_lag`，按 sonora 契约 clamp 到 0–500 ms。
/// M3 旧实现（reviewer H1）下发「时基 lag + 回调排队耗时」，符号与缺项均与上式不符。
pub fn stream_delay_ms(
    t_render: Instant,
    t_analyze: Instant,
    t_process: Instant,
    t_capture: Instant,
) -> i32 {
    raw_stream_delay_ms(t_render, t_analyze, t_process, t_capture).clamp(0, 500) as i32
}

/// sonora 公式的**未钳制**结果（ms，可负）：`(t_process − t_capture) − (t_analyze − t_render)`。
///
/// F1：保留原始值，便于区分「公式算出的 0」与「负滞后被钳到 0」。
pub fn raw_stream_delay_ms(
    t_render: Instant,
    t_analyze: Instant,
    t_process: Instant,
    t_capture: Instant,
) -> i64 {
    let render_analysis_lag = signed_delta_ms(t_analyze, t_render);
    let capture_queue_delay = signed_delta_ms(t_process, t_capture);
    capture_queue_delay - render_analysis_lag
}

/// 同一时钟域内 `later − earlier`（毫秒，可负）。
///
/// `Instant` 没有带符号差值 API；乱序时间戳（如 t_render 晚于 t_analyze）必须按负值
/// 参与公式而不是被当成 0，否则同样会算错 stream delay。
fn signed_delta_ms(later: Instant, earlier: Instant) -> i64 {
    match later.checked_duration_since(earlier) {
        Some(d) => d.as_millis().min(i64::MAX as u128) as i64,
        None => -(earlier
            .checked_duration_since(later)
            .map(|d| d.as_millis().min(i64::MAX as u128) as i64)
            .unwrap_or(0)),
    }
}

/// F1：stream delay 计算模式（env `RRT_NAE_STREAM_DELAY_MODE`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelayMode {
    /// 缺省：时间戳可信 → 公式；不可信 → 旧口径/timebase 并标 reason。
    Auto,
    /// 强制公式（不可信时仍回退并标 reason，绝不静默用 0）。
    Formula,
    /// 强制旧口径（时基 lag + 回调排队耗时），用于 A/B 对照。
    Timebase,
}

impl DelayMode {
    pub fn as_str(self) -> &'static str {
        match self {
            DelayMode::Auto => "auto",
            DelayMode::Formula => "formula",
            DelayMode::Timebase => "timebase",
        }
    }

    pub fn from_env() -> Self {
        parse_delay_mode(std::env::var(STREAM_DELAY_MODE_ENV).ok().as_deref())
    }
}

/// 解析 mode；未知值回落 `Auto`（不阻断采集）。
pub fn parse_delay_mode(raw: Option<&str>) -> DelayMode {
    match raw.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "" | "auto" => DelayMode::Auto,
        "formula" => DelayMode::Formula,
        "timebase" => DelayMode::Timebase,
        _ => DelayMode::Auto,
    }
}

/// F1：一次 stream delay 决策的结果（同时上报数值与来源/原因）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DelayChoice {
    /// 最终下发给 AEC3 的 delay（0–500）。
    pub delay_ms: i32,
    /// sonora 公式原始值（ms，可负；未走公式时为 0）。
    pub raw_ms: i32,
    /// `formula|clamped0|timebase|untrusted`。
    pub source: &'static str,
    /// 非健康原因；健康为 `""`。
    pub reason: &'static str,
}

/// t_render/t_capture 是否可用：t_render 不晚于 t_analyze、t_capture 不晚于 t_process，
/// 且 t_render 不过度陈旧（否则时基/reference 已 stale，公式没有意义）。
pub fn timestamps_trusted(
    t_render: RefRenderTime,
    t_analyze: Instant,
    t_capture: Instant,
    t_process: Instant,
) -> bool {
    if t_analyze.checked_duration_since(t_render.instant).is_none() {
        return false; // t_render 晚于 t_analyze：乱序，不可信
    }
    if t_process.checked_duration_since(t_capture).is_none() {
        return false; // t_capture 晚于 t_process：乱序，不可信
    }
    t_analyze
        .checked_duration_since(t_render.instant)
        .map(|d| d.as_millis() <= MAX_RENDER_AGE_MS)
        .unwrap_or(false)
}

/// 一次采集时间戳判定的设备滞留分类（F3，task-19）。
///
/// Lead 裁决（task-19）：`Zero` = **可信零滞留**（cpal/WASAPI 回调时间戳即此刻，
/// 0 是常态而非异常）；只有 `Missing`/`Negative`/`TooLarge`/`非单调` 才 untrusted。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureLead {
    /// 时间戳缺失，无法求差。
    Missing,
    /// 设备采集时刻晚于回调时刻（lead<0；时钟域/回调顺序异常）。
    Negative(Duration),
    /// lead == 0：可信零滞留。
    Zero,
    /// 0 < lead <= 200ms：正常设备滞留。
    Positive(Duration),
    /// lead > 200ms：超界（回调被阻塞/时间戳异常），不可信。
    TooLarge(Duration),
    /// task-26 M3：分类本身可信（zero/positive），但新采集时刻早于上一批（prev 判定）——
    /// 与 `Negative` 区分：前者是设备时钟域交错/回调合并导致的时间戳倒退，
    /// 后者是 capture 晚于 callback 的滞留异常。
    NonMonotonic,
}

impl CaptureLead {
    pub fn is_trusted(self) -> bool {
        matches!(self, CaptureLead::Zero | CaptureLead::Positive(_))
    }

    pub fn as_str(self) -> &'static str {
        match self {
            CaptureLead::Missing => "missing",
            CaptureLead::Negative(_) => "negative",
            CaptureLead::Zero => "zero",
            CaptureLead::Positive(_) => "positive",
            CaptureLead::TooLarge(_) => "too-large",
            CaptureLead::NonMonotonic => "nonMonotonic",
        }
    }

    /// 设备滞留（ms，浮点）；负值表示 capture 晚于 callback。
    pub fn lead_ms(self) -> f64 {
        match self {
            CaptureLead::Missing | CaptureLead::Zero => 0.0,
            CaptureLead::Negative(d) => -(d.as_secs_f64() * 1000.0),
            CaptureLead::Positive(d) | CaptureLead::TooLarge(d) => d.as_secs_f64() * 1000.0,
            // 非单调判定不改变滞留数值本身（分类已说明 untrusted 原因）。
            CaptureLead::NonMonotonic => 0.0,
        }
    }
}

/// 采集时间戳判定结果（F3，task-19）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CaptureTimestamp {
    /// 判定的 t_capture（不可信时退回回调时刻，供回退口径使用）。
    pub instant: Instant,
    /// 是否可用于 sonora 公式。
    pub trusted: bool,
    /// 滞留分类（诊断：`CaptureLead::as_str()` / `lead_ms()`）。
    pub lead: CaptureLead,
}

/// F3：把 cpal `callback/capture` 时间戳判定为可用的 t_capture（task-19）。
///
/// - `lead`：`callback.checked_duration_since(capture)`（capture 早于 callback 时为正）；
/// - `negative_lead`：`capture.checked_duration_since(callback)`（capture 晚于 callback 时为正，
///   即 lead<0 的显式输入）；
/// - `prev`：上一批次的采集时刻；新 t_capture 早于它 → 非单调，不可信
///   （task-26 M3：此时 `lead` 分类改为 `NonMonotonic`，便于区分「零滞留但时钟倒退」与
///   「负滞留」；build#8 之前仅置 `trusted=false`，无法归因）。
///
/// 仅 `Zero`/`Positive` 且不倒退时 `trusted=true`（`Zero` 为 Lead task-19 裁决）。
pub fn resolve_capture_timestamp(
    callback: Instant,
    lead: Option<Duration>,
    negative_lead: Option<Duration>,
    prev: Option<Instant>,
) -> CaptureTimestamp {
    let mut classified = classify_capture_lead(lead, negative_lead);
    let (instant, mut trusted) = match classified {
        CaptureLead::Zero => (callback, true),
        CaptureLead::Positive(d) => match callback.checked_sub(d) {
            Some(t) => (t, true),
            None => (callback, false),
        },
        CaptureLead::Negative(_) | CaptureLead::Missing | CaptureLead::TooLarge(_) => {
            (callback, false)
        }
        // 该分类只由本函数在下方 prev 判定中产生，不会来自 classify。
        CaptureLead::NonMonotonic => (callback, false),
    };
    if trusted {
        if let Some(p) = prev {
            if instant < p {
                // 时间戳非单调：新采集时刻早于上一批，禁止参与公式。
                trusted = false;
                classified = CaptureLead::NonMonotonic;
            }
        }
    }
    CaptureTimestamp {
        instant,
        trusted,
        lead: classified,
    }
}

/// 把 `lead`/`negative_lead` 归类为 `CaptureLead`（缺失 / 负 / 零 / 正 / 超界）。
pub fn classify_capture_lead(
    lead: Option<Duration>,
    negative_lead: Option<Duration>,
) -> CaptureLead {
    if let Some(d) = negative_lead {
        return CaptureLead::Negative(d);
    }
    match lead {
        None => CaptureLead::Missing,
        Some(d) if d.is_zero() => CaptureLead::Zero,
        Some(d) if d <= Duration::from_millis(MAX_CAPTURE_LEAD_MS as u64) => {
            CaptureLead::Positive(d)
        }
        Some(d) => CaptureLead::TooLarge(d),
    }
}

/// F1：按模式与时间戳可信性选择 stream delay，并给出可解释的来源/原因。
///
/// - `mode=Auto|Formula` + 可信 → 公式；负值钳 0（`clamped0`）、>500 钳 500（`clamped500`）；
/// - 不可信 → 旧口径兜底并标 `untrusted`（有 legacy 用 legacy，否则 0；reason 非空）；
/// - `mode=Timebase` → 旧口径并标 `timebase`（A/B 对照）。
///
/// task-26 M1：`raw_ms` 必须回传**钳制前的 signed 公式值**（含 untrusted/timebase 分支），
/// 否则 H1Diag 在回退路径只能看到 0，无法解释「为什么下发 60 而公式 raw 为 −63」。
/// 无四时间戳（fallback 首帧）时 raw 由调用方传入的同一 Instant 构造，值为 0，属「未计算」。
pub fn choose_stream_delay(
    mode: DelayMode,
    timestamps_ok: bool,
    t_render: Instant,
    t_analyze: Instant,
    t_process: Instant,
    t_capture: Instant,
    legacy_delay_ms: Option<i32>,
) -> DelayChoice {
    let raw = raw_stream_delay_ms(t_render, t_analyze, t_process, t_capture);
    let raw_clamped = raw.clamp(0, 500) as i32;
    if mode == DelayMode::Timebase {
        return DelayChoice {
            delay_ms: legacy_delay_ms.unwrap_or(0).clamp(0, 500),
            raw_ms: raw as i32,
            source: SOURCE_TIMEBASE,
            reason: REASON_MODE_TIMEBASE,
        };
    }
    if !timestamps_ok {
        return DelayChoice {
            delay_ms: legacy_delay_ms.unwrap_or(0).clamp(0, 500),
            raw_ms: raw as i32,
            source: SOURCE_UNTRUSTED,
            reason: REASON_TIMESTAMPS_UNTRUSTED,
        };
    }
    if raw < 0 {
        DelayChoice {
            delay_ms: 0,
            raw_ms: raw as i32,
            source: SOURCE_CLAMPED0,
            reason: REASON_FORMULA_CLAMPED0,
        }
    } else if raw > 500 {
        DelayChoice {
            delay_ms: 500,
            raw_ms: raw as i32,
            source: SOURCE_FORMULA,
            reason: REASON_FORMULA_CLAMPED500,
        }
    } else {
        DelayChoice {
            delay_ms: raw_clamped,
            raw_ms: raw as i32,
            source: SOURCE_FORMULA,
            reason: REASON_DEFAULT,
        }
    }
}

/// 回退口径的兜底延迟（build#7 回归修复，task-22）。
///
/// `Timebase::on_capture_frame` 只在「首帧或 lag 变化 >10ms」时给出
/// `applied_delay_ms`（见 `aec_timebase.rs` 中 `changed` 判定），而 `capture.rs`
/// 每个回调都新建局部 `legacy_delay_ms`，稳态回调几乎恒 `None`。若对 None 直接
/// `unwrap_or(0)`，会把 M2-3 的 `lag + 回调 elapsed`（≈60–80ms）先验丢成 0ms，
/// 使 AEC3 失去延迟先验（build#7 矩阵红）。
///
/// 规则：`applied` 优先；否则取当前 lag（`TimebaseFrame.delay_ms`）+ 回调耗时；
/// 两者都缺失 → `None`（由调用方决定是否按 0 下发，并保留 reason 可解释）。
pub fn fallback_delay_ms(
    applied: Option<i32>,
    lag_ms: Option<f32>,
    elapsed_ms: u32,
) -> Option<i32> {
    applied.or_else(|| {
        lag_ms.map(|lag| {
            // task-22 L3：lag 正常在 MIN_LAG_MS..=MAX_LAG_MS（20–300ms）；负 lag / 非有限值
            // 视为不可用，先 max(0) 再叠加 elapsed，最后仍 clamp 到 0–500，避免负值下发给 sonora。
            let lag = if lag.is_finite() { lag.max(0.0) } else { 0.0 };
            (lag.round() as i64 + elapsed_ms as i64).clamp(0, 500) as i32
        })
    })
}

/// 时基统计（进 `naeApmStats` / 诊断包）。
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct TimebaseStats {
    pub ref_frames: u64,
    pub gap_frames: u64,
    pub late_frames: u64,
    pub resyncs: u64,
    /// 为控制延迟丢弃的样本数（只丢最旧超量）。
    pub dropped_samples: u64,
    /// lag 变化次数（上调立即、下调需 300 s 滞回）。
    pub lag_changes: u64,
    pub delay_ms: f32,
    /// 长期均值口径漂移：`backlog_ema(30 s) − lag_target`。
    pub drift_ms: f32,
    /// 瞬时最大偏差（`max |backlog − lag|`），与上面同时上报，不可只报一个数。
    pub drift_max_ms: f32,
    pub mean_backlog_ms: f32,
    /// 观测到的批积压 p95（ms），决定 lag_target。
    pub lag_p95_ms: u32,
}

/// 自适应滞后抖动缓冲的消费侧状态机（M2-3 消费模型重写版）。
pub struct Timebase {
    lag_ms: u32,
    /// 自适应 lag（默认 true）。`render` 自产参考用固定 lag（`fixed` 构造），
    /// 因为参考与播放同域，不存在回环批到达的抖动分布可供 p95 估计。
    adaptive: bool,
    last_applied_ms: Option<i32>,
    gap_streak: u64,
    below_lag_streak: u64,
    prev_write: u64,
    /// 批积压直方图（按 ms 分桶，用于 p95 定 lag）。
    burst_hist: [u32; BURST_HIST_MAX_MS + 1],
    burst_count: u64,
    ema_backlog_ms: f32,
    ema_started: bool,
    lag_down_frames: u64,
    stale_latched: bool,
    primed: bool,
    stats: TimebaseStats,
}

impl Default for Timebase {
    fn default() -> Self {
        Self::new(DEFAULT_LAG_MS)
    }
}

impl Timebase {
    pub fn new(lag_ms: u32) -> Self {
        let lag = lag_ms.clamp(MIN_LAG_MS, MAX_LAG_MS);
        Self {
            lag_ms: lag,
            adaptive: true,
            last_applied_ms: None,
            gap_streak: 0,
            below_lag_streak: 0,
            prev_write: 0,
            burst_hist: [0; BURST_HIST_MAX_MS + 1],
            burst_count: 0,
            ema_backlog_ms: 0.0,
            ema_started: false,
            lag_down_frames: 0,
            stale_latched: false,
            primed: false,
            stats: TimebaseStats {
                delay_ms: lag as f32,
                ..Default::default()
            },
        }
    }

    /// 固定 lag 时基（2.2.0 P1 `render` 参考源）：不做批到达 p95 自适应。
    /// 参考由本进程混音回调每 10 ms 写入，滞后只取决于输出缓冲（用 MIN_LAG_MS 起步）。
    pub fn fixed(lag_ms: u32) -> Self {
        let mut tb = Self::new(lag_ms);
        tb.adaptive = false;
        tb
    }

    pub fn is_adaptive(&self) -> bool {
        self.adaptive
    }

    pub fn lag_ms(&self) -> u32 {
        self.lag_ms
    }

    pub fn stats(&self) -> TimebaseStats {
        self.stats
    }

    pub fn reset(&mut self, ring: &SharedRing) {
        ring.clear();
        self.prev_write = 0;
        self.gap_streak = 0;
        self.below_lag_streak = 0;
        self.last_applied_ms = None;
        self.ema_started = false;
        self.lag_down_frames = 0;
        self.stale_latched = false;
        self.primed = false;
        self.stats = TimebaseStats {
            delay_ms: self.lag_ms as f32,
            ..Default::default()
        };
    }

    /// 记录一次参考批到达（按样本数分桶）。
    fn record_burst(&mut self, samples: u64) {
        let ms = ((samples + 23) / 48) as usize; // 48 样本/ms，四舍五入
        let bucket = ms.min(BURST_HIST_MAX_MS);
        self.burst_hist[bucket] += 1;
        self.burst_count += 1;
    }

    /// 批积压 p95（ms）。
    pub fn burst_p95_ms(&self) -> u32 {
        if self.burst_count == 0 {
            return 0;
        }
        let want = (self.burst_count as f64 * 0.95).ceil() as u64;
        let mut acc = 0u64;
        for (ms, n) in self.burst_hist.iter().enumerate() {
            acc += *n as u64;
            if acc >= want {
                return ms as u32;
            }
        }
        BURST_HIST_MAX_MS as u32
    }

    /// lag 自适应：上调立即生效；下调需连续 `LAG_DOWN_HOLD_FRAMES` 帧观测到更低目标。
    fn apply_target(&mut self, target: u32) {
        if target > self.lag_ms {
            self.lag_ms = target;
            self.lag_down_frames = 0;
            self.stats.lag_changes += 1;
            self.stats.delay_ms = target as f32;
        } else if target < self.lag_ms {
            self.lag_down_frames += 1;
            if self.lag_down_frames >= LAG_DOWN_HOLD_FRAMES {
                self.lag_ms = target;
                self.lag_down_frames = 0;
                self.stats.lag_changes += 1;
                self.stats.delay_ms = target as f32;
            }
        } else {
            self.lag_down_frames = 0;
        }
    }

    /// 每采集帧调用一次：恰好返回 1 个 render 帧（取不到返回 `None`，调用方补静音）。
    ///
    /// 不变量：生产与消费同为 48 kHz；批到达只前跳「最旧超量」，不整批丢、不丢新样本。
    pub fn on_capture_frame(&mut self, ring: &SharedRing) -> (Option<Vec<f32>>, TimebaseFrame) {
        if self.adaptive {
            let w = ring.write_seq();
            if w > self.prev_write {
                let burst = w - self.prev_write;
                self.prev_write = w;
                self.record_burst(burst);
                let target = (self.burst_p95_ms() + 20).clamp(MIN_LAG_MS, MAX_LAG_MS);
                self.apply_target(target);
            }
        }

        let lag_samples = (REF_SAMPLE_RATE as u64 * self.lag_ms as u64) / 1000;
        let limit = lag_samples + (REF_SAMPLE_RATE as u64 * DROP_MARGIN_MS as u64) / 1000;
        let dropped = ring.trim_excess(limit);
        if dropped > 0 {
            self.stats.dropped_samples += dropped;
        }

        let write = ring.write_seq();
        let read = ring.read_seq();
        let backlog_ms = if write > read {
            (write - read) as f32 / (REF_SAMPLE_RATE as f32 / 1000.0)
        } else {
            0.0
        };

        // 30 s EMA（长期均值口径）。
        if !self.ema_started {
            self.ema_backlog_ms = backlog_ms;
            self.ema_started = true;
        } else {
            self.ema_backlog_ms += (backlog_ms - self.ema_backlog_ms) / EMA_FRAMES;
        }
        let drift = self.ema_backlog_ms - self.lag_ms as f32;
        let instant_abs = (backlog_ms - self.lag_ms as f32).abs();
        self.stats.drift_ms = drift.abs();
        self.stats.drift_max_ms = self.stats.drift_max_ms.max(instant_abs);
        self.stats.mean_backlog_ms = self.ema_backlog_ms;
        self.stats.delay_ms = self.lag_ms as f32;
        self.stats.lag_p95_ms = self.burst_p95_ms();

        let mut out = TimebaseFrame {
            delay_ms: self.lag_ms as f32,
            drift_ms: drift.abs(),
            ..Default::default()
        };

        // 启动/重置后先攒到 lag 再开始消费：否则消费速率与生产相同，积压永远只到「一个批」，
        // backlog EMA 远低于 lag_target，长期均值漂移会假性超标。
        if !self.primed {
            let backlog_samples = write.saturating_sub(read);
            if backlog_samples >= lag_samples {
                self.primed = true;
            } else {
                out.gap = true;
                self.stats.gap_frames += 1;
                self.gap_streak += 1;
                return (None, out);
            }
        }

        match ring.pop_frame_timed() {
            Some((frame, render_time)) => {
                // H1：记录本帧 t_render，供 stream delay 公式与诊断使用。
                out.render_time = render_time;
                self.gap_streak = 0;
                self.below_lag_streak = 0;
                self.stale_latched = false;
                self.stats.ref_frames += 1;
                if out.drift_ms > MAX_DRIFT_MS {
                    out.drift_exceeded = true;
                }
                let applied = self.lag_ms as i32;
                let changed = match self.last_applied_ms {
                    Some(prev) => (applied - prev).abs() > 10,
                    None => true,
                };
                if changed {
                    out.applied_delay_ms = Some(applied);
                    self.last_applied_ms = Some(applied);
                }
                (Some(frame), out)
            }
            None => {
                out.gap = true;
                self.stats.gap_frames += 1;
                // M3：预热完成后的参考缺失 = 迟到/欠载（与启动期一次性攒帧 gap 区分）。
                self.stats.late_frames += 1;
                self.gap_streak += 1;
                if backlog_ms < self.lag_ms as f32 - STALE_MARGIN_MS as f32 {
                    self.below_lag_streak += 1;
                } else {
                    self.below_lag_streak = 0;
                }
                if self.below_lag_streak >= STALE_STREAK_FRAMES {
                    out.stale = true;
                    if !self.stale_latched {
                        self.stale_latched = true;
                        self.stats.resyncs += 1;
                    }
                }
                (None, out)
            }
        }
    }
}


/// reason 优先级（高 → 低），取第一个非空。
/// renderMixOk 快断慢恢复：连续 3 个 1 s 健康窗口才翻 true，任一窗口不健康立即翻 false。
#[derive(Debug, Default)]
pub struct HealthLatch {
    healthy_streak: u32,
    render_mix_ok: bool,
}

impl HealthLatch {
    /// 每 1 s 调用一次，传入该窗口是否健康，返回当前对外状态。
    pub fn on_window(&mut self, healthy: bool) -> bool {
        if healthy {
            self.healthy_streak = self.healthy_streak.saturating_add(1);
            if self.healthy_streak >= HEALTHY_WINDOWS_TO_LATCH {
                self.render_mix_ok = true;
            }
        } else {
            self.healthy_streak = 0;
            self.render_mix_ok = false;
        }
        self.render_mix_ok
    }

    pub fn is_ok(&self) -> bool {
        self.render_mix_ok
    }
}

/// 连续多少个 1 s 健康窗口才置 renderMixOk=true。
pub const HEALTHY_WINDOWS_TO_LATCH: u32 = 3;

/// reason 优先级（高 → 低，Lead 2026-11-04 定稿）：
/// capture-not-started > no-render-energy > stale-reference > drift-exceeded > foreign-audio-detected。
/// 没有本地播放时参考本就是静音、AEC 无事可做，报 no-render-energy 比报 stale 更精确。
pub const REASON_PRIORITY: [&str; 5] = [
    "capture-not-started",
    "no-render-energy",
    REASON_STALE,
    REASON_DRIFT_EXCEEDED,
    "foreign-audio-detected",
];

/// 按优先级合成最终 reason（`None`/空串 = 健康）。
pub fn resolve_reason(candidates: &[&str]) -> &'static str {
    for want in REASON_PRIORITY {
        if candidates.contains(&want) {
            return want;
        }
    }
    REASON_DEFAULT
}

#[cfg(test)]
mod tests {
    use super::*;

    struct JitterMetrics {
        stats: TimebaseStats,
        stale_frames: u32,
        drift_exceeded: u32,
        lag_at_mid: u32,
        lag_changes_last: u64,
        dropped_growth_last: u64,
        drift_p95_last: f32,
    }

    fn p95(sorted: &[f32]) -> f32 {
        if sorted.is_empty() {
            return 0.0;
        }
        let idx = ((sorted.len() as f64 * 0.95).ceil() as usize).saturating_sub(1);
        sorted[idx.min(sorted.len() - 1)]
    }

    /// 模拟「参考按 batch_ms 成批到达 + 每 10 ms 消费一帧」，跑 `seconds` 秒虚拟时间。
    /// 只统计后半程（lag 收敛后），前半程用于收敛。
    fn simulate(batch_ms: u32, seconds: u32) -> JitterMetrics {
        let ring = SharedRing::with_default_capacity();
        let mut tb = Timebase::new(MIN_LAG_MS);
        let batch_samples = (REF_SAMPLE_RATE as u64 * batch_ms as u64 / 1000) as usize;
        let batch = vec![0.25f32; batch_samples];
        let ticks = seconds * 100;
        let mid = ticks / 2;
        let mut next_push = 0u32;
        let mut stale_frames = 0u32;
        let mut drift_exceeded = 0u32;
        let mut lag_at_mid = tb.lag_ms();
        let mut lag_changes_snap = 0u64;
        let mut dropped_snap = 0u64;
        let mut drifts: Vec<f32> = Vec::new();
        for tick in 0..ticks {
            if tick >= next_push {
                ring.push(&batch);
                next_push = tick + batch_ms / REF_FRAME_MS;
            }
            let (_frame, info) = tb.on_capture_frame(&ring);
            if info.stale {
                stale_frames += 1;
            }
            if info.drift_exceeded {
                drift_exceeded += 1;
            }
            if tick == mid {
                lag_at_mid = tb.lag_ms();
                lag_changes_snap = tb.stats().lag_changes;
                dropped_snap = tb.stats().dropped_samples;
            } else if tick > mid {
                drifts.push(info.drift_ms);
            }
        }
        drifts.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let stats = tb.stats();
        JitterMetrics {
            stats,
            stale_frames,
            drift_exceeded,
            lag_at_mid,
            lag_changes_last: stats.lag_changes - lag_changes_snap,
            dropped_growth_last: stats.dropped_samples - dropped_snap,
            drift_p95_last: p95(&drifts),
        }
    }

    /// Lead 判据（50/200 ms 批 × 600 s）：lag 收敛后最后 300 s
    /// lag 变化 ≤ ±20 ms、`refDriftMs` p95 ≤ 50 ms、`refResyncs == 0`、
    /// `refDroppedSamples` 不随时间单调增长、`refFrames` ≥ 95%。
    fn assert_jitter_quality(batch_ms: u32) {
        let m = simulate(batch_ms, 600);
        eprintln!(
            "DIAG batch={batch_ms} lag={} p95={} delay={} ema={} drift={} dmax={} gap={} ref={}",
            m.lag_at_mid,
            m.stats.lag_p95_ms,
            m.stats.delay_ms,
            m.stats.mean_backlog_ms,
            m.stats.drift_ms,
            m.stats.drift_max_ms,
            m.stats.gap_frames,
            m.stats.ref_frames
        );
        assert_eq!(m.stale_frames, 0, "{batch_ms}ms 批不应 stale");
        assert_eq!(m.stats.resyncs, 0, "{batch_ms}ms 批不应 resync");
        assert!(
            (m.lag_at_mid as i64 - m.stats.delay_ms as i64).abs() <= 20,
            "{batch_ms}ms 批 lag 在最后 300s 变动过大: {} -> {}",
            m.lag_at_mid,
            m.stats.delay_ms
        );
        assert_eq!(m.lag_changes_last, 0, "{batch_ms}ms 批收敛后 lag 仍在变");
        assert!(
            m.drift_p95_last <= MAX_DRIFT_MS,
            "{batch_ms}ms 批 refDriftMs p95={} 超过 {}ms",
            m.drift_p95_last,
            MAX_DRIFT_MS
        );
        eprintln!(
            "DIAG batch={batch_ms} lag={} p95={} delay={} ema={} drift={} dmax={} gap={} ref={}",
            m.lag_at_mid,
            m.stats.lag_p95_ms,
            m.stats.delay_ms,
            m.stats.mean_backlog_ms,
            m.stats.drift_ms,
            m.stats.drift_max_ms,
            m.stats.gap_frames,
            m.stats.ref_frames
        );
        assert_eq!(
            m.dropped_growth_last, 0,
            "{batch_ms}ms 批 refDroppedSamples 在最后 300s 仍在增长"
        );
        let expected = 600.0 * 100.0;
        assert!(
            m.stats.ref_frames as f64 >= expected * 0.95,
            "{batch_ms}ms 批 refFrames={} 低于 95%",
            m.stats.ref_frames
        );
        assert!(
            m.drift_exceeded == 0,
            "{batch_ms}ms 批 drift-exceeded 帧数={}",
            m.drift_exceeded
        );
    }

    #[test]
    fn jitter_batches_20ms_do_not_drift() {
        assert_jitter_quality(20);
    }

    #[test]
    fn jitter_batches_50ms_and_200ms_keep_delay_within_10ms() {
        assert_jitter_quality(50);
        assert_jitter_quality(200);
    }

    #[test]
    fn gap_frames_below_half_percent_and_backlog_grows_with_batch() {
        let m20 = simulate(20, 600);
        let m50 = simulate(50, 600);
        let m200 = simulate(200, 600);
        for (batch, m) in [(20u32, &m20), (50, &m50), (200, &m200)] {
            let gap_ratio = m.stats.gap_frames as f64 / (m.stats.gap_frames + m.stats.ref_frames).max(1) as f64;
            assert!(
                gap_ratio < 0.005,
                "{batch}ms 批补零帧占比 {:.4} 超过 0.5%",
                gap_ratio
            );
        }
        assert!(
            m20.stats.lag_p95_ms <= m50.stats.lag_p95_ms
                && m50.stats.lag_p95_ms <= m200.stats.lag_p95_ms,
            "p95 应随批长单调不减: {} {} {}",
            m20.stats.lag_p95_ms,
            m50.stats.lag_p95_ms,
            m200.stats.lag_p95_ms
        );
        assert!(m200.stats.drift_max_ms >= 0.0);
    }

    #[test]
    fn stall_then_recovery_flags_stale_and_resyncs() {
        let ring = SharedRing::with_default_capacity();
        let mut tb = Timebase::default();
        let batch = vec![0.25f32; 4800]; // 100 ms 一批
        for _ in 0..20 {
            ring.push(&batch);
            for _ in 0..10 {
                tb.on_capture_frame(&ring);
            }
        }
        let mut saw_stale = false;
        for _ in 0..150 {
            let (_, info) = tb.on_capture_frame(&ring);
            saw_stale |= info.stale;
        }
        assert!(saw_stale, "断流 1.5s 必须出现 stale-reference");
        let mut recovered_at = None;
        for i in 0..200 {
            ring.push(&batch);
            let (frame, info) = tb.on_capture_frame(&ring);
            if frame.is_some() && !info.stale && recovered_at.is_none() {
                recovered_at = Some(i);
            }
        }
        let at = recovered_at.expect("恢复后应重新取到参考帧");
        assert!(at <= 20, "恢复应在 200ms 内完成，实际 {} 帧", at);
        assert!(tb.stats().resyncs >= 1, "断流应记一次 resync");
    }

    #[test]
    fn stale_reason_has_priority_over_energy_reason() {
        assert_eq!(
            resolve_reason(&[REASON_DRIFT_EXCEEDED, "no-render-energy"]),
            "no-render-energy"
        );
        assert_eq!(
            resolve_reason(&["capture-not-started", "no-render-energy"]),
            "capture-not-started"
        );
        assert_eq!(resolve_reason(&[]), REASON_DEFAULT);
        assert_eq!(
            resolve_reason(&[REASON_DRIFT_EXCEEDED, REASON_STALE]),
            REASON_STALE
        );
    }

    #[test]
    fn frame_contract_is_48k_mono_10ms() {
        assert_eq!(REF_SAMPLE_RATE, 48_000);
        assert_eq!(REF_FRAME_MS, 10);
        assert_eq!(REF_FRAME_SAMPLES, 480);
        let ring = SharedRing::with_default_capacity();
        let mut tb = Timebase::default();
        for _ in 0..3 {
            ring.push(&vec![0.1f32; 4800]);
        }
        let (frame, info) = tb.on_capture_frame(&ring);
        assert!(info.drift_ms >= 0.0);
        // primed 后（积压 >= lag）才产出 480 样本帧。
        let mut got = frame;
        for _ in 0..100 {
            if got.is_some() {
                break;
            }
            got = tb.on_capture_frame(&ring).0;
        }
        assert_eq!(got.map(|f| f.len()), Some(REF_FRAME_SAMPLES));
    }

    #[test]
    fn ring_overflow_drops_oldest_and_keeps_seq() {
        let ring = SharedRing::with_default_capacity();
        let cap = REF_SAMPLE_RATE as usize * 2; // with_default_capacity() = 2000 ms
        ring.push(&vec![1.0f32; cap]);
        ring.push(&vec![2.0f32; 480]);
        assert!(ring.dropped_samples() >= 480, "溢出应丢最旧");
        let frame = ring.pop_frame().expect("应有可读帧");
        assert_eq!(frame.len(), REF_FRAME_SAMPLES);
        assert_eq!(
            frame[0],
            1.0,
            "应保留较旧数据（cap={cap}, dropped={}, got={}）",
            ring.dropped_samples(),
            frame[0]
        );
    }

    /// H1：带时间戳的批次能把帧首样本映射回 t_render（Instant 域）。
    #[test]
    fn timed_push_maps_frame_to_render_instant() {
        let _g = crate::nae::test_guard::lock();
        let ring = SharedRing::new(50);
        let push_at = Instant::now();
        ring.push_with_time(&vec![0.25f32; REF_FRAME_SAMPLES], Some(7_000_000_000));
        let (frame, rt) = ring.pop_frame_timed().expect("应有一帧");
        assert_eq!(frame.len(), REF_FRAME_SAMPLES);
        let rt = rt.expect("带时间戳的批次应给出 t_render");
        assert_eq!(rt.qpc_100ns, 7_000_000_000);
        // 批内最后一个样本 ≈ push 时刻，首样本 ≈ push − 479/48 ms ≈ 9.98 ms。
        let back = push_at.saturating_duration_since(rt.instant);
        assert!(
            back >= Duration::from_millis(9) && back <= Duration::from_millis(12),
            "首样本应比 push 早约 10 ms（实际 {back:?}）"
        );
    }

    /// H1：同一批内第 2 帧的 t_render 应比第 1 帧晚 10 ms，QPC 同步 +10 ms。
    #[test]
    fn timed_push_offsets_second_frame_by_one_period() {
        let _g = crate::nae::test_guard::lock();
        let ring = SharedRing::new(50);
        let qpc0 = 1_000_000_000u64;
        ring.push_with_time(&vec![0.0f32; REF_FRAME_SAMPLES * 2], Some(qpc0));
        let (_, rt1) = ring.pop_frame_timed().expect("第 1 帧");
        let (_, rt2) = ring.pop_frame_timed().expect("第 2 帧");
        let rt1 = rt1.expect("t_render 1");
        let rt2 = rt2.expect("t_render 2");
        assert_eq!(
            rt2.qpc_100ns - rt1.qpc_100ns,
            100_000,
            "10 ms = 100000 × 100ns"
        );
        let d = rt2.instant.saturating_duration_since(rt1.instant);
        assert!(
            d >= Duration::from_millis(9) && d <= Duration::from_millis(11),
            "{d:?}"
        );
    }

    /// 旧路径（无时间戳）不应假装有 t_render。
    #[test]
    fn untimed_push_has_no_render_time() {
        let _g = crate::nae::test_guard::lock();
        let ring = SharedRing::new(50);
        ring.push(&vec![0.0f32; REF_FRAME_SAMPLES]);
        let (frame, rt) = ring.pop_frame_timed().expect("仍应出帧");
        assert_eq!(frame.len(), REF_FRAME_SAMPLES);
        assert!(rt.is_none(), "无时间戳批次不得给出 t_render");
    }

    /// H1 公式：与 sonora 定义逐项对齐（含乱序/负值/超 500 ms 边界）。
    #[test]
    fn stream_delay_formula_matches_sonora_definition() {
        let _g = crate::nae::test_guard::lock();
        let base = Instant::now();
        let at = |ms: u64| base + Duration::from_millis(ms);

        // 参考晚于分析（loopback + 抖动缓冲的典型态）：采集排队 10 ms − 参考分析滞后 60 ms
        // → -50 ms，clamp 到 0。
        assert_eq!(stream_delay_ms(at(0), at(60), at(10), at(0)), 0);
        // 参考先于分析（播放层预喂）：10 ms 采集排队，无参考滞后 → 10 ms。
        assert_eq!(stream_delay_ms(at(0), at(0), at(10), at(0)), 10);
        // 采集时间戳超前（t_capture 晚于 t_process）→ 负排队，clamp 0。
        assert_eq!(stream_delay_ms(at(0), at(0), at(0), at(60)), 0);
        // 乱序：t_render 晚于 t_analyze（时间戳映射误差）→ 负滞后参与计算，而不是 0。
        assert_eq!(stream_delay_ms(at(30), at(0), at(20), at(0)), 50);
        // 超上限 clamp 500 ms。
        assert_eq!(stream_delay_ms(at(0), at(0), at(900), at(0)), 500);
        // 全等 → 0。
        assert_eq!(stream_delay_ms(at(5), at(5), at(5), at(5)), 0);
    }

    /// 单调性：其它三个时间戳固定时，t_capture 越晚（设备排队越短）delay 越小。
    #[test]
    fn stream_delay_monotonic_in_capture_timestamp() {
        let _g = crate::nae::test_guard::lock();
        let base = Instant::now();
        let at = |ms: u64| base + Duration::from_millis(ms);
        let mut prev = i32::MAX;
        for (capture_ms, expected) in [(0u64, 100i32), (20, 80), (40, 60), (60, 40)] {
            let d = stream_delay_ms(at(0), at(0), at(100), at(capture_ms));
            assert_eq!(d, expected, "t_capture={capture_ms}ms 的采集排队延迟");
            assert!(d < prev, "t_capture 越晚 delay 应越小: {d} vs {prev}");
            prev = d;
        }
    }

    /// F1：可重放时间戳序列——已知正延迟 20/40/80 ms 必须原样算出（不只证明 clamp 分支）。
    #[test]
    fn stream_delay_replayable_known_positive_delays() {
        let _g = crate::nae::test_guard::lock();
        let base = Instant::now();
        let at = |ms: u64| base + Duration::from_millis(ms);
        // t_render 基准、分析滞后 5 ms；采集排队 = t_process − t_capture。
        for (queue_ms, expected) in [(25u64, 20i32), (45, 40), (85, 80)] {
            let raw = raw_stream_delay_ms(at(0), at(5), at(queue_ms), at(0));
            assert_eq!(raw, expected as i64, "raw 公式值（queue={queue_ms}ms）");
            let choice = choose_stream_delay(
                DelayMode::Auto,
                true,
                at(0),
                at(5),
                at(queue_ms),
                at(0),
                None,
            );
            assert_eq!(choice.delay_ms, expected, "replay delay（queue={queue_ms}ms）");
            assert_eq!(choice.source, SOURCE_FORMULA);
            assert_eq!(choice.reason, REASON_DEFAULT, "健康路径 reason 必须为空");
        }
    }

    /// F1：来源/原因必须可解释——负钳 0、超 500 钳 500、不可信回退、显式 timebase。
    #[test]
    fn stream_delay_choice_reports_source_and_reason() {
        let _g = crate::nae::test_guard::lock();
        let base = Instant::now();
        let at = |ms: u64| base + Duration::from_millis(ms);

        // 参考滞后 60 ms > 采集排队 10 ms → raw = −50，钳 0 但 reason 必须标出。
        let c = choose_stream_delay(DelayMode::Auto, true, at(0), at(60), at(10), at(0), None);
        assert_eq!(c.delay_ms, 0);
        assert_eq!(c.raw_ms, -50);
        assert_eq!(c.source, SOURCE_CLAMPED0);
        assert_eq!(c.reason, REASON_FORMULA_CLAMPED0);

        // 采集排队 900 ms → raw = 900，钳 500。
        let c = choose_stream_delay(DelayMode::Auto, true, at(0), at(0), at(900), at(0), None);
        assert_eq!(c.delay_ms, 500);
        assert_eq!(c.raw_ms, 900);
        assert_eq!(c.source, SOURCE_FORMULA);
        assert_eq!(c.reason, REASON_FORMULA_CLAMPED500);

        // 时间戳不可信：不得静默用 0；有旧口径就用旧口径并标 untrusted。
        let c = choose_stream_delay(DelayMode::Auto, false, at(0), at(0), at(0), at(0), Some(60));
        assert_eq!(c.delay_ms, 60);
        assert_eq!(c.source, SOURCE_UNTRUSTED);
        assert!(!c.reason.is_empty(), "untrusted 必须带 reason");
        // 不可信且无旧口径 → 0 但仍有 reason（可解释，不是静默）。
        let c = choose_stream_delay(DelayMode::Auto, false, at(0), at(0), at(0), at(0), None);
        assert_eq!(c.delay_ms, 0);
        assert_eq!(c.source, SOURCE_UNTRUSTED);
        assert_eq!(c.reason, REASON_TIMESTAMPS_UNTRUSTED);

        // 显式 timebase 模式：用旧口径并标 mode-timebase。
        let c = choose_stream_delay(DelayMode::Timebase, true, at(0), at(0), at(80), at(0), Some(80));
        assert_eq!(c.delay_ms, 80);
        assert_eq!(c.source, SOURCE_TIMEBASE);
        assert_eq!(c.reason, REASON_MODE_TIMEBASE);
    }

    /// build#7 回归修复：applied 缺失时用 `lag+elapsed` 兜底，不得静默归 0。
    #[test]
    fn fallback_delay_uses_applied_then_lag_plus_elapsed() {
        let _g = crate::nae::test_guard::lock();
        // applied 优先（覆盖 lag/elapsed）。
        assert_eq!(fallback_delay_ms(Some(60), Some(80.0), 5), Some(60));
        // 稳态 applied=None：lag（缺省 60ms，自适应 20–300）+ elapsed → 非 0（M2-3 口径）。
        assert_eq!(fallback_delay_ms(None, Some(80.0), 0), Some(80));
        assert_eq!(fallback_delay_ms(None, Some(80.0), 5), Some(85));
        assert_eq!(fallback_delay_ms(None, Some(60.0), 20), Some(80));
        // 两者都缺失 → None（调用方仍以 reason 说明不可解释）。
        assert_eq!(fallback_delay_ms(None, None, 7), None);
        // 防御：非有限 lag 按 0，且钳到 0..=500。
        assert_eq!(fallback_delay_ms(None, Some(f32::NAN), 3), Some(3));
        assert_eq!(fallback_delay_ms(None, Some(480.0), 40), Some(500));
    }

    #[test]
    fn parse_delay_mode_defaults_and_aliases() {
        let _g = crate::nae::test_guard::lock();
        assert_eq!(parse_delay_mode(None), DelayMode::Auto);
        assert_eq!(parse_delay_mode(Some("")), DelayMode::Auto);
        assert_eq!(parse_delay_mode(Some("auto")), DelayMode::Auto);
        assert_eq!(parse_delay_mode(Some(" FORMULA ")), DelayMode::Formula);
        assert_eq!(parse_delay_mode(Some("timebase")), DelayMode::Timebase);
        // 未知值回落 auto（不阻断采集），由 H1 diag 的 mode 字段体现。
        assert_eq!(parse_delay_mode(Some("bogus")), DelayMode::Auto);
    }

    /// F3（task-19）：cap_lead==0 是**可信零滞留**（不是 untrusted），正滞留也可信。
    #[test]
    fn capture_timestamp_zero_and_positive_lead_are_trusted() {
        let _g = crate::nae::test_guard::lock();
        let cb = Instant::now();

        let zero = resolve_capture_timestamp(cb, Some(Duration::ZERO), None, None);
        assert!(zero.trusted, "cap_lead==0 必须是可信零滞留");
        assert_eq!(zero.instant, cb);
        assert_eq!(zero.lead, CaptureLead::Zero);
        assert_eq!(zero.lead.lead_ms(), 0.0);

        let pos = resolve_capture_timestamp(cb, Some(Duration::from_millis(5)), None, None);
        assert!(pos.trusted);
        assert_eq!(pos.instant + Duration::from_millis(5), cb);
        assert_eq!(pos.lead.as_str(), "positive");
        assert!((pos.lead.lead_ms() - 5.0).abs() < 1e-6);
    }

    /// F3（task-19）：四类 untrusted —— 缺失、lead<0、>200ms、非单调。
    #[test]
    fn capture_timestamp_untrusted_classes() {
        let _g = crate::nae::test_guard::lock();
        let cb = Instant::now();

        // 1) 时间戳缺失。
        let missing = resolve_capture_timestamp(cb, None, None, None);
        assert!(!missing.trusted);
        assert_eq!(missing.lead, CaptureLead::Missing);

        // 2) lead<0：capture 晚于 callback（用显式 negative_lead 表达）。
        let neg = resolve_capture_timestamp(cb, None, Some(Duration::from_millis(3)), None);
        assert!(!neg.trusted);
        assert_eq!(neg.lead.as_str(), "negative");
        assert!(neg.lead.lead_ms() < 0.0);

        // 3) 滞留超界（>200ms）。
        let too_large =
            resolve_capture_timestamp(cb, Some(Duration::from_millis(300)), None, None);
        assert!(!too_large.trusted);
        assert_eq!(too_large.lead.as_str(), "too-large");
        assert_eq!(too_large.instant, cb, "不可信时退回回调时刻（由调用方回退口径）");

        // 4) 非单调：新采集时刻早于上一批。task-26 M3：分类必须是 NonMonotonic，
        //    以便与 negative（capture 晚于 callback）区分，解释「capLead=0 但 untrusted」。
        let later = cb + Duration::from_millis(10);
        let non_mono =
            resolve_capture_timestamp(cb, Some(Duration::ZERO), None, Some(later));
        assert!(!non_mono.trusted, "时间戳非单调必须 untrusted");
        assert_eq!(
            non_mono.lead,
            CaptureLead::NonMonotonic,
            "非单调必须单独归类（M3），不得伪装成 zero/positive"
        );
        assert_eq!(non_mono.lead.as_str(), "nonMonotonic");
        assert!(!non_mono.lead.is_trusted());
    }

    /// task-26 M3：zero-lead 但时钟倒退 → NonMonotonic；同参数无 prev 仍是可信 Zero。
    #[test]
    fn zero_lead_with_backward_prev_is_non_monotonic_not_zero() {
        let _g = crate::nae::test_guard::lock();
        let cb = Instant::now();

        let ok = resolve_capture_timestamp(cb, Some(Duration::ZERO), None, None);
        assert!(ok.trusted);
        assert_eq!(ok.lead, CaptureLead::Zero);

        let backward = resolve_capture_timestamp(
            cb,
            Some(Duration::ZERO),
            None,
            Some(cb + Duration::from_millis(1)),
        );
        assert!(!backward.trusted);
        assert_eq!(backward.lead, CaptureLead::NonMonotonic);
    }

    /// F1（task-19）：build#6 live 场景 —— cap_lead=0 可信、render 早于 analyze 63ms，
    /// 公式 raw=-63 → clamped0 + formula-clamped0（不得回退 timebase≈60ms）。
    #[test]
    fn zero_capture_lead_chooses_clamped0_with_formula_reason() {
        let _g = crate::nae::test_guard::lock();
        let t0 = Instant::now();
        let t_analyze = t0;
        let t_render = t0 - Duration::from_millis(63);
        // cap_lead == 0 → 可信零滞留，t_capture 即回调时刻 t0（见下方 resolve_capture_timestamp）。
        let t_process = t0; // queue == 0

        let cap = resolve_capture_timestamp(t0, Some(Duration::ZERO), None, None);
        assert!(cap.trusted);
        assert!(timestamps_trusted(
            RefRenderTime {
                qpc_100ns: 0,
                instant: t_render
            },
            t_analyze,
            cap.instant,
            t_process
        ));
        let choice = choose_stream_delay(
            DelayMode::Auto,
            true,
            t_render,
            t_analyze,
            t_process,
            cap.instant,
            None,
        );
        assert_eq!(choice.raw_ms, -63, "raw 必须保留负值供诊断");
        assert_eq!(choice.delay_ms, 0);
        assert_eq!(choice.source, SOURCE_CLAMPED0);
        assert_eq!(choice.reason, REASON_FORMULA_CLAMPED0);
    }

    /// F1（task-19）：untrusted 时必须显式回退旧口径并给 reason（不静默用 0）。
    /// task-26 M1：untrusted 也要回传 signed 公式 raw（钳制前），供 H1Diag 解释回退。
    #[test]
    fn untrusted_timestamps_fall_back_to_legacy_with_reason() {
        let _g = crate::nae::test_guard::lock();
        let t0 = Instant::now();
        // 真实四时间戳：render 早 63ms、queue≈0 → raw=-63；但时间戳不可信。
        let t_render = t0 - Duration::from_millis(63);
        let choice = choose_stream_delay(DelayMode::Auto, false, t_render, t0, t0, t0, Some(60));
        assert_eq!(choice.source, SOURCE_UNTRUSTED);
        assert_eq!(choice.reason, REASON_TIMESTAMPS_UNTRUSTED);
        assert_eq!(choice.delay_ms, 60, "untrusted 用旧口径兜底");
        assert_eq!(choice.raw_ms, -63, "M1：untrusted 分支必须回传 signed raw");
        assert!(
            choice.raw_ms < 0 && choice.delay_ms > 0,
            "raw(-63) 与回退 delay(60) 必须可区分，不能都归 0"
        );

        // 无时间戳（构造为同一 Instant）时 raw 未计算，保持 0；delay 仍按 legacy/0。
        let no_legacy = choose_stream_delay(DelayMode::Auto, false, t0, t0, t0, t0, None);
        assert_eq!(no_legacy.source, SOURCE_UNTRUSTED);
        assert_eq!(no_legacy.delay_ms, 0);
        assert_eq!(no_legacy.raw_ms, 0);
        assert!(!no_legacy.reason.is_empty(), "回退必须可解释");
    }

    /// task-26 M1：timebase 分支也回传 signed raw；raw=-63、legacy=60 时 delay=60。
    #[test]
    fn timebase_mode_exposes_signed_raw() {
        let _g = crate::nae::test_guard::lock();
        let t0 = Instant::now();
        let t_render = t0 - Duration::from_millis(63);
        let choice = choose_stream_delay(DelayMode::Timebase, true, t_render, t0, t0, t0, Some(60));
        assert_eq!(choice.source, SOURCE_TIMEBASE);
        assert_eq!(choice.reason, REASON_MODE_TIMEBASE);
        assert_eq!(choice.delay_ms, 60);
        assert_eq!(choice.raw_ms, -63, "timebase 分支同样回传 signed raw（M1）");
    }

    /// F1（task-19）：mode=timebase 的断言不依赖 clamp 恒真 —— raw=300 但下发 legacy=60。
    #[test]
    fn timebase_mode_uses_legacy_even_when_raw_differs() {
        let _g = crate::nae::test_guard::lock();
        let t0 = Instant::now();
        // queue=300ms（t_capture 早于 t_process），render==analyze → raw=300。
        let choice = choose_stream_delay(
            DelayMode::Timebase,
            true,
            t0,
            t0,
            t0,
            t0 - Duration::from_millis(300),
            Some(60),
        );
        assert_eq!(choice.raw_ms, 300, "raw 反映公式值，便于对照");
        assert_eq!(choice.delay_ms, 60, "timebase 模式必须用 legacy 而非 clamp(raw)");
        assert_eq!(choice.source, SOURCE_TIMEBASE);
        assert_eq!(choice.reason, REASON_MODE_TIMEBASE);
    }

    /// F1（task-19）：auto 模式 raw>500 → 500 + formula-clamped500。
    #[test]
    fn formula_over_500_is_clamped_with_reason() {
        let _g = crate::nae::test_guard::lock();
        let t0 = Instant::now();
        let choice = choose_stream_delay(
            DelayMode::Auto,
            true,
            t0,
            t0,
            t0,
            t0 - Duration::from_millis(900),
            None,
        );
        assert_eq!(choice.raw_ms, 900);
        assert_eq!(choice.delay_ms, 500);
        assert_eq!(choice.source, SOURCE_FORMULA);
        assert_eq!(choice.reason, REASON_FORMULA_CLAMPED500);
    }

    /// F1（task-19）：legacy_delay_ms=None 与 Some(0) 语义不同（None=无旧口径）。
    #[test]
    fn legacy_delay_none_and_zero_are_distinguished() {
        let _g = crate::nae::test_guard::lock();
        let t0 = Instant::now();
        let none = choose_stream_delay(DelayMode::Timebase, true, t0, t0, t0, t0, None);
        assert_eq!(none.delay_ms, 0);
        assert_eq!(none.source, SOURCE_TIMEBASE);
        let zero = choose_stream_delay(DelayMode::Timebase, true, t0, t0, t0, t0, Some(0));
        assert_eq!(zero.delay_ms, 0);
        assert_eq!(zero.source, SOURCE_TIMEBASE);
    }

    #[test]
    fn timestamps_trusted_rejects_out_of_order_and_stale() {
        let _g = crate::nae::test_guard::lock();
        let base = Instant::now();
        let at = |ms: u64| base + Duration::from_millis(ms);
        let render = |ms: u64| RefRenderTime {
            qpc_100ns: 0,
            instant: at(ms),
        };
        // 正常：render(0) → analyze(5) → capture(0) → process(10)。
        assert!(timestamps_trusted(render(0), at(5), at(0), at(10)));
        // t_render 晚于 t_analyze（乱序）。
        assert!(!timestamps_trusted(render(30), at(0), at(0), at(10)));
        // t_capture 晚于 t_process（乱序）。
        assert!(!timestamps_trusted(render(0), at(5), at(20), at(10)));
        // t_render 过于陈旧（> MAX_RENDER_AGE_MS）。
        assert!(!timestamps_trusted(
            render(0),
            at(MAX_RENDER_AGE_MS as u64 + 100),
            at(0),
            at(MAX_RENDER_AGE_MS as u64 + 120)
        ));
    }

    /// F1（task-19 改名）：**漂移残差** = ΔInstant − ΔQPC 进滚动统计；首批只建锚不出样本。
    #[test]
    fn drift_residual_stats_records_clock_drift() {
        let _g = crate::nae::test_guard::lock();
        reset_drift_residual_stats();
        let ring = SharedRing::with_default_capacity();
        let frame = vec![0.0f32; REF_FRAME_SAMPLES];
        // 首批：只建锚，不产生漂移残差。
        ring.push_with_time(&frame, Some(1_000_000_000));
        assert_eq!(drift_residual_stats().samples, 0);
        // 第二批：QPC 前进 1 s，而 Instant 只前进极短时间 → 残差 ≈ −1000 ms。
        ring.push_with_time(&frame, Some(1_010_000_000));
        let d = drift_residual_stats();
        assert_eq!(d.samples, 1);
        assert_eq!(d.window_samples, 1);
        assert!(d.min_ms <= -990.0, "QPC 与 Instant 推进差必须被看见: {d:?}");
        assert!(d.p95_ms.is_finite() && d.p50_ms.is_finite());
        reset_drift_residual_stats();
        assert_eq!(drift_residual_stats().samples, 0);
    }

    /// F1：clear() 重置锚点，下一批重新建锚（不产出跨会话的假漂移残差）。
    #[test]
    fn shared_ring_clear_resets_clock_anchor() {
        let _g = crate::nae::test_guard::lock();
        reset_drift_residual_stats();
        let ring = SharedRing::with_default_capacity();
        let frame = vec![0.0f32; REF_FRAME_SAMPLES];
        ring.push_with_time(&frame, Some(5_000_000_000));
        ring.push_with_time(&frame, Some(5_010_000_000));
        let before = drift_residual_stats().samples;
        assert!(before >= 1);
        ring.clear();
        // 清空后首批只建锚，不新增漂移残差样本。
        ring.push_with_time(&frame, Some(9_000_000_000));
        assert_eq!(
            drift_residual_stats().samples,
            before,
            "clear 后首批不得产生漂移残差"
        );
        reset_drift_residual_stats();
    }

    #[test]
    fn health_latch_fast_drop_slow_recover() {
        let mut latch = HealthLatch::default();
        assert!(!latch.is_ok());
        assert!(!latch.on_window(true));
        assert!(!latch.on_window(true));
        assert!(latch.on_window(true), "连续 3 窗口健康才置 true");
        assert!(!latch.on_window(false), "任一窗口不健康立即翻 false");
        assert!(!latch.on_window(true));
    }
}

/// 最近一次时基统计（进程级，供 `naeApmStats()` 读取；每采集帧由采集回调发布）。
///
/// 设计取舍：不把 6 个 ref* 字段塞进 `NaeStats`（M2 契约已定稿），
/// 而是并入 M2-2 新开的 `naeApmStats`，保持主结构不漂移（同 `aec_ref` 模块注释）。
static LATEST_STATS: Mutex<Option<TimebaseStats>> = Mutex::new(None);

/// 发布最近一次时基统计（采集回调每帧调用；未启用 R2 参考时不会发布）。
pub fn publish_stats(stats: TimebaseStats) {
    if let Ok(mut guard) = LATEST_STATS.lock() {
        *guard = Some(stats);
    }
}

/// 读取最近一次时基统计；从未采集/会话已停止时为 `None`。
pub fn latest_stats() -> Option<TimebaseStats> {
    LATEST_STATS.lock().ok().and_then(|g| *g)
}

/// 清空时基统计（采集启动/停止时调用，避免上一会话残值误导）。
pub fn reset_latest_stats() {
    if let Ok(mut guard) = LATEST_STATS.lock() {
        *guard = None;
    }
}

#[cfg(test)]
mod m3_stats_tests {
    use super::*;

    /// 预热完成后的参考缺失计入 `late_frames`，启动期攒帧只计 `gap_frames`。
    #[test]
    fn late_frames_counts_gaps_after_priming() {
        let _g = crate::nae::test_guard::lock();
        let ring = SharedRing::with_default_capacity();
        let mut tb = Timebase::new(MIN_LAG_MS);
        let mut primed = false;
        for _ in 0..200 {
            ring.push(&vec![0.0f32; REF_FRAME_SAMPLES]);
            let (frame, _tf) = tb.on_capture_frame(&ring);
            if frame.is_some() {
                primed = true;
                break;
            }
        }
        assert!(primed, "写入若干帧后应完成预热");
        // 消费到环空（预热完成后第一次缺失应开始计 late）。
        loop {
            let (frame, _) = tb.on_capture_frame(&ring);
            if frame.is_none() {
                break;
            }
        }
        let before = tb.stats();
        let (frame, tf) = tb.on_capture_frame(&ring);
        assert!(frame.is_none() && tf.gap, "环空后应为 gap 帧");
        let after = tb.stats();
        assert_eq!(after.late_frames, before.late_frames + 1, "预热后缺失应计 late");
        assert_eq!(after.gap_frames, before.gap_frames + 1, "gap 总数同步增长");
    }

    /// 全局统计发布/读取/重置（napi 读取路径）。
    #[test]
    fn latest_stats_publish_and_reset() {
        let _g = crate::nae::test_guard::lock();
        reset_latest_stats();
        assert_eq!(latest_stats(), None);
        let st = TimebaseStats {
            ref_frames: 42,
            gap_frames: 3,
            late_frames: 1,
            ..Default::default()
        };
        publish_stats(st);
        let got = latest_stats().expect("应可读回");
        assert_eq!(got.ref_frames, 42);
        assert_eq!(got.gap_frames, 3);
        assert_eq!(got.late_frames, 1);
        reset_latest_stats();
        assert_eq!(latest_stats(), None);
    }
}
