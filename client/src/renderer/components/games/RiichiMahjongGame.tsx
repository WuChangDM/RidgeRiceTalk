import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Loader2 } from 'lucide-react'
import { minigameAction } from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'
import { refreshMinigameState } from '@stores/minigame/authoritative'
import { playGameAudio } from '@lib/audioManager'
import { sortHandTiles } from '@lib/riichiHand'
// task-79：牌桌拆成 games/riichi/ 下的纯展示组件（牌面/座位卡/牌河/副露/结算/操作条），
// 主组件只负责协议适配与动作提交；动效统一在同目录 riichi.css（组件作用域 + reduce-motion 兜底）。
import './riichi/riichi.css'
import RiichiActionBar from './riichi/RiichiActionBar'
import RiichiMeldRow from './riichi/RiichiMeldRow'
import RiichiRiver from './riichi/RiichiRiver'
import RiichiSeatCard from './riichi/RiichiSeatCard'
import RiichiSettlementPanel from './riichi/RiichiSettlementPanel'
import RiichiTileView from './riichi/RiichiTile'
import { prefersReducedMotion, riichiPalette } from './riichi/riichiTokens'
import { WIND_LABELS, riichiTileLabel } from './riichi/riichiTiles'

export { riichiTileLabel } from './riichi/riichiTiles'
export type { RiichiPalette, RiichiThemeName, RiichiTileSize } from './riichi/riichiTokens'

// 日麻（立直麻将）牌桌 UI —— task-64。
//
// 协议约束（DES-20261030-01 §4–§8 + task-63 服务端实现）：
// 1. `actions` 是唯一事实源：任何局面由 `wall.seed` 固化的牌山 + Deal + fold(actions) 复算，
//    前端不维护第二份「我认为的牌局」，只渲染服务端 GET state 的结果；
// 2. `wall.seed` 固化牌山，同一 seed 重放一致（复盘/测试靠它）；
// 3. 座位 = `players` 数组下标（0=起家，东南西北推进），**开局后顺序不可变**；
// 4. 玩家离开用 `left: true` 标记，**不删数组元素**（删了会让座位错位）；
// 5. 结算信息在独立 `settlement` 字段（对应服务端 `handResult`），不塞进手牌/牌河字段。
//
// 服务端真实视图是 snake_case + 库原生字段（`views[seat].closed_tiles` / `legal_actions` /
// `dora_indicators` / `handResult` …），本组件只吃 UI 类型，中间由 `mapRiichiState()` 适配。
// 注意：玩家视角**不依赖** `snapshot`（服务端计划对玩家剥离 seed/actions，避免作弊），只读 `views[seat]`。

export type RiichiTile = string

export type RiichiActionKind =
  | 'discard'
  | 'riichi'
  | 'chi'
  | 'pon'
  | 'minkan'
  | 'ankan'
  | 'kakan'
  | 'tsumo'
  | 'ron'
  | 'pass'
  | 'rinshan'
  | 'kyushukyuhai'
  | 'handoff'

/** 唯一事实源里的一条动作（DES §4.2；座号即 players 下标）。 */
export interface RiichiAction {
  kind: RiichiActionKind
  seat: number
  tile?: RiichiTile
  tiles?: RiichiTile[]
  called?: RiichiTile
  added?: RiichiTile
}

/** 座位定义：开局后数组顺序不可变，离开只置 `left`。 */
export interface RiichiSeat {
  userId: string
  displayName?: string
  left?: boolean
  isBot?: boolean
}

/** 固化牌山（同 seed 重放一致）。玩家视角可能不含 seed（服务端防作弊会剥离）。 */
export interface RiichiWall {
  seed?: number
  red?: boolean
  remaining?: number
}

export interface RiichiMeld {
  kind: 'chi' | 'pon' | 'minkan' | 'ankan' | 'kakan'
  tiles: RiichiTile[]
  from?: number
  /** 吃/碰/明杠时被叫的那张牌（服务端 `discards[].called_by` 一侧的信息，可缺省） */
  called?: RiichiTile
}

/** 和了/流局结算（服务端权威，前端只展示）。 */
export interface RiichiSettlement {
  kind: 'ron' | 'tsumo' | 'draw'
  winnerSeat?: number | null
  loserSeat?: number | null
  han?: number
  fu?: number
  points?: number
  yaku?: string[]
  deltas?: number[]
}

export interface RiichiMatchInfo {
  type?: 'east' | 'south'
  roundWind?: 'E' | 'S'
  kyoku?: number
  honba?: number
  riichiSticks?: number
  scores?: number[]
  dealerSeat?: number
  finished?: boolean
}

/** 单家公开信息（`views[seat].seats[i]`）。 */
export interface RiichiSeatView {
  seat: number
  discards: RiichiTile[]
  melds: RiichiMeld[]
  concealedCount?: number
  score?: number
  riichi?: boolean
  seatWind?: string
}

