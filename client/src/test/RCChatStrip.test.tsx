// A7-S2（DES-20261001-01 §8.2）：远程协助会话内聊天条测试。
// 覆盖：渲染/收发/折叠/角标红点/长度计数。

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import RCChatStrip, { type RCChatMessage } from '@components/RCChatStrip'

const baseMsg = (over: Partial<RCChatMessage>): RCChatMessage => ({
  id: over.id || Math.random().toString(36).slice(2),
  from: 'user-a',
  fromName: '对方',
  text: '',
  at: Date.parse('2026-10-01T10:00:00'),
  mine: false,
  ...over,
})

describe('RCChatStrip（A7-S2 会话内聊天）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('默认展开：消息列表 + 输入框 + 计数可见', () => {
    render(<RCChatStrip messages={[baseMsg({ text: '你好', fromName: '请求者', mine: false })]} onSend={() => {}} />)
    expect(screen.getByTestId('rc-chat-strip')).toBeInTheDocument()
    expect(screen.getByTestId('rc-chat-input')).toBeInTheDocument()
    expect(screen.getByText('你好')).toBeInTheDocument()
    expect(screen.getByText('请求者 · 10:00')).toBeInTheDocument()
    expect(screen.getByText('0/2000')).toBeInTheDocument()
  })

  it('输入后 Enter 发送：调用 onSend 且清空输入框（计数归零）', () => {
    const onSend = vi.fn()
    render(<RCChatStrip messages={[]} onSend={onSend} />)
    const input = screen.getByTestId('rc-chat-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: '帮我看看日志' } })
    expect(screen.getByText('6/2000')).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSend).toHaveBeenCalledWith('帮我看看日志')
    expect(input.value).toBe('')
  })

  it('空内容 Enter 不发送', () => {
    const onSend = vi.fn()
    render(<RCChatStrip messages={[]} onSend={onSend} />)
    fireEvent.keyDown(screen.getByTestId('rc-chat-input'), { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
  })

  it('自己消息与对方消息都渲染（mine 归一由父层负责）', () => {
    const messages = [
      baseMsg({ id: 'm1', text: '来自对方', fromName: '请求者', mine: false }),
      baseMsg({ id: 'm2', text: '我的回复', fromName: '我', mine: true }),
    ]
    render(<RCChatStrip messages={messages} onSend={() => {}} />)
    expect(screen.getByText('来自对方')).toBeInTheDocument()
    expect(screen.getByText('我的回复')).toBeInTheDocument()
    // 自己的消息气泡右对齐（alignSelf: flex-end）
    const mine = screen.getByText('我的回复').closest('[data-testid="rc-chat-msg"]') as HTMLElement
    expect(mine.style.alignSelf).toBe('flex-end')
    const other = screen.getByText('来自对方').closest('[data-testid="rc-chat-msg"]') as HTMLElement
    expect(other.style.alignSelf).toBe('flex-start')
  })

  it('折叠为角标按钮；折叠时收到新消息显示红点计数，展开后清零', async () => {
    const { rerender } = render(<RCChatStrip messages={[]} onSend={() => {}} />)
    // 折叠
    fireEvent.click(screen.getByTestId('rc-chat-collapse'))
    expect(screen.queryByTestId('rc-chat-strip')).not.toBeInTheDocument()
    expect(screen.getByTestId('rc-chat-toggle')).toBeInTheDocument()

    // 折叠态收到 2 条非本人消息 → 红点显示 2
    rerender(<RCChatStrip messages={[baseMsg({ id: 'a', text: 'x1' }), baseMsg({ id: 'b', text: 'x2' })]} onSend={() => {}} />)
    await waitFor(() => expect(screen.getByTestId('rc-chat-unread')).toHaveTextContent('2'))

    // 自己的消息不计入红点
    rerender(<RCChatStrip messages={[baseMsg({ id: 'a', text: 'x1' }), baseMsg({ id: 'b', text: 'x2' }), baseMsg({ id: 'c', text: 'x3', mine: true })]} onSend={() => {}} />)
    await waitFor(() => expect(screen.getByTestId('rc-chat-unread')).toHaveTextContent('2'))

    // 展开 → 红点消失，消息可见
    fireEvent.click(screen.getByTestId('rc-chat-toggle'))
    expect(screen.getByTestId('rc-chat-strip')).toBeInTheDocument()
    expect(screen.queryByTestId('rc-chat-unread')).not.toBeInTheDocument()
    expect(screen.getByText('x1')).toBeInTheDocument()
  })

  it('disabled 时输入框禁用', () => {
    render(<RCChatStrip messages={[]} onSend={() => {}} disabled />)
    expect(screen.getByTestId('rc-chat-input')).toBeDisabled()
  })
})
