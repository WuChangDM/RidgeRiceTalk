import { describe, expect, it } from 'vitest'
import {
  decideVideoOwner,
  effectiveVideoSwitchMode,
  isE2eeSessionKey,
  migrateVideoSwitchMode,
  resolveVideoSwitchMode,
  VIDEO_OWNER_REASON,
  type DecideVideoOwnerInput,
  type VideoOwnerProbe,
} from '../main/nativeVideoOwner'

const probeOk: VideoOwnerProbe = { moduleLoadOk: true, videoReadOk: true }
const probeModuleMissing: VideoOwnerProbe = { moduleLoadOk: false, videoReadOk: false }
const probeOldNode: VideoOwnerProbe = { moduleLoadOk: true, videoReadOk: false }

function decide(over: Partial<DecideVideoOwnerInput> = {}) {
  return decideVideoOwner({ switchMode: 'shadow', probe: probeOk, ...over })
}

describe('decideVideoOwner（T-P41-04 设计增量 §D：3 态 × 2 能力 = 6 分支）', () => {
  // ===== 三态分支（能力双通过）=====
  it('off + 能力双通过：owner=renderer，reason=switch-off（默认态，2.3.x 行为不变）', () => {
    expect(decide({ switchMode: 'off' })).toEqual({
      owner: 'renderer',
      reason: VIDEO_OWNER_REASON.SWITCH_OFF,
    })
  })

  it('shadow + 能力双通过：owner=native（NAE 解码+统计，呈现仍 <video>）', () => {
    expect(decide({ switchMode: 'shadow' })).toEqual({ owner: 'native', reason: VIDEO_OWNER_REASON.OK })
    expect(VIDEO_OWNER_REASON.OK).toBe('')
  })

  it('on + 能力双通过：owner=native（呈现切 canvas）', () => {
    expect(decide({ switchMode: 'on' })).toEqual({ owner: 'native', reason: VIDEO_OWNER_REASON.OK })
  })

  // ===== 能力分支（shadow/on × 模块可用/不可用）=====
  it('模块未加载 → renderer nae-unavailable（shadow 与 on 同判）', () => {
    for (const switchMode of ['shadow', 'on'] as const) {
      const d = decide({ switchMode, probe: probeModuleMissing })
      expect(d.owner).toBe('renderer')
      expect(d.reason).toBe(VIDEO_OWNER_REASON.NAE_UNAVAILABLE)
    }
  })

  it('旧 .node（videoReadOk=false）→ renderer nae-unavailable；未探测（probe=null）同判', () => {
    for (const probe of [probeOldNode, null, undefined]) {
      const d = decide({ probe: probe as VideoOwnerProbe | null | undefined })
      expect(d.owner).toBe('renderer')
      expect(d.reason).toBe(VIDEO_OWNER_REASON.NAE_UNAVAILABLE)
      expect(d.reason.length).toBeGreaterThan(0)
    }
  })

  it('off × 不可用：off 短路优先，reason 仍 switch-off（不报 nae-unavailable）', () => {
    const d = decideVideoOwner({ switchMode: 'off', probe: probeModuleMissing })
    expect(d).toEqual({ owner: 'renderer', reason: VIDEO_OWNER_REASON.SWITCH_OFF })
  })

  // ===== E2EE 房（T-P42-05 DES-20261124-01 §2-3：旧「不订阅」语义废除）=====
  it('E2EE 房判定不再受 e2ee 位影响：shadow/on 同非加密房走 native（删除 e2ee-room 分支）', () => {
    // e2ee=true（字段保留为兼容签名）不再压判定——加密房视频由 NAE 全轨加密承载
    expect(decide({ switchMode: 'on', e2ee: true })).toEqual({ owner: 'native', reason: '' })
    expect(decide({ switchMode: 'shadow', e2ee: true })).toEqual({ owner: 'native', reason: '' })
    // off 仍按开关短路（与加密与否无关）
    expect(decide({ switchMode: 'off', e2ee: true })).toEqual({
      owner: 'renderer',
      reason: VIDEO_OWNER_REASON.SWITCH_OFF,
    })
    // e2ee 缺省（非加密房）不改变判定
    expect(decide({ switchMode: 'on', e2ee: undefined })).toEqual({ owner: 'native', reason: '' })
    // E2EE_ROOM 常量保留（旧证据脚本可读性）但判定不再产出
    expect(VIDEO_OWNER_REASON.E2EE_ROOM).toBe('e2ee-room')
  })

  it('owner 与 reason 组合恒定：native ⇔ reason 空串；renderer ⇔ reason 非空', () => {
    const modes: DecideVideoOwnerInput['switchMode'][] = ['off', 'shadow', 'on']
    for (const switchMode of modes) {
      for (const probe of [probeOk, probeModuleMissing, null]) {
        for (const e2ee of [false, true]) {
          const d = decideVideoOwner({ switchMode, probe, e2ee })
          expect(d.owner === 'native').toBe(d.reason === '')
        }
      }
    }
  })

  // ===== 音频/视频解耦矩阵（设计增量 §D：4 格全支持，判定只看视频态）=====
  it('音视频解耦：判定不接收音频开关（nativeAudioV2 不参与签名）', () => {
    // 编译期保障：DecideVideoOwnerInput 无音频字段；运行时验证 shadow 判定与音频无关
    const d1 = decideVideoOwner({ switchMode: 'shadow', probe: probeOk })
    const d2 = decideVideoOwner({ switchMode: 'on', probe: probeOk })
    expect(d1.owner).toBe('native')
    expect(d2.owner).toBe('native')
  })
})

