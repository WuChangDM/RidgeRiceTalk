/**
 * 斗地主 A2 增强（1.9.6 task-141）：底牌翻明 / 倍数构成 / 结算明细 / 叫分 HUD。
 *
 * 口径（与 RUBRIC 红线 #3「结算数据与 snapshot 不一致」对齐）：
 * - **底牌**：只认服务端 `revealedBottomCards`（叫地主前不下发；地主确定后 3 张）。
 *   叫分阶段只显示牌背，地主确定后显示牌面；字段缺失时**不臆造牌值**，只显示占位文案。
 * - **倍数/得分**：服务端暂不下发倍数与结算明细（A1/task-140 在建）；
 *   组件侧按「炸弹/王炸各 ×2 + 春天/反春 ×2」做**展示口径**推导，
 *   所有映射集中在本文件，A1 合入后只需在这里改成读权威字段。
 *   TODO(A1)：服务端下发 `settlement/scoreDetail` 后，本节推导函数降级为兜底并可删除。
 * - **叫分**：服务端只有 `bid`（0/1/2/3 各人叫一次，最高分当地主；无人叫则重新发牌），
 *   没有独立「抢地主」阶段；UI 用「已叫分」+「当前最高分」表达，不虚构 rob 流程。
 */
import type { DoudizhuPattern } from '@shared/doudizhu-rules'
import type { DoudizhuSeatSnapshot, DoudizhuSettlement } from './doudizhuHud'

export interface DdzCard {
  rank: number
  suit: string
  value: string
}

/** 斗地主底分可选值（与服务端 engine.go ValidateMove bid 的 0..3 校验一致）。 */
export const DDZ_BID_SCORES = [0, 1, 2, 3] as const
/** 叫分阶段超时（与服务端 PlayTimeout=30s 同口径；叫分同样由服务端惰性托管）。 */
export const DDZ_BID_TIMEOUT = 30

/**
 * 读取服务端翻明底牌（地主确定后才有值）。
 * 兼容 camel/snake 命名，抗 A1 字段微调；非法/缺失返回空数组。
 */
export function readRevealedBottomCards(state: unknown): DdzCard[] {
  if (!state || typeof state !== 'object') return []
  const s = state as Record<string, unknown>
  const raw =
    s.revealedBottomCards ??
    s.revealed_bottom_cards ??
    (s.settlement && typeof s.settlement === 'object'
      ? (s.settlement as Record<string, unknown>).revealedBottomCards
      : undefined)
  if (!Array.isArray(raw)) return []
  return raw.filter((c): c is DdzCard => !!c && typeof c === 'object' && typeof (c as DdzCard).rank === 'number')
}

export interface BottomCardsView {
  /** 是否显示牌面（true）/ 牌背（false）/ 完全隐藏（null）。 */
  faceUp: boolean
  cards: DdzCard[]
  /** 无权威底牌时的占位说明（不为空则渲染占位，不渲染牌）。 */
  placeholder: string
}

/**
 * 底牌展示决策：
 * - 叫分阶段（phase=bid）：服务端在「有人叫分」时就会把 landlord 赋给当前最高分者，
 *   所以不能只看 landlord 判断「底牌已并入」；此阶段一律只显示牌背，有 bottomCards 就 3 张牌背，
 *   没有就显示「底牌待定」，绝不提前宣称已并入地主手牌；
 * - 出牌阶段（phase=play）：优先 revealedBottomCards 牌面；缺字段（A1 未合入/异常）显示占位，绝不猜牌。
 */
export function resolveBottomCardsView(input: {
  phase: 'bid' | 'play'
  landlord?: string | null
  bottomCards?: DdzCard[] | null
  revealedBottomCards?: DdzCard[] | null
}): BottomCardsView | null {
  const revealed = Array.isArray(input.revealedBottomCards) ? input.revealedBottomCards : []
  if (input.phase === 'bid') {
    const backs = Array.isArray(input.bottomCards) ? input.bottomCards : []
    if (backs.length === 0) {
      return { faceUp: false, cards: [], placeholder: '底牌待定' }
    }
    return { faceUp: false, cards: backs.slice(0, 3), placeholder: '' }
  }
  const landlordConfirmed = !!input.landlord || input.phase === 'play'
  if (landlordConfirmed && revealed.length > 0) {
    return { faceUp: true, cards: revealed.slice(0, 3), placeholder: '' }
  }
  if (landlordConfirmed) {
    // 服务端会把已取走的底牌从 bottomCards 清空；缺 revealedBottomCards 时只给占位。
    return { faceUp: false, cards: [], placeholder: '底牌已并入地主手牌' }
  }
  const backs = Array.isArray(input.bottomCards) ? input.bottomCards : []
  if (backs.length === 0) return null
  return { faceUp: false, cards: backs.slice(0, 3), placeholder: '' }
}

export interface DdzMultiplierParts {
  /** 总倍数（展示口径）。 */
  total: number
  /** 构成：炸弹次数、王炸次数、春天/反春，按顺序给出。 */
  parts: Array<{ kind: 'bomb' | 'rocket' | 'spring' | 'antiSpring' | 'base'; label: string; factor: number }>
  /** 一行文案，如「炸弹×2 · 王炸×1 · 春天」；无加成时为空串。 */
  text: string
}

