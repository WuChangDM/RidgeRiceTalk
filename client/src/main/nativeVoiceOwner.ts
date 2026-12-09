/**
 * M5-1 语音连接 owner 判定（DES M5 设计增量 v1.0 §10.2 / D1）
 *
 * 纯函数、零副作用、可直接单测：输入「nativeAudioMode 开关（二态） +
 * 原生能力探测 + 会话阶段」，输出唯一 owner（nae | renderer）与可解释 reason。
 *
 * 不变量（D1）：任何时刻同一 voice session 最多 1 个 voice 连接；
 * NAE 与 renderer SDK 不允许并存，切换必须 stop → start。
 *
 * 注意：本文件只做判定，不执行启动/停止；执行顺序见 §10.2「判定 owner →
 * 若 nae 先停 renderer 发布 → 启 NAE；若 renderer 先停 NAE → 走 SDK」。
 */

/** 语音连接 owner：NAE 引擎（Rust 直连）或渲染层 LiveKit SDK。 */
export type VoiceOwner = 'nae' | 'renderer'

/**
 * nativeAudioV2 开关模式（2.2.0 W2 二态化；env > 用户设置 > 默认）。
 * 'shadow' 已删除：诊断模式在 2.2.0 无独立意义（无渲染层发麦路径可对比）。
 * 旧持久化值 'shadow' 在 renderer 侧迁移为 'off'（见 voiceStore 加载迁移）。
 */
export type SwitchMode = 'off' | 'on'

/**
 * M5 会话阶段（§8.2；与既有 status 映射，不造平行状态机）。
 * 2.2.0 W2：'fallback' → 'failed'——失败不再回退到渲染层发麦，
 * 而是停麦 + 只收听；失败原因由 state.reason 承载，不作为独立枚举位。
 */
export type VoicePhase = 'idle' | 'starting' | 'active' | 'failed' | 'stopping'

/** AEC 参考源 canonical 名（M4 冻结：不得改名为 r1/r2 等旧别名；2.2.0 增 render、W3 删 playback-tap）。 */
export type ActiveAecSource = 'render' | 'process-loopback' | 'device-loopback' | 'off'

/** 原生能力探测的最小输入（moduleLoadOk + captureSelfTestOk 双通过才可 owner=nae）。 */
export interface OwnerProbe {
  moduleLoadOk: boolean
  captureSelfTestOk: boolean
}

export interface DecideOwnerInput {
  /** nativeAudioMode 二态模式（off/on；2.2.0 W2 删 shadow）。 */
  switchMode: SwitchMode
  /**
   * T-P42-05（DES-20261124-01 §2-1）：当前会话是否 E2EE 加密房（e2eeKey 非空）。
   * 加密房强制 owner=nae（原生 Rust livekit 0.8.2 房间级全轨加密是唯一承载），
   * 判定序在 switchMode **之前**——加密房内用户关原生开关也不改走 SDK（无明文兜底）。
   */
  e2ee?: boolean
  /** 原生能力探测结果；未探测/模块未加载时传 null。 */
  probe?: OwnerProbe | null
  /** 当前会话阶段（可选，仅用于诊断输出；不参与判定）。 */
  phase?: VoicePhase
}

export interface OwnerDecision {
  owner: VoiceOwner
  /**
   * 空串=健康（owner=nae）；renderer 时代表走 SDK 的具体原因。
   * T-P42-05 例外：E2EE 房的 nae 判定 reason 为 e2ee-native-required（非用户开关
   * 驱动的健康态，需可解释），不变量放宽为「nae ⇔ reason ∈ {'', e2ee-native-required}」。
   */
  reason: string
}

/** reason 常量（写入 native-voice:state / JSONL；不得随意改名，tester 与证据脚本按此匹配）。 */
export const OWNER_REASON = {
  /** T-P42-05：E2EE 加密房强制 NAE（语义反转：2.1.0 为 e2ee-sdk-required 禁 NAE）。 */
  E2EE_NATIVE_REQUIRED: 'e2ee-native-required',
  /** switchMode=off：用户/环境关闭原生音频（off = 只收听，不发麦）。 */
  SWITCH_OFF: 'switch-off',
  /** 原生模块缺失或采集自检未通过。 */
  NAE_UNAVAILABLE: 'nae-unavailable',
  /** 健康：NAE 拥有连接。 */
  OK: '',
} as const

/**
 * 判定 voice owner。优先级（§10.2 / T-P42-05 修订）：
 * 1. 原生能力未双通过 → renderer（nae-unavailable；加密房同样如实——引擎都起不来，
 *    由调用方拒绝入房而非降级明文）
 * 2. E2EE 加密房 → nae（e2ee-native-required；位次在 switchMode 前，off 也不豁免）
 * 3. switchMode !== 'on' → renderer（2.2.0 W2 二态：仅 'off'，只收听不发麦）
 * 4. 否则 → nae（reason 空串=健康）
 */
