import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import RemoteAssistPanel from '@components/RemoteAssistPanel'
import { resetAssistShareState, stopAssistShare } from '@lib/remoteAssistShare'
// 事件名取自 LiveKit 常量本身（RoomEvent 的值是 camelCase 字符串，
// 例如 RoomEvent.TrackSubscribed === 'trackSubscribed'）。替身房间按同一批
// 常量注册/派发，避免测试里手写事件名与真实实现悄悄对不上。
import { RoomEvent } from 'livekit-client'

// X-2 远程协助「画面回传」（DES-2026-0912-07）接线测试：
//   1) 授权模型 screen 字段的向后兼容（缺省 = false = 老行为盲操作）；
//   2) 被控端发布：仅在本人授权且 screen=true 时启动原生共享，且不依赖语音频道；
//   3) 被控端终止（结束会话 / 停止画面回传 / ESC / 卸载）时画面发布被停止；
//   4) 控制端轻量 viewer 的订阅过滤、模式切换与清理；
//   5) 画面链路失败一律降级为盲操作，不阻断控制会话。

// ───── viewer 模块替身（面板用例要断言「面板是否创建/连接/断开/切换 viewer」，
//        需要替身；viewer 自身的订阅过滤逻辑另用真实实现测，见文件末尾） ─────
const viewerMock = {
  instances: [] as any[],
  connectResult: { ok: true } as { ok: boolean; reason?: string },
}

vi.mock('@lib/remoteAssistViewer', async (importOriginal) => {
  const actual = await importOriginal<any>()
  class MockRemoteAssistViewer {
    disconnect = vi.fn()
    attach = vi.fn()
    setMode = vi.fn()
    isConnected = vi.fn(() => viewerMock.connectResult.ok)
    connect = vi.fn(async () => {
      const res = viewerMock.connectResult
      this.isConnected = vi.fn(() => res.ok)
      return res
    })
    constructor(public opts?: any) {
      viewerMock.instances.push(this)
    }
  }
  return { ...actual, RemoteAssistViewer: MockRemoteAssistViewer }
})

// 其余 api-core 导出保留真实实现，仅替身取 token 的接口
vi.mock('@shared/api-core', async (importOriginal) => {
  const actual = await importOriginal<any>()
  return {
    ...actual,
    apiGet: vi.fn(),
    apiPost: vi.fn(),
    getVoiceToken: vi.fn(async () => ({
      code: 'OK',
      data: { token: 'lk-token', livekitUrl: 'wss://lk.example', room: 'rrt-room-ch-1', expiresIn: 480 },
    })),
  }
})
import { apiGet, apiPost } from '@shared/api-core'

vi.mock('@stores/channel/channelStore', () => ({
  useChannelStore: (sel?: any) => {
    const state = { activeChannelId: 'ch-1' }
    return sel ? sel(state) : state
  },
}))
vi.mock('@stores/presence/presenceStore', () => ({
  usePresenceStore: (sel?: any) => {
    const state = {
      members: [
        { userId: 'user-req', username: '请求者', status: 'online' },
        { userId: 'user-target', username: '被控者', status: 'online' },
      ],
    }
    return sel ? sel(state) : state
  },
}))
// 本端固定为「被控者」（user-target），便于驱动被控端路径。
vi.mock('@stores/auth/authStore', () => ({
  useAuthStore: Object.assign(
    (sel: any) => sel({ user: { id: 'user-target', username: '被控者', displayName: '被控者' } }),
    { getState: () => ({ user: { id: 'user-target', username: '被控者', displayName: '被控者' } }) },
  ),
}))
vi.mock('@stores/server/serverStore', () => ({
  useServerStore: Object.assign(
    (sel?: any) => {
      const state = { info: { livekitUrl: 'wss://lk.example' } }
      return sel ? sel(state) : state
    },
    { getState: () => ({ info: { livekitUrl: 'wss://lk.example' } }) },
  ),
}))

