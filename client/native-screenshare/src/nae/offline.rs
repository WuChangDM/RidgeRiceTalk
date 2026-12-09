//! M3 A2：离线 WAV 注入 harness（test-only，`RRT_NAE_TEST=1` 门控）。
//!
//! 与采集路径复用同一套处理代码：`ApmChain`（sonora AEC3 → NS → AGC2）+
//! `Timebase`/`SharedRing`（参考帧时基）——本模块只负责「造帧顺序 + 落盘 + 统计」，
//! 不复制任何处理算法。
//!
//! 输入契约（tester `A2-离线注入测试规格 v1.2` §1/§4.1）：
//! - `mic_raw.wav` = 麦克风信号（回声+近端+噪声），48 kHz / mono / PCM16（f32 亦接受）；
//! - `render_ref.wav` = 远端参考（已由 tester 注入回声路径，harness **不得**再注入）；
//! - `near_ref.wav` 可选，按契约仅记录（DEFERRED，不参与处理）。
//!
//! 输出（每个 run 一个目录）：mic_raw.wav / apm_out.wav / render_ref.wav /
//! evt.json（100 ms 一条，6 个 ref* + renderMixOk/reason + summary）/ meta.json。
//! 无需设备、无需网络；不改变生产路径行为（未设 `RRT_NAE_TEST=1` 时函数仅返回错误）。

use std::fs::{self, File};
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

use napi_derive::napi;

use super::aec_ref::{self, AecRefSnapshot, AecRefSource, REASON_DISABLED_BY_ENV};
use super::aec_timebase::{
    publish_stats, reset_latest_stats, HealthLatch, SharedRing, Timebase, TimebaseFrame,
    TimebaseStats,
};
use super::apm::{
    self, AgcMode, ApmChain, ApmConfig, NsLevel, APM_FRAME_MS, APM_FRAME_SAMPLES, APM_SAMPLE_RATE,
};
use super::{engine, NaeError, NaeErrorCode};

/// harness 版本（写进 meta.json，tester 用于对齐规格）。
pub const HARNESS_VERSION: &str = "m3-a2-offline-v1.0";
const DATA_SOURCE: &str = "synthetic-offline";
/// 事件节奏：100 ms。
const EVENT_FRAMES: u64 = 100 / APM_FRAME_MS as u64;
/// 参考环预填帧数：稳态 backlog = 6 帧（60 ms，与 Timebase 默认 lag 对齐）。
const REF_PREFILL_FRAMES: usize = 6;
/// 1 s 健康窗口帧数。
const HEALTH_WINDOW_FRAMES: u64 = 1000 / APM_FRAME_MS as u64;
/// ERLE 帧长：20 ms。
const ERLE_FRAME_SAMPLES: usize = 960;
/// 参考能量门限（1 s 窗 RMS，-50 dBFS）。
const REF_ENERGY_FLOOR_DBFS: f64 = -50.0;

// ---------------------------------------------------------------------------
// napi 契约
// ---------------------------------------------------------------------------

#[napi(object)]
pub struct OfflineRunOptions {
    /// `mic_raw.wav` 路径（48 kHz / mono）。
    pub mic_path: String,
    /// `render_ref.wav` 路径（与 mic 采样 0 对齐、等长）。
    pub ref_path: String,
    /// 可选近端参考（DEFERRED：只记录，不处理）。
    pub near_path: Option<String>,
    /// 本次 run 的输出目录（由调用方保证唯一，例如 `raw/<runId>/`）。
    pub out_dir: String,
    /// `off|low|moderate|high|veryhigh`（默认 moderate；off = 真关闭 NS）。
    pub ns: Option<String>,
    /// `off|adaptive`（默认 off）。
    pub agc: Option<String>,
    /// 整链旁路（AEC 基线对照），默认 false。
    pub bypass_apm: Option<bool>,
    /// `r2|off`（默认 r2；off = 不喂参考、AEC 关闭）。
    pub aec_ref: Option<String>,
    /// 是否落盘四件产物（默认 true）。
    pub tap: Option<bool>,
    /// `contiguous|gapEvery|late|missing`（默认 contiguous）。
    pub ref_plan: Option<String>,
    /// gapEvery：每 N ms 缺一次参考（默认 500）。
    pub gap_every_ms: Option<u32>,
    /// gapEvery：每次缺多少帧（默认 5 帧 = 50 ms）。
    pub gap_frames: Option<u32>,
    /// late：参考整体迟到 ms（默认 50）。
    pub late_ms: Option<u32>,
    /// missing：缺失起点 ms（默认 20000）。
    pub missing_start_ms: Option<u32>,
    /// missing：缺失时长 ms（默认 500）。
    pub missing_ms: Option<u32>,
    /// 可选：内部跑两遍比较（D1 bit-exact 校验）；默认 false，避免 2× 耗时。
    pub determinism_check: Option<bool>,
    /// 可选 runId（写进 evt/meta；默认取 outDir 目录名）。
    pub run_id: Option<String>,
    // ---- 兼容 task-2 rev5 旧命名（等价字段，优先用新命名）----
    pub mic_raw_wav: Option<String>,
    pub render_ref_wav: Option<String>,
    pub tap_dir: Option<String>,
}

#[napi(object)]
pub struct NaeOfflineApmResult {
    pub frames_processed: f64,
    pub dropped_samples: f64,
    pub pending_samples: f64,
    pub ns_level: String,
    pub agc_mode: String,
    pub bypass: bool,
    pub process_errors: f64,
}

#[napi(object)]
pub struct NaeOfflineRefResult {
    pub ref_frames: f64,
    pub ref_gap_frames: f64,
    pub ref_late_frames: f64,
    pub ref_delay_p50_ms: f64,
    pub ref_delay_p95_ms: f64,
    pub ref_drift_p50_ms: f64,
    pub ref_drift_p95_ms: f64,
    pub ref_resyncs: f64,
    pub render_mix_ok: bool,
    pub reason: String,
}

#[napi(object)]
pub struct NaeOfflineErleResult {
    pub p50: f64,
    pub p95: f64,
    pub min: f64,
    pub valid_frames: f64,
    pub total_frames: f64,
    pub band_hz: Vec<f64>,
    pub frame_ms: f64,
}