export function decideOwner(x: DecideOwnerInput): OwnerDecision {
  const probe = x.probe
  if (!probe || !probe.moduleLoadOk || !probe.captureSelfTestOk) {
    return { owner: 'renderer', reason: OWNER_REASON.NAE_UNAVAILABLE }
  }
  if (x.e2ee === true) {
    return { owner: 'nae', reason: OWNER_REASON.E2EE_NATIVE_REQUIRED }
  }
  if (x.switchMode !== 'on') {
    return { owner: 'renderer', reason: OWNER_REASON.SWITCH_OFF }
  }
  return { owner: 'nae', reason: OWNER_REASON.OK }
}

/**
 * 单连接不变量检查：给定同一 session 的 owner 记录，返回是否违规。
 * release 构建启动/切换时用于断言「无两个 voice participant」（D1）。
 */
export function hasMultipleVoiceOwners(owners: readonly VoiceOwner[]): boolean {
  return new Set(owners).size > 1
}

/* ------------------------------------------------------------------------- *
 * M5-2 / 2.2.0 W2：applySwitchPlan —— 二态迁移计划（纯函数，§8.3 迁移表）
 *
 * 位置：在既有 reduceNativeVoice 事件入口之前调用；输出计划由编排器执行
 * （stop-nae / start-nae），随后仍走原事件派发，不新增平行状态机（D6）。
 * 本函数零副作用：不探测、不启动、不写日志。
 * ------------------------------------------------------------------------- */

/** 计划动作（按数组顺序执行；none 表示无需动 NAE 会话）。 */
export type SwitchAction = 'none' | 'stop-nae' | 'start-nae'

/**
 * 失败后手动重开的防抖窗口（§8.3：同会话不自动重试，≥3s）。
 * 2.2.0 W2：语义从「fallback 后」改为「failed 后」——失败不再回退发麦，
 * 但用户手动重开仍需 3s 防抖，避免设备热插拔瞬间反复 start/stop。
 */
export const FALLBACK_DEBOUNCE_MS = 3000

export interface SwitchPlanInput {
  /** 当前生效模式（上一次 plan 的 targetMode，或用户设置）。 */
  currentMode: SwitchMode
  /** 本次目标模式（env / 用户设置）。 */
  targetMode: SwitchMode
  /** 当前 phase（编排器维护；缺省 idle）。 */
  phase?: VoicePhase
  /**
   * T-P42-05：当前会话是否 E2EE 加密房。true 时 off 目标不执行停会话
   * （加密房无明文兜底，停 NAE = 断连；DES §2-1），owner 维持 nae。
   */
  e2ee?: boolean
  /** 原生能力探测；未探测传 null。 */
  probe?: OwnerProbe | null
  /** 当前是否已有 NAE 会话在跑（编排器 naeActive）。 */
  naeRunning?: boolean
  /** 是否具备启动参数（url/token/identity）；无参数时 on 只能推迟到进房。 */
  hasStartOptions?: boolean
  /** 距上次 failed 的毫秒数；null/undefined=从未 failed（字段名沿用，见 FALLBACK_DEBOUNCE_MS）。 */
  msSinceFallback?: number | null
}

export interface SwitchPlan {
  /** 本次计划的目标模式（供 next tick 的 currentMode）。 */
  targetMode: SwitchMode
  owner: VoiceOwner
  /** 空串=健康；否则为可解释原因（与 OWNER_REASON/§8.7 同名）。 */
  reason: string
  phase: VoicePhase
  actions: SwitchAction[]
  /** 无法立即执行时的说明（空串=已可执行）。 */
  deferReason: string
  /**
   * 本模式下由谁发布麦克风（2.2.0 W2 契约）：
   * - 'nae'  = 原生引擎发麦（on + 能力通过 + 参数齐备，唯一发麦路径）；
   * - 'none' = 不发麦、只收听（off / 能力不足 / 缺参数 / 失败防抖）。
   * 渲染层 WebRTC 麦克风路径已随兜底删除——任何情况都不再由渲染层发麦。
   */
  micPublishing: 'nae' | 'none'
}

/** §8.3/§8.7 迁移与失败矩阵 reason（与 tester/证据脚本匹配，不得随意改名）。 */
export const SWITCH_REASON = {
  /** T-P42-05：E2EE 加密房强制 NAE（off 不停会话；DES §2-1）。 */
  E2EE_NATIVE_REQUIRED: 'e2ee-native-required',
  SWITCH_OFF: 'switch-off',
  USER_DISABLED: 'user-disabled',
  NAE_UNAVAILABLE: 'nae-unavailable',
  NAE_MODULE_MISSING: 'nae-module-missing',
  NO_INPUT_DEVICE: 'no-input-device',
  CAPTURE_FAILED: 'capture-failed',
  CAPTURE_LOST: 'capture-lost',
  PUBLISH_FAILED: 'publish-failed',
  RECONNECT_TIMEOUT: 'reconnect-timeout',
  FALLBACK_DEBOUNCE: 'fallback-debounce',
  AWAITING_START_OPTIONS: 'awaiting-start-options',
  LEGACY_NODE: 'legacy-node',
  OK: '',
} as const

