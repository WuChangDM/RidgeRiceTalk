/**
 * T28 原生语音发布编排器（DES-20261001-01 §13.4）
 *
 * 2.2.0 删旧线：legacy 采集链路（audio-processor .node → JS 泵 readOutput →
 * pushVoicePcm）已整体移除；本编排器只保留 **NAE 会话路径**（Rust 内自采自发，
 * native-screenshare .node 的 nae* 入口）。旧 legacy 字段/接口为兼容测试保留语义：
 * `NativeVoiceModules.audio` 恒为 null，legacy 启动路径永不真正可达。
 *
 * 状态机核心在 ./nativeVoiceState（纯函数、单测覆盖）；本文件负责：
 * - NAE 模块加载探测 + 采集自检（capability 事件来源）
 * - 静音（setPaused：NAE 停/启引擎实现，不再发布任何帧）
 * - 周期 stats 采集 + 回调（IPC onStats 的数据源）
 * - 运行期失败检测（nae_stats 的 running/lastError/connected）
 */

import type { NativeVoiceEvent, NativeVoiceState } from './nativeVoiceState'
import {
  describeNativeVoice,
  INITIAL_NATIVE_VOICE_STATE,
  reduceNativeVoice,
} from './nativeVoiceState'
import type {
  ActiveAecSource,
  OwnerDecision,
  SwitchMode,
  SwitchPlan,
  VoiceOwner,
  VoicePhase,
} from './nativeVoiceOwner'
import {
  applySwitchPlan as computeSwitchPlan,
  decideOwner,
  SWITCH_REASON,
} from './nativeVoiceOwner'
import {
  naeModuleAvailable,
  probeNae,
  readNaeAecSource,
  readNaeStats,
  setNaeAecRef,
  setNaeUplinkMuted,
  startNae,
  stopNae,
} from './nativeVoiceNae'
import type { NaeStartOptionsLike } from './nativeVoiceNae'

/** 状态轮询周期（stats + 失败检测） */
const STATS_INTERVAL_MS = 1000
/** NAE 启动宽限：start 返回后 Rust 侧建连期间 running 可能仍为 false。 */
const NAE_HEALTH_GRACE_MS = 3000

export interface NativeVoiceModules {
  /** @deprecated 2.2.0 删旧线：audio-processor 已移除，恒为 null（legacy 采集线退役）。 */
  audio: any | null
  /** native-screenshare .node（NAE：naeStartCapture/naeStats/...；voice-publish 仅 Rust 侧自用） */
  share: any | null
}

/** native-screenshare 发布统计（Rust `voice_publish_stats` 经 napi-rs 导出为 camelCase）。 */
export interface NativeVoicePublishStats {
  /** M5：Rust/NAE 侧当前 AEC 参考源（M4 canonical；旧 .node 无此字段）。 */
  activeSource?: string
  /** M5：引擎切换中标记（stop→start 过渡窗口；旧 .node 无此字段）。 */
  engineSwitching?: boolean
  running?: boolean
  connected?: boolean
  publishedFrames?: number
  droppedChunks?: number
  durationMs?: number
  lastError?: string | null
  /** M2-7：Rust 侧实际在跑的发布实现；旧 .node 无此字段（由 JS 侧兜底推导）。 */
  activeEngine?: string
}

/**
 * 读取原生发布统计（task-73）。
 *
 * napi-rs 默认把 Rust 的 `voice_publish_stats`（native-screenshare/src/voice.rs:325）
 * 导出成 camelCase `voicePublishStats`；历史实现按 snake_case 调用，导致 `pub` 恒 null
 * → getStatus 永远 running:false/connected:false，发布中途断连无法回退 WebRTC（静默失声）。
 * 这里优先 camelCase、回退 snake_case 兼容旧 .node 产物；函数缺失或抛错统一返回 null。
 */
export function readVoicePublishStats(share: any): NativeVoicePublishStats | null {
  if (!share) return null
  try {
    const fn = share.voicePublishStats ?? share.voice_publish_stats
    if (typeof fn !== 'function') return null
    const stats = fn()
    return stats && typeof stats === 'object' ? (stats as NativeVoicePublishStats) : null
  } catch {
    return null
  }
}

export interface NativeVoiceStartOptions {
  url: string
  token: string
  identity: string
  /**
   * 采集设备名（cpal/WASAPI friendly name）。2.2.0 W3 起 renderer 必须先把浏览器
   * `deviceId` 解析成 label 再传；Rust 用名称精确匹配，找不到直接失败（不回退默认）。
   */
  deviceName?: string
  /** 初始静音（加入时 muted 状态透传） */
  paused?: boolean
  /**
   * P0-4：麦克风增益，单位 dB（-20..+12）。voiceStore 用 micVolumeToDb(micVolume)
   * 由 0–200% 滑块换算；旧字段 gain（0–2 线性倍率）已废弃，收到时按 20*log10 折算。
   */
  gainDb?: number
  /** @deprecated 用 gainDb；保留仅为兼容旧调用方（线性倍率 0–2） */
  gain?: number
  /**
   * P0-1：发布编码码率上限（bps）。未设时 Rust 侧按 48000 处理；
   * 非法值由 Rust `normalize_voice_options` clamp 到 8k..512k。
   */
  maxBitrate?: number
  /** P0-5：语音 profile 的 DTX（静音时不发包），默认 true */
  dtx?: boolean
  /** P0-7：NativeAudioSource 队列毫秒数，默认 20（原硬编码 50ms 固定延迟） */
  queueSizeMs?: number
  /** 2.2.0：下行输出设备名（cpal friendly name）；缺省 = 系统默认输出 */
  renderDeviceName?: string
  /** 2.2.0：是否启用下行播放（默认 true；capture-only 忽略） */
  downlink?: boolean
  /** 2.2.0：AEC 参考源（render|process-loopback|device-loopback|off）；缺省读 env/默认 render */
  aecRef?: string
  /**
   * P4-1 T-P41-03：是否订阅远端视频（透传 napi video_downlink；默认 false）。
   * nativeVideoV2（off|shadow|on）≠off 时由 voiceStore 传 true。
   */
  videoDownlink?: boolean
  /**
   * T-P42-05（DES-20261124-01）：E2EE 密钥（64 字符 hex，renderer PBKDF2 派生；
   * 透传 napi e2ee_key）。非空 = 加密房全轨加密会话；不传 = 明文房。
   */
  e2eeKey?: string
}

