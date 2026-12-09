import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// M7-3（task-57）：voiceStore 设备管理单测（输出设备走图/回退、输入设备 NAE owner 切换、
// devicechange/power 订阅、状态上报限频）。播放图与 UI store 均 mock，验证 store 编排语义。

const h = vi.hoisted(() => {
  const graph = {
    ensureGraph: vi.fn(async () => true),
    disposeGraph: vi.fn(),
    clearTracks: vi.fn(),
    attachTrack: vi.fn(),
    detachTrack: vi.fn(),
    removeParticipant: vi.fn(),
    setBusGain: vi.fn(),
    setBusVolumePercent: vi.fn(),
    setParticipantGain: vi.fn(),
    setMasterGain: vi.fn(),
    setMasterMuted: vi.fn(),
    setOutputDevice: vi.fn(async () => ({ ok: true, deviceId: null, usedRebuild: false })),
    suspend: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    setLegacyElementRestorer: vi.fn(),
    getState: vi.fn(() => ({})),
    getOutputDeviceId: vi.fn(() => null),
    isSinkSupported: vi.fn(() => true),
  }
  return {
    graph,
    getVoiceGraphMode: vi.fn(() => 'off' as 'off' | 'shadow' | 'on'),
    isVoiceGraphEnabled: vi.fn(() => false),
    addToast: vi.fn(),
    getVoiceToken: vi.fn(),
    roomInstances: [] as any[],
    powerOff: vi.fn(),
    powerHandler: null as null | ((evt: { type: string }) => void),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    enumerateDevices: vi.fn(async () => [] as any[]),
  }
})

vi.mock('livekit-client', () => ({
  Room: class MockRoom {
    options: Record<string, unknown>
    on = vi.fn(() => this)
    connect = vi.fn(async () => {})
    disconnect = vi.fn(async () => {})
    startAudio = vi.fn(async () => {})
    switchActiveDevice = vi.fn(async () => true)
    localParticipant = {
      publishTrack: vi.fn(async () => {}),
      setMicrophoneEnabled: vi.fn(async () => {}),
      setCameraEnabled: vi.fn(async () => {}),
      setScreenShareEnabled: vi.fn(async () => {}),
    }
    remoteParticipants = new Map()
    constructor(options: Record<string, unknown>) {
      this.options = options
      h.roomInstances.push(this)
    }
  },
  RoomEvent: {
    Connected: 'connected',
    Disconnected: 'disconnected',
    Reconnecting: 'reconnecting',
    Reconnected: 'reconnected',
    TrackSubscribed: 'trackSubscribed',
    TrackUnsubscribed: 'trackUnsubscribed',
    TrackPublished: 'trackPublished',
    EncryptionError: 'encryptionError',
    ParticipantDisconnected: 'participantDisconnected',
    ActiveSpeakersChanged: 'activeSpeakersChanged',
    LocalTrackPublished: 'localTrackPublished',
  },
  Track: { Kind: { Audio: 'audio', Video: 'video' }, Source: { Microphone: 'microphone', ScreenShare: 'screen_share', ScreenShareAudio: 'screen_share_audio' } },
  DisconnectReason: { CLIENT_INITIATED: 'CLIENT_INITIATED', UNKNOWN_REASON: 'UNKNOWN_REASON' },
  ExternalE2EEKeyProvider: class {},
}))

vi.mock('@lib/voiceAudioGraph', () => ({
  voiceAudioGraph: h.graph,
  getVoiceGraphMode: h.getVoiceGraphMode,
  isVoiceGraphEnabled: h.isVoiceGraphEnabled,
  VOICE_SPEAKING_RMS_THRESHOLD: 0.02,
  __resetVoiceAudioGraphForTests: vi.fn(),
  __setVoiceGraphContextFactoryForTests: vi.fn(),
  setVoiceGraphMode: vi.fn(),
}))

// 2.2.0 删旧线：@lib/nativeAudioProcessor 模块已删除，无需 mock。


vi.mock('@stores/ui/uiStore', () => ({
  useUIStore: { getState: () => ({ addToast: h.addToast }) },
}))

