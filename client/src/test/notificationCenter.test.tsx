import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'

vi.mock('@shared/api-core', () => ({
  getNotifications: vi.fn(),
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
}))

import {
  getNotifications,
  markNotificationRead,
  markAllNotificationsRead,
} from '@shared/api-core'
import { useUIStore } from '@stores/ui/uiStore'
import NotificationCenter from '@components/NotificationCenter'

// 1.9.4 task-118 通知中心：拉取 / nextCursor 分页 / 单条与全部已读后计数更新 / 空态。

const item = (over: Record<string, unknown> = {}) => ({
  id: 'n_1',
  type: 'mention',
  title: '鲍勃 提到了你',
  body: '晚上开会吗',
  refType: 'message',
  refId: 'm_1',
  readAt: null,
  createdAt: new Date().toISOString(),
  ...over,
})

const page = (over: Record<string, unknown> = {}) => ({
  code: 'OK',
  data: { notifications: [], unreadCount: 0, nextCursor: '', ...over },
})

const renderCenter = (props: Record<string, unknown> = {}) =>
  render(
    <NotificationCenter open onClose={() => {}} onUnreadCountChange={() => {}} {...props} />,
  )

beforeEach(() => {
  vi.clearAllMocks()
  ;(getNotifications as any).mockResolvedValue(page())
  ;(markNotificationRead as any).mockResolvedValue({
    code: 'OK',
    data: { message: 'ok', id: 'n_1', readAt: new Date().toISOString() },
  })
  ;(markAllNotificationsRead as any).mockResolvedValue({
    code: 'OK',
    data: { message: 'ok', updated: 0 },
  })
  useUIStore.setState({ toasts: [] } as any)
})

afterEach(() => {
  cleanup()
})

describe('NotificationCenter 拉取与空态', () => {
  it('打开即拉取第一页并展示加载态', async () => {
    let resolveFirst: (v: unknown) => void = () => {}
    ;(getNotifications as any).mockReturnValue(new Promise((r) => { resolveFirst = r }))

    renderCenter()
    expect(screen.getByTestId('notification-loading')).toBeInTheDocument()

    await act(async () => {
      resolveFirst(page({ notifications: [item()], unreadCount: 1 }))
    })
    await waitFor(() => expect(screen.queryByTestId('notification-loading')).toBeNull())

    expect(getNotifications).toHaveBeenCalledWith({ limit: 20 })
    expect(screen.getByTestId('notification-item-n_1')).toBeInTheDocument()
    expect(screen.getByTestId('notification-unread-count')).toHaveTextContent('1')
  })

  it('空列表展示空态文案', async () => {
    renderCenter()
    await waitFor(() =>
      expect(screen.getByTestId('notification-empty')).toHaveTextContent(
        '暂无通知，有人 @你 或给你发私信时会出现在这里',
      ),
    )
    expect(screen.queryByTestId('notification-unread-count')).toBeNull()
  })

  it('拉取失败展示服务端 message', async () => {
    ;(getNotifications as any).mockRejectedValue(new Error('通知服务暂不可用'))
    renderCenter()
    await waitFor(() =>
      expect(screen.getByTestId('notification-error')).toHaveTextContent('通知服务暂不可用'),
    )
  })

  it('未读通知带未读标记，已读的显示「已读」', async () => {
    ;(getNotifications as any).mockResolvedValue(
      page({
        notifications: [
          item({ id: 'n_unread' }),
          item({ id: 'n_read', readAt: new Date().toISOString(), title: '你收到一条私信', type: 'dm' }),
        ],
        unreadCount: 1,
      }),
    )

    renderCenter()
    await waitFor(() => expect(screen.getByTestId('notification-item-n_unread')).toBeInTheDocument())
    expect(screen.getByTestId('notification-item-n_unread')).toHaveAttribute('data-unread', 'true')
    expect(screen.getByTestId('notification-item-n_read')).toHaveAttribute('data-unread', 'false')
    expect(screen.getByTestId('notification-item-n_read').textContent).toContain('已读')
  })

  it('open=false 时不渲染也不拉取', () => {
    renderCenter({ open: false })
    expect(screen.queryByTestId('notification-center')).toBeNull()
    expect(getNotifications).not.toHaveBeenCalled()
  })
})