function mockElectron() {
  const nativeScreenshare = {
    getCapability: vi.fn().mockResolvedValue({ ok: true, capability: 'hardware' }),
    startNativeShare: vi.fn().mockResolvedValue({ ok: true, backend: 'hardware' }),
    stopNativeShare: vi.fn().mockResolvedValue({ ok: true }),
    rendererLog: vi.fn(),
  }
  const rc = {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    move: vi.fn().mockResolvedValue(undefined),
    button: vi.fn().mockResolvedValue(undefined),
    scroll: vi.fn().mockResolvedValue(undefined),
    keyEvent: vi.fn().mockResolvedValue(undefined),
    onEnded: vi.fn().mockReturnValue(() => {}),
  }
  ;(window as any).electronAPI = { nativeScreenshare, remoteControl: rc }
  return { nativeScreenshare, rc }
}

function dispatch(type: string, payload: any) {
  window.dispatchEvent(new CustomEvent('rrt:remote_assist', { detail: { type, payload } }))
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function incomingRequest(permissions: any) {
  dispatch('remote_assist_request', {
    sessionId: 'sess-1',
    requesterId: 'user-req',
    channelId: 'ch-1',
    permissions,
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
  })
  await waitFor(() => expect(screen.getByText('授权')).toBeInTheDocument())
}

describe('RemoteAssistPanel X-2 授权模型向后兼容', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    viewerMock.instances = []
    viewerMock.connectResult = { ok: true }
    resetAssistShareState()
    ;(apiGet as any).mockResolvedValue({ code: 'OK', data: { sessions: [] } })
    ;(apiPost as any).mockResolvedValue({ code: 'OK', data: {} })
  })
  afterEach(async () => {
    // 测试间清理原生发布的模块级状态（组件卸载后仍可能残留簿记）
    await stopAssistShare()
  })

  it('旧请求载荷（无 screen 字段）按 screen=false 处理：不启动画面回传', async () => {
    const { nativeScreenshare } = mockElectron()
    render(<RemoteAssistPanel />)
    await incomingRequest({ mouse: true, keyboard: true }) // 无 screen（旧客户端/旧服务端）

    // 弹窗不得出现画面授权警示
    expect(screen.queryByText(/对方将看到你的屏幕/)).not.toBeInTheDocument()
    expect(screen.getByText(/请求权限：鼠标、键盘/)).toBeInTheDocument()

    fireEvent.click(screen.getByText('授权'))
    await waitFor(() => expect(screen.getByText('终止受控')).toBeInTheDocument())

    await sleep(50)
    expect(nativeScreenshare.getCapability).not.toHaveBeenCalled()
    expect(nativeScreenshare.startNativeShare).not.toHaveBeenCalled()
    // 老行为保留：被控端视图不显示画面横幅，也不是「未开启」提示
    expect(screen.queryByText('你的屏幕正在被回传')).not.toBeInTheDocument()
    expect(screen.queryByText('画面回传未开启（对方只能盲操作）')).not.toBeInTheDocument()
  })

  it('请求含 screen=true：弹窗明示「对方将看到你的屏幕」，授权后才启动', async () => {
    const { nativeScreenshare } = mockElectron()
    render(<RemoteAssistPanel />)
    await incomingRequest({ mouse: true, keyboard: false, screen: true })

    expect(screen.getByText(/对方将看到你的屏幕/)).toBeInTheDocument()
    expect(screen.getByText(/请求权限：鼠标、屏幕画面/)).toBeInTheDocument()
    // 未点授权前绝不允许开始采集
    expect(nativeScreenshare.startNativeShare).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('授权'))
    await waitFor(() => expect(nativeScreenshare.startNativeShare).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('你的屏幕正在被回传')).toBeInTheDocument())

    // 发布参数：虚身份 {uid}:share、会话 channelId 对应的房间、不搬音频
    const args = nativeScreenshare.startNativeShare.mock.calls[0][0]
    expect(args.identity).toBe('user-target:share')
    expect(args.room).toBe('rrt-room-ch-1')
    expect(args.shareAudio).toBe(false)
    expect(args.token).toBe('lk-token')
  })

  it('被控端「拒绝」不启动画面回传', async () => {
    const { nativeScreenshare } = mockElectron()
    render(<RemoteAssistPanel />)
    await incomingRequest({ mouse: true, screen: true })

    fireEvent.click(screen.getByText('拒绝'))
    await sleep(50)
    expect(nativeScreenshare.startNativeShare).not.toHaveBeenCalled()
  })

  it('刷新恢复：已授权会话的 screen=false 不重启画面回传', async () => {
    const { nativeScreenshare } = mockElectron()
    ;(apiGet as any).mockResolvedValue({
      code: 'OK',
      data: {
        sessions: [
          {
            id: 'sess-restore',
            requesterId: 'user-req',
            targetId: 'user-target',
            channelId: 'ch-1',
            status: 'authorized',
            permissions: { mouse: true, keyboard: false }, // 旧行：无 screen
            expiresAt: '',
            createdAt: '',
          },
        ],
      },
    })
    render(<RemoteAssistPanel />)
    await waitFor(() => expect(screen.getByText('终止受控')).toBeInTheDocument())
    await sleep(50)
    expect(nativeScreenshare.startNativeShare).not.toHaveBeenCalled()
  })
})

