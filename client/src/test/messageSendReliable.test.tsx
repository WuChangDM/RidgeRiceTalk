import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import ChannelPanel from '@pages/MainLayout/ChannelPanel/ChannelPanel'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMessageStore } from '@stores/message/messageStore'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'

// api-core 全部 mock：本文件验证发送 pending 状态机（成功替换 / 失败标记 / 重试 / 删除）
// 与 ChannelPanel 发送路径的草稿保留契约，不触网。
vi.mock('@shared/api-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/api-core')>()
  return {
    ...actual,
    getMessages: vi.fn(),
    getThread: vi.fn(),
    sendMessage: vi.fn(),
    sendMessageWithFiles: vi.fn(),
    markChannelRead: vi.fn(() => Promise.resolve({ code: 'OK', data: { message: 'marked as read' } })),
    getUnreadInfo: vi.fn(() => Promise.resolve({ code: 'OK', data: { items: [] } })),
    upload: vi.fn(),
    downloadChannelFile: vi.fn(),
  }
})
import { getMessages, sendMessage as apiSendMessage } from '@shared/api-core'

const CHANNEL_ID = 'c1'

const SELF = {
  id: 'u1', username: 'alice', displayName: '爱丽丝', email: 'a@b.c',
  avatarUrl: 'http://s/a.png', role: 'member', status: 'online',
}

const resetStores = () => {
  useMessageStore.setState({
    messages: {}, threads: {}, threadLoading: {}, threadNewCount: {}, openThreadParentId: null,
  } as any)
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, name: '闲聊', type: 'text', position: 0, isPrivate: false }],
    activeChannelId: CHANNEL_ID,
  } as any)
  useAuthStore.setState({ user: SELF } as any)
  usePresenceStore.setState({ members: [] } as any)
}

// 服务端 POST 响应（author 完整，回显 clientMessageId）
const serverEcho = (id: string, content: string, cmid: string) => ({
  code: 'OK',
  data: {
    id, channelId: CHANNEL_ID, content, type: 'text',
    createdAt: '2026-10-02T00:00:00.000Z', clientMessageId: cmid,
    author: { id: 'u1', username: 'alice', displayName: '爱丽丝', avatar: 'http://s/a.png' },
  },
})

const mockEmptyChannel = () => {
  ;(getMessages as any).mockResolvedValue({ code: 'OK', data: { items: [], hasMore: false } })
}