#[napi(object)]
pub struct NaeOfflineRunResult {
    pub ok: bool,
    pub out_dir: String,
    pub run_id: String,
    pub frames_in: f64,
    pub frames_out: f64,
    pub frames_processed: f64,
    pub apm: NaeOfflineApmResult,
    pub r#ref: NaeOfflineRefResult,
    pub erle_db: NaeOfflineErleResult,
    pub elapsed_ms: f64,
    pub deterministic: String,
    pub notes: Vec<String>,
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

/// 离线注入运行：读 WAV → 逐 10 ms 帧喂 `ApmChain`+`Timebase` → 落盘/统计。
#[napi]
pub fn nae_offline_run(options: OfflineRunOptions) -> napi::Result<NaeOfflineRunResult> {
    // 门控必须「调用即读 env」：TEST_MODE 进程内缓存只在 engine::start() 之后才写入，
    // 若用 engine::test_mode()，纯离线 run（未走 naeStartCapture）会永远 NAE_NOT_SUPPORTED。
    if !engine::test_mode_from_env() {
        return Err(NaeError::new(
            NaeErrorCode::NotSupported,
            "naeOfflineRun 仅在 RRT_NAE_TEST=1 可用（test-only harness）",
        )
        .into_napi());
    }
    run_offline(options).map_err(|e| e.into_napi())
}

fn run_offline(options: OfflineRunOptions) -> Result<NaeOfflineRunResult, NaeError> {
    let started = Instant::now();
    let mic_path = non_empty(&options.mic_path)
        .or_else(|| options.mic_raw_wav.as_deref().and_then(non_empty))
        .ok_or_else(|| invalid("micPath 不能为空"))?;
    let ref_path = non_empty(&options.ref_path)
        .or_else(|| options.render_ref_wav.as_deref().and_then(non_empty))
        .ok_or_else(|| invalid("refPath 不能为空"))?;
    let out_dir = non_empty(&options.out_dir)
        .or_else(|| options.tap_dir.as_deref().and_then(non_empty))
        .ok_or_else(|| invalid("outDir 不能为空"))?;

    let mut notes: Vec<String> = Vec::new();
    let write_files = options.tap.unwrap_or(true);

    // ---- 输入 ----
    let mic = WavData::read(Path::new(mic_path), "micRaw")?;
    let reference = WavData::read(Path::new(ref_path), "renderRef")?;
    if mic.sample_rate != APM_SAMPLE_RATE || reference.sample_rate != APM_SAMPLE_RATE {
        return Err(invalid(format!(
            "采样率必须 48000 Hz（mic={}, ref={}）",
            mic.sample_rate, reference.sample_rate
        )));
    }
    let mut frames = mic.samples.len() / APM_FRAME_SAMPLES;
    let ref_frames = reference.samples.len() / APM_FRAME_SAMPLES;
    if frames.abs_diff(ref_frames) > 1 {
        let delta = frames.abs_diff(ref_frames);
        if delta > 10 {
            return Err(invalid(format!(
                "mic 与 ref 帧数不一致（mic={frames}, ref={ref_frames}，差 {delta} 帧 > 480 样本）"
            )));
        }
        notes.push(format!("mic/ref 帧数差 {delta} 帧（≤480 样本），按静音补齐"));
    }
    if frames == 0 {
        return Err(invalid("micRaw 为空或不足一帧（480 样本）"));
    }
    frames = frames.min(ref_frames.max(frames));
    let mic = &mic.samples[..frames * APM_FRAME_SAMPLES];
    let reference = pad_to(ref_frames, &reference.samples, frames);

    let mut cfg = ApmConfig {
        bypass: options.bypass_apm.unwrap_or(false),
        ..ApmConfig::default()
    };
    let (ns, ns_note) = NsLevel::parse(options.ns.as_deref());
    if let Some(n) = ns_note {
        notes.push(n);
    }
    let (agc, agc_note) = AgcMode::parse(options.agc.as_deref());
    if let Some(n) = agc_note {
        notes.push(n);
    }
    cfg.ns = ns;
    cfg.agc = agc;

    let aec_ref_raw = options
        .aec_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("auto")
        .to_ascii_lowercase();
    // M4 S1 / 2.2.0 W3：离线 CLI 也走 canonical 解析（缺省/auto → render；r2/r1 → process-loopback）。
    // 离线参考由 `render_ref.wav` 注入，因此 `render` 与 `process-loopback` 都视为参考可用；
    // device/off/非法值不起参考通路，AEC 关闭并如实记 notes。
    let aec_ref_cfg = aec_ref::parse_aec_ref_env(Some(aec_ref_raw.as_str()));
    let ref_enabled = !cfg.bypass
        && matches!(
            aec_ref_cfg.source,
            AecRefSource::Render | AecRefSource::ProcessLoopback
        );
    cfg.aec = ref_enabled;
    if !ref_enabled {
        notes.push(format!(
            "AEC 参考未启用（aecRef={aec_ref_raw}, parsed={} reason={}, bypass={}）→ AEC 关闭，NS/AGC 保持",
            aec_ref_cfg.source.as_str(),
            aec_ref_cfg.reason,
            cfg.bypass
        ));
    }

    let plan = RefPlan::parse(&options, &mut notes);
    let determinism_check = options.determinism_check.unwrap_or(false);
    let run_id = options
        .run_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            Path::new(out_dir)
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "offline-run".to_string())
        });

    if write_files {
        fs::create_dir_all(out_dir)
            .map_err(|e| invalid(format!("创建 outDir 失败 `{out_dir}`: {e}")))?;
    }

    let end = RunEnd::new(
        mic,
        &reference,
        frames,
        cfg,
        ref_enabled,
        plan,
    );

    // ---- 第一遍（落盘）----
    let first = run_once(&end, write_files.then_some(Path::new(out_dir)))?;
    // ---- M3 D1 确定性：第二遍写入独立 outDir，逐字段比较 PCM / 事件 / 统计 ----
    let mut deterministic = "not-checked-single-run".to_string();
    let mut determinism_notes: Vec<String> = Vec::new();
    let mut second_pcm_sha: Option<String> = None;
    if determinism_check {
        let second_dir = Path::new(out_dir).join("determinism-second");
        if write_files {
            fs::create_dir_all(&second_dir).map_err(|e| {
                invalid(format!(
                    "创建确定性第二遍 outDir 失败 `{}`: {e}",
                    second_dir.display()
                ))
            })?;
        }
        let second = run_once(&end, write_files.then_some(second_dir.as_path()))?;
        second_pcm_sha = Some(second.pcm_sha.clone());

        let mut problems: Vec<String> = Vec::new();
        if first.pcm_sha != second.pcm_sha {
            problems.push(format!(
                "apm_out pcm sha 不一致: {} vs {}",
                first.pcm_sha, second.pcm_sha
            ));
        }
        if first.mic_sha != second.mic_sha {
            problems.push("mic_raw pcm sha 不一致".to_string());
        }
        if first.ref_sha != second.ref_sha {
            problems.push("render_ref pcm sha 不一致".to_string());
        }
        if first.frames != second.frames {
            problems.push(format!("frames 不一致: {} vs {}", first.frames, second.frames));
        }
        if first.final_reason != second.final_reason {
            problems.push(format!(
                "final reason 不一致: `{}` vs `{}`",
                first.final_reason, second.final_reason
            ));
        }
        compare_timebase_stats("第一遍", first.stats, "第二遍", second.stats, &mut problems);
        if first.events.len() != second.events.len() {
            problems.push(format!(
                "evt 条数不一致: {} vs {}",
                first.events.len(),
                second.events.len()
            ));
        }
        for (i, (a, b)) in first.events.iter().zip(second.events.iter()).enumerate() {
            // D1 口径：除 tMs 外全字段必须相等（tMs 也应由帧号决定，但按规格允许忽略）。
            let same = a.ref_frames == b.ref_frames
                && a.ref_gap_frames == b.ref_gap_frames
                && a.ref_late_frames == b.ref_late_frames
                && a.ref_delay_ms == b.ref_delay_ms
                && a.ref_drift_ms == b.ref_drift_ms
                && a.ref_resyncs == b.ref_resyncs
                && a.render_mix_ok == b.render_mix_ok
                && a.reason == b.reason;
            if !same {
                problems.push(format!("evt.events[{i}] 不一致（除 tMs 字段）"));
                break;
            }
        }
        if write_files {
            first.write_evt(Path::new(out_dir), &run_id)?;
            second.write_evt(&second_dir, &run_id)?;
            let a = fs::read(Path::new(out_dir).join("evt.json"))
                .map_err(|e| invalid(format!("读第一遍 evt.json 失败: {e}")))?;
            let b = fs::read(second_dir.join("evt.json"))
                .map_err(|e| invalid(format!("读第二遍 evt.json 失败: {e}")))?;
            if a != b {
                problems.push("两遍 evt.json 字节不一致（events/summary 必须全等）".to_string());
            }
        }
        if problems.is_empty() {
            deterministic = "bit-exact".to_string();
        } else {
            deterministic = "failed".to_string();
            determinism_notes = problems;
        }
    }
    notes.extend(determinism_notes);

    // ---- 落 evt.json / meta.json ----
    if write_files {
        let dir = Path::new(out_dir);
        // 确定性开启时第一遍 evt 已在比较前写过，避免重复写。
        if !determinism_check {
            first.write_evt(dir, &run_id)?;
        }
        let padded_frames = frames.saturating_sub(ref_frames);
        let meta = MetaInfo {
            run_id: run_id.clone(),
            harness_version: HARNESS_VERSION,
            data_source: DATA_SOURCE,
            inputs: vec![
                ("micPath", mic_path.to_string(), first.mic_sha.clone()),
                ("refPath", ref_path.to_string(), first.ref_sha.clone()),
            ],
            near_path: options.near_path.clone(),
            frames_in: frames as u64,
            frames_out: first.frames as u64,
            frames_processed: first.frames as u64,
            duration_ms: (first.frames as u64) * APM_FRAME_MS as u64,
            padded_frames: padded_frames as u64,
            mic_rms_db: first.mic_rms_db,
            out_rms_db: first.out_rms_db,
            echo_path: format!(
                "offline-synthetic(refPlan={}):render_ref→mic_raw（叠加 delay/drift/gap/missing）",
                plan.label()
            ),
            apm_config: cfg,
            ref_plan: plan,
            aec_ref_source: aec_ref_cfg.source.as_str(),
            deterministic: deterministic.clone(),
            pcm_sha: first.pcm_sha.clone(),
            pcm_sha_second: second_pcm_sha.clone(),
            notes: notes.clone(),
        };
        meta.write(dir)?;
    }

    let ref_stats = first.stats;
    let delay = percentiles(&first.delay_samples);
    let drift = percentiles(&first.drift_samples);
    let render_ok = first.final_reason.is_empty();

    Ok(NaeOfflineRunResult {
        ok: true,
        out_dir: out_dir.to_string(),
        run_id,
        frames_in: frames as f64,
        frames_out: first.frames as f64,
        frames_processed: first.frames as f64,
        apm: NaeOfflineApmResult {
            frames_processed: first.apm.frames_processed as f64,
            dropped_samples: first.apm.dropped_samples as f64,
            pending_samples: first.apm.pending_samples as f64,
            ns_level: first.apm.ns_level,
            agc_mode: first.apm.agc_mode,
            bypass: first.apm.bypass,
            process_errors: first.apm.process_errors as f64,
        },
        r#ref: NaeOfflineRefResult {
            ref_frames: ref_stats.ref_frames as f64,
            ref_gap_frames: ref_stats.gap_frames as f64,
            ref_late_frames: ref_stats.late_frames as f64,
            ref_delay_p50_ms: delay.0,
            ref_delay_p95_ms: delay.1,
            ref_drift_p50_ms: drift.0,
            ref_drift_p95_ms: drift.1,
            ref_resyncs: ref_stats.resyncs as f64,
            render_mix_ok: render_ok,
            reason: first.final_reason.clone(),
        },
        erle_db: NaeOfflineErleResult {
            p50: first.erle.p50,
            p95: first.erle.p95,
            min: first.erle.min,
            valid_frames: first.erle.valid_frames as f64,
            total_frames: first.erle.total_frames as f64,
            band_hz: vec![200.0, 4000.0],
            frame_ms: 20.0,
        },
        elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
        deterministic,
        notes,
    })
}

