/**
 * T28 原生语音状态机纯函数单测（DES-20261001-01 §13.4）。
 * 覆盖任务书状态迁移图全路径 + capability 边界。
 */
import { describe, expect, it } from 'vitest'
import {
  describeNativeVoice,
  INITIAL_NATIVE_VOICE_STATE as INIT,
  reduceNativeVoice,
  type NativeVoiceState,
} from '../main/nativeVoiceState'

const capabilityOk = { type: 'capability' as const, moduleLoadOk: true, captureSelfTestOk: true }
const capabilityNoModule = { type: 'capability' as const, moduleLoadOk: false, captureSelfTestOk: false, moduleReason: '模块未编译' }
const capabilityNoCapture = { type: 'capability' as const, moduleLoadOk: true, captureSelfTestOk: false }

/** 快捷：disabled →(cap ok)→ available →(started)→ active 的常规链 */
function toActive(): NativeVoiceState {
  return reduceNativeVoice(reduceNativeVoice(reduceNativeVoice(INIT, capabilityOk), { type: 'switch', on: true }), { type: 'publishStarted' })
}

describe('nativeVoiceState 状态机', () => {
  it('初始为 disabled', () => {
    expect(INIT.status).toBe('disabled')
    expect(INIT.switchOn).toBe(false)
  })

  it('disabled ──开关开(cap ok)──▶ available；capability 未到时开关开先停 disabled', () => {
    const early = reduceNativeVoice(INIT, { type: 'switch', on: true })
    expect(early.status).toBe('disabled')
    expect(early.switchOn).toBe(true)
    const s2 = reduceNativeVoice(early, capabilityOk)
    expect(s2.status).toBe('available')
    expect(s2.reason).toBeNull()
  })

  it('仅 capability 双通过但开关未开：保持 disabled', () => {
    const s = reduceNativeVoice(INIT, capabilityOk)
    expect(s.status).toBe('disabled')
    expect(s.reason).toBe('用户已禁用原生音频处理')
  })

  it('available ──成功──▶ active', () => {
    const s = reduceNativeVoice(
      reduceNativeVoice(reduceNativeVoice(INIT, capabilityOk), { type: 'switch', on: true }),
      { type: 'publishStarted' },
    )
    expect(s.status).toBe('active')
  })

  it('available ──发布失败──▶ failed(reason)', () => {
    const s = reduceNativeVoice(
      reduceNativeVoice(reduceNativeVoice(INIT, capabilityOk), { type: 'switch', on: true }),
      { type: 'publishFailed', reason: 'token 过期' },
    )
    expect(s.status).toBe('failed')
    expect(s.reason).toBe('token 过期')
  })

  it('active ──运行期失败──▶ failed(reason)', () => {
    const s = reduceNativeVoice(toActive(), { type: 'runtimeFailure', reason: '麦克风设备丢失' })
    expect(s.status).toBe('failed')
    expect(s.reason).toBe('麦克风设备丢失')
  })

  it('active/available/failed ──开关关──▶ disabled', () => {
    for (const from of [toActive(), reduceNativeVoice(INIT, capabilityOk), reduceNativeVoice(toActive(), { type: 'runtimeFailure', reason: 'x' })]) {
      const s = reduceNativeVoice(from, { type: 'switch', on: false })
      expect(s.status).toBe('disabled')
      expect(s.reason).toBe('用户已禁用原生音频处理')
    }
  })

  it('failed ──开关关再开──▶ available（重新尝试）', () => {
    const fb = reduceNativeVoice(toActive(), { type: 'runtimeFailure', reason: 'x' })
    const off = reduceNativeVoice(fb, { type: 'switch', on: false })
    expect(off.status).toBe('disabled')
    const on = reduceNativeVoice(off, { type: 'switch', on: true })
    expect(on.status).toBe('available')
  })

  it('capability 双通过把「意图开」的 disabled 升 available', () => {
    const switchedEarly = reduceNativeVoice(INIT, { type: 'switch', on: true })
    // capability 未到时开关开不升 available
    expect(switchedEarly.status).toBe('disabled')
    const s = reduceNativeVoice(switchedEarly, capabilityOk)
    expect(s.status).toBe('available')
  })

  it('capability 模块缺失：disabled 态保持 disabled；active 态转 failed', () => {
    const early = reduceNativeVoice(INIT, { type: 'switch', on: true })
    const s1 = reduceNativeVoice(early, capabilityNoModule)
    expect(s1.status).toBe('disabled')
    expect(s1.reason).toBe('模块未编译')
    const s2 = reduceNativeVoice(toActive(), capabilityNoModule)
    expect(s2.status).toBe('failed')
    expect(s2.reason).toBe('模块未编译')
  })

  it('capability 采集自检失败：available → failed', () => {
    const avail = reduceNativeVoice(reduceNativeVoice(INIT, capabilityOk), { type: 'switch', on: true })
    const s = reduceNativeVoice(avail, capabilityNoCapture)
    expect(s.status).toBe('failed')
  })

  it('active 收到 capability 双通过保持 active', () => {
    const s = reduceNativeVoice(toActive(), capabilityOk)
    expect(s.status).toBe('active')
  })

  it('stopped：active → available（开关仍开可重启）；非 active 不动', () => {
    const s = reduceNativeVoice(toActive(), { type: 'stopped' })
    expect(s.status).toBe('available')
    const fb = reduceNativeVoice(toActive(), { type: 'runtimeFailure', reason: 'x' })
    expect(reduceNativeVoice(fb, { type: 'stopped' }).status).toBe('failed')
  })

  // ===== describeNativeVoice 文案 =====

  it('describeNativeVoice 各状态文案', () => {
    expect(describeNativeVoice(INIT)).toContain('未开启')
    expect(describeNativeVoice(toActive())).toContain('已生效')
    const fb = reduceNativeVoice(toActive(), { type: 'runtimeFailure', reason: '设备丢失' })
    expect(describeNativeVoice(fb)).toContain('设备丢失')
  })
})
