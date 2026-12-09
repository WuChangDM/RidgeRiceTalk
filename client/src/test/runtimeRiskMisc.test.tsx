/**
 * 运行时风险补测（Misc）— task-33
 *
 * 覆盖：
 * - T-04（High）WS thread_unread_changed 缺 authorId 时，本人回复被客户端误计为未读
 * - T-07（Medium）thread_unread_changed 脏 payload / 缺字段时，能力探测被提前提升为 'new'
 * - G-05（Low）electron.d.ts 的 nativeVoice 声明（onState/onStats）必须有真实消费方
 * - R-02（Medium）CloudFilesPanel 停留期间无自动刷新（源码级钉桩，转正需产品加刷新）
 *
 * 说明：T-04/T-07 的判定逻辑内联在 App.tsx 的 WS onmessage 分发里，无法单独导入，
 * 因此用「全 store mock + App 渲染 + 伪造 WS 消息」验证真实分发路径；
 * 另两条为静态契约断言（G-05 属类型契约；R-02 的运行时验证需真机停留 + 抓包，
 * 单测只能钉住「源码中确实不存在自动刷新触发」这一现状）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, render, cleanup } from '@testing-library/react'

const mocks = vi.hoisted(() => {
  const mk = (initial: Record<string, any>) => {
    const state: Record<string, any> = { ...initial }
    const hook: any = (sel?: (s: any) => any) => (sel ? sel(state) : state)
    hook.getState = () => state
    hook.setState = (patch: any) => {
      const next = typeof patch === 'function' ? patch(state) : patch
      for (const k of Object.keys(next)) state[k] = next[k]
    }
    hook.subscribe = () => () => {}
    return hook
  }
  const fakeWs = {
    readyState: 1,
    onopen: null as any,
    onmessage: null as any,
    onclose: null as any,
    onerror: null as any,
    close: vi.fn(),
    send: vi.fn(),
  }
  return {
    mk,
    fakeWs,
    api: {
      setApiBase: vi.fn(),
      getApiBase: () => 'http://127.0.0.1:18765/api/v1',
      createWS: vi.fn(() => fakeWs),
      getServerInfo: vi.fn(async () => ({ data: { initialized: true, clientAccessEnabled: true, serverUrl: 'http://127.0.0.1:18765' } })),
      resolveServerBaseUrl: vi.fn(async () => 'http://127.0.0.1:18765'),
      ensureFreshTokenForWS: vi.fn(async () => true),
      describeAuthExpiredReason: vi.fn(() => 'token expired'),
      normalizeMessage: vi.fn((m: any) => m),
      getChannels: vi.fn(async () => ({ data: [] })),
      getMembers: vi.fn(async () => ({ data: [] })),
      apiPut: vi.fn(async () => ({ data: {} })),
    },
    authStore: null as any,
    channelStore: null as any,
    messageStore: null as any,
    voiceStore: null as any,
    uiStore: null as any,
    presenceStore: null as any,
    typingStore: null as any,
    serverStore: null as any,
    minigameStore: null as any,
    botStore: null as any,
    scheduleStore: null as any,
    emojiStore: null as any,
    muteStore: null as any,
    bumpThreadUnread: null as any,
    setThreadUnreadCount: null as any,
    getThreadUnreadCapability: null as any,
    noteThreadUnreadCapabilityFromUnread: null as any,
    resetThreadUnreadCapabilityForTest: null as any,
    noteThreadUnreadSupported: null as any,
  }
})

vi.mock('@shared/api-core', () => mocks.api)
vi.mock('@stores/auth/authStore', () => ({
  useAuthStore: (mocks.authStore = mocks.mk({
    user: { id: 'u1', displayName: 'U1' },
    isAuthenticated: true,
    autoLogin: vi.fn(async () => true),
    logout: vi.fn(),
    theme: 'dark',
  })),
}))
vi.mock('@stores/channel/channelStore', () => ({
  useChannelStore: (mocks.channelStore = mocks.mk({
    channels: [],
    activeChannelId: 'ch-1',
    fetchChannels: vi.fn(async () => {}),
  })),
}))
vi.mock('@stores/message/messageStore', () => {
  const bump = vi.fn()
  const setCnt = vi.fn()
  mocks.bumpThreadUnread = bump
  mocks.setThreadUnreadCount = setCnt
  return {
    useMessageStore: (mocks.messageStore = mocks.mk({
      addMessage: vi.fn(),
      setUnread: vi.fn(),
      bumpUnread: vi.fn(),
      clearUnread: vi.fn(),
      setFirstUnreadId: vi.fn(),
      clearFirstUnreadAnchor: vi.fn(),
      unreadMap: {},
      unread: {},
      firstUnreadMap: {},
      messages: {},
      bumpThreadUnread: bump,
      setThreadUnreadCount: setCnt,
      setThreadUnreads: vi.fn(),
      loadThreadNewCount: vi.fn(),
      threadNewCount: {},
      threadUnreads: {},
    })),
  }
})
vi.mock('@stores/voice/voiceStore', () => ({
  useVoiceStore: (mocks.voiceStore = mocks.mk({
    voiceChannelId: null,
    leaveVoice: vi.fn(),
    handleScreenshareState: vi.fn(),
    isInVoiceRoom: false,
    status: 'idle',
    muted: false,
    sfuMode: null,
    microphoneEnabled: false,
    deafened: false,
    screensharing: false,
    initNativeVoiceBridge: vi.fn(() => () => {}),
    setConnectionLatency: vi.fn(),
  })),
}))
vi.mock('@stores/ui/uiStore', () => ({
  useUIStore: (mocks.uiStore = mocks.mk({
    wsConnected: true,
    wsStatus: 'online',
    reconnectNonce: 0,
    setWsStatus: vi.fn(),
    setReconnectAttempt: vi.fn(),
    resetConnectionState: vi.fn(),
    addToast: vi.fn(),
    currentView: 'main',
    setCurrentView: vi.fn(),
    modalOpen: false,
    setModalOpen: vi.fn(),
    serverUrlMismatch: null,
    setServerUrlMismatch: vi.fn(),
    clearServerUrlMismatch: vi.fn(),
    unreadDmMap: {},
    setUnreadDm: vi.fn(),
    clearUnreadDm: vi.fn(),
    settingsOpen: false,
    setSettingsOpen: vi.fn(),
  })),
}))
vi.mock('@stores/presence/presenceStore', () => ({
  usePresenceStore: (mocks.presenceStore = mocks.mk({
    members: [],
    fetchMembers: vi.fn(async () => {}),
    updateMemberStatus: vi.fn(),
  })),
}))
vi.mock('@stores/typing/typingStore', () => ({
  useTypingStore: (mocks.typingStore = mocks.mk({ markTyping: vi.fn(), prune: vi.fn() })),
}))
vi.mock('@stores/server/serverStore', () => ({
  useServerStore: (mocks.serverStore = mocks.mk({
    info: null,
    refreshing: false,
    setInfo: vi.fn(),
    reset: vi.fn(),
    refreshServerInfo: vi.fn(async () => false),
  })),
}))
vi.mock('@stores/minigame/minigameStore', () => ({
  useMinigameStore: (mocks.minigameStore = mocks.mk({
    currentSession: null,
    gameState: null,
    resubscribe: vi.fn(),
    addSpectator: vi.fn(),
    addPlayer: vi.fn(),
    removePlayer: vi.fn(),
    removeSpectator: vi.fn(),
    reset: vi.fn(),
    setCurrentSession: vi.fn(),
    setGameState: vi.fn(),
  })),
}))
vi.mock('@stores/minigame/authoritative', () => ({
  refreshMinigameState: vi.fn(async () => null),
  parseStatePayload: vi.fn(() => null),
}))
vi.mock('@stores/bot/botStore', () => ({
  useBotStore: (mocks.botStore = mocks.mk({ botChannelId: null, applyBotStatus: vi.fn(), botQueue: [] })),
}))
vi.mock('@stores/schedule/scheduleStore', () => ({
  useScheduleStore: (mocks.scheduleStore = mocks.mk({ applyInviteUpdated: vi.fn(), applyInviteResponded: vi.fn() })),
}))
vi.mock('@stores/emoji/emojiStore', () => ({
  useEmojiStore: (mocks.emojiStore = mocks.mk({
    loadEmojis: vi.fn(async () => {}),
    reset: vi.fn(),
    resubscribe: vi.fn(),
    applyEmojiBroadcast: vi.fn(),
  })),
}))
vi.mock('@stores/channel/muteStore', () => ({
  useMuteStore: (mocks.muteStore = mocks.mk({ mutes: {}, fetchMutes: vi.fn(async () => {}) })),
}))

// 让真实能力模块可用，同时便于重置
vi.mock('@lib/threadUnreadCapability', async (importOriginal) => {
  const real = await importOriginal<typeof import('../renderer/lib/threadUnreadCapability')>()
  mocks.getThreadUnreadCapability = real.getThreadUnreadCapability
  mocks.noteThreadUnreadCapabilityFromUnread = real.noteThreadUnreadCapabilityFromUnread
  mocks.resetThreadUnreadCapabilityForTest = real.resetThreadUnreadCapabilityForTest
  mocks.noteThreadUnreadSupported = real.noteThreadUnreadSupported
  return real
})

vi.mock('@components/TitleBar', () => ({ default: () => <div data-testid="titlebar" /> }))
vi.mock('@components/UpdateNotification', () => ({ default: () => null }))
vi.mock('@components/LoadingScreen', () => ({ default: () => <div>loading</div> }))
vi.mock('@components/ServerSelectScreen', () => ({ default: () => <div>server-select</div> }))
vi.mock('@pages/Auth/AuthScreen', () => ({ default: () => <div>auth</div> }))
vi.mock('@pages/MainLayout/MainLayout', () => ({ default: () => <div data-testid="main-layout" /> }))
vi.mock('@components/ui/UiDialog', () => ({ UiDialog: ({ children }: any) => <div>{children}</div> }))
vi.mock('@components/ui/ConfirmDialog', () => ({ ConfirmHost: () => null }))
vi.mock('@components/ui/InputDialog', () => ({ InputHost: () => null }))

import App from '../renderer/App'

async function renderLoggedInApp() {
  ;(window as any).electronAPI = {
    loadServers: vi.fn(async () => [{ id: 's1', name: 'srv', url: 'http://127.0.0.1:18765' }]),
    loadNotifySettings: vi.fn(async () => null),
    setBadgeCount: vi.fn(),
    traySetUnread: vi.fn(),
    traySetState: vi.fn(),
    onUpdateAvailable: vi.fn(() => () => {}),
    onUpdateDownloaded: vi.fn(() => () => {}),
  }
  render(<App />)
  // boot: loadServers → getServerInfo → autoLogin → main
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
  await act(async () => {
    await Promise.resolve()
  })
}

function wsMessage(type: string, payload: any) {
  act(() => {
    mocks.fakeWs.onmessage?.({ data: JSON.stringify({ type, payload }) })
  })
}

describe('运行时风险补测 · Misc（task-33）', () => {
  beforeEach(() => {
    mocks.resetThreadUnreadCapabilityForTest?.()
    mocks.bumpThreadUnread?.mockClear()
    mocks.setThreadUnreadCount?.mockClear()
    mocks.fakeWs.onmessage = null
    mocks.fakeWs.onopen = null
  })
  afterEach(() => {
    cleanup()
    delete (window as any).electronAPI
    mocks.resetThreadUnreadCapabilityForTest?.()
  })

  // T-04（High）：账号 A 自己发的线程回复，客户端若收到缺 authorId 的事件（旧服务端/异常
  // 路径）会走 `!authorId || authorId !== selfId` 分支被计为未读，打开线程前胶囊出现幽灵计数。
  // 期望：无法证明「他人」时不计数（保守）。
  it.fails('T-04 缺 authorId 的线程未读事件不应把本人回复计为新未读（修复后转正）', async () => {
    await renderLoggedInApp()
    await act(async () => {
      mocks.fakeWs.onopen?.()
    })
    wsMessage('thread_unread_changed', { channelId: 'ch-1', parentId: 'p1', messageId: 'r-own', delta: 1 })
    expect(mocks.bumpThreadUnread).not.toHaveBeenCalled()
  })

  // T-07（Medium）：thread_unread_changed 脏 payload（缺 parentId）当前先执行
  // noteThreadUnreadSupported() 再做字段校验 → 能力被错误提升为 'new'，之后客户端会对
  // 不支持线程未读的旧服务端发送 mark-read（无效请求 + 本地误清零）。
  // 期望：只有合法 payload 才算能力证据。
  it.fails('T-07 脏 thread_unread_changed payload 不应把服务端能力提升为 new（修复后转正）', async () => {
    expect(mocks.getThreadUnreadCapability()).toBe('unknown')
    await renderLoggedInApp()
    await act(async () => {
      mocks.fakeWs.onopen?.()
    })
    wsMessage('thread_unread_changed', { channelId: 'ch-1' })
    expect(mocks.getThreadUnreadCapability()).not.toBe('new')
  })

  // G-05（Low）：electron.d.ts 声明了 nativeVoice.onState/onStats；若渲染层无消费方，
  // 声明即成死契约。V-01 修复后由 initNativeVoiceBridge 消费，此用例防回退。
  it('G-05 electron.d.ts 的 nativeVoice onState/onStats 必须存在真实消费方（回归守卫）', () => {
    const dts = readFileSync(resolve(__dirname, '../renderer/electron.d.ts'), 'utf8')
    expect(dts).toContain('onState')
    expect(dts).toContain('onStats')

    const storeSrc = readFileSync(resolve(__dirname, '../renderer/stores/voice/voiceStore.ts'), 'utf8')
    const bridge = storeSrc.slice(storeSrc.indexOf('initNativeVoiceBridge'))
    expect(bridge).toMatch(/onState\s*\(/)
    expect(bridge).toMatch(/onStats\s*\(/)
  })

  // R-02（Medium）：云文件面板挂载后只在初次拉取，长时间停留/切回不自动刷新，
  // 他人删除/共享变更不实时可见（需手动切页）。运行时验证在 R2 真机（停留 5min + 抓包），
  // 单测钉住「源码中确实不存在自动刷新触发」这一现状；产品补齐后此用例转正。
  it.fails('R-02 CloudFilesPanel 停留期间应自动刷新，当前无任何刷新触发（修复后转正）', () => {
    const src = readFileSync(resolve(__dirname, '../renderer/components/CloudFilesPanel.tsx'), 'utf8')
    const hasAutoRefresh =
      /setInterval\s*\(/.test(src) || /visibilitychange/.test(src) || /addEventListener\('focus'/.test(src)
    expect(hasAutoRefresh).toBe(true)
  })
})
