import { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import {
  PenLine, Eraser, Square, Circle, ArrowRight, Type, Undo2, Redo2, Trash2,
  Play, StopCircle, Link2, Users, Palette, MousePointer, Minus, Download,
  Plus, Archive, Edit3, MoreVertical, Layout
} from 'lucide-react'
import {
  listWhiteboards, createWhiteboard, updateWhiteboard, deleteWhiteboard,
  getWhiteboardStrokes, createWhiteboardStroke, clearWhiteboardStrokes,
  deleteWhiteboardStroke, uploadWhiteboardThumbnail
} from '@shared/api-core'
import { useWhiteboardStore } from '@stores/whiteboard/whiteboardStore'
import { useUIStore } from '@stores/ui/uiStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import {
  createCursorThrottle, colorForUser, pruneRemoteCursors,
  CURSOR_SEND_INTERVAL_MS, CURSOR_DISPLAY_TIMEOUT_MS, CURSOR_CLEANUP_INTERVAL_MS,
  type CursorThrottleController, type RemoteCursorMap,
} from '@lib/whiteboardCursor'
import { UiContextMenu } from '@components/ui'
import { confirmDialog } from '@components/ui/ConfirmDialog'
// U20 遗留（M1 顺手批）：应用内输入对话框（替代残留的 window.prompt）
import { inputDialog } from '@components/ui/InputDialog'
// B1-2：WS 断线重连后恢复协作订阅（App onopen 统一派发）
import { WS_RESUBSCRIBE_EVENT } from '@lib/wsResubscribe'
import type { Whiteboard, WhiteboardStroke } from '@shared/types'

type Tool = 'select' | 'pen' | 'eraser' | 'rect' | 'circle' | 'arrow' | 'line' | 'text'
type CollabState = 'empty' | 'active'
type Point = { x: number; y: number }

const COLORS = ['#000000', '#e74c3c', '#f39c12', '#2ecc71', '#3498db', '#9b59b6', '#1abc9c', '#ffffff']

// S-3 选中删除：命中检测容差（px）与选中高亮框外扩（px）
const HIT_TOLERANCE = 8

// 点到线段的最短距离（选中命中的基础几何）。
const distToSegment = (p: Point, a: number[], b: number[]): number => {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const lenSq = dx * dx + dy * dy
  if (lenSq === 0) return Math.hypot(p.x - a[0], p.y - a[1])
  let t = ((p.x - a[0]) * dx + (p.y - a[1]) * dy) / lenSq
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(p.x - (a[0] + t * dx), p.y - (a[1] + t * dy))
}

// 点到轴对齐矩形边框的最短距离（rect 命中按边框算，不按内部填充）。
const distToRectEdge = (p: Point, x1: number, y1: number, x2: number, y2: number): number => {
  const dx = Math.max(x1 - p.x, 0, p.x - x2)
  const dy = Math.max(y1 - p.y, 0, p.y - y2)
  return Math.hypot(dx, dy)
}

// 解析笔迹 data（JSON 字符串或对象），失败返回 null。
const parseStrokeData = (s: WhiteboardStroke): any => {
  try {
    return typeof s.data === 'string' ? JSON.parse(s.data) : s.data
  } catch {
    return null
  }
}

// 笔迹包围盒：选中高亮框与命中检测的快速剔除共用。
// text 用估算字号（与 drawStroke 的公式一致）× 字符数近似宽度。
const strokeBounds = (s: WhiteboardStroke): { minX: number; minY: number; maxX: number; maxY: number } | null => {
  const data = parseStrokeData(s)
  if (!data) return null
  const toolType = s.tool || s.type || 'pen'
  if (toolType === 'pen' || toolType === 'eraser') {
    const pts: number[][] = data.points || []
    if (pts.length === 0) return null
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const p of pts) {
      minX = Math.min(minX, p[0]); minY = Math.min(minY, p[1])
      maxX = Math.max(maxX, p[0]); maxY = Math.max(maxY, p[1])
    }
    return { minX, minY, maxX, maxY }
  }
  if (toolType === 'rect' || toolType === 'line' || toolType === 'arrow') {
    if (![data.startX, data.startY, data.endX, data.endY].every((v: any) => typeof v === 'number')) return null
    return {
      minX: Math.min(data.startX, data.endX),
      minY: Math.min(data.startY, data.endY),
      maxX: Math.max(data.startX, data.endX),
      maxY: Math.max(data.startY, data.endY),
    }
  }
  if (toolType === 'circle' || toolType === 'ellipse') {
    if (![data.startX, data.startY, data.endX, data.endY].every((v: any) => typeof v === 'number')) return null
    const r = Math.sqrt((data.endX - data.startX) ** 2 + (data.endY - data.startY) ** 2)
    return { minX: data.startX - r, minY: data.startY - r, maxX: data.startX + r, maxY: data.startY + r }
  }
  if (toolType === 'text') {
    const fontSize = (s.width || 2) * 4 + 10
    const text = String(data.text || '')
    return {
      minX: data.startX,
      minY: data.startY - fontSize,
      maxX: data.startX + text.length * fontSize * 0.6,
      maxY: data.startY,
    }
  }
  return null
}

// 单笔迹命中检测：pen/eraser/line/arrow 按线段距离、rect 按边框距离、
// circle 按圆周距离、text/其余按包围盒。点击处应落在包围盒（外扩 tol）内。
const hitTestStroke = (s: WhiteboardStroke, pos: Point, tol: number): boolean => {
  const b = strokeBounds(s)
  if (!b) return false
  if (pos.x < b.minX - tol || pos.x > b.maxX + tol || pos.y < b.minY - tol || pos.y > b.maxY + tol) return false
  const data = parseStrokeData(s)
  if (!data) return false
  const toolType = s.tool || s.type || 'pen'
  if (toolType === 'pen' || toolType === 'eraser') {
    const pts: number[][] = data.points || []
    if (pts.length === 1) return Math.hypot(pos.x - pts[0][0], pos.y - pts[0][1]) <= tol
    for (let i = 1; i < pts.length; i++) {
      if (distToSegment(pos, pts[i - 1], pts[i]) <= tol) return true
    }
    return false
  }
  if (toolType === 'line' || toolType === 'arrow') {
    return distToSegment(pos, [data.startX, data.startY], [data.endX, data.endY]) <= tol
  }
  if (toolType === 'rect') {
    return distToRectEdge(pos, Math.min(data.startX, data.endX), Math.min(data.startY, data.endY), Math.max(data.startX, data.endX), Math.max(data.startY, data.endY)) <= tol
  }
  if (toolType === 'circle' || toolType === 'ellipse') {
    const r = Math.sqrt((data.endX - data.startX) ** 2 + (data.endY - data.startY) ** 2)
    return Math.abs(Math.hypot(pos.x - data.startX, pos.y - data.startY) - r) <= tol
  }
  // text：包围盒命中即可
  return true
}

