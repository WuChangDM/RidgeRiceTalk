import { describe, expect, it, vi } from 'vitest'
import {
  createNativeVoiceOrchestrator,
  normalizeActiveSource,
  type NativeVoiceModules,
} from '../main/nativeVoice'

/**
 * M5-1 引擎状态接口（getEngineState/startNativeSession/stopNativeSession）单测。
 * 用最小 fake 模块覆盖 owner/phase/activeEngine 的解释一致性，不触碰真 .node。
 */

type FakeDeps = {
  modules: NativeVoiceModules
  getSwitchMode?: () => 'off' | 'on'
}

function fakeModules(over: Partial<{ voicePublishStats: () => any; nae: boolean }> = {}): NativeVoiceModules {
  let published = false
  const nae = over.nae
    ? {
        naeStartCapture: vi.fn(() => ({ engine: 'nae', capture_only: false })),
        naeStopCapture: vi.fn(() => ({ stopped: true, framesPublished: 0 })),
        naeProbe: () => ({ enabled: true, version: '0.1.0', hasCaptureDevice: true }),
        naeStats: () => ({
          running: true,
          connected: true,
          frames_captured: 10,
          frames_published: 10,
          frames_dropped: 0,
          last_error: null,
        }),
        naeAecRefStatus: () => ({ source: 'process-loopback', reason: '', renderMixOk: true }),
      }
    : {}
  return {
    audio: {
      startCapture: vi.fn(() => ({
        isActive: () => true,
        stop: vi.fn(),
        readOutput: () => null,
        getCaptureStats: () => ({
          framesCaptured: 0,
          blocksProcessed: 0,
          overflows: 0,
          underruns: 0,
          callbackErrors: 0,
        }),
      })),
      listInputDevices: () => [{ id: 'mic-1', name: 'Fake Mic', default: true }],
    },
    share: {
      ...nae,
      startVoicePublish: vi.fn(async () => {
        published = true
        return true
      }),
      stopVoicePublish: vi.fn(() => {
        published = false
      }),
      pushVoicePcm: vi.fn(),
      voicePublishStats: over.voicePublishStats ?? (() => ({
        running: published,
        connected: published,
        publishedFrames: published ? 10 : 0,
        droppedChunks: 0,
        durationMs: published ? 100 : 0,
        lastError: null,
        activeEngine: published ? 'nae' : 'none',
        activeSource: published ? 'process-loopback' : 'off',
      })),
    },
  }
}

function makeOrchestrator(deps: FakeDeps) {
  return createNativeVoiceOrchestrator({
    resolveModules: () => deps.modules,
    getSwitchMode: deps.getSwitchMode,
    log: () => {},
  })
}

const baseStart = { url: 'ws://127.0.0.1:7880', token: 'fake-token', identity: 'u1:voice-native' }

describe('M5-1 getEngineState（owner/phase/schema 解释一致性）', () => {
  it('默认状态：switchMode=off、owner=renderer、phase=idle、activeEngine=none', () => {
    const o = makeOrchestrator({ modules: fakeModules() })
    const st = o.getEngineState()
    expect(st).toMatchObject({
      owner: 'renderer',
      // T-P42-05：decideOwner 判定序调整——能力位先于 switchMode（加密房 nae 判定
      // 需先过能力关；DES §2-1），默认未探测态 reason=nae-unavailable（可解释性
      // 不变：off 的 reason 由下方显式 off+能力通过用例覆盖）。
      reason: 'nae-unavailable',
      phase: 'idle',
      switchMode: 'off',
      activeEngine: 'none',
      activeSource: 'off',
      running: false,
      status: 'disabled',
    })
  })

  it('T-P42-05 回归：能力双通过 + switchMode=off → renderer/switch-off（off 语义逐位不变）', () => {
    const o = makeOrchestrator({ modules: fakeModules({ nae: true }), getSwitchMode: () => 'off' })
    o.probeCapability()
    expect(o.getEngineState()).toMatchObject({ owner: 'renderer', reason: 'switch-off' })
  })

  it('switchMode=on 但能力未探测：renderer/nae-unavailable（reason 非空）', () => {
    const o = makeOrchestrator({ modules: fakeModules(), getSwitchMode: () => 'on' })
    expect(o.getEngineState()).toMatchObject({ owner: 'renderer', reason: 'nae-unavailable' })
  })

  it('switchMode=on + 能力双通过：owner=nae、reason 空串', () => {
    const o = makeOrchestrator({ modules: fakeModules({ nae: true }), getSwitchMode: () => 'on' })
    o.probeCapability()
    expect(o.getEngineState()).toMatchObject({
      owner: 'nae',
      reason: '',
      phase: 'idle',
      switchMode: 'on',
    })
  })

  // 2.2.0 W2：shadow 诊断态已删除（二态 off/on），对应用例随模式一起移除。

  it('startNativeSession 后 phase=active、activeEngine=nae、activeSource 透传 M4 canonical 名', async () => {
    const o = makeOrchestrator({ modules: fakeModules({ nae: true }), getSwitchMode: () => 'on' })
    o.probeCapability()
    const r = await o.startNativeSession(baseStart)
    expect(r.ok).toBe(true)
    const st = o.getEngineState()
    expect(st).toMatchObject({
      owner: 'nae',
      reason: '',
      phase: 'active',
      activeEngine: 'nae',
      activeSource: 'process-loopback',
      running: true,
      status: 'active',
    })
    o.stopNativeSession()
    // 现有 stopSession 语义：停止后清 switchOn 意图位 → status 回 disabled（不是 available）
    expect(o.getEngineState()).toMatchObject({ phase: 'idle', running: false, status: 'disabled' })
  })

  // 2.2.0 删旧线：legacy 实跑降级（owner=renderer/legacy-diagnostic）测试随链路移除——
  // startLegacySession 现为恒拒绝桩，不存在 legacy-native 实跑态（移除契约见 nativeVoiceM27.test.ts）。

  it('normalizeActiveSource 只接受 M4 canonical 四值，未知返回 undefined（不猜）', () => {
    expect(normalizeActiveSource('process-loopback')).toBe('process-loopback')
    // 2.2.0 W3：playback-tap 已删除 → 不再被识别为 canonical 源（返回 undefined，不猜）。
    expect(normalizeActiveSource('playback-tap')).toBeUndefined()
    expect(normalizeActiveSource('device-loopback')).toBe('device-loopback')
    expect(normalizeActiveSource('off')).toBe('off')
    expect(normalizeActiveSource('r2')).toBeUndefined()
    expect(normalizeActiveSource(undefined)).toBeUndefined()
  })
})
