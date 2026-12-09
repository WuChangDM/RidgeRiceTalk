import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import ChannelPanel from '@pages/MainLayout/ChannelPanel/ChannelPanel'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMessageStore, resetThreadReadRuntimeForTest } from '@stores/message/messageStore'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { readThreadNewCount } from '@lib/threadUnread'
import {
  noteThreadUnreadSupported,
  resetThreadUnreadCapabilityForTest,
} from '@lib/threadUnreadCapability'

// A9 二期（DES-20261029-01）验收用例：线程未读「权威快照 + WS 增量/归零 + 打开即读」。
// 只验证纯客户端语义，api-core 全 mock，不触网。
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
const CREATED_AT = '2026-10-01T10:00:00.000Z'

const rawMessage = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  channelId: CHANNEL_ID,
  content: '原始消息',
  type: 'text',
  createdAt: CREATED_AT,
  author: { id: 'me', username: 'alice', displayName: '爱丽丝', avatar: '' },
  ...over,
})

const setMessages = (items: unknown[]) => {
  ;(getMessages as any).mockResolvedValue({ code: 'OK', data: { items, hasMore: false } })
}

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

const threadUnread = (parentId: string, count: number) => ({
  parentId, count, lastAt: CREATED_AT,
})

describe('A9 二期：线程权威未读（messageStore）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    setupStores()
    // mark-read 的去抖/去重是模块级 Map（生产者跨用例共享）→ 每例清空，避免相互污染
    resetThreadReadRuntimeForTest()
    // C-08 能力嗅探：本例集只验证「新服务端」路径，显式把能力置为 new（默认 unknown 会保守不上报）
    resetThreadUnreadCapabilityForTest()
    noteThreadUnreadSupported()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('setThreadUnreads：权威快照整频道覆盖（缺失的 parent 视为已读归零）+ 标记权威', () => {
    const store = useMessageStore.getState()
    store.setThreadUnreads(CHANNEL_ID, [threadUnread('p1', 5), threadUnread('p2', 1)])
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]).toEqual({
      p1: { count: 5, lastAt: CREATED_AT },
      p2: { count: 1, lastAt: CREATED_AT },
    })
    expect(useMessageStore.getState().threadAuthority[CHANNEL_ID]).toBe(true)

    // 第二次快照不含 p1 → p1 视为已读（整频道覆盖，不做增量合并）
    useMessageStore.getState().setThreadUnreads(CHANNEL_ID, [threadUnread('p2', 2)])
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.p1).toBeUndefined()
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.p2?.count).toBe(2)
  })

  it('bumpThreadUnread：同 messageId 只累加一次（WS 重连重放不双计数）', () => {
    const store = useMessageStore.getState()
    store.setThreadUnreads(CHANNEL_ID, [threadUnread('p1', 2)])
    store.bumpThreadUnread(CHANNEL_ID, 'p1', 'm1')
    store.bumpThreadUnread(CHANNEL_ID, 'p1', 'm1')
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID].p1.count).toBe(3)
    useMessageStore.getState().bumpThreadUnread(CHANNEL_ID, 'p1', 'm2')
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID].p1.count).toBe(4)
  })

  it('setThreadUnreadCount(0)：归零优先于增量（删条目 + 清该线程去重记录）', () => {
    const store = useMessageStore.getState()
    store.setThreadUnreads(CHANNEL_ID, [threadUnread('p1', 5)])
    useMessageStore.getState().setThreadUnreadCount(CHANNEL_ID, 'p1', 0)
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.p1).toBeUndefined()
    // 归零后同 messageId 再来（重放）→ 从 0 起算 1，而不是复活旧计数
    useMessageStore.getState().bumpThreadUnread(CHANNEL_ID, 'p1', 'm1')
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID].p1.count).toBe(1)
  })

  it('markThreadRead：乐观清零 + 200ms 后才上报（body 带 threadParentId）', async () => {
    vi.useFakeTimers()
    useMessageStore.getState().setThreadUnreads(CHANNEL_ID, [threadUnread('p1', 3)])
    act(() => { useMessageStore.getState().markThreadRead(CHANNEL_ID, 'p1', 'm9') })
    // 打开即已读：UI 立刻看不到未读，不等网络
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.p1).toBeUndefined()
    expect(markChannelRead).not.toHaveBeenCalled()

    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(markChannelRead).toHaveBeenCalledWith(CHANNEL_ID, 'm9', { threadParentId: 'p1' })
  })

  it('markThreadRead 失败：回滚乐观清零（未读数不丢）', async () => {
    vi.useFakeTimers()
    ;(markChannelRead as any).mockRejectedValueOnce(new Error('network'))
    useMessageStore.getState().setThreadUnreads(CHANNEL_ID, [threadUnread('p-fail', 3)])
    act(() => { useMessageStore.getState().markThreadRead(CHANNEL_ID, 'p-fail', 'm9') })
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.['p-fail']).toBeUndefined()

    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    await act(async () => { await Promise.resolve() })
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.['p-fail']?.count).toBe(3)
  })

  it('openThreadSidebar：打开即清零并真的发出上报（回归：不能留 count:0 使上报被跳过）', async () => {
    vi.useFakeTimers()
    useMessageStore.getState().setThreadUnreads(CHANNEL_ID, [threadUnread('p1', 2)])
    act(() => { useMessageStore.getState().openThreadSidebar(CHANNEL_ID, 'p1') })
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.p1).toBeUndefined()
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    // 无缓存回复 → 不带 lastMessageId，服务端按「该线程全部已读」处理
    expect(markChannelRead).toHaveBeenCalledWith(CHANNEL_ID, undefined, { threadParentId: 'p1' })
  })

  it('markThreadRead：同 parent 连续打开只发一次请求（200ms 内去抖合并）', async () => {
    vi.useFakeTimers()
    useMessageStore.getState().setThreadUnreads(CHANNEL_ID, [threadUnread('p-dedupe', 3)])
    act(() => {
      useMessageStore.getState().markThreadRead(CHANNEL_ID, 'p-dedupe', 'm9')
      useMessageStore.getState().markThreadRead(CHANNEL_ID, 'p-dedupe', 'm9')
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    expect(markChannelRead).toHaveBeenCalledTimes(1)
  })

  // ---- C-01（open 路径快照回滚）与 C-02（无未读跳过）回归用例 ----
  it('C-01：open 路径上报失败 → 权威未读与一期本地计数双恢复（快照回滚）', async () => {
    vi.useFakeTimers()
    ;(markChannelRead as any).mockRejectedValueOnce(new Error('network'))
    useMessageStore.getState().setThreadUnreads(CHANNEL_ID, [threadUnread('p1', 3)])
    // 一期镜像（sessionStorage 同源）：权威快照会把它覆写成 3，这里改成 2 以区分「回滚的是快照值」
    useMessageStore.setState({ threadNewCount: { [CHANNEL_ID]: { p1: 2 } } } as any)

    act(() => { useMessageStore.getState().openThreadSidebar(CHANNEL_ID, 'p1') })
    // 打开即清零：权威条目与一期本地计数（含 sessionStorage 镜像）同时消失
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.p1).toBeUndefined()
    expect(useMessageStore.getState().threadNewCount[CHANNEL_ID]?.p1).toBeUndefined()
    expect(readThreadNewCount(CHANNEL_ID).p1).toBeUndefined()

    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    await act(async () => { await Promise.resolve() })
    // 修复前 prevCount 恒 undefined → 回滚是死代码，这里会永久丢未读
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.p1?.count).toBe(3)
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.p1?.lastAt).toBe(CREATED_AT)
    expect(useMessageStore.getState().threadNewCount[CHANNEL_ID]?.p1).toBe(2)
    expect(readThreadNewCount(CHANNEL_ID).p1).toBe(2)
  })

  it('C-01：open 上报成功 → 不回滚、条目保持删除', async () => {
    vi.useFakeTimers()
    useMessageStore.getState().setThreadUnreads(CHANNEL_ID, [threadUnread('p-ok', 4)])
    act(() => { useMessageStore.getState().openThreadSidebar(CHANNEL_ID, 'p-ok') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    await act(async () => { await Promise.resolve() })
    expect(markChannelRead).toHaveBeenCalledTimes(1)
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.['p-ok']).toBeUndefined()
  })

  it('C-02：open 且打开前无未读（快照为空）→ 不发 mark-read（不为已读线程白发请求）', async () => {
    vi.useFakeTimers()
    act(() => { useMessageStore.getState().openThreadSidebar(CHANNEL_ID, 'p-read') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(markChannelRead).not.toHaveBeenCalled()
  })

  it('C-02：直调 markThreadRead（无快照、权威未到）→ 仍发请求（保持旧语义）', async () => {
    vi.useFakeTimers()
    act(() => { useMessageStore.getState().markThreadRead(CHANNEL_ID, 'p-legacy', 'm9') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(markChannelRead).toHaveBeenCalledWith(CHANNEL_ID, 'm9', { threadParentId: 'p-legacy' })
  })

  it('C-01：open 打开前无未读且上报失败 → 不凭空造未读（保持空表）', async () => {
    vi.useFakeTimers()
    ;(markChannelRead as any).mockRejectedValueOnce(new Error('network'))
    act(() => { useMessageStore.getState().openThreadSidebar(CHANNEL_ID, 'p-none') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    await act(async () => { await Promise.resolve() })
    expect(markChannelRead).not.toHaveBeenCalled()
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.['p-none']).toBeUndefined()
  })

  it('C-01：回滚后再次 open → 允许重试（失败不写入去重表）', async () => {
    vi.useFakeTimers()
    ;(markChannelRead as any).mockRejectedValueOnce(new Error('network'))
    useMessageStore.getState().setThreadUnreads(CHANNEL_ID, [threadUnread('p-retry', 3)])
    act(() => { useMessageStore.getState().openThreadSidebar(CHANNEL_ID, 'p-retry') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    await act(async () => { await Promise.resolve() })
    expect(useMessageStore.getState().threadUnreads[CHANNEL_ID]?.['p-retry']?.count).toBe(3)

    act(() => { useMessageStore.getState().openThreadSidebar(CHANNEL_ID, 'p-retry') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(markChannelRead).toHaveBeenCalledTimes(2)
  })
})

describe('A9 二期：ChannelPanel 胶囊（权威优先）与主列表过滤', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    setupStores()
    // mark-read 的去抖/去重是模块级 Map（生产者跨用例共享）→ 每例清空，避免相互污染
    resetThreadReadRuntimeForTest()
    // C-08 能力嗅探：本例集只验证「新服务端」路径，显式把能力置为 new（默认 unknown 会保守不上报）
    resetThreadUnreadCapabilityForTest()
    noteThreadUnreadSupported()
    ;(Element.prototype as any).scrollIntoView = vi.fn()
    ;(getThread as any).mockResolvedValue({ code: 'OK', data: { messages: [], hasMore: false } })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('父消息「N 条回复 · M 新」+ 主列表不渲染线程回复', async () => {
    setMessages([
      rawMessage({ threadReplyCount: 5 }),
      rawMessage({ id: 'r1', content: '线程回复正文', parentId: 'p1' }),
    ])
    ;(getUnreadInfo as any).mockResolvedValue({
      code: 'OK',
      data: { unreadCount: 0, mentionCount: 0, firstUnreadMessageId: null, threadUnreads: [threadUnread('p1', 3)] },
    })

    const { container } = render(<ChannelPanel />)
    expect(await screen.findByText('5 条回复 · 3 新')).toBeTruthy()
    // 主列表只渲染顶层消息：回复正文不出现（只在线程抽屉里）
    await waitFor(() => expect(container.querySelectorAll('.message-row').length).toBe(1))
    expect(screen.queryByText('线程回复正文')).toBeNull()
  })

  it('老服务端不返回 threadUnreads 时回退一期本地计数（不出现「0 新」、胶囊仍是新回复色）', async () => {
    setMessages([rawMessage()])
    ;(getUnreadInfo as any).mockResolvedValue({
      code: 'OK',
      data: { unreadCount: 0, mentionCount: 0, firstUnreadMessageId: null },
    })
    act(() => { useMessageStore.getState().bumpThreadUnread(CHANNEL_ID, 'p1', 'r1') })

    const { container } = render(<ChannelPanel />)
    const pill = await screen.findByText('1 条新回复')
    expect(pill.className).toContain('thread-new-pill')
    expect(container.querySelector('.thread-new-pill')).toBeTruthy()
  })
})
