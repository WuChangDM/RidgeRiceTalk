import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import WhiteboardPanel from '@components/WhiteboardPanel'
import { useWhiteboardStore } from '@stores/whiteboard/whiteboardStore'
import { useUIStore } from '@stores/ui/uiStore'

// U20：原生 confirm/alert 已收敛为 ConfirmDialog + toast；本文件 mock confirmDialog
//（Promise 化），错误提示改断言 uiStore.toasts
vi.mock('@components/ui/ConfirmDialog', () => ({
  confirmDialog: vi.fn(),
}))
import { confirmDialog } from '@components/ui/ConfirmDialog'

// api-core 全部 mock：本文件只验证菜单入口与列表联动，不触网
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
import { listWhiteboards, createWhiteboard, deleteWhiteboard, updateWhiteboard, getWhiteboardStrokes, createWhiteboardStroke, clearWhiteboardStrokes, deleteWhiteboardStroke } from '@shared/api-core'

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const wb = (id: string, name: string) => ({
  id, name, spaceId: 's1', archived: false, createdBy: 'user-1', strokeCount: 0,
  createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z',
})

const resetWhiteboardStore = () =>
  useWhiteboardStore.setState({
    whiteboards: [], activeWhiteboardId: null, strokes: {}, strokesLoaded: {},
    loadingWhiteboards: false, loadingStrokes: {},
  })

// U20：confirmDialog mock（默认「确认」= resolve(true)）；错误提示走 uiStore.toasts 断言
const confirmMock = confirmDialog as unknown as ReturnType<typeof vi.fn>

describe('WhiteboardPanel 白板列表操作菜单', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetWhiteboardStore()
    useUIStore.setState({ toasts: [] })
    ;(globalThis as any).ResizeObserver = StubResizeObserver
    confirmMock.mockResolvedValue(true)
    ;(listWhiteboards as any).mockResolvedValue({ code: 'OK', data: [wb('w1', '季度规划'), wb('w2', '草图')] })
    ;(createWhiteboard as any).mockResolvedValue({ code: 'OK', data: wb('w-new', '默认白板') })
    ;(getWhiteboardStrokes as any).mockResolvedValue({ code: 'OK', data: [] })
    ;(deleteWhiteboard as any).mockResolvedValue({ code: 'OK', data: { message: 'deleted' } })
    ;(updateWhiteboard as any).mockResolvedValue({ code: 'OK', data: { ...wb('w1', '季度规划'), archived: true } })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('右键白板条目弹出菜单，删除后调用接口并从列表移除', async () => {
    render(<WhiteboardPanel />)
    await screen.findByText('季度规划')

    fireEvent.contextMenu(document.querySelector('[data-wb-row="w1"]') as HTMLElement)

    // 修复前：ContextMenu 缺 Trigger，菜单永不渲染，这里会超时
    const deleteItem = await screen.findByText('删除')
    expect(screen.getByText('重命名')).toBeInTheDocument()
    expect(screen.getByText('归档')).toBeInTheDocument()

    fireEvent.click(deleteItem)

    await waitFor(() => expect(deleteWhiteboard).toHaveBeenCalledWith('w1'))
    await waitFor(() => expect(screen.queryByText('季度规划')).not.toBeInTheDocument())
    expect(screen.getByText('草图')).toBeInTheDocument()
  })

  it('「更多操作」按钮弹出同一菜单（左键可达，无需右键）', async () => {
    render(<WhiteboardPanel />)
    await screen.findByText('草图')

    fireEvent.click(screen.getByRole('button', { name: '草图 更多操作' }))

    expect(await screen.findByText('删除')).toBeInTheDocument()
  })

  it('取消确认时不调接口、条目保留', async () => {
    confirmMock.mockResolvedValue(false)
    render(<WhiteboardPanel />)
    await screen.findByText('季度规划')

    fireEvent.contextMenu(document.querySelector('[data-wb-row="w1"]') as HTMLElement)
    fireEvent.click(await screen.findByText('删除'))

    await waitFor(() => expect(confirmMock).toHaveBeenCalled())
    expect(deleteWhiteboard).not.toHaveBeenCalled()
    expect(screen.getByText('季度规划')).toBeInTheDocument()
  })

  it('删除当前白板后自动切到列表中剩余的白板', async () => {
    render(<WhiteboardPanel />)
    await screen.findByText('季度规划')
    await waitFor(() => expect(useWhiteboardStore.getState().activeWhiteboardId).toBe('w1'))

    fireEvent.contextMenu(document.querySelector('[data-wb-row="w1"]') as HTMLElement)
    fireEvent.click(await screen.findByText('删除'))

    await waitFor(() => expect(useWhiteboardStore.getState().activeWhiteboardId).toBe('w2'))
  })

  it('服务端拒绝删除（如非管理员）时给出提示而非静默失败', async () => {
    ;(deleteWhiteboard as any).mockRejectedValue(new Error('no permission to delete whiteboard'))
    render(<WhiteboardPanel />)
    await screen.findByText('季度规划')

    fireEvent.contextMenu(document.querySelector('[data-wb-row="w1"]') as HTMLElement)
    fireEvent.click(await screen.findByText('删除'))

    // U20：alert → toast（error），断言 uiStore.toasts
    await waitFor(() => {
      const toasts = useUIStore.getState().toasts
      expect(toasts.some((t) => t.type === 'error' && (t.content || '').includes('no permission to delete whiteboard'))).toBe(true)
    })
    expect(screen.getByText('季度规划')).toBeInTheDocument()
  })

  it('收到其他成员的 whiteboard_deleted 广播后移除本地条目', async () => {
    render(<WhiteboardPanel />)
    await screen.findByText('季度规划')

    window.dispatchEvent(new CustomEvent('rrt:whiteboard_deleted', {
      detail: { id: 'w1' },
    }))

    await waitFor(() => expect(screen.queryByText('季度规划')).not.toBeInTheDocument())
  })
})

