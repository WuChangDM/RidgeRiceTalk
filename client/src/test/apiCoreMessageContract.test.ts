import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setApiBase, sendMessage, sendMessageWithFiles, getThread, markChannelRead } from '@shared/api-core'

// T5/M9 契约回归：sendMessage 的 files 形参真正生效（multipart 双绑定）、
// getThread 按服务端实际返回键（data.messages）归一化、markChannelRead 走 M16 路由。
// 服务端契约参照 ridgericetalk/server/internal/message/handler.go：
//   - CreateMessage：Content-Type=multipart/form-data 时读表单 content/clientMessageId/parentId
//     + attachments 文件字段；否则读 JSON {content, clientMessageId, parentId}。
//   - GetThread：返回 { messages, hasMore, total }（不是 items）。
//   - MarkChannelRead：POST /channels/:id/mark-read，body {lastMessageId} 可省略。

// fetch stub：api() 读 res.ok + res.json()
const jsonResponse = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
const fetchMock = vi.fn()

class FakeXHR {
  static instances: FakeXHR[] = []
  method = ''
  url = ''
  withCredentials = false
  status = 200
  responseText = ''
  requestHeaders: Record<string, string> = {}
  sentBody: FormData | null = null
  upload = { onprogress: null as ((e: ProgressEvent) => void) | null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  open(method: string, url: string) { this.method = method; this.url = url }
  setRequestHeader(k: string, v: string) { this.requestHeaders[k] = v }
  send(body: FormData | null) {
    this.sentBody = body
    FakeXHR.instances.push(this)
  }
  // 测试里手动触发响应
  respond(status: number, body: unknown) {
    this.status = status
    this.responseText = JSON.stringify(body)
    this.onload?.()
  }
}

const serverMessage = (over: Record<string, unknown> = {}) => ({
  id: 'msg-1',
  channelId: 'c1',
  content: '你好',
  type: 'text',
  createdAt: '2026-09-30T08:00:00Z',
  author: { id: 'u2', username: 'bob', displayName: '鲍勃', avatar: '' },
  attachments: [],
  ...over,
})

describe('api-core 消息契约（T5/M9）', () => {
  beforeEach(() => {
    setApiBase('http://localhost:8080')
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('XMLHttpRequest', FakeXHR as unknown as typeof XMLHttpRequest)
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    })
    fetchMock.mockReset()
    FakeXHR.instances = []
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('M9-① sendMessage files 双绑定', () => {
    it('无文件：保持 JSON body（向后兼容），归一化 author 平铺', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ code: "OK", data: serverMessage() }))
      const res = (await sendMessage('c1', '你好', 'cm-1', 'p1')) as any

      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe('http://localhost:8080/api/channels/c1/messages')
      expect(init.method).toBe('POST')
      const body = JSON.parse(init.body)
      expect(body).toEqual({ content: '你好', clientMessageId: 'cm-1', parentId: 'p1' })
      // 归一化生效：author.displayName 平铺到 username
      expect(res.data.username).toBe('鲍勃')
      expect(res.data.userId).toBe('u2')
    })

    it('有文件：走 XHR multipart（不经 fetch），FormData 含 attachments 与 parentId', async () => {
      const file = new File(['hello'], 'a.png', { type: 'image/png' })
      const pending = sendMessage('c1', '带附件', 'cm-2', 'p9', [file])
      // 让微任务里的 XHR 构造先完成
      await Promise.resolve()
      expect(fetchMock).not.toHaveBeenCalled()
      const xhr = FakeXHR.instances[0]
      expect(xhr).toBeTruthy()
      expect(xhr.url).toBe('http://localhost:8080/api/channels/c1/messages')
      expect(xhr.method).toBe('POST')
      expect(xhr.sentBody).toBeInstanceOf(FormData)
      const fd = xhr.sentBody!
      expect(fd.get('content')).toBe('带附件')
      expect(fd.get('clientMessageId')).toBe('cm-2')
      expect(fd.get('parentId')).toBe('p9')
      expect(fd.get('attachments')).toBeTruthy()

      xhr.respond(200, { code: 'OK', data: serverMessage({ content: '带附件' }) })
      const res = (await pending) as any
      expect(res.data.username).toBe('鲍勃')
    })

