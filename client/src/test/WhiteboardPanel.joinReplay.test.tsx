import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react'
import WhiteboardPanel from '@components/WhiteboardPanel'
import { useWhiteboardStore } from '@stores/whiteboard/whiteboardStore'
import { useUIStore } from '@stores/ui/uiStore'
import { usePresenceStore } from '@stores/presence/presenceStore'

// N38 回归——白板跨端实时同步失效的两处客户端根因：
// ① 拉取 effect 用 strokes[id]（空数组是 truthy）判断「是否已拉取」，B 端在他人
//    落笔前拉到 [] 后，重新加入协作/切回白板都被短路，join 不回放已有笔画；
// ② 退订发 payload:{}（服务端要求 whiteboardId 非空才处理）→ 退订从未生效，
//    残留订阅 + 新增笔迹分支不校验 whiteboardId → 他板笔画串画进当前白板。
// 修复：strokesLoaded 标记 + join 强制重拉回放 + 退订携带 whiteboardId + 串板防御。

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

// 服务端 whiteboard_stroke 广播 payload 的真实形状（handler.CreateStroke 组装）
const remoteStroke = (strokeId: string, whiteboardId = 'w1') => ({
  whiteboardId,
  strokeId,
  userId: 'user-a',
  authorName: '管理员',
  tool: 'pen',
  color: '#e74c3c',
  width: 3,
  data: '{"points":[[1,1],[50,60]]}',
  createdAt: '2026-10-03T00:00:00Z',
})

const strokeSnapshot = (strokeId: string) => ({
  id: strokeId, whiteboardId: 'w1', userId: 'user-a', authorName: '管理员',
  tool: 'pen', type: 'pen', data: '{"points":[[1,1],[50,60]]}',
  color: '#e74c3c', width: 3, createdAt: '2026-10-03T00:00:00Z',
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

const dispatchStroke = (detail: Record<string, unknown>) => {
  window.dispatchEvent(new CustomEvent('rrt:whiteboard_stroke', { detail }))
}

// 预设「已拉取（空画布）+ 列表就绪」的查看模式，再点加入协作
const setupCollab = async () => {
  useWhiteboardStore.setState({
    whiteboards: [wb('w1', '季度规划')],
    activeWhiteboardId: 'w1',
    strokes: { w1: [] },
    strokesLoaded: { w1: true },
  })
  const { container } = render(<WhiteboardPanel />)
  fireEvent.click(await screen.findByText('加入协作'))
  await waitFor(() => expect(screen.getByText('协作中')).toBeInTheDocument())
  await act(async () => {}) // 冲刷 join 强制重拉的微任务
  return container
}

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
})