/**
 * 倍数构成：底分（叫分）为基准，炸弹/王炸各 ×2，春天/反春再 ×2；封顶 16。
 * 只做展示，不写回服务端。
 */
export function buildMultiplierParts(input: {
  bombs: number
  rockets: number
  spring?: boolean
  antiSpring?: boolean
  cap: number
}): DdzMultiplierParts {
  const cap = Number.isFinite(input.cap) && input.cap > 0 ? Math.floor(input.cap) : 16
  const bombs = Math.max(0, Math.floor(input.bombs || 0))
  const rockets = Math.max(0, Math.floor(input.rockets || 0))
  const parts: DdzMultiplierParts['parts'] = []
  const labels: string[] = []
  if (bombs > 0) {
    parts.push({ kind: 'bomb', label: '炸弹', factor: 2 ** bombs })
    labels.push(`炸弹×${bombs}`)
  }
  if (rockets > 0) {
    parts.push({ kind: 'rocket', label: '王炸', factor: 2 ** rockets })
    labels.push(`王炸×${rockets}`)
  }
  if (input.spring) {
    parts.push({ kind: 'spring', label: '春天', factor: 2 })
    labels.push('春天')
  } else if (input.antiSpring) {
    parts.push({ kind: 'antiSpring', label: '反春', factor: 2 })
    labels.push('反春')
  }
  const rawTotal = parts.reduce((acc, p) => acc * p.factor, 1)
  return { total: Math.min(cap, rawTotal), parts, text: labels.join(' · ') }
}

export interface DdzSeatDelta {
  userId: string
  username: string
  isLandlord: boolean
  /** 本局得分变化（正=赢分，负=输分）；展示口径。 */
  delta: number
  /** 剩余手牌数（结算展示用）。 */
  count: number
}

/**
 * 结算得分明细：地主对两家农民各计一份。
 * - 地主赢：地主 +2×score，两农民各 -score；
 * - 农民赢：地主 -2×score，两农民各 +score。
 */
export function buildSettlementDeltas(input: {
  winnerId: string | null
  landlordId: string | null
  score: number
  seats: Array<{ userId: string; username: string; count: number; isLandlord: boolean }>
}): DdzSeatDelta[] {
  const score = Number.isFinite(input.score) ? Math.max(0, Math.floor(input.score)) : 0
  const landlordWon = !!input.winnerId && input.winnerId === input.landlordId
  return input.seats.map((s) => {
    if (s.isLandlord) return { ...s, delta: (landlordWon ? 1 : -1) * score * 2 }
    return { ...s, delta: (landlordWon ? -1 : 1) * score }
  })
}

export interface DdzBidHud {
  /** 当前最高有效叫分（0=还没人叫）。 */
  highest: number
  /** 各座位叫分文案（未叫为空串）。 */
  bySeat: Record<string, string>
  /** 是否还有座位未叫。 */
  pending: number
}

/** 叫分 HUD：把服务端 `bids`（uid→0..3）整理成「最高分 + 各家叫分」。 */
export function buildBidHud(input: {
  bids?: Record<string, number> | null
  players?: string[] | null
}): DdzBidHud {
  const bids = input.bids && typeof input.bids === 'object' ? input.bids : {}
  const players = Array.isArray(input.players) ? input.players : Object.keys(bids)
  let highest = 0
  const bySeat: Record<string, string> = {}
  for (const uid of players) {
    const score = bids[uid]
    if (typeof score !== 'number') continue
    bySeat[uid] = score > 0 ? `叫${score}分` : '不叫'
    if (score > highest) highest = score
  }
  const pending = players.filter((uid) => typeof bids[uid] !== 'number').length
  return { highest, bySeat, pending }
}

/** 牌型胶囊映射（A2 用；kind 以 shared/doudizhu-rules 为准）→ 中文名与是否高亮。 */
export function ddzPatternLabel(pattern: DoudizhuPattern | null | undefined): string {
  if (!pattern) return ''
  const map: Record<string, string> = {
    solo: '单张',
    pair: '对子',
    trio: '三张',
    trioWithSolo: '三带一',
    trioWithPair: '三带二',
    chain: '顺子',
    pairsChain: '连对',
    airplane: '飞机',
    airplaneWithSolos: '飞机带翅膀',
    airplaneWithPairs: '飞机带对',
    bomb: '炸弹',
    rocket: '王炸',
    fourWithDualSolo: '四带二',
    fourWithDualPair: '四带两对',
  }
  return map[pattern.kind] || ''
}

/** 超时托管提示：轮到自己且剩余秒数 ≤ 阈值时提示「超时将自动托管」。 */
export function shouldShowTimeoutHint(secondsLeft: number | null, threshold = 10): boolean {
  return secondsLeft != null && secondsLeft > 0 && secondsLeft <= threshold
}

/** 叫分按钮是否可选：不得超过当前最高分（0=不叫永远可选）。 */
export function canBidScore(score: number, highest: number): boolean {
  if (score === 0) return true
  return score > highest
}