/** 渲染用的公开视图（UI 类型，全部 camelCase）。 */
export interface RiichiPublicState {
  game?: 'riichi'
  players?: RiichiSeat[]
  wall?: RiichiWall
  match?: RiichiMatchInfo
  actions?: RiichiAction[]
  legalActions?: RiichiAction[]
  currentPlayer?: string
  status?: string
  hand?: RiichiTile[]
  drawn?: RiichiTile | null
  melds?: RiichiMeld[]
  rivers?: RiichiTile[][]
  dora?: RiichiTile[]
  settlement?: RiichiSettlement | null
  spectator?: boolean
  mySeat?: number
  discardingSeat?: number | null
  seatViews?: RiichiSeatView[]
  handIndex?: number
}

interface RiichiMahjongGameProps {
  /** 返回小游戏大厅（与其它小游戏组件一致的退出契约）。 */
  onExit: () => void
  /** 直接注入 state（测试用；正常路径从 minigame store 读取）。 */
  state?: RiichiPublicState | null
}

// 牌面文案 / 风位文案已抽到 `./riichi/riichiTiles`（task-79 节点 1），此处仅转导出保持既有调用方兼容。

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' ? (value as Record<string, any>) : null
}

/** 兼容服务端 snake_case + 库原生字段，取第一个存在的键。 */
function pick(obj: Record<string, any> | null | undefined, ...keys: string[]): any {
  if (!obj) return undefined
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key]
  }
  return undefined
}

function asActionKind(value: unknown): RiichiActionKind | null {
  const kind = typeof value === 'string' ? value : ''
  switch (kind) {
    case 'discard':
    case 'riichi':
    case 'chi':
    case 'pon':
    case 'minkan':
    case 'ankan':
    case 'kakan':
    case 'tsumo':
    case 'ron':
    case 'pass':
    case 'rinshan':
    case 'kyushukyuhai':
    case 'handoff':
      return kind
    default:
      return null
  }
}

function mapActions(raw: unknown): RiichiAction[] {
  if (!Array.isArray(raw)) return []
  const out: RiichiAction[] = []
  for (const item of raw) {
    const rec = asRecord(item)
    const kind = asActionKind(pick(rec, 'kind', 'action', 'type'))
    if (!kind || !rec) continue
    out.push({
      kind,
      seat: Number(pick(rec, 'seat') ?? 0),
      tile: pick(rec, 'tile') as string | undefined,
      tiles: Array.isArray(pick(rec, 'tiles')) ? (pick(rec, 'tiles') as string[]) : undefined,
      called: pick(rec, 'called', 'calledTile') as string | undefined,
      added: pick(rec, 'added') as string | undefined,
    })
  }
  return out
}

function mapMeldKind(raw: unknown): RiichiMeld['kind'] {
  const kind = typeof raw === 'string' ? raw : ''
  if (kind === 'chi' || kind === 'pon' || kind === 'minkan' || kind === 'ankan' || kind === 'kakan') return kind
  if (kind === 'closed') return 'ankan'
  return 'pon'
}

function mapMelds(raw: unknown): RiichiMeld[] {
  if (!Array.isArray(raw)) return []
  const out: RiichiMeld[] = []
  for (const item of raw) {
    const rec = asRecord(item)
    if (!rec) continue
    const tiles = pick(rec, 'tiles')
    const calledRaw = pick(rec, 'called', 'called_tile')
    out.push({
      kind: mapMeldKind(pick(rec, 'kind', 'type')),
      tiles: Array.isArray(tiles) ? (tiles as string[]) : [],
      from: typeof pick(rec, 'from', 'called_from') === 'number' ? Number(pick(rec, 'from', 'called_from')) : undefined,
      called: typeof calledRaw === 'string' && calledRaw ? calledRaw : undefined,
    })
  }
  return out
}

function mapRiver(raw: unknown): RiichiTile[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const rec = asRecord(item)
      if (!rec) return typeof item === 'string' ? item : null
      return (pick(rec, 'tile') as string | undefined) ?? null
    })
    .filter((tile): tile is string => typeof tile === 'string' && tile.length > 0)
}

function mapSeatViews(raw: unknown): RiichiSeatView[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item, index) => {
    const rec = asRecord(item) ?? {}
    return {
      seat: typeof pick(rec, 'seat') === 'number' ? Number(pick(rec, 'seat')) : index,
      discards: mapRiver(pick(rec, 'discards')),
      melds: mapMelds(pick(rec, 'melds')),
      concealedCount: typeof pick(rec, 'concealed_count', 'concealedCount') === 'number'
        ? Number(pick(rec, 'concealed_count', 'concealedCount'))
        : undefined,
      score: typeof pick(rec, 'score') === 'number' ? Number(pick(rec, 'score')) : undefined,
      riichi: Boolean(pick(rec, 'riichi')),
      seatWind: pick(rec, 'seat_wind', 'seatWind') as string | undefined,
    }
  })
}

