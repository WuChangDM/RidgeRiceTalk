// A5-S2（DES-20261001-01 §6.3）—— 屏幕共享标注/画笔叠加层纯逻辑。
//
// WS 契约（服务端 A5-S1 并行实现，按以下报文编码）：
//   C→S { type: "screenshare_annotate", payload: { channelId, tool, points, color, segId } }
//   S→C { type: "screenshare_annotation", payload: { channelId, tool, points, color, segId, by } }
//     - 坐标归一化 [0,1]，基准为「视频内容显示区」（object-fit: contain 的实际内容矩形），
//       两端各自按本地 video 元素换算后天然对齐；video 元数据不可用时回退播放器容器矩形。
//     - eraser 带 segId 删单段；clear 无 points（服务端在共享停止时也代发 clear）。
//     - 服务端对 screenshare_annotate 限 20 msg/s 独立桶；客户端按 50ms 窗口（= 20Hz）
//       打包发送留余量，单条最多 8 个点。
//   服务端会把共享者自己的消息回显（S→C 含发送者本人）——共享者本地已即时渲染，
//   按 segId 去重忽略回显，避免双绘。

// ---------------------------------------------------------------------------
// 常量与类型
// ---------------------------------------------------------------------------

export type AnnotateTool = 'pen' | 'arrow' | 'rect' | 'eraser' | 'clear'

// 可绘段工具（eraser/clear 是操作指令，不产生段）
export type AnnotateSegmentTool = Exclude<AnnotateTool, 'eraser' | 'clear'>

// 3 色固定色板：红 / 黄 / 青绿（--accent 的解析值 #29b6a8，CSS 变量无法进 canvas 与 WS）。
export const ANNOTATE_COLORS = ['#f44336', '#ffb300', '#29b6a8'] as const
export const DEFAULT_ANNOTATE_COLOR: string = ANNOTATE_COLORS[0]

// 发送打包：50ms 窗口（20Hz 上限）或满 8 点触发，先到者生效。
export const ANNOTATE_SEND_INTERVAL_MS = 50
export const ANNOTATE_MAX_POINTS_PER_MSG = 8

export type AnnotatePoint = [number, number]

export interface AnnotateSegment {
  segId: string
  tool: AnnotateSegmentTool
  points: AnnotatePoint[]
  color: string
}

export interface AnnotateState {
  segments: AnnotateSegment[]
  draft: AnnotateSegment | null // 本端正在绘制、尚未抬笔提交的段
}

// 远端/回显消息 payload 的最小形状（App.tsx 转发 detail）。
export interface AnnotateEventPayload {
  channelId?: string
  tool?: string
  points?: [number, number][]
  color?: string
  segId?: string
  by?: string
}

// 颜色白名单：仅接受色板内的色值（防注入/防错值），非法回退默认色。
export function sanitizeColor(color: unknown): string {
  return typeof color === 'string' && (ANNOTATE_COLORS as readonly string[]).includes(color)
    ? color
    : DEFAULT_ANNOTATE_COLOR
}

