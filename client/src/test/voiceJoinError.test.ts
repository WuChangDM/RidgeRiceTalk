import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

/**
 * A4/N28（DES-20261002-01 §3.4）：voiceStore.joinVoice 失败分类回放测试。
 * mock livekit-client Room（connect reject / 挂起超时）与 api-core（token 失败），
 * 断言 joinError.kind 与 TCP relay rtcConfig 透传。
 */

let connectImpl: (...args: any[]) => Promise<void> = async () => {}

vi.mock('livekit-client', () => {
  // 注意：MockRoom 必须定义在 factory 内部——vi.mock 工厂被 hoist 到 import 之前执行，
  // 引用模块顶层的类会触发 TDZ（Cannot access before initialization）。
  class MockRoom {
    handlers: Record<string, Array<(...args: any[]) => void>> = {}
    private connectResolve: (() => void) | null = null
    private connectReject: ((e: any) => void) | null = null
    localParticipant = { setMicrophoneEnabled: vi.fn(async () => {}) }
    remoteParticipants = new Map()
    connect = vi.fn((...args: any[]) => {
      const p = new Promise<void>((resolve, reject) => {
        this.connectResolve = resolve
        this.connectReject = reject
      })
      // connectImpl 决定实际行为：resolve（成功）/ reject（信令失败）/ 永挂起（ICE 超时）。
      // connectImpl 为模块顶层 let（运行时才读取，不在工厂内引用，无 TDZ 问题）。
      Promise.resolve().then(() => connectImpl(...args)).then(
        () => this.connectResolve?.(),
        (e) => this.connectReject?.(e),
      )
      return p
    })
    disconnect = vi.fn(async () => {
      // 模拟 LiveKit 行为：disconnect 使挂起中的 connect promise reject
      this.connectReject?.(new Error('room connection closed'))
      for (const fn of this.handlers['disconnected'] || []) fn(0)
    })
    startAudio = vi.fn(async () => {})
    switchActiveDevice = vi.fn(async () => {})
    on(event: string, fn: (...args: any[]) => void) {
      ;(this.handlers[event] ||= []).push(fn)
      return this
    }
    off() { return this }
  }
  const RoomEvent = {
    Connected: 'connected',
    Disconnected: 'disconnected',
    Reconnecting: 'reconnecting',
    Reconnected: 'reconnected',
    TrackSubscribed: 'trackSubscribed',
    TrackUnsubscribed: 'trackUnsubscribed',
    TrackPublished: 'trackPublished',
    EncryptionError: 'encryptionError',
  }
  const DisconnectReason = { CLIENT_INITIATED: 0, UNKNOWN_REASON: 2 }
  const LkTrack = { Source: { ScreenShare: 'screenshare', Camera: 'camera', Microphone: 'microphone' } }
  return { Room: MockRoom, RoomEvent, DisconnectReason, Track: LkTrack }
})

vi.mock('@shared/api-core', () => ({
  getApiBase: vi.fn(() => 'http://192.168.1.10:50100'),
  getVoiceToken: vi.fn(),
  joinVoiceChannel: vi.fn(async () => ({})),
  leaveVoiceChannel: vi.fn(async () => ({})),
  getVoiceParticipants: vi.fn(async () => ({ data: [] })),
  getScreenshareStatus: vi.fn(async () => ({ data: { active: false } })),
  getSoundSettings: vi.fn(async () => ({ data: { enabled: false } })),
  fetchSoundFile: vi.fn(async () => new Blob(['x'])),
  startScreenshare: vi.fn(),
  stopScreenshare: vi.fn(),
}))

// 2.2.0 删旧线：@lib/nativeAudioProcessor 模块已删除，无需 mock。

import { useVoiceStore } from '@stores/voice/voiceStore'
import { useServerStore } from '@stores/server/serverStore'
import { getVoiceToken } from '@shared/api-core'
import { buildRelayRtcConfig, joinErrorText, JOIN_ERROR_KIND_TEXT } from '@lib/voiceJoinErrors'

const mockGetVoiceToken = vi.mocked(getVoiceToken)

function tokenResponse() {
  return {
    data: {
      token: 'mock-token',
      livekitUrl: 'ws://192.168.1.10:7880',
    },
  }
}

