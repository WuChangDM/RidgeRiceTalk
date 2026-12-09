import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, waitFor, act } from '@testing-library/react'
import ChannelPanel from '@pages/MainLayout/ChannelPanel/ChannelPanel'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMessageStore, resetThreadReadRuntimeForTest } from '@stores/message/messageStore'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import {
  getThreadUnreadCapability,
  noteThreadUnreadCapabilityFromUnread,
  noteThreadUnreadSupported,
  resetThreadUnreadCapabilityForTest,
  threadUnreadCapabilityStorageKey,
} from '@lib/threadUnreadCapability'

// A9 二期 C-08（A′）验收用例：旧服务端线程未读能力嗅探。
// 背景：1.8.x 旧服务端不认识 threadParentId，会把回复消息 id 当频道水位 → 打开线程误清整频道未读。
// 规则：新服务端=正常上报；旧服务端=只本地清零绝不上报；能力未知=既不清零也不上报（保守不动）。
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
import { getMessages, getThread, getUnreadInfo, markChannelRead, setApiBase } from '@shared/api-core'

const CHANNEL_ID = 'c1'
const CREATED_AT = '2026-10-01T10:00:00.000Z'

const threadUnread = (parentId: string, count: number) => ({
  parentId, count, lastAt: CREATED_AT,
})

const setupStores = () => {
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, name: '闲聊', type: 'text', position: 0, isPrivate: false }],
    activeChannelId: CHANNEL_ID,
  })
  useMessageStore.setState({
    messages: {}, threads: {}, threadLoading: {}, isLoading: false,
    threadNewCount: {}, threadUnreads: {}, threadAuthority: {}, threadSeenIds: {},
    openThreadParentId: null,
  } as any)
  useAuthStore.setState({
    user: {
      id: 'me', username: 'alice', displayName: '爱丽丝', email: 'a@b.c',
      role: 'member', status: 'online',
    } as any,
  })
  usePresenceStore.setState({ members: [] })
}

const mockChannelPanelApis = (unreadData: unknown) => {
  ;(getMessages as any).mockResolvedValue({
    code: 'OK',
    data: {
      items: [{
        id: 'p1', channelId: CHANNEL_ID, content: '原始消息', type: 'text',
        createdAt: CREATED_AT,
        author: { id: 'me', username: 'alice', displayName: '爱丽丝', avatar: '' },
        threadReplyCount: 1,
      }],
      hasMore: false,
    },
  })
  ;(getThread as any).mockResolvedValue({ code: 'OK', data: { messages: [] } })
  ;(getUnreadInfo as any).mockResolvedValue({ code: 'OK', data: unreadData })
}

// 线程级别的上报一定带第三参 { threadParentId }，用它把「线程上报」与「频道 mark-read」区分开
const threadMarkReadCalls = () =>
  (markChannelRead as any).mock.calls.filter(
    (args: any[]) => args[2] && typeof args[2] === 'object' && 'threadParentId' in args[2],
  )

