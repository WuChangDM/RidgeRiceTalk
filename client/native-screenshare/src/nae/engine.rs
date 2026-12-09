//! NAE 引擎状态机（M1 骨架）：引擎互斥、启动/停止、探针、统计、测试取帧。
//!
//! 互斥契约（DES-20261103-01 P1 / task-177 M1）：
//! `ACTIVE_ENGINE`（0=none / 1=legacy / 2=nae）用 CAS 占位，同一时刻只允许
//! 一个发布引擎；NAE 失败时由调用方回退 legacy，NAE 必须把位置让出来。

use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use super::capture::{spawn_capture, CaptureHandle};
use super::publish::{validate_publish_options, PublishOptions};
use super::ring::{PcmRing, NAE_FRAME_MS, NAE_FRAME_SAMPLES, NAE_SAMPLE_RATE};
use super::session::{spawn_session, SessionHandle, SessionOptions, SessionShared};
use super::stats::{NaeCounters, NaeStatsSnapshot};
use super::{NaeError, NaeErrorCode};

pub const ENGINE_NONE: u8 = 0;
pub const ENGINE_LEGACY: u8 = 1;
pub const ENGINE_NAE: u8 = 2;

/// 引擎启动参数（napi 层已做 camelCase 映射后传入）。
#[derive(Debug, Clone, Default)]
pub struct EngineOptions {
    pub url: String,
    pub token: String,
    pub identity: String,
    pub device_id: Option<String>,
    pub max_bitrate: Option<u32>,
    pub dtx: Option<bool>,
    pub queue_size_ms: Option<u32>,
    /// 2.2.0 P1：下行输出设备名（`None` = 系统默认输出）。
    pub render_device_id: Option<String>,
    /// 2.2.0 P1：是否启用下行（默认 true）。
    pub downlink: Option<bool>,
    /// 2.2.0 P1：本会话参考源（`render|process-loopback|device-loopback|tap|off`）；
    /// `None` = 读 `RRT_NAE_AEC_REF`。
    pub aec_ref: Option<String>,
    /// P4-1 T-P41-01：是否订阅远端视频（默认 false=2.2.x 立即退订）。
    pub video_downlink: Option<bool>,
    /// T-P42-05（DES-20261124-01）：E2EE 密钥（64 字符 hex；None/空 = 明文会话）。
    pub e2ee_key: Option<String>,
}


/// Deprecated（T-P42-03）：`:nae` 后缀身份从未真实签发——NAE 会话实际身份链为
/// renderer 拼 `{uid}:voice-native`（voiceStore VOICE_NATIVE_IDENTITY_SUFFIX）→
/// 服务端 GenerateTokenWithIdentity 签发 JWT → `Room::connect` 以 token 内
/// identity 入房（session.rs 不读 `EngineOptions.identity`，字段已无人消费）。
/// 本函数无任何调用点（含 napi 面），仅存档防旧编译单元引用；
/// 服务端 `{uid}:nae` 防御性过滤已随本卡退役。
#[deprecated(since = "0.4.0", note = ":nae 后缀从未签发；实际身份链为 {uid}:voice-native（JWT）")]
pub fn nae_identity(user_identity: &str) -> String {
    let trimmed = user_identity.trim();
    if trimmed.is_empty() {
        return "nae:nae".to_string();
    }
    if trimmed.ends_with(":nae") {
        trimmed.to_string()
    } else {
        format!("{trimmed}:nae")
    }
}

impl EngineOptions {
    /// 归一化 + 校验，返回发布参数与归一化后的码率/DTX/队列。
    pub fn to_publish_options(&self) -> Result<PublishOptions, NaeError> {
        let max_bitrate = self.max_bitrate.map(|v| v as u64).unwrap_or(64_000);
        let dtx = self.dtx.unwrap_or(true);
        let queue_size_ms = self.queue_size_ms.unwrap_or(20);
        let opts = PublishOptions {
            sample_rate: NAE_SAMPLE_RATE,
            max_bitrate: max_bitrate.clamp(8_000, 512_000),
            dtx,
            queue_size_ms: queue_size_ms.clamp(10, 200),
        };
        validate_publish_options(&opts)?;
        Ok(opts)
    }
}

