/**
 * FIX-20261003-01 波次 2（B1 会话与实时链路根因族）回归用例。
 *
 * 覆盖：
 *   B1-1（NJ-7）  401 → 单次静默刷新 + 原请求重放；并发请求合并一次刷新；
 *                 刷新失败区分「登录已过期」vs「会话已失效（可能被其他设备下线）」；
 *                 access 剩余 <2min 主动刷新定时器；ensureFreshTokenForWS 保鲜。
 *   B1-2（NJ-12/NJ-17 族）WS onopen 统一补订：小游戏房间订阅 + 权威 state 重拉、
 *                 表情列表重拉、面板自持订阅事件派发。
 *   B1-3（N37/NJ-9）WS 消息路径 normalizeMessage 回放：附件相对路径 → 带 token 的
 *                 完整 URL；emoji:// 等白名单外协议不进渲染层。
 *   B1-4（N36）   server-info 兜底轮询始终每 5 分钟（WS 在线时也轮询）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, waitFor, act } from '@testing-library/react'

// ── App 渲染所需的 store mock（沿用 App.test.tsx 框架） ─────────────
vi.mock('@stores/auth/authStore')
vi.mock('@stores/channel/channelStore')
vi.mock('@stores/message/messageStore')
vi.mock('@stores/voice/voiceStore')
vi.mock('@stores/ui/uiStore')
vi.mock('@stores/presence/presenceStore')
vi.mock('@stores/server/serverStore')
// MainLayout 全树过重（聊天/语音/游戏面板），测试只关心 App 层的 effect 与 WS 生命周期
vi.mock('@pages/MainLayout/MainLayout', () => ({ default: () => <div data-testid="main-layout" /> }))

vi.mock('@shared/api-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/api-core')>()
  return {
    ...actual,
    setApiBase: vi.fn((v: string) => { actual.setApiBase(v) }),
    getApiBase: vi.fn(() => actual.getApiBase()),
    getServerInfo: vi.fn(),
    createWS: vi.fn(() => ({ onopen: null, onmessage: null, onclose: null, onerror: null, close: vi.fn() })),
  }
})

import App from '../renderer/App'
import * as authStore from '@stores/auth/authStore'
import * as channelStore from '@stores/channel/channelStore'
import * as messageStore from '@stores/message/messageStore'
import * as voiceStore from '@stores/voice/voiceStore'
import * as uiStore from '@stores/ui/uiStore'
import * as presenceStore from '@stores/presence/presenceStore'
import * as serverStore from '@stores/server/serverStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'
import { useEmojiStore } from '@stores/emoji/emojiStore'
import { WS_RESUBSCRIBE_EVENT } from '@lib/wsResubscribe'
import {
  apiGet,
  createWS,
  getServerInfo,
  resetApiCoreForTests,
  setApiBase,
  ensureFreshTokenForWS,
  scheduleTokenRefreshTimer,
  normalizeMessage,
  isSafeMediaUrl,
  describeAuthExpiredReason,
} from '@shared/api-core'

// ── 工具 ────────────────────────────────────────────────────────────
const json = (body: any, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** 构造测试用 JWT（exp = now + secondsFromNow；客户端只解析不验签） */
function makeJwt(secondsFromNow: number): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/=+$/, '')
  const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + secondsFromNow })).replace(/=+$/, '')
  return `${header}.${payload}.sig`
}

const SERVER_URL = 'https://srv.example:8080'
const SERVER_INFO = {
  code: 'OK',
  data: {
    state: 'CLIENT_ACCESS_READY',
    initialized: true,
    name: 'Test Server',
    version: '1.0.0',
    serverUrl: SERVER_URL,
    livekitUrl: 'wss://srv.example:7880',
    webVoiceEnabled: true,
    clientAccessEnabled: true,
  },
}

// createWS mock 实例收集（beforeEach 重新实现，避免 vi.mock 工厂 hoist 引用顶层变量）
const wsInstances: any[] = []
// messageStore.addMessage mock（N37 回放断言用）
const messageMocks = {
  addMessage: vi.fn(),
  setUnread: vi.fn(),
  bumpUnread: vi.fn(),
  clearUnread: vi.fn(),
  setFirstUnreadId: vi.fn(),
  clearFirstUnreadAnchor: vi.fn(),
}
// serverStore.refreshServerInfo mock（N36 轮询断言用）
const refreshServerInfoSpy = vi.fn(() => Promise.resolve(true))

