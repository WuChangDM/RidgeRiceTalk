/**
 * M7-3（task-57）：voice-graph 状态汇总。
 *
 * 信任模型：renderer 只能「报告」自身图状态（report，限频 ≤1 次/秒、字段白名单、
 * deviceId 截断脱敏），main 不反向下发命令；main 合并自身可观测字段
 * （activeEngine/activeSource/backend）后广播只读 `voice-graph:state` 供诊断/UI 使用。
 * 本文件保持纯函数式，便于单测（不依赖 Electron 运行时）。
 */

export type VoiceGraphMode = 'off' | 'shadow' | 'on'

/** renderer 上报（白名单字段）。 */
export interface VoiceGraphReport {
  mode?: unknown
  running?: unknown
  outputDeviceId?: unknown
  sinkSupported?: unknown
  backend?: unknown
  refSource?: unknown
}

/** main 合并后的只读状态（广播/首拉给 renderer）。 */
export interface VoiceGraphStatePayload {
  schemaVersion: 1
  /** renderer 图模式（off/shadow/on） */
  mode: VoiceGraphMode
  /** renderer 图是否运行 */
  running: boolean
  /** 当前输出设备（已截断脱敏；null=系统默认） */
  outputDeviceId: string | null
  /** 当前 ctx 是否支持 setSinkId */
  sinkSupported: boolean
  /** 音频后端：web-graph（P2 播放图）/ legacy-elements（旧元素路径） */
  backend: 'web-graph' | 'legacy-elements'
  /** main 可观测：当前引擎（nae/renderer/unknown） */
  activeEngine: string
  /** main 可观测：当前音源（与 activeEngine 对应）；无则空串 */
  activeSource: string
  /** main 可观测：AEC 参考源（诊断） */
  refSource: string
  /** 最近一次 renderer 报告时间（ISO/epoch ms；0=从未上报） */
  lastReportAt: number
}

export const VOICE_GRAPH_STATE_SCHEMA_VERSION = 1 as const
export const VOICE_GRAPH_REPORT_MIN_INTERVAL_MS = 1000
/** deviceId 只保留前 8 位（GUID 前缀足够定位，且避免完整设备标识外泄）。 */
export const VOICE_GRAPH_DEVICE_ID_MAX = 8

const VALID_MODES: readonly VoiceGraphMode[] = ['off', 'shadow', 'on']

/** 截断/脱敏 deviceId：空/非字符串 → null；超长截断并加省略号。 */
export function sanitizeDeviceId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (!id) return null
  if (id.length <= VOICE_GRAPH_DEVICE_ID_MAX) return id
  return `${id.slice(0, VOICE_GRAPH_DEVICE_ID_MAX)}…`
}

function isMode(value: unknown): value is VoiceGraphMode {
  return typeof value === 'string' && (VALID_MODES as readonly string[]).includes(value)
}

/** 引擎/音源由 main 从 native-voice 状态取，传入时统一收敛成字符串。 */
export interface VoiceGraphMainContext {
  activeEngine?: unknown
  activeSource?: unknown
  refSource?: unknown
}

export function createInitialVoiceGraphState(): VoiceGraphStatePayload {
  return {
    schemaVersion: VOICE_GRAPH_STATE_SCHEMA_VERSION,
    mode: 'off',
    running: false,
    outputDeviceId: null,
    sinkSupported: false,
    backend: 'legacy-elements',
    activeEngine: 'unknown',
    activeSource: '',
    refSource: '',
    lastReportAt: 0,
  }
}

/**
 * 合并一次 renderer 报告。非法/缺失字段保留上一版（fail-open 仅限诊断字段，
 * 不影响音频主链路）。返回新对象（不修改入参）。
 */
export function mergeVoiceGraphState(
  prev: VoiceGraphStatePayload | null | undefined,
  report: VoiceGraphReport | null | undefined,
  main: VoiceGraphMainContext = {},
  now: number = Date.now(),
): VoiceGraphStatePayload {
  const base = prev ?? createInitialVoiceGraphState()
  const next: VoiceGraphStatePayload = { ...base }
  if (report && typeof report === 'object') {
    if (isMode(report.mode)) next.mode = report.mode
    if (typeof report.running === 'boolean') next.running = report.running
    if (Object.prototype.hasOwnProperty.call(report, 'outputDeviceId')) {
      // 显式 null = 系统默认；字符串走脱敏；其他非法类型忽略（保留上一版，避免异常上报清空状态）
      if (report.outputDeviceId === null) next.outputDeviceId = null
      else if (typeof report.outputDeviceId === 'string') next.outputDeviceId = sanitizeDeviceId(report.outputDeviceId)
    }
    if (typeof report.sinkSupported === 'boolean') next.sinkSupported = report.sinkSupported
    if (report.backend === 'web-graph' || report.backend === 'legacy-elements') {
      next.backend = report.backend
    } else {
      // 未上报 backend 时按 mode 推导：on=播放图接管；shadow 仍由元素出声
      next.backend = next.mode === 'on' ? 'web-graph' : 'legacy-elements'
    }
    next.lastReportAt = now
  }
  if (typeof main.activeEngine === 'string' && main.activeEngine.trim()) {
    next.activeEngine = main.activeEngine.trim().slice(0, 24)
  }
  if (typeof main.activeSource === 'string') next.activeSource = main.activeSource.trim().slice(0, 48)
  if (typeof main.refSource === 'string') next.refSource = main.refSource.trim().slice(0, 32)
  // 后端与模式自洽：off 时旧元素路径，且图必然未运行（renderer 不可能在 off 下建图）
  if (next.mode === 'off') {
    next.backend = 'legacy-elements'
    next.running = false
  }
  return next
}

/** 限频判定：同一窗口内 ≤1 次/秒。返回 true 表示允许更新。 */
export function shouldAcceptVoiceGraphReport(lastReportAt: number, now: number = Date.now()): boolean {
  if (!Number.isFinite(lastReportAt) || lastReportAt <= 0) return true
  return now - lastReportAt >= VOICE_GRAPH_REPORT_MIN_INTERVAL_MS
}

/** 消息类型（main→renderer 单向电源事件）。 */
export interface VoiceGraphPowerEvent {
  type: 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen'
  at: number
}