describe('WhiteboardPanel 笔迹提交（审计 N3）', () => {
  const stubCanvas = () => {
    // happy-dom 的 canvas 无 2D 上下文，绘制相关调用在组件内已有 null 守卫，
    // 这里只需让 getBoundingClientRect/事件冒泡可用
    ;(globalThis as any).ResizeObserver = StubResizeObserver
  }

  const drawOnce = (container: HTMLElement) => {
    const canvas = container.querySelector('canvas') as HTMLCanvasElement
    fireEvent.mouseDown(canvas, { clientX: 5, clientY: 5 })
    fireEvent.mouseMove(canvas, { clientX: 20, clientY: 25 })
    fireEvent.mouseUp(canvas, { clientX: 20, clientY: 25 })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    resetWhiteboardStore()
    useUIStore.setState({ toasts: [] })
    stubCanvas()
    ;(listWhiteboards as any).mockResolvedValue({ code: 'OK', data: [wb('w1', '季度规划')] })
    ;(getWhiteboardStrokes as any).mockResolvedValue({ code: 'OK', data: [] })
    ;(createWhiteboardStroke as any).mockResolvedValue({
      code: 'OK',
      data: { id: 'sk1', whiteboardId: 'w1', tool: 'pen', data: '{}', color: '#000000', width: 3 },
    })
    ;(clearWhiteboardStrokes as any).mockResolvedValue({ code: 'OK', data: { message: 'cleared' } })
  })

  const joinCollab = async () => {
    fireEvent.click(await screen.findByText('加入协作'))
    await waitFor(() => expect(screen.getByText('协作中')).toBeInTheDocument())
  }

  it('协作中用画笔画一笔：按 N3 对齐的 tool/data 结构提交笔迹', async () => {
    const { container } = render(<WhiteboardPanel />)
    await joinCollab()

    drawOnce(container)

    await waitFor(() => expect(createWhiteboardStroke).toHaveBeenCalledTimes(1))
    const [, strokeData] = (createWhiteboardStroke as any).mock.calls[0]
    expect(strokeData.tool).toBe('pen')
    expect(() => JSON.parse(strokeData.data)).not.toThrow()
    expect(JSON.parse(strokeData.data).points).toEqual([[5, 5], [20, 25]])
  })

  it('select 工具无绘制语义，不提交笔迹', async () => {
    const { container } = render(<WhiteboardPanel />)
    await joinCollab()

    fireEvent.click(screen.getByTitle('选择'))
    drawOnce(container)

    await waitFor(() => expect(screen.getByText('协作中')).toBeInTheDocument())
    expect(createWhiteboardStroke).not.toHaveBeenCalled()
  })

  it('笔迹保存失败时弹出可见提示且不本地追加（不再静默吞错）', async () => {
    ;(createWhiteboardStroke as any).mockRejectedValue(new Error('invalid tool, must be one of: pen, eraser, rect, circle, arrow, line, text'))
    const { container } = render(<WhiteboardPanel />)
    await joinCollab()

    drawOnce(container)

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts
      expect(toasts.some((t) => t.type === 'error' && t.title.includes('笔迹保存失败'))).toBe(true)
    })
    // 失败的笔迹不进入本地画布，避免「本地有、他人无」的假象
    //（strokes['w1'] 会被加载笔触效果初始化为空数组，断言其保持为空即可）
    expect(useWhiteboardStore.getState().strokes['w1']).toHaveLength(0)
  })

  it('清空失败时同样给出可见提示', async () => {
    ;(clearWhiteboardStrokes as any).mockRejectedValue(new Error('no permission to clear whiteboard'))
    render(<WhiteboardPanel />)
    await screen.findByText('季度规划')

    fireEvent.click(screen.getByText('清空'))

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts
      expect(toasts.some((t) => t.type === 'error' && t.title.includes('清空白板失败'))).toBe(true)
    })
  })
})