/// 启动结果（napi 层转 object）。
#[derive(Debug, Clone)]
pub struct StartOutcome {
    pub engine: &'static str,
    pub capture_only: bool,
    pub sample_rate: u32,
    pub frame_ms: u32,
    pub channels: u32,
    pub max_bitrate: u64,
    pub dtx: bool,
    pub queue_size_ms: u32,
    pub device_name: String,
    pub device_rate: u32,
    pub device_channels: u16,
    /// 采集端点原生采样格式（`f32`|`i16`；i16 = DES-20261112-01 回退生效）。
    pub capture_format: &'static str,
    /// DES-20261112-01 §9 方案 B：true = 渲染端点 loopback 采集。
    pub is_loopback: bool,
}

/// 停止结果。
#[derive(Debug, Clone, Default)]
pub struct StopOutcome {
    pub stopped: bool,
    pub frames_captured: u64,
    pub frames_published: u64,
    pub underruns: u64,
}

/// 探针结果。
#[derive(Debug, Clone)]
pub struct ProbeSnapshot {
    pub enabled: bool,
    pub version: &'static str,
    pub sample_rate: u32,
    pub frame_ms: u32,
    pub channels: u32,
    pub has_capture_device: bool,
    pub active_engine: u8,
    pub test_mode: bool,
    pub reason: Option<String>,
}

/// 测试取帧（仅 `RRT_NAE_TEST=1` 且 capture-only 模式可用）。
#[derive(Debug, Clone)]
pub struct TestFrame {
    pub seq: u64,
    pub samples: Vec<f32>,
    pub dropped_before: u64,
}

struct Running {
    stop: Arc<AtomicBool>,
    ring: Arc<PcmRing>,
    counters: Arc<NaeCounters>,
    capture: Option<CaptureHandle>,
    /// 2.2.0 P1：会话线程（连接/上行/下行/渲染）；capture-only 时 `None`。
    session: Option<SessionHandle>,
    /// 会话共享状态（napi 统计与混音调参入口；capture-only 时 `None`）。
    session_shared: Option<Arc<SessionShared>>,
    outcome: StartOutcome,
    seq: u64,
    started: Instant,
}

static ACTIVE_ENGINE: AtomicU8 = AtomicU8::new(ENGINE_NONE);
static RUNNING: Mutex<Option<Running>> = Mutex::new(None);
static TEST_MODE: AtomicBool = AtomicBool::new(false);

/// 当前引擎（0/1/2）。
pub fn active_engine() -> u8 {
    ACTIVE_ENGINE.load(Ordering::Acquire)
}

/// 是否测试模式（`RRT_NAE_TEST=1`，进程内缓存）。
pub fn test_mode() -> bool {
    TEST_MODE.load(Ordering::Relaxed)
}

/// CAS 占位：同一时刻只允许一个引擎。
pub fn claim_engine(kind: u8) -> Result<(), NaeError> {
    if kind != ENGINE_NAE {
        return Err(NaeError::new(
            NaeErrorCode::InvalidOptions,
            "claim_engine 仅接受 ENGINE_NAE（legacy 由既有语音路径占位）",
        ));
    }
    match ACTIVE_ENGINE.compare_exchange(
        ENGINE_NONE,
        ENGINE_NAE,
        Ordering::AcqRel,
        Ordering::Acquire,
    ) {
        Ok(_) => Ok(()),
        Err(cur) if cur == ENGINE_NAE => Err(NaeError::new(
            NaeErrorCode::AlreadyRunning,
            "NAE 已在运行（先 naeStopCapture）",
        )),
        Err(cur) => Err(NaeError::new(
            NaeErrorCode::LegacyActive,
            format!("legacy 引擎占用中（ACTIVE_ENGINE={cur}），无法启动 NAE"),
        )),
    }
}

/// 释放占位（stop 或启动失败回滚时调用）。
pub fn release_engine() {
    ACTIVE_ENGINE.store(ENGINE_NONE, Ordering::Release);
}

/// 探针：不改变状态，不启动任何线程。
pub fn probe() -> ProbeSnapshot {
    let has_device = cpal::traits::HostTrait::default_input_device(&cpal::default_host()).is_some();
    let active = active_engine();
    ProbeSnapshot {
        enabled: true,
        version: env!("CARGO_PKG_VERSION"),
        sample_rate: NAE_SAMPLE_RATE,
        frame_ms: NAE_FRAME_MS,
        channels: 1,
        has_capture_device: has_device,
        active_engine: active,
        // 探针必须实时读 env（start 之前调用时原子缓存还是初始值）
        test_mode: test_mode() || test_mode_from_env(),
        reason: if has_device {
            None
        } else {
            Some("NAE_NO_DEVICE: 系统无默认输入设备".to_string())
        },
    }
}