/** P0-4：增益下限/上限（与 renderer/lib/micGain.ts 保持一致，主进程二次 clamp） */
const MIC_GAIN_MIN_DB = -20
const MIC_GAIN_MAX_DB = 12
/** 软限幅拐点 -1 dBFS；超过后 tanh 压缩，|x|→∞ 趋近 0 dBFS 但不越界 */
const SOFT_LIMIT_KNEE = 0.891251

export function clampGainDb(db: number): number {
  if (!Number.isFinite(db)) return 0
  return Math.min(MIC_GAIN_MAX_DB, Math.max(MIC_GAIN_MIN_DB, Number(db)))
}

export function dbToLinear(db: number): number {
  return Math.pow(10, clampGainDb(db) / 20)
}

/** 记忆无关软限幅：-1 dBFS 以下线性，以上 tanh 压缩（替代原来的硬 clamp） */
export function softLimitSample(x: number): number {
  const a = Math.abs(x)
  if (a <= SOFT_LIMIT_KNEE) return x
  const head = 1 - SOFT_LIMIT_KNEE
  const y = SOFT_LIMIT_KNEE + head * Math.tanh((a - SOFT_LIMIT_KNEE) / head)
  return x < 0 ? -y : y
}


/** M1 影子模式开关：仅当环境变量 RRT_NAE 为 1/true 时读取 NAE 能力。 */
export function isNaeShadowEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.RRT_NAE ?? '').trim().toLowerCase()
  return v === '1' || v === 'true'
}

/**
 * M5-1b（D3）→ 2.2.0 删旧线：legacy 原生发布链路（audio-processor + voice-publish）
 * 已物理移除。此函数保留恒 false（历史 env 开关失效），调用点已删；留一个恒假
 * 实现是给旧测试/文档一个明确的「不再可达」信号，避免误开第二套采集。
 */
export function isLegacyDiagnosticEnabled(_env: NodeJS.ProcessEnv = process.env): boolean {
  return false
}

/** §8.7 failure matrix 的失败注入类型（M5-2 单测/C6 证据用，仅 RRT_NAE_TEST=1 生效）。 */
export type NaeFailureInjection = 'module-load' | 'capture' | 'publish' | 'timeout' | null

/**
 * 读取失败注入开关：仅在 `RRT_NAE_TEST=1` 时生效（生产零影响）。
 * `RRT_NAE_FAIL_INJECT` 支持 module-load|capture|publish|timeout（也接受 module-missing/
 * capture-failed/publish-failed/reconnect-timeout 别名）。
 */
export function readNaeFailureInjection(env: NodeJS.ProcessEnv = process.env): NaeFailureInjection {
  if ((env.RRT_NAE_TEST ?? '').trim() !== '1') return null
  const raw = (env.RRT_NAE_FAIL_INJECT ?? '').trim().toLowerCase()
  if (!raw) return null
  if (raw === 'module-load' || raw === 'module-missing' || raw === 'nae-module-missing') return 'module-load'
  if (raw === 'capture' || raw === 'capture-failed' || raw === 'capture-lost') return 'capture'
  if (raw === 'publish' || raw === 'publish-failed') return 'publish'
  if (raw === 'timeout' || raw === 'reconnect-timeout') return 'timeout'
  return null
}

/** NAE 影子探测结果（只读，不切换发布路径）。 */
export interface NaeShadowProbe {
  enabled: boolean
  supported: boolean
  version: string | null
  reason: string | null
}

/**
 * 影子模式：RRT_NAE 未设时直接返回 { enabled:false }，调用方无感；
 * 设了也只做能力读取，绝不切换采集/发布路径（真切换在 P1-5/P2）。
 */
export function probeNaeShadow(modules: NativeVoiceModules, env: NodeJS.ProcessEnv = process.env): NaeShadowProbe {
  if (!isNaeShadowEnabled(env)) return { enabled: false, supported: false, version: null, reason: null }
  const probe = (modules.share as any)?.naeProbe
  if (typeof probe !== 'function') {
    return { enabled: true, supported: false, version: null, reason: 'native-screenshare 未导出 naeProbe（旧产物）' }
  }
  try {
    const info = probe()
    return {
      enabled: true,
      supported: !!info?.enabled,
      version: typeof info?.version === 'string' ? info.version : null,
      reason: typeof info?.reason === 'string' ? info.reason : null,
    }
  } catch (e: any) {
    return { enabled: true, supported: false, version: null, reason: 'naeProbe 调用失败: ' + (e?.message || String(e)) }
  }
}

