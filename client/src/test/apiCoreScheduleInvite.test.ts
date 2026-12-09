import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setApiBase, getEventInvites, respondEventInvite, createScheduleEvent } from '@shared/api-core'

// A8-S3（DES-20261001-01 §9.3）api-core 契约回归：
//   - getEventInvites：GET /api/schedule/events/:id/invites（eventId 需编码）
//   - respondEventInvite：PUT /api/schedule/events/:id/invite，body {status: accepted|declined}
//   - createScheduleEvent：body 透传 inviteeIds；不传时 body 不含该键（旧事件行为不变）

// fetch stub：api() 读 res.ok + res.json()
const jsonResponse = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
const fetchMock = vi.fn()

describe('api-core 日程邀请契约（DES-20261001-01 §9.3）', () => {
  beforeEach(() => {
    setApiBase('http://localhost:8080')
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('getEventInvites 请求 GET /api/schedule/events/:id/invites 并解包 data.invites', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      code: 'OK',
      data: { invites: [{ userId: 'u1', displayName: '甲', status: 'pending', respondedAt: null }] },
    }))
    const res = await getEventInvites('e/1')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/schedule/events/e%2F1/invites')
    expect(init.method).toBe('GET')
    expect(res.data.invites).toHaveLength(1)
    expect(res.data.invites[0]).toMatchObject({ userId: 'u1', displayName: '甲', status: 'pending' })
  })

  it('respondEventInvite 请求 PUT /api/schedule/events/:id/invite，body {status}', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: 'OK', data: { message: 'ok' } }))
    await respondEventInvite('e1', 'accepted')
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/schedule/events/e1/invite')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body)).toEqual({ status: 'accepted' })
  })

  it('respondEventInvite declined 同样走 PUT 与 {status:"declined"}', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: 'OK', data: {} }))
    await respondEventInvite('e2', 'declined')
    const [, init] = fetchMock.mock.calls[0]
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body)).toEqual({ status: 'declined' })
  })

  it('createScheduleEvent 透传 inviteeIds（创建带邀请的事件）', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: 'OK', data: {} }))
    await createScheduleEvent({ title: '周会', startTime: '2026-10-05T10:00:00Z', inviteeIds: ['u1', 'u2'] })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/schedule/events')
    expect(init.method).toBe('POST')
    const body = JSON.parse(init.body)
    expect(body.inviteeIds).toEqual(['u1', 'u2'])
  })

  it('createScheduleEvent 未选邀请时 body 不含 inviteeIds 键（与旧服务端兼容）', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: 'OK', data: {} }))
    await createScheduleEvent({ title: '普通事件' })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(Object.prototype.hasOwnProperty.call(body, 'inviteeIds')).toBe(false)
  })
})
