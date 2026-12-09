import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react'
import ChannelPanel from '@pages/MainLayout/ChannelPanel/ChannelPanel'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMessageStore, resetThreadReadRuntimeForTest } from '@stores/message/messageStore'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { threadNewCountStorageKey, readThreadNewCount } from '@lib/threadUnread'

// api-core 全部 mock：本文件只验证 A9 一期线程通知/未读语义（纯客户端），不触网。
vi.mock('@shared/api-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/api-core')>()
  return {
    ...actual,
    getMessages: vi.fn(),
    getThread: vi.fn(),
    // ChannelPanel 进入频道会拉权威未读（A9 二期）；不 mock 会打到真实 base（ECONNREFUSED 噪声）
    getUnreadInfo: vi.fn(() => Promise.resolve({
      code: 'OK', data: { unreadCount: 0, mentionCount: 0, firstUnreadMessageId: null },
    })),
    sendMessage: vi.fn(),
    sendMessageWithFiles: vi.fn(),
    markChannelRead: vi.fn(() => Promise.resolve({ code: 'OK', data: { message: 'marked as read' } })),
    upload: vi.fn(),
    downloadChannelFile: vi.fn(),
  }
})
import { getMessages, getThread } from '@shared/api-core'

const CHANNEL_ID = 'c1'
const STORAGE_KEY = threadNewCountStorageKey(CHANNEL_ID)
const CREATED_AT = '2026-10-01T10:00:00.000Z'

// 模拟一条 WS message 广播（App.tsx onmessage → addMessage 的 payload 形状，扁平 userId）
const wsMessage = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  channelId: CHANNEL_ID,
  userId: 'bob',
  username: 'bob',
  content: '新回复',
  type: 'text',
  parentId: 'p1',
  createdAt: CREATED_AT,
  ...over,
})

// 已加载父消息（服务端 GET /channels/:id/messages 的原始形状，author 嵌套）
const rawMessage = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  channelId: CHANNEL_ID,
  content: '原始消息',
  type: 'text',
  createdAt: CREATED_AT,
  author: { id: 'me', username: 'alice', displayName: '爱丽丝', avatar: '' },
  ...over,
})

const setMessages = (items: any[]) => {
  ;(getMessages as any).mockResolvedValue({ code: 'OK', data: { items, hasMore: false } })
}

const setupStores = () => {
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, name: '闲聊', type: 'text', position: 0, isPrivate: false }],
    activeChannelId: CHANNEL_ID,
  })
  useMessageStore.setState({
    messages: {}, threads: {}, threadLoading: {}, isLoading: false,
    threadNewCount: {}, openThreadParentId: null,
    // A9 二期新增的线程未读三件套：每例必须重置，否则上一例的 threadSeenIds 会把本例同一 messageId
    // 判成「重放」而跳过计数（resetThreadReadRuntimeForTest 清模块级 mark-read 去抖/去重）
    threadUnreads: {}, threadAuthority: {}, threadSeenIds: {},
  } as any)
  resetThreadReadRuntimeForTest()
  useAuthStore.setState({
    user: {
      id: 'me', username: 'alice', displayName: '爱丽丝', email: 'a@b.c',
      role: 'member', status: 'online',
    } as any,
  })
  usePresenceStore.setState({ members: [] })
}

const addViaWS = (over: Record<string, unknown> = {}) => {
  act(() => { useMessageStore.getState().addMessage(wsMessage(over)) })
}

let scrollIntoViewMock: ReturnType<typeof vi.fn>