export interface NativeVoiceStats {
  running: boolean
  connected: boolean
  publishedFrames: number
  droppedChunks: number
  durationMs: number
  capture: { framesCaptured: number; blocksProcessed: number; overflows: number; underruns: number; callbackErrors: number } | null
  lastError: string | null
  /** M1 影子探测（仅 RRT_NAE 设了才出现，默认 undefined 不改变既有消费方） */
  naeShadow?: NaeShadowProbe
  /**
   * M2-7：当前实际在跑的发布实现。意图层 `status` 与实际链路必须能互相解释：
   * `activeEngine === 'none'` 时 `running` 必须为 false；`running` 为 true 时不得是 `none`。
   */
  activeEngine: 'legacy-native' | 'nae' | 'none'
  /** M5-1：AEC 参考源（M4 canonical；旧 .node/legacy 路径为 undefined） */
  activeSource?: ActiveAecSource
  /** M5-1：引擎切换中标记（stop→start 过渡窗口） */
  engineSwitching?: boolean
  /** 2.2.0 W3：下行输出流是否在跑（Rust 独占播放判定；旧产物恒 false） */
  renderRunning?: boolean
  /** 2.2.0 W3：已渲染帧数（>0 表示 Rust 已在出声） */
  renderFrames?: number
  /** T-P41-05 验收③：音频共存回归判读字段（rust nae_stats 直传；旧产物缺省 undefined→判读按 0） */
  renderUnderruns?: number
  downlinkTracks?: number
  downlinkFrames?: number
  downlinkDropped?: number
  mixerFrames?: number
  mixerUnderruns?: number
  /**
   * T-P42-05：E2EE 状态面（rust NaeStats.e2ee 透传；null = 明文会话/旧产物）。
   * 验收①「FrameCryptor Ok(JSONL)」在 main 层 onStats 推送里的取数点。
   */
  e2ee?: {
    enabled: boolean
    localState: string | null
    transitions: string[]
    lastStateAtMs: number
  } | null
  /** 编排器侧状态（reduceNativeVoice 产物） */
  status: NativeVoiceState['status']
  reason: string | null
  describe: string
}

/**
 * M2-7：把 Rust 的 `activeEngine` 归一化为三态（`nae` / `legacy-native` / `none`）。
 *
 * 旧 .node 无该字段时按 `running` 兜底：NAE 接管前跑起来的只能是 legacy 链路。
 * 未知值同样按 `running` 兜底——宁可承认「不知道谁在跑」，也不让未知引擎名静默透传给 UI。
 */
export function normalizeActiveEngine(
  pub: NativeVoicePublishStats | null | undefined,
): 'legacy-native' | 'nae' | 'none' {
  const raw = typeof pub?.activeEngine === 'string' ? pub.activeEngine : ''
  if (raw === 'nae' || raw === 'legacy-native' || raw === 'none') return raw
  return pub?.running ? 'legacy-native' : 'none'
}

/** M5-1：AEC 参考源 canonical 名（M4 冻结，不得改名为 r1/r2 旧别名）。 */
const ACTIVE_AEC_SOURCES: readonly ActiveAecSource[] = [
  'render',
  'process-loopback',
  'device-loopback',
  'off',
]

/** 把 Rust/NAE 侧的 source 字符串归一化为 canonical；未知/缺省返回 undefined（不猜）。 */
export function normalizeActiveSource(raw: unknown): ActiveAecSource | undefined {
  return ACTIVE_AEC_SOURCES.find((s) => s === raw)
}

export interface OrchestratorDeps {
  /** 模块解析器（每次调用重试，允许 .node 晚于编排器就绪） */
  resolveModules: () => NativeVoiceModules
  /** 状态/统计回调（main → renderer onStats 推送） */
  onStats?: (stats: NativeVoiceStats) => void
  /** 状态变更回调（编排器把归约后的状态告知调用方，如 voiceStore toast） */
  onStateChange?: (state: NativeVoiceState, prev: NativeVoiceState) => void
  /** 诊断日志 */
  log?: (msg: string) => void
  /** M5-1 / 2.2.0 W2：nativeAudioMode 二态提供方；缺省按 switchOn 意图推导（on/off）。 */
  getSwitchMode?: () => SwitchMode
}

/** M5-1 引擎状态快照（startNativeSession/stopNativeSession/getEngineState 接口族，M5-2 复用）。 */
export interface NativeVoiceEngineState {
  /** 判定出的 voice 连接 owner（nae | renderer，D1）。 */
  owner: VoiceOwner
  /** owner=renderer 的具体原因；nae 时为空串（健康）。 */
  reason: string
  /** M5 会话阶段（与既有四态映射，§8.2）。 */
  phase: VoicePhase
  /** 当前 nativeAudioMode 开关模式（二态）。 */
  switchMode: SwitchMode
  /** 实际在跑的发布实现。 */
  activeEngine: 'legacy-native' | 'nae' | 'none'
  /** AEC 参考源（M4 canonical）。 */
  activeSource: ActiveAecSource
  running: boolean
  status: NativeVoiceState['status']
}

