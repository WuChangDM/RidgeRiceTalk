//! NAE AEC 参考信号 —— canonical 来源抽象与回退候选（M4 S1）。
//!
//! 设计稿：`文档/设计/M4-参考源与三级回退设计增量-20261105.md` v0.2 §2/§3；
//! DES `文档/设计/DES-20261103-01-音频优先架构重设计与改造方案.md` §P1/§12.7。
//!
//! canonical 命名（**以 DES §P1/§12.7 / 2.2.0 设计 §4.4 为准**；M2/M3 历史名映射见下）：
//! - `render`：2.2.0 自产参考——NAE 输出回调把 **render 前 master mix** 双写参考环
//!   （详见 `aec_ref_render`）；与麦克风同处 48 kHz / 10 ms 时钟域，零设备依赖；
//! - `process-loopback`：WASAPI 进程树回环（M2/M3 历史名 `r2`；Win10 2004+）；
//! - `device-loopback`：WASAPI 渲染端点回环（**仅显式 `device` 启用**；degraded：参考含其它应用
//!   音频，ERLE 不可全信）；
//! - `off`：无参考（AEC 关闭，NS/AGC 保留）。
//!
//! 2.2.0 W3：`playback-tap`（renderer 回灌）已**整体删除**——播放 PCM 由 NAE 自产，
//! `render` 取代它成为默认参考源（设计 §4.4）。
//!
//! env `RRT_NAE_AEC_REF` 兼容映射（v0.2 §2.2 + 2.2.0 §4.4，**auto 绝不静默降 device**）：
//!
//! | 取值 | source | reason |
//! |------|--------|--------|
//! | 缺省 / `auto`（2.2.0 W3 起默认 `render`） | `render` | `""`（首个输出帧前为 `waiting-for-render`） |
//! | `render` / `self-render` / `self` | `render` | `""` |
//! | `process-loopback` / `process` / `r2` / `r1`（legacy 别名） | `process-loopback` | `""` |
//! | `device` / `device-loopback` | `device-loopback`（显式） | `""` |
//! | `off` / `0` / `false` / `none` | `off` | `disabled-by-env` |
//! | 其它（含已删除的 `tap`/`playback-tap`） | `off` | `invalid-env` |
//!
//! 默认链（2.2.0 W3）：`render` 无帧 → `process-loopback` → `off`，每级 reason 显式；
//! `auto` 与缺省走同一链，**绝不静默降 `device-loopback`**。
//!
//! 字段语义硬规则（design-M2 §5，M4 不放松）：`reason == ""` ⇔ 健康可用；
//! `render_mix_ok == false` 时 `reason` 必须非空。`foreign_audio` 只出现在
//! `nae_aec_ref_status()`，**不进 `NaeStats`**（契约不扩面）。

use std::sync::Mutex;

/// 参考信号来源（canonical）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AecRefSource {
    /// 2.2.0 自产参考：render 前 master mix 双写参考环（`aec_ref_render`）。
    Render,
    /// WASAPI 进程树回环（M2/M3 的 `r2`）。
    ProcessLoopback,
    /// WASAPI 渲染端点回环。仅显式 `device` 启用，状态恒标 degraded。
    DeviceLoopback,
    /// 关闭参考（无 AEC 参考，APM 仍可跑 NS/AGC）。
    Off,
}

impl AecRefSource {
    /// canonical 字符串（napi 状态/日志/证据统一用这个）。
    pub fn as_str(self) -> &'static str {
        match self {
            AecRefSource::Render => "render",
            AecRefSource::ProcessLoopback => "process-loopback",
            AecRefSource::DeviceLoopback => "device-loopback",
            AecRefSource::Off => "off",
        }
    }

    /// 该来源是否已实现（当前四个来源均已实现；保留该函数供诊断/回退判断）。
    pub fn is_implemented(self) -> bool {
        true
    }
}

/// env 解析出的目标配置。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AecRefConfig {
    /// 生效目标源（未知/非法 env 会落到 `off`）。
    pub source: AecRefSource,
    /// env 请求的源（可能与 `source` 不同，用于解释实际落点为何不是用户要的那级）。
    /// 用于状态/attempts 解释「为什么实际不是用户要的那级」。
    pub requested: AecRefSource,
    /// 仅有问题时非空；健康时为 `""`（见模块注释的硬规则）。
    pub reason: String,
}

