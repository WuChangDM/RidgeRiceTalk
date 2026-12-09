import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Spade, Crown, Play, Lightbulb, SkipForward, RotateCcw, Trophy } from 'lucide-react'
import { minigameAction, leaveMinigameRoom } from '@shared/api-core'
import {
  parseDoudizhuPlay,
  doudizhuPlayBeats,
  doudizhuPatternName,
  hintDoudizhuPlay,
} from '@shared/doudizhu-rules'
import { useAuthStore } from '@stores/auth/authStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'
import { refreshMinigameState } from '@stores/minigame/authoritative'
import { playGameAudio } from '@lib/audioManager'
import DoudizhuCardFace from './doudizhu/DoudizhuCardFace'
import DoudizhuCardBack from './doudizhu/DoudizhuCardBack'
import { collectDoudizhuLandlordSfx, type DoudizhuSfxSnapshot } from './doudizhu/doudizhuSfx'
import { doudizhuAnimClass, doudizhuDealDelay, prefersReducedMotionNow } from './doudizhu/doudizhuAnim'
import {
  DDZ_BID_SCORES,
  DDZ_BID_TIMEOUT,
  buildBidHud,
  buildMultiplierParts,
  applyHandResultDeltas,
  buildSettlementDeltas,
  buildSettlementFromHandResult,
  canBidScore,
  ddzPatternLabel,
  readAuthoritativeStats,
  readHandResult,
  readRevealedBottomCards,
  selectHandIndicesInMarquee,
  sortDdzHandDesc,
  resolveBottomCardsView,
  shouldShowTimeoutHint,
} from './doudizhu/doudizhuA2'
import {
  DDZ_MULTIPLIER_CAP,
  buildDoudizhuSettlement,
  doudizhuBombFlashText,
  doudizhuHotkey,
  doudizhuMultiplierStep,
  doudizhuPatternBadge,
  doudizhuRemainingText,
  isDoudizhuMultiplierPlay,
  moveDoudizhuCursor,
  type DoudizhuSeatSnapshot,
} from './doudizhu/doudizhuHud'

interface Card {
  rank: number
  suit: string
  value: string
}

interface DoudizhuState {
  currentPlayer: string | null
  players: string[]
  phase: 'bid' | 'play'
  landlord?: string
  hands?: Record<string, Card[]>
  handCounts?: Record<string, number> // 观战视角：各玩家剩余牌数
  lastPlay?: Card[]
  lastPlayOwner?: string
  winner: string | null
  pendingScore?: number
  // A1/task-140 契约：权威炸弹/王炸/倍数（客户端提交被服务端忽略，只读渲染）
  bombs?: number
  rockets?: number
  multiplier?: number
  playCounts?: Record<string, number>
  winnerRole?: string
  // A1/task-140 契约：终局权威结算（仅 ended 时下发）
  handResult?: unknown
  bottomCards?: Card[]
  // A2 / task-119 服务端契约：地主确定后下发 3 张已翻明底牌（叫分阶段不下发）
  revealedBottomCards?: Card[]
  // 叫分：uid → 0..3（0=不叫，3=3分）；服务端各人只叫一次，最高分者当地主
  bids?: Record<string, number>
  ruleMode?: 'classic' | 'laizi'
  universals?: number[] // 癞子点（ratel Key 1..13）
  turnStartedAt?: number // 当前回合开始时间（unix 秒）
  started: boolean
}

const SUIT_COLOR: Record<string, string> = {
  '♠': '#1a1a1a',
  '♣': '#1a1a1a',
  '♥': '#e74c3c',
  '♦': '#e74c3c',
  joker: '#f39c12',
}

// ratel 癞子 Key(1..13) -> 牌面文字（1=A, 11=J, 12=Q, 13=K）
function laiziKeyLabel(key: number): string {
  if (key === 1) return 'A'
  if (key === 11) return 'J'
  if (key === 12) return 'Q'
  if (key === 13) return 'K'
  return String(key)
}

// 项目 card.rank(3..17) -> ratel Key，用于判断手牌是否为癞子
function rankToLaiziKey(rank: number): number {
  if (rank >= 16) return rank - 2 // 王（不会成为癞子）
  if (rank === 14) return 1 // A
  if (rank === 15) return 2 // 2
  return rank // 3..13
}

const PLAY_TIMEOUT = 30 // 与服务端 PlayTimeout 一致

