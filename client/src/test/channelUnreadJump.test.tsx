import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react'
import ChannelPanel from '@pages/MainLayout/ChannelPanel/ChannelPanel'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMessageStore } from '@stores/message/messageStore'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'

// F29「未读消息滚动定位」回归测试。
// 修复前 ChannelPanel 里的 firstUnreadRef 从未被挂到任何节点（ref={firstUnreadRef} 出现 0 次），
// 分支恒不执行，本文件全部用例在修复前必然失败。
vi.mock('@shared/api-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/api-core')>()
  return {
    ...actual,
    getMessages: vi.fn(),
    getThread: vi.fn(),
    getUnreadInfo: vi.fn(),
    sendMessage: vi.fn(),
    sendMessageWithFiles: vi.fn(),
    upload: vi.fn(),
    downloadChannelFile: vi.fn(),
    // T5 mark-read：必须 resolve，否则 ChannelPanel.markRead 的 .then 链会抛 TypeError。
    // vi.clearAllMocks() 只清调用记录不清实现，工厂里给定的 resolve 全程有效。
    markChannelRead: vi.fn(() => Promise.resolve({ code: 'OK', data: { message: 'marked as read' } })),
  }
})
import { getMessages, getUnreadInfo, markChannelRead } from '@shared/api-core'

const CHANNEL_ID = 'c1'
const OTHER_CHANNEL_ID = 'c2'

// 服务端原始形状（作者是嵌套的 author 对象，无 userId/username 平铺字段），
// 与 messageStore.normalizeMessage 的入参一致；故 fixture 返回 any。
const rawMessage = (over: Record<string, unknown> = {}): any => ({
  id: 'm1',
  channelId: CHANNEL_ID,
  content: '消息内容',
  type: 'text',
  createdAt: '2026-09-14T10:00:00.000Z',
  author: { id: 'u1', username: 'alice', displayName: '爱丽丝', avatar: '' },
  ...over,
})

const setMessages = (items: any[]) => {
  ;(getMessages as any).mockResolvedValue({ code: 'OK', data: { items, hasMore: false } })
}

// 服务端 GET /api/channels/:id/unread → message.UnreadInfo，字段是 firstUnreadMessageId
const setUnread = (firstUnreadMessageId: string | null) => {
  ;(getUnreadInfo as any).mockResolvedValue({
    code: 'OK',
    data: { unreadCount: firstUnreadMessageId ? 3 : 0, mentionCount: 0, firstUnreadMessageId },
  })
}

const CHANNELS = [
  { id: CHANNEL_ID, name: '闲聊', type: 'text' as const, position: 0, isPrivate: false },
  { id: OTHER_CHANNEL_ID, name: '其它', type: 'text' as const, position: 1, isPrivate: false },
]

const setupStores = (activeChannelId = CHANNEL_ID) => {
  useChannelStore.setState({ channels: CHANNELS, activeChannelId })
  useMessageStore.setState({
    messages: {},
    threads: {},
    threadLoading: {},
    isLoading: false,
    firstUnreadByChannel: {},
    firstUnreadId: null,
  })
  useAuthStore.setState({
    user: {
      id: 'u1', username: 'alice', displayName: '爱丽丝', email: 'a@b.c',
      role: 'member', status: 'online',
    } as any,
  })
  usePresenceStore.setState({ members: [] })
}

let scrollIntoViewMock: ReturnType<typeof vi.fn>
let rafQueue: FrameRequestCallback[]

