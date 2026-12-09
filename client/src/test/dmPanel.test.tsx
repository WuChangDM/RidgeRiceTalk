// 私信（DM）最小入口组件测试（1.9.4 task-119）。
// 覆盖：加载态 / 空态（无会话、无消息、未选会话）/ 列表选中后拉消息 /
// 发送后追加并清空输入 / 发送失败保留草稿 + toast / 从成员入口建会话 / 关闭。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'

vi.mock('@shared/api-core', () => ({
  getDmChannels: vi.fn(),
  createDmChannel: vi.fn(),
  getDmMessages: vi.fn(),
  sendDmMessage: vi.fn(),
}))

import {
  getDmChannels,
  createDmChannel,
  getDmMessages,
  sendDmMessage,
} from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useMessageStore } from '@stores/message/messageStore'
import { useUIStore } from '@stores/ui/uiStore'
import DmPanel from '@components/DmPanel'

const SELF = 'u_self'
const PEER = 'u_bob'
const CHANNEL = 'ch_dm_1'

const channel = (over: Record<string, unknown> = {}) => ({
  id: CHANNEL,
  spaceId: 'sp_1',
  name: `DM:${SELF}-${PEER}`,
  type: 'DM',
  createdAt: '2026-10-31T08:00:00Z',
  ...over,
})

const message = (over: Record<string, unknown> = {}) => ({
  id: 'm_1',
  channelId: CHANNEL,
  userId: PEER,
  username: '鲍勃',
  content: '在吗',
  type: 'text',
  createdAt: '2026-10-31T08:05:00Z',
  ...over,
})

const renderPanel = (props: Record<string, unknown> = {}) =>
  render(
    <DmPanel open onClose={() => {}} initialPeerId={null} initialPeerName={null} {...props} />,
  )

beforeEach(() => {
  vi.clearAllMocks()
  ;(getDmChannels as any).mockResolvedValue({ code: 'OK', data: [] })
  ;(getDmMessages as any).mockResolvedValue({ code: 'OK', data: { items: [], hasMore: false } })
  ;(createDmChannel as any).mockResolvedValue({ code: 'OK', data: channel() })
  ;(sendDmMessage as any).mockResolvedValue({ code: 'OK', data: message({ id: 'm_new' }) })
  useAuthStore.setState({ user: { id: SELF, username: '我', role: 'member' } } as any)
  usePresenceStore.setState({
    members: [{ userId: PEER, username: '鲍勃', status: 'online', role: 'member' }],
  } as any)
  useMessageStore.setState({ messages: {} } as any)
  useUIStore.setState({ toasts: [] } as any)
})

afterEach(() => {
  cleanup()
})

describe('DmPanel 会话列表', () => {
  it('打开即拉取会话列表，加载态结束后渲染会话（名字取成员显示名）', async () => {
    let resolveList: (v: unknown) => void = () => {}
    ;(getDmChannels as any).mockReturnValue(new Promise((r) => { resolveList = r }))

    renderPanel()
    expect(screen.getByTestId('dm-loading-channels')).toBeInTheDocument()

    // 用 act 包裹挂起 Promise 的 resolve，避免测试结束后的游离状态更新告警
    await act(async () => {
      resolveList({ code: 'OK', data: [channel()] })
    })
    await waitFor(() => expect(screen.queryByTestId('dm-loading-channels')).toBeNull())

    expect(getDmChannels).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId(`dm-channel-${CHANNEL}`)).toBeInTheDocument()
    expect(screen.getByText('鲍勃')).toBeInTheDocument()
  })

  it('没有会话时展示空态文案', async () => {
    renderPanel()
    await waitFor(() =>
      expect(screen.getByTestId('dm-empty-channels')).toHaveTextContent(
        '还没有私信会话，在右侧成员列表点「私信」发起一个',
      ),
    )
  })

  it('拉取失败时展示服务端 message（不猜文案）', async () => {
    ;(getDmChannels as any).mockRejectedValue(new Error('获取会话失败'))
    renderPanel()
    await waitFor(() =>
      expect(screen.getByTestId('dm-channels-error')).toHaveTextContent('获取会话失败'),
    )
  })
})

describe('DmPanel 消息流', () => {
  it('未选会话时提示先选会话', async () => {
    ;(getDmChannels as any).mockResolvedValue({ code: 'OK', data: [channel()] })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId(`dm-channel-${CHANNEL}`)).toBeInTheDocument())
    expect(screen.getByTestId('dm-empty-conversation')).toBeInTheDocument()
  })

  it('选中会话后按 limit=50 拉消息并渲染（含我方/对方）', async () => {
    ;(getDmChannels as any).mockResolvedValue({ code: 'OK', data: [channel()] })
    ;(getDmMessages as any).mockResolvedValue({
      code: 'OK',
      data: {
        items: [
          message({ id: 'm_1', userId: PEER, username: '鲍勃', content: '在吗' }),
          message({
            id: 'm_2',
            userId: SELF,
            username: '我',
            content: '在的',
            createdAt: '2026-10-31T08:06:00Z',
          }),
        ],
        hasMore: false,
      },
    })

    renderPanel()
    await waitFor(() => expect(screen.getByTestId(`dm-channel-${CHANNEL}`)).toBeInTheDocument())
    fireEvent.click(screen.getByTestId(`dm-channel-${CHANNEL}`))

    await waitFor(() => expect(screen.getByTestId('dm-message-m_1')).toBeInTheDocument())
    expect(getDmMessages).toHaveBeenCalledWith(CHANNEL, { limit: 50 })
    expect(screen.getByTestId('dm-message-m_2')).toHaveTextContent('在的')
    // 自己发的消息用「我」标注，对方用显示名
    expect(screen.getByTestId('dm-message-m_2').textContent).toContain('我')
    expect(screen.getByTestId('dm-message-m_1').textContent).toContain('鲍勃')
  })

  it('会话没有消息时展示空态文案', async () => {
    ;(getDmChannels as any).mockResolvedValue({ code: 'OK', data: [channel()] })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId(`dm-channel-${CHANNEL}`)).toBeInTheDocument())
    fireEvent.click(screen.getByTestId(`dm-channel-${CHANNEL}`))
    await waitFor(() =>
      expect(screen.getByTestId('dm-empty-messages')).toHaveTextContent(
        '还没有消息，发一条打个招呼吧',
      ),
    )
  })

  it('WS 写入 messageStore 的消息会实时追加到当前会话', async () => {
    ;(getDmChannels as any).mockResolvedValue({ code: 'OK', data: [channel()] })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId(`dm-channel-${CHANNEL}`)).toBeInTheDocument())
    fireEvent.click(screen.getByTestId(`dm-channel-${CHANNEL}`))
    await waitFor(() => expect(screen.getByTestId('dm-empty-messages')).toBeInTheDocument())

    act(() => {
      useMessageStore.setState({
        messages: { [CHANNEL]: [message({ id: 'm_ws', content: '实时消息' })] },
      } as any)
    })

    await waitFor(() => expect(screen.getByTestId('dm-message-m_ws')).toHaveTextContent('实时消息'))
  })
})