describe('RemoteAssistPanel X-2 被控端画面回传生命周期', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    viewerMock.instances = []
    viewerMock.connectResult = { ok: true }
    resetAssistShareState()
    ;(apiGet as any).mockResolvedValue({ code: 'OK', data: { sessions: [] } })
    ;(apiPost as any).mockResolvedValue({ code: 'OK', data: {} })
  })
  afterEach(async () => {
    await stopAssistShare()
  })

  async function becomeControlledWithScreen(permissions: any = { mouse: true, screen: true }) {
    const mocks = mockElectron()
    render(<RemoteAssistPanel />)
    await incomingRequest(permissions)
    fireEvent.click(screen.getByText('授权'))
    await waitFor(() => expect(screen.getByText('你的屏幕正在被回传')).toBeInTheDocument())
    return mocks
  }

  it('「停止画面回传」只停画面：会话与控制权限保留', async () => {
    const { nativeScreenshare, rc } = await becomeControlledWithScreen()

    fireEvent.click(screen.getByText('停止画面回传'))
    await waitFor(() => expect(nativeScreenshare.stopNativeShare).toHaveBeenCalledTimes(1))

    // 会话仍在：被控视图保留、nut.js 控制会话未被停
    expect(screen.getByText('终止受控')).toBeInTheDocument()
    expect(screen.getByText('画面回传未开启（对方只能盲操作）')).toBeInTheDocument()
    expect(rc.stop).not.toHaveBeenCalled()
    expect(apiPost).not.toHaveBeenCalledWith(expect.stringContaining('/end'))
  })

  it('停止后可由被控端点「开启画面回传」重新启动', async () => {
    const { nativeScreenshare } = await becomeControlledWithScreen()

    fireEvent.click(screen.getByText('停止画面回传'))
    await waitFor(() => expect(nativeScreenshare.stopNativeShare).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByText('开启画面回传'))
    await waitFor(() => expect(nativeScreenshare.startNativeShare).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByText('你的屏幕正在被回传')).toBeInTheDocument())
  })

  it('结束会话（终止受控）会同时停画面回传与主进程控制', async () => {
    const { nativeScreenshare, rc } = await becomeControlledWithScreen()

    fireEvent.click(screen.getByText('终止受控'))
    await waitFor(() => expect(nativeScreenshare.stopNativeShare).toHaveBeenCalledTimes(1))
    expect(rc.stop).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByText('你的屏幕正在被回传')).not.toBeInTheDocument())
  })

  it('ESC 紧急终止（remote-control:ended）会停画面回传', async () => {
    const { nativeScreenshare, rc } = await becomeControlledWithScreen()
    // 主进程 ESC 快捷键终止回调
    const onEndedCb = rc.onEnded.mock.calls[0][0]
    onEndedCb('escape')

    await waitFor(() => expect(nativeScreenshare.stopNativeShare).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByText('你的屏幕正在被回传')).not.toBeInTheDocument())
  })

  it('对方结束会话（remote_assist_end）会停画面回传', async () => {
    const { nativeScreenshare } = await becomeControlledWithScreen()

    dispatch('remote_assist_end', { sessionId: 'sess-1', reason: 'user_ended' })
    await waitFor(() => expect(nativeScreenshare.stopNativeShare).toHaveBeenCalledTimes(1))
  })

  it('组件卸载会停画面回传（避免原生发布连接悬挂）', async () => {
    const { nativeScreenshare } = mockElectron()
    const { unmount } = render(<RemoteAssistPanel />)
    await incomingRequest({ mouse: true, screen: true })
    fireEvent.click(screen.getByText('授权'))
    await waitFor(() => expect(nativeScreenshare.startNativeShare).toHaveBeenCalledTimes(1))

    unmount()
    await waitFor(() => expect(nativeScreenshare.stopNativeShare).toHaveBeenCalledTimes(1))
  })

  it('编码探针不可用：降级为无画面但会话继续，不抛错', async () => {
    const { nativeScreenshare } = mockElectron()
    nativeScreenshare.getCapability.mockResolvedValue({ ok: true, capability: 'none' })
    render(<RemoteAssistPanel />)
    await incomingRequest({ mouse: true, screen: true })

    fireEvent.click(screen.getByText('授权'))
    await waitFor(() => expect(screen.getByText(/画面回传未启动/)).toBeInTheDocument())
    // 会话与控制通道不受影响
    expect(screen.getByText('终止受控')).toBeInTheDocument()
    expect(nativeScreenshare.startNativeShare).not.toHaveBeenCalled()
    expect(screen.getByText('画面回传未开启（对方只能盲操作）')).toBeInTheDocument()
  })

  it('原生发布失败：同样降级且不回退 Chromium', async () => {
    const { nativeScreenshare } = mockElectron()
    nativeScreenshare.startNativeShare.mockResolvedValue({ ok: false, reason: 'publish start failed' })
    render(<RemoteAssistPanel />)
    await incomingRequest({ mouse: true, screen: true })

    fireEvent.click(screen.getByText('授权'))
    await waitFor(() => expect(screen.getByText(/画面回传未启动/)).toBeInTheDocument())
    expect(nativeScreenshare.startNativeShare).toHaveBeenCalledTimes(1)
    expect(screen.getByText('终止受控')).toBeInTheDocument()
  })

  it('桌面端缺少原生屏幕共享模块时降级（不崩）', async () => {
    ;(window as any).electronAPI = { remoteControl: { start: vi.fn(), stop: vi.fn(), onEnded: vi.fn(() => () => {}) } }
    render(<RemoteAssistPanel />)
    await incomingRequest({ mouse: true, screen: true })

    fireEvent.click(screen.getByText('授权'))
    await waitFor(() => expect(screen.getByText(/画面回传未启动/)).toBeInTheDocument())
    expect(screen.getByText('终止受控')).toBeInTheDocument()
  })
})