fn invalid(msg: impl Into<String>) -> NaeError {
    NaeError::new(NaeErrorCode::InvalidOptions, msg)
}

fn non_empty(s: &str) -> Option<&str> {
    let t = s.trim();
    (!t.is_empty()).then_some(t)
}

fn pad_to(ref_frames: usize, ref_samples: &[f32], frames: usize) -> Vec<f32> {
    let need = frames * APM_FRAME_SAMPLES;
    let mut v = Vec::with_capacity(need);
    if ref_frames * APM_FRAME_SAMPLES >= need {
        v.extend_from_slice(&ref_samples[..need]);
    } else {
        v.extend_from_slice(ref_samples);
        v.resize(need, 0.0);
    }
    v
}

// ---------------------------------------------------------------------------
// 参考注入计划
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RefPlanKind {
    Contiguous,
    GapEvery,
    Late,
    Missing,
}

#[derive(Debug, Clone, Copy)]
struct RefPlan {
    kind: RefPlanKind,
    gap_every_frames: u32,
    gap_frames: u32,
    late_frames: u32,
    missing_start_frames: usize,
    missing_frames: u32,
}

impl RefPlan {
    fn parse(options: &OfflineRunOptions, notes: &mut Vec<String>) -> Self {
        let raw = options
            .ref_plan
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("contiguous")
            .to_ascii_lowercase();
        let kind = match raw.as_str() {
            "contiguous" => RefPlanKind::Contiguous,
            "gapevery" | "gap-every" | "gap" => RefPlanKind::GapEvery,
            "late" | "reflate" => RefPlanKind::Late,
            "missing" | "refmissing" => RefPlanKind::Missing,
            other => {
                notes.push(format!("refPlan 非法值 `{other}`，按 contiguous 处理"));
                RefPlanKind::Contiguous
            }
        };
        RefPlan {
            kind,
            gap_every_frames: (options.gap_every_ms.unwrap_or(500) / APM_FRAME_MS).max(1),
            gap_frames: options.gap_frames.unwrap_or(5).max(1),
            late_frames: (options.late_ms.unwrap_or(50) / APM_FRAME_MS).max(1),
            missing_start_frames: (options.missing_start_ms.unwrap_or(20_000) as usize)
                / APM_FRAME_MS as usize,
            missing_frames: (options.missing_ms.unwrap_or(500) / APM_FRAME_MS).max(1),
        }
    }

    fn label(self) -> &'static str {
        match self.kind {
            RefPlanKind::Contiguous => "contiguous",
            RefPlanKind::GapEvery => "gapEvery",
            RefPlanKind::Late => "late",
            RefPlanKind::Missing => "missing",
        }
    }
}

// ---------------------------------------------------------------------------
// 单遍处理
// ---------------------------------------------------------------------------

struct RunEnd<'a> {
    mic: &'a [f32],
    reference: &'a [f32],
    frames: usize,
    cfg: ApmConfig,
    ref_enabled: bool,
    plan: RefPlan,
}

impl<'a> RunEnd<'a> {
    fn new(
        mic: &'a [f32],
        reference: &'a [f32],
        frames: usize,
        cfg: ApmConfig,
        ref_enabled: bool,
        plan: RefPlan,
    ) -> Self {
        Self {
            mic,
            reference,
            frames,
            cfg,
            ref_enabled,
            plan,
        }
    }
}

#[derive(Debug, Clone)]
struct EvtEvent {
    t_ms: u64,
    ref_frames: u64,
    ref_gap_frames: u64,
    ref_late_frames: u64,
    ref_delay_ms: f64,
    ref_drift_ms: f64,
    ref_resyncs: u64,
    render_mix_ok: bool,
    reason: String,
}

#[derive(Debug, Clone, Copy, Default)]
struct ErleStats {
    p50: f64,
    p95: f64,
    min: f64,
    valid_frames: usize,
    total_frames: usize,
}

struct RunOutput {
    frames: usize,
    stats: TimebaseStats,
    events: Vec<EvtEvent>,
    delay_samples: Vec<f32>,
    drift_samples: Vec<f32>,
    apm: ApmStatsView,
    pcm_sha: String,
    mic_sha: String,
    ref_sha: String,
    erle: ErleStats,
    mic_rms_db: f64,
    out_rms_db: f64,
    final_reason: String,
}

struct ApmStatsView {
    frames_processed: u64,
    dropped_samples: u64,
    pending_samples: u64,
    ns_level: String,
    agc_mode: String,
    bypass: bool,
    process_errors: u64,
}

impl RunOutput {
    fn write_evt(&self, dir: &Path, run_id: &str) -> Result<(), NaeError> {
        let mut s = String::new();
        s.push_str("{\n");
        s.push_str(&format!("\"version\":1,\"runId\":\"{}\",", json_escape(run_id)));
        s.push_str("\"frameMs\":10,\"eventMs\":100,");
        s.push_str(&format!("\"dataSource\":\"{DATA_SOURCE}\","));
        s.push_str("\"events\":[");
        for (i, e) in self.events.iter().enumerate() {
            if i > 0 {
                s.push(',');
            }
            s.push_str(&format!(
                "{{\"tMs\":{},\"refFrames\":{},\"refGapFrames\":{},\"refLateFrames\":{},\"refDelayMs\":{:.2},\"refDriftMs\":{:.2},\"refResyncs\":{},\"renderMixOk\":{},\"reason\":\"{}\"}}",
                e.t_ms,
                e.ref_frames,
                e.ref_gap_frames,
                e.ref_late_frames,
                e.ref_delay_ms,
                e.ref_drift_ms,
                e.ref_resyncs,
                e.render_mix_ok,
                json_escape(&e.reason)
            ));
        }
        s.push_str("],\n");
        let delay = percentiles(&self.delay_samples);
        let drift = percentiles(&self.drift_samples);
        s.push_str(&format!(
            "\"summary\":{{\"refFrames\":{},\"refGapFrames\":{},\"refLateFrames\":{},\"refDelayP50Ms\":{:.2},\"refDelayP95Ms\":{:.2},\"refDriftP50Ms\":{:.2},\"refDriftP95Ms\":{:.2},\"refResyncs\":{},\"renderMixOk\":{},\"reason\":\"{}\"}}\n}}\n",
            self.stats.ref_frames,
            self.stats.gap_frames,
            self.stats.late_frames,
            delay.0,
            delay.1,
            drift.0,
            drift.1,
            self.stats.resyncs,
            self.final_reason.is_empty(),
            json_escape(&self.final_reason)
        ));
        write_file(dir.join("evt.json"), s.as_bytes())
    }
}

