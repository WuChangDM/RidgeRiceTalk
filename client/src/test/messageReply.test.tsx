import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import ChannelPanel from '@pages/MainLayout/ChannelPanel/ChannelPanel'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMessageStore } from '@stores/message/messageStore'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'

// api-core 全部 mock：本文件只验证回复 UI 与 parentId 接线，不触网。
// 保留真实实现（apiGet/apiPost 等）以免 import 报错。
vi.mock('@shared/api-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/api-core')>()
  return {
    ...actual,
    getMessages: vi.fn(),
    getThread: vi.fn(),
    // A9 二期：ChannelPanel 进频道会拉权威未读快照，mock 掉避免真实网络（ECONNREFUSED 噪声）
    getUnreadInfo: vi.fn(() => Promise.resolve({ code: 'OK', data: { unreadCount: 0, mentionCount: 0, firstUnreadMessageId: null, threadUnreads: [] } })),
    sendMessage: vi.fn(),
    sendMessageWithFiles: vi.fn(),
    // T5：ChannelPanel mount 决策点会 mark-read，mock 掉避免真实网络请求
    markChannelRead: vi.fn(() => Promise.resolve({ code: 'OK', data: { message: 'marked as read' } })),
    upload: vi.fn(),
    downloadChannelFile: vi.fn(),
  }
})
import { getMessages, getThread, sendMessage as apiSendMessage, sendMessageWithFiles } from '@shared/api-core'

const CHANNEL_ID = 'c1'

// 服务端 GET /channels/:id/messages 的原始形状（author 为嵌套对象、replyTo 由服务端批量补出）
const rawMessage = (over: Record<string, unknown> = {}) => ({
  id: 'm1',
  channelId: CHANNEL_ID,
  content: '原始消息',
  type: 'text',
  createdAt: '2026-09-14T10:00:00.000Z',
  author: { id: 'u1', username: 'alice', displayName: '爱丽丝', avatar: '' },
  ...over,
})

const setMessages = (items: any[]) => {
  ;(getMessages as any).mockResolvedValue({ code: 'OK', data: { items, hasMore: false } })
}

const typeAndSend = (text: string) => {
  fireEvent.change(screen.getByLabelText('消息输入框'), { target: { value: text } })
  fireEvent.click(screen.getByLabelText('发送消息'))
}

const setupStores = () => {
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, name: '闲聊', type: 'text', position: 0, isPrivate: false }],
    activeChannelId: CHANNEL_ID,
  })
  useMessageStore.setState({ messages: {}, threads: {}, threadLoading: {}, isLoading: false })
  useAuthStore.setState({
    user: {
      id: 'u1', username: 'alice', displayName: '爱丽丝', email: 'a@b.c',
      role: 'member', status: 'online',
    } as any,
  })
  usePresenceStore.setState({ members: [] })
}

let scrollIntoViewMock: ReturnType<typeof vi.fn>

