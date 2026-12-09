import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  VOICE_GRAPH_MODE_KEY,
  VOICE_GRAPH_RAMP_MS,
  __resetVoiceAudioGraphForTests,
  __setVoiceGraphContextFactoryForTests,
  getVoiceGraphMode,
  isVoiceGraphEnabled,
  setVoiceGraphMode,
  voiceAudioGraph,
} from '@lib/voiceAudioGraph'

// M7-1（task-55）：播放图单元测试。用 fake AudioContext，不依赖 jsdom 音频实现。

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

function makeFakeCtx(opts: { throwOnCreate?: boolean } = {}) {
  const gains: any[] = []
  const comps: any[] = []
  const analysers: any[] = []
  const sources: any[] = []
  const ctx: any = {
    currentTime: 0,
    state: 'running',
    sampleRate: 48000,
    destination: node(),
    createGain: () => {
      if (opts.throwOnCreate) throw new Error('AudioContext unavailable')
      const g = { ...node(), gain: param() }
      gains.push(g)
      return g
    },
    createDynamicsCompressor: () => {
      const c = {
        ...node(),
        threshold: param(),
        knee: param(),
        ratio: param(),
        attack: param(),
        release: param(),
      }
      comps.push(c)
      return c
    },
    createAnalyser: () => {
      const a = {
        ...node(),
        fftSize: 0,
        smoothingTimeConstant: 0,
        getFloatTimeDomainData: vi.fn((arr: Float32Array) => {
          arr[0] = 0.5
        }),
      }
      analysers.push(a)
      return a
    },
    createMediaStreamSource: () => {
      const s = node()
      sources.push(s)
      return s
    },
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
  return { ctx, gains, comps, analysers, sources }
}

function fakeEl(): any {
  return { muted: false, volume: 1, srcObject: new (globalThis as any).MediaStream([]) }
}

function installCtx(opts: { throwOnCreate?: boolean } = {}) {
  const fake = makeFakeCtx(opts)
  __setVoiceGraphContextFactoryForTests(() => fake.ctx)
  return fake
}

describe('voiceAudioGraph / M7-1 播放图核心', () => {
  beforeEach(() => {
    localStorage.removeItem(VOICE_GRAPH_MODE_KEY)
    __resetVoiceAudioGraphForTests()
    // 供 attachTrack 构造 source 的 MediaStream 桩（jsdom 无实现时）
    ;(globalThis as any).MediaStream = class MockMediaStream {
      tracks: unknown[]
      constructor(tracks: unknown[]) {
        this.tracks = tracks
      }
    }
  })

  afterEach(() => {
    __setVoiceGraphContextFactoryForTests(null)
    __resetVoiceAudioGraphForTests()
    localStorage.removeItem(VOICE_GRAPH_MODE_KEY)
  })

  it('默认 off；非法值回落 off；off 下 ensureGraph=false 且不创建 ctx', async () => {
    expect(getVoiceGraphMode()).toBe('off')
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'bogus')
    expect(getVoiceGraphMode()).toBe('off')
    expect(isVoiceGraphEnabled()).toBe(false)

    const factory = vi.fn()
    __setVoiceGraphContextFactoryForTests(factory as any)
    await expect(voiceAudioGraph.ensureGraph()).resolves.toBe(false)
    expect(factory).not.toHaveBeenCalled()
  })

  it('off 下 attachTrack/音量方法全部 no-op', () => {
    installCtx()
    voiceAudioGraph.attachTrack({
      trackSid: 'TR1',
      identity: 'u2',
      bus: 'voice',
      element: fakeEl(),
    })
    voiceAudioGraph.setMasterGain(0.3)
    voiceAudioGraph.setMasterMuted(true)
    voiceAudioGraph.setParticipantGain('u2', 0.5)
    const st = voiceAudioGraph.getState()
    expect(st.running).toBe(false)
    expect(st.trackCount).toBe(0)
    expect(st.nodeCount).toBe(0)
  })

  it('ensureGraph 创建失败 → false + 无半初始化状态', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    __setVoiceGraphContextFactoryForTests(() => makeFakeCtx({ throwOnCreate: true }).ctx)
    await expect(voiceAudioGraph.ensureGraph()).resolves.toBe(false)
    const st = voiceAudioGraph.getState()
    expect(st.running).toBe(false)
    expect(st.ctxState).toBe('uninitialized')
    expect(st.trackCount).toBe(0)
    expect(st.destinationConnected).toBe(false)
  })

  it('shadow：建图但 master 不接 destination、元素属性不改', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'shadow')
    const fake = installCtx()
    await expect(voiceAudioGraph.ensureGraph()).resolves.toBe(true)
    const st = voiceAudioGraph.getState()
    expect(st.destinationConnected).toBe(false)
    expect(fake.analysers[0].connect).not.toHaveBeenCalledWith(fake.ctx.destination)

    const el = fakeEl()
    voiceAudioGraph.attachTrack({ trackSid: 'TR1', identity: 'u2', bus: 'voice', element: el })
    expect(el.muted).toBe(false)
    expect(el.volume).toBe(1)
  })

  it('on：destination 已连接，元素统一 muted/volume=0，voice 轨经 participantGain→voiceBus', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    const fake = installCtx()
    await expect(voiceAudioGraph.ensureGraph()).resolves.toBe(true)
    expect(voiceAudioGraph.getState().destinationConnected).toBe(true)
    expect(fake.analysers[0].connect).toHaveBeenCalledWith(fake.ctx.destination)

    const el = fakeEl()
    voiceAudioGraph.attachTrack({ trackSid: 'TR1', identity: 'u2', bus: 'voice', element: el })
    expect(el.muted).toBe(true)
    expect(el.volume).toBe(0)
    const st = voiceAudioGraph.getState()
    expect(st.trackCount).toBe(1)
    expect(st.participantCount).toBe(1)
  })

  it('F9：同 trackSid 重入先断开旧 source 再建新 source', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    const fake = installCtx()
    await voiceAudioGraph.ensureGraph()
    voiceAudioGraph.attachTrack({ trackSid: 'TR1', identity: 'u2', bus: 'voice', element: fakeEl() })
    const firstSource = fake.sources[0]
    voiceAudioGraph.attachTrack({ trackSid: 'TR1', identity: 'u2', bus: 'voice', element: fakeEl() })
    expect(firstSource.disconnect).toHaveBeenCalled()
    expect(voiceAudioGraph.getState().trackCount).toBe(1)
    expect(fake.sources.length).toBe(2)
  })

  it('detachTrack / removeParticipant / clearTracks 生命周期', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    const fake = installCtx()
    await voiceAudioGraph.ensureGraph()
    voiceAudioGraph.attachTrack({ trackSid: 'A', identity: 'u2', bus: 'voice', element: fakeEl() })
    voiceAudioGraph.attachTrack({ trackSid: 'B', identity: 'u2', bus: 'voice', element: fakeEl() })
    voiceAudioGraph.attachTrack({ trackSid: 'C', identity: 'u3', bus: 'music', element: fakeEl() })
    expect(voiceAudioGraph.getState().trackCount).toBe(3)

    voiceAudioGraph.detachTrack('A')
    expect(voiceAudioGraph.getState().trackCount).toBe(2)
    voiceAudioGraph.removeParticipant('u2')
    expect(voiceAudioGraph.getState().trackCount).toBe(1)
    voiceAudioGraph.clearTracks()
    expect(voiceAudioGraph.getState().trackCount).toBe(0)
    expect(voiceAudioGraph.getState().running).toBe(true) // 只清轨，保留 ctx
  })

  it('setMasterGain / setMasterMuted 写入 AudioParam（不抛）', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    const fake = installCtx()
    await voiceAudioGraph.ensureGraph()
    voiceAudioGraph.setMasterGain(0.4)
    expect(voiceAudioGraph.getState().masterGain).toBe(0.4)
    voiceAudioGraph.setMasterMuted(true)
    expect(voiceAudioGraph.getState().masterMuted).toBe(true)
    expect(voiceAudioGraph.getState().masterGain).toBe(0.4) // 记目标增益，静音单独标记
    expect(fake.gains.length).toBeGreaterThan(0)
  })

  it('getMasterPeak 读取 analyser 峰值；未运行返回 0', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    installCtx()
    await voiceAudioGraph.ensureGraph()
    expect(voiceAudioGraph.getMasterPeak()).toBeCloseTo(0.5, 5)
    voiceAudioGraph.disposeGraph()
    expect(voiceAudioGraph.getMasterPeak()).toBe(0)
  })

  it('applyMode off→on：先接 destination、50ms 后元素静音', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    installCtx()
    await voiceAudioGraph.ensureGraph()
    const el = fakeEl()
    voiceAudioGraph.attachTrack({ trackSid: 'T', identity: 'u2', bus: 'voice', element: el })

    vi.useFakeTimers()
    try {
      voiceAudioGraph.applyMode('off')
      expect(voiceAudioGraph.getState().destinationConnected).toBe(false)
      voiceAudioGraph.applyMode('on')
      await vi.advanceTimersByTimeAsync(VOICE_GRAPH_RAMP_MS + 20)
      expect(el.muted).toBe(true)
      expect(el.volume).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('applyMode on→off：ramp 后断开 destination 并恢复旧元素属性', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    installCtx()
    await voiceAudioGraph.ensureGraph()
    const restore = vi.fn()
    voiceAudioGraph.setLegacyElementRestorer(restore)

    vi.useFakeTimers()
    try {
      voiceAudioGraph.applyMode('off')
      await vi.advanceTimersByTimeAsync(VOICE_GRAPH_RAMP_MS + 20)
      expect(restore).toHaveBeenCalledTimes(1)
      expect(voiceAudioGraph.getState().destinationConnected).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('disposeGraph close ctx 并回到未初始化；setVoiceGraphMode 持久化', async () => {
    const fake = installCtx()
    setVoiceGraphMode('on')
    expect(getVoiceGraphMode()).toBe('on')
    await voiceAudioGraph.ensureGraph()
    voiceAudioGraph.disposeGraph()
    expect(fake.ctx.close).toHaveBeenCalled()
    expect(voiceAudioGraph.getState().ctxState).toBe('uninitialized')

    setVoiceGraphMode('shadow')
    expect(localStorage.getItem(VOICE_GRAPH_MODE_KEY)).toBe('shadow')
  })
})
