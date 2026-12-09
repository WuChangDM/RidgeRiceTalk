import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import Sidebar from '@pages/MainLayout/Sidebar/Sidebar'
import CreateChannelModal from '@pages/MainLayout/Sidebar/CreateChannelModal'
import { useUIStore } from '@stores/ui/uiStore'
import { useChannelStore } from '@stores/channel/channelStore'
import * as voiceStore from '@stores/voice/voiceStore'
import * as apiCore from '@shared/api-core'

/**
 * A1-S2 创建频道弹窗（N20 修复）测试。
 *
 * N20 背景：Sidebar「+」按钮调用 openCreateChannel(type) 后，渲染层此前没有任何
 * 组件消费 uiStore.createChannelOpen —— flag 置位后无任何弹窗出现，创建频道入口
 * 完全失效。「N20 回放」用例以「Sidebar + CreateChannelModal 同树渲染」复现修复
 * 前后的分界：修复前该用例必然失败（弹窗永不出现），修复后必须通过。
 */
vi.mock('@shared/api-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/api-core')>()
  return {
    ...actual,
    getChannels: vi.fn(() => Promise.resolve({ code: 'OK', data: [] })),
    createChannel: vi.fn(),
    updateChannel: vi.fn(() => Promise.resolve({ code: 'OK', data: {} })),
  }
})

// Sidebar 集成用例只 mock 语音 store（避免 joinVoice/轮询分支），其余 store 用真实实例
vi.mock('@stores/voice/voiceStore', () => ({
  useVoiceStore: vi.fn(() => ({
    isInVoiceRoom: false,
    voiceChannelId: null,
    participants: {},
    status: 'idle',
    muted: false,
    speakerMuted: false,
    joinVoice: vi.fn(),
    fetchParticipants: vi.fn().mockResolvedValue(undefined),
    userVolumes: {},
    setUserVolume: vi.fn(),
    resetUserVolume: vi.fn(),
  })),
}))

beforeAll(() => {
  // happy-dom 缺失的 Radix 依赖 API（Select popper 定位/指针捕获）
  ;(Element.prototype as any).scrollIntoView = vi.fn()
  ;(HTMLElement.prototype as any).hasPointerCapture = () => false
  ;(HTMLElement.prototype as any).setPointerCapture = () => {}
  ;(HTMLElement.prototype as any).releasePointerCapture = () => {}
})

const textChannel = { id: 'c1', name: '大厅', type: 'text', position: 0, isPrivate: false }

function resetStores(channels: any[] = [textChannel]) {
  act(() => {
    useChannelStore.setState({
      channels: channels as any,
      activeChannelId: 'c1',
      activeArea: 'voice',
      featurePanelTab: null,
      isLoading: false,
      pinnedMessages: {},
    })
    useUIStore.setState({
      createChannelOpen: false,
      createChannelType: 'text',
      createChannelName: '',
      toasts: [],
    })
  })
}

/** 打开 Radix Select 并选中指定文案的选项（content 渲染在 portal） */
async function pickSelect(trigger: HTMLElement, optionLabel: string) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' })
  fireEvent.pointerUp(trigger, { button: 0, pointerType: 'mouse' })
  const option = await screen.findByText(optionLabel)
  fireEvent.click(option)
}

