/**
 * §4.2.1 语音传输通道状态机（2.2.0，交接 P1 用户需求 m02243）。
 *
 * 三态 `udp-ok | tcp-fallback | unknown`：
 * - **权威信号**来自语音会话内 ICE selected candidate pair（本文件 `readIceTransportProtocol`
 *   从 livekit-client 公开 API `room.engine.pcManager` 的 `publisher/subscriber`（PCTransport）
 *   读 `getStats()`：candidate-pair(selected) → local/remote candidate 的 protocol）。
 * - **正向探针**来自主进程 `networkProbe.ts`（STUN 回包=确定 UDP 可达）。
 * - 提示策略（用户拍板）：**只有状态变化才提示一次**；持续保持不重复；重启后按当前
 *   状态提示一次（由持久化 flag 实现：首个状态 + 未提示过 → 提示）。
 */

import type { NetworkProbeResult, NetworkProbeState } from '@shared/networkProbeTypes'

export type { NetworkProbeState }

/** 状态变化事件（toast 文案照设计文档 §4.2.1，面向不懂网络的用户） */
export interface TransportStateChange {
  from: NetworkProbeState
  to: NetworkProbeState
  kind: 'degraded' | 'recovered'
}

export const TOAST_DEGRADED_TITLE = '语音网络降级'
export const TOAST_DEGRADED_CONTENT =
  '检测到语音 UDP 通道不可用，正在使用 TCP 备用通道。通话可以继续，但延迟可能更高、弱网下更容易卡顿。'
export const TOAST_RECOVERED_TITLE = '语音网络恢复'
export const TOAST_RECOVERED_CONTENT = '语音 UDP 通道已恢复，延迟与稳定性会更好。'

/** 设置页常驻状态行文案（unknown 态给可操作指引） */
export function transportStateLabel(state: NetworkProbeState): string {
  switch (state) {
    case 'udp-ok': return '语音通道：UDP（推荐）'
    case 'tcp-fallback': return '语音通道：TCP 备用（网络可能限制 UDP）'
    default: return '语音通道：未探明（加入语音频道后自动检测）'
  }
}

/** 是否应就该变化弹 toast（只有变化才提示；unknown 中间态不提示） */
export function classifyStateChange(from: NetworkProbeState, to: NetworkProbeState): TransportStateChange | null {
  if (from === to) return null
  if (to === 'unknown') return null // 中间态不提示（探测不可判负）
  if (from === 'unknown') {
    // 首个确定状态：会话内首次判明也提示一次（含重启后第一状态）
    return { from, to, kind: to === 'udp-ok' ? 'recovered' : 'degraded' }
  }
  if (from === 'tcp-fallback' && to === 'udp-ok') return { from, to, kind: 'recovered' }
  if (from === 'udp-ok' && to === 'tcp-fallback') return { from, to, kind: 'degraded' }
  return null
}

/** 主动探针 → 状态合并（只做正向升级，永不降级/翻案，见 networkProbe.applyProbeToState 注释） */
export function mergeProbeState(previous: NetworkProbeState, probe: NetworkProbeResult | null): NetworkProbeState {
  if (probe && probe.udpStunResponded) return 'udp-ok'
  return previous
}

// ===== ICE selected pair 读取（会话内权威信号） =====

/**
 * 从 RTCStatsReport 解析 selected candidate pair 的传输协议。
 * 纯函数（输入任意 stats-like 对象，便于单测用假 report 断言）。
 *
 * 解析规则（W3C stats-dict）：
 * - `transport` 项的 `selectedCandidatePairId` → 选中 pair；
 * - 无 transport 项时回退 `candidate-pair` 中 `selected===true`（Chrome 兼容）；
 * - 选中 pair 的 `localCandidateId`/`remoteCandidateId` → 对应 `local-candidate`/
 *   `remote-candidate` 的 `protocol`（'udp' | 'tcp'）。
 *   relay（TURN）候选同理——TURN over UDP 的 protocol 也是 'udp'，TCP TURN 是 'tcp'。
 *
 * 返回 null 表示 stats 里还没有选中 pair（会话未建立/ICE 未收敛）。
 */