struct MetaInfo {
    run_id: String,
    harness_version: &'static str,
    data_source: &'static str,
    inputs: Vec<(&'static str, String, String)>,
    near_path: Option<String>,
    frames_in: u64,
    frames_out: u64,
    frames_processed: u64,
    duration_ms: u64,
    padded_frames: u64,
    mic_rms_db: f64,
    out_rms_db: f64,
    echo_path: String,
    apm_config: ApmConfig,
    ref_plan: RefPlan,
    /// canonical 参考源（`render|process-loopback|device-loopback|off`，2.2.0 W3）。
    aec_ref_source: &'static str,
    deterministic: String,
    pcm_sha: String,
    pcm_sha_second: Option<String>,
    notes: Vec<String>,
}

impl MetaInfo {
    fn write(&self, dir: &Path) -> Result<(), NaeError> {
        let frozen_sha = std::env::var("RRT_NAE_NODE_SHA256").unwrap_or_default();
        let head = std::env::var("RRT_NAE_HEAD").unwrap_or_default();
        let mut s = String::new();
        s.push_str("{\n");
        s.push_str(&format!("\"harnessVersion\":\"{}\",\n", self.harness_version));
        s.push_str(&format!("\"dataSource\":\"{}\",\n", self.data_source));
        s.push_str(&format!("\"runId\":\"{}\",\n", json_escape(&self.run_id)));
        s.push_str(&format!("\"frozenNodeSha256\":\"{}\",\n", json_escape(&frozen_sha)));
        s.push_str(&format!("\"head\":\"{}\",\n", json_escape(&head)));
        s.push_str("\"sonoraVersion\":\"0.2.0\",\n");
        s.push_str("\"inputs\":[");
        for (i, (name, path, sha)) in self.inputs.iter().enumerate() {
            if i > 0 {
                s.push(',');
            }
            s.push_str(&format!(
                "{{\"role\":\"{}\",\"path\":\"{}\",\"sha256\":\"{}\"}}",
                name,
                json_escape(path),
                sha
            ));
        }
        s.push_str("],\n");
        s.push_str(&format!(
            "\"nearPath\":{},\n",
            self.near_path
                .as_deref()
                .map(|p| format!("\"{}\"", json_escape(p)))
                .unwrap_or_else(|| "null".to_string())
        ));
        s.push_str(&format!(
            "\"config\":{{\"aecRef\":\"{}\",\"ns\":\"{}\",\"agc\":\"{}\",\"bypassApm\":{},\"aec\":{},\"refPlan\":\"{}\"}},\n",
            self.aec_ref_source,
            self.apm_config.ns.as_str(),
            self.apm_config.agc.as_str(),
            self.apm_config.bypass,
            self.apm_config.aec,
            self.ref_plan.label()
        ));
        s.push_str(&format!(
            "\"refPlan\":{{\"kind\":\"{}\",\"gapEveryMs\":{},\"gapFrames\":{},\"lateMs\":{},\"missingStartMs\":{},\"missingMs\":{}}},\n",
            self.ref_plan.label(),
            self.ref_plan.gap_every_frames * APM_FRAME_MS,
            self.ref_plan.gap_frames,
            self.ref_plan.late_frames * APM_FRAME_MS,
            self.ref_plan.missing_start_frames * APM_FRAME_MS as usize,
            self.ref_plan.missing_frames * APM_FRAME_MS
        ));
        s.push_str(&format!(
            "\"framesIn\":{},\"framesOut\":{},\"framesProcessed\":{},\n",
            self.frames_in, self.frames_out, self.frames_processed
        ));
        s.push_str(&format!(
            "\"durationMs\":{},\"paddedFrames\":{},\n",
            self.duration_ms, self.padded_frames
        ));
        s.push_str(&format!(
            "\"levels\":{{\"micRmsDb\":{:.2},\"outRmsDb\":{:.2}}},\n",
            self.mic_rms_db, self.out_rms_db
        ));
        s.push_str(&format!(
            "\"echoPath\":\"{}\",\n",
            json_escape(&self.echo_path)
        ));
        s.push_str("\"sampleRate\":48000,\"frameMs\":10,\"channels\":1,\"pcm\":\"s16le\",\n");
        s.push_str(&format!(
            "\"deterministic\":\"{}\",\n\"pcmSha256\":\"{}\",\n",
            self.deterministic, self.pcm_sha
        ));
        match self.pcm_sha_second.as_deref() {
            Some(second) => s.push_str(&format!(
                "\"deterministicPcmSha256\":[\"{}\",\"{}\"],\n",
                self.pcm_sha, second
            )),
            None => s.push_str("\"deterministicPcmSha256\":null,\n"),
        }
        s.push_str("\"sessionType\":\"offline\",\n");
        s.push_str("\"buildCmd\":\"\",\n");
        s.push_str("\"notes\":[");
        for (i, n) in self.notes.iter().enumerate() {
            if i > 0 {
                s.push(',');
            }
            s.push_str(&format!("\"{}\"", json_escape(n)));
        }
        s.push_str("]\n}\n");
        write_file(dir.join("meta.json"), s.as_bytes())
    }
}

fn write_file(path: PathBuf, bytes: &[u8]) -> Result<(), NaeError> {
    fs::write(&path, bytes)
        .map_err(|e| invalid(format!("写文件失败 `{}`: {e}", path.display())))
}

// ---------------------------------------------------------------------------
// 逐帧执行
// ---------------------------------------------------------------------------

fn run_once(end: &RunEnd<'_>, out_dir: Option<&Path>) -> Result<RunOutput, NaeError> {
    // 全局计数归零：ApmChain 侧统计 / Timebase 侧最新快照。
    apm::reset_counters();
    reset_latest_stats();
    apm::register_config(end.cfg, Vec::new());

    let mut chain = match ApmChain::new(end.cfg) {
        Ok(c) => c,
        Err(e) => {
            // ApmChain::new 当前不可失败（sonora build 无 Result）；保留防御。
            panic!("ApmChain::new 失败: {e}");
        }
    };

    let ring = end.ref_enabled.then(SharedRing::with_default_capacity);
    let mut timebase = end.ref_enabled.then(Timebase::default);
    if let (Some(ring), Some(_)) = (ring.as_ref(), timebase.as_ref()) {
        // 预填 6 帧（60 ms），保证 Timebase 能进入 primed 稳态。
        for i in 0..REF_PREFILL_FRAMES.min(end.frames) {
            ring.push(&frame_at(end.reference, i));
        }
    }

    let mut streams = match out_dir {
        Some(dir) => Some(OutputStreams::create(dir).map_err(|e| {
            invalid(format!(
                "创建 tap 四件产物失败（outDir 不可写？）`{}`: {e}",
                dir.display()
            ))
        })?),
        None => None,
    };

    let mut pushed_upto = REF_PREFILL_FRAMES.min(end.frames);
    let mut ref_debt: usize = 0;
    let mut latch = HealthLatch::default();
    let mut stats_prev = TimebaseStats::default();
    let mut events: Vec<EvtEvent> = Vec::new();
    let mut delay_samples: Vec<f32> = Vec::new();
    let mut drift_samples: Vec<f32> = Vec::new();
    let mut reason = if end.ref_enabled {
        "reference-starting".to_string()
    } else {
        REASON_DISABLED_BY_ENV.to_string()
    };
    let mut window_frames = 0u64;
    let mut window_stale = 0u64;
    let mut window_source_energy = 0f64;
    let mut window_source_frames = 0u64;
    let mut window_skipped = 0u64;
    let mut last_tf = TimebaseFrame::default();
    // H2：Timebase 只在 lag 变化 >10 ms 的那一帧返回 applied_delay_ms=Some；
    // 其余帧为 None。若每帧 `unwrap_or(0)`，首帧下发的 lag 会被立刻重置为 0，
    // 离线 ERLE/refStats 全部不可信。持久化最近一次有效值，仅 Some 时更新。
    let mut last_applied_delay_ms: i32 = 0;

    // 流式 ERLE 统计。
    let mut erle = ErleMeter::default();
    let mut mic_sha = Sha256::new();
    let mut out_sha = Sha256::new();
    let mut ref_sha = Sha256::new();
    let mut mic_pcm = [0u8; APM_FRAME_SAMPLES * 2];
    let mut out_pcm = [0u8; APM_FRAME_SAMPLES * 2];
    let mut ref_pcm_buf = [0u8; APM_FRAME_SAMPLES * 2];

    let mut processed = Vec::with_capacity(APM_FRAME_SAMPLES * 2);
    let mut frames_done = 0usize;
    let mut mic_energy = 0f64;
    let mut out_energy = 0f64;
    let mut energy_samples = 0u64;

    for i in 0..end.frames {
        frames_done += 1;
        let mic_frame = &end.mic[i * APM_FRAME_SAMPLES..(i + 1) * APM_FRAME_SAMPLES];
        let src_ref = frame_at(end.reference, i);
        window_source_frames += 1;
        for s in src_ref.iter() {
            window_source_energy += (*s as f64) * (*s as f64);
        }

        // 1) 消费参考帧（与采集回调同序：先 on_capture_frame，再 process_render）。
        let mut tf_opt: Option<TimebaseFrame> = None;
        let mut render_frame: Option<Vec<f32>> = None;
        if let (Some(ring), Some(tb)) = (ring.as_ref(), timebase.as_mut()) {
            let (frame, tf) = tb.on_capture_frame(ring);
            if tf.gap {
                window_stale += 1;
            }
            last_tf = tf.clone();
            tf_opt = Some(tf);
            render_frame = frame;
        }

        // 2) 参考喂送（补喂本帧 + 欠账补偿；late 以成批投递模拟回环突发）。
        if let Some(ring) = ring.as_ref() {
            let (n, skipped) = plan_push(end.plan, i);
            if skipped {
                ref_debt += 1;
                window_skipped += 1;
            }
            let mut pushes = n;
            if !skipped {
                pushes += ref_debt.min(4);
            }
            for _ in 0..pushes {
                if pushed_upto >= end.frames {
                    break;
                }
                ring.push(&frame_at(end.reference, pushed_upto));
                pushed_upto += 1;
                if !skipped {
                    ref_debt = ref_debt.saturating_sub(1);
                }
            }
        }

        // 3) APM：process_render(ref or 静音) → set_stream_delay → process(mic)。
        let render = render_frame.unwrap_or_else(|| vec![0.0f32; APM_FRAME_SAMPLES]);
        chain.process_render(&render);
        if let Some(tf) = tf_opt.as_ref() {
            delay_samples.push(tf.delay_ms);
            if !tf.gap {
                drift_samples.push(tf.drift_ms);
            }
            // H2：仅当 Timebase 返回新的 applied_delay_ms 时才更新；随后每帧
            // 都用持久化的有效值下发，语义与 live capture.rs 一致。
            if let Some(applied) = tf.applied_delay_ms {
                last_applied_delay_ms = applied;
            }
            chain.set_stream_delay(last_applied_delay_ms);
        }
        processed.clear();
        chain.process(mic_frame, &mut processed);
        // M2 电平：mic 输入与 apm_out 输出的总能量（末帧不足 480 时按实际样本计）。
        for s in mic_frame.iter() {
            mic_energy += (*s as f64) * (*s as f64);
        }
        for s in processed.iter().take(APM_FRAME_SAMPLES) {
            out_energy += (*s as f64) * (*s as f64);
        }
        energy_samples += APM_FRAME_SAMPLES as u64;

        // 4) 落盘 + 哈希（PCM16；流式追加，收尾回填头）。
        for (idx, s) in mic_frame.iter().enumerate() {
            let v = pcm16(*s);
            mic_pcm[idx * 2..idx * 2 + 2].copy_from_slice(&v.to_le_bytes());
        }
        for (idx, s) in processed.iter().take(APM_FRAME_SAMPLES).enumerate() {
            let v = pcm16(*s);
            out_pcm[idx * 2..idx * 2 + 2].copy_from_slice(&v.to_le_bytes());
        }
        for (idx, s) in render.iter().enumerate() {
            let v = pcm16(*s);
            ref_pcm_buf[idx * 2..idx * 2 + 2].copy_from_slice(&v.to_le_bytes());
        }
        mic_sha.update(&mic_pcm);
        out_sha.update(&out_pcm);
        ref_sha.update(&ref_pcm_buf);
        if let Some(s) = streams.as_mut() {
            s.push_mic(&mic_pcm)
                .map_err(|e| invalid(format!("写 mic_raw.wav 失败（磁盘满/不可写？）: {e}")))?;
            s.push_out(&out_pcm)
                .map_err(|e| invalid(format!("写 apm_out.wav 失败（磁盘满/不可写？）: {e}")))?;
            s.push_ref(&ref_pcm_buf)
                .map_err(|e| invalid(format!("写 render_ref.wav 失败（磁盘满/不可写？）: {e}")))?;
        }
        // ERLE 流式统计：mic 与 apm_out 都过 200–4000 Hz 带通（4 阶，因果实现；
        // 离线返回值为 best-effort，tester 从 wav 复算为准）。
        erle.push(mic_frame, &processed[..processed.len().min(APM_FRAME_SAMPLES)], &src_ref);

        // 5) 每 100 ms 一条事件；每 1 s 健康窗口。
        window_frames += 1;
        let at_event = (i as u64 + 1).is_multiple_of(EVENT_FRAMES);
        if at_event {
            let stats = timebase
                .as_ref()
                .map(|tb| tb.stats())
                .unwrap_or_default();
            publish_stats(stats);
            let ok = reason.is_empty();
            publish_snapshot(ok, &reason);
            events.push(EvtEvent {
                t_ms: (i as u64) / EVENT_FRAMES * 100,
                ref_frames: stats.ref_frames.saturating_sub(stats_prev.ref_frames),
                ref_gap_frames: stats.gap_frames.saturating_sub(stats_prev.gap_frames),
                ref_late_frames: stats.late_frames.saturating_sub(stats_prev.late_frames),
                ref_delay_ms: last_tf.delay_ms as f64,
                ref_drift_ms: last_tf.drift_ms as f64,
                ref_resyncs: stats.resyncs.saturating_sub(stats_prev.resyncs),
                render_mix_ok: ok,
                reason: reason.clone(),
            });
            stats_prev = stats;
        }
        if window_frames >= HEALTH_WINDOW_FRAMES {
            let src_rms = if window_source_frames > 0 {
                (window_source_energy / window_source_frames as f64).sqrt()
            } else {
                0.0
            };
            let src_db = 20.0 * (src_rms.max(1e-12)).log10();
            let mut candidates: Vec<String> = Vec::new();
            if !end.ref_enabled {
                candidates.push(REASON_DISABLED_BY_ENV.to_string());
            } else if src_db < REF_ENERGY_FLOOR_DBFS {
                candidates.push("no-render-energy".to_string());
            } else if window_stale > 0 || window_skipped > 0 {
                candidates.push("stale-reference".to_string());
            }
            let healthy = candidates.is_empty();
            latch.on_window(healthy);
            let new_reason = if healthy {
                if latch.is_ok() {
                    String::new()
                } else {
                    "reference-starting".to_string()
                }
            } else {
                // 优先级：no-render-energy > stale-reference（与 aec_timebase 的 reason 优先级一致）。
                if candidates.iter().any(|c| c == "no-render-energy") {
                    "no-render-energy".to_string()
                } else if candidates.iter().any(|c| c == "stale-reference") {
                    "stale-reference".to_string()
                } else {
                    candidates.first().cloned().unwrap_or_default()
                }
            };
            reason = new_reason;
            window_frames = 0;
            window_stale = 0;
            window_skipped = 0;
            window_source_energy = 0.0;
            window_source_frames = 0;
        }
    }

    // 收尾：最后一个事件（覆盖到结束，零增量），保持 时长/100ms+1 条。
    let final_stats = timebase
        .as_ref()
        .map(|tb| tb.stats())
        .unwrap_or_default();
    publish_stats(final_stats);
    let final_ok = reason.is_empty();
    publish_snapshot(final_ok, &reason);
    events.push(EvtEvent {
        t_ms: frames_done as u64 / EVENT_FRAMES * 100,
        ref_frames: final_stats.ref_frames.saturating_sub(stats_prev.ref_frames),
        ref_gap_frames: final_stats.gap_frames.saturating_sub(stats_prev.gap_frames),
        ref_late_frames: final_stats.late_frames.saturating_sub(stats_prev.late_frames),
        ref_delay_ms: last_tf.delay_ms as f64,
        ref_drift_ms: last_tf.drift_ms as f64,
        ref_resyncs: final_stats.resyncs.saturating_sub(stats_prev.resyncs),
        render_mix_ok: final_ok,
        reason: reason.clone(),
    });

    if let Some(s) = streams.take() {
        s.finish()
            .map_err(|e| invalid(format!("WAV 收尾失败（outDir 不可写/磁盘满？）: {e}")))?;
    }

    let apm_stats = apm::apm_stats();
    let erle_stats = erle.finish();

    Ok(RunOutput {
        frames: frames_done,
        stats: final_stats,
        events,
        delay_samples,
        drift_samples,
        apm: ApmStatsView {
            frames_processed: apm_stats.frames_processed,
            dropped_samples: apm_stats.dropped_samples,
            pending_samples: apm_stats.pending_samples,
            ns_level: apm_stats.ns_level,
            agc_mode: apm_stats.agc_mode,
            bypass: apm_stats.bypass,
            process_errors: apm_stats.process_errors,
        },
        pcm_sha: out_sha.finish_hex(),
        mic_sha: mic_sha.finish_hex(),
        ref_sha: ref_sha.finish_hex(),
        erle: erle_stats,
        mic_rms_db: level_db(mic_energy, energy_samples),
        out_rms_db: level_db(out_energy, energy_samples),
        final_reason: reason,
    })
}

/// 本帧应补喂到参考环的帧数（0 = 本次不喂），返回 `(帧数, 是否跳过)`。
fn plan_push(plan: RefPlan, i: usize) -> (usize, bool) {
    match plan.kind {
        RefPlanKind::Contiguous => (1, false),
        RefPlanKind::GapEvery => {
            let period = (plan.gap_every_frames as usize).max(1);
            let gap = (plan.gap_frames as usize).max(1);
            if i > 0 && i % period < gap {
                (0, true)
            } else {
                (1, false)
            }
        }
        RefPlanKind::Late => {
            // 参考流「启动晚到 lateMs」。关键约束来自 Timebase 的自适应 lag 语义：
            // 首次 on_capture_frame 观测到的写入 burst 就是整个启动预填量
            // （6 帧 = 60 ms），因此 lag target = burst_p95 + 20 = 80 ms
            // （LAG_FRAMES = 8），预填永远比 lag 少 2 帧 —— 单纯加大预填无法让
            // 消费侧进入 primed（只会把 late 记成更多 gap）。
            // 正确序列（纯喂送位置调度，不改 Timebase 语义）：
            //   ① i < PRIME_EXTRA_FRAMES：补 2 帧把环顶到 8 帧 → primed；
            //   ② 随后停喂，等 8 帧预填被消费空，再继续停喂 late_frames 帧 →
            //      消费侧 None → refLateFrames 增长（真实消费态欠载）；
            //   ③ 以 2 帧/帧回填 (LAG_FRAMES - 1) 帧至稳态，再恢复 1 帧/帧。
            const PRIME_EXTRA_FRAMES: usize = 2; // = LAG_FRAMES(8) - 预填(6)
            const LAG_FRAMES: usize = REF_PREFILL_FRAMES + PRIME_EXTRA_FRAMES;
            let feed_start = PRIME_EXTRA_FRAMES + LAG_FRAMES + plan.late_frames as usize;
            let refill_until = feed_start + (LAG_FRAMES - 1);
            if i < PRIME_EXTRA_FRAMES {
                (1, false)
            } else if i < feed_start {
                (0, false)
            } else if i < refill_until {
                (2, false)
            } else {
                (1, false)
            }
        }
        RefPlanKind::Missing => {
            let start = plan.missing_start_frames;
            let end = start + plan.missing_frames as usize;
            if i >= start && i < end {
                (0, true)
            } else {
                (1, false)
            }
        }
    }
}

fn frame_at(samples: &[f32], idx: usize) -> Vec<f32> {
    let start = idx * APM_FRAME_SAMPLES;
    if start + APM_FRAME_SAMPLES <= samples.len() {
        samples[start..start + APM_FRAME_SAMPLES].to_vec()
    } else {
        let mut v = vec![0.0f32; APM_FRAME_SAMPLES];
        if start < samples.len() {
            let n = samples.len() - start;
            v[..n].copy_from_slice(&samples[start..]);
        }
        v
    }
}

fn publish_snapshot(render_mix_ok: bool, reason: &str) {
    aec_ref::set_snapshot(AecRefSnapshot {
        source: if render_mix_ok {
            AecRefSource::ProcessLoopback
        } else {
            AecRefSource::Off
        },
        reason: reason.to_string(),
        loopback_device: Some("offline-harness".to_string()),
        device_type: None,
        render_mix_ok,
        foreign_audio: false,
        degraded: !render_mix_ok,
    });
}

fn pcm16(s: f32) -> i16 {
    (s.clamp(-1.0, 1.0) * 32767.0).round() as i16
}

// M3 D1：两遍 TimebaseStats 全字段比较（计数精确、浮点 1e-6 容差）。
fn compare_timebase_stats(
    tag_a: &str,
    a: TimebaseStats,
    tag_b: &str,
    b: TimebaseStats,
    problems: &mut Vec<String>,
) {
    let fields: [(&str, f64, f64); 11] = [
        ("refFrames", a.ref_frames as f64, b.ref_frames as f64),
        ("refGapFrames", a.gap_frames as f64, b.gap_frames as f64),
        ("refLateFrames", a.late_frames as f64, b.late_frames as f64),
        ("refResyncs", a.resyncs as f64, b.resyncs as f64),
        ("droppedSamples", a.dropped_samples as f64, b.dropped_samples as f64),
        ("lagChanges", a.lag_changes as f64, b.lag_changes as f64),
        ("delayMs", a.delay_ms as f64, b.delay_ms as f64),
        ("driftMs", a.drift_ms as f64, b.drift_ms as f64),
        ("driftMaxMs", a.drift_max_ms as f64, b.drift_max_ms as f64),
        ("meanBacklogMs", a.mean_backlog_ms as f64, b.mean_backlog_ms as f64),
        ("lagP95Ms", a.lag_p95_ms as f64, b.lag_p95_ms as f64),
    ];
    for (name, x, y) in fields {
        let same = if name.ends_with("Ms") {
            (x - y).abs() <= 1e-6
        } else {
            x == y
        };
        if !same {
            problems.push(format!(
                "refStats.{name} 不一致: {tag_a}={x} vs {tag_b}={y}"
            ));
        }
    }
}

// M2 meta 电平：总能量 → RMS dBFS（静音下限 -120 dBFS）。
fn level_db(energy: f64, samples: u64) -> f64 {
    if samples == 0 {
        return -120.0;
    }
    let rms = (energy / samples as f64).sqrt();
    20.0 * (rms + 1e-12).log10()
}

fn percentiles(samples: &[f32]) -> (f64, f64) {
    if samples.is_empty() {
        return (0.0, 0.0);
    }
    let mut v: Vec<f32> = samples.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let pick = |p: f64| -> f64 {
        let idx = ((v.len() as f64 - 1.0) * p).round() as usize;
        v[idx.min(v.len() - 1)] as f64
    };
    (pick(0.5), pick(0.95))
}

// ---------------------------------------------------------------------------
// 流式 WAV 输出
// ---------------------------------------------------------------------------

struct OutputStreams {
    mic: WavStream,
    out: WavStream,
    reference: WavStream,
}

impl OutputStreams {
    fn create(dir: &Path) -> std::io::Result<Self> {
        Ok(Self {
            mic: WavStream::create(&dir.join("mic_raw.wav"))?,
            out: WavStream::create(&dir.join("apm_out.wav"))?,
            reference: WavStream::create(&dir.join("render_ref.wav"))?,
        })
    }
    fn push_mic(&mut self, pcm: &[u8]) -> std::io::Result<()> {
        self.mic.push(pcm)
    }
    fn push_out(&mut self, pcm: &[u8]) -> std::io::Result<()> {
        self.out.push(pcm)
    }
    fn push_ref(&mut self, pcm: &[u8]) -> std::io::Result<()> {
        self.reference.push(pcm)
    }
    fn finish(self) -> std::io::Result<()> {
        self.mic.finish()?;
        self.out.finish()?;
        self.reference.finish()
    }
}

struct WavStream {
    file: BufWriter<File>,
    data_bytes: u64,
}

impl WavStream {
    fn create(path: &Path) -> std::io::Result<Self> {
        let file = File::create(path)?;
        let mut w = BufWriter::new(file);
        w.write_all(&[0u8; 44])?;
        Ok(Self {
            file: w,
            data_bytes: 0,
        })
    }
    fn push(&mut self, pcm: &[u8]) -> std::io::Result<()> {
        // M4：写盘错误不得吞掉；调用方（run_once）负责向上传播。
        self.file.write_all(pcm)?;
        self.data_bytes += pcm.len() as u64;
        Ok(())
    }
    fn finish(mut self) -> std::io::Result<()> {
        let data = self.data_bytes;
        let riff = 36 + data.min(u32::MAX as u64) as u32;
        self.file.flush()?;
        let mut f = self.file.into_inner().map_err(|e| e.into_error())?;
        f.seek(SeekFrom::Start(0))?;
        f.write_all(b"RIFF")?;
        f.write_all(&riff.to_le_bytes())?;
        f.write_all(b"WAVEfmt ")?;
        f.write_all(&16u32.to_le_bytes())?;
        f.write_all(&1u16.to_le_bytes())?;
        f.write_all(&1u16.to_le_bytes())?;
        f.write_all(&APM_SAMPLE_RATE.to_le_bytes())?;
        f.write_all(&(APM_SAMPLE_RATE * 2).to_le_bytes())?;
        f.write_all(&2u16.to_le_bytes())?;
        f.write_all(&16u16.to_le_bytes())?;
        f.write_all(b"data")?;
        f.write_all(&(data.min(u32::MAX as u64) as u32).to_le_bytes())?;
        f.flush()
    }
}

// ---------------------------------------------------------------------------
// WAV 读取
// ---------------------------------------------------------------------------

struct WavData {
    samples: Vec<f32>,
    sample_rate: u32,
}

impl WavData {
    fn read(path: &Path, role: &str) -> Result<Self, NaeError> {
        let bytes = fs::read(path)
            .map_err(|e| invalid(format!("读 {role} 失败 `{}`: {e}", path.display())))?;
        if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
            return Err(invalid(format!("{role} 不是 RIFF/WAVE: `{}`", path.display())));
        }
        let mut pos = 12usize;
        let mut format = 0u16;
        let mut channels = 0u16;
        let mut sample_rate = 0u32;
        let mut bits = 0u16;
        let mut data: Option<&[u8]> = None;
        while pos + 8 <= bytes.len() {
            let id = &bytes[pos..pos + 4];
            let size = u32::from_le_bytes([bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]])
                as usize;
            pos += 8;
            let end = (pos + size).min(bytes.len());
            if id == b"fmt " && end >= pos + 16 {
                format = u16::from_le_bytes([bytes[pos], bytes[pos + 1]]);
                channels = u16::from_le_bytes([bytes[pos + 2], bytes[pos + 3]]);
                sample_rate = u32::from_le_bytes([
                    bytes[pos + 4],
                    bytes[pos + 5],
                    bytes[pos + 6],
                    bytes[pos + 7],
                ]);
                bits = u16::from_le_bytes([bytes[pos + 14], bytes[pos + 15]]);
            } else if id == b"data" {
                data = Some(&bytes[pos..end]);
            }
            pos = end + (size & 1);
        }
        let data = data.ok_or_else(|| invalid(format!("{role} 缺少 data chunk: `{}`", path.display())))?;
        if channels != 1 {
            return Err(invalid(format!("{role} 必须 mono（当前 {channels} 声道）")));
        }
        let samples = match (format, bits) {
            (1, 16) => data
                .as_chunks::<2>()
                .0
                .iter()
                .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
                .collect(),
            (3, 32) => data
                .as_chunks::<4>()
                .0
                .iter()
                .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                .collect(),
            _ => {
                return Err(invalid(format!(
                    "{role} 仅支持 PCM16 或 float32（当前 format={format}, bits={bits}）"
                )))
            }
        };
        Ok(Self {
            samples,
            sample_rate,
        })
    }
}

