import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RotateCcw, ArrowLeft, Trophy, Eye, Bot, Undo2, Flag, Handshake, Copy } from 'lucide-react'
import { minigameAction, leaveMinigameRoom, submitScore, getMyScore } from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'
import { useUIStore } from '@stores/ui/uiStore'
import { refreshMinigameState } from '@stores/minigame/authoritative'
import { enqueuePendingScore } from '@lib/pendingScoreQueue'
import { confirmDialog } from '@components/ui/ConfirmDialog'
import { useMinigameControls } from '@lib/useMinigameControls'
import LeaderboardPanel from './LeaderboardPanel'
import { playGameAudio } from '@lib/audioManager'
import {
  XIANGQI_PIECE_DIAMETER,
  XIANGQI_PIECE_FACE_RADIUS,
  XIANGQI_PIECE_FONT_SIZE,
  XIANGQI_PIECE_LIFT,
  XIANGQI_PIECE_RADIUS,
  XIANGQI_STAR_POINTS,
  xiangqiPieceEdge,
  xiangqiPieceFill,
  xiangqiPieceGlyphFill,
  xiangqiRiverLabels,
} from './xiangqi/xiangqiBoard'
import {
  formatXiangqiNotation,
  xiangqiMoveNotation,
  xiangqiUndoSteps,
  type XiangqiNotationInput,
} from './xiangqi/xiangqiNotation'
import { xiangqiPieceSvgUrl } from './xiangqi/xiangqiPieces'
import { xiangqiResultView } from './xiangqi/xiangqiResult'
import { moveXiangqiCursor, xiangqiKeyAction } from './xiangqi/xiangqiKeys'

// 中国象棋：联机模式（服务端 features/minigames/xiangqi 为权威规则引擎）+ 单机模式（本地 αβ 搜索 AI）。
// - 联机：客户端仅做棋盘渲染、选中/可落点预览与走子提交（move_made {from:{x,y},to:{x,y}}），
//   合法性/将军/绝杀/困毙判定全部以服务端权威 state 为准（广播与 GetState 回填）。
// - 单机：本地完整规则 + 深度 2 的 αβ 剪枝 AI（黑方），玩家执红先行；
//   击败 AI 的用时写入排行榜（gameType "xiangqi-local"，维度「最短用时(秒)」，升序）。
// - 音效：统一走 lib/audioManager 的 xq.* 事件（走子/吃子/将军/将死/和棋/非法/选中）。

type PieceColor = 'red' | 'black'
type PieceType = 'king' | 'advisor' | 'bishop' | 'knight' | 'rook' | 'cannon' | 'pawn'

interface Piece { type: PieceType; color: PieceColor }
type Board = (Piece | null)[][] // 10 行 × 9 列；行 0 = 黑方底线，行 9 = 红方底线

interface Pt { x: number; y: number }

interface Move { from: Pt; to: Pt }

/** 服务端权威 state（与 xiangqi 引擎字段一一对应）。 */
interface XiangqiState {
  board: Board
  currentPlayer: string | null
  players: string[]
  winner: string | null
  draw?: boolean
  check?: boolean
  endReason?: string
  lastMove?: Move | null
}

/** 单机本地 state。 */
interface LocalState {
  board: Board
  turn: PieceColor
  winner: 'human' | 'ai' | null
  endReason: string
  lastMove: Move | null
}

// ===== 棋盘几何常量（交叉点布局：px = MARGIN + x*CELL, py = MARGIN + y*CELL）=====

const COLS = 9
const ROWS = 10
const CELL = 54
const MARGIN = 34
const BOARD_W = MARGIN * 2 + CELL * (COLS - 1)
const BOARD_H = MARGIN * 2 + CELL * (ROWS - 1)

const px = (x: number) => MARGIN + x * CELL
const py = (y: number) => MARGIN + y * CELL

/** 棋子刻字（红下方黑上方）：与自绘 SVG 一致用传统字形（帥仕相俥傌炮兵 / 將士象車馬砲卒）；
 *  棋谱记谱仍走 `xiangqiNotation` 的简体通用字形，两者互不影响。 */
const PIECE_CHAR: Record<PieceColor, Record<PieceType, string>> = {
  red: { king: '帥', advisor: '仕', bishop: '相', knight: '傌', rook: '俥', cannon: '炮', pawn: '兵' },
  black: { king: '將', advisor: '士', bishop: '象', knight: '馬', rook: '車', cannon: '砲', pawn: '卒' },
}

// ===== 规则镜像（与服务端引擎同构；用于本地对局、AI 与联机可落点预览）=====

function initialBoard(): Board {
  const back = (color: PieceColor): (Piece | null)[] => ([
    { type: 'rook', color }, { type: 'knight', color }, { type: 'bishop', color },
    { type: 'advisor', color }, { type: 'king', color }, { type: 'advisor', color },
    { type: 'bishop', color }, { type: 'knight', color }, { type: 'rook', color },
  ])
  const emptyRow = (): (Piece | null)[] => Array(COLS).fill(null)
  const b: Board = []
  b[0] = back('black')
  b[1] = emptyRow()
  b[2] = emptyRow()
  b[2][1] = { type: 'cannon', color: 'black' }
  b[2][7] = { type: 'cannon', color: 'black' }
  b[3] = emptyRow()
  for (const x of [0, 2, 4, 6, 8]) b[3][x] = { type: 'pawn', color: 'black' }
  b[4] = emptyRow()
  b[5] = emptyRow()
  b[6] = emptyRow()
  for (const x of [0, 2, 4, 6, 8]) b[6][x] = { type: 'pawn', color: 'red' }
  b[7] = emptyRow()
  b[7][1] = { type: 'cannon', color: 'red' }
  b[7][7] = { type: 'cannon', color: 'red' }
  b[8] = emptyRow()
  b[9] = back('red')
  return b
}

function inBoard(x: number, y: number): boolean {
  return x >= 0 && x < COLS && y >= 0 && y < ROWS
}

function inPalace(x: number, y: number, color: PieceColor): boolean {
  if (x < 3 || x > 5) return false
  return color === 'red' ? y >= 7 && y <= 9 : y >= 0 && y <= 2
}

function ownHalf(x: number, y: number, color: PieceColor): boolean {
  return color === 'red' ? y >= 5 : y <= 4
}

function crossedRiver(x: number, y: number, color: PieceColor): boolean {
  return color === 'red' ? y <= 4 : y >= 5
}

function oppositeColor(c: PieceColor): PieceColor {
  return c === 'red' ? 'black' : 'red'
}

