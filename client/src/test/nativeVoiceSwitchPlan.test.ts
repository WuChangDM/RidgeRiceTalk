/**
 * M5-2 / 2.2.0 W2：applySwitchPlan 二态迁移纯函数单测（§8.3 迁移表 / §8.7 failure matrix）。
 *
 * 2.2.0 W2 契约：渲染层 WebRTC 麦克风路径已删——micPublishing 只有
 * 「on + 能力通过 + 参数齐备（或已在跑）」才是 'nae'，其余一切分支都是 'none'（只收听）。
 * 只断言计划（owner/reason/phase/actions/deferReason/micPublishing），不执行 IO。
 */
import { describe, expect, it } from 'vitest'

import {
  FALLBACK_DEBOUNCE_MS,
  SWITCH_REASON,
  applySwitchPlan,
  type OwnerProbe,
  type SwitchPlanInput,
} from '../main/nativeVoiceOwner'

const OK_PROBE: OwnerProbe = { moduleLoadOk: true, captureSelfTestOk: true }

function plan(patch: Partial<SwitchPlanInput> = {}) {
  return applySwitchPlan({
    currentMode: 'off',
    targetMode: 'off',
    phase: 'idle',
    probe: null,
    naeRunning: false,
    hasStartOptions: true,
    msSinceFallback: null,
    ...patch,
  })
}

describe('applySwitchPlan（二态）', () => {
  it('off：只收听，NAE 未跑时无动作、不发麦', () => {
    const p = plan({ targetMode: 'off' })
    expect(p.owner).toBe('renderer')
    expect(p.reason).toBe(SWITCH_REASON.SWITCH_OFF)
    expect(p.phase).toBe('idle')
    expect(p.actions).toEqual(['none'])
    expect(p.micPublishing).toBe('none')
  })

  it('off + NAE 在跑：先停 NAE（stopping），无人发麦', () => {
    const p = plan({ targetMode: 'off', naeRunning: true, phase: 'active' })
    expect(p.owner).toBe('renderer')
    expect(p.phase).toBe('stopping')
    expect(p.actions).toEqual(['stop-nae'])
    expect(p.micPublishing).toBe('none')
  })

  it('on + 模块缺失：renderer + nae-module-missing，phase=failed，不发麦', () => {
    const p = plan({ targetMode: 'on', probe: { moduleLoadOk: false, captureSelfTestOk: false } })
    expect(p.owner).toBe('renderer')
    expect(p.reason).toBe(SWITCH_REASON.NAE_MODULE_MISSING)
    expect(p.actions).toEqual(['none'])
    expect(p.phase).toBe('failed')
    expect(p.micPublishing).toBe('none')
  })

  it('on + 采集自检失败：no-input-device，不发麦', () => {
    const p = plan({ targetMode: 'on', probe: { moduleLoadOk: true, captureSelfTestOk: false } })
    expect(p.reason).toBe(SWITCH_REASON.NO_INPUT_DEVICE)
    expect(p.owner).toBe('renderer')
    expect(p.micPublishing).toBe('none')
  })

  it('on + 未探测：nae-unavailable，不发麦', () => {
    const p = plan({ targetMode: 'on', probe: null })
    expect(p.reason).toBe(SWITCH_REASON.NAE_UNAVAILABLE)
    expect(p.owner).toBe('renderer')
    expect(p.micPublishing).toBe('none')
  })

  it('on + 能力通过但缺进房参数：推迟（awaiting-start-options），等待期不发麦', () => {
    const p = plan({ targetMode: 'on', probe: OK_PROBE, hasStartOptions: false })
    expect(p.owner).toBe('renderer')
    expect(p.reason).toBe(SWITCH_REASON.AWAITING_START_OPTIONS)
    expect(p.deferReason).not.toBe('')
    expect(p.actions).toEqual(['none'])
    expect(p.micPublishing).toBe('none')
  })

  it('on + 能力通过 + 参数齐备：start-nae / starting / NAE 发麦（唯一发麦路径）', () => {
    const p = plan({ targetMode: 'on', probe: OK_PROBE, hasStartOptions: true })
    expect(p.owner).toBe('nae')
    expect(p.phase).toBe('starting')
    expect(p.actions).toEqual(['start-nae'])
    expect(p.micPublishing).toBe('nae')
    expect(p.reason).toBe('')
  })

  it('on + 已在跑：保持（不重启，防抖），NAE 发麦', () => {
    const p = plan({ targetMode: 'on', currentMode: 'on', probe: OK_PROBE, naeRunning: true, phase: 'active' })
    expect(p.owner).toBe('nae')
    expect(p.phase).toBe('active')
    expect(p.actions).toEqual(['none'])
    expect(p.micPublishing).toBe('nae')
  })

  it('failed 后 <3s 重开：防抖推迟，不自动重试、不发麦', () => {
    const p = plan({
      targetMode: 'on',
      probe: OK_PROBE,
      phase: 'failed',
      msSinceFallback: FALLBACK_DEBOUNCE_MS - 1,
    })
    expect(p.owner).toBe('renderer')
    expect(p.reason).toBe(SWITCH_REASON.FALLBACK_DEBOUNCE)
    expect(p.phase).toBe('failed')
    expect(p.actions).toEqual(['none'])
    expect(p.deferReason).not.toBe('')
    expect(p.micPublishing).toBe('none')
  })

  it('failed 后 ≥3s 手动重开：允许 start-nae，NAE 发麦', () => {
    const p = plan({
      targetMode: 'on',
      probe: OK_PROBE,
      phase: 'failed',
      msSinceFallback: FALLBACK_DEBOUNCE_MS,
    })
    expect(p.owner).toBe('nae')
    expect(p.actions).toEqual(['start-nae'])
    expect(p.micPublishing).toBe('nae')
  })

})

describe('applySwitchPlan（T-P42-05 DES-20261124-01 §2-1：E2EE 加密会话 off 不停）', () => {
  it('加密会话 running + off 目标：不 stop，owner 维持 nae，micPublishing=nae', () => {
    const p = plan({ targetMode: 'off', e2ee: true, probe: OK_PROBE, naeRunning: true, phase: 'active' })
    expect(p.owner).toBe('nae')
    expect(p.reason).toBe(SWITCH_REASON.E2EE_NATIVE_REQUIRED)
    expect(p.actions).toEqual(['none'])
    expect(p.micPublishing).toBe('nae')
    expect(p.phase).toBe('active')
  })

  it('加密会话未跑 + off 目标：同样短路（无 stop/start 动作）', () => {
    const p = plan({ targetMode: 'off', e2ee: true, probe: OK_PROBE, naeRunning: false })
    expect(p.owner).toBe('nae')
    expect(p.actions).toEqual(['none'])
  })

  it('非加密会话 off 目标：原 stop-nae 语义逐位不变（回归保障）', () => {
    const p = plan({ targetMode: 'off', probe: OK_PROBE, naeRunning: true })
    expect(p.owner).toBe('renderer')
    expect(p.reason).toBe(SWITCH_REASON.SWITCH_OFF)
    expect(p.actions).toEqual(['stop-nae'])
    expect(p.micPublishing).toBe('none')
  })
})