/// 启动 NAE（采集 + 可选发布）。
///
/// - `url` 为空且测试模式：仅采集（供 `nae_read_frame` 自测），不连 LiveKit；
/// - 否则采集 + 发布，失败返回 `NAE_*` 错误并由调用方回退 legacy。
pub fn start(opts: EngineOptions) -> Result<StartOutcome, NaeError> {
    TEST_MODE.store(test_mode_from_env(), Ordering::Relaxed);
    let publish_opts = opts.to_publish_options()?;
    claim_engine(ENGINE_NAE)?;

    let ring = Arc::new(PcmRing::with_queue_ms(40)); // 40ms 水位，会话 pump 按 10ms 消费
    let counters = Arc::new(NaeCounters::new());
    let stop = Arc::new(AtomicBool::new(false));
    let capture_only = opts.url.is_empty();

    // 2.2.0 P1：napi 显式参考源优先于 env（本会话有效，不写进程环境）。
    let aec_ref_override = opts
        .aec_ref
        .as_deref()
        .map(|v| super::aec_ref::parse_aec_ref_env(Some(v)).source);

    let capture = match spawn_capture(
        ring.clone(),
        stop.clone(),
        counters.clone(),
        opts.device_id.clone(),
        aec_ref_override,
    ) {
        Ok(c) => c,
        Err(e) => {
            // H2：采集失败时回环可能已部分初始化（如 play 失败前），统一清理。
            super::aec_ref_win::shutdown();
            super::aec_ref_device::shutdown();
            super::aec_ref_render::clear();
            super::aec_timebase::reset_latest_stats();
            release_engine();
            return Err(e);
        }
    };

    let (session, session_shared) = if capture_only {
        if !test_mode() {
            drop(capture);
            super::aec_ref_win::shutdown();
            super::aec_ref_device::shutdown();
            super::aec_ref_render::clear();
            super::aec_timebase::reset_latest_stats();
            release_engine();
            return Err(NaeError::new(
                NaeErrorCode::InvalidOptions,
                "capture-only 模式需要 RRT_NAE_TEST=1",
            ));
        }
        (None, None)
    } else {
        // T-AUD-01：参考环不再静态传给 render——回调内经 aec_ref_render::try_ring()
        // 动态取环（运行中热切换装/卸环对输出回调即时生效）。
        let session_opts = SessionOptions {
            url: opts.url.clone(),
            token: opts.token.clone(),
            publish: publish_opts,
            render_device_id: opts.render_device_id.clone(),
            downlink: opts.downlink.unwrap_or(true),
            video_downlink: opts.video_downlink.unwrap_or(false),
            // T-P42-01：napi 面仍 bool（shadow/on 都 true），三态枚举走归并。
            video_downlink_mode: None,
            // T-P42-05：E2EE 密钥透传（None/空 = 明文）。
            e2ee_key: opts.e2ee_key,
        };
        match spawn_session(
            ring.clone(),
            stop.clone(),
            counters.clone(),
            session_opts,
        ) {
            Ok(handle) => {
                let shared = Arc::clone(&handle.shared);
                (Some(handle), Some(shared))
            }
            Err(e) => {
                drop(capture);
                super::aec_ref_win::shutdown();
                super::aec_ref_device::shutdown();
                super::aec_ref_render::clear();
                super::aec_timebase::reset_latest_stats();
                release_engine();
                return Err(e);
            }
        }
    };

    if capture_only {
        // capture-only 模式没有会话线程，这里负责把 running 置位
        counters.set_running(true);
    }

    let outcome = StartOutcome {
        engine: "nae",
        capture_only,
        sample_rate: NAE_SAMPLE_RATE,
        frame_ms: NAE_FRAME_MS,
        channels: 1,
        max_bitrate: publish_opts.max_bitrate,
        dtx: publish_opts.dtx,
        queue_size_ms: publish_opts.queue_size_ms,
        device_name: capture.device_name.clone(),
        device_rate: capture.device_rate,
        device_channels: capture.device_channels,
        capture_format: capture.capture_format,
        is_loopback: capture.is_loopback,
    };

    let mut guard = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(Running {
        stop,
        ring,
        counters,
        capture: Some(capture),
        session,
        session_shared,
        outcome: outcome.clone(),
        seq: 0,
        started: Instant::now(),
    });
    Ok(outcome)
}

