// T16「S-2：多设备标识」— SettingsModal「登录设备」小节测试：
//   1. profile 页渲染会话列表（设备名 + 最近活跃）；
//   2. 当前会话显示「本机」标记且无下线按钮；
//   3. 其他设备显示「下线此设备」按钮，点击调用 revokeAuthSession 并移除该行。

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import SettingsModal from '@pages/MainLayout/SettingsModal'
import * as authStore from '@stores/auth/authStore'
import * as uiStore from '@stores/ui/uiStore'
import * as serverStore from '@stores/server/serverStore'
import * as apiCore from '@shared/api-core'
import type { AuthSessionItem } from '@shared/api-core'

vi.mock('@stores/auth/authStore')
vi.mock('@stores/ui/uiStore')
vi.mock('@stores/server/serverStore')
vi.mock('@shared/api-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/api-core')>()
  return {
    ...actual,
    listAuthSessions: vi.fn(),
    revokeAuthSession: vi.fn(),
  }
})

const now = Date.now()
const sessions: AuthSessionItem[] = [
  { id: 'sess-current', deviceType: 'windows-desktop', deviceName: 'MY-PC', lastActiveAt: new Date(now - 60_000).toISOString(), createdAt: new Date(now - 86400_000).toISOString(), expiresAt: new Date(now + 86400_000).toISOString(), isCurrent: true },
  { id: 'sess-other', deviceType: 'web', deviceName: 'OTHER-LAPTOP', lastActiveAt: new Date(now - 3600_000).toISOString(), createdAt: new Date(now - 172800_000).toISOString(), expiresAt: new Date(now + 86400_000).toISOString(), isCurrent: false },
]

describe('SettingsModal 登录设备（S-2）', () => {
  const mockLogout = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(uiStore.useUIStore).mockImplementation((selector?: any) => {
      const state = {
        settingsOpen: true,
        settingsTab: 'profile' as const,
        closeSettings: vi.fn(),
        setSettingsTab: vi.fn(),
      }
      return selector ? selector(state) : state
    })
    vi.mocked(authStore.useAuthStore).mockImplementation((selector?: any) => {
      const state = {
        user: { id: 'u1', username: 'test', displayName: 'Test User', email: 'test@example.com', avatarUrl: '', role: 'member', status: 'online' },
        theme: 'dark' as const,
        logout: mockLogout,
      }
      return selector ? selector(state) : state
    })
    vi.mocked(serverStore.useServerStore).mockReturnValue({ info: null } as any)
    vi.mocked(apiCore.listAuthSessions).mockResolvedValue({
      code: 'OK',
      data: { sessions },
    } as any)
    vi.mocked(apiCore.revokeAuthSession).mockResolvedValue({
      code: 'OK',
      data: { message: 'session revoked' },
    } as any)
  })

  it('渲染登录设备列表与设备名', async () => {
    render(<SettingsModal />)
    await waitFor(() => {
      expect(screen.getByText('MY-PC')).toBeInTheDocument()
      expect(screen.getByText('OTHER-LAPTOP')).toBeInTheDocument()
    })
    expect(screen.getByText('本机')).toBeInTheDocument()
  })

  it('当前设备无下线按钮，其他设备有', async () => {
    render(<SettingsModal />)
    await waitFor(() => expect(screen.getByText('OTHER-LAPTOP')).toBeInTheDocument())
    // 其他设备行有下线按钮（aria-label 为「下线设备 <名称>」）
    expect(screen.getByRole('button', { name: /下线设备 OTHER-LAPTOP/ })).toBeInTheDocument()
    // 全列表只有这一个下线入口（当前设备行不渲染按钮）
    expect(screen.queryByRole('button', { name: /下线设备 MY-PC/ })).not.toBeInTheDocument()
  })

  it('点击下线调用 revokeAuthSession 并移除该设备行', async () => {
    render(<SettingsModal />)
    await waitFor(() => expect(screen.getByText('OTHER-LAPTOP')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /下线设备 OTHER-LAPTOP/ }))
    await waitFor(() => {
      expect(apiCore.revokeAuthSession).toHaveBeenCalledWith('sess-other')
    })
    await waitFor(() => {
      expect(screen.queryByText('OTHER-LAPTOP')).not.toBeInTheDocument()
    })
    // 本机行仍在
    expect(screen.getByText('MY-PC')).toBeInTheDocument()
  })

  it('下线失败时重拉列表（行保留）', async () => {
    vi.mocked(apiCore.revokeAuthSession).mockRejectedValue(new Error('404'))
    render(<SettingsModal />)
    await waitFor(() => expect(screen.getByText('OTHER-LAPTOP')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /下线设备 OTHER-LAPTOP/ }))
    await waitFor(() => {
      // 失败后重新 listAuthSessions（初次 1 次 + 失败兜底 1 次）
      expect(apiCore.listAuthSessions).toHaveBeenCalledTimes(2)
    })
    expect(screen.getByText('OTHER-LAPTOP')).toBeInTheDocument()
  })

  it('最多显示最近 3 台设备，同设备重复会话只留一条', async () => {
    const iso = (offset: number) => new Date(now - offset).toISOString()
    const mk = (id: string, name: string, offset: number, current = false) => ({
      id, deviceType: 'windows-desktop', deviceName: name, ip: '1.2.3.4',
      lastActiveAt: iso(offset), createdAt: iso(offset), expiresAt: iso(-86400_000), isCurrent: current,
    })
    vi.mocked(apiCore.listAuthSessions).mockResolvedValue({
      code: 'OK',
      data: {
        sessions: [
          mk('s1', 'MY-PC', 1_000, true),
          mk('s2', 'MY-PC', 120_000), // 同设备旧会话（device-id 轮换遗留）
          mk('s3', 'PC-2', 200_000),
          mk('s4', 'PC-3', 300_000),
          mk('s5', 'PC-4', 400_000),
        ],
      },
    } as any)
    render(<SettingsModal />)
    await waitFor(() => expect(screen.getByText('PC-2')).toBeInTheDocument())
    expect(screen.getAllByText('MY-PC')).toHaveLength(1)
    expect(screen.getByText('PC-3')).toBeInTheDocument()
    expect(screen.queryByText('PC-4')).not.toBeInTheDocument()
  })
})