describe('RemoteAssistPanel X-2 控制端画面订阅', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    viewerMock.instances = []
    viewerMock.connectResult = { ok: true }
    resetAssistShareState()
    ;(apiGet as any).mockResolvedValue({ code: 'OK', data: { sessions: [] } })
    ;(apiPost as any).mockResolvedValue({ code: 'OK', data: {} })
    mockElectron()
  })

  // 本端 user-target 是"被控者"，因此用 requesterId=self 构造「本端为控制端」的会话
  function authorizeAsRequester(permissions: any) {
    dispatch('remote_assist_authorize', {
      sessionId: 'sess-ctl',
      requesterId: 'user-target', // 本端 id
      targetId: 'user-req',
      channelId: 'ch-1',
      permissions,
    })
  }

  it('screen=true：进入 controlling 后建立 viewer 连接并渲染 video', async () => {
    render(<RemoteAssistPanel />)
    authorizeAsRequester({ mouse: true, screen: true })

    await waitFor(() => expect(viewerMock.instances.length).toBe(1))
    const viewer = viewerMock.instances[0]
    await waitFor(() => expect(viewer.connect).toHaveBeenCalledWith('ch-1'))
    expect(screen.getByTestId('remote-assist-video')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('画面已连接')).toBeInTheDocument())
    // 会话结束后必须拆除订阅
    dispatch('remote_assist_end', { sessionId: 'sess-ctl', reason: 'user_ended' })
    await waitFor(() => expect(viewer.disconnect).toHaveBeenCalled())
  })

  it('screen=false：不建立 viewer，保持盲操作（无 video）', async () => {
    render(<RemoteAssistPanel />)
    authorizeAsRequester({ mouse: true, keyboard: true })

    await waitFor(() => expect(screen.getByText('结束会话')).toBeInTheDocument())
    await sleep(50)
    expect(viewerMock.instances.length).toBe(0)
    expect(screen.queryByTestId('remote-assist-video')).not.toBeInTheDocument()
  })

  it('viewer 连接失败：提示降级但仍可继续控制', async () => {
    viewerMock.connectResult = { ok: false, reason: '连接画面房间失败' }
    render(<RemoteAssistPanel />)
    authorizeAsRequester({ mouse: true, screen: true })

    await waitFor(() => expect(screen.getByText(/画面不可用/)).toBeInTheDocument())
    expect(screen.getByText('结束会话')).toBeInTheDocument()
    // 控制区仍在，控制事件仍可发送
    const area = screen.getByLabelText(/远程控制区域/)
    fireEvent.mouseDown(area, { clientX: 50, clientY: 50, button: 0 })
    expect((window as any).rrtSendWS).toBeUndefined() // 未注入 WS helper 时不崩
  })

  it('画质/流畅切换调用 viewer.setMode', async () => {
    render(<RemoteAssistPanel />)
    authorizeAsRequester({ mouse: true, screen: true })
    await waitFor(() => expect(viewerMock.instances.length).toBe(1))
    const viewer = viewerMock.instances[0]

    fireEvent.click(screen.getByText('流畅'))
    await waitFor(() => expect(viewer.setMode).toHaveBeenCalledWith('smooth'))
    fireEvent.click(screen.getByText('画质'))
    await waitFor(() => expect(viewer.setMode).toHaveBeenCalledWith('quality'))
  })
})

