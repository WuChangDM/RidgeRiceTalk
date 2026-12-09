/**
 * T28 原生语音发布状态机（DES-20261001-01 §13.4）
 *
 * 纯函数模块：事件输入 → 状态输出，可单测（src/test/nativeVoiceState.test.ts）。
 * main 进程的 nativeVoice 编排器（main.ts IPC 注册处）持有当前状态并在此归约；
 * voiceStore 经 IPC onStats/onState 订阅展示。
 *
 * M5（DES M5 §10.4）schema 兼容：只增字段、不改既有字段语义。新增
 * `switchMode?` / `phase?` / `activeSource?` 全部 optional，旧 renderer 可忽略。
 *
 * 状态迁移图（2.2.0 W2 改版：删兜底）：
 * ```
 * disabled ──开关开──▶ available ──开始发布──▶ active
 *    ▲                  │失败                 │任何失败(采集/发布/设备丢失)
 *    └──────开关关──────┴──▶ failed(reason)◀──┘ ──停麦 + 只收听 + toast 说明
 * ```
 *
 * 与 W1 之前的差别：失败不再回退渲染层 WebRTC 发麦（旧 `fallback` 语义），
 * 而是停麦 + 只收听；失败事实由 `status='failed'` + `reason` 承载，
 * UI 显示原因 + 诊断包入口 + 「重试」。
 *
 * 2.2.0：E2EE 已整体下线（设计 §7.1-E），状态机不再有 e2eeBlocked 维度。
 */

import type { ActiveAecSource, SwitchMode, VoicePhase } from './nativeVoiceOwner'

export type NativeVoiceStatus = 'disabled' | 'available' | 'active' | 'failed'

export interface NativeVoiceState {
  status: NativeVoiceStatus
  /** 进入 failed/disabled 的原因（toast 与设置页展示） */
  reason: string | null
  /** 采集自检是否通过（isAvailable 语义：require + 采集自检双通过才可能 available） */
  captureSelfTestOk: boolean
  /** 原生模块加载是否可用（2.2.0 删旧线：仅 native-screenshare 单 .node，NAE 入口） */
  moduleLoadOk: boolean
  /** 用户开关意图（设置页开关；与 status 解耦：意图开但 capability 未就绪时仍是 disabled） */
  switchOn: boolean
  /** M5 / 2.2.0 W2：nativeAudioMode 二态模式（optional；off/on，§8.1）。 */
  switchMode?: SwitchMode
  /** M5 / 2.2.0 W2：会话阶段（optional；idle/starting/active/failed/stopping，§8.2）。 */
  phase?: VoicePhase
  /** M5：AEC 参考源（optional；M4 canonical，NAE 路径透传 naeAecRefStatus().source）。 */
  activeSource?: ActiveAecSource
}

export type NativeVoiceEvent =
  | { type: 'switch'; on: boolean }
  | {
      type: 'capability'
      moduleLoadOk: boolean
      captureSelfTestOk: boolean
      moduleReason?: string | null
    }
  | { type: 'publishStarted' }
  | { type: 'publishFailed'; reason: string }
  | { type: 'runtimeFailure'; reason: string }
  | { type: 'stopped' }

export const INITIAL_NATIVE_VOICE_STATE: NativeVoiceState = {
  status: 'disabled',
  reason: '原生音频处理未开启',
  captureSelfTestOk: false,
  moduleLoadOk: false,
  switchOn: false,
}

const SWITCH_OFF_REASON = '用户已禁用原生音频处理'

/** 由「开关意图 + 能力」推导目标 status（disabled 链路统一出口） */
function deriveStatus(s: Pick<NativeVoiceState, 'switchOn' | 'moduleLoadOk' | 'captureSelfTestOk'>): { status: NativeVoiceStatus; reason: string | null } {
  if (!s.switchOn) return { status: 'disabled', reason: SWITCH_OFF_REASON }
  if (!s.moduleLoadOk || !s.captureSelfTestOk) {
    return { status: 'disabled', reason: s.moduleLoadOk ? '采集自检未通过' : '原生模块未加载' }
  }
  return { status: 'available', reason: null }
}

/**
 * 归约一个事件，返回新状态（不可变：总是返回新对象，便于 React/Zustand 与测试断言）。
 */
export function reduceNativeVoice(state: NativeVoiceState, event: NativeVoiceEvent): NativeVoiceState {
  switch (event.type) {
    case 'switch': {
      const next = { ...state, switchOn: event.on }
      // 运行中的 active 会话不受「开关意图」以外的瞬时事件影响：开关关 → 编排器
      // 会 stop（随后 stopped 事件落地）。这里先按意图推导目标状态。
      return { ...next, ...deriveStatus(next) }
    }

    case 'capability': {
      const next: NativeVoiceState = {
        ...state,
        moduleLoadOk: event.moduleLoadOk,
        captureSelfTestOk: event.captureSelfTestOk,
      }
      // 能力双通过：运行中的 active 会话不受能力刷新影响，保持 active
      if (event.moduleLoadOk && event.captureSelfTestOk) {
        return state.status === 'active' ? next : { ...next, ...deriveStatus(next) }
      }
      // 能力不满足：原 active/available 会话转 failed（运行期失败语义，
      // 编排器负责 stop；2.2.0 W2 起不回退渲染层发麦）；disabled 保持 disabled
      // （reason 取事件携带的具体加载原因，比 deriveStatus 的通用文案更可诊断）。
      const specificReason = event.moduleReason || (event.moduleLoadOk ? '采集自检失败' : '原生模块未加载')
      if (state.status === 'active' || state.status === 'available' || state.status === 'failed') {
        return { ...next, status: 'failed', reason: specificReason }
      }
      return { ...next, status: 'disabled', reason: specificReason }
    }

    case 'publishStarted':
      if (state.status !== 'available') return state
      return { ...state, status: 'active', reason: null }

    case 'publishFailed':
      // available 阶段发布失败 → failed（2.2.0 W2：编排器停麦，渲染层只收听）
      if (state.status !== 'available') return state
      return { ...state, status: 'failed', reason: event.reason }

    case 'runtimeFailure':
      // 运行期失败（采集/发布/设备丢失）只对 active 有意义
      if (state.status !== 'active') return state
      return { ...state, status: 'failed', reason: event.reason }

    case 'stopped':
      // 编排器确认已停止：按当前意图与能力重推（active → available/disabled）
      if (state.status !== 'active') return state
      return { ...state, ...deriveStatus(state) }

    default:
      return state
  }
}

/**
 * 由编排器状态推导 voiceStore 展示字段（nativeVoiceStatus 映射 +
 * failed toast 文案）。
 */
export function describeNativeVoice(state: NativeVoiceState): string {
  switch (state.status) {
    case 'active':
      return '原生音频引擎已生效（NAE Rust 自采自发，经原生连接发布）'
    case 'available':
      return '原生音频引擎就绪，进入语音频道后生效（NAE Rust 采集/处理）'
    case 'failed':
      return `原生音频引擎失败，已停止发麦（仅收听）：${state.reason ?? '未知原因'}`
    case 'disabled':
    default:
      return state.reason ?? '已关闭原生音频：本端只收听、不发麦'
  }
}
