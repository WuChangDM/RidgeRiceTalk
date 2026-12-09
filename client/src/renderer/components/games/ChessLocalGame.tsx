import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react'
import { RotateCcw, ArrowLeft, Trophy, Eye, Bot } from 'lucide-react'
import { minigameAction, leaveMinigameRoom, submitScore, getMyScore } from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'
import { enqueuePendingScore } from '@lib/pendingScoreQueue'
import LeaderboardPanel from './LeaderboardPanel'
import { playGameAudio } from '@lib/audioManager'

// 国际象棋（联机）：服务端 corentings/chess 为权威规则引擎，
// 前端仅负责棋盘渲染、走子输入与升变选择，完整规则（王车易位/吃过路兵/升变/将死/逼和）由服务端判定。
// 本地模式（无 session）：简化规则 + 贪心 AI 单机对弈，玩家执白，AI 执黑；
// 击败 AI 的用时写入排行榜（gameType "chess-local"，维度「最短用时(秒)」，升序）。
//
// 视觉与交互对齐 lichess 2D 棋盘：棋子为本仓自绘 CC0 SVG（task-91 资产，几何剪影）、
// 米棕格 #f0d9b5/#b58863、上一步/选中高亮 rgba(155,199,0,0.41)、将军红色径向光、
// 合法落点绿点（吃子为环）、棋子 transform 120ms 滑动 + 吃子淡出、拖拽/点击双模式、内侧坐标小字。
// 兼容说明：棋盘格保持原生 button + 屏幕阅读器辅助的 Unicode 棋子文本（.rtc-chess-sr），
// 既是无障碍要求，也维持既有测试「前 64 个 button 文本 = 棋子」的 DOM 契约。

type PieceColor = 'white' | 'black'
type PieceType = 'king' | 'queen' | 'rook' | 'bishop' | 'knight' | 'pawn'

interface Piece { type: PieceType; color: PieceColor }

interface ChessState {
  board: (Piece | null)[][]
  currentPlayer: string | null
  players: string[]
  winner: string | 'draw' | null
  draw?: boolean
  started: boolean
  selected: { r: number; c: number } | null
}

const INITIAL: (Piece | null)[][] = [
  [{ type: 'rook', color: 'black' }, { type: 'knight', color: 'black' }, { type: 'bishop', color: 'black' }, { type: 'queen', color: 'black' }, { type: 'king', color: 'black' }, { type: 'bishop', color: 'black' }, { type: 'knight', color: 'black' }, { type: 'rook', color: 'black' }],
  Array(8).fill({ type: 'pawn', color: 'black' }),
  Array(8).fill(null),
  Array(8).fill(null),
  Array(8).fill(null),
  Array(8).fill(null),
  Array(8).fill({ type: 'pawn', color: 'white' }),
  [{ type: 'rook', color: 'white' }, { type: 'knight', color: 'white' }, { type: 'bishop', color: 'white' }, { type: 'queen', color: 'white' }, { type: 'king', color: 'white' }, { type: 'bishop', color: 'white' }, { type: 'knight', color: 'white' }, { type: 'rook', color: 'white' }],
]

const PIECE_SYMBOL: Record<PieceType, { white: string; black: string }> = {
  king: { white: '♔', black: '♚' },
  queen: { white: '♕', black: '♛' },
  rook: { white: '♖', black: '♜' },
  bishop: { white: '♗', black: '♝' },
  knight: { white: '♘', black: '♞' },
  pawn: { white: '♙', black: '♟' },
}

const PIECE_NAME_CN: Record<PieceType, string> = {
  king: '王', queen: '后', rook: '车', bishop: '象', knight: '马', pawn: '兵',
}

// 棋子 SVG 为本仓自绘 CC0 资产（`assets/games/boards/chess/`，几何剪影，无第三方素材）。
// new URL(...) 写法：vite 开发/构建均会解析为静态资源 URL，且无需引入 vite/client 类型声明。
const PIECE_SRC: Record<string, string> = {
  wk: new URL('../../assets/games/boards/chess/w-k.svg', import.meta.url).href,
  wq: new URL('../../assets/games/boards/chess/w-q.svg', import.meta.url).href,
  wr: new URL('../../assets/games/boards/chess/w-r.svg', import.meta.url).href,
  wb: new URL('../../assets/games/boards/chess/w-b.svg', import.meta.url).href,
  wn: new URL('../../assets/games/boards/chess/w-n.svg', import.meta.url).href,
  wp: new URL('../../assets/games/boards/chess/w-p.svg', import.meta.url).href,
  bk: new URL('../../assets/games/boards/chess/b-k.svg', import.meta.url).href,
  bq: new URL('../../assets/games/boards/chess/b-q.svg', import.meta.url).href,
  br: new URL('../../assets/games/boards/chess/b-r.svg', import.meta.url).href,
  bb: new URL('../../assets/games/boards/chess/b-b.svg', import.meta.url).href,
  bn: new URL('../../assets/games/boards/chess/b-n.svg', import.meta.url).href,
  bp: new URL('../../assets/games/boards/chess/b-p.svg', import.meta.url).href,
}

const pieceKey = (color: PieceColor, type: PieceType) => `${color[0]}${type[0]}`

// 对局音效：统一走 lib/audioManager（task-78），与象棋共用 xq.* 音色；
// 旧 game-*.wav 的本地 <audio> 播放已移除（事件 key 见 assets/sounds/games/manifest.json）。
type SfxKind = 'move' | 'capture' | 'check'
const SFX_KEYS: Record<SfxKind, string> = { move: 'xq.move', capture: 'xq.capture', check: 'xq.check' }

// 统一音频内核：失败静默，不会抛错（无 AudioContext 的环境自动降级）。
function playSfx(kind: SfxKind) {
  void playGameAudio(SFX_KEYS[kind])
}

/** 终局/辅助事件统一入口。 */
function playXqSfx(key: 'xq.checkmate' | 'xq.draw' | 'xq.illegal' | 'xq.undo' | 'xq.resign' | 'xq.select') {
  void playGameAudio(key)
}

