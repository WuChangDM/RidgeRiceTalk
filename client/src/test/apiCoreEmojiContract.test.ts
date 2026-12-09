import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setApiBase, getEmojis, createEmoji, deleteEmoji, fetchEmojiBlob } from '@shared/api-core'

// B7 api-core 契约回归（DES-20261002-01 §4.7，openapi tags: [Emojis]）：
//   GET    /api/v1/emojis?spaceId=   列表（Bearer/credentials）
//   POST   /api/v1/emojis            multipart name+file（无 JSON Content-Type；CSRF 头）
//   DELETE /api/v1/emojis/:id        删除
//   fetchEmojiBlob → downloadBlob：带 Authorization 的 GET，返回 Blob（img 鉴权通道）。

const jsonResponse = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
// 错误响应：真实 4xx 时 res.ok=false（api() 依据 !res.ok + code 抛业务错误）
const jsonError = (status: number, body: unknown) => ({ ok: false, status, json: async () => body })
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
  open(method: string, url: string) { this.method = method; this.url = url }
  setRequestHeader(k: string, v: string) { this.requestHeaders[k] = v }
  send(body: FormData | null) {
    this.sentBody = body
    FakeXHR.instances.push(this)
  }
  respond(status: number, body: unknown) {
    this.status = status
    this.responseText = JSON.stringify(body)
    this.onload?.()
  }
}

beforeEach(() => {
  setApiBase('http://localhost:8080')
  // CSRF double-submit：api() 读 csrf_token cookie 注入 X-CSRF-Token（POST/DELETE 必带）
  document.cookie = 'csrf_token=test-csrf; path=/'
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('XMLHttpRequest', FakeXHR as unknown as typeof XMLHttpRequest)
  vi.stubGlobal('localStorage', {
    getItem: vi.fn(() => 'token-abc'),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  })
  fetchMock.mockReset()
  FakeXHR.instances = []
})

afterEach(() => {
  document.cookie = 'csrf_token=; path=/; max-age=0'
  vi.unstubAllGlobals()
})

describe('getEmojis（GET /api/v1/emojis）', () => {
  it('spaceId 省略：请求裸路径（服务端取 JWT 当前空间）', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: [{ id: 'e1', name: 'rice_face', spaceId: 's1' }] }))
    const res = await getEmojis()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/emojis')
    expect(init.headers.Authorization).toBe('Bearer token-abc')
    expect(init.credentials).toBe('include')
    expect(res.data).toHaveLength(1)
  })

  it('spaceId 透传 query（encodeURIComponent）', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: [] }))
    await getEmojis('space 1&x')
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:8080/api/v1/emojis?spaceId=' + encodeURIComponent('space 1&x'))
  })

  it('业务错误：抛出并携带错误码（EMOJI_PERMISSION_DENIED）', async () => {
    fetchMock.mockResolvedValue(jsonError(403, { code: 'EMOJI_PERMISSION_DENIED', message: '没有权限' }))
    await expect(getEmojis()).rejects.toMatchObject({ code: 'EMOJI_PERMISSION_DENIED' })
  })
})

describe('createEmoji（POST multipart）', () => {
  it('FormData 走 XHR：含 name/file 字段，Bearer+CSRF 头，无 JSON Content-Type', async () => {
    const file = new File([new Uint8Array(4)], 'a.png', { type: 'image/png' })
    const promise = createEmoji('s1', 'rice_face', file)
    const xhr = await vi.waitFor(() => {
      const x = FakeXHR.instances[0]
      expect(x).toBeTruthy()
      return x
    })
    expect(xhr.method).toBe('POST')
    expect(xhr.url).toBe('http://localhost:8080/api/v1/emojis')
    expect(xhr.requestHeaders['Authorization']).toBe('Bearer token-abc')
    expect(xhr.requestHeaders['X-CSRF-Token']).toBeTruthy()
    expect(xhr.requestHeaders['Content-Type']).toBeUndefined() // multipart 边界由浏览器生成
    const body = xhr.sentBody
    expect(body).toBeInstanceOf(FormData)
    expect(body!.get('name')).toBe('rice_face')
    expect(body!.get('file')).toBeInstanceOf(File)
    expect(body!.get('spaceId')).toBe('s1')
    xhr.respond(200, { code: 'OK', data: { id: 'e1', name: 'rice_face', spaceId: 's1' } })
    const res = await promise
    expect(res.data.name).toBe('rice_face')
  })

  it('spaceId 省略：FormData 不带 spaceId 字段（JWT 当前空间口径）', async () => {
    const promise = createEmoji(undefined, 'rice_face', new File(['x'], 'a.png', { type: 'image/png' }))
    const xhr = await vi.waitFor(() => FakeXHR.instances[0])
    expect(xhr.sentBody!.has('spaceId')).toBe(false)
    xhr.respond(200, { code: 'OK', data: { id: 'e1' } })
    await promise
  })

  it('409 业务错误透传错误码（EMOJI_NAME_TAKEN / EMOJI_LIMIT_REACHED）', async () => {
    const promise = createEmoji(undefined, 'rice_face', new File(['x'], 'a.png', { type: 'image/png' }))
    const xhr = await vi.waitFor(() => FakeXHR.instances[0])
    xhr.respond(409, { code: 'EMOJI_NAME_TAKEN', message: '该表情名称已被占用' })
    await expect(promise).rejects.toMatchObject({ code: 'EMOJI_NAME_TAKEN' })
  })
})

describe('deleteEmoji（DELETE /api/v1/emojis/:id）', () => {
  it('路径带 id，方法 DELETE，返回 { deleted, id }', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ code: 'OK', data: { deleted: true, id: 'e1' } }))
    const res = await deleteEmoji('e1')
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/emojis/e1')
    expect(init.method).toBe('DELETE')
    expect(init.headers.Authorization).toBe('Bearer token-abc')
    expect(res.data).toEqual({ deleted: true, id: 'e1' })
  })

  it('404 EMOJI_NOT_FOUND 透传', async () => {
    fetchMock.mockResolvedValue(jsonError(404, { code: 'EMOJI_NOT_FOUND', message: '表情不存在或已被删除' }))
    await expect(deleteEmoji('gone')).rejects.toMatchObject({ code: 'EMOJI_NOT_FOUND' })
  })
})

describe('fetchEmojiBlob（鉴权 <img> 通道）', () => {
  it('GET 相对路径 + Authorization，返回 Blob', async () => {
    const blob = new Blob(['png-bytes'], { type: 'image/png' })
    fetchMock.mockResolvedValue({ ok: true, status: 200, blob: async () => blob, headers: new Map() })
    const out = await fetchEmojiBlob('/api/v1/emojis/e1/file')
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/emojis/e1/file')
    expect(init.method).toBe('GET')
    expect(init.headers.Authorization).toBe('Bearer token-abc')
    expect(out).toBe(blob)
  })
})
