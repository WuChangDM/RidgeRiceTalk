import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * §4.2.1 UDP 通道状态机（2.2.0，m02243）单测：
 * - classifyStateChange：只有变化才提示；unknown 中间态不提示；
 * - readIceTransportProtocol：假 RTCStatsReport 解析 selected pair 协议；
 * - mergeProbeState：主动探针只正向升级、永不降级/翻案；
 * - transportStore：状态迁移 + toast 派发 + 「重启后提示一次」localStorage 规则。
 */

import {
  classifyStateChange,
  readIceTransportProtocol,
  iceResultToState,
  mergeProbeState,
  transportStateLabel,
  readRoomTransport,
  TOAST_DEGRADED_CONTENT,
  TOAST_RECOVERED_CONTENT,
} from '../renderer/lib/voiceTransport'
import { useVoiceTransportStore, setVoiceTransportToastSink } from '../renderer/stores/voice/transportStore'
import type { NetworkProbeResult } from '../shared/networkProbeTypes'

// ===== classifyStateChange =====

describe('classifyStateChange（变化判定）', () => {
  it('状态不变 → null（持续保持不重复提示）', () => {
    expect(classifyStateChange('udp-ok', 'udp-ok')).toBeNull()
    expect(classifyChange('tcp-fallback', 'tcp-fallback')).toBeNull()
  })
  function classifyChange(a: 'udp-ok' | 'tcp-fallback' | 'unknown', b: 'udp-ok' | 'tcp-fallback' | 'unknown') {
    return classifyStateChange(a, b)
  }

  it('udp-ok → tcp-fallback → degraded', () => {
    const c = classifyStateChange('udp-ok', 'tcp-fallback')
    expect(c).toEqual({ from: 'udp-ok', to: 'tcp-fallback', kind: 'degraded' })
  })

  it('tcp-fallback → udp-ok → recovered（用户点名的恢复提示）', () => {
    const c = classifyStateChange('tcp-fallback', 'udp-ok')
    expect(c).toEqual({ from: 'tcp-fallback', to: 'udp-ok', kind: 'recovered' })
  })

  it('unknown → 确定 → 按目标态定级（重启后首个状态提示一次）', () => {
    expect(classifyStateChange('unknown', 'tcp-fallback')?.kind).toBe('degraded')
    expect(classifyStateChange('unknown', 'udp-ok')?.kind).toBe('recovered')
  })

  it('→ unknown 中间态 → null（不可判负不提示）', () => {
    expect(classifyStateChange('udp-ok', 'unknown')).toBeNull()
    expect(classifyStateChange('tcp-fallback', 'unknown')).toBeNull()
  })
})

// ===== readIceTransportProtocol（假 stats 报表）=====

function fakeStats(entries: Array<Record<string, unknown>>): { forEach: (cb: (r: Record<string, unknown>) => void) => void } {
  return { forEach: (cb) => entries.forEach(cb) }
}

const UDP_STATS = fakeStats([
  { type: 'transport', id: 'T1', selectedCandidatePairId: 'P1' },
  { type: 'candidate-pair', id: 'P1', selected: true, localCandidateId: 'L1', remoteCandidateId: 'R1', state: 'succeeded' },
  { type: 'local-candidate', id: 'L1', candidateType: 'prflx', protocol: 'udp' },
  { type: 'remote-candidate', id: 'R1', candidateType: 'host', protocol: 'udp' },
])

const TCP_RELAY_STATS = fakeStats([
  { type: 'transport', id: 'T1', selectedCandidatePairId: 'P2' },
  { type: 'candidate-pair', id: 'P2', selected: true, localCandidateId: 'L2', remoteCandidateId: 'R2' },
  { type: 'local-candidate', id: 'L2', candidateType: 'relay', protocol: 'tcp' },
  { type: 'remote-candidate', id: 'R2', candidateType: 'relay', protocol: 'tcp' },
])

const TURN_UDP_STATS = fakeStats([
  { type: 'transport', id: 'T1', selectedCandidatePairId: 'P3' },
  { type: 'candidate-pair', id: 'P3', selected: true, localCandidateId: 'L3', remoteCandidateId: 'R3' },
  { type: 'local-candidate', id: 'L3', candidateType: 'relay', protocol: 'udp' },
  { type: 'remote-candidate', id: 'R3', candidateType: 'relay', protocol: 'udp' },
])