/** A1/task-140 权威结算块（契约 tests/deploy-window/doudizhu-state-契约.md）。 */
export interface DdzHandResult {
  winnerId: string
  winnerRole: string
  landlordId: string
  baseScore: number
  bombs: number
  rockets: number
  spring: boolean
  antiSpring: boolean
  multiplier: number
  score: number
  deltas: Record<string, number>
  authoritative: boolean
}

const numOf = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** 读服务端权威 handResult；关键字段缺失/类型不对直接返回 null（不半信半疑地渲染）。 */
export function readHandResult(state: unknown): DdzHandResult | null {
  const raw = (state as { handResult?: unknown } | null | undefined)?.handResult
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const winnerId = typeof r.winnerId === 'string' ? r.winnerId : ''
  const landlordId = typeof r.landlordId === 'string' ? r.landlordId : ''
  const score = numOf(r.score)
  const multiplier = numOf(r.multiplier)
  if (!winnerId || !landlordId || score === null || multiplier === null) return null
  const deltas = r.deltas && typeof r.deltas === 'object' ? (r.deltas as Record<string, number>) : {}
  return {
    winnerId,
    winnerRole: typeof r.winnerRole === 'string' ? r.winnerRole : '',
    landlordId,
    baseScore: numOf(r.baseScore) ?? 0,
    bombs: numOf(r.bombs) ?? 0,
    rockets: numOf(r.rockets) ?? 0,
    spring: r.spring === true,
    antiSpring: r.antiSpring === true,
    multiplier,
    score,
    deltas,
    authoritative: r.authoritative !== false,
  }
}

/** 读服务端权威炸弹/王炸/倍数；缺失返回 null，供 HUD 回退本地展示推导。 */
export function readAuthoritativeStats(state: unknown): {
  bombs: number | null
  rockets: number | null
  multiplier: number | null
} {
  const s = (state ?? {}) as Record<string, unknown>
  return { bombs: numOf(s.bombs), rockets: numOf(s.rockets), multiplier: numOf(s.multiplier) }
}

/** 用权威 handResult 构造结算视图（与 buildDoudizhuSettlement 同形，组件无差别渲染）。 */
export function buildSettlementFromHandResult(input: {
  handResult: DdzHandResult
  userId: string
  seats: DoudizhuSeatSnapshot[]
}): DoudizhuSettlement {
  const hr = input.handResult
  return {
    win: hr.winnerId === input.userId,
    spring: hr.spring,
    antiSpring: hr.antiSpring,
    baseScore: Math.max(0, Math.floor(hr.baseScore)),
    multiplier: Math.max(1, Math.floor(hr.multiplier)),
    finalMultiplier: Math.max(1, Math.floor(hr.multiplier)),
    score: Math.max(0, Math.floor(hr.score)),
    title: hr.winnerId === input.userId ? '你赢了' : '你输了',
    reason: hr.spring ? '春天 ×2' : hr.antiSpring ? '反春 ×2' : '',
    seats: input.seats,
  }
}

/** 权威 deltas → 按座位顺序输出（缺失座位记 0）。 */
export function applyHandResultDeltas(
  deltas: Record<string, number> | null | undefined,
  seats: DoudizhuSeatSnapshot[],
): DdzSeatDelta[] {
  if (!deltas) return []
  return seats.map((s) => ({ ...s, delta: numOf(deltas[s.userId]) ?? 0 }))
}

/** A3-a（task-156）：花色固定序（同点数时用于稳定降序排列，主流斗地主习惯）。 */
export const DDZ_SUIT_ORDER: Record<string, number> = { '♠': 0, '♥': 1, '♣': 2, '♦': 3, joker: 4 }

export function ddzSuitOrder(suit: string): number {
  const order = DDZ_SUIT_ORDER[suit]
  return typeof order === 'number' ? order : 9
}

/** 手牌降序：点数大在前；同点数按花色固定序；完全相同时保持原相对顺序（稳定）。 */
export function sortDdzHandDesc<T extends { rank: number; suit: string }>(cards: readonly T[]): T[] {
  return cards
    .map((card, index) => ({ card, index }))
    .sort((a, b) => b.card.rank - a.card.rank || ddzSuitOrder(a.card.suit) - ddzSuitOrder(b.card.suit) || a.index - b.index)
    .map((entry) => entry.card)
}

export interface DdzHandRect {
  index: number
  left: number
  top: number
  right: number
  bottom: number
}

/** 拖拽框选：返回与框相交（含部分相交）的手牌下标，按手牌顺序升序。 */
export function selectHandIndicesInMarquee(
  rects: readonly DdzHandRect[],
  marquee: { left: number; top: number; right: number; bottom: number },
): number[] {
  const left = Math.min(marquee.left, marquee.right)
  const right = Math.max(marquee.left, marquee.right)
  const top = Math.min(marquee.top, marquee.bottom)
  const bottom = Math.max(marquee.top, marquee.bottom)
  return rects
    .filter((r) => r.right >= left && r.left <= right && r.bottom >= top && r.top <= bottom)
    .map((r) => r.index)
    .sort((a, b) => a - b)
}
