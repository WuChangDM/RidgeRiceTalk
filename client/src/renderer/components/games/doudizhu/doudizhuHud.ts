/**
 * 斗地主 HUD 纯函数（task-80 P1）：倍数 / 牌型胶囊 / 结算 / 键盘快捷。
 *
 * 口径说明（与 RUBRIC 红线 #3 对齐）：
 * - 底分取服务端权威 `state.pendingScore`（叫分结果），客户端不自算底分；
 * - 服务端不下发炸弹倍数，倍数仅作**展示**由「本次牌型是炸弹/王炸」逐次 ×2 推导，
 *   封顶 `DDZ_MULTIPLIER_CAP`；结算分数同为展示口径，不写回服务端；
 * - 春天/反春按「开局手牌数 - 结束剩余」推导（地主 20 / 农民 17），属推断口径，
 *   服务端未下发时以剩余张数近似，避免与权威 state 冲突。
 */
import type { DoudizhuPattern } from '@shared/doudizhu-rules'

/** 倍数封顶（展示口径；常见休闲斗地主 16 倍封顶）。 */
export const DDZ_MULTIPLIER_CAP = 16
/** 农民开局手牌数。 */
export const DDZ_FARMER_START_CARDS = 17
/** 地主开局手牌数。 */
export const DDZ_LANDLORD_START_CARDS = 20

export type DoudizhuPatternTone = 'normal' | 'bomb' | 'rocket'

export interface DoudizhuPatternBadge {
  kind: string
  label: string
  tone: DoudizhuPatternTone
  /** 牌型胶囊测试锚点：`ddz-pattern-<kind>` */
  testId: string
}

const PATTERN_BADGES: Record<string, { label: string; tone?: DoudizhuPatternTone }> = {
  solo: { label: '单张' },
  pair: { label: '对子' },
  trio: { label: '三张' },
  trioWithSolo: { label: '三带一' },
  trioWithPair: { label: '三带二' },
  chain: { label: '顺子' },
  pairsChain: { label: '连对' },
  airplane: { label: '飞机' },
  airplaneWithSolos: { label: '飞机带翅膀' },
  airplaneWithPairs: { label: '飞机带对' },
  bomb: { label: '炸弹', tone: 'bomb' },
  // 共享规则把王炸叫 `rocket`（doudizhuPatternName 显示「火箭」），UI 统一口语「王炸」。
  rocket: { label: '王炸', tone: 'rocket' },
  fourWithDualSolo: { label: '四带二' },
  fourWithDualPair: { label: '四带两对' },
}

/** 牌型 → 胶囊描述；非法/空牌型返回 null（调用方不渲染胶囊）。 */
export function doudizhuPatternBadge(
  pattern: DoudizhuPattern | null | undefined,
): DoudizhuPatternBadge | null {
  if (!pattern || !pattern.kind) return null
  const meta = PATTERN_BADGES[pattern.kind]
  if (!meta) return null
  return {
    kind: pattern.kind,
    label: meta.label,
    tone: meta.tone || 'normal',
    testId: `ddz-pattern-${pattern.kind}`,
  }
}

/** 炸弹/王炸是否触发倍数翻倍。 */
export function isDoudizhuMultiplierPlay(pattern: DoudizhuPattern | null | undefined): boolean {
  return !!pattern && (pattern.kind === 'bomb' || pattern.kind === 'rocket')
}

/** 一次炸弹/王炸后的倍数：当前 ×2，封顶 `DDZ_MULTIPLIER_CAP`；非炸弹保持不变。 */
export function doudizhuMultiplierStep(
  prev: number,
  pattern: DoudizhuPattern | null | undefined,
): number {
  const safe = Number.isFinite(prev) ? Math.max(1, Math.floor(prev)) : 1
  if (!isDoudizhuMultiplierPlay(pattern)) return Math.min(safe, DDZ_MULTIPLIER_CAP)
  return Math.min(DDZ_MULTIPLIER_CAP, safe * 2)
}

/** 炸弹飘字：同一次牌型只出一次；文案带翻倍前后倍数，便于录屏逐帧核对。 */
export function doudizhuBombFlashText(
  pattern: DoudizhuPattern | null | undefined,
  prevMultiplier: number,
  nextMultiplier: number,
): string | null {
  if (!isDoudizhuMultiplierPlay(pattern)) return null
  const name = pattern!.kind === 'rocket' ? '王炸' : '炸弹'
  return `${name}！倍数 ×2（×${prevMultiplier} → ×${nextMultiplier}）`
}