function probeFailureReason(probe: OwnerProbe | null | undefined): string {
  if (!probe) return SWITCH_REASON.NAE_UNAVAILABLE
  if (!probe.moduleLoadOk) return SWITCH_REASON.NAE_MODULE_MISSING
  if (!probe.captureSelfTestOk) return SWITCH_REASON.NO_INPUT_DEVICE
  return SWITCH_REASON.NAE_UNAVAILABLE
}

/**
 * 计算二态迁移计划（2.2.0 W2）。优先级与 decideOwner 一致（off > probe > on），
 * 额外处理：failed 后防抖、缺启动参数推迟、stop→start 的动作顺序。
 *
 * 二态化后（micPublishing 语义见 SwitchPlan）：只有「on + 能力通过 + 参数齐备」
 * 让 NAE 发麦；其余一切分支都是只收听（渲染层 WebRTC 麦克风路径已随兜底删除）。
 */
export function applySwitchPlan(x: SwitchPlanInput): SwitchPlan {
  const phase = x.phase ?? 'idle'
  const naeRunning = x.naeRunning === true
  const stopIfRunning: SwitchAction[] = naeRunning ? ['stop-nae'] : ['none']

  // 0) T-P42-05：E2EE 加密房强制 NAE——off 目标不停会话（加密房无明文兜底，
  //    停 NAE = 该房间断连），owner 维持 nae，reason 标记 e2ee-native-required。
  //    仅在运行中的 NAE 会话本身即加密会话（e2ee=true）时适用；离开房间后的
  //    普通 off 切换（e2ee 未设/false）不受影响。
  if (x.e2ee === true) {
    return {
      targetMode: x.targetMode,
      owner: 'nae',
      reason: SWITCH_REASON.E2EE_NATIVE_REQUIRED,
      phase: naeRunning ? 'active' : phase,
      actions: ['none'],
      deferReason: '',
      micPublishing: 'nae',
    }
  }

  // 1) 关闭：停 NAE；用户显式选择「只收听」（off 不再是兜底路径）。
  if (x.targetMode === 'off') {
    return {
      targetMode: 'off',
      owner: 'renderer',
      reason: phase === 'stopping' ? SWITCH_REASON.USER_DISABLED : SWITCH_REASON.SWITCH_OFF,
      phase: naeRunning ? 'stopping' : 'idle',
      actions: stopIfRunning,
      deferReason: '',
      micPublishing: 'none',
    }
  }

  // 2) on：先探测。能力不满足 → failed（2.2.0 W2：停麦只收听，不再回退渲染层发麦）。
  const probe = x.probe
  if (!probe || !probe.moduleLoadOk || !probe.captureSelfTestOk) {
    return {
      targetMode: 'on',
      owner: 'renderer',
      reason: probeFailureReason(probe),
      phase: naeRunning ? 'stopping' : 'failed',
      actions: stopIfRunning,
      deferReason: '',
      micPublishing: 'none',
    }
  }

  // 3) on + 能力通过 + 已在跑：保持 NAE（不重启，防抖）。
  if (naeRunning) {
    return {
      targetMode: 'on',
      owner: 'nae',
      reason: SWITCH_REASON.OK,
      phase: phase === 'starting' ? 'starting' : 'active',
      actions: ['none'],
      deferReason: '',
      micPublishing: 'nae',
    }
  }

  // 4) failed 后手动重开：≥3s 防抖，同会话不自动重试（2.2.0 W2：失败不发麦，防抖期同样只收听）。
  if (phase === 'failed' && x.msSinceFallback != null && x.msSinceFallback < FALLBACK_DEBOUNCE_MS) {
    return {
      targetMode: 'on',
      owner: 'renderer',
      reason: SWITCH_REASON.FALLBACK_DEBOUNCE,
      phase: 'failed',
      actions: ['none'],
      deferReason: `需在失败后 ${FALLBACK_DEBOUNCE_MS}ms 再重试`,
      micPublishing: 'none',
    }
  }

  // 5) on + 能力通过 + 未在跑：需要启动参数（进房后才有 url/token/identity）。
  //    等待期内仍未发麦（等 NAE 起来）。
  if (!x.hasStartOptions) {
    return {
      targetMode: 'on',
      owner: 'renderer',
      reason: SWITCH_REASON.AWAITING_START_OPTIONS,
      phase: 'idle',
      actions: ['none'],
      deferReason: '等待进房参数（url/token/identity）',
      micPublishing: 'none',
    }
  }

  // 6) on + 能力通过 + 参数齐备：启动 NAE（starting 过渡），NAE 发麦。
  return {
    targetMode: 'on',
    owner: 'nae',
    reason: SWITCH_REASON.OK,
    phase: 'starting',
    actions: ['start-nae'],
    deferReason: '',
    micPublishing: 'nae',
  }
}
