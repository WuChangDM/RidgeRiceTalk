import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react'
import WhiteboardPanel from '@components/WhiteboardPanel'
import { useWhiteboardStore } from '@stores/whiteboard/whiteboardStore'
import { useUIStore } from '@stores/ui/uiStore'
import { usePresenceStore } from '@stores/presence/presenceStore'

// A2-S2（DES-20261001-01 §3.4）—— 白板协作光标 presence 组件测试。
// 发送：协作态 canvas pointermove → 10Hz 节流归一化坐标；pointerleave/退出协作补发 leave。
// 接收：rrt:whiteboard_cursor（App.tsx 转发）→ 光标层渲染 / 位置更新 / leave 移除 / 5s 超时清理。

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
import { listWhiteboards, getWhiteboardStrokes, uploadWhiteboardThumbnail } from '@shared/api-core'

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const wb = (id: string, name: string) => ({
  id, name, spaceId: 's1', archived: false, createdBy: 'user-1', strokeCount: 0,
  createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z',
})

const resetStores = () => {
  useWhiteboardStore.setState({
    whiteboards: [], activeWhiteboardId: null, strokes: {}, strokesLoaded: {},
    loadingWhiteboards: false, loadingStrokes: {},
  })
  useUIStore.setState({ toasts: [] })
  usePresenceStore.setState({ members: [] } as any)
}

let wsSent: any[]

const cursorMsgs = () => wsSent.filter((m) => m.type === 'whiteboard_cursor' && m.payload.action === 'move')
const leaveMsgs = () => wsSent.filter((m) => m.type === 'whiteboard_cursor' && m.payload.action === 'leave')

const dispatchCursor = (detail: Record<string, unknown>) => {
  window.dispatchEvent(new CustomEvent('rrt:whiteboard_cursor', { detail }))
}

const stubRect = (canvas: HTMLCanvasElement, w: number, h: number) => {
  canvas.getBoundingClientRect = () => ({
    left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect)
}

const firePointerMove = (canvas: HTMLCanvasElement, clientX: number, clientY: number) => {
  fireEvent.pointerMove(canvas, { clientX, clientY })
}

const presetBoard = () =>
  useWhiteboardStore.setState({
    whiteboards: [wb('w1', '季度规划')],
    activeWhiteboardId: 'w1',
    strokes: { w1: [] },
    // N38 起：拉取 effect 以 strokesLoaded 判断是否已拉取，预设即视为已拉取
    strokesLoaded: { w1: true },
  })

// 直接以协作态为起点。findByText 兼容两种前置：列表异步加载（describe 发送）与
// 白板已预设（describe 接收）。
const setupCollab = async () => {
  const { container } = render(<WhiteboardPanel />)
  fireEvent.click(await screen.findByText('加入协作'))
  await waitFor(() => expect(screen.getByText('协作中')).toBeInTheDocument())
  return container
}

describe('WhiteboardPanel 协作光标发送（A2-S2）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStores()
    ;(globalThis as any).ResizeObserver = StubResizeObserver
    wsSent = []
    ;(window as any).rrtSendWS = (msg: any) => wsSent.push(msg)
    ;(listWhiteboards as any).mockResolvedValue({ code: 'OK', data: [wb('w1', '季度规划')] })
    ;(getWhiteboardStrokes as any).mockResolvedValue({ code: 'OK', data: [] })
    ;(uploadWhiteboardThumbnail as any).mockResolvedValue({ code: 'OK', data: { url: 'http://x/t.png' } })
  })

  afterEach(() => {
    delete (window as any).rrtSendWS
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('协作中指针移动立即发出归一化坐标（leading），窗口内合并不重复发', async () => {
    const container = await setupCollab()
    const canvas = container.querySelector('canvas') as HTMLCanvasElement
    stubRect(canvas, 400, 200)

    firePointerMove(canvas, 100, 50) // x = 100/400 = 0.25, y = 50/200 = 0.25
    expect(cursorMsgs()).toEqual([
      { type: 'whiteboard_cursor', payload: { whiteboardId: 'w1', x: 0.25, y: 0.25, action: 'move' } },
    ])

    // 100ms 节流窗口内连续移动：只保留待发，不新增消息（真实时钟下连续派发间隔 ≈ 0ms）
    firePointerMove(canvas, 200, 100)
    firePointerMove(canvas, 300, 150)
    expect(cursorMsgs()).toHaveLength(1)
  })

  it('未加入协作（查看模式）时不发送任何 whiteboard_cursor', async () => {
    const { container } = render(<WhiteboardPanel />)
    await screen.findByText('季度规划')
    const canvas = container.querySelector('canvas') as HTMLCanvasElement
    stubRect(canvas, 400, 200)

    firePointerMove(canvas, 100, 50)

    expect(wsSent.filter((m) => m.type === 'whiteboard_cursor')).toHaveLength(0)
  })

  it('指针离开画布立即补发 leave（不带坐标）', async () => {
    const container = await setupCollab()
    const canvas = container.querySelector('canvas') as HTMLCanvasElement
    stubRect(canvas, 400, 200)

    firePointerMove(canvas, 100, 50)
    fireEvent.pointerLeave(canvas)

    expect(leaveMsgs()).toEqual([
      { type: 'whiteboard_cursor', payload: { whiteboardId: 'w1', action: 'leave' } },
    ])
  })

  it('退出协作时补发一次 leave', async () => {
    const container = await setupCollab()
    const canvas = container.querySelector('canvas') as HTMLCanvasElement
    canvas.toDataURL = () => 'data:image/png;base64,x' // happy-dom 缩略图导出桩

    firePointerMove(canvas, 100, 50)
    fireEvent.click(screen.getByText('退出协作'))
    await waitFor(() => expect(screen.getByText('加入协作')).toBeInTheDocument())

    expect(leaveMsgs()).toEqual([
      { type: 'whiteboard_cursor', payload: { whiteboardId: 'w1', action: 'leave' } },
    ])
  })
})

