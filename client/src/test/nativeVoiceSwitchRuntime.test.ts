import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNativeVoiceOrchestrator, readNaeFailureInjection } from '../main/nativeVoice'

/**
 * M5-2 / 2.2.0 W2：nativeAudioMode 二态迁移与失败矩阵（编排器级）。
 *
 * 覆盖 §8.7 failure matrix 的四类注入（module-load/capture/publish/timeout）与
 * §8.3 迁移表的核心路径（on→failed、on→off、缺参数推迟、failed 防抖）。
 * 注入开关受 RRT_NAE_TEST=1 门控，生产 env 下 readNaeFailureInjection 恒为 null。
 */

function makeShare() {
  return {
    naeStartCapture: vi.fn(() => ({ engine: 'nae', capture_only: false })),
    naeStopCapture: vi.fn(() => ({ stopped: true, framesPublished: 0 })),
    naeStats: vi.fn(() => ({
      running: true,
      connected: true,
      frames_captured: 120,
      frames_published: 120,
      frames_dropped: 0,
      last_error: null,
    })),
    naeProbe: vi.fn(() => ({ enabled: true, version: '0.1.0', hasCaptureDevice: true })),
    naeAecRefStatus: vi.fn(() => ({ source: 'process-loopback', reason: '', renderMixOk: true })),
    startVoicePublish: vi.fn(async () => true),
    stopVoicePublish: vi.fn(() => {}),
    voicePublishStats: vi.fn(() => null),
  }
}

function makeAudio() {
  const handle = {
    isActive: () => true,
    readOutput: () => null,
    stop: vi.fn(),
    getCaptureStats: () => ({ framesCaptured: 0, blocksProcessed: 0, overflows: 0, underruns: 0, callbackErrors: 0 }),
  }
  return {
    listInputDevices: vi.fn(() => [{ id: 'mic-1', name: 'Mic 1', default: true }]),
    startCapture: vi.fn(() => handle),
  }
}

const START_OPTS = { url: 'ws://livekit.test', token: 'token-x', identity: '42:voice-native' }