// ---------------------------------------------------------------------------
// ERLE（best-effort 流式实现；tester 从 wav 复算为准）
// ---------------------------------------------------------------------------

#[derive(Default)]
struct ErleMeter {
    mic_hp: Biquad,
    mic_lp: Biquad,
    out_hp: Biquad,
    out_lp: Biquad,
    frame_acc: usize,
    mic_pow_accum: f64,
    out_pow_accum: f64,
    ref_pow_accum: f64,
    mic_pow: Vec<f64>,
    out_pow: Vec<f64>,
    ref_pow: Vec<f64>,
    total_frames: usize,
}

impl ErleMeter {
    fn push(&mut self, mic: &[f32], out: &[f32], reference: &[f32]) {
        if self.mic_pow.is_empty() {
            self.mic_hp = Biquad::high_pass(200.0, APM_SAMPLE_RATE as f64);
            self.mic_lp = Biquad::low_pass(4000.0, APM_SAMPLE_RATE as f64);
            self.out_hp = Biquad::high_pass(200.0, APM_SAMPLE_RATE as f64);
            self.out_lp = Biquad::low_pass(4000.0, APM_SAMPLE_RATE as f64);
        }
        for (i, &mic_sample) in mic.iter().enumerate() {
            let m = self.mic_lp.process(self.mic_hp.process(mic_sample as f64));
            let o = self.out_lp.process(self.out_hp.process(out.get(i).copied().unwrap_or(0.0) as f64));
            self.mic_pow_accum += m * m;
            self.out_pow_accum += o * o;
            self.ref_pow_accum += (reference.get(i).copied().unwrap_or(0.0) as f64).powi(2);
        }
        self.frame_acc += mic.len();
        while self.frame_acc >= ERLE_FRAME_SAMPLES {
            // 本实现按 480 样本块累加，这里在跨过 960 时整体结算（允许少量边界误差）。
            self.frame_acc -= ERLE_FRAME_SAMPLES;
            let m = self.mic_pow_accum;
            let o = self.out_pow_accum;
            let r = self.ref_pow_accum;
            self.mic_pow.push(m);
            self.out_pow.push(o);
            self.ref_pow.push(r);
            self.total_frames += 1;
            self.mic_pow_accum = 0.0;
            self.out_pow_accum = 0.0;
            self.ref_pow_accum = 0.0;
        }
    }