// S-3：单笔迹「选中 → 删除」最小闭环。
// select 工具点击命中 → Delete 键/「删除选中」按钮 → 调服务端 → 成功后本地移除；
// 协作端通过 whiteboard_stroke 广播（payload.deleted=true）同步移除。
describe('WhiteboardPanel 单笔迹选中删除（S-3）', () => {
  const strokeSk1 = {
    id: 'sk1', whiteboardId: 'w1', userId: 'u1', authorName: '作者A',
    tool: 'pen', type: 'pen', data: '{"points":[[10,10],[100,100]]}',
    color: '#000000', width: 3, createdAt: '2026-09-30T00:00:00Z',
  }
  const strokeSk2 = {
    id: 'sk2', whiteboardId: 'w1', userId: 'u2', authorName: '作者B',
    tool: 'rect', type: 'rect', data: '{"startX":200,"startY":200,"endX":300,"endY":300}',
    color: '#ff0000', width: 2, createdAt: '2026-09-30T00:00:01Z',
  }

  const presetStrokes = () =>
    useWhiteboardStore.setState({
      whiteboards: [wb('w1', '季度规划')],
      activeWhiteboardId: 'w1',
      strokes: { w1: [strokeSk1, strokeSk2] },
      // N38 起：预设的本地列表视为「已从服务端拉取过」，避免拉取 effect 用
      // 空 mock 响应覆盖预设；join 协作时的强制重拉 mock 同步返回这两笔。
      strokesLoaded: { w1: true },
    })

  const setupS3 = async () => {
    ;(globalThis as any).ResizeObserver = StubResizeObserver
    ;(listWhiteboards as any).mockResolvedValue({ code: 'OK', data: [wb('w1', '季度规划')] })
    // join 协作会强制重拉（N38 回放），返回与预设一致的服务端权威列表
    ;(getWhiteboardStrokes as any).mockResolvedValue({ code: 'OK', data: [strokeSk1, strokeSk2] })
    ;(deleteWhiteboardStroke as any).mockResolvedValue({ code: 'OK', data: { message: 'deleted', strokeId: 'sk1' } })
    const { container } = render(<WhiteboardPanel />)
    presetStrokes()
    // 加入协作（选中/删除只在协作中开放，与绘制同准入口径）
    fireEvent.click(await screen.findByText('加入协作'))
    await waitFor(() => expect(screen.getByText('协作中')).toBeInTheDocument())
    return container
  }

  beforeEach(() => {
    vi.clearAllMocks()
    resetWhiteboardStore()
    useUIStore.setState({ toasts: [] })
  })

  it('select 工具点击笔迹命中选中，按 Delete 调删除接口并本地移除', async () => {
    const container = await setupS3()

    fireEvent.click(screen.getByTitle('选择'))
    // 点在 sk1 线段 (10,10)-(100,100) 附近（距线 4px，容差 8 内）；距 sk2 很远
    fireEvent.mouseDown(container.querySelector('canvas') as HTMLCanvasElement, { clientX: 50, clientY: 54 })

    // 选中后出现「删除选中」入口
    expect(await screen.findByText('删除选中')).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Delete' })

    await waitFor(() => expect(deleteWhiteboardStroke).toHaveBeenCalledWith('w1', 'sk1'))
    await waitFor(() => {
      const rest = useWhiteboardStore.getState().strokes['w1']
      expect(rest.some((s) => s.id === 'sk1')).toBe(false)
      expect(rest.some((s) => s.id === 'sk2')).toBe(true)
    })
  })

  it('选中后点空白处取消选中，Delete 不再触发删除', async () => {
    const container = await setupS3()

    fireEvent.click(screen.getByTitle('选择'))
    fireEvent.mouseDown(container.querySelector('canvas') as HTMLCanvasElement, { clientX: 50, clientY: 54 })
    expect(await screen.findByText('删除选中')).toBeInTheDocument()

    // 点空白处（离两笔笔迹都远）→ 取消选中
    fireEvent.mouseDown(container.querySelector('canvas') as HTMLCanvasElement, { clientX: 500, clientY: 500 })
    await waitFor(() => expect(screen.queryByText('删除选中')).not.toBeInTheDocument())

    fireEvent.keyDown(window, { key: 'Delete' })
    expect(deleteWhiteboardStroke).not.toHaveBeenCalled()
    expect(useWhiteboardStore.getState().strokes['w1']).toHaveLength(2)
  })

  it('选中后点「删除选中」按钮同样走服务端删除', async () => {
    const container = await setupS3()

    fireEvent.click(screen.getByTitle('选择'))
    fireEvent.mouseDown(container.querySelector('canvas') as HTMLCanvasElement, { clientX: 50, clientY: 54 })
    fireEvent.click(await screen.findByText('删除选中'))

    await waitFor(() => expect(deleteWhiteboardStroke).toHaveBeenCalledWith('w1', 'sk1'))
    await waitFor(() => expect(useWhiteboardStore.getState().strokes['w1']).toHaveLength(1))
  })

  it('删除失败时笔迹保留并给出可见提示（服务端权威）', async () => {
    await setupS3()
    ;(deleteWhiteboardStroke as any).mockRejectedValue(new Error('stroke not found'))

    fireEvent.click(screen.getByTitle('选择'))
    fireEvent.mouseDown(document.querySelector('canvas') as HTMLCanvasElement, { clientX: 50, clientY: 54 })
    fireEvent.click(await screen.findByText('删除选中'))

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts
      expect(toasts.some((t) => t.type === 'error' && t.title.includes('删除笔迹失败'))).toBe(true)
    })
    expect(useWhiteboardStore.getState().strokes['w1']).toHaveLength(2)
  })

  it('收到协作端删除广播（whiteboard_stroke + deleted 标志）后移除本地对应笔迹', async () => {
    await setupS3()

    window.dispatchEvent(new CustomEvent('rrt:whiteboard_stroke', {
      detail: { whiteboardId: 'w1', strokeId: 'sk1', deleted: true, deletedBy: 'user-9' },
    }))

    await waitFor(() => {
      const rest = useWhiteboardStore.getState().strokes['w1']
      expect(rest.some((s) => s.id === 'sk1')).toBe(false)
      expect(rest.some((s) => s.id === 'sk2')).toBe(true)
    })
    // 远端删除不需要本地调接口
    expect(deleteWhiteboardStroke).not.toHaveBeenCalled()
  })

  it('其他白板的删除广播不影响当前白板笔迹', async () => {
    await setupS3()

    window.dispatchEvent(new CustomEvent('rrt:whiteboard_stroke', {
      detail: { whiteboardId: 'w2', strokeId: 'sk1', deleted: true, deletedBy: 'user-9' },
    }))

    expect(useWhiteboardStore.getState().strokes['w1']).toHaveLength(2)
  })
})
