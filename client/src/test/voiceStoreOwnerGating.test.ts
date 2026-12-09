import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// M5-1b（task-20）：joinVoice 的 owner gating 单测。
//
// D1/D3 过渡模型：owner=nae 时由 NAE 以 {uid}:voice-native 虚身份发布，renderer 不发布麦克风；
// 2.2.0 W2 删兜底后：owner=renderer（off/能力不足）时 renderer **也不发布麦克风**（只收听），
// 主连接只做显式撤麦（防残留双发），不得再自动起 legacy。
// 本文件只验证「传了什么给 bridge / SDK」，真实双发证明由 C1-on 矩阵（任务卡验收）承担。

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
      connect: vi.fn(() => h.connectImpl.value()),
      disconnect: vi.fn(async () => {}),
      startAudio: vi.fn(async () => {}),
      localParticipant: {
        publishTrack: vi.fn(async () => {}),
        setMicrophoneEnabled: vi.fn(async () => {}),
        setCameraEnabled: vi.fn(async () => {}),
      },
      remoteParticipants: new Map<string, unknown>(),
    }
    roomInstances.push(room)
    return room
  }

  const addToast = vi.fn()
  const getVoiceToken = vi.fn()
  // task-51：可变上下文，供「重连中登录失效 / 切服取消」与「rejoin 连接失败」测试切换
  const authUser: { value: { id: string; displayName: string; username: string } | null } = {
    value: { id: 'u1', displayName: '测试用户', username: 'tester' },
  }
  const apiBase = { value: 'http://localhost:8080' }
  const connectImpl: { value: () => Promise<void> } = { value: async () => {} }

  return { roomInstances, makeRoom, addToast, getVoiceToken, authUser, apiBase, connectImpl }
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
    ParticipantDisconnected: 'participantDisconnected',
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
  useAuthStore: { getState: () => ({ user: h.authUser.value }) },
}))

vi.mock('@stores/server/serverStore', () => ({
  useServerStore: { getState: () => ({ info: { initialized: false, livekitUrl: 'ws://lk.example.com' } }) },
}))

