import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import RemoteAssistPanel from '@components/RemoteAssistPanel'

// H14：远程协助控制事件的客户端纵深防御。
// 服务端（hub.go 的 OnRemoteAssistControl）已在转发前校验会话归属；
// 这里验证客户端也会校验 sessionId 与当前会话一致、且本端处于被控状态，
// 并验证主进程控制会话（nut.js）在所有终止路径上都被 stop。

vi.mock('@shared/api-core', () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}))
import { apiGet, apiPost } from '@shared/api-core'

// 组件通过 hook 读频道/成员/当前用户；用固定状态替身避免 zustand 全局依赖。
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
vi.mock('@stores/auth/authStore', () => ({
  useAuthStore: (sel: any) => sel({ user: { id: 'user-target', username: '被控者' } }),
}))

function mockRemoteControl() {
  const rc = {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    move: vi.fn().mockResolvedValue(undefined),
    button: vi.fn().mockResolvedValue(undefined),
    scroll: vi.fn().mockResolvedValue(undefined),
    keyEvent: vi.fn().mockResolvedValue(undefined),
    onEnded: vi.fn().mockReturnValue(() => {}),
  }
  ;(window as any).electronAPI = { remoteControl: rc }
  return rc
}

function dispatch(type: string, payload: any) {
  window.dispatchEvent(new CustomEvent('rrt:remote_assist', { detail: { type, payload } }))
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// becomeControlled：走一遍「收到请求 → 授权」，使组件进入 controlled 视图，
// 并确保主进程 rc.start() 已被调用（controlStartedRef = true）。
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

describe('RemoteAssistPanel H14 控制事件鉴权', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(apiGet as any).mockResolvedValue({ code: 'OK', data: { sessions: [] } })
    ;(apiPost as any).mockResolvedValue({ code: 'OK', data: {} })
  })

  it('被控端：sessionId 不匹配的控制事件被忽略，匹配的才应用', async () => {
    const rc = mockRemoteControl()
    render(<RemoteAssistPanel />)
    await becomeControlled()

    // 同服务器另一用户的会话 id（或伪造 id）：必须被丢弃
    dispatch('remote_assist_control', {
      sessionId: 'sess-OTHER',
      requesterId: 'user-attacker',
      eventType: 'mouse_move',
      data: { x: 0.25, y: 0.75 },
    })
    await sleep(50)
    expect(rc.move).not.toHaveBeenCalled()

    // 键盘注入同样必须被丢弃
    dispatch('remote_assist_control', {
      sessionId: 'sess-OTHER',
      requesterId: 'user-attacker',
      eventType: 'key_down',
      data: { keyCode: 65 },
    })
    await sleep(50)
    expect(rc.keyEvent).not.toHaveBeenCalled()

    // 当前会话的合法事件仍应放行（不能过度拦截）
    dispatch('remote_assist_control', {
      sessionId: 'sess-1',
      requesterId: 'user-req',
      eventType: 'mouse_move',
      data: { x: 0.25, y: 0.75 },
    })
    await waitFor(() => expect(rc.move).toHaveBeenCalledWith(0.25, 0.75))
  })

  it('被控端：缺少 sessionId 的控制事件被忽略', async () => {
    const rc = mockRemoteControl()
    render(<RemoteAssistPanel />)
    await becomeControlled()

    dispatch('remote_assist_control', { eventType: 'mouse_move', data: { x: 0.1, y: 0.1 } })
    await sleep(50)
    expect(rc.move).not.toHaveBeenCalled()
  })

  it('控制端：本端不是被控方时，即使 sessionId 一致也不注入', async () => {
    const rc = mockRemoteControl()
    render(<RemoteAssistPanel />)

    // 走「对方已授权」，本端进入 controlling（控制方）
    dispatch('remote_assist_authorize', {
      sessionId: 'sess-9',
      requesterId: 'user-me',
      targetId: 'user-x',
      channelId: 'ch-1',
      permissions: { mouse: true, keyboard: true },
    })
    await waitFor(() => expect(screen.getByText('结束会话')).toBeInTheDocument())

    dispatch('remote_assist_control', {
      sessionId: 'sess-9',
      requesterId: 'user-me',
      eventType: 'mouse_down',
      data: { x: 0.1, y: 0.1, button: 0 },
    })
    await sleep(50)
    expect(rc.button).not.toHaveBeenCalled()
    expect(rc.move).not.toHaveBeenCalled()
  })

  it('对方结束会话（remote_assist_end）时停止主进程控制会话', async () => {
    const rc = mockRemoteControl()
    render(<RemoteAssistPanel />)
    await becomeControlled()
    expect(rc.start).toHaveBeenCalledTimes(1)
    expect(rc.stop).not.toHaveBeenCalled()

    dispatch('remote_assist_end', { sessionId: 'sess-1', reason: 'user_ended' })
    await waitFor(() => expect(rc.stop).toHaveBeenCalledTimes(1))
    // 视图回到闲置：不再显示被控提示
    expect(screen.queryByText('终止受控')).not.toBeInTheDocument()
  })

  // M10：服务端 30 分钟上限强制结束。服务端复用 remote_assist_end 事件类型
  // （reason=duration_limit）通知双方，客户端必须给出明确提示并完整清理：
  // 主进程控制会话 stop + 视图复位（与 user_ended 同一路径，缺一不可）。
  it('服务端 30 分钟上限强制结束（reason=duration_limit）时给出上限提示并清理', async () => {
    const rc = mockRemoteControl()
    render(<RemoteAssistPanel />)
    await becomeControlled()

    dispatch('remote_assist_end', { sessionId: 'sess-1', endedBy: 'server', reason: 'duration_limit', status: 'ended' })
    await waitFor(() => expect(rc.stop).toHaveBeenCalledTimes(1))
    // 专用提示（区别于通用「会话已结束」文案）
    expect(screen.getByText('远程协助会话已达 30 分钟上限，已自动结束')).toBeInTheDocument()
    // 视图复位 + 不再显示被控提示
    expect(screen.queryByText('终止受控')).not.toBeInTheDocument()
  })

  it('通用 remote_assist_end 仍显示原文案（duration_limit 分支不影响既有行为）', async () => {
    const rc = mockRemoteControl()
    render(<RemoteAssistPanel />)
    await becomeControlled()

    dispatch('remote_assist_end', { sessionId: 'sess-1', reason: 'user_ended' })
    await waitFor(() => expect(rc.stop).toHaveBeenCalledTimes(1))
    expect(screen.getByText('远程协助会话已结束（user_ended）')).toBeInTheDocument()
    expect(screen.queryByText('远程协助会话已达 30 分钟上限，已自动结束')).not.toBeInTheDocument()
  })

  it('组件卸载时停止主进程控制会话', async () => {
    const rc = mockRemoteControl()
    const { unmount } = render(<RemoteAssistPanel />)
    await becomeControlled()

    unmount()
    await waitFor(() => expect(rc.stop).toHaveBeenCalledTimes(1))
  })

  it('未开启过控制时卸载不调用 stop（避免误停他人会话）', async () => {
    const rc = mockRemoteControl()
    const { unmount } = render(<RemoteAssistPanel />)
    await waitFor(() => expect(apiGet).toHaveBeenCalled())

    unmount()
    await sleep(50)
    expect(rc.stop).not.toHaveBeenCalled()
  })
})