vi.mock('@stores/auth/authStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'u1', displayName: '测试用户', username: 'tester' } }) },
}))

vi.mock('@stores/server/serverStore', () => ({
  useServerStore: { getState: () => ({ info: { initialized: false, livekitUrl: 'ws://lk.example.com' } }) },
}))

vi.mock('@stores/channel/channelStore', () => ({
  useChannelStore: { getState: () => ({ currentChannelId: 'ch1' }) },
}))

vi.mock('@shared/api-core', () => ({
  getApiBase: () => 'http://localhost:8080',
  getVoiceToken: h.getVoiceToken,
  joinVoiceChannel: vi.fn(async () => ({})),
  leaveVoiceChannel: vi.fn(async () => ({})),
  getVoiceParticipants: vi.fn(async () => ({ data: [] })),
  getScreenshareStatus: vi.fn(async () => ({ data: { active: false } })),
  getSoundSettings: vi.fn(async () => ({ data: { enabled: false } })),
  fetchSoundFile: vi.fn(async () => new Blob()),
  startScreenshare: vi.fn(async () => ({})),
  stopScreenshare: vi.fn(async () => ({})),
}))

import { graphDeviceErrorText, reportVoiceGraphStateBestEffort, resetVoiceDeviceManagerForTest, useVoiceStore } from '@stores/voice/voiceStore'

function fakeRoom() {
  return {
    switchActiveDevice: vi.fn(async () => true),
    localParticipant: { setMicrophoneEnabled: vi.fn(async () => {}), publishTrack: vi.fn(), setCameraEnabled: vi.fn(), setScreenShareEnabled: vi.fn() },
    on: vi.fn(),
    disconnect: vi.fn(async () => {}),
    remoteParticipants: new Map(),
  }
}

function installNativeVoice(engineState: Record<string, unknown>, startImpl?: () => Promise<unknown>) {
  const nv = {
    getStatus: vi.fn(async () => ({ ok: true })),
    getEngineState: vi.fn(async () => ({ ok: true, state: engineState })),
    start: vi.fn(startImpl ?? (async () => ({ ok: true }))),
    stop: vi.fn(async () => ({ ok: true })),
    abortSession: vi.fn(async () => ({ ok: true })),
    setSwitchMode: vi.fn(async () => ({ ok: true })),
    applySwitchPlan: vi.fn(async () => ({ ok: true })),
    setPaused: vi.fn(async () => ({ ok: true })),
    setGain: vi.fn(async () => ({ ok: true })),
    onStats: vi.fn(() => () => {}),
    onState: vi.fn(() => () => {}),
  }
  ;(window as any).electronAPI = { ...(window as any).electronAPI, nativeVoice: nv }
  return nv
}

function installVoiceGraphBridge() {
  const report = vi.fn(async () => ({ ok: true }))
  const getState = vi.fn(async () => ({ schemaVersion: 1 }))
  const onState = vi.fn(() => () => {})
  const onPower = vi.fn((cb: (evt: { type: string }) => void) => {
    h.powerHandler = cb
    return h.powerOff
  })
  ;(window as any).electronAPI = { ...(window as any).electronAPI, voiceGraph: { report, getState, onState, onPower } }
  return { report, getState, onState, onPower }
}

async function flush(times = 3) {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0))
}

