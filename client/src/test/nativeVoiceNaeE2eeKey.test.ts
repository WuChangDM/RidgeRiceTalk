import { describe, expect, it, vi } from 'vitest'
import { startNae, readNaeStats } from '../main/nativeVoiceNae'

/**
 * T-P42-05 回归锚：napi-rs 数字边界断词（e2EeKey/e2Ee）。
 *
 * 台架实证（2026-11-24）：rust 字段 `e2ee_key` 经 napi-rs 生成的 JS 属性名是
 * `e2EeKey`（不是 e2eeKey）；rust `e2ee` → JS 键 `e2Ee`。传错名被 napi 静默
 * 忽略 → 加密房静默降级明文。本文件钉死 startNae 的改名透传与 readNaeStats
 * 的键名兼容，防回归。
 */

describe('T-P42-05 startNae e2EeKey 改名透传', () => {
  it('e2eeKey 传入时以 e2EeKey 到达 napi 层（其余字段不动）', () => {
    // mock 声明入参形参（napi opts 形状），mock.calls[0][0] 才有类型
    const naeStartCapture = vi.fn((_opts: Record<string, unknown>) => ({ engine: 'nae' }))
    // naeModuleAvailable 要求两个导出都在（旧 .node 探测契约）
    const naeStopCapture = vi.fn(() => ({ stopped: true, framesPublished: 0 }))
    startNae({ naeStartCapture, naeStopCapture } as unknown as Parameters<typeof startNae>[0], {
      url: 'wss://lk/room', token: 'tok', identity: 'u1',
      videoDownlink: true, e2eeKey: 'ab'.repeat(32),
    } as Parameters<typeof startNae>[1])
    const arg = naeStartCapture.mock.calls[0]?.[0] as Record<string, unknown>
    expect(arg.e2EeKey).toBe('ab'.repeat(32))
    expect(arg.e2eeKey).toBeUndefined()
    expect(arg.e2ee_key).toBeUndefined()
    expect(arg.videoDownlink).toBe(true)
    expect(arg.url).toBe('wss://lk/room')
  })

  it('e2eeKey 为空/缺省时不注入 e2EeKey（明文会话路径）', () => {
    const naeStartCapture = vi.fn((_opts: Record<string, unknown>) => ({ engine: 'nae' }))
    const naeStopCapture = vi.fn(() => ({ stopped: true, framesPublished: 0 }))
    startNae({ naeStartCapture, naeStopCapture } as unknown as Parameters<typeof startNae>[0], { url: 'w', token: 't', identity: 'i', e2eeKey: '' } as Parameters<typeof startNae>[1])
    startNae({ naeStartCapture, naeStopCapture } as unknown as Parameters<typeof startNae>[0], { url: 'w', token: 't', identity: 'i' } as Parameters<typeof startNae>[1])
    for (const call of naeStartCapture.mock.calls) {
      expect((call?.[0] as Record<string, unknown> | undefined)?.e2EeKey).toBeUndefined()
    }
  })
})

describe('T-P42-05 readNaeStats e2ee 归一化（e2Ee 键兼容）', () => {
  it('rust 直传形状（e2Ee + camelCase 内字段）→ 归一化 e2ee', () => {
    const s = readNaeStats({ naeStats: () => ({
      running: true, connected: true,
      e2Ee: { enabled: true, localState: 'Ok', transitions: ['Ok=3'], lastStateAtMs: 1795537890526 },
    }) })
    expect(s?.e2ee).toEqual({
      enabled: true, localState: 'Ok', transitions: ['Ok=3'], lastStateAtMs: 1795537890526,
    })
  })

  it('手写 snake_case 形状（e2ee/local_state/last_state_at_ms）→ 同样归一化', () => {
    const s = readNaeStats({ naeStats: () => ({
      e2ee: { enabled: true, local_state: 'Ok', transitions: ['Ok=1'], last_state_at_ms: 123 },
    }) })
    expect(s?.e2ee).toEqual({ enabled: true, localState: 'Ok', transitions: ['Ok=1'], lastStateAtMs: 123 })
  })

  it('旧 .node 无 e2ee 字段 → undefined（不猜）', () => {
    const s = readNaeStats({ naeStats: () => ({ running: true, connected: true }) })
    expect(s?.e2ee).toBeUndefined()
  })

  it('明文会话（enabled=false）→ enabled false 透传', () => {
    const s = readNaeStats({ naeStats: () => ({ e2Ee: { enabled: false, localState: null, transitions: [], lastStateAtMs: 0 } }) })
    expect(s?.e2ee).toEqual({ enabled: false, localState: null, transitions: [], lastStateAtMs: 0 })
  })
})