pub const AEC_REF_ENV: &str = "RRT_NAE_AEC_REF";
pub const REASON_INVALID_ENV: &str = "invalid-env";
pub const REASON_DISABLED_BY_ENV: &str = "disabled-by-env";
pub const REASON_PROCESS_TREE_UNSUPPORTED: &str = "process-tree-unsupported";
/// 目标进程回环但采集线程尚未起来时的明确原因。
pub const REASON_NOT_STARTED: &str = "reference-not-started";
/// 2.2.0 P1：`render` 参考环已安装、尚未收到输出回调首帧（AEC 以静音参考运行）。
pub const REASON_WAITING_FOR_RENDER: &str = "waiting-for-render";
/// 2.2.0 P1：`render` 参考随会话停止的统一终态原因（不残留 healthy）。
pub const REASON_RENDER_STOPPED: &str = "render-stopped";
/// 2.2.0 W3：`render` 输出流已启动但宽限期内没有任何参考帧（输出回调异常）→ 降级。
pub const REASON_RENDER_NO_FRAMES: &str = "render-no-frames";
/// 2.2.0 W3：`render` 输出流启动失败（无输出设备/设备被独占等）→ 降级。
pub const REASON_RENDER_STREAM_FAILED: &str = "render-stream-failed";
/// 2.2.0 W3：下行关闭（`downlink=false`）时 render 永不产出参考帧 → 等价无帧，降级。
pub const REASON_RENDER_DOWNLINK_OFF: &str = "render-downlink-disabled";
/// 显式 `device` 但端点回环尚未接线/启动。
pub const REASON_DEVICE_NOT_STARTED: &str = "device-loopback-not-started";
/// T-AUD-01：运行中热切换显式关闭参考（区别于 env 关闭；语义同为「显式关闭，非降级」）。
pub const REASON_DISABLED_BY_REQUEST: &str = "disabled-by-request";
/// S2：端点回环打开失败（含共享模式受限/端点被独占）。
pub const REASON_DEVICE_OPEN_FAILED: &str = "device-loopback-open-failed";
/// S2：本机没有可用的渲染端点。
pub const REASON_DEVICE_NO_ENDPOINT: &str = "device-loopback-no-endpoint";
pub const REASON_DEFAULT: &str = "";

/// 一级尝试记录（attempts）：S1 先提供数据结构与几个关键落点，S3 状态机全量填。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefAttempt {
    /// env 最初请求的源（降级后仍保留，用于解释「为什么退到 off」）。
    pub requested: AecRefSource,
    /// 本次实际尝试的源。
    pub source: AecRefSource,
    pub ok: bool,
    pub reason: String,
    pub elapsed_ms: u64,
}

impl RefAttempt {
    pub fn ok(source: AecRefSource, elapsed_ms: u64) -> Self {
        Self {
            requested: source,
            source,
            ok: true,
            reason: REASON_DEFAULT.to_string(),
            elapsed_ms,
        }
    }

    pub fn failed(source: AecRefSource, reason: impl Into<String>, elapsed_ms: u64) -> Self {
        Self {
            requested: source,
            source,
            ok: false,
            reason: reason.into(),
            elapsed_ms,
        }
    }

    /// 带「原始请求」的失败尝试（状态机降级用：requested 保持不变，source=失败的那一级）。
    pub fn failed_with_requested(
        requested: AecRefSource,
        source: AecRefSource,
        reason: impl Into<String>,
        elapsed_ms: u64,
    ) -> Self {
        Self {
            requested,
            source,
            ok: false,
            reason: reason.into(),
            elapsed_ms,
        }
    }
}

fn config(
    source: AecRefSource,
    requested: AecRefSource,
    reason: &str,
) -> AecRefConfig {
    AecRefConfig {
        source,
        requested,
        reason: reason.to_string(),
    }
}

/// 解析 `RRT_NAE_AEC_REF`；缺省（未设/空白）与 `auto` 按 **`render`**（2.2.0 §4.4 默认参考源），
/// 无帧时由看门狗降 `process-loopback`（`=M2/M3 的 r2`）→ `off`。
pub fn parse_aec_ref_env(raw: Option<&str>) -> AecRefConfig {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        // 2.2.0 W3：默认参考源 = render（自产 master mix），不再默认 WASAPI 进程回环。
        None => config(AecRefSource::Render, AecRefSource::Render, REASON_DEFAULT),
        Some(v) => match v.to_ascii_lowercase().as_str() {
            // auto = 默认链（render → process-loopback → off），绝不静默降 device。
            "auto" | "render" | "self-render" | "self" => {
                config(AecRefSource::Render, AecRefSource::Render, REASON_DEFAULT)
            }
            // 显式进程回环 / legacy 别名（r2=M2/M3 历史名，r1=DES 旧编号）。
            "process-loopback" | "process" | "r2" | "r1" => config(
                AecRefSource::ProcessLoopback,
                AecRefSource::ProcessLoopback,
                REASON_DEFAULT,
            ),
            // 端点回环只在显式 device 时启用（auto 绝不静默降级到它）。
            "device" | "device-loopback" => config(
                AecRefSource::DeviceLoopback,
                AecRefSource::DeviceLoopback,
                REASON_DEFAULT,
            ),
            "off" | "0" | "false" | "none" => {
                config(AecRefSource::Off, AecRefSource::Off, REASON_DISABLED_BY_ENV)
            }
            _ => config(AecRefSource::Off, AecRefSource::Off, REASON_INVALID_ENV),
        },
    }
}