const TOOLS: { id: Tool; icon: React.ReactNode; label: string }[] = [
  { id: 'select', icon: <MousePointer size={16} />, label: '选择' },
  { id: 'pen', icon: <PenLine size={16} />, label: '画笔' },
  { id: 'eraser', icon: <Eraser size={16} />, label: '橡皮' },
  { id: 'rect', icon: <Square size={16} />, label: '矩形' },
  { id: 'circle', icon: <Circle size={16} />, label: '圆形' },
  { id: 'arrow', icon: <ArrowRight size={16} />, label: '箭头' },
  { id: 'line', icon: <Minus size={16} />, label: '直线' },
  { id: 'text', icon: <Type size={16} />, label: '文字' },
]

export default function WhiteboardPanel() {
  const [tool, setTool] = useState<Tool>('pen')
  const [color, setColor] = useState('#000000')
  const [strokeWidth, setStrokeWidth] = useState(3)
  const [collabState, setCollabState] = useState<CollabState>('empty')
  const [showInviteCopied, setShowInviteCopied] = useState(false)
  const [redoStack, setRedoStack] = useState<WhiteboardStroke[]>([])
  const [canvasSize, setCanvasSize] = useState({ w: 1200, h: 600 })
  const [renameWb, setRenameWb] = useState<Whiteboard | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [listLoaded, setListLoaded] = useState(false)
  // S-3：select 工具下被选中笔迹的 ID（null = 未选中）。仅作删除入口，不做移动/缩放。
  const [selectedStrokeId, setSelectedStrokeId] = useState<string | null>(null)
  // A2-S2：远端协作光标（userId → 归一化坐标 + 本地收到时刻）
  const [remoteCursors, setRemoteCursors] = useState<RemoteCursorMap>(new Map())

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const isDrawing = useRef(false)
  const startPos = useRef<Point>({ x: 0, y: 0 })
  const currentPoints = useRef<Point[]>([])
  const snapshot = useRef<ImageData | null>(null)
  // task-130：删除请求去重（连点「删除」不会产生重复请求）
  const deletingIds = useRef<Set<string>>(new Set())
  const cursorThrottleRef = useRef<CursorThrottleController | null>(null)

  const {
    whiteboards, activeWhiteboardId, strokes, strokesLoaded, loadingWhiteboards, loadingStrokes,
    setWhiteboards, addWhiteboard, updateWhiteboard: updateStoreWhiteboard,
    removeWhiteboard: removeStoreWhiteboard, setActiveWhiteboardId,
    setStrokes, appendStroke, removeStroke, clearStrokes, setLoadingWhiteboards, setLoadingStrokes
  } = useWhiteboardStore()
  const { addToast } = useUIStore()

  // 笔迹写入/清空失败必须用户可见（审计 N3：此前 .catch(() => {}) 静默吞错，
  // 用户以为画上了，实际未持久化、协作端也收不到）
  const toast = (title: string, type: 'info' | 'success' | 'error' = 'info') =>
    addToast({ type, title, duration: 3000 } as any)

  const activeStrokes = activeWhiteboardId ? strokes[activeWhiteboardId] || [] : []
  const activeWhiteboard = whiteboards.find((wb) => wb.id === activeWhiteboardId) || null
  // task-130：允许删除最后一块白板 → 无白板时进入空态（画布/工具禁用但不隐藏）
  const visibleWhiteboards = whiteboards.filter((wb) => !wb.archived)
  const hasWhiteboards = visibleWhiteboards.length > 0
  const showEmptyState = listLoaded && !loadingWhiteboards && !hasWhiteboards

  // A2-S2：远端光标显示名 —— presenceStore.members 的 username 已映射
  // displayName || username（与 ChannelPanel @提及 同一解析途径），拿不到回退「成员」。
  const { members } = usePresenceStore()
  const memberNames = useMemo(() => {
    const map = new Map<string, string>()
    members.forEach((m) => map.set(m.userId, m.username))
    return map
  }, [members])

  // Load whiteboards list
  useEffect(() => {
    if (whiteboards.length > 0) return
    setLoadingWhiteboards(true)
    listWhiteboards().then((res: any) => {
      const list: Whiteboard[] = res?.data || []
      setWhiteboards(list.filter((wb) => !wb.archived))
      if (list.length > 0 && !activeWhiteboardId) {
        const first = list.find((wb) => !wb.archived) || list[0]
        setActiveWhiteboardId(first.id)
      }
    }).catch(() => {}).finally(() => {
      setLoadingWhiteboards(false)
      setListLoaded(true)
    })
  }, [whiteboards.length, activeWhiteboardId, setWhiteboards, setActiveWhiteboardId, setLoadingWhiteboards])

  // task-130：不再「无白板时自动创建默认白板」。
  // 旧逻辑会在用户删掉最后一块后立刻补建一块「默认白板」，用户看到的是
  // 「最后一块删不掉」；现在删除最后一块后进入空态，由用户点「新建白板」显式创建。

  // 当前白板被删除/归档后（本地操作或远端广播），自动切到列表中的下一个；
  // 列表拉回来但当前白板不在其中（例如已被删除）时同样兜底
  useEffect(() => {
    if (whiteboards.length === 0) return
    const stillVisible = whiteboards.some((wb) => wb.id === activeWhiteboardId && !wb.archived)
    if (stillVisible) return
    setActiveWhiteboardId(whiteboards.find((wb) => !wb.archived)?.id ?? null)
  }, [whiteboards, activeWhiteboardId, setActiveWhiteboardId])

  // Load strokes when active whiteboard changes
  // N38：用 strokesLoaded（store）判断「是否已拉取」，不能拿 strokes[id] 本身
  // 判断——空数组是 truthy，B 端在他人落笔前首次拉到 [] 后，切回白板/重新加入
  // 协作都会被 `if (cached) return` 短路，永远看不到此后产生的笔画。
  // 拉取失败不置标记（setStrokes 未调用），切走再切回会自然重试。
  useEffect(() => {
    if (!activeWhiteboardId) return
    if (strokesLoaded[activeWhiteboardId]) return
    setLoadingStrokes(activeWhiteboardId, true)
    getWhiteboardStrokes(activeWhiteboardId).then((res: any) => {
      if (res?.data) setStrokes(activeWhiteboardId, res.data)
    }).catch(() => {}).finally(() => setLoadingStrokes(activeWhiteboardId, false))
  }, [activeWhiteboardId, strokesLoaded, setStrokes, setLoadingStrokes])

  // Render strokes to canvas
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)

    for (const s of activeStrokes) {
      drawStroke(ctx, s)
    }

    // S-3：选中笔迹画虚线高亮框（视觉反馈，不参与持久化/广播）
    if (selectedStrokeId) {
      const sel = activeStrokes.find((s) => s.id === selectedStrokeId)
      const b = sel ? strokeBounds(sel) : null
      if (b) {
        ctx.save()
        ctx.setLineDash([6, 4])
        ctx.strokeStyle = '#3498db'
        ctx.lineWidth = 1.5
        ctx.strokeRect(b.minX - 6, b.minY - 6, b.maxX - b.minX + 12, b.maxY - b.minY + 12)
        ctx.restore()
      }
    }
  }, [activeStrokes, canvasSize, selectedStrokeId])

  // Observe wrap div size to make canvas responsive
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect
        setCanvasSize({ w: Math.floor(width), h: Math.floor(height) })
      }
    })
    ro.observe(wrap)
    return () => ro.disconnect()
  }, [])

  // WebSocket event listeners
  useEffect(() => {
    const handleStroke = (e: Event) => {
      const detail = (e as CustomEvent).detail
      // U-new-3：列表卡「N 笔」随 stroke 广播增量维护（原实现只在 List 快照时
      // 取值，协作期间恒显示旧值）。deleted 计 -1，新增/补推计 +1（去重交给
      // appendStroke 的幂等性，这里仅作展示计数，不要求精确对账）。
      if (detail?.whiteboardId) {
        // getState 取最新列表：本 effect 依赖数组有意不含 whiteboards（避免监听器重挂）
        const card = useWhiteboardStore.getState().whiteboards.find((w) => w.id === detail.whiteboardId)
        if (card) {
          const delta = detail?.deleted ? -1 : 1
          updateStoreWhiteboard({
            ...card,
            strokeCount: Math.max(0, (card.strokeCount || 0) + delta),
            lastDrawnAt: new Date().toISOString(),
          })
        }
      }
      // S-3：单笔迹删除广播复用 whiteboard_stroke 通道（payload.deleted=true）。
      // 服务端这样做是因为渲染进程 WS→window 桥接集中在 App.tsx（S-3 期间为
      // 并发禁区，不能新增事件分支）；这里按 deleted 标志分流到本地移除。
      if (detail?.deleted && detail?.strokeId) {
        if (detail?.whiteboardId && activeWhiteboardId && detail.whiteboardId === activeWhiteboardId) {
          removeStroke(activeWhiteboardId, detail.strokeId)
          setSelectedStrokeId((prev) => (prev === detail.strokeId ? null : prev))
        }
        return
      }
      const stroke = normalizeStroke(detail)
      if (!stroke || !activeWhiteboardId) return
      // N38：只接受当前白板的笔画。App.tsx 桥接保证 detail.whiteboardId 必有；
      // 不校验时，残留的旧白板订阅（服务端 unsubscribe 需显式 whiteboardId）
      // 送来的他板笔迹会被 append 到当前白板（跨白板串画）。
      if (detail?.whiteboardId !== activeWhiteboardId) return
      appendStroke(activeWhiteboardId, stroke)
    }
    const handleClear = (e: Event) => {
      const detail = (e as CustomEvent).detail
      if (detail?.whiteboardId === activeWhiteboardId && activeWhiteboardId) {
        clearStrokes(activeWhiteboardId)
      }
    }
    // 其他成员删除/归档白板：同步本地列表，否则列表会留下点不开的条目。
    // task-130：服务端已广播 rrt:whiteboard_deleted，这里以本地移除为主；
    // 同时重拉一次列表兜底（避免多端并发删除后列表漂移，也让「删到 0 块」准确进入空态）。
    const handleDeleted = (e: Event) => {
      const detail = (e as CustomEvent).detail
      const id = detail?.whiteboardId || detail?.id
      if (id) removeStoreWhiteboard(id)
      listWhiteboards()
        .then((res: any) => {
          const list: Whiteboard[] = (res?.data || []).filter((wb: Whiteboard) => !wb.archived)
          setWhiteboards(list)
        })
        .catch(() => {})
    }
    const handleArchived = (e: Event) => {
      const detail = (e as CustomEvent).detail
      if (!detail?.id) return
      const target = useWhiteboardStore.getState().whiteboards.find((wb) => wb.id === detail.id)
      if (target) updateStoreWhiteboard({ ...target, archived: Boolean(detail.archived) })
    }
    // A2-S2：远端协作光标。服务端已剔除发送者，同白板广播 move/leave。
    // ts 用本地接收时刻（Date.now），避免两端时钟偏差影响超时判定。
    const handleCursor = (e: Event) => {
      const d = (e as CustomEvent).detail || {}
      if (!d.userId) return
      if (d.whiteboardId && d.whiteboardId !== activeWhiteboardId) return
      if (d.action === 'leave') {
        setRemoteCursors((prev) => {
          if (!prev.has(d.userId)) return prev
          const next = new Map(prev)
          next.delete(d.userId)
          return next
        })
        return
      }
      if (typeof d.x !== 'number' || typeof d.y !== 'number') return
      setRemoteCursors((prev) => {
        const next = new Map(prev)
        next.set(d.userId, { x: d.x, y: d.y, ts: Date.now() })
        return next
      })
    }
    window.addEventListener('rrt:whiteboard_stroke', handleStroke)
    window.addEventListener('rrt:whiteboard_clear', handleClear)
    window.addEventListener('rrt:whiteboard_deleted', handleDeleted)
    window.addEventListener('rrt:whiteboard_archived', handleArchived)
    window.addEventListener('rrt:whiteboard_cursor', handleCursor)
    return () => {
      window.removeEventListener('rrt:whiteboard_stroke', handleStroke)
      window.removeEventListener('rrt:whiteboard_clear', handleClear)
      window.removeEventListener('rrt:whiteboard_deleted', handleDeleted)
      window.removeEventListener('rrt:whiteboard_archived', handleArchived)
      window.removeEventListener('rrt:whiteboard_cursor', handleCursor)
    }
  }, [activeWhiteboardId, appendStroke, removeStroke, clearStrokes, removeStoreWhiteboard, updateStoreWhiteboard])

  // B1-2（FIX-20261003-01）：WS 断线重连后恢复白板协作。服务端笔画广播按
  // subscribe_whiteboard 订阅投递（hub.go BroadcastToWhiteboard），连接断开即
  // 订阅失效——协作态下重连必须重发订阅，并强制重拉笔画补齐断线期间的他人笔迹
  // （实时推送已丢，缓存里的旧列表不完整）。
  useEffect(() => {
    const handler = () => {
      if (collabState !== 'active' || !activeWhiteboardId) return
      sendWSSubscribe(activeWhiteboardId)
      setLoadingStrokes(activeWhiteboardId, true)
      getWhiteboardStrokes(activeWhiteboardId).then((res: any) => {
        if (res?.data) setStrokes(activeWhiteboardId, res.data)
      }).catch(() => {}).finally(() => setLoadingStrokes(activeWhiteboardId, false))
    }
    window.addEventListener(WS_RESUBSCRIBE_EVENT, handler)
    return () => window.removeEventListener(WS_RESUBSCRIBE_EVENT, handler)
  }, [collabState, activeWhiteboardId, setStrokes, setLoadingStrokes])

  // A2-S2：协作光标发送器生命周期。进入协作态时按 10Hz 节流创建；
  // 退出协作 / 卸载 / 协作中切换白板时补发一次 leave（服务端契约：leave 不带坐标），
  // 并清空本地远端光标表。leave 闭包捕获切换前的 whiteboardId，发给旧白板。
  useEffect(() => {
    if (collabState !== 'active' || !activeWhiteboardId) return
    const whiteboardId = activeWhiteboardId
    const sendCursor: (x: number, y: number, action: 'move' | 'leave') => void = (x, y, action) => {
      const send = (window as any).rrtSendWS
      if (typeof send !== 'function') return
      send(action === 'leave'
        ? { type: 'whiteboard_cursor', payload: { whiteboardId, action: 'leave' } }
        : { type: 'whiteboard_cursor', payload: { whiteboardId, x, y, action: 'move' } })
    }
    const throttle = createCursorThrottle(sendCursor, CURSOR_SEND_INTERVAL_MS)
    cursorThrottleRef.current = throttle
    // 进入协作会话时光标表清零（防止查看模式下误入的残留事件在协作态闪现）
    setRemoteCursors(new Map())
    return () => {
      throttle.leave()
      throttle.dispose()
      if (cursorThrottleRef.current === throttle) cursorThrottleRef.current = null
      setRemoteCursors(new Map())
    }
  }, [collabState, activeWhiteboardId])

  // A2-S2：远端光标超时清理（1s 扫一次，>5s 未续发移除，与 typing 同思路）。
  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = Date.now()
      setRemoteCursors((prev) => pruneRemoteCursors(prev, now, CURSOR_DISPLAY_TIMEOUT_MS))
    }, CURSOR_CLEANUP_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [])

  // 白板切换 / 进入退出协作时清除选中（选中态只在「当前白板 + select 工具」下有意义）
  useEffect(() => {
    setSelectedStrokeId(null)
  }, [activeWhiteboardId, collabState])

  const normalizeStroke = useCallback((payload: any): WhiteboardStroke | null => {
    if (!payload) return null
    const data = payload.stroke || payload
    if (!data || (!data.strokeId && !data.id)) return null
    return {
      id: data.strokeId || data.id,
      whiteboardId: payload.whiteboardId || data.whiteboardId,
      userId: data.userId || '',
      authorName: data.authorName || '',
      tool: data.tool || data.type || 'pen',
      type: data.type || data.tool,
      data: data.data || '{}',
      color: data.color || '#000000',
      width: typeof data.width === 'number' ? data.width : 2,
      createdAt: data.createdAt || new Date().toISOString(),
    }
  }, [])

  const drawStroke = (ctx: CanvasRenderingContext2D, s: WhiteboardStroke) => {
    const toolType = s.tool || s.type || 'pen'
    ctx.strokeStyle = toolType === 'eraser' ? '#ffffff' : (s.color || '#000000')
    ctx.lineWidth = s.width || 2
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()

    let data: any
    try {
      data = typeof s.data === 'string' ? JSON.parse(s.data) : s.data
    } catch (err) {
      console.error('Invalid whiteboard stroke data:', err)
      return
    }
    if (!data) return

    if (toolType === 'pen' || toolType === 'eraser') {
      const pts: number[][] = data.points || []
      if (pts.length > 0) {
        ctx.moveTo(pts[0][0], pts[0][1])
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(pts[i][0], pts[i][1])
        }
        ctx.stroke()
      }
    } else if (toolType === 'rect') {
      ctx.strokeRect(data.startX, data.startY, data.endX - data.startX, data.endY - data.startY)
    } else if (toolType === 'circle') {
      const r = Math.sqrt((data.endX - data.startX) ** 2 + (data.endY - data.startY) ** 2)
      ctx.arc(data.startX, data.startY, r, 0, Math.PI * 2)
      ctx.stroke()
    } else if (toolType === 'line' || toolType === 'arrow') {
      ctx.moveTo(data.startX, data.startY)
      ctx.lineTo(data.endX, data.endY)
      ctx.stroke()
      if (toolType === 'arrow') {
        const angle = Math.atan2(data.endY - data.startY, data.endX - data.startX)
        const headLen = 10
        ctx.beginPath()
        ctx.moveTo(data.endX, data.endY)
        ctx.lineTo(data.endX - headLen * Math.cos(angle - Math.PI / 6), data.endY - headLen * Math.sin(angle - Math.PI / 6))
        ctx.moveTo(data.endX, data.endY)
        ctx.lineTo(data.endX - headLen * Math.cos(angle + Math.PI / 6), data.endY - headLen * Math.sin(angle + Math.PI / 6))
        ctx.stroke()
      }
    } else if (toolType === 'text') {
      ctx.fillStyle = s.color || '#000000'
      ctx.font = `${(s.width || 2) * 4 + 10}px sans-serif`
      ctx.fillText(data.text || '文本', data.startX, data.startY)
    }
  }

  const getCanvasPos = (e: React.MouseEvent<HTMLCanvasElement>): Point => {
    const canvas = canvasRef.current
    if (!canvas) return { x: 0, y: 0 }
    const rect = canvas.getBoundingClientRect()
    return { x: e.clientX - rect.left, y: e.clientY - rect.top }
  }

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (tool === 'select') {
      // S-3：select 工具的点击语义 = 命中检测选中（后画的在上层优先），
      // 点空白处取消选中；不进入绘制流程、不产生笔迹。
      if (collabState !== 'active' || !activeWhiteboardId) return
      const pos = getCanvasPos(e)
      let hit: string | null = null
      for (let i = activeStrokes.length - 1; i >= 0; i--) {
        if (hitTestStroke(activeStrokes[i], pos, HIT_TOLERANCE)) {
          hit = activeStrokes[i].id
          break
        }
      }
      setSelectedStrokeId(hit)
      return
    }
    if (collabState !== 'active' || !activeWhiteboardId) return
    isDrawing.current = true
    const pos = getCanvasPos(e)
    startPos.current = pos
    currentPoints.current = [pos]

    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    snapshot.current = ctx.getImageData(0, 0, canvas.width, canvas.height)

    ctx.beginPath()
    ctx.moveTo(pos.x, pos.y)
    ctx.strokeStyle = tool === 'eraser' ? '#ffffff' : color
    ctx.lineWidth = strokeWidth
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
  }

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!isDrawing.current || collabState !== 'active' || !activeWhiteboardId) return
    const pos = getCanvasPos(e)
    currentPoints.current.push(pos)

    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    if (tool === 'pen' || tool === 'eraser') {
      ctx.strokeStyle = tool === 'eraser' ? '#ffffff' : color
      ctx.lineTo(pos.x, pos.y)
      ctx.stroke()
    } else {
      if (snapshot.current) {
        ctx.putImageData(snapshot.current, 0, 0)
      }
      ctx.strokeStyle = color
      ctx.lineWidth = strokeWidth
      ctx.beginPath()
      if (tool === 'rect') {
        ctx.strokeRect(startPos.current.x, startPos.current.y, pos.x - startPos.current.x, pos.y - startPos.current.y)
      } else if (tool === 'circle') {
        const r = Math.sqrt((pos.x - startPos.current.x) ** 2 + (pos.y - startPos.current.y) ** 2)
        ctx.arc(startPos.current.x, startPos.current.y, r, 0, Math.PI * 2)
        ctx.stroke()
      } else if (tool === 'line' || tool === 'arrow') {
        ctx.moveTo(startPos.current.x, startPos.current.y)
        ctx.lineTo(pos.x, pos.y)
        ctx.stroke()
        if (tool === 'arrow') {
          const angle = Math.atan2(pos.y - startPos.current.y, pos.x - startPos.current.x)
          const headLen = 10
          ctx.beginPath()
          ctx.moveTo(pos.x, pos.y)
          ctx.lineTo(pos.x - headLen * Math.cos(angle - Math.PI / 6), pos.y - headLen * Math.sin(angle - Math.PI / 6))
          ctx.moveTo(pos.x, pos.y)
          ctx.lineTo(pos.x - headLen * Math.cos(angle + Math.PI / 6), pos.y - headLen * Math.sin(angle + Math.PI / 6))
          ctx.stroke()
        }
      } else if (tool === 'text') {
        ctx.fillStyle = color
        ctx.font = `${strokeWidth * 4 + 10}px sans-serif`
        ctx.fillText('文本', startPos.current.x, startPos.current.y)
      }
    }
  }

  // A2-S2：协作光标发送。坐标为画布内归一化 [0,1]（clientX 相对 canvas 左上角 / 显示尺寸），
  // 经 10Hz 节流（createCursorThrottle）；仅协作态发送。指针离开画布立即补发 leave，
  // 对端随即移除；再次进入画布后由 leading 边缘重新开启节流窗口。
  const handleCursorPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (collabState !== 'active' || !activeWhiteboardId) return
    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const w = rect.width || canvas.clientWidth || 1
    const h = rect.height || canvas.clientHeight || 1
    const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / w))
    const y = Math.min(1, Math.max(0, (e.clientY - rect.top) / h))
    cursorThrottleRef.current?.move(x, y)
  }

  const handleCursorPointerLeave = () => {
    cursorThrottleRef.current?.leave()
  }

  // U20 遗留（M1 顺手批）：文字工具改用应用内输入对话框收文字（原 window.prompt
  // 会弹原生窗并泄漏开发进程名）。异步对话框期间 isDrawing 已复位，用户取消/空文本
  // 直接放弃本次笔画（与原 prompt 语义一致）。
  const handleMouseUp = async (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!isDrawing.current || collabState !== 'active' || !activeWhiteboardId) return
    isDrawing.current = false
    const pos = getCanvasPos(e)

    let data: any = {}
    if (tool === 'pen' || tool === 'eraser') {
      data = { points: currentPoints.current.map((p) => [p.x, p.y]) }
    } else {
      data = { startX: startPos.current.x, startY: startPos.current.y, endX: pos.x, endY: pos.y }
    }
    if (tool === 'text') {
      const text = await inputDialog({ title: '输入文字', placeholder: '要添加到白板的文字', confirmText: '添加' })
      if (!text || !text.trim()) return
      data = { startX: startPos.current.x, startY: startPos.current.y, text: text.trim() }
    }

    const strokeData = {
      tool,
      data: JSON.stringify(data),
      color: tool === 'eraser' ? '#ffffff' : color,
      width: strokeWidth,
    }

    createWhiteboardStroke(activeWhiteboardId, strokeData).then((res: any) => {
      if (res?.data) {
        appendStroke(activeWhiteboardId, res.data)
        setRedoStack([])
      }
    }).catch((err: any) => {
      // 服务端拒绝（未知工具/字段校验失败/网络异常）时必须可见，
      // 并留 console.warn 便于排查；不再静默吞错
      console.warn('whiteboard stroke save failed:', err)
      toast('笔迹保存失败：' + (err?.message || '请检查网络后重试'), 'error')
    })
  }

  // S-3：删除选中的笔迹。与笔迹提交同一失败可见策略：服务端成功才改本地
  // （服务端权威），失败时笔迹保留并给出提示，避免「本地没了、他人还有」的假象。
  const handleDeleteSelected = useCallback(() => {
    if (!activeWhiteboardId || !selectedStrokeId) return
    const targetId = selectedStrokeId
    deleteWhiteboardStroke(activeWhiteboardId, targetId).then(() => {
      removeStroke(activeWhiteboardId, targetId)
      setSelectedStrokeId((prev) => (prev === targetId ? null : prev))
    }).catch((err: any) => {
      console.warn('whiteboard stroke delete failed:', err)
      toast('删除笔迹失败：' + (err?.message || '请检查网络后重试'), 'error')
    })
  }, [activeWhiteboardId, selectedStrokeId, removeStroke, toast])

  // select 工具 + 协作中：Delete / Backspace 删除选中笔迹。
  // 输入框内的按键不劫持（重命名输入等场景）。
  useEffect(() => {
    if (tool !== 'select' || collabState !== 'active') return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      handleDeleteSelected()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [tool, collabState, handleDeleteSelected])

  const handleClear = () => {
    if (!activeWhiteboardId) return
    clearWhiteboardStrokes(activeWhiteboardId).then(() => {
      clearStrokes(activeWhiteboardId)
    }).catch((err: any) => {
      // 同 N3：清空失败也要可见（本地已画的笔迹仍在，需要让用户知道远端没清掉）
      console.warn('whiteboard clear failed:', err)
      toast('清空白板失败：' + (err?.message || '请稍后重试'), 'error')
    })
  }

  const handleCopyInvite = () => {
    navigator.clipboard.writeText(window.location.href)
    setShowInviteCopied(true)
    setTimeout(() => setShowInviteCopied(false), 2000)
  }

  // N38：订阅与退订都必须携带 whiteboardId。此前退订发 payload:{}——服务端
  // unsubscribe_whiteboard 分支要求 whiteboardId 非空才处理，空 payload 被静默
  // 忽略，切板/退出协作后旧白板订阅一直残留，配合下方 handleStroke 的串板
  // 防御缺失，他板笔迹会画进当前白板。
  const sendWSSubscribe = (whiteboardId: string) => {
    const send = (window as any).rrtSendWS
    if (!send || !whiteboardId) return
    send({ type: 'subscribe_whiteboard', payload: { whiteboardId } })
  }

  const sendWSUnsubscribe = (whiteboardId: string) => {
    const send = (window as any).rrtSendWS
    if (!send || !whiteboardId) return
    send({ type: 'unsubscribe_whiteboard', payload: { whiteboardId } })
  }

  const handleJoinCollab = () => {
    if (!activeWhiteboardId) return
    setCollabState('active')
    // N38：加入协作即以服务端权威数据回放已有笔画。此前停留在查看模式或面板
    // 切走（unmount，无 rrt:whiteboard_stroke 监听者）期间他人画的笔画无法补推，
    // join 不重拉就会一直空画布；重拉覆盖缓存后 strokesLoaded 置位，与
    // WS 重连补拉（B1-2）同一模式。
    const whiteboardId = activeWhiteboardId
    setLoadingStrokes(whiteboardId, true)
    getWhiteboardStrokes(whiteboardId).then((res: any) => {
      if (res?.data) setStrokes(whiteboardId, res.data)
    }).catch(() => {}).finally(() => setLoadingStrokes(whiteboardId, false))
    sendWSSubscribe(activeWhiteboardId)
  }

  const handleLeaveCollab = () => {
    if (!activeWhiteboardId) return
    uploadThumbnail(activeWhiteboardId)
    setCollabState('empty')
    sendWSUnsubscribe(activeWhiteboardId)
  }

  const uploadThumbnail = (whiteboardId: string) => {
    const canvas = canvasRef.current
    if (!canvas || !activeWhiteboard) return
    const dataUrl = canvas.toDataURL('image/png')
    uploadWhiteboardThumbnail(whiteboardId, dataUrl).then((res: any) => {
      if (res?.data?.url) {
        updateStoreWhiteboard({ ...activeWhiteboard, thumbnailUrl: res.data.url } as Whiteboard)
      }
    }).catch(() => {})
  }

  const handleCreateWhiteboard = async () => {
    // U20 遗留（M1 顺手批）：window.prompt → 应用内输入对话框
    const name = await inputDialog({ title: '新白板名称', placeholder: '输入白板名称', confirmText: '创建' })
    if (!name || !name.trim()) return
    createWhiteboard({ name: name.trim() }).then((res: any) => {
      if (res?.data) {
        addWhiteboard(res.data)
        setActiveWhiteboardId(res.data.id)
      }
    }).catch(() => {})
  }

  const handleRename = (wb: Whiteboard) => {
    setRenameWb(wb)
    setRenameValue(wb.name)
  }

  const handleRenameSubmit = () => {
    if (!renameWb || !renameValue.trim()) return
    updateWhiteboard(renameWb.id, { name: renameValue.trim() }).then((res: any) => {
      if (res?.data) updateStoreWhiteboard(res.data)
    }).catch((err: any) => {
      addToast({ type: 'error', title: '重命名白板失败', content: err?.message || '未知错误', duration: 5000 })
    }).finally(() => setRenameWb(null))
  }

  const handleArchive = (wb: Whiteboard) => {
    updateWhiteboard(wb.id, { archived: true }).then((res: any) => {
      if (res?.data) updateStoreWhiteboard(res.data)
    }).catch((err: any) => {
      addToast({ type: 'error', title: '归档白板失败', content: err?.message || '未知错误', duration: 5000 })
    })
  }

  // 删除仅 OWNER/ADMIN 可用（服务端 service.Delete 校验角色），失败时给出明确提示而非静默。
  // task-130：允许删除最后一块白板；删除后若列表为空，界面进入空态（由 showEmptyState 渲染）。
  // 连点「删除」用 deletingIds 去重，避免重复请求与重复 toast。
  const handleDelete = async (wb: Whiteboard) => {
    if (deletingIds.current.has(wb.id)) return
    // U20：原生 confirm → 应用内确认对话框（danger 变体）
    const ok = await confirmDialog({
      title: '删除白板',
      message: `确定删除白板 "${wb.name}" 吗？此操作不可撤销。`,
      confirmText: '删除',
      danger: true,
    })
    if (!ok) return
    if (deletingIds.current.has(wb.id)) return
    deletingIds.current.add(wb.id)
    deleteWhiteboard(wb.id).then(() => {
      removeStoreWhiteboard(wb.id)
    }).catch((err: any) => {
      // 删除失败：保留原白板（store 未改），并提示原因
      addToast({ type: 'error', title: '删除白板失败', content: err?.message || '未知错误', duration: 5000 })
    }).finally(() => {
      deletingIds.current.delete(wb.id)
    })
  }

  // 右键与「⋯」按钮共用同一菜单：按钮派发 contextmenu 事件复用 Radix Trigger，
  // 避免维护第二套菜单实现（只提供右键入口时用户常以为没有删除功能）
  const openRowMenuFromButton = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault()
    e.stopPropagation()
    const row = (e.currentTarget as HTMLElement).closest('[data-wb-row]')
    if (!row) return
    const rect = e.currentTarget.getBoundingClientRect()
    row.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: rect.left,
      clientY: rect.bottom,
    }))
  }

  const formatTime = (value?: string) => {
    if (!value) return ''
    const d = new Date(value)
    if (isNaN(d.getTime())) return value
    return d.toLocaleString()
  }

  return (
    <div className="whiteboard-panel" style={{ display: 'flex', flexDirection: 'row', padding: 0, overflow: 'hidden', height: '100%', minHeight: 0, minWidth: 0 }}>
      {/* Sidebar: whiteboard list */}
      <div style={{ width: 220, borderRight: '1px solid var(--border)', display: 'flex', flexDirection: 'column', background: 'var(--bg-secondary)' }}>
        <div style={{ padding: 12, borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ fontWeight: 600, fontSize: 14 }}>白板列表</span>
          <button className="icon-btn" title="新建白板" onClick={handleCreateWhiteboard}><Plus size={16} /></button>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: 8 }}>
          {loadingWhiteboards && whiteboards.length === 0 && (
            <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 12, padding: 16 }}>加载中...</div>
          )}
          {whiteboards.filter((wb) => !wb.archived).map((wb) => (
            <UiContextMenu
              key={wb.id}
              items={[
                { key: 'rename', label: '重命名', icon: <Edit3 size={14} />, onSelect: () => handleRename(wb) },
                { key: 'archive', label: '归档', icon: <Archive size={14} />, onSelect: () => handleArchive(wb) },
                { key: 'delete', label: '删除', icon: <Trash2 size={14} />, danger: true, onSelect: () => handleDelete(wb) },
              ]}
            >
              <div
                data-wb-row={wb.id}
                onClick={() => {
                  if (collabState === 'active' && activeWhiteboardId && activeWhiteboardId !== wb.id) {
                    handleLeaveCollab()
                  }
                  setActiveWhiteboardId(wb.id)
                }}
                style={{
                  padding: 8,
                  borderRadius: 'var(--radius)',
                  cursor: 'pointer',
                  marginBottom: 8,
                  background: activeWhiteboardId === wb.id ? 'var(--accent)' : 'var(--bg-primary)',
                  color: activeWhiteboardId === wb.id ? '#fff' : 'var(--text)',
                  border: '1px solid var(--border)',
                }}
              >
                <div style={{ height: 80, background: '#eee', borderRadius: 4, marginBottom: 6, overflow: 'hidden' }}>
                  {wb.thumbnailUrl ? (
                    <img src={wb.thumbnailUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  ) : (
                    <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#999', fontSize: 12 }}>
                      暂无封面
                    </div>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{wb.name}</div>
                    <div style={{ fontSize: 11, opacity: 0.8, marginTop: 2 }}>
                      {wb.strokeCount || 0} 笔 {wb.lastDrawnAt ? `· ${formatTime(wb.lastDrawnAt)}` : ''}
                    </div>
                  </div>
                  <button
                    className="icon-btn"
                    title="更多操作"
                    aria-label={`${wb.name} 更多操作`}
                    onClick={openRowMenuFromButton}
                  >
                    <MoreVertical size={14} />
                  </button>
                </div>
              </div>
            </UiContextMenu>
          ))}
        </div>
      </div>

      {/* Main canvas area */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        {/* Toolbar */}
        <div className="whiteboard-toolbar" style={{ padding: '8px 12px', display: 'flex', alignItems: 'center', gap: 8, borderBottom: '1px solid var(--border)', background: 'var(--bg-secondary)' }}>
          {TOOLS.map((t) => (
            <button
              key={t.id}
              className={`tool-btn ${tool === t.id ? 'active' : ''}`}
              onClick={() => {
                setTool(t.id)
                setSelectedStrokeId(null) // 离开 select 工具即放弃选中
              }}
              title={t.label}
              style={{ padding: 6, opacity: activeWhiteboardId ? 1 : 0.45 }}
              // task-130：空态下工具保留但不隐藏（避免布局跳动），仅禁用
              disabled={!activeWhiteboardId}
            >
              {t.icon}
            </button>
          ))}
          <div style={{ width: 1, height: 20, background: 'var(--border)' }} />
          <button className="icon-btn" title="撤销" disabled={!activeWhiteboardId} onClick={() => {
            if (!activeWhiteboardId) return
            const list = activeStrokes
            if (list.length === 0) return
            const last = list[list.length - 1]
            setRedoStack((prev) => [...prev, last])
            setStrokes(activeWhiteboardId, list.slice(0, -1))
          }}><Undo2 size={16} /></button>
          <button className="icon-btn" title="重做" disabled={!activeWhiteboardId} onClick={() => {
            setRedoStack((prev) => {
              if (prev.length === 0) return prev
              const stroke = prev[prev.length - 1]
              appendStroke(activeWhiteboardId || '', stroke)
              return prev.slice(0, -1)
            })
          }}><Redo2 size={16} /></button>
          <div style={{ width: 1, height: 20, background: 'var(--border)' }} />
          {COLORS.map((c) => (
            <div
              key={c}
              className={`color-dot ${color === c ? 'active' : ''}`}
              style={{ background: c, border: c === '#ffffff' ? '1px solid var(--border)' : 'none', opacity: activeWhiteboardId ? 1 : 0.4 }}
              onClick={() => {
                if (!activeWhiteboardId) return
                setColor(c)
              }}
            />
          ))}
          <div style={{ width: 1, height: 20, background: 'var(--border)' }} />
          <Palette size={14} color="var(--text-secondary)" />
          <input
            type="range"
            min={1}
            max={20}
            value={strokeWidth}
            disabled={!activeWhiteboardId}
            onChange={(e) => setStrokeWidth(Number(e.target.value))}
            style={{ width: 80 }}
          />
          <span style={{ fontSize: 11, color: 'var(--text-secondary)', minWidth: 20 }}>{strokeWidth}px</span>
          <div style={{ flex: 1 }} />
          {tool === 'select' && selectedStrokeId && collabState === 'active' && (
            <button
              className="track-btn"
              style={{ color: 'var(--danger)' }}
              onClick={handleDeleteSelected}
              disabled={!activeWhiteboardId}
              title="删除选中笔迹（Delete）"
            >
              <Trash2 size={14} /> 删除选中
            </button>
          )}
          <button className="track-btn" style={{ opacity: activeWhiteboardId ? 1 : 0.45 }} onClick={handleClear} disabled={!activeWhiteboardId}><Trash2 size={14} /> 清空</button>
          <button className="track-btn" disabled={!activeWhiteboardId} style={{ opacity: activeWhiteboardId ? 1 : 0.45 }} onClick={() => {
            const canvas = canvasRef.current
            if (!canvas) return
            const link = document.createElement('a')
            link.download = `whiteboard-${Date.now()}.png`
            link.href = canvas.toDataURL()
            link.click()
          }}><Download size={14} /> 导出</button>
        </div>

        {/* task-130：空态（删掉最后一块白板后）—— 画布区展示引导，工具栏禁用但不隐藏 */}
        {showEmptyState && (
          <div
            data-testid="whiteboard-empty-state"
            style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, background: 'var(--bg-primary)', padding: 24 }}
          >
            <div style={{ width: 56, height: 56, borderRadius: 14, background: 'var(--bg-secondary)', border: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <Layout size={26} color="var(--text-secondary)" />
            </div>
            <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text)' }}>还没有白板</div>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', textAlign: 'center', maxWidth: 320 }}>
              白板都删掉了。新建一块白板即可继续画图与协作。
            </div>
            <button className="btn btn-primary" style={{ marginTop: 4 }} onClick={handleCreateWhiteboard}>
              <Plus size={14} /> 新建白板
            </button>
          </div>
        )}

        {/* Canvas */}
        {!showEmptyState && (
        <div style={{ flex: 1, overflow: 'hidden', background: '#f5f5f5', display: 'flex', padding: 16 }}>
          <div ref={wrapRef} className="whiteboard-canvas-wrap" style={{ flex: 1, position: 'relative', minHeight: 0 }}>
            <canvas
              ref={canvasRef}
              width={canvasSize.w}
              height={canvasSize.h}
              style={{
                width: '100%',
                height: '100%',
                display: 'block',
                background: '#ffffff',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius)',
                cursor: collabState === 'active' ? (tool === 'select' ? 'default' : 'crosshair') : 'default',
                boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
              }}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={() => { isDrawing.current = false }}
              onPointerMove={handleCursorPointerMove}
              onPointerLeave={handleCursorPointerLeave}
            />
            {/* A2-S2：远端协作光标层（canvas 的绝对定位兄弟层，不拦截指针事件）。
                仅协作态渲染；transform 用画布显示尺寸（canvasSize）换算归一化坐标，
                CSS transition 平滑跟随。 */}
            {collabState === 'active' && remoteCursors.size > 0 && (
              <div
                className="wb-cursor-layer"
                style={{ position: 'absolute', inset: 0, pointerEvents: 'none', overflow: 'hidden', zIndex: 10 }}
              >
                {[...remoteCursors.entries()].map(([uid, cur]) => {
                  const cursorColor = colorForUser(uid)
                  const displayName = memberNames.get(uid) || '成员'
                  return (
                    <div
                      key={uid}
                      data-wb-cursor={uid}
                      style={{
                        position: 'absolute', left: 0, top: 0, display: 'flex', alignItems: 'flex-start',
                        transform: `translate(${(cur.x * canvasSize.w).toFixed(1)}px, ${(cur.y * canvasSize.h).toFixed(1)}px)`,
                        transition: 'transform 120ms linear', willChange: 'transform',
                      }}
                    >
                      <svg
                        width="14" height="14" viewBox="0 0 24 24"
                        style={{ display: 'block', flexShrink: 0, filter: 'drop-shadow(0 1px 1px rgba(0,0,0,0.35))' }}
                      >
                        <path d="M3 2 L20 11.5 L11.5 13 L8.5 21 Z" fill={cursorColor} stroke="#ffffff" strokeWidth="1.5" strokeLinejoin="round" />
                      </svg>
                      <span style={{
                        marginLeft: 2, marginTop: 12, background: cursorColor, color: '#fff',
                        fontSize: 11, lineHeight: '16px', padding: '1px 7px', borderRadius: 9,
                        whiteSpace: 'nowrap', boxShadow: '0 1px 3px rgba(0,0,0,0.25)',
                      }}>{displayName}</span>
                    </div>
                  )
                })}
              </div>
            )}
            {activeWhiteboardId && loadingStrokes[activeWhiteboardId] && (
              <div style={{ position: 'absolute', top: 12, left: 12, background: 'var(--bg-secondary)', padding: '4px 10px', borderRadius: 'var(--radius)', fontSize: 12 }}>
                加载笔触...
              </div>
            )}
          </div>
        </div>
        )}

        {/* Bottom Status Bar */}
        <div style={{
          padding: '10px 16px',
          borderTop: '1px solid var(--border)',
          background: 'var(--bg-secondary)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          minHeight: 48,
        }}
        >
          {/* Left: Status */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            {collabState === 'empty' && (
              <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                👁 查看模式
              </span>
            )}
            {collabState === 'active' && (
              <>
                <span style={{ fontSize: 13, color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#2ecc71', display: 'inline-block' }} />
                  协作中
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <Users size={14} color="var(--text-secondary)" />
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>实时同步已开启</span>
                </div>
              </>
            )}
          </div>

          {/* Right: Actions */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {collabState === 'empty' && (
              <button className="track-btn" onClick={handleJoinCollab}>
                <Play size={14} /> 加入协作
              </button>
            )}
            {collabState === 'active' && (
              <>
                <button className="track-btn" onClick={handleCopyInvite}>
                  <Link2 size={14} /> {showInviteCopied ? '已复制' : '复制邀请链接'}
                </button>
                <button className="track-btn" style={{ color: 'var(--danger)' }} onClick={handleLeaveCollab}>
                  <StopCircle size={14} /> 退出协作
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Rename modal */}
      {renameWb && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1001,
        }}>
          <div style={{ background: 'var(--bg-secondary)', padding: 20, borderRadius: 'var(--radius)', width: 320 }}>
            <h3 style={{ margin: '0 0 12px', fontSize: 16 }}>重命名白板</h3>
            <input
              type="text"
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              style={{ width: '100%', padding: 8, marginBottom: 12, borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'var(--bg-primary)', color: 'var(--text)' }}
              onKeyDown={(e) => { if (e.key === 'Enter') handleRenameSubmit() }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button className="track-btn" onClick={() => setRenameWb(null)}>取消</button>
              <button className="track-btn" onClick={handleRenameSubmit}>确定</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