    it('sendMessageWithFiles 补 parentId 尾参（线程回复带附件不再丢 parentId）', async () => {
      const file = new File(['x'], 'b.txt', { type: 'text/plain' })
      const pending = sendMessageWithFiles('c1', '回复带附件', [file], 'cm-3', undefined, undefined, 'p-parent')
      await Promise.resolve()
      const xhr = FakeXHR.instances[0]
      expect((xhr.sentBody as FormData).get('parentId')).toBe('p-parent')
      expect((xhr.sentBody as FormData).get('content')).toBe('回复带附件')

      xhr.respond(200, { code: 'OK', data: serverMessage() })
      await pending
    })
  })

  describe('M9-② getThread 按服务端键归一化', () => {
    it('服务端返回 data.messages（不是 items）：归一化生效且同时写入两个键', async () => {
      fetchMock.mockResolvedValue(jsonResponse({
        code: 'OK',
        data: { messages: [serverMessage({ id: 'r1' })], hasMore: false, total: 1 },
      }))
      const res = (await getThread('msg-1')) as any
      expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:8080/api/messages/msg-1/thread?limit=50')
      // 修复前：只读 data.items → normalizeMessage 从不执行，username 保持 undefined
      expect(res.data.messages[0].username).toBe('鲍勃')
      expect(res.data.messages[0].userId).toBe('u2')
      // 防御兼容：items 键也被写入归一化结果，消费方无论读哪个键都一致
      expect(res.data.items[0].username).toBe('鲍勃')
    })

    it('若未来返回 items 键也能归一化（双键防御）', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: { items: [serverMessage({ id: 'r2' })], hasMore: false } }))
      const res = (await getThread('msg-1')) as any
      expect(res.data.messages[0].id).toBe('r2')
      expect(res.data.messages[0].username).toBe('鲍勃')
    })
  })

  describe('T5 markChannelRead（M16 路由）', () => {
    it('带 lastMessageId：POST /api/channels/:id/mark-read + {lastMessageId}', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ code: "OK", data: { message: "marked as read" } }))
      await markChannelRead('c1', 'm2')
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe('http://localhost:8080/api/channels/c1/mark-read')
      expect(init.method).toBe('POST')
      expect(JSON.parse(init.body)).toEqual({ lastMessageId: 'm2' })
    })

    it('缺省 lastMessageId：发空对象，服务端自动取最新一条', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ code: "OK", data: { message: "marked as read" } }))
      await markChannelRead('c1')
      const [, init] = fetchMock.mock.calls[0]
      expect(JSON.parse(init.body)).toEqual({})
    })

    // A9 二期（DES-20261029-01 §7.1）：线程已读只 upsert 该 parentId 的读位，
    // 请求体带 threadParentId + lastMessageId，仍走同一条 mark-read 路由。
    it('A9 二期：带 threadParentId 时 body 同时含 lastMessageId 与 threadParentId', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: { message: 'marked as read' } }))
      await markChannelRead('c1', 'm9', { threadParentId: 'p1' })
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe('http://localhost:8080/api/channels/c1/mark-read')
      expect(JSON.parse(init.body)).toEqual({ lastMessageId: 'm9', threadParentId: 'p1' })
    })

    // 位置参数兼容：老调用点 markChannelRead(id) / (id, lastMessageId) 行为不变
    it('A9 二期：只传 threadParentId 也合法（不清频道读位，只缺 lastMessageId）', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: { message: 'marked as read' } }))
      await markChannelRead('c1', undefined, { threadParentId: 'p2' })
      const [, init] = fetchMock.mock.calls[0]
      expect(JSON.parse(init.body)).toEqual({ threadParentId: 'p2' })
    })
  })
})