describe('WhiteboardPanel join 协作回放（N38）', () => {
  it('查看模式拉到空数组后，加入协作强制重拉并回放他人已有笔画', async () => {
    ;(getWhiteboardStrokes as any)
      .mockResolvedValueOnce({ code: 'OK', data: [] }) // 进入面板时 A 还没画
      .mockResolvedValue({ code: 'OK', data: [strokeSnapshot('sk-a'), strokeSnapshot('sk-b')] }) // join 时 A 已画 2 笔

    render(<WhiteboardPanel />)
    await screen.findByText('季度规划')
    await waitFor(() => expect(getWhiteboardStrokes).toHaveBeenCalledTimes(1))
    expect(useWhiteboardStore.getState().strokes['w1']).toEqual([])

    fireEvent.click(screen.getByText('加入协作'))
    await waitFor(() => expect(screen.getByText('协作中')).toBeInTheDocument())
    await waitFor(() => expect(useWhiteboardStore.getState().strokes['w1']).toHaveLength(2))

    // 修复前：strokes['w1'] 为 []（truthy）→ effect 短路，join 后仍为空
    expect(getWhiteboardStrokes).toHaveBeenCalledTimes(2)
    expect(getWhiteboardStrokes).toHaveBeenLastCalledWith('w1')
  })

  it('拉取失败不标记已加载，重新挂载面板时自动重试', async () => {
    ;(getWhiteboardStrokes as any)
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValue({ code: 'OK', data: [strokeSnapshot('sk-a')] })

    const { unmount } = render(<WhiteboardPanel />)
    await screen.findByText('季度规划')
    await waitFor(() => expect(getWhiteboardStrokes).toHaveBeenCalledTimes(1))
    // 失败路径不得置 strokesLoaded（否则失败一次后永远不再拉取）
    expect(useWhiteboardStore.getState().strokesLoaded['w1']).toBeFalsy()

    unmount()
    render(<WhiteboardPanel />)
    await waitFor(() => expect(getWhiteboardStrokes).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(useWhiteboardStore.getState().strokes['w1']).toHaveLength(1))
  })

  it('加入协作时向服务端发送 subscribe_whiteboard', async () => {
    await setupCollab()
    expect(wsSent).toContainEqual({
      type: 'subscribe_whiteboard',
      payload: { whiteboardId: 'w1' },
    })
  })

  it('退出协作发送带 whiteboardId 的退订（修复空 payload 退订无效）', async () => {
    await setupCollab()
    const canvas = document.querySelector('canvas') as HTMLCanvasElement
    canvas.toDataURL = () => 'data:image/png;base64,x'
    wsSent = []

    fireEvent.click(screen.getByText('退出协作'))
    await waitFor(() => expect(screen.getByText('加入协作')).toBeInTheDocument())

    expect(wsSent).toContainEqual({
      type: 'unsubscribe_whiteboard',
      payload: { whiteboardId: 'w1' },
    })
  })
})

describe('WhiteboardPanel 远端笔画广播渲染（N38）', () => {
  it('收到他人 whiteboard_stroke 广播（服务端 payload 形状）写入当前白板', async () => {
    await setupCollab()

    act(() => {
      dispatchStroke(remoteStroke('sk-a'))
    })

    const list = useWhiteboardStore.getState().strokes['w1']
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      id: 'sk-a',
      whiteboardId: 'w1',
      userId: 'user-a',
      tool: 'pen',
      color: '#e74c3c',
    })
    expect(list[0].data).toBe('{"points":[[1,1],[50,60]]}')
  })

  it('同一 strokeId 的重复广播按 id 去重，不产生重影', async () => {
    await setupCollab()

    act(() => {
      dispatchStroke(remoteStroke('sk-a'))
      dispatchStroke(remoteStroke('sk-a'))
    })

    expect(useWhiteboardStore.getState().strokes['w1']).toHaveLength(1)
  })

  it('其他白板的笔画广播不写入当前白板（残留订阅串板防御）', async () => {
    await setupCollab()

    act(() => {
      dispatchStroke(remoteStroke('sk-x', 'w2'))
    })

    expect(useWhiteboardStore.getState().strokes['w1']).toHaveLength(0)
  })
})

describe('whiteboardStore 拉取标记语义（N38）', () => {
  it('setStrokes 写入空数组同样置 strokesLoaded（空数组是权威快照）', () => {
    useWhiteboardStore.getState().setStrokes('w1', [])
    expect(useWhiteboardStore.getState().strokesLoaded['w1']).toBe(true)
  })

  it('strokesLoaded 初始为 false，拉取后为 true', () => {
    expect(useWhiteboardStore.getState().strokesLoaded['w1']).toBeFalsy()
    useWhiteboardStore.getState().setStrokes('w1', [strokeSnapshot('sk-a')])
    expect(useWhiteboardStore.getState().strokesLoaded['w1']).toBe(true)
  })

  it('removeWhiteboard 同时清理 strokes 与 strokesLoaded', () => {
    useWhiteboardStore.getState().addWhiteboard(wb('w1', '季度规划'))
    useWhiteboardStore.getState().setStrokes('w1', [strokeSnapshot('sk-a')])

    useWhiteboardStore.getState().removeWhiteboard('w1')

    expect(useWhiteboardStore.getState().strokes['w1']).toBeUndefined()
    expect(useWhiteboardStore.getState().strokesLoaded['w1']).toBeUndefined()
  })
})