function mapMatch(raw: Record<string, any> | null | undefined, fallback?: Record<string, any> | null): RiichiMatchInfo {
  const src = raw ?? fallback ?? null
  const scores = pick(src, 'scores') ?? pick(fallback, 'scores')
  return {
    type: (pick(src, 'matchType', 'match_type') ?? pick(fallback, 'matchType')) as 'east' | 'south' | undefined,
    roundWind: (pick(src, 'roundWind', 'round_wind') ?? pick(fallback, 'round_wind')) as 'E' | 'S' | undefined,
    kyoku: pick(src, 'kyoku') ?? pick(fallback, 'kyoku_number'),
    honba: pick(src, 'honba'),
    riichiSticks: pick(src, 'riichiSticks', 'riichi_sticks') ?? pick(fallback, 'riichi_sticks'),
    scores: Array.isArray(scores) ? (scores as number[]) : undefined,
    dealerSeat: pick(src, 'dealerSeat', 'dealer_seat') ?? pick(fallback, 'dealer_seat'),
    finished: Boolean(pick(src, 'finished')),
  }
}

function mapSettlement(raw: unknown, players: string[]): RiichiSettlement | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const winner = pick(rec, 'winner', 'winnerSeat', 'winner_seat')
  const loser = pick(rec, 'loser', 'loserSeat', 'loser_seat')
  const seatOf = (value: unknown): number | null => {
    if (typeof value === 'number') return value
    if (typeof value === 'string') {
      const index = players.indexOf(value)
      return index >= 0 ? index : null
    }
    return null
  }
  const kindRaw = String(pick(rec, 'kind', 'type') ?? '')
  const deltas = pick(rec, 'deltas')
  const yaku = pick(rec, 'yaku')
  return {
    kind: kindRaw === 'ron' ? 'ron' : kindRaw === 'tsumo' ? 'tsumo' : 'draw',
    winnerSeat: seatOf(winner),
    loserSeat: seatOf(loser),
    han: typeof pick(rec, 'han') === 'number' ? Number(pick(rec, 'han')) : undefined,
    fu: typeof pick(rec, 'fu') === 'number' ? Number(pick(rec, 'fu')) : undefined,
    points: typeof pick(rec, 'points', 'total') === 'number' ? Number(pick(rec, 'points', 'total')) : undefined,
    yaku: Array.isArray(yaku) ? (yaku as string[]) : undefined,
    deltas: Array.isArray(deltas) ? (deltas as number[]) : undefined,
  }
}

/**
 * 把服务端 `GET /minigames/sessions/:id/state` 的 state（已 parse 过的对象）映射为 UI 类型。
 * 只用 `views[seat]`（按座位脱敏）渲染，**不读 snapshot**（服务端后续会剥离 seed/actions）。
 */
