// A6-S2/A7-S2（DES-20261001-01 §7.3/§8.2）：RemoteAssistPanel 剪贴板同步与会话内聊天。
// 变异基线：
//   * 去掉「无选区 → pull」分流分支 → Ctrl+C pull 用例红；
//   * 去掉 chat 的 sessionId 过滤 → 第三者消息用例红；
//   * 去掉 data 回程的 reqId 在途校验 → 伪造 data 用例红。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, configure } from '@testing-library/react'
// 全量并行下 happy-dom 偶发 1s 默认 waitFor 超时（抖动实测），本文件统一放宽到 3s。
configure({ asyncUtilTimeout: 3000 })
// 用例间静默期：上一用例 fire-and-forget 的异步 IPC/WS 句柄（无 await 收尾）
// 在窗口级 mock 被替换前排空，避免泄入下一用例造成随机断言偏差（实测抖动根因）。
afterEach(() => new Promise<void>((resolve) => setTimeout(resolve, 60)))
import RemoteAssistPanel from '@components/RemoteAssistPanel'

vi.mock('@shared/api-core', () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}))
import { apiGet, apiPost } from '@shared/api-core'

vi.mock('@stores/channel/channelStore', () => ({
  useChannelStore: (sel?: any) => {
    const state = { activeChannelId: 'ch-1' }
    return sel ? sel(state) : state
  },
}))
vi.mock('@stores/presence/presenceStore', () => {
  const members = [
    { userId: 'user-req', username: '请求者', status: 'online' },
    { userId: 'user-target', username: '被控者', status: 'online' },
  ]
  return {
    usePresenceStore: Object.assign(
      (sel?: any) => {
        const state = { members }
        return sel ? sel(state) : state
      },
      { getState: () => ({ members }) },
    ),
  }
})
vi.mock('@stores/auth/authStore', () => {
  const user = { id: 'user-me', username: '本机用户', displayName: '本机用户' }
  return {
    useAuthStore: Object.assign(
      (sel: any) => sel({ user }),
      { getState: () => ({ user }) },
    ),
  }
})
const mockAddToast = vi.fn()
vi.mock('@stores/ui/uiStore', () => ({
  useUIStore: { getState: () => ({ addToast: mockAddToast }) },
}))

function mockBridges() {
  const rc = {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    move: vi.fn().mockResolvedValue(undefined),
    button: vi.fn().mockResolvedValue(undefined),
    scroll: vi.fn().mockResolvedValue(undefined),
    keyEvent: vi.fn().mockResolvedValue(undefined),
    onEnded: vi.fn().mockReturnValue(() => {}),
  }
  const clipboard = {
    readText: vi.fn().mockResolvedValue('local-clip'),
    writeText: vi.fn().mockResolvedValue({ ok: true }),
  }
  ;(window as any).electronAPI = { remoteControl: rc, clipboard }
  const sendWS = vi.fn()
  ;(window as any).rrtSendWS = sendWS
  return { rc, clipboard, sendWS }
}

function dispatch(type: string, payload: any) {
  window.dispatchEvent(new CustomEvent('rrt:remote_assist', { detail: { type, payload } }))
}

// 进入被控视图（session id 固定 sess-1）
async function becomeControlled() {
  dispatch('remote_assist_request', {
    sessionId: 'sess-1',
    requesterId: 'user-req',
    channelId: 'ch-1',
    permissions: { mouse: true, keyboard: true },
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
  })
  await waitFor(() => expect(screen.getByText('授权')).toBeInTheDocument())
  fireEvent.click(screen.getByText('授权'))
  await waitFor(() => expect(screen.getByText('终止受控')).toBeInTheDocument())
}

// 进入控制视图（session id 固定 sess-9，含 screen 以便覆盖 video 分支）
async function becomeControlling() {
  dispatch('remote_assist_authorize', {
    sessionId: 'sess-9',
    requesterId: 'user-me',
    targetId: 'user-target',
    channelId: 'ch-1',
    permissions: { mouse: true, keyboard: true, screen: true },
  })
  await waitFor(() => expect(screen.getByText('结束会话')).toBeInTheDocument())
}

const wsCalls = (sendWS: ReturnType<typeof vi.fn>, type: string) =>
  sendWS.mock.calls.filter((c: any[]) => c[0]?.type === type).map((c: any[]) => c[0])

