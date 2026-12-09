import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import Sidebar from '@pages/MainLayout/Sidebar/Sidebar'
import * as channelStore from '@stores/channel/channelStore'
import * as voiceStore from '@stores/voice/voiceStore'
import * as authStore from '@stores/auth/authStore'
import * as uiStore from '@stores/ui/uiStore'
import * as serverStore from '@stores/server/serverStore'

vi.mock('@stores/channel/channelStore')
vi.mock('@stores/voice/voiceStore')
vi.mock('@stores/auth/authStore')
vi.mock('@stores/ui/uiStore')
vi.mock('@stores/server/serverStore')

// 组件当前实现（对齐 web/voice 的 sidebar）：
//  - 频道项为 role="listitem"，激活态以 className="active" 表示（不再用 role="tab"/aria-selected）
//  - activeArea='voice' 时渲染「文字频道 / 语音频道」两组频道；
//    activeArea!=='voice' 时渲染静态「功能模块」列表（功能项不再是频道，点击走 setFeaturePanelTab）
//  - 分组标题为 `.channel-section-title` 内的文本节点；其右侧 Plus 图标负责创建频道
const textChannel = { id: '1', name: '大厅', type: 'text', position: 0, isPrivate: false }
const voiceChannel = { id: '2', name: '语音厅', type: 'voice', position: 1, isPrivate: false }

