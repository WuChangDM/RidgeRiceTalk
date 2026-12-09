/**
 * §4.2.1 语音传输通道状态机 store（2.2.0，交接 P1 用户需求 m02243）。
 *
 * 数据流：
 * - **会话内权威**：App 层定时器（30s）+ RoomEvent 触发 → `readRoomTransport(voiceRoom.room)`
 *   → `applyIceObservation`（候选协议 → 三态）；
 * - **无会话正向探针**：主进程 `network-probe` IPC（5min 周期 + online/offline/切服触发）
 *   → `applyProbe`（只正向升级，永不降级）；
 * - 状态**变化**时 toast 一次（classifyStateChange → App 层 addToast），持续保持不重复；
 * - 重启后首个状态提示一次：`restNotified` 持久化到 localStorage
 *   （`rrt.voice.transport.notified.<state>`——按状态记忆，状态变化后重置，天然满足
 *   「重启客户端后按当前状态提示一次、不要每次心跳都提示」）。
 *
 * 注意：本 store 不 import voiceStore（避免 store 间循环依赖）；App 层负责把
 * `useVoiceStore.getState().room` 喂进来。
 */

import { create } from 'zustand'
import { devtools } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import type { NetworkProbeResult, NetworkProbeState } from '@shared/networkProbeTypes'
import {
  classifyStateChange,
  mergeProbeState,
  readRoomTransport,
  iceResultToState,
  TOAST_DEGRADED_TITLE,
  TOAST_DEGRADED_CONTENT,
  TOAST_RECOVERED_TITLE,
  TOAST_RECOVERED_CONTENT,
  type VoiceRoomLike,
} from '@lib/voiceTransport'
import type { ToastType } from '@stores/types'

/** localStorage key 前缀（按状态记忆「重启后已提示过」，状态变化自动失效） */
const REST_NOTIFIED_KEY_PREFIX = 'rrt.voice.transport.notified.'
/** 主动探针默认周期（可配 RRT_UDP_PROBE_INTERVAL_MS） */
const PROBE_INTERVAL_DEFAULT_MS = 5 * 60_000

export interface VoiceTransportToast {
  type: ToastType
  title: string
  content: string
}

export interface VoiceTransportState {
  /** 三态通道状态 */
  state: NetworkProbeState
  /** 最近一次会话内 ICE 观测（协议/时间） */
  lastIce: { protocol: 'udp' | 'tcp'; at: number } | null
  /** 最近一轮主进程主动探针结果 */
  lastProbe: NetworkProbeResult | null
  /** 「重启后按当前状态提示一次」是否已提示（对当前 state） */
  restNotified: boolean
}

export interface VoiceTransportActions {
  /** 会话内 ICE 观测（App 层定时/事件调用，传入 voiceStore.room） */
  observeRoom: (room: VoiceRoomLike | null | undefined) => Promise<void>
  /** 主进程主动探针结果（经 IPC 拿到后调用） */
  applyProbe: (probe: NetworkProbeResult | null) => void
  /** 手动重置（登出/切服） */
  resetTransport: () => void
}

export type VoiceTransportStore = VoiceTransportState & VoiceTransportActions

/** 状态 → 重启提示持久化 key */
function restNotifiedKey(state: NetworkProbeState): string {
  return REST_NOTIFIED_KEY_PREFIX + state
}

function readRestNotified(state: NetworkProbeState): boolean {
  try {
    return window.localStorage.getItem(restNotifiedKey(state)) === '1'
  } catch {
    return false
  }
}

function writeRestNotified(state: NetworkProbeState, notified: boolean): void {
  try {
    if (notified) {
      window.localStorage.setItem(restNotifiedKey(state), '1')
    } else {
      window.localStorage.removeItem(restNotifiedKey(state))
    }
  } catch {
    /* localStorage 不可用（隐私模式等）→ 退化为每次会话提示一次，可接受 */
  }
}

/**
 * 统一状态迁移入口：算出 toast（变化才弹）并落 store。
 * 「重启后提示一次」规则：toast 弹出或状态确认但已通知过 → restNotified=true；
 * unknown 中间态不写通知（不消耗「一次」机会）。
 */
type ImmerSet = (fn: (s: VoiceTransportState) => void, replace?: false, action?: string) => void

