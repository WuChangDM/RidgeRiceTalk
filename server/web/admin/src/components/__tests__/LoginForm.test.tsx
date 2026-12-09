import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import LoginForm from '../LoginForm'
import * as apiCore from '../../../../shared/api-core'

vi.mock('../../../../shared/api-core', () => ({
  adminLogin: vi.fn(),
  adminBootstrapVerify: vi.fn(),
  adminBootstrapRegister: vi.fn(),
  detectAdminNetwork: vi.fn(),
  updateAdminNetwork: vi.fn(),
  getServerInfo: vi.fn(),
}))

describe('LoginForm', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders login form when bootstrap is initialized', () => {
    render(<LoginForm bootstrapInitialized={true} onSessionChange={vi.fn()} />)
    expect(screen.getByPlaceholderText(/邮箱/i)).toBeInTheDocument()
    expect(screen.getByPlaceholderText(/密码/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /登录/i })).toBeInTheDocument()
  })

  it('renders bootstrap flow when bootstrap is not initialized', () => {
    render(<LoginForm bootstrapInitialized={false} onSessionChange={vi.fn()} />)
    expect(screen.getByLabelText(/一次性设置令牌/i)).toBeInTheDocument()
  })

  it('calls adminLogin and stores token on submit', async () => {
    const mockAdminLogin = vi.mocked(apiCore.adminLogin).mockResolvedValue({
      code: 'OK',
      data: {
        accessToken: 'test-token-123',
        token: 'test-token-123',
        user: { id: 'u1', username: 'admin', role: 'admin' },
      },
    } as any)

    const onSessionChange = vi.fn()
    render(<LoginForm bootstrapInitialized={true} onSessionChange={onSessionChange} />)

    fireEvent.change(screen.getByPlaceholderText(/邮箱/i), { target: { value: 'admin@example.com' } })
    fireEvent.change(screen.getByPlaceholderText(/密码/i), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: /登录/i }))

    await waitFor(() => {
      expect(mockAdminLogin).toHaveBeenCalledWith('admin@example.com', 'password')
      expect(localStorage.getItem('rrt_admin_token')).toBe('test-token-123')
      expect(onSessionChange).toHaveBeenCalledWith({ id: 'u1', username: 'admin', role: 'admin' })
    })
  })

  it('displays login error when adminLogin fails', async () => {
    vi.mocked(apiCore.adminLogin).mockRejectedValue(new Error('Invalid credentials'))

    render(<LoginForm bootstrapInitialized={true} onSessionChange={vi.fn()} />)

    fireEvent.change(screen.getByPlaceholderText(/邮箱/i), { target: { value: 'bad@example.com' } })
    fireEvent.change(screen.getByPlaceholderText(/密码/i), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: /登录/i }))

    await waitFor(() => {
      expect(screen.getByText(/Invalid credentials/i)).toBeInTheDocument()
    })
  })

  it('U14: bootstrap 网络步初值从 /server/info 推导而非 443+HTTPS 假值', async () => {
    vi.mocked(apiCore.adminBootstrapVerify).mockResolvedValue({
      code: 'OK',
      data: { valid: true },
    } as any)
    vi.mocked(apiCore.adminBootstrapRegister).mockResolvedValue({
      code: 'OK',
      data: { accessToken: 'tk-123', user: { id: 'u1', username: 'owner', role: 'OWNER' } },
    } as any)
    vi.mocked(apiCore.getServerInfo).mockResolvedValue({
      // 真实契约：/api/server/info 返回裸字段对象（无 {code,data} 信封）
      state: 'uninitialized', initialized: false, name: 'RidgeRiceTalk', version: '0.2.2',
      serverUrl: '', livekitUrl: 'ws://192.168.1.10:7880/livekit', livekitPort: 17880, mediaUdpPort: 17882,
      webVoiceEnabled: false, clientAccessEnabled: true, useHttps: false,
      apiPort: 18080, adminPort: 19090,
    } as any)

    render(<LoginForm bootstrapInitialized={false} onSessionChange={vi.fn()} />)

    // step1：令牌验证
    fireEvent.change(screen.getByLabelText(/一次性设置令牌/i), { target: { value: 'tok-123' } })
    fireEvent.click(screen.getByRole('button', { name: /验证/i }))
    await waitFor(() => expect(screen.getByLabelText(/用户名/i)).toBeInTheDocument())

    // step2：创建 Owner
    fireEvent.change(screen.getByLabelText(/用户名/i), { target: { value: 'owner' } })
    fireEvent.change(screen.getByLabelText(/邮箱/i), { target: { value: 'owner@example.com' } })
    fireEvent.change(screen.getByLabelText(/密码/i), { target: { value: 'password1234' } })
    fireEvent.click(screen.getByRole('button', { name: /下一步：配置网络/i }))

    // step3：网络步初值应为 /server/info 的实际值，而非 443/HTTPS
    await waitFor(() => {
      expect(screen.getByLabelText(/HTTP端口/i)).toHaveValue(18080)
      expect(screen.getByLabelText(/LiveKit WS端口/i)).toHaveValue(17880)
      expect(screen.getByLabelText(/媒体UDP端口/i)).toHaveValue(17882)
      expect(screen.getByLabelText(/使用 HTTPS/i)).not.toBeChecked()
    })
    // /server/info 被调用过一次
    expect(apiCore.getServerInfo).toHaveBeenCalledTimes(1)
  })

  // ── DES-20261205-01 S6（审计 F-06）：一次性令牌失效时的提示 ──
  // 回归锁：令牌只有 24 小时有效期，且失效后「重启服务即换新」。此前只显示一句
  // 「令牌无效或已过期」（或直接把原始 err.message 透出），新手卡死在第一步。
  it('S6: 令牌步骤常驻提示 token 位置与 24 小时有效期', () => {
    render(<LoginForm bootstrapInitialized={false} onSessionChange={vi.fn()} />)
    expect(screen.getByText(/有效期 24 小时/)).toBeInTheDocument()
    expect(screen.getByText(/\.bootstrap_token/)).toBeInTheDocument()
  })

  it('S6: 令牌无效/过期（AUTH_BOOTSTRAP_TOKEN_INVALID）→ 说明有效期并指引重启服务换新', async () => {
    const err: any = new Error('初始化令牌无效')
    err.code = 'AUTH_BOOTSTRAP_TOKEN_INVALID'
    vi.mocked(apiCore.adminBootstrapVerify).mockRejectedValue(err)

    render(<LoginForm bootstrapInitialized={false} onSessionChange={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(/一次性设置令牌/i), { target: { value: 'expired-token' } })
    fireEvent.click(screen.getByRole('button', { name: /验证/i }))

    const msg = await screen.findByText(/令牌无效或已过期/)
    expect(msg).toBeInTheDocument()
    expect(msg.textContent).toContain('24 小时')
    expect(msg.textContent).toContain('重启服务')
    expect(msg.textContent).toContain('.bootstrap_token')
    // 仍停留在令牌步骤，输入保留，可直接换新令牌重试
    expect(screen.getByLabelText(/一次性设置令牌/i)).toHaveValue('expired-token')
  })

  it('S6: 令牌已被使用（AUTH_BOOTSTRAP_TOKEN_USED）→ 提示「刷新后直接登录」，不叫人重启', async () => {
    const err: any = new Error('初始化令牌已使用')
    err.code = 'AUTH_BOOTSTRAP_TOKEN_USED'
    vi.mocked(apiCore.adminBootstrapVerify).mockRejectedValue(err)

    render(<LoginForm bootstrapInitialized={false} onSessionChange={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(/一次性设置令牌/i), { target: { value: 'used-token' } })
    fireEvent.click(screen.getByRole('button', { name: /验证/i }))

    const msg = await screen.findByText(/该令牌已被使用过/)
    expect(msg.textContent).toContain('刷新页面直接登录')
    expect(msg.textContent).not.toContain('重启服务')
  })

  it('S6: 连不上服务器（fetch 失败，无错误码）→ 人话提示，不透出技术报错', async () => {
    vi.mocked(apiCore.adminBootstrapVerify).mockRejectedValue(new TypeError('Failed to fetch'))

    render(<LoginForm bootstrapInitialized={false} onSessionChange={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(/一次性设置令牌/i), { target: { value: 'any' } })
    fireEvent.click(screen.getByRole('button', { name: /验证/i }))

    expect(await screen.findByText('无法连接服务器，请检查网络后重试。')).toBeInTheDocument()
    expect(screen.queryByText(/Failed to fetch/)).not.toBeInTheDocument()
  })

  it('S6: 未知错误码 → 透出服务端 message 作为兜底', async () => {
    const err: any = new Error('服务端说点什么')
    err.code = 'SOMETHING_ELSE'
    vi.mocked(apiCore.adminBootstrapVerify).mockRejectedValue(err)

    render(<LoginForm bootstrapInitialized={false} onSessionChange={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(/一次性设置令牌/i), { target: { value: 'any' } })
    fireEvent.click(screen.getByRole('button', { name: /验证/i }))

    expect(await screen.findByText('服务端说点什么')).toBeInTheDocument()
  })

  it('S6: 已初始化实例的登录页不出现令牌/有效期提示（既有行为不回归）', () => {
    render(<LoginForm bootstrapInitialized={true} onSessionChange={vi.fn()} />)
    expect(screen.queryByText(/有效期 24 小时/)).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/一次性设置令牌/i)).not.toBeInTheDocument()
  })

  // FE-1（对抗式复审）：未初始化但没有可用令牌 → 指引页，而不是令牌输入框。
  it('FE-1: 未初始化且无可用令牌 → 显示重启指引，不显示令牌输入框', () => {
    render(<LoginForm bootstrapInitialized={false} bootstrapTokenAvailable={false} onSessionChange={vi.fn()} />)
    expect(screen.getByText('服务器尚未初始化')).toBeInTheDocument()
    expect(screen.getByText(/已过期或尚未生成/)).toBeInTheDocument()
    expect(screen.getByText(/systemctl restart ridgericetalk/)).toBeInTheDocument()
    expect(screen.queryByLabelText(/一次性设置令牌/i)).not.toBeInTheDocument()
    expect(screen.queryByPlaceholderText(/管理员邮箱/)).not.toBeInTheDocument()
  })

  // FE-1 兼容锁：未传新 prop 的旧调用方保持原行为（令牌输入步骤），不被误判成「无令牌」。
  it('FE-1: 未传 bootstrapTokenAvailable 时维持原令牌输入步骤（向后兼容）', () => {
    render(<LoginForm bootstrapInitialized={false} onSessionChange={vi.fn()} />)
    expect(screen.getByLabelText(/一次性设置令牌/i)).toBeInTheDocument()
    expect(screen.queryByText('服务器尚未初始化')).not.toBeInTheDocument()
  })

  // FE-1 兼容锁：有可用令牌时即便显式传 true 也走令牌输入步骤。
  it('FE-1: 未初始化且有可用令牌 → 令牌输入步骤', () => {
    render(<LoginForm bootstrapInitialized={false} bootstrapTokenAvailable={true} onSessionChange={vi.fn()} />)
    expect(screen.getByLabelText(/一次性设置令牌/i)).toBeInTheDocument()
    expect(screen.queryByText('服务器尚未初始化')).not.toBeInTheDocument()
  })

  // FE-3（对抗式复审）：INVALID 文案必须先给出「已初始化则刷新即可登录」这条最短出路。
  // 服务器已完成初始化时重启不会再签发令牌、令牌文件也已被删除，只叫人重启 + cat 必然落空。
  it('FE-3: 令牌无效（AUTH_BOOTSTRAP_TOKEN_INVALID）→ 文案先提示「已初始化则刷新即可登录」，再给重启指引', async () => {
    const err: any = new Error('令牌无效')
    err.code = 'AUTH_BOOTSTRAP_TOKEN_INVALID'
    vi.mocked(apiCore.adminBootstrapVerify).mockRejectedValue(err)

    render(<LoginForm bootstrapInitialized={false} onSessionChange={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(/一次性设置令牌/i), { target: { value: 'any' } })
    fireEvent.click(screen.getByRole('button', { name: /验证/i }))

    const msg = await screen.findByText(/令牌无效或已过期/)
    expect(msg.textContent).toContain('直接刷新页面登录即可')
    expect(msg.textContent).toContain('systemctl restart ridgericetalk')
  })

  // FE-2（对抗式复审）：后端进程挂掉时，反代返回非 JSON 的 502 页 —— api() 产出
  // 「无 code、message=HTTP 502」的错误。它**不是**网络不通：服务器地址是通的。
  // 此前一律翻译成「无法连接服务器，请检查网络后重试」，把新手引向排查自己的电脑。
  it('FE-2: 后端返回 HTTP 5xx 非 JSON 页（无错误码）→ 说是服务端没响应，不叫人检查网络', async () => {
    // 与 api-core.ts api() 的真实产出同形：new Error(`HTTP ${res.status}`)，不带 code
    const err: any = new Error('HTTP 502')
    vi.mocked(apiCore.adminBootstrapVerify).mockRejectedValue(err)

    render(<LoginForm bootstrapInitialized={false} onSessionChange={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(/一次性设置令牌/i), { target: { value: 'any' } })
    fireEvent.click(screen.getByRole('button', { name: /验证/i }))

    const msg = await screen.findByText(/HTTP 502/)
    expect(msg.textContent).toContain('后端服务没有正常响应')
    expect(msg.textContent).not.toContain('检查网络')
  })

  // FE-2 配套：真正的网络层失败（fetch 抛 TypeError）仍走「检查网络」。
  it('FE-2: 4xx 非 JSON 响应不误判为服务端宕机（只有 5xx 才是后端没响应）', async () => {
    vi.mocked(apiCore.adminBootstrapVerify).mockRejectedValue(new Error('HTTP 404'))

    render(<LoginForm bootstrapInitialized={false} onSessionChange={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(/一次性设置令牌/i), { target: { value: 'any' } })
    fireEvent.click(screen.getByRole('button', { name: /验证/i }))

    expect(await screen.findByText('无法连接服务器，请检查网络后重试。')).toBeInTheDocument()
  })
})
