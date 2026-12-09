// AUTH-1-A（1.9.4）：会话过期时的「静默重登」守卫。
//
// 背景：owner/admin 的 refresh 会话 TTL 只有 15 分钟（服务端设计 §8.1 安全策略，
// 本轮不放宽），挂机超过该时长后 access/refresh 都无法续期，api-core 会派发
// `rrt:auth-expired`。此前客户端直接 toast + 登出回登录页，即使用户勾了「记住密码」
// 也不尝试恢复，体验上就是「无故掉登录」。
//
// 这里把「读本地记住的凭据 → 重新 login」抽成可单测的纯逻辑（App.tsx 只负责
// 编排副作用：刷新频道/成员、重连 WS、失败回退登出）：
//   - 限流：默认 10 分钟内最多 2 次，防止密码已改/服务端故障时反复登录；
//   - 无凭据或 login 抛错一律返回 false，由调用方落回原有登出流程（不吞错误）；
//   - 成功返回 true，调用方自行决定后续动作。

export interface StoredCredential {
  email?: string
  password?: string
}

export type StoredCredentialMap = Record<string, StoredCredential | undefined>

export interface SilentReloginDeps {
  /** 读取 Electron 侧「记住的凭据」（key = 服务器 URL）。 */
  loadCreds: () => Promise<StoredCredentialMap>
  /** 复用 authStore.login（成功即写入 token/user）。 */
  login: (
    email: string,
    password: string,
    serverUrl: string,
    opts?: { rememberMe?: boolean; autoLogin?: boolean },
  ) => Promise<void>
}

export interface SilentReloginGuard {
  /** 尝试一次静默重登；true = 已成功登录（调用方继续刷新数据/重连 WS）。 */
  attempt(serverUrl: string, deps: SilentReloginDeps, now?: number): Promise<boolean>
  /** 已消耗的尝试次数（同一窗口内）。 */
  attempts(): number
  /** 手动清零（例如用户主动重新登录后）。 */
  reset(): void
}

/**
 * 创建静默重登守卫。
 *
 * @param windowMs 限流窗口，默认 10 分钟
 * @param maxAttempts 窗口内最多尝试次数，默认 2
 */
export function createSilentReloginGuard(windowMs = 10 * 60_000, maxAttempts = 2): SilentReloginGuard {
  let count = 0
  let since = 0

  const rollWindow = (now: number) => {
    if (since === 0 || now - since > windowMs) {
      count = 0
      since = now
    }
  }

  return {
    attempts: () => count,
    reset() {
      count = 0
      since = 0
    },
    async attempt(serverUrl, deps, now = Date.now()) {
      if (!serverUrl) return false
      rollWindow(now)
      // 达到上限时不再读凭据，也不消耗调用（避免把「限流」伪装成「登录失败」）。
      if (count >= maxAttempts) return false
      count += 1
      try {
        const creds = (await deps.loadCreds()) || {}
        const cred = creds[serverUrl]
        if (!cred?.email || !cred?.password) return false
        await deps.login(cred.email, cred.password, serverUrl, { rememberMe: true, autoLogin: true })
        return true
      } catch {
        return false
      }
    },
  }
}
