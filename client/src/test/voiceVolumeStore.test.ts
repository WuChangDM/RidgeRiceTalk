import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// M7-2（task-56）：音量持久化 v2（迁移/防抖/失败不阻塞）、off 等价、on 镜像、master 静音合并、speaking。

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
  return {
    graphApi,
    graphMode: { value: 'off' as 'off' | 'shadow' | 'on' },
    addToast: vi.fn(),
    getVoiceToken: vi.fn(),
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

// 2.2.0 删旧线：@lib/nativeAudioProcessor 模块已删除，无需 mock。

vi.mock('@stores/ui/uiStore', () => ({
  useUIStore: { getState: () => ({ addToast: h.addToast, removeToast: vi.fn() }) },
}))

vi.mock('@stores/auth/authStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'u1', displayName: '测试用户', username: 'tester' } }) },
}))

vi.mock('@stores/server/serverStore', () => ({
  useServerStore: { getState: () => ({ info: { initialized: false, livekitUrl: 'ws://lk.example.com' } }) },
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

function readV2() {
  return JSON.parse(localStorage.getItem('rrt_voice_volumes_v2') || 'null')
}

describe('voiceStore / M7-2 音量与持久化', () => {
  beforeEach(() => {
    localStorage.clear()
    h.graphMode.value = 'off'
    vi.clearAllMocks()
    ;(window as any).electronAPI = {}
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('v1→v2 迁移：读取 rrt_user_volumes、写 v2 后删除旧键', async () => {
    localStorage.setItem('rrt_user_volumes', JSON.stringify({ u9: 80, bad: 'x' }))
    const useVoiceStore = await loadStore()

    expect(useVoiceStore.getState().userVolumes).toEqual({ u9: 80 })
    const v2 = readV2()
    expect(v2.version).toBe(2)
    expect(v2.users).toEqual({ u9: 80 })
    expect(v2.master).toBe(100)
    expect(v2.mic).toBe(100)
    expect(v2.music).toBe(100)
    expect(v2.tts).toBe(100)
    expect(v2.screenshare).toBe(100)
    expect(v2.sfx).toBe(100)
    expect(localStorage.getItem('rrt_user_volumes')).toBeNull()
  })

  it('v2 存在时直接恢复（不再读旧键，也不覆盖用户自定义值）', async () => {
    localStorage.setItem('rrt_voice_volumes_v2', JSON.stringify({ version: 2, master: 55, mic: 70, music: 40, tts: 30, screenshare: 20, sfx: 10, users: { u2: 65 } }))
    localStorage.setItem('rrt_user_volumes', JSON.stringify({ u2: 99 }))
    const useVoiceStore = await loadStore()

    const st = useVoiceStore.getState()
    expect(st.spkVolume).toBe(55)
    expect(st.micVolume).toBe(70)
    expect(st.musicVolume).toBe(40)
    expect(st.ttsVolume).toBe(30)
    expect(st.ssVolume).toBe(20)
    expect(st.sfxVolume).toBe(10)
    expect(st.userVolumes).toEqual({ u2: 65 })
  })

  it('off 等价：音量/静音动作不调用图', async () => {
    const useVoiceStore = await loadStore()
    const st = useVoiceStore.getState()
    st.setSpkVolume(30)
    st.setMicVolume(80)
    st.setMusicVolume(40)
    st.setTtsVolume(20)
    st.setUserVolume('u9', 50)
    st.toggleSpeaker()
    st.toggleDeafen()
    st.setSolo('u9')

    expect(h.graphApi.setMasterVolumePercent).not.toHaveBeenCalled()
    expect(h.graphApi.setMasterMuted).not.toHaveBeenCalled()
    expect(h.graphApi.setBusVolumePercent).not.toHaveBeenCalled()
    expect(h.graphApi.setParticipantVolumePercent).not.toHaveBeenCalled()
    expect(h.graphApi.setSolo).not.toHaveBeenCalled()
  })

  it('on 模式：音量动作镜像到对应图入口（master/bus/participant/solo）', async () => {
    h.graphMode.value = 'on'
    const useVoiceStore = await loadStore()
    const st = useVoiceStore.getState()

    st.setSpkVolume(50)
    expect(h.graphApi.setMasterVolumePercent).toHaveBeenCalledWith(50)

    st.setMusicVolume(40)
    st.setTtsVolume(20)
    expect(h.graphApi.setBusVolumePercent).toHaveBeenCalledWith('music', 40)
    expect(h.graphApi.setBusVolumePercent).toHaveBeenCalledWith('tts', 20)

    st.setUserVolume('u9', 50)
    st.setSolo('u9')
    expect(h.graphApi.setParticipantVolumePercent).toHaveBeenCalledWith('u9', 50)
    expect(h.graphApi.setSolo).toHaveBeenCalledWith('u9')
  })

  it('deafen 与全局静音合并为单一 master 静音源', async () => {
    h.graphMode.value = 'on'
    const useVoiceStore = await loadStore()

    useVoiceStore.getState().toggleDeafen()
    expect(useVoiceStore.getState().deafened).toBe(true)
    expect(h.graphApi.setMasterMuted).toHaveBeenLastCalledWith(true)

    // deafen 状态下取消 speakerMuted 仍必须保持 master 静音
    h.graphApi.setMasterMuted.mockClear()
    useVoiceStore.getState().toggleSpeaker()
    expect(h.graphApi.setMasterMuted).toHaveBeenLastCalledWith(true)
  })

  it('ActiveSpeakersChanged：更新 participants[].speaking 并驱动 music duck', async () => {
    h.graphMode.value = 'on'
    const useVoiceStore = await loadStore()
    useVoiceStore.setState({
      voiceChannelId: 'ch1',
      participants: { ch1: [{ userId: 'u2', username: 'B', speaking: false } as any] },
    })

    useVoiceStore.getState().handleActiveSpeakersChanged([{ identity: 'u2' }])
    expect(useVoiceStore.getState().participants.ch1[0].speaking).toBe(true)
    expect(h.graphApi.setSpeakingActivity).toHaveBeenLastCalledWith(true)

    useVoiceStore.getState().handleActiveSpeakersChanged([])
    expect(useVoiceStore.getState().participants.ch1[0].speaking).toBe(false)
    expect(h.graphApi.setSpeakingActivity).toHaveBeenLastCalledWith(false)
  })

  it('v2 持久化 300ms 防抖；写失败仅 warn 不阻塞', async () => {
    vi.useFakeTimers()
    const useVoiceStore = await loadStore()
    useVoiceStore.getState().setUserVolume('u9', 33)
    expect(readV2()).toBe(null)
    await vi.advanceTimersByTimeAsync(310)
    expect(readV2().users).toEqual({ u9: 33 })

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const orig = localStorage.setItem.bind(localStorage)
    vi.spyOn(localStorage, 'setItem').mockImplementation((k: string, v: string) => {
      if (k === 'rrt_voice_volumes_v2') throw new Error('quota exceeded')
      orig(k, v)
    })
    expect(() => {
      useVoiceStore.getState().setMusicVolume(12)
      vi.advanceTimersByTime(310)
    }).not.toThrow()
    expect(warn).toHaveBeenCalled()
  })
})

// 2.2.0 W3：nativeAudioV2（自研引擎总开关）默认值与迁移规则。
// 与音量无关，但复用本文件的 store 重载设施（resetModules + localStorage 预置）。
describe('voiceStore / 2.2.0 W3 nativeAudioV2 默认值', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    ;(window as any).electronAPI = {}
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('设置项下线后恒开：历史 off/shadow/非法值都归一为 on', async () => {
    let useVoiceStore = await loadStore()
    expect(useVoiceStore.getState().nativeAudioV2).toBe('on')

    localStorage.setItem('rrt_settings_voice', JSON.stringify({ nativeAudioV2: 'off' }))
    useVoiceStore = await loadStore()
    expect(useVoiceStore.getState().nativeAudioV2).toBe('on')

    localStorage.setItem('rrt_settings_voice', JSON.stringify({ nativeAudioV2: 'shadow' }))
    useVoiceStore = await loadStore()
    expect(useVoiceStore.getState().nativeAudioV2).toBe('on')

    localStorage.setItem('rrt_settings_voice', JSON.stringify({ nativeAudioV2: 'bogus' }))
    useVoiceStore = await loadStore()
    expect(useVoiceStore.getState().nativeAudioV2).toBe('on')
  })
})