describe('messageStore 线程新回复计数（A9 一期）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    setupStores()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('他人线程回复命中已加载父消息时计数累加，并同步写入 sessionStorage', () => {
    useMessageStore.setState({ messages: { [CHANNEL_ID]: [rawMessage()] as any } })
    addViaWS({ id: 'r1' })
    addViaWS({ id: 'r2' })

    expect(useMessageStore.getState().threadNewCount[CHANNEL_ID]['p1']).toBe(2)
    // sessionStorage 双写防刷新丢失（rrt_thread_new_{channelId}）
    expect(readThreadNewCount(CHANNEL_ID)).toEqual({ p1: 2 })
  })

  it('自己发的线程回复不计数（内存与 sessionStorage 均不产生记录）', () => {
    useMessageStore.setState({ messages: { [CHANNEL_ID]: [rawMessage()] as any } })
    addViaWS({ id: 'r1', userId: 'me' })

    expect(useMessageStore.getState().threadNewCount[CHANNEL_ID]?.['p1'] ?? 0).toBe(0)
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('A9 二期：父消息不在已加载窗口也计数（去掉了「父消息已加载」前置门禁）', () => {
    // 频道消息窗口为空、threads 为空 → 权威未读靠服务端快照自愈，本地计数不丢
    useMessageStore.setState({ messages: {}, threads: {} })
    addViaWS({ id: 'r1' })

    expect(useMessageStore.getState().threadNewCount[CHANNEL_ID]['p1']).toBe(1)
  })

  it('threads 有记录（侧栏打开过）时同样计数（既有链路回归）', () => {
    useMessageStore.setState({
      messages: {},
      threads: { p1: [wsMessage({ id: 'old1' })] as any },
    })
    addViaWS({ id: 'r1' })

    expect(useMessageStore.getState().threadNewCount[CHANNEL_ID]['p1']).toBe(1)
  })

  it('打开侧栏即清零计数并同步 sessionStorage；打开期间该线程不计数，关闭后恢复累计', () => {
    useMessageStore.setState({ messages: { [CHANNEL_ID]: [rawMessage()] as any } })
    addViaWS({ id: 'r1' })
    addViaWS({ id: 'r2' })
    expect(useMessageStore.getState().threadNewCount[CHANNEL_ID]['p1']).toBe(2)

    // 打开侧栏：清零 + sessionStorage 同步
    act(() => { useMessageStore.getState().openThreadSidebar(CHANNEL_ID, 'p1') })
    expect(useMessageStore.getState().threadNewCount[CHANNEL_ID]?.['p1'] ?? 0).toBe(0)
    expect(readThreadNewCount(CHANNEL_ID).p1).toBeUndefined()

    // 打开期间：新回复实时可见，不再累计
    addViaWS({ id: 'r3' })
    expect(useMessageStore.getState().threadNewCount[CHANNEL_ID]?.['p1'] ?? 0).toBe(0)

    // 关闭侧栏：恢复累计
    act(() => { useMessageStore.getState().closeThreadSidebar() })
    addViaWS({ id: 'r4' })
    expect(useMessageStore.getState().threadNewCount[CHANNEL_ID]['p1']).toBe(1)
  })

  it('loadThreadNewCount 从 sessionStorage 恢复计数（防刷新丢失）', () => {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ p1: 3 }))
    useMessageStore.setState({ threadNewCount: {} })

    act(() => { useMessageStore.getState().loadThreadNewCount(CHANNEL_ID) })

    expect(useMessageStore.getState().threadNewCount[CHANNEL_ID]['p1']).toBe(3)
  })

  it('侧栏实时 append：threads 已有记录时收到该 parentId 的新消息直接追加（既有链路回归）', () => {
    useMessageStore.setState({ threads: { p1: [wsMessage({ id: 'old1' })] as any } })
    addViaWS({ id: 'r1' })

    const thread = useMessageStore.getState().threads['p1']
    expect(thread.map((m) => m.id)).toEqual(['old1', 'r1'])
  })
})

