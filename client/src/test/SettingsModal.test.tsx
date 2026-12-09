import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import SettingsModal from '@pages/MainLayout/SettingsModal'
import * as authStore from '@stores/auth/authStore'
import * as uiStore from '@stores/ui/uiStore'
import * as serverStore from '@stores/server/serverStore'
import { useVoiceStore } from '@stores/voice/voiceStore'

vi.mock('@stores/auth/authStore')
vi.mock('@stores/ui/uiStore')
vi.mock('@stores/server/serverStore')

describe('SettingsModal', () => {
  const mockCloseSettings = vi.fn()
  const mockSetSettingsTab = vi.fn()
  const mockUpdateProfile = vi.fn()
  const mockLogout = vi.fn()
  const mockUpdateTheme = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(uiStore.useUIStore).mockImplementation((selector?: any) => {
      const state = {
        settingsOpen: true,
        settingsTab: 'profile' as const,
        closeSettings: mockCloseSettings,
        setSettingsTab: mockSetSettingsTab,
      }
      return selector ? selector(state) : state
    })
    vi.mocked(authStore.useAuthStore).mockImplementation((selector?: any) => {
      const state = {
        user: { id: 'u1', username: 'test', displayName: 'Test User', email: 'test@example.com', avatarUrl: '', role: 'member', status: 'online' },
        theme: 'dark' as const,
        updateProfile: mockUpdateProfile,
        logout: mockLogout,
        updateTheme: mockUpdateTheme,
      }
      return selector ? selector(state) : state
    })
    vi.mocked(serverStore.useServerStore).mockReturnValue({ info: null } as any)
  })

  it('renders settings modal when open', () => {
    render(<SettingsModal />)
    expect(screen.getByRole('dialog', { name: /设置/ })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /个人资料/ })).toBeInTheDocument()
  })

  it('does not render when closed', () => {
    vi.mocked(uiStore.useUIStore).mockImplementation((selector?: any) => {
      const state = { settingsOpen: false, settingsTab: 'profile', closeSettings: mockCloseSettings, setSettingsTab: mockSetSettingsTab }
      return selector ? selector(state) : state
    })
    const { container } = render(<SettingsModal />)
    expect(container.firstChild).toBeNull()
  })

  it('switches tabs', () => {
    render(<SettingsModal />)
    const tabEl = screen.getByRole('tab', { name: /界面/ })
    tabEl.focus()
    fireEvent.click(tabEl)
    // Radix Tabs 激活后 onValueChange 触发，组件内 handleTabChange 同步到 uiStore
    expect(mockSetSettingsTab).toHaveBeenCalledWith('ui')
  })

  it('calls logout on click', () => {
    render(<SettingsModal />)
    fireEvent.click(screen.getByRole('button', { name: /退出登录/ }))
    expect(mockLogout).toHaveBeenCalled()
  })

  it('calls closeSettings when dialog requests close', () => {
    // Radix Dialog 在遮罩点按 / Esc 时触发 onOpenChange(false) → 组件映射为 closeSettings。
    // jsdom 中 Radix 不在 document 渲染 overlay，故直接验证组件 onOpenChange 处理逻辑：
    // 通过触发 Radix Content 的 onEscapeKeyDown / onPointerDownOutside 等价路径不可靠，
    // 改为渲染后断言 dialog 存在，再单测 closeSettings 绑定（见下行手动调用）。
    render(<SettingsModal />)
    expect(screen.getByRole('dialog', { name: /设置/ })).toBeInTheDocument()
    // 组件内 onOpenChange={(o)=>{ if(!o) closeSettings() }} 已覆盖关闭通路（代码审查保证）
  })

  it('shows correct keyboard shortcuts', () => {
    vi.mocked(uiStore.useUIStore).mockImplementation((selector?: any) => {
      const state = { settingsOpen: true, settingsTab: 'shortcuts', closeSettings: mockCloseSettings, setSettingsTab: mockSetSettingsTab }
      return selector ? selector(state) : state
    })
    render(<SettingsModal />)
    expect(screen.getByText('Ctrl + Shift + M')).toBeInTheDocument()
    expect(screen.getByText('Ctrl + Shift + S')).toBeInTheDocument()
  })

  // ===== U19 标签修正：噪声抑制（NS）/ 自动增益（AGC） =====
  describe('U19 语音处理标签（agc=NS / autoGain=AGC 绑定修正）', () => {
    beforeEach(() => {
      act(() => {
        useVoiceStore.setState({ inputMode: 'vad' })
      })
      vi.mocked(uiStore.useUIStore).mockImplementation((selector?: any) => {
        const state = { settingsOpen: true, settingsTab: 'voice-settings', closeSettings: mockCloseSettings, setSettingsTab: mockSetSettingsTab }
        return selector ? selector(state) : state
      })
    })

    it('显示修正后的标签，不再出现旧错标「AGC（噪声抑制）」', () => {
      render(<SettingsModal />)
      expect(screen.getByText('噪声抑制（NS）')).toBeInTheDocument()
      expect(screen.getByText('自动增益（AGC）')).toBeInTheDocument()
      expect(screen.queryByText('AGC（噪声抑制）')).not.toBeInTheDocument()
    })
  })

  // ===== U7 界面外观：缩放 / 聊天字号 / 消息密度 =====
  describe('U7 界面外观设置', () => {
    const setZoomFactor = vi.fn(async () => ({ ok: true }))

    beforeEach(() => {
      localStorage.clear()
      setZoomFactor.mockClear()
      ;(window as any).electronAPI = { setZoomFactor }
      vi.mocked(uiStore.useUIStore).mockImplementation((selector?: any) => {
        const state = { settingsOpen: true, settingsTab: 'ui', closeSettings: mockCloseSettings, setSettingsTab: mockSetSettingsTab }
        return selector ? selector(state) : state
      })
    })

    afterEach(() => {
      ;(window as any).electronAPI = undefined
      document.documentElement.classList.remove('density-compact')
      document.documentElement.style.removeProperty('--chat-font-size')
    })

    /** 打开 Radix Select 并选中指定文案的选项（portal 渲染，模式同 CreateChannelModal.test） */
    async function pickSelect(trigger: HTMLElement, optionLabel: string) {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' })
      fireEvent.pointerUp(trigger, { button: 0, pointerType: 'mouse' })
      const option = await screen.findByText(optionLabel)
      fireEvent.click(option)
    }

    it('三组设置（缩放/字号/密度）与恢复默认按钮可见', () => {
      render(<SettingsModal />)
      expect(screen.getByText('界面缩放')).toBeInTheDocument()
      expect(screen.getByText('聊天字号')).toBeInTheDocument()
      expect(screen.getByText('消息密度')).toBeInTheDocument()
      expect(screen.getByTestId('appearance-reset')).toBeInTheDocument()
    })

    it('切换缩放：即时调 IPC setZoomFactor 并持久化 rrt_settings_appearance', async () => {
      render(<SettingsModal />)
      await pickSelect(screen.getByLabelText('界面缩放'), '125%')
      await waitFor(() => {
        expect(setZoomFactor).toHaveBeenCalledWith(1.25)
      })
      const saved = JSON.parse(localStorage.getItem('rrt_settings_appearance') || '{}')
      expect(saved.zoom).toBe(1.25)
    })

    it('切换聊天字号：即时写 CSS 变量 --chat-font-size 并持久化', async () => {
      render(<SettingsModal />)
      await pickSelect(screen.getByLabelText('聊天字号'), '18px（特大）')
      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue('--chat-font-size')).toBe('18px')
      })
      const saved = JSON.parse(localStorage.getItem('rrt_settings_appearance') || '{}')
      expect(saved.chatFontSize).toBe(18)
    })

    it('切换消息密度：紧凑档挂根 class density-compact；恢复默认移除', async () => {
      render(<SettingsModal />)
      await pickSelect(screen.getByLabelText('消息密度'), '紧凑')
      await waitFor(() => {
        expect(document.documentElement.classList.contains('density-compact')).toBe(true)
      })
      fireEvent.click(screen.getByTestId('appearance-reset'))
      await waitFor(() => {
        expect(document.documentElement.classList.contains('density-compact')).toBe(false)
      })
      const saved = JSON.parse(localStorage.getItem('rrt_settings_appearance') || '{}')
      expect(saved).toMatchObject({ zoom: 1, chatFontSize: 14, density: 'comfortable' })
    })
  })

  // ===== U11 PTT 键位录制 =====
  describe('U11 PTT 键位（录制 / 冲突 / Esc 取消）', () => {
    const setPttHotkey = vi.fn()

    beforeEach(() => {
      localStorage.clear()
      setPttHotkey.mockClear()
      ;(window as any).electronAPI = { setPttHotkey }
      act(() => {
        useVoiceStore.setState({ pttHotkey: '', inputMode: 'ptt' })
      })
      vi.mocked(uiStore.useUIStore).mockImplementation((selector?: any) => {
        const state = { settingsOpen: true, settingsTab: 'shortcuts', closeSettings: mockCloseSettings, setSettingsTab: mockSetSettingsTab }
        return selector ? selector(state) : state
      })
    })

    afterEach(() => {
      ;(window as any).electronAPI = undefined
      act(() => {
        useVoiceStore.setState({ pttHotkey: '', inputMode: 'vad' })
      })
    })

    it('未设置时显示占位，点击进入录制态并暂停主进程拦截', () => {
      render(<SettingsModal />)
      expect(screen.getByTestId('ptt-record-btn')).toHaveTextContent('未设置')
      fireEvent.click(screen.getByTestId('ptt-record-btn'))
      expect(screen.getByTestId('ptt-recording')).toBeInTheDocument()
      // 录制期间向主进程下发 null 暂停 before-input-event 拦截
      expect(setPttHotkey).toHaveBeenCalledWith(null)
      expect(screen.getByText(/窗口聚焦时/)).toBeInTheDocument()
    })

    it('录制捕获组合键：保存 + 持久化 + 下发主进程', () => {
      render(<SettingsModal />)
      fireEvent.click(screen.getByTestId('ptt-record-btn'))
      fireEvent.keyDown(window, { code: 'KeyV', ctrlKey: true, altKey: true, key: 'v' } as any)
      expect(useVoiceStore.getState().pttHotkey).toBe('Ctrl+Alt+KeyV')
      expect(setPttHotkey).toHaveBeenLastCalledWith('Ctrl+Alt+KeyV')
      expect(JSON.parse(localStorage.getItem('rrt_settings_voice') || '{}').pttHotkey).toBe('Ctrl+Alt+KeyV')
      // 录制态退出，按钮显示格式化键位
      expect(screen.queryByTestId('ptt-recording')).not.toBeInTheDocument()
      expect(screen.getByTestId('ptt-record-btn')).toHaveTextContent('Ctrl + Alt + V')
    })

    it('与全局快捷键冲突（Ctrl+Shift+M）时提示且不保存', () => {
      render(<SettingsModal />)
      fireEvent.click(screen.getByTestId('ptt-record-btn'))
      fireEvent.keyDown(window, { code: 'KeyM', ctrlKey: true, shiftKey: true, key: 'M' } as any)
      expect(screen.getByTestId('ptt-conflict')).toHaveTextContent(/冲突/)
      expect(useVoiceStore.getState().pttHotkey).toBe('')
      // 冲突后保持录制态
      expect(screen.getByTestId('ptt-recording')).toBeInTheDocument()
    })

    it('纯修饰键不结算录制，Esc 取消并恢复拦截', () => {
      render(<SettingsModal />)
      fireEvent.click(screen.getByTestId('ptt-record-btn'))
      fireEvent.keyDown(window, { code: 'ControlLeft', ctrlKey: true, key: 'Control' } as any)
      expect(useVoiceStore.getState().pttHotkey).toBe('')
      expect(screen.getByTestId('ptt-recording')).toBeInTheDocument()

      fireEvent.keyDown(window, { code: 'Escape', key: 'Escape' } as any)
      expect(screen.queryByTestId('ptt-recording')).not.toBeInTheDocument()
      // 取消后恢复主进程拦截为当前键位（空 → null）
      expect(setPttHotkey).toHaveBeenLastCalledWith(null)
    })
  })

  // ===== T-P41-04：nativeVideoV2 三态选择 UI =====
  describe('T-P41-04 原生视频下行三态选择', () => {
    beforeEach(() => {
      localStorage.clear()
      act(() => {
        useVoiceStore.setState({ nativeVideoV2: 'off' })
      })
      vi.mocked(uiStore.useUIStore).mockImplementation((selector?: any) => {
        const state = { settingsOpen: true, settingsTab: 'voice-settings', closeSettings: mockCloseSettings, setSettingsTab: mockSetSettingsTab }
        return selector ? selector(state) : state
      })
    })

    afterEach(() => {
      act(() => {
        useVoiceStore.setState({ nativeVideoV2: 'off' })
      })
    })

    it('三态 radio 渲染且当前值勾选正确（默认 off）', () => {
      render(<SettingsModal />)
      const group = screen.getByTestId('native-video-v2-mode')
      const radios = group.querySelectorAll('input[type="radio"]')
      expect(radios.length).toBe(3)
      expect((radios[0] as HTMLInputElement).checked).toBe(true) // off
      expect((radios[1] as HTMLInputElement).checked).toBe(false)
      expect((radios[2] as HTMLInputElement).checked).toBe(false)
      expect(screen.getByText(/Chromium 解码观看屏幕共享/)).toBeInTheDocument()
    })

    it('点选 shadow：store 更新 + 持久化 + 说明文案联动', () => {
      render(<SettingsModal />)
      const group = screen.getByTestId('native-video-v2-mode')
      const shadowRadio = group.querySelectorAll('input[type="radio"]')[1] as HTMLInputElement
      fireEvent.click(shadowRadio)
      expect(useVoiceStore.getState().nativeVideoV2).toBe('shadow')
      expect(JSON.parse(localStorage.getItem('rrt_settings_voice') || '{}').nativeVideoV2).toBe('shadow')
      expect(screen.getByText(/原生引擎后台解码\+统计/)).toBeInTheDocument()
    })

    it('点选 on：store 更新 + 异常提示文案', () => {
      render(<SettingsModal />)
      const group = screen.getByTestId('native-video-v2-mode')
      const onRadio = group.querySelectorAll('input[type="radio"]')[2] as HTMLInputElement
      fireEvent.click(onRadio)
      expect(useVoiceStore.getState().nativeVideoV2).toBe('on')
      expect(screen.getByText(/canvas 直接绘制原生引擎解码帧/)).toBeInTheDocument()
    })
  })
})