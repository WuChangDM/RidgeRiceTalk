import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useAuthStore } from '@stores/auth/authStore'
import type { User } from '@stores/types'

// Mock api-core module
vi.mock('@shared/api-core', () => ({
  login: vi.fn(),
  register: vi.fn(),
  getMe: vi.fn(),
  updateProfile: vi.fn(),
  uploadAvatar: vi.fn(),
  logout: vi.fn(() => Promise.resolve()),
  apiPut: vi.fn(() => Promise.resolve()),
  setApiBase: vi.fn(),
  // B1-1（NJ-7）：token 主动刷新定时器（authStore 登录/登出会调用）
  scheduleTokenRefreshTimer: vi.fn(),
  stopTokenRefreshTimer: vi.fn(),
}))

// Mock localStorage
const localStorageMock = (() => {
  let store: Record<string, string> = {}
  return {
    getItem: vi.fn((key: string): string | null => store[key] ?? null),
    setItem: vi.fn((key: string, value: string) => { store[key] = value }),
    removeItem: vi.fn((key: string) => { delete store[key] }),
    clear: vi.fn(() => { store = {} }),
  }
})()
vi.stubGlobal('localStorage', localStorageMock)

// Mock window.electronAPI
vi.stubGlobal('window', {
  electronAPI: {
    loadCreds: vi.fn(() => Promise.resolve({})),
    saveCreds: vi.fn(() => Promise.resolve()),
    getScreenShareSources: vi.fn(() => Promise.resolve([])),
  },
})