describe('voiceStore joinVoice 失败分类（A4/N28）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    connectImpl = async () => {}
    // 每例复位 store 状态（zustand setState 深合并用 replace 精准复位关注字段）
    useVoiceStore.setState({
      room: null,
      voiceChannelId: null,
      isInVoiceRoom: false,
      status: 'idle',
      joinError: null,
      voiceConnectionMode: 'auto',
    } as any)
    useServerStore.setState({
      info: { initialized: true, webVoiceEnabled: true, livekitUrl: 'ws://192.168.1.10:7880' } as any,
    })
    // 入房预检 probe fetch：失败仅告警不阻塞
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('probe unreachable') }))
    mockGetVoiceToken.mockResolvedValue(tokenResponse() as any)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('token 获取失败 → joinError.kind = token_failed', async () => {
    mockGetVoiceToken.mockRejectedValue(new Error('401 Unauthorized'))
    await expect(useVoiceStore.getState().joinVoice('ch1')).rejects.toThrow('401')
    const err = useVoiceStore.getState().joinError
    expect(err).not.toBeNull()
    expect(err!.kind).toBe('token_failed')
    expect(err!.channelId).toBe('ch1')
    expect(err!.detail).toContain('401')
    // 失败后加入中状态已复位
    expect(useVoiceStore.getState().isInVoiceRoom).toBe(false)
    expect(useVoiceStore.getState().status).toBe('idle')
  })

  it('token 响应缺 token 字段 → joinError.kind = token_failed', async () => {
    mockGetVoiceToken.mockResolvedValue({ data: {} } as any)
    await expect(useVoiceStore.getState().joinVoice('ch1')).rejects.toThrow()
    expect(useVoiceStore.getState().joinError?.kind).toBe('token_failed')
  })

  it('room.connect reject（信令不可达）→ joinError.kind = signaling_failed', async () => {
    connectImpl = async () => { throw new Error('WebSocket connection failed') }
    await expect(useVoiceStore.getState().joinVoice('ch2')).rejects.toThrow()
    const err = useVoiceStore.getState().joinError
    expect(err?.kind).toBe('signaling_failed')
    expect(err?.channelId).toBe('ch2')
  })

  it('10s 连接超时（connect 挂起）→ joinError.kind = media_timeout（此前该路径静默）', async () => {
    connectImpl = () => new Promise<void>(() => {}) // 永挂起：模拟 ICE 不收敛
    vi.useFakeTimers()
    const joinPromise = useVoiceStore.getState().joinVoice('ch3')
    // 预挂 rejection 处理：timer 同步 flush 中 reject 发生到测试断言挂 handler 之间
    // 存在窗口，fake-timer 环境下会被 Node 探测为 unhandledRejection（预挂抑制）
    const suppressed = joinPromise.catch(() => {})
    // joinVoice 内部 await 链（sound settings/token/probe）先 flush 到 connect 挂起点
    await vi.advanceTimersByTimeAsync(0)
    // 10s 计时器触发 → 置 media_timeout 并 disconnect → connect reject → catch 保留分类
    await vi.advanceTimersByTimeAsync(10000)
    await expect(joinPromise).rejects.toThrow()
    await suppressed
    const err = useVoiceStore.getState().joinError
    expect(err?.kind).toBe('media_timeout')
    expect(err?.channelId).toBe('ch3')
    expect(err?.relayAttempted).toBe(false)
    expect(err!.detail).toContain('10')
    // 状态已复位
    expect(useVoiceStore.getState().isInVoiceRoom).toBe(false)
    expect(useVoiceStore.getState().room).toBeNull()
  })

  it('joinVoice 开始时清空上一轮 joinError；成功入房不残留错误', async () => {
    useVoiceStore.setState({ joinError: { kind: 'token_failed', detail: 'stale', channelId: 'ch0' } } as any)
    connectImpl = async () => {}
    await useVoiceStore.getState().joinVoice('ch4')
    // 模拟 LiveKit Connected 事件（mock 不自动触发）：clearTimers + status → connected
    const room = useVoiceStore.getState().room as unknown as { handlers: Record<string, Array<() => void>> }
    room?.handlers['connected']?.forEach((fn) => fn())
    expect(useVoiceStore.getState().joinError).toBeNull()
    expect(useVoiceStore.getState().isInVoiceRoom).toBe(true)
    expect(useVoiceStore.getState().status).toBe('connected')
  })

  it('relayOnce（以 TCP 模式重试）→ connect 第三参透传 iceTransportPolicy=relay', async () => {
    let capturedOpts: any = null
    connectImpl = async (_url: string, _token: string, opts: any) => { capturedOpts = opts }
    await useVoiceStore.getState().joinVoice('ch5', { relayOnce: true })
    expect(capturedOpts?.rtcConfig?.iceTransportPolicy).toBe('relay')
    // 全局设置未被临时重试修改
    expect(useVoiceStore.getState().voiceConnectionMode).toBe('auto')
  })

  it('全局强制 TCP 设置 → 自动携带 relay rtcConfig', async () => {
    useVoiceStore.setState({ voiceConnectionMode: 'force_tcp' } as any)
    let capturedOpts: any = null
    connectImpl = async (_url: string, _token: string, opts: any) => { capturedOpts = opts }
    await useVoiceStore.getState().joinVoice('ch6')
    expect(capturedOpts?.rtcConfig?.iceTransportPolicy).toBe('relay')
  })

  it('自动模式 → connect 不带 rtcConfig', async () => {
    let capturedOpts: any = undefined
    connectImpl = async (_url: string, _token: string, opts: any) => { capturedOpts = opts }
    await useVoiceStore.getState().joinVoice('ch7')
    expect(capturedOpts).toBeUndefined()
  })

  it('leaveVoice 清空 joinError', async () => {
    useVoiceStore.setState({
      joinError: { kind: 'media_timeout', detail: 'x', channelId: 'ch1' },
      isInVoiceRoom: true,
      voiceChannelId: 'ch1',
      room: null,
    } as any)
    await useVoiceStore.getState().leaveVoice()
    expect(useVoiceStore.getState().joinError).toBeNull()
  })

  it('服务器 webVoiceEnabled=false → 直接抛锁定文案（不发起连接）', async () => {
    useServerStore.setState({ info: { initialized: true, webVoiceEnabled: false } as any })
    await expect(useVoiceStore.getState().joinVoice('ch8')).rejects.toThrow('管理员')
    expect(mockGetVoiceToken).not.toHaveBeenCalled()
  })
})

