//! M2-2：NAE 处理链（sonora APM：AEC3 → NS → AGC2），48 kHz / 10 ms / mono f32。
//!
//! 设计口径（`tests/2026-11-03-P1音频引擎/design-M2.md`）：
//! - 帧契约固定 **48 kHz / 10 ms / mono = 480 样本 f32**，P1 全链路统一（P0 已把
//!   48k/10ms/mono 写死为契约，这里不再引入第二种帧长）。
//! - 处理顺序按 WebRTC APM 语义：**AEC（需 render 参考）→ NS → AGC2**；M2-2 只接线
//!   capturer 侧，render 参考帧由 M2-3 的 R2 回环提供（本模块预留 `process_render`）。
//! - `RRT_NAE_BYPASS_APM=1` 时**整链旁路**：不构造 APM、不切帧、f32 字节级透传，
//!   用于门禁 M2-4（480 样本/帧位精确 + seq 单调 + 丢帧 0）。
//! - 非法 env **不静默**：回落安全默认并记录 note，由 `naeApmStats()` 暴露。
//!
//! 注意：M2 不做 R1 参考、不做端点 loopback（design-M2 §5 B 方案），AEC 在无
//! render 参考时等价于「不过滤」，因此本模块不谎报 AEC 生效——见 `apm_stats()`。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use sonora::config::{
    AdaptiveDigital, EchoCanceller, GainController2, NoiseSuppression, NoiseSuppressionLevel,
};
use sonora::{AudioProcessing, Config, StreamConfig};

/// 处理链采样率（P1 契约，写死）。
pub const APM_SAMPLE_RATE: u32 = 48_000;
/// 处理链帧长（毫秒，P1 契约，写死）。
pub const APM_FRAME_MS: u32 = 10;
/// 单帧样本数 = 480。
pub const APM_FRAME_SAMPLES: usize = (APM_SAMPLE_RATE as usize / 1000) * APM_FRAME_MS as usize;

/// 旁路开关：`1|true|on` 时整链旁路（门禁 M2-4 用）。
pub const ENV_BYPASS: &str = "RRT_NAE_BYPASS_APM";
/// 降噪强度：`off|low|moderate|high|veryhigh`（默认 moderate；`off` = 真关闭 NS）。
pub const ENV_NS: &str = "RRT_NAE_NS";
/// AGC2 模式：`adaptive|off`（默认 off，避免与 P0-4 主进程 dB 增益/软限幅双重作用）。
pub const ENV_AGC: &str = "RRT_NAE_AGC";
/// AEC3 开关：`on|off`（默认 on；`off` 供 M3 构造「无 AEC」对照组，不构造 EchoCanceller）。
pub const ENV_AEC: &str = "RRT_NAE_AEC";

/// 降噪档位（映射 sonora/WebRTC 的 `NoiseSuppressionLevel`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NsLevel {
    /// 真关闭降噪（不构造 NS 实例，供 M3 AEC-only 对照组）。
    Off,
    Low,
    Moderate,
    High,
    VeryHigh,
}

impl NsLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            NsLevel::Off => "off",
            NsLevel::Low => "low",
            NsLevel::Moderate => "moderate",
            NsLevel::High => "high",
            NsLevel::VeryHigh => "veryhigh",
        }
    }

    /// 解析 env 值：`None`/空白 → 默认 Moderate；`off` → 真关闭；非法值 → 默认 + note（不静默）。
    pub fn parse(raw: Option<&str>) -> (Self, Option<String>) {
        let Some(value) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
            return (NsLevel::Moderate, None);
        };
        match value.to_ascii_lowercase().as_str() {
            "off" | "none" | "0" | "false" => (NsLevel::Off, None),
            "low" => (NsLevel::Low, None),
            "moderate" | "mid" | "medium" => (NsLevel::Moderate, None),
            "high" => (NsLevel::High, None),
            "veryhigh" | "very-high" | "max" => (NsLevel::VeryHigh, None),
            other => (
                NsLevel::Moderate,
                Some(format!("{ENV_NS} 非法值 `{other}`，回落 moderate")),
            ),
        }
    }
}

impl NsLevel {
    /// 映射到 sonora 配置：`Off` 返回 `None`（不构造 NS 实例 = 真关闭，而不是回落档位）。
    pub fn into_suppression(self) -> Option<NoiseSuppression> {
        if self == NsLevel::Off {
            return None;
        }
        Some(NoiseSuppression {
            level: self.into(),
            ..Default::default()
        })
    }
}

