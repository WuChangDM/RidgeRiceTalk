// @vitest-environment node
// ↑ 主进程 net/dgram 真 socket 回放：happy-dom 会 stub 事件循环调度，dgram 的
// bind/message 回调不触发（实证：listening 事件 5s 不 resolve）→ 必须用纯 node 环境。
import { describe, it, expect } from 'vitest'
import dgram from 'dgram'

/**
 * §4.2.1 主进程主动探针单测（纯函数部分 + 真实 socket 回放）：
 * - parseEndpoint：端点解析；
 * - applyProbeToState：正向升级、永不降级；
 * - runNetworkProbe 对本地假 TURN 端点实测（起一个真 STUN responder）。
 */

import {
  parseEndpoint,
  applyProbeToState,
  runNetworkProbe,
  DEFAULT_TURN_UDP_PORT,
} from '../main/networkProbe'
import type { NetworkProbeResult } from '../shared/networkProbeTypes'

describe('parseEndpoint', () => {
  it('ws://host:7880 → host + 7880', () => {
    expect(parseEndpoint('ws://lk.example.com:7880')).toEqual({ host: 'lk.example.com', port: 7880 })
  })
  it('wss://host/livekit → 443', () => {
    expect(parseEndpoint('wss://lk.example.com/livekit')).toEqual({ host: 'lk.example.com', port: 443 })
  })
  it('空/非法 → null', () => {
    expect(parseEndpoint(undefined)).toBeNull()
    expect(parseEndpoint('::::')).toBeNull()
  })
})

describe('applyProbeToState（正向升级）', () => {
  const ok = { udpStunResponded: true } as NetworkProbeResult
  const silent = { udpStunResponded: false } as NetworkProbeResult
  it('STUN 回包 → udp-ok', () => {
    expect(applyProbeToState('unknown', ok)).toBe('udp-ok')
    expect(applyProbeToState('tcp-fallback', ok)).toBe('udp-ok')
  })
  it('静默 → 保持原态（永不主动降级/翻案）', () => {
    expect(applyProbeToState('unknown', silent)).toBe('unknown')
    expect(applyProbeToState('udp-ok', silent)).toBe('udp-ok')
    expect(applyProbeToState('tcp-fallback', silent)).toBe('tcp-fallback')
  })
  it('null → 保持原态', () => {
    expect(applyProbeToState('udp-ok', null)).toBe('udp-ok')
  })
})

describe('runNetworkProbe（真实 socket 回放）', () => {
  it('无 livekitUrl → null', async () => {
    expect(await runNetworkProbe({})).toBeNull()
  })

  /** 显式 bind(0, cb)：node 24 下隐式 bind 的 listening 事件在 vitest 环境不触发（实证），必须显式回调 */
  function startStunResponder(): Promise<{ socket: dgram.Socket; port: number }> {
    return new Promise((resolve, reject) => {
      const responder = dgram.createSocket('udp4')
      responder.once('error', reject)
      responder.on('message', (msg, rinfo) => {
        if (msg.length >= 20 && msg.readUInt16BE(0) === 0x0001) {
          const resp = Buffer.from(msg) // 同事务 ID 回 success（最简：改 type 为 0x0101）
          resp.writeUInt16BE(0x0101, 0)
          resp.writeUInt16BE(0x0000, 2) // 无属性
          responder.send(resp, rinfo.port, rinfo.address)
        }
      })
      responder.bind(0, () => resolve({ socket: responder, port: (responder.address() as { port: number }).port }))
    })
  }

  it('双端点全部静默 → 不判负（udpStunResponded=false + triedTurn + 文案）', async () => {
    // 媒体口与 TURN 口都无人监听（本机 127.0.0.1 高位口静默）
    const result = await runNetworkProbe({
      livekitUrl: 'ws://127.0.0.1:59999',
      udpPort: 59998,
      timeoutMs: 400,
    })
    expect(result).not.toBeNull()
    expect(result!.udpStunResponded).toBe(false)
    expect(result!.triedTurn).toBe(true)
    expect(result!.detail).toContain('不判负')
  }, 8000)

  it('媒体口直接回包 → udp-ok 且不试 TURN', async () => {
    const { socket, port } = await startStunResponder()
    try {
      const result = await runNetworkProbe({ livekitUrl: `ws://127.0.0.1:${port + 1}`, udpPort: port, timeoutMs: 1500 })
      expect(result!.udpStunResponded).toBe(true)
      expect(result!.triedTurn).toBe(false)
      expect(applyProbeToState('unknown', result)).toBe('udp-ok')
    } finally {
      socket.close()
    }
  }, 8000)
})

describe('常量对齐', () => {
  it('TURN 默认口 = 3478（与服务端内嵌 TURN 默认一致）', () => {
    expect(DEFAULT_TURN_UDP_PORT).toBe(3478)
  })
})
