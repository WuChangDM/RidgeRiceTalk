import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// T-P41-04：nativeVideoV2 三态开关持久化往返 + main 同步单测。
//
// 卡面验收③：设置持久化往返——写入 shadow → 重载读回 shadow；非法值 'x' 迁移 off。
// 复用 voiceVolumeStore.test.ts 的 store 重载设施（resetModules + localStorage 预置），
// mock 策略与其一致（livekit/api-core/侧 store 全 mock；graph off 等价路径）。

const h = vi.hoisted(() => {
  const graphApi = {
    ensureGraph: vi.fn(async () => true),
    applyMode: vi.fn(),
    attachTrack: vi.fn(),
    detachTrack: vi.fn(),
    removeParticipant: vi.fn(),
    clearTracks: vi.fn(),
    setBusGain: vi.fn(),
    setParticipantGain: vi.fn(),
    setMasterGain: vi.fn(),
    setMasterMuted: vi.fn(),
    setMasterVolumePercent: vi.fn(),
    setBusVolumePercent: vi.fn(),
    setParticipantVolumePercent: vi.fn(),
    setSolo: vi.fn(),
    setSpeakingActivity: vi.fn(),
    setTtsActive: vi.fn(),
    getParticipantLevelRms: vi.fn(() => 0),
    playTransientSfx: vi.fn(() => false),
    getMasterPeak: vi.fn(() => 0),
    getState: vi.fn(() => ({})),
    disposeGraph: vi.fn(),
    setLegacyElementRestorer: vi.fn(),
    __resetForTests: vi.fn(),
  }
  // electronAPI.nativeVideo 同步桥（T-P41-04 新增；store 加载与 setNativeVideoV2 都会调）
  const videoSwitchBridge = { setSwitchMode: vi.fn(async (mode: string) => ({ ok: true, mode })) }
  return {
    graphApi,
    graphMode: { value: 'off' as 'off' | 'shadow' | 'on' },
    addToast: vi.fn(),
    getVoiceToken: vi.fn(),
    videoSwitchBridge,
  }
})

vi.mock('@lib/voiceAudioGraph', () => ({
  VOICE_GRAPH_MODE_KEY: 'rrt_voice_graph',
  VOICE_GRAPH_RAMP_MS: 50,
  VOICE_SPEAKING_RMS_THRESHOLD: 0.0056,
  getVoiceGraphMode: () => h.graphMode.value,
  isVoiceGraphEnabled: () => h.graphMode.value === 'on',
  setVoiceGraphMode: vi.fn(),
  voiceAudioGraph: h.graphApi,
}))

vi.mock('livekit-client', () => ({
  Room: class MockRoom {
    on = vi.fn(() => this)
    connect = vi.fn(async () => {})
    disconnect = vi.fn(async () => {})
    startAudio = vi.fn(async () => {})
    localParticipant = {
      publishTrack: vi.fn(async () => {}),
      setMicrophoneEnabled: vi.fn(async () => {}),
      setCameraEnabled: vi.fn(async () => {}),
    }
    remoteParticipants = new Map<string, unknown>()
    constructor(public options: Record<string, unknown>) {}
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
  },
  Track: { Kind: { Audio: 'audio', Video: 'video' }, Source: { Microphone: 'microphone', ScreenShare: 'screen_share', ScreenShareAudio: 'screen_share_audio' } },
  DisconnectReason: { CLIENT_INITIATED: 'CLIENT_INITIATED', UNKNOWN_REASON: 'UNKNOWN_REASON' },
  ExternalE2EEKeyProvider: class MockKeyProvider {},
}))

vi.mock('@stores/ui/uiStore', () => ({
  useUIStore: { getState: () => ({ addToast: h.addToast, removeToast: vi.fn() }) },
}))

vi.mock('@stores/auth/authStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'u1', displayName: '测试用户', username: 'tester' } }) },
}))

vi.mock('@stores/server/serverStore', () => ({
  useServerStore: { getState: () => ({ info: { initialized: false, livekitUrl: 'ws://lk.example.com' } }) },
}))

