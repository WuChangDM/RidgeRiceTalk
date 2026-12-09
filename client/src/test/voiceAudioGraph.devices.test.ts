import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  __resetVoiceAudioGraphForTests,
  __setVoiceGraphContextFactoryForTests,
  getVoiceGraphMode,
  setVoiceGraphMode,
  voiceAudioGraph,
} from '@lib/voiceAudioGraph'

// M7-3（task-57）：播放图输出设备切换单测（fake AudioContext，不依赖真实音频设备）。
// 覆盖 M7 设计 §6.1 / §8 A7：setSinkId 优先 → 重建 ctx → 失败回退；shadow 零 ctx 调用；
// 并发后到覆盖；重建期间断音 ≤200ms（fake timer）。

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

type SetSinkMode = 'ok' | 'notallowed' | 'notfound' | 'notsupported' | 'pending'

interface CreatedCtx {
  opts: { sinkId?: string } | undefined
  ctx: any
  gains: any[]
  sources: any[]
  pending: { resolve: () => void; reject: (e: unknown) => void }[]
}

function makeCtx(setSink: SetSinkMode | null) {
  const gains: any[] = []
  const sources: any[] = []
  const pending: { resolve: () => void; reject: (e: unknown) => void }[] = []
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
      getFloatTimeDomainData: vi.fn(),
    }),
    createMediaStreamSource: () => {
      const s = node()
      sources.push(s)
      return s
    },
    resume: vi.fn(async () => {}),
    suspend: vi.fn(async () => {
      ctx.state = 'suspended'
    }),
    close: vi.fn(async () => {}),
  }
  if (setSink) {
    ctx.setSinkId = vi.fn((id: string | null) => {
      if (setSink === 'pending') {
        return new Promise<void>((resolve, reject) => pending.push({ resolve, reject }))
      }
      const err = (name: string) => Object.assign(new Error(name), { name })
      if (setSink === 'notallowed') return Promise.reject(err('NotAllowedError'))
      if (setSink === 'notfound') return Promise.reject(err('NotFoundError'))
      if (setSink === 'notsupported') return Promise.reject(err('NotSupportedError'))
      return Promise.resolve()
    })
  }
  return { ctx, gains, sources, pending }
}

function installFactory(modes: (SetSinkMode | null)[] = ['ok']) {
  const creations: CreatedCtx[] = []
  __setVoiceGraphContextFactoryForTests((opts) => {
    const mode = modes[Math.min(creations.length, modes.length - 1)] ?? null
    const built = makeCtx(mode)
    creations.push({ opts, ctx: built.ctx, gains: built.gains, sources: built.sources, pending: built.pending })
    return built.ctx
  })
  return creations
}

function mediaTrack(): MediaStreamTrack {
  return { kind: 'audio' } as unknown as MediaStreamTrack
}