describe('buildRelayRtcConfig（A4/N28 纯函数）', () => {
  it('无上游 iceServers → 仅 relay 策略，不设 iceServers', () => {
    expect(buildRelayRtcConfig(undefined)).toEqual({ iceTransportPolicy: 'relay' })
  })

  it('过滤上游 servers 只保留 turn:/turns:（防御性，字段名为 urls）', () => {
    const cfg = buildRelayRtcConfig([
      { urls: ['turn:1.2.3.4:3478', 'stun:stun.example.com:3478'] },
      { urls: 'turns:relay.example.com:5349', username: 'u', credential: 'p' },
      { urls: 'stun:another.example.com' },
    ])
    expect(cfg.iceTransportPolicy).toBe('relay')
    expect(cfg.iceServers).toEqual([
      { urls: 'turn:1.2.3.4:3478' },
      { urls: 'turns:relay.example.com:5349' },
    ])
  })

  it('上游只有 stun → 过滤后为空，不设 iceServers（策略交给 relay policy）', () => {
    const cfg = buildRelayRtcConfig([{ urls: 'stun:stun.example.com' }])
    expect(cfg.iceTransportPolicy).toBe('relay')
    expect(cfg.iceServers).toBeUndefined()
  })
})

describe('joinErrorText（A4/N28 文案映射）', () => {
  it('四类 kind 均有非空、以句号结尾的完整文案', () => {
    for (const kind of Object.keys(JOIN_ERROR_KIND_TEXT) as Array<keyof typeof JOIN_ERROR_KIND_TEXT>) {
      const text = JOIN_ERROR_KIND_TEXT[kind]
      expect(text.length).toBeGreaterThan(10)
      expect(text.endsWith('。')).toBe(true)
    }
  })

  it('detail 存在时拼接在括号内', () => {
    const text = joinErrorText({ kind: 'signaling_failed', detail: 'ECONNREFUSED' })
    expect(text).toContain('7880')
    expect(text).toContain('ECONNREFUSED')
  })

  it('media_timeout 且已尝试 TCP 重试仍失败 → 提示 TURN 未启用（--enable-turn）', () => {
    const text = joinErrorText({ kind: 'media_timeout', detail: '强制 TCP（TURN 中继）连接超时', relayAttempted: true })
    expect(text).toContain('--enable-turn')
    expect(text).toContain('TURN')
  })
})
