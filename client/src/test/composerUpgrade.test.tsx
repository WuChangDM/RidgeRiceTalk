import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import ChannelPanel from '@pages/MainLayout/ChannelPanel/ChannelPanel'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMessageStore } from '@stores/message/messageStore'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'

// B6 + B5/U17 composer 升级行为回归：
//   - textarea Enter 发送 / Shift+Enter 不发送（换行走浏览器默认）；
//   - 中文输入法组合中（compositionstart~end）Enter 不发送，组合结束恢复；
//   - emoji 插入到光标位置且焦点回流、光标落在插入内容之后；
//   - @候选点击插入后焦点回流 composer，光标置于 token 之后；
//   - @候选 ↑↓ 移动高亮、Enter 选中活动候选。
// api 全 mock（与 messageSendReliable.test.tsx 同款桩），不触网。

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
    // NJ-8：picker 打开时按 TTL 保鲜拉取服务器表情列表，测试环境不触网
    getEmojis: vi.fn(() => Promise.resolve({ code: 'OK', data: [] })),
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
    pendingJumpTarget: null,
  } as any)
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, name: '闲聊', type: 'text', position: 0, isPrivate: false }],
    activeChannelId: CHANNEL_ID,
  } as any)
  useAuthStore.setState({ user: SELF } as any)
  usePresenceStore.setState({ members: [] } as any)
}

const mockEmptyChannel = () => {
  ;(getMessages as any).mockResolvedValue({ code: 'OK', data: { items: [], hasMore: false } })
}

const getComposer = () => screen.getByLabelText('消息输入框') as HTMLTextAreaElement