function setupAuthedMocks() {
  // App 解构 useAuthStore() + onopen/onmessage 里用 useAuthStore.getState()
  const authState = {
    user: { id: 'u1', username: 'me', displayName: 'me' },
    isAuthenticated: true,
    autoLogin: vi.fn(() => Promise.resolve(true)),
    logout: vi.fn(),
    theme: 'dark',
    setUser: vi.fn(),
  }
  vi.mocked(authStore.useAuthStore).mockImplementation((selector?: any) =>
    selector ? selector(authState) : authState)
  Object.assign(vi.mocked(authStore.useAuthStore), { getState: () => authState })

  const voiceState = {
    leaveVoice: vi.fn(), toggleMic: vi.fn(), toggleSpeaker: vi.fn(),
    setConnectionLatency: vi.fn(), handleScreenshareState: vi.fn(),
    // V-01：App 主界面挂载时订阅原生音频状态桥（store 单例被整体 mock，需补该 action）
    initNativeVoiceBridge: vi.fn(() => () => {}),
  }
  vi.mocked(voiceStore.useVoiceStore).mockImplementation((selector?: any) =>
    selector ? selector(voiceState) : voiceState)
  Object.assign(vi.mocked(voiceStore.useVoiceStore), { getState: () => voiceState })

  const uiState = {
    wsStatus: 'online', wsConnected: true, reconnectNonce: 0,
    setWsStatus: vi.fn(), setReconnectAttempt: vi.fn(), resetConnectionState: vi.fn(),
    setWsConnected: vi.fn(), setWsReconnecting: vi.fn(),
    addToast: vi.fn(), openSettings: vi.fn(),
    confirmQueue: [], resolveConfirm: vi.fn(),
    // M1 顺手批：App 层挂载 InputHost（输入对话框宿主），mock 状态需提供队列与结算 action
    inputQueue: [], resolveInput: vi.fn(),
    // 2026-12-03 功能开关：App 挂载时调用（夹具补齐）
    initFeatureModules: vi.fn(),
  }
  vi.mocked(uiStore.useUIStore).mockImplementation((selector?: any) =>
    selector ? selector(uiState) : uiState)
  Object.assign(vi.mocked(uiStore.useUIStore), { getState: () => uiState })

  vi.mocked(channelStore.useChannelStore).mockImplementation((selector?: any) => {
    const state = { fetchChannels: vi.fn(), setChannels: vi.fn(), channels: [], activeChannelId: null, setFeaturePanelTab: vi.fn(), setActiveArea: vi.fn() }
    return selector ? selector(state) : state
  })
  vi.mocked(messageStore.useMessageStore).mockReturnValue(messageMocks as any)
  vi.mocked(presenceStore.usePresenceStore).mockImplementation((selector?: any) => {
    const state = { fetchMembers: vi.fn(), updateMemberStatus: vi.fn(), members: [] }
    return selector ? selector(state) : state
  })
  const serverState = { info: null, setInfo: vi.fn(), reset: vi.fn(), refreshing: false, refreshServerInfo: refreshServerInfoSpy }
  vi.mocked(serverStore.useServerStore).mockImplementation((selector?: any) =>
    selector ? selector(serverState) : serverState)
  Object.assign(vi.mocked(serverStore.useServerStore), { getState: () => serverState })

  vi.mocked(window.electronAPI?.loadServers).mockResolvedValue([{ id: '1', name: 'S', url: SERVER_URL }])
  vi.mocked(getServerInfo).mockResolvedValue(SERVER_INFO as any)
}

