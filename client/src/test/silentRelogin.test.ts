import { describe, it, expect, vi } from 'vitest'
import { createSilentReloginGuard } from '@lib/silentRelogin'
import type { StoredCredentialMap } from '@lib/silentRelogin'

// AUTH-1-A（1.9.4）：会话过期静默重登守卫。
// 覆盖：成功路径 / 无凭据 / login 抛错 / 窗口内第 3 次被限流（且不再读凭据）/ 换窗口可再试。

const SERVER = 'https://chat.example.com'
const T0 = 1_700_000_000_000

const creds = (over: Partial<{ email: string; password: string }> = {}): StoredCredentialMap => ({
  [SERVER]: { email: 'owner@example.com', password: 'secret-1', ...over },
})

const makeDeps = (loaded: StoredCredentialMap, impl?: () => Promise<void>) => {
  const loadCreds = vi.fn(async () => loaded)
  const login = vi.fn(impl ?? (async () => {}))
  return { loadCreds, login, deps: { loadCreds, login } }
}

describe('createSilentReloginGuard', () => {
  it('有记住的凭据且 login 成功 → true，并按原凭据重新登录', async () => {
    const { loadCreds, login, deps } = makeDeps(creds())
    const guard = createSilentReloginGuard()

    await expect(guard.attempt(SERVER, deps, T0)).resolves.toBe(true)
    expect(loadCreds).toHaveBeenCalledTimes(1)
    expect(login).toHaveBeenCalledWith('owner@example.com', 'secret-1', SERVER, {
      rememberMe: true,
      autoLogin: true,
    })
    expect(guard.attempts()).toBe(1)
  })

  it('没有该服务器的凭据 → false，且不调用 login', async () => {
    const { loadCreds, login, deps } = makeDeps({})
    const guard = createSilentReloginGuard()

    await expect(guard.attempt(SERVER, deps, T0)).resolves.toBe(false)
    expect(loadCreds).toHaveBeenCalledTimes(1)
    expect(login).not.toHaveBeenCalled()
    // 失败也消耗一次尝试（避免密码已改时无限重试）。
    expect(guard.attempts()).toBe(1)
  })

  it('凭据缺密码 → false（不当作可重登）', async () => {
    const { login, deps } = makeDeps({ [SERVER]: { email: 'owner@example.com' } })
    const guard = createSilentReloginGuard()

    await expect(guard.attempt(SERVER, deps, T0)).resolves.toBe(false)
    expect(login).not.toHaveBeenCalled()
  })

  it('login 抛错 → false（由调用方落回登出流程，不吞错误）', async () => {
    const { login, deps } = makeDeps(creds(), async () => {
      throw new Error('AUTH_INVALID_CREDENTIALS')
    })
    const guard = createSilentReloginGuard()

    await expect(guard.attempt(SERVER, deps, T0)).resolves.toBe(false)
    expect(login).toHaveBeenCalledTimes(1)
  })

  it('同一窗口内第 3 次 → false，且不再读凭据（限流生效）', async () => {
    const { loadCreds, deps } = makeDeps(creds())
    const guard = createSilentReloginGuard()

    await expect(guard.attempt(SERVER, deps, T0)).resolves.toBe(true)
    await expect(guard.attempt(SERVER, deps, T0 + 1_000)).resolves.toBe(true)
    await expect(guard.attempt(SERVER, deps, T0 + 2_000)).resolves.toBe(false)

    // 前两次各读一次；第 3 次被限流，未再读凭据、未再登录。
    expect(loadCreds).toHaveBeenCalledTimes(2)
    expect(guard.attempts()).toBe(2)
  })

  it('超过限流窗口后重新计数，可再次尝试', async () => {
    const { deps } = makeDeps(creds())
    const guard = createSilentReloginGuard(10 * 60_000, 2)

    await guard.attempt(SERVER, deps, T0)
    await guard.attempt(SERVER, deps, T0 + 1_000)
    await expect(guard.attempt(SERVER, deps, T0 + 2_000)).resolves.toBe(false)
    // 窗口过后次数清零 → 第 4 次可再试。
    await expect(guard.attempt(SERVER, deps, T0 + 11 * 60_000)).resolves.toBe(true)
  })

  it('serverUrl 为空 → false 且不消耗尝试次数', async () => {
    const { loadCreds, deps } = makeDeps(creds())
    const guard = createSilentReloginGuard()

    await expect(guard.attempt('', deps, T0)).resolves.toBe(false)
    expect(loadCreds).not.toHaveBeenCalled()
    expect(guard.attempts()).toBe(0)
  })

  it('reset() 清零计数（用户主动重新登录后）', async () => {
    const { deps } = makeDeps(creds())
    const guard = createSilentReloginGuard()

    await guard.attempt(SERVER, deps, T0)
    expect(guard.attempts()).toBe(1)
    guard.reset()
    expect(guard.attempts()).toBe(0)
  })
})
