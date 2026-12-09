import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNativeVoiceOrchestrator } from '../main/nativeVoice'

/**
 * M5-1b：NAE 真实发布接线（JS 侧）单测。
 *
 * 覆盖：owner=nae 启动/停止、stop 幂等（含未启动）、off 不起原生链路
 * （2.2.0 删旧线：legacy 已移除，诊断开关失效）、NAE 启动失败回退、
 * stats/engineState 映射、静音挂起/恢复。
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
      frames_dropped: 2,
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
    _handle: handle,
  }
}

function makeOrchestrator(share: any, audio: any, opts: { switchMode?: string } = {}) {
  return createNativeVoiceOrchestrator({
    resolveModules: () => ({ audio, share }),
    getSwitchMode: () => (opts.switchMode ?? 'on') as any,
    log: () => {},
  })
}

const START_OPTS = { url: 'ws://livekit.test', token: 'token-x', identity: '42:voice-native' }

describe('nativeVoice NAE 会话（M5-1b）', () => {
  const disposers: Array<() => void> = []
  afterEach(() => {
    for (const d of disposers.splice(0)) {
      try { d() } catch { /* ignore */ }
    }
    delete process.env.RRT_NAE_LEGACY_DIAGNOSTIC
  })

  it('switchMode=on 且能力就绪时走 NAE，不调用 legacy startVoicePublish', async () => {
    const share = makeShare()
    const audio = makeAudio()
    const nv = makeOrchestrator(share, audio)
    disposers.push(() => nv.dispose())

    const res = await nv.startSession(START_OPTS)
    expect(res.ok).toBe(true)
    expect(share.naeStartCapture).toHaveBeenCalledTimes(1)
    expect(share.startVoicePublish).not.toHaveBeenCalled()
    expect(audio.startCapture).not.toHaveBeenCalled()

    const es = nv.getEngineState()
    expect(es.owner).toBe('nae')
    expect(es.phase).toBe('active')
    expect(es.activeEngine).toBe('nae')
    expect(es.running).toBe(true)
  })

  it('NAE 统计映射到 stats（publishedFrames/activeEngine/activeSource）', async () => {
    const share = makeShare()
    const nv = makeOrchestrator(share, makeAudio())
    disposers.push(() => nv.dispose())
    await nv.startSession(START_OPTS)
    const st = nv.getStats()
    expect(st.publishedFrames).toBe(120)
    expect(st.activeEngine).toBe('nae')
    expect(st.activeSource).toBe('process-loopback')
  })

  it('stopSession 幂等：多次 stop 只调用一次 naeStopCapture', async () => {
    const share = makeShare()
    const nv = makeOrchestrator(share, makeAudio())
    disposers.push(() => nv.dispose())
    await nv.startSession(START_OPTS)
    nv.stopSession()
    nv.stopSession()
    nv.stopNativeSession()
    expect(share.naeStopCapture).toHaveBeenCalledTimes(1)
  })

  it('未启动时 stop 不抛且不调用 naeStopCapture', () => {
    const share = makeShare()
    const nv = makeOrchestrator(share, makeAudio())
    disposers.push(() => nv.dispose())
    expect(() => nv.stopSession()).not.toThrow()
    expect(() => nv.stopNativeSession()).not.toThrow()
    expect(share.naeStopCapture).not.toHaveBeenCalled()
  })

  it('switchMode=off 不再自动起 legacy：返回 renderer-owner 且不启动任何原生链路', async () => {
    const share = makeShare()
    const audio = makeAudio()
    const nv = makeOrchestrator(share, audio, { switchMode: 'off' })
    disposers.push(() => nv.dispose())

    const res = await nv.startSession(START_OPTS)
    expect(res.ok).toBe(false)
    expect(res.reason).toBe('switch-off')
    expect(share.naeStartCapture).not.toHaveBeenCalled()
    expect(audio.startCapture).not.toHaveBeenCalled()
    expect(share.startVoicePublish).not.toHaveBeenCalled()
  })

  it('NAE 启动失败时返回原因并进入 failed（2.2.0 W2：停麦只收听）', async () => {
    const share = makeShare()
    share.naeStartCapture.mockImplementation(() => {
      throw new Error('engine busy')
    })
    const nv = makeOrchestrator(share, makeAudio())
    disposers.push(() => nv.dispose())
    const res = await nv.startSession(START_OPTS)
    expect(res.ok).toBe(false)
    expect(String(res.reason)).toContain('NAE 启动失败')
    expect(nv.getState().status).toBe('failed')
    expect(nv.getEngineState().phase).toBe('failed')
  })

  it('2.2.0 W3 静音加入：旧 .node 无上行静音 API → 启动后回退停引擎；取消静音再拉起', async () => {
    const share: any = makeShare()
    const nv = makeOrchestrator(share, makeAudio())
    disposers.push(() => nv.dispose())
    const res = await nv.startSession({ ...START_OPTS, paused: true })
    expect(res.ok).toBe(true)
    // 下行必须启动（Rust 独占播放），旧产物没有静音 API 才回退「停引擎」
    expect(share.naeStartCapture).toHaveBeenCalledTimes(1)
    expect(share.naeStopCapture).toHaveBeenCalledTimes(1)
    expect(share.naeSetUplinkMuted).toBeUndefined()

    nv.setPaused(false)
    expect(share.naeStartCapture).toHaveBeenCalledTimes(2)
    nv.setPaused(true)
    expect(share.naeStopCapture).toHaveBeenCalledTimes(2)
  })

  it('2.2.0 W3 静音加入：新 .node 只静上行，会话/下行保持运行', async () => {
    const share: any = makeShare()
    share.naeSetUplinkMuted = vi.fn(() => true)
    const nv = makeOrchestrator(share, makeAudio())
    disposers.push(() => nv.dispose())
    const res = await nv.startSession({ ...START_OPTS, paused: true })
    expect(res.ok).toBe(true)
    expect(share.naeStartCapture).toHaveBeenCalledTimes(1)
    expect(share.naeSetUplinkMuted).toHaveBeenLastCalledWith(true)
    expect(share.naeStopCapture).not.toHaveBeenCalled()

    nv.setPaused(false)
    expect(share.naeSetUplinkMuted).toHaveBeenLastCalledWith(false)
    expect(share.naeStopCapture).not.toHaveBeenCalled()
    expect(share.naeStartCapture).toHaveBeenCalledTimes(1)
  })

  it('2.2.0 W3：新 .node 支持上行静音时 setPaused 不停引擎（采集/下行保持）', async () => {
    const share: any = makeShare()
    share.naeSetUplinkMuted = vi.fn(() => true)
    const nv = makeOrchestrator(share, makeAudio())
    disposers.push(() => nv.dispose())
    await nv.startSession(START_OPTS)

    nv.setPaused(true)
    expect(share.naeSetUplinkMuted).toHaveBeenLastCalledWith(true)
    // 关键：静音不再停整个引擎，否则 Rust 独占下行时会失聪
    expect(share.naeStopCapture).not.toHaveBeenCalled()

    nv.setPaused(false)
    expect(share.naeSetUplinkMuted).toHaveBeenLastCalledWith(false)
    expect(share.naeStopCapture).not.toHaveBeenCalled()
  })

  it('RRT_NAE_LEGACY_DIAGNOSTIC=1 也不解锁 legacy 链路（2.2.0 删旧线）', async () => {
    process.env.RRT_NAE_LEGACY_DIAGNOSTIC = '1'
    const share = makeShare()
    const audio = makeAudio()
    const nv = makeOrchestrator(share, audio, { switchMode: 'off' })
    disposers.push(() => nv.dispose())

    const res = await nv.startSession(START_OPTS)
    // 诊断开关失效：off 依旧 renderer-owner，绝不启动任何原生链路
    expect(res.ok).toBe(false)
    expect(res.reason).toBe('switch-off')
    expect(audio.startCapture).not.toHaveBeenCalled()
    expect(share.startVoicePublish).not.toHaveBeenCalled()
    expect(share.naeStartCapture).not.toHaveBeenCalled()
  })
})