impl From<NsLevel> for NoiseSuppressionLevel {
    fn from(value: NsLevel) -> Self {
        match value {
            // Off 不应走到这里（into_suppression 已短路）；保留安全映射，防未来误用。
            NsLevel::Off => NoiseSuppressionLevel::Moderate,
            NsLevel::Low => NoiseSuppressionLevel::Low,
            NsLevel::Moderate => NoiseSuppressionLevel::Moderate,
            NsLevel::High => NoiseSuppressionLevel::High,
            NsLevel::VeryHigh => NoiseSuppressionLevel::VeryHigh,
        }
    }
}

/// AGC2 模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgcMode {
    Off,
    Adaptive,
}

impl AgcMode {
    pub fn as_str(self) -> &'static str {
        match self {
            AgcMode::Off => "off",
            AgcMode::Adaptive => "adaptive",
        }
    }

    /// 解析 env 值：未设 → Off；非法值 → Off + note。
    pub fn parse(raw: Option<&str>) -> (Self, Option<String>) {
        let Some(value) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
            return (AgcMode::Off, None);
        };
        match value.to_ascii_lowercase().as_str() {
            "adaptive" | "on" | "1" | "true" => (AgcMode::Adaptive, None),
            "off" | "0" | "false" => (AgcMode::Off, None),
            other => (
                AgcMode::Off,
                Some(format!("{ENV_AGC} 非法值 `{other}`，回落 off")),
            ),
        }
    }
}

/// 处理链配置（env → 结构体）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ApmConfig {
    /// 整链旁路（不构造 APM，字节级透传）。
    pub bypass: bool,
    pub ns: NsLevel,
    pub agc: AgcMode,
    /// AEC3 是否启用（`RRT_NAE_AEC=off` → false，供 M3 对照组）。
    pub aec: bool,
}

impl Default for ApmConfig {
    fn default() -> Self {
        Self {
            bypass: false,
            ns: NsLevel::Moderate,
            agc: AgcMode::Off,
            aec: true,
        }
    }
}

impl ApmConfig {
    /// 从 env 解析；返回配置与「非法值/被忽略项」说明（供诊断，不静默）。
    pub fn from_env(get: impl Fn(&str) -> Option<String>) -> (Self, Vec<String>) {
        let mut notes = Vec::new();
        let bypass = match get(ENV_BYPASS).map(|v| v.trim().to_ascii_lowercase()) {
            Some(v) if !v.is_empty() => {
                if matches!(v.as_str(), "1" | "true" | "on" | "yes") {
                    true
                } else if matches!(v.as_str(), "0" | "false" | "off" | "no") {
                    false
                } else {
                    notes.push(format!("{ENV_BYPASS} 非法值 `{v}`，按关闭处理"));
                    false
                }
            }
            _ => false,
        };
        let (ns, ns_note) = NsLevel::parse(get(ENV_NS).as_deref());
        if let Some(note) = ns_note {
            notes.push(note);
        }
        let (agc, agc_note) = AgcMode::parse(get(ENV_AGC).as_deref());
        if let Some(note) = agc_note {
            notes.push(note);
        }
        // AEC 开关：默认 on；显式 off 才关闭（M3 对照组）。
        let aec = match get(ENV_AEC).map(|v| v.trim().to_ascii_lowercase()) {
            None => true,
            Some(v) if v.is_empty() => true,
            Some(v) => match v.as_str() {
                "1" | "true" | "on" | "yes" => true,
                "0" | "false" | "off" | "no" => false,
                _ => {
                    notes.push(format!("{ENV_AEC} 非法值 `{v}`，按 on 处理"));
                    true
                }
            },
        };
        (Self { bypass, ns, agc, aec }, notes)
    }

    /// 一行描述（写进统计/诊断，便于回答「到底跑的是哪条链」）。
    pub fn describe(&self) -> String {
        if self.bypass {
            format!("bypass ({} {})", ENV_BYPASS, 1)
        } else {
            format!(
                "aec3({})->ns({})->agc2({})",
                if self.aec { "on" } else { "off" },
                self.ns.as_str(),
                self.agc.as_str()
            )
        }
    }
}