vi.mock('@shared/api-core', () => ({
  getApiBase: () => h.apiBase.value,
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
import { VOICE_GRAPH_MODE_KEY, voiceAudioGraph } from '@lib/voiceAudioGraph'

const READY_OPTIONS = { keyProvider: {}, worker: {} }

function latestRoom() {
  const room = h.roomInstances[h.roomInstances.length - 1]
  if (!room) throw new Error('没有创建 Room 实例')
  return room
}

function installNativeVoiceBridge(
  engineState: Record<string, unknown>,
  startImpl?: () => Promise<unknown>,
  applyImpl?: (mode: string) => Promise<unknown>,
) {
  const nv = {
    getStatus: vi.fn(async () => ({ ok: true, capability: {}, state: {}, stats: null })),
    getEngineState: vi.fn(async () => ({ ok: true, state: engineState })),
    start: vi.fn(startImpl ?? (async () => ({ ok: true }))),
    stop: vi.fn(async () => ({ ok: true })),
    abortSession: vi.fn(async () => ({ ok: true })),
    setSwitchMode: vi.fn(async () => ({ ok: true })),
    applySwitchPlan: vi.fn(applyImpl ?? (async () => ({ ok: true, plan: {}, state: engineState }))),
    setPaused: vi.fn(async () => ({ ok: true })),
    setGain: vi.fn(async () => ({ ok: true })),
    onStats: vi.fn(() => () => {}),
    onState: vi.fn(() => () => {}),
  }
  ;(window as any).electronAPI = { ...(window as any).electronAPI, nativeVoice: nv }
  return nv
}

describe('voiceStore / M5-1b owner gating', () => {
  beforeEach(() => {
    h.roomInstances.length = 0
    h.addToast.mockClear()
    h.getVoiceToken.mockReset()
    h.authUser.value = { id: 'u1', displayName: '测试用户', username: 'tester' }
    h.apiBase.value = 'http://localhost:8080'
    h.connectImpl.value = async () => {}

    h.getVoiceToken.mockResolvedValue({
      code: 'OK',
      data: { token: 'tok', livekitUrl: 'ws://lk.example.com', room: 'rrt-room-ch-1', expiresIn: 480 },
    })

    const store = useVoiceStore.getState()
    if (store.isInVoiceRoom) store.leaveVoice()
    useVoiceStore.setState({
      // M5-2 / 2.2.0 W2：二态开关为原生发布的总开关（off = 只收听，不发麦）；
      // 2.2.0 删旧线：nativeAudioEnabled（legacy 诊断开关）已移除。
      nativeAudioV2: 'on',
      micVolume: 1,
      muted: false,
      inputDeviceId: undefined,
    })
  })

  afterEach(async () => {
    useVoiceStore.getState().leaveVoice()
    delete (window as any).electronAPI
    vi.unstubAllGlobals()
  })

  it('owner=renderer（switchMode=off）：不调用 nativeVoice.start，renderer 也不发麦（只收听）', async () => {
    const nv = installNativeVoiceBridge({ owner: 'renderer', reason: 'switch-off', switchMode: 'off', phase: 'idle' })

    await useVoiceStore.getState().joinVoice('ch-1')
    expect(latestRoom()).toBeTruthy()

    expect(nv.getEngineState).toHaveBeenCalled()
    expect(nv.start).not.toHaveBeenCalled()
    // 2.2.0 W2：渲染层 WebRTC 麦克风路径已删——owner=renderer 时只撤麦、不发布
    expect(latestRoom().localParticipant.setMicrophoneEnabled).not.toHaveBeenCalledWith(true)
    expect(useVoiceStore.getState().nativeVoiceActive).toBe(false)
    expect(useVoiceStore.getState().nativeVoiceStatus).toBe('disabled')
  })

  it('owner=nae（switchMode=on）：NAE 以 {uid}:voice-native 发布，renderer 不发布麦克风', async () => {
    const nv = installNativeVoiceBridge({ owner: 'nae', reason: '', switchMode: 'on', phase: 'idle' })

    await useVoiceStore.getState().joinVoice('ch-1')

    expect(nv.start).toHaveBeenCalledTimes(1)
    const opts = (nv.start as any).mock.calls[0][0]
    expect(opts.identity).toBe('u1:voice-native')
    // 原生路径成功：主连接跳过 setMicrophoneEnabled(true)
    expect(latestRoom().localParticipant.setMicrophoneEnabled).not.toHaveBeenCalledWith(true)
    expect(useVoiceStore.getState().nativeVoiceActive).toBe(true)
    expect(useVoiceStore.getState().nativeVoiceStatus).toBe('active')
  })

  it('owner=nae 但 NAE 启动失败：置 failed + 停麦只收听（不回退 renderer 发麦）', async () => {
    const nv = installNativeVoiceBridge(
      { owner: 'nae', reason: '', switchMode: 'on', phase: 'idle' },
      async () => ({ ok: false, reason: 'NAE 采集设备不可用' }),
    )

    await useVoiceStore.getState().joinVoice('ch-1')

    expect(nv.start).toHaveBeenCalledTimes(1)
    // M5-2：失败清理用 abortSession（不派发 switch/stopped），不得调用会归约成 disabled 的 stop()
    expect(nv.stop).not.toHaveBeenCalled()
    expect(nv.abortSession).toHaveBeenCalled()
    // 2.2.0 W2：失败不再恢复 WebRTC 麦——只显式撤麦，且状态为 failed + 原因
    expect(latestRoom().localParticipant.setMicrophoneEnabled).not.toHaveBeenCalledWith(true)
    expect(useVoiceStore.getState().nativeVoiceStatus).toBe('failed')
    expect(useVoiceStore.getState().nativeVoiceReason).toBe('NAE 采集设备不可用')
  })


  it('active 状态推送：getEngineState=nae running 时撤 renderer 麦（幂等兜底）', async () => {
    installNativeVoiceBridge({ owner: 'nae', reason: '', switchMode: 'on', phase: 'active', running: true, activeEngine: 'nae' })
    await useVoiceStore.getState().joinVoice('ch-1')
    const room = latestRoom()
    const setMic = room.localParticipant.setMicrophoneEnabled as ReturnType<typeof vi.fn>
    setMic.mockClear()
    ;(window as any).electronAPI.nativeVoice.getEngineState.mockResolvedValue({
      ok: true,
      state: { owner: 'nae', phase: 'active', running: true, switchMode: 'on', activeEngine: 'nae', activeSource: 'process-loopback' },
    })
    useVoiceStore.getState().handleNativeVoiceState({ status: 'active' })
    await vi.waitFor(() => expect(setMic).toHaveBeenCalledWith(false))
  })

  it('legacy-native 诊断链路 active：绝不撤 renderer 麦', async () => {
    installNativeVoiceBridge({ owner: 'renderer', reason: 'legacy-diagnostic', switchMode: 'on', phase: 'active', running: true, activeEngine: 'legacy-native' })
    await useVoiceStore.getState().joinVoice('ch-1')
    const room = latestRoom()
    const setMic = room.localParticipant.setMicrophoneEnabled as ReturnType<typeof vi.fn>
    setMic.mockClear()
    ;(window as any).electronAPI.nativeVoice.getEngineState.mockResolvedValue({
      ok: true,
      state: { owner: 'renderer', phase: 'active', running: true, switchMode: 'on', activeEngine: 'legacy-native' },
    })
    useVoiceStore.getState().handleNativeVoiceState({ status: 'active' })
    await new Promise((r) => setTimeout(r, 50))
    expect(setMic).not.toHaveBeenCalledWith(false)
  })

  it('stats 1s 兜底：nativeVoiceActive 且 stats.running → 撤麦（幂等）', async () => {
    installNativeVoiceBridge({ owner: 'nae', reason: '', switchMode: 'on', phase: 'active', running: true, activeEngine: 'nae' })
    await useVoiceStore.getState().joinVoice('ch-1')
    const room = latestRoom()
    const setMic = room.localParticipant.setMicrophoneEnabled as ReturnType<typeof vi.fn>
    setMic.mockClear()
    useVoiceStore.setState({ nativeVoiceActive: true })
    ;(window as any).electronAPI.nativeVoice.getEngineState.mockResolvedValue({
      ok: true,
      state: { owner: 'nae', phase: 'active', running: true, switchMode: 'on', activeEngine: 'nae', activeSource: 'process-loopback' },
    })
    useVoiceStore.getState().handleNativeVoiceStats({ running: true, connected: true } as any)
    await vi.waitFor(() => expect(setMic).toHaveBeenCalledWith(false))
  })

  // ── 2.2.0 W3：Rust 独占播放的下行验证（renderFrames 看门狗）──────────────
  it('W3: 3s 内无 renderFrames → fail-open 提示切回本端播放，且只提示一次', async () => {
    installNativeVoiceBridge({ owner: 'nae', reason: '', switchMode: 'on', phase: 'active', running: true, activeEngine: 'nae' })
    await useVoiceStore.getState().joinVoice('ch-1')
    useVoiceStore.setState({ nativeVoiceActive: true, nativeVoiceStatus: 'active' })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 4000)
      useVoiceStore.getState().handleNativeVoiceStats({ running: true, connected: true, renderFrames: 0 } as any)
      expect(h.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: '原生下行未生效，已切回本端播放' }))
      h.addToast.mockClear()
      useVoiceStore.getState().handleNativeVoiceStats({ running: true, connected: true, renderFrames: 0 } as any)
      expect(h.addToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: '原生下行未生效，已切回本端播放' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('W3: renderFrames>0 视为 Rust 已出声，不触发 fail-open', async () => {
    installNativeVoiceBridge({ owner: 'nae', reason: '', switchMode: 'on', phase: 'active', running: true, activeEngine: 'nae' })
    await useVoiceStore.getState().joinVoice('ch-1')
    useVoiceStore.setState({ nativeVoiceActive: true, nativeVoiceStatus: 'active' })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 1000)
      useVoiceStore.getState().handleNativeVoiceStats({ running: true, connected: true, renderFrames: 7 } as any)
      vi.setSystemTime(Date.now() + 5000)
      useVoiceStore.getState().handleNativeVoiceStats({ running: true, connected: true, renderFrames: 0 } as any)
      expect(h.addToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: '原生下行未生效，已切回本端播放' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('W3: NAE active 时新挂载元素让位（muted/0）；运行期停用后恢复本端播放', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'off')
    installNativeVoiceBridge({ owner: 'nae', reason: '', switchMode: 'on', phase: 'active', running: true, activeEngine: 'nae' })
    await useVoiceStore.getState().joinVoice('ch-1')
    useVoiceStore.setState({ nativeVoiceActive: true, nativeVoiceStatus: 'active' })

    const { el, track, publication, participant } = fakeAudioTrack('TR-w3', 'u2:voice-native')
    useVoiceStore.getState().handleTrackSubscribed(track, publication, participant)
    expect(el.muted).toBe(true)
    expect(el.volume).toBe(0)

    useVoiceStore.getState().handleNativeVoiceState({ status: 'disabled', reason: '用户已关闭' } as any)
    expect(el.muted).toBe(false)
    expect(el.volume).toBe(1)
  })

  // ── task-51（M5 D3）：network 断线自动回房 ──────────────────────────────────
  function emitRoomEvent(room: ReturnType<typeof latestRoom>, event: string, ...args: unknown[]) {
    const call = (room.on as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[0] === event)
    expect(call, `RoomEvent ${event} 未注册`).toBeTruthy()
    return (call as [string, (...a: unknown[]) => void])[1](...args)
  }

  it('D3：network 断线进入重连态（保留频道上下文），2s 后自动重走 joinVoice；owner=nae 时 renderer 麦克风未静音数=0', async () => {
    const nv = installNativeVoiceBridge({ owner: 'nae', reason: '', switchMode: 'on', phase: 'active', running: true, activeEngine: 'nae' })
    await useVoiceStore.getState().joinVoice('ch-1')
    const room1 = latestRoom()
    expect(nv.start).toHaveBeenCalledTimes(1)
    expect(room1.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalledWith(true)

    vi.useFakeTimers()
    try {
      emitRoomEvent(room1, 'disconnected', 0) // UNKNOWN_REASON → network 类
      const st = useVoiceStore.getState()
      expect(st.status).toBe('reconnecting')
      expect(st.voiceRejoin?.channelId).toBe('ch-1')
      // 重连期间保留频道上下文：面板按钮仍可点
      expect(st.voiceChannelId).toBe('ch-1')
      expect(st.isInVoiceRoom).toBe(true)

      // 2s 后自动尝试 → 重走 joinVoice 完整路径（新 Room、owner=nae → NAE 发布）
      await vi.advanceTimersByTimeAsync(2000)
      await vi.advanceTimersByTimeAsync(1000)
      for (let i = 0; i < 8; i += 1) await Promise.resolve()

      expect(h.roomInstances.length).toBe(2)
      expect(nv.start).toHaveBeenCalledTimes(2)
      const rejoinRoom = latestRoom()
      // C：重连后 owner=nae → renderer 不得发布麦克风（未静音数 = 0）
      const rendererMicUnmuted = (rejoinRoom.localParticipant.setMicrophoneEnabled as ReturnType<typeof vi.fn>)
        .mock.calls.filter((c: unknown[]) => c[0] === true).length
      expect(rendererMicUnmuted).toBe(0)
      const opts = (nv.start as any).mock.calls[1][0]
      expect(opts.identity).toBe('u1:voice-native')
      // F：自动重连不得顺手恢复屏幕共享（共享需用户重新点）
      expect(useVoiceStore.getState().screenshareSharing).toBe(false)
      // 重连成功后控制器释放（真实环境随后由 RoomEvent.Connected 把 status 置 connected）
      expect(useVoiceStore.getState().voiceRejoin).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('D3：重连等待期间用户手动离开 → 取消自动重连、清定时器（不再进房）', async () => {
    installNativeVoiceBridge({ owner: 'nae', reason: '', switchMode: 'on', phase: 'active', running: true, activeEngine: 'nae' })
    await useVoiceStore.getState().joinVoice('ch-1')
    const room1 = latestRoom()
    const roomsBefore = h.roomInstances.length

    vi.useFakeTimers()
    try {
      emitRoomEvent(room1, 'disconnected', 0)
      expect(useVoiceStore.getState().voiceRejoin).toBeTruthy()
      await useVoiceStore.getState().leaveVoice({ origin: 'user' })
      expect(useVoiceStore.getState().voiceRejoin).toBeNull()
      expect(useVoiceStore.getState().status).toBe('idle')

      await vi.advanceTimersByTimeAsync(30000)
      for (let i = 0; i < 4; i += 1) await Promise.resolve()
      expect(h.roomInstances.length).toBe(roomsBefore)
    } finally {
      vi.useRealTimers()
    }
  })

  it('D3 修复1：重连中登出/清 token（auth 取消）→ 状态复位 idle 且不再进房', async () => {
    installNativeVoiceBridge({ owner: 'nae', reason: '', switchMode: 'on', phase: 'active', running: true, activeEngine: 'nae' })
    await useVoiceStore.getState().joinVoice('ch-1')
    const room1 = latestRoom()
    const roomsBefore = h.roomInstances.length

    vi.useFakeTimers()
    try {
      emitRoomEvent(room1, 'disconnected', 0)
      expect(useVoiceStore.getState().status).toBe('reconnecting')
      // 重连等待期间登出/清 token：下一次尝试前 getContext 发现未认证 → 取消
      h.authUser.value = null
      await vi.advanceTimersByTimeAsync(2000)
      for (let i = 0; i < 4; i += 1) await Promise.resolve()

      const st = useVoiceStore.getState()
      expect(st.voiceRejoin).toBeNull()
      expect(st.status).toBe('idle')
      expect(st.isInVoiceRoom).toBe(false)
      expect(st.voiceChannelId).toBeNull()
      expect(st.room).toBeNull()
      expect(st.reconnectAttempt).toBe(0)
      expect(h.roomInstances.length).toBe(roomsBefore) // 没有第二次进房
    } finally {
      vi.useRealTimers()
    }
  })

  it('D3 修复1：重连中切服（serverUrl 变化）→ 状态复位 idle 且不触发 join', async () => {
    installNativeVoiceBridge({ owner: 'nae', reason: '', switchMode: 'on', phase: 'active', running: true, activeEngine: 'nae' })
    await useVoiceStore.getState().joinVoice('ch-1')
    const room1 = latestRoom()
    const roomsBefore = h.roomInstances.length

    vi.useFakeTimers()
    try {
      emitRoomEvent(room1, 'disconnected', 0)
      h.apiBase.value = 'http://switch-server:8080'
      await vi.advanceTimersByTimeAsync(2000)
      for (let i = 0; i < 4; i += 1) await Promise.resolve()

      const st = useVoiceStore.getState()
      expect(st.voiceRejoin).toBeNull()
      expect(st.status).toBe('idle')
      expect(st.isInVoiceRoom).toBe(false)
      expect(st.voiceChannelId).toBeNull()
      expect(h.roomInstances.length).toBe(roomsBefore)
    } finally {
      vi.useRealTimers()
    }
  })

  it('D3 修复2：rejoin 尝试 connect 失败 → disconnect 新建 Room 并继续退避', async () => {
    const nv = installNativeVoiceBridge({ owner: 'nae', reason: '', switchMode: 'on', phase: 'active', running: true, activeEngine: 'nae' })
    await useVoiceStore.getState().joinVoice('ch-1')
    const room1 = latestRoom()
    expect(nv.start).toHaveBeenCalledTimes(1)

    vi.useFakeTimers()
    try {
      emitRoomEvent(room1, 'disconnected', 0)
      // 下一次重连尝试在 connect 阶段失败（Room 已创建）
      h.connectImpl.value = async () => { throw new Error('connect timeout') }
      await vi.advanceTimersByTimeAsync(2000)
      for (let i = 0; i < 6; i += 1) await Promise.resolve()

      expect(h.roomInstances.length).toBe(2)
      const failedRoom = latestRoom()
      expect(failedRoom.disconnect).toHaveBeenCalled()
      const st = useVoiceStore.getState()
      expect(st.status).toBe('reconnecting')
      expect(st.voiceRejoin?.attempts).toBe(1)
      expect(st.voiceChannelId).toBe('ch-1') // 重连上下文保留，继续退避
    } finally {
      h.connectImpl.value = async () => {}
      vi.useRealTimers()
    }
  })

  // ===== M7-1（task-55）：播放图接线 + off 等价证据 =====

  function fakeAudioTrack(sid: string, identity: string) {
    const el = document.createElement('audio')
    return {
      el,
      track: {
        kind: 'audio',
        sid,
        mediaStreamTrack: null,
        attach: () => el,
        detach: () => {},
      } as any,
      publication: { trackName: undefined, source: 'microphone' } as any,
      participant: { identity } as any,
    }
  }

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.removeItem(VOICE_GRAPH_MODE_KEY)
    delete (globalThis as any).__RRT_VOICE_GRAPH_MODE__
  })

  it('M7-1 off 等价：图零调用、元素属性与 2.0.2 一致（attach/detach/leaveVoice）', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'off')
    // 2.2.0 W3：NAE on 时元素必须让位给 Rust 播出，故「元素旧路径等价」只在原生开关 off 时成立。
    useVoiceStore.setState({ nativeAudioV2: 'off' })
    installNativeVoiceBridge({ owner: 'renderer', reason: 'switch-off', switchMode: 'off', phase: 'idle' })
    await useVoiceStore.getState().joinVoice('ch-1')
    const attach = vi.spyOn(voiceAudioGraph, 'attachTrack').mockImplementation(() => {})
    const detach = vi.spyOn(voiceAudioGraph, 'detachTrack').mockImplementation(() => {})
    const dispose = vi.spyOn(voiceAudioGraph, 'disposeGraph').mockImplementation(() => {})
    const master = vi.spyOn(voiceAudioGraph, 'setMasterGain').mockImplementation(() => {})

    const { el, track, publication, participant } = fakeAudioTrack('TR-off', 'u2:voice-native')
    useVoiceStore.getState().handleTrackSubscribed(track, publication, participant)
    expect(attach).not.toHaveBeenCalled()
    // off 下元素沿用旧路径：按人 100% × 全局 spkVolume 100% = 1，未静音
    expect(el.volume).toBe(1)
    expect(el.muted).toBe(false)

    useVoiceStore.getState().setSpkVolume(50)
    expect(master).not.toHaveBeenCalled()
    expect(el.volume).toBeCloseTo(0.5, 5)

    useVoiceStore.getState().handleTrackUnsubscribed(track, publication, participant)
    expect(detach).not.toHaveBeenCalled()

    await useVoiceStore.getState().leaveVoice()
    expect(dispose).not.toHaveBeenCalled()
    el.remove()
  })

  it('M7-1 on：TrackSubscribed/TrackUnsubscribed 以 trackSid/归一化 identity 接图', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    const attach = vi.spyOn(voiceAudioGraph, 'attachTrack').mockImplementation(() => {})
    const detach = vi.spyOn(voiceAudioGraph, 'detachTrack').mockImplementation(() => {})

    const { el, track, publication, participant } = fakeAudioTrack('TR-on', 'u2:voice-native')
    useVoiceStore.getState().handleTrackSubscribed(track, publication, participant)
    expect(attach).toHaveBeenCalledTimes(1)
    expect(attach.mock.calls[0][0]).toMatchObject({
      trackSid: 'TR-on',
      identity: 'u2',
      bus: 'voice',
      element: el,
    })

    useVoiceStore.getState().handleTrackUnsubscribed(track, publication, participant)
    expect(detach).toHaveBeenCalledWith('TR-on')
    el.remove()
  })

  it('M7-2 on：全局/按人音量以 percent 入口镜像到图（dB 换算在图内完成）', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    useVoiceStore.setState({ speakerMuted: false, spkVolume: 100, userVolumes: {}, deafened: false })
    const master = vi.spyOn(voiceAudioGraph, 'setMasterVolumePercent').mockImplementation(() => {})
    const muted = vi.spyOn(voiceAudioGraph, 'setMasterMuted').mockImplementation(() => {})
    const participant = vi.spyOn(voiceAudioGraph, 'setParticipantVolumePercent').mockImplementation(() => {})

    useVoiceStore.getState().setSpkVolume(50)
    expect(master).toHaveBeenCalledWith(50)
    useVoiceStore.getState().toggleSpeaker()
    expect(muted).toHaveBeenCalledWith(true)
    useVoiceStore.getState().setUserVolume('u2', 40)
    expect(participant).toHaveBeenCalledWith('u2', 40)
    useVoiceStore.setState({ speakerMuted: false, spkVolume: 100, userVolumes: {} })
  })

  it('M7-1 on：ParticipantDisconnected 按 identity 清图', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    const remove = vi.spyOn(voiceAudioGraph, 'removeParticipant').mockImplementation(() => {})
    installNativeVoiceBridge({ owner: 'nae', reason: '', switchMode: 'on', phase: 'active', running: true, activeEngine: 'nae' })
    await useVoiceStore.getState().joinVoice('ch-1')
    const room = latestRoom()
    emitRoomEvent(room, 'participantDisconnected', { identity: 'u2:voice-native' })
    expect(remove).toHaveBeenCalledWith('u2')
  })

  it('M7-1 on：leaveVoice 销毁图；on→off 后切回旧路径', async () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    const dispose = vi.spyOn(voiceAudioGraph, 'disposeGraph').mockImplementation(() => {})
    installNativeVoiceBridge({ owner: 'nae', reason: '', switchMode: 'on', phase: 'active', running: true, activeEngine: 'nae' })
    await useVoiceStore.getState().joinVoice('ch-1')
    await useVoiceStore.getState().leaveVoice()
    expect(dispose).toHaveBeenCalled()
  })
  // ===== M7-1 修复（Lead m07109）：on 模式双声阻断回归 =====

  function fakeVideoTrack(sid: string, identity: string) {
    const el = document.createElement('video')
    return {
      el,
      track: {
        kind: 'video',
        sid,
        mediaStreamTrack: null,
        attach: () => el,
        detach: () => {},
      } as any,
      publication: { trackName: undefined, source: 'screen_share' } as any,
      participant: { identity } as any,
    }
  }

  it('M7-1 修复：on 模式下切麦/调音量/共享音量均不会让元素重新出声', () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    useVoiceStore.setState({ speakerMuted: false, spkVolume: 100, userVolumes: {}, ssVolume: 100, ssMuted: false })
    const attach = vi.spyOn(voiceAudioGraph, 'attachTrack').mockImplementation(() => {})
    const master = vi.spyOn(voiceAudioGraph, 'setMasterVolumePercent').mockImplementation(() => {})
    const muted = vi.spyOn(voiceAudioGraph, 'setMasterMuted').mockImplementation(() => {})
    const bus = vi.spyOn(voiceAudioGraph, 'setBusVolumePercent').mockImplementation(() => {})

    const v = fakeAudioTrack('TR-fix-voice', 'u2:voice-native')
    useVoiceStore.getState().handleTrackSubscribed(v.track, v.publication, v.participant)
    const music = fakeAudioTrack('TR-fix-music', 'bot-music-1')
    ;(music.publication as any).trackName = 'bot-music'
    useVoiceStore.getState().handleTrackSubscribed(music.track, music.publication, music.participant)
    const videoEl = document.createElement('video')
    useVoiceStore.getState().setScreenshareVideoElement(videoEl)

    useVoiceStore.getState().toggleSpeaker()
    useVoiceStore.getState().toggleSpeaker()
    useVoiceStore.getState().setSpkVolume(30)
    useVoiceStore.getState().setUserVolume('u2', 40)
    useVoiceStore.getState().setScreenshareVolume(30)
    useVoiceStore.getState().toggleScreenshareMute()

    for (const el of [v.el, music.el, videoEl]) {
      expect(el.muted).toBe(true)
      expect(el.volume).toBe(0)
    }
    expect(attach).toHaveBeenCalled()
    expect(master).toHaveBeenCalled()
    expect(muted).toHaveBeenCalledWith(false)
    expect(bus).toHaveBeenLastCalledWith('ss', 0)
    v.el.remove()
    music.el.remove()
  })

  it('M7-1 修复：on 下 toggleSpeaker 只动 masterMuted，元素保持静音', () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'on')
    useVoiceStore.setState({ speakerMuted: false, spkVolume: 100, userVolumes: {} })
    const muted = vi.spyOn(voiceAudioGraph, 'setMasterMuted').mockImplementation(() => {})
    const v = fakeAudioTrack('TR-fix-toggle', 'u2')
    useVoiceStore.getState().handleTrackSubscribed(v.track, v.publication, v.participant)
    expect(v.el.muted).toBe(true)
    expect(v.el.volume).toBe(0)

    useVoiceStore.getState().toggleSpeaker()
    useVoiceStore.getState().toggleSpeaker()
    expect(v.el.muted).toBe(true)
    expect(v.el.volume).toBe(0)
    expect(muted.mock.calls.map((c) => c[0])).toEqual([true, false])
    v.el.remove()
  })

  it('M7-1 修复：shadow 模式元素属性保持旧值，不被图形策略改写', () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'shadow')
    useVoiceStore.setState({ speakerMuted: false, spkVolume: 100, userVolumes: {} })
    const attach = vi.spyOn(voiceAudioGraph, 'attachTrack').mockImplementation(() => {})
    const v = fakeAudioTrack('TR-fix-shadow', 'u2')
    useVoiceStore.getState().handleTrackSubscribed(v.track, v.publication, v.participant)
    expect(attach).toHaveBeenCalledTimes(1)
    expect(v.el.muted).toBe(false)
    expect(v.el.volume).toBe(1)

    useVoiceStore.getState().setSpkVolume(40)
    expect(v.el.muted).toBe(false)
    expect(v.el.volume).toBeCloseTo(0.4, 5)
    useVoiceStore.getState().toggleSpeaker()
    expect(v.el.muted).toBe(true)
    expect(v.el.volume).toBeCloseTo(0.4, 5)
    v.el.remove()
  })

  it('M7-1 修复：off 模式音量写入与 2.0.2 逐字节等价（图零调用）', () => {
    localStorage.setItem(VOICE_GRAPH_MODE_KEY, 'off')
    useVoiceStore.setState({ speakerMuted: false, spkVolume: 100, userVolumes: {}, ssVolume: 100, ssMuted: false })
    const attach = vi.spyOn(voiceAudioGraph, 'attachTrack').mockImplementation(() => {})
    const master = vi.spyOn(voiceAudioGraph, 'setMasterVolumePercent').mockImplementation(() => {})
    const muted = vi.spyOn(voiceAudioGraph, 'setMasterMuted').mockImplementation(() => {})
    const bus = vi.spyOn(voiceAudioGraph, 'setBusVolumePercent').mockImplementation(() => {})

    const v = fakeAudioTrack('TR-fix-off', 'u2')
    useVoiceStore.getState().handleTrackSubscribed(v.track, v.publication, v.participant)
    expect(v.el.volume).toBe(1)
    expect(v.el.muted).toBe(false)

    useVoiceStore.getState().setSpkVolume(40)
    expect(v.el.volume).toBeCloseTo(0.4, 5)
    useVoiceStore.getState().toggleSpeaker()
    expect(v.el.muted).toBe(true)
    useVoiceStore.getState().setUserVolume('u2', 50)
    expect(v.el.volume).toBeCloseTo(0.2, 5)

    const videoEl = document.createElement('video')
    useVoiceStore.getState().setScreenshareVideoElement(videoEl)
    useVoiceStore.getState().setScreenshareVolume(30)
    expect(videoEl.volume).toBeCloseTo(0.3, 5)
    useVoiceStore.getState().toggleScreenshareMute()
    expect(videoEl.muted).toBe(true)

    expect(attach).not.toHaveBeenCalled()
    expect(master).not.toHaveBeenCalled()
    expect(muted).not.toHaveBeenCalled()
    expect(bus).not.toHaveBeenCalled()
    v.el.remove()
  })

})