async function renderUntilMain(container: ReturnType<typeof render>['container']) {
  render(<App />)
  for (let i = 0; i < 40; i++) {
    if (container.querySelector('[data-testid="main-layout"]')) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('App did not reach main view')
}

// ── B1-1：api-core 刷新生命周期 ─────────────────────────────────────
describe('FIX-B1 api-core token 生命周期（B1-1）', () => {
  let refreshCount: number
  let newToken: string

  beforeEach(() => {
    vi.unstubAllGlobals()
    resetApiCoreForTests()
    localStorage.clear()
    refreshCount = 0
    newToken = makeJwt(900)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    resetApiCoreForTests()
    localStorage.clear()
  })

  it('REST 401 → 单次静默刷新 → 原请求重放；并发请求合并为一次刷新', async () => {
    const expiredToken = makeJwt(-10)
    localStorage.setItem('rrt_token', expiredToken)
    localStorage.setItem('rrt_refresh_token', 'refresh-1')
    setApiBase(SERVER_URL)

    const calls: Array<{ url: string; auth: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
      const url = String(input)
      const auth = init?.headers?.Authorization || ''
      calls.push({ url, auth })
      if (url.includes('/api/auth/refresh')) {
        refreshCount++
        return json({ code: 'OK', data: { accessToken: newToken, refreshToken: 'refresh-2' } })
      }
      if (auth === `Bearer ${expiredToken}`) return json({ code: 'AUTH_TOKEN_EXPIRED' }, 401)
      return json({ code: 'OK', data: { ok: true } })
    }))

    const [r1, r2] = await Promise.all([apiGet('/api/a'), apiGet('/api/b')])
    expect((r1 as any).data.ok).toBe(true)
    expect((r2 as any).data.ok).toBe(true)
    // 并发两个 401 只触发一次 refresh（refreshingPromise 合并）
    expect(refreshCount).toBe(1)
    // 重放的两个请求都携带刷新后的新 token
    const replays = calls.filter((c) => c.auth === `Bearer ${newToken}`)
    expect(replays.length).toBe(2)
    // refresh 成功后新 refresh token 落盘（轮换）
    expect(localStorage.getItem('rrt_refresh_token')).toBe('refresh-2')
  })

  it('refresh 失败区分「登录已过期」与「会话已失效（可能被其他设备下线）」并清理会话', async () => {
    localStorage.setItem('rrt_token', makeJwt(-10))
    localStorage.setItem('rrt_refresh_token', 'refresh-1')
    setApiBase(SERVER_URL)

    const events: any[] = []
    const listener = (e: Event) => events.push((e as CustomEvent).detail)
    window.addEventListener('rrt:auth-expired', listener)

    // 场景一：refresh token 也过期（AUTH_TOKEN_EXPIRED）→「登录已过期」
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      if (String(input).includes('/api/auth/refresh')) {
        return json({ code: 'AUTH_TOKEN_EXPIRED', chinese_message: '登录已过期' }, 401)
      }
      return json({ code: 'AUTH_TOKEN_EXPIRED' }, 401)
    }))
    await expect(apiGet('/api/a')).rejects.toThrow('登录已过期')
    expect(events.at(-1)?.reason).toBe('expired')

    // 场景二：会话被撤销（AUTH_TOKEN_INVALID，含互踢/改密码）→ 文案含「其他设备」
    // （场景一失败后本地会话已被清空，重建完整会话再验）
    localStorage.setItem('rrt_token', makeJwt(-10))
    localStorage.setItem('rrt_refresh_token', 'refresh-1')
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      if (String(input).includes('/api/auth/refresh')) {
        return json({ code: 'AUTH_TOKEN_INVALID', chinese_message: '登录信息无效' }, 401)
      }
      return json({ code: 'AUTH_TOKEN_EXPIRED' }, 401)
    }))
    await expect(apiGet('/api/a')).rejects.toThrow('其他设备')
    expect(events.at(-1)?.reason).toBe('revoked')

    // 两种场景都会清掉本地会话并派发 auth-expired（App 层登出回登录页）
    expect(localStorage.getItem('rrt_token')).toBeNull()
    expect(localStorage.getItem('rrt_refresh_token')).toBeNull()
    expect(events.length).toBe(2)
    window.removeEventListener('rrt:auth-expired', listener)

    // 文案映射函数直接断言
    expect(describeAuthExpiredReason('expired')).toBe('登录已过期，请重新登录')
    expect(describeAuthExpiredReason('revoked')).toContain('其他设备')
  })

  it('access 剩余 <2min 时由定时器主动刷新（登录/刷新后自动排程）', async () => {
    vi.useFakeTimers()
    // 剩余 150s：调度点 = 150 - 120 = 30s 后
    localStorage.setItem('rrt_token', makeJwt(150))
    localStorage.setItem('rrt_refresh_token', 'refresh-1')
    setApiBase(SERVER_URL)
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      if (String(input).includes('/api/auth/refresh')) {
        refreshCount++
        return json({ code: 'OK', data: { accessToken: newToken, refreshToken: 'refresh-2' } })
      }
      return json({ code: 'AUTH_TOKEN_EXPIRED' }, 401)
    }))

    scheduleTokenRefreshTimer()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(refreshCount).toBe(0)
    await vi.advanceTimersByTimeAsync(20_001)
    expect(refreshCount).toBe(1)
    expect(localStorage.getItem('rrt_token')).toBe(newToken)
  })

  it('ensureFreshTokenForWS：新鲜 token 直用；即期/过期 token 先刷新再返回', async () => {
    setApiBase(SERVER_URL)
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      if (String(input).includes('/api/auth/refresh')) {
        refreshCount++
        return json({ code: 'OK', data: { accessToken: newToken, refreshToken: 'refresh-2' } })
      }
      return json({ code: 'OK', data: {} })
    }))

    // 剩余 10min → 不触发刷新
    const freshToken = makeJwt(600)
    localStorage.setItem('rrt_token', freshToken)
    localStorage.setItem('rrt_refresh_token', 'refresh-1')
    expect(await ensureFreshTokenForWS()).toBe(freshToken)
    expect(refreshCount).toBe(0)

    // 剩余 60s → 先刷新，返回新 token
    localStorage.setItem('rrt_token', makeJwt(60))
    expect(await ensureFreshTokenForWS()).toBe(newToken)
    expect(refreshCount).toBe(1)
    expect(localStorage.getItem('rrt_token')).toBe(newToken)
  })
})