describe('WhiteboardPanel 协作光标接收（A2-S2）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStores()
    presetBoard()
    ;(globalThis as any).ResizeObserver = StubResizeObserver
    wsSent = []
    ;(window as any).rrtSendWS = (msg: any) => wsSent.push(msg)
  })

  afterEach(() => {
    delete (window as any).rrtSendWS
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('收到 move 广播渲染光标元素，同 id 再收 move 更新位置且不重复', async () => {
    await setupCollab()

    // canvasSize 默认 1200x600（ResizeObserver 桩不触发）：0.25*1200=300，0.5*600=300
    act(() => {
      dispatchCursor({ whiteboardId: 'w1', userId: 'user-b', x: 0.25, y: 0.5, action: 'move', ts: Date.now() })
    })
    const el = document.querySelector('[data-wb-cursor="user-b"]') as HTMLElement
    expect(el).toBeTruthy()
    expect(el.style.transform).toBe('translate(300.0px, 300.0px)')
    expect(el.style.transition).toContain('transform 120ms linear')

    act(() => {
      dispatchCursor({ whiteboardId: 'w1', userId: 'user-b', x: 0.5, y: 0, action: 'move', ts: Date.now() })
    })
    expect(el.style.transform).toBe('translate(600.0px, 0.0px)')
    expect(document.querySelectorAll('[data-wb-cursor]')).toHaveLength(1)
  })

  it('收到 leave 广播立即移除该 userId 的光标', async () => {
    await setupCollab()

    act(() => {
      dispatchCursor({ whiteboardId: 'w1', userId: 'user-b', x: 0.25, y: 0.5, action: 'move', ts: Date.now() })
    })
    expect(document.querySelector('[data-wb-cursor="user-b"]')).toBeTruthy()

    act(() => {
      dispatchCursor({ whiteboardId: 'w1', userId: 'user-b', action: 'leave' })
    })
    expect(document.querySelector('[data-wb-cursor="user-b"]')).toBeNull()
  })

  it('其他白板的光标广播不渲染到当前白板', async () => {
    await setupCollab()

    dispatchCursor({ whiteboardId: 'w2', userId: 'user-b', x: 0.25, y: 0.5, action: 'move' })

    expect(document.querySelector('[data-wb-cursor="user-b"]')).toBeNull()
  })

  it('查看模式（未加入协作）不渲染光标层', async () => {
    render(<WhiteboardPanel />)
    await screen.findByText('季度规划')

    act(() => {
      dispatchCursor({ whiteboardId: 'w1', userId: 'user-b', x: 0.25, y: 0.5, action: 'move' })
    })

    expect(document.querySelector('.wb-cursor-layer')).toBeNull()
    expect(document.querySelector('[data-wb-cursor="user-b"]')).toBeNull()
  })

  it('光标名字优先取 presence 成员 displayName，拿不到回退「成员」', async () => {
    usePresenceStore.setState({
      members: [
        { userId: 'user-b', username: '小明', status: 'online' },
      ],
    } as any)
    await setupCollab()

    act(() => {
      dispatchCursor({ whiteboardId: 'w1', userId: 'user-b', x: 0.25, y: 0.5, action: 'move' })
      dispatchCursor({ whiteboardId: 'w1', userId: 'user-unknown', x: 0.75, y: 0.5, action: 'move' })
    })

    expect(screen.getByText('小明')).toBeInTheDocument()
    expect(screen.getByText('成员')).toBeInTheDocument()
  })

  it('超过 5s 未续发的远端光标被定时清理（1s 扫描 + 5s 超时）', async () => {
    vi.useFakeTimers()
    try {
      render(<WhiteboardPanel />)
      await act(async () => {}) // 冲刷挂载副作用
      fireEvent.click(screen.getByText('加入协作'))
      await act(async () => {})
      expect(screen.getByText('协作中')).toBeInTheDocument()

      act(() => {
        dispatchCursor({ whiteboardId: 'w1', userId: 'user-b', x: 0.25, y: 0.5, action: 'move' })
      })
      expect(document.querySelector('[data-wb-cursor="user-b"]')).toBeTruthy()

      // 4.5s 时仍在显示窗口内
      await act(async () => { vi.advanceTimersByTime(4500) })
      expect(document.querySelector('[data-wb-cursor="user-b"]')).toBeTruthy()

      // 续发一拍会重置超时：这里不续发，推进到扫描拍 now-ts>5000 后被清理
      await act(async () => { vi.advanceTimersByTime(2000) })
      expect(document.querySelector('[data-wb-cursor="user-b"]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
