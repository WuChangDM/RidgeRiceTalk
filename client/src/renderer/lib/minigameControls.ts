// 联机棋类「悔棋 / 求和 / 认输」的客户端状态机（纯逻辑，便于单测）。
//
// 服务端契约（1.9.4 task-122，`POST /api/v1/minigames/action`）：
// - 动作：`resign` / `draw_offer|draw_accept|draw_reject` / `undo_request|undo_accept|undo_reject`；
// - 广播 `eventType = body.Action`（公开信息游戏另带权威 `state`），终局走 `game_ended`/`player_left`；
// - 求和 60s 无响应视为拒绝（服务端惰性清理）；悔棋无超时；每局最多成功 3 次；
// - 任一方落子成功会自动清掉挂起的 draw/undo → 客户端收到 `play`/`move_made` 必须收起确认条与等待态；
// - 悔棋只能由「上一手落子方」发起（撤回自己那一手），由当前回合方确认。
//
// 权威 state 里与控制在关的字段：`pendingDraw`/`pendingUndo`（`{from, at}`，at 为 unix 秒）、
// `undoCount`、`endReason`（`resign` / `draw_agreed`）。

/** 主进程 WS 事件转发到 renderer 的自定义事件名（App.tsx 派发，棋类组件订阅）。 */
export const MINIGAME_CONTROL_EVENT = 'rrt:minigame_event'

/** 求和请求有效期，与服务端 `util.DrawOfferTTLSeconds` 对齐。 */
export const DRAW_OFFER_TTL_MS = 60_000

/** 每局最多成功的悔棋次数，与服务端 `util.MaxUndoPerGame` 对齐。 */
export const MAX_UNDO_PER_GAME = 3

export type ControlKind = 'draw' | 'undo'
export type ControlActionKind = ControlKind | 'resign'

export interface PendingRequest {
  kind: ControlKind
  /** 发起人 userId：自己发起 = 等待对手响应；对手发起 = 需要我同意/拒绝。 */
  fromUserId: string
  /** 求和请求的过期时间戳（ms）；悔棋不设超时 → null。 */
  expiresAt: number | null
}

export interface ControlState {
  /** 挂起的请求：同一时刻最多一条（服务端也拒绝并发请求）。 */
  pending: PendingRequest | null
  /** 正在提交的动作（按钮 loading，防重复提交）。 */
  loading: ControlActionKind | null
  /** 本局已成功悔棋次数（对齐服务端 `undoCount`）。 */
  undoUsed: number
}

export interface MinigameControlEvent {
  gameId?: string
  eventType?: string
  playerId?: string
  username?: string
  data?: unknown
  state?: unknown
}

export function initialControlState(): ControlState {
  return { pending: null, loading: null, undoUsed: 0 }
}

/** 发起请求：先落等待态（loading + pending），请求返回后再收 loading。 */
export function beginRequest(
  state: ControlState,
  kind: ControlActionKind,
  fromUserId: string,
  now: number,
): ControlState {
  if (kind === 'resign') {
    // 认输没有「等待对手响应」阶段：服务端直接结算，只有 loading。
    return { ...state, loading: 'resign', pending: null }
  }
  return {
    ...state,
    loading: kind,
    pending: {
      kind,
      fromUserId,
      expiresAt: kind === 'draw' ? now + DRAW_OFFER_TTL_MS : null,
    },
  }
}

/** 请求提交成功：收 loading，保留 pending（等待对手响应）。 */
export function finishRequest(state: ControlState): ControlState {
  return state.loading ? { ...state, loading: null } : state
}

/** 请求失败：收 loading，并丢弃乐观写入的 pending（服务端并未接受）。 */
export function abortRequest(state: ControlState): ControlState {
  return { ...state, loading: null, pending: null }
}

/** 求和/悔棋请求的 action 名。 */
export function requestAction(kind: ControlActionKind): string {
  if (kind === 'resign') return 'resign'
  return kind === 'draw' ? 'draw_offer' : 'undo_request'
}

/** 响应请求的 action 名。 */
export function responseAction(kind: ControlKind, accept: boolean): string {
  if (kind === 'draw') return accept ? 'draw_accept' : 'draw_reject'
  return accept ? 'undo_accept' : 'undo_reject'
}

/**
 * 归并一条对局广播事件。
 *
 * 关键语义：`move_made`/`play` 一律清空挂起态——服务端在任何一方落子成功时会
 * 自动清掉 pendingDraw/pendingUndo，客户端确认条必须同步收起，否则会留下
 * 一条永远等不到响应的「幽灵请求」。
 */