describe('voiceStore / M7-3 设备管理', () => {
  beforeEach(() => {
    resetVoiceDeviceManagerForTest()
    h.addToast.mockClear()
    h.getVoiceGraphMode.mockReturnValue('off')
    h.isVoiceGraphEnabled.mockReturnValue(false)
    h.roomInstances.length = 0
    h.powerHandler = null
    h.getVoiceToken.mockResolvedValue({
      code: 'OK',
      data: { token: 'tok', livekitUrl: 'ws://lk.example.com', room: 'rrt-room-ch-1', expiresIn: 480 },
    })
    const store = useVoiceStore.getState()
    if (store.isInVoiceRoom) store.leaveVoice()
    useVoiceStore.setState({
      room: null,
      isInVoiceRoom: false,
      voiceChannelId: 'ch1',
      inputDeviceId: undefined,
      outputDeviceId: undefined,
      muted: false,
      micVolume: 1,
      nativeVoiceActive: false,
      audioDeviceRevision: 0,
    })
    ;(window as any).electronAPI = {}
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('graphDeviceErrorText 四码映射为中文提示', () => {
    expect(graphDeviceErrorText('SET_SINK_UNSUPPORTED')).toContain('不支持')
    expect(graphDeviceErrorText('CONTEXT_REBUILD_FAILED')).toContain('重建')
    expect(graphDeviceErrorText('DEVICE_BUSY')).toContain('占用')
    expect(graphDeviceErrorText('OUTPUT_DEVICE_NOT_FOUND')).toContain('找不到')
    expect(graphDeviceErrorText(undefined)).toBeTruthy()
  })

  it('图关闭时输出切换走 SDK（switchActiveDevice）', async () => {
    const room = fakeRoom()
    useVoiceStore.setState({ room: room as any, outputDeviceId: 'dev0' })
    useVoiceStore.getState().setOutputDevice('dev1')
    await flush()
    expect(room.switchActiveDevice).toHaveBeenCalledWith('audiooutput', 'dev1')
    expect(useVoiceStore.getState().outputDeviceId).toBe('dev1')
  })

  it('图开启且切换成功时由图接管，不再调用 SDK', async () => {
    h.getVoiceGraphMode.mockReturnValue('on')
    h.graph.setOutputDevice.mockResolvedValue({ ok: true, deviceId: 'dev1', usedRebuild: false } as any)
    const room = fakeRoom()
    useVoiceStore.setState({ room: room as any, outputDeviceId: 'dev0' })
    useVoiceStore.getState().setOutputDevice('dev1')
    await flush()
    expect(h.graph.setOutputDevice).toHaveBeenCalledWith('dev1')
    expect(room.switchActiveDevice).not.toHaveBeenCalled()
    expect(useVoiceStore.getState().outputDeviceId).toBe('dev1')
  })

  it('图切换失败：回滚设备并 toast，且把期望值写回原设备', async () => {
    h.getVoiceGraphMode.mockReturnValue('on')
    h.graph.setOutputDevice.mockResolvedValueOnce({ ok: false, deviceId: 'dev1', usedRebuild: false, code: 'DEVICE_BUSY' } as any)
    const room = fakeRoom()
    useVoiceStore.setState({ room: room as any, outputDeviceId: 'dev0' })
    useVoiceStore.getState().setOutputDevice('dev1')
    await flush()
    expect(useVoiceStore.getState().outputDeviceId).toBe('dev0')
    expect(h.graph.setOutputDevice).toHaveBeenLastCalledWith('dev0')
    expect(h.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: '输出设备切换失败' }))
  })

  it('非 NAE owner 时输入切换走 SDK', async () => {
    installNativeVoice({ running: false })
    const room = fakeRoom()
    useVoiceStore.setState({ room: room as any, inputDeviceId: 'mic0' })
    useVoiceStore.getState().setInputDevice('mic1')
    await flush()
    expect(room.switchActiveDevice).toHaveBeenCalledWith('audioinput', 'mic1')
    expect(useVoiceStore.getState().inputDeviceId).toBe('mic1')
  })

  /** 2.2.0 W3：浏览器 deviceId → cpal 设备名（label）映射桩 */
  function installDeviceLabels() {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: vi.fn(async () => [
          { kind: 'audioinput', deviceId: 'mic1', label: '麦克风 A' },
          { kind: 'audioinput', deviceId: 'mic0', label: '麦克风 B' },
          { kind: 'audiooutput', deviceId: 'spk1', label: '扬声器 A' },
        ]),
      },
    })
  }

  it('NAE owner 时 stop→start 新设备并更新原生状态（传 cpal 设备名）', async () => {
    installDeviceLabels()
    const nv = installNativeVoice({ running: true, activeEngine: 'nae' }, async () => ({ ok: true }))
    useVoiceStore.setState({ room: fakeRoom() as any, inputDeviceId: 'mic0' })
    useVoiceStore.getState().setInputDevice('mic1')
    await flush(6)
    expect(nv.stop).toHaveBeenCalled()
    expect(nv.start).toHaveBeenCalledWith(expect.objectContaining({ deviceName: '麦克风 A' }))
    const st = useVoiceStore.getState()
    expect(st.inputDeviceId).toBe('mic1')
    expect(st.nativeVoiceActive).toBe(true)
    expect(st.nativeVoiceStatus).toBe('active')
  })

  it('NAE 切换失败回落旧设备，旧设备也失败才停麦只收听（2.2.0 W2 不回退 renderer 麦）', async () => {
    installDeviceLabels()
    const nv = installNativeVoice({ running: true, activeEngine: 'nae' }, async () => ({ ok: false }))
    const room = fakeRoom()
    useVoiceStore.setState({ room: room as any, inputDeviceId: 'mic0', muted: false })
    useVoiceStore.getState().setInputDevice('mic1')
    await flush(8)
    // 两次 start：新设备 + 旧设备（均为 cpal 设备名）
    expect(nv.start.mock.calls.map((c: any[]) => c[0]?.deviceName)).toEqual(['麦克风 A', '麦克风 B'])
    const st = useVoiceStore.getState()
    expect(st.nativeVoiceActive).toBe(false)
    expect(st.nativeVoiceStatus).toBe('failed')
    expect(st.nativeVoiceReason).toBe('nae-device-failed')
    expect(room.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalledWith(true)
    expect(h.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: '麦克风切换失败' }))
  })

  it('reportVoiceGraphStateBestEffort 限频 ≤1 次/秒', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-05T12:00:00Z'))
    const bridge = installVoiceGraphBridge()
    h.getVoiceGraphMode.mockReturnValue('on')
    resetVoiceDeviceManagerForTest()
    reportVoiceGraphStateBestEffort()
    reportVoiceGraphStateBestEffort()
    await Promise.resolve()
    expect(bridge.report).toHaveBeenCalledTimes(1)
    vi.setSystemTime(new Date('2026-11-05T12:00:02Z'))
    reportVoiceGraphStateBestEffort()
    await Promise.resolve()
    expect(bridge.report).toHaveBeenCalledTimes(2)
  })

  it('devicechange 500ms debounce 只 bump revision；power 事件驱动图 suspend/resume', async () => {
    vi.useFakeTimers()
    const bridge = installVoiceGraphBridge()
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        addEventListener: h.addEventListener,
        removeEventListener: h.removeEventListener,
        enumerateDevices: h.enumerateDevices,
      },
    })
    const off = useVoiceStore.getState().initVoiceDeviceManager()
    expect(h.addEventListener).toHaveBeenCalledWith('devicechange', expect.any(Function))
    expect(bridge.onPower).toHaveBeenCalled()
    const handler = h.addEventListener.mock.calls[0][1]
    handler()
    handler()
    vi.advanceTimersByTime(499)
    await Promise.resolve()
    expect(useVoiceStore.getState().audioDeviceRevision).toBe(0)
    vi.advanceTimersByTime(1)
    await vi.runOnlyPendingTimersAsync()
    expect(useVoiceStore.getState().audioDeviceRevision).toBe(1)
    // 幂等：再次调用返回同一退订函数，不重复注册
    const off2 = useVoiceStore.getState().initVoiceDeviceManager()
    expect(off2).toBe(off)
    expect(h.addEventListener).toHaveBeenCalledTimes(1)
    // power → suspend/resume
    h.powerHandler?.({ type: 'suspend' })
    expect(h.graph.suspend).toHaveBeenCalled()
    h.powerHandler?.({ type: 'resume' })
    expect(h.graph.resume).toHaveBeenCalled()
    off()
    expect(h.removeEventListener).toHaveBeenCalledWith('devicechange', handler)
    expect(h.powerOff).toHaveBeenCalled()
  })
})