export function mapRiichiState(
  raw: unknown,
  options: { userId?: string; playerNames?: Record<string, string> } = {},
): RiichiPublicState | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const idsRaw = pick(rec, 'players')
  const players: string[] = Array.isArray(idsRaw) ? (idsRaw as unknown[]).map((id) => String(id)) : []
  const userId = options.userId || ''
  const mySeat = userId ? players.indexOf(userId) : -1
  const views = pick(rec, 'views')
  const viewList = Array.isArray(views) ? views : []
  const myView = mySeat >= 0 ? asRecord(viewList[mySeat]) : null
  // 旁观者：服务端把观众视角放在顶层 `spectator` 对象里（不是 `views` 数组），只含四方牌河/
  // 宝牌/剩余牌数等公开信息，不含手牌与合法动作。旧实现直接丢弃它 → 观战棋盘全空。
  const spectatorRaw = asRecord(pick(rec, 'spectator'))
  const spectatorView = !myView && spectatorRaw && Array.isArray(pick(spectatorRaw, 'seats')) ? spectatorRaw : null
  const boardView = myView ?? spectatorView
  const spectator = !myView

  const seats: RiichiSeat[] = [0, 1, 2, 3].map((seat) => {
    const id = players[seat] || ''
    return {
      userId: id,
      displayName: options.playerNames?.[id] || (id ? id.slice(0, 8) : '等待玩家'),
      left: Boolean(asRecord(pick(rec, 'left'))?.[seat]) || Boolean(pick(rec, 'left_seats')?.includes?.(seat)),
    }
  })

  const handRaw = pick(myView, 'closed_tiles', 'closedTiles', 'hand')
  const hand = Array.isArray(handRaw) ? (handRaw as string[]) : []
  const drawnRaw = pick(myView, 'drawn')
  const drawn = typeof drawnRaw === 'string' && drawnRaw ? drawnRaw : null
  const doraRaw = pick(boardView, 'dora_indicators', 'doraIndicators', 'dora')
  const dora = Array.isArray(doraRaw) ? (doraRaw as string[]) : []

  const seatViews = mapSeatViews(pick(boardView, 'seats'))
  const rivers: RiichiTile[][] = [0, 1, 2, 3].map((seat) => {
    const fromSeatView = seatViews.find((sv) => sv.seat === seat)
    return fromSeatView ? fromSeatView.discards : []
  })

  const matchRaw = pick(boardView, 'match')
  const match = mapMatch(matchRaw, rec)
  // task-85：供托以服务端权威字段 `riichi_sticks` 为准。`match.riichiSticks` 在立直后常仍为 0，
  // 直接读它会出现「立直徽标已亮、供托却显示 0」的矛盾（task-76 截图证据）。
  // 局数/本场/供托以「当前手 view」的权威字段为准，match（整场累计）只作兜底（task-85）。
  const authoritativeSticks = pick(boardView, 'riichi_sticks', 'riichiSticks') ?? pick(rec, 'riichi_sticks')
  if (typeof authoritativeSticks === 'number') match.riichiSticks = authoritativeSticks
  const viewKyoku = pick(boardView, 'kyoku_number', 'kyokuNumber')
  if (typeof viewKyoku === 'number') match.kyoku = viewKyoku
  const viewHonba = pick(boardView, 'honba')
  if (typeof viewHonba === 'number') match.honba = viewHonba
  const viewRoundWind = pick(boardView, 'round_wind', 'roundWind')
  if (typeof viewRoundWind === 'string') match.roundWind = viewRoundWind === 'S' ? 'S' : 'E'
  const settlementRaw = pick(boardView, 'handResult', 'hand_result')
  const settlement = mapSettlement(settlementRaw, players)

  // 玩家视角**不读 snapshot**（服务端后续会对玩家剥离 seed/actions 防作弊），只读 views[seat]。
  const remaining = pick(boardView, 'remaining_draws', 'remainingDraws')

  return {
    game: 'riichi',
    players: seats,
    wall: {
      seed: typeof pick(rec, 'seed') === 'number' ? Number(pick(rec, 'seed')) : undefined,
      remaining: typeof remaining === 'number' ? remaining : undefined,
    },
    match,
    actions: mapActions(pick(rec, 'actions')),
    legalActions: mapActions(pick(myView, 'legal_actions', 'legalActions')),
    currentPlayer: pick(rec, 'currentPlayer', 'current_player') as string | undefined,
    status: pick(rec, 'status') as string | undefined,
    hand,
    drawn,
    melds: mapMelds(pick(myView, 'melds')),
    rivers,
    dora,
    settlement,
    spectator,
    mySeat: mySeat >= 0 ? mySeat : undefined,
    discardingSeat: typeof pick(boardView, 'discarding_seat', 'discardingSeat') === 'number'
      ? Number(pick(boardView, 'discarding_seat', 'discardingSeat'))
      : null,
    seatViews,
    handIndex: pick(boardView, 'handIndex', 'hand_index'),
  }
}

/** 空牌桌的占位 state（未连服务端 / 服务端还没下发时）。 */
function buildSkeletonState(): Required<Pick<RiichiPublicState, 'players' | 'wall' | 'match' | 'hand' | 'drawn' | 'rivers' | 'dora' | 'actions'>> & RiichiPublicState {
  return {
    game: 'riichi',
    players: [0, 1, 2, 3].map((i) => ({ userId: '', displayName: '等待玩家', left: false })),
    wall: { seed: 0, remaining: 70 },
    match: { type: 'east', roundWind: 'E', kyoku: 1, honba: 0, riichiSticks: 0, scores: [25000, 25000, 25000, 25000], dealerSeat: 0, finished: false },
    actions: [],
    hand: ['1m', '2m', '3m', '5m', '6m', '7m', '1p', '4p', '7p', '2s', '3s', '4s', '6z'],
    drawn: null,
    rivers: [[], [], [], []],
    dora: [],
    settlement: null,
  }
}

/** 结算 → 音效事件（task-78 音效映射，见 assets/sounds/games/manifest.json）。 */
function playSettlementSound(settlement: RiichiSettlement | null): void {
  const kind = settlement?.kind
  if (kind) void playGameAudio('riichi.score')
  if (kind === 'ron') { void playGameAudio('riichi.ron'); return }
  if (kind === 'tsumo') { void playGameAudio('riichi.win'); return }
  if (kind === 'draw') { void playGameAudio('riichi.draw-game'); return }
}

function settlementKindToEvent(settlement: RiichiSettlement | null): 'riichi.win' | 'riichi.ron' | 'riichi.draw-game' {
  if (!settlement) return 'riichi.draw-game'
  if (settlement.kind === 'ron') return 'riichi.ron'
  if (settlement.kind === 'tsumo') return 'riichi.win'
  return 'riichi.draw-game'
}