/** 伪合法走法（只看步法形状，不看走后被将军）。 */
function pseudoMoves(board: Board, x: number, y: number): Pt[] {
  const p = board[y][x]
  if (!p) return []
  const out: Pt[] = []
  const tryAdd = (nx: number, ny: number) => {
    if (!inBoard(nx, ny)) return
    const t = board[ny][nx]
    if (t && t.color === p.color) return
    out.push({ x: nx, y: ny })
  }
  switch (p.type) {
    case 'king': // 帅/将：九宫内直走一步
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nx = x + dx, ny = y + dy
        if (inBoard(nx, ny) && inPalace(nx, ny, p.color)) tryAdd(nx, ny)
      }
      break
    case 'advisor': // 仕/士：九宫内斜走一步
      for (const [dx, dy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
        const nx = x + dx, ny = y + dy
        if (inBoard(nx, ny) && inPalace(nx, ny, p.color)) tryAdd(nx, ny)
      }
      break
    case 'bishop': // 相/象：田字、塞象眼不可走、不过河
      for (const [dx, dy] of [[2, 2], [2, -2], [-2, 2], [-2, -2]] as const) {
        const nx = x + dx, ny = y + dy
        if (!inBoard(nx, ny) || !ownHalf(nx, ny, p.color)) continue
        if (board[y + dy / 2][x + dx / 2]) continue // 塞象眼
        tryAdd(nx, ny)
      }
      break
    case 'knight': // 马：日字、蹩马腿不可走
      for (const [dx, dy, lx, ly] of [
        [1, 2, 0, 1], [-1, 2, 0, 1], [1, -2, 0, -1], [-1, -2, 0, -1],
        [2, 1, 1, 0], [2, -1, 1, 0], [-2, 1, -1, 0], [-2, -1, -1, 0],
      ] as const) {
        const nx = x + dx, ny = y + dy
        if (!inBoard(nx, ny)) continue
        if (board[y + ly][x + lx]) continue // 蹩马腿
        tryAdd(nx, ny)
      }
      break
    case 'rook': // 车：直线任意步、不可越子
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        let nx = x + dx, ny = y + dy
        while (inBoard(nx, ny)) {
          const t = board[ny][nx]
          if (!t) out.push({ x: nx, y: ny })
          else {
            if (t.color !== p.color) out.push({ x: nx, y: ny })
            break
          }
          nx += dx; ny += dy
        }
      }
      break
    case 'cannon': // 炮：平移同车；吃子必须隔恰好一个炮架
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        let nx = x + dx, ny = y + dy
        let hasScreen = false
        while (inBoard(nx, ny)) {
          const t = board[ny][nx]
          if (!hasScreen) {
            if (!t) out.push({ x: nx, y: ny })
            else hasScreen = true
          } else if (t) {
            if (t.color !== p.color) out.push({ x: nx, y: ny }) // 隔子打
            break
          }
          nx += dx; ny += dy
        }
      }
      break
    case 'pawn': // 兵/卒：过河前只进一步；过河后可进可横、不可退
      tryAdd(x, y + (p.color === 'red' ? -1 : 1))
      if (crossedRiver(x, y, p.color)) {
        tryAdd(x - 1, y)
        tryAdd(x + 1, y)
      }
      break
  }
  return out
}

function findKing(board: Board, color: PieceColor): Pt | null {
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const p = board[y][x]
      if (p && p.type === 'king' && p.color === color) return { x, y }
    }
  }
  return null
}

/** 将/帅是否被将军（将帅照面按非法位置关系，一并按将军处理）。 */
function isKingInCheck(board: Board, color: PieceColor): boolean {
  const k = findKing(board, color)
  if (!k) return false
  // 照面：对方将/帅同列且中间无子。
  const ek = findKing(board, oppositeColor(color))
  if (ek && ek.x === k.x) {
    let blocked = false
    const step = ek.y > k.y ? -1 : 1
    for (let y = ek.y + step; y !== k.y; y += step) {
      if (board[y][k.x]) { blocked = true; break }
    }
    if (!blocked) return true
  }
  const enemy = oppositeColor(color)
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const p = board[y][x]
      if (!p || p.color !== enemy) continue
      if (pseudoMoves(board, x, y).some((t) => t.x === k.x && t.y === k.y)) return true
    }
  }
  return false
}

function applyMove(board: Board, from: Pt, to: Pt): Board {
  return board.map((row, yi) => row.map((cell, xi) => {
    if (yi === from.y && xi === from.x) return null
    if (yi === to.y && xi === to.x) return board[from.y][from.x]
    return cell
  }))
}

/** 某点的合法走法（走后不被将军，含照面约束）。 */
function legalMovesFrom(board: Board, x: number, y: number): Pt[] {
  const p = board[y][x]
  if (!p) return []
  return pseudoMoves(board, x, y).filter((to) => !isKingInCheck(applyMove(board, { x, y }, to), p.color))
}

function hasLegalMove(board: Board, color: PieceColor): boolean {
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const p = board[y][x]
      if (!p || p.color !== color) continue
      if (legalMovesFrom(board, x, y).length > 0) return true
    }
  }
  return false
}

// ===== 单机 AI：子力价值 + 深度 2 αβ 剪枝 =====

const PIECE_VALUE: Record<PieceType, number> = {
  rook: 9, cannon: 4.5, knight: 4, bishop: 2, advisor: 2, pawn: 1, king: 1000,
}

function pieceValue(p: Piece, x: number, y: number): number {
  // 兵过河升值（1 → 2），其余按基础子力。
  if (p.type === 'pawn' && crossedRiver(x, y, p.color)) return 2
  return PIECE_VALUE[p.type]
}

/** 局面评估：红方为正。 */
function evaluate(board: Board): number {
  let score = 0
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const p = board[y][x]
      if (!p) continue
      const v = pieceValue(p, x, y)
      score += p.color === 'red' ? v : -v
    }
  }
  return score
}

function allLegalMoves(board: Board, color: PieceColor): Move[] {
  const out: Move[] = []
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const p = board[y][x]
      if (!p || p.color !== color) continue
      for (const to of legalMovesFrom(board, x, y)) out.push({ from: { x, y }, to })
    }
  }
  return out
}

/** αβ 极小极大搜索；评估视角为红方（红最大化、黑最小化）。depth=0 时返回静态评估。 */
function search(board: Board, depth: number, alpha: number, beta: number, turn: PieceColor): number {
  const moves = allLegalMoves(board, turn)
  // 无合法走法：绝杀/困毙均判负；带 depth 偏置让更快的杀招得分更高。
  if (moves.length === 0) return turn === 'red' ? -10000 - depth : 10000 + depth
  if (depth === 0) return evaluate(board)
  // 吃子优先排序，提升剪枝效率。
  moves.sort((a, b) => {
    const va = board[a.to.y][a.to.x] ? pieceValue(board[a.to.y][a.to.x]!, a.to.x, a.to.y) : 0
    const vb = board[b.to.y][b.to.x] ? pieceValue(board[b.to.y][b.to.x]!, b.to.x, b.to.y) : 0
    return vb - va
  })
  if (turn === 'red') {
    let best = -Infinity
    for (const m of moves) {
      best = Math.max(best, search(applyMove(board, m.from, m.to), depth - 1, alpha, beta, 'black'))
      alpha = Math.max(alpha, best)
      if (beta <= alpha) break
    }
    return best
  }
  let best = Infinity
  for (const m of moves) {
    best = Math.min(best, search(applyMove(board, m.from, m.to), depth - 1, alpha, beta, 'red'))
    beta = Math.min(beta, best)
    if (beta <= alpha) break
  }
  return best
}

/** AI 选步：深度 2 αβ 搜索；同分随机挑一个，避免每局完全一样。 */
function aiChooseMove(board: Board, aiColor: PieceColor): Move | null {
  const moves = allLegalMoves(board, aiColor)
  if (moves.length === 0) return null
  const sign = aiColor === 'red' ? 1 : -1
  const scored = moves.map((m) => ({
    move: m,
    score: sign * search(applyMove(board, m.from, m.to), 1, -Infinity, Infinity, oppositeColor(aiColor)),
  }))
  const best = Math.max(...scored.map((s) => s.score))
  const top = scored.filter((s) => Math.abs(s.score - best) < 1e-9)
  return top[Math.floor(Math.random() * top.length)].move
}

// ===== 音效 =====

// 对局音效：统一走 lib/audioManager（task-78），事件 key 与 assets/sounds/games/manifest.json 对齐。
// 象棋与单机国际象棋共用 xq.* 一组音色；旧 game-*.wav 的散点播放已移除。
type SfxKind = 'move' | 'capture' | 'check'
const SFX_KEYS: Record<SfxKind, string> = { move: 'xq.move', capture: 'xq.capture', check: 'xq.check' }

function playSfx(kind: SfxKind) {
  void playGameAudio(SFX_KEYS[kind])
}