/// 运行时状态快照（napi 导出用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AecRefSnapshot {
    pub source: AecRefSource,
    pub reason: String,
    pub loopback_device: Option<String>,
    /// S2 端点回环的设备类型：`speaker|headset|bt`（进程回环/off 为 None）。
    pub device_type: Option<String>,
    pub render_mix_ok: bool,
    pub foreign_audio: bool,
    /// 实际源弱于 env 请求（落 off）或本身是降级级（device-loopback 恒 true）。
    pub degraded: bool,
}

impl AecRefSnapshot {
    /// 显式关闭/正常停止：不构成降级。
    pub fn off(reason: &str) -> Self {
        Self {
            source: AecRefSource::Off,
            reason: reason.to_string(),
            loopback_device: None,
            device_type: None,
            render_mix_ok: false,
            foreign_audio: false,
            degraded: false,
        }
    }

    /// 目标源不可用而落到 `off`：降级必须显式标记（`degraded=true`）。
    pub fn degraded_off(reason: &str) -> Self {
        Self {
            degraded: true,
            ..Self::off(reason)
        }
    }

    /// 2.2.0 P1：`render` 参考环已安装、等待输出回调首帧。
    pub fn render_waiting() -> Self {
        Self {
            source: AecRefSource::Render,
            reason: REASON_WAITING_FOR_RENDER.to_string(),
            loopback_device: None,
            device_type: None,
            render_mix_ok: false,
            foreign_audio: false,
            degraded: false,
        }
    }

    /// 2.2.0 P1：`render` 参考已收到输出帧（健康）。
    pub fn render_active() -> Self {
        Self {
            source: AecRefSource::Render,
            reason: REASON_DEFAULT.to_string(),
            loopback_device: None,
            device_type: None,
            render_mix_ok: true,
            foreign_audio: false,
            degraded: false,
        }
    }

    /// 端点回环（degraded 级）快照：即使工作正常也标 degraded（参考含其它应用音频）。
    pub fn device(source_device: Option<String>, device_type: Option<String>) -> Self {
        Self {
            source: AecRefSource::DeviceLoopback,
            reason: REASON_DEFAULT.to_string(),
            loopback_device: source_device,
            device_type,
            render_mix_ok: true,
            foreign_audio: false,
            degraded: true,
        }
    }
}

/// 硬规则校验：`reason == ""` ⇔ 健康；`render_mix_ok == false` ⇒ `reason` 非空。
/// （生产路径由门禁脚本/单测断言；此处保留为可复用断言函数。）
#[allow(dead_code)]
pub fn snapshot_is_explainable(snap: &AecRefSnapshot) -> bool {
    if snap.render_mix_ok {
        true
    } else {
        !snap.reason.is_empty()
    }
}

static AEC_REF_STATE: Mutex<Option<AecRefSnapshot>> = Mutex::new(None);

/// 设置当前状态（开流/关流/降级后由采集线程写入；未开流时由 `refresh_skeleton()` 写）。
pub fn set_snapshot(snap: AecRefSnapshot) {
    if let Ok(mut guard) = AEC_REF_STATE.lock() {
        *guard = Some(snap);
    }
}

pub fn snapshot() -> Option<AecRefSnapshot> {
    AEC_REF_STATE.lock().ok().and_then(|g| g.clone())
}

// ---- env 最初请求的源（供 naeAecRefStatus().requested 解释「实际落点为何不是请求级」）----
//
// snapshot 只描述「实际落点」；requested 保留 env 解析的目标源，用于状态/attempts 解释。
static REQUESTED_SOURCE: Mutex<AecRefSource> = Mutex::new(AecRefSource::Off);

fn set_requested(source: AecRefSource) {
    if let Ok(mut guard) = REQUESTED_SOURCE.lock() {
        *guard = source;
    }
}

/// 当前会话 env 请求的参考源（未解析前为 `off`）。
pub fn requested() -> AecRefSource {
    REQUESTED_SOURCE
        .lock()
        .map(|g| *g)
        .unwrap_or(AecRefSource::Off)
}

/// M6（reviewer）：capture 启动时按本次会话选择的参考源回写 `requested`，
/// 保证 `naeAecRefStatus().requested` 不跨会话残留上一次会话的 Off/旧值。
pub fn begin_session_request(source: AecRefSource) {
    set_requested(source);
}

// ---- 2.2.0 P1：render 参考生命周期（capture 安装 → render 首帧 → 停止）----