describe('nativeVoice 二态迁移与失败注入（M5-2 / W2）', () => {
  const disposers: Array<() => void> = []
  let switchMode: 'off' | 'on' = 'on'

  function makeOrchestrator(share = makeShare(), audio = makeAudio()) {
    const nv = createNativeVoiceOrchestrator({
      resolveModules: () => ({ audio, share }),
      getSwitchMode: () => switchMode,
      log: () => {},
    })
    disposers.push(() => nv.dispose())
    return nv
  }

  beforeEach(() => {
    switchMode = 'on'
    process.env.RRT_NAE_TEST = '1'
    delete process.env.RRT_NAE_FAIL_INJECT
  })

  afterEach(() => {
    for (const d of disposers.splice(0)) {
      try { d() } catch { /* ignore */ }
    }
    delete process.env.RRT_NAE_TEST
    delete process.env.RRT_NAE_FAIL_INJECT
    delete process.env.RRT_NAE_LEGACY_DIAGNOSTIC
    vi.useRealTimers()
  })

  it('注入仅在 RRT_NAE_TEST=1 时生效；生产 env 下忽略', () => {
    process.env.RRT_NAE_FAIL_INJECT = 'capture'
    expect(readNaeFailureInjection()).toBe('capture')
    delete process.env.RRT_NAE_TEST
    expect(readNaeFailureInjection()).toBeNull()
  })

  it('module-load 注入：probe 失败 → nae-module-missing，owner=renderer', async () => {
    process.env.RRT_NAE_FAIL_INJECT = 'module-load'
    const share = makeShare()
    const nv = makeOrchestrator(share)

    const res = await nv.startSession(START_OPTS)
    expect(res.ok).toBe(false)
    // decideOwner 对 probe 不通过统一给 nae-unavailable；具体模块原因留在 state.reason。
    expect(res.reason).toBe('nae-unavailable')
    expect(share.naeStartCapture).not.toHaveBeenCalled()
    expect(nv.getState().reason ?? '').toContain('nae-module-missing')

    const es = nv.getEngineState()
    expect(es.owner).toBe('renderer')
    expect(es.reason).toBe('nae-unavailable')
  })

  it('capture 注入：采集失败 → failed/capture-failed，不发布', async () => {
    process.env.RRT_NAE_FAIL_INJECT = 'capture'
    const share = makeShare()
    const nv = makeOrchestrator(share)

    const res = await nv.startSession(START_OPTS)
    expect(res.ok).toBe(false)
    expect(share.naeStartCapture).not.toHaveBeenCalled()
    expect(nv.getState().status).toBe('failed')
    expect(nv.getState().reason).toContain('capture-failed')
    expect(nv.getEngineState().phase).toBe('failed')
  })

  it('publish 注入：发布失败 → failed/publish-failed', async () => {
    process.env.RRT_NAE_FAIL_INJECT = 'publish'
    const share = makeShare()
    const nv = makeOrchestrator(share)

    const res = await nv.startSession(START_OPTS)
    expect(res.ok).toBe(false)
    expect(share.naeStartCapture).toHaveBeenCalledTimes(1)
    expect(nv.getState().status).toBe('failed')
    expect(nv.getState().reason).toContain('publish-failed')
  })

  it('timeout 注入：启动成功后 500ms 触发 reconnect-timeout 并回退', async () => {
    vi.useFakeTimers()
    process.env.RRT_NAE_FAIL_INJECT = 'timeout'
    const share = makeShare()
    const nv = makeOrchestrator(share)

    const res = await nv.startSession(START_OPTS)
    expect(res.ok).toBe(true)
    expect(nv.getState().status).toBe('active')

    await vi.advanceTimersByTimeAsync(600)
    expect(nv.getState().status).toBe('failed')
    expect(nv.getState().reason).toContain('reconnect-timeout')
    expect(share.naeStopCapture).toHaveBeenCalled()
  })

  it('applySwitchPlan(on)→active；再 applySwitchPlan(off) 停 NAE 且 phase=idle', async () => {
    const share = makeShare()
    const nv = makeOrchestrator(share)
    await nv.startSession(START_OPTS)
    expect(nv.getEngineState().owner).toBe('nae')

    switchMode = 'off'
    const plan = await nv.applySwitchPlan('off')
    expect(plan.actions).toContain('stop-nae')
    // 计划给出过渡态 stopping；执行完成后本地 phase 归 idle。
    expect(plan.phase).toBe('stopping')
    expect(share.naeStopCapture).toHaveBeenCalledTimes(1)
    expect(nv.getEngineState().owner).toBe('renderer')
    expect(nv.getEngineState().switchMode).toBe('off')
    expect(nv.getEngineState().phase).toBe('idle')
  })

  it('applySwitchPlan(on) 无启动参数时推迟：owner=renderer/deferReason=awaiting-start-options', async () => {
    const share = makeShare()
    const nv = makeOrchestrator(share)

    // 先完成能力探测（probe 通过），才轮到「缺启动参数」分支。
    nv.probeCapability()
    const plan = await nv.applySwitchPlan('on')
    expect(plan.actions).toEqual(['none'])
    expect(plan.reason).toBe('awaiting-start-options')
    expect(plan.deferReason).toContain('url/token/identity')
    expect(plan.owner).toBe('renderer')
    expect(share.naeStartCapture).not.toHaveBeenCalled()
  })

  it('failed 后 3s 内 applySwitchPlan(on) 被防抖推迟', async () => {
    process.env.RRT_NAE_FAIL_INJECT = 'capture'
    const share = makeShare()
    const nv = makeOrchestrator(share)
    await nv.startSession(START_OPTS)
    expect(nv.getState().status).toBe('failed')

    delete process.env.RRT_NAE_FAIL_INJECT
    const plan = await nv.applySwitchPlan('on')
    expect(plan.deferReason ?? '').toContain('3000')
    expect(share.naeStartCapture).not.toHaveBeenCalled()
  })
})