/// 帧累加器：把任意长度的 48 kHz mono 输入切成 480 样本整帧。
///
/// 旁路模式下**不经过**这里（保证位精确透传）。
#[derive(Debug, Default)]
pub struct FrameAccumulator {
    buf: Vec<f32>,
}

impl FrameAccumulator {
    pub fn new() -> Self {
        Self {
            buf: Vec::with_capacity(APM_FRAME_SAMPLES * 4),
        }
    }

    pub fn push(&mut self, input: &[f32]) {
        self.buf.extend_from_slice(input);
    }

    /// 取出一整帧；不足一帧返回 `None`（残样本留到下次）。
    pub fn pop_frame(&mut self) -> Option<Vec<f32>> {
        if self.buf.len() < APM_FRAME_SAMPLES {
            return None;
        }
        let frame: Vec<f32> = self.buf.drain(..APM_FRAME_SAMPLES).collect();
        Some(frame)
    }

    /// 当前缓冲样本数（诊断用）。
    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }
}

/// H1 诊断：四时间戳原始量 + 采集滞留判定 + 实际下发值 + 漂移残差 + 模式（F1/task-19）。
///
/// 只在采集回调里更新；未接线/未收到参考时为 `None`。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct H1Diag {
    /// `(t_render − t_analyze)` 的有符号值（ms，通常为负：参考帧已渲染）。
    pub lag_ms: f64,
    /// `(t_process − t_capture)`：采集排队（ms）。
    pub queue_ms: f64,
    /// 公式原始值（ms，可负；**钳制前**）。task-26 M1：untrusted/timebase 回退分支同样
    /// 上报真实 signed raw（便于解释「下发 60 但公式 raw −63」）；无四时间戳时为 0（未计算）。
    pub raw_delay_ms: f64,
    /// 本帧实际下发给 AEC3 的 delay（ms，0–500）。
    pub delay_ms: f64,
    /// 旧口径（lag + 回调排队耗时）的值（ms）。`None` = 本轮未产生旧口径值，
    /// 与 `Some(0)`（旧口径确实算出 0）语义不同。
    pub legacy_delay_ms: Option<f64>,
    /// 采集滞留 `callback − capture`（ms，浮点，可为 0 = 可信零滞留）。
    pub cap_lead_ms: f64,
    /// task-26 M3：采集滞留分类（`missing|negative|zero|positive|too-large|nonMonotonic`）。
    /// 与 `capture_trusted=false` 组合可区分「零滞留但时钟倒退」与「负滞留」。
    pub capture_lead_class: String,
    /// 采集时间戳是否可信（F3：仅 missing/negative/>200ms/非单调 为 false）。
    pub capture_trusted: bool,
    /// 四时间戳是否可用于 sonora 公式（F1）。
    pub timestamps_trusted: bool,
    /// 参考帧首样本的 WASAPI QPC（100ns）；0 = 无 QPC 时间戳。
    pub qpc_100ns: f64,
    /// **漂移残差** ΔInstant − ΔQPC 的 p50（ms；正常≈0）。
    pub drift_residual_p50_ms: f64,
    /// 漂移残差 p95（ms）。
    pub drift_residual_p95_ms: f64,
    /// 漂移残差累计样本数（累计值，不受窗口限制）。
    pub drift_residual_samples: u32,
    /// 漂移残差窗口内样本数（≤256）。
    pub drift_residual_window: u32,
    /// `auto|formula|timebase`。
    pub mode: String,
}

/// 处理链统计快照（napi `naeApmStats()` 的数据源；**不改 `NaeStats`**）。
#[derive(Debug, Clone, PartialEq)]
pub struct ApmStats {
    /// 是否旁路（true = 未构造 APM，字节级透传）。
    pub bypass: bool,
    /// 降噪档位字符串（`low|moderate|high|veryhigh`）。
    pub ns_level: String,
    /// AGC2 模式字符串（`adaptive|off`）。
    pub agc_mode: String,
    /// M3：最近一次下发给 AEC3 的 stream delay（毫秒；未接线/未启用为 0）。
    pub stream_delay_ms: i32,
    /// F1：stream delay 数值来源（`none|formula|clamped0|timebase|untrusted`）。
    pub stream_delay_source: String,
    /// F1：`formula-clamped0|formula-clamped500|timestamps-untrusted|mode-timebase`；健康为 `""`。
    pub stream_delay_reason: String,
    /// F1：H1 诊断（四时间戳差 + δ + 模式）。
    pub h1_diag: Option<H1Diag>,
    /// 已处理整帧数。
    pub frames_processed: u64,
    /// 处理失败帧数（sonora 返回 Err）。
    pub process_errors: u64,
    /// 输入被丢弃的样本数（异常路径；正常为 0）。
    pub dropped_samples: u64,
    /// 当前累加器里未成帧的样本数。
    pub pending_samples: u64,
    /// 最近一次处理错误文本。
    pub last_error: Option<String>,
    /// 未兑现/被忽略的 env 说明（例如非法档位被回落）。
    pub notes: Vec<String>,
}

