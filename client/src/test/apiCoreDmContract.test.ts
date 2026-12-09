import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  setApiBase,
  getDmChannels,
  createDmChannel,
  getDmMessages,
  sendDmMessage,
} from '@shared/api-core'

// 1.9.4 task-119 私信（DM）接口契约回归。
// 服务端契约参照 ridgericetalk/server/internal/dm/handler.go（@275ba1f）：
//   GET  /api/v1/dm/channels                            → { code:'OK', data: Channel[] }
//   POST /api/v1/dm/channels        body {recipientId}   → { code:'OK', data: Channel }（幂等）
//   GET  /api/v1/dm/channels/:id/messages?limit&cursor  → data { items, hasMore }
//   POST /api/v1/dm/channels/:id/messages body {content} → data message（完整消息）
// 非参与者 → 403，错误 message 直接可展示。

const jsonResponse = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
})
const fetchMock = vi.fn()

const dmChannel = (over: Record<string, unknown> = {}) => ({
  id: 'ch_dm_1',
  spaceId: 'sp_1',
  name: 'DM:u_alice-u_bob',
  type: 'DM',
  createdAt: '2026-10-31T08:00:00Z',
  ...over,
})

const dmMessage = (over: Record<string, unknown> = {}) => ({
  id: 'm_1',
  channelId: 'ch_dm_1',
  content: '在吗',
  type: 'text',
  createdAt: '2026-10-31T08:05:00Z',
  author: { id: 'u_bob', username: 'bob', displayName: '鲍勃', avatar: '' },
  attachments: [],
  ...over,
})

describe('api-core 私信（DM）契约', () => {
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

  it('getDmChannels 走 GET /api/v1/dm/channels 并返回会话数组', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: [dmChannel()] }))

    const res = await getDmChannels()

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/dm/channels')
    expect(init.method || 'GET').toBe('GET')
    expect(res.data).toHaveLength(1)
    expect(res.data[0].id).toBe('ch_dm_1')
    expect(res.data[0].name).toBe('DM:u_alice-u_bob')
  })

  it('getDmChannels 服务端 data 缺省时兜底空数组（不把 undefined 灌进列表）', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ code: 'OK' }))
    const res = await getDmChannels()
    expect(res.data).toEqual([])
  })

  it('createDmChannel 用 {recipientId} 建/取会话（幂等由服务端保证）', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: dmChannel() }))

    const res = await createDmChannel('u_bob')

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/dm/channels')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ recipientId: 'u_bob' })
    expect(res.data.id).toBe('ch_dm_1')
  })

  it('getDmMessages 带 limit/cursor 且把 author 平铺归一化', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        code: 'OK',
        data: { items: [dmMessage()], hasMore: true },
      }),
    )

    const res = await getDmMessages('ch_dm_1', { limit: 20, cursor: 'c9' })

    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/dm/channels/ch_dm_1/messages?limit=20&cursor=c9')
    expect(res.data.hasMore).toBe(true)
    expect(res.data.items).toHaveLength(1)
    // normalizeMessage 生效：author.displayName → username，author.id → userId
    expect(res.data.items[0].username).toBe('鲍勃')
    expect(res.data.items[0].userId).toBe('u_bob')
  })

  it('getDmMessages 默认 limit=50，且对会话 id 做 URL 编码', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: { items: [], hasMore: false } }))

    await getDmMessages('ch/danger')

    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/dm/channels/ch%2Fdanger/messages?limit=50')
  })

  it('sendDmMessage 用 {content} 发消息并返回归一化后的完整消息', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ code: 'OK', data: dmMessage({ id: 'm_2', content: '在的' }) }),
    )

    const res = await sendDmMessage('ch_dm_1', '在的')

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/dm/channels/ch_dm_1/messages')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ content: '在的' })
    expect(res.data.id).toBe('m_2')
    expect(res.data.username).toBe('鲍勃')
  })

  it('非会话参与者 403：抛出服务端 message 原文（客户端直接展示）', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ code: 'FORBIDDEN', message: '无权访问该私信会话' }, 403))

    await expect(getDmMessages('ch_dm_1')).rejects.toMatchObject({
      message: '无权访问该私信会话',
      code: 'FORBIDDEN',
    })
  })
})