describe('ChannelPanel 消息线程 / 回复 UI', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setupStores()
    // happy-dom 未实现 scrollIntoView（自动滚底与跳转定位都用到）
    scrollIntoViewMock = vi.fn()
    ;(Element.prototype as any).scrollIntoView = scrollIntoViewMock
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('点击「回复」后发送的消息把被回复消息 id 作为 parentId 传给 sendMessage', async () => {
    setMessages([rawMessage({ id: 'm1', content: '原始消息' })])
    ;(apiSendMessage as any).mockResolvedValue({
      code: 'OK',
      data: rawMessage({ id: 'm2', content: '我的回复', parentId: 'm1' }),
    })

    const { container } = render(<ChannelPanel />)
    await screen.findByText('原始消息')

    // 悬停工具条里的「回复」（复用既有 .message-actions 样式）
    fireEvent.click(screen.getByTitle('回复该消息'))

    // 输入区上方出现「正在回复 X」状态条
    const replyBar = container.querySelector('.reply-bar') as HTMLElement
    expect(replyBar).toBeTruthy()
    expect(replyBar.textContent).toContain('正在回复')
    expect(replyBar.textContent).toContain('爱丽丝')

    typeAndSend('我的回复')

    await waitFor(() => expect(apiSendMessage).toHaveBeenCalledTimes(1))
    expect(apiSendMessage).toHaveBeenCalledWith(CHANNEL_ID, '我的回复', expect.any(String), 'm1')
    // 发送后状态条收起
    await waitFor(() => expect(container.querySelector('.reply-bar')).toBeNull())
  })

  it('回复 + 附件时，multipart 路径同样带上 parentId（sendMessageWithFiles 尾参，T5/M9-①）', async () => {
    setMessages([rawMessage({ id: 'm1', content: '原始消息' })])
    ;(sendMessageWithFiles as any).mockResolvedValue({ code: 'OK', data: rawMessage({ id: 'm4', parentId: 'm1' }) })

    const { container } = render(<ChannelPanel />)
    await screen.findByText('原始消息')

    fireEvent.click(screen.getByTitle('回复该消息'))
    expect(container.querySelector('.reply-bar')).toBeTruthy()

    // 通过隐藏的 file input 选一个附件（复用既有上传入口）
    const fileInput = container.querySelector('#win-file-upload') as HTMLInputElement
    fireEvent.change(fileInput, {
      target: { files: [new File(['hello'], 'a.txt', { type: 'text/plain' })] },
    })
    fireEvent.change(screen.getByLabelText('消息输入框'), { target: { value: '带附件的回复' } })
    fireEvent.click(screen.getByLabelText('发送消息'))

    // T5/M9-①：调用点不再本地组装 FormData（postMessageWithFiles 已删），
    // 统一走 api-core 的 sendMessageWithFiles，parentId 经尾参传入，由 api-core 组装 multipart。
    await waitFor(() => expect(sendMessageWithFiles).toHaveBeenCalledTimes(1))
    const [channelId, content, files, clientMessageId, , signal, parentId] = (sendMessageWithFiles as any).mock.calls[0]
    expect(channelId).toBe(CHANNEL_ID)
    expect(content).toBe('带附件的回复')
    expect(files).toHaveLength(1)
    expect(clientMessageId).toEqual(expect.any(String))
    // 上传可取消：signal 必须透传（AbortController.signal），不能被吞掉
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(parentId).toBe('m1')
  })

  it('取消回复后发送的消息不带 parentId', async () => {
    setMessages([rawMessage({ id: 'm1', content: '原始消息' })])
    ;(apiSendMessage as any).mockResolvedValue({
      code: 'OK',
      data: rawMessage({ id: 'm3', content: '普通消息' }),
    })

    const { container } = render(<ChannelPanel />)
    await screen.findByText('原始消息')

    fireEvent.click(screen.getByTitle('回复该消息'))
    expect(container.querySelector('.reply-bar')).toBeTruthy()

    // 状态条上的取消按钮
    fireEvent.click(screen.getByLabelText('取消回复'))
    await waitFor(() => expect(container.querySelector('.reply-bar')).toBeNull())

    typeAndSend('普通消息')

    await waitFor(() => expect(apiSendMessage).toHaveBeenCalledTimes(1))
    expect(apiSendMessage).toHaveBeenCalledWith(CHANNEL_ID, '普通消息', expect.any(String), undefined)
  })

  it('带 replyTo 的顶层消息渲染出引用条（作者 + 内容摘要）', async () => {
    // A9 §7.6.1：主列表只渲染顶层消息，引用条是「顶层消息引用另一条顶层消息」的普通回复场景；
    // 线程回复（parentId 非空）只在线程抽屉里出现，不在主列表断言。
    setMessages([
      rawMessage({ id: 'm1', content: '原始消息' }),
      rawMessage({
        id: 'm2',
        content: '这是一条引用回复',
        replyTo: { id: 'm1', username: '爱丽丝', content: '原始消息', createdAt: '2026-09-14T10:00:00.000Z' },
      }),
    ])

    const { container } = render(<ChannelPanel />)
    await screen.findByText('这是一条引用回复')

    const quote = container.querySelector('.message-quote') as HTMLElement
    expect(quote).toBeTruthy()
    expect(quote.textContent).toContain('爱丽丝')
    expect(quote.textContent).toContain('原始消息')
  })

  it('点击引用条定位到原消息并高亮', async () => {
    setMessages([
      rawMessage({ id: 'm1', content: '原始消息' }),
      rawMessage({
        id: 'm2',
        content: '这是一条引用回复',
        replyTo: { id: 'm1', username: '爱丽丝', content: '原始消息', createdAt: '2026-09-14T10:00:00.000Z' },
      }),
    ])

    const { container } = render(<ChannelPanel />)
    await screen.findByText('这是一条引用回复')

    fireEvent.click(screen.getByTitle('跳转到被回复的消息'))

    // 跳转目标行拿到 .highlight（用于短暂闪烁）
    const highlighted = container.querySelector('.message-row.highlight') as HTMLElement
    expect(highlighted).toBeTruthy()
    expect(highlighted.getAttribute('data-message-id')).toBe('m1')
    expect(scrollIntoViewMock).toHaveBeenCalled()
  })

  it('主列表不渲染 parentId 非空的线程回复（A9 §7.6.1 客户端兜底）', async () => {
    // 服务端已按 parent_id IS NULL 过滤；这里故意把一条线程回复塞进 getMessages 返回值，
    // 锁住 ChannelPanel 的 topLevelMessages 兜底，防止回复重新出现在主列表。
    setMessages([
      rawMessage({ id: 'm1', content: '原始消息' }),
      rawMessage({
        id: 'm2',
        content: '这是一条线程回复',
        parentId: 'm1',
        replyTo: { id: 'm1', username: '爱丽丝', content: '原始消息', createdAt: '2026-09-14T10:00:00.000Z' },
      }),
    ])

    const { container } = render(<ChannelPanel />)
    await screen.findByText('原始消息')

    expect(screen.queryByText('这是一条线程回复')).toBeNull()
    expect(container.querySelector('[data-message-id="m2"]')).toBeNull()
    // 顶层消息正常渲染
    expect(container.querySelector('[data-message-id="m1"]')).toBeTruthy()
  })

  it('点「查看回复」打开线程侧栏，按 parentId 拉取并展示回复', async () => {
    // 父消息为顶层消息，回复数来自服务端批量下发的 threadReplyCount
    setMessages([rawMessage({ id: 'm1', content: '原始消息', threadReplyCount: 1 })])
    // 服务端 GET /api/messages/:id/thread 响应用 data.messages（handler.go GetThread）
    ;(getThread as any).mockResolvedValue({
      code: 'OK',
      data: {
        messages: [rawMessage({ id: 'm2', content: '线程里的回复', parentId: 'm1' })],
        hasMore: false,
        total: 1,
      },
    })

    const { container } = render(<ChannelPanel />)
    await screen.findByText('原始消息')

    // 悬停工具条：该消息 threadReplyCount>0 时才出现「查看回复」
    fireEvent.click(screen.getByTitle('查看该消息的回复'))

    await waitFor(() => expect(getThread).toHaveBeenCalledWith('m1'))
    const drawer = container.querySelector('.thread-drawer') as HTMLElement
    expect(drawer).toBeTruthy()
    // 侧栏头部是父消息摘要，列表是回复
    expect(drawer.textContent).toContain('爱丽丝')
    expect(await screen.findByText('线程里的回复')).toBeTruthy()
  })
})