/**
 * T-AUD-02：setAecRef 热切换契约链（JS 侧）。
 * 覆盖：运行中调用 naeSetAecRef 且成功后 naeLastOpts.aecRef 更新（setPaused
 * 重启用新参考源）、未运行时只更新 opts 返回 ok、旧 .node（无导出）ok=false
 * 不抛、空值拒绝。
 */
describe('nativeVoice setAecRef 热切换（T-AUD-02）', () => {
  const disposers: Array<() => void> = []
  afterEach(() => {
    for (const d of disposers.splice(0)) {
      try { d() } catch { /* ignore */ }
    }
  })

  it('naeActive 时调 naeSetAecRef 且成功后 naeLastOpts.aecRef 更新（resume 用新值）', async () => {
    const share: any = makeShare()
    share.naeSetAecRef = vi.fn(() => ({
      applied: true, source: 'off', reason: '', previous: 'process-loopback', rebuildApm: true,
    }))
    const nv = makeOrchestrator(share, makeAudio())
    disposers.push(() => nv.dispose())
    await nv.startSession({ ...START_OPTS, aecRef: 'process-loopback' })

    const r = await nv.setAecRef('off')
    expect(r.ok).toBe(true)
    expect(share.naeSetAecRef).toHaveBeenCalledWith('off')
    expect(share.naeStopCapture).not.toHaveBeenCalled()

    // 挂起→恢复：引擎重启必须带上切换后的 aecRef（防旧产物回退路径用旧参考源）
    nv.setPaused(true)
    share.naeSetUplinkMuted = vi.fn(() => false) // 无静音 API → 停引擎语义
    nv.setPaused(false)
    const secondCall = share.naeStartCapture.mock.calls[1]?.[0]
    expect(secondCall?.aecRef).toBe('off')
  })

  it('未运行时只更新 naeLastOpts.aecRef 返回 ok（下次会话生效）', async () => {
    const share: any = makeShare()
    share.naeSetAecRef = vi.fn(() => ({ applied: true, source: 'render', reason: '', previous: '', rebuildApm: false }))
    const nv = makeOrchestrator(share, makeAudio())
    disposers.push(() => nv.dispose())

    const r = await nv.setAecRef('render')
    expect(r.ok).toBe(true)
    expect(share.naeSetAecRef).not.toHaveBeenCalled()

    // 下次会话生效：start 的 napi 入参带 aecRef=render
    await nv.startSession(START_OPTS)
    expect(share.naeStartCapture).toHaveBeenCalledTimes(1)
    expect(share.naeStartCapture.mock.calls[0][0]?.aecRef).toBe('render')
  })

  it('旧 .node（无 naeSetAecRef 导出）返回 ok=false 不抛异常', async () => {
    const share: any = makeShare() // 不挂 naeSetAecRef
    const nv = makeOrchestrator(share, makeAudio())
    disposers.push(() => nv.dispose())
    await nv.startSession(START_OPTS)

    const r = await nv.setAecRef('off')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('旧产物')
    expect(() => nv.stopSession()).not.toThrow()
  })

  it('Rust 抛 NAE_INVALID_OPTIONS（非法值）也归约成 ok=false 不抛', async () => {
    const share: any = makeShare()
    share.naeSetAecRef = vi.fn(() => { throw new Error('[NAE_INVALID_OPTIONS] 未知 AEC 参考源') })
    const nv = makeOrchestrator(share, makeAudio())
    disposers.push(() => nv.dispose())
    await nv.startSession(START_OPTS)

    const r = await nv.setAecRef('bogus')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('NAE_INVALID_OPTIONS')
    expect(nv.getEngineState().phase).toBe('active')
  })

  it('空值拒绝（ok=false，不触 napi）', async () => {
    const share: any = makeShare()
    share.naeSetAecRef = vi.fn(() => ({ applied: true, source: 'off', reason: '', previous: '', rebuildApm: false }))
    const nv = makeOrchestrator(share, makeAudio())
    disposers.push(() => nv.dispose())

    const r = await nv.setAecRef('  ')
    expect(r.ok).toBe(false)
    expect(share.naeSetAecRef).not.toHaveBeenCalled()
  })
})
