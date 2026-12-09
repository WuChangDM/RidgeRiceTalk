import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

/**
 * NJ-34：虚拟网连接状态机——失败原因透传 / 可重试 / 渲染层看门狗回滚。
 *
 * 边界约定：
 *   - api-core 全 mock（不触网），electronAPI 手工 stub（不依赖 preload）
 *   - 主进程超时/失败文案断言原样透传（mapError 不得二次改写丢失真实原因）
 *   - 看门狗用例用 fake timers 推进 CONNECT_WATCHDOG_MS，验证「连接中」永久
 *     卡死时本地兜底回滚为可重试态
 */

vi.mock('@shared/api-core', () => ({
  getVirtualNetStatus: vi.fn(async () => ({ code: 'OK', data: { enabled: true, easytierAvailable: true } })),
  getVirtualNetNodes: vi.fn(async () => ({ code: 'OK', data: [] })),
  connectVirtualNet: vi.fn(async () => ({
    code: 'OK',
    data: {
      networkName: 'rrt-net',
      networkSecret: 'sec',
      serverAddr: 'udp://1.2.3.4:11010',
      nodeName: 'rrt-u1',
      mtu: 1380,
    },
  })),
  disconnectVirtualNet: vi.fn(async () => ({ code: 'OK' })),
  reportVirtualNetIP: vi.fn(async () => ({ code: 'OK' })),
}))

import VirtualNetPanel, { CONNECT_WATCHDOG_MS } from '@components/VirtualNetPanel'
import { connectVirtualNet } from '@shared/api-core'
import { useUIStore } from '@stores/ui/uiStore'

const connectEasyTierMock = vi.fn()
/** getEasyTierStatus 的有状态返回（连接成功后须 running:true，否则轮询会把已连接态拉回断开） */
let etStatus: Record<string, unknown> = { running: false }

function stubElectronAPI() {
  ;(window as any).electronAPI = {
    isEasyTierAvailable: vi.fn(async () => true),
    getEasyTierStatus: vi.fn(async () => etStatus),
    connectEasyTier: connectEasyTierMock,
    disconnectEasyTier: vi.fn(async () => ({ success: true })),
    getEasyTierDiagnostics: vi.fn(async () => ''),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  connectEasyTierMock.mockReset()
  etStatus = { running: false }
  useUIStore.setState({ toasts: [] })
  stubElectronAPI()
})

afterEach(() => {
  vi.useRealTimers()
  delete (window as any).electronAPI
})

describe('VirtualNetPanel · 失败原因透传（NJ-34）', () => {
  it('主进程启动失败原因（含日志细节）原样显示，状态回滚为可重试', async () => {
    connectEasyTierMock.mockResolvedValue({
      success: false,
      error: 'EasyTier 启动失败：[ERROR] tun: Failed to create adapter',
    })
    render(<VirtualNetPanel />)
    fireEvent.click(await screen.findByRole('button', { name: /进入连接/ }))
    // 真实原因原样展示（不得被改写成笼统的「虚拟网卡启动失败」）
    expect(await screen.findByText(/EasyTier 启动失败：\[ERROR\] tun: Failed to create adapter/)).toBeInTheDocument()
    expect(screen.getByText('连接失败')).toBeInTheDocument()
    // 可重试态：重试按钮恢复可点
    expect(screen.getByRole('button', { name: /重试/ })).toBeEnabled()
  })

  it('主进程超时原因（UAC 未确认）原样透传，不停留「连接中」', async () => {
    connectEasyTierMock.mockResolvedValue({
      success: false,
      error: '连接超时（60 秒）：UAC 授权确认框可能未被确认，请重试并在 Windows 弹出的确认框中选择"是"',
    })
    render(<VirtualNetPanel />)
    fireEvent.click(await screen.findByRole('button', { name: /进入连接/ }))
    expect(await screen.findByText(/连接超时（60 秒）/)).toBeInTheDocument()
    expect(screen.getByText(/UAC 授权确认框可能未被确认/)).toBeInTheDocument()
    // 「连接中…」态已退出（按钮不再处于连接中禁用态，出现可点的重试）
    expect(screen.queryByRole('button', { name: /连接中/ })).toBeNull()
    expect(screen.getByRole('button', { name: /重试/ })).toBeEnabled()
  })
})

describe('VirtualNetPanel · 可重试（NJ-34）', () => {
  it('失败态点「重试」触发第二轮连接，成功后恢复已连接并直显虚拟 IP', async () => {
    connectEasyTierMock
      .mockResolvedValueOnce({
        success: false,
        error: '连接超时（60 秒）：进程已启动但未完成入网。日志线索：x',
      })
      .mockImplementationOnce(async () => {
        // 第二轮成功：主进程验证通过后，状态查询应报告运行中 + 虚拟 IP
        etStatus = { running: true, pid: 42, virtualIp: '10.126.126.2' }
        return { success: true, virtualIp: '10.126.126.2' }
      })

    render(<VirtualNetPanel />)
    fireEvent.click(await screen.findByRole('button', { name: /进入连接/ }))
    const retry = await screen.findByRole('button', { name: /重试/ })
    fireEvent.click(retry)

    await waitFor(() => expect(screen.getByText('已连接')).toBeInTheDocument())
    // 第二轮连接：IPC 与服务端凭证各被调用两次
    expect(connectEasyTierMock).toHaveBeenCalledTimes(2)
    expect(connectVirtualNet).toHaveBeenCalledTimes(2)
    // 主进程返回的虚拟 IP 直显，不再等 2s 轮询
    expect(screen.getByText('10.126.126.2')).toBeInTheDocument()
  })
})

describe('VirtualNetPanel · 渲染层看门狗回滚（NJ-34）', () => {
  it('IPC 长期无响应 → 看门狗到期回滚为可重试态并提示超时', async () => {
    vi.useFakeTimers()
    // 模拟 IPC 挂死：connectEasyTier 永不落定（主进程侧兜底全部失效的极端场景）
    connectEasyTierMock.mockReturnValue(new Promise(() => {}))

    render(<VirtualNetPanel />)
    await act(async () => {}) // 冲刷挂载期 effect 的微任务
    fireEvent.click(screen.getByRole('button', { name: /进入连接/ }))
    // 「连接中…」态：状态头文字与按钮内文字重复，用禁用的按钮断言卡死状态
    expect(screen.getByRole('button', { name: /连接中/ })).toBeDisabled()

    // 推过看门狗阈值（含 8s UAC 提示与 2s 状态轮询的中间定时器）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONNECT_WATCHDOG_MS + 1_000)
    })

    expect(screen.getByText(/连接超时（90 秒无响应）/)).toBeInTheDocument()
    expect(screen.getByText('连接失败')).toBeInTheDocument()
    const retry = screen.getByRole('button', { name: /重试/ })
    expect(retry).toBeEnabled()
  })
})