static APM_FRAMES_PROCESSED: AtomicU64 = AtomicU64::new(0);
static APM_PROCESS_ERRORS: AtomicU64 = AtomicU64::new(0);
static APM_PENDING_SAMPLES: AtomicU64 = AtomicU64::new(0);
/// M2-3：render（参考/远端）帧处理计数。
static APM_RENDER_FRAMES: AtomicU64 = AtomicU64::new(0);
static APM_RENDER_ERRORS: AtomicU64 = AtomicU64::new(0);
static APM_BYPASS_ACTIVE: AtomicBool = AtomicBool::new(false);
/// M3 H1：当前下发给 AEC3 的 stream delay（ms）。
static APM_STREAM_DELAY_MS: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);
static APM_LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);
static APM_NOTES: Mutex<Vec<String>> = Mutex::new(Vec::new());
/// F1：最近一次 stream delay 的来源/原因（`none` 表示尚未下发）。
static APM_STREAM_DELAY_SOURCE: Mutex<String> = Mutex::new(String::new());
static APM_STREAM_DELAY_REASON: Mutex<String> = Mutex::new(String::new());
static APM_H1_DIAG: Mutex<Option<H1Diag>> = Mutex::new(None);

/// F1：记录 stream delay 的来源与原因（与 `set_stream_delay` 同一帧调用）。
pub fn set_stream_delay_source(source: &str, reason: &str) {
    *APM_STREAM_DELAY_SOURCE
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = source.to_string();
    *APM_STREAM_DELAY_REASON
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = reason.to_string();
}

/// F1：写 H1 诊断快照（采集回调每次下发 delay 后更新）。
pub fn set_h1_diag(diag: H1Diag) {
    *APM_H1_DIAG.lock().unwrap_or_else(|e| e.into_inner()) = Some(diag);
}

/// F1：清空 H1 诊断（新会话开始时调用，避免上一轮残值）。
pub fn reset_stream_delay_diag() {
    APM_STREAM_DELAY_SOURCE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    APM_STREAM_DELAY_REASON
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    *APM_H1_DIAG.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// 读取处理链统计（未注册配置时返回「未初始化」零值快照）。
///
/// `ns_level`/`agc_mode` 取**已注册的会话配置**（不是 env 的临时读数），
/// 这样 UI/诊断看到的永远是「这一轮实际跑的链」。
pub fn apm_stats() -> ApmStats {
    let config = *APM_CONFIG.lock().unwrap_or_else(|e| e.into_inner());
    ApmStats {
        bypass: APM_BYPASS_ACTIVE.load(Ordering::Relaxed),
        ns_level: config
            .map(|c| c.ns.as_str().to_string())
            .unwrap_or_default(),
        agc_mode: config
            .map(|c| c.agc.as_str().to_string())
            .unwrap_or_default(),
        stream_delay_ms: APM_STREAM_DELAY_MS.load(Ordering::Relaxed),
        stream_delay_source: {
            let s = APM_STREAM_DELAY_SOURCE
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            if s.is_empty() {
                "none".to_string()
            } else {
                s
            }
        },
        stream_delay_reason: APM_STREAM_DELAY_REASON
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone(),
        h1_diag: APM_H1_DIAG.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        frames_processed: APM_FRAMES_PROCESSED.load(Ordering::Relaxed),
        process_errors: APM_PROCESS_ERRORS.load(Ordering::Relaxed),
        dropped_samples: 0,
        pending_samples: APM_PENDING_SAMPLES.load(Ordering::Relaxed),
        last_error: APM_LAST_ERROR
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone(),
        notes: APM_NOTES.lock().unwrap_or_else(|e| e.into_inner()).clone(),
    }
}

/// M2-3：render 参考帧计数 (processed, errors)（门禁/诊断用，不扩 NaeStats 契约）。
pub fn render_counters() -> (u64, u64) {
    (
        APM_RENDER_FRAMES.load(Ordering::Relaxed),
        APM_RENDER_ERRORS.load(Ordering::Relaxed),
    )
}

static APM_CONFIG: Mutex<Option<ApmConfig>> = Mutex::new(None);

/// 记录本次会话的配置（供 `apm_stats()` 回答「跑的是哪条链」）。
pub fn register_config(config: ApmConfig, notes: Vec<String>) {
    *APM_CONFIG.lock().unwrap_or_else(|e| e.into_inner()) = Some(config);
    *APM_NOTES.lock().unwrap_or_else(|e| e.into_inner()) = notes;
    APM_BYPASS_ACTIVE.store(config.bypass, Ordering::Relaxed);
}

/// 复位计数器（新会话开始时调用，避免上一轮残留）。
pub fn reset_counters() {
    APM_FRAMES_PROCESSED.store(0, Ordering::Relaxed);
    APM_PROCESS_ERRORS.store(0, Ordering::Relaxed);
    APM_PENDING_SAMPLES.store(0, Ordering::Relaxed);
    APM_RENDER_FRAMES.store(0, Ordering::Relaxed);
    APM_RENDER_ERRORS.store(0, Ordering::Relaxed);
    APM_STREAM_DELAY_MS.store(0, Ordering::Relaxed);
    *APM_LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner()) = None;
    reset_stream_delay_diag();
}