describe('messageStore 发送 pending 状态机（A1 发送可靠性）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStores()
  })
  afterEach(() => vi.restoreAllMocks())

  it('发送即插入本地 pending 条目（status=sending、作者快照=当前登录用户）', async () => {
    ;(apiSendMessage as any).mockReturnValue(new Promise(() => {})) // REST 挂起
    void useMessageStore.getState().sendMessage(CHANNEL_ID, '你好').catch(() => {})
    await waitFor(() => expect(useMessageStore.getState().messages[CHANNEL_ID]).toHaveLength(1))
    const [m] = useMessageStore.getState().messages[CHANNEL_ID]
    expect(m.id).toMatch(/^pending-/)
    expect(m.status).toBe('sending')
    expect(m.username).toBe('爱丽丝')
    expect(m.displayName).toBe('爱丽丝')
    expect(m.avatar).toBe('http://s/a.png')
    expect(m.userId).toBe('u1')
    expect(m.clientMessageId).toBeTruthy()
    expect(m.content).toBe('你好')
  })

  it('REST 成功：以服务端消息原位替换 pending（换真实 id、清 sending 标记）', async () => {
    ;(apiSendMessage as any).mockImplementation(async (_ch: string, content: string, cmid: string) =>
      serverEcho('m-real', content, cmid))
    await useMessageStore.getState().sendMessage(CHANNEL_ID, '你好')
    const list = useMessageStore.getState().messages[CHANNEL_ID]
    expect(list).toHaveLength(1)
    expect(list[0].id).toBe('m-real')
    expect(list[0].status).toBeUndefined()
    expect(list[0].clientMessageId).toBe((apiSendMessage as any).mock.calls[0][2])
  })

  it('REST 失败：条目标记 status=failed（不丢弃，草稿语义由调用方保留）', async () => {
    ;(apiSendMessage as any).mockRejectedValue(new Error('Network error'))
    await useMessageStore.getState().sendMessage(CHANNEL_ID, '你好').catch(() => {})
    const [m] = useMessageStore.getState().messages[CHANNEL_ID]
    expect(m).toBeTruthy()
    expect(m.status).toBe('failed')
    expect(m.content).toBe('你好')
  })

  it('retryMessage：原 content + 原 clientMessageId 重发（服务端幂等），成功后原位替换', async () => {
    let calls = 0
    ;(apiSendMessage as any).mockImplementation(async (_ch: string, content: string, cmid: string) => {
      calls++
      if (calls === 1) throw new Error('Network error')
      return serverEcho('m-ok', content, cmid)
    })
    await useMessageStore.getState().sendMessage(CHANNEL_ID, '要重试的').catch(() => {})
    const failedId = useMessageStore.getState().messages[CHANNEL_ID][0].id
    await useMessageStore.getState().retryMessage(CHANNEL_ID, failedId)
    expect(calls).toBe(2)
    expect((apiSendMessage as any).mock.calls[1][1]).toBe('要重试的')
    expect((apiSendMessage as any).mock.calls[1][2]).toBe((apiSendMessage as any).mock.calls[0][2])
    const list = useMessageStore.getState().messages[CHANNEL_ID]
    expect(list).toHaveLength(1)
    expect(list[0].id).toBe('m-ok')
    expect(list[0].status).toBeUndefined()
  })

  it('retryMessage 失败：条目回到 failed（可再次重试/删除）', async () => {
    ;(apiSendMessage as any).mockRejectedValue(new Error('Network error'))
    await useMessageStore.getState().sendMessage(CHANNEL_ID, '还是失败').catch(() => {})
    const id = useMessageStore.getState().messages[CHANNEL_ID][0].id
    await useMessageStore.getState().retryMessage(CHANNEL_ID, id).catch(() => {})
    const [m] = useMessageStore.getState().messages[CHANNEL_ID]
    expect(m.status).toBe('failed')
    expect(useMessageStore.getState().messages[CHANNEL_ID]).toHaveLength(1)
  })

  it('removeMessage：移除本地 failed/pending 条目', async () => {
    ;(apiSendMessage as any).mockRejectedValue(new Error('x'))
    await useMessageStore.getState().sendMessage(CHANNEL_ID, '不要了').catch(() => {})
    const id = useMessageStore.getState().messages[CHANNEL_ID][0].id
    useMessageStore.getState().removeMessage(CHANNEL_ID, id)
    expect(useMessageStore.getState().messages[CHANNEL_ID]).toHaveLength(0)
  })
})

