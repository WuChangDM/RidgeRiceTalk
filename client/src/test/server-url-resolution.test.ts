import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  setApiBase,
  isPlainHttpToHttpsError,
  resolveServerBaseUrl,
} from '@shared/api-core'

const NGINX_400_BODY = '<html><head><title>400 The plain HTTP request was sent to HTTPS port</title></head><body></body></html>'

function mockFetchSequence(handlers: Record<string, () => Response>) {
  return vi.fn((input: any) => {
    const url = String(input)
    for (const [prefix, handler] of Object.entries(handlers)) {
      if (url.startsWith(prefix)) return Promise.resolve(handler())
    }
    return Promise.reject(new Error(`unexpected fetch: ${url}`))
  })
}

describe('server-info serverUrl 校验 (ISSUE-081)', () => {
  beforeEach(() => {
    setApiBase('')
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('isPlainHttpToHttpsError', () => {
    it('识别 nginx 400 特征文案', () => {
      expect(isPlainHttpToHttpsError(400, NGINX_400_BODY)).toBe(true)
    })

    it('非 400 或文案不符 → false', () => {
      expect(isPlainHttpToHttpsError(404, NGINX_400_BODY)).toBe(false)
      expect(isPlainHttpToHttpsError(400, '{"code":"BAD_REQUEST"}')).toBe(false)
    })
  })

  describe('resolveServerBaseUrl', () => {
    it('协议一致直接采用下发地址（不发探测请求）', async () => {
      setApiBase('https://192.0.2.10')
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)
      expect(await resolveServerBaseUrl('https://192.0.2.10:443')).toBe('https://192.0.2.10:443')
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('下发 http://…:443 被 nginx 400、用户 https 可达 → 以用户输入为准', async () => {
      setApiBase('https://192.0.2.10')
      vi.stubGlobal('fetch', mockFetchSequence({
        'http://192.0.2.10:443': () => new Response(NGINX_400_BODY, { status: 400 }),
        'https://192.0.2.10': () => new Response('{"code":"OK","data":{}}', { status: 200 }),
      }))
      expect(await resolveServerBaseUrl('http://192.0.2.10:443')).toBe('https://192.0.2.10')
    })

    it('下发地址与用户地址都不可达 → null（调用方提示协议不匹配）', async () => {
      setApiBase('https://192.0.2.10')
      vi.stubGlobal('fetch', mockFetchSequence({
        'http://192.0.2.10:443': () => new Response(NGINX_400_BODY, { status: 400 }),
        'https://192.0.2.10': () => { throw new Error('connection refused') },
      }))
      expect(await resolveServerBaseUrl('http://192.0.2.10:443')).toBeNull()
    })

    it('下发地址真实可达 → 采用下发地址', async () => {
      setApiBase('https://192.0.2.10:8443')
      vi.stubGlobal('fetch', mockFetchSequence({
        'http://192.0.2.10:8080': () => new Response('{"code":"OK","data":{}}', { status: 200 }),
      }))
      expect(await resolveServerBaseUrl('http://192.0.2.10:8080')).toBe('http://192.0.2.10:8080')
    })

    it('serverUrl 非 http(s) 协议 → null', async () => {
      setApiBase('https://192.0.2.10')
      expect(await resolveServerBaseUrl('ftp://192.0.2.10')).toBeNull()
      expect(await resolveServerBaseUrl('not-a-url')).toBeNull()
    })

    it('探测 URL 会剥离 serverUrl 尾部斜杠', async () => {
      setApiBase('https://192.0.2.10')
      const seen: string[] = []
      vi.stubGlobal('fetch', vi.fn((input: any) => {
        seen.push(String(input))
        if (String(input).startsWith('http://192.0.2.10:443')) {
          return Promise.resolve(new Response(NGINX_400_BODY, { status: 400 }))
        }
        return Promise.resolve(new Response('{"code":"OK"}', { status: 200 }))
      }))
      await resolveServerBaseUrl('http://192.0.2.10:443/')
      expect(seen[0]).toBe('http://192.0.2.10:443/api/server/info')
    })
  })
})