    fn finish(&self) -> ErleStats {
        let windows = self.total_frames / 50; // 1 s = 50 个 20 ms 帧
        let mut erles: Vec<f64> = Vec::new();
        let mut valid_frames = 0usize;
        for w in 0..windows {
            let base = w * 50;
            let mut mic = 0.0;
            let mut out = 0.0;
            let mut valid = 0usize;
            for k in 0..50 {
                let idx = base + k;
                let r_db = 10.0 * (self.ref_pow[idx] / ERLE_FRAME_SAMPLES as f64 + 1e-12).log10();
                let frame_ms = ((idx * ERLE_FRAME_SAMPLES) as f64 / APM_SAMPLE_RATE as f64) * 1000.0;
                if frame_ms < 200.0 {
                    continue;
                }
                if r_db < REF_ENERGY_FLOOR_DBFS {
                    continue;
                }
                if self.mic_pow[idx] <= 1e-12 || self.out_pow[idx] <= 1e-15 {
                    continue;
                }
                mic += self.mic_pow[idx];
                out += self.out_pow[idx];
                valid += 1;
            }
            valid_frames += valid;
            if valid >= 45 && mic > 0.0 && out > 0.0 {
                erles.push(10.0 * (mic / out).log10());
            }
        }
        erles.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let (p50, p95, min) = if erles.is_empty() {
            (0.0, 0.0, 0.0)
        } else {
            let pick = |p: f64| -> f64 {
                let idx = ((erles.len() as f64 - 1.0) * p).round() as usize;
                erles[idx.min(erles.len() - 1)]
            };
            (pick(0.5), pick(0.95), erles[0])
        };
        ErleStats {
            p50,
            p95,
            min,
            valid_frames,
            total_frames: self.total_frames,
        }
    }
}

