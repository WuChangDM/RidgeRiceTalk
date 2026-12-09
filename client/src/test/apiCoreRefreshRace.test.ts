/**
 * task-46（P1）回归：refresh 单飞 / 并发轮换容错 / 网络类失败不登出 / 定时刷新抖动。
 *
 * 背景：服务端 refresh token 为「单次消费」（轮换后旧值立刻失效）。客户端 13min 主刷新
 * 定时器与 WS 重连保鲜（同为剩余 2min 阈值）可能同刻双发，第二路收到 AUTH_TOKEN_INVALID；
 * 旧实现把它一律映射成 revoked 并清 token 登出，表现为「观看端约 13min 掉登录」。
 * 本文件锁定修复后的四条行为：
 *   1) refreshingPromise 单飞，同一时刻只发一次 refresh；
 *   2) AUTH_TOKEN_INVALID 且本地 refresh token 已更新 → 用新值重试一次；
 *   3) 网络错误 / 5xx / 429 → retryable=true，不清 token、不派发 auth-expired；
 *   4) 长周期（≥5min）定时刷新带 0–30s 抖动。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  apiGet,
  ensureFreshTokenForWS,
  refreshAccessToken,
  resetApiCoreForTests,
  scheduleTokenRefreshTimer,
  setApiBase,
} from '@shared/api-core'

const json = (body: any, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** 构造测试用 JWT（客户端只解析 exp，不验签） */
function makeJwt(secondsFromNow: number): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/=+$/, '')
  const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + secondsFromNow })).replace(/=+$/, '')
  return `${header}.${payload}.sig`
}

const SERVER_URL = 'https://srv.example:8080'

function listenAuthExpired(): { events: any[]; stop: () => void } {
  const events: any[] = []
  const listener = (e: Event) => events.push((e as CustomEvent).detail)
  window.addEventListener('rrt:auth-expired', listener)
  return { events, stop: () => window.removeEventListener('rrt:auth-expired', listener) }
}

beforeEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetApiCoreForTests()
  localStorage.clear()
  setApiBase(SERVER_URL)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetApiCoreForTests()
  localStorage.clear()
})