describe('NotificationCenter 分页', () => {
  it('有 nextCursor 时可加载更多：带 cursor 拉下一页并按 id 去重合并', async () => {
    ;(getNotifications as any).mockResolvedValueOnce(
      page({ notifications: [item({ id: 'n_1' })], unreadCount: 2, nextCursor: 'n_1' }),
    )

    renderCenter()
    await waitFor(() => expect(screen.getByTestId('notification-load-more')).toBeInTheDocument())

    ;(getNotifications as any).mockResolvedValueOnce(
      page({
        notifications: [item({ id: 'n_2', title: '更旧的通知' }), item({ id: 'n_1' })],
        unreadCount: 2,
        nextCursor: '',
      }),
    )

    fireEvent.click(screen.getByTestId('notification-load-more'))

    await waitFor(() => expect(screen.getByTestId('notification-item-n_2')).toBeInTheDocument())
    expect(getNotifications).toHaveBeenLastCalledWith({ limit: 20, cursor: 'n_1' })
    // 重复 id 不重复渲染
    expect(screen.getAllByTestId('notification-item-n_1')).toHaveLength(1)
    // 游标耗尽后不再显示「加载更多」
    expect(screen.queryByTestId('notification-load-more')).toBeNull()
    expect(screen.getByTestId('notification-no-more')).toBeInTheDocument()
  })

  it('加载更多失败：toast 报错，已加载的列表保留', async () => {
    ;(getNotifications as any).mockResolvedValueOnce(
      page({ notifications: [item({ id: 'n_1' })], unreadCount: 1, nextCursor: 'n_1' }),
    )
    renderCenter()
    await waitFor(() => expect(screen.getByTestId('notification-load-more')).toBeInTheDocument())

    ;(getNotifications as any).mockRejectedValueOnce(new Error('invalid cursor'))
    fireEvent.click(screen.getByTestId('notification-load-more'))

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts as any[]
      expect(toasts.some((t) => t.title === '加载更多通知失败')).toBe(true)
    })
    expect(screen.getByTestId('notification-item-n_1')).toBeInTheDocument()
  })
})

describe('NotificationCenter 已读操作', () => {
  it('单条已读：调用接口、条目变已读、未读数减一', async () => {
    ;(getNotifications as any).mockResolvedValue(
      page({ notifications: [item({ id: 'n_1' }), item({ id: 'n_2', title: '第二条' })], unreadCount: 2 }),
    )
    const onUnread = vi.fn()

    renderCenter({ onUnreadCountChange: onUnread })
    await waitFor(() => expect(screen.getByTestId('notification-mark-read-n_1')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('notification-mark-read-n_1'))

    await waitFor(() => expect(markNotificationRead).toHaveBeenCalledWith('n_1'))
    await waitFor(() =>
      expect(screen.getByTestId('notification-item-n_1')).toHaveAttribute('data-unread', 'false'),
    )
    expect(screen.getByTestId('notification-unread-count')).toHaveTextContent('1')
    expect(onUnread).toHaveBeenLastCalledWith(1)
  })

  it('单条已读失败：toast 展示服务端 message，条目仍为未读', async () => {
    ;(getNotifications as any).mockResolvedValue(
      page({ notifications: [item({ id: 'n_1' })], unreadCount: 1 }),
    )
    ;(markNotificationRead as any).mockRejectedValue(new Error('无权操作该通知'))

    renderCenter()
    await waitFor(() => expect(screen.getByTestId('notification-mark-read-n_1')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('notification-mark-read-n_1'))

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts as any[]
      const toast = toasts.find((t) => t.title === '标记已读失败')
      expect(toast?.content).toBe('无权操作该通知')
    })
    expect(screen.getByTestId('notification-item-n_1')).toHaveAttribute('data-unread', 'true')
  })

  it('全部已读：调用接口、所有条目变已读、未读数归零并 toast 更新条数', async () => {
    ;(getNotifications as any).mockResolvedValue(
      page({ notifications: [item({ id: 'n_1' }), item({ id: 'n_2', title: '第二条' })], unreadCount: 2 }),
    )
    ;(markAllNotificationsRead as any).mockResolvedValue({
      code: 'OK',
      data: { message: 'ok', updated: 2 },
    })
    const onUnread = vi.fn()

    renderCenter({ onUnreadCountChange: onUnread })
    await waitFor(() => expect(screen.getByTestId('notification-read-all')).toBeEnabled())

    fireEvent.click(screen.getByTestId('notification-read-all'))

    await waitFor(() => expect(markAllNotificationsRead).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(screen.getByTestId('notification-item-n_1')).toHaveAttribute('data-unread', 'false'),
    )
    expect(screen.getByTestId('notification-item-n_2')).toHaveAttribute('data-unread', 'false')
    expect(screen.queryByTestId('notification-unread-count')).toBeNull()
    expect(onUnread).toHaveBeenLastCalledWith(0)
    const toasts = useUIStore.getState().toasts as any[]
    expect(toasts.some((t) => t.title === '已把 2 条通知标为已读')).toBe(true)
  })

  it('没有未读时「全部已读」按钮不可点', async () => {
    ;(getNotifications as any).mockResolvedValue(
      page({ notifications: [item({ id: 'n_1', readAt: new Date().toISOString() })], unreadCount: 0 }),
    )
    renderCenter()
    await waitFor(() => expect(screen.getByTestId('notification-read-all')).toBeInTheDocument())
    expect(screen.getByTestId('notification-read-all')).toBeDisabled()
  })
})

describe('NotificationCenter 关闭', () => {
  it('关闭按钮与 Esc 都回调 onClose', async () => {
    const onClose = vi.fn()
    renderCenter({ onClose })
    await waitFor(() => expect(getNotifications).toHaveBeenCalledTimes(1))
    await act(async () => {})

    fireEvent.click(screen.getByTestId('notification-close'))
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