vi.mock('@stores/channel/channelStore', () => ({
  useChannelStore: { getState: () => ({ channels: [] }) },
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

type Store = typeof import('@stores/voice/voiceStore')['useVoiceStore']

async function loadStore(): Promise<Store> {
  vi.resetModules()
  const mod = await import('@stores/voice/voiceStore')
  return mod.useVoiceStore
}

function readSettings() {
  return JSON.parse(localStorage.getItem('rrt_settings_voice') || '{}')
}

describe('voiceStore / T-P41-04 nativeVideoV2 三态持久化', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    h.graphMode.value = 'off'
    ;(window as any).electronAPI = { nativeVideo: h.videoSwitchBridge }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('卡面验收③：写 shadow → 持久化 → 重载读回 shadow（往返一致）', async () => {
    let useVoiceStore = await loadStore()
    expect(useVoiceStore.getState().nativeVideoV2).toBe('off') // 默认 off

    useVoiceStore.getState().setNativeVideoV2('shadow')
    expect(useVoiceStore.getState().nativeVideoV2).toBe('shadow')
    expect(readSettings().nativeVideoV2).toBe('shadow') // 即时持久化

    useVoiceStore = await loadStore() // 模拟应用重启后重载
    expect(useVoiceStore.getState().nativeVideoV2).toBe('shadow') // 读回 shadow
  })

  it('卡面验收③：非法值 x 迁移 off（持久化层 + setNativeVideoV2 双入口）', async () => {
    localStorage.setItem('rrt_settings_voice', JSON.stringify({ nativeVideoV2: 'x' }))
    let useVoiceStore = await loadStore()
    expect(useVoiceStore.getState().nativeVideoV2).toBe('off')

    useVoiceStore = await loadStore() // 二次重载稳定
    expect(useVoiceStore.getState().nativeVideoV2).toBe('off')

    // setNativeVideoV2 入口同样迁移（非法→off，不落脏值）
    useVoiceStore.getState().setNativeVideoV2('x' as 'off' | 'shadow' | 'on')
    expect(useVoiceStore.getState().nativeVideoV2).toBe('off')
    expect(readSettings().nativeVideoV2).toBe('off')
  })

  it('on 合法值往返；缺失/旧音频语义值不串扰（视频三态独立迁移）', async () => {
    localStorage.setItem('rrt_settings_voice', JSON.stringify({ nativeVideoV2: 'on' }))
    let useVoiceStore = await loadStore()
    expect(useVoiceStore.getState().nativeVideoV2).toBe('on')

    // 缺失字段（首次安装）→ off
    localStorage.setItem('rrt_settings_voice', JSON.stringify({ aec: true }))
    useVoiceStore = await loadStore()
    expect(useVoiceStore.getState().nativeVideoV2).toBe('off')

    // 旧音频的 'shadow' 迁移语义（音频→off）不适用于视频——视频 shadow 是合法态
    localStorage.setItem('rrt_settings_voice', JSON.stringify({ nativeVideoV2: 'shadow' }))
    useVoiceStore = await loadStore()
    expect(useVoiceStore.getState().nativeVideoV2).toBe('shadow')
    useVoiceStore = await loadStore()
    expect(useVoiceStore.getState().nativeVideoV2).toBe('shadow')
  })

  it('setNativeVideoV2 同步 main（electronAPI.nativeVideo.setSwitchMode）；store 加载时同步初始值', async () => {
    let useVoiceStore = await loadStore()
    // store 模块加载即同步持久化恢复出的值（默认 off）
    expect(h.videoSwitchBridge.setSwitchMode).toHaveBeenCalledWith('off')

    h.videoSwitchBridge.setSwitchMode.mockClear()
    useVoiceStore.getState().setNativeVideoV2('on')
    expect(h.videoSwitchBridge.setSwitchMode).toHaveBeenCalledWith('on')

    // 关掉桥（旧 preload）不再崩：静默跳过
    ;(window as any).electronAPI = {}
    useVoiceStore.getState().setNativeVideoV2('shadow')
    expect(useVoiceStore.getState().nativeVideoV2).toBe('shadow')
    expect(readSettings().nativeVideoV2).toBe('shadow')
  })

  it('订阅开关推导：nativeVideoV2≠off → joinVoice NAE start 携带 videoDownlink=true', async () => {
    const nativeVoiceStart = vi.fn(async () => ({ ok: true }))
    ;(window as any).electronAPI = {
      nativeVideo: h.videoSwitchBridge,
      nativeVoice: {
        getStatus: vi.fn(async () => ({ ok: true, capability: {}, state: {}, stats: null })),
        getEngineState: vi.fn(async () => ({ ok: true, state: { owner: 'nae', reason: '', switchMode: 'on', phase: 'idle' } })),
        start: nativeVoiceStart,
        stop: vi.fn(async () => ({ ok: true })),
        abortSession: vi.fn(async () => ({ ok: true })),
        setSwitchMode: vi.fn(async () => ({ ok: true })),
        applySwitchPlan: vi.fn(async () => ({ ok: true, plan: {}, state: {} })),
        onStats: vi.fn(() => () => {}),
        onState: vi.fn(() => () => {}),
      },
    }
    h.getVoiceToken.mockResolvedValue({
      code: 'OK',
      data: { token: 'tok', livekitUrl: 'ws://lk.example.com', room: 'rrt-room-ch-1', expiresIn: 480 },
    })

    let useVoiceStore = await loadStore()
    useVoiceStore.setState({ nativeVideoV2: 'shadow', nativeAudioV2: 'on' })
    await useVoiceStore.getState().joinVoice('ch-1')

    expect(nativeVoiceStart).toHaveBeenCalledTimes(1)
    const opts = (nativeVoiceStart as any).mock.calls[0][0]
    expect(opts.videoDownlink).toBe(true)

    // off → videoDownlink=false（现状行为不变）
    await useVoiceStore.getState().leaveVoice()
    nativeVoiceStart.mockClear()
    useVoiceStore.getState().setNativeVideoV2('off')
    await useVoiceStore.getState().joinVoice('ch-1')
    const optsOff = (nativeVoiceStart as any).mock.calls[0][0]
    expect(optsOff.videoDownlink).toBe(false)
  })
})
