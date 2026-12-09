/**
 * M1 影子模式：RRT_NAE 未设时必须完全无副作用（不读 NAE、不改变既有 stats 形状）。
 * 这是「默认关闭」的回归护栏——真切换在 P1-5/P2。
 */
import { describe, expect, it } from 'vitest'
import { isNaeShadowEnabled, probeNaeShadow } from '../main/nativeVoice'

const mods = (share: any) => ({ audio: {}, share }) as any

describe('NAE 影子模式开关（M1）', () => {
  it('未设 RRT_NAE 时关闭', () => {
    expect(isNaeShadowEnabled({})).toBe(false)
    expect(isNaeShadowEnabled({ RRT_NAE: '' })).toBe(false)
    expect(isNaeShadowEnabled({ RRT_NAE: '0' })).toBe(false)
  })

  it('RRT_NAE=1/true 时开启', () => {
    expect(isNaeShadowEnabled({ RRT_NAE: '1' })).toBe(true)
    expect(isNaeShadowEnabled({ RRT_NAE: 'true' })).toBe(true)
    expect(isNaeShadowEnabled({ RRT_NAE: ' TRUE ' })).toBe(true)
  })

  it('关闭时不调用 naeProbe（零副作用）', () => {
    let called = 0
    const share = { naeProbe: () => { called++; return { enabled: true } } }
    expect(probeNaeShadow(mods(share), {})).toEqual({ enabled: false, supported: false, version: null, reason: null })
    expect(called).toBe(0)
  })

  it('旧 .node 无 naeProbe 时给出可读原因', () => {
    const r = probeNaeShadow(mods({}), { RRT_NAE: '1' })
    expect(r.enabled).toBe(true)
    expect(r.supported).toBe(false)
    expect(r.reason).toContain('naeProbe')
  })

  it('正常读取能力，异常被收敛为 reason', () => {
    const ok = probeNaeShadow(mods({ naeProbe: () => ({ enabled: true, version: '0.1.0', reason: null }) }), { RRT_NAE: '1' })
    expect(ok).toMatchObject({ enabled: true, supported: true, version: '0.1.0' })
    const bad = probeNaeShadow(mods({ naeProbe: () => { throw new Error('boom') } }), { RRT_NAE: '1' })
    expect(bad.supported).toBe(false)
    expect(bad.reason).toContain('boom')
  })
})