describe('voiceAudioGraph / M7-3 输出设备切换', () => {
  beforeEach(() => {
    localStorage.clear()
    __resetVoiceAudioGraphForTests()
  })

  afterEach(() => {
    __setVoiceGraphContextFactoryForTests(null)
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('shadow 模式切设备零 ctx 调用，只更新期望值', async () => {
    const creations = installFactory(['ok'])
    setVoiceGraphMode('shadow')
    await expect(voiceAudioGraph.ensureGraph()).resolves.toBe(true)
    expect(creations).toHaveLength(1)
    const res = await voiceAudioGraph.setOutputDevice('dev-a')
    expect(res.ok).toBe(true)
    expect(res.usedRebuild).toBe(false)
    expect(creations).toHaveLength(1)
    expect(creations[0].ctx.setSinkId).not.toHaveBeenCalled()
    expect(voiceAudioGraph.getOutputDeviceId()).toBe('dev-a')
    expect(voiceAudioGraph.getState().outputDeviceId).toBe('dev-a')
  })

  it('off 模式只记录意图，不建图', async () => {
    const creations = installFactory(['ok'])
    setVoiceGraphMode('off')
    await voiceAudioGraph.setOutputDevice('dev-x')
    expect(creations).toHaveLength(0)
    expect(voiceAudioGraph.getOutputDeviceId()).toBe('dev-x')
  })

  it('on 模式优先 ctx.setSinkId，不重建', async () => {
    const creations = installFactory(['ok'])
    setVoiceGraphMode('on')
    await voiceAudioGraph.ensureGraph()
    const res = await voiceAudioGraph.setOutputDevice('dev-b')
    expect(res).toEqual({ ok: true, deviceId: 'dev-b', usedRebuild: false })
    expect(creations[0].ctx.setSinkId).toHaveBeenCalledWith('dev-b')
    expect(creations).toHaveLength(1)
    expect(voiceAudioGraph.getOutputDeviceId()).toBe('dev-b')
  })

  it('不支持 setSinkId 时重建 ctx（带 sinkId）并重挂轨', async () => {
    const creations = installFactory([null])
    setVoiceGraphMode('on')
    await voiceAudioGraph.ensureGraph()
    voiceAudioGraph.attachTrack({ identity: 'u1', bus: 'voice', trackSid: 't1', mediaStreamTrack: mediaTrack() })
    expect(voiceAudioGraph.getState().trackCount).toBe(1)
    const res = await voiceAudioGraph.setOutputDevice('dev-c')
    expect(res.ok).toBe(true)
    expect(res.usedRebuild).toBe(true)
    expect(creations).toHaveLength(2)
    expect(creations[1].opts).toEqual({ sinkId: 'dev-c' })
    expect(creations[0].ctx.close).toHaveBeenCalled()
    expect(creations[1].sources.length).toBeGreaterThanOrEqual(1)
    expect(voiceAudioGraph.getState().trackCount).toBe(1)
    expect(voiceAudioGraph.getOutputDeviceId()).toBe('dev-c')
  })

  it('重建重放 bus/master 目标值与静音', async () => {
    const creations = installFactory([null])
    setVoiceGraphMode('on')
    await voiceAudioGraph.ensureGraph()
    voiceAudioGraph.setBusVolumePercent('music', 42)
    voiceAudioGraph.setMasterGain(0.5)
    await voiceAudioGraph.setOutputDevice('dev-d')
    const next = creations[1]
    // BUS_NAMES = ['voice','music','tts','ss','sfx']，随后是 master
    expect(next.gains[1].gain.value).toBeCloseTo(0.42, 5)
    expect(next.gains[5].gain.value).toBeCloseTo(0.5, 5)
  })

  it('重建断音时长 <200ms（fake timer）', async () => {
    vi.useFakeTimers()
    const creations = installFactory([null])
    setVoiceGraphMode('on')
    await voiceAudioGraph.ensureGraph()
    const start = Date.now()
    const pending = voiceAudioGraph.setOutputDevice('dev-e')
    await vi.advanceTimersByTimeAsync(200)
    const res = await pending
    expect(res.ok).toBe(true)
    expect(res.usedRebuild).toBe(true)
    const elapsed = Date.now() - start
    expect(elapsed).toBeGreaterThan(0)
    expect(elapsed).toBeLessThanOrEqual(200)
    expect(creations).toHaveLength(2)
  })

  it('setSinkId NotAllowed → DEVICE_BUSY，不重建', async () => {
    const creations = installFactory(['notallowed'])
    setVoiceGraphMode('on')
    await voiceAudioGraph.ensureGraph()
    const res = await voiceAudioGraph.setOutputDevice('dev-busy')
    expect(res.ok).toBe(false)
    expect(res.code).toBe('DEVICE_BUSY')
    expect(res.usedRebuild).toBe(false)
    expect(creations).toHaveLength(1)
    expect(voiceAudioGraph.getOutputDeviceId()).toBeNull()
  })

  it('setSinkId NotFound → OUTPUT_DEVICE_NOT_FOUND', async () => {
    installFactory(['notfound'])
    setVoiceGraphMode('on')
    await voiceAudioGraph.ensureGraph()
    const res = await voiceAudioGraph.setOutputDevice('dev-missing')
    expect(res.ok).toBe(false)
    expect(res.code).toBe('OUTPUT_DEVICE_NOT_FOUND')
  })

  it('setSinkId NotSupported → 重建兜底', async () => {
    const creations = installFactory(['notsupported', null])
    setVoiceGraphMode('on')
    await voiceAudioGraph.ensureGraph()
    const res = await voiceAudioGraph.setOutputDevice('dev-f')
    expect(res.ok).toBe(true)
    expect(res.usedRebuild).toBe(true)
    expect(creations).toHaveLength(2)
    expect(voiceAudioGraph.getOutputDeviceId()).toBe('dev-f')
  })

  it('并发切换后到覆盖：先到请求标记 superseded', async () => {
    const creations = installFactory(['pending'])
    setVoiceGraphMode('on')
    await voiceAudioGraph.ensureGraph()
    const first = voiceAudioGraph.setOutputDevice('dev-1')
    const second = voiceAudioGraph.setOutputDevice('dev-2')
    await vi.waitFor(() => expect(creations[0].pending).toHaveLength(2))
    // 后到（dev-2）先完成 → 生效；先到（dev-1）随后完成 → superseded
    creations[0].pending[1].resolve()
    await expect(second).resolves.toEqual({ ok: true, deviceId: 'dev-2', usedRebuild: false })
    creations[0].pending[0].resolve()
    const firstRes = await first
    expect(firstRes.superseded).toBe(true)
    expect(voiceAudioGraph.getOutputDeviceId()).toBe('dev-2')
    expect(creations).toHaveLength(1)
  })

  it('suspend/resume 作用于当前 ctx', async () => {
    const creations = installFactory(['ok'])
    setVoiceGraphMode('on')
    await voiceAudioGraph.ensureGraph()
    await voiceAudioGraph.suspend()
    expect(creations[0].ctx.suspend).toHaveBeenCalled()
    creations[0].ctx.state = 'suspended'
    await voiceAudioGraph.resume()
    expect(creations[0].ctx.resume).toHaveBeenCalled()
  })

  it('disposeGraph 后重建使用最近的期望 sinkId（shadow→on）', async () => {
    const creations = installFactory([null, null])
    setVoiceGraphMode('shadow')
    await voiceAudioGraph.ensureGraph()
    void voiceAudioGraph.setOutputDevice('dev-g')
    voiceAudioGraph.disposeGraph()
    expect(voiceAudioGraph.getOutputDeviceId()).toBeNull()
    setVoiceGraphMode('on')
    expect(await voiceAudioGraph.ensureGraph()).toBe(true)
    expect(creations[1].opts).toEqual({ sinkId: 'dev-g' })
  })

  it('getState 汇报 sinkSupported（当前 ctx 能力）', async () => {
    const creations = installFactory(['ok'])
    setVoiceGraphMode('on')
    expect(getVoiceGraphMode()).toBe('on')
    await voiceAudioGraph.ensureGraph()
    expect(creations[0].ctx.setSinkId).toHaveBeenCalledTimes(0)
    expect(voiceAudioGraph.getState().sinkSupported).toBe(true)
  })
})