// ===== lichess 风格视觉常量 =====
const SQ = 56 // 每格像素
const FILES = 'abcdefgh'
const LIGHT_SQ = '#f0d9b5'
const DARK_SQ = '#b58863'
const HIGHLIGHT = 'rgba(155,199,0,0.41)' // 上一步/选中高亮
const DOT = 'rgba(20,85,30,0.5)' // 合法落点绿点/环
const CHECK_GLOW = 'radial-gradient(ellipse at center, rgba(255,0,0,0.8) 0%, rgba(220,0,0,0.5) 32%, rgba(170,0,0,0.14) 82%, rgba(170,0,0,0) 100%)'

const PROMO_CHOICES: { key: string; type: PieceType; label: string }[] = [
  { key: 'q', type: 'queen', label: '后' },
  { key: 'r', type: 'rook', label: '车' },
  { key: 'b', type: 'bishop', label: '象' },
  { key: 'n', type: 'knight', label: '马' },
]

function cloneBoard(board: (Piece | null)[][]): (Piece | null)[][] {
  return board.map(row => [...row])
}

// ===== 本地模式专用简化规则（联机模式不使用，权威判定在服务端）=====
function inBounds(r: number, c: number): boolean {
  return r >= 0 && r < 8 && c >= 0 && c < 8
}
function isPathClear(board: (Piece | null)[][], fromR: number, fromC: number, toR: number, toC: number): boolean {
  const dr = Math.sign(toR - fromR), dc = Math.sign(toC - fromC)
  let r = fromR + dr, c = fromC + dc
  while (r !== toR || c !== toC) {
    if (board[r][c]) return false
    r += dr; c += dc
  }
  return true
}
function isLegalMove(board: (Piece | null)[][], fromR: number, fromC: number, toR: number, toC: number): boolean {
  if (!inBounds(toR, toC)) return false
  const piece = board[fromR][fromC]
  if (!piece) return false
  const target = board[toR][toC]
  if (target && target.color === piece.color) return false
  const dr = toR - fromR, dc = toC - fromC
  const absDr = Math.abs(dr), absDc = Math.abs(dc)
  switch (piece.type) {
    case 'king': return absDr <= 1 && absDc <= 1
    case 'queen': return (absDr === 0 || absDc === 0 || absDr === absDc) && isPathClear(board, fromR, fromC, toR, toC)
    case 'rook': return (absDr === 0 || absDc === 0) && isPathClear(board, fromR, fromC, toR, toC)
    case 'bishop': return absDr === absDc && isPathClear(board, fromR, fromC, toR, toC)
    case 'knight': return (absDr === 2 && absDc === 1) || (absDr === 1 && absDc === 2)
    case 'pawn': {
      const dir = piece.color === 'white' ? -1 : 1
      const startRow = piece.color === 'white' ? 6 : 1
      if (dc === 0 && !target) {
        if (dr === dir) return true
        if (fromR === startRow && dr === 2 * dir && !board[fromR + dir][fromC]) return true
      }
      if (Math.abs(dc) === 1 && dr === dir && target) return true
      return false
    }
  }
}

// 是否升变走法（兵到达对方底线）
function isPromotionMove(board: (Piece | null)[][], fromR: number, fromC: number, toR: number): boolean {
  const p = board[fromR][fromC]
  if (!p || p.type !== 'pawn') return false
  return (p.color === 'white' && toR === 0) || (p.color === 'black' && toR === 7)
}

// ===== 本地单机：玩家执白 vs 贪心 AI 执黑 =====
const LOCAL_HUMAN = '__local_human__'
const LOCAL_AI = '__local_ai__'
const LOCAL_HUMAN_COLOR: PieceColor = 'white'
const LOCAL_AI_COLOR: PieceColor = 'black'

const PIECE_VALUE: Record<PieceType, number> = {
  pawn: 1, knight: 3, bishop: 3, rook: 5, queen: 9, king: 100,
}

/** (r,c) 是否被 byColor 一方攻击（用于 AI 避免送子 / 将军视觉提示）。 */
function isAttacked(board: (Piece | null)[][], r: number, c: number, byColor: PieceColor): boolean {
  for (let fr = 0; fr < 8; fr++) {
    for (let fc = 0; fc < 8; fc++) {
      const p = board[fr][fc]
      if (!p || p.color !== byColor) continue
      if (isLegalMove(board, fr, fc, r, c)) return true
    }
  }
  return false
}

/** 找到某方国王的位置（将军高亮 / 将军音效判定用）。 */
function findKing(board: (Piece | null)[][], color: PieceColor): { r: number; c: number } | null {
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = board[r][c]
      if (p && p.type === 'king' && p.color === color) return { r, c }
    }
  }
  return null
}

/**
 * 贪心 AI：优先吃子（按子力价值），并避免把棋子送到对方可吃的位置；
 * 同分随机选择一个，避免每局完全一样。仅用于本地单机模式。
 */
function aiChooseMove(board: (Piece | null)[][], aiColor: PieceColor): { fromR: number; fromC: number; toR: number; toC: number } | null {
  const opponent: PieceColor = aiColor === 'white' ? 'black' : 'white'
  const candidates: { move: { fromR: number; fromC: number; toR: number; toC: number }; score: number }[] = []

  for (let fr = 0; fr < 8; fr++) {
    for (let fc = 0; fc < 8; fc++) {
      const piece = board[fr][fc]
      if (!piece || piece.color !== aiColor) continue
      for (let tr = 0; tr < 8; tr++) {
        for (let tc = 0; tc < 8; tc++) {
          if (!isLegalMove(board, fr, fc, tr, tc)) continue
          const captured = board[tr][tc]
          let score = captured ? PIECE_VALUE[captured.type] : 0
          // 落在被攻击的格子上：按被吃损失扣分（王被攻击则极不情愿）。
          if (isAttacked(board, tr, tc, opponent)) {
            score -= PIECE_VALUE[piece.type] * (piece.type === 'king' ? 10 : 1)
          }
          // 轻微偏好推进中心，避免开局在角落打转。
          score += (3.5 - Math.abs(tr - 3.5)) * 0.05 + (3.5 - Math.abs(tc - 3.5)) * 0.05
          candidates.push({ move: { fromR: fr, fromC: fc, toR: tr, toC: tc }, score })
        }
      }
    }
  }
  if (candidates.length === 0) return null
  const best = Math.max(...candidates.map((c) => c.score))
  const top = candidates.filter((c) => Math.abs(c.score - best) < 1e-9)
  return top[Math.floor(Math.random() * top.length)].move
}