describe('fetchMessages 竞速修复：拉取合并保留本地 pending/failed 条目（B 批遗留竞速）', () => {
  // 修复前行为：fetchMessages 用 s.messages[channelId] = items 整体覆盖，
  // 「进频道立即发言 / 断线切频道回来」时 REST 拉取晚于 sendMessage 插入的 pending，
  // 用户刚发的消息（pending/failed）被服务端消息列表整体冲掉（凭空消失）。

  beforeEach(() => {
    vi.clearAllMocks()
    resetStores()
  })
  afterEach(() => vi.restoreAllMocks())

  it('发送挂起（pending）时 fetchMessages 返回 → pending 条目保留', async () => {
    ;(apiSendMessage as any).mockReturnValue(new Promise(() => {})) // REST 挂起
    void useMessageStore.getState().sendMessage(CHANNEL_ID, '还没发出去').catch(() => {})
    await waitFor(() => expect(useMessageStore.getState().messages[CHANNEL_ID]).toHaveLength(1))

    // fetch 返回一条历史消息（不含 pending 对应的服务端消息）
    ;(getMessages as any).mockResolvedValue({
      code: 'OK',
      data: { items: [{ id: 'm-old', channelId: CHANNEL_ID, content: '旧消息', createdAt: '2026-10-01T00:00:00Z', author: { id: 'u2', username: 'bob' } }], hasMore: false },
    })
    await useMessageStore.getState().fetchMessages(CHANNEL_ID)

    const list = useMessageStore.getState().messages[CHANNEL_ID]
    expect(list).toHaveLength(2)
    expect(list[0].id).toBe('m-old')
    const pending = list[1]
    expect(pending.id).toMatch(/^pending-/)
    expect(pending.status).toBe('sending')
    expect(pending.content).toBe('还没发出去')
  })

  it('failed 条目在 fetchMessages 后保留（断线切频道回来不丢失败消息）', async () => {
    ;(apiSendMessage as any).mockRejectedValue(new Error('Network error'))
    await useMessageStore.getState().sendMessage(CHANNEL_ID, '失败了的').catch(() => {})
    expect(useMessageStore.getState().messages[CHANNEL_ID][0].status).toBe('failed')

    ;(getMessages as any).mockResolvedValue({ code: 'OK', data: { items: [], hasMore: false } })
    await useMessageStore.getState().fetchMessages(CHANNEL_ID)

    const list = useMessageStore.getState().messages[CHANNEL_ID]
    expect(list).toHaveLength(1)
    expect(list[0].status).toBe('failed')
    expect(list[0].content).toBe('失败了的')
  })

  it('pending 的 clientMessageId 命中服务端条目（REST 响应丢失但已落库）→ 以服务端版本转正，不重复显示', async () => {
    const cmid = 'cm-lost-1'
    // 手工插入一个 pending 条目（模拟 sendMessage 已插入、REST 响应丢失的竞速态）
    useMessageStore.setState((s: any) => {
      s.messages[CHANNEL_ID] = [{
        id: `pending-${cmid}`, channelId: CHANNEL_ID, userId: 'u1', username: '爱丽丝',
        displayName: '爱丽丝', avatar: '', content: '实际已到达', type: 'text', parentId: null,
        clientMessageId: cmid, createdAt: '2026-10-02T00:00:00.000Z', status: 'sending', attachments: [],
      }]
    })

    // 服务端列表里已有同 clientMessageId 的真实消息（幂等落库成功）
    ;(getMessages as any).mockResolvedValue({
      code: 'OK',
      data: { items: [{ id: 'm-real-1', channelId: CHANNEL_ID, content: '实际已到达', createdAt: '2026-10-02T00:00:01.000Z', clientMessageId: cmid, author: { id: 'u1', username: 'alice', displayName: '爱丽丝' } }], hasMore: false },
    })
    await useMessageStore.getState().fetchMessages(CHANNEL_ID)

    const list = useMessageStore.getState().messages[CHANNEL_ID]
    expect(list).toHaveLength(1) // 本地 pending 被转正，不重复
    expect(list[0].id).toBe('m-real-1')
    expect(list[0].status).toBeUndefined()
  })

  it('同真实 id 命中时按 A1 字段级合并回填 author 快照（fetch 与 addMessage 同口径）', async () => {
    useMessageStore.setState((s: any) => {
      s.messages[CHANNEL_ID] = [{
        id: 'm-1', channelId: CHANNEL_ID, userId: 'u1', username: '爱丽丝',
        displayName: '爱丽丝', avatar: 'http://s/a.png', content: 'x', type: 'text', parentId: null,
        createdAt: '2026-10-01T00:00:00Z', attachments: [],
      }]
    })
    // 服务端版本 author 字段残缺（回声先落库的场景）→ fetch 合并时用本地快照回填
    ;(getMessages as any).mockResolvedValue({
      code: 'OK',
      data: { items: [{ id: 'm-1', channelId: CHANNEL_ID, content: 'x', createdAt: '2026-10-01T00:00:00Z', author: {} }], hasMore: false },
    })
    await useMessageStore.getState().fetchMessages(CHANNEL_ID)

    const [m] = useMessageStore.getState().messages[CHANNEL_ID]
    expect(m.username).toBe('爱丽丝')
    expect(m.avatar).toBe('http://s/a.png')
  })
})

