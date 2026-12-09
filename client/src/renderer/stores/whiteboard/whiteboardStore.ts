import { create } from 'zustand'
import type { Whiteboard, WhiteboardStroke } from '@shared/types'

export interface WhiteboardState {
  whiteboards: Whiteboard[]
  activeWhiteboardId: string | null
  strokes: Record<string, WhiteboardStroke[]>
  // N38：某白板的笔迹列表「已从服务端拉取过一次」的标记（拉到的可能是空数组）。
  // 空数组是 truthy，不能用 strokes[id] 本身判断是否已拉取——否则 B 端在他人
  // 落笔前首次拉到 [] 后，之后切回白板/重新加入协作都会被短路，永远看不到
  // 此后产生的笔画（join 不回放已有笔画的根因）。
  strokesLoaded: Record<string, boolean>
  loadingWhiteboards: boolean
  loadingStrokes: Record<string, boolean>
  // actions
  setWhiteboards: (list: Whiteboard[]) => void
  addWhiteboard: (wb: Whiteboard) => void
  updateWhiteboard: (wb: Whiteboard) => void
  removeWhiteboard: (id: string) => void
  setActiveWhiteboardId: (id: string | null) => void
  setStrokes: (id: string, strokes: WhiteboardStroke[]) => void
  appendStroke: (id: string, stroke: WhiteboardStroke) => void
  removeStroke: (id: string, strokeId: string) => void
  clearStrokes: (id: string) => void
  setLoadingWhiteboards: (loading: boolean) => void
  setLoadingStrokes: (id: string, loading: boolean) => void
}

export const useWhiteboardStore = create<WhiteboardState>((set) => ({
  whiteboards: [],
  activeWhiteboardId: null,
  strokes: {},
  strokesLoaded: {},
  loadingWhiteboards: false,
  loadingStrokes: {},

  setWhiteboards: (list) => set({ whiteboards: list }),

  addWhiteboard: (wb) =>
    set((state) => ({
      whiteboards: [wb, ...state.whiteboards],
    })),

  updateWhiteboard: (wb) =>
    set((state) => ({
      whiteboards: state.whiteboards.map((item) =>
        item.id === wb.id ? { ...item, ...wb } : item
      ),
    })),

  removeWhiteboard: (id) =>
    set((state) => ({
      whiteboards: state.whiteboards.filter((item) => item.id !== id),
      activeWhiteboardId:
        state.activeWhiteboardId === id ? null : state.activeWhiteboardId,
      strokes: Object.fromEntries(
        Object.entries(state.strokes).filter(([key]) => key !== id)
      ),
      strokesLoaded: Object.fromEntries(
        Object.entries(state.strokesLoaded).filter(([key]) => key !== id)
      ),
    })),

  setActiveWhiteboardId: (id) => set({ activeWhiteboardId: id }),

  // 整表写入（服务端权威快照，含空数组）。写入即视为「该白板笔迹已拉取过」，
  // 拉取 effect 据 strokesLoaded 判断是否跳过——所有拉取路径（进入面板、
  // 加入协作回放、WS 重连补拉）都经此入口，标记不会漏置。
  setStrokes: (id, strokes) =>
    set((state) => ({
      strokes: { ...state.strokes, [id]: strokes },
      strokesLoaded: { ...state.strokesLoaded, [id]: true },
    })),

  appendStroke: (id, stroke) =>
    set((state) => {
      const existing = state.strokes[id] || []
      if (existing.some((s) => s.id === stroke.id)) return state
      return {
        strokes: { ...state.strokes, [id]: [...existing, stroke] },
      }
    }),

  // S-3：移除单条笔迹（本人删除成功或收到协作端删除广播时调用）。
  // 白板下没有笔迹缓存时静默无操作，不创建空数组条目。
  removeStroke: (id, strokeId) =>
    set((state) => {
      const existing = state.strokes[id]
      if (!existing) return state
      return {
        strokes: {
          ...state.strokes,
          [id]: existing.filter((s) => s.id !== strokeId),
        },
      }
    }),

  clearStrokes: (id) =>
    set((state) => ({
      strokes: { ...state.strokes, [id]: [] },
    })),

  setLoadingWhiteboards: (loading) => set({ loadingWhiteboards: loading }),

  setLoadingStrokes: (id, loading) =>
    set((state) => ({
      loadingStrokes: { ...state.loadingStrokes, [id]: loading },
    })),
}))

// E2E/自动化排障钩子：与 voiceStore 的 __voiceStore 同模式，CDP 下直读 store 状态
if (typeof window !== 'undefined') {
  ;(window as any).__whiteboardStore = useWhiteboardStore
}