export function readIceTransportProtocol(stats: StatsReportLike | null | undefined): { protocol: 'udp' | 'tcp'; candidateType: string; relay: boolean } | null {
  if (!stats || typeof stats.forEach !== 'function') return null
  const reports: Record<string, unknown>[] = []
  stats.forEach((r) => { reports.push(r as Record<string, unknown>) })

  let selectedPairId: string | null = null
  const pairs = new Map<string, Record<string, unknown>>()
  const candidates = new Map<string, Record<string, unknown>>()

  for (const r of reports) {
    switch (r.type) {
      case 'transport': {
        const pairId = typeof r.selectedCandidatePairId === 'string' ? r.selectedCandidatePairId : null
        if (pairId) selectedPairId = pairId
        break
      }
      case 'candidate-pair': {
        if (typeof r.id === 'string') pairs.set(r.id, r)
        if (r.selected === true && !selectedPairId) {
          selectedPairId = typeof r.id === 'string' ? r.id : null
        }
        break
      }
      case 'local-candidate':
      case 'remote-candidate': {
        if (typeof r.id === 'string') candidates.set(r.id, r)
        break
      }
      default:
        break
    }
  }
  if (!selectedPairId) return null
  const pair = pairs.get(selectedPairId)
  if (!pair) return null

  // 优先 remote candidate（对端真实入流协议）；回退 local
  const ids = [pair.remoteCandidateId, pair.localCandidateId]
  for (const id of ids) {
    if (typeof id !== 'string') continue
    const c = candidates.get(id)
    if (!c) continue
    const protocol = c.protocol === 'tcp' ? 'tcp' : c.protocol === 'udp' ? 'udp' : null
    if (!protocol) continue
    const candidateType = typeof c.candidateType === 'string' ? c.candidateType : ''
    const relay = candidateType === 'relay'
    // relay( TURN) over UDP：protocol='udp'，视作 UDP 可达（非 TCP 降级）
    return { protocol, candidateType, relay }
  }
  return null
}

/** ICE 读取结果 → 状态（会话内权威判定） */
export function iceResultToState(ice: { protocol: 'udp' | 'tcp' } | null): NetworkProbeState {
  if (!ice) return 'unknown'
  return ice.protocol === 'udp' ? 'udp-ok' : 'tcp-fallback'
}

/** livekit-client Room 的最小形状（engine.pcManager 只在运行中存在；测试注入假实现） */
export interface StatsReportLike {
  forEach: (cb: (report: Record<string, unknown>) => void) => void
}

export interface VoiceRoomLike {
  engine?: {
    pcManager?: {
      publisher?: { getStats(): Promise<StatsReportLike> }
      subscriber?: { getStats(): Promise<StatsReportLike> }
    }
  } | null
}

/**
 * 从 livekit Room 读当前 ICE 选中 pair 协议（publisher 优先，失败回退 subscriber）。
 * 任何异常/形状不符返回 null（状态机保持原态——绝不因读取失败误判降级）。
 */
export async function readRoomTransport(room: VoiceRoomLike | null | undefined): Promise<{ protocol: 'udp' | 'tcp'; candidateType: string; relay: boolean } | null> {
  const transports = [room?.engine?.pcManager?.publisher, room?.engine?.pcManager?.subscriber]
  for (const t of transports) {
    if (!t || typeof t.getStats !== 'function') continue
    try {
      const stats = await t.getStats()
      const parsed = readIceTransportProtocol(stats)
      if (parsed) return parsed
    } catch {
      // 该 transport 读取失败（如 pc 已关）：试下一个；全部失败 → null（保持原态）
    }
  }
  return null
}
