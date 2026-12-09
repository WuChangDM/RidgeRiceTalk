// A4-S3（DES-20261001-01 §5.3）— api-core 会话契约测试：
//   1. revokeOtherAuthSessions POST /api/auth/sessions/revoke-others，返回 {revoked}；
//   2. AuthSessionItem 契约含可选 ip 字段（列表项原样透传）。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  setApiBase, resetApiCoreForTests, revokeOtherAuthSessions, listAuthSessions,
} from '@shared/api-core'
import type { AuthSessionItem } from '@shared/api-core'

const fetchMock = vi.fn()

describe('api-core 会话契约（A4-S3）', () => {
  beforeEach(() => {
    resetApiCoreForTests()
    setApiBase('http://localhost:8080')
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetApiCoreForTests()
  })

  it('revokeOtherAuthSessions：POST revoke-others 并解析 {revoked}', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ code: 'OK', data: { revoked: 3 } }), { status: 200 }),
    )
    const res = await revokeOtherAuthSessions()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/auth/sessions/revoke-others')
    expect(init.method).toBe('POST')
    expect(res.data.revoked).toBe(3)
  })

  it('listAuthSessions 响应项带 ip 字段（类型层面可选，运行时透传）', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({
        code: 'OK',
        data: { sessions: [{ id: 's1', deviceType: 'web', deviceName: 'X', ip: '1.2.3.4', lastActiveAt: '', createdAt: '', expiresAt: '', isCurrent: false }] },
      }), { status: 200 }),
    )
    const res = await listAuthSessions()
    const item: AuthSessionItem = res.data.sessions[0]
    expect(item.ip).toBe('1.2.3.4')
  })
})