export default function DoudizhuGame({ onExit }: { onExit: () => void }) {
  const user = useAuthStore((s) => s.user)
  const session = useMinigameStore((s) => s.currentSession)
  const storePlayers = useMinigameStore((s) => s.players)
  const myRole = useMinigameStore((s) => s.myRole)
  const gameState = useMinigameStore((s) => s.gameState) as DoudizhuState | null
  const updateGameState = useMinigameStore((s) => s.updateGameState)
  const setCurrentSession = useMinigameStore((s) => s.setCurrentSession)
  const setPlayers = useMinigameStore((s) => s.setPlayers)

  const [error, setError] = useState<string | null>(null)
  // ---- A3-a（task-156）：断线可观察 / 托管可观察 / 退出二次确认 / 拖拽框选 ----
  const [netOffline, setNetOffline] = useState<boolean>(
    () => typeof navigator !== 'undefined' && navigator.onLine === false,
  )
  useEffect(() => {
    const onOnline = () => setNetOffline(false)
    const onOffline = () => setNetOffline(true)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [])
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false)
  const handWrapRef = useRef<HTMLDivElement | null>(null)
  const marqueeStartRef = useRef<{ x: number; y: number } | null>(null)
  const marqueeEndRef = useRef<{ x: number; y: number } | null>(null)
  const marqueeMovedRef = useRef(false)
  const suppressClickRef = useRef(false)
  const [marqueeBox, setMarqueeBox] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null)
  const [selectedCards, setSelectedCards] = useState<Card[]>([])

  const userId = user?.id || ''
  const isSpectator = myRole === 'spectator'
  const isLocal = !session

  // 游戏是否已开始：权威 state 来自服务端（无 started 字段），以 phase 存在为准；
  // 本地/等待阶段以 started 标志为准。DES-2026-0717 修复：服务端 state 不含 started 导致误判。
  const started = !!(gameState?.started || gameState?.phase)
  // 主题：跟随 documentElement[data-theme]，用于布局容器透传（S2 要求暗/亮两套）
  const [pageTheme, setPageTheme] = useState(() =>
    typeof document === 'undefined' ? 'dark' : document.documentElement.getAttribute('data-theme') || 'dark',
  )
  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return
    const el = document.documentElement
    const obs = new MutationObserver(() => setPageTheme(el.getAttribute('data-theme') || 'dark'))
    obs.observe(el, { attributes: true, attributeFilter: ['data-theme'] })
    return () => obs.disconnect()
  }, [])

  const isMyTurn = !isSpectator && !!gameState?.currentPlayer && gameState?.currentPlayer === userId
  const phase = gameState?.phase || 'bid'
  const myHand = gameState?.hands?.[userId] || []
  // A3-a：手牌统一按点数降序（同点按花色固定序）；选中/癞子按 rank+suit 身份映射，不受排序影响
  const sortedHand = useMemo(() => sortDdzHandDesc(myHand), [myHand])
  const lastPlay = gameState?.lastPlay
  const lastPlayOwner = gameState?.lastPlayOwner
  const canPass = phase === 'play' && isMyTurn && lastPlayOwner && lastPlayOwner !== userId
  const ruleMode = gameState?.ruleMode || 'classic'
  const universals = gameState?.universals || []
  const bottomCards = gameState?.bottomCards || []
  const landlord = gameState?.landlord
  // 底牌翻明（A2/task-141）：只认服务端 `revealedBottomCards`（叫分阶段不下发）。
  // 叫分阶段仅显示牌背；地主确定后显示牌面；字段缺失时只给占位，绝不猜牌。
  const revealedBottomCards = useMemo(() => readRevealedBottomCards(gameState), [gameState])
  const bottomCardsRevealed = (revealedBottomCards?.length || 0) > 0
  const bottomView = useMemo(
    () =>
      resolveBottomCardsView({
        phase,
        landlord,
        bottomCards,
        revealedBottomCards,
      }),
    [phase, landlord, bottomCards, revealedBottomCards],
  )

  // 各玩家剩余牌数：玩家视角用手牌长度，观战视角用脱敏 handCounts
  const handCountOf = (uid: string): number => {
    if (gameState?.hands?.[uid]) return gameState.hands[uid].length
    if (gameState?.handCounts?.[uid] != null) return gameState.handCounts[uid]
    return 0
  }

  // 判断手牌是否为癞子牌
  const isLaiziCard = (c: Card): boolean =>
    ruleMode === 'laizi' && universals.includes(rankToLaiziKey(c.rank))

  // 回合/叫分倒计时：根据 turnStartedAt 计算剩余秒数（叫分与出牌同为 30s，服务端惰性托管）
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null)
  useEffect(() => {
    if (!gameState?.turnStartedAt || !started || gameState?.winner) {
      setSecondsLeft(null)
      return
    }
    const limit = phase === 'bid' ? DDZ_BID_TIMEOUT : PLAY_TIMEOUT
    const update = () => {
      const elapsed = Math.floor(Date.now() / 1000) - (gameState.turnStartedAt || 0)
      setSecondsLeft(Math.max(0, limit - elapsed))
    }
    update()
    const t = setInterval(update, 1000)
    return () => clearInterval(t)
  }, [phase, started, gameState?.turnStartedAt, gameState?.currentPlayer, gameState?.winner])

  // 本地/等待阶段兜底初始化（权威 state 到达后此 effect 不再执行）。
  // 权威 state 已含 phase/hands/players/currentPlayer，无需补 started。
  useEffect(() => {
    if (isLocal || gameState || isSpectator) return
    if (storePlayers.length >= 2) {
      const players = storePlayers.map((p) => p.userId)
      updateGameState((prev: DoudizhuState | null) => ({
        ...(prev || {}),
        currentPlayer: prev?.currentPlayer || players[0] || null,
        players: prev?.players || players,
        phase: prev?.phase || 'bid',
        winner: prev?.winner ?? null,
        started: true,
      } as DoudizhuState))
    }
  }, [isLocal, gameState, storePlayers, isSpectator, updateGameState])

  const selectedPattern = useMemo(() => parseDoudizhuPlay(selectedCards), [selectedCards])
  const selectedPatternText = selectedPattern ? doudizhuPatternName(selectedPattern) : ''
  const selectedBadge = doudizhuPatternBadge(selectedPattern)

  // ---- HUD（task-80 P1）：底分/倍数/三家剩余、炸弹飘字、结算 ----
  const isHost = !!session && session.hostId === userId
  const baseScore = Number(gameState?.pendingScore) > 0 ? Number(gameState?.pendingScore) : 0
  // A2：A1/task-140 权威字段——存在即优先，缺失才回退本地展示推导（TODO(A1) 服务端全量下发后可删兜底）
  const handResult = useMemo(() => readHandResult(gameState), [gameState])
  const authStats = useMemo(() => readAuthoritativeStats(gameState), [gameState])
  const [multiplier, setMultiplier] = useState(1)
  const multiplierRef = useRef(1)
  // A2：炸弹/王炸计数（HUD 倍数构成 + 结算面板展示），与服务端逐次判定一致
  const [bombCount, setBombCount] = useState(0)
  const [rocketCount, setRocketCount] = useState(0)
  const [bombFlashes, setBombFlashes] = useState<{ id: number; text: string }[]>([])
  const bombFlashIdRef = useRef(0)
  const scoredPlayKeysRef = useRef<Set<string>>(new Set())
  const [handCursor, setHandCursor] = useState(-1)
  const seats = useMemo<DoudizhuSeatSnapshot[]>(
    () =>
      storePlayers.map((p) => ({
        userId: p.userId,
        username: p.username,
        count: handCountOf(p.userId),
        isLandlord: landlord === p.userId,
      })),
    // handCountOf 闭包依赖 gameState；storePlayers/landlord 变化时重算即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storePlayers, landlord, gameState],
  )
  const settlement = useMemo(
    () =>
      handResult
        ? buildSettlementFromHandResult({ handResult, userId, seats })
        : buildDoudizhuSettlement({
            winnerId: gameState?.winner ?? null,
            userId,
            landlordId: landlord ?? null,
            baseScore,
            multiplier,
            seats,
          }),
    [handResult, gameState?.winner, userId, landlord, baseScore, multiplier, seats],
  )
  // A2：结算得分明细（地主对两家各计一份；展示口径，TODO(A1) 服务端下发 settlement 后改读权威）
  const settlementDeltas = useMemo(
    () =>
      handResult
        ? applyHandResultDeltas(handResult.deltas, seats)
        : settlement
          ? buildSettlementDeltas({
              winnerId: gameState?.winner ?? null,
              landlordId: landlord ?? null,
              score: settlement.score,
              seats,
            })
          : [],
    [handResult, settlement, gameState?.winner, landlord, seats],
  )
  // A2：倍数构成（炸弹/王炸/春天/反春）；春天/反春以结算推导结果为准
  const multiplierParts = useMemo(
    () =>
      buildMultiplierParts({
        bombs: authStats.bombs ?? bombCount,
        rockets: authStats.rockets ?? rocketCount,
        spring: !!settlement?.spring,
        antiSpring: !!settlement?.antiSpring,
        cap: DDZ_MULTIPLIER_CAP,
      }),
    [authStats.bombs, authStats.rockets, bombCount, rocketCount, settlement?.spring, settlement?.antiSpring],
  )
  // A2：叫分 HUD（服务端 bids：uid→0..3，各人叫一次，最高分当地主）
  const bidHud = useMemo(
    () => buildBidHud({ bids: gameState?.bids, players: gameState?.players }),
    [gameState?.bids, gameState?.players],
  )
  // A2：其他玩家叫分时播 ddz.bid（自己的叫分在 handleBid 里已播）
  const bidCountRef = useRef(0)
  useEffect(() => {
    const count = Object.keys(gameState?.bids || {}).length
    if (count > bidCountRef.current) {
      const lastBidder = Object.keys(gameState?.bids || {})[count - 1]
      if (lastBidder && lastBidder !== userId) void playGameAudio('ddz.bid')
    }
    bidCountRef.current = count
  }, [gameState?.bids, userId])
  const lastPlayPattern = useMemo(
    () => (lastPlay && lastPlay.length > 0 ? parseDoudizhuPlay(lastPlay) : null),
    [lastPlay],
  )
  const lastPlayBadge = doudizhuPatternBadge(lastPlayPattern)
  const winnerTeamText = gameState?.winner
    ? landlord && gameState.winner === landlord
      ? '地主胜'
      : '农民胜'
    : ''

  // ---- 音效（task-80 S3a）：局面差分 → 13 个 ddz.* key，去重由 collectDoudizhuLandlordSfx 保证 ----
  const sfxPrevRef = useRef<DoudizhuSfxSnapshot | null>(null)
  useEffect(() => {
    const counts = (gameState?.players || [])
      .filter((id) => id !== userId)
      .map((id) => gameState?.handCounts?.[id])
      .filter((count): count is number => typeof count === 'number')
    const next: DoudizhuSfxSnapshot = {
      phase,
      handLen: myHand.length,
      winner: gameState?.winner ?? null,
      winnerIsMe: gameState?.winner === userId,
      minOpp: counts.length > 0 ? Math.min(...counts) : Number.POSITIVE_INFINITY,
      // A2：倍数音效走「底分×当前倍数」的有效值——炸弹/王炸让有效值变大即播 ddz.multiplier
      multiplier: (Number(gameState?.pendingScore) || 0) * multiplierRef.current,
      secondsLeft,
    }
    const keys = collectDoudizhuLandlordSfx(sfxPrevRef.current, next)
    for (const key of keys) void playGameAudio(key)
    sfxPrevRef.current = next
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, gameState?.winner, gameState?.players, gameState?.handCounts, gameState?.pendingScore, myHand.length, secondsLeft, userId])

  // ---- 动效（task-80 S3b）：发牌 stagger / 出牌飞入 / 炸弹震屏 / 胜利弹层，reduce-motion 全关 ----
  const reducedMotion = useMemo(() => prefersReducedMotionNow(), [])
  const [dealAnimating, setDealAnimating] = useState(false)
  const [bombShaking, setBombShaking] = useState(false)
  const lastPlayAnimKeyRef = useRef<string>('')
  useEffect(() => {
    if (phase !== 'play' || reducedMotion) return
    setDealAnimating(true)
    const timer = setTimeout(() => setDealAnimating(false), 600)
    return () => clearTimeout(timer)
  }, [phase, reducedMotion])
  useEffect(() => {
    if (phase !== 'play' || !lastPlay || lastPlay.length === 0) return
    const pattern = parseDoudizhuPlay(lastPlay)
    const name = pattern ? doudizhuPatternName(pattern) : ''
    const key = `${lastPlayOwner || ''}:${lastPlay.map((c) => `${c.rank}${c.suit}`).join(',')}`
    if (key === lastPlayAnimKeyRef.current) return
    lastPlayAnimKeyRef.current = key
    if (!reducedMotion && /炸|王/.test(name)) {
      setBombShaking(true)
      const timer = setTimeout(() => setBombShaking(false), 320)
      return () => clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, lastPlay, lastPlayOwner, reducedMotion])

  // ---- V4（task-161）：上一手被新一手压过后整组下移 12px、不透明度 35% ----
  // 口径：仅「换家且新一手确实压过旧一手」才降级；当前 `lastPlay`（待压的一手）始终正常态。
  // 同一家再次出牌 = 一轮结束后的新轮次，旧一手属历史而非被压，不显示压制态。
  const beatenPlayRef = useRef<{ key: string; cards: Card[]; owner?: string } | null>(null)
  const [beatenPlay, setBeatenPlay] = useState<{ key: string; cards: Card[]; owner?: string } | null>(null)
  useEffect(() => {
    if (phase !== 'play' || !lastPlay || lastPlay.length === 0) {
      beatenPlayRef.current = null
      setBeatenPlay(null)
      return
    }
    const key = `${lastPlayOwner || ''}:${lastPlay.map((c) => `${c.rank}${c.suit}`).join(',')}`
    const prev = beatenPlayRef.current
    if (prev && prev.key !== key) {
      if (prev.owner !== lastPlayOwner) {
        const next = parseDoudizhuPlay(lastPlay)
        const old = parseDoudizhuPlay(prev.cards)
        setBeatenPlay(next && old && doudizhuPlayBeats(next, old) ? prev : null)
      } else {
        setBeatenPlay(null)
      }
    }
    beatenPlayRef.current = { key, cards: [...lastPlay], owner: lastPlayOwner }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, lastPlay, lastPlayOwner])

  // ---- 倍数（task-80 P1）：服务端不下发倍数，浏览器侧按「炸弹/王炸 ×2」展示推导 ----
  // 去重键 = `owner:rank+suit...`，避免 StrictMode 双 effect / 断线重连重复计数。
  useEffect(() => {
    if (phase !== 'play' || !lastPlay || lastPlay.length === 0) return
    const key = `${lastPlayOwner || ''}:${lastPlay.map((c) => `${c.rank}${c.suit}`).join(',')}`
    if (scoredPlayKeysRef.current.has(key)) return
    scoredPlayKeysRef.current.add(key)
    const pattern = parseDoudizhuPlay(lastPlay)
    if (!isDoudizhuMultiplierPlay(pattern)) return
    const prev = multiplierRef.current
    const next = doudizhuMultiplierStep(prev, pattern)
    multiplierRef.current = next
    setMultiplier(next)
    // A2：按牌型累计炸弹/王炸次数（同一手已由 scoredPlayKeysRef 去重）
    if (pattern?.kind === 'rocket') setRocketCount((n) => n + 1)
    else if (pattern?.kind === 'bomb') setBombCount((n) => n + 1)
    const text = doudizhuBombFlashText(pattern, prev, next)
    if (text) {
      const id = ++bombFlashIdRef.current
      // 同屏最多 2 条：新的追加、旧的淘汰
      setBombFlashes((items) => [...items.slice(-1), { id, text }])
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, lastPlay, lastPlayOwner])

  // 飘字自动消失：每条 1200ms；reduce-motion 下仍有文案，只是不播动画
  useEffect(() => {
    if (bombFlashes.length === 0) return
    const timer = setTimeout(() => setBombFlashes((items) => items.slice(1)), 1200)
    return () => clearTimeout(timer)
  }, [bombFlashes])

  // 新一局（phase 回到 bid 且无胜者）重置 HUD：倍数、飘字、选牌、游标。
  // game_restart 由服务端重置 state，这里兜底防上一局残留。
  useEffect(() => {
    if (phase !== 'bid' || gameState?.winner) return
    multiplierRef.current = 1
    setMultiplier(1)
    setBombCount(0)
    setRocketCount(0)
    setBombFlashes([])
    scoredPlayKeysRef.current.clear()
    setSelectedCards([])
    setHandCursor(-1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, gameState?.winner])

  /** 出牌音效：按牌型选择单张 / 对子 / 顺子 / 炸弹。 */
  const playPatternSfx = (cards: Card[]) => {
    const pattern = parseDoudizhuPlay(cards)
    const name = pattern ? doudizhuPatternName(pattern) : ''
    if (/炸|王/.test(name)) {
      void playGameAudio('ddz.play-bomb')
      return
    }
    if (cards.length >= 5) {
      void playGameAudio('ddz.play-straight')
      return
    }
    if (cards.length >= 2) {
      void playGameAudio('ddz.play-pair')
      return
    }
    void playGameAudio('ddz.play-single')
  }

  // A2：动作失败统一出口——409（状态已被其他动作更新）友好提示并重拉 state，不静默丢动作
  const handleActionError = (e: unknown, fallback: string) => {
    const msg = (e as { message?: string } | null)?.message || ''
    if (msg.includes('状态已被其他动作更新')) {
      if (session?.sessionId) void refreshMinigameState(session.sessionId)
      setError('本局状态已更新，正在刷新…')
      return
    }
    setError(msg || fallback)
  }

  // A3-a：拖拽框选（按下→画框→松开按相交牌加入选中），与点击/键盘共存
  const handCardRects = (): { index: number; left: number; top: number; right: number; bottom: number }[] => {
    const root = handWrapRef.current
    if (!root) return []
    const nodes = Array.from(root.querySelectorAll<HTMLElement>('[data-testid^="doudizhu-hand-card-"]'))
    return nodes.map((el) => {
      const testId = el.getAttribute('data-testid') || ''
      const rect = el.getBoundingClientRect()
      return {
        index: Number(testId.slice('doudizhu-hand-card-'.length)),
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
      }
    })
  }

  const handleHandPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isSpectator || phase !== 'play') return
    marqueeStartRef.current = { x: e.clientX, y: e.clientY }
    marqueeEndRef.current = { x: e.clientX, y: e.clientY }
    marqueeMovedRef.current = false
    setMarqueeBox({ x1: e.clientX, y1: e.clientY, x2: e.clientX, y2: e.clientY })
  }

  const handleHandPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = marqueeStartRef.current
    if (!start) return
    if (!marqueeMovedRef.current && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 6) {
      marqueeMovedRef.current = true
    }
    marqueeEndRef.current = { x: e.clientX, y: e.clientY }
    if (marqueeMovedRef.current) setMarqueeBox({ x1: start.x, y1: start.y, x2: e.clientX, y2: e.clientY })
  }

  const finishMarquee = () => {
    const start = marqueeStartRef.current
    const end = marqueeEndRef.current
    const moved = marqueeMovedRef.current
    marqueeStartRef.current = null
    marqueeEndRef.current = null
    setMarqueeBox(null)
    if (!start || !end || !moved) return
    marqueeMovedRef.current = false
    const hits = selectHandIndicesInMarquee(handCardRects(), {
      left: Math.min(start.x, end.x),
      top: Math.min(start.y, end.y),
      right: Math.max(start.x, end.x),
      bottom: Math.max(start.y, end.y),
    })
      .map((i) => sortedHand[i])
      .filter(Boolean)
    if (hits.length === 0) return
    suppressClickRef.current = true
    // 兜底：若浏览器未补发 click（指针在卡片外抬起），300ms 后自动解除抑制
    window.setTimeout(() => {
      suppressClickRef.current = false
    }, 300)
    setSelectedCards((prev) => {
      const next = prev.slice()
      for (const card of hits) {
        if (!next.some((c) => c.rank === card.rank && c.suit === card.suit)) next.push(card)
      }
      return next
    })
  }

  const handleHandPointerCancel = () => {
    marqueeStartRef.current = null
    marqueeEndRef.current = null
    marqueeMovedRef.current = false
    setMarqueeBox(null)
  }

  // A3-a：对局中退出需二次确认（已结束/未开局直接退）
  const requestLeave = () => {
    if (session && started && !gameState?.winner) {
      setLeaveConfirmOpen(true)
      return
    }
    void handleLeave()
  }

  const confirmLeave = () => {
    setLeaveConfirmOpen(false)
    void handleLeave()
  }

  const handleBid = async (score: number) => {
    if (!session || !isMyTurn || phase !== 'bid') return
    try {
      await minigameAction(session.sessionId, 'bid', { score })
      void playGameAudio('ddz.bid')
    } catch (e: any) {
      handleActionError(e, '叫分失败')
    }
  }

  const toggleCard = (card: Card) => {
    // 框选结束后浏览器还会补发一次 click，避免把框选结果又取消掉
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    const exists = selectedCards.find((c) => c.rank === card.rank && c.suit === card.suit)
    if (exists) {
      setSelectedCards(selectedCards.filter((c) => !(c.rank === card.rank && c.suit === card.suit)))
    } else {
      setSelectedCards([...selectedCards, card])
    }
  }

  const handlePlay = async () => {
    if (!session || !isMyTurn || phase !== 'play') return
    setError(null)

    const pattern = parseDoudizhuPlay(selectedCards)
    if (!pattern) {
      setError('所选牌不是合法牌型')
      return
    }
    const lastPattern = lastPlay ? parseDoudizhuPlay(lastPlay) : null
    if (!doudizhuPlayBeats(pattern, lastPattern)) {
      setError('所选牌型无法压过上一手')
      return
    }

    try {
      await minigameAction(session.sessionId, 'play', { cards: selectedCards })
      playPatternSfx(selectedCards)
      setSelectedCards([])
      setHandCursor(-1)
    } catch (e: any) {
      handleActionError(e, '出牌失败')
    }
  }

  const handlePass = async () => {
    if (!session || !canPass) return
    setError(null)
    try {
      await minigameAction(session.sessionId, 'play', { cards: [] })
      void playGameAudio('ddz.pass')
    } catch (e: any) {
      handleActionError(e, '不出失败')
    }
  }

  const handleHint = (showError = true): boolean => {
    // manifest 无独立提示音：按约定映射到 ui.click（见 task-78 口径）。
    void playGameAudio('ui.click')
    const hint = hintDoudizhuPlay(myHand, lastPlay)
    if (hint && hint.length > 0) {
      setSelectedCards(hint)
      setHandCursor(-1)
      setError(null)
      return true
    }
    if (showError) setError('没有可提示的牌')
    return false
  }

  const handleLeave = async () => {
    if (!session) {
      onExit()
      return
    }
    try {
      await leaveMinigameRoom(session.sessionId)
    } catch {
      // ignore
    } finally {
      setCurrentSession(null)
      setPlayers([])
      onExit()
    }
  }

  // 再来一局：服务端 game_restart 仅房主可调用（handler.go:639-642），非房主禁用并提示。
  const handleRestart = async () => {
    if (!session || !isHost) return
    setError(null)
    try {
      await minigameAction(session.sessionId, 'game_restart', {})
      void playGameAudio('ui.click')
    } catch (e: any) {
      handleActionError(e, '再来一局失败')
    }
  }

  // 托管中（可观察）：轮到自己且倒计时已归零，服务端在下一次 GetState/动作时惰性托管
  const trusteeActive =
    !isSpectator && !!gameState?.phase && !gameState?.winner && isMyTurn && secondsLeft !== null && secondsLeft <= 0

  const statusText = useMemo(() => {
    if (gameState?.winner) return `获胜者: ${storePlayers.find((p) => p.userId === gameState.winner)?.username || gameState.winner}`
    if (isSpectator) return '观战模式中'
    if (!started) return '等待更多玩家加入...'
    if (phase === 'bid') return isMyTurn ? '请叫分' : '等待叫分'
    if (phase === 'play') return isMyTurn ? '请出牌' : '等待出牌'
    return ''
  }, [gameState, isSpectator, isMyTurn, phase, storePlayers, started])

  // ---- 键盘操作（task-80 P1 / H4）：Enter 出牌、Esc 取消、←→ 选牌、Space 提示-过 ----
  useEffect(() => {
    if (typeof window === 'undefined') return
    if (!session || isSpectator || !started || gameState?.winner) return
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return
      // 按钮/链接上的 Enter/Space 交给原生 click，避免一次按键触发两个动作
      if ((tag === 'BUTTON' || tag === 'A') && (e.key === 'Enter' || e.key === ' ')) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const action = doudizhuHotkey(e.key, {
        hasSelection: selectedCards.length > 0,
        canPass: !!canPass,
      })
      if (!action) return
      if (!isMyTurn) return
      if (action === 'play' && selectedCards.length === 0) return
      if (action === 'pass' && !canPass) return
      e.preventDefault()
      if (action === 'play') {
        void handlePlay()
      } else if (action === 'pass') {
        void handlePass()
      } else if (action === 'hint') {
        // 空格=提示/过：无提示且可 pass 时直接不出（键盘路径不弹 error）
        if (!handleHint(false) && canPass) void handlePass()
      } else if (action === 'cancel') {
        setSelectedCards([])
        setHandCursor(-1)
        setError(null)
      } else {
        const dir = action === 'prev' ? 'prev' : 'next'
        const next = moveDoudizhuCursor(handCursor, dir, sortedHand.length)
        const card = sortedHand[next]
        if (card) toggleCard(card)
        setHandCursor(next)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, isSpectator, started, gameState?.winner, phase, isMyTurn, selectedCards, canPass, handCursor, myHand, lastPlay])

  return (
    <div
      className="doudizhu-layout"
      data-theme={pageTheme}
      data-phase={phase}
      style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10,
        padding: '12px 20px', width: '100%', height: '100%', minHeight: 0, boxSizing: 'border-box',
      }}
    >
      <div style={{ fontSize: 20, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
        <Spade size={22} /> 斗地主
        {ruleMode === 'laizi' && (
          <span style={{ fontSize: 12, fontWeight: 500, background: 'rgba(155,89,182,0.2)', color: '#9b59b6', padding: '2px 10px', borderRadius: 10 }}>
            癞子模式
          </span>
        )}
      </div>

      {/* A3-a：断线 / 托管可观察徽标（恢复后自动消失） */}
      {(netOffline || trusteeActive) && (
        <div className="ddz-status-badges" data-testid="ddz-status-badges">
          {netOffline && (
            <span className="ddz-badge ddz-badge-offline" data-testid="ddz-offline-badge">
              已断线，正在重连…
            </span>
          )}
          {trusteeActive && (
            <span className="ddz-badge ddz-badge-trustee" data-testid="ddz-trustee-badge">
              托管中（超时自动{phase === 'bid' ? '不叫' : '不出'}）
            </span>
          )}
        </div>
      )}

      {/* 顶栏 HUD（task-80 P1）：底分 / 当前倍数 / 三家剩余张数 */}
      <div
        className="ddz-hud"
        data-testid="ddz-multiplier"
        data-base={baseScore}
        data-multiplier={multiplier}
        data-cap={DDZ_MULTIPLIER_CAP}
      >
        <span className="ddz-hud-cell">
          <span className="ddz-hud-label">底分</span>
          <b data-testid="ddz-base-score">{baseScore > 0 ? baseScore : '待定'}</b>
        </span>
        <span className="ddz-hud-sep" aria-hidden="true" />
        <span className="ddz-hud-cell">
          <span className="ddz-hud-label">倍数</span>
          <b className="ddz-hud-multiplier" data-testid="ddz-multiplier-value" data-multiplier-source={authStats.multiplier !== null ? 'server' : 'local'}>×{authStats.multiplier ?? multiplier}</b>
          <em className="ddz-hud-cap">封顶 ×{DDZ_MULTIPLIER_CAP}</em>
        </span>
        <span className="ddz-hud-sep" aria-hidden="true" />
        <span className="ddz-hud-cell ddz-hud-parts" data-testid="ddz-multiplier-parts">
          <span className="ddz-hud-label">构成</span>
          <span>{multiplierParts.text || '—'}</span>
        </span>
        <span className="ddz-hud-sep" aria-hidden="true" />
        <span className="ddz-hud-cell ddz-hud-remaining" data-testid="ddz-remaining">
          <span className="ddz-hud-label">剩张</span>
          <span>{seats.length > 0 ? doudizhuRemainingText(seats, userId) : '—'}</span>
        </span>
      </div>

      {/* 三家信息区：头像/昵称/剩余牌数/地主皇冠/当前回合高亮 */}
      {session && storePlayers.length > 0 && (
        <div
          className="doudizhu-opponents"
          style={{ display: 'flex', gap: 12, width: '100%', maxWidth: 640, justifyContent: 'center', flex: '0 0 auto', flexWrap: 'wrap', minWidth: 0 }}
        >
          {storePlayers.map((p) => {
            const isLandlord = landlord === p.userId
            const isCurrent = gameState?.currentPlayer === p.userId
            return (
              <div
                key={p.userId}
                style={{
                  flex: 1, maxWidth: 180, display: 'flex', alignItems: 'center', gap: 8,
                  padding: '8px 12px', borderRadius: 'var(--radius)',
                  background: isCurrent ? 'rgba(46,204,113,0.12)' : 'var(--bg-secondary)',
                  border: `1px solid ${isCurrent ? '#2ecc71' : 'var(--border)'}`,
                }}
              >
                <div style={{
                  width: 32, height: 32, borderRadius: '50%', background: '#5865f2', color: '#fff',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 14, fontWeight: 700, flexShrink: 0,
                }}>
                  {(p.username || '?').slice(0, 1).toUpperCase()}
                </div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {p.username}
                    {isLandlord && <Crown size={13} color="#f39c12" />}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {phase === 'play' ? (
                      <span
                        className={`ddz-remain${handCountOf(p.userId) <= 2 ? ' ddz-remain-low' : ''}`}
                        data-testid={`ddz-remain-${p.userId}`}
                        data-low={handCountOf(p.userId) <= 2 ? 'true' : 'false'}
                      >
                        {handCountOf(p.userId)} 张
                      </span>
                    ) : bidHud.bySeat[p.userId] ? (
                      <span data-testid={`ddz-bid-${p.userId}`}>{bidHud.bySeat[p.userId]}</span>
                    ) : (isLandlord ? '地主' : '农民')}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      <div
        className={`doudizhu-center${bombShaking ? ` ${doudizhuAnimClass('bomb', false)}` : ''}`}
        onAnimationEnd={() => setBombShaking(false)}
        style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, width: '100%', flex: '1 1 auto', minHeight: 0, overflowY: 'auto' }}
      >
      {/* 癞子提示 + 底牌展示 */}
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'center' }}>
        {ruleMode === 'laizi' && universals.length > 0 && (
          <div style={{ fontSize: 13, color: '#9b59b6', background: 'rgba(155,89,182,0.12)', padding: '4px 12px', borderRadius: 10 }}>
            癞子：{universals.map(laiziKeyLabel).join('、')}
          </div>
        )}
        {bottomView ? (
          <div
            data-testid="doudizhu-bottom-cards"
            data-revealed={bottomView.faceUp ? 'true' : 'false'}
            data-placeholder={bottomView.placeholder ? 'true' : 'false'}
            style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'var(--bg-secondary)', padding: '4px 10px', borderRadius: 10 }}
          >
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>底牌</span>
            {bottomView.placeholder ? (
              <span data-testid="doudizhu-bottom-placeholder" className="ddz-bottom-placeholder-text">
                {bottomView.placeholder}
              </span>
            ) : (
              bottomView.cards.map((c, i) => (
                <span key={i} data-testid={`doudizhu-bottom-card-${i}`} style={{ display: 'inline-flex' }}>
                  {bottomView.faceUp ? (
                    <DoudizhuCardFace card={c} width={26} height={34} laizi={isLaiziCard(c)} theme={pageTheme} />
                  ) : (
                    <DoudizhuCardBack width={26} height={34} theme={pageTheme} />
                  )}
                </span>
              ))
            )}
          </div>
        ) : null}
      </div>

      {/* 回合/叫分倒计时进度条（A2：叫分阶段同样 30s，超时服务端惰性托管） */}
      {secondsLeft != null && !gameState?.winner && (
        <div style={{ width: '100%', maxWidth: 400 }} data-testid="ddz-turn-countdown" data-phase={phase}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>
            <span>{phase === 'bid' ? '叫分倒计时' : '回合倒计时'}</span>
            <span style={{ color: secondsLeft <= 10 ? '#e74c3c' : 'inherit', fontWeight: secondsLeft <= 10 ? 700 : 400 }}>{secondsLeft}s</span>
          </div>
          <div style={{ width: '100%', height: 6, background: 'var(--bg-secondary)', borderRadius: 3, overflow: 'hidden' }}>
            <div style={{
              width: `${(secondsLeft / (phase === 'bid' ? DDZ_BID_TIMEOUT : PLAY_TIMEOUT)) * 100}%`, height: '100%',
              background: secondsLeft <= 10 ? '#e74c3c' : '#2ecc71', transition: 'width 1s linear',
            }} />
          </div>
        </div>
      )}

      <div style={{ fontSize: 16, color: 'var(--text-secondary)' }}>{statusText}</div>

      {/* 炸弹/王炸中央飘字（task-80 P1）：同屏最多 2 条，1200ms 自动消失 */}
      {bombFlashes.map((flash) => (
        <div
          key={flash.id}
          data-testid="ddz-bomb-flash"
          className={`ddz-bomb-flash ${doudizhuAnimClass('bombFlash', reducedMotion)}`}
        >
          <span className="ddz-bomb-flash-icon" aria-hidden="true">💥</span>
          {flash.text}
        </div>
      ))}

      {gameState?.landlord === userId && phase === 'play' && (
        <div data-testid="doudizhu-landlord-badge" style={{ fontSize: 14, color: '#f39c12', display: 'flex', alignItems: 'center', gap: 4 }}>
          <Crown size={14} /> 你是地主
        </div>
      )}

      {/* 结算面板（task-80 P1）：胜负 / 底分×倍数 / 三家剩余 / 春天·反春 / 再来一局 */}
      {settlement && (
        <div
          className={`ddz-settlement ${doudizhuAnimClass('win', reducedMotion)}`}
          data-testid="ddz-settlement"
          data-result={settlement.win ? 'win' : 'lose'}
          data-spring={settlement.spring ? 'true' : 'false'}
          data-anti-spring={settlement.antiSpring ? 'true' : 'false'}
        >
          <div className="ddz-settlement-head">
            <Trophy size={18} color={settlement.win ? '#f0c75e' : 'var(--text-secondary)'} />
            <span data-testid="doudizhu-win-layer" className="ddz-settlement-title">
              {settlement.title}
            </span>
            <span className="ddz-settlement-team" data-testid="ddz-settlement-team">{winnerTeamText}</span>
          </div>
          <div className="ddz-settlement-calc" data-testid="ddz-settlement-score">
            <span>底分 <b>{settlement.baseScore}</b></span>
            <span className="ddz-settlement-op">×</span>
            <span>倍数 <b>{settlement.finalMultiplier}</b></span>
            <span className="ddz-settlement-op">=</span>
            <b className="ddz-settlement-total" data-testid="ddz-settlement-total">{settlement.score} 分</b>
          </div>
          {settlement.reason && (
            <div
              className="ddz-settlement-spring"
              data-testid={settlement.spring ? 'ddz-spring' : 'ddz-anti-spring'}
            >
              {settlement.reason}
            </div>
          )}
          {/* A2：炸弹/王炸次数（展示口径；A1 合入后改读服务端 settlement.bombCount/rocketCount） */}
          <div className="ddz-settlement-bombs" data-testid="ddz-settlement-bombs">
            炸弹 <b>{handResult?.bombs ?? bombCount}</b> · 王炸 <b>{handResult?.rockets ?? rocketCount}</b>
          </div>
          <div className="ddz-settlement-seats" data-testid="ddz-settlement-seats">
            {settlement.seats.map((s) => {
              const delta = settlementDeltas.find((d) => d.userId === s.userId)?.delta ?? 0
              return (
                <span
                  key={s.userId}
                  className={`ddz-settlement-seat${s.isLandlord ? ' is-landlord' : ''}${s.userId === gameState?.winner ? ' is-winner' : ''}`}
                  data-testid={`ddz-settlement-seat-${s.userId}`}
                  data-delta={delta}
                >
                  {s.isLandlord && <Crown size={12} color="#f39c12" />}
                  {s.userId === userId ? '我' : s.username || s.userId}
                  <em>剩 {s.count} 张</em>
                  <em className={`ddz-settlement-delta ${delta >= 0 ? 'is-plus' : 'is-minus'}`} data-testid={`ddz-settlement-delta-${s.userId}`}>
                    {delta >= 0 ? `+${delta}` : String(delta)}
                  </em>
                </span>
              )
            })}
          </div>
          <div className="ddz-settlement-actions">
            <button
              className="track-btn"
              data-testid="ddz-restart"
              onClick={handleRestart}
              disabled={!isHost}
              title={isHost ? '请求服务端开新一局（仅重置牌局，不离开房间）' : '仅房主可发起再来一局'}
            >
              <RotateCcw size={14} /> 再来一局
            </button>
            <button className="track-btn" onClick={handleLeave}>
              <ArrowLeft size={14} /> 返回大厅
            </button>
          </div>
          {!isHost && <div className="ddz-settlement-hint">仅房主可发起「再来一局」</div>}
        </div>
      )}

      {error && <div style={{ color: '#e74c3c', fontSize: 13 }}>{error}</div>}

      {isMyTurn && shouldShowTimeoutHint(secondsLeft) && !gameState?.winner && (
        <div data-testid="ddz-timeout-hint" className="ddz-timeout-hint">
          剩余 {secondsLeft ?? 0}s（超时自动{phase === 'bid' ? '不叫' : '不出'}）
        </div>
      )}

      {phase === 'bid' && isMyTurn && (
        <div className="ddz-bid-bar" data-testid="ddz-bid-bar">
          <div className="ddz-bid-current" data-testid="ddz-bid-current">
            当前最高：{bidHud.highest > 0 ? `${bidHud.highest}分` : '暂无叫分'}
            {bidHud.pending > 0 && <span className="ddz-bid-pending">（{bidHud.pending} 人未叫）</span>}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
            {DDZ_BID_SCORES.map((score) => {
              const enabled = canBidScore(score, bidHud.highest)
              return (
                <button
                  key={score}
                  className="track-btn"
                  data-testid={`ddz-bid-action-${score}`}
                  disabled={!enabled}
                  title={enabled ? undefined : '必须高于当前最高叫分'}
                  onClick={() => void handleBid(score)}
                >
                  {score === 0 ? '不叫' : `${score}分`}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {phase === 'play' && lastPlay && lastPlay.length > 0 && (
        <div
          className={lastPlayAnimKeyRef.current ? doudizhuAnimClass('play', reducedMotion) : ''}
          data-testid="doudizhu-last-play"
          style={{ background: 'var(--bg-secondary)', borderRadius: 'var(--radius)', padding: 12, minHeight: 60 }}
        >
          <div className="ddz-last-play-head">
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              上一手 {lastPlayOwner ? `（${storePlayers.find((p) => p.userId === lastPlayOwner)?.username || ''}）` : ''}
            </span>
            {lastPlayBadge && (
              <span
                className={`ddz-pattern-capsule ddz-pattern-${lastPlayBadge.tone}`}
                data-testid={lastPlayBadge.testId}
                data-pattern={lastPlayBadge.kind}
              >
                {lastPlayBadge.label}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {lastPlay.map((c, i) => (
              <div key={i} style={{
                width: 46, height: 64, position: 'relative', borderRadius: 4, border: '1px solid var(--border)',
                background: '#fff', color: SUIT_COLOR[c.suit] || '#1a1a1a',
                display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 16, fontWeight: 700,
              }}>
                {<DoudizhuCardFace card={c} width={46} height={64} laizi={isLaiziCard(c)} />}
              </div>
            ))}
          </div>
        </div>
      )}

      </div>

      {phase === 'play' && beatenPlay && (
        <div
          className="ddz-last-play-suppressed"
          data-testid="doudizhu-last-play-suppressed"
          data-suppressed="true"
        >
          <div className="ddz-last-play-head">
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              已压制 {beatenPlay.owner ? `（${storePlayers.find((p) => p.userId === beatenPlay.owner)?.username || ''}）` : ''}
            </span>
            {(() => {
              const badge = doudizhuPatternBadge(parseDoudizhuPlay(beatenPlay.cards))
              return badge ? (
                <span
                  className={`ddz-pattern-capsule ddz-pattern-${badge.tone}`}
                  data-testid="ddz-suppressed-pattern"
                  data-pattern={badge.kind}
                >
                  {badge.label}
                </span>
              ) : null
            })()}
          </div>
          <div className="ddz-last-play-cards">
            {beatenPlay.cards.map((c, i) => (
              <div key={i} className="ddz-last-play-mini">
                <DoudizhuCardFace card={c} width={34} height={48} laizi={isLaiziCard(c)} />
              </div>
            ))}
          </div>
        </div>
      )}

      <div
        className="doudizhu-bottom"
        style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, width: '100%', flex: '0 0 auto' }}
      >
      {!isSpectator && phase === 'play' && (
        <div className="doudizhu-hand-area" style={{ width: '100%', maxWidth: 640, flex: '0 0 auto' }}>
          <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 8 }}>你的手牌 ({myHand.length})</div>
          <div
            className="doudizhu-hand"
            data-testid="doudizhu-hand"
            ref={handWrapRef}
            onPointerDown={handleHandPointerDown}
            onPointerMove={handleHandPointerMove}
            onPointerUp={finishMarquee}
            onPointerLeave={handleHandPointerCancel}
            style={{ display: 'flex', justifyContent: 'center', paddingLeft: 14, minHeight: 74, position: 'relative', touchAction: 'none' }}
          >
            {sortedHand.map((c, i) => {
              const selected = selectedCards.some((sc) => sc.rank === c.rank && sc.suit === c.suit)
              const overlap = i === 0 ? 0 : -Math.max(10, Math.min(24, Math.round(300 / Math.max(sortedHand.length, 1))))
              return (
                <span
                  key={`${c.rank}-${c.suit}-${i}`}
                  className={`ddz-hand-slot${handCursor === i ? ' is-cursor' : ''}${dealAnimating ? ` ${doudizhuAnimClass('deal', reducedMotion)}` : ''}`}
                  style={{ animationDelay: `${doudizhuDealDelay(i)}ms`, display: 'inline-flex' }}
                  data-testid={`doudizhu-hand-anim-${i}`}
                  data-cursor={handCursor === i ? 'true' : 'false'}
                >
                <DoudizhuCardFace
                  card={c}
                  width={44}
                  height={60}
                  selected={selected}
                  laizi={isLaiziCard(c)}
                  overlap={overlap}
                  onClick={() => {
                    toggleCard(c)
                    setHandCursor(i)
                  }}
                  testId={`doudizhu-hand-card-${i}`}
                />
                </span>
              )
            })}
          </div>
          {marqueeBox && marqueeMovedRef.current && (
            <div
              className="ddz-marquee"
              data-testid="ddz-marquee"
              style={{
                left: Math.min(marqueeBox.x1, marqueeBox.x2),
                top: Math.min(marqueeBox.y1, marqueeBox.y2),
                width: Math.abs(marqueeBox.x2 - marqueeBox.x1),
                height: Math.abs(marqueeBox.y2 - marqueeBox.y1),
              }}
            />
          )}
          {/* 键盘快捷提示（task-80 P1 / H4）：常驻底部，录屏可见 */}
          <div className="ddz-shortcuts" data-testid="ddz-shortcuts">
            <kbd>Enter</kbd> 出牌
            <kbd>Space</kbd> 提示/过
            <kbd>←</kbd><kbd>→</kbd> 选牌
            <kbd>H</kbd> 提示
            <kbd>P</kbd> 不出
            <kbd>Esc</kbd> 清空
          </div>
          {isMyTurn && (
            <div className="doudizhu-actions" style={{ display: 'flex', gap: 8, justifyContent: 'center', marginTop: 12, flexWrap: 'wrap', flex: '0 0 auto' }}>
              <button className="track-btn ddz-btn ddz-btn-hint" data-testid="ddz-action-hint" onClick={() => handleHint()}>
                <Lightbulb size={14} /> 提示
              </button>
              {canPass && (
                <button className="track-btn ddz-btn ddz-btn-pass" data-testid="ddz-action-pass" onClick={handlePass}>
                  <SkipForward size={14} /> 不出
                </button>
              )}
              <button
                className="track-btn ddz-btn ddz-btn-play"
                data-testid="ddz-action-play"
                onClick={handlePlay}
                disabled={selectedCards.length === 0}
              >
                <Play size={14} /> 出牌
              </button>
            </div>
          )}
          {selectedBadge ? (
            <div className="ddz-selected-pattern" data-testid="ddz-selected-pattern">
              <span
                className={`ddz-pattern-capsule ddz-pattern-${selectedBadge.tone}`}
                data-testid={selectedBadge.testId}
                data-pattern={selectedBadge.kind}
              >
                {selectedBadge.label}
              </span>
              <span className="ddz-selected-count">已选 {selectedCards.length} 张</span>
            </div>
          ) : selectedPatternText ? (
            <div style={{ textAlign: 'center', marginTop: 8, fontSize: 13, color: 'var(--text-secondary)' }}>
              当前牌型：{selectedPatternText}
            </div>
          ) : null}
        </div>
      )}

      <button className="track-btn ddz-btn ddz-btn-hint" data-testid="ddz-exit" onClick={requestLeave}>
        <ArrowLeft size={14} /> {session ? '退出房间' : '退出'}
      </button>

      {leaveConfirmOpen && (
        <div className="ddz-confirm-backdrop" data-testid="ddz-leave-confirm">
          <div className="ddz-confirm-card" role="dialog" aria-modal="true" aria-labelledby="ddz-leave-confirm-title">
            <div className="ddz-confirm-title" id="ddz-leave-confirm-title">
              确认退出房间？
            </div>
            <p className="ddz-confirm-desc">对局中退出将判负/放弃本局，退出后本局不可恢复。</p>
            <div className="ddz-confirm-actions">
              <button className="track-btn" data-testid="ddz-leave-confirm-cancel" onClick={() => setLeaveConfirmOpen(false)}>
                继续对局
              </button>
              <button className="track-btn ddz-btn ddz-btn-pass" data-testid="ddz-leave-confirm-ok" onClick={confirmLeave}>
                确认退出
              </button>
            </div>
          </div>
        </div>
      )}
      </div>
    </div>
  )
}
