import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import App from '../renderer/App'
import * as authStore from '@stores/auth/authStore'
import * as channelStore from '@stores/channel/channelStore'
import * as messageStore from '@stores/message/messageStore'
import * as voiceStore from '@stores/voice/voiceStore'
import * as uiStore from '@stores/ui/uiStore'
import * as presenceStore from '@stores/presence/presenceStore'
import * as serverStore from '@stores/server/serverStore'
import { setApiBase, getServerInfo, resetApiCoreForTests } from '@shared/api-core'

vi.mock('@stores/auth/authStore')
vi.mock('@stores/channel/channelStore')
vi.mock('@stores/message/messageStore')
vi.mock('@stores/voice/voiceStore')
vi.mock('@stores/ui/uiStore')
vi.mock('@stores/presence/presenceStore')
vi.mock('@stores/server/serverStore')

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

describe('App', () => {
  const mockToggleMic = vi.fn()
  const mockToggleSpeaker = vi.fn()
  const mockOpenSettings = vi.fn()
  const mockGetServerInfo = vi.mocked(getServerInfo)

  beforeEach(() => {
    vi.clearAllMocks()
    // api-core 的真模块带有可变全局状态（API base 等），跨测试文件共享；
    // 每个用例前重置，避免其它文件残留的 setApiBase 影响本文件的校验流程
    resetApiCoreForTests()
    mockGetServerInfo.mockResolvedValue({
      code: 'OK',
      data: {
        state: 'CLIENT_ACCESS_READY',
        initialized: true,
        name: 'Test Server',
        version: '1.0.0',
        serverUrl: 'https://localhost:8080',
        livekitUrl: 'wss://localhost:7880',
        webVoiceEnabled: true,
        clientAccessEnabled: true,
      },
    } as any)

    // Track registered handlers
    const handlers: Record<string, Function[]> = {}
    const createHandler = (key: string) => (cb: Function) => {
      handlers[key] = handlers[key] || []
      handlers[key].push(cb)
      return () => { handlers[key] = handlers[key].filter((c) => c !== cb) }
    }

    Object.defineProperty(window, 'electronAPI', {
      writable: true,
      value: {
        loadServers: vi.fn(() => Promise.resolve([])),
        loadCreds: vi.fn(() => Promise.resolve({})),
        sendNotification: vi.fn(),
        getScreenShareSources: vi.fn(() => Promise.resolve([])),
        onTrayToggleMic: vi.fn(createHandler('mic')),
        onTrayToggleSpeaker: vi.fn(createHandler('spk')),
        onOpenSettings: vi.fn(createHandler('settings')),
        onGlobalShortcut: vi.fn(createHandler('global')),
        _handlers: handlers,
      },
    })

    vi.mocked(authStore.useAuthStore).mockImplementation((selector?: any) => {
      const state = {
        user: null,
        isAuthenticated: false,
        autoLogin: vi.fn(() => Promise.resolve(false)),
        logout: vi.fn(),
        theme: 'dark',
        setUser: vi.fn(),
      }
      return selector ? selector(state) : state
    })

    const voiceState = {
      leaveVoice: vi.fn(),
      toggleMic: mockToggleMic,
      toggleSpeaker: mockToggleSpeaker,
      // V-01：App 主界面挂载时订阅原生音频状态桥（store 单例被整体 mock，需补该 action）
      initNativeVoiceBridge: vi.fn(() => () => {}),
    }
    vi.mocked(voiceStore.useVoiceStore).mockImplementation((selector?: any) => {
      return selector ? selector(voiceState) : voiceState
    })
    // getState is used directly in App.tsx for IPC handlers
    Object.assign(vi.mocked(voiceStore.useVoiceStore), { getState: () => voiceState })

    const uiState = {
      // A1 状态机（App.tsx 消费）：wsStatus/wsConnected/reconnectNonce + 新 action 三件套
      wsStatus: 'online',
      wsConnected: true,
      reconnectNonce: 0,
      setWsStatus: vi.fn(),
      setReconnectAttempt: vi.fn(),
      resetConnectionState: vi.fn(),
      // 旧布尔对 setter 保留 mock（App.tsx 已不再调用，兼容既有断言）
      setWsConnected: vi.fn(),
      setWsReconnecting: vi.fn(),
      addToast: vi.fn(),
      openSettings: mockOpenSettings,
      // U20：App 层挂载 ConfirmHost（确认对话框宿主），需提供队列与结算 action
      confirmQueue: [],
      resolveConfirm: vi.fn(),
      // M1 顺手批：App 层挂载 InputHost（输入对话框宿主），同上提供队列与结算 action
      inputQueue: [],
      resolveInput: vi.fn(),
      // 2026-12-03 功能开关：App 挂载时调用（夹具补齐，否则 App 渲染即 TypeError）
      initFeatureModules: vi.fn(),
    }
    vi.mocked(uiStore.useUIStore).mockImplementation((selector?: any) => {
      return selector ? selector(uiState) : uiState
    })

    vi.mocked(channelStore.useChannelStore).mockReturnValue({ fetchChannels: vi.fn(), setChannels: vi.fn() } as any)
    // 补全 App.tsx 实际解构的全部 action（T4 加 clearUnread/bumpUnread，T5 加 setFirstUnreadId/clearFirstUnreadAnchor）
    vi.mocked(messageStore.useMessageStore).mockReturnValue({
      addMessage: vi.fn(),
      setUnread: vi.fn(),
      bumpUnread: vi.fn(),
      clearUnread: vi.fn(),
      setFirstUnreadId: vi.fn(),
      clearFirstUnreadAnchor: vi.fn(),
    } as any)
    vi.mocked(presenceStore.usePresenceStore).mockReturnValue({ fetchMembers: vi.fn(), updateMemberStatus: vi.fn() } as any)
    vi.mocked(serverStore.useServerStore).mockReturnValue({ info: null, setInfo: vi.fn(), reset: vi.fn() } as any)
  })

  it('registers all electron IPC listeners on mount', () => {
    render(<App />)
    expect(window.electronAPI?.onTrayToggleMic).toHaveBeenCalled()
    expect(window.electronAPI?.onTrayToggleSpeaker).toHaveBeenCalled()
    expect(window.electronAPI?.onOpenSettings).toHaveBeenCalled()
    expect(window.electronAPI?.onGlobalShortcut).toHaveBeenCalled()
  })

  it('calls toggleMic via global shortcut handler', () => {
    render(<App />)
    const globalCbs = (window.electronAPI as any)._handlers.global
    expect(globalCbs.length).toBeGreaterThan(0)
    globalCbs[0]('toggle-mic')
    expect(mockToggleMic).toHaveBeenCalled()
  })

  it('calls toggleSpeaker via global shortcut handler', () => {
    render(<App />)
    const globalCbs = (window.electronAPI as any)._handlers.global
    expect(globalCbs.length).toBeGreaterThan(0)
    globalCbs[0]('toggle-speaker')
    expect(mockToggleSpeaker).toHaveBeenCalled()
  })

  it('shows server-not-ready view when server is not initialized', async () => {
    mockGetServerInfo.mockResolvedValueOnce({
      code: 'OK',
      data: {
        state: 'UNINITIALIZED',
        initialized: false,
        name: 'Uninitialized',
        adminUrl: 'http://localhost:8081/admin',
      },
    } as any)

    vi.mocked(window.electronAPI?.loadServers).mockResolvedValueOnce([{ id: '1', name: 'Local', url: 'https://localhost:8080' }])

    const { findByText } = render(<App />)
    await findByText(/服务器尚未初始化/)
  })

  // ISSUE-081: server-info 下发 http://…:443（useHttps=false）而用户输入的是 https 时，
  // 客户端不得盲信下发地址，应忽略并继续用用户输入的 https 地址，同时给出提示。
  it('ignores server-info serverUrl with mismatched scheme and keeps the user-entered https URL', async () => {
    mockGetServerInfo.mockResolvedValueOnce({
      code: 'OK',
      data: {
        state: 'CLIENT_ACCESS_READY',
        initialized: true,
        name: 'LAN Server',
        version: '1.0.0',
        // 服务端 useHttps=false 时的典型下发值：明文 http 指向 443
        serverUrl: 'http://192.0.2.10:443',
        livekitUrl: 'wss://192.0.2.10/livekit',
        webVoiceEnabled: true,
        clientAccessEnabled: true,
      },
    } as any)

    // 探测行为：http://…:443 被 nginx 400 拒绝；https 地址可达。
    // getServerInfo 已被 mock，这里的 fetch 只会被 resolveServerBaseUrl 的可达性探测触发。
    const nginx400 = '<html><title>400 The plain HTTP request was sent to HTTPS port</title></html>'
    vi.stubGlobal('fetch', vi.fn((input: any) => {
      const url = String(input)
      if (url.startsWith('http://192.0.2.10:443')) {
        return Promise.resolve(new Response(nginx400, { status: 400 }))
      }
      if (url.startsWith('https://192.0.2.10')) {
        return Promise.resolve(new Response('{"code":"OK","data":{}}', { status: 200 }))
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`))
    }))

    vi.mocked(window.electronAPI?.loadServers).mockResolvedValueOnce([{ id: '1', name: 'LAN', url: 'https://192.0.2.10' }])

    const { findByText } = render(<App />)
    await findByText(/已忽略并继续使用/)

    expect(vi.mocked(setApiBase)).not.toHaveBeenCalledWith('http://192.0.2.10:443')
    expect(vi.mocked(setApiBase)).toHaveBeenCalledWith('https://192.0.2.10')

    vi.unstubAllGlobals()
  })
})
