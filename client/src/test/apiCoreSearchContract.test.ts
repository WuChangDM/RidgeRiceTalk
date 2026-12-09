import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setApiBase, searchAllMessages, getMessages } from '@shared/api-core'

// B4/U18 api-core 契约回归：searchAllMessages 按服务端实际 wire 形状归一化
//（GlobalSearchResult：message_id/channel_id/channel_name/author_id/author/content/created_at，
// 见 ridgericetalk/server/internal/message/service.go），getMessages 透传 around 参数。
// 服务端契约参照 ridgericetalk/server/internal/message/handler.go：
//   - SearchAllMessages：GET /messages/search?q=&limit= → { results, total }；
//   - GetMessages：GET /channels/:id/messages?around=<messageId>&limit=N（与 cursor 分页同端点）。

const jsonResponse = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
const fetchMock = vi.fn()

const serverSearchHit = (over: Record<string, unknown> = {}) => ({
  message_id: 'm1',
  channel_id: 'c1',
  channel_name: '闲聊',
  author_id: 'u2',
  author: '鲍勃',
  content: '包含关键词的句子',
  created_at: '2026-10-01T08:00:00Z',
  ...over,
})

describe('api-core 搜索契约（B4/U18）', () => {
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

  describe('searchAllMessages 归一化', () => {
    it('snake_case GlobalSearchResult 归一为 camelCase，total 透传', async () => {
      fetchMock.mockResolvedValue(jsonResponse({
        code: 'OK',
        data: {
          results: [
            serverSearchHit(),
            serverSearchHit({ message_id: 'm2', channel_id: 'c2', channel_name: '公告', author: '卡罗' }),
          ],
          total: 7,
        },
      }))
      const res = await searchAllMessages('关键词')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url] = fetchMock.mock.calls[0]
      expect(url).toBe('http://localhost:8080/api/messages/search?q=' + encodeURIComponent('关键词') + '&limit=25')
      expect(res.total).toBe(7)
      expect(res.results).toEqual([
        { id: 'm1', channelId: 'c1', channelName: '闲聊', authorId: 'u2', author: '鲍勃', content: '包含关键词的句子', createdAt: '2026-10-01T08:00:00Z' },
        { id: 'm2', channelId: 'c2', channelName: '公告', authorId: 'u2', author: '卡罗', content: '包含关键词的句子', createdAt: '2026-10-01T08:00:00Z' },
      ])
    })

    it('自定义 limit 进 query；results 为空数组时 total 回退 0', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: {} }))
      const res = await searchAllMessages('ab', 50)
      const [url] = fetchMock.mock.calls[0]
      expect(url).toBe('http://localhost:8080/api/messages/search?q=ab&limit=50')
      expect(res.results).toEqual([])
      expect(res.total).toBe(0)
    })

    it('q 去首尾空白后 encodeURIComponent（特殊字符不破坏 URL）', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: { results: [], total: 0 } }))
      await searchAllMessages('  a&b=c  ')
      const [url] = fetchMock.mock.calls[0]
      expect(url).toBe('http://localhost:8080/api/messages/search?q=' + encodeURIComponent('a&b=c') + '&limit=25')
    })
  })

  describe('getMessages around 透传', () => {
    it('对象参数 {around, limit} → ?limit=N&around=<id>，items 走 normalizeMessage', async () => {
      fetchMock.mockResolvedValue(jsonResponse({
        code: 'OK',
        data: {
          items: [{
            id: 'm5', channel_id: 'c1', content: '目标', type: 'text',
            created_at: '2026-10-01T08:00:00Z',
            author: { id: 'u2', username: 'bob', displayName: '鲍勃', avatar: '' },
          }],
          hasMore: false,
        },
      }))
      const res = (await getMessages('c1', { around: 'm5', limit: 20 })) as any
      const [url] = fetchMock.mock.calls[0]
      expect(url).toBe('http://localhost:8080/api/channels/c1/messages?limit=20&around=m5')
      // 复用消息列表同款 author 平铺归一化
      expect(res.data.items[0].username).toBe('鲍勃')
      expect(res.data.items[0].channelId).toBe('c1')
    })

    it('旧签名 (channelId, cursor, limit) 保持兼容：?limit=N&cursor=<cursor>', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: { items: [], hasMore: false } }))
      await getMessages('c1', 'cur-1', 30)
      const [url] = fetchMock.mock.calls[0]
      expect(url).toBe('http://localhost:8080/api/channels/c1/messages?limit=30&cursor=cur-1')
    })

    it('无可选参数时不带 cursor/around', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: { items: [], hasMore: false } }))
      await getMessages('c1')
      const [url] = fetchMock.mock.calls[0]
      expect(url).toBe('http://localhost:8080/api/channels/c1/messages?limit=50')
    })
  })
})