// ===== 棋子层：带稳定 id 的节点，用于 transform 滑动 / 吃子淡出动画 =====
interface PieceNode {
  id: number
  type: PieceType
  color: PieceColor
  r: number
  c: number
  captured: boolean // 已被吃：淡出中，下一拍移除
  spawn: boolean    // 刚出现（升变等）：淡入，不参与 transform 过渡
}

function buildNodesFromBoard(board: (Piece | null)[][]): PieceNode[] {
  const nodes: PieceNode[] = []
  let id = 1
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = board[r][c]
      if (p) nodes.push({ id: id++, type: p.type, color: p.color, r, c, captured: false, spawn: false })
    }
  }
  return nodes
}

interface BoardDiff {
  from: { r: number; c: number }
  to: { r: number; c: number }
  captured: boolean
}

/**
 * 对比前后两局面，识别「一步棋」的起点/终点/是否吃子。
 * 返回 null 表示这不是一步棋（初次同步、重开一局、多子变动的一致性刷新），不播音效不高亮。
 * 支持：普通走/吃（2 处差异）、吃过路兵（3 处）、王车易位（4 处，取王的移动）。
 */
function diffToMove(prev: (Piece | null)[][], next: (Piece | null)[][]): BoardDiff | null {
  const diffs: { r: number; c: number; before: Piece | null; after: Piece | null }[] = []
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const b = prev[r][c], a = next[r][c]
      if (b === a || (b && a && b.type === a.type && b.color === a.color)) continue
      diffs.push({ r, c, before: b, after: a })
    }
  }
  if (diffs.length === 2) {
    // 普通：一处变空（起点）、一处出现棋子（终点）
    const left = diffs.find((d) => d.after === null)
    const arrived = diffs.find((d) => d.after !== null)
    if (left && arrived && left.before) return { from: { r: left.r, c: left.c }, to: { r: arrived.r, c: arrived.c }, captured: !!arrived.before }
    return null
  }
  if (diffs.length === 3) {
    // 吃过路兵：终点出现棋子、起点变空、被吃兵格变空
    const arrived = diffs.find((d) => d.after !== null)
    const empties = diffs.filter((d) => d.after === null)
    if (arrived && empties.length === 2) {
      // 起点是「与终点同行、与空格同列」的那个空格（兵斜吃落点与被吃兵同行）
      const pawnFrom = empties.find((e) => e.r === arrived.r) || empties[0]
      return { from: { r: pawnFrom.r, c: pawnFrom.c }, to: { r: arrived.r, c: arrived.c }, captured: true }
    }
    return null
  }
  if (diffs.length === 4) {
    // 王车易位：取王的移动作为 lastMove
    const kingTo = diffs.find((d) => d.after?.type === 'king')
    const kingFrom = diffs.find((d) => d.before?.type === 'king')
    if (kingTo && kingFrom && kingTo.r === kingFrom.r && Math.abs(kingTo.c - kingFrom.c) === 2) {
      return { from: { r: kingFrom.r, c: kingFrom.c }, to: { r: kingTo.r, c: kingTo.c }, captured: false }
    }
    return null
  }
  return null
}

/** 棋子图片（本仓自绘 CC0 SVG，`assets/games/boards/chess/`）。 */
function PieceImg({ color, type, size, style }: { color: PieceColor; type: PieceType; size: number; style?: CSSProperties }) {
  return (
    <img
      src={PIECE_SRC[pieceKey(color, type)]}
      alt={`${color === 'white' ? '白' : '黑'}${PIECE_NAME_CN[type]}`}
      draggable={false}
      style={{ width: size, height: size, display: 'block', pointerEvents: 'none', ...style }}
    />
  )
}