// 段 ID：s_ 前缀 + 时间戳(36) + 随机尾，本地生成即可唯一（服务端原样转发）。
export function newSegId(): string {
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

// ---------------------------------------------------------------------------
// 本端绘制状态机（纯函数，返回新状态）
// ---------------------------------------------------------------------------

export function createAnnotateState(): AnnotateState {
  return { segments: [], draft: null }
}

// 开笔：创建 draft 段（首点）。
export function beginStroke(
  state: AnnotateState,
  opts: { tool: AnnotateSegmentTool; point: AnnotatePoint; color: string; segId: string }
): AnnotateState {
  return {
    ...state,
    draft: { segId: opts.segId, tool: opts.tool, points: [opts.point], color: sanitizeColor(opts.color) },
  }
}

// 追加一个点到当前 draft（无 draft 时忽略）。
export function appendPoint(state: AnnotateState, point: AnnotatePoint): AnnotateState {
  if (!state.draft) return state
  return { ...state, draft: { ...state.draft, points: [...state.draft.points, point] } }
}

// 抬笔：draft 并入 segments（至少 1 点才提交），draft 清空。
export function commitDraft(state: AnnotateState): AnnotateState {
  if (!state.draft || state.draft.points.length === 0) return { ...state, draft: null }
  return { segments: [...state.segments, state.draft], draft: null }
}

// ---------------------------------------------------------------------------
// 远端事件应用（观看端渲染 + 共享者回显去重）
// ---------------------------------------------------------------------------

// localSegIds：本端已发送的 segId 集合——服务端回显共享者自己的消息时按 segId
// 整体忽略（本地早已渲染），这是「双绘」防线。
export function applyRemoteAnnotation(
  state: AnnotateState,
  payload: AnnotateEventPayload,
  localSegIds?: ReadonlySet<string>
): AnnotateState {
  const tool = payload?.tool
  if (tool === 'clear') return createAnnotateState()
  if (tool === 'eraser') {
    if (!payload.segId) return state
    if (localSegIds?.has(payload.segId)) return state
    const next = state.segments.filter((s) => s.segId !== payload.segId)
    return next.length === state.segments.length ? state : { ...state, segments: next }
  }
  if (tool === 'pen' || tool === 'arrow' || tool === 'rect') {
    const pts = normalizePoints(payload.points)
    if (!payload.segId || pts.length === 0) return state
    if (localSegIds?.has(payload.segId)) return state // 共享者回显去重
    const idx = state.segments.findIndex((s) => s.segId === payload.segId)
    if (idx >= 0) {
      // 同段增量追加点（长笔迹分段发送，接收端渐进拼合）
      const segments = state.segments.slice()
      const seg = segments[idx]
      segments[idx] = { ...seg, points: [...seg.points, ...pts] }
      return { ...state, segments }
    }
    return {
      ...state,
      segments: [...state.segments, { segId: payload.segId, tool, points: pts, color: sanitizeColor(payload.color) }],
    }
  }
  return state
}

// 点数组校验：每项为 [x, y] 数字对，且截断到 [0,1]。
export function normalizePoints(points: unknown): AnnotatePoint[] {
  if (!Array.isArray(points)) return []
  const out: AnnotatePoint[] = []
  for (const p of points) {
    if (!Array.isArray(p) || p.length < 2) continue
    const x = Number(p[0])
    const y = Number(p[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    out.push([Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))])
  }
  return out
}

// ---------------------------------------------------------------------------
// 橡皮命中检测（归一化坐标系，容差同为归一化单位）
// ---------------------------------------------------------------------------

function pointToSegDist2(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax
  const dy = by - ay
  const len2 = dx * dx + dy * dy
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2
  t = Math.min(1, Math.max(0, t))
  const cx = ax + t * dx
  const cy = ay + t * dy
  return (px - cx) * (px - cx) + (py - cy) * (py - cy)
}

function distToPolyline(p: AnnotatePoint, pts: AnnotatePoint[], tol2: number): boolean {
  if (pts.length === 1) {
    const dx = p[0] - pts[0][0]
    const dy = p[1] - pts[0][1]
    return dx * dx + dy * dy <= tol2
  }
  for (let i = 1; i < pts.length; i++) {
    if (pointToSegDist2(p[0], p[1], pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= tol2) return true
  }
  return false
}

function distToRectEdges(p: AnnotatePoint, a: AnnotatePoint, b: AnnotatePoint, tol2: number): boolean {
  const x1 = Math.min(a[0], b[0]); const y1 = Math.min(a[1], b[1])
  const x2 = Math.max(a[0], b[0]); const y2 = Math.max(a[1], b[1])
  const edges: [AnnotatePoint, AnnotatePoint][] = [
    [[x1, y1], [x2, y1]],
    [[x2, y1], [x2, y2]],
    [[x2, y2], [x1, y2]],
    [[x1, y2], [x1, y1]],
  ]
  return edges.some(([s, e]) => pointToSegDist2(p[0], p[1], s[0], s[1], e[0], e[1]) <= tol2)
}

// 命中检测：返回被点中的段 segId（后画的优先），未命中返回 null。
export function hitTestSegment(
  segments: readonly AnnotateSegment[],
  p: AnnotatePoint,
  tolerance = ANNOTATE_HIT_TOLERANCE
): string | null {
  const tol2 = tolerance * tolerance
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]
    if (!seg.points.length) continue
    if (seg.tool === 'pen') {
      if (distToPolyline(p, seg.points, tol2)) return seg.segId
    } else if (seg.tool === 'arrow') {
      if (distToPolyline(p, [seg.points[0], seg.points[seg.points.length - 1]], tol2)) return seg.segId
    } else if (seg.tool === 'rect' && seg.points.length >= 2) {
      if (distToRectEdges(p, seg.points[0], seg.points[seg.points.length - 1], tol2)) return seg.segId
    }
  }
  return null
}

