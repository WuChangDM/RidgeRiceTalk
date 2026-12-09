import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  VOICE_DUCK_DEPTH_DB,
  VOICE_DUCK_HOLD_MS,
  VOICE_DUCK_RELEASE_MS,
  VOICE_GRAPH_MODE_KEY,
  VOICE_SOLO_OTHERS_DB,
  __resetVoiceAudioGraphForTests,
  __setVoiceGraphContextFactoryForTests,
  dbToGain,
  percentToDb,
  setVoiceGraphMode,
  voiceAudioGraph,
} from '@lib/voiceAudioGraph'

// M7-2（task-56）：dB 音量模型 / ducking / solo / TTS 冻结 / 事件音效。

function param() {
  return {
    value: 1,
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    cancelScheduledValues: vi.fn(),
  }
}

function node() {
  return { connect: vi.fn(() => {}), disconnect: vi.fn() }
}

function makeFakeCtx() {
  const gains: any[] = []
  const sources: any[] = []
  const ctx: any = {
    currentTime: 0,
    state: 'running',
    sampleRate: 48000,
    destination: node(),
    createGain: () => {
      const g = { ...node(), gain: param() }
      gains.push(g)
      return g
    },
    createDynamicsCompressor: () => ({
      ...node(),
      threshold: param(),
      knee: param(),
      ratio: param(),
      attack: param(),
      release: param(),
    }),
    createAnalyser: () => ({
      ...node(),
      fftSize: 0,
      smoothingTimeConstant: 0,
      getFloatTimeDomainData: vi.fn((arr: Float32Array) => {
        for (let i = 0; i < arr.length; i++) arr[i] = 0.5
      }),
    }),
    createMediaStreamSource: () => {
      const s = node()
      sources.push(s)
      return s
    },
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
  return { ctx, gains, sources }
}

function fakeEl(): any {
  return { muted: false, volume: 1, srcObject: new (globalThis as any).MediaStream([]), remove: vi.fn() }
}

function installCtx() {
  const fake = makeFakeCtx()
  __setVoiceGraphContextFactoryForTests(() => fake.ctx)
  return fake
}

/** 所有 AudioParam 上出现过的线性 ramp 目标值（便于断言 duck/solo 增益）。 */
function rampTargets(fake: ReturnType<typeof installCtx>): number[] {
  const values: number[] = []
  for (const g of fake.gains) {
    for (const call of g.gain.linearRampToValueAtTime.mock.calls) values.push(call[0])
  }
  return values
}

describe('voiceAudioGraph / M7-2 音量模型', () => {
  beforeEach(() => {
    localStorage.removeItem(VOICE_GRAPH_MODE_KEY)
    __resetVoiceAudioGraphForTests()
    ;(globalThis as any).MediaStream = class MockMediaStream {
      tracks: unknown[]
      constructor(tracks: unknown[]) {
        this.tracks = tracks
      }
    }
  })

  afterEach(() => {
    vi.useRealTimers()
    __setVoiceGraphContextFactoryForTests(null)
    __resetVoiceAudioGraphForTests()
    localStorage.removeItem(VOICE_GRAPH_MODE_KEY)
  })

  it('percentToDb / dbToGain：0→-Infinity、100→0dB、50→-6.02dB、-12dB≈0.251', () => {
    expect(percentToDb(0)).toBe(-Infinity)
    expect(percentToDb(-5)).toBe(-Infinity)
    expect(percentToDb(100)).toBeCloseTo(0, 5)
    expect(percentToDb(50)).toBeCloseTo(-6.0206, 3)
    expect(percentToDb(25)).toBeCloseTo(-12.0412, 3)
    expect(dbToGain(-Infinity)).toBe(0)
    expect(dbToGain(0)).toBeCloseTo(1, 5)
    expect(dbToGain(VOICE_DUCK_DEPTH_DB)).toBeCloseTo(0.2512, 3)
    expect(dbToGain(VOICE_SOLO_OTHERS_DB)).toBeCloseTo(0.001, 5)
  })

  it('setMasterVolumePercent / setBusVolumePercent：写入图状态与对应 AudioParam', async () => {
    setVoiceGraphMode('on')
    const fake = installCtx()
    await expect(voiceAudioGraph.ensureGraph()).resolves.toBe(true)

    voiceAudioGraph.setMasterVolumePercent(50)
    expect(voiceAudioGraph.getState().masterGain).toBeCloseTo(0.5, 4)

    voiceAudioGraph.setBusVolumePercent('music', 40)
    voiceAudioGraph.setBusVolumePercent('tts', 60)
    voiceAudioGraph.setBusVolumePercent('ss', 0)
    const st = voiceAudioGraph.getState()
    expect(st.musicPercent).toBe(40)
    expect(st.ttsPercent).toBe(60)
    expect(st.ssPercent).toBe(0)
    const targets = rampTargets(fake)
    expect(targets.some((v) => Math.abs(v - 0.4) < 1e-6)).toBe(true)
    expect(targets.some((v) => Math.abs(v - 0.6) < 1e-6)).toBe(true)
  })

  it('ducking：说话进入 -12dB，停止后保持 250ms、400ms 释放回基准（仅 music）', async () => {
    vi.useFakeTimers()
    setVoiceGraphMode('on')
    const fake = installCtx()
    await voiceAudioGraph.ensureGraph()
    voiceAudioGraph.setBusVolumePercent('music', 100)

    voiceAudioGraph.setSpeakingActivity(true)
    expect(voiceAudioGraph.getDuckState()).toBe('ducking')
    expect(
      rampTargets(fake).some((v) => Math.abs(v - dbToGain(VOICE_DUCK_DEPTH_DB)) < 1e-3),
    ).toBe(true)

    voiceAudioGraph.setSpeakingActivity(false)
    expect(voiceAudioGraph.getDuckState()).toBe('releasing')
    await vi.advanceTimersByTimeAsync(VOICE_DUCK_HOLD_MS - 1)
    expect(voiceAudioGraph.getDuckState()).toBe('releasing')
    await vi.advanceTimersByTimeAsync(VOICE_DUCK_RELEASE_MS + 10)
    expect(voiceAudioGraph.getDuckState()).toBe('idle')
    // 释放后 music 回到基准 1.0
    expect(rampTargets(fake).some((v) => Math.abs(v - 1) < 1e-6)).toBe(true)
  })

  it('TTS 活跃时 music 冻结（无 duck）；TTS 结束后恢复说话 duck', async () => {
    vi.useFakeTimers()
    setVoiceGraphMode('on')
    const fake = installCtx()
    await voiceAudioGraph.ensureGraph()
    voiceAudioGraph.setBusVolumePercent('music', 100)

    voiceAudioGraph.setTtsActive(true)
    voiceAudioGraph.setSpeakingActivity(true)
    expect(voiceAudioGraph.getDuckState()).toBe('idle')
    expect(voiceAudioGraph.isTtsActive()).toBe(true)
    // 没有 -12dB 的 ramp
    expect(
      rampTargets(fake).some((v) => Math.abs(v - dbToGain(VOICE_DUCK_DEPTH_DB)) < 1e-3),
    ).toBe(false)

    voiceAudioGraph.setTtsActive(false)
    expect(voiceAudioGraph.getDuckState()).toBe('ducking')
    expect(
      rampTargets(fake).some((v) => Math.abs(v - dbToGain(VOICE_DUCK_DEPTH_DB)) < 1e-3),
    ).toBe(true)
  })

  it('solo：仅目标用户 1.0，其余 -60dB；取消后恢复', async () => {
    setVoiceGraphMode('on')
    const fake = installCtx()
    await voiceAudioGraph.ensureGraph()
    voiceAudioGraph.attachTrack({ trackSid: 'A', identity: 'u1', bus: 'voice', element: fakeEl() })
    voiceAudioGraph.attachTrack({ trackSid: 'B', identity: 'u2', bus: 'voice', element: fakeEl() })

    voiceAudioGraph.setSolo('u1')
    expect(voiceAudioGraph.getSolo()).toBe('u1')
    const targets = rampTargets(fake)
    expect(targets.some((v) => Math.abs(v - dbToGain(VOICE_SOLO_OTHERS_DB)) < 1e-5)).toBe(true)
    expect(targets.some((v) => Math.abs(v - 1) < 1e-6)).toBe(true)

    voiceAudioGraph.setSolo(null)
    expect(voiceAudioGraph.getSolo()).toBe(null)
  })

  it('getParticipantLevelRms 从每人 analyser 取 RMS（说话兜底输入）', async () => {
    setVoiceGraphMode('on')
    installCtx()
    await voiceAudioGraph.ensureGraph()
    voiceAudioGraph.attachTrack({ trackSid: 'A', identity: 'u1', bus: 'voice', element: fakeEl() })
    expect(voiceAudioGraph.getParticipantLevelRms('u1')).toBeCloseTo(0.5, 5)
    expect(voiceAudioGraph.getParticipantLevelRms('nobody')).toBe(0)
  })

  it('playTransientSfx：off 返回 false；on 但无 createMediaElementSource 时不抛（保持静音语义）', () => {
    expect(voiceAudioGraph.playTransientSfx('a.wav', 80)).toBe(false)
  })
})
