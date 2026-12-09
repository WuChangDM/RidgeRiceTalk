import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import AuthScreen from '@pages/Auth/AuthScreen'
import * as authStore from '@stores/auth/authStore'

vi.mock('@stores/auth/authStore')

describe('AuthScreen', () => {
  const mockLogin = vi.fn()
  const mockRegister = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(authStore.useAuthStore).mockImplementation((selector?: any) => {
      const state = {
        user: null,
        isAuthenticated: false,
        isLoading: false,
        login: mockLogin,
        register: mockRegister,
        updateProfile: vi.fn(),
        updateAvatar: vi.fn(),
        updateTheme: vi.fn(),
        updateGameStatus: vi.fn(),
        setUser: vi.fn(),
        setLoading: vi.fn(),
        logout: vi.fn(),
        autoLogin: vi.fn(),
        theme: 'dark',
      }
      return selector ? selector(state) : state
    })
    // Mock electronAPI
    Object.defineProperty(window, 'electronAPI', {
      writable: true,
      value: {
        loadCreds: vi.fn(() => Promise.resolve({})),
      },
    })
  })

  it('renders login form by default', () => {
    render(<AuthScreen serverName="Test" serverUrl="http://test" onBack={vi.fn()} onLoginSuccess={vi.fn()} />)
    expect(screen.getByLabelText('用户名或邮箱')).toBeInTheDocument()
    expect(screen.getByLabelText('密码')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /登录/ })).toBeInTheDocument()
  })

  it('switches to register mode', () => {
    render(<AuthScreen serverName="Test" serverUrl="http://test" onBack={vi.fn()} onLoginSuccess={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /立即注册/ }))
    // 注册字段自 v1.6.6「显示名统一」起由「用户名」更名为「显示名」（aria-label="显示名"）
    expect(screen.getByLabelText('显示名')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /注册并登录/ })).toBeInTheDocument()
  })

  it('calls login with email and password', async () => {
    mockLogin.mockResolvedValue(undefined)
    const onLoginSuccess = vi.fn()
    render(<AuthScreen serverName="Test" serverUrl="http://test" onBack={vi.fn()} onLoginSuccess={onLoginSuccess} />)

    fireEvent.change(screen.getByLabelText('用户名或邮箱'), { target: { value: 'test@example.com' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'password123' } })
    fireEvent.click(screen.getByRole('button', { name: /^登录$/ }))

    await waitFor(() => {
      expect(mockLogin).toHaveBeenCalledWith('test@example.com', 'password123', 'http://test', { rememberMe: false, autoLogin: false })
    })
  })

  it('shows error when login fails', async () => {
    mockLogin.mockRejectedValue(new Error('Invalid credentials'))
    render(<AuthScreen serverName="Test" serverUrl="http://test" onBack={vi.fn()} onLoginSuccess={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('用户名或邮箱'), { target: { value: 'test@example.com' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: /^登录$/ }))

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Invalid credentials')
    })
  })

  // 注册必须设置密保问题（用于找回密码），组件确实渲染了该区块。
  // 原测试用 queryByText('密保') 精确匹配「密保问题（至少设置 1 个）」匹配不到，
  // 于是「断言不存在」反而恒过——它守护的语义与实现相反，属假绿。
  it('shows security question fields in register mode', () => {
    render(<AuthScreen serverName="Test" serverUrl="http://test" onBack={vi.fn()} onLoginSuccess={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /立即注册/ }))
    expect(screen.getByText('密保问题（至少设置 1 个）')).toBeInTheDocument()
    expect(screen.getByLabelText('密保问题 1')).toBeInTheDocument()
    expect(screen.getByLabelText('密保问题 1 答案')).toBeInTheDocument()
  })
})