import { describe, expect, it } from 'vitest'
import {
  decideOwner,
  hasMultipleVoiceOwners,
  OWNER_REASON,
  type DecideOwnerInput,
  type OwnerProbe,
} from '../main/nativeVoiceOwner'

const probeOk: OwnerProbe = { moduleLoadOk: true, captureSelfTestOk: true }
const probeModuleMissing: OwnerProbe = { moduleLoadOk: false, captureSelfTestOk: false }
const probeCaptureFail: OwnerProbe = { moduleLoadOk: true, captureSelfTestOk: false }

function decide(over: Partial<DecideOwnerInput> = {}) {
  return decideOwner({ switchMode: 'on', probe: probeOk, ...over })
}

describe('decideOwner（M5-1 §10.2 / 2.2.0 W2 二态）', () => {
  it('switchMode=off：owner=renderer，reason=switch-off（2.2.0 W2：off=只收听，无 shadow）', () => {
    expect(decide({ switchMode: 'off' })).toEqual({
      owner: 'renderer',
      reason: OWNER_REASON.SWITCH_OFF,
    })
  })

  it('on + 能力双通过：owner=nae，reason 空串（健康）', () => {
    expect(decide()).toEqual({ owner: 'nae', reason: OWNER_REASON.OK })
    expect(OWNER_REASON.OK).toBe('')
  })

  it('模块未加载 / 采集自检失败 / 未探测 → renderer nae-unavailable（reason 非空）', () => {
    for (const probe of [probeModuleMissing, probeCaptureFail, null, undefined]) {
      const d = decide({ probe: probe as OwnerProbe | null | undefined })
      expect(d.owner).toBe('renderer')
      expect(d.reason).toBe(OWNER_REASON.NAE_UNAVAILABLE)
      expect(d.reason.length).toBeGreaterThan(0)
    }
  })

  it('owner 与 reason 组合恒定：nae ⇔ reason 空串；renderer ⇔ reason 非空', () => {
    const modes: DecideOwnerInput['switchMode'][] = ['off', 'on']
    for (const switchMode of modes) {
      for (const probe of [probeOk, probeModuleMissing, null]) {
        const d = decideOwner({ switchMode, probe })
        expect(d.owner === 'nae').toBe(d.reason === '')
      }
    }
  })

  it('每次判定只产出一个 owner；正常路径不产生双 owner', () => {
    const d = decide()
    expect(hasMultipleVoiceOwners([d.owner])).toBe(false)
    expect(hasMultipleVoiceOwners(['renderer', 'renderer'])).toBe(false)
    expect(hasMultipleVoiceOwners(['nae', 'renderer'])).toBe(true)
  })

  it('判定不依赖 phase（phase 仅诊断字段）', () => {
    for (const phase of ['idle', 'starting', 'active', 'failed', 'stopping'] as const) {
      expect(decide({ phase })).toEqual(decide())
    }
  })
})

describe('decideOwner（T-P42-05 DES-20261124-01 §2-1：E2EE 房强制 nae · 语义反转）', () => {
  it('加密房 + switchMode=off：owner=nae，reason=e2ee-native-required（E2EE 位先于 off 短路）', () => {
    expect(decide({ switchMode: 'off', e2ee: true })).toEqual({
      owner: 'nae',
      reason: OWNER_REASON.E2EE_NATIVE_REQUIRED,
    })
  })

  it('加密房 + switchMode=on + 能力双通过：owner=nae，reason=e2ee-native-required（非空串）', () => {
    expect(decide({ switchMode: 'on', e2ee: true })).toEqual({
      owner: 'nae',
      reason: OWNER_REASON.E2EE_NATIVE_REQUIRED,
    })
    expect(OWNER_REASON.E2EE_NATIVE_REQUIRED).toBe('e2ee-native-required')
  })

  it('加密房 + 能力不足：owner=renderer，reason=nae-unavailable（引擎起不来即拒绝，不降级明文）', () => {
    for (const probe of [probeModuleMissing, probeCaptureFail, null, undefined]) {
      const d = decide({ e2ee: true, probe: probe as OwnerProbe | null | undefined })
      expect(d.owner).toBe('renderer')
      expect(d.reason).toBe(OWNER_REASON.NAE_UNAVAILABLE)
    }
  })

  it('非加密房（e2ee=false/undefined）判定逐位不变（回归保障）', () => {
    for (const e2ee of [false, undefined]) {
      expect(decide({ switchMode: 'off', e2ee })).toEqual({ owner: 'renderer', reason: OWNER_REASON.SWITCH_OFF })
      expect(decide({ switchMode: 'on', e2ee })).toEqual({ owner: 'nae', reason: OWNER_REASON.OK })
      expect(decide({ switchMode: 'on', e2ee, probe: probeModuleMissing })).toEqual({
        owner: 'renderer',
        reason: OWNER_REASON.NAE_UNAVAILABLE,
      })
    }
  })

  it('T-P42-05 不变量放宽：nae ⇔ reason ∈ {空串, e2ee-native-required}', () => {
    const cases: DecideOwnerInput[] = [
      { switchMode: 'on', probe: probeOk },
      { switchMode: 'off', probe: probeOk },
      { switchMode: 'on', probe: probeOk, e2ee: true },
      { switchMode: 'off', probe: probeOk, e2ee: true },
      { switchMode: 'on', probe: null, e2ee: true },
    ]
    for (const x of cases) {
      const d = decideOwner(x)
      if (d.owner === 'nae') {
        expect(d.reason === '' || d.reason === OWNER_REASON.E2EE_NATIVE_REQUIRED).toBe(true)
      } else {
        expect(d.reason.length).toBeGreaterThan(0)
      }
    }
  })
})