/// 停止 NAE（幂等）。会等待发布线程退出（最多 ~2s 量级）。
pub fn stop() -> StopOutcome {
    let running = {
        let mut guard = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        guard.take()
    };
    let Some(mut run) = running else {
        release_engine();
        return StopOutcome::default();
    };
    run.stop.store(true, Ordering::Relaxed);
    // M2-3：先停参考通路（回环线程），避免采集停止后仍往 ring 写。
    super::aec_ref_win::shutdown();
    super::aec_ref_device::shutdown();
    // 2.2.0 P1：先放掉 cpal 采集流，再让会话线程在下一个 tick 看到停止位并收尾
    // （会话 join 会等 Room 关闭与 render 流释放）。
    drop(run.capture.take());
    // M3：会话结束后清空时基统计，避免 naeApmStats() 读到上一会话残值。
    super::aec_timebase::reset_latest_stats();
    if let Some(handle) = run.session.take() {
        handle.stop();
    }
    super::aec_ref_render::clear();
    run.ring.clear();
    run.counters.set_running(false);
    run.counters.set_connected(false);
    let snap = run.counters.snapshot();
    release_engine();
    StopOutcome {
        stopped: true,
        frames_captured: snap.frames_captured,
        frames_published: snap.frames_published,
        underruns: snap.underruns,
    }
}

/// 统计快照。
pub fn stats() -> Option<NaeStatsSnapshot> {
    let guard = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    guard.as_ref().map(|r| {
        let mut snap = r.counters.snapshot();
        // 运行时长以采集起点计
        let _ = r.started;
        snap.sample_rate = r.outcome.sample_rate;
        snap
    })
}

/// 当前会话共享状态（未启动 / capture-only 返回 `None`）。
///
/// napi 层的混音调参（用户增益/静音、总线增益/静音）、电平读取与会话统计都经此访问。
pub fn session_shared() -> Option<Arc<SessionShared>> {
    RUNNING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|r| r.session_shared.clone())
}

/// T-AUD-01：运行中热切换 AEC 参考源（不改会话参数、不断 LiveKit 连接）。
///
/// 返回 `None` = 引擎未启动 / capture-only（无采集链可切换），napi 层据此回
/// `{applied: false, reason: "not-running"}`。实现约束：
/// - 只在拿 `Running` 句柄克隆热切换所需的 Arc 句柄，**全程锁外执行**（切换内部
///   要 join 看门狗、构造 ApmChain，都是毫秒~百毫秒级操作，不能占 RUNNING 锁）；
/// - capture-only 模式没有 `session_shared`，但 capture 存在即可切换（参考源是
///   采集链的属性，与是否连会话无关）。
pub fn set_aec_ref(ref_value: &str) -> Option<Result<super::capture::HotSwapPlan, super::NaeError>> {
    let targets = {
        let guard = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .as_ref()
            .and_then(|r| r.capture.as_ref())
            .map(|c| c.hot_swap_targets())
    }?;
    Some(super::capture::set_aec_ref(&targets, ref_value))
}

/// 测试取帧：从 ring 取一帧 480 样本（仅 capture-only 测试模式）。
pub fn read_frame() -> Option<TestFrame> {
    let mut guard = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    let run = guard.as_mut()?;
    if !run.outcome.capture_only || !test_mode() {
        return None;
    }
    let mut frame = [0f32; NAE_FRAME_SAMPLES];
    if !run.ring.pop_frame(&mut frame) {
        return None;
    }
    run.seq += 1;
    run.counters.bump_captured();
    Some(TestFrame {
        seq: run.seq,
        samples: frame.to_vec(),
        dropped_before: run.ring.dropped_samples(),
    })
}