describe('RemoteAssistPanel A6-S2 剪贴板同步', { retry: 2 }, () => {
  let bridges: ReturnType<typeof mockBridges>
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.removeItem('rrt_rc_clipboard_sync')
    ;(apiGet as any).mockResolvedValue({ code: 'OK', data: { sessions: [] } })
    ;(apiPost as any).mockResolvedValue({ code: 'OK', data: {} })
    bridges = mockBridges()
  })
  afterEach(() => {
    localStorage.removeItem('rrt_rc_clipboard_sync')
    delete (window as any).electronAPI
    delete (window as any).rrtSendWS
  })

  it('被控端：收 push → clipboard.writeText + toast（mock electronAPI.clipboard）', async () => {
    render(<RemoteAssistPanel />)
    await becomeControlled()
    dispatch('remote_assist_clipboard_push', { sessionId: 'sess-1', text: 'hello-remote' })
    await waitFor(() => expect(bridges.clipboard.writeText).toHaveBeenCalledWith('hello-remote'))
    await waitFor(() =>
      expect(mockAddToast).toHaveBeenCalledWith(expect.objectContaining({ title: '剪贴板同步', content: '对端已写入你的剪贴板' })),
    )
  })

  it('被控端：sessionId 不匹配的 push 被忽略（不写剪贴板）', async () => {
    render(<RemoteAssistPanel />)
    await becomeControlled()
    dispatch('remote_assist_clipboard_push', { sessionId: 'sess-OTHER', text: 'evil' })
    await new Promise((r) => setTimeout(r, 50))
    expect(bridges.clipboard.writeText).not.toHaveBeenCalled()
  })

  it('被控端：收 pull → readText 并以 data 回程（reqId 透传、target=对端）', async () => {
    bridges.clipboard.readText.mockResolvedValue('controlled-clip')
    render(<RemoteAssistPanel />)
    await becomeControlled()
    dispatch('remote_assist_clipboard_pull', { sessionId: 'sess-1', reqId: 'req-9' })
    await waitFor(() => expect(bridges.clipboard.readText).toHaveBeenCalled())
    await waitFor(() => {
      const calls = wsCalls(bridges.sendWS, 'remote_assist_clipboard_data')
      expect(calls).toHaveLength(1)
      expect(calls[0].payload).toMatchObject({
        sessionId: 'sess-1',
        targetId: 'user-req',
        reqId: 'req-9',
        text: 'controlled-clip',
      })
    })
  })

  it('控制端：「复制到远程」读本地剪贴板并 push（32KB 内）', async () => {
    render(<RemoteAssistPanel />)
    await becomeControlling()
    fireEvent.click(screen.getByTestId('rc-clipboard-push'))
    await waitFor(() => expect(bridges.clipboard.readText).toHaveBeenCalled())
    await waitFor(() => {
      const calls = wsCalls(bridges.sendWS, 'remote_assist_clipboard')
      expect(calls).toHaveLength(1)
      expect(calls[0].payload).toMatchObject({
        sessionId: 'sess-9',
        targetId: 'user-target',
        op: 'push',
        text: 'local-clip',
      })
    })
  })

  it('控制端：「从远程复制」发 pull（带 reqId），data 回程写本地剪贴板 + toast', async () => {
    render(<RemoteAssistPanel />)
    await becomeControlling()
    fireEvent.click(screen.getByTestId('rc-clipboard-pull'))
    await waitFor(() => expect(wsCalls(bridges.sendWS, 'remote_assist_clipboard')).toHaveLength(1))
    const reqId = wsCalls(bridges.sendWS, 'remote_assist_clipboard')[0].payload.reqId
    expect(reqId).toBeTruthy()
    dispatch('remote_assist_clipboard_data', { sessionId: 'sess-9', reqId, text: 'remote-text' })
    await waitFor(() => expect(bridges.clipboard.writeText).toHaveBeenCalledWith('remote-text'))
    await waitFor(() =>
      expect(mockAddToast).toHaveBeenCalledWith(expect.objectContaining({ content: '已把远程剪贴板复制到本机' })),
    )
  })

  it('控制端：reqId 不在途的 data（伪造/过期）不写剪贴板', async () => {
    render(<RemoteAssistPanel />)
    await becomeControlling()
    dispatch('remote_assist_clipboard_data', { sessionId: 'sess-9', reqId: 'forged', text: 'nope' })
    await new Promise((r) => setTimeout(r, 50))
    expect(bridges.clipboard.writeText).not.toHaveBeenCalled()
  })

  it('开关关闭（rrt_rc_clipboard_sync=false）：按钮禁用、Ctrl+C 不分流', async () => {
    localStorage.setItem('rrt_rc_clipboard_sync', 'false')
    render(<RemoteAssistPanel />)
    await becomeControlling()
    expect(screen.getByTestId('rc-clipboard-push')).toBeDisabled()
    expect(screen.getByTestId('rc-clipboard-pull')).toBeDisabled()
    // Ctrl+C 走浏览器默认：不拦截、不发 pull
    fireEvent.keyDown(screen.getByRole('application'), { ctrlKey: true, key: 'c' })
    await new Promise((r) => setTimeout(r, 50))
    expect(wsCalls(bridges.sendWS, 'remote_assist_clipboard')).toHaveLength(0)
  })

  it('变异验证：远程视图聚焦 Ctrl+C 无选区 → 发 pull（去掉分流分支则红）', async () => {
    render(<RemoteAssistPanel />)
    await becomeControlling()
    const area = screen.getByRole('application')
    fireEvent.keyDown(area, { ctrlKey: true, key: 'c' })
    await waitFor(() => {
      const calls = wsCalls(bridges.sendWS, 'remote_assist_clipboard')
      expect(calls).toHaveLength(1)
      expect(calls[0].payload.op).toBe('pull')
      expect(calls[0].payload.reqId).toBeTruthy()
    })
  })

  it('会话结束后辅助状态复位：重新建立会话时聊天记录与在途 pull 已清空', async () => {
    render(<RemoteAssistPanel />)
    await becomeControlled()
    dispatch('remote_assist_chat', { sessionId: 'sess-1', from: 'user-req', text: '临时消息', at: Date.now() })
    await waitFor(() => expect(screen.getByText('临时消息')).toBeInTheDocument())
    dispatch('remote_assist_end', { sessionId: 'sess-1', reason: 'user_ended' })
    await waitFor(() => expect(screen.queryByTestId('rc-chat-strip')).not.toBeInTheDocument())
    // 重新建立会话：旧聊天不应残留
    await becomeControlled()
    expect(screen.queryByText('临时消息')).not.toBeInTheDocument()
  })
})