describe('authStore', () => {
  beforeEach(() => {
    // Reset store state
    const store = useAuthStore.getState()
    store.setUser(null)
    store.setLoading(false)
    store.updateTheme('dark')
    localStorageMock.clear()
    vi.clearAllMocks()
  })

  describe('initial state', () => {
    it('should have correct default values', () => {
      const state = useAuthStore.getState()
      expect(state.user).toBeNull()
      expect(state.isAuthenticated).toBe(false)
      expect(state.isLoading).toBe(false)
      expect(state.theme).toBe('dark')
    })
  })

  describe('setUser', () => {
    it('should set user and mark as authenticated', () => {
      const user: User = {
        id: 'user-1',
        username: 'testuser',
        displayName: 'Test User',
        email: 'test@example.com',
        avatarUrl: '',
        role: 'member',
        status: 'online',
        theme: 'dark',
      }
      useAuthStore.getState().setUser(user)
      const state = useAuthStore.getState()
      expect(state.user).toEqual(user)
      expect(state.isAuthenticated).toBe(true)
    })

    it('should set null user and mark as unauthenticated', () => {
      const user: User = {
        id: 'user-1',
        username: 'testuser',
        displayName: 'Test User',
        email: 'test@example.com',
        avatarUrl: '',
        role: 'member',
        status: 'online',
        theme: 'dark',
      }
      useAuthStore.getState().setUser(user)
      expect(useAuthStore.getState().isAuthenticated).toBe(true)

      useAuthStore.getState().setUser(null)
      expect(useAuthStore.getState().user).toBeNull()
      expect(useAuthStore.getState().isAuthenticated).toBe(false)
    })

    it('should update theme when user has theme', () => {
      const user: User = {
        id: 'user-1',
        username: 'testuser',
        displayName: 'Test User',
        email: 'test@example.com',
        avatarUrl: '',
        role: 'member',
        status: 'online',
        theme: 'light',
      }
      useAuthStore.getState().setUser(user)
      expect(useAuthStore.getState().theme).toBe('light')
    })
  })

  describe('updateTheme', () => {
    it('should update theme', () => {
      useAuthStore.getState().updateTheme('light')
      expect(useAuthStore.getState().theme).toBe('light')
    })

    it('should update user theme when user exists', () => {
      const user: User = {
        id: 'user-1',
        username: 'testuser',
        displayName: 'Test User',
        email: 'test@example.com',
        avatarUrl: '',
        role: 'member',
        status: 'online',
        theme: 'dark',
      }
      useAuthStore.getState().setUser(user)
      useAuthStore.getState().updateTheme('light')
      expect(useAuthStore.getState().theme).toBe('light')
      expect(useAuthStore.getState().user?.theme).toBe('light')
    })
  })

  describe('updateGameStatus', () => {
    it('should update gameStatus when user exists', () => {
      const user: User = {
        id: 'user-1',
        username: 'testuser',
        displayName: 'Test User',
        email: 'test@example.com',
        avatarUrl: '',
        role: 'member',
        status: 'online',
        theme: 'dark',
      }
      useAuthStore.getState().setUser(user)
      useAuthStore.getState().updateGameStatus('playing chess')
      expect(useAuthStore.getState().user?.gameStatus).toBe('playing chess')
    })

    it('should not throw when user is null', () => {
      expect(() => useAuthStore.getState().updateGameStatus('playing')).not.toThrow()
    })
  })

  describe('setLoading', () => {
    it('should set loading state', () => {
      useAuthStore.getState().setLoading(true)
      expect(useAuthStore.getState().isLoading).toBe(true)
      useAuthStore.getState().setLoading(false)
      expect(useAuthStore.getState().isLoading).toBe(false)
    })
  })

  describe('logout', async () => {
    it('should clear all auth state', async () => {
      const user: User = {
        id: 'user-1',
        username: 'testuser',
        displayName: 'Test User',
        email: 'test@example.com',
        avatarUrl: '',
        role: 'member',
        status: 'online',
        theme: 'dark',
      }
      useAuthStore.getState().setUser(user)
      localStorageMock.setItem('rrt_token', 'test-token')
      localStorageMock.setItem('rrt_refresh_token', 'test-refresh')

      await useAuthStore.getState().logout()

      const state = useAuthStore.getState()
      expect(state.user).toBeNull()
      expect(state.isAuthenticated).toBe(false)
      expect(localStorageMock.removeItem).toHaveBeenCalledWith('rrt_token')
      expect(localStorageMock.removeItem).toHaveBeenCalledWith('rrt_refresh_token')
    })
  })

  describe('autoLogin', () => {
    it('should return false when no token exists', async () => {
      localStorageMock.getItem.mockImplementation(() => null)
      const result = await useAuthStore.getState().autoLogin('http://localhost:8080')
      expect(result).toBe(false)
    })
  })

  describe('role normalization', () => {
    it('should lowercase role from API response', async () => {
      const { login } = await import('@shared/api-core')
      const mockedLogin = vi.mocked(login)
      mockedLogin.mockResolvedValueOnce({
        code: 'OK',
        data: {
          accessToken: 'test-access-token',
          refreshToken: 'test-refresh-token',
          expiresIn: 900,
          user: {
            id: 'user-1',
            username: 'Admin',
            displayName: 'Admin User',
            email: 'admin@example.com',
            avatar: '',
            role: 'OWNER',
          },
        },
      })

      await useAuthStore.getState().login('admin@example.com', 'password', 'http://localhost:8080')

      const state = useAuthStore.getState()
      expect(state.user?.role).toBe('owner')
      expect(state.isAuthenticated).toBe(true)
    })
  })

  describe('register', () => {
    it('should reuse the authenticated session setup', async () => {
      const { register } = await import('@shared/api-core')
      const mockedRegister = vi.mocked(register)
      mockedRegister.mockResolvedValueOnce({
        code: 'OK',
        data: {
          accessToken: 'register-access-token',
          refreshToken: 'register-refresh-token',
          expiresIn: 900,
          user: {
            id: 'user-2',
            username: 'new-user',
            displayName: 'New User',
            email: 'new@example.com',
            avatar: '',
            role: 'MEMBER',
          },
        },
      })

      await useAuthStore.getState().register('New User', 'new@example.com', 'password', [], 'http://localhost:8080')

      const state = useAuthStore.getState()
      expect(state.user?.displayName).toBe('New User')
      expect(state.user?.role).toBe('member')
      expect(state.isAuthenticated).toBe(true)
      expect(localStorageMock.setItem).toHaveBeenCalledWith('rrt_token', 'register-access-token')
      expect(localStorageMock.setItem).toHaveBeenCalledWith('rrt_refresh_token', 'register-refresh-token')
    })
  })
})