describe('CreateChannelModal（N20）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    resetStores()
  })

  it('渲染条件：createChannelOpen=false 时不渲染，置位后出现', () => {
    render(<CreateChannelModal />)
    expect(screen.queryByLabelText('频道名称')).not.toBeInTheDocument()

    act(() => { useUIStore.getState().openCreateChannel('text') })
    expect(screen.getByLabelText('频道名称')).toBeInTheDocument()
    // 类型只读展示：text → 文字频道
    expect(screen.getByLabelText('频道类型')).toHaveTextContent('文字频道')
  })

  it('N20 回放：Sidebar「+」置位 openCreateChannel 后创建弹窗出现（修复前 flag 置位后无任何组件消费、弹窗永不出现）', async () => {
    // 生产结构：CreateChannelModal 由 Sidebar 内部挂载（消费同一份 uiStore 状态）
    render(<Sidebar />)
    // 修复前分界：openCreateChannel 仅置 flag，界面上没有任何变化
    const section = screen.getByText('文字频道').closest('.channel-section-title') as HTMLElement
    const plus = section.querySelector('svg') as SVGElement
    fireEvent.click(plus)

    expect(useUIStore.getState().createChannelOpen).toBe(true)
    expect(await screen.findByLabelText('频道名称')).toBeInTheDocument()
  })

  it('表单校验：空名提交不调 API 并提示', () => {
    act(() => { useUIStore.getState().openCreateChannel('text') })
    render(<CreateChannelModal />)

    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    expect(apiCore.createChannel).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('请输入频道名称')
  })

  it('表单校验：trim 后超 50 字符提交不调 API 并提示', () => {
    act(() => { useUIStore.getState().openCreateChannel('text') })
    render(<CreateChannelModal />)

    const input = screen.getByLabelText('频道名称')
    fireEvent.change(input, { target: { value: 'x'.repeat(51) } })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    expect(apiCore.createChannel).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('不能超过 50 个字符')
  })

  it('提交参数透传：voice 携带 audioQuality，新建分组透传 sortGroup', async () => {
    ;(apiCore.createChannel as any).mockResolvedValue({ code: 'OK', data: { id: 'new-1' } })
    act(() => { useUIStore.getState().openCreateChannel('voice') })
    render(<CreateChannelModal />)

    // 语音频道才显示音质选择，类型展示为语音频道
    expect(screen.getByLabelText('频道类型')).toHaveTextContent('语音频道')
    fireEvent.change(screen.getByLabelText('频道名称'), { target: { value: '  游戏语音  ' } })
    await pickSelect(screen.getByLabelText('音质'), '高音质')
    await pickSelect(screen.getByLabelText('分组'), '新建分组…')
    fireEvent.change(screen.getByLabelText('新分组名称'), { target: { value: ' 游戏区 ' } })

    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(apiCore.createChannel).toHaveBeenCalledTimes(1))
    expect(apiCore.createChannel).toHaveBeenCalledWith({
      name: '游戏语音', // trim
      type: 'voice',
      visibility: 'public',
      audioQuality: 'high',
      sortGroup: '游戏区', // trim
    })
  })

  it('提交参数透传：text 不携带 audioQuality，选现有分组、不分组时不带 sortGroup 键', async () => {
    ;(apiCore.createChannel as any).mockResolvedValue({ code: 'OK', data: { id: 'new-2' } })
    resetStores([
      { id: 'c1', name: '大厅', type: 'text', position: 0, isPrivate: false },
      { id: 'c2', name: '需求评审', type: 'text', position: 1, isPrivate: false, sortGroup: '项目' },
    ])
    act(() => { useUIStore.getState().openCreateChannel('text') })
    render(<CreateChannelModal />)

    // 语音专属音质选择不出现
    expect(screen.queryByLabelText('音质')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('频道名称'), { target: { value: '闲聊' } })
    await pickSelect(screen.getByLabelText('分组'), '项目')

    fireEvent.click(screen.getByRole('button', { name: '创建' }))
    await waitFor(() => expect(apiCore.createChannel).toHaveBeenCalledTimes(1))
    expect(apiCore.createChannel).toHaveBeenCalledWith({
      name: '闲聊', type: 'text', visibility: 'public', sortGroup: '项目',
    })

    // 不分组：payload 无 sortGroup 键（成功提交后弹窗已关闭，重新打开再提交一次）
    expect(useUIStore.getState().createChannelOpen).toBe(false)
    act(() => { useUIStore.getState().openCreateChannel('text') })
    vi.mocked(apiCore.createChannel).mockClear()
    fireEvent.change(screen.getByLabelText('频道名称'), { target: { value: '闲聊2' } })
    await pickSelect(screen.getByLabelText('分组'), '不分组')
    fireEvent.click(screen.getByRole('button', { name: '创建' }))
    await waitFor(() => expect(apiCore.createChannel).toHaveBeenCalledTimes(1))
    expect(apiCore.createChannel).toHaveBeenCalledWith({
      name: '闲聊2', type: 'text', visibility: 'public',
    })
  })

  it('成功后：fetch 刷新 + 选中新频道 + 关闭弹窗', async () => {
    ;(apiCore.createChannel as any).mockResolvedValue({ code: 'OK', data: { id: 'new-1' } })
    act(() => { useUIStore.getState().openCreateChannel('text') })
    render(<CreateChannelModal />)

    fireEvent.change(screen.getByLabelText('频道名称'), { target: { value: '新频道' } })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(useUIStore.getState().createChannelOpen).toBe(false))
    // createChannel 成功后 store.fetchChannels 已刷新（getChannels 被再次拉取）
    await waitFor(() => expect(apiCore.getChannels).toHaveBeenCalled())
    expect(useChannelStore.getState().activeChannelId).toBe('new-1')
    expect(screen.queryByLabelText('频道名称')).not.toBeInTheDocument()
  })

  it('失败时：弹窗保持打开并弹 error toast（内容为服务端 message）', async () => {
    ;(apiCore.createChannel as any).mockRejectedValue(new Error('分组不存在'))
    act(() => { useUIStore.getState().openCreateChannel('text') })
    render(<CreateChannelModal />)

    fireEvent.change(screen.getByLabelText('频道名称'), { target: { value: '新频道' } })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => {
      const err = useUIStore.getState().toasts.find((t) => t.type === 'error')
      expect(err?.content).toContain('分组不存在')
    })
    // 失败不关弹窗，用户可修正后重试
    expect(useUIStore.getState().createChannelOpen).toBe(true)
    expect(screen.getByLabelText('频道名称')).toBeInTheDocument()
  })

  it('关闭弹窗复位 createChannelOpen=false（取消按钮）', async () => {
    act(() => { useUIStore.getState().openCreateChannel('text') })
    render(<CreateChannelModal />)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(useUIStore.getState().createChannelOpen).toBe(false))
    cleanup()
  })
})