describe('Sidebar', () => {
  const mockSetActiveChannel = vi.fn()
  const mockSetActiveArea = vi.fn()
  const mockSetFeaturePanelTab = vi.fn()
  const mockOpenCreateChannel = vi.fn()
  const mockJoinVoice = vi.fn()
  const mockAddToast = vi.fn()
  const mockSetUserVolume = vi.fn()
  const mockResetUserVolume = vi.fn()

  const channelState = (activeArea: 'voice' | 'feature') => ({
    channels: [textChannel, voiceChannel],
    activeChannelId: '1',
    activeArea,
    setActiveChannel: mockSetActiveChannel,
    setActiveArea: mockSetActiveArea,
    featurePanelTab: null as string | null,
    setFeaturePanelTab: mockSetFeaturePanelTab,
  })

  // A3 按人音量：store mock 补充字段（userVolumes / setUserVolume / resetUserVolume）
  // 见下方「Sidebar / 按人音量滑条（A3）」describe 的专项用例。

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(channelStore.useChannelStore).mockImplementation((selector?: any) => {
      const state = channelState('voice')
      return selector ? selector(state) : state
    })
    vi.mocked(voiceStore.useVoiceStore).mockReturnValue({
      isInVoiceRoom: false,
      voiceChannelId: null,
      participants: {},
      status: 'idle',
      muted: false,
      speakerMuted: false,
      joinVoice: mockJoinVoice,
      fetchParticipants: vi.fn().mockResolvedValue(undefined),
      userVolumes: {},
      setUserVolume: mockSetUserVolume,
      resetUserVolume: mockResetUserVolume,
    } as any)
    vi.mocked(authStore.useAuthStore).mockReturnValue({
      user: { id: 'u1', username: 'test', displayName: 'Test User', role: 'member', status: 'online', email: '' },
    } as any)
    vi.mocked(uiStore.useUIStore).mockReturnValue({
      openCreateChannel: mockOpenCreateChannel,
      addToast: mockAddToast,
    } as any)
    vi.mocked(serverStore.useServerStore).mockReturnValue({
      info: { initialized: true, webVoiceEnabled: true },
    } as any)
  })

  it('renders channel groups', () => {
    render(<Sidebar />)
    expect(screen.getByText('文字频道')).toBeInTheDocument()
    expect(screen.getByText('语音频道')).toBeInTheDocument()
  })

  it('renders channel names', () => {
    render(<Sidebar />)
    expect(screen.getByRole('listitem', { name: /大厅/ })).toBeInTheDocument()
    expect(screen.getByRole('listitem', { name: /语音厅/ })).toBeInTheDocument()
  })

  it('marks active channel as selected', () => {
    render(<Sidebar />)
    // 激活态由 className="active" 承载（而非已废弃的 aria-selected）
    expect(screen.getByRole('listitem', { name: /大厅/ })).toHaveClass('active')
  })

  it('calls setActiveChannel when clicking a channel', () => {
    render(<Sidebar />)
    fireEvent.click(screen.getByRole('listitem', { name: /语音厅/ }))
    expect(mockSetActiveChannel).toHaveBeenCalledWith('2')
    expect(mockSetActiveArea).toHaveBeenCalledWith('voice')
  })

  it('has create channel button', () => {
    render(<Sidebar />)
    // 「文字频道」分组标题右侧的 + 图标即创建文字频道入口
    const section = screen.getByText('文字频道').closest('.channel-section-title') as HTMLElement
    const plus = section.querySelector('svg') as SVGElement
    expect(plus).not.toBeNull()
    fireEvent.click(plus)
    expect(mockOpenCreateChannel).toHaveBeenCalledWith('text')
  })

  it('calls setFeaturePanelTab when clicking a feature module', () => {
    // 功能项已改为静态模块列表（activeArea!=='voice' 时渲染），
    // 点击通过 setFeaturePanelTab 选中面板并切到功能区，不再是频道选择。
    vi.mocked(channelStore.useChannelStore).mockImplementation((selector?: any) => {
      const state = channelState('feature')
      return selector ? selector(state) : state
    })
    render(<Sidebar />)
    fireEvent.click(screen.getByRole('button', { name: '白板' }))
    expect(mockSetFeaturePanelTab).toHaveBeenCalledWith('whiteboard')
    expect(mockSetActiveArea).toHaveBeenCalledWith('feature')
  })

  // —— A3 按人独立音量（DES-20261001-01 §四）：Sidebar 参与者行入口（compact 滑条） ——
  // 复用本 describe 的 beforeEach mock 环境（channelStore/auth/ui/server 必须就位，
  // 否则 useChannelStore() 返回 undefined 会让整树渲染失败）。
  const bob = {
    userId: 'u9', username: 'bob', displayName: 'Bob', speaking: false,
    muted: false, deafened: false, isScreenSharing: false,
  }

  const setupVoice = (overrides: Record<string, unknown> = {}) => {
    vi.mocked(voiceStore.useVoiceStore).mockReturnValue({
      isInVoiceRoom: false,
      voiceChannelId: null,
      participants: { '2': [bob] },
      status: 'idle',
      muted: false,
      speakerMuted: false,
      joinVoice: mockJoinVoice,
      fetchParticipants: vi.fn().mockResolvedValue(undefined),
      userVolumes: { u9: 30 } as Record<string, number>,
      setUserVolume: mockSetUserVolume,
      resetUserVolume: mockResetUserVolume,
      ...overrides,
    } as any)
  }

  function renderWithBob() {
    render(<Sidebar />)
    return document.querySelector('.voice-participant') as HTMLElement
  }

  it('A3: 未 hover 时不显示滑条，hover 参与者行后滑条出现', () => {
    setupVoice()
    const row = renderWithBob()
    expect(screen.queryByRole('slider')).toBeNull()

    fireEvent.mouseEnter(row)
    expect(screen.getByRole('slider')).toBeInTheDocument()
  })

  it('A3: 键盘调节滑条调用 setUserVolume（Radix Thumb 方向键步进）', () => {
    setupVoice()
    const row = renderWithBob()
    fireEvent.mouseEnter(row)
    const thumb = screen.getByRole('slider')
    fireEvent.keyDown(thumb, { key: 'ArrowRight' })
    expect(mockSetUserVolume).toHaveBeenCalledWith('u9', 31)
  })

  it('A3: 音量 ≠100% 时重置按钮出现，点击调用 resetUserVolume', () => {
    setupVoice()
    const row = renderWithBob()
    fireEvent.mouseEnter(row)
    const reset = screen.getByRole('button', { name: /重置/ })
    fireEvent.click(reset)
    expect(mockResetUserVolume).toHaveBeenCalledWith('u9')
  })

  it('A3: 音量为 100%（未修改）时不显示重置按钮', () => {
    setupVoice({ userVolumes: {} })
    const row = renderWithBob()
    fireEvent.mouseEnter(row)
    expect(screen.getByRole('slider')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /重置/ })).toBeNull()
  })

  it('A3: 全局静音时滑条置灰（disabled），百分比文案显示「静音」', () => {
    setupVoice({ speakerMuted: true })
    const row = renderWithBob()
    fireEvent.mouseEnter(row)
    const thumb = screen.getByRole('slider')
    expect(thumb).toHaveAttribute('data-disabled')
    expect(screen.getByText('静音')).toBeInTheDocument()
    // 置灰时不渲染重置按钮（compact 模式下 modified 且 muted 时隐藏重置）
    expect(screen.queryByRole('button', { name: /重置/ })).toBeNull()
  })
})