export function createNativeVoiceOrchestrator(deps: OrchestratorDeps) {
  const log = deps.log ?? (() => {})
  let state: NativeVoiceState = { ...INITIAL_NATIVE_VOICE_STATE }
  let paused = false
  let gainDb = 0
  let sessionErrorReported = false
  /**
   * M5-2：最近一次会话失败原因（capture-failed/publish-failed/reconnect-timeout/...）。
   * 仅用于把 failed 的 reason 透传到 state.reason（§8.2/§8.4；Lead 2026-11-05 裁决）。
   */
  let lastFailureReason: string | null = null
  /** M5-1b：NAE 会话是否由本编排器启动（用于幂等 stop 与 stats 路由）。 */
  let naeActive = false
  /** 本会话 start 成功时刻（0=未启动）；健康检查按此给启动宽限。 */
  let naeStartedAt = 0
  /** 连续 running=false 次数；建连瞬态不判死（3 次≈3s 才失败）。 */
  let naeNotRunningStreak = 0
  // T-P42-05：当前 NAE 会话是否加密房（e2eeKey 非空）。startNaeCapture 成功置 true、
  // stopNaeCapture 清 false——decideOwner/computeSwitchPlan/currentEngineState 消费。
  // 加密房判定只反映「本会话」事实（明文房=false），离开房间后 off 切换不受影响。
  let naeSessionE2ee = false

  function sessionE2eeActive(): boolean {
    return naeSessionE2ee
  }

  /** M5-1b：NAE 会话参数（暂停/恢复、重连时复用；identity 由 renderer 传入）。 */
  let naeLastOpts: NativeVoiceStartOptions | null = null
  // T-AUD-02：热切换/预设置的 AEC 参考源（跨会话持久——naeLastOpts 会被
  // stopSession 置 null，startNaeSession 重写 opts 时不带本次预设值）。
  let lastAecRef: string | undefined
  let naeStatsTimer: ReturnType<typeof setInterval> | null = null
  /** M5-2：上一次 applySwitchPlan 的目标模式（二态迁移的 currentMode）。 */
  let appliedMode: SwitchMode = 'off'
  /** M5-2 / 2.2.0 W2：会话阶段（§8.2；idle/starting/active/failed/stopping，由切换计划与事件共同维护）。 */
  let phase: VoicePhase = 'idle'
  /** M5-2：最近一次失败的时间戳（ms）；用于「failed 后手动重开 ≥3s」防抖（字段名沿用）。 */
  let fallbackAt: number | null = null
  /** M5-2：失败注入 timeout 场景的一次性定时器。 */
  let injectTimeoutTimer: ReturnType<typeof setTimeout> | null = null
  /** 2.2.0 W3：当前 .node 是否支持「上行静音不停会话」（旧产物回退为停引擎）。 */
  let naeUplinkMuteSupported = false

  function dispatch(event: NativeVoiceEvent) {
    const prev = state
    state = reduceNativeVoice(state, event)
    if (prev !== state && deps.onStateChange) deps.onStateChange(state, prev)
  }

  // 2.2.0 删旧线：legacy 采集句柄/泵已移除（NAE 采集在 Rust 内，无 JS 泵）。

  function currentStats(): NativeVoiceStats {
    const modules = deps.resolveModules()
    // M5-1b：NAE 会话统计以 Rust 侧 nae_stats 为唯一权威（不走 voicePublishStats 旧链路）。
    if (naeActive || (naeLastOpts && typeof modules.share?.naeStats === 'function')) {
      const nae = readNaeStats(modules.share)
      if (naeActive && nae) {
        const source = normalizeActiveSource(readNaeAecSource(modules.share))
        return {
          running: nae.running,
          connected: nae.connected,
          publishedFrames: nae.publishedFrames,
          droppedChunks: nae.droppedChunks,
          durationMs: nae.publishedFrames * 10,
          capture: {
            framesCaptured: nae.framesCaptured,
            blocksProcessed: nae.framesCaptured,
            overflows: 0,
            underruns: nae.underruns,
            callbackErrors: nae.captureErrors,
          },
          lastError: nae.lastError,
          activeEngine: nae.running ? 'nae' : 'none',
          ...(source ? { activeSource: source } : {}),
          renderRunning: nae.renderRunning,
          renderFrames: nae.renderFrames,
          // T-P41-05 验收③透传（旧 .node 缺字段时 readNaeStats 兜 0）
          renderUnderruns: nae.renderUnderruns,
          downlinkTracks: nae.downlinkTracks,
          downlinkFrames: nae.downlinkFrames,
          downlinkDropped: nae.downlinkDropped,
          mixerFrames: nae.mixerFrames,
          mixerUnderruns: nae.mixerUnderruns,
          // T-P42-05：E2EE 状态面（验收① FrameCryptor Ok 的 JSONL 取数点）
          e2ee: nae.e2ee ?? null,
          status: state.status,
          reason: state.reason,
          describe: describeNativeVoice(state),
        }
      }
    }
    // 2.2.0 删旧线：legacy voicePublishStats 分支已移除；非 NAE 会话恒为 idle 形状。
    // （normalizeActiveEngine/readVoicePublishStats 仍导出——纯函数，M27 单测在用。）
    return {
      running: false,
      connected: false,
      publishedFrames: 0,
      droppedChunks: 0,
      durationMs: 0,
      capture: null,
      renderRunning: false,
      renderFrames: 0,
      lastError: null,
      activeEngine: 'none' as const,
      ...(isNaeShadowEnabled() ? { naeShadow: probeNaeShadow(modules) } : {}),
      status: state.status,
      reason: state.reason,
      describe: describeNativeVoice(state),
    }
  }

  function emitStats() {
    try {
      deps.onStats?.(currentStats())
    } catch { /* 回调异常不影响编排 */ }
  }

  /**
   * 能力探测：NAE 模块加载 + 采集自检（naeProbe）。
   * 结果经 capability 事件归约（moduleLoadOk/captureSelfTestOk）。
   */
  function probeCapability(apply = true): { moduleLoadOk: boolean; captureSelfTestOk: boolean; reason: string | null; devices: { id: string; name: string; default: boolean }[] } {
    const modules = deps.resolveModules()
    const emitCap = (event: NativeVoiceEvent) => {
      if (apply) dispatch(event)
    }
    // M5-1b：能力探测统一走 NAE（2.2.0 起 legacy 音频模块已删，不存在第二个 .node）。
    // （off 模式也探测 NAE——off 只是不启动会话，能力位保持真实。）
    {
      // M5-2：§8.7 module-load 失败注入（仅 RRT_NAE_TEST=1）——模拟模块缺失/未加载。
      if (readNaeFailureInjection() === 'module-load') {
        const reason = SWITCH_REASON.NAE_MODULE_MISSING
        lastFailureReason = reason
        emitCap({ type: 'capability', moduleLoadOk: false, captureSelfTestOk: false, moduleReason: reason })
        return { moduleLoadOk: false, captureSelfTestOk: false, reason, devices: [] }
      }
      const nae = probeNae(modules.share)
      const moduleLoadOk = naeModuleAvailable(modules.share)
      const captureOk = nae.available && nae.enabled && nae.hasCaptureDevice
      const reason = captureOk
        ? null
        : (nae.reason || (moduleLoadOk ? 'NAE 未发现采集设备' : 'native-screenshare 未导出 NAE 入口'))
      emitCap({ type: 'capability', moduleLoadOk, captureSelfTestOk: captureOk, moduleReason: reason })
      return { moduleLoadOk, captureSelfTestOk: captureOk, reason, devices: [] }
    }
  }

  /** 周期检测：NAE 会话健康只看 Rust 侧 nae_stats（采集线程/发布连接都在 Rust 内）。 */
  function healthCheck() {
    if (state.status !== 'active') return
    // 只报一次：failed 后不再回退发麦，重复报因会刷 toast
    if (sessionErrorReported) return
    // 启动宽限：Rust 会话在 start 返回后仍需建连，running 会短暂为 false。
    // 早期实现 1s 首查即判死（真机 2.4.4 实证：stats.running=true/connected=true 时仍报「线程已停止」）。
    if (naeStartedAt > 0 && Date.now() - naeStartedAt < NAE_HEALTH_GRACE_MS) return
    const nae = readNaeStats(deps.resolveModules().share)
    if (!nae) {
      failRuntime('NAE 统计不可用（引擎异常退出）')
      return
    }
    if (!nae.running) {
      naeNotRunningStreak += 1
      // 连续 3 次（约 3s）仍 false 才判死，避免建连瞬态误报
      if (naeNotRunningStreak >= 3) {
        failRuntime('NAE 采集/发布线程已停止')
      }
      return
    }
    naeNotRunningStreak = 0
    if (nae.lastError && !nae.connected) {
      failRuntime('NAE 发布连接断开: ' + nae.lastError)
    }
  }

  /** nativeAudioMode 模式输入（M5-1）：默认按意图推导；M5-2 起由 main 注入二态解析结果。 */
  function resolveSwitchMode(): SwitchMode {
    try { return deps.getSwitchMode?.() ?? (state.switchOn ? 'on' : 'off') } catch { return 'off' }
  }

  /**
   * M5-2 / 2.2.0 W2：把 state.reason 与二态/phase 语义对齐（Lead 2026-11-05 裁决）。
   * off → "switch-off"；on 且正常 → 空串；
   * on+failed → 透传失败原因（capture-failed/publish-failed/reconnect-timeout…）。
   * 旧文案「用户已禁用原生音频处理」仅保留在 legacy 诊断路径的 reduce 结果里。
   */
  function refreshStateReason(): void {
    const mode = resolveSwitchMode()
    if (mode === 'off') {
      state.reason = SWITCH_REASON.SWITCH_OFF
      return
    }
    // on：正常=空；失败（failed，或能力降级导致的 disabled）=最近一次失败原因
    if (state.status === 'failed') {
      state.reason = lastFailureReason || state.reason || null
      return
    }
    if (state.status === 'disabled' && lastFailureReason) {
      state.reason = lastFailureReason
      return
    }
    state.reason = null
  }

  /** M5-2 / 2.2.0 W2：统一失败路径（sessionErrorReported + phase=failed + reason 透传 + runtimeFailure）。 */
  function failRuntime(reason: string): void {
    sessionErrorReported = true
    lastFailureReason = reason
    phase = 'failed'
    dispatch({ type: 'runtimeFailure', reason })
  }

  /**
   * M5-1 引擎状态快照：owner 判定（§10.2）+ phase 映射（§8.2）+ 实际引擎。
   * 本方法只读，不启动/停止会话；执行顺序由调用方保证（D1 单连接）。
   */
  function currentEngineState(): NativeVoiceEngineState {
    refreshStateReason()
    const stats = currentStats()
    const switchMode = resolveSwitchMode()
    // M5-2：owner 判定必须用**本次探测**的能力位。若沿用 state.moduleLoadOk 等旧事件位，
    // 进房时（getStatus 的 legacy 探测刚把位写成 false，随后 setSwitchMode(on)）会误判
    // nae-unavailable，导致 join gating 跳过 NAE 启动。
    const cap = probeCapability(false)
    const decision = decideOwner({
      switchMode,
      // T-P42-05：加密会话（e2eeKey 非空）强制 owner=nae（DES §2-1）。
      e2ee: sessionE2eeActive(),
      probe: { moduleLoadOk: cap.moduleLoadOk, captureSelfTestOk: cap.captureSelfTestOk },
    })
    let owner: VoiceOwner = decision.owner
    let reason = decision.reason
    // legacy 诊断链路（D3）：实际跑的是旧原生发布而非 NAE 时，owner 必须如实标 renderer，
    // 否则「决定 owner=nae 但引擎是 legacy-native」会制造新的解释不清。
    if (owner === 'nae' && stats.running && stats.activeEngine !== 'nae') {
      owner = 'renderer'
      reason = 'legacy-diagnostic'
    }
    // M5-2：迁移过渡期（starting/stopping）由 applySwitchPlan 维护，优先于按状态推导。
    const effectivePhase: VoicePhase = currentPhase()
    // M5-2（Lead 裁决）/ 2.2.0 W2：failed 时 engineState.reason 与 state.reason 同源，透传最近一次失败原因。
    if ((effectivePhase === 'failed' || state.status === 'failed') && (lastFailureReason || state.reason)) {
      reason = (lastFailureReason || state.reason) ?? ''
    }
    return {
      owner,
      reason,
      phase: effectivePhase,
      switchMode,
      activeEngine: stats.activeEngine,
      activeSource: stats.activeSource ?? 'off',
      running: stats.running,
      status: state.status,
    }
  }

  /** M5-1b：真正拉起 NAE（采集 + {uid}:voice-native 虚身份发布）；幂等守卫 naeActive。 */
  function startNaeCapture(): { ok: boolean; reason?: string } {
    const opts = naeLastOpts
    if (!opts) return { ok: false, reason: 'NAE 会话参数缺失' }
    const injection = readNaeFailureInjection()
    // M5-2：§8.7 capture 失败注入（仅 RRT_NAE_TEST=1）。
    if (injection === 'capture') {
      return { ok: false, reason: SWITCH_REASON.CAPTURE_FAILED }
    }
    const share = deps.resolveModules().share
    // 2.2.0 W3：napi 入参必须是 camelCase（napi-rs 2.16 按 camelCase 生成属性名）；
    // snake_case 会被静默忽略。设备字段传 cpal 设备名（renderer 由 label 解析）。
    const start = startNae(share, {
      url: opts.url,
      token: opts.token,
      identity: opts.identity,
      deviceName: opts.deviceName || undefined,
      maxBitrate: opts.maxBitrate && opts.maxBitrate > 0 ? Math.round(opts.maxBitrate) : undefined,
      dtx: opts.dtx !== false,
      queueSizeMs: opts.queueSizeMs && opts.queueSizeMs > 0 ? Math.round(opts.queueSizeMs) : undefined,
      gainDb,
      renderDeviceName: opts.renderDeviceName || undefined,
      downlink: opts.downlink,
      // T-AUD-02：opts 显式值优先；否则用热切换/预设置留下的值（下次会话生效语义）。
      aecRef: opts.aecRef || lastAecRef || undefined,
      // P4-1 T-P41-03：视频订阅透传（undefined 由 napi 落默认 false，行为不变）。
      videoDownlink: opts.videoDownlink === true ? true : undefined,
      // T-P42-05：E2EE 密钥透传（undefined/空 = 明文房，napi 落 None）。
      e2eeKey: opts.e2eeKey || undefined,
    })
    if (!start.ok) return { ok: false, reason: start.reason }
    naeActive = true
    naeStartedAt = Date.now()
    naeNotRunningStreak = 0
    // T-P42-05：会话加密位随启动落定（e2eeKey 非空 = 加密房会话）。
    naeSessionE2ee = !!(opts.e2eeKey && opts.e2eeKey.trim() !== '')
    naeUplinkMuteSupported = typeof share?.naeSetUplinkMuted === 'function'
    if (!naeStatsTimer) {
      naeStatsTimer = setInterval(() => {
        healthCheck()
        emitStats()
      }, STATS_INTERVAL_MS)
    }
    // M5-2：§8.7 reconnect-timeout 注入——启动成功后 500ms 模拟重连超时 → runtimeFailure。
    if (readNaeFailureInjection() === 'timeout') {
      if (injectTimeoutTimer) clearTimeout(injectTimeoutTimer)
      injectTimeoutTimer = setTimeout(() => {
        injectTimeoutTimer = null
        if (!naeActive) return
        failRuntime(SWITCH_REASON.RECONNECT_TIMEOUT)
        log('nativeVoice NAE injected reconnect-timeout')
        stopNaeCapture()
      }, 500)
    }
    return { ok: true }
  }

  /** M5-1b：停止 NAE 引擎但不丢弃会话参数（暂停/恢复复用）；不派发状态事件。 */
  function stopNaeCapture(): void {
    if (naeStatsTimer) {
      clearInterval(naeStatsTimer)
      naeStatsTimer = null
    }
    if (!naeActive) return
    const r = stopNae(deps.resolveModules().share)
    if (r.error) log('NAE stop error: ' + r.error)
    naeActive = false
    naeStartedAt = 0
    naeNotRunningStreak = 0
    // T-P42-05：会话加密位随停机清零（离开/切换到明文房后 off 切换恢复原语义）。
    naeSessionE2ee = false
  }

  /** M5-2：是否具备启动参数（进房后才有 url/token/identity）。 */
  function hasStartOptions(): boolean {
    const o = naeLastOpts
    return !!(o && o.url && o.token && o.identity)
  }

  /** M5-2：过渡阶段快照（phase 随 applySwitchPlan 变化；idle 时按状态推导）。 */
  function currentPhase(): VoicePhase {
    if (phase !== 'idle') return phase
    if (state.status === 'active') return 'active'
    if (state.status === 'failed') return 'failed'
    return 'idle'
  }

  return {
    /** 当前状态（只读快照） */
    getState(): NativeVoiceState {
      refreshStateReason()
      return state
    },
    getStats: currentStats,
    /** M5-1：引擎状态快照（owner/phase/activeEngine/activeSource/reason）。 */
    getEngineState: currentEngineState,
    /** M5-1：M5-2 复用的会话启动接口（语义与 startSession 一致，命名稳定）。 */
    startNativeSession(opts: NativeVoiceStartOptions) {
      return this.startSession(opts)
    },
    /** M5-1：M5-2 复用的会话停止接口（幂等）。 */
    stopNativeSession() {
      this.stopSession()
    },
    /**
     * M5-2 / 2.2.0 W2：应用二态切换计划（§8.3/§8.7）。
     *
     * 纯函数 computeSwitchPlan 决定 owner/reason/phase/actions，本方法只按序执行
     * stop-nae / start-nae；不新增平行状态机（D6）。返回计划供 IPC/UI 诊断。
     * 启动失败 → phase='failed'（不再回退渲染层发麦；渲染层据此停麦只收听）。
     */
    async applySwitchPlan(targetMode?: SwitchMode): Promise<SwitchPlan> {
      const target = targetMode ?? resolveSwitchMode()
      const next = computeSwitchPlan({
        currentMode: appliedMode,
        targetMode: target,
        phase: currentPhase(),
        // T-P42-05：运行中的加密会话 off 不停（DES §2-1）。
        e2ee: sessionE2eeActive(),
        probe: (() => { const cap = probeCapability(false); return { moduleLoadOk: cap.moduleLoadOk, captureSelfTestOk: cap.captureSelfTestOk } })(),
        naeRunning: naeActive,
        hasStartOptions: hasStartOptions(),
        msSinceFallback: fallbackAt != null ? Date.now() - fallbackAt : null,
      })
      appliedMode = next.targetMode
      phase = next.phase
      if (next.actions.includes('stop-nae')) {
        stopNaeCapture()
        phase = 'idle'
      }
      if (next.actions.includes('start-nae') && naeLastOpts && !naeActive) {
        phase = 'starting'
        const started = await this.startNaeSession(naeLastOpts)
        if (!started.ok) {
          lastFailureReason = started.reason || lastFailureReason
          phase = 'failed'
          // 每轮失败都刷新时间戳：防抖窗口从「最近一次失败」起算。
          fallbackAt = Date.now()
        }
      }
      // 非 on 目标：同步意图位，避免 deriveStatus 残留 available（D6 旧字段语义不变）。
      if (next.targetMode !== 'on') {
        dispatch({ type: 'switch', on: false })
        phase = 'idle'
      }
      emitStats()
      return next
    },
    probeCapability,
    /**
     * 用户开关切换（设置页）。on=true 时若状态机允许（available）则真正启动会话；
     * on=false 停止会话。返回是否已启动/停止。
     */
    async setSwitch(on: boolean, opts?: NativeVoiceStartOptions): Promise<{ ok: boolean; reason?: string }> {
      dispatch({ type: 'switch', on })
      if (!on) {
        this.stopSession()
        return { ok: true }
      }
      const cap = this.probeCapability()
      if (state.status !== 'available') {
        return { ok: false, reason: state.reason || cap.reason || '原生语音不可用' }
      }
      if (!opts) return { ok: false, reason: '缺少启动参数（url/token/identity）' }
      return this.startSession(opts)
    },
    /**
     * M5-1b：启动会话入口——按 decideOwner 选择 owner（D1 单连接过渡模型）。
     * - owner=nae：NAE 采集 + {uid}:voice-native 虚身份发布（renderer 侧由调用方禁止发麦）。
     * - owner=renderer：仅当显式诊断开关 RRT_NAE_LEGACY_DIAGNOSTIC=1 才起 legacy 链路；
     *   否则返回 ok=false。2.2.0 W2：此时调用方不再走 WebRTC 发麦（只收听），
     *   off 模式才是用户显式「只收听」（switchMode=off 的正常路径）。
     */
    async startSession(opts: NativeVoiceStartOptions): Promise<{ ok: boolean; reason?: string }> {
      this.stopSession()
      paused = !!opts.paused
      gainDb = typeof opts.gainDb === 'number' && Number.isFinite(opts.gainDb)
        ? clampGainDb(opts.gainDb)
        : typeof opts.gain === 'number' && opts.gain > 0
          ? clampGainDb(20 * Math.log10(opts.gain))
          : 0
      sessionErrorReported = false
      appliedMode = resolveSwitchMode()
      // probe 必须是本次会话的真实事实，否则 decideOwner 的 nae-unavailable 判定不可信。
      const cap = probeCapability()
      const decision = decideOwner({
        switchMode: resolveSwitchMode(),
        // T-P42-05：e2eeKey 非空 → 加密房强制 owner=nae（能力不足时上面 probe 分支
        // 先行返回 renderer，调用方据此拒绝入房而非降级明文）。
        e2ee: !!(opts.e2eeKey && opts.e2eeKey.trim() !== ''),
        probe: { moduleLoadOk: cap.moduleLoadOk, captureSelfTestOk: cap.captureSelfTestOk },
      })
      if (decision.owner === 'nae') return this.startNaeSession(opts)
      // 2.2.0 删旧线：legacy 诊断会话已移除（isLegacyDiagnosticEnabled 恒 false）。
      return { ok: false, reason: decision.reason || 'renderer-owner' }
    },
    /** M5-1b：NAE 会话（Rust 采集 + 虚身份发布）。静音加入只停上行，下行照常启动。 */
    async startNaeSession(opts: NativeVoiceStartOptions): Promise<{ ok: boolean; reason?: string }> {
      if (naeActive) return { ok: true }
      naeLastOpts = opts
      // 2.2.0 W3：下行（Rust 播放）默认开启——静音加入也必须启动会话，否则听不到别人。
      // 静音只停上行：新 .node 用 naeSetUplinkMuted；旧产物无此 API 时回退旧的
      // 「静音=停引擎」语义（旧产物本来也没有下行）。
      {
        const started = startNaeCapture()
        if (!started.ok) {
          const reason = started.reason || 'NAE 启动失败'
          // 先落「意图 on + 能力就绪 → available」，publishFailed 才能把状态归约为 failed
          // （reduceNativeVoice 的 publishFailed 只从 available 生效）。
          dispatch({ type: 'capability', moduleLoadOk: true, captureSelfTestOk: true })
          dispatch({ type: 'switch', on: true })
          dispatch({ type: 'publishFailed', reason })
          lastFailureReason = reason
          fallbackAt = Date.now()
          phase = 'failed'
          return { ok: false, reason }
        }
        if (paused) {
          const mutedOk = setNaeUplinkMuted(deps.resolveModules().share, true)
          if (!mutedOk) stopNaeCapture()
        }
        // M5-2：§8.7 publish 失败注入（仅 RRT_NAE_TEST=1）——采集成功、发布失败 → failed。
        if (readNaeFailureInjection() === 'publish') {
          stopNaeCapture()
          dispatch({ type: 'capability', moduleLoadOk: true, captureSelfTestOk: true })
          dispatch({ type: 'switch', on: true })
          dispatch({ type: 'publishFailed', reason: SWITCH_REASON.PUBLISH_FAILED })
          lastFailureReason = SWITCH_REASON.PUBLISH_FAILED
          fallbackAt = Date.now()
          phase = 'failed'
          return { ok: false, reason: SWITCH_REASON.PUBLISH_FAILED }
        }
      }
      dispatch({ type: 'capability', moduleLoadOk: true, captureSelfTestOk: true })
      dispatch({ type: 'switch', on: true })
      dispatch({ type: 'publishStarted' })
      phase = 'active'
      fallbackAt = null
      lastFailureReason = null
      emitStats()
      log(`nativeVoice NAE session started identity=${opts.identity} paused=${paused} gainDb=${gainDb}`)
      return { ok: true }
    },
    /**
     * 2.2.0 删旧线：legacy 会话（audio-processor 采集 → JS 泵 → voice-publish）已移除。
     * 此方法保留为恒失败的桩（明确「不再可达」），防旧调用方/测试误以为还能起 legacy。
     */
    async startLegacySession(_opts: NativeVoiceStartOptions): Promise<{ ok: boolean; reason?: string }> {
      return { ok: false, reason: 'legacy 链路已移除（2.2.0 删旧线）' }
    },
    /** 停止会话（幂等）：NAE 由 Rust 侧统一停采集+断连；未启动时 stopNae 为 no-op。 */
    stopSession() {
      lastFailureReason = null
      if (injectTimeoutTimer) { clearTimeout(injectTimeoutTimer); injectTimeoutTimer = null }
      stopNaeCapture()
      naeLastOpts = null
      if (state.status === 'active') dispatch({ type: 'stopped' })
      // M2-7：会话结束必须同步清掉意图位。否则 switchOn 残留 true，下一次任何事件
      // 都会经 deriveStatus() 把 status 推回 available（意图与实际链路再次不同源）。
      dispatch({ type: 'switch', on: false })
      phase = 'idle'
      emitStats()
    },
    /**
     * M5-2 / 2.2.0 W2：失败清理（幂等）。
     * 与 stopSession 的差别：**不派发 switch/stopped 事件**，避免把刚落到 failed 的
     * 状态覆盖成 disabled（C6 注入实测问题：renderer catch 调 stop() 会 dispatch switch off，
     * 归约为「用户已禁用原生音频处理」，丢失真实失败原因）。
     * 仅清理运行态；failed 的 reason/phase 由调用方（失败分支）保留。
     */
    abortSession() {
      if (injectTimeoutTimer) { clearTimeout(injectTimeoutTimer); injectTimeoutTimer = null }
      stopNaeCapture()
      emitStats()
      // 保留 naeLastOpts：用户再次开 on 时可复用同一组启动参数重试。
    },
    /**
     * 静音切换（2.2.0 W3）：静音只停**上行**，不停会话——否则下行播放一起停，用户会失聪。
     * 新 .node 走 `naeSetUplinkMuted`；旧产物回退旧的「停引擎」语义。
     */
    setPaused(p: boolean) {
      paused = p
      if (!naeLastOpts || state.status !== 'active') return
      if (naeActive) {
        if (naeUplinkMuteSupported && setNaeUplinkMuted(deps.resolveModules().share, p)) return
        if (p) stopNaeCapture()
        return
      }
      if (!p) {
        const r = startNaeCapture()
        if (!r.ok) log('NAE resume failed: ' + (r.reason || 'unknown'))
      }
    },
    isPaused(): boolean {
      return paused
    },
    /**
     * T-AUD-02：运行中热切换 AEC 参考源（render|process-loopback|device|off）。
     * - naeActive 时经 napi 热切换（不断会话）；成功后同步 naeLastOpts.aecRef，
     *   防 setPaused/重试路径用旧参考源重启采集；
     * - 未运行时仅更新 naeLastOpts.aecRef 返回 ok（下次会话生效）；
     * - 旧 .node（无 naeSetAecRef 导出）返回 ok=false + reason，不抛异常。
     */
    async setAecRef(ref: string): Promise<{ ok: boolean; reason?: string; result?: any }> {
      const v = String(ref ?? '').trim()
      if (!v) return { ok: false, reason: 'aecRef 不能为空' }
      // T-AUD-02：双写——naeLastOpts（当前会话参数）+ lastAecRef（跨会话持久位，
      // 防 stopSession 置 null 后预设丢失）。
      lastAecRef = v
      if (naeLastOpts) naeLastOpts.aecRef = v
      if (!naeActive) return { ok: true, reason: 'not-running（下次会话生效）' }
      const r = setNaeAecRef(deps.resolveModules().share, v)
      if (!r.ok) return { ok: false, reason: r.reason }
      emitStats()
      return { ok: true, result: r.result }
    },
    /** P0-4：设置增益，参数单位 dB（-20..+12）；越界 clamp，非数字视为 0 dB */
    setGain(db: number) {
      gainDb = clampGainDb(db)
    },
    /** 应用退出清理 */
    dispose() {
      this.stopSession()
    },
  }
}

export type NativeVoiceOrchestrator = ReturnType<typeof createNativeVoiceOrchestrator>