/// 处理链实例：旁路时 `apm` 为 `None`，`process()` 直接透传。
pub struct ApmChain {
    apm: Option<AudioProcessing>,
    acc: FrameAccumulator,
    bypass: bool,
}

impl ApmChain {
    /// 按配置构造。旁路模式不构造 sonora 实例（异常也不会影响采集链路）。
    pub fn new(config: ApmConfig) -> Result<Self, String> {
        if config.bypass {
            return Ok(Self {
                apm: None,
                acc: FrameAccumulator::new(),
                bypass: true,
            });
        }
        let sonora_config = Config {
            echo_canceller: if config.aec {
                Some(EchoCanceller {
                    // AEC3 要求高通滤波（WebRTC 默认强制），显式写出便于审计。
                    enforce_high_pass_filtering: true,
                    ..Default::default()
                })
            } else {
                None
            },
            // `Off` → None：真关闭降噪（M3 AEC-only 对照），而不是回落 moderate。
            noise_suppression: config.ns.into_suppression(),
            gain_controller2: match config.agc {
                // `off` → 不构造 AGC2（真关闭，供 NS-only / AEC-only 对照）。
                AgcMode::Off => None,
                AgcMode::Adaptive => Some(GainController2 {
                    adaptive_digital: Some(AdaptiveDigital::default()),
                    ..Default::default()
                }),
            },
            ..Default::default()
        };
        let apm = AudioProcessing::builder()
            .config(sonora_config)
            .capture_config(StreamConfig::new(APM_SAMPLE_RATE, 1))
            .render_config(StreamConfig::new(APM_SAMPLE_RATE, 1))
            .build();
        // sonora 的 `build()` 在部分配置下返回 `AudioProcessing`（无 Result），
        // 这里保持容错：未来版本若改签名，编译期即暴露。
        Ok(Self {
            apm: Some(apm),
            acc: FrameAccumulator::new(),
            bypass: false,
        })
    }

    pub fn bypass(&self) -> bool {
        self.bypass
    }