describe('ChannelPanel 发送可靠性（草稿保留 / failed 气泡动作）', () => {
  let scrollIntoViewMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    resetStores()
    scrollIntoViewMock = vi.fn()
    ;(Element.prototype as any).scrollIntoView = scrollIntoViewMock
  })
  afterEach(() => vi.restoreAllMocks())

  // 空频道下发送前先等 fetchMessages 落地：render 即拉取消息，若在其完成前发送，
  // fetch 的整体覆盖会冲掉刚插入的 pending（与真实「进频道立即发言」同款竞速，属既有行为）。
  const typeAndSend = async (text: string) => {
    await screen.findByText('暂无消息，发送第一条消息吧')
    fireEvent.change(screen.getByLabelText('消息输入框'), { target: { value: text } })
    fireEvent.click(screen.getByLabelText('发送消息'))
  }

  it('发送失败：气泡出现 failed 标记，草稿保留原文（不再静默丢消息）', async () => {
    mockEmptyChannel()
    ;(apiSendMessage as any).mockRejectedValue(new Error('Network error'))
    const { container } = render(<ChannelPanel />)
    await typeAndSend('别丢我')
    await waitFor(() => expect(container.querySelector('.msg-fail')).toBeTruthy())
    expect(container.querySelector('.msg-fail')!.textContent).toContain('未送达')
    expect((screen.getByLabelText('消息输入框') as HTMLInputElement).value).toBe('别丢我')
  })

  it('hover failed 气泡出现「重试」「删除」；重试用原 content + 原 clientMessageId，成功后替换', async () => {
    mockEmptyChannel()
    let calls = 0
    ;(apiSendMessage as any).mockImplementation(async (_ch: string, content: string, cmid: string) => {
      calls++
      if (calls === 1) throw new Error('Network error')
      return serverEcho('m-ok', content, cmid)
    })
    const { container } = render(<ChannelPanel />)
    await typeAndSend('别丢我')
    await waitFor(() => expect(container.querySelector('.msg-fail')).toBeTruthy())

    const retryBtn = screen.getByRole('button', { name: '重试' })
    expect(screen.getByRole('button', { name: '删除' })).toBeTruthy()
    fireEvent.click(retryBtn)

    await waitFor(() => expect(calls).toBe(2))
    expect((apiSendMessage as any).mock.calls[1][1]).toBe('别丢我')
    expect((apiSendMessage as any).mock.calls[1][2]).toBe((apiSendMessage as any).mock.calls[0][2])
    // 成功后 failed 标记消失（替换为真实消息）；草稿与该消息原文相同 → 同步清空防重复发送
    await waitFor(() => expect(container.querySelector('.msg-fail')).toBeNull())
    expect(container.textContent).toContain('别丢我')
    expect((screen.getByLabelText('消息输入框') as HTMLInputElement).value).toBe('')
  })

  it('重试成功且草稿仍是该消息原文时清空草稿（防重复发送）；草稿已改动则保留', async () => {
    mockEmptyChannel()
    let calls = 0
    ;(apiSendMessage as any).mockImplementation(async (_ch: string, content: string, cmid: string) => {
      calls++
      if (calls === 1) throw new Error('Network error')
      return serverEcho('m-ok', content, cmid)
    })
    const { container } = render(<ChannelPanel />)
    await typeAndSend('重试后清我')
    await waitFor(() => expect(container.querySelector('.msg-fail')).toBeTruthy())
    // 用户在等待期间继续编辑草稿 → 重试成功后不应误清新草稿
    fireEvent.change(screen.getByLabelText('消息输入框'), { target: { value: '我改了新内容' } })
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(container.querySelector('.msg-fail')).toBeNull())
    expect((screen.getByLabelText('消息输入框') as HTMLInputElement).value).toBe('我改了新内容')
  })

  it('点击「删除」：本地 failed 条目移除', async () => {
    mockEmptyChannel()
    ;(apiSendMessage as any).mockRejectedValue(new Error('Network error'))
    const { container } = render(<ChannelPanel />)
    await typeAndSend('不要了')
    await waitFor(() => expect(container.querySelector('.msg-fail')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    await waitFor(() => expect(container.querySelector('.msg-fail')).toBeNull())
    expect(container.textContent).toContain('暂无消息')
  })
})