describe('composer 升级（B6 textarea + B5/U17 emoji）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStores()
    mockEmptyChannel()
    localStorage.clear()
  })
  afterEach(() => vi.restoreAllMocks())

  it('textarea 渲染（rows=1 自增高基类），Enter 发送、清空草稿', async () => {
    ;(apiSendMessage as any).mockResolvedValue({
      code: 'OK',
      data: { id: 'm1', channelId: CHANNEL_ID, content: '你好', type: 'text', createdAt: '2026-10-02T00:00:00.000Z' },
    })
    render(<ChannelPanel />)
    const composer = getComposer()
    expect(composer.tagName).toBe('TEXTAREA')
    fireEvent.change(composer, { target: { value: '你好' } })
    fireEvent.keyDown(composer, { key: 'Enter' })
    // A1：store 的 sendMessage 会生成 clientMessageId 作第 3 参（幂等）
    await waitFor(() => expect(apiSendMessage).toHaveBeenCalledWith(CHANNEL_ID, '你好', expect.any(String), undefined))
    // 发送成功草稿清空
    await waitFor(() => expect(composer.value).toBe(''))
  })

  it('Shift+Enter 不发送（换行交给 textarea 默认行为）', () => {
    render(<ChannelPanel />)
    const composer = getComposer()
    fireEvent.change(composer, { target: { value: '第一行' } })
    fireEvent.keyDown(composer, { key: 'Enter', shiftKey: true })
    expect(apiSendMessage).not.toHaveBeenCalled()
    // 草稿保留
    expect(composer.value).toBe('第一行')
  })

  it('中文输入法组合中 Enter 不发送，compositionend 后恢复发送', () => {
    ;(apiSendMessage as any).mockResolvedValue({ code: 'OK', data: { id: 'm1', channelId: CHANNEL_ID, content: 'nihao', type: 'text', createdAt: '2026-10-02T00:00:00.000Z' } })
    render(<ChannelPanel />)
    const composer = getComposer()
    fireEvent.change(composer, { target: { value: 'nihao' } })
    // IME 组合开始 → 组合中 Enter（候选确认）→ 不发送
    fireEvent.compositionStart(composer)
    fireEvent.keyDown(composer, { key: 'Enter', keyCode: 229 })
    expect(apiSendMessage).not.toHaveBeenCalled()
    // 组合结束（候选上屏）→ Enter 发送
    fireEvent.compositionEnd(composer)
    fireEvent.keyDown(composer, { key: 'Enter' })
    expect(apiSendMessage).toHaveBeenCalledTimes(1)
  })

  it('emoji 插入到光标位置：中间光标插入不截断尾部，焦点回流且光标在插入内容之后', async () => {
    // 预置最近使用，避免依赖 picker 虚拟滚动（happy-dom 无布局引擎）
    localStorage.setItem('rrt.recentEmoji', JSON.stringify(['😀', '🎉']))
    render(<ChannelPanel />)
    const composer = getComposer()
    fireEvent.change(composer, { target: { value: '前后' } })
    // 光标移到中间（「前|后」）
    composer.focus()
    composer.setSelectionRange(1, 1)
    // 打开表情面板（composer 第 4 钮）
    fireEvent.click(screen.getByLabelText('表情'))
    fireEvent.click(screen.getByLabelText('插入 😀'))
    await waitFor(() => expect(composer.value).toBe('前😀后'))
    // 焦点回流 + 光标置于插入内容之后（1+2=3）
    await waitFor(() => {
      expect(document.activeElement).toBe(composer)
      expect(composer.selectionStart).toBe(3)
      expect(composer.selectionEnd).toBe(3)
    })
    // 最近使用已更新且持久化
    const recent = JSON.parse(localStorage.getItem('rrt.recentEmoji') || '[]')
    expect(recent[0]).toBe('😀')
    expect(recent.length).toBeLessThanOrEqual(24)
  })

  it('表情面板「本服务器」页签：B7 实装——无权限普通成员见空态+引导文案', () => {
    // SELF 为 member 且 presence 无空间角色 → 无上传权限（ServerEmojiTab 权限口径）
    render(<ChannelPanel />)
    fireEvent.click(screen.getByLabelText('表情'))
    fireEvent.click(screen.getByRole('tab', { name: '本服务器' }))
    expect(screen.getByText('本服务器还没有自定义表情')).toBeTruthy()
    expect(screen.getByText('请联系管理员上传')).toBeTruthy()
    // 无权限不出现上传入口
    expect(screen.queryByText('上传表情')).toBeNull()
  })

  it('@候选点击插入后：草稿含 token、焦点回流 composer、光标置于 token 之后', async () => {
    // 与 presenceStore 映射一致：username 承载展示名（displayName||username）
    usePresenceStore.setState({
      members: [{ userId: 'u2', username: '鲍勃', role: 'member', status: 'online' }],
    } as any)
    render(<ChannelPanel />)
    const composer = getComposer()
    fireEvent.change(composer, { target: { value: '@' } })
    // 候选弹出（鲍勃），点击插入
    const candidate = await screen.findByText('鲍勃')
    fireEvent.click(candidate.closest('button')!)
    await waitFor(() => expect(composer.value).toBe(`<@u2> `))
    // 焦点回流 + 光标在 token 末尾（token `<@u2> ` 共 6 字符）
    await waitFor(() => {
      expect(document.activeElement).toBe(composer)
      expect(composer.selectionStart).toBe(6)
    })
  })

  it('@候选键盘导航：↑↓ 移动高亮，Enter 选中活动候选', async () => {
    usePresenceStore.setState({
      members: [
        { userId: 'u2', username: '鲍勃', role: 'member', status: 'online' },
        { userId: 'u3', username: '卡罗', role: 'member', status: 'online' },
      ],
    } as any)
    render(<ChannelPanel />)
    const composer = getComposer()
    fireEvent.change(composer, { target: { value: '@' } })
    await screen.findByText('鲍勃')
    // ↓ 到第二个候选，Enter 选中卡罗
    fireEvent.keyDown(composer, { key: 'ArrowDown' })
    fireEvent.keyDown(composer, { key: 'Enter' })
    await waitFor(() => expect(composer.value).toBe(`<@u3> `))
    expect(document.activeElement).toBe(composer)
  })
})
