import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// C 档音质档 + U11 PTT 在 voiceStore 的接线单测。
//
// 覆盖：
// 1. joinVoice 把「频道 voiceQuality 覆盖 > 全局档位 > 默认」解析出的码率
//    传给 livekit Room 的 publishDefaults.audioPreset.maxBitrate（mock Room 记录构造参数）
// 2. setAudioQuality 即时持久化 rrt_settings_voice.audioQuality
// 3. setPttHotkey 持久化 + 下发主进程 electronAPI.setPttHotkey
// 4. setPttPressed 语义：仅 PTT 模式且在语音房间内生效；down=开麦 up=闭麦；重复事件去重
//
// mock 策略：livekit-client 换假 Room、api-core/侧 store 全 mock，
// 另外补 channelStore mock（音质档读取频道档位）与 electronAPI（PTT 下发桥）。

const h = vi.hoisted(() => {
  type AnyRoom = {
    options: Record<string, unknown>
    on: ReturnType<typeof vi.fn>
    connect: ReturnType<typeof vi.fn>
    disconnect: ReturnType<typeof vi.fn>
    startAudio: ReturnType<typeof vi.fn>
    localParticipant: Record<string, unknown>
    remoteParticipants: Map<string, unknown>
  }

  const roomInstances: AnyRoom[] = []

  function makeRoom(options: Record<string, unknown>): AnyRoom {
    const room: AnyRoom = {
      options,
      on: vi.fn(() => room),
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      startAudio: vi.fn(async () => {}),
      localParticipant: {
        publishTrack: vi.fn(async () => {}),
        setMicrophoneEnabled: vi.fn(async () => {}),
      },
      remoteParticipants: new Map<string, unknown>(),
    }
    roomInstances.push(room)
    return room
  }

  const addToast = vi.fn()
  const getVoiceToken = vi.fn()
  const setPttHotkeyBridge = vi.fn()

  return {
    roomInstances,
    makeRoom,
    addToast,
    getVoiceToken,
    setPttHotkeyBridge,
  }
})