describe('DmPanel 发送', () => {
  it('发送后追加到消息流并清空输入框', async () => {
    ;(getDmChannels as any).mockResolvedValue({ code: 'OK', data: [channel()] })
    ;(sendDmMessage as any).mockResolvedValue({
      code: 'OK',
      data: message({ id: 'm_new', userId: SELF, username: '我', content: '你好' }),
    })

    renderPanel()
    await waitFor(() => expect(screen.getByTestId(`dm-channel-${CHANNEL}`)).toBeInTheDocument())
    fireEvent.click(screen.getByTestId(`dm-channel-${CHANNEL}`))

    const input = screen.getByTestId('dm-input') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '你好' } })
    fireEvent.click(screen.getByTestId('dm-send'))

    await waitFor(() => expect(screen.getByTestId('dm-message-m_new')).toHaveTextContent('你好'))
    expect(sendDmMessage).toHaveBeenCalledWith(CHANNEL, '你好')
    expect((screen.getByTestId('dm-input') as HTMLTextAreaElement).value).toBe('')
  })

  it('Enter 发送、Shift+Enter 不发送', async () => {
    ;(getDmChannels as any).mockResolvedValue({ code: 'OK', data: [channel()] })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId(`dm-channel-${CHANNEL}`)).toBeInTheDocument())
    fireEvent.click(screen.getByTestId(`dm-channel-${CHANNEL}`))

    const input = screen.getByTestId('dm-input')
    fireEvent.change(input, { target: { value: '换行' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(sendDmMessage).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(sendDmMessage).toHaveBeenCalledWith(CHANNEL, '换行'))
  })

  it('发送失败：toast 报错并保留草稿', async () => {
    ;(getDmChannels as any).mockResolvedValue({ code: 'OK', data: [channel()] })
    ;(sendDmMessage as any).mockRejectedValue(new Error('无权访问该私信会话'))

    renderPanel()
    await waitFor(() => expect(screen.getByTestId(`dm-channel-${CHANNEL}`)).toBeInTheDocument())
    fireEvent.click(screen.getByTestId(`dm-channel-${CHANNEL}`))

    const input = screen.getByTestId('dm-input') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '草稿内容' } })
    fireEvent.click(screen.getByTestId('dm-send'))

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts as any[]
      expect(toasts.some((t) => t.title === '发送失败')).toBe(true)
      const toast = toasts.find((t) => t.title === '发送失败')
      expect(toast?.content).toBe('无权访问该私信会话')
    })
    expect((screen.getByTestId('dm-input') as HTMLTextAreaElement).value).toBe('草稿内容')
  })
})

describe('DmPanel 成员入口与关闭', () => {
  it('带 initialPeerId 打开时先建/取会话再拉该会话消息', async () => {
    ;(createDmChannel as any).mockResolvedValue({ code: 'OK', data: channel() })

    renderPanel({ initialPeerId: PEER, initialPeerName: '鲍勃' })

    await waitFor(() => expect(createDmChannel).toHaveBeenCalledWith(PEER))
    await waitFor(() => expect(getDmMessages).toHaveBeenCalledWith(CHANNEL, { limit: 50 }))
    expect(screen.getByTestId(`dm-channel-${CHANNEL}`)).toBeInTheDocument()
  })

  it('建会话失败时 toast 提示（不把会话塞进列表）', async () => {
    ;(createDmChannel as any).mockRejectedValue(new Error('不能给自己发私信'))

    renderPanel({ initialPeerId: SELF })

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts as any[]
      expect(toasts.some((t) => t.title === '打开私信失败')).toBe(true)
    })
    expect(getDmMessages).not.toHaveBeenCalled()
  })

  it('点关闭按钮与按 Esc 都回调 onClose', async () => {
    const onClose = vi.fn()
    ;(getDmChannels as any).mockResolvedValue({ code: 'OK', data: [] })

    renderPanel({ onClose })
    // 等首屏拉取落地，避免关掉后仍有游离的状态更新
    await waitFor(() => expect(getDmChannels).toHaveBeenCalledTimes(1))
    await act(async () => {})

    fireEvent.click(screen.getByTestId('dm-close'))
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('open=false 时不渲染面板', () => {
    renderPanel({ open: false })
    expect(screen.queryByTestId('dm-panel')).toBeNull()
    expect(getDmChannels).not.toHaveBeenCalled()
  })
})