// ───── viewer 自身行为（不经过组件，使用真实实现） ─────
// 注意：文件上方的 vi.mock 把 `@lib/remoteAssistViewer` 的导出换成了替身类
// （面板用例需要它来断言「面板是否创建/连接/断开/切换 viewer」）。但 viewer 的
// **订阅过滤与清理**逻辑必须测真实实现——替身类既没有 getMode，也没有按模式过滤
// 双轨、按 TrackUnsubscribed 清空 video 的行为；给替身补方法等于在测替身本身。
// 因此下面用 vi.importActual 取回未被替换的真实类。
let realViewerModule: typeof import('@lib/remoteAssistViewer') | null = null
async function realViewerClass(): Promise<typeof import('@lib/remoteAssistViewer')['RemoteAssistViewer']> {
  if (!realViewerModule) {
    realViewerModule = await vi.importActual<typeof import('@lib/remoteAssistViewer')>('@lib/remoteAssistViewer')
  }
  return realViewerModule.RemoteAssistViewer
}

describe('RemoteAssistViewer 订阅过滤与清理', () => {
  // 极简 LiveKit 替身：只实现断言所需的事件注册/派发与连接生命周期
  class FakeRoom {
    handlers = new Map<string, Set<Function>>()
    connectedWith: any = null
    disconnect = vi.fn(() => this.emit(RoomEvent.Disconnected))
    on = vi.fn((evt: string, fn: Function) => {
      if (!this.handlers.has(evt)) this.handlers.set(evt, new Set())
      this.handlers.get(evt)!.add(fn)
      return this
    })
    off = vi.fn((evt: string, fn: Function) => {
      this.handlers.get(evt)?.delete(fn)
      return this
    })
    emit(evt: string, ...args: any[]) {
      this.handlers.get(evt)?.forEach((fn) => fn(...args))
    }
    connect = vi.fn(async (url: string, token: string) => {
      this.connectedWith = { url, token }
      return this
    })
    remoteParticipants = new Map()
  }

  function makeTrack(name = 'screen-quality') {
    const mst = {} as MediaStreamTrack
    return {
      kind: 'video',
      sid: 'TR_' + name,
      mediaStreamTrack: mst,
      attachedTo: null as any,
      attach(el?: any) {
        if (el) this.attachedTo = el
        return el
      },
      detach: vi.fn(),
    }
  }

  function makePublication(trackName: string, source = 'screen_share') {
    return { trackName, source, setSubscribed: vi.fn() }
  }

  it('connect 使用 {uid}:share 虚身份与重写后的 URL，订阅当前模式的轨并挂到 video', async () => {
    const RemoteAssistViewer = await realViewerClass()
    const rooms: FakeRoom[] = []
    const tokenCalls: Array<{ channelId: string; identity: string }> = []
    const video: any = { srcObject: null, play: vi.fn(() => Promise.resolve()) }
    const viewer = new RemoteAssistViewer({
      mode: 'quality',
      deps: {
        createRoom: () => {
          const r = new FakeRoom()
          rooms.push(r)
          return r as any
        },
        currentUserId: () => 'me-1',
        fetchToken: async (channelId, identity) => {
          tokenCalls.push({ channelId, identity })
          return { token: 'tk', url: 'wss://lk.example', room: 'rrt-room-ch-1', identity }
        },
      },
    })
    viewer.attach(video)

    const res = await viewer.connect('ch-1')
    expect(res.ok).toBe(true)
    // 虚身份必须是「本人 + :share」：服务端 validateVirtualIdentity 只放行本人后缀，
    // 且 webhook 的 isVirtualIdentity 会把它过滤掉（不计参与者、不触发出入音效）。
    expect(tokenCalls).toEqual([{ channelId: 'ch-1', identity: 'me-1:share' }])
    expect(rooms[0].connectedWith).toEqual({ url: 'wss://lk.example', token: 'tk' })
    expect(viewer.isConnected()).toBe(true)

    // 当前模式轨 → 挂载
    const wanted = makeTrack('screen-quality')
    rooms[0].emit(RoomEvent.TrackSubscribed, wanted, makePublication('screen-quality'), {})
    expect(viewer.getActiveTrackName()).toBe('screen-quality')
    expect(wanted.attachedTo).toBe(video)
    // 画面必须真的挂到 <video> 上（attach 未填 srcObject 时由 mediaStreamTrack 兜底）
    expect(video.srcObject).not.toBeNull()

    // 另一条轨 → 退订且不挂载
    const other = makeTrack('screen-smooth')
    const otherPub = makePublication('screen-smooth')
    rooms[0].emit(RoomEvent.TrackSubscribed, other, otherPub, {})
    expect(otherPub.setSubscribed).toHaveBeenCalledWith(false)
    expect(other.attachedTo).toBeNull()
    expect(viewer.getActiveTrackName()).toBe('screen-quality')
  })

  it('setMode 切换后重新订阅目标轨并替换 video 上的媒体流', async () => {
    const RemoteAssistViewer = await realViewerClass()
    const rooms: FakeRoom[] = []
    const video: any = { srcObject: null, play: vi.fn(() => Promise.resolve()) }
    const viewer = new RemoteAssistViewer({
      deps: {
        createRoom: () => {
          const r = new FakeRoom()
          rooms.push(r)
          return r as any
        },
        currentUserId: () => 'me-1',
        fetchToken: async () => ({ token: 'tk', url: 'wss://lk.example', room: 'rrt-room-ch-1' }),
      },
    })
    viewer.attach(video)
    await viewer.connect('ch-1')

    const quality = makeTrack('screen-quality')
    rooms[0].emit(RoomEvent.TrackSubscribed, quality, makePublication('screen-quality'), {})
    expect(viewer.getActiveTrackName()).toBe('screen-quality')

    viewer.setMode('smooth')
    // 切换瞬间清掉当前轨（等 smooth 轨到达再挂）
    expect(viewer.getActiveTrackName()).toBeNull()
    expect(video.srcObject).toBeNull()

    const smooth = makeTrack('screen-smooth')
    rooms[0].emit(RoomEvent.TrackSubscribed, smooth, makePublication('screen-smooth'), {})
    expect(viewer.getActiveTrackName()).toBe('screen-smooth')
    expect(video.srcObject).not.toBeNull()
  })

  it('被控端停止回传（TrackUnsubscribed）后 video 立即清空，不停格在最后一帧', async () => {
    const RemoteAssistViewer = await realViewerClass()
    const rooms: FakeRoom[] = []
    const video: any = { srcObject: null, play: vi.fn(() => Promise.resolve()) }
    const viewer = new RemoteAssistViewer({
      deps: {
        createRoom: () => {
          const r = new FakeRoom()
          rooms.push(r)
          return r as any
        },
        currentUserId: () => 'me-1',
        fetchToken: async () => ({ token: 'tk', url: 'wss://lk.example', room: 'rrt-room-ch-1' }),
      },
    })
    viewer.attach(video)
    await viewer.connect('ch-1')
    const track = makeTrack('screen-quality')
    const pub = makePublication('screen-quality')
    rooms[0].emit(RoomEvent.TrackSubscribed, track, pub, {})
    expect(viewer.getActiveTrackName()).toBe('screen-quality')

    rooms[0].emit(RoomEvent.TrackUnsubscribed, track, pub, {})
    expect(viewer.getActiveTrackName()).toBeNull()
    expect(video.srcObject).toBeNull()
    expect(track.detach).toHaveBeenCalled()
  })

  it('disconnect 拆除轨道、解绑事件并断开房间；重复调用幂等', async () => {
    const RemoteAssistViewer = await realViewerClass()
    const rooms: FakeRoom[] = []
    const video: any = { srcObject: null, play: vi.fn(() => Promise.resolve()) }
    const viewer = new RemoteAssistViewer({
      deps: {
        createRoom: () => {
          const r = new FakeRoom()
          rooms.push(r)
          return r as any
        },
        currentUserId: () => 'me-1',
        fetchToken: async () => ({ token: 'tk', url: 'wss://lk.example', room: 'rrt-room-ch-1' }),
      },
    })
    viewer.attach(video)
    await viewer.connect('ch-1')
    rooms[0].emit(RoomEvent.TrackSubscribed, makeTrack('screen-quality'), makePublication('screen-quality'), {})

    viewer.disconnect()
    expect(viewer.isConnected()).toBe(false)
    expect(viewer.getActiveTrackName()).toBeNull()
    expect(video.srcObject).toBeNull()
    expect(rooms[0].disconnect).toHaveBeenCalledTimes(1)
    expect(rooms[0].off).toHaveBeenCalled()

    viewer.disconnect() // 幂等
    expect(rooms[0].disconnect).toHaveBeenCalledTimes(1)
  })

  it('token 获取失败时 connect 返回失败且不留悬挂房间', async () => {
    const RemoteAssistViewer = await realViewerClass()
    const viewer = new RemoteAssistViewer({
      deps: {
        createRoom: () => new FakeRoom() as any,
        currentUserId: () => 'me-1',
        fetchToken: async () => {
          throw new Error('token 服务不可用')
        },
      },
    })
    const res = await viewer.connect('ch-1')
    expect(res.ok).toBe(false)
    expect(res.reason).toContain('token')
    expect(viewer.isConnected()).toBe(false)
    expect(viewer.getRoom()).toBeNull()
  })

  it('未登录时不建立连接', async () => {
    const RemoteAssistViewer = await realViewerClass()
    const viewer = new RemoteAssistViewer({
      deps: { currentUserId: () => undefined, createRoom: () => new FakeRoom() as any },
    })
    const res = await viewer.connect('ch-1')
    expect(res.ok).toBe(false)
    expect(viewer.getRoom()).toBeNull()
  })

  it('双轨按模式订阅：mode=smooth 时只接受 screen-smooth', async () => {
    const RemoteAssistViewer = await realViewerClass()
    const viewer = new RemoteAssistViewer({ mode: 'smooth' })
    expect(viewer.getMode()).toBe('smooth')

    // 未 connect 时不应有任何房间引用，模式过滤随后由 TrackSubscribed 生效
    const rooms: FakeRoom[] = []
    const filtered = new RemoteAssistViewer({
      mode: 'smooth',
      deps: {
        createRoom: () => {
          const r = new FakeRoom()
          rooms.push(r)
          return r as any
        },
        currentUserId: () => 'me-1',
        fetchToken: async () => ({ token: 'tk', url: 'wss://lk.example', room: 'rrt-room-ch-1' }),
      },
    })
    await filtered.connect('ch-1')
    const video: any = { srcObject: null, play: vi.fn(() => Promise.resolve()) }
    filtered.attach(video)

    // 先到的 quality 轨必须退订，不得挂载
    const quality = makeTrack('screen-quality')
    const qualityPub = makePublication('screen-quality')
    rooms[0].emit(RoomEvent.TrackSubscribed, quality, qualityPub, {})
    expect(qualityPub.setSubscribed).toHaveBeenCalledWith(false)
    expect(quality.attachedTo).toBeNull()
    expect(filtered.getActiveTrackName()).toBeNull()

    // 目标 smooth 轨才挂载
    const smooth = makeTrack('screen-smooth')
    rooms[0].emit(RoomEvent.TrackSubscribed, smooth, makePublication('screen-smooth'), {})
    expect(filtered.getActiveTrackName()).toBe('screen-smooth')
    expect(smooth.attachedTo).toBe(video)
  })
})