// 橡皮单击：删除命中的段，返回删除的 segId（供发送 eraser 消息）与新状态。
export function eraseAt(
  state: AnnotateState,
  p: AnnotatePoint,
  tolerance = ANNOTATE_HIT_TOLERANCE
): { state: AnnotateState; segId: string | null } {
  const segId = hitTestSegment(state.segments, p, tolerance)
  if (!segId) return { state, segId: null }
  return { state: { ...state, segments: state.segments.filter((s) => s.segId !== segId) }, segId }
}

// 橡皮命中容差（归一化单位；0.01 ≈ 内容区短边的 1%）
export const ANNOTATE_HIT_TOLERANCE = 0.01

// ---------------------------------------------------------------------------
// 坐标换算（视频内容区基准）
// ---------------------------------------------------------------------------

export interface ContentRect {
  x: number
  y: number
  w: number
  h: number
}

// object-fit: contain 的内容矩形：video 有元数据时返回 letterbox 内内容区，
// 否则回退整个容器。containerW/H 为 CSS 像素。
export function getVideoContentRect(
  video: { videoWidth: number; videoHeight: number } | null,
  containerW: number,
  containerH: number
): ContentRect {
  if (containerW <= 0 || containerH <= 0) return { x: 0, y: 0, w: 0, h: 0 }
  const vw = video?.videoWidth || 0
  const vh = video?.videoHeight || 0
  if (vw <= 0 || vh <= 0) return { x: 0, y: 0, w: containerW, h: containerH }
  const scale = Math.min(containerW / vw, containerH / vh)
  const w = vw * scale
  const h = vh * scale
  return { x: (containerW - w) / 2, y: (containerH - h) / 2, w, h }
}

// 指针事件 → 归一化坐标（content 为视频内容区在画布 CSS 像素系中的矩形）。
export function pointerToNormalized(
  offsetX: number,
  offsetY: number,
  canvasW: number,
  canvasH: number,
  content: ContentRect
): AnnotatePoint {
  if (content.w <= 0 || content.h <= 0 || canvasW <= 0 || canvasH <= 0) return [0, 0]
  const x = (offsetX - content.x) / content.w
  const y = (offsetY - content.y) / content.h
  return [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))]
}

// ---------------------------------------------------------------------------
// 渲染（归一化坐标 → 画布像素；ctx 允许 null，调用方/happy-dom 场景直接跳过）
// ---------------------------------------------------------------------------

const ANNOTATE_LINE_WIDTH = 3
const ARROW_HEAD_MIN = 14 // 箭头头部最小边长（CSS px）

export function renderSegments(
  ctx: CanvasRenderingContext2D | null,
  segments: readonly AnnotateSegment[],
  content: ContentRect
): void {
  if (!ctx || content.w <= 0 || content.h <= 0) return
  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.lineWidth = ANNOTATE_LINE_WIDTH
  for (const seg of segments) {
    const pts = seg.points
    if (!pts.length) continue
    ctx.strokeStyle = seg.color
    ctx.fillStyle = seg.color
    if (seg.tool === 'pen') {
      ctx.beginPath()
      ctx.moveTo(content.x + pts[0][0] * content.w, content.y + pts[0][1] * content.h)
      for (let i = 1; i < pts.length; i++) {
        ctx.lineTo(content.x + pts[i][0] * content.w, content.y + pts[i][1] * content.h)
      }
      if (pts.length === 1) {
        // 单点：画一个小圆点，避免不可见
        ctx.arc(content.x + pts[0][0] * content.w, content.y + pts[0][1] * content.h, ANNOTATE_LINE_WIDTH / 2, 0, Math.PI * 2)
        ctx.fill()
      } else {
        ctx.stroke()
      }
    } else if (seg.tool === 'arrow') {
      const x1 = content.x + pts[0][0] * content.w
      const y1 = content.y + pts[0][1] * content.h
      const x2 = content.x + pts[pts.length - 1][0] * content.w
      const y2 = content.y + pts[pts.length - 1][1] * content.h
      ctx.beginPath()
      ctx.moveTo(x1, y1)
      ctx.lineTo(x2, y2)
      ctx.stroke()
      drawArrowHead(ctx, x1, y1, x2, y2)
    } else if (seg.tool === 'rect') {
      const x1 = content.x + pts[0][0] * content.w
      const y1 = content.y + pts[0][1] * content.h
      const x2 = content.x + pts[pts.length - 1][0] * content.w
      const y2 = content.y + pts[pts.length - 1][1] * content.h
      ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1))
    }
  }
  ctx.restore()
}