/** 播放任意 xq 事件（棋局类事件统一入口，失败静默）。 */
function playXqSfx(key: 'xq.checkmate' | 'xq.draw' | 'xq.illegal' | 'xq.undo' | 'xq.resign' | 'xq.select' | 'xq.hover') {
  void playGameAudio(key)
}

// ===== 棋子身份跟踪（用于 150ms 平移动画与吃子淡出）=====

interface PieceView {
  id: string
  piece: Piece
  x: number
  y: number
}

let pieceIdCounter = 0

/**
 * 根据新棋盘与最近一步，为棋子分配稳定 id：
 * lastMove 命中时把 from 点的 id 迁移到 to 点（触发 CSS 平移动画），
 * 其余点位沿用旧 id；找不到出处的棋子（开局/重开）分配新 id。
 */
function syncPieceViews(
  board: Board,
  lastMove: Move | null,
  prevMap: Map<string, string>,
  prevBoard: Board | null,
): { views: PieceView[]; fading: { id: string; piece: Piece; x: number; y: number }[]; map: Map<string, string> } {
  const map = new Map<string, string>()
  const views: PieceView[] = []
  const fading: { id: string; piece: Piece; x: number; y: number }[] = []

  // 吃子淡出：lastMove 的 to 点上原本有对方棋子 → 以旧 id 原位淡出。
  if (lastMove && prevBoard) {
    const captured = prevBoard[lastMove.to.y][lastMove.to.x]
    const mover = prevBoard[lastMove.from.y][lastMove.from.x]
    if (captured && (!mover || mover.color !== captured.color)) {
      fading.push({
        id: prevMap.get(`${lastMove.to.x},${lastMove.to.y}`) || `fade-${++pieceIdCounter}`,
        piece: captured,
        x: lastMove.to.x,
        y: lastMove.to.y,
      })
    }
  }

  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const p = board[y][x]
      if (!p) continue
      let id: string | undefined
      if (lastMove && lastMove.to.x === x && lastMove.to.y === y) {
        id = prevMap.get(`${lastMove.from.x},${lastMove.from.y}`)
        if (!id) id = prevMap.get(`${x},${y}`)
      } else {
        id = prevMap.get(`${x},${y}`)
      }
      if (!id || fading.some((f) => f.id === id)) id = `p-${++pieceIdCounter}`
      map.set(`${x},${y}`, id)
      views.push({ id, piece: p, x, y })
    }
  }
  return { views, fading, map }
}

// ===== 组件 =====