/// capture 启动 `render` 参考会话时调用：声明 requested 并进入 waiting（不伪报健康）。
pub fn mark_render_waiting() {
    set_requested(AecRefSource::Render);
    set_snapshot(AecRefSnapshot::render_waiting());
    record_attempt(RefAttempt::ok(AecRefSource::Render, 0));
}

/// render 输出回调首次成功写入参考帧后调用（幂等：已 active 时不重复记录）。
pub fn mark_render_active() {
    let already = snapshot()
        .map(|s| s.source == AecRefSource::Render && s.render_mix_ok)
        .unwrap_or(false);
    set_snapshot(AecRefSnapshot::render_active());
    if !already {
        record_attempt(RefAttempt::ok(AecRefSource::Render, 0));
    }
}

/// 会话停止/切源：若本次会话请求或曾生效 render，置 `off`/`render-stopped` 并清 requested。
pub fn mark_render_stopped() {
    let was_render = requested() == AecRefSource::Render
        || snapshot()
            .map(|s| s.source == AecRefSource::Render)
            .unwrap_or(false);
    set_requested(AecRefSource::Off);
    if was_render {
        set_snapshot(AecRefSnapshot::off(REASON_RENDER_STOPPED));
    }
}

// ---- attempts：本次会话尝试过的参考源/结果/耗时（S3 状态机与状态导出共用）----
//
// 与快照分开存：快照每秒被健康窗口刷新，attempts 是会话级诊断日志，不能随快照被覆盖。
// 只保留最近 `ATTEMPTS_MAX` 条，避免长会话无限增长。
static REF_ATTEMPTS: Mutex<Vec<RefAttempt>> = Mutex::new(Vec::new());
const ATTEMPTS_MAX: usize = 16;

/// 记录一次尝试（成功或失败）。失败必须带 reason（不静默）。
pub fn record_attempt(attempt: RefAttempt) {
    if let Ok(mut guard) = REF_ATTEMPTS.lock() {
        guard.push(attempt);
        let overflow = guard.len().saturating_sub(ATTEMPTS_MAX);
        if overflow > 0 {
            guard.drain(..overflow);
        }
    }
}

/// 当前会话的 attempts 快照（顺序：尝试先后）。
pub fn attempts() -> Vec<RefAttempt> {
    REF_ATTEMPTS
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default()
}

/// 清空 attempts（会话重建/重启重探时调用）。
pub fn reset_attempts() {
    if let Ok(mut guard) = REF_ATTEMPTS.lock() {
        guard.clear();
    }
}

// ---- M4 S3：三级回退状态机（只降不升；auto 策略不静默降 device）----

/// 级别顺序：render → process-loopback → device-loopback → off。
fn source_level(source: AecRefSource) -> u8 {
    match source {
        AecRefSource::Render => 0,
        AecRefSource::ProcessLoopback => 1,
        AecRefSource::DeviceLoopback => 2,
        AecRefSource::Off => 3,
    }
}

/// 一次会话的参考源回退状态机。
///
/// 策略（M4 增量 v0.2 §2 + 2.2.0 §4.4）：
/// - `auto`/缺省/显式 `render`：render → process-loopback → Off（绝不静默降 device）；
/// - 显式 `process`/legacy（r2/r1）：process-loopback，失败直接 Off；
/// - 显式 `device`：device-loopback（降级级），失败落 Off；
/// - 显式 off/非法值（含已删除的 tap）：Off。
///
/// 约束：`demote()` 只会让级别变弱（source_level 单调增），最多降两次（render→process→off），
/// 且 Off 之后不再产生新等级，因此「一次会话只降不升、无重复降级、无死循环」由类型/单测共同保证。
#[derive(Debug, Clone)]
pub struct RefStateMachine {
    requested: AecRefSource,
    current: AecRefSource,
    attempts: Vec<RefAttempt>,
    demotions: u32,
}

impl RefStateMachine {
    /// 由 env 值构造（不探测硬件；探测由调用方执行后 record/demote）。
    pub fn from_env(raw: Option<&str>) -> Self {
        let cfg = parse_aec_ref_env(raw);
        Self {
            requested: cfg.requested,
            current: cfg.source,
            attempts: Vec::new(),
            demotions: 0,
        }
    }

    pub fn requested(&self) -> AecRefSource {
        self.requested
    }

    pub fn current(&self) -> AecRefSource {
        self.current
    }

    pub fn is_off(&self) -> bool {
        self.current == AecRefSource::Off
    }

    /// 降级次数（会话内；用于状态导出与「无重复降级」断言）。
    pub fn demotions(&self) -> u32 {
        self.demotions
    }

    pub fn attempts(&self) -> &[RefAttempt] {
        &self.attempts
    }

    /// 记录一次尝试结果。返回 `true` 表示本会话定格在当前级（不升级）。
    pub fn record(&mut self, attempt: RefAttempt) -> bool {
        let ok = attempt.ok;
        self.attempts.push(attempt);
        ok
    }