function drawArrowHead(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number): void {
  const angle = Math.atan2(y2 - y1, x2 - x1)
  // 头长随短线缩放（线长的 40%），上限 ARROW_HEAD_MIN，下限 6px 保证可见
  const len = Math.min(ARROW_HEAD_MIN, Math.max(6, Math.hypot(x2 - x1, y2 - y1) * 0.4))
  ctx.beginPath()
  ctx.moveTo(x2, y2)
  ctx.lineTo(x2 - len * Math.cos(angle - Math.PI / 6), y2 - len * Math.sin(angle - Math.PI / 6))
  ctx.lineTo(x2 - len * Math.cos(angle + Math.PI / 6), y2 - len * Math.sin(angle + Math.PI / 6))
  ctx.closePath()
  ctx.fill()
}

// ---------------------------------------------------------------------------
// 打包发送控制器（本端绘制 → WS）
// ---------------------------------------------------------------------------

export interface AnnotateSendMsg {
  tool: AnnotateSegmentTool
  points: AnnotatePoint[]
  color: string
  segId: string
}

export interface StrokeSender {
  begin(segId: string, tool: AnnotateSegmentTool, color: string, firstPoint: AnnotatePoint): void
  addPoint(p: AnnotatePoint): void
  end(): void
  dispose(): void
  // 测试辅助
  pendingCount(): number
  sentMsgCount(): number
}

// 前导 + 窗口打包：begin 立即发首点；后续点进缓冲，满 8 点或 50ms 窗口到期发出。
// 高频指针（满 8 点即触发）若距上次发送不足一个窗口，顺延到窗口尾合并发送，
// 保证稳定 ≤20Hz（服务端独立桶 20 msg/s 留余量）。
export function createStrokeSender(
  send: (msg: AnnotateSendMsg) => void,
  opts?: { intervalMs?: number; maxPoints?: number }
): StrokeSender {
  const intervalMs = opts?.intervalMs ?? ANNOTATE_SEND_INTERVAL_MS
  const maxPoints = opts?.maxPoints ?? ANNOTATE_MAX_POINTS_PER_MSG
  let buf: AnnotatePoint[] = []
  let meta: { segId: string; tool: AnnotateSegmentTool; color: string } | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastSendAt = 0
  let sentCount = 0

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (!buf.length || !meta) return
    const now = Date.now()
    const wait = intervalMs - (now - lastSendAt)
    if (wait > 0) {
      // 距上次发送不足一窗：保留缓冲，窗口尾补发（稳定 20Hz 上限）
      timer = setTimeout(() => {
        timer = null
        flush()
      }, wait)
      return
    }
    send({ ...meta, points: buf })
    buf = []
    lastSendAt = Date.now()
    sentCount += 1
  }

  return {
    begin(segId, tool, color, firstPoint) {
      clearTimer()
      buf = []
      meta = { segId, tool, color }
      lastSendAt = 0
      // 首点立即发出，让远端尽早起笔
      send({ ...meta, points: [firstPoint] })
      lastSendAt = Date.now()
      sentCount += 1
    },
    addPoint(p) {
      if (!meta) return
      buf.push(p)
      if (buf.length >= maxPoints) {
        flush()
      } else if (timer === null) {
        timer = setTimeout(() => {
          timer = null
          flush()
        }, intervalMs)
      }
    },
    end() {
      // 抬笔必达：剩余缓冲无视限速窗口直接发出（用户抬笔频率远低于 20Hz，
      // 多占一拍桶无妨；若走 flush 的重排分支，meta 置空后定时器触发会丢点）
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (buf.length && meta) {
        send({ ...meta, points: buf })
        buf = []
        lastSendAt = Date.now()
        sentCount += 1
      }
      meta = null
    },
    dispose() {
      clearTimer()
      buf = []
      meta = null
    },
    pendingCount() {
      return buf.length
    },
    sentMsgCount() {
      return sentCount
    },
  }
}