export function reduceControlEvent(state: ControlState, ev: MinigameControlEvent, now: number): ControlState {
  const eventType = ev?.eventType || ''
  const playerId = ev?.playerId || ''
  switch (eventType) {
    case 'draw_offer':
    case 'undo_request': {
      const kind: ControlKind = eventType === 'draw_offer' ? 'draw' : 'undo'
      const same =
        state.pending !== null && state.pending.kind === kind && state.pending.fromUserId === playerId
      // 自己的请求回声（也走广播）：只收 loading，不重建 pending 的过期时间。
      if (same) return state.loading ? finishRequest(state) : state
      return {
        ...state,
        loading: null,
        pending: {
          kind,
          fromUserId: playerId,
          expiresAt: kind === 'draw' ? now + DRAW_OFFER_TTL_MS : null,
        },
      }
    }
    case 'draw_accept':
    case 'draw_reject':
    case 'undo_reject':
      return { ...state, pending: null, loading: null }
    case 'undo_accept':
      // 接受后服务端 undoCount+1（每局上限 3 次），本地同步累加以便按钮立即灰掉。
      return {
        pending: null,
        loading: null,
        undoUsed: Math.min(MAX_UNDO_PER_GAME, state.undoUsed + 1),
      }
    case 'move_made':
    case 'play':
      return { ...state, pending: null, loading: null }
    case 'resign':
    case 'game_ended':
    case 'player_left':
      return { ...state, pending: null, loading: null }
    case 'game_start':
    case 'game_restart':
      // 新一局：悔棋次数清零。
      return initialControlState()
    default:
      return state
  }
}

/** 求和倒计时：到期清空挂起态（服务端惰性清理，客户端先收起确认条）。 */
export function expirePendingDraw(state: ControlState, now: number): ControlState {
  const pending = state.pending
  if (!pending || pending.expiresAt == null || pending.expiresAt > now) return state
  return { ...state, pending: null }
}

/** 剩余毫秒（无挂起/无超时 → null）。 */
export function pendingCountdownMs(pending: PendingRequest | null, now: number): number | null {
  if (!pending || pending.expiresAt == null) return null
  return Math.max(0, pending.expiresAt - now)
}

/** 剩余秒数（面板展示用，向上取整）。 */
export function countdownSeconds(ms: number | null): number | null {
  if (ms == null) return null
  return Math.ceil(ms / 1000)
}

function offerOf(raw: unknown): { from: string; at: number } | null {
  if (!raw || typeof raw !== 'object') return null
  const map = raw as Record<string, unknown>
  const from = typeof map.from === 'string' ? map.from : ''
  const at = typeof map.at === 'number' ? map.at : 0
  if (!from) return null
  return { from, at }
}

/** 从权威 state 归一化挂起请求（`pendingUndo` 优先，同一时刻只允许一条）。 */
export function pendingFromServerState(serverState: unknown, now: number): PendingRequest | null {
  if (!serverState || typeof serverState !== 'object') return null
  const server = serverState as Record<string, unknown>
  const undo = offerOf(server.pendingUndo)
  if (undo) return { kind: 'undo', fromUserId: undo.from, expiresAt: null }
  const draw = offerOf(server.pendingDraw)
  if (draw) {
    const expiresAt = draw.at > 0 ? draw.at * 1000 + DRAW_OFFER_TTL_MS : now + DRAW_OFFER_TTL_MS
    // 服务端只在「下一次动作」时才惰性清理过期请求：本地先按已拒绝处理，避免确认条常驻。
    if (expiresAt <= now) return null
    return { kind: 'draw', fromUserId: draw.from, expiresAt }
  }
  return null
}

function samePending(a: PendingRequest | null, b: PendingRequest | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.kind === b.kind && a.fromUserId === b.fromUserId && a.expiresAt === b.expiresAt
}

/**
 * 用权威 state 对账挂起态与悔棋次数（断线/漏事件/刷新后自愈）。
 *
 * `loading` 非空时不改写 pending：请求刚发出、服务端 state 还没落库，
 * 此时按服务器旧 state 清 pending 会把刚点出的等待态闪掉。
 */