describe('task-46 refresh 单飞与失败分类', () => {
  it('并发调用 refreshAccessToken 只发一次请求（单飞去重）', async () => {
    localStorage.setItem('rrt_token', makeJwt(60))
    localStorage.setItem('rrt_refresh_token', 'refresh-1')
    const newAccess = makeJwt(600)
    let resolveFetch: ((v: Response) => void) | null = null
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const p1 = refreshAccessToken()
    const p2 = refreshAccessToken()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    resolveFetch!(json({ code: 'OK', data: { accessToken: newAccess, refreshToken: 'refresh-2' } }))
    await expect(Promise.all([p1, p2])).resolves.toEqual([newAccess, newAccess])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('rrt_token')).toBe(newAccess)
    expect(localStorage.getItem('rrt_refresh_token')).toBe('refresh-2')
  })

  it('并发轮换：AUTH_TOKEN_INVALID 且本地 refresh token 已更新时用新值重试一次', async () => {
    localStorage.setItem('rrt_token', makeJwt(-10))
    localStorage.setItem('rrt_refresh_token', 'refresh-old')
    const newAccess = makeJwt(600)
    let calls = 0
    const fetchMock = vi.fn(async (_input: any, init?: RequestInit) => {
      calls += 1
      const body = JSON.parse(String(init?.body))
      if (calls === 1) {
        expect(body.refreshToken).toBe('refresh-old')
        // 模拟另一路刷新（如 WS 重连保鲜）已消费旧值并写回新 refresh token
        localStorage.setItem('rrt_refresh_token', 'refresh-new')
        return json({ code: 'AUTH_TOKEN_INVALID', chinese_message: '登录信息无效' }, 401)
      }
      expect(body.refreshToken).toBe('refresh-new')
      return json({ code: 'OK', data: { accessToken: newAccess, refreshToken: 'refresh-newer' } })
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(refreshAccessToken()).resolves.toBe(newAccess)
    expect(calls).toBe(2)
    expect(localStorage.getItem('rrt_token')).toBe(newAccess)
    expect(localStorage.getItem('rrt_refresh_token')).toBe('refresh-newer')
  })

  it('网络错误标记 retryable：不清 token、不派发 auth-expired', async () => {
    localStorage.setItem('rrt_token', makeJwt(60))
    localStorage.setItem('rrt_refresh_token', 'refresh-1')
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }))
    const { events, stop } = listenAuthExpired()
    try {
      await expect(refreshAccessToken()).rejects.toMatchObject({ retryable: true })
      expect(localStorage.getItem('rrt_token')).toBeTruthy()
      expect(localStorage.getItem('rrt_refresh_token')).toBe('refresh-1')
      expect(events).toHaveLength(0)
    } finally {
      stop()
    }
  })

  it('5xx/429 亦归为 retryable（非凭证失效）', async () => {
    localStorage.setItem('rrt_token', makeJwt(60))
    localStorage.setItem('rrt_refresh_token', 'refresh-1')
    vi.stubGlobal('fetch', vi.fn(async () => json({ message: 'server unavailable' }, 503)))
    await expect(refreshAccessToken()).rejects.toMatchObject({ retryable: true })
    expect(localStorage.getItem('rrt_refresh_token')).toBe('refresh-1')
  })

  it('定时器遇网络错误：保留会话并 30s 后自动重试', async () => {
    vi.useFakeTimers()
    localStorage.setItem('rrt_token', makeJwt(150))
    localStorage.setItem('rrt_refresh_token', 'refresh-1')
    const fetchMock = vi.fn(async () => {
      throw new TypeError('offline')
    })
    vi.stubGlobal('fetch', fetchMock)
    const { events, stop } = listenAuthExpired()
    try {
      scheduleTokenRefreshTimer()
      // 剩余 150s − margin 120s = 30s 后首次刷新
      await vi.advanceTimersByTimeAsync(30_001)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(localStorage.getItem('rrt_refresh_token')).toBe('refresh-1')
      expect(events).toHaveLength(0)

      // 30s 退避后重试一次
      await vi.advanceTimersByTimeAsync(30_001)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(localStorage.getItem('rrt_refresh_token')).toBe('refresh-1')
      expect(events).toHaveLength(0)
    } finally {
      stop()
    }
  })

  it('长周期定时刷新带 0–30s 抖动；短周期不加抖动', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5) // 抖动 = 15s
    const newAccess = makeJwt(900)
    const fetchMock = vi.fn(async () => json({ code: 'OK', data: { accessToken: newAccess, refreshToken: 'r2' } }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      // 长周期：剩余 900s → 780s 基准 + 15s 抖动 = 795s
      localStorage.setItem('rrt_token', makeJwt(900))
      localStorage.setItem('rrt_refresh_token', 'refresh-1')
      scheduleTokenRefreshTimer()
      await vi.advanceTimersByTimeAsync(794_000)
      expect(fetchMock).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // 短周期：剩余 150s → 30s 后刷新，无抖动
      vi.useRealTimers()
      vi.useFakeTimers()
      vi.stubGlobal('fetch', fetchMock)
      fetchMock.mockClear()
      localStorage.setItem('rrt_token', makeJwt(150))
      scheduleTokenRefreshTimer()
      await vi.advanceTimersByTimeAsync(29_000)
      expect(fetchMock).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1_500)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('ensureFreshTokenForWS 传播 retryable（网络失败不登出不清理）', async () => {
    localStorage.setItem('rrt_token', makeJwt(60))
    localStorage.setItem('rrt_refresh_token', 'refresh-1')
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }))
    await expect(ensureFreshTokenForWS()).rejects.toMatchObject({ retryable: true })
    expect(localStorage.getItem('rrt_token')).toBeTruthy()
    expect(localStorage.getItem('rrt_refresh_token')).toBe('refresh-1')
  })

  it('api 请求遇 AUTH_TOKEN_INVALID 且本地 token 已换新 → 用新 token 重放一次', async () => {
    const oldToken = makeJwt(300)
    const newToken = makeJwt(600)
    localStorage.setItem('rrt_token', oldToken)
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async (_input: any, init?: RequestInit) => {
      calls += 1
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
      if (calls === 1) {
        // 请求在途期间另一路刷新已替换本地 token
        localStorage.setItem('rrt_token', newToken)
        return json({ code: 'AUTH_TOKEN_INVALID' }, 401)
      }
      expect(auth).toBe(`Bearer ${newToken}`)
      return json({ code: 'OK', data: { ok: true } })
    }))

    await expect(apiGet('/api/x')).resolves.toEqual({ code: 'OK', data: { ok: true } })
    expect(calls).toBe(2)
  })
})