describe('resolveVideoSwitchMode（env > 用户设置 > 默认 off）', () => {
  it('env 合法值顶掉用户设置（大小写/空白容错）', () => {
    expect(resolveVideoSwitchMode({ RRT_NATIVE_VIDEO_V2: 'on' }, 'off')).toBe('on')
    expect(resolveVideoSwitchMode({ RRT_NATIVE_VIDEO_V2: ' Shadow ' }, 'off')).toBe('shadow')
    expect(resolveVideoSwitchMode({ RRT_NATIVE_VIDEO_V2: 'OFF' }, 'on')).toBe('off')
  })

  it('env 非法/缺失回落用户设置；用户设置合法值原样生效', () => {
    expect(resolveVideoSwitchMode({ RRT_NATIVE_VIDEO_V2: 'xxx' }, 'shadow')).toBe('shadow')
    expect(resolveVideoSwitchMode({}, 'on')).toBe('on')
    expect(resolveVideoSwitchMode({ RRT_NATIVE_VIDEO_V2: undefined }, 'shadow')).toBe('shadow')
  })

  it('env 与用户设置都非法/缺失 → 默认 off', () => {
    expect(resolveVideoSwitchMode({}, undefined)).toBe('off')
    expect(resolveVideoSwitchMode({}, null)).toBe('off')
    expect(resolveVideoSwitchMode({}, 'garbage')).toBe('off')
    expect(resolveVideoSwitchMode({ RRT_NATIVE_VIDEO_V2: 'bogus' }, 'bogus')).toBe('off')
    expect(resolveVideoSwitchMode({}, '')).toBe('off')
  })
})

describe('migrateVideoSwitchMode（持久化迁移：非法值 → off）', () => {
  it('合法值原样返回（含 off 自身）', () => {
    expect(migrateVideoSwitchMode('off')).toBe('off')
    expect(migrateVideoSwitchMode('shadow')).toBe('shadow')
    expect(migrateVideoSwitchMode('on')).toBe('on')
  })

  it('非法/缺失/类型不对 → off（写错值 / 数字 / undefined / null 一律迁移）', () => {
    for (const bad of ['x', '', 'OFF', 1, null, undefined, true]) {
      expect(migrateVideoSwitchMode(bad)).toBe('off')
    }
  })
})

describe('effectiveVideoSwitchMode + isE2eeSessionKey（KV-RELEASE-01 加密房强制下行，DES-20261129-01）', () => {
  it('effectiveVideoSwitchMode 6 格矩阵：加密房把 off 顶替为 shadow，其余恒等', () => {
    expect(effectiveVideoSwitchMode('off', true)).toBe('shadow')
    expect(effectiveVideoSwitchMode('off', false)).toBe('off')
    expect(effectiveVideoSwitchMode('shadow', true)).toBe('shadow')
    expect(effectiveVideoSwitchMode('shadow', false)).toBe('shadow')
    expect(effectiveVideoSwitchMode('on', true)).toBe('on')
    expect(effectiveVideoSwitchMode('on', false)).toBe('on')
  })

  it('isE2eeSessionKey：空白类一律 false（undefined/null/空串/纯空白），非空白串 true（不校验 hex，口径同 nativeVoice 编排器）', () => {
    for (const bad of [undefined, null, '', '   ', '\t\n']) {
      expect(isE2eeSessionKey(bad as string | null | undefined)).toBe(false)
    }
    expect(isE2eeSessionKey('ab'.repeat(32))).toBe(true)
    expect(isE2eeSessionKey('not-hex-but-nonblank')).toBe(true)
  })

  it('组合钉死：加密房×off 经顶替后判定 native（main 强制策略的纯函数级核心用例）', () => {
    const d = decideVideoOwner({ switchMode: effectiveVideoSwitchMode('off', true), probe: probeOk })
    expect(d).toEqual({ owner: 'native', reason: VIDEO_OWNER_REASON.OK })
  })

  it('组合钉死：明文房×off 恒等后仍 switch-off 短路（明文逐位不变的结构性保证）', () => {
    const d = decideVideoOwner({ switchMode: effectiveVideoSwitchMode('off', false), probe: probeOk })
    expect(d).toEqual({ owner: 'renderer', reason: VIDEO_OWNER_REASON.SWITCH_OFF })
  })

  it('组合钉死：加密房×旧 .node（probe 失败）如实 nae-unavailable，不谎报订阅成功（probe 诚实优先于强制）', () => {
    const d = decideVideoOwner({ switchMode: effectiveVideoSwitchMode('off', true), probe: probeOldNode })
    expect(d).toEqual({ owner: 'renderer', reason: VIDEO_OWNER_REASON.NAE_UNAVAILABLE })
  })
})
