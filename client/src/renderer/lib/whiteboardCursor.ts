// A2-S2（DES-20261001-01 §3.4）—— 白板协作光标 presence 纯逻辑。
//
// 服务端契约（ridgericetalk server 提交 11ee3bd）：
//   入站 { type: "whiteboard_cursor", payload: { whiteboardId, x, y, action: "move" } }
//        { type: "whiteboard_cursor", payload: { whiteboardId, action: "leave" } }
//   出站 { type: "whiteboard_cursor", payload: { whiteboardId, userId, x, y(仅move), action, ts } }
//        服务端只转发给同白板的其他订阅者（剔除发送者）；退订/断连时代发 leave。
//   限速：whiteboard_cursor 使用独立的 15 msg/s 限速桶；客户端自身按 10Hz（100ms）
//   节流，两者叠加后留有安全余量。

// 发送节流窗口：100ms（10Hz）。服务端桶为 15 msg/s，客户端 10Hz + leave 立发不会触顶。
export const CURSOR_SEND_INTERVAL_MS = 100

// 远端光标显示超时：超过该时长未收到续发（move）即清除，与 typing 指示器同思路。
export const CURSOR_DISPLAY_TIMEOUT_MS = 5000

// 超时清理扫描周期。
export const CURSOR_CLEANUP_INTERVAL_MS = 1000

// 光标配色板：userId 哈希取色，稳定且尽量分散。
export const CURSOR_COLORS = [
  '#e74c3c', '#3498db', '#2ecc71', '#9b59b6',
  '#f39c12', '#1abc9c', '#e67e22', '#5d6d7e',
]

export type CursorAction = 'move' | 'leave'

// 组件侧注入的发送回调：x/y 仅 move 有意义，leave 时组件忽略坐标、
// 只发 { whiteboardId, action: "leave" }（服务端契约：y 仅 move）。
export type CursorSendFn = (x: number, y: number, action: CursorAction) => void

export interface CursorThrottleController {
  // 记录一次移动；空闲时立即发出（leading），节流窗口内的后续移动合并为最新坐标，
  // 窗口到期时补发（trailing），保证最终位置必达。
  move(x: number, y: number): void
  // 立即发出待发的 move（若有）并结束节流链。
  flush(): void
  // 立即发出 leave 并清空待发/定时器；后续 move 会重新开启新窗口。
  leave(): void
  // 清空定时器与待发消息，不再发出任何内容（用于卸载等无需再发的场景）。
  dispose(): void
  // 是否还有未发出的 move（测试辅助）。
  hasPendingMove(): boolean
}

// 前导 + 尾随节流器：首拍立即发，窗口内合并，窗口尾补发最新位置。
// 与「纯尾随防抖」的差异：持续移动时每窗口至少一次稳定 10Hz，而不是停下才发。
export function createCursorThrottle(send: CursorSendFn, intervalMs: number): CursorThrottleController {
  let pending: { x: number; y: number } | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const tick = () => {
    timer = null
    if (pending) {
      const p = pending
      pending = null
      send(p.x, p.y, 'move')
      // 还有后续移动则延续节流链
      timer = setTimeout(tick, intervalMs)
    }
    // pending 为空：链终止，等待下一次 move 重新以 leading 开启
  }

  return {
    move(x: number, y: number) {
      pending = { x, y }
      if (timer === null) {
        pending = null
        send(x, y, 'move')
        timer = setTimeout(tick, intervalMs)
      }
    },
    flush() {
      clearTimer()
      if (pending) {
        const p = pending
        pending = null
        send(p.x, p.y, 'move')
      }
    },
    leave() {
      clearTimer()
      pending = null
      send(0, 0, 'leave')
    },
    dispose() {
      clearTimer()
      pending = null
    },
    hasPendingMove() {
      return pending !== null
    },
  }
}

// FNV-1a 32 位字符串哈希：同 id 恒同色，不同 id 均匀散布到色板。
export function hashUserId(userId: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < userId.length; i++) {
    h ^= userId.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

// userId → 光标颜色（稳定：同 id 同色；分散：不同 id 尽量异色）。
export function colorForUser(userId: string): string {
  return CURSOR_COLORS[hashUserId(userId) % CURSOR_COLORS.length]
}

// 远端光标：坐标为画布内归一化 [0,1]，ts 为本地收到时刻（毫秒）。
// 不直接信任服务端 ts 做超时判定——避免两端时钟偏差导致误清/常驻。
export interface RemoteCursor {
  x: number
  y: number
  ts: number
}

export type RemoteCursorMap = Map<string, RemoteCursor>

// 剔除超过 timeoutMs 未续发的光标。无变化时返回原引用（避免无谓重渲染）。
export function pruneRemoteCursors(
  cursors: RemoteCursorMap,
  now: number,
  timeoutMs: number = CURSOR_DISPLAY_TIMEOUT_MS
): RemoteCursorMap {
  let changed = false
  for (const [, c] of cursors) {
    if (now - c.ts > timeoutMs) {
      changed = true
      break
    }
  }
  if (!changed) return cursors
  const next: RemoteCursorMap = new Map()
  for (const [id, c] of cursors) {
    if (now - c.ts <= timeoutMs) next.set(id, c)
  }
  return next
}
