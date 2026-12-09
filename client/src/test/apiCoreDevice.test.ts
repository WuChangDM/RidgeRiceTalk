// T16「S-2：多设备标识」— api-core 设备上报契约测试：
//   1. login 请求体携带 deviceType('windows-desktop')/deviceName；
//   2. refresh 请求体同样携带（服务端轮换会话行时更新设备字段）；
//   3. 设备名按字符截断（64 rune，与服务端 sanitize 对齐）；
//   4. web 客户端类型上报 'web'；
//   5. 未注入 deviceName 时回退 UA。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  setApiBase, setClientType, setDeviceName, setDeviceId, resetApiCoreForTests,
  getClientDeviceInfo, login, apiGet,
} from '@shared/api-core'

const fetchMock = vi.fn()

describe('api-core 设备上报（S-2 多设备标识）', () => {
  beforeEach(() => {
    resetApiCoreForTests()
    setApiBase('http://localhost:8080')
    fetchMock.mockReset()
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ code: 'OK', data: {} }), { status: 200 }))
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

  it('login 请求体携带 deviceType=windows-desktop 与注入的 deviceName', async () => {
    setClientType('desktop')
    setDeviceName('DEV-PC')
    await login('user@example.com', 'Password123!')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(init.body)
    expect(String(url)).toContain('/api/auth/login')
    expect(body.deviceType).toBe('windows-desktop')
    expect(body.deviceName).toBe('DEV-PC')
    expect(body.username).toBe('user@example.com')
  })

  it('refresh 请求体携带设备字段', async () => {
    let refreshBodySeen = false
    let refreshed = false
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => 'refresh-token-x'),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    })
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/api/auth/refresh')) {
        const body = JSON.parse(init!.body as string)
        expect(body.deviceType).toBe('windows-desktop')
        expect(body.deviceName).toBe('DEV-PC')
        expect(body.refreshToken).toBe('refresh-token-x')
        refreshBodySeen = true
        refreshed = true
        return new Response(JSON.stringify({ code: 'OK', data: { accessToken: 'a2', refreshToken: 'r2' } }), { status: 200 })
      }
      // refresh 成功后的重试请求返回 200，避免 401→refresh→401 死循环
      if (refreshed) {
        return new Response(JSON.stringify({ code: 'OK', data: {} }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 'AUTH_TOKEN_EXPIRED', message: 'expired' }), { status: 401 })
    })

    setClientType('desktop')
    setDeviceName('DEV-PC')

    // 触发一次带 401→refresh 的请求
    await apiGet('/api/some-protected').catch(() => {})
    expect(refreshBodySeen).toBe(true)
  })

  it('超长 deviceName 按字符截断到 64（CJK rune 安全）', () => {
    setDeviceName('米'.repeat(100))
    const info = getClientDeviceInfo()
    expect(Array.from(info.deviceName).length).toBe(64)
  })

  it('web 客户端类型上报 deviceType=web', () => {
    setClientType('web')
    setDeviceName('BROWSER')
    expect(getClientDeviceInfo().deviceType).toBe('web')
    expect(getClientDeviceInfo().deviceName).toBe('BROWSER')
  })

  it('未注入 deviceName 时回退 UA 描述', () => {
    setClientType('desktop')
    const info = getClientDeviceInfo()
    expect(info.deviceType).toBe('windows-desktop')
    expect(typeof info.deviceName).toBe('string')
  })

  // task-133：安装级 deviceId 随 login/refresh 上报（服务端 body 字段 deviceId）
  it('注入 deviceId 后 login 请求体携带 deviceId', async () => {
    setClientType('desktop')
    setDeviceId('11111111-2222-4333-8444-555555555555')
    await login('user@example.com', 'Password123!')
    const body = JSON.parse((fetchMock.mock.calls[0][1] as any).body)
    expect(body.deviceId).toBe('11111111-2222-4333-8444-555555555555')
    expect(getClientDeviceInfo().deviceId).toBe('11111111-2222-4333-8444-555555555555')
  })

  it('未注入 deviceId 时请求体不含该字段（服务端 omitempty 兼容）', async () => {
    setClientType('desktop')
    setDeviceId('')
    await login('user@example.com', 'Password123!')
    const body = JSON.parse((fetchMock.mock.calls[0][1] as any).body)
    expect('deviceId' in body).toBe(false)
    expect(getClientDeviceInfo().deviceId).toBeUndefined()
  })

  it('超长 deviceId 按 64 rune 截断（与服务端 maxDeviceIDLen 对齐）', () => {
    setClientType('desktop')
    setDeviceId('x'.repeat(80))
    const id = getClientDeviceInfo().deviceId || ''
    expect(Array.from(id).length).toBe(64)
  })
})