/// RBJ biquad（单节 2 阶）。
#[derive(Default, Clone, Copy)]
struct Biquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    x1: f64,
    x2: f64,
    y1: f64,
    y2: f64,
}

impl Biquad {
    fn high_pass(fc: f64, fs: f64) -> Self {
        let w0 = 2.0 * std::f64::consts::PI * fc / fs;
        let cos = w0.cos();
        let alpha = w0.sin() / (2.0 * std::f64::consts::FRAC_1_SQRT_2);
        let a0 = 1.0 + alpha;
        Self {
            b0: (1.0 + cos) / 2.0 / a0,
            b1: -(1.0 + cos) / a0,
            b2: (1.0 + cos) / 2.0 / a0,
            a1: -2.0 * cos / a0,
            a2: (1.0 - alpha) / a0,
            ..Default::default()
        }
    }

    fn low_pass(fc: f64, fs: f64) -> Self {
        let w0 = 2.0 * std::f64::consts::PI * fc / fs;
        let cos = w0.cos();
        let alpha = w0.sin() / (2.0 * std::f64::consts::FRAC_1_SQRT_2);
        let a0 = 1.0 + alpha;
        Self {
            b0: (1.0 - cos) / 2.0 / a0,
            b1: (1.0 - cos) / a0,
            b2: (1.0 - cos) / 2.0 / a0,
            a1: -2.0 * cos / a0,
            a2: (1.0 - alpha) / a0,
            ..Default::default()
        }
    }

    fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.b1 * self.x1 + self.b2 * self.x2
            - self.a1 * self.y1
            - self.a2 * self.y2;
        self.x2 = self.x1;
        self.x1 = x;
        self.y2 = self.y1;
        self.y1 = y;
        y
    }
}

// ---------------------------------------------------------------------------
// SHA-256（无第三方依赖；meta/determinism 用）
// ---------------------------------------------------------------------------

struct Sha256 {
    h: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total: u64,
}

const K256: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