const NO_SELECTION = fakeStats([
  { type: 'transport', id: 'T1' },
  { type: 'candidate-pair', id: 'P9', selected: false },
])

describe('readIceTransportProtocol（ICE selected pair 解析）', () => {
  it('UDP host/prflx → udp', () => {
    expect(readIceTransportProtocol(UDP_STATS)).toEqual({ protocol: 'udp', candidateType: 'host', relay: false })
  })

  it('TCP relay（TURN over TCP）→ tcp（tcp-fallback 权威信号）', () => {
    const r = readIceTransportProtocol(TCP_RELAY_STATS)
    expect(r?.protocol).toBe('tcp')
    expect(r?.relay).toBe(true)
  })

  it('TURN over UDP relay → udp（非降级）', () => {
    const r = readIceTransportProtocol(TURN_UDP_STATS)
    expect(r?.protocol).toBe('udp')
    expect(r?.relay).toBe(true)
  })

  it('无 selected pair → null（不误判）', () => {
    expect(readIceTransportProtocol(NO_SELECTION)).toBeNull()
    expect(readIceTransportProtocol(null)).toBeNull()
  })

  it('transport 缺 selectedCandidatePairId → 回退 candidate-pair selected=true（Chrome 兼容）', () => {
    const stats = fakeStats([
      { type: 'candidate-pair', id: 'P1', selected: true, remoteCandidateId: 'R1' },
      { type: 'remote-candidate', id: 'R1', candidateType: 'host', protocol: 'udp' },
    ])
    expect(readIceTransportProtocol(stats)?.protocol).toBe('udp')
  })

  it('iceResultToState：udp→udp-ok / tcp→tcp-fallback / null→unknown', () => {
    expect(iceResultToState({ protocol: 'udp' })).toBe('udp-ok')
    expect(iceResultToState({ protocol: 'tcp' })).toBe('tcp-fallback')
    expect(iceResultToState(null)).toBe('unknown')
  })
})

// ===== mergeProbeState（主动探针只正向升级）=====

function probe(over: Partial<NetworkProbeResult>): NetworkProbeResult {
  return {
    udpStunResponded: false, udpPort: 7882, udpLatencyMs: null,
    triedTurn: false, turnStunResponded: false,
    tcpReachable: true, tcpPort: 7881, tcpLatencyMs: 5,
    at: Date.now(), detail: '',
    ...over,
  }
}

describe('mergeProbeState（探针合并）', () => {
  it('STUN 回包 → udp-ok（unknown 也能升）', () => {
    expect(mergeProbeState('unknown', probe({ udpStunResponded: true }))).toBe('udp-ok')
  })

  it('无回包 → 保持原态（unknown 不变、tcp-fallback 不被翻案、udp-ok 不被降级）', () => {
    const p = probe({ udpStunResponded: false })
    expect(mergeProbeState('unknown', p)).toBe('unknown')
    expect(mergeProbeState('tcp-fallback', p)).toBe('tcp-fallback')
    expect(mergeProbeState('udp-ok', p)).toBe('udp-ok')
  })

  it('null 探针 → 保持原态', () => {
    expect(mergeProbeState('tcp-fallback', null)).toBe('tcp-fallback')
  })
})

// ===== transportStore（状态迁移 + toast + 重启一次规则）=====