// ── B1-3：WS 消息路径归一化（N37 回放） ─────────────────────────────
describe('FIX-B1 WS 消息归一化与协议白名单（B1-3/N37）', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    resetApiCoreForTests()
    localStorage.clear()
    localStorage.setItem('rrt_token', 'tok123')
    setApiBase(SERVER_URL)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetApiCoreForTests()
    localStorage.clear()
  })

  it('N37 回放：WS payload 附件相对路径归一为带 access_token 的完整 URL（与 REST 同源）', () => {
    const wsPayload = {
      id: 'm1',
      channel_id: 'c1',
      author: { id: 'u9', username: 'alice' },
      content: '看图',
      attachments: [{
        id: 'a1',
        fileUrl: '/api/channel-files/f1',
        thumbUrl: '/api/channel-files/f1?thumb=1',
        mimeType: 'image/png',
      }],
    }
    const msg = normalizeMessage(wsPayload)
    expect(msg.channelId).toBe('c1')
    expect(msg.userId).toBe('u9')
    expect(msg.attachments[0].fileUrl).toBe(`${SERVER_URL}/api/channel-files/f1?access_token=tok123`)
    expect(msg.attachments[0].thumbUrl).toBe(`${SERVER_URL}/api/channel-files/f1?thumb=1&access_token=tok123`)
  })

  it('附件/表情 URL 协议白名单：http(s)/blob/data/相对路径放行，emoji:// 等置空', () => {
    expect(isSafeMediaUrl('/api/x')).toBe(true)
    expect(isSafeMediaUrl('https://a/b.png')).toBe(true)
    expect(isSafeMediaUrl('http://a/b.mp4')).toBe(true)
    expect(isSafeMediaUrl('blob:https://a/b')).toBe(true)
    expect(isSafeMediaUrl('data:image/png;base64,xx')).toBe(true)
    expect(isSafeMediaUrl('emoji://x')).toBe(false)
    expect(isSafeMediaUrl('javascript:alert(1)')).toBe(false)

    const m = normalizeMessage({
      id: 'm2', channelId: 'c1',
      attachments: [{ id: 'a1', fileUrl: 'emoji://x' }, { id: 'a2', fileUrl: 'https://ok/x.png' }],
    })
    expect(m.attachments[0].fileUrl).toBeUndefined()
    expect(m.attachments[1].fileUrl).toBe('https://ok/x.png')
  })
})