export function syncFromServerState(state: ControlState, serverState: unknown, now: number): ControlState {
  if (!serverState || typeof serverState !== 'object') return state
  const server = serverState as Record<string, unknown>
  const rawCount = server.undoCount
  const undoUsed =
    typeof rawCount === 'number'
      ? Math.max(state.undoUsed, Math.min(MAX_UNDO_PER_GAME, Math.trunc(rawCount)))
      : state.undoUsed
  const pending = state.loading ? state.pending : pendingFromServerState(serverState, now)
  if (undoUsed === state.undoUsed && samePending(pending, state.pending)) return state
  return { ...state, undoUsed, pending }
}

export interface AvailabilityInput {
  /** 联机对局且非观战：false 时三个按钮都不渲染（本地模式不显示）。 */
  active: boolean
  /** 对局已结束（winner/draw 有值）。 */
  ended: boolean
  /** 本局是否已有落子（无历史时服务端返回 MINIGAME_NO_MOVE_TO_UNDO）。 */
  hasMove: boolean
  /** 我是不是「上一手落子方」（服务端对 undo_request 的硬校验）。 */
  isLastMover: boolean
  myUserId: string
  pending: PendingRequest | null
  loading: ControlActionKind | null
  undoUsed: number
}

export interface Availability {
  enabled: boolean
  /** 置灰原因/操作说明，作为按钮 title，避免用户对着灰按钮猜。 */
  hint: string
}

/** 三个控制按钮的可用性判定（纯函数，便于覆盖「超限/非上一步落子方/挂起请求」）。 */
export function controlAvailability(kind: ControlActionKind, input: AvailabilityInput): Availability {
  if (!input.active) return { enabled: false, hint: '仅在联机对局中可用' }
  if (input.ended) return { enabled: false, hint: '本局已结束' }
  if (input.loading) return { enabled: false, hint: '正在提交，请稍候…' }
  const pending = input.pending
  if (pending) {
    if (pending.fromUserId && pending.fromUserId === input.myUserId) {
      return {
        enabled: false,
        hint: pending.kind === 'undo' ? '悔棋请求已发送，等待对手确认' : '求和请求已发送，等待对手响应',
      }
    }
    return { enabled: false, hint: '对手有一条待处理的请求，请先同意或拒绝' }
  }
  if (kind === 'undo') {
    if (!input.hasMove) return { enabled: false, hint: '当前没有可悔的棋步' }
    if (input.undoUsed >= MAX_UNDO_PER_GAME) {
      return { enabled: false, hint: `本局悔棋次数已用完（每局最多 ${MAX_UNDO_PER_GAME} 次）` }
    }
    if (!input.isLastMover) return { enabled: false, hint: '只有上一手落子方可悔棋' }
    return { enabled: true, hint: '悔棋：撤回你上一手，由对手确认' }
  }
  if (kind === 'draw') {
    return { enabled: true, hint: '求和：对手 60 秒内未响应视为拒绝' }
  }
  return { enabled: true, hint: '认输：本局判负，需二次确认' }
}

/**
 * 控制动作错误码 → 展示文案。
 *
 * 服务端只把「5 个专属码」区分开，其余一律 `MINIGAME_INVALID_ACTION`(400)，
 * 且响应 message 已是可直接展示的中文（「已有待处理的请求，请等待对手响应」
 * 「不能响应自己发起的请求」「当前没有待处理的请求」「本局悔棋次数已用完（每局最多 3 次）」），
 * 因此无专属码时直接透传 message。
 */
const CONTROL_ERROR_TEXT: Record<string, string> = {
  MINIGAME_NOT_IN_ROOM: '你不在该对局房间中',
  MINIGAME_GAME_ALREADY_ENDED: '本局已结束',
  MINIGAME_NO_MOVE_TO_UNDO: '当前没有可悔的棋步',
  MINIGAME_NOTHING_TO_UNDO: '只有上一手落子方可悔棋',
  MINIGAME_NOT_YOUR_TURN: '还没轮到你操作',
}

export function minigameControlErrorText(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === 'string' && CONTROL_ERROR_TEXT[code]) return CONTROL_ERROR_TEXT[code]
  const message = (err as { message?: unknown } | null)?.message
  if (typeof message === 'string' && message.trim()) return message
  return '操作失败，请稍后重试'
}

/** 结算面板「认输」判定：联机取权威 endReason，本地取本地 endReason。 */
export function isResignEnd(serverState: unknown, localReason?: string | null): boolean {
  if (localReason) return localReason === 'resign'
  if (!serverState || typeof serverState !== 'object') return false
  return (serverState as Record<string, unknown>).endReason === 'resign'
}