impl Sha256 {
    fn new() -> Self {
        Self {
            h: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            buf: [0; 64],
            buf_len: 0,
            total: 0,
        }
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total += data.len() as u64;
        if self.buf_len > 0 {
            let need = 64 - self.buf_len;
            let take = need.min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                self.compress(&block);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            self.compress(&block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    fn finish_hex(mut self) -> String {
        let bits = self.total * 8;
        self.update(&[0x80]);
        while self.buf_len != 56 {
            self.update(&[0]);
        }
        let mut len_bytes = [0u8; 8];
        len_bytes.copy_from_slice(&bits.to_be_bytes());
        self.update(&len_bytes);
        debug_assert_eq!(self.buf_len, 0);
        let mut out = String::with_capacity(64);
        for v in self.h {
            out.push_str(&format!("{v:08x}"));
        }
        out
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let mut a = self.h[0];
        let mut b = self.h[1];
        let mut c = self.h[2];
        let mut d = self.h[3];
        let mut e = self.h[4];
        let mut f = self.h[5];
        let mut g = self.h[6];
        let mut h = self.h[7];
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K256[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        self.h[0] = self.h[0].wrapping_add(a);
        self.h[1] = self.h[1].wrapping_add(b);
        self.h[2] = self.h[2].wrapping_add(c);
        self.h[3] = self.h[3].wrapping_add(d);
        self.h[4] = self.h[4].wrapping_add(e);
        self.h[5] = self.h[5].wrapping_add(f);
        self.h[6] = self.h[6].wrapping_add(g);
        self.h[7] = self.h[7].wrapping_add(h);
    }
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// 单测（仅算法/落盘，不依赖设备）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(name: &str) -> PathBuf {
        let base = std::env::var("CARGO_TARGET_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("target"));
        let dir = base.join("nae-offline-tests").join(name);
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create test dir");
        dir
    }

    fn write_wav(path: &Path, samples: &[f32]) {
        let mut s = WavStream::create(path).expect("wav");
        let mut pcm = [0u8; APM_FRAME_SAMPLES * 2];
        for chunk in samples.chunks(APM_FRAME_SAMPLES) {
            for (idx, v) in chunk.iter().enumerate() {
                pcm[idx * 2..idx * 2 + 2].copy_from_slice(&pcm16(*v).to_le_bytes());
            }
            s.push(&pcm[..chunk.len() * 2]).expect("push wav");
        }
        s.finish().expect("finish wav");
    }

    /// 确定性 LCG 噪声（避免依赖随机数库）。
    fn lcg_noise(len: usize, seed: u64, amp: f32) -> Vec<f32> {
        let mut x = seed;
        (0..len)
            .map(|_| {
                x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                let v = ((x >> 33) as f32 / (1u64 << 31) as f32) - 1.0;
                v * amp
            })
            .collect()
    }

    fn echo_delay(mic: &mut [f32], render: &[f32], delay_samples: usize, gain: f32) {
        for i in delay_samples..mic.len() {
            mic[i] += render[i - delay_samples] * gain;
        }
    }

    fn options(mic: &Path, reference: &Path, out: &Path) -> OfflineRunOptions {
        OfflineRunOptions {
            mic_path: mic.to_string_lossy().to_string(),
            ref_path: reference.to_string_lossy().to_string(),
            near_path: None,
            out_dir: out.to_string_lossy().to_string(),
            ns: Some("off".into()),
            agc: Some("off".into()),
            bypass_apm: None,
            aec_ref: Some("r2".into()),
            tap: Some(true),
            ref_plan: None,
            gap_every_ms: None,
            gap_frames: None,
            late_ms: None,
            missing_start_ms: None,
            missing_ms: None,
            determinism_check: None,
            run_id: None,
            mic_raw_wav: None,
            render_ref_wav: None,
            tap_dir: None,
        }
    }

    #[test]
    fn writes_four_artifacts_and_event_count() {
        let _g = crate::nae::test_guard::lock();
        let dir = test_dir("artifacts");
        let seconds = 2u32;
        let len = seconds as usize * APM_SAMPLE_RATE as usize;
        let mic = lcg_noise(len, 7, 0.1);
        let render = lcg_noise(len, 11, 0.1);
        let mic_path = dir.join("mic.wav");
        let ref_path = dir.join("ref.wav");
        write_wav(&mic_path, &mic);
        write_wav(&ref_path, &render);
        let out = dir.join("run");
        let res = run_offline(options(&mic_path, &ref_path, &out)).expect("run");
        for f in ["mic_raw.wav", "apm_out.wav", "render_ref.wav", "evt.json", "meta.json"] {
            assert!(out.join(f).exists(), "缺产物 {f}");
        }
        let evt = fs::read_to_string(out.join("evt.json")).expect("evt");
        assert!(evt.contains("\"dataSource\":\"synthetic-offline\""));
        let event_count = evt.matches("\"tMs\":").count();
        assert_eq!(
            event_count,
            (seconds as usize * 1000) / 100 + 1,
            "evt 条数应为 时长/100ms + 1，实际 {event_count}"
        );
        let meta = fs::read_to_string(out.join("meta.json")).expect("meta");
        for key in [
            "\"durationMs\"",
            "\"framesProcessed\"",
            "\"paddedFrames\"",
            "\"levels\"",
            "\"echoPath\"",
            "\"refPlan\"",
            "\"deterministic\"",
        ] {
            assert!(meta.contains(key), "meta.json 缺 {key}");
        }
        let _ = res;
    }

    #[test]
    fn bypass_apm_is_sample_identity() {
        let _g = crate::nae::test_guard::lock();
        let dir = test_dir("bypass");
        let len = APM_SAMPLE_RATE as usize; // 1 s
        let mic = lcg_noise(len, 3, 0.2);
        let mic_path = dir.join("mic.wav");
        let ref_path = dir.join("ref.wav");
        write_wav(&mic_path, &mic);
        write_wav(&ref_path, &lcg_noise(len, 5, 0.1));
        let out = dir.join("run");
        let mut opts = options(&mic_path, &ref_path, &out);
        opts.bypass_apm = Some(true);
        let _ = run_offline(opts).expect("run");
        let mic_bytes = fs::read(out.join("mic_raw.wav")).expect("mic");
        let out_bytes = fs::read(out.join("apm_out.wav")).expect("out");
        assert_eq!(mic_bytes, out_bytes, "bypass 必须样本级一致");
    }

    #[test]
    fn gap_plan_counts_gap_frames() {
        let _g = crate::nae::test_guard::lock();
        let dir = test_dir("gap");
        let seconds = 5u32;
        let len = seconds as usize * APM_SAMPLE_RATE as usize;
        let mic = lcg_noise(len, 13, 0.05);
        let render = lcg_noise(len, 17, 0.1);
        let mic_path = dir.join("mic.wav");
        let ref_path = dir.join("ref.wav");
        write_wav(&mic_path, &mic);
        write_wav(&ref_path, &render);
        let out = dir.join("run");
        let mut opts = options(&mic_path, &ref_path, &out);
        opts.ref_plan = Some("gapEvery".into());
        opts.gap_every_ms = Some(500);
        opts.gap_frames = Some(5);
        let res = run_offline(opts).expect("run");
        assert!(res.r#ref.ref_gap_frames > 0.0, "gap 计数应增长");
    }

    #[test]
    fn missing_plan_flips_reason_then_recovers() {
        let _g = crate::nae::test_guard::lock();
        let dir = test_dir("missing");
        let seconds = 10u32;
        let len = seconds as usize * APM_SAMPLE_RATE as usize;
        let mic = lcg_noise(len, 19, 0.05);
        let render = lcg_noise(len, 23, 0.1);
        let mic_path = dir.join("mic.wav");
        let ref_path = dir.join("ref.wav");
        write_wav(&mic_path, &mic);
        write_wav(&ref_path, &render);
        let out = dir.join("run");
        let mut opts = options(&mic_path, &ref_path, &out);
        opts.ref_plan = Some("missing".into());
        opts.missing_start_ms = Some(2000);
        opts.missing_ms = Some(500);
        let res = run_offline(opts).expect("run");
        assert!(res.r#ref.ref_gap_frames > 0.0, "缺失期应产生 gap");
        assert!(res.r#ref.reason.is_empty(), "恢复后最终 reason 应为空，实际 {}", res.r#ref.reason);
        // 事件里应出现「不健康 + 非空 reason」，且最后一秒恢复健康。
        let unhealthy = fs::read_to_string(out.join("evt.json"))
            .expect("evt")
            .contains("\"renderMixOk\":false");
        assert!(unhealthy, "缺失期必须有 renderMixOk=false 事件");
    }

    #[test]
    fn determinism_check_is_bit_exact() {
        let _g = crate::nae::test_guard::lock();
        let dir = test_dir("determinism");
        let len = APM_SAMPLE_RATE as usize * 2;
        let mic = lcg_noise(len, 29, 0.1);
        let render = lcg_noise(len, 31, 0.1);
        let mic_path = dir.join("mic.wav");
        let ref_path = dir.join("ref.wav");
        write_wav(&mic_path, &mic);
        write_wav(&ref_path, &render);
        let out = dir.join("run");
        let mut opts = options(&mic_path, &ref_path, &out);
        opts.determinism_check = Some(true);
        let res = run_offline(opts).expect("run");
        assert_eq!(res.deterministic, "bit-exact");
        // M3 D1 加强：第二遍必须写入独立 outDir 且 evt 与第一遍逐字节一致。
        let second = out.join("determinism-second");
        assert!(second.join("evt.json").exists(), "第二遍应有独立 outDir 产物");
        assert_eq!(
            fs::read(out.join("evt.json")).expect("evt1"),
            fs::read(second.join("evt.json")).expect("evt2"),
            "两遍 evt.json 必须字节一致"
        );
    }

    #[test]
    fn stream_delay_persists_after_first_frame() {
        let _g = crate::nae::test_guard::lock();
        let dir = test_dir("delay-persist");
        let seconds = 2u32;
        let len = seconds as usize * APM_SAMPLE_RATE as usize;
        let mic = lcg_noise(len, 43, 0.05);
        let render = lcg_noise(len, 47, 0.1);
        let mic_path = dir.join("mic.wav");
        let ref_path = dir.join("ref.wav");
        write_wav(&mic_path, &mic);
        write_wav(&ref_path, &render);
        let out = dir.join("run");
        let _ = run_offline(options(&mic_path, &ref_path, &out)).expect("run");
        // H2：启动预填 6 帧(60ms) → Timebase 自适应 lag=80ms；首帧 applied_delay_ms
        // 为 Some(80)，其后帧为 None。修复后 APM 实际收到的 stream delay 必须
        // 持久停留在 80ms，而不是被后续 None 帧重置回 0。
        let stats = apm::apm_stats();
        assert_eq!(
            stats.stream_delay_ms, 80,
            "APM stream delay 应持久为 lag(80ms)，实际 {}",
            stats.stream_delay_ms
        );
    }

    #[test]
    fn aec_on_improves_erle_over_aec_off() {
        let _g = crate::nae::test_guard::lock();
        let dir = test_dir("erle");
        let seconds = 6u32;
        let len = seconds as usize * APM_SAMPLE_RATE as usize;
        let render = lcg_noise(len, 37, 0.2);
        let mut mic = lcg_noise(len, 41, 0.001);
        echo_delay(&mut mic, &render, 3840, 0.3); // 80 ms 回声
        let mic_path = dir.join("mic.wav");
        let ref_path = dir.join("ref.wav");
        write_wav(&mic_path, &mic);
        write_wav(&ref_path, &render);
        let on_dir = dir.join("on");
        let off_dir = dir.join("off");
        let on = run_offline(options(&mic_path, &ref_path, &on_dir)).expect("on");
        let mut off_opts = options(&mic_path, &ref_path, &off_dir);
        off_opts.bypass_apm = Some(true);
        let off = run_offline(off_opts).expect("off");
        assert!(
            on.erle_db.p50 > off.erle_db.p50 + 6.0,
            "AEC on ERLE p50 应显著高于 bypass：on={:.2} off={:.2}",
            on.erle_db.p50,
            off.erle_db.p50
        );
    }
}
