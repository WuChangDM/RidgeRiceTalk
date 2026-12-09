import { describe, expect, it, vi, beforeEach } from 'vitest'
import { collectDoudizhuLandlordSfx, collectDoudizhuSfx, type DoudizhuSfxSnapshot } from '@components/games/doudizhu/doudizhuSfx'

const base: DoudizhuSfxSnapshot = {
  phase: 'bid',
  handLen: 0,
  winner: null,
  winnerIsMe: false,
  minOpp: 17,
  multiplier: 0,
  secondsLeft: null,
}

describe('斗地主音效时机（task-80 S3a）', () => {
  it('首帧不播（进房/重连不重播），发牌与地主确定各播一次', () => {
    expect(collectDoudizhuLandlordSfx(null, base)).toEqual([])
    const dealt = collectDoudizhuLandlordSfx(base, { ...base, handLen: 17 })
    expect(dealt).toEqual(['ddz.deal'])
    const landlord = collectDoudizhuLandlordSfx({ ...base, handLen: 17 }, { ...base, phase: 'play', handLen: 20 })
    expect(landlord).toEqual(['ddz.landlord'])
  })

  it('同一局面重复渲染返回空数组（去重）', () => {
    const snapshot: DoudizhuSfxSnapshot = { ...base, phase: 'play', handLen: 17, secondsLeft: 12 }
    expect(collectDoudizhuSfx(snapshot, snapshot)).toEqual([])
  })

  it('胜负只播一次，胜负反转才重播', () => {
    const prev = { ...base, phase: 'play' as const, handLen: 17, winner: null }
    expect(collectDoudizhuSfx(prev, { ...prev, winner: 'u2', winnerIsMe: false })).toEqual(['ddz.lose'])
    expect(collectDoudizhuSfx({ ...prev, winner: 'u2' }, { ...prev, winner: 'u2' })).toEqual([])
    expect(collectDoudizhuSfx({ ...prev, winner: null }, { ...prev, winner: 'me', winnerIsMe: true })).toEqual(['ddz.win'])
  })

  it('报牌、加倍与最后 5 秒倒计时按变化各触发一次', () => {
    const prev = { ...base, phase: 'play' as const, handLen: 17, minOpp: 3, multiplier: 1, secondsLeft: 8 }
    expect(collectDoudizhuSfx(prev, { ...prev, minOpp: 2 })).toEqual(['ddz.report'])
    expect(collectDoudizhuSfx(prev, { ...prev, multiplier: 2 })).toEqual(['ddz.multiplier'])
    expect(collectDoudizhuSfx(prev, { ...prev, secondsLeft: 5 })).toEqual(['ddz.tick'])
    expect(collectDoudizhuSfx({ ...prev, secondsLeft: 5 }, { ...prev, secondsLeft: 5 })).toEqual([])
    expect(collectDoudizhuSfx({ ...prev, secondsLeft: 6 }, { ...prev, secondsLeft: 7 })).toEqual([])
  })

  it('无 AudioContext 时播放静默降级不抛错', async () => {
    vi.resetModules()
    const g = globalThis as any
    const savedAudioContext = g.AudioContext
    const savedWebkit = g.webkitAudioContext
    delete g.AudioContext
    delete g.webkitAudioContext
    const mod = await import('@lib/audioManager')
    mod.resetGameAudioForTest()
    await expect(mod.playGameAudio('ddz.tick')).resolves.toBe(false)
    g.AudioContext = savedAudioContext
    g.webkitAudioContext = savedWebkit
  })
})