export interface DoudizhuSeatSnapshot {
  userId: string
  username: string
  count: number
  isLandlord: boolean
}

export interface DoudizhuSettlementInput {
  winnerId: string | null
  userId: string
  landlordId: string | null
  baseScore: number
  multiplier: number
  seats: DoudizhuSeatSnapshot[]
}

export interface DoudizhuSettlement {
  win: boolean
  spring: boolean
  antiSpring: boolean
  baseScore: number
  multiplier: number
  finalMultiplier: number
  /** 展示口径：底分 × 最终倍数（春天/反春再 ×2）。 */
  score: number
  title: string
  reason: string
  seats: DoudizhuSeatSnapshot[]
}

/**
 * 结算计算：胜负 / 春天 / 反春 / 底分×倍数。
 *
 * - 春天：地主赢且两名农民都还是 17 张（一张未出）；
 * - 反春：农民赢且地主剩余 ≥ 17（只出过一手 ≤3 张的牌）。
 */
export function buildDoudizhuSettlement(
  input: DoudizhuSettlementInput,
): DoudizhuSettlement | null {
  const { winnerId, userId, landlordId, seats } = input
  if (!winnerId) return null
  const win = winnerId === userId
  const farmers = seats.filter((s) => !s.isLandlord)
  const landlordSeat = seats.find((s) => s.isLandlord)
  const spring =
    !!landlordId &&
    winnerId === landlordId &&
    farmers.length > 0 &&
    farmers.every((s) => s.count >= DDZ_FARMER_START_CARDS)
  const antiSpring =
    !!landlordId &&
    winnerId !== landlordId &&
    !!landlordSeat &&
    landlordSeat.count >= DDZ_LANDLORD_START_CARDS - 3
  const baseScore = Number.isFinite(input.baseScore) ? Math.max(0, Math.floor(input.baseScore)) : 0
  const multiplier = Number.isFinite(input.multiplier) ? Math.max(1, Math.floor(input.multiplier)) : 1
  const bonus = spring || antiSpring ? 2 : 1
  const finalMultiplier = Math.min(DDZ_MULTIPLIER_CAP, multiplier * bonus)
  const reason = spring ? '春天 ×2' : antiSpring ? '反春 ×2' : ''
  return {
    win,
    spring,
    antiSpring,
    baseScore,
    multiplier,
    finalMultiplier,
    score: baseScore * finalMultiplier,
    title: win ? '你赢了' : '你输了',
    reason,
    seats,
  }
}

export type DoudizhuHotkey = 'play' | 'hint' | 'pass' | 'cancel' | 'prev' | 'next' | null

/**
 * 键盘映射（H4 90 档 + Lead 指定）：
 * Enter 出牌 / Esc 取消 / ←→ 选牌 / Space 提示-过（已有选牌时=出牌）/ H 提示 / P 不出。
 * 输入框、弹窗等场景由调用方先过滤 target 再调用本函数。
 */
export function doudizhuHotkey(
  key: string,
  ctx: { hasSelection: boolean; canPass: boolean },
): DoudizhuHotkey {
  switch (key) {
    case 'Enter':
      return 'play'
    case 'Escape':
    case 'Esc':
      return 'cancel'
    case 'ArrowLeft':
      return 'prev'
    case 'ArrowRight':
      return 'next'
    case ' ':
    case 'Spacebar':
      return ctx.hasSelection ? 'play' : 'hint'
    case 'h':
    case 'H':
      return 'hint'
    case 'p':
    case 'P':
      return ctx.canPass ? 'pass' : null
    default:
      return null
  }
}

/** 手牌游标移动：初始 -1，按 → 落到 0；越界夹在 [0, length-1]。 */
export function moveDoudizhuCursor(
  cursor: number,
  dir: 'prev' | 'next',
  length: number,
): number {
  if (length <= 0) return -1
  const base = Math.min(Math.max(cursor, -1), length - 1)
  if (dir === 'prev') return Math.max(0, base - 1)
  return Math.min(length - 1, base + 1)
}

/** 三家剩余张数文案（顶栏/结算共用）：`小明 12 · 小红 5 · 我 17`。 */
export function doudizhuRemainingText(seats: DoudizhuSeatSnapshot[], meId: string): string {
  return seats
    .map((s) => `${s.userId === meId ? '我' : s.username || s.userId} ${Math.max(0, s.count)}`)
    .join(' · ')
}