    /// 当前级失败：只降一级（render→process-loopback、process→off、device→off），
    /// 返回降级后的源。
    ///
    /// 已在 Off 时返回 `None`（不再产生新尝试/降级，防重复降级与死循环）。
    pub fn demote(&mut self, reason: impl Into<String>, elapsed_ms: u64) -> Option<AecRefSource> {
        if self.current == AecRefSource::Off {
            return None;
        }
        let failed = self.current;
        self.attempts.push(RefAttempt::failed_with_requested(
            self.requested,
            failed,
            reason,
            elapsed_ms,
        ));
        // 只降不升：下一级必须严格弱于当前级（2.2.0 W3：render 的唯一弱级是进程回环）。
        let next = match failed {
            AecRefSource::Render => AecRefSource::ProcessLoopback,
            AecRefSource::ProcessLoopback
            | AecRefSource::DeviceLoopback
            | AecRefSource::Off => AecRefSource::Off,
        };
        debug_assert!(source_level(next) > source_level(failed));
        self.current = next;
        self.demotions += 1;
        Some(next)
    }
}

/// 按 env 与平台给出「目标 + 可解释的现状」，并缓存为初始快照。
///
/// 注意：真正开流由 `aec_ref_win::ensure_started()` 完成；本函数只回答
/// 「目标是什么 + 采集还没起来时怎么解释」，绝不谎报「已启用」。
pub fn refresh_skeleton(env_value: Option<&str>) -> AecRefSnapshot {
    let cfg = parse_aec_ref_env(env_value);
    set_requested(cfg.requested);
    let snap = match cfg.source {
        // 2.2.0 P1：render 参考由 capture 安装参考环、输出回调写入；未启动时显式 waiting。
        AecRefSource::Render => AecRefSnapshot::render_waiting(),
        AecRefSource::ProcessLoopback => {
            if !process_tree_loopback_supported() {
                AecRefSnapshot::degraded_off(REASON_PROCESS_TREE_UNSUPPORTED)
            } else {
                AecRefSnapshot {
                    source: AecRefSource::Off,
                    reason: REASON_NOT_STARTED.to_string(),
                    degraded: true,
                    ..AecRefSnapshot::off(REASON_NOT_STARTED)
                }
            }
        }
        AecRefSource::DeviceLoopback => {
            if !process_tree_loopback_supported() {
                AecRefSnapshot::degraded_off(REASON_PROCESS_TREE_UNSUPPORTED)
            } else {
                AecRefSnapshot::degraded_off(REASON_DEVICE_NOT_STARTED)
            }
        }
        AecRefSource::Off => {
            // 显式 off / 非法值：不标记降级；但「请求 process/device 却落 off」属于降级。
            if cfg.requested == AecRefSource::Off {
                AecRefSnapshot::off(&cfg.reason)
            } else {
                AecRefSnapshot::degraded_off(&cfg.reason)
            }
        }
    };
    // attempts：把「env 请求 → 实际落点」记一条，非法/未实现路径也能解释。
    record_attempt(RefAttempt::failed(
        cfg.requested,
        format!("{} (requested={})", snap.reason, cfg.requested.as_str()),
        0,
    ));
    set_snapshot(snap.clone());
    snap
}

/// 进程树回环平台前提：Windows 10 2004+（build ≥ 19041）。
///
/// 版本判定统一由 `aec_ref_win::windows_build()`（RtlGetVersion）负责，避免两处口径分叉；
/// 非 Windows 平台不可用。
#[cfg(windows)]
pub fn process_tree_loopback_supported() -> bool {
    super::aec_ref_win::process_tree_loopback_supported()
}

/// 非 Windows：进程回环不可用（M4 只在 Windows 客户端交付）。
#[cfg(not(windows))]
pub fn process_tree_loopback_supported() -> bool {
    false
}