export default function XiangqiGame({ onExit }: { onExit: () => void }) {
  const user = useAuthStore((s) => s.user)
  const session = useMinigameStore((s) => s.currentSession)
  const storePlayers = useMinigameStore((s) => s.players)
  const myRole = useMinigameStore((s) => s.myRole)
  const gameState = useMinigameStore((s) => s.gameState) as XiangqiState | null
  const updateGameState = useMinigameStore((s) => s.updateGameState)
  const setCurrentSession = useMinigameStore((s) => s.setCurrentSession)
  const setPlayers = useMinigameStore((s) => s.setPlayers)
  const addToast = useUIStore((s) => s.addToast)

  const isLocal = !session
  const isSpectator = myRole === 'spectator'
  const userId = user?.id || ''
  const isHost = !session || session.hostId === userId

  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Pt | null>(null)
  const [keyCursor, setKeyCursor] = useState<Pt | null>(null)

  // ---- 联机模式状态 ----
  const myColor = useMemo<PieceColor | null>(() => {
    const players = gameState?.players || []
    if (players[0] === userId) return 'red'
    if (players[1] === userId) return 'black'
    return null
  }, [gameState?.players, userId])
  const isMyTurn = !isSpectator && gameState?.currentPlayer === userId

  // 联机初始化：服务端权威局面未到达前先给一张空开局盘（刷新后覆盖）。
  useEffect(() => {
    if (isLocal || gameState || isSpectator) return
    if (storePlayers.length >= 2) {
      const players = storePlayers.slice(0, 2).map((p) => p.userId)
      updateGameState(() => ({
        board: initialBoard(),
        currentPlayer: players[0] || null,
        players,
        winner: null,
        check: false,
        lastMove: null,
      }))
    }
  }, [isLocal, gameState, storePlayers, isSpectator, updateGameState])

  // ---- 单机模式状态 ----
  const [local, setLocal] = useState<LocalState>(() => ({
    board: initialBoard(),
    turn: 'red',
    winner: null,
    endReason: '',
    lastMove: null,
  }))
  // 本地计时与排行榜（与 chess-local 相同的最短用时 asc 机制）。
  const [elapsed, setElapsed] = useState(0)
  const localStartedAtRef = useRef(Date.now())
  const localSubmittedRef = useRef(false)
  const [bestTime, setBestTime] = useState(0)
  const [showLeaderboard, setShowLeaderboard] = useState(false)
  const [resultDismissed, setResultDismissed] = useState(false)

  // 棋谱（中文纵线记谱）与本地悔棋快照。
  const [notation, setNotation] = useState<XiangqiNotationInput[]>([])
  const recordedSigRef = useRef('')
  const localSnapshotsRef = useRef<LocalState[]>([])
  const [snapshotCount, setSnapshotCount] = useState(0)

  const board = isLocal ? local.board : gameState?.board || initialBoard()
  const lastMove = isLocal ? local.lastMove : gameState?.lastMove || null
  const onlineWinner = gameState?.winner || (gameState?.draw ? 'draw' : null)
  const winner = isLocal ? local.winner : onlineWinner
  // 将军方：联机取权威 check（= 当前行棋方被将军）；单机按行棋方现算。
  const checkColor: PieceColor | null = useMemo(() => {
    if (isLocal) {
      return !local.winner && isKingInCheck(local.board, local.turn) ? local.turn : null
    }
    if (!gameState || onlineWinner) return null
    const players = gameState.players || []
    const color = players[0] === gameState.currentPlayer ? 'red' : 'black'
    return gameState.check ? color : null
  }, [isLocal, local, gameState, onlineWinner])

  // 黑方联机玩家翻转视图（自己棋子在下方）；单机/观战/红方按标准方向渲染。
  const flip = !isLocal && myColor === 'black'

  // ---- 联机控制动作：悔棋 / 求和 / 认输（1.9.4 task-122）----
  // 上一手落子方的棋色：服务端规定悔棋只能由「上一手落子的人」发起（撤回自己那一手），
  // 由当前回合方确认；这里用「lastMove.to 上的棋子颜色」反推，比猜 players 顺序稳。
  const lastMoverColor = useMemo<PieceColor | null>(() => {
    const lm = gameState?.lastMove
    if (isLocal || !lm) return null
    return gameState?.board?.[lm.to.y]?.[lm.to.x]?.color ?? null
  }, [isLocal, gameState])
  const controls = useMinigameControls({
    sessionId: session?.sessionId ?? null,
    myUserId: userId,
    active: !isLocal && !isSpectator,
    serverState: gameState,
    ended: !!winner,
    hasMove: !!gameState?.lastMove,
    isLastMover: !!myColor && lastMoverColor === myColor,
  })
  const pendingRequest = controls.state.pending
  const pendingFromMe = !!pendingRequest && pendingRequest.fromUserId === userId
  const handleControlAccept = () => {
    if (pendingRequest) void controls.respond(pendingRequest.kind, true)
  }
  const handleControlReject = () => {
    if (pendingRequest) void controls.respond(pendingRequest.kind, false)
  }
  const controlBarText = (() => {
    if (!pendingRequest) return '正在提交，请稍候…'
    const seconds = controls.countdown
    const ttl = seconds != null ? `（${seconds} 秒内未响应视为拒绝）` : ''
    if (pendingRequest.kind === 'draw') {
      return pendingFromMe ? `求和请求已发送，等待对手响应${ttl}` : `对手请求和棋${ttl}`
    }
    return pendingFromMe ? '悔棋请求已发送，等待对手确认' : '对手请求悔棋：同意后盘面回退一手'
  })()

  // ---- 棋子视图同步（走子动画 / 吃子淡出）----
  const idMapRef = useRef<Map<string, string>>(new Map())
  const prevBoardRef = useRef<Board | null>(null)
  const [pieceViews, setPieceViews] = useState<PieceView[]>([])
  const [fading, setFading] = useState<{ id: string; piece: Piece; x: number; y: number }[]>([])
  const fadeTimerRef = useRef<number | null>(null)

  useEffect(() => {
    const { views, fading: caps, map } = syncPieceViews(board, lastMove, idMapRef.current, prevBoardRef.current)
    // 走子音效（走子/吃子/将军三选一，将军优先）：lastMove 为空的首帧与重开不发声。
    if (lastMove && prevBoardRef.current) {
      const mover = board[lastMove.to.y]?.[lastMove.to.x]
      const opponent = mover ? oppositeColor(mover.color) : null
      const givesCheck = opponent ? isKingInCheck(board, opponent) : false
      const captured = !!prevBoardRef.current[lastMove.to.y]?.[lastMove.to.x]
      playSfx(givesCheck ? 'check' : captured ? 'capture' : 'move')
      // 联机记谱：权威局面每前进一手补一条；同一 lastMove 的重复广播用签名去重。
      if (!isLocal && mover) {
        const sig = `${lastMove.from.x},${lastMove.from.y}>${lastMove.to.x},${lastMove.to.y}`
        if (sig !== recordedSigRef.current) {
          recordedSigRef.current = sig
          setNotation((prev) => [...prev, {
            color: mover.color,
            piece: mover.type,
            from: lastMove.from,
            to: lastMove.to,
          }])
        }
      }
    } else if (!lastMove && !isLocal) {
      recordedSigRef.current = ''
      setNotation((prev) => (prev.length ? [] : prev))
    }
    idMapRef.current = map
    prevBoardRef.current = board
    setPieceViews(views)
    if (caps.length > 0) {
      setFading(caps)
      if (fadeTimerRef.current) window.clearTimeout(fadeTimerRef.current)
      // 与 150ms 平移同量级：淡出完成后移除。
      fadeTimerRef.current = window.setTimeout(() => setFading([]), 220)
    }
    // 换局面时清掉过期的选中态。
    setSelected((sel) => (sel && board[sel.y]?.[sel.x]?.color === (isLocal ? local.turn : myColor) ? sel : null))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [board, lastMove])

  useEffect(() => () => { if (fadeTimerRef.current) window.clearTimeout(fadeTimerRef.current) }, [])

  // ---- 可落点预览 ----
  const targets = useMemo<Pt[]>(() => {
    if (!selected) return []
    if (isLocal) return local.winner ? [] : legalMovesFrom(local.board, selected.x, selected.y)
    if (!gameState || onlineWinner) return []
    return legalMovesFrom(gameState.board, selected.x, selected.y)
  }, [selected, isLocal, local, gameState, onlineWinner])

  // ---- 事件 toast（将军 / 绝杀 / 胜负）----
  const prevToastRef = useRef({ checkKey: '', overKey: '' })
  useEffect(() => {
    const overKey = winner ? `${isLocal ? 'local' : session?.sessionId}-${winner}` : ''
    const checkKey = checkColor ? `${isLocal ? 'local' : session?.sessionId}-${checkColor}` : ''
    const prev = prevToastRef.current
    if (overKey && overKey !== prev.overKey) {
      const reason = isLocal ? local.endReason : gameState?.endReason || ''
      // 认输音效与提示在 handleResign 里已即时触发，这里不重复。
      if (reason !== 'resign') playXqSfx(winner === 'draw' ? 'xq.draw' : 'xq.checkmate')
      if (isLocal && reason !== 'resign') {
        addToast(reason === 'stalemate'
          ? { type: 'success', title: '困毙！', content: local.winner === 'human' ? '对手无子可动，你赢了' : '你无子可动，电脑获胜' }
          : { type: 'success', title: '绝杀！', content: local.winner === 'human' ? '你将死了对手' : '电脑将死了你' })
      } else if (!isLocal && winner === userId) {
        addToast({ type: 'success', title: reason === 'stalemate' ? '困毙！你赢了' : '绝杀！你赢了', content: '恭喜取得胜利' })
      } else if (winner === 'draw') {
        addToast({ type: 'info', title: '对局结束', content: '平局' })
      } else {
        addToast({ type: 'warning', title: reason === 'stalemate' ? '困毙，你输了' : '绝杀，你输了', content: '再接再厉' })
      }
    } else if (!overKey && checkKey && checkKey !== prev.checkKey) {
      addToast({ type: 'warning', title: '将军！' })
    }
    prevToastRef.current = { checkKey, overKey }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [winner, checkColor, isLocal, local.endReason, gameState?.endReason, userId, session?.sessionId])

  // ---- 单机：计时 / 结算提交 / AI 回合 ----

  useEffect(() => {
    if (!isLocal || local.winner) return
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - localStartedAtRef.current) / 1000)), 1000)
    return () => clearInterval(id)
  }, [isLocal, local.winner])

  useEffect(() => {
    if (!isLocal) return
    getMyScore('xiangqi-local')
      .then((res: any) => setBestTime(res?.data?.bestScore || 0))
      .catch(() => { /* 离线时仅本地展示 */ })
  }, [isLocal])

  const submitTime = useCallback((seconds: number) => {
    if (seconds <= 0) return
    if (bestTime > 0 && seconds >= bestTime) return
    submitScore('xiangqi-local', seconds)
      .then((res: any) => setBestTime(res?.data?.bestScore || seconds))
      .catch(() => {
        // 提交失败不影响对局：落盘待补报队列（asc，用时越短越好），恢复联网后由面板补报。
        if (user?.id) enqueuePendingScore({ userId: user.id, gameType: 'xiangqi-local', score: seconds, scoreOrder: 'asc' })
      })
  }, [bestTime, user?.id])

  // 击败 AI → 结算用时并提交（每局只提交一次）。
  useEffect(() => {
    if (!isLocal || local.winner !== 'human' || localSubmittedRef.current) return
    localSubmittedRef.current = true
    const seconds = Math.max(1, Math.floor((Date.now() - localStartedAtRef.current) / 1000))
    setElapsed(seconds)
    submitTime(seconds)
  }, [isLocal, local.winner, submitTime])

  // AI 回合（单机黑方）：延时走子，走完检测红方是否无解。
  useEffect(() => {
    if (!isLocal || local.winner || local.turn !== 'black') return
    const timer = setTimeout(() => {
      const mv = aiChooseMove(local.board, 'black')
      if (!mv) return
      const next = applyMove(local.board, mv.from, mv.to)
      const humanStuck = !hasLegalMove(next, 'red')
      const aiPiece = local.board[mv.from.y]?.[mv.from.x]
      localSnapshotsRef.current.push(local)
      setSnapshotCount(localSnapshotsRef.current.length)
      if (aiPiece) {
        setNotation((prev) => [...prev, { color: aiPiece.color, piece: aiPiece.type, from: mv.from, to: mv.to }])
      }
      setLocal({
        board: next,
        turn: 'red',
        winner: humanStuck ? 'ai' : null,
        endReason: humanStuck ? (isKingInCheck(next, 'red') ? 'checkmate' : 'stalemate') : '',
        lastMove: mv,
      })
    }, 400)
    return () => clearTimeout(timer)
  }, [isLocal, local])

  // ---- 走子提交 ----

  const submitOnlineMove = async (from: Pt, to: Pt) => {
    setError(null)
    try {
      await minigameAction(session!.sessionId, 'move_made', { from, to })
      // 权威局面由 WS 广播 + GetState 刷新回填，这里仅收起选中态（音效随局面同步统一播放）。
      setSelected(null)
    } catch (e: any) {
      setError(e?.message || '走子失败')
      // 被拒（非本方回合/非法走法）：丢弃本地状态，回到服务端权威局面。
      void refreshMinigameState(session!.sessionId)
    }
  }

  const applyLocalHumanMove = (from: Pt, to: Pt) => {
    const mover = local.board[from.y][from.x]
    localSnapshotsRef.current.push(local)
    setSnapshotCount(localSnapshotsRef.current.length)
    if (mover) {
      setNotation((prev) => [...prev, { color: mover.color, piece: mover.type, from, to }])
    }
    const next = applyMove(local.board, from, to)
    const aiStuck = !hasLegalMove(next, 'black')
    setLocal({
      board: next,
      turn: 'black',
      winner: aiStuck ? 'human' : null,
      endReason: aiStuck ? (isKingInCheck(next, 'black') ? 'checkmate' : 'stalemate') : '',
      lastMove: { from, to },
    })
  }

  /**
   * 悔棋：联机走 undo_request（只能由上一手落子方发起，由对手确认）；
   * 本地人机按「人一步 + AI 一步」成对回退（1.9.4 起本地模式不展示该按钮，逻辑保留）。
   */
  const handleUndo = () => {
    if (isSpectator) return
    if (!isLocal) {
      void controls.request('undo')
      return
    }
    if (local.winner) return
    const steps = xiangqiUndoSteps(localSnapshotsRef.current.length)
    if (!steps) return
    const snaps = localSnapshotsRef.current
    const target = snaps[snaps.length - steps]
    localSnapshotsRef.current = snaps.slice(0, snaps.length - steps)
    setSnapshotCount(localSnapshotsRef.current.length)
    setLocal(target)
    setNotation((prev) => prev.slice(0, Math.max(0, prev.length - steps)))
    setSelected(null)
    playXqSfx('xq.undo')
  }

  /**
   * 认输：联机需二次确认后提交 resign（对手胜，服务端结算并广播）；
   * 本地直接判 AI 胜（1.9.4 起本地模式不展示该按钮，逻辑保留）。
   */
  const handleResign = async () => {
    if (isSpectator || winner) return
    if (!isLocal) {
      const ok = await confirmDialog({
        title: '确认认输？',
        message: '认输后本局直接判对手获胜，不可撤销。',
        confirmText: '认输',
        cancelText: '继续对局',
        danger: true,
      })
      if (!ok) return
      await controls.request('resign')
      return
    }
    setLocal((prev) => ({ ...prev, winner: 'ai', endReason: 'resign' }))
    setSelected(null)
    playXqSfx('xq.resign')
    addToast({ type: 'warning', title: '你已认输', content: '本局结束，可点「重新开始」再来一盘' })
  }

  /** 求和：联机 draw_offer（对手 60 秒内未响应视为拒绝）。 */
  const handleDraw = () => {
    if (isSpectator || winner) return
    void controls.request('draw')
  }

  const handleCopyNotation = async () => {
    const text = formatXiangqiNotation(notation.map(xiangqiMoveNotation)).join('\n')
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      void playGameAudio('ui.click')
      addToast({ type: 'success', title: '棋谱已复制', content: `${notation.length} 步中文记谱已写入剪贴板` })
    } catch {
      addToast({ type: 'warning', title: '复制失败', content: '当前环境不允许访问剪贴板' })
    }
  }

  const canInteract = isLocal ? !local.winner && local.turn === 'red' : isMyTurn

  const handleBoardClick = (bx: number, by: number) => {
    if (!inBoard(bx, by) || !canInteract || isSpectator) return
    const piece = board[by][bx]

    if (selected) {
      if (selected.x === bx && selected.y === by) {
        setSelected(null)
        return
      }
      if (targets.some((t) => t.x === bx && t.y === by)) {
        const from = { x: selected.x, y: selected.y }
        setSelected(null)
        if (isLocal) applyLocalHumanMove(from, { x: bx, y: by })
        else void submitOnlineMove(from, { x: bx, y: by })
        return
      }
      // 点到己方另一颗子 → 切换选中。
      if (piece && (isLocal ? piece.color === 'red' : piece.color === myColor)) {
        setSelected({ x: bx, y: by })
        playXqSfx('xq.select')
        return
      }
      playXqSfx('xq.illegal')
      setSelected(null)
      return
    }
    if (piece && (isLocal ? piece.color === 'red' : piece.color === myColor)) {
      setSelected({ x: bx, y: by })
      playXqSfx('xq.select')
    }
  }

  // 键盘操作（批次 C）：方向键移动光标、Enter 落子、Esc 取消选中。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return
      const action = xiangqiKeyAction(e.key)
      if (!action) return
      if (!canInteract || isSpectator || winner) return
      if (action === 'cancel') {
        setSelected(null)
        setKeyCursor(null)
        return
      }
      e.preventDefault()
      if (action === 'confirm') {
        if (keyCursor) handleBoardClick(keyCursor.x, keyCursor.y)
        return
      }
      setKeyCursor((cur) => moveXiangqiCursor(cur, action, COLS, ROWS))
      playXqSfx('xq.hover')
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [canInteract, isSpectator, winner, keyCursor, handleBoardClick])

  // SVG 点击 → 最近交叉点（棋盘坐标）。
  const svgRef = useRef<SVGSVGElement | null>(null)
  const handleSvgClick = (e: React.MouseEvent<SVGSVGElement>) => {
    const svg = svgRef.current
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    const sx = ((e.clientX - rect.left) / rect.width) * BOARD_W
    const sy = ((e.clientY - rect.top) / rect.height) * BOARD_H
    const dx = Math.round((sx - MARGIN) / CELL)
    const dy = Math.round((sy - MARGIN) / CELL)
    const x = flip ? COLS - 1 - dx : dx
    const y = flip ? ROWS - 1 - dy : dy
    handleBoardClick(x, y)
  }

  // ---- 重开 / 退出 ----

  const handleRestart = async () => {
    setResultDismissed(false)
    if (isLocal) {
      setLocal({ board: initialBoard(), turn: 'red', winner: null, endReason: '', lastMove: null })
      localStartedAtRef.current = Date.now()
      localSubmittedRef.current = false
      setElapsed(0)
      setSelected(null)
      localSnapshotsRef.current = []
      setSnapshotCount(0)
      setNotation([])
      recordedSigRef.current = ''
      return
    }
    // 联机：交给服务端重置（再来一局），成功后由广播/权威刷新回填局面。
    try {
      await minigameAction(session!.sessionId, 'game_restart', {})
      setError(null)
    } catch (e: any) {
      setError(e?.message || '重新开始失败')
    }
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

  // ---- 状态文案 ----
  const statusText = useMemo(() => {
    if (isLocal) {
      if (local.winner === 'human') return '你赢了！'
      if (local.winner === 'ai') return local.endReason === 'resign' ? '你已认输' : '电脑获胜'
      if (local.turn === 'red') return '轮到你走棋（红方）'
      return '电脑思考中…'
    }
    if (winner === 'draw') return '平局！'
    if (winner) return winner === userId ? '获胜者：你' : '获胜者：对手'
    if (isSpectator) return '观战模式中'
    if (!gameState) return '正在同步对局…'
    if (isMyTurn) {
      return `轮到你走棋（${myColor === 'red' ? '红方' : '黑方'}）${gameState.check ? ' · 你被将军了！' : ''}`
    }
    return '等待对手走棋…'
  }, [isLocal, local.winner, local.turn, winner, userId, isSpectator, gameState, isMyTurn, myColor])

  // ---- 渲染辅助 ----

  // 棋盘坐标 → 显示坐标（黑方玩家翻转视图）。
  const dx = (x: number) => (flip ? COLS - 1 - x : x)
  const dy = (y: number) => (flip ? ROWS - 1 - y : y)

  const targetKeys = new Set(targets.map((t) => `${t.x},${t.y}`))
  const lastMoveKey = new Set<string>()
  if (lastMove) {
    lastMoveKey.add(`${lastMove.from.x},${lastMove.from.y}`)
    lastMoveKey.add(`${lastMove.to.x},${lastMove.to.y}`)
  }
  const checkKingPos = checkColor ? findKing(board, checkColor) : null

  // 中文纵线记谱：`1. 炮二平五　马8进7`，供右栏展示与「复制棋谱」。
  const notationMoves = notation.map(xiangqiMoveNotation)
  const notationLines = formatXiangqiNotation(notationMoves)

  // 终局面板（批次 D）：将死/困毙/认输/和棋 + 步数与用时；无胜负时 resultView 为 null。
  const resultView = xiangqiResultView({
    winner: winner as string | null,
    isLocal,
    myColor,
    userId,
    reason: isLocal ? local.endReason : (gameState?.endReason || (winner === 'draw' ? 'draw' : '')),
    moves: notationMoves.length,
    elapsed,
    bestTime,
  })

  useEffect(() => {
    if (!winner) setResultDismissed(false)
  }, [winner])

  return (
    <div className="xiangqi-layout">
      {/* 走子/将军脉冲动画样式（SVG + CSS，作用于本组件） */}
      <style>{`
        @keyframes xqPulse {
          0% { transform: scale(0.75); opacity: 0.85; }
          100% { transform: scale(1.55); opacity: 0; }
        }
        .xq-pulse {
          transform-box: fill-box;
          transform-origin: center;
          animation: xqPulse 1.1s ease-out infinite;
        }
        .xq-fade { transition: opacity 220ms ease; }
        .xq-key-cursor { fill: none; stroke: var(--xq-gold); stroke-width: 2; stroke-dasharray: 5 3; opacity: 0.95; }
        .xq-capture-fade { animation: xq-capture-fade 220ms ease forwards; }
        @keyframes xq-capture-fade {
          from { opacity: 1; }
          to { opacity: 0; }
        }
        @media (prefers-reduced-motion: reduce) {
          .xq-pulse { animation: none; }
          .xq-fade { transition: none; }
          .xq-capture-fade { animation: none; opacity: 0; }
        }
      `}</style>

      {/* F2（1.9.6）：标题/状态/用时卡改为类名驱动，短视口下由 styles.css 压缩高度，把空间让给棋盘。 */}
      <div className="xiangqi-title">{isLocal ? '中国象棋（单机）' : '中国象棋'}</div>
      <div className="xiangqi-status">
        {winner && winner !== 'draw' ? <Trophy size={16} /> : null}
        {statusText}
      </div>

      {isLocal && (
        <div className="xiangqi-stats">
          <div className="xiangqi-stat">
            <div className="xiangqi-stat-label">本局用时</div>
            <div className="xiangqi-stat-value">{elapsed} 秒</div>
          </div>
          <div className="xiangqi-stat">
            <div className="xiangqi-stat-label">我的最短用时</div>
            <div className="xiangqi-stat-value">{bestTime > 0 ? `${bestTime} 秒` : '—'}</div>
          </div>
        </div>
      )}

      {isSpectator && (
        <div style={{ fontSize: 13, color: '#9b59b6', background: 'rgba(155,89,182,0.15)', padding: '4px 12px', borderRadius: 10, display: 'flex', alignItems: 'center', gap: 4 }}>
          <Eye size={12} />观战模式：你只能观看对局
        </div>
      )}

      {error && <div style={{ color: '#e74c3c', fontSize: 13 }}>{error}</div>}

      {/* 终局面板（批次 D）：将死 / 困毙 / 认输 / 和棋 */}
      {resultView && !resultDismissed && (
        <section
          className={`xiangqi-result is-${resultView.side}`}
          data-testid="xiangqi-result"
          data-result={resultView.side}
        >
          <div className="xiangqi-result-main">
            <span className="xiangqi-result-icon" aria-hidden="true">
              {resultView.side === 'win' ? '🏆' : resultView.side === 'lose' ? '⛳' : '🤝'}
            </span>
            <div>
              <div className="xiangqi-result-title" data-testid="xiangqi-result-title">
                {resultView.title}
              </div>
              <div className="xiangqi-result-detail" data-testid="xiangqi-result-detail">
                {resultView.reasonLabel} · {resultView.detail}
              </div>
              {isLocal && (
                <div className="xiangqi-result-best">历史最快 {resultView.bestTimeText}</div>
              )}
            </div>
          </div>
          <div className="xiangqi-result-actions">
            <button
              type="button"
              className="track-btn"
              data-testid="xiangqi-result-restart"
              onClick={handleRestart}
              disabled={!isHost}
              title={isHost ? '再来一局' : '仅房主可发起再来一局'}
            >
              <RotateCcw size={14} /> 再来一局
            </button>
            <button
              type="button"
              className="track-btn"
              data-testid="xiangqi-result-dismiss"
              onClick={() => setResultDismissed(true)}
            >
              查看棋盘
            </button>
            {isLocal && (
              <button
                type="button"
                className="track-btn"
                data-testid="xiangqi-result-leaderboard"
                onClick={() => setShowLeaderboard(true)}
              >
                <Trophy size={14} /> 排行榜
              </button>
            )}
          </div>
          {!isHost && (
            <div className="xiangqi-result-hint">联机对局仅房主可发起「再来一局」。</div>
          )}
        </section>
      )}

      {/* 联机对局控制条：对手的求和/悔棋请求在这里同意或拒绝。
          刻意放在棋盘容器之前（牌桌内、棋盘外），保证不遮挡棋盘；落子/结算/拒绝后自动收起。 */}
      {!isLocal && (pendingRequest || controls.state.loading) && (
        <div
          className={`game-control-bar${pendingFromMe ? ' is-waiting' : ' is-incoming'}`}
          data-testid="xiangqi-control-bar"
          data-mode={pendingFromMe ? 'waiting' : 'incoming'}
          data-kind={pendingRequest?.kind ?? controls.state.loading ?? ''}
          role="status"
          aria-live="polite"
        >
          <span className="game-control-bar-text">{controlBarText}</span>
          {pendingRequest && !pendingFromMe && (
            <span className="game-control-bar-actions">
              <button
                type="button"
                className="track-btn is-accept"
                data-testid="xiangqi-control-accept"
                onClick={handleControlAccept}
                disabled={!!controls.state.loading}
              >
                同意
              </button>
              <button
                type="button"
                className="track-btn"
                data-testid="xiangqi-control-reject"
                onClick={handleControlReject}
                disabled={!!controls.state.loading}
              >
                拒绝
              </button>
            </span>
          )}
        </div>
      )}

      {/* 棋盘 SVG */}
      <div className="xiangqi-body">
        <svg
          ref={svgRef}
        className={`xiangqi-board${canInteract ? ' is-interactive' : ''}`}
        width={BOARD_W}
        height={BOARD_H}
        viewBox={`0 0 ${BOARD_W} ${BOARD_H}`}
        onClick={handleSvgClick}
        onPointerEnter={() => { if (canInteract) playXqSfx('xq.hover') }}
        data-piece-diameter={XIANGQI_PIECE_DIAMETER}
      >
        <defs>
          {/* 木纹底色渐变：#e0c090 → #c8a06a（验收口径），叠竖向渐变做脏旧质感 */}
          <linearGradient id="xqWood" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="var(--xq-wood-1)" />
            <stop offset="45%" stopColor="var(--xq-wood-2)" />
            <stop offset="100%" stopColor="var(--xq-wood-3)" />
          </linearGradient>
          <linearGradient id="xqWoodV" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--xq-wood-hi)" />
            <stop offset="100%" stopColor="var(--xq-wood-lo)" />
          </linearGradient>
          {/* 棋子木牌质感：径向渐变顶面 + 2px 深色侧壁 */}
          <radialGradient id="xqPieceRed" cx="34%" cy="26%" r="78%">
            <stop offset="0%" stopColor="var(--xq-piece-red-hi)" />
            <stop offset="52%" stopColor="var(--xq-piece-red)" />
            <stop offset="100%" stopColor="var(--xq-piece-red-lo)" />
          </radialGradient>
          <radialGradient id="xqPieceBlack" cx="34%" cy="26%" r="78%">
            <stop offset="0%" stopColor="var(--xq-piece-black-hi)" />
            <stop offset="52%" stopColor="var(--xq-piece-black)" />
            <stop offset="100%" stopColor="var(--xq-piece-black-lo)" />
          </radialGradient>
          <filter id="xqDrop" x="-40%" y="-40%" width="180%" height="180%">
            <feDropShadow dx="0" dy="2.5" stdDeviation="2.2" floodColor="#3a2410" floodOpacity="0.45" />
          </filter>
          {/* 细颗粒木纹：feTurbulence 去饱和后以低透明度叠在木板上 */}
          <filter id="xqGrain" x="0" y="0" width="100%" height="100%">
            <feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" seed="7" result="noise" />
            <feColorMatrix in="noise" type="saturate" values="0" result="mono" />
            <feComponentTransfer in="mono" result="grain">
              <feFuncA type="linear" slope="0.35" />
            </feComponentTransfer>
            <feComposite in="grain" in2="SourceGraphic" operator="in" />
          </filter>
        </defs>

        {/* 底板 + 颗粒 + 边框 */}
        <rect x={0} y={0} width={BOARD_W} height={BOARD_H} rx={10} fill="url(#xqWood)" />
        <rect x={0} y={0} width={BOARD_W} height={BOARD_H} rx={10} fill="url(#xqWoodV)" opacity={0.25} />
        <rect x={0} y={0} width={BOARD_W} height={BOARD_H} rx={10} fill="var(--xq-grain)" filter="url(#xqGrain)" opacity={0.12} />        <rect x={4.5} y={4.5} width={BOARD_W - 9} height={BOARD_H - 9} rx={8} fill="none" stroke="var(--xq-line)" strokeWidth={3} />
        <rect x={MARGIN - 8} y={MARGIN - 8} width={BOARD_W - (MARGIN - 8) * 2} height={BOARD_H - (MARGIN - 8) * 2} fill="none" stroke="var(--xq-line)" strokeWidth={1.2} opacity={0.7} />

        {/* 网格线（横线贯通；竖线中间被楚河汉界断开，仅两边贯通） */}
        <g stroke="var(--xq-line)" strokeWidth={1.3}>
          {Array.from({ length: ROWS }, (_, y) => (
            <line key={`h${y}`} x1={px(0)} y1={py(y)} x2={px(COLS - 1)} y2={py(y)} />
          ))}
          <line x1={px(0)} y1={py(0)} x2={px(0)} y2={py(ROWS - 1)} />
          <line x1={px(COLS - 1)} y1={py(0)} x2={px(COLS - 1)} y2={py(ROWS - 1)} />
          {Array.from({ length: COLS - 2 }, (_, i) => i + 1).map((x) => (
            <g key={`v${x}`}>
              <line x1={px(x)} y1={py(0)} x2={px(x)} y2={py(4)} />
              <line x1={px(x)} y1={py(5)} x2={px(x)} y2={py(ROWS - 1)} />
            </g>
          ))}
          {/* 九宫斜线 */}
          <line x1={px(3)} y1={py(0)} x2={px(5)} y2={py(2)} />
          <line x1={px(5)} y1={py(0)} x2={px(3)} y2={py(2)} />
          <line x1={px(3)} y1={py(7)} x2={px(5)} y2={py(9)} />
          <line x1={px(5)} y1={py(7)} x2={px(3)} y2={py(9)} />
        </g>

        {/* 楚河 汉界：亮面 + 深色描边 + 偏移阴影，模拟木刻浮雕 */}
        <g className="xiangqi-river-text">
          {xiangqiRiverLabels().map(({ text, x, y }) => {
            const tx = MARGIN + CELL * x
            const ty = MARGIN + CELL * y + 8
            const size = CELL * 0.46
            return (
              <g key={text}>
                <text x={tx} y={ty + 1.5} fontSize={size} textAnchor="middle" letterSpacing={12} fill="var(--xq-ink)" opacity={0.45}>{text}</text>
                <text
                  x={tx}
                  y={ty}
                  fontSize={size}
                  textAnchor="middle"
                  letterSpacing={12}
                  fill="var(--xq-ink-light)"
                  stroke="var(--xq-ink)"
                  strokeWidth={0.9}
                  paintOrder="stroke"
                  opacity={0.9}
                >
                  {text}
                </text>
              </g>
            )
          })}
        </g>

        {/* 炮位/兵位角标（传统折线标记；边线点只画内侧一半） */}
        <g stroke="var(--xq-line)" strokeWidth={1.2} fill="none" opacity={0.85}>
          {XIANGQI_STAR_POINTS.map(({ x: mx, y: my }) => {
            const cx = px(dx(mx))
            const cy = py(dy(my))
            const g = 4
            const l = 6
            return ([-1, 1] as const).map((qx) => (
              (mx === 0 && qx === -1) || (mx === COLS - 1 && qx === 1) ? null : (
                [-1, 1] as const
              ).map((qy) => (
                <path
                  key={`mk-${mx}-${my}-${qx}-${qy}`}
                  d={`M ${cx + qx * g} ${cy + qy * (g + l)} L ${cx + qx * g} ${cy + qy * g} L ${cx + qx * (g + l)} ${cy + qy * g}`}
                />
              ))
            ))
          })}
        </g>

        {/* 最后一步起讫点橙框 */}
        {[...lastMoveKey].map((key) => {
          const [lx, ly] = key.split(',').map(Number)
          const cx = px(dx(lx))
          const cy = py(dy(ly))
          return (
            <rect
              key={`lm-${key}`}
              x={cx - 9}
              y={cy - 9}
              width={18}
              height={18}
              rx={4}
              fill="none"
              stroke="var(--xq-last)"
              strokeWidth={2.4}
              opacity={0.9}
            />
          )
        })}

        {/* 可落点：空点绿圆点 / 有子绿环 */}
        {targets.map((t) => {
          const cx = px(dx(t.x))
          const cy = py(dy(t.y))
          const occupied = !!board[t.y][t.x]
          return occupied ? (
            <circle key={`tg-${t.x}-${t.y}`} cx={cx} cy={cy} r={26} fill="none" stroke="var(--xq-legal)" strokeWidth={3} opacity={0.9} />
          ) : (
            <circle key={`tg-${t.x}-${t.y}`} cx={cx} cy={cy} r={6} fill="var(--xq-legal)" opacity={0.85} />
          )
        })}

        {/* 键盘光标：方向键移动，Enter 选中/落子 */}
        {keyCursor && canInteract && (
          <rect
            className="xq-key-cursor"
            data-testid="xiangqi-key-cursor"
            x={px(dx(keyCursor.x)) - 27}
            y={py(dy(keyCursor.y)) - 27}
            width={54}
            height={54}
            rx={6}
          />
        )}
        {checkKingPos && (
          <circle
            key={`chk-${checkKingPos.x}-${checkKingPos.y}`}
            className="xq-pulse"
            cx={px(dx(checkKingPos.x))}
            cy={py(dy(checkKingPos.y))}
            r={26}
            fill="none"
            stroke="var(--xq-check)"
            strokeWidth={3.5}
          />
        )}

        {/* 吃子淡出层 */}
        {fading.map((f) => (
          <PieceGlyph
            key={f.id}
            piece={f.piece}
            cx={px(dx(f.x))}
            cy={py(dy(f.y))}
            fading
          />
        ))}

        {/* 棋子（transform 过渡实现 150ms 平移动画） */}
        {pieceViews.map((v) => {
          const isSelected = !!selected && selected.x === v.x && selected.y === v.y
          return (
            <PieceGlyph
              key={v.id}
              piece={v.piece}
              cx={px(dx(v.x))}
              cy={py(dy(v.y)) - (isSelected ? XIANGQI_PIECE_LIFT : 0)}
              selected={isSelected}
            />
          )
        })}
        </svg>

        <aside className="xiangqi-notation" data-testid="xiangqi-notation">
          <div className="xiangqi-notation-head">
            <span>棋谱</span>
            <span className="xiangqi-notation-count">{notationMoves.length} 步</span>
          </div>
          <ol className="xiangqi-notation-list">
            {notationLines.length === 0
              ? <li className="is-empty">暂无着法</li>
              : notationLines.map((line, i) => <li key={`mv-${i}`}>{line}</li>)}
          </ol>
          <button
            className="track-btn xiangqi-copy"
            data-testid="xiangqi-copy-notation"
            onClick={handleCopyNotation}
            disabled={notationMoves.length === 0}
            title="复制中文纵线棋谱"
          >
            <Copy size={13} /> 复制棋谱
          </button>
        </aside>
      </div>

      <div className="xiangqi-actions">
        <button className="track-btn" onClick={handleRestart} disabled={isSpectator}>
          <RotateCcw size={14} /> 重新开始
        </button>
        {/* 悔棋/求和/认输：联机对局专用（本地模式与观战不显示，见 1.9.4 验收）。
            可用性由服务端语义决定：悔棋只能由上一手落子方发起、每局最多 3 次，
            有挂起请求时三者都置灰（服务端会回「已有待处理的请求，请等待对手响应」）。 */}
        {!isLocal && !isSpectator && (
          <>
            <button
              className="track-btn"
              data-testid="xiangqi-undo"
              onClick={handleUndo}
              disabled={!controls.availability.undo.enabled}
              title={controls.availability.undo.hint}
            >
              <Undo2 size={14} /> 悔棋
            </button>
            <button
              className="track-btn"
              data-testid="xiangqi-draw"
              onClick={handleDraw}
              disabled={!controls.availability.draw.enabled}
              title={controls.availability.draw.hint}
            >
              <Handshake size={14} /> 求和
            </button>
            <button
              className="track-btn"
              data-testid="xiangqi-resign"
              onClick={handleResign}
              disabled={!controls.availability.resign.enabled}
              title={controls.availability.resign.hint}
            >
              <Flag size={14} /> 认输
            </button>
          </>
        )}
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
        <div className="xiangqi-hint">
          <Bot size={13} /> 你执红先行，对手为深度 2 αβ 搜索 AI；将死或困毙对方即获胜，用时越短排行榜排名越高。
        </div>
      )}

      {showLeaderboard && (
        <LeaderboardPanel gameType="xiangqi-local" currentUserId={user?.id} onClose={() => setShowLeaderboard(false)} />
      )}
    </div>
  )
}

