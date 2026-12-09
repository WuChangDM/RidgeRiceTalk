import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import VirtualNetPanel from '@components/VirtualNetPanel'

// Mock api-core（DES §6.1：连接先拿凭证，断开先停子进程）
vi.mock('@shared/api-core', () => ({
  getVirtualNetStatus: vi.fn(),
  getVirtualNetNodes: vi.fn(),
  connectVirtualNet: vi.fn(),
  disconnectVirtualNet: vi.fn(),
}))
import { getVirtualNetStatus, getVirtualNetNodes, connectVirtualNet, disconnectVirtualNet } from '@shared/api-core'

// Mock uiStore（避免 zustand 全局依赖）
vi.mock('@stores/ui/uiStore', () => ({
  useUIStore: (sel: any) => sel({ addToast: vi.fn() }),
}))

const baseNodes = [
  { id: 'n1', name: '五常大米', hostname: 'rrt-u1', ip: '10.144.144.2', status: 'online', isSelf: true, os: 'Windows 11' },
  { id: 'n2', name: '阿明', hostname: 'rrt-u2', ip: '10.144.144.3', status: 'online', os: 'Windows 10' },
]

function mockElectron(over: Partial<Record<string, any>> = {}) {
  const et = {
    isEasyTierAvailable: vi.fn().mockResolvedValue(true),
    getEasyTierStatus: vi.fn().mockResolvedValue({ running: false }),
    connectEasyTier: vi.fn().mockResolvedValue({ success: true }),
    disconnectEasyTier: vi.fn().mockResolvedValue({ success: true }),
    getEasyTierDiagnostics: vi.fn().mockResolvedValue('diag-text'),
    ...over,
  }
  ;(window as any).electronAPI = et
  return et
}