export default function ChessLocalGame({ onExit }: { onExit: () => void }) {
  const user = useAuthStore((s) => s.user)
  const session = useMinigameStore((s) => s.currentSession)
  const storePlayers = useMinigameStore((s) => s.players)
  const myRole = useMinigameStore((s) => s.myRole)
  const gameState = useMinigameStore((s) => s.gameState) as ChessState | null
  const updateGameState = useMinigameStore((s) => s.updateGameState)
  const setCurrentSession = useMinigameStore((s) => s.setCurrentSession)
  const setPlayers = useMinigameStore((s) => s.setPlayers)

  const [error, setError] = useState<string | null>(null)
  // 升变选择：待确认的升变走法（online=true 时确认后提交服务端，否则应用本地走法）
  const [pendingPromo, setPendingPromo] = useState<{ fromR: number; fromC: number; toR: number; toC: number; online: boolean } | null>(null)

  const userId = user?.id || ''
  const isSpectator = myRole === 'spectator'
  const isLocal = !session

  const myColor = useMemo<PieceColor | null>(() => {
    const players = gameState?.players || []
    if (players[0] === userId) return 'white'
    if (players[1] === userId) return 'black'
    return null
  }, [gameState?.players, userId])

  const isMyTurn = !isSpectator && gameState?.currentPlayer === userId

  // 初始化联机状态（权威 state 由服务端提供后会被覆盖）
  useEffect(() => {
    if (isLocal || gameState || isSpectator) return
    if (storePlayers.length >= 2) {
      const players = storePlayers.slice(0, 2).map((p) => p.userId)
      updateGameState(() => ({
        board: cloneBoard(INITIAL),
        currentPlayer: players[0] || null,
        players,
        winner: null,
        started: true,
        selected: null,
      }))
    }
  }, [isLocal, gameState, storePlayers, isSpectator, updateGameState])

  const [localState, setLocalState] = useState<ChessState>(() => ({
    board: cloneBoard(INITIAL),
    currentPlayer: userId,
    players: [userId],
    winner: null,
    started: true,
    selected: null,
  }))
  // 本地模式的轮次（此前硬编码为白方，导致黑方永远无法走子）。
  const [localTurn, setLocalTurn] = useState<PieceColor>(LOCAL_HUMAN_COLOR)
  // 本地模式计时：击败 AI 的用时（秒）写入排行榜。
  const [elapsed, setElapsed] = useState(0)
  const localStartedAtRef = useRef<number>(Date.now())
  const [showLeaderboard, setShowLeaderboard] = useState(false)
  const [bestTime, setBestTime] = useState(0)
  const localSubmittedRef = useRef(false)

  const activeState = isLocal ? localState : gameState
  const displayBoard = activeState?.board || INITIAL
  const displaySelected = activeState?.selected || null

  // 本地模式的胜负记在 localState 上（winner 为 LOCAL_HUMAN / LOCAL_AI 哨兵值）。
  const winner = isLocal
    ? localState.winner
    : (gameState?.winner || (gameState?.draw ? 'draw' : null))

  const currentTurnColor: PieceColor = useMemo(() => {
    if (isLocal) return localTurn
    const players = gameState?.players || []
    if (players[0] === gameState?.currentPlayer) return 'white'
    if (players[1] === gameState?.currentPlayer) return 'black'
    return 'white'
  }, [isLocal, localTurn, gameState])

  // 联机执黑时棋盘翻转（白方永远在下方视角由执方决定，lichess 行为）。
  const flipped = !isLocal && myColor === 'black'
  // 格子坐标 ↔ 网格坐标（翻转时行列各做 7-x 镜像）
  const toGrid = (r: number, c: number) => (flipped ? { gr: 7 - r, gc: 7 - c } : { gr: r, gc: c })
  const fromGrid = (gr: number, gc: number) => (flipped ? { r: 7 - gr, c: 7 - gc } : { r: gr, c: gc })

  // ===== 上一步高亮 + 走子音效：由「局面 diff」统一驱动（本地/联机共用一条路径）=====
  const [lastMove, setLastMove] = useState<BoardDiff | null>(null)
  const prevBoardRef = useRef<(Piece | null)[][] | null>(null)

  useLayoutEffect(() => {
    const prev = prevBoardRef.current
    prevBoardRef.current = displayBoard
    if (!prev || prev === displayBoard) return
    const diff = diffToMove(prev, displayBoard)
    if (!diff) {
      // 重开/同步刷新：清除上一步高亮，不播放走子音效
      setLastMove(null)
      return
    }
    setLastMove(diff)
    // 音效优先级：将军 > 吃子 > 普通走子
    const mover = displayBoard[diff.to.r][diff.to.c]
    if (!mover) return
    const opponent: PieceColor = mover.color === 'white' ? 'black' : 'white'
    const oppKing = findKing(displayBoard, opponent)
    if (oppKing && isAttacked(displayBoard, oppKing.r, oppKing.c, mover.color)) playSfx('check')
    else if (diff.captured) playSfx('capture')
    else playSfx('move')
  }, [displayBoard])

  // ===== 棋子层同步：棋子带稳定 id，跨局面匹配以产生滑动/淡出动画 =====
  const [pieces, setPieces] = useState<PieceNode[]>(() => buildNodesFromBoard(displayBoard))
  const piecesRef = useRef<PieceNode[]>(pieces)
  const pieceIdRef = useRef(33)

  useLayoutEffect(() => {
    const prevAlive = piecesRef.current.filter((p) => !p.captured)
    const targets: { r: number; c: number; piece: Piece }[] = []
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const p = displayBoard[r][c]
        if (p) targets.push({ r, c, piece: p })
      }
    }
    const remaining = [...prevAlive]
    const nextAlive: PieceNode[] = []
    const spawnedTargets: typeof targets = []
    for (const t of targets) {
      // 同格同型优先（棋子未动），否则就近匹配同型同色（产生 transform 滑动动画）
      let idx = remaining.findIndex((p) => p.r === t.r && p.c === t.c && p.type === t.piece.type && p.color === t.piece.color)
      if (idx < 0) {
        let best = -1
        let bestDist = Infinity
        for (let i = 0; i < remaining.length; i++) {
          const p = remaining[i]
          if (p.type !== t.piece.type || p.color !== t.piece.color) continue
          const d = Math.abs(p.r - t.r) + Math.abs(p.c - t.c)
          if (d < bestDist) { bestDist = d; best = i }
        }
        idx = best
      }
      if (idx >= 0) {
        const p = remaining[idx]
        remaining.splice(idx, 1)
        nextAlive.push({ ...p, r: t.r, c: t.c, captured: false, spawn: false })
      } else {
        spawnedTargets.push(t)
      }
    }
    // remaining 中剩下的是被吃掉的棋子：保留一拍做淡出，随后移除
    const dying: PieceNode[] = remaining.map((p) => ({ ...p, captured: true }))
    const spawns: PieceNode[] = spawnedTargets.map((t) => ({
      id: pieceIdRef.current++, type: t.piece.type, color: t.piece.color, r: t.r, c: t.c, captured: false, spawn: true,
    }))
    const next = [...nextAlive, ...spawns, ...dying]
    piecesRef.current = next
    setPieces(next)
    if (dying.length > 0) {
      window.setTimeout(() => {
        piecesRef.current = piecesRef.current.filter((p) => !p.captured)
        setPieces([...piecesRef.current])
      }, 240)
    }
  }, [displayBoard])

  function updateActiveState(patch: Partial<ChessState>) {
    if (isLocal) setLocalState((s) => ({ ...s, ...patch }))
    else updateGameState((s) => ({ ...s, ...patch }))
  }

  // ---- 本地单机：排行榜与计时 ----

  // 服务端已有的最短用时（该维度越小越好）。
  useEffect(() => {
    if (!isLocal) return
    getMyScore('chess-local')
      .then((res: any) => setBestTime(res?.data?.bestScore || 0))
      .catch(() => { /* 离线时仅本地展示 */ })
  }, [isLocal])

  const submitTime = async (seconds: number) => {
    if (seconds <= 0) return
    if (bestTime > 0 && seconds >= bestTime) return
    try {
      const res: any = await submitScore('chess-local', seconds)
      const nb = res?.data?.bestScore || seconds
      setBestTime(nb)
    } catch {
      // 提交失败不影响对局；S-4：落盘待补报队列（asc：用时越短越好），
      // 恢复联网后由 MinigamesPanel 补报
      if (user?.id) enqueuePendingScore({ userId: user.id, gameType: 'chess-local', score: seconds, scoreOrder: 'asc' })
    }
  }

  // 计时：本地对局进行中每秒刷新。
  useEffect(() => {
    if (!isLocal || winner) return
    const id = setInterval(() => {
      setElapsed(Math.floor((Date.now() - localStartedAtRef.current) / 1000))
    }, 1000)
    return () => clearInterval(id)
  }, [isLocal, winner])

  // 击败 AI → 结算用时并提交（每局只提交一次）。
  useEffect(() => {
    if (!isLocal || winner !== LOCAL_HUMAN || localSubmittedRef.current) return
    localSubmittedRef.current = true
    const seconds = Math.max(1, Math.floor((Date.now() - localStartedAtRef.current) / 1000))
    setElapsed(seconds)
    void submitTime(seconds)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLocal, winner])

  // 本地模式：应用一步已确认的走法（含升变子），轮转交对方，吃王判负。
  const applyLocalMove = (fromR: number, fromC: number, toR: number, toC: number, promoType?: PieceType) => {
    const board = displayBoard
    const movingPiece = board[fromR][fromC]
    if (!movingPiece) return
    const nextBoard = cloneBoard(board)
    const captured = nextBoard[toR][toC]
    const promoted = promoType
      ? { type: promoType, color: movingPiece.color }
      : (isPromotionMove(board, fromR, fromC, toR) ? { type: 'queen' as PieceType, color: movingPiece.color } : movingPiece)
    nextBoard[toR][toC] = promoted
    nextBoard[fromR][fromC] = null
    setLocalState({
      ...localState,
      board: nextBoard,
      currentPlayer: userId,
      winner: captured?.type === 'king'
        ? (movingPiece.color === LOCAL_HUMAN_COLOR ? LOCAL_HUMAN : LOCAL_AI)
        : null,
      started: true,
      selected: null,
    })
    setLocalTurn(movingPiece.color === 'white' ? 'black' : 'white')
  }

  // AI 回合：自动走子（贪心），并在吃掉白王时结束对局。
  useEffect(() => {
    if (!isLocal || winner || localTurn !== LOCAL_AI_COLOR) return
    const timer = setTimeout(() => {
      setLocalState((s) => {
        const move = aiChooseMove(s.board, LOCAL_AI_COLOR)
        if (!move) return s
        const nextBoard = cloneBoard(s.board)
        const captured = nextBoard[move.toR][move.toC]
        nextBoard[move.toR][move.toC] = nextBoard[move.fromR][move.fromC]
        nextBoard[move.fromR][move.fromC] = null
        if (isPromotionMove(s.board, move.fromR, move.fromC, move.toR)) {
          nextBoard[move.toR][move.toC] = { type: 'queen', color: LOCAL_AI_COLOR }
        }
        return {
          ...s,
          board: nextBoard,
          winner: captured?.type === 'king' ? LOCAL_AI : null,
          selected: null,
        }
      })
      setLocalTurn(LOCAL_HUMAN_COLOR)
    }, 400)
    return () => clearTimeout(timer)
  }, [isLocal, winner, localTurn])

  // 联机模式：提交走子到服务端权威引擎（可选升变子）
  const submitOnlineMove = async (fromR: number, fromC: number, toR: number, toC: number, promotion?: string) => {
    setError(null)
    try {
      await minigameAction(session!.sessionId, 'move_made', {
        from: { r: fromR, c: fromC },
        to: { r: toR, c: toC },
        ...(promotion ? { promotion } : {}),
      })
      // 权威局面由 WS move_made 事件 + GetState 刷新回填，这里仅清除选中态
      updateActiveState({ selected: null })
    } catch (e: any) {
      setError(e?.message || '移动失败')
    }
  }

  // 统一走子入口（点击落子与拖拽落子共用）：升变先弹选择窗，其余按模式分发。
  const attemptMove = (fromR: number, fromC: number, toR: number, toC: number) => {
    if (!isLocal && !isPromotionMove(displayBoard, fromR, fromC, toR)) {
      void submitOnlineMove(fromR, fromC, toR, toC)
      return
    }
    if (isPromotionMove(displayBoard, fromR, fromC, toR)) {
      setPendingPromo({ fromR, fromC, toR, toC, online: !isLocal })
      return
    }
    applyLocalMove(fromR, fromC, toR, toC)
  }

  // 点击交互：点自己棋子=选中（已选中则换选/取消），否则尝试走子。
  const handleClick = (r: number, c: number) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    if (!activeState || inputLocked) return
    const piece = displayBoard[r][c]
    const activeColor = isLocal ? currentTurnColor : myColor

    if (displaySelected) {
      if (displaySelected.r === r && displaySelected.c === c) {
        updateActiveState({ selected: null })
        return
      }
      const movingPiece = displayBoard[displaySelected.r][displaySelected.c]
      if (!movingPiece) {
        updateActiveState({ selected: null })
        return
      }
      // 点到自己的另一枚棋子：换选（lichess 行为），不视为走子
      if (piece && activeColor && piece.color === activeColor) {
        updateActiveState({ selected: { r, c } })
        return
      }
      if (!activeColor || movingPiece.color !== activeColor) {
        updateActiveState({ selected: null })
        return
      }
      if (isLocal && !isLegalMove(displayBoard, displaySelected.r, displaySelected.c, r, c)) {
        updateActiveState({ selected: null })
        return
      }
      attemptMove(displaySelected.r, displaySelected.c, r, c)
      return
    }

    if (piece && activeColor && piece.color === activeColor) {
      updateActiveState({ selected: { r, c } })
    }
  }

  // ===== 拖拽走子（lichess 双模式之二）：按住己方棋子拖到目标格 =====
  const boardRef = useRef<HTMLDivElement | null>(null)
  const suppressClickRef = useRef(false)
  const [dragGhost, setDragGhost] = useState<{ x: number; y: number; r: number; c: number; piece: Piece } | null>(null)
  const [dragHover, setDragHover] = useState<{ r: number; c: number } | null>(null)

  const squareFromPoint = (x: number, y: number): { r: number; c: number } | null => {
    const el = boardRef.current
    if (!el) return null
    const rect = el.getBoundingClientRect()
    const sqSize = rect.width / 8 || SQ
    const gc = Math.floor((x - rect.left) / sqSize)
    const gr = Math.floor((y - rect.top) / sqSize)
    if (gc < 0 || gc > 7 || gr < 0 || gr > 7) return null
    return fromGrid(gr, gc)
  }

  const handleSquarePointerDown = (e: ReactPointerEvent, r: number, c: number) => {
    if (inputLocked || e.button !== 0) return
    const piece = displayBoard[r][c]
    const activeColor = isLocal ? currentTurnColor : myColor
    if (!piece || !activeColor || piece.color !== activeColor) return

    const startX = e.clientX
    const startY = e.clientY
    let moved = false
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX
      const dy = ev.clientY - startY
      if (!moved && dx * dx + dy * dy > 25) moved = true // 超过 5px 视为拖拽，否则仍算点击
      if (!moved) return
      setDragGhost({ x: ev.clientX, y: ev.clientY, r, c, piece })
      setDragHover(squareFromPoint(ev.clientX, ev.clientY))
    }
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      setDragGhost(null)
      setDragHover(null)
      if (moved) {
        suppressClickRef.current = true
        window.setTimeout(() => { suppressClickRef.current = false }, 0)
        const target = squareFromPoint(ev.clientX, ev.clientY)
        if (target && (target.r !== r || target.c !== c)) {
          attemptMove(r, c, target.r, target.c)
        } else if (target) {
          // 拖回原格：等价于选中
          updateActiveState({ selected: { r, c } })
        }
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  // ===== 输入锁：对局结束 / 观战 / 联机未轮到 / 本地 AI 回合 =====
  const inputLocked = !!winner || isSpectator || (!isLocal && !isMyTurn) || (isLocal && localTurn !== LOCAL_HUMAN_COLOR)
  const activeColor = isLocal ? currentTurnColor : myColor

  // 选中棋子的合法落点（仅本地模式有完整客户端规则；联机由服务端权威判定，不预告落点）
  const legalTargets = useMemo(() => {
    if (!isLocal || !displaySelected || inputLocked) return []
    const list: { r: number; c: number; capture: boolean }[] = []
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (isLegalMove(displayBoard, displaySelected.r, displaySelected.c, r, c)) {
          list.push({ r, c, capture: !!displayBoard[r][c] })
        }
      }
    }
    return list
  }, [isLocal, displaySelected, displayBoard, inputLocked])

  // 将军高亮：当前该走的一方王被攻击（视觉提示；联机权威判定仍在服务端）
  const checkedSquare = useMemo(() => {
    const k = findKing(displayBoard, currentTurnColor)
    if (!k) return null
    const enemy: PieceColor = currentTurnColor === 'white' ? 'black' : 'white'
    return isAttacked(displayBoard, k.r, k.c, enemy) ? k : null
  }, [displayBoard, currentTurnColor])

  // 升变选择确认
  const handlePromoChoice = async (promoKey: string) => {
    if (!pendingPromo) return
    const { fromR, fromC, toR, toC, online } = pendingPromo
    setPendingPromo(null)
    if (online) {
      await submitOnlineMove(fromR, fromC, toR, toC, promoKey)
    } else {
      const type = (PROMO_CHOICES.find((ch) => ch.key === promoKey)?.type || 'queen') as PieceType
      applyLocalMove(fromR, fromC, toR, toC, type)
    }
  }

  const handleRestart = () => {
    if (isLocal) {
      setLocalState({
        board: cloneBoard(INITIAL),
        currentPlayer: userId,
        players: [userId],
        winner: null,
        started: true,
        selected: null,
      })
      // 重开一局：轮次与计时归零
      setLocalTurn(LOCAL_HUMAN_COLOR)
      localStartedAtRef.current = Date.now()
      localSubmittedRef.current = false
      setElapsed(0)
      setLastMove(null)
      return
    }
    // 联机：交给服务端重置，成功后由广播/权威刷新回填局面。
    // （此前先本地清盘再发请求，服务端拒绝时棋盘会与权威局面错位。）
    void minigameAction(session!.sessionId, 'game_restart', {})
      .then(() => setError(null))
      .catch((e: any) => setError(e?.message || '重新开始失败'))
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

  const statusText = useMemo(() => {
    if (isLocal) {
      if (winner === LOCAL_HUMAN) return '你赢了！'
      if (winner === LOCAL_AI) return '电脑获胜'
      if (winner === 'draw') return '平局！'
      return localTurn === LOCAL_HUMAN_COLOR ? '轮到你走棋（白棋）' : '电脑思考中…'
    }
    if (winner === 'draw') return '平局！'
    if (winner) return '获胜者: ' + (winner === userId ? '你' : '对手')
    if (isSpectator) return '观战模式中'
    // 服务端下发 state 里没有 started 字段，改用「是否已拿到权威局面」判定，
    // 否则对局中会一直显示「等待更多玩家加入…」。
    if (!gameState) return '正在同步对局…'
    if (isMyTurn) return `轮到你了（${myColor === 'white' ? '白棋' : '黑棋'}）`
    return '等待对手…'
  }, [isLocal, winner, localTurn, isSpectator, gameState, isMyTurn, myColor, userId])

  // ===== 结算面板数据：胜/负/和 + 用时 =====
  const result = useMemo<{ tone: 'win' | 'lose' | 'draw'; title: string; detail: string } | null>(() => {
    if (!winner) return null
    if (winner === 'draw') return { tone: 'draw', title: '和棋', detail: '势均力敌，握手言和' }
    const iWin = isLocal ? winner === LOCAL_HUMAN : winner === userId
    if (iWin) {
      return { tone: 'win', title: '你赢了！', detail: isLocal ? `击败电脑用时 ${elapsed} 秒` : '本局获胜' }
    }
    return { tone: 'lose', title: isLocal ? '电脑获胜' : '你输了', detail: isLocal ? '再接再厉，下一局更快拿下' : '再接再厉，扳回一局' }
  }, [winner, isLocal, userId, elapsed])

  // 渲染辅助：某格的叠加状态
  const lastMoveSet = useMemo(() => {
    if (!lastMove) return null
    return { from: `${lastMove.from.r}-${lastMove.from.c}`, to: `${lastMove.to.r}-${lastMove.to.c}` }
  }, [lastMove])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14, padding: 20, width: '100%' }}>
      {/* 组件级样式：屏幕阅读器文本 + 棋子淡入 + 结算面板入场动画 */}
      <style>{`
        .rtc-chess-sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
        @keyframes rtc-chess-spawn { from { opacity: 0; } to { opacity: 1; } }
        @keyframes rtc-chess-result { from { opacity: 0; transform: translateY(10px) scale(0.96); } to { opacity: 1; transform: none; } }
      `}</style>

      <div style={{ fontSize: 20, fontWeight: 600 }}>{isLocal ? '国际象棋（单机）' : '国际象棋'}</div>
      <div style={{ fontSize: 16, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 8 }}>
        {winner && winner !== 'draw' ? <Trophy size={16} /> : null}
        {statusText}
      </div>

      {isLocal && (
        <div style={{ display: 'flex', gap: 12 }}>
          <div style={{ background: 'var(--bg-secondary)', padding: '6px 14px', borderRadius: 6, textAlign: 'center' }}>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>本局用时</div>
            <div style={{ fontSize: 16, fontWeight: 600 }}>{elapsed} 秒</div>
          </div>
          <div style={{ background: 'var(--bg-secondary)', padding: '6px 14px', borderRadius: 6, textAlign: 'center' }}>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>我的最短用时</div>
            <div style={{ fontSize: 16, fontWeight: 600 }}>{bestTime > 0 ? `${bestTime} 秒` : '—'}</div>
          </div>
        </div>
      )}

      {isSpectator && (
        <div style={{ fontSize: 13, color: '#9b59b6', background: 'rgba(155,89,182,0.15)', padding: '4px 12px', borderRadius: 10 }}>
          <Eye size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />观战模式：你只能观看对局
        </div>
      )}

      {error && <div style={{ color: '#e74c3c', fontSize: 13 }}>{error}</div>}

      {/* ===== lichess 风格棋盘 ===== */}
      <div
        ref={boardRef}
        style={{
          position: 'relative',
          width: SQ * 8,
          height: SQ * 8,
          borderRadius: 4,
          overflow: 'hidden',
          boxShadow: '0 6px 20px rgba(0,0,0,0.35)',
          border: '1px solid rgba(0,0,0,0.45)',
          userSelect: 'none',
          WebkitUserSelect: 'none',
        }}
      >
        {/* 格子层：64 个原生 button（点击/键盘可达，屏幕阅读器读出棋子） */}
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(8, ${SQ}px)`, gridTemplateRows: `repeat(8, ${SQ}px)` }}>
          {displayBoard.map((row, r) => row.map((cell, c) => {
            const { gr, gc } = toGrid(r, c)
            const isDark = (r + c) % 2 === 1
            const key = `${r}-${c}`
            const isSelected = displaySelected?.r === r && displaySelected?.c === c
            const isLast = lastMoveSet && (lastMoveSet.from === key || lastMoveSet.to === key)
            const isChecked = checkedSquare?.r === r && checkedSquare?.c === c
            const target = legalTargets.find((t) => t.r === r && t.c === c)
            const hoverSelf = dragHover?.r === r && dragHover?.c === c
            const showFile = flipped ? r === 0 : r === 7
            const showRank = flipped ? c === 7 : c === 0
            return (
              <button
                key={key}
                onClick={() => handleClick(r, c)}
                onPointerDown={(e) => handleSquarePointerDown(e, r, c)}
                onDragStart={(e) => e.preventDefault()}
                disabled={inputLocked}
                aria-label={`${FILES[c]}${8 - r}${cell ? ` ${cell.color === 'white' ? '白' : '黑'}${PIECE_NAME_CN[cell.type]}` : ' 空'}`}
                style={{
                  position: 'relative',
                  width: SQ, height: SQ,
                  padding: 0,
                  border: 'none',
                  background: isDark ? DARK_SQ : LIGHT_SQ,
                  cursor: inputLocked ? 'default' : 'pointer',
                  touchAction: 'none',
                }}
              >
                {/* 上一步/选中高亮 */}
                {(isSelected || isLast) && (
                  <span style={{ position: 'absolute', inset: 0, background: HIGHLIGHT, pointerEvents: 'none' }} />
                )}
                {/* 将军红色径向光 */}
                {isChecked && (
                  <span style={{ position: 'absolute', inset: 0, background: CHECK_GLOW, pointerEvents: 'none' }} />
                )}
                {/* 合法落点：空格=绿点，吃子=环 */}
                {target && !target.capture && (
                  <span style={{ position: 'absolute', left: '50%', top: '50%', width: '32%', height: '32%', margin: '-16% 0 0 -16%', borderRadius: '50%', background: DOT, pointerEvents: 'none' }} />
                )}
                {target && target.capture && (
                  <span style={{ position: 'absolute', inset: '5%', borderRadius: '50%', border: `${Math.round(SQ * 0.09)}px solid ${DOT}`, boxSizing: 'border-box', pointerEvents: 'none' }} />
                )}
                {/* 拖拽悬停格描边 */}
                {hoverSelf && (
                  <span style={{ position: 'absolute', inset: 0, boxShadow: 'inset 0 0 0 3px rgba(255,255,255,0.7)', pointerEvents: 'none' }} />
                )}
                {/* 内侧坐标小字（lichess 风格：左列显示行号、底行显示列名，颜色取对方格色） */}
                {showRank && (
                  <span style={{
                    position: 'absolute', top: 1, left: 2, fontSize: 10, fontWeight: 700, lineHeight: 1,
                    color: isDark ? LIGHT_SQ : DARK_SQ, pointerEvents: 'none',
                  }}>{8 - r}</span>
                )}
                {showFile && (
                  <span style={{
                    position: 'absolute', bottom: 1, right: 2, fontSize: 10, fontWeight: 700, lineHeight: 1,
                    color: isDark ? LIGHT_SQ : DARK_SQ, pointerEvents: 'none',
                  }}>{FILES[c]}</span>
                )}
                {/* 屏幕阅读器/测试可见的棋子文本（视觉上隐藏，棋子由上方图层绘制） */}
                <span className="rtc-chess-sr">{cell ? PIECE_SYMBOL[cell.type][cell.color] : ''}</span>
              </button>
            )
          }))}
        </div>

        {/* 棋子层：绝对定位 + transform 滑动（120ms）+ 吃子淡出（150ms），不拦截点击 */}
        <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
          {pieces.map((p) => {
            const { gr, gc } = toGrid(p.r, p.c)
            const isDragOrigin = !!dragGhost && dragGhost.r === p.r && dragGhost.c === p.c
            const isSelectedPiece = !p.captured && displaySelected?.r === p.r && displaySelected?.c === p.c
              && !!activeColor && p.color === activeColor
            return (
              <img
                key={p.id}
                src={PIECE_SRC[pieceKey(p.color, p.type)]}
                alt=""
                draggable={false}
                style={{
                  position: 'absolute',
                  left: 0, top: 0,
                  width: `${100 / 8}%`, height: `${100 / 8}%`,
                  transform: `translate(${gc * 100}%, ${gr * 100}%)`,
                  transition: p.spawn ? undefined : 'transform 120ms ease-out, opacity 150ms ease-out',
                  animation: p.spawn ? 'rtc-chess-spawn 160ms ease-out' : undefined,
                  opacity: p.captured ? 0 : (isDragOrigin ? 0 : 1),
                  filter: isSelectedPiece ? 'drop-shadow(0 3px 4px rgba(0,0,0,0.45))' : undefined,
                }}
              />
            )
          })}
        </div>

        {/* 结算面板：胜/负/和 + 用时（复用游戏内卡片样式，覆盖在棋盘上） */}
        {result && (
          <div style={{
            position: 'absolute', inset: 0, zIndex: 20,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: 'rgba(0,0,0,0.45)', backdropFilter: 'blur(2px)',
          }}>
            <div
              role="status"
              style={{
                background: 'var(--bg-secondary, #2b2d31)', borderRadius: 10, padding: '22px 30px',
                boxShadow: '0 8px 32px rgba(0,0,0,0.45)', minWidth: 240, textAlign: 'center',
                display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10,
                animation: 'rtc-chess-result 220ms ease-out',
                border: '1px solid var(--border, rgba(255,255,255,0.08))',
              }}
            >
              <div style={{
                width: 52, height: 52, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center',
                background: result.tone === 'win' ? 'rgba(46,204,113,0.15)' : result.tone === 'lose' ? 'rgba(231,76,60,0.15)' : 'rgba(241,196,15,0.15)',
              }}>
                <Trophy size={28} color={result.tone === 'win' ? '#2ecc71' : result.tone === 'lose' ? '#e74c3c' : '#f1c40f'} />
              </div>
              <div style={{
                fontSize: 20, fontWeight: 700,
                color: result.tone === 'win' ? '#2ecc71' : result.tone === 'lose' ? '#e74c3c' : '#f1c40f',
              }}>{result.title}</div>
              <div style={{ fontSize: 13, color: 'var(--text-secondary, #b9bbbe)' }}>{result.detail}</div>
              {isLocal && (
                <div style={{ fontSize: 13, color: 'var(--text-secondary, #b9bbbe)' }}>本局用时 <b style={{ color: 'var(--text-primary, #fff)' }}>{elapsed}</b> 秒</div>
              )}
              <div style={{ display: 'flex', gap: 10, marginTop: 6 }}>
                {!isSpectator && (
                  <button className="track-btn" onClick={handleRestart}>
                    <RotateCcw size={14} /> 再来一局
                  </button>
                )}
                <button className="track-btn" onClick={handleLeave}>
                  <ArrowLeft size={14} /> 返回
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 拖拽中的幽灵棋子：跟随光标（fixed 定位不受棋盘 overflow 裁剪） */}
      {dragGhost && (
        <img
          src={PIECE_SRC[pieceKey(dragGhost.piece.color, dragGhost.piece.type)]}
          alt=""
          draggable={false}
          style={{
            position: 'fixed', left: dragGhost.x, top: dragGhost.y,
            width: SQ, height: SQ, zIndex: 60,
            transform: 'translate(-50%, -50%) scale(1.12)',
            pointerEvents: 'none',
            filter: 'drop-shadow(0 6px 8px rgba(0,0,0,0.5))',
          }}
        />
      )}

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', justifyContent: 'center' }}>
        <button className="track-btn" onClick={handleRestart} disabled={isSpectator}>
          <RotateCcw size={14} /> 重新开始
        </button>
        {isLocal && (
          <button className="track-btn" onClick={() => setShowLeaderboard(true)}>
            <Trophy size={14} /> 排行榜
          </button>
        )}
        <button className="track-btn" onClick={handleLeave}>
          <ArrowLeft size={14} /> {session ? '退出房间' : '返回'}
        </button>
      </div>

      {isLocal && (
        <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 6 }}>
          <Bot size={13} /> 你执白棋，对手为贪心 AI；吃掉对方国王即获胜，用时越短排行榜排名越高。
        </div>
      )}

      {showLeaderboard && (
        <LeaderboardPanel gameType="chess-local" currentUserId={user?.id} onClose={() => setShowLeaderboard(false)} />
      )}

      {/* 升变选择弹窗（复用项目遮罩 + 卡片样式，棋子用自绘 SVG） */}
      {pendingPromo && (
        <div
          onClick={() => setPendingPromo(null)}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: 'var(--bg-secondary, #2b2d31)', borderRadius: 10, padding: 20,
              boxShadow: '0 8px 32px rgba(0,0,0,0.4)', minWidth: 280,
            }}
          >
            <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 14, color: 'var(--text-primary, #fff)' }}>
              选择升变棋子
            </div>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
              {PROMO_CHOICES.map((choice) => {
                const color = (pendingPromo.online ? myColor : LOCAL_HUMAN_COLOR) || 'white'
                return (
                  <button
                    key={choice.key}
                    className="track-btn"
                    onClick={() => handlePromoChoice(choice.key)}
                    style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, padding: '10px 14px' }}
                  >
                    <PieceImg color={color} type={choice.type} size={34} />
                    <span style={{ fontSize: 13 }}>{choice.label}</span>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