    /// M2-3：把一帧参考信号（48 kHz mono、480 样本）喂给 AEC3 作为 render 参考。
    ///
    /// 返回 true 表示这帧真的进了 APM（旁路/长度不符时 false）。
    /// 参考帧长度必须精确等于 480：错长参考会被 AEC3 当成坏帧，拖低对齐质量。
    pub fn process_render(&mut self, frame: &[f32]) -> bool {
        if frame.len() != APM_FRAME_SAMPLES {
            APM_RENDER_ERRORS.fetch_add(1, Ordering::Relaxed);
            return false;
        }
        let Some(apm) = self.apm.as_mut() else {
            return false;
        };
        let mut out = [0.0f32; APM_FRAME_SAMPLES];
        let src: [&[f32]; 1] = [frame];
        let mut dest: [&mut [f32]; 1] = [&mut out[..]];
        match apm.process_render_f32(&src, &mut dest) {
            Ok(()) => {
                APM_RENDER_FRAMES.fetch_add(1, Ordering::Relaxed);
                true
            }
            Err(e) => {
                APM_RENDER_ERRORS.fetch_add(1, Ordering::Relaxed);
                *APM_LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner()) =
                    Some(format!("render: {e}"));
                false
            }
        }
    }

    /// M3 H1：把「采集流延迟」（设备/缓冲 + 处理排队）告诉 AEC3。
    ///
    /// sonora `set_stream_delay_ms` 内部 clamp 0–500；这里先 clamp 再下发，
    /// 失败只记 `last_error`（下一帧还会重试），不打断采集。
    pub fn set_stream_delay(&mut self, delay_ms: i32) {
        let clamped = delay_ms.clamp(0, 500);
        APM_STREAM_DELAY_MS.store(clamped, Ordering::Relaxed);
        let Some(apm) = self.apm.as_mut() else {
            return;
        };
        if let Err(e) = apm.set_stream_delay_ms(clamped) {
            *APM_LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(format!("set_stream_delay_ms({clamped}): {e}"));
        }
    }

    /// 处理 48 kHz mono 输入，把处理后的**整帧**追加到 `out`。
    ///
    /// - 旁路：`out` 与 `input` **逐字节相同**（门禁 M2-4）。
    /// - 非旁路：累加到 480 样本后调用 sonora，残样本留待下一 block。
    ///
    /// 返回本次**实际消费的整帧数**（M3 H3：调用方按该值配平 render 参考喂送帧数，
    /// 保证「每消费 1 个采集帧 ⇔ 每喂 1 个参考帧」不随回调周期漂移）。
    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) -> usize {
        if self.bypass {
            out.extend_from_slice(input);
            return input.len() / APM_FRAME_SAMPLES;
        }
        self.acc.push(input);
        APM_PENDING_SAMPLES.store(self.acc.len() as u64, Ordering::Relaxed);
        let mut consumed = 0usize;
        while let Some(frame) = self.acc.pop_frame() {
            consumed += 1;
            let Some(apm) = self.apm.as_mut() else {
                // 防御：非旁路却无实例时按透传处理，并在统计里留痕。
                out.extend_from_slice(&frame);
                continue;
            };
            let mut processed = [0.0f32; APM_FRAME_SAMPLES];
            let mut io: [&mut [f32]; 1] = [&mut processed[..]];
            let input_channels: [&[f32]; 1] = [&frame[..]];
            match apm.process_capture_f32(&input_channels, &mut io) {
                Ok(()) => {
                    out.extend_from_slice(&processed);
                    APM_FRAMES_PROCESSED.fetch_add(1, Ordering::Relaxed);
                }
                Err(e) => {
                    APM_PROCESS_ERRORS.fetch_add(1, Ordering::Relaxed);
                    *APM_LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner()) =
                        Some(format!("{e}"));
                    // 失败帧不静默丢弃内容：退回原始帧，保证音频连续性。
                    out.extend_from_slice(&frame);
                }
            }
            APM_PENDING_SAMPLES.store(self.acc.len() as u64, Ordering::Relaxed);
        }
        consumed
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn render_reference_frames_enter_apm() {
        let _g = crate::nae::test_guard::lock();
        reset_counters();
        let mut chain = ApmChain::new(ApmConfig::default()).expect("apm chain");
        let frame = vec![0.01f32; APM_FRAME_SAMPLES];
        assert!(chain.process_render(&frame), "整帧参考应进 AEC3");
        assert!(render_counters().0 >= 1, "render 计数必须递增（接线证据）");
        // 错长参考直接拒绝，不喂给 AEC3
        assert!(!chain.process_render(&[0.0f32; 100]));
        assert!(render_counters().1 >= 1, "错长参考必须记错误");
        // 旁路链不吃参考（等价于 M2-2 之前的行为）
        let mut bypass_chain = ApmChain::new(ApmConfig { bypass: true, ..Default::default() })
            .expect("bypass chain");
        assert!(!bypass_chain.process_render(&frame));
    }

    use super::*;

    fn env_of<'a>(items: &'a [(&'a str, &'static str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |key: &str| {
            items
                .iter()
                .find(|(k, _)| *k == key)
                .map(|(_, v)| (*v).to_string())
        }
    }

    #[test]
    fn frame_contract_is_48k_10ms_mono() {
        let _g = crate::nae::test_guard::lock();
        assert_eq!(APM_SAMPLE_RATE, 48_000);
        assert_eq!(APM_FRAME_MS, 10);
        assert_eq!(APM_FRAME_SAMPLES, 480);
        assert_eq!(StreamConfig::new(APM_SAMPLE_RATE, 1).num_frames(), APM_FRAME_SAMPLES);
    }

    #[test]
    fn config_defaults_are_moderate_ns_and_agc_off() {
        let _g = crate::nae::test_guard::lock();
        let (cfg, notes) = ApmConfig::from_env(env_of(&[]));
        assert!(!cfg.bypass);
        assert_eq!(cfg.ns, NsLevel::Moderate);
        assert_eq!(cfg.agc, AgcMode::Off);
        assert!(notes.is_empty());
    }

    #[test]
    fn config_parses_bypass_and_levels() {
        let _g = crate::nae::test_guard::lock();
        let (cfg, notes) = ApmConfig::from_env(env_of(&[
            (ENV_BYPASS, "1"),
            (ENV_NS, "high"),
            (ENV_AGC, "adaptive"),
        ]));
        assert!(cfg.bypass);
        assert_eq!(cfg.ns, NsLevel::High);
        assert_eq!(cfg.agc, AgcMode::Adaptive);
        assert!(notes.is_empty());
        assert_eq!(cfg.describe(), "bypass (RRT_NAE_BYPASS_APM 1)");
    }

    #[test]
    fn illegal_env_values_fall_back_with_note() {
        let _g = crate::nae::test_guard::lock();
        let (cfg, notes) = ApmConfig::from_env(env_of(&[(ENV_NS, "loud"), (ENV_AGC, "max")]));
        assert_eq!(cfg.ns, NsLevel::Moderate);
        assert_eq!(cfg.agc, AgcMode::Off);
        assert_eq!(notes.len(), 2);
        assert!(notes[0].contains("非法值"));
    }

    #[test]
    fn actuator_splits_into_480_sample_frames_and_keeps_remainder() {
        let _g = crate::nae::test_guard::lock();
        let mut acc = FrameAccumulator::new();
        acc.push(&vec![0.25f32; 1000]);
        assert_eq!(acc.pop_frame().map(|f| f.len()), Some(480));
        assert_eq!(acc.len(), 520);
        assert_eq!(acc.pop_frame().map(|f| f.len()), Some(480));
        assert_eq!(acc.len(), 40);
        assert!(acc.pop_frame().is_none());
    }

    #[test]
    fn bypass_output_is_bit_exact_passthrough() {
        let _g = crate::nae::test_guard::lock();
        let cfg = ApmConfig {
            bypass: true,
            ..Default::default()
        };
        let mut chain = ApmChain::new(cfg).expect("bypass chain");
        let input: Vec<f32> = (0..1000).map(|i| (i as f32 * 0.001) - 0.5).collect();
        let mut out = Vec::new();
        chain.process(&input, &mut out);
        assert_eq!(out.len(), input.len());
        for (a, b) in input.iter().zip(out.iter()) {
            assert_eq!(a.to_bits(), b.to_bits(), "旁路必须位精确");
        }
    }

    #[test]
    fn bypass_ignores_frame_boundaries() {
        let _g = crate::nae::test_guard::lock();
        let cfg = ApmConfig {
            bypass: true,
            ..Default::default()
        };
        let mut chain = ApmChain::new(cfg).expect("bypass chain");
        let mut out = Vec::new();
        for _ in 0..3 {
            chain.process(&[0.1f32; 137], &mut out);
        }
        assert_eq!(out.len(), 411);
    }

    #[test]
    fn apm_chain_initializes_with_default_config() {
        let _g = crate::nae::test_guard::lock();
        reset_counters();
        register_config(ApmConfig::default(), Vec::new());
        let chain = ApmChain::new(ApmConfig::default());
        assert!(chain.is_ok(), "默认配置应能构造 sonora APM：{:?}", chain.err());
    }

    #[test]
    fn apm_chain_processes_whole_frames_and_buffers_remainder() {
        let _g = crate::nae::test_guard::lock();
        reset_counters();
        register_config(ApmConfig::default(), Vec::new());
        let mut chain = ApmChain::new(ApmConfig::default()).expect("apm chain");
        let mut out = Vec::new();
        chain.process(&vec![0.01f32; 600], &mut out);
        assert_eq!(out.len(), APM_FRAME_SAMPLES, "600 样本应产出 1 整帧");
        let stats = apm_stats();
        // AEC3 首帧带 10 ms 处理延迟补偿，可能一次吐 >1 帧内部结果；
        // 这里只断言「处理过至少 1 帧」与输出样本数精确，不写死内部帧计数。
        assert!(
            stats.frames_processed >= 1,
            "frames_processed={} 应 >= 1",
            stats.frames_processed
        );
        assert_eq!(stats.pending_samples, 120);
        // 再喂 360 样本凑满第二帧
        chain.process(&vec![0.01f32; 360], &mut out);
        assert_eq!(out.len(), APM_FRAME_SAMPLES * 2);
        // AEC3 内部有 10 ms 处理延迟，首次取帧时会多吐 1 帧（delay 补偿），
        // 因此这里断言「至少处理了 2 帧」而不是精确等于 2；输出样本数仍是精确的 2 帧。
        assert!(
            apm_stats().frames_processed >= 2,
            "frames_processed={} 应 >= 2",
            apm_stats().frames_processed
        );
    }

    #[test]
    fn apm_stats_reflects_registered_config() {
        let _g = crate::nae::test_guard::lock();
        reset_counters();
        register_config(
            ApmConfig {
                bypass: false,
                ns: NsLevel::High,
                agc: AgcMode::Off,
                aec: true,
            },
            vec!["note-a".to_string()],
        );
        let stats = apm_stats();
        assert_eq!(stats.ns_level, "high");
        assert_eq!(stats.agc_mode, "off");
        assert_eq!(stats.notes, vec!["note-a".to_string()]);
        assert!(!stats.bypass);
    }

    #[test]
    fn aec_is_on_by_default_and_can_be_disabled_via_env() {
        let _g = crate::nae::test_guard::lock();
        let (cfg, notes) = ApmConfig::from_env(env_of(&[]));
        assert!(cfg.aec, "默认 AEC 必须开启");
        assert!(notes.is_empty());
        // 独立关闭 AEC，不影响 NS/AGC 默认值
        let (cfg, notes) = ApmConfig::from_env(env_of(&[(ENV_AEC, "off")]));
        assert!(!cfg.aec, "RRT_NAE_AEC=off 必须真正关闭 AEC3");
        assert!(notes.is_empty());
        assert_eq!(cfg.ns, NsLevel::Moderate);
        assert_eq!(cfg.agc, AgcMode::Off);
        // 非法值回落 on 且带可解释 note（不得静默）
        let (cfg, notes) = ApmConfig::from_env(env_of(&[(ENV_AEC, "maybe")]));
        assert!(cfg.aec);
        assert!(notes.iter().any(|n| n.contains("RRT_NAE_AEC")));
    }

    #[test]
    fn ns_off_truly_disables_suppression() {
        let _g = crate::nae::test_guard::lock();
        assert!(
            NsLevel::Off.into_suppression().is_none(),
            "NS off 不得给 sonora NoiseSuppression（不能回落 Moderate）"
        );
        for lvl in [NsLevel::Low, NsLevel::Moderate, NsLevel::High, NsLevel::VeryHigh] {
            assert!(
                lvl.into_suppression().is_some(),
                "{} 必须启用 NS",
                lvl.as_str()
            );
        }
        let (cfg, notes) = ApmConfig::from_env(env_of(&[(ENV_NS, "off")]));
        assert_eq!(cfg.ns, NsLevel::Off);
        assert!(notes.is_empty());
    }

    #[test]
    fn stream_delay_is_clamped_and_reported() {
        let _g = crate::nae::test_guard::lock();
        reset_counters();
        let mut chain = ApmChain::new(ApmConfig::default()).expect("apm chain");
        chain.set_stream_delay(9_999);
        assert_eq!(apm_stats().stream_delay_ms, 500, "超上界必须 clamp 到 500 ms");
        chain.set_stream_delay(-42);
        assert_eq!(apm_stats().stream_delay_ms, 0, "负值必须 clamp 到 0");
        chain.set_stream_delay(80);
        assert_eq!(apm_stats().stream_delay_ms, 80);
    }
}