vi.mock('livekit-client', () => ({
  Room: class MockRoom {
    options: Record<string, unknown>
    on: ReturnType<typeof vi.fn>
    connect: ReturnType<typeof vi.fn>
    disconnect: ReturnType<typeof vi.fn>
    startAudio: ReturnType<typeof vi.fn>
    localParticipant: Record<string, unknown>
    remoteParticipants: Map<string, unknown>

    constructor(options: Record<string, unknown>) {
      const room = h.makeRoom(options)
      this.options = room.options
      this.on = room.on
      this.connect = room.connect
      this.disconnect = room.disconnect
      this.startAudio = room.startAudio
      this.localParticipant = room.localParticipant
      this.remoteParticipants = room.remoteParticipants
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
  },
  Track: { Source: { Microphone: 'microphone', ScreenShare: 'screen_share' } },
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
  useServerStore: { getState: () => ({ info: { initialized: false } }) },
}))
// 音质档从频道列表读 voiceQuality（服务端权威）；测试经 setChannels 注入
const channelState = { channels: [] as Array<Record<string, unknown>> }
vi.mock('@stores/channel/channelStore', () => ({
  useChannelStore: { getState: () => channelState },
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

import { useVoiceStore } from '@stores/voice/voiceStore'

function latestRoom() {
  const room = h.roomInstances[h.roomInstances.length - 1]
  if (!room) throw new Error('没有创建 Room 实例')
  return room
}

async function join(channelId = 'ch-1') {
  await useVoiceStore.getState().joinVoice(channelId)
  return latestRoom()
}

function micBitrate(room: { options: Record<string, unknown> }): number {
  const pub = room.options.publishDefaults as { audioPreset?: { maxBitrate?: number } } | undefined
  return pub?.audioPreset?.maxBitrate ?? -1
}

describe('voiceStore / 音质档接线', () => {
  beforeEach(() => {
    localStorage.clear()
    h.roomInstances.length = 0
    h.addToast.mockClear()
    h.setPttHotkeyBridge.mockClear()
    h.getVoiceToken.mockReset()
    h.getVoiceToken.mockResolvedValue({
      code: 'OK',
      data: { token: 'tok', livekitUrl: 'ws://lk.example.com', room: 'rrt-room-ch-1', expiresIn: 480 },
    })
    channelState.channels = []
    vi.stubGlobal('fetch', vi.fn(async () => ({})))
  })

  afterEach(() => {
    useVoiceStore.getState().leaveVoice()
    vi.unstubAllGlobals()
    // 还原可能被用例改掉的状态
    useVoiceStore.setState({ audioQuality: 'auto', pttHotkey: '', inputMode: 'vad', muted: false })
  })

  it('全局 auto + 无频道档位 → 默认 64k', async () => {
    const room = await join()
    expect(micBitrate(room)).toBe(64_000)
  })

  it('频道档位覆盖全局档位（ultra 全局 vs standard 频道 → 64k）', async () => {
    useVoiceStore.setState({ audioQuality: 'ultra' })
    channelState.channels = [{ id: 'ch-1', voiceQuality: 'standard' }]
    const room = await join()
    expect(micBitrate(room)).toBe(64_000)
  })

  it('频道档位 fluent → 32k（覆盖全局 high）', async () => {
    useVoiceStore.setState({ audioQuality: 'high' })
    channelState.channels = [{ id: 'ch-1', voiceQuality: 'fluent' }]
    const room = await join()
    expect(micBitrate(room)).toBe(32_000)
  })

  it('全局 ultra + 频道非法档位值 → 128k', async () => {
    useVoiceStore.setState({ audioQuality: 'ultra' })
    channelState.channels = [{ id: 'ch-1', voiceQuality: '??? ' }]
    const room = await join()
    expect(micBitrate(room)).toBe(128_000)
  })

  it('setAudioQuality 即时持久化 rrt_settings_voice.audioQuality', () => {
    useVoiceStore.getState().setAudioQuality('high')
    expect(useVoiceStore.getState().audioQuality).toBe('high')
    expect(JSON.parse(localStorage.getItem('rrt_settings_voice') || '{}').audioQuality).toBe('high')
  })
})

describe('voiceStore / PTT 键位接线', () => {
  beforeEach(() => {
    localStorage.clear()
    h.roomInstances.length = 0
    h.setPttHotkeyBridge.mockClear()
    h.getVoiceToken.mockReset()
    h.getVoiceToken.mockResolvedValue({
      code: 'OK',
      data: { token: 'tok', livekitUrl: 'ws://lk.example.com', room: 'rrt-room-ch-1', expiresIn: 480 },
    })
    channelState.channels = []
    vi.stubGlobal('fetch', vi.fn(async () => ({})))
    ;(window as any).electronAPI = { setPttHotkey: h.setPttHotkeyBridge }
  })

  afterEach(() => {
    useVoiceStore.getState().leaveVoice()
    vi.unstubAllGlobals()
    ;(window as any).electronAPI = undefined
    useVoiceStore.setState({ audioQuality: 'auto', pttHotkey: '', inputMode: 'vad', muted: false })
  })

  it('setPttHotkey 持久化并即时下发主进程；空串下发 null（清除）', () => {
    useVoiceStore.getState().setPttHotkey('Ctrl+Alt+KeyV')
    expect(useVoiceStore.getState().pttHotkey).toBe('Ctrl+Alt+KeyV')
    expect(JSON.parse(localStorage.getItem('rrt_settings_voice') || '{}').pttHotkey).toBe('Ctrl+Alt+KeyV')
    expect(h.setPttHotkeyBridge).toHaveBeenLastCalledWith('Ctrl+Alt+KeyV')

    useVoiceStore.getState().setPttHotkey('')
    expect(h.setPttHotkeyBridge).toHaveBeenLastCalledWith(null)
  })

  it('setPttPressed：PTT 模式 + 房间内，down 开麦意图 up 闭麦意图（2.2.0 W2：无渲染层麦可切）', async () => {
    useVoiceStore.setState({ inputMode: 'ptt', muted: true })
    const room = await join()
    const setMic = room.localParticipant.setMicrophoneEnabled as ReturnType<typeof vi.fn>
    setMic.mockClear()

    useVoiceStore.getState().setPttPressed(true)
    expect(useVoiceStore.getState().muted).toBe(false)
    // 2.2.0 W2：渲染层 WebRTC 麦克风路径已删——PTT 只改静音意图，不发布主连接麦
    expect(setMic).not.toHaveBeenCalled()

    useVoiceStore.getState().setPttPressed(false)
    expect(useVoiceStore.getState().muted).toBe(true)
    expect(setMic).not.toHaveBeenCalled()
  })

  it('setPttPressed：重复 down / 无对应 up 去重，不重复切换', async () => {
    useVoiceStore.setState({ inputMode: 'ptt', muted: true })
    const room = await join()
    const setMic = room.localParticipant.setMicrophoneEnabled as ReturnType<typeof vi.fn>
    setMic.mockClear()

    useVoiceStore.getState().setPttPressed(true)
    useVoiceStore.getState().setPttPressed(true) // 长按重复，忽略
    expect(useVoiceStore.getState().muted).toBe(false)

    useVoiceStore.getState().setPttPressed(false)
    useVoiceStore.getState().setPttPressed(false) // 已闭麦，忽略
    expect(useVoiceStore.getState().muted).toBe(true)
    expect(setMic).not.toHaveBeenCalled()
  })

  it('setPttPressed：VAD 模式或不在房间时不生效', async () => {
    useVoiceStore.setState({ inputMode: 'vad', muted: true })
    const room = await join()
    const setMic = room.localParticipant.setMicrophoneEnabled as ReturnType<typeof vi.fn>
    setMic.mockClear()

    useVoiceStore.getState().setPttPressed(true)
    expect(useVoiceStore.getState().muted).toBe(true)
    expect(setMic).not.toHaveBeenCalled()

    // 房间外：PTT 模式也不触发
    useVoiceStore.setState({ inputMode: 'ptt' })
    await useVoiceStore.getState().leaveVoice()
    useVoiceStore.getState().setPttPressed(true)
    expect(useVoiceStore.getState().isInVoiceRoom).toBe(false)
  })
})
