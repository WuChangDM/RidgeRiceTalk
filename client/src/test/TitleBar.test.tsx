import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import TitleBar from '@components/TitleBar'

describe('TitleBar', () => {
  const mockMinimize = vi.fn()
  const mockMaximize = vi.fn()
  const mockClose = vi.fn()
  let stateCallback: ((state: string) => void) | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    stateCallback = null
    window.electronAPI = {
      minimizeWindow: mockMinimize,
      maximizeWindow: mockMaximize,
      closeWindow: mockClose,
      sendNotification: vi.fn(),
      openExternal: vi.fn(),
      setBadgeCount: vi.fn(),
      flashFrame: vi.fn(),
      loadServers: vi.fn(),
      saveServers: vi.fn(),
      resolveServerAddress: vi.fn(),
      loadCreds: vi.fn(),
      saveCreds: vi.fn(),
      clearCreds: vi.fn(),
      getLoginItemSettings: vi.fn(),
      setLoginItem: vi.fn(),
      // S-2 多设备标识
      getDeviceInfo: vi.fn(async () => ({ hostname: 'TEST-PC', platform: 'win32' })),
      getDeviceId: vi.fn(async () => '11111111-2222-4333-8444-555555555555'),
      // task-134 诊断可观测性三通道（2.2.0 删旧线：native audio 通道已移除）
      getEasytierDiagnosticsDetail: vi.fn(async () => ({ binPath: '', exists: true, resourcesPath: '', at: '', appVersion: '' })),
      exportDiagnosticsBundle: vi.fn(async () => ({ ok: true, file: 'C:/tmp/diag.jsonl' })),
      getScreenShareSources: vi.fn(),
      onWindowStateChanged: vi.fn((cb) => {
        stateCallback = cb
        return () => { stateCallback = null }
      }),
      onOpenSettings: vi.fn(() => () => {}),
      onGlobalShortcut: vi.fn(() => () => {}),
      onTrayToggleMic: vi.fn(() => () => {}),
      onTrayToggleSpeaker: vi.fn(() => () => {}),
      isWireGuardAvailable: vi.fn(),
      getWireGuardStatus: vi.fn(),
      connectWireGuard: vi.fn(),
      disconnectWireGuard: vi.fn(),
      getWireGuardDiagnostics: vi.fn(),
      detectWireGuard: vi.fn(),
      isEasyTierAvailable: vi.fn(),
      getEasyTierStatus: vi.fn(),
      connectEasyTier: vi.fn(),
      disconnectEasyTier: vi.fn(),
      getEasyTierDiagnostics: vi.fn(),
      getAppVersion: vi.fn(),
      selectDirectory: vi.fn(),
      readDirectoryFiles: vi.fn(),
      readLocalFile: vi.fn(),
      writeFileToPath: vi.fn(),
      checkForUpdates: vi.fn(),
      quitAndInstall: vi.fn(),
      onUpdateAvailable: vi.fn(() => () => {}),
      onUpdateDownloaded: vi.fn(() => () => {}),
      onUpdateError: vi.fn(() => () => {}),
      onEasyTierUnexpectedExit: vi.fn(() => () => {}),
    }
  })

  it('renders app name and icon', () => {
    render(<TitleBar />)
    expect(screen.getByText('RidgeRiceTalk')).toBeInTheDocument()
  })

  it('calls minimize on minimize button click', () => {
    render(<TitleBar />)
    fireEvent.click(screen.getByTitle('最小化'))
    expect(mockMinimize).toHaveBeenCalledTimes(1)
  })

  it('calls maximize on maximize button click', () => {
    render(<TitleBar />)
    fireEvent.click(screen.getByTitle('最大化'))
    expect(mockMaximize).toHaveBeenCalledTimes(1)
  })

  it('calls close on close button click', () => {
    render(<TitleBar />)
    fireEvent.click(screen.getByTitle('关闭'))
    expect(mockClose).toHaveBeenCalledTimes(1)
  })

  it('updates maximize button title when window is maximized', async () => {
    render(<TitleBar />)
    expect(screen.getByTitle('最大化')).toBeInTheDocument()

    // Simulate maximize event from main process
    await act(async () => {
      stateCallback?.('maximized')
    })
    expect(screen.getByTitle('还原')).toBeInTheDocument()

    // Simulate unmaximize
    await act(async () => {
      stateCallback?.('normal')
    })
    expect(screen.getByTitle('最大化')).toBeInTheDocument()
  })
})