// ===== 棋子 SVG 片段 =====

function PieceGlyph({ piece, cx, cy, selected = false, fading = false }: {
  piece: Piece
  cx: number
  cy: number
  selected?: boolean
  fading?: boolean
}) {
  const fill = xiangqiPieceFill(piece.color)
  const edge = xiangqiPieceEdge(piece.color)
  const glyph = PIECE_CHAR[piece.color][piece.type]
  const glyphFill = xiangqiPieceGlyphFill(piece.color)
  // 刻字面优先用自绘 SVG（跨机器字形一致）；资产缺失时回退系统字体刻字。
  const imageUrl = xiangqiPieceSvgUrl(piece.color, piece.type)
  return (
    <g
      className={`xiangqi-piece${selected ? ' is-selected' : ''}${fading ? ' xq-capture-fade' : ''}`}
      data-piece-diameter={XIANGQI_PIECE_DIAMETER}
      data-piece-char={glyph}
      data-piece-source={imageUrl ? 'svg' : 'font'}
      style={{
        transform: `translate(${cx}px, ${cy}px)`,
        pointerEvents: 'none',
      }}
    >
      {/* 选中态金色光环 */}
      {selected && (
        <>
          <circle r={XIANGQI_PIECE_RADIUS + 6} fill="var(--xq-gold)" opacity={0.16} />
          <circle r={XIANGQI_PIECE_RADIUS + 3} fill="none" stroke="var(--xq-gold)" strokeWidth={3.2} opacity={0.95} />
        </>
      )}
      {/* 2px 深色侧壁 + 顶面（字体回退时用径向渐变顶面） */}
      <circle r={XIANGQI_PIECE_RADIUS} fill={edge} />
      {imageUrl ? (
        /* 刻字面：自绘 SVG（象牙底盘 + 印色字 + 内圈），与侧壁/金环/高光叠加 */
        <image
          href={imageUrl}
          x={-XIANGQI_PIECE_FACE_RADIUS}
          y={-XIANGQI_PIECE_FACE_RADIUS}
          width={XIANGQI_PIECE_FACE_RADIUS * 2}
          height={XIANGQI_PIECE_FACE_RADIUS * 2}
          preserveAspectRatio="xMidYMid meet"
        />
      ) : (
        <circle r={XIANGQI_PIECE_FACE_RADIUS} fill={fill} filter="url(#xqDrop)" />
      )}
      {/* 双金环（外圈压侧壁，内圈压在 SVG 刻字面边缘） + 顶部高光 */}
      <circle r={XIANGQI_PIECE_RADIUS - 1} fill="none" stroke="var(--xq-gold)" strokeWidth={2.2} />
      <circle
        r={XIANGQI_PIECE_FACE_RADIUS - 4}
        fill="none"
        stroke="var(--xq-gold)"
        strokeWidth={1.1}
        opacity={imageUrl ? 0.55 : 0.85}
      />
      <ellipse
        cy={-XIANGQI_PIECE_FACE_RADIUS * 0.46}
        rx={XIANGQI_PIECE_FACE_RADIUS * 0.6}
        ry={XIANGQI_PIECE_FACE_RADIUS * 0.2}
        fill="var(--xq-piece-sheen)"
        opacity={0.1}
      />
      {/* 刻字阴影 + 亮面字：SVG 就位后隐藏（保留 textContent，供无障碍与单测兜底） */}
      <text
        y={2.2}
        textAnchor="middle"
        dominantBaseline="central"
        fontFamily="'Noto Serif SC', 'Source Han Serif SC', 'STZhongsong', 'SimSun', serif"
        fontWeight={700}
        fontSize={XIANGQI_PIECE_FONT_SIZE}
        fill={edge}
        opacity={imageUrl ? 0 : 0.6}
      >
        {glyph}
      </text>
      <text
        y={1}
        textAnchor="middle"
        dominantBaseline="central"
        fontFamily="'Noto Serif SC', 'Source Han Serif SC', 'STZhongsong', 'SimSun', serif"
        fontWeight={700}
        fontSize={XIANGQI_PIECE_FONT_SIZE}
        fill={glyphFill}
        opacity={imageUrl ? 0 : 1}
      >
        {glyph}
      </text>
    </g>
  )
}