function transition(
  set: ImmerSet,
  previous: VoiceTransportState,
  next: NetworkProbeState,
  ice?: { protocol: 'udp' | 'tcp' } | null,
): VoiceTransportToast | null {
  if (next === previous.state) {
    // 无变化：只补记 ICE 观测时间（不弹、不动 notified）
    if (ice) {
      set((s) => { s.lastIce = { protocol: ice.protocol, at: Date.now() } }, false, 'voiceTransport/ice-refresh')
    }
    return null
  }
  const change = classifyStateChange(previous.state, next)
  if (!change) {
    // 理论不可达（classifyStateChange 对所有迁移给了判定）；防御：不弹
    set((s) => { s.state = next }, false, 'voiceTransport/silent')
    return null
  }
  // 提示规则（用户口径「只有变化的时候才提示」）：
  // - 「重启后按当前状态提示一次」只作用于**首个确定状态**（unknown → 确定）：
  //   localStorage 按状态记忆，同状态重启不再弹；
  // - 首探明之后的活迁移（udp↔tcp 往返）**每次变化都提示**（回到曾到过的状态也提示
  //   ——这正是用户要的「恢复再提示一下」语义），不受 localStorage 抑制。
  const isFirstDetection = previous.state === 'unknown'
  const toast: VoiceTransportToast | null = isFirstDetection && readRestNotified(next)
    ? null // 重启后该状态已提示过 → 首探明不再弹（后续变化照常弹）
    : change.kind === 'degraded'
      ? { type: 'warning', title: TOAST_DEGRADED_TITLE, content: TOAST_DEGRADED_CONTENT }
      : { type: 'success', title: TOAST_RECOVERED_TITLE, content: TOAST_RECOVERED_CONTENT }
  if (isFirstDetection) writeRestNotified(next, true)
  set((s) => {
    s.state = next
    s.restNotified = true
    if (ice) s.lastIce = { protocol: ice.protocol, at: Date.now() }
  }, false, 'voiceTransport/' + change.kind)
  return toast
}

export const useVoiceTransportStore = create<VoiceTransportStore>()(
  devtools(
    immer((set) => ({
      state: 'unknown' as NetworkProbeState,
      lastIce: null,
      lastProbe: null,
      restNotified: false,

      observeRoom: async (room) => {
        const ice = await readRoomTransport(room)
        if (!ice) return // 无选中 pair（未连上/形状不符）：保持原态，绝不误判
        const st = useVoiceTransportStore.getState()
        const next = iceResultToState(ice)
        const toast = transition(set, st, next, ice)
        if (toast) notifyToast(toast)
      },

      applyProbe: (probe) => {
        const st = useVoiceTransportStore.getState()
        set((s) => { s.lastProbe = probe }, false, 'voiceTransport/probe')
        const next = mergeProbeState(st.state, probe)
        // 探针只正向升级：unknown → udp-ok 会走 transition 弹「恢复」提示吗？
        // ——不会弹：这是首探明而非降级恢复，但 classifyStateChange 对
        // unknown→udp-ok 给 recovered；首探明就提示一次符合「重启后按当前状态提示一次」
        // 口径（用户知道当前是 UDP 也是有价值信息），保留。
        const toast = transition(set, st, next)
        if (toast) notifyToast(toast)
      },

      resetTransport: () => {
        set((s) => {
          s.state = 'unknown'
          s.lastIce = null
          s.lastProbe = null
          s.restNotified = false
        }, false, 'voiceTransport/reset')
      },
    })),
  ),
)

/** toast 派发点（模块级注入，测试可替换；App 层无需重复接线） */
let toastSink: ((toast: VoiceTransportToast) => void) | null = null
export function setVoiceTransportToastSink(sink: ((toast: VoiceTransportToast) => void) | null): void {
  toastSink = sink
}
function notifyToast(toast: VoiceTransportToast): void {
  if (toastSink) {
    toastSink(toast)
  } else {
    // sink 未接线（极早期）：console 留痕不丢信息
    console.warn('[voiceTransport] 状态变化（toast sink 未接线）:', toast.title, toast.content)
  }
}

/** 主进程探针调用（App 层周期/事件触发；electronAPI 桥缺失时静默返回 null） */
export async function runTransportProbe(livekitUrl?: string | null, mediaUdpPort?: number | null): Promise<NetworkProbeResult | null> {
  try {
    const api = (window as unknown as { electronAPI?: { networkProbe?: (opts: { livekitUrl?: string; udpPort?: number }) => Promise<NetworkProbeResult | null> } }).electronAPI
    if (!api?.networkProbe) return null
    return await api.networkProbe({ livekitUrl: livekitUrl || undefined, udpPort: mediaUdpPort ?? undefined })
  } catch (err) {
    // 探测失败不能炸主流程（规则：网络调用失败留痕即可）
    console.warn('[voiceTransport] 主动探针失败:', err)
    return null
  }
}

/** 主动探针周期（RRT_UDP_PROBE_INTERVAL_MS 可配，默认 5min；下限 30s 防配置错误刷爆） */
export function probeIntervalMs(): number {
  // T-P41-03 台架修复（known_issues 记档）：renderer 无 Node process（vite 不注入），
  // 裸 process.env 在 App 挂载即抛 ReferenceError 白屏；安全读取后行为不变
  // （浏览器侧恒取默认 5min；该 env 注入通道本就只对 main 进程有意义）。
  let rawRaw: string | undefined
  try { rawRaw = typeof process !== 'undefined' ? process.env?.RRT_UDP_PROBE_INTERVAL_MS : undefined } catch { rawRaw = undefined }
  const raw = Number(rawRaw)
  if (Number.isFinite(raw) && raw >= 30_000) return raw
  return PROBE_INTERVAL_DEFAULT_MS
}