/// 直接读环境判定测试模式（未缓存；供 `naeOfflineRun` 等「调用即生效」的门控使用，
/// 避免必须先进 `start()` 才能把 `RRT_NAE_TEST` 写入进程内缓存）。
pub(crate) fn test_mode_from_env() -> bool {
    matches!(
        std::env::var("RRT_NAE_TEST").ok().as_deref(),
        Some("1") | Some("true") | Some("capture")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 全局 `ACTIVE_ENGINE` 是进程级状态，而 `cargo test` 默认并行执行测试线程，
    /// 同模块的占位/释放用例会互相踩 → 用进程内互斥把本模块用例串行化。
    /// 只作用于测试，产品代码路径不变。
    static ENGINE_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// 获取本模块测试锁（中毒也继续，避免把一次失败放大成全线 panic）。
    fn lock_engine() -> std::sync::MutexGuard<'static, ()> {
        ENGINE_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 互斥：legacy 占位时 NAE 必须拿到 NAE_LEGACY，NAE 二次占位必须拿到
    /// NAE_ALREADY_RUNNING，释放后可再次占位。
    #[test]
    fn engine_claim_cas_reports_conflicts_and_recovers() {
        let _g = crate::nae::test_guard::lock();
        let _guard = lock_engine();
        release_engine();
        // 模拟 legacy 占位
        ACTIVE_ENGINE.store(ENGINE_LEGACY, Ordering::Release);
        let err = claim_engine(ENGINE_NAE).unwrap_err();
        assert_eq!(err.code, NaeErrorCode::LegacyActive);
        release_engine();

        assert!(claim_engine(ENGINE_NAE).is_ok());
        assert_eq!(active_engine(), ENGINE_NAE);
        let err = claim_engine(ENGINE_NAE).unwrap_err();
        assert_eq!(err.code, NaeErrorCode::AlreadyRunning);

        release_engine();
        assert_eq!(active_engine(), ENGINE_NONE);
        assert!(claim_engine(ENGINE_NAE).is_ok());
        release_engine();
    }



    #[test]
    #[allow(deprecated)]
    fn identity_gets_nae_suffix_once() {
        let _g = crate::nae::test_guard::lock();
        let _guard = lock_engine();
        // T-P42-03：nae_identity 已 deprecated（:nae 从未签发）——用例保留只为
        // 钉死存档函数的既有行为不漂移（幂等/trim/空串），非活跃契约。
        assert_eq!(nae_identity("alice"), "alice:nae");
        assert_eq!(nae_identity("alice:nae"), "alice:nae");
        assert_eq!(nae_identity("  bob  "), "bob:nae");
        assert_eq!(nae_identity(""), "nae:nae");
    }

    /// 并发占位：两个线程同时 claim，必须恰好一个成功（CAS 语义）。
    #[test]
    fn concurrent_claim_only_one_succeeds() {
        let _g = crate::nae::test_guard::lock();
        let _guard = lock_engine();
        release_engine();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let mut handles = Vec::new();
        for _ in 0..2 {
            let b = barrier.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                claim_engine(ENGINE_NAE).is_ok()
            }));
        }
        let results: Vec<bool> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let wins = results.iter().filter(|v| **v).count();
        assert_eq!(wins, 1, "同一时刻只允许一个引擎占位，实得 {wins} 个成功");
        assert_eq!(active_engine(), ENGINE_NAE);
        release_engine();
        assert_eq!(active_engine(), ENGINE_NONE);
    }

    /// 参数归一化：默认值符合契约（64k / dtx=true / 20ms），越界自动收敛。
    #[test]
    fn options_default_and_clamp_follow_contract() {
        let _g = crate::nae::test_guard::lock();
        let _guard = lock_engine();
        let d = EngineOptions::default();
        let p = d.to_publish_options().unwrap();
        assert_eq!(p.max_bitrate, 64_000);
        assert!(p.dtx);
        assert_eq!(p.queue_size_ms, 20);
        assert_eq!(p.sample_rate, NAE_SAMPLE_RATE);

        let low = EngineOptions {
            max_bitrate: Some(1),
            queue_size_ms: Some(1),
            ..Default::default()
        };
        let p = low.to_publish_options().unwrap();
        assert_eq!(p.max_bitrate, 8_000);
        assert_eq!(p.queue_size_ms, 10);

        let high = EngineOptions {
            max_bitrate: Some(999_999),
            queue_size_ms: Some(9_999),
            ..Default::default()
        };
        let p = high.to_publish_options().unwrap();
        assert_eq!(p.max_bitrate, 512_000);
        assert_eq!(p.queue_size_ms, 200);
    }

    /// stop 幂等：未启动时返回 stopped=false 且不改变引擎占位。
    #[test]
    fn stop_when_idle_is_idempotent() {
        let _g = crate::nae::test_guard::lock();
        let _guard = lock_engine();
        release_engine();
        let first = stop();
        assert!(!first.stopped);
        let second = stop();
        assert!(!second.stopped);
        assert_eq!(active_engine(), ENGINE_NONE);
        // 未启动时 stats 返回 None、read_frame 返回 None
        assert!(stats().is_none());
        assert!(read_frame().is_none());
    }
}