describe('VirtualNetPanel (Electron 全功能版, DES §3)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(getVirtualNetStatus as any).mockResolvedValue({
      code: 'OK', data: { enabled: true, easytierAvailable: true, networkName: 'my-net', serverAddr: 'udp://1.2.3.4:5007' },
    })
    ;(getVirtualNetNodes as any).mockResolvedValue({ code: 'OK', data: baseNodes })
  })

  it('未连接态：状态头 + 进入连接按钮 + UAC 常驻提示 + 空态', async () => {
    mockElectron()
    render(<VirtualNetPanel />)
    await waitFor(() => expect(screen.getByText('进入连接')).toBeInTheDocument())
    expect(screen.getByText('未连接')).toBeInTheDocument()
    expect(screen.getByText(/首次连接需要管理员授权/)).toBeInTheDocument()
    expect(screen.getByText('还没有连接虚拟局域网')).toBeInTheDocument()
  })

  it('连接流程：先 connectVirtualNet 拿凭证，再 connectEasyTier 起子进程（顺序不可反）', async () => {
    const et = mockElectron()
    const order: string[] = []
    // FIX-2026-0830-01：挂载即按真实状态恢复——连接前 running=false（显示"进入连接"），
    // connectEasyTier 成功后切换为 true（轮询/handleConnect 均落入已连接态）
    let running = false
    ;(connectVirtualNet as any).mockImplementation(async () => {
      order.push('api')
      return { code: 'OK', data: { networkName: 'my-net', networkSecret: 'sec', serverAddr: 'udp://1.2.3.4:5007', nodeName: 'rrt-me', mtu: 1380 } }
    })
    et.connectEasyTier.mockImplementation(async () => { order.push('ipc'); running = true; return { success: true } })
    et.getEasyTierStatus.mockImplementation(async () => running
      ? { running: true, pid: 123, virtualIp: '10.144.144.2' }
      : { running: false })

    render(<VirtualNetPanel />)
    await waitFor(() => expect(screen.getByText('进入连接')).toBeInTheDocument())
    fireEvent.click(screen.getByText('进入连接'))

    await waitFor(() => expect(screen.getByText('已连接')).toBeInTheDocument())
    expect(order).toEqual(['api', 'ipc'])
    // 凭证完整传给子进程
    expect(et.connectEasyTier).toHaveBeenCalledWith(expect.objectContaining({ networkName: 'my-net', networkSecret: 'sec', nodeName: 'rrt-me' }))
    // 本机虚拟 IP 显示（状态卡/节点行/诊断区多处出现，用 getAllByText）
    await waitFor(() => expect(screen.getAllByText('10.144.144.2').length).toBeGreaterThan(0))
  })

  it('挂载恢复（FIX-2026-0830-01）：easytier 已运行时挂载直接显示已连接，无需点击', async () => {
    mockElectron({
      getEasyTierStatus: vi.fn().mockResolvedValue({ running: true, pid: 123, virtualIp: '10.144.144.2' }),
    })
    render(<VirtualNetPanel />)
    // 不点任何按钮：挂载状态查询/轮询恢复已连接态 + 虚拟 IP
    await waitFor(() => expect(screen.getByText('已连接')).toBeInTheDocument())
    expect(screen.getAllByText('10.144.144.2').length).toBeGreaterThan(0)
    // 不出现"进入连接"按钮
    expect(screen.queryByText('进入连接')).not.toBeInTheDocument()
    expect(connectVirtualNet).not.toHaveBeenCalled()
  })

  it('收养重连（FIX-2026-0830-01）：connectEasyTier 返回 alreadyRunning 时正常落入已连接态', async () => {
    const et = mockElectron()
    let running = false
    ;(connectVirtualNet as any).mockResolvedValue({ code: 'OK', data: { networkName: 'my-net', networkSecret: 'sec', serverAddr: 'udp://1.2.3.4:5007', nodeName: 'rrt-me' } })
    et.connectEasyTier.mockImplementation(async () => { running = true; return { success: true, alreadyRunning: true } })
    et.getEasyTierStatus.mockImplementation(async () => running
      ? { running: true, pid: 123, virtualIp: '10.144.144.2' }
      : { running: false })

    render(<VirtualNetPanel />)
    await waitFor(() => expect(screen.getByText('进入连接')).toBeInTheDocument())
    fireEvent.click(screen.getByText('进入连接'))
    await waitFor(() => expect(screen.getByText('已连接')).toBeInTheDocument())
    expect(screen.queryByText('进入连接')).not.toBeInTheDocument()
  })

  it('连接后节点行 join 链路质量：cost==1→直连，latMs 渲染；缺失即不渲染', async () => {
    const et = mockElectron()
    let running = false
    ;(connectVirtualNet as any).mockResolvedValue({ code: 'OK', data: { networkName: 'my-net', networkSecret: 's', serverAddr: 'a', nodeName: 'rrt-me' } })
    et.connectEasyTier.mockImplementation(async () => { running = true; return { success: true } })
    et.getEasyTierStatus.mockImplementation(async () => running
      ? {
          running: true, virtualIp: '10.144.144.2',
          peers: [
            { hostname: 'rrt-u1', ip: '10.144.144.2', latMs: 12, cost: 1 },       // 直连
            { hostname: 'rrt-u2', ip: '10.144.144.3', latMs: 45, cost: 2 },            // 中转
          ],
        }
      : { running: false })
    render(<VirtualNetPanel />)
    await waitFor(() => expect(screen.getByText('进入连接')).toBeInTheDocument())
    fireEvent.click(screen.getByText('进入连接'))
    await waitFor(() => expect(screen.getByText('已连接')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText('阿明')).toBeInTheDocument())
    // 直连/中转标签
    expect(screen.getAllByText('直连').length).toBeGreaterThan(0)
    expect(screen.getByText('中转')).toBeInTheDocument()
    // 延迟
    expect(screen.getByText('45ms')).toBeInTheDocument()
  })

  it('UAC 拒绝：主进程 error 文本映射为用户可读文案', async () => {
    const et = mockElectron()
    ;(connectVirtualNet as any).mockResolvedValue({ code: 'OK', data: { networkName: 'n', networkSecret: 's', serverAddr: 'a', nodeName: 'rrt-me' } })
    et.connectEasyTier.mockResolvedValue({ success: false, error: 'UAC 提权失败（用户可能拒绝了管理员权限）' })
    render(<VirtualNetPanel />)
    await waitFor(() => expect(screen.getByText('进入连接')).toBeInTheDocument())
    fireEvent.click(screen.getByText('进入连接'))
    await waitFor(() => expect(screen.getByText(/需要管理员授权才能创建虚拟网卡/)).toBeInTheDocument())
    expect(screen.getByText('连接失败')).toBeInTheDocument()
    expect(screen.getByText('重试')).toBeInTheDocument()
  })

  it('连接遇到 VIRTUALNET_ALREADY_CONNECTED（api-core throw Error.code）时先 disconnect 再重连（幂等重连）', async () => {
    const et = mockElectron()
    const apiOrder: string[] = []
    let connectCount = 0
    ;(connectVirtualNet as any).mockImplementation(async () => {
      connectCount++
      if (connectCount === 1) {
        apiOrder.push('api1')
        // 模拟 api-core 对非 2xx 的 throw（带 code 属性）
        const err = new Error('已连接到虚拟网络') as any
        err.code = 'VIRTUALNET_ALREADY_CONNECTED'
        throw err
      }
      apiOrder.push('api2')
      return { code: 'OK', data: { networkName: 'my-net', networkSecret: 'sec', serverAddr: 'udp://1.2.3.4:5007', nodeName: 'rrt-me' } }
    })
    ;(disconnectVirtualNet as any).mockImplementation(async () => { apiOrder.push('disconnect'); return { code: 'OK' } })
    et.connectEasyTier.mockResolvedValue({ success: true })

    render(<VirtualNetPanel />)
    await waitFor(() => expect(screen.getByText('进入连接')).toBeInTheDocument())
    fireEvent.click(screen.getByText('进入连接'))
    await waitFor(() => expect(screen.getByText('已连接')).toBeInTheDocument())
    // 顺序：第一次 connect 抛 ALREADY → disconnect 清理 → 第二次 connect → ipc
    expect(apiOrder).toEqual(['api1', 'disconnect', 'api2'])
    expect(et.connectEasyTier).toHaveBeenCalled()
  })

  it('断开流程：先 disconnectEasyTier 停子进程，再 disconnectVirtualNet 清会话', async () => {
    const et = mockElectron()
    ;(connectVirtualNet as any).mockResolvedValue({ code: 'OK', data: { networkName: 'n', networkSecret: 's', serverAddr: 'a', nodeName: 'rrt-me' } })
    let running = false
    et.getEasyTierStatus.mockImplementation(async () => running ? { running: true, virtualIp: '10.144.144.2' } : { running: false })
    et.connectEasyTier.mockImplementation(async () => { running = true; return { success: true } })
    const order: string[] = []
    et.disconnectEasyTier.mockImplementation(async () => { order.push('ipc'); running = false; return { success: true } })
    ;(disconnectVirtualNet as any).mockImplementation(async () => { order.push('api'); return { code: 'OK' } })

    render(<VirtualNetPanel />)
    await waitFor(() => expect(screen.getByText('进入连接')).toBeInTheDocument())
    fireEvent.click(screen.getByText('进入连接'))
    await waitFor(() => expect(screen.getByText('已连接')).toBeInTheDocument())
    fireEvent.click(screen.getByText('断开'))
    await waitFor(() => expect(screen.getByText('未连接')).toBeInTheDocument())
    expect(order).toEqual(['ipc', 'api'])
  })

  // task-133 附带：服务端 95ff2af 幂等契约——无历史 session 时清会话返回
  // 400 VIRTUALNET_NOT_CONNECTED，用户视角就是「本来就断开了」，不应弹错误。
  it('断开时服务端返回 VIRTUALNET_NOT_CONNECTED：视为已断开，静默无错误提示', async () => {
    const et = mockElectron()
    ;(connectVirtualNet as any).mockResolvedValue({ code: 'OK', data: { networkName: 'n', networkSecret: 's', serverAddr: 'a', nodeName: 'rrt-me' } })
    let running = false
    et.getEasyTierStatus.mockImplementation(async () => running ? { running: true, virtualIp: '10.144.144.2' } : { running: false })
    et.connectEasyTier.mockImplementation(async () => { running = true; return { success: true } })
    et.disconnectEasyTier.mockImplementation(async () => { running = false; return { success: true } })
    ;(disconnectVirtualNet as any).mockRejectedValue({
      code: 'VIRTUALNET_NOT_CONNECTED',
      message: '当前空间没有可断开的虚拟网会话',
    })

    render(<VirtualNetPanel />)
    await waitFor(() => expect(screen.getByText('进入连接')).toBeInTheDocument())
    fireEvent.click(screen.getByText('进入连接'))
    await waitFor(() => expect(screen.getByText('已连接')).toBeInTheDocument())
    fireEvent.click(screen.getByText('断开'))
    await waitFor(() => expect(screen.getByText('未连接')).toBeInTheDocument())
    expect(screen.queryByText(/断开失败|VIRTUALNET_NOT_CONNECTED/)).toBeNull()
  })

  it('EasyTier 组件缺失：banner + 主按钮禁用', async () => {
    mockElectron({ isEasyTierAvailable: vi.fn().mockResolvedValue(false) })
    render(<VirtualNetPanel />)
    await waitFor(() => expect(screen.getAllByText(/EasyTier 组件缺失/).length).toBeGreaterThan(0))
    const btn = screen.getByText('进入连接').closest('button')!
    expect(btn).toBeDisabled()
  })

  it('task-134：组件缺失 banner 的「复制诊断信息」只触发一次主进程诊断 IPC', async () => {
    const writeText = vi.fn()
    // jsdom 的 navigator.clipboard 是 getter-only，直接赋值会抛错；用 defineProperty 覆盖
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const et = mockElectron({ isEasyTierAvailable: vi.fn().mockResolvedValue(false) })
    render(<VirtualNetPanel />)
    await waitFor(() => expect(screen.getByTestId('virtualnet-copy-diagnostics')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('virtualnet-copy-diagnostics'))
    await waitFor(() => expect(et.getEasyTierDiagnostics).toHaveBeenCalledTimes(1))
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(String(writeText.mock.calls[0][0])).toContain('RidgeRiceTalk VirtualNet Diagnostics')
    expect(String(writeText.mock.calls[0][0])).toContain('App version:')
  })

  it('连接后出现诊断信息折叠区，展开显示本地链路字段', async () => {
    const et = mockElectron()
    let running = false
    ;(connectVirtualNet as any).mockResolvedValue({ code: 'OK', data: { networkName: 'my-net', networkSecret: 's', serverAddr: 'udp://1.2.3.4:5007', nodeName: 'rrt-me' } })
    et.connectEasyTier.mockImplementation(async () => { running = true; return { success: true } })
    et.getEasyTierStatus.mockImplementation(async () => running
      ? {
          running: true, pid: 999, virtualIp: '10.144.144.2',
          link: { natType: 'FullCone', txBps: 65024, rxBps: 51097, peerCount: 3 },
        }
      : { running: false })
    render(<VirtualNetPanel />)
    await waitFor(() => expect(screen.getByText('进入连接')).toBeInTheDocument())
    fireEvent.click(screen.getByText('进入连接'))
    await waitFor(() => expect(screen.getByText('已连接')).toBeInTheDocument())
    expect(screen.getByText('诊断信息')).toBeInTheDocument()
    fireEvent.click(screen.getByText('诊断信息'))
    await waitFor(() => expect(screen.getByText('NAT 类型')).toBeInTheDocument())
    expect(screen.getByText('FullCone')).toBeInTheDocument()
    expect(screen.getByText('999')).toBeInTheDocument()
    expect(screen.getByText('复制诊断信息')).toBeInTheDocument()
  })
})
