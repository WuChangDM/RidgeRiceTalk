import { create } from 'zustand'
import { devtools } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import type { User, UserRole, UserStatus, SecurityQuestion } from '../types'
import {
  login as apiLogin,
  register as apiRegister,
  forgotPassword as apiForgotPassword,
  verifySecurityQuestions as apiVerifySecurityQuestions,
  resetPassword as apiResetPassword,
  getMe,
  updateProfile as apiUpdateProfile,
  uploadAvatar as apiUploadAvatar,
  logout as apiLogout,
  apiPut,
  setApiBase,
  // B1-1（NJ-7）：登录/注册拿到新 access 后启动「剩余 <2min 主动刷新」定时器
  scheduleTokenRefreshTimer,
  // 登出停掉主动刷新定时器
  stopTokenRefreshTimer,
} from '@shared/api-core'

export interface AuthState {
  user: User | null
  isAuthenticated: boolean
  isLoading: boolean
  theme: 'dark' | 'light'
}

export interface LoginOptions {
  /** 记住密码：把 email+password 经 safeStorage 加密落盘，下次自动回填 */
  rememberMe?: boolean
  /** 自动登录：下次启动时优先用已存密码自动登录 */
  autoLogin?: boolean
}

export interface AuthActions {
  login: (email: string, password: string, serverUrl: string, opts?: LoginOptions) => Promise<void>
  register: (displayName: string, email: string, password: string, securityQuestions: SecurityQuestion[], serverUrl: string, opts?: LoginOptions) => Promise<void>
  forgotPassword: (email: string) => Promise<string[]>
  verifySecurityQuestions: (email: string, answers: SecurityQuestion[]) => Promise<string>
  resetPassword: (token: string, newPassword: string, email?: string) => Promise<void>
  logout: () => Promise<void>
  autoLogin: (serverUrl: string) => Promise<boolean>
  updateProfile: (data: Partial<User>) => Promise<void>
  updateAvatar: (file: File) => Promise<void>
  updateTheme: (theme: 'dark' | 'light') => Promise<void>
  updateGameStatus: (status: string) => void
  updateStatus: (status: string) => Promise<void>
  setUser: (user: User | null) => void
  setLoading: (loading: boolean) => void
}

export type AuthStore = AuthState & AuthActions

function mapAuthUser(raw: any, fallbackTheme = 'dark'): User {
  return {
    id: raw.id,
    username: raw.username,
    displayName: raw.displayName || raw.username,
    email: raw.email,
    avatarUrl: raw.avatar,
    role: raw.role?.toLowerCase() || 'member',
    status: 'online',
    theme: raw.theme || fallbackTheme,
    customStatus: raw.customStatus,
    gameStatus: raw.gameStatus,
  }
}

function storeSessionTokens(data: any): void {
  localStorage.setItem('rrt_token', data.accessToken)
  localStorage.setItem('rrt_refresh_token', data.refreshToken)
  // B1-1②：登录/注册后按新 token 的 exp 排程主动刷新（剩余 <2min 时静默续期）
  scheduleTokenRefreshTimer()
}

async function saveServerCredentials(
  serverUrl: string,
  email: string,
  password: string,
  data: any,
  options?: LoginOptions,
): Promise<void> {
  try {
    const existing = (await window.electronAPI?.loadCreds?.()) || {}
    await window.electronAPI?.saveCreds?.({
      ...existing,
      [serverUrl]: {
        email,
        token: data.accessToken,
        refreshToken: data.refreshToken,
        ...(options?.rememberMe ? { password } : {}),
        rememberMe: !!options?.rememberMe,
        autoLogin: !!options?.autoLogin,
      },
    })
  } catch {}
}

