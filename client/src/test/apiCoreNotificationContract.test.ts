import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  setApiBase,
  getNotifications,
  markNotificationRead,
  markAllNotificationsRead,
} from '@shared/api-core'

// 1.9.4 task-118 通知中心接口契约回归。
// 服务端契约：server/internal/notifications/handler.go + service.go
//   GET  /api/v1/notifications?unreadOnly=&limit=&cursor=
//        → data { notifications:[{id,type,title,body,refType,refId,spaceId?,readAt,createdAt}],
//                 unreadCount, nextCursor }
//   POST /api/v1/notifications/:id/read → data { message, id, readAt }
//   POST /api/v1/notifications/read-all → data { message, updated }
// 游标语义：cursor = 上一页最后一条通知的 ID（下一页更旧）；未读数不受分页影响。

const jsonResponse = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
})
const fetchMock = vi.fn()

const item = (over: Record<string, unknown> = {}) => ({
  id: 'n_1',
  type: 'mention',
  title: '鲍勃 提到了你',
  body: '晚上开会吗',
  refType: 'message',
  refId: 'm_1',
  readAt: null,
  createdAt: '2026-10-31T08:00:00Z',
  ...over,
})

describe('api-core 通知中心契约', () => {
  beforeEach(() => {
    setApiBase('http://localhost:8080')
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    })
    fetchMock.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('getNotifications 默认 GET /api/v1/notifications?limit=20 并返回列表/未读数/游标', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        code: 'OK',
        data: { notifications: [item()], unreadCount: 3, nextCursor: 'n_1' },
      }),
    )

    const res = await getNotifications()

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/notifications?limit=20')
    expect(init.method || 'GET').toBe('GET')
    expect(res.data.notifications).toHaveLength(1)
    expect(res.data.notifications[0].title).toBe('鲍勃 提到了你')
    expect(res.data.notifications[0].readAt).toBeNull()
    expect(res.data.unreadCount).toBe(3)
    expect(res.data.nextCursor).toBe('n_1')
  })

  it('getNotifications 透传 unreadOnly / limit / cursor（分页用上一页最后一条 id）', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ code: 'OK', data: { notifications: [], unreadCount: 0, nextCursor: '' } }),
    )

    await getNotifications({ unreadOnly: true, limit: 50, cursor: 'n_20' })

    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/notifications?limit=50&unreadOnly=true&cursor=n_20')
  })

  it('getNotifications 服务端字段缺省时兜底（空数组 / 0 / 空游标）', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: {} }))
    const res = await getNotifications()
    expect(res.data).toEqual({ notifications: [], unreadCount: 0, nextCursor: '' })
  })

  it('markNotificationRead 走 POST /notifications/:id/read（id 做 URL 编码）并返回 readAt', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ code: 'OK', data: { message: 'ok', id: 'n/1', readAt: '2026-10-31T09:00:00Z' } }),
    )

    const res = await markNotificationRead('n/1')

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/notifications/n%2F1/read')
    expect(init.method).toBe('POST')
    expect(res.data.readAt).toBe('2026-10-31T09:00:00Z')
  })

  it('markAllNotificationsRead 走 POST /notifications/read-all 并返回更新条数', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: { message: 'ok', updated: 5 } }))

    const res = await markAllNotificationsRead()

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/notifications/read-all')
    expect(init.method).toBe('POST')
    expect(res.data.updated).toBe(5)
  })

  it('跨用户标记已读 403：抛服务端 message 原文', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ code: 'FORBIDDEN', message: '无权操作该通知' }, 403),
    )
    await expect(markNotificationRead('n_other')).rejects.toMatchObject({
      message: '无权操作该通知',
      code: 'FORBIDDEN',
    })
  })
})