/// 端点回环（`device-loopback`）平台前提：与进程回环同一套 WASAPI/Windows 版本门槛。
pub fn device_loopback_supported() -> bool {
    process_tree_loopback_supported()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// M6：会话启动（process/device/off）后 requested 必须与本次会话选择一致，
    /// 不得残留上一会话的旧值（reviewer 指出状态语义缺陷）。
    #[test]
    fn session_start_syncs_requested_for_non_tap_sources() {
        // 本用例读写全局 requested/snapshot，必须与其它 NAE 全局态用例串行。
        let _g = crate::nae::test_guard::lock();
        // 模拟上一会话 render 残留。
        mark_render_waiting();
        assert_eq!(requested(), AecRefSource::Render);
        begin_session_request(AecRefSource::ProcessLoopback);
        assert_eq!(requested(), AecRefSource::ProcessLoopback);
        begin_session_request(AecRefSource::DeviceLoopback);
        assert_eq!(requested(), AecRefSource::DeviceLoopback);
        begin_session_request(AecRefSource::Off);
        assert_eq!(requested(), AecRefSource::Off);
    }
    fn parse(raw: &str) -> AecRefConfig {
        parse_aec_ref_env(Some(raw))
    }

    #[test]
    fn env_default_is_render() {
        // 2.2.0 W3 §4.4：默认参考源 = render（自产 master mix）。
        let d = parse_aec_ref_env(None);
        assert_eq!(d.source, AecRefSource::Render);
        assert_eq!(d.requested, AecRefSource::Render);
        assert!(d.reason.is_empty());

        let blank = parse_aec_ref_env(Some("   "));
        assert_eq!(blank.source, AecRefSource::Render);
        assert!(blank.reason.is_empty());
    }

    #[test]
    fn env_auto_and_render_aliases_map_to_render() {
        for v in ["auto", "render", "self", " SELF-RENDER "] {
            let cfg = parse(v);
            assert_eq!(cfg.source, AecRefSource::Render, "env={v} 必须映射到 render");
            assert_eq!(cfg.requested, AecRefSource::Render);
            assert!(cfg.reason.is_empty(), "env={v} 健康路径 reason 必须为空");
        }
    }

    #[test]
    fn env_legacy_aliases_map_to_process_loopback() {
        for v in ["r2", "r1", " R2 ", "process", "process-loopback"] {
            let cfg = parse(v);
            assert_eq!(
                cfg.source,
                AecRefSource::ProcessLoopback,
                "env={v} 必须映射到 process-loopback"
            );
            assert_eq!(cfg.requested, AecRefSource::ProcessLoopback);
            assert!(cfg.reason.is_empty(), "env={v} 健康路径 reason 必须为空");
        }
    }

    #[test]
    fn env_device_is_explicit_only() {
        for v in ["device", "device-loopback", " DEVICE "] {
            let cfg = parse(v);
            assert_eq!(cfg.source, AecRefSource::DeviceLoopback, "env={v}");
            assert!(cfg.reason.is_empty());
        }
        // auto/缺省绝不静默落到 device（v0.2 裁决）。
        assert_ne!(
            parse_aec_ref_env(None).source,
            AecRefSource::DeviceLoopback,
            "auto 不得静默降 device"
        );
        assert_ne!(parse("auto").source, AecRefSource::DeviceLoopback);
    }

    #[test]
    fn env_render_selects_self_render_source() {
        for v in ["render", "self", " SELF-RENDER "] {
            let cfg = parse(v);
            assert_eq!(cfg.source, AecRefSource::Render, "env={v}");
            assert_eq!(cfg.requested, AecRefSource::Render);
            assert_eq!(cfg.reason, REASON_DEFAULT);
        }
        assert_eq!(AecRefSource::Render.as_str(), "render");
        assert!(AecRefSource::Render.is_implemented());
    }

    #[test]
    fn render_lifecycle_is_waiting_then_active_then_stopped() {
        let _g = crate::nae::test_guard::lock();
        reset_attempts();
        mark_render_waiting();
        assert_eq!(requested(), AecRefSource::Render);
        let waiting = snapshot().expect("snapshot");
        assert_eq!(waiting.source, AecRefSource::Render);
        assert!(!waiting.render_mix_ok, "首帧前不得伪报健康");
        assert_eq!(waiting.reason, REASON_WAITING_FOR_RENDER);
        assert!(snapshot_is_explainable(&waiting));
        // 首个输出帧后转健康
        mark_render_active();
        let active = snapshot().expect("snapshot");
        assert!(active.render_mix_ok);
        assert_eq!(active.reason, "");
        assert!(!active.degraded);
        // 停止后统一收口，不残留 healthy
        mark_render_stopped();
        assert_eq!(requested(), AecRefSource::Off);
        let stopped = snapshot().expect("snapshot");
        assert_eq!(stopped.source, AecRefSource::Off);
        assert!(!stopped.render_mix_ok);
        assert_eq!(stopped.reason, REASON_RENDER_STOPPED);
    }

    #[test]
    fn env_tap_is_invalid_after_w3_removal() {
        // 2.2.0 W3：playback-tap 通路整体删除——旧 env 值按非法值落 off 并显式报 invalid-env。
        for v in ["tap", "playback-tap"] {
            let cfg = parse(v);
            assert_eq!(cfg.source, AecRefSource::Off, "env={v}");
            assert_eq!(cfg.reason, REASON_INVALID_ENV, "env={v}");
        }
    }

    #[test]
    fn env_off_and_invalid_are_explainable() {
        for v in ["off", "0", "false", "none", " OFF "] {
            let cfg = parse(v);
            assert_eq!(cfg.source, AecRefSource::Off, "env={v}");
            assert_eq!(cfg.reason, REASON_DISABLED_BY_ENV);
        }
        let bad = parse("megaphone");
        assert_eq!(bad.source, AecRefSource::Off);
        assert_eq!(bad.reason, REASON_INVALID_ENV);
        assert!(!bad.reason.is_empty());
    }

    #[test]
    fn source_str_mapping_is_canonical() {
        assert_eq!(AecRefSource::Render.as_str(), "render");
        assert_eq!(AecRefSource::ProcessLoopback.as_str(), "process-loopback");
        assert_eq!(AecRefSource::DeviceLoopback.as_str(), "device-loopback");
        assert_eq!(AecRefSource::Off.as_str(), "off");
    }

    #[test]
    fn snapshot_rule_render_mix_false_requires_reason() {
        assert!(snapshot_is_explainable(&AecRefSnapshot::off("x")));
        assert!(!snapshot_is_explainable(&AecRefSnapshot::off("")));
        assert!(snapshot_is_explainable(&AecRefSnapshot {
            source: AecRefSource::ProcessLoopback,
            reason: String::new(),
            loopback_device: Some("default".into()),
            device_type: None,
            render_mix_ok: true,
            foreign_audio: false,
            degraded: false,
        }));
    }

    #[test]
    fn skeleton_never_claims_healthy_when_unwired() {
        let _g = crate::nae::test_guard::lock();
        reset_attempts();
        let snap = refresh_skeleton(Some("r2"));
        assert!(!snap.render_mix_ok);
        assert!(!snap.reason.is_empty());
        assert!(snap.degraded, "目标源未起来必须标 degraded");
        assert!(snapshot_is_explainable(&snap));
        assert!(!attempts().is_empty(), "attempts 必须能解释当前落点");
        // 缓存生效
        assert_eq!(snapshot().map(|s| s.reason), Some(snap.reason));
    }

    #[test]
    fn skeleton_device_not_started_is_degraded() {
        let _g = crate::nae::test_guard::lock();
        let snap = refresh_skeleton(Some("device"));
        assert!(!snap.render_mix_ok);
        assert!(snap.degraded, "device-loopback 恒为降级级");
        assert!(snapshot_is_explainable(&snap));
        assert!(
            snap.reason.contains("device-loopback"),
            "原因需可区分设备回环路径: {}",
            snap.reason
        );
    }

    #[test]
    fn skeleton_off_propagates_reason() {
        let _g = crate::nae::test_guard::lock();
        let snap = refresh_skeleton(Some("nonsense"));
        assert_eq!(snap.source, AecRefSource::Off);
        assert_eq!(snap.reason, REASON_INVALID_ENV);
        assert!(!snap.degraded, "显式关闭/非法值不是降级");
    }

    #[test]
    fn device_snapshot_is_always_degraded() {
        let _g = crate::nae::test_guard::lock();
        let snap = AecRefSnapshot::device(Some("扬声器 (Realtek)".into()), Some("speaker".into()));
        assert_eq!(snap.source, AecRefSource::DeviceLoopback);
        assert!(snap.degraded, "端点回环参考含其它应用音频，ERLE 不可全信");
        assert!(snap.render_mix_ok);
        assert!(snap.reason.is_empty());
    }

    // ---- S3：三级回退状态机（失败注入；不依赖真机）----

    #[test]
    fn state_machine_auto_never_demotes_to_device() {
        // 2.2.0 W3：auto 默认 render → 无帧降 process-loopback → 再失败 off；绝不降 device。
        let mut sm = RefStateMachine::from_env(Some("auto"));
        assert_eq!(sm.current(), AecRefSource::Render);
        assert_eq!(
            sm.demote(REASON_RENDER_NO_FRAMES, 1500),
            Some(AecRefSource::ProcessLoopback),
            "render 只允许降到 process-loopback"
        );
        // 注入「进程回环不可用」
        let next = sm.demote("process-tree-unsupported", 3);
        assert_eq!(next, Some(AecRefSource::Off), "process 只允许降到 off");
        assert!(sm.is_off());
        assert!(
            !sm.attempts()
                .iter()
                .any(|a| a.source == AecRefSource::DeviceLoopback),
            "auto 不得静默降 device"
        );
        assert_eq!(sm.demotions(), 2);
    }

    #[test]
    fn state_machine_explicit_device_fails_to_off() {
        let mut sm = RefStateMachine::from_env(Some("device"));
        assert_eq!(sm.current(), AecRefSource::DeviceLoopback);
        assert_eq!(sm.requested(), AecRefSource::DeviceLoopback);
        assert_eq!(sm.demote("device-loopback-no-endpoint", 12), Some(AecRefSource::Off));
        assert!(sm.is_off());
        assert_eq!(sm.demotions(), 1);
    }

    #[test]
    fn state_machine_device_failure_reasons_are_explainable() {
        // S3 失败注入矩阵（不依赖真机）：独占 / 无端点 / 格式不支持 / 采集中断
        // 全部只降一级 device→off，且每级 reason 非空、可从前缀归因。
        for reason in [
            "device-loopback-no-endpoint",
            "device-loopback-open-failed-exclusive",
            "device-loopback-format-unsupported",
            "device-loopback-capture-stopped",
        ] {
            let mut sm = RefStateMachine::from_env(Some("device"));
            assert_eq!(sm.demote(reason, 5), Some(AecRefSource::Off), "reason={reason}");
            let last = sm.attempts().last().expect("必须记录失败尝试");
            assert!(!last.ok);
            assert_eq!(last.source, AecRefSource::DeviceLoopback);
            assert!(
                last.reason.starts_with("device-loopback-"),
                "reason={}",
                last.reason
            );
            assert_eq!(last.elapsed_ms, 5);
            assert_eq!(sm.demotions(), 1, "每次会话最多一次降级");
        }
    }

    #[test]
    fn state_machine_default_chain_records_reasons_per_level() {
        let mut sm = RefStateMachine::from_env(None); // 缺省 = render
        assert_eq!(sm.current(), AecRefSource::Render);
        assert_eq!(
            sm.demote(REASON_RENDER_NO_FRAMES, 1500),
            Some(AecRefSource::ProcessLoopback)
        );
        assert_eq!(
            sm.demote("process-tree-unsupported", 2),
            Some(AecRefSource::Off)
        );
        let attempts = sm.attempts();
        assert_eq!(attempts.len(), 2);
        assert_eq!(attempts[0].source, AecRefSource::Render);
        assert_eq!(attempts[0].reason, REASON_RENDER_NO_FRAMES);
        assert_eq!(attempts[1].source, AecRefSource::ProcessLoopback);
        assert_eq!(attempts[1].reason, "process-tree-unsupported");
        assert!(
            attempts.iter().all(|a| !a.reason.is_empty()),
            "每级 reason 必须非空"
        );
    }

    #[test]
    fn state_machine_explicit_render_shares_default_chain() {
        let mut sm = RefStateMachine::from_env(Some("render"));
        assert_eq!(sm.current(), AecRefSource::Render);
        assert_eq!(
            sm.demote(REASON_RENDER_STREAM_FAILED, 0),
            Some(AecRefSource::ProcessLoopback)
        );
        assert_eq!(sm.requested(), AecRefSource::Render, "requested 保留最初请求级");
    }

    #[test]
    fn state_machine_only_descends_and_never_repeats() {
        let mut sm = RefStateMachine::from_env(Some("process-loopback"));
        assert_eq!(sm.demote("a", 0), Some(AecRefSource::Off));
        // 第二次降级必须是 None（无重复降级/无死循环）
        assert_eq!(sm.demote("b", 0), None);
        assert_eq!(sm.demotions(), 1);
        assert!(
            source_level(sm.current()) > source_level(AecRefSource::ProcessLoopback),
            "只降不升"
        );
    }

    #[test]
    fn state_machine_tap_env_is_off() {
        // 2.2.0 W3：tap 已删除 → env 直接落 Off（非法值），状态机也不再尝试任何 tap 级。
        let sm = RefStateMachine::from_env(Some("tap"));
        assert_eq!(sm.current(), AecRefSource::Off);
        assert_eq!(sm.requested(), AecRefSource::Off);
        let bad = RefStateMachine::from_env(Some("nonsense"));
        assert_eq!(bad.current(), AecRefSource::Off);
    }

    #[test]
    fn state_machine_restart_reprobes_from_requested_level() {
        let mut first = RefStateMachine::from_env(Some("auto"));
        first.demote(REASON_RENDER_NO_FRAMES, 0);
        first.demote("failed", 0);
        assert!(first.is_off());
        // 会话重建 = 新状态机：重新从 render 探测（不继承上一会话的降级）
        let second = RefStateMachine::from_env(Some("auto"));
        assert_eq!(second.current(), AecRefSource::Render);
        assert_eq!(second.demotions(), 0);
    }

    #[test]
    fn state_machine_records_attempts_for_export() {
        let mut sm = RefStateMachine::from_env(Some("auto"));
        assert!(sm.record(RefAttempt::ok(AecRefSource::ProcessLoopback, 7)));
        assert_eq!(sm.attempts().len(), 1);
        assert!(sm.attempts()[0].ok);
        assert_eq!(sm.attempts()[0].elapsed_ms, 7);
        assert!(!sm.record(RefAttempt::failed(
            AecRefSource::ProcessLoopback,
            "loopback-open-failed-exclusive",
            9
        )));
        assert_eq!(sm.attempts().len(), 2);
    }
}