describe('transportStore（状态机 store）', () => {
  beforeEach(() => {
    localStorage.clear()
    useVoiceTransportStore.getState().resetTransport()
  })

  it('observeRoom：ICE udp → udp-ok + recovered toast（首探明）', async () => {
    const toasts: Array<{ type: string; title: string }> = []
    setVoiceTransportToastSink((t) => toasts.push({ type: t.type, title: t.title }))
    const room = {
      engine: { pcManager: { publisher: { getStats: async () => UDP_STATS } } },
    }
    await useVoiceTransportStore.getState().observeRoom(room)
    expect(useVoiceTransportStore.getState().state).toBe('udp-ok')
    expect(toasts).toHaveLength(1)
    expect(toasts[0].title).toContain('恢复')
    setVoiceTransportToastSink(null)
  })

  it('同态重复观测 → 不再弹（只有变化才提示）', async () => {
    const toasts: unknown[] = []
    setVoiceTransportToastSink(() => toasts.push({}))
    const room = { engine: { pcManager: { publisher: { getStats: async () => UDP_STATS } } } }
    await useVoiceTransportStore.getState().observeRoom(room)
    await useVoiceTransportStore.getState().observeRoom(room)
    await useVoiceTransportStore.getState().observeRoom(room)
    expect(toasts).toHaveLength(1)
    setVoiceTransportToastSink(null)
  })

  it('udp-ok → tcp-fallback → degraded toast；→ 恢复 → recovered toast', async () => {
    const toasts: string[] = []
    setVoiceTransportToastSink((t) => toasts.push(t.title))
    const udpRoom = { engine: { pcManager: { publisher: { getStats: async () => UDP_STATS } } } }
    const tcpRoom = { engine: { pcManager: { publisher: { getStats: async () => TCP_RELAY_STATS } } } }
    await useVoiceTransportStore.getState().observeRoom(udpRoom)
    await useVoiceTransportStore.getState().observeRoom(tcpRoom)
    expect(useVoiceTransportStore.getState().state).toBe('tcp-fallback')
    expect(toasts[1]).toContain('降级')
    // 持续 tcp → 不再弹
    await useVoiceTransportStore.getState().observeRoom(tcpRoom)
    expect(toasts).toHaveLength(2)
    // 恢复 → recovered 一次
    await useVoiceTransportStore.getState().observeRoom(udpRoom)
    expect(toasts).toHaveLength(3)
    expect(toasts[2]).toContain('恢复')
    setVoiceTransportToastSink(null)
  })

  it('重启后同状态不再提示（localStorage 按状态记忆）', async () => {
    localStorage.clear()
    const toasts: string[] = []
    setVoiceTransportToastSink((t) => toasts.push(t.title))
    const udpRoom = { engine: { pcManager: { publisher: { getStats: async () => UDP_STATS } } } }
    await useVoiceTransportStore.getState().observeRoom(udpRoom)
    expect(toasts).toHaveLength(1)
    // 模拟重启：store 复位但 localStorage 保留
    useVoiceTransportStore.getState().resetTransport()
    await useVoiceTransportStore.getState().observeRoom(udpRoom)
    expect(toasts).toHaveLength(1) // 不再弹
    // 变化后新状态首次会提示
    const tcpRoom = { engine: { pcManager: { publisher: { getStats: async () => TCP_RELAY_STATS } } } }
    await useVoiceTransportStore.getState().observeRoom(tcpRoom)
    expect(toasts).toHaveLength(2)
    expect(toasts[1]).toContain('降级')
    setVoiceTransportToastSink(null)
  })

  it('stats 读取异常 → 保持原态（读不到不误判）', async () => {
    const badRoom = {
      engine: { pcManager: { publisher: { getStats: async () => { throw new Error('pc closed') } } } },
    }
    await useVoiceTransportStore.getState().observeRoom(badRoom)
    expect(useVoiceTransportStore.getState().state).toBe('unknown')
  })

  it('readRoomTransport：publisher 失败回退 subscriber', async () => {
    const room = {
      engine: {
        pcManager: {
          publisher: { getStats: async () => { throw new Error('closed') } },
          subscriber: { getStats: async () => TCP_RELAY_STATS },
        },
      },
    }
    const r = await readRoomTransport(room)
    expect(r?.protocol).toBe('tcp')
  })
})

describe('transportStateLabel（设置页状态行）', () => {
  it('三态文案与设计文档 §4.2.1 一致', () => {
    expect(transportStateLabel('udp-ok')).toBe('语音通道：UDP（推荐）')
    expect(transportStateLabel('tcp-fallback')).toBe('语音通道：TCP 备用（网络可能限制 UDP）')
    expect(transportStateLabel('unknown')).toContain('未探明')
  })

  it('toast 文案完整（用户原文）', () => {
    expect(TOAST_DEGRADED_CONTENT).toContain('TCP 备用通道')
    expect(TOAST_DEGRADED_CONTENT).toContain('延迟可能更高')
    expect(TOAST_RECOVERED_CONTENT).toContain('已恢复')
  })
})