describe('ChannelPanel 线程新回复胶囊（A9 一期）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    setupStores()
    // happy-dom 未实现 scrollIntoView（跳转定位用到）
    scrollIntoViewMock = vi.fn()
    ;(Element.prototype as any).scrollIntoView = scrollIntoViewMock
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('收到线程新回复（WS → addMessage）后，父消息行出现「N 条回复 · M 新」胶囊', async () => {
    setMessages([rawMessage()])
    const { container } = render(<ChannelPanel />)
    await screen.findByText('原始消息')
    expect(container.querySelector('.thread-new-pill')).toBeNull()

    addViaWS({ id: 'r1' })

    // A9 二期：胶囊同时展示回复数（本地缓存统计，服务端 threadReplyCount 优先）与新未读数
    const pill = await screen.findByText('1 条回复 · 1 新')
    expect(pill.closest('.thread-new-pill')).toBeTruthy()
    // 胶囊挂在父消息行内
    expect(pill.closest('.message-row')?.getAttribute('data-message-id')).toBe('p1')
  })

  it('点击胶囊 = 定位父消息（高亮）+ 打开线程侧栏 + 计数清零', async () => {
    setMessages([rawMessage()])
    ;(getThread as any).mockResolvedValue({ code: 'OK', data: { messages: [], hasMore: false } })
    const { container } = render(<ChannelPanel />)
    await screen.findByText('原始消息')

    addViaWS({ id: 'r1' })
    fireEvent.click(await screen.findByText('1 条回复 · 1 新'))

    // 打开 drawer（openThread → fetchThread）
    await waitFor(() => expect(container.querySelector('.thread-drawer')).toBeTruthy())
    await waitFor(() => expect(getThread).toHaveBeenCalledWith('p1'))
    // jumpToMessage（F29/messageRefs 体系）：父消息行高亮 + scrollIntoView
    const highlighted = container.querySelector('.message-row.highlight') as HTMLElement
    expect(highlighted).toBeTruthy()
    expect(highlighted.getAttribute('data-message-id')).toBe('p1')
    expect(scrollIntoViewMock).toHaveBeenCalled()
    // 打开即清零：胶囊消失 + 内存/sessionStorage 收敛
    await waitFor(() => expect(container.querySelector('.thread-new-pill')).toBeNull())
    expect(useMessageStore.getState().threadNewCount[CHANNEL_ID]?.['p1'] ?? 0).toBe(0)
    expect(readThreadNewCount(CHANNEL_ID).p1).toBeUndefined()
  })

  it('线程侧栏打开时收到新回复，实时追加到侧栏列表且不累计胶囊', async () => {
    setMessages([
      rawMessage(),
      rawMessage({ id: 'r0', content: '已有回复', parentId: 'p1', author: { id: 'bob', username: 'bob', displayName: '', avatar: '' } }),
    ])
    ;(getThread as any).mockResolvedValue({
      code: 'OK',
      data: { messages: [rawMessage({ id: 'r0', content: '已有回复', parentId: 'p1', author: { id: 'bob', username: 'bob', displayName: '', avatar: '' } })], hasMore: false },
    })
    const { container } = render(<ChannelPanel />)
    // A9 二期：主列表只渲染顶层消息，r0（parentId=p1）不再出现在主列表，
    // 改为父消息上的「1 条回复」胶囊；回复本身只在抽屉里可见。
    await screen.findByText('原始消息')

    // 打开线程侧栏（p1 的 hover 工具条：已有 1 条回复所以按钮存在）
    fireEvent.click(screen.getByTitle('查看该消息的回复'))
    const drawer = (await waitFor(() => {
      const el = container.querySelector('.thread-drawer')
      expect(el).toBeTruthy()
      return el as HTMLElement
    }))
    // fetchThread 完成后列表渲染已有回复（用 drawer 容器文本断言，避免与消息列表里的同名条目歧义）
    await waitFor(() => expect(drawer.textContent).toContain('已有回复'))

    // 侧栏开着时收到新回复 → 实时 append 进 drawer（消息列表也同步追加，WS 正常行为），
    // 且不累计「N 条新消息」
    addViaWS({ id: 'r1', content: '实时回复' })
    await waitFor(() => expect(drawer.textContent).toContain('实时回复'))
    expect(useMessageStore.getState().threadNewCount[CHANNEL_ID]?.['p1'] ?? 0).toBe(0)
    expect(container.querySelector('.thread-new-pill')).toBeNull()
  })

  it('刷新后从 sessionStorage 恢复「N 条新消息」胶囊', async () => {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ p1: 2 }))
    setMessages([rawMessage()])

    render(<ChannelPanel />)

    // 进入频道时切频道 effect 调 loadThreadNewCount 恢复（无权威快照时作首屏占位）→ 胶囊重现
    expect(await screen.findByText('2 条新回复')).toBeTruthy()
  })
})
