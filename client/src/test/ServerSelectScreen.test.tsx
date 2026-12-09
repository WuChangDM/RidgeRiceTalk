import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import ServerSelectScreen from '../renderer/components/ServerSelectScreen'
import { getServerInfo, setApiBase } from '@shared/api-core'

const mockResolveServerAddress = vi.fn()

vi.mock('@shared/api-core', () => ({
  setApiBase: vi.fn(),
  getServerInfo: vi.fn(),
}))

describe('ServerSelectScreen', () => {
  const mockGetServerInfo = vi.mocked(getServerInfo)
  const mockSetApiBase = vi.mocked(setApiBase)

  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(window, 'electronAPI', {
      writable: true,
      value: {
        loadServers: vi.fn(() => Promise.resolve([])),
        saveServers: vi.fn(() => Promise.resolve()),
        resolveServerAddress: mockResolveServerAddress,
      },
    })
  })

  it('resolves SRV and adds initialized server', async () => {
    mockResolveServerAddress.mockResolvedValue({ url: 'https://example.com:8443', source: 'srv' })
    mockGetServerInfo.mockResolvedValue({
      code: 'OK',
      data: { initialized: true, name: 'SRV Server', clientAccessEnabled: true },
    } as any)

    const onSelect = vi.fn()
    render(<ServerSelectScreen onSelect={onSelect} />)

    await waitFor(() => expect(screen.queryByText('正在加载...')).not.toBeInTheDocument())
    fireEvent.click(screen.getByText('添加服务器'))
    fireEvent.change(screen.getByPlaceholderText('例如: 192.168.1.5:8080 或 example.com'), { target: { value: 'example.com' } })
    fireEvent.click(screen.getByText('连接'))

    await waitFor(() => {
      expect(mockResolveServerAddress).toHaveBeenCalledWith('example.com')
      expect(mockSetApiBase).toHaveBeenCalledWith('https://example.com:8443')
      expect(mockGetServerInfo).toHaveBeenCalled()
      expect(onSelect).toHaveBeenCalled()
    })
  })

  it('shows uninitialized warning when server is not initialized', async () => {
    mockResolveServerAddress.mockResolvedValue({ url: 'https://example.com:443', source: 'fallback-443' })
    mockGetServerInfo.mockResolvedValue({
      code: 'OK',
      data: { initialized: false, name: 'New Server', adminUrl: 'http://localhost:8081/admin' },
    } as any)

    render(<ServerSelectScreen onSelect={vi.fn()} />)

    await waitFor(() => expect(screen.queryByText('正在加载...')).not.toBeInTheDocument())
    fireEvent.click(screen.getByText('添加服务器'))
    fireEvent.change(screen.getByPlaceholderText('例如: 192.168.1.5:8080 或 example.com'), { target: { value: 'example.com' } })
    fireEvent.click(screen.getByText('连接'))

    await waitFor(() => {
      expect(screen.getByText(/该服务器尚未完成初始化配置/)).toBeInTheDocument()
    })
  })

  it('rejects when client access is disabled', async () => {
    mockResolveServerAddress.mockResolvedValue({ url: 'https://example.com:443', source: 'fallback-443' })
    mockGetServerInfo.mockResolvedValue({
      code: 'OK',
      data: { initialized: true, name: 'Locked Server', clientAccessEnabled: false },
    } as any)

    render(<ServerSelectScreen onSelect={vi.fn()} />)

    await waitFor(() => expect(screen.queryByText('正在加载...')).not.toBeInTheDocument())
    fireEvent.click(screen.getByText('添加服务器'))
    fireEvent.change(screen.getByPlaceholderText('例如: 192.168.1.5:8080 或 example.com'), { target: { value: 'example.com' } })
    fireEvent.click(screen.getByText('连接'))

    await waitFor(() => {
      expect(screen.getByText(/该服务器当前禁止客户端接入/)).toBeInTheDocument()
    })
  })
})
