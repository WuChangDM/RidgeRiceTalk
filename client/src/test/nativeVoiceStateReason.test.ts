import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createNativeVoiceOrchestrator } from '../main/nativeVoice'
import { SWITCH_REASON } from '../main/nativeVoiceOwner'
import type { NativeVoiceModules } from '../main/nativeVoice'
import type { SwitchMode } from '../main/nativeVoiceOwner'

function fakeModules(overrides: Partial<NativeVoiceModules> = {}): NativeVoiceModules {
  const audio = {
    startCapture: async () => ({ stop: () => undefined, isActive: () => true, stats: () => ({ framesCaptured: 0, blocksProcessed: 0, overflows: 0, underruns: 0, callbackErrors: 0 }) }),
    listInputDevices: async () => [{ id: 'dev-1', name: 'Fake Mic', isDefault: true }],
    startCaptureOnly: async () => ({ stop: () => undefined, isActive: () => true, stats: () => ({ framesCaptured: 0, blocksProcessed: 0, overflows: 0, underruns: 0, callbackErrors: 0 }) }),
    stopCapture: () => undefined,
    readOutput: () => null,
    setPaused: () => undefined,
    setGainDb: () => undefined,
  }
  const share = {
    startVoicePublish: async () => ({ stop: () => undefined, voicePublishStats: () => ({ running: true, connected: true, publishedFrames: 10, droppedChunks: 0, durationMs: 100, lastError: null, activeEngine: 'nae' }) }),
    stopVoicePublish: () => undefined,
    selfCheck: () => ({ ok: true }),
    naeStartCapture: async () => ({ engine: 'nae', capture_only: false, sample_rate: 48000, frame_ms: 10, channels: 1, device_name: 'Fake Mic', gain_db: 0 }),
    naeStopCapture: () => ({ stopped: true, frames_captured: 0, frames_published: 10, underruns: 0 }),
    naeStats: () => ({ running: true, connected: true, frames_captured: 100, frames_published: 10, frames_dropped: 0, frames_silence: 0, last_error: null }),
    naeProbe: () => ({ enabled: true, hasCaptureDevice: true, version: '0.1.0' }),
    naeAecRefStatus: () => ({ source: 'process-loopback' }),
  }
  return { audio: audio as any, share: share as any, ...overrides } as NativeVoiceModules
}

const BASE_OPTS = { url: 'ws://127.0.0.1:17880', token: 'tkn', identity: 'u1:voice-native' }

describe('main state.reason 与二态语义（M5-2 / 2.2.0 W2）', () => {
  const savedTest = process.env.RRT_NAE_TEST
  const savedInject = process.env.RRT_NAE_FAIL_INJECT
  beforeEach(() => {
    process.env.RRT_NAE_TEST = '1'
    delete process.env.RRT_NAE_FAIL_INJECT
  })
  afterEach(() => {
    if (savedTest === undefined) delete process.env.RRT_NAE_TEST
    else process.env.RRT_NAE_TEST = savedTest
    if (savedInject === undefined) delete process.env.RRT_NAE_FAIL_INJECT
    else process.env.RRT_NAE_FAIL_INJECT = savedInject
  })

  function make(mode: SwitchMode) {
    return createNativeVoiceOrchestrator({
      resolveModules: () => fakeModules(),
      getSwitchMode: () => mode,
    })
  }

  it('off → reason="switch-off"（off=只收听，无 shadow 诊断态）', async () => {
    const nv = make('off')
    await nv.probeCapability()
    expect(nv.getState().reason).toBe(SWITCH_REASON.SWITCH_OFF)
  })

  it('on 且未失败 → reason 为空', async () => {
    const nv = make('on')
    await nv.probeCapability()
    expect(nv.getState().reason).toBeNull()
  })

  it('on + 启动失败 → state.reason 透传 failed 原因', async () => {
    process.env.RRT_NAE_FAIL_INJECT = 'publish'
    const nv = make('on')
    await nv.probeCapability()
    const r = await nv.startNativeSession(BASE_OPTS)
    expect(r.ok).toBe(false)
    expect(nv.getState().status).toBe('failed')
    expect(nv.getState().reason).toBe(SWITCH_REASON.PUBLISH_FAILED)
    expect(nv.getEngineState().reason).toBe(SWITCH_REASON.PUBLISH_FAILED)
    expect(nv.getEngineState().phase).toBe('failed')
  })

  it('ownerReason 与 stateReason 同源：失败时 engineState.reason 与 state.reason 都透传失败原因', async () => {
    process.env.RRT_NAE_FAIL_INJECT = 'capture'
    const nv = make('on')
    await nv.probeCapability()
    await nv.startNativeSession(BASE_OPTS)
    const es = nv.getEngineState()
    expect(es.reason).toBe(SWITCH_REASON.CAPTURE_FAILED)
    expect(es.phase).toBe('failed')
    expect(nv.getState().reason).toBe(SWITCH_REASON.CAPTURE_FAILED)
    expect(nv.getState().status).toBe('failed')
  })
})