describe('A9 二期 C-08：旧服务端线程未读能力嗅探（A′）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    localStorage.clear()
    // 能力缓存按后端 API origin 分键：本文件统一固定 origin，避免沿用其它测试文件残留的 API base
    setApiBase('http://test.local')
    setupStores()
    resetThreadReadRuntimeForTest()
    resetThreadUnreadCapabilityForTest()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('旧服务端（/unread 无 threadUnreads）：打开线程只本地清零、绝不发线程 mark-read', async () => {
    mockChannelPanelApis({ unreadCount: 0, mentionCount: 0, firstUnreadMessageId: null })
    useMessageStore.setState({
      threadUnreads: { [CHANNEL_ID]: { p1: { count: 2, lastAt: CREATED_AT } } },
    } as any)
    render(<ChannelPanel />)
    // ChannelPanel 进频道拉 /unread → 响应缺 threadUnreads → 能力判定为 old
    await waitFor(() => expect(getThreadUnreadCapability()).toBe('old'))

    act(() => { useMessageStore.getState().openThreadSidebar(CHANNEL_ID, 'p1') })
    // 打开即已读：本地条目清零（走本地纯清零分支，不发请求）
    await waitFor(() => expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.p1).toBeUndefined())
    expect(threadMarkReadCalls()).toHaveLength(0)
  })

  it('能力未知（无 /unread 响应、无缓存）：直调 markThreadRead 既不上报也不清零', () => {
    useMessageStore.setState({
      threadUnreads: { [CHANNEL_ID]: { p1: { count: 3, lastAt: CREATED_AT } } },
    } as any)
    useMessageStore.getState().markThreadRead(CHANNEL_ID, 'p1', 'm9')
    // 保守不动：条目保留（否则旧服务端会误清频道未读），也没有任何上报定时器
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.p1?.count).toBe(3)
    expect(markChannelRead).not.toHaveBeenCalled()
  })

  it('新服务端（/unread 含 threadUnreads）：打开线程正常上报并缓存 new', async () => {
    mockChannelPanelApis({
      unreadCount: 0, mentionCount: 0, firstUnreadMessageId: null,
      threadUnreads: [threadUnread('p1', 1)],
    })
    useMessageStore.setState({
      threadUnreads: { [CHANNEL_ID]: { p1: { count: 1, lastAt: CREATED_AT } } },
    } as any)
    render(<ChannelPanel />)
    await waitFor(() => expect(getThreadUnreadCapability()).toBe('new'))

    act(() => { useMessageStore.getState().openThreadSidebar(CHANNEL_ID, 'p1') })
    // 打开即已读 → 200ms 去抖后上报线程已读（lastMessageId 取真实末条回复；mock 无回复 → undefined）
    await waitFor(() => expect(threadMarkReadCalls().length).toBe(1))
    expect(threadMarkReadCalls()[0][2]).toEqual({ threadParentId: 'p1' })
    // 能力按 origin 分键持久化
    expect(localStorage.getItem(threadUnreadCapabilityStorageKey())).toBe('new')
  })

  it('WS thread_unread_changed 本身即能力证据：old/unknown 缓存被提升为 new', () => {
    expect(getThreadUnreadCapability()).toBe('unknown')
    noteThreadUnreadCapabilityFromUnread({ unreadCount: 0, mentionCount: 0 })
    expect(getThreadUnreadCapability()).toBe('old')
    expect(localStorage.getItem(threadUnreadCapabilityStorageKey())).toBe('old')
    noteThreadUnreadSupported()
    expect(getThreadUnreadCapability()).toBe('new')
    expect(localStorage.getItem(threadUnreadCapabilityStorageKey())).toBe('new')
  })

  it('能力缓存按后端 API origin 分键：a.local=old 不影响 b.local', () => {
    setApiBase('http://a.local')
    noteThreadUnreadCapabilityFromUnread({ unreadCount: 0 })
    expect(getThreadUnreadCapability()).toBe('old')
    expect(localStorage.getItem('rrt_server_caps:http://a.local')).toBe('old')

    setApiBase('http://b.local')
    // 不能沿用 a 的结论：b 还没嗅探过 → unknown，且不会误写到 a 的键
    expect(getThreadUnreadCapability()).toBe('unknown')
    expect(localStorage.getItem('rrt_server_caps:http://b.local')).toBeNull()

    // 切回 a 仍能读到 a 自己的缓存（localStorage 分键生效）
    setApiBase('http://a.local')
    expect(getThreadUnreadCapability()).toBe('old')
  })

  it('切换 API origin 后内存缓存失效：不沿用上一台服务端的 new（不误发 threadParentId）', () => {
    setApiBase('http://a.local')
    noteThreadUnreadSupported()
    expect(getThreadUnreadCapability()).toBe('new')

    // 切到另一台（本机旧 1.8.x）服务端：能力未知，必须保守不动
    setApiBase('http://b.local')
    expect(getThreadUnreadCapability()).toBe('unknown')

    useMessageStore.setState({
      threadUnreads: { [CHANNEL_ID]: { p1: { count: 2, lastAt: CREATED_AT } } },
    } as any)
    useMessageStore.getState().markThreadRead(CHANNEL_ID, 'p1', 'm9')
    expect(markChannelRead).not.toHaveBeenCalled()
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.p1?.count).toBe(2)
  })
})
