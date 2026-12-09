/**
 * task-33 运行时风险单测拦截 —— 线程未读/时序组（T-01/T-03/T-06/T-08/G-03）
 *
 * 清单来源：`tests/2026-10-29-ux-quality-research/运行时风险静态审查.md`
 * - T-01：`/unread` 权威快照晚到会整频道覆盖请求之后到达的 WS 增量（丢新未读）
 * - T-03：mark-read 200ms debounce 窗口内线程新回复到达，上报仍用打开时旧 lastMessageId
 * - T-06：WS 重连（reconnectNonce 变化）只重拉 /unread，不重拉打开中的线程回复
 * - T-08：快速重复打开同一线程 → 只应产生一次上报（当前正确，回归守卫）
 * - G-03：组件卸载时定时器应清理（当前正确，回归守卫）
 *
 * 约定：已正确行为用普通 `it`；已知未修缺陷用 `it.fails`（修复后转红，强制转正）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react'
import ChannelPanel from '@pages/MainLayout/ChannelPanel/ChannelPanel'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMessageStore, resetThreadReadRuntimeForTest } from '@stores/message/messageStore'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useUIStore } from '@stores/ui/uiStore'
import { useTypingStore } from '@stores/typing/typingStore'
import { noteThreadUnreadSupported, resetThreadUnreadCapabilityForTest } from '@lib/threadUnreadCapability'

vi.mock('@shared/api-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/api-core')>()
  return {
    ...actual,
    getMessages: vi.fn(),
    getThread: vi.fn(),
    sendMessage: vi.fn(),
    sendMessageWithFiles: vi.fn(),
    getUnreadInfo: vi.fn(),
    markChannelRead: vi.fn(() => Promise.resolve({ code: 'OK', data: { message: 'marked as read' } })),
    upload: vi.fn(),
    downloadChannelFile: vi.fn(),
  }
})
import { getMessages, getThread, getUnreadInfo, markChannelRead } from '@shared/api-core'

const CHANNEL_ID = 'c1'
const PARENT_ID = 'p1'
const CREATED_AT = '2026-10-29T10:00:00.000Z'

const rawMessage = (over: Record<string, unknown> = {}) => ({
  id: PARENT_ID,
  channelId: CHANNEL_ID,
  content: '原始消息',
  type: 'text',
  createdAt: CREATED_AT,
  author: { id: 'u2', username: 'bob', displayName: '鲍勃', avatar: '' },
  ...over,
})

const rawReply = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  channelId: CHANNEL_ID,
  parentId: PARENT_ID,
  content: `回复 ${id}`,
  type: 'text',
  createdAt: CREATED_AT,
  author: { id: 'u2', username: 'bob', displayName: '鲍勃', avatar: '' },
  ...over,
})

const setMessages = (items: unknown[]) => {
  ;(getMessages as any).mockResolvedValue({ code: 'OK', data: { items, hasMore: false } })
}

const mockUnread = (threadUnreads: any[], channelOver: Record<string, unknown> = {}) => {
  ;(getUnreadInfo as any).mockResolvedValue({
    code: 'OK',
    data: { unreadCount: 0, mentionCount: 0, firstUnreadMessageId: null, threadUnreads, ...channelOver },
  })
}

const setupStores = () => {
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, name: '闲聊', type: 'text', position: 0, isPrivate: false }],
    activeChannelId: CHANNEL_ID,
  } as any)
  useMessageStore.setState({
    messages: {},
    threads: {},
    threadLoading: {},
    isLoading: false,
    threadNewCount: {},
    threadUnreads: {},
    threadAuthority: {},
    threadSeenIds: {},
    openThreadParentId: null,
  } as any)
  useAuthStore.setState({
    user: { id: 'u1', username: 'alice', displayName: '爱丽丝', email: 'a@b.c', role: 'member', status: 'online' } as any,
  })
  usePresenceStore.setState({ members: [] })
  useUIStore.setState({ reconnectNonce: 0 } as never)
}

const threadCount = (parentId = PARENT_ID) =>
  useMessageStore.getState().threadUnreads[CHANNEL_ID]?.[parentId]?.count

describe('task-33 线程未读/时序风险', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    setupStores()
    resetThreadReadRuntimeForTest()
    resetThreadUnreadCapabilityForTest()
    ;(Element.prototype as any).scrollIntoView = vi.fn()
    ;(getThread as any).mockResolvedValue({ code: 'OK', data: { messages: [], hasMore: false } })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.fails('T-01 现状：/unread 响应晚到会覆盖请求后到达的 WS 增量（修复后转正）', async () => {
    let resolveUnread: (v: unknown) => void = () => {}
    ;(getUnreadInfo as any).mockImplementation(
      () => new Promise((resolve) => { resolveUnread = resolve }),
    )
    setMessages([rawMessage()])

    const { container } = render(<ChannelPanel />)
    await screen.findByText('原始消息')

    // 请求已发出、响应未回时，WS 增量先到（用户正在该频道，属于正常时序）
    act(() => noteThreadUnreadSupported())
    act(() => useMessageStore.getState().bumpThreadUnread(CHANNEL_ID, PARENT_ID, 'r1'))
    expect(threadCount()).toBe(1)
    expect(container.querySelector('.thread-new-pill')).toBeTruthy()

    // 旧快照到达：threadUnreads 为空（服务端在增量事件之前生成的数据）
    await act(async () => {
      resolveUnread({
        code: 'OK',
        data: { unreadCount: 0, mentionCount: 0, firstUnreadMessageId: null, threadUnreads: [] },
      })
    })

    // 期望：权威整体替换时不得吞掉「请求之后」到达的增量（保留 1 或等下次权威）
    expect(threadCount()).toBe(1)
  })

  it.fails('T-03 现状：debounce 窗口内新回复到达仍上报旧 lastMessageId（修复后转正）', async () => {
    act(() => noteThreadUnreadSupported())
    vi.useFakeTimers()
    act(() => useMessageStore.getState().setThreadUnreads(CHANNEL_ID, [
      { parentId: PARENT_ID, count: 2, lastAt: CREATED_AT },
    ]))
    useMessageStore.setState({ threads: { [PARENT_ID]: [rawReply('r1')] } as any })

    act(() => useMessageStore.getState().openThreadSidebar(CHANNEL_ID, PARENT_ID))

    // 200ms 窗口内：新回复 r2 通过 WS 到达，线程缓存也追加了 r2
    act(() => useMessageStore.getState().bumpThreadUnread(CHANNEL_ID, PARENT_ID, 'r2'))
    useMessageStore.setState((s) => ({
      threads: { ...s.threads, [PARENT_ID]: [...(s.threads[PARENT_ID] || []), rawReply('r2')] },
    }) as any)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(260)
    })

    // 期望：上报时刻应取「当前已知最后一条」= r2，而不是打开瞬间的 r1
    expect(markChannelRead).toHaveBeenCalledWith(CHANNEL_ID, 'r2', { threadParentId: PARENT_ID })
  })

  it.fails('T-06 现状：WS 重连后不重拉打开中的线程回复（修复后转正）', async () => {
    act(() => noteThreadUnreadSupported())
    setMessages([rawMessage({ threadReplyCount: 1 })])
    mockUnread([{ parentId: PARENT_ID, count: 1, lastAt: CREATED_AT }])
    ;(getThread as any).mockResolvedValue({
      code: 'OK',
      data: { messages: [rawReply('r1')], hasMore: false },
    })

    const { container } = render(<ChannelPanel />)
    await screen.findByText('原始消息')
    await waitFor(() => expect(container.querySelector('.thread-new-pill')).toBeTruthy())
    fireEvent.click(container.querySelector('.thread-new-pill') as Element)
    await waitFor(() => expect(getThread).toHaveBeenCalledTimes(1))

    // 断线重连：uiStore.reconnectNonce 自增
    act(() => useUIStore.setState({ reconnectNonce: 1 } as never))

    // 期望：重连后重拉打开中的线程，补齐断线期间漏掉的回复
    await waitFor(() => expect(getThread).toHaveBeenCalledTimes(2))
  })

  it('T-08 快速重复打开同一线程只产生一次 mark-read 请求（回归守卫）', async () => {
    act(() => noteThreadUnreadSupported())
    vi.useFakeTimers()
    act(() => useMessageStore.getState().setThreadUnreads(CHANNEL_ID, [
      { parentId: PARENT_ID, count: 2, lastAt: CREATED_AT },
    ]))

    act(() => useMessageStore.getState().openThreadSidebar(CHANNEL_ID, PARENT_ID))
    act(() => useMessageStore.getState().openThreadSidebar(CHANNEL_ID, PARENT_ID))

    await act(async () => {
      await vi.advanceTimersByTimeAsync(260)
    })
    expect(markChannelRead).toHaveBeenCalledTimes(1)
  })

  it('G-03 组件卸载后 typing 定时器不再触发（回归守卫）', async () => {
    const prune = vi.fn()
    // zustand action 属性不可重定义（spyOn 会抛 Cannot redefine property），
    // 用 setState 覆盖为可观测替身（被测逻辑仍是 ChannelPanel 自己的 interval 生命周期）。
    act(() => useTypingStore.setState({ prune } as never))
    vi.useFakeTimers()
    setMessages([rawMessage()])
    mockUnread([])

    const { unmount } = render(<ChannelPanel />)
    await act(async () => {})

    // 正控：挂载中定时器确实在跑
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100)
    })
    expect(prune.mock.calls.length).toBeGreaterThan(0)

    unmount()
    prune.mockClear()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(prune).not.toHaveBeenCalled()
  })
})