describe('ChannelPanel F29 未读消息滚动定位', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setupStores()
    // happy-dom 未实现 scrollIntoView / requestAnimationFrame 的真实时序：
    // rAF 收进队列由用例手动 flush，才能区分「未读定位」与「滚到底部」两条滚动路径。
    scrollIntoViewMock = vi.fn()
    ;(Element.prototype as any).scrollIntoView = scrollIntoViewMock
    rafQueue = []
    const rafMock = vi.fn((cb: FrameRequestCallback) => { rafQueue.push(cb); return rafQueue.length })
    // ChannelPanel 在 effect 里以自由变量调用 requestAnimationFrame，运行时才查全局 → stubGlobal 生效。
    // 注意：上一行以 `})` 结束，本行不要以 `(` 开头（ASI 会把它解析成「调用 rafMock」，
    // 返回的 number 上再挂属性会抛 TypeError，且本行后面的 stubGlobal 不会执行）。
    vi.stubGlobal('requestAnimationFrame', rafMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const flushRaf = async () => {
    await act(async () => {
      const pending = rafQueue.splice(0, rafQueue.length)
      pending.forEach((cb) => cb(0))
    })
  }

  const THREE_MESSAGES = [
    rawMessage({ id: 'm1', content: '最早的消息' }),
    rawMessage({ id: 'm2', content: '中间的消息' }),
    rawMessage({ id: 'm3', content: '最新的消息' }),
  ]

  const messageRow = (container: HTMLElement, id: string) =>
    container.querySelector(`.message-row[data-message-id="${id}"]`) as HTMLElement

  it('存在首条未读时滚动到该消息（而不是滚到底部）并渲染「以下是新消息」分隔条', async () => {
    setMessages(THREE_MESSAGES)
    setUnread('m2')

    const { container } = render(<ChannelPanel />)
    await screen.findByText('中间的消息')
    await waitFor(() => expect(getUnreadInfo).toHaveBeenCalledWith(CHANNEL_ID))
    // 滚动是 rAF 延迟执行的：flush 之前不应发生滚动（同时反证 stub 确实拦到了
    // ChannelPanel 里的自由变量 requestAnimationFrame，否则 flushRaf 推进不了队列）
    expect(scrollIntoViewMock).not.toHaveBeenCalled()
    await flushRaf()

    // 滚动发生在首条未读那一行，且以居中方式定位
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1)
    expect(scrollIntoViewMock.mock.instances[0]).toBe(messageRow(container, 'm2'))
    expect(scrollIntoViewMock.mock.calls[0][0]).toMatchObject({ block: 'center' })

    // 分隔条挂在首条未读上方（DOM 顺序上位于 m1 与 m2 之间）
    const divider = container.querySelector('.unread-divider') as HTMLElement
    expect(divider).toBeTruthy()
    expect(divider.textContent).toContain('以下是新消息')
    expect(divider.getAttribute('role')).toBe('separator')
    const rows = Array.from(container.querySelectorAll('.message-list > *'))
    expect(rows.indexOf(divider)).toBeGreaterThan(rows.indexOf(messageRow(container, 'm1')))
    expect(rows.indexOf(divider)).toBeLessThan(rows.indexOf(messageRow(container, 'm2')))

    // 定位成功后也要高亮该消息（与「点击引用条跳转」同一套视觉反馈）
    expect(messageRow(container, 'm2').className).toContain('highlight')
  })

  it('无未读时滚到底部（走 messagesEndRef，不产生未读分隔条）', async () => {
    setMessages(THREE_MESSAGES)
    setUnread(null)

    const { container } = render(<ChannelPanel />)
    await screen.findByText('最新的消息')
    await waitFor(() => expect(getUnreadInfo).toHaveBeenCalledWith(CHANNEL_ID))
    expect(scrollIntoViewMock).not.toHaveBeenCalled()
    await flushRaf()

    expect(container.querySelector('.unread-divider')).toBeNull()
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1)
    // 滚动目标是列表末尾的哨兵节点，而不是某条消息行
    const scrolled = scrollIntoViewMock.mock.instances[0] as HTMLElement
    expect(scrolled.className).not.toContain('message-row')
    expect(scrolled).toBe(container.querySelector('.message-list')!.lastElementChild)
  })

  it('未读不在已加载窗口内时不猜测位置：既不滚动到任何消息行，也不显示分隔条，退化为滚到底部', async () => {
    // 首条未读在更早的分页里，当前只加载到最近 3 条
    setMessages(THREE_MESSAGES)
    setUnread('m-old-not-loaded')

    const { container } = render(<ChannelPanel />)
    await screen.findByText('最新的消息')
    await waitFor(() => expect(getUnreadInfo).toHaveBeenCalledWith(CHANNEL_ID))
    expect(scrollIntoViewMock).not.toHaveBeenCalled()
    await flushRaf()

    expect(container.querySelector('.unread-divider')).toBeNull()
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1)
    const scrolled = scrollIntoViewMock.mock.instances[0] as HTMLElement
    expect(scrolled.className).not.toContain('message-row')
    expect(scrolled).toBe(container.querySelector('.message-list')!.lastElementChild)
  })

  it('未读接口失败时按无未读处理，不抛出、正常滚到底部', async () => {
    setMessages(THREE_MESSAGES)
    ;(getUnreadInfo as any).mockRejectedValue(new Error('HTTP 404'))

    const { container } = render(<ChannelPanel />)
    await screen.findByText('最新的消息')
    await flushRaf()

    expect(container.querySelector('.unread-divider')).toBeNull()
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1)
    const scrolled = scrollIntoViewMock.mock.instances[0] as HTMLElement
    expect(scrolled).toBe(container.querySelector('.message-list')!.lastElementChild)
  })

  it('定位只做一次：之后新消息到达不再把视图拽回未读位置', async () => {
    setMessages(THREE_MESSAGES)
    setUnread('m2')

    const { container } = render(<ChannelPanel />)
    await screen.findByText('中间的消息')
    await flushRaf()
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1)

    // 新消息经 WS 到达
    await act(async () => {
      useMessageStore.getState().addMessage(rawMessage({ id: 'm4', content: '新到达的消息' }))
    })
    await flushRaf()

    // 新增了第二次滚动，但目标是底部哨兵，而不是再次跳到 m2
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(2)
    const second = scrollIntoViewMock.mock.instances[1] as HTMLElement
    expect(second.className).not.toContain('message-row')
    expect(second).toBe(container.querySelector('.message-list')!.lastElementChild)
    // 分隔条仍在首条未读处
    expect(container.querySelector('.unread-divider')!.textContent).toContain('以下是新消息')
    expect(messageRow(container, 'm2').previousElementSibling).toBe(container.querySelector('.unread-divider'))
  })

  it('按频道存放未读位置：切到另一频道时不会沿用上一个频道的未读 id，也不会串分隔条', async () => {
    setMessages([rawMessage({ id: 'x1', content: '其它频道的消息', channelId: OTHER_CHANNEL_ID })])
    // 当前频道 c1 的未读是 m2，但 c1 的消息尚未拉到 → 记录里应写 c1，而不是活动频道 c2
    setUnread(null)

    const { container, rerender } = render(<ChannelPanel />)
    await screen.findByText('其它频道的消息')
    await waitFor(() => expect(getUnreadInfo).toHaveBeenCalledWith(CHANNEL_ID))
    await flushRaf()
    expect(container.querySelector('.unread-divider')).toBeNull()

    // 换到 c2：重新拉未读，c1 的未读值不得泄漏过来
    await act(async () => {
      useChannelStore.setState({ activeChannelId: OTHER_CHANNEL_ID })
    })
    rerender(<ChannelPanel />)
    await waitFor(() => expect(getUnreadInfo).toHaveBeenCalledWith(OTHER_CHANNEL_ID))
    await flushRaf()

    // T5 后：进入 c1（无未读）决策点会 mark-read 并删除锚点键，故为 undefined 而非 null；
    // 两种取值都不携带旧未读 id，「不串频道」语义不变
    expect(useMessageStore.getState().firstUnreadByChannel[CHANNEL_ID]).toBeFalsy()
    expect(container.querySelector('.unread-divider')).toBeNull()
  })

  it('离开后重新进入同一频道会再次按未读定位；同一批消息被重新拉取不会把视图拽回底部', async () => {
    // 让消息/未读按频道区分：c2 没有消息也没有未读，便于观察「回到 c1」时的重新定位
    ;(getMessages as any).mockImplementation(async (channelId: string) => ({
      code: 'OK',
      data: { items: channelId === CHANNEL_ID ? THREE_MESSAGES : [], hasMore: false },
    }))
    ;(getUnreadInfo as any).mockImplementation(async (channelId: string) => ({
      code: 'OK',
      data: {
        unreadCount: channelId === CHANNEL_ID ? 3 : 0,
        mentionCount: 0,
        firstUnreadMessageId: channelId === CHANNEL_ID ? 'm2' : null,
      },
    }))

    const { container } = render(<ChannelPanel />)
    await screen.findByText('中间的消息')
    await flushRaf()
    expect(scrollIntoViewMock.mock.instances[0]).toBe(messageRow(container, 'm2'))

    scrollIntoViewMock.mockClear()
    await act(async () => {
      useChannelStore.setState({ activeChannelId: OTHER_CHANNEL_ID })
    })
    await flushRaf()
    expect(scrollIntoViewMock).not.toHaveBeenCalled()

    // 切回 c1：mock 的未读接口固定返回 m2（不感知服务端已读状态），应再次定位到 m2。
    // T5 后客户端首次进入时已 mark-read(m2)，重进时 markRead 按「频道+消息」幂等跳过重复上报；
    // 且 c1 消息被重新拉取一遍（末条仍是 m3）不产生第二次滚动，视图不会被拽回底部。
    await act(async () => {
      useChannelStore.setState({ activeChannelId: CHANNEL_ID })
    })
    await screen.findByText('中间的消息')
    await flushRaf()
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1)
    expect(scrollIntoViewMock.mock.instances[0]).toBe(messageRow(container, 'm2'))
  })

  it('msg.unreadCount>0 也不影响定位：只看 firstUnreadMessageId', async () => {
    setMessages(THREE_MESSAGES)
    ;(getUnreadInfo as any).mockResolvedValue({
      code: 'OK',
      data: { unreadCount: 5, mentionCount: 0, firstUnreadMessageId: 'm3' },
    })

    const { container } = render(<ChannelPanel />)
    await screen.findByText('最新的消息')
    await flushRaf()

    expect(scrollIntoViewMock.mock.instances[0]).toBe(messageRow(container, 'm3'))
    expect(container.querySelector('.unread-divider')!.textContent).toContain('以下是新消息')
  })

  it('手动点击引用条跳转仍按既有路径工作（未读逻辑未破坏它）', async () => {
    setMessages([
      rawMessage({ id: 'm1', content: '原始消息' }),
      rawMessage({
        id: 'm2',
        content: '这是一条回复',
        // A9 二期：主列表只渲染顶层消息（parentId 为空），此用例只验证「引用条跳转」，
        // 故 m2 保持顶层（引用另一个消息不等于线程回复）。
        replyTo: { id: 'm1', username: '爱丽丝', content: '原始消息', createdAt: '2026-09-14T10:00:00.000Z' },
      }),
    ])
    setUnread(null)

    const { container } = render(<ChannelPanel />)
    await screen.findByText('这是一条回复')
    await flushRaf()
    scrollIntoViewMock.mockClear()

    fireEvent.click(screen.getByTitle('跳转到被回复的消息'))
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1)
    expect(scrollIntoViewMock.mock.instances[0]).toBe(messageRow(container, 'm1'))
  })

  // ===== T5 mark-read 接线 =====
  it('T5: 进入频道定位到未读处后 mark-read 到定位点（而不是最新一条）', async () => {
    setMessages(THREE_MESSAGES)
    setUnread('m2')

    render(<ChannelPanel />)
    await screen.findByText('中间的消息')
    await flushRaf()

    expect(markChannelRead).toHaveBeenCalledWith(CHANNEL_ID, 'm2')
    expect(markChannelRead).not.toHaveBeenCalledWith(CHANNEL_ID, 'm3')
  })

  it('T5: 无未读进入频道 mark-read 到最新一条', async () => {
    setMessages(THREE_MESSAGES)
    setUnread(null)

    render(<ChannelPanel />)
    await screen.findByText('最新的消息')
    await flushRaf()

    expect(markChannelRead).toHaveBeenCalledWith(CHANNEL_ID, 'm3')
  })

  it('T5: mark-read 成功后清红点并删除未读定位锚点键', async () => {
    setMessages(THREE_MESSAGES)
    setUnread('m2')
    useMessageStore.setState({
      unreadMap: { [CHANNEL_ID]: { channelId: CHANNEL_ID, unread: 3, mentions: 0, firstUnreadId: 'm2' } },
    } as any)

    render(<ChannelPanel />)
    await screen.findByText('中间的消息')
    // markChannelRead 的 .then 是微任务：等 promise 链收敛。
    // 删键而非置 null：null 键表示「已确认无未读」，会让 F29 决策不再等未读信息返回；
    // 删键回到「未知」状态，切回频道时重新等 GET /unread 权威结果。
    await waitFor(() => {
      expect(useMessageStore.getState().unreadMap[CHANNEL_ID]).toBeUndefined()
      expect(useMessageStore.getState().firstUnreadByChannel[CHANNEL_ID]).toBeUndefined()
    })
  })

  it('T5: 同一位置只上报一次（滚动事件反复触发不重复调用），位置变化才再次上报', async () => {
    setMessages(THREE_MESSAGES)
    setUnread(null)

    const { container } = render(<ChannelPanel />)
    await screen.findByText('最新的消息')
    await flushRaf()
    // 进入频道决策点已上报 (c1, m3)
    expect(markChannelRead).toHaveBeenCalledTimes(1)

    // happy-dom 下列表元素无布局，scrollTop/clientHeight/scrollHeight 均为 0 → 判定为贴底。
    // 连续滚动多次：同一「频道+消息」幂等，不再重复上报。
    const list = container.querySelector('.message-list') as HTMLElement
    await act(async () => {
      fireEvent.scroll(list)
      fireEvent.scroll(list)
      fireEvent.scroll(list)
    })
    expect(markChannelRead).toHaveBeenCalledTimes(1)

    // 新消息到达后位置变化 → 再次上报到新的最新一条
    await act(async () => {
      useMessageStore.getState().addMessage(rawMessage({ id: 'm4', content: '新到达的消息' }))
    })
    await act(async () => {
      fireEvent.scroll(list)
    })
    expect(markChannelRead).toHaveBeenCalledTimes(2)
    expect(markChannelRead).toHaveBeenLastCalledWith(CHANNEL_ID, 'm4')
  })

  it('T5: mark-read 失败不 crash，回滚幂等标记允许后续重试', async () => {
    ;(markChannelRead as any).mockRejectedValueOnce(new Error('HTTP 500'))
    setMessages(THREE_MESSAGES)
    setUnread(null)

    const { container } = render(<ChannelPanel />)
    await screen.findByText('最新的消息')
    await flushRaf()
    // promise reject 被捕获：不产生 unhandled rejection 且红点保留
    await waitFor(() => {
      expect(markChannelRead).toHaveBeenCalledTimes(1)
    })
    // 失败不清红点/锚点
    expect(container.querySelector('.unread-divider')).toBeNull() // 无未读本就无分隔条
    // 回滚后滚动到底再次触发可重试（此次 resolve）
    const list = container.querySelector('.message-list') as HTMLElement
    await act(async () => {
      fireEvent.scroll(list)
    })
    expect(markChannelRead).toHaveBeenCalledTimes(2)
  })
})
