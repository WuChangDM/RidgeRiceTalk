import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import WhiteboardPanel from '@components/WhiteboardPanel'
import { useWhiteboardStore } from '@stores/whiteboard/whiteboardStore'
import { useUIStore } from '@stores/ui/uiStore'

// task-130：白板删除/空态重设计
// 1) 允许删除最后一块白板 → 进入空态（不再自动补建「默认白板」）
// 2) 空态「新建白板」→ 恢复画布并选中新白板
// 3) 删除非最后一块 → 当前选中不受影响
//
// 背景：旧实现里「列表拉取完成后若一块白板都没有就自动创建默认白板」，
// 用户删掉最后一块后会立刻被补建一块，看起来像「最后一块不可删除」。
vi.mock('@components/ui/ConfirmDialog', () => ({
  confirmDialog: vi.fn(),
}))
vi.mock('@components/ui/InputDialog', () => ({
  inputDialog: vi.fn(),
}))
vi.mock('@shared/api-core', () => ({
  listWhiteboards: vi.fn(),
  createWhiteboard: vi.fn(),
  updateWhiteboard: vi.fn(),
  deleteWhiteboard: vi.fn(),
  getWhiteboardStrokes: vi.fn(),
  createWhiteboardStroke: vi.fn(),
  clearWhiteboardStrokes: vi.fn(),
  deleteWhiteboardStroke: vi.fn(),
  uploadWhiteboardThumbnail: vi.fn(),
}))
import { confirmDialog } from '@components/ui/ConfirmDialog'
import { inputDialog } from '@components/ui/InputDialog'
import { listWhiteboards, createWhiteboard, deleteWhiteboard, getWhiteboardStrokes } from '@shared/api-core'

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const wb = (id: string, name: string) => ({
  id,
  name,
  spaceId: 's1',
  archived: false,
  createdBy: 'user-1',
  strokeCount: 0,
  createdAt: '2026-09-01T00:00:00Z',
  updatedAt: '2026-09-01T00:00:00Z',
})

const resetStores = () => {
  useWhiteboardStore.setState({
    whiteboards: [],
    activeWhiteboardId: null,
    strokes: {},
    strokesLoaded: {},
    loadingWhiteboards: false,
    loadingStrokes: {},
  })
  useUIStore.setState({ toasts: [] })
}

const confirmMock = confirmDialog as unknown as ReturnType<typeof vi.fn>
const inputMock = inputDialog as unknown as ReturnType<typeof vi.fn>

describe('task-130 白板删除最后一块与空态', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStores()
    ;(globalThis as any).ResizeObserver = StubResizeObserver
    confirmMock.mockResolvedValue(true)
    inputMock.mockResolvedValue('新白板')
    ;(getWhiteboardStrokes as any).mockResolvedValue({ code: 'OK', data: [] })
    ;(deleteWhiteboard as any).mockResolvedValue({ code: 'OK', data: { message: 'deleted' } })
    ;(createWhiteboard as any).mockResolvedValue({ code: 'OK', data: wb('w-new', '新白板') })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('删除最后一块白板后进入空态（画布移除、工具栏禁用、不再自动补建默认白板）', async () => {
    // 首次拉取有 1 块；删除后重新拉取应为空（服务端已真删）
    ;(listWhiteboards as any)
      .mockResolvedValueOnce({ code: 'OK', data: [wb('w1', '唯一白板')] })
      .mockResolvedValue({ code: 'OK', data: [] })

    render(<WhiteboardPanel />)
    await screen.findByText('唯一白板')

    fireEvent.click(screen.getByRole('button', { name: '唯一白板 更多操作' }))
    fireEvent.click(await screen.findByText('删除'))

    await waitFor(() => {
      expect(deleteWhiteboard).toHaveBeenCalledWith('w1')
    })
    // 空态文案 + 引导按钮（侧栏「新建白板」按钮同名，故在空态容器内查）
    const emptyState = await screen.findByTestId('whiteboard-empty-state')
    expect(emptyState).toBeInTheDocument()
    expect(within(emptyState).getByText('还没有白板')).toBeInTheDocument()
    expect(within(emptyState).getByRole('button', { name: /新建白板/ })).toBeInTheDocument()
    // 画布与工具栏仍在（不隐藏），但画布不渲染、工具禁用
    const toolbarButtons = document.querySelectorAll('.whiteboard-toolbar .tool-btn')
    expect(toolbarButtons.length).toBeGreaterThan(0)
    toolbarButtons.forEach((el) => expect((el as HTMLButtonElement).disabled).toBe(true))
    expect(document.querySelector('canvas')).toBeNull()
    // 没有自动补建默认白板
    expect(createWhiteboard).not.toHaveBeenCalled()
    expect(useWhiteboardStore.getState().whiteboards).toHaveLength(0)
  })

  it('空态点「新建白板」→ 创建并选中新白板，空态消失、画布恢复', async () => {
    ;(listWhiteboards as any).mockResolvedValue({ code: 'OK', data: [] })

    render(<WhiteboardPanel />)
    const empty = await screen.findByTestId('whiteboard-empty-state')

    fireEvent.click(within(empty).getByRole('button', { name: /新建白板/ }))

    await waitFor(() => {
      expect(createWhiteboard).toHaveBeenCalledWith({ name: '新白板' })
    })
    await waitFor(() => {
      expect(useWhiteboardStore.getState().activeWhiteboardId).toBe('w-new')
    })
    expect(screen.queryByTestId('whiteboard-empty-state')).toBeNull()
    expect(document.querySelector('canvas')).not.toBeNull()
    expect(screen.getAllByText('新白板').length).toBeGreaterThan(0)
  })

  it('删除非最后一块不影响当前选中，空态不出现', async () => {
    ;(listWhiteboards as any).mockResolvedValue({
      code: 'OK',
      data: [wb('w1', '季度规划'), wb('w2', '草图')],
    })

    render(<WhiteboardPanel />)
    await screen.findByText('季度规划')
    // 默认选中第一块
    await waitFor(() => {
      expect(useWhiteboardStore.getState().activeWhiteboardId).toBe('w1')
    })

    fireEvent.click(screen.getByRole('button', { name: '草图 更多操作' }))
    fireEvent.click(await screen.findByText('删除'))

    await waitFor(() => {
      expect(deleteWhiteboard).toHaveBeenCalledWith('w2')
      expect(useWhiteboardStore.getState().whiteboards.map((w) => w.id)).toEqual(['w1'])
    })
    expect(useWhiteboardStore.getState().activeWhiteboardId).toBe('w1')
    expect(screen.queryByTestId('whiteboard-empty-state')).toBeNull()
    expect(document.querySelector('canvas')).not.toBeNull()
  })
})