const ACTION_BUTTONS: Array<{ kind: RiichiActionKind; label: string }> = [  { kind: 'chi', label: '吃' },
  { kind: 'pon', label: '碰' },
  { kind: 'minkan', label: '杠' },
  { kind: 'riichi', label: '立直' },
  { kind: 'tsumo', label: '和' },
  { kind: 'pass', label: '过' },
]

function tileStyle(highlight = false) {
  return {
    width: 34,
    height: 46,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 6,
    border: `1px solid ${highlight ? 'var(--accent)' : 'var(--border)'}`,
    background: highlight ? 'var(--accent-soft)' : 'var(--bg-secondary)',
    color: 'var(--text-primary)',
    fontSize: 14,
    fontWeight: 600,
    userSelect: 'none' as const,
  }
}

export default function RiichiMahjongGame({ onExit, state }: RiichiMahjongGameProps) {
  const user = useAuthStore((s) => s.user)
  const session = useMinigameStore((s) => s.currentSession)
  const gameState = useMinigameStore((s) => s.gameState)
  const storePlayers = useMinigameStore((s) => s.players)
  const myRole = useMinigameStore((s) => s.myRole)
  const [selectedTile, setSelectedTile] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [dismissedSettlement, setDismissedSettlement] = useState('')

  const playerNames = useMemo(() => {
    const map: Record<string, string> = {}
    for (const player of storePlayers || []) {
      if (player?.userId) map[player.userId] = player.username || player.userId
    }
    return map
  }, [storePlayers])

  // 注入 state（测试）优先；否则由服务端 state 映射（玩家视角只读 views[seat]）。
  const mapped = useMemo(() => {
    if (state) return state
    if (!gameState) return null
    if (asRecord(gameState)?.game !== 'riichi' && !asRecord(gameState)?.views) return null
    return mapRiichiState(gameState, { userId: user?.id, playerNames })
  }, [state, gameState, user?.id, playerNames])

  const view = mapped ?? buildSkeletonState()
  const sessionId = session?.sessionId
  const isSpectator = !!view.spectator || myRole === 'spectator'
  const playing = !!sessionId && !!mapped

  // 进入牌桌/切会话时拉一次权威 state（轮询与 WS 广播由面板层兜底）。
  useEffect(() => {
    if (!sessionId) return
    void refreshMinigameState(sessionId)
  }, [sessionId])

  const mySeat = view.mySeat ?? (user?.id ? (view.players || []).findIndex((p) => p.userId === user.id) : -1)
  const legalKinds = useMemo(() => new Set((view.legalActions || []).map((action) => action.kind)), [view.legalActions])
  const canDiscard = !isSpectator && playing && (legalKinds.has('discard') || view.discardingSeat === mySeat)

  const submitAction = useCallback(
    async (kind: RiichiActionKind, payload: Record<string, unknown>) => {
      if (!sessionId || busy) return
      setBusy(true)
      setActionError(null)
      try {
        await minigameAction(sessionId, kind, payload)
        await refreshMinigameState(sessionId)
      } catch (error: any) {
        const message = error?.message || String(error)
        setActionError(message === 'MINIGAME_INVALID_ACTION' ? '该动作当前不可用（局面已变化，已刷新）' : message)
        // 失败后主动刷新，避免渲染过期局面
        await refreshMinigameState(sessionId)
      } finally {
        setBusy(false)
      }
    },
    [sessionId, busy],
  )

  const handleDiscard = useCallback(
    (tile: string) => {
      if (!canDiscard) return
      setSelectedTile(tile)
      void submitAction('discard', { tile })
    },
    [canDiscard, submitAction],
  )

  const handleActionButton = useCallback(
    (kind: RiichiActionKind) => {
      const options = (view.legalActions || []).filter((action) => action.kind === kind)
      const option = options[0]
      if (!option) return
      const payload: Record<string, unknown> = {}
      if (kind === 'discard' || kind === 'riichi') {
        const tile = selectedTile || option.tile || (view.hand || [])[0]
        if (!tile) return
        payload.tile = tile
      } else if (kind === 'chi' || kind === 'pon' || kind === 'minkan') {
        payload.tiles = option.tiles
        if (option.called) payload.called = option.called
      } else if (kind === 'ankan' || kind === 'kakan') {
        if (option.tile) payload.tile = option.tile
        if (option.added) payload.added = option.added
      }
      void submitAction(kind, payload)
    },
    [view.legalActions, view.hand, selectedTile, submitAction],
  )

  // 键盘操作（rubric H3）：Enter 出牌、Esc 取消选中、←/→ 在 13 张手牌间移动。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!canDiscard) return
      const tiles = view.hand ?? []
      if (event.key === 'Enter' && selectedTile) {
        event.preventDefault()
        void handleDiscard(selectedTile)
        return
      }
      if (event.key === 'Escape') {
        setSelectedTile(null)
        return
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        if (tiles.length === 0) return
        event.preventDefault()
        const current = selectedTile ? tiles.indexOf(selectedTile) : -1
        const delta = event.key === 'ArrowRight' ? 1 : -1
        const next = (current + delta + tiles.length) % tiles.length
        setSelectedTile(tiles[next])
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [canDiscard, selectedTile, view.hand, handleDiscard])

  const players = view.players ?? []
  const match = view.match ?? {}
  const scores = match.scores ?? [25000, 25000, 25000, 25000]
  const dealerSeat = match.dealerSeat ?? 0
  const hand = view.spectator ? [] : sortHandTiles(view.hand ?? [])
  const rivers = view.rivers ?? [[], [], [], []]
  const dora = view.dora ?? []
  const settlement = view.settlement ?? null
  // 1.9.6 P2-3：自家立直后在桌面（手牌右侧）横置一根立直棒；无立直不占位。
  // 数量按「本家 seatView.riichi」判定：一手内每家最多立直一次，故只用 0/1，不伪造供托总数。
  const selfRiichi = mySeat >= 0 && !!view.seatViews?.find((sv) => sv.seat === mySeat)?.riichi

  // ---- 音效（task-78）：只根据「服务端权威局面」的变化发声，不猜动作结果 ----
  // 事件 key 见 assets/sounds/games/manifest.json；playGameAudio 内部去重（同 key 200ms）+ 并发上限 + 失败静默。
  const sfxStateRef = useRef<{
    discards: number
    melds: number
    riichiSeats: number
    drawn: string | null
    settlementKey: string
    myTurn: boolean
  } | null>(null)
  useEffect(() => {
    const discards = rivers.reduce((sum, river) => sum + (river?.length ?? 0), 0)
    const melds = (view.melds ?? []).length
    const riichiSeats = (view.seatViews ?? []).filter((seat) => seat.riichi).length
    const settlementKey = settlement ? `${settlement.kind}:${settlement.winnerSeat ?? -1}` : ''
    const myTurn = !isSpectator && (view.legalActions?.length ?? 0) > 0
    const prev = sfxStateRef.current
    if (!prev) {
      // 首帧（进场/恢复）：配牌或进行中的局面给一次开局音，不逐项补播历史事件。
      if (discards > 0 || hand.length > 0) void playGameAudio('riichi.deal')
      if (riichiSeats > 0) void playGameAudio('riichi.riichi')
      if (settlementKey) playSettlementSound(settlement)
    } else {
      if (discards > prev.discards) void playGameAudio('riichi.discard')
      if (melds > prev.melds) void playGameAudio('riichi.call')
      if (riichiSeats > prev.riichiSeats) {
        void playGameAudio('riichi.riichi')
        void playGameAudio('riichi.riichi-stick')
      }
      if (view.drawn && view.drawn !== prev.drawn && discards === prev.discards) void playGameAudio('riichi.draw')
      if (settlementKey && settlementKey !== prev.settlementKey) {
        playSettlementSound(settlement)
      }
      if (myTurn && !prev.myTurn) void playGameAudio('riichi.turn')
    }
    sfxStateRef.current = {
      discards,
      melds,
      riichiSeats,
      drawn: view.drawn ?? null,
      settlementKey,
      myTurn,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, isSpectator])

  // riichi.warn：本人回合 8s 未出牌（服务端无倒计时字段，用等待时长近似，口径见 CHANGELOG）。
  useEffect(() => {
    const myTurn = !isSpectator && (view.legalActions?.length ?? 0) > 0
    if (!myTurn) return
    const timer = window.setTimeout(() => { void playGameAudio('riichi.warn') }, 8000)
    return () => window.clearTimeout(timer)
  }, [view.legalActions, isSpectator])

  const roundLabel = `${match.roundWind === 'S' ? '南' : '东'}${match.kyoku ?? 1}局 · ${match.honba ?? 0}本场`
  // 未连会话，或服务端明确还没进入 playing、且尚无结算时，显示「等待开局」。
  const waiting = !playing || (view.status !== 'playing' && !settlement)
  const theme = useAuthStore((s) => s.theme)
  const palette = riichiPalette(theme)
  const hint = actionsHint(playing, isSpectator, legalKinds.size, actionError)
  const settlementKey = settlement ? `${settlement.kind}:${settlement.winnerSeat ?? -1}` : ''
  const visibleSettlement = settlement && dismissedSettlement !== settlementKey ? settlement : null
  // 结算面板「确定」：优先 handoff 推进下一手，非法则本地关闭（不报红）。
  const handleSettlementContinue = useCallback(async () => {
    setDismissedSettlement(settlementKey)
    if (!sessionId) return
    if (!legalKinds.has('handoff')) return
    try {
      await minigameAction(sessionId, 'handoff', {})
      await refreshMinigameState(sessionId)
    } catch {
      // handoff 不可用（服务端已推进/未到等待态）→ 静默，面板已关闭
    }
  }, [sessionId, legalKinds, settlementKey])
  // 点炮轻微震屏：只在「自家被点炮且系统未要求减少动效」时播放一次。
  const reducedMotion = prefersReducedMotion()
  const shakeClass = !reducedMotion && settlement?.kind === 'ron' ? 'riichi-shake' : undefined

  return (
    <div
      data-testid="riichi-table"
      className={['riichi-table', shakeClass].filter(Boolean).join(' ')}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        height: '100%',
        boxSizing: 'border-box',
        padding: 16,
        background: 'var(--bg-primary, var(--bg-secondary))',
        color: 'var(--text-primary)',
      }}
    >
      {/* 顶栏：返回 + 局况 + 供托（立直棒）+ 牌山剩余 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <button className="track-btn" onClick={onExit} aria-label="返回游戏大厅">
          <ArrowLeft size={14} /> 返回
        </button>
        <div style={{ fontSize: 18, fontWeight: 700 }}>立直麻将</div>
        <div style={{ fontSize: 13, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <span>{roundLabel}</span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }} data-testid="riichi-riichi-sticks">
            <span>供托</span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
              {Array.from({ length: Math.min(match.riichiSticks ?? 0, 6) }).map((_, stickIndex) => (
                <span
                  key={stickIndex}
                  className="riichi-stick-drop"
                  style={{ width: 12, height: 3, borderRadius: 2, background: palette.gold, display: 'inline-block' }}
                />
              ))}
            </span>
            <span>{match.riichiSticks ?? 0}</span>
          </span>
          <span>牌山剩余 {view.wall?.remaining ?? '—'}</span>
          {typeof view.wall?.seed === 'number' ? <span>seed {view.wall.seed}</span> : null}
          {view.spectator ? <span>旁观模式（只读）</span> : null}
        </div>
        {waiting ? (
          <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-secondary)' }}>
            <Loader2 size={14} /> 等待开局
          </div>
        ) : null}
      </div>

      {/* 座位与点数（座位 = players 下标，left 只标记不删位） */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8 }}>
        {[0, 1, 2, 3].map((seat) => {
          const player = players[seat]
          const seatView = view.seatViews?.find((sv) => sv.seat === seat)
          const river = rivers[seat] ?? []
          return (
            <RiichiSeatCard
              key={seat}
              palette={palette}
              isSelf={seat === mySeat}
              data={{
                seat,
                displayName: player?.displayName,
                userId: player?.userId,
                left: !!player?.left,
                score: seatView?.score ?? scores[seat] ?? 25000,
                dealer: seat === dealerSeat,
                riichi: !!seatView?.riichi,
                concealedCount: seatView?.concealedCount,
                lastDiscard: river.length > 0 ? river[river.length - 1] : null,
                active: seat === view.discardingSeat,
                winner: !!settlement && settlement.kind !== 'draw' && settlement.winnerSeat === seat,
              }}
            />
          )
        })}
      </div>

      {/* 桌面：四方牌河（绒布渐变）+ 中央宝牌/供托/结算 */}
      <div
        className="riichi-table-felt"
        style={{
          position: 'relative',
          flex: 1,
          minHeight: 280,
          borderRadius: 12,
          border: '1px solid var(--border)',
          background: palette.tableGradient,
          boxShadow: palette.tableEdge,
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          // 中间单独一行放宝牌/结算：绝对定位会盖住右下「北家牌河」，导致弃牌回显看不见。
          gridTemplateRows: '1fr auto 1fr',
          gap: 8,
          padding: 10,
        }}
      >
        {[0, 1, 2, 3].map((seat) => (
          <RiichiRiver
            key={seat}
            seat={seat}
            discards={rivers[seat] ?? []}
            palette={palette}
            active={seat === view.discardingSeat}
            handBacks={seat === mySeat ? 0 : (view.seatViews?.find((sv) => sv.seat === seat)?.concealedCount ?? 0)}
            gridArea={{ gridRow: seat < 2 ? 1 : 3, gridColumn: (seat % 2) + 1 }}
          />
        ))}
        <div
          data-testid="riichi-dora"
          style={{
            position: 'absolute',
            left: 10,
            top: 10,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '4px 7px',
            borderRadius: 8,
            background: 'rgba(0, 0, 0, 0.24)',
            border: '1px solid var(--border)',
            zIndex: 2,
          }}
        >
          <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>宝牌</span>
          {dora.length > 0 ? (
            dora.map((tile, i) => <RiichiTileView key={`dora-${tile}-${i}`} tile={tile} size="sm" palette={palette} highlight />)
          ) : (
            <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>—</span>
          )}
          <span
            style={{
              width: 11,
              height: 16,
              borderRadius: 2,
              background: 'linear-gradient(180deg, #f2b64d 0%, #d98f2b 100%)',
            }}
          />
        </div>
        <div
          data-testid="riichi-center"
          style={{
            gridRow: 2,
            gridColumn: '1 / -1',
            justifySelf: 'center',
            alignSelf: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 6,
            padding: '8px 12px',
            borderRadius: 10,
            border: `1px solid ${palette.gold}55`,
            background: palette.centerBg,
            textAlign: 'center',
          }}
        >
          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)' }}>{roundLabel}</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '2px 12px', fontSize: 12 }}>
            {[0, 1, 2, 3].map((seat) => (
              <span
                key={seat}
                data-testid={`riichi-center-score-${seat}`}
                style={{
                  whiteSpace: 'nowrap',
                  color: seat === mySeat ? 'var(--accent)' : 'var(--text-secondary)',
                  fontWeight: seat === mySeat ? 700 : 400,
                }}
              >
                {WIND_LABELS[seat] ?? seat} {(scores[seat] ?? 25000).toLocaleString()}
              </span>
            ))}
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
            余牌 {view.wall?.remaining ?? '—'} · 供托 {match.riichiSticks ?? 0}
          </div>
          {visibleSettlement ? (
            <RiichiSettlementPanel
              settlement={visibleSettlement}
              palette={palette}
              players={players}
              scores={scores}
              dealerSeat={dealerSeat}
              mySeat={mySeat >= 0 ? mySeat : undefined}
              onContinue={() => { void handleSettlementContinue() }}
            />
          ) : (
            <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{playing ? '对局中' : '等待开局'}</div>
          )}
        </div>
      </div>

      {/* 自家副露 + 操作条：按服务端 legal_actions 启用（暂无合法动作时全部禁用） */}
      <RiichiMeldRow melds={view.melds ?? []} palette={palette} />
      <RiichiActionBar
        legalKinds={legalKinds}
        onAction={handleActionButton}
        hint={hint.text}
        hintIsError={hint.isError}
        disabled={isSpectator || !playing}
        busy={busy}
        palette={palette}
      />

      {/* 自家手牌：13 张大牌 + 摸牌位（摸到第 14 张时与之分开显示），点击弃牌 */}
      <div className="riichi-hand" style={{ display: 'flex', alignItems: 'flex-end', flexWrap: 'nowrap' }} data-testid="riichi-hand">
        <span style={{ fontSize: 12, color: 'var(--text-secondary)', marginRight: 6, whiteSpace: 'nowrap' }}>手牌</span>
        {hand.map((tile, i) => (
          <RiichiTileView
            key={`${tile}-${i}`}
            tile={tile}
            size="md"
            palette={palette}
            testId={`riichi-hand-tile-${i}`}
            className={selectedTile === tile ? 'is-selected' : undefined}
            highlight={selectedTile === tile}
            disabled={!canDiscard}
            onClick={() => handleDiscard(tile)}
            ariaLabel={`打出${riichiTileLabel(tile)}`}
            style={{ opacity: canDiscard ? 1 : 0.92, ['--riichi-deal-index' as string]: String(i) } as never}
          />
        ))}
        <span style={{ width: 'calc(var(--riichi-tile-w-md, 40px) * 0.9)' }} />
        <div className="riichi-drawn-slot" style={{ display: 'flex', alignItems: 'flex-end' }}>
        {view.drawn ? (
          <RiichiTileView
            key={`drawn-${view.drawn}`}
            tile={view.drawn}
            size="md"
            palette={palette}
            testId="riichi-drawn-tile"
            className="riichi-drawn-in"
            highlight={selectedTile === view.drawn}
            disabled={!canDiscard}
            onClick={() => handleDiscard(view.drawn as string)}
            ariaLabel={`打出${riichiTileLabel(view.drawn)}`}
          />
        ) : (
          <button
            type="button"
            data-testid="riichi-drawn-tile"
            disabled
            aria-label="摸牌位"
            style={{
              width: 'var(--riichi-tile-w-md, 40px)',
              height: 'var(--riichi-tile-h-md, 54px)',
              borderRadius: 6,
              border: '1px dashed var(--border)',
              background: 'transparent',
              color: 'var(--text-secondary)',
              fontSize: 13,
            }}
          >
            摸
          </button>
        )}
        </div>
        {selfRiichi && !isSpectator ? (
          <div
            data-testid="riichi-table-sticks"
            className="riichi-table-sticks"
            aria-label="自家立直棒"
            title="自家立直棒（1 根）"
          >
            <span className="riichi-table-stick riichi-stick-drop" data-testid="riichi-table-stick-0" />
          </div>
        ) : null}
      </div>
    </div>
  )
}

function actionsHint(
  playing: boolean,
  isSpectator: boolean,
  legalCount: number,
  error: string | null,
): { text: string; isError: boolean } {
  if (error) return { text: error, isError: true }
  if (!playing) return { text: '等待服务端开局与动作下发', isError: false }
  if (isSpectator) return { text: '旁观中，仅可观战', isError: false }
  if (legalCount === 0) return { text: '等待其他玩家操作；轮到你且需要跳过时点「过」', isError: false }
  return { text: '轮到你出牌 · Enter 出牌 · Esc 取消 · ←→ 选牌', isError: false }
}