export const useAuthStore = create<AuthStore>()(
  devtools(
    immer((set, get) => ({
      user: null,
      isAuthenticated: false,
      isLoading: false,
      theme: 'dark',

      login: async (email, password, serverUrl, opts) => {
        set((s) => { s.isLoading = true }, false, 'auth/login/start')
        try {
          setApiBase(serverUrl)
          const res = (await apiLogin(email, password)) as any
          if (res?.data?.accessToken) {
            storeSessionTokens(res.data)
            const user = mapAuthUser(res.data.user)
            set((s) => {
              s.user = user
              s.isAuthenticated = true
              s.theme = user.theme || 'dark'
              s.isLoading = false
            }, false, 'auth/login/success')
            await saveServerCredentials(serverUrl, email, password, res.data, opts)
            apiPut(`/api/users/${user.id}/status`, { status: 'online' }).catch(() => {})
          } else {
            throw new Error('登录失败')
          }
        } catch (error: any) {
          set((s) => { s.isLoading = false }, false, 'auth/login/error')
          throw error
        }
      },

      register: async (displayName, email, password, securityQuestions, serverUrl, opts) => {
        set((s) => { s.isLoading = true }, false, 'auth/register/start')
        try {
          setApiBase(serverUrl)
          // 注册：username 由服务端系统生成，客户端只提交邮箱 + 显示名
          const res = (await apiRegister('', email, password, securityQuestions, displayName)) as any
          if (res?.data?.accessToken) {
            storeSessionTokens(res.data)
            const user = mapAuthUser(res.data.user)
            set((s) => {
              s.user = user
              s.isAuthenticated = true
              s.isLoading = false
            }, false, 'auth/register/success')
            await saveServerCredentials(serverUrl, email, password, res.data, opts)
          } else {
            throw new Error('注册失败')
          }
        } catch (error: any) {
          set((s) => { s.isLoading = false }, false, 'auth/register/error')
          throw error
        }
      },

      forgotPassword: async (email) => {
        const res = (await apiForgotPassword(email)) as any
        return (res?.data?.questions || []) as string[]
      },

      verifySecurityQuestions: async (email, answers) => {
        const res = (await apiVerifySecurityQuestions(email, answers)) as any
        return (res?.data?.resetToken || '') as string
      },

      resetPassword: async (token, newPassword, email) => {
        await apiResetPassword(token, newPassword, email)
      },

      logout: async () => {
        const user = get().user
        if (user?.id) {
          apiPut(`/api/users/${user.id}/status`, { status: 'offline' }).catch(() => {})
        }
        try { await apiLogout() } catch {}
        stopTokenRefreshTimer()
        localStorage.removeItem('rrt_token')
        localStorage.removeItem('rrt_refresh_token')
        localStorage.removeItem('rrt_saved_email')
        localStorage.removeItem('rrt_saved_password')
        set((s) => {
          s.user = null
          s.isAuthenticated = false
        }, false, 'auth/logout')
      },

      autoLogin: async (serverUrl) => {
        set((s) => { s.isLoading = true }, false, 'auth/autoLogin/start')
        try {
          setApiBase(serverUrl)

          // 优先：用户勾选过"自动登录"且存了密码 → 用密码重新登录（同时刷新 token 与凭据）
          try {
            const creds = (await window.electronAPI?.loadCreds?.()) || {}
            const c = creds?.[serverUrl]
            if (c?.autoLogin && c?.password && c?.email) {
              await get().login(c.email, c.password, serverUrl, { rememberMe: true, autoLogin: true })
              return true
            }
          } catch {
            // 密码自动登录失败（密码已改/凭据损坏），继续走 token 兜底
          }

          // 兜底：本地 token 仍有效则静默续期
          const token = localStorage.getItem('rrt_token')
          if (!token) {
            set((s) => { s.isLoading = false }, false, 'auth/autoLogin/no_token')
            return false
          }
          const res = (await getMe()) as any
          if (res?.data) {
            const u = res.data
            const user = mapAuthUser(u)
            set((s) => {
              s.user = user
              s.isAuthenticated = true
              s.theme = user.theme || 'dark'
              s.isLoading = false
            }, false, 'auth/autoLogin/success')
            apiPut(`/api/users/${u.id}/status`, { status: 'online' }).catch(() => {})
            return true
          }
          set((s) => { s.isLoading = false }, false, 'auth/autoLogin/fail')
          return false
        } catch {
          set((s) => { s.isLoading = false }, false, 'auth/autoLogin/error')
          return false
        }
      },

      updateProfile: async (data) => {
        const res = (await apiUpdateProfile(data)) as any
        set((s) => {
          if (s.user) {
            s.user = { ...s.user, ...data }
          }
        }, false, 'auth/updateProfile')
        return res
      },

      updateAvatar: async (file) => {
        const userId = get().user?.id
        if (!userId) throw new Error('Not logged in')
        const res = (await apiUploadAvatar(userId, file)) as any
        if (res?.data?.avatar) {
          set((s) => {
            if (s.user) s.user.avatarUrl = res.data.avatar
          }, false, 'auth/updateAvatar')
        }
      },

      updateTheme: async (theme) => {
        set((s) => {
          s.theme = theme
          if (s.user) s.user.theme = theme
        }, false, 'auth/updateTheme/local')
        const userId = get().user?.id
        if (userId) {
          try {
            await apiPut(`/api/users/${userId}/theme`, { theme })
          } catch (err) {
            console.error('Failed to persist theme:', err)
          }
        }
      },

      updateGameStatus: (status) => {
        set((s) => {
          if (s.user) s.user.gameStatus = status
        }, false, 'auth/updateGameStatus')
      },

      setUser: (user) => {
        set((s) => {
          s.user = user
          s.isAuthenticated = !!user
          if (user?.theme) s.theme = user.theme
        }, false, 'auth/setUser')
      },

      updateStatus: async (status) => {
        const user = get().user
        if (!user?.id) return
        await apiPut(`/api/users/${user.id}/status`, { status })
        set((s) => { if (s.user) s.user.status = status as any }, false, 'auth/updateStatus')
      },

      setLoading: (loading) => {
        set((s) => { s.isLoading = loading }, false, 'auth/setLoading')
      },
    })),
    { name: 'AuthStore' }
  )
)