describe('RemoteAssistPanel A7-S2 会话内聊天', { retry: 2 }, () => {
  let bridges: ReturnType<typeof mockBridges>
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.removeItem('rrt_rc_clipboard_sync')
    ;(apiGet as any).mockResolvedValue({ code: 'OK', data: { sessions: [] } })
    ;(apiPost as any).mockResolvedValue({ code: 'OK', data: {} })
    bridges = mockBridges()
  })
  afterEach(() => {
    localStorage.removeItem('rrt_rc_clipboard_sync')
    delete (window as any).electronAPI
    delete (window as any).rrtSendWS
  })

  it('被控端：收当前会话 chat → 渲染（from 名解析 presence，回退「对方」）', async () => {
    render(<RemoteAssistPanel />)
    await becomeControlled()
    dispatch('remote_assist_chat', { sessionId: 'sess-1', from: 'user-req', text: '看到了吗', at: Date.now() })
    await waitFor(() => expect(screen.getByText('看到了吗')).toBeInTheDocument())
    // from 名在消息气泡的 meta 行解析为 presence 成员名「请求者」
    const msgEl = screen.getByText('看到了吗').closest('[data-testid="rc-chat-msg"]') as HTMLElement
    expect(msgEl.textContent).toContain('请求者')
  })

  it('变异验证：sessionId 不匹配的第三者 chat 不渲染（去掉过滤则红）', async () => {
    render(<RemoteAssistPanel />)
    await becomeControlled()
    dispatch('remote_assist_chat', { sessionId: 'sess-OTHER', from: 'user-attacker', text: 'intruder-msg', at: Date.now() })
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByText('intruder-msg')).not.toBeInTheDocument()
    // 当前会话的正常消息不受影响
    dispatch('remote_assist_chat', { sessionId: 'sess-1', from: 'user-req', text: '正常消息', at: Date.now() })
    await waitFor(() => expect(screen.getByText('正常消息')).toBeInTheDocument())
  })

  it('被控端：发送 chat → WS payload（sessionId/targetId=对端/text）+ 本地乐观回显', async () => {
    render(<RemoteAssistPanel />)
    await becomeControlled()
    const input = screen.getByTestId('rc-chat-input')
    fireEvent.change(input, { target: { value: '请打开设备管理器' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      const calls = wsCalls(bridges.sendWS, 'remote_assist_chat')
      expect(calls).toHaveLength(1)
      expect(calls[0].payload).toMatchObject({
        sessionId: 'sess-1',
        targetId: 'user-req',
        text: '请打开设备管理器',
      })
    })
    expect(screen.getByText('请打开设备管理器')).toBeInTheDocument()
  })

  it('控制端：发送 chat 的 targetId 指向被控端', async () => {
    render(<RemoteAssistPanel />)
    await becomeControlling()
    const input = screen.getByTestId('rc-chat-input')
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      const calls = wsCalls(bridges.sendWS, 'remote_assist_chat')
      expect(calls[0].payload.targetId).toBe('user-target')
    })
  })
})