// ── B1-2：App 重连补订 + B1-3 集成 + B1-4 轮询 ──────────────────────
describe('FIX-B1 App 集成（B1-2 重连补订 / N37 WS 附件 / N36 轮询）', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    resetApiCoreForTests()
    localStorage.clear()
    localStorage.setItem('rrt_token', makeJwt(600))
    localStorage.setItem('rrt_refresh_token', 'refresh-1')
    setApiBase(SERVER_URL)
    wsInstances.length = 0
    messageMocks.addMessage.mockClear()
    refreshServerInfoSpy.mockClear()

    const createHandler = (key: string) => (cb: Function) => () => {}
    Object.defineProperty(window, 'electronAPI', {
      writable: true,
      value: {
        loadServers: vi.fn(() => Promise.resolve([])),
        loadCreds: vi.fn(() => Promise.resolve({})),
        sendNotification: vi.fn(),
        onTrayToggleMic: vi.fn(createHandler('mic')),
        onTrayToggleSpeaker: vi.fn(createHandler('spk')),
        onOpenSettings: vi.fn(createHandler('settings')),
        onGlobalShortcut: vi.fn(createHandler('global')),
        onPttKey: vi.fn(() => () => {}),
        onEasyTierUnexpectedExit: vi.fn(() => () => {}),
      },
    })
    vi.mocked(createWS).mockImplementation(() => {
      const ws: any = {
        onopen: null, onmessage: null, onclose: null, onerror: null,
        readyState: 1,
        close: vi.fn(),
        sent: [] as any[],
        send: vi.fn(function (this: any, m: string) { this.sent.push(JSON.parse(m)) }),
      }
      wsInstances.push(ws)
      return ws as unknown as WebSocket
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    resetApiCoreForTests()
    localStorage.clear()
    useMinigameStore.getState().reset()
    useEmojiStore.getState().reset()
  })

  it('B1-2：WS onopen 统一补订——小游戏房间订阅+权威 state 重拉、表情重拉、面板事件派发', async () => {
    setupAuthedMocks()
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const url = String(input)
      seen.push(url)
      if (url.includes('/api/server/info')) return json(SERVER_INFO)
      if (url.includes('/api/v1/minigames/sessions/s1/state')) {
        return json({ code: 'OK', data: { players: [{ userId: 'u9', username: 'bob' }], spectators: [], state: '{"p":1}', status: 'playing' } })
      }
      if (url.includes('/api/v1/emojis')) {
        return json({ code: 'OK', data: [{ id: 'e1', name: 'smile' }] })
      }
      if (url.includes('/api/channels/mutes')) return json({ code: 'OK', data: [] })
      return json({ code: 'OK', data: {} })
    }))

    // 预置：正在一个小游戏房间内
    useMinigameStore.setState({
      currentSession: { sessionId: 's1', gameType: 'gomoku', spaceId: 'sp1', hostId: 'u1', isActive: true },
    })

    const resubEvents: number[] = []
    window.addEventListener(WS_RESUBSCRIBE_EVENT, () => resubEvents.push(1))

    const { container } = { container: document.body }
    render(<App />)
    for (let i = 0; i < 40 && wsInstances.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(wsInstances.length).toBeGreaterThan(0)
    const ws = wsInstances[wsInstances.length - 1]

    act(() => { ws.onopen() })

    // 房间订阅补发
    expect(ws.sent.some((m: any) => m.type === 'subscribe_room' && m.payload?.sessionId === 's1')).toBe(true)
    // 权威 state 重拉并写回 store（断线期间的对局推进/成员进出不丢）
    await waitFor(() => expect(seen.some((u) => u.includes('/api/v1/minigames/sessions/s1/state'))).toBe(true))
    await waitFor(() => expect(useMinigameStore.getState().players.some((p) => p.userId === 'u9')).toBe(true))
    // 表情列表重拉（NJ-8 族：断线期间 emoji_created/deleted 广播丢失的兜底）
    await waitFor(() => expect(seen.some((u) => u.includes('/api/v1/emojis'))).toBe(true))
    await waitFor(() => expect(useEmojiStore.getState().emojis.length).toBe(1))
    // 面板自持订阅（白板协作/文档协同）事件派发
    expect(resubEvents.length).toBe(1)

    window.removeEventListener(WS_RESUBSCRIBE_EVENT, () => {})
  })

  it('B1-3/N37 集成：WS 实时消息经归一化后才进 addMessage（附件为带 token 的完整 URL）', async () => {
    setupAuthedMocks()
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const url = String(input)
      if (url.includes('/api/server/info')) return json(SERVER_INFO)
      if (url.includes('/api/channels/mutes')) return json({ code: 'OK', data: [] })
      return json({ code: 'OK', data: {} })
    }))

    render(<App />)
    for (let i = 0; i < 40 && wsInstances.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    const ws = wsInstances[wsInstances.length - 1]
    act(() => { ws.onopen() })

    // 模拟服务端实时广播：附件为相对路径（未归一化的原始 payload）
    act(() => {
      ws.onmessage({ data: JSON.stringify({
        type: 'message',
        payload: {
          id: 'm-real-1', channel_id: 'c1',
          author: { id: 'u9', username: 'alice' },
          content: '附件消息',
          attachments: [{ id: 'a1', fileUrl: '/api/channel-files/f1' }],
        },
      }) } as MessageEvent)
    })

    expect(messageMocks.addMessage).toHaveBeenCalledTimes(1)
    const got = messageMocks.addMessage.mock.calls[0][0]
    expect(got.attachments[0].fileUrl).toBe(`${SERVER_URL}/api/channel-files/f1?access_token=${localStorage.getItem('rrt_token')}`)
  })

  it('B1-2：重连前 token 即期 → 先刷新再用新 token 建连', async () => {
    setupAuthedMocks()
    // 过期 access + 可用 refresh：connect 应先刷新（fetch /api/auth/refresh）再 createWS
    localStorage.setItem('rrt_token', makeJwt(-10))
    const seen: string[] = []
    let refreshCalled = false
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const url = String(input)
      seen.push(url)
      if (url.includes('/api/auth/refresh')) {
        refreshCalled = true
        return json({ code: 'OK', data: { accessToken: makeJwt(900), refreshToken: 'refresh-2' } })
      }
      if (url.includes('/api/server/info')) return json(SERVER_INFO)
      if (url.includes('/api/channels/mutes')) return json({ code: 'OK', data: [] })
      return json({ code: 'OK', data: {} })
    }))

    render(<App />)
    for (let i = 0; i < 40 && wsInstances.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(refreshCalled).toBe(true)
    expect(wsInstances.length).toBe(1)
  })

  it('B1-4/N36：server-info 兜底轮询始终每 5 分钟触发（WS 在线时也轮询）', async () => {
    vi.useFakeTimers()
    try {
      setupAuthedMocks()
      vi.stubGlobal('fetch', vi.fn(async (input: any) => {
        const url = String(input)
        if (url.includes('/api/server/info')) return json(SERVER_INFO)
        if (url.includes('/api/channels/mutes')) return json({ code: 'OK', data: [] })
        return json({ code: 'OK', data: {} })
      }))

      const { container } = render(<App />)
      // 驱动启动异步链进入 main（fake timers 下不能用 RTL waitFor）
      for (let i = 0; i < 40; i++) {
        if (container.querySelector('[data-testid="main-layout"]')) break
        await vi.advanceTimersByTimeAsync(50)
      }
      expect(container.querySelector('[data-testid="main-layout"]')).toBeTruthy()
      // uiState.wsConnected = true（WS 在线）：修复前轮询 effect 直接 return（N36 无自愈窗口）
      expect(refreshServerInfoSpy).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
      expect(refreshServerInfoSpy).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
      expect(refreshServerInfoSpy).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
