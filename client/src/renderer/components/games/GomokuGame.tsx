/**
 * 五子棋对局（1.9.6-C1）。
 *
 * 规则口径：15 路自由规则，**不做禁手判定** —— 黑棋没有三三 / 四四 / 长连禁手，
 * 「先成五连者胜」对双方一致（长连也按五连胜处理）。服务端与本地练习共用这一口径，
 * 因此这里刻意不引入禁手分支，避免出现「客户端判禁手、服务端不判」的双标。
 * 该限制已登记到 `docs/CHANGELOG.md` 1.9.6-C1 的已知限制，UI 侧栏也标注「15 路 · 无禁手」。
 *
 * 视觉层：木纹交叉点棋盘 + 自绘 SVG 棋子（`boards/gomoku/{black,white}.svg`）+ 落子入场/涟漪、
 * 五连逐子高亮 + 连线动画、终局面板；单机练习支持本地悔棋（联机悔棋仍走服务端 undo_request）。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { RotateCcw, ArrowLeft, Trophy, Eye, Undo2, Flag, Handshake } from 'lucide-react'
import { minigameAction, leaveMinigameRoom } from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'
import { refreshMinigameState } from '@stores/minigame/authoritative'
import { confirmDialog } from '@components/ui/ConfirmDialog'
import { useMinigameControls } from '@lib/useMinigameControls'
import { playGameAudio } from '@lib/audioManager'
import {
  GOMOKU_BOARD_PX,
  GOMOKU_CELL,
  GOMOKU_SIZE,
  GOMOKU_STAR_POINTS,
  GOMOKU_STONE_RADIUS,
  GOMOKU_WIN_LINE_OVERSHOOT,
  buildGomokuWinLinePath,
  countGomokuStones,
  findGomokuWinLine,
  gomokuCellKey,
  gomokuPoint,
  type GomokuPoint,
} from './gomoku/gomokuBoard'
import { gomokuResultView } from './gomoku/gomokuResult'
import { gomokuKeyAction, moveGomokuCursor } from './gomoku/gomokuKeys'
import { GOMOKU_STONE_DRAW_SCALE, gomokuStoneSvgUrl } from './gomoku/gomokuStones'

type Cell = 'black' | 'white' | null

interface GomokuState {
  board: Cell[][]
  currentPlayer: string | null
  players: string[]
  winner: string | 'draw' | null
  started: boolean
  lastMove: { r: number; c: number } | null
  /** 终局原因（服务端权威 state：`resign` / `draw_agreed`），结算面板据此标「认输」。 */
  endReason?: string | null
}

function emptyBoard(): Cell[][] {
  return Array.from({ length: GOMOKU_SIZE }, () => Array(GOMOKU_SIZE).fill(null))
}

function isBoardFull(board: Cell[][]): boolean {
  return board.every(row => row.every(Boolean))
}

/** 最后落子标记保留 3s（task81 批次 C）。 */
const LAST_MOVE_HOLD_MS = 3000

export default function GomokuGame({ onExit }: { onExit: () => void }) {
  const user = useAuthStore((s) => s.user)
  const session = useMinigameStore((s) => s.currentSession)
  const storePlayers = useMinigameStore((s) => s.players)
  const myRole = useMinigameStore((s) => s.myRole)
  const gameState = useMinigameStore((s) => s.gameState) as GomokuState | null
  const updateGameState = useMinigameStore((s) => s.updateGameState)
  const setCurrentSession = useMinigameStore((s) => s.setCurrentSession)
  const setPlayers = useMinigameStore((s) => s.setPlayers)

  const [error, setError] = useState<string | null>(null)
  const [hoverPoint, setHoverPoint] = useState<GomokuPoint | null>(null)
  const [keyCursor, setKeyCursor] = useState<GomokuPoint | null>(null)
  const [markVisible, setMarkVisible] = useState(true)
  const [localHistory, setLocalHistory] = useState<GomokuState[]>([])
  const [resigned, setResigned] = useState(false)
  const [resultDismissed, setResultDismissed] = useState(false)
  const markTimerRef = useRef<number | null>(null)

  const userId = user?.id || ''
  const isSpectator = myRole === 'spectator'
  const isHost = !session || session.hostId === userId

  // Local-only mode: no session means local practice.
  const isLocal = !session

  const myColor = useMemo<Cell>(() => {
    const players = gameState?.players || []
    if (players[0] === userId) return 'black'
    if (players[1] === userId) return 'white'
    return null
  }, [gameState?.players, userId])

  const isMyTurn = !isSpectator && gameState?.currentPlayer === userId

  // Initialize state when entering an online session.
  useEffect(() => {
    if (isLocal || gameState || isSpectator) return
    if (storePlayers.length >= 2) {
      const players = storePlayers.slice(0, 2).map((p) => p.userId)
      updateGameState(() => ({
        board: emptyBoard(),
        currentPlayer: players[0] || null,
        players,
        winner: null,
        started: true,
        lastMove: null,
      }))
    }
  }, [isLocal, gameState, storePlayers, isSpectator, updateGameState])

  // 注意：这里刻意不再用 storePlayers 覆盖 gameState.players。
  // 座次/棋色由服务端权威决定，客户端按本地 store 重排会让「我下的子」被服务端判为对方颜色。

  // Local-only state fallback: if no online session, provide a local playable board.
  const [localGame, setLocalGame] = useState<GomokuState>(() => ({
    board: emptyBoard(),
    currentPlayer: null,
    players: [userId],
    winner: null,
    started: true,
    lastMove: null,
  }))

  const activeState = isLocal ? localGame : gameState
  const displayBoard = activeState?.board || emptyBoard()
  const displayLastMove = activeState?.lastMove || null

  // 本地模式按已落子数交替黑先白后。
  // （此前把 currentPlayer 固定为 userId，导致白棋永远无法落子，等于自己跟自己下。）
  const localStoneCount = useMemo(() => countGomokuStones(displayBoard), [displayBoard])
  const localTurnColor: Cell = localStoneCount % 2 === 0 ? 'black' : 'white'

  // 本地胜负取自本地局面，联机取权威局面。
  const winner = isLocal ? localGame.winner : (gameState?.winner || null)

  // ---- 联机控制动作：悔棋 / 求和 / 认输（1.9.4 task-122）----
  // 上一手落子方的棋色：服务端规定悔棋只能由「上一手落子的人」发起（撤回自己那一手），
  // 由当前回合方确认；用 lastMove 所在格子的棋子颜色反推，比猜 players 顺序稳。
  const lastMoverColor = useMemo<Cell>(() => {
    const lm = gameState?.lastMove
    if (isLocal || !lm) return null
    return gameState?.board?.[lm.r]?.[lm.c] ?? null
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

  useEffect(() => {
    if (!winner) {
      setResultDismissed(false)
      setResigned(false)
    }
  }, [winner])

  // 五连高亮：优先用最后落子反查整条连线；恢复局面无 lastMove 时全盘扫描。
  const winLine = useMemo<GomokuPoint[]>(() => {
    if (!winner || winner === 'draw') return []
    const pick = (r: number, c: number) => {
      const color = displayBoard[r]?.[c]
      if (!color) return null
      return findGomokuWinLine(displayBoard, r, c, color)
    }
    if (displayLastMove) {
      const line = pick(displayLastMove.r, displayLastMove.c)
      if (line) return line
    }
    for (let r = 0; r < GOMOKU_SIZE; r++) {
      for (let c = 0; c < GOMOKU_SIZE; c++) {
        const line = pick(r, c)
        if (line) return line
      }
    }
    return []
  }, [winner, displayBoard, displayLastMove])

  const winKeys = useMemo(() => new Set(winLine.map((p) => gomokuCellKey(p.r, p.c))), [winLine])

  // 五连连线路径：与逐子高亮并行，一笔画出五连（1.9.6-C1）。
  // 两端探出棋子中心 GOMOKU_WIN_LINE_OVERSHOOT，避免线被棋子完全盖住。
  const winLinePath = useMemo(
    () => buildGomokuWinLinePath(winLine, GOMOKU_WIN_LINE_OVERSHOOT),
    [winLine],
  )

  // 棋子优先用 task-91 自绘 SVG（48×48）；取不到时由渐变圆兜底（`data-stone-source` 可观测）。
  const stoneUrls = useMemo(
    () => ({ black: gomokuStoneSvgUrl('black'), white: gomokuStoneSvgUrl('white') }),
    [],
  )

  // 落子后最后落子标记显示 3s，之后淡出但保留轻声提示（避免遮挡棋形）。
  useEffect(() => {
    setMarkVisible(true)
    if (markTimerRef.current) window.clearTimeout(markTimerRef.current)
    if (!displayLastMove) return
    markTimerRef.current = window.setTimeout(() => setMarkVisible(false), LAST_MOVE_HOLD_MS)
    return () => {
      if (markTimerRef.current) window.clearTimeout(markTimerRef.current)
    }
  }, [displayLastMove?.r, displayLastMove?.c])

  const handleClick = async (r: number, c: number) => {
    if (!activeState) return
    if (winner || displayBoard[r][c]) return
    if (!isLocal && (!isMyTurn || isSpectator)) return

    const nextBoard = displayBoard.map(row => [...row])
    const color: Cell = isLocal ? localTurnColor : myColor
    if (!color) return

    nextBoard[r][c] = color
    const hasWon = !!findGomokuWinLine(nextBoard, r, c, color)
    const draw = !hasWon && isBoardFull(nextBoard)
    const nextPlayer = isLocal
      ? null
      : (gameState?.players.find((p) => p !== userId) || null)

    const newState: GomokuState = {
      ...activeState,
      board: nextBoard,
      currentPlayer: nextPlayer,
      winner: draw ? 'draw' : (hasWon ? (isLocal ? color : userId) : null),
      lastMove: { r, c },
      started: true,
    }

    if (isLocal) {
      // 本地悔棋栈：每次落子前压入旧局面，悔棋时整盘回退一步。
      setLocalHistory((h) => [...h, activeState])
      setResigned(false)
      setLocalGame(newState)
      void playGameAudio('ui.click')
      if (newState.winner) void playGameAudio('ui.panel-open')
      return
    }

    updateGameState(() => newState)
    void playGameAudio('ui.click')
    if (newState.winner) void playGameAudio('ui.panel-open')

    try {
      await minigameAction(session!.sessionId, 'move_made', {
        r,
        c,
        color,
        board: nextBoard,
        nextPlayer,
        winner: newState.winner,
      })
    } catch (e: any) {
      setError(e?.message || '落子失败')
      void playGameAudio('ui.error')
      // 过期/非法落子：丢弃乐观写入，回到服务端权威局面。
      void refreshMinigameState(session!.sessionId)
    }
  }

  // 键盘操作（批次 C）：方向键移动光标、Enter 落子、Esc 取消。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return
      const action = gomokuKeyAction(e.key)
      if (!action) return
      if (winner || isSpectator || (!isLocal && !isMyTurn)) return
      if (action === 'cancel') {
        setKeyCursor(null)
        setHoverPoint(null)
        return
      }
      e.preventDefault()
      if (action === 'confirm') {
        if (keyCursor) void handleClick(keyCursor.r, keyCursor.c)
        return
      }
      const next = moveGomokuCursor(keyCursor, action)
      setKeyCursor(next)
      setHoverPoint(next)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [winner, isSpectator, isLocal, isMyTurn, keyCursor, handleClick])

  const handleRestart = async () => {
    setResultDismissed(false)
    setResigned(false)
    setLocalHistory([])
    if (isLocal) {
      setLocalGame({
        board: emptyBoard(),
        currentPlayer: null,
        players: [userId],
        winner: null,
        started: true,
        lastMove: null,
      })
      return
    }
    // 联机：交给服务端重置，成功后由广播/权威刷新回填（不本地抢先清盘，避免与服务端错位）。
    try {
      await minigameAction(session!.sessionId, 'game_restart', {})
      setError(null)
    } catch (e: any) {
      setError(e?.message || '重新开始失败')
    }
  }

  /**
   * 悔棋：联机走 undo_request（只能由上一手落子方发起，由对手确认）；
   * 本地回退一手（1.9.4 起本地模式不展示该按钮，逻辑保留）。
   */
  const handleUndo = () => {
    if (isSpectator || winner) return
    if (!isLocal) {
      void controls.request('undo')
      return
    }
    if (localHistory.length === 0) return
    const prev = localHistory[localHistory.length - 1]
    setLocalHistory((h) => h.slice(0, -1))
    setLocalGame(prev)
    setResigned(false)
    setResultDismissed(false)
    void playGameAudio('ui.click')
  }

  /**
   * 认输：联机需二次确认后提交 resign（对手胜，服务端结算并广播）；
   * 本地当前执子方判负（1.9.4 起本地模式不展示该按钮，逻辑保留）。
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
    const loserColor = localTurnColor
    const winnerColor: Cell = loserColor === 'black' ? 'white' : 'black'
    setLocalGame((prev) => ({ ...prev, winner: winnerColor }))
    setResigned(true)
    setResultDismissed(false)
    void playGameAudio('ui.panel-open')
  }

  /** 求和：联机 draw_offer（对手 60 秒内未响应视为拒绝）。 */
  const handleDraw = () => {
    if (isSpectator || winner) return
    void controls.request('draw')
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
    if (winner === 'draw') return '平局！'
    if (isLocal) {
      if (winner) return `获胜者：${winner === 'black' ? '黑棋' : '白棋'}`
      return `当前轮到：${localTurnColor === 'black' ? '黑棋' : '白棋'}`
    }
    if (winner) return '获胜者: ' + (winner === userId ? '你' : '对手')
    if (isSpectator) return '观战模式中'
    // 服务端 state 无 started 字段，改用「是否已拿到权威局面」判定，否则对局中恒显示等待文案。
    if (!gameState) return '正在同步对局…'
    if (isMyTurn) return `轮到你了（${myColor === 'black' ? '黑棋' : '白棋'}）`
    return '等待对手落子…'
  }, [winner, isLocal, localTurnColor, isSpectator, gameState, isMyTurn, myColor, userId])

  const stoneCount = localStoneCount
  const myColorText = isLocal ? '黑 / 白交替' : myColor === 'black' ? '黑棋' : myColor === 'white' ? '白棋' : '—'
  const turnColor: Cell = isLocal ? localTurnColor : myColor

  // 终局面板（批次 D）：五连 / 认输 / 满盘和棋；房间级战绩需服务端接口，故只做本局摘要。
  // 联机认输由服务端裁定（endReason='resign' 且有 winner、但盘面没有五连），
  // 因此打标时要把「本地 resigned 标志」与「服务端 endReason」两个来源合并，
  // 否则联机认输会被误判成「对手五连获胜」。
  const resultView = gomokuResultView({
    winner: winner as string | null,
    isLocal,
    myColor,
    userId,
    moves: stoneCount,
    resign: resigned || (!isLocal && gameState?.endReason === 'resign'),
  })

  return (
    <div className="gomoku-layout">
      <header className="gomoku-header">
        <div className="gomoku-title">五子棋</div>
        <div className="gomoku-status" data-testid="gomoku-status">
          {winner && winner !== 'draw' ? <Trophy size={16} /> : null}
          {statusText}
        </div>
      </header>

      {isSpectator && (
        <div className="gomoku-spectator">
          <Eye size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />观战模式：你只能观看对局
        </div>
      )}

      {error && <div className="gomoku-error">{error}</div>}

      {resultView && !resultDismissed && (
        <section
          className={`gomoku-result is-${resultView.side}`}
          data-testid="gomoku-result"
          data-result={resultView.side}
        >
          <div className="gomoku-result-main">
            <span className="gomoku-result-icon" aria-hidden="true">
              {resultView.side === 'win' ? '🏆' : resultView.side === 'lose' ? '⛳' : '🤝'}
            </span>
            <div>
              <div className="gomoku-result-title" data-testid="gomoku-result-title">
                {resultView.title}
              </div>
              <div className="gomoku-result-detail" data-testid="gomoku-result-detail">
                {resultView.reasonLabel} · {resultView.detail}
              </div>
            </div>
          </div>
          <div className="gomoku-result-actions">
            <button
              type="button"
              className="track-btn"
              data-testid="gomoku-result-restart"
              onClick={handleRestart}
              disabled={!isHost}
              title={isHost ? '再来一局' : '仅房主可发起再来一局'}
            >
              <RotateCcw size={14} /> 再来一局
            </button>
            <button
              type="button"
              className="track-btn"
              data-testid="gomoku-result-dismiss"
              onClick={() => setResultDismissed(true)}
            >
              查看棋盘
            </button>
          </div>
          {!isHost && <div className="gomoku-result-hint">联机对局仅房主可发起「再来一局」。</div>}
        </section>
      )}

      {/* 联机对局控制条：对手的求和/悔棋请求在这里同意或拒绝。
          放在棋盘容器之前（牌桌内、棋盘外），保证不遮挡棋盘；落子/结算/拒绝后自动收起。 */}
      {!isLocal && (pendingRequest || controls.state.loading) && (
        <div
          className={`game-control-bar${pendingFromMe ? ' is-waiting' : ' is-incoming'}`}
          data-testid="gomoku-control-bar"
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
                data-testid="gomoku-control-accept"
                onClick={handleControlAccept}
                disabled={!!controls.state.loading}
              >
                同意
              </button>
              <button
                type="button"
                className="track-btn"
                data-testid="gomoku-control-reject"
                onClick={handleControlReject}
                disabled={!!controls.state.loading}
              >
                拒绝
              </button>
            </span>
          )}
        </div>
      )}

      <div className="gomoku-body">
        <div className="gomoku-board" data-testid="gomoku-board">
          <svg
            width={GOMOKU_BOARD_PX}
            height={GOMOKU_BOARD_PX}
            viewBox={`0 0 ${GOMOKU_BOARD_PX} ${GOMOKU_BOARD_PX}`}
            className="gomoku-board-svg"
            role="img"
            aria-label="五子棋棋盘"
          >
            <defs>
              <linearGradient id="gmWood" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="var(--gm-wood-1)" />
                <stop offset="55%" stopColor="var(--gm-wood-2)" />
                <stop offset="100%" stopColor="var(--gm-wood-3)" />
              </linearGradient>
              <filter id="gmGrain" x="0" y="0" width="100%" height="100%">
                <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves={2} seed={11} result="noise" />
                <feColorMatrix in="noise" type="saturate" values="0" result="mono" />
                <feComponentTransfer in="mono" result="grain">
                  <feFuncA type="linear" slope="0.3" />
                </feComponentTransfer>
                <feComposite in="grain" in2="SourceGraphic" operator="in" />
              </filter>
              <radialGradient id="gmBlack" cx="0.35" cy="0.3" r="0.85">
                <stop offset="0%" stopColor="var(--gm-stone-black-hi)" />
                <stop offset="70%" stopColor="var(--gm-stone-black)" />
                <stop offset="100%" stopColor="var(--gm-stone-black-lo)" />
              </radialGradient>
              <radialGradient id="gmWhite" cx="0.35" cy="0.3" r="0.85">
                <stop offset="0%" stopColor="var(--gm-stone-white-hi)" />
                <stop offset="75%" stopColor="var(--gm-stone-white)" />
                <stop offset="100%" stopColor="var(--gm-stone-white-lo)" />
              </radialGradient>
              <filter id="gmStoneShadow" x="-30%" y="-30%" width="160%" height="160%">
                <feDropShadow dx="0" dy="1.5" stdDeviation="1.1" floodColor="var(--gm-stone-shadow)" floodOpacity="0.55" />
              </filter>
            </defs>

            <rect x="0" y="0" width={GOMOKU_BOARD_PX} height={GOMOKU_BOARD_PX} rx="8" fill="url(#gmWood)" />
            <rect
              x="0"
              y="0"
              width={GOMOKU_BOARD_PX}
              height={GOMOKU_BOARD_PX}
              rx="8"
              fill="var(--gm-grain)"
              filter="url(#gmGrain)"
              opacity="0.12"
            />

            <g stroke="var(--gm-line)" strokeWidth="1" shapeRendering="crispEdges">
              {Array.from({ length: GOMOKU_SIZE }, (_, i) => {
                const p = gomokuPoint(i, 0)
                const q = gomokuPoint(i, GOMOKU_SIZE - 1)
                return <line key={`h-${i}`} x1={p.cx} y1={p.cy} x2={q.cx} y2={q.cy} />
              })}
              {Array.from({ length: GOMOKU_SIZE }, (_, i) => {
                const p = gomokuPoint(0, i)
                const q = gomokuPoint(GOMOKU_SIZE - 1, i)
                return <line key={`v-${i}`} x1={p.cx} y1={p.cy} x2={q.cx} y2={q.cy} />
              })}
            </g>
            <rect
              x={gomokuPoint(0, 0).cx - 0.5}
              y={gomokuPoint(0, 0).cy - 0.5}
              width={GOMOKU_CELL * (GOMOKU_SIZE - 1) + 1}
              height={GOMOKU_CELL * (GOMOKU_SIZE - 1) + 1}
              fill="none"
              stroke="var(--gm-line-strong)"
              strokeWidth="2"
            />

            <g fill="var(--gm-star)">
              {GOMOKU_STAR_POINTS.map(({ r, c }) => {
                const { cx, cy } = gomokuPoint(r, c)
                return <circle key={`star-${r}-${c}`} cx={cx} cy={cy} r={3} />
              })}
            </g>

            {/* 悬停虚影：仅在我方可行棋时出现，提示将落子的交叉点 */}
            {hoverPoint && !winner && !displayBoard[hoverPoint.r][hoverPoint.c] && turnColor && (
              <circle
                cx={gomokuPoint(hoverPoint.r, hoverPoint.c).cx}
                cy={gomokuPoint(hoverPoint.r, hoverPoint.c).cy}
                r={GOMOKU_STONE_RADIUS}
                fill={turnColor === 'black' ? 'url(#gmBlack)' : 'url(#gmWhite)'}
                opacity="0.32"
                data-testid="gomoku-ghost"
              />
            )}

            {/* 键盘光标：方向键移动，Enter 落子 */}
            {keyCursor && !winner && (
              <rect
                className="gomoku-key-cursor"
                data-testid="gomoku-key-cursor"
                x={gomokuPoint(keyCursor.r, keyCursor.c).cx - GOMOKU_CELL / 2}
                y={gomokuPoint(keyCursor.r, keyCursor.c).cy - GOMOKU_CELL / 2}
                width={GOMOKU_CELL}
                height={GOMOKU_CELL}
                rx={4}
              />
            )}

            {displayBoard.map((row, r) => row.map((cell, c) => {
              if (!cell) return null
              const { cx, cy } = gomokuPoint(r, c)
              const isLast = displayLastMove?.r === r && displayLastMove?.c === c
              const isWin = winKeys.has(gomokuCellKey(r, c))
              const delay = winLine.findIndex((p) => p.r === r && p.c === c) * 60
              return (
                <g
                  key={`stone-${r}-${c}`}
                  className={`gomoku-stone${isWin ? ' is-win' : ''}`}
                  style={isWin ? { animationDelay: `${Math.max(0, delay)}ms` } : undefined}
                  data-testid={isWin ? 'gomoku-win-stone' : undefined}
                  data-stone-color={cell}
                  data-stone-source={
                    (cell === 'black' ? stoneUrls.black : stoneUrls.white) ? 'svg' : 'gradient'
                  }
                >
                  {(() => {
                    const stoneUrl = cell === 'black' ? stoneUrls.black : stoneUrls.white
                    if (stoneUrl) {
                      // 资产画布内圆只占 42/48，放大画布后才能让贴图棋子直径 = 2R（与渐变圆同尺寸）
                      const size = GOMOKU_STONE_RADIUS * 2 * GOMOKU_STONE_DRAW_SCALE
                      return (
                        <image
                          className="gomoku-stone-image"
                          href={stoneUrl}
                          x={cx - size / 2}
                          y={cy - size / 2}
                          width={size}
                          height={size}
                          filter="url(#gmStoneShadow)"
                        />
                      )
                    }
                    return (
                      <>
                        <circle
                          cx={cx}
                          cy={cy}
                          r={GOMOKU_STONE_RADIUS}
                          fill={cell === 'black' ? 'url(#gmBlack)' : 'url(#gmWhite)'}
                          filter="url(#gmStoneShadow)"
                        />
                        {cell === 'white' && (
                          <circle cx={cx} cy={cy} r={GOMOKU_STONE_RADIUS} fill="none" stroke="var(--gm-stone-white-edge)" strokeWidth="0.8" />
                        )}
                      </>
                    )
                  })()}
                </g>
              )
            }))}

            {/* 五连连线：与逐子高亮并行，pathLength=100 + dashoffset 动画做「一笔画出」 */}
            {winLinePath && (
              <path
                className="gomoku-win-line"
                data-testid="gomoku-win-line"
                data-win-length={winLine.length}
                d={winLinePath}
                pathLength={100}
              />
            )}

            {/* 落子涟漪：只在最后落子处 320ms 扩散一次，随最后落子标记一起消失 */}
            {displayLastMove && (
              <circle
                className="gomoku-land-ripple"
                data-testid="gomoku-land-ripple"
                cx={gomokuPoint(displayLastMove.r, displayLastMove.c).cx}
                cy={gomokuPoint(displayLastMove.r, displayLastMove.c).cy}
                r={GOMOKU_STONE_RADIUS}
              />
            )}

            {/* 最后落子：3s 后淡出的红色小方块，避免长期遮挡棋形 */}
            {displayLastMove && markVisible && (
              <circle
                cx={gomokuPoint(displayLastMove.r, displayLastMove.c).cx}
                cy={gomokuPoint(displayLastMove.r, displayLastMove.c).cy}
                r={3.4}
                fill="var(--gm-last-mark)"
                className="gomoku-last-mark"
                data-testid="gomoku-last-mark"
              />
            )}
          </svg>

          {displayBoard.map((row, r) => row.map((cell, c) => {
            const { cx, cy } = gomokuPoint(r, c)
            const blocked = !!winner || !!cell || isSpectator || (!isLocal && !isMyTurn)
            return (
              <button
                key={`cell-${r}-${c}`}
                type="button"
                className="gomoku-hit"
                data-gomoku-cell={`${r}-${c}`}
                aria-label={`第 ${r + 1} 行第 ${c + 1} 列${cell ? (cell === 'black' ? '，黑子' : '，白子') : '，空位'}`}
                disabled={blocked}
                // 命中区用容器百分比定位：棋盘按视口高度等比缩放时，热区与网格/棋子始终对齐
                style={{
                  left: `${((cx - GOMOKU_CELL / 2) / GOMOKU_BOARD_PX) * 100}%`,
                  top: `${((cy - GOMOKU_CELL / 2) / GOMOKU_BOARD_PX) * 100}%`,
                  width: `${(GOMOKU_CELL / GOMOKU_BOARD_PX) * 100}%`,
                  height: `${(GOMOKU_CELL / GOMOKU_BOARD_PX) * 100}%`,
                }}
                onMouseEnter={() => setHoverPoint({ r, c })}
                onMouseLeave={() => setHoverPoint(null)}
                onFocus={() => setHoverPoint({ r, c })}
                onBlur={() => setHoverPoint(null)}
                onClick={() => handleClick(r, c)}
              />
            )
          }))}
        </div>

        <aside className="gomoku-side" data-testid="gomoku-side">
          <div className="gomoku-side-title">对局信息</div>
          <dl className="gomoku-side-list">
            <div><dt>模式</dt><dd>{isLocal ? '单机练习' : isSpectator ? '观战' : '联机对局'}</dd></div>
            <div><dt>我方棋色</dt><dd data-testid="gomoku-my-color">{myColorText}</dd></div>
            <div><dt>已落子</dt><dd data-testid="gomoku-move-count">{stoneCount}</dd></div>
            <div><dt>棋盘</dt><dd>15 路 · 无禁手</dd></div>
            <div><dt>胜负</dt><dd>先成五连者胜</dd></div>
          </dl>
          <div className="gomoku-side-tip">交叉点落子；悬停显示落子虚影。</div>
        </aside>
      </div>

      <div className="gomoku-actions">
        <button className="track-btn" onClick={handleRestart} disabled={isSpectator}>
          <RotateCcw size={14} /> 重新开始
        </button>
        {/* 单机悔棋（1.9.6-C1）：本地练习逐手回退，联机仍走服务端 undo_request（见下方联机三键）。 */}
        {isLocal && (
          <button
            type="button"
            className="track-btn"
            data-testid="gomoku-undo-local"
            onClick={handleUndo}
            disabled={localHistory.length === 0 || !!winner}
            title={localHistory.length === 0 ? '没有可悔的棋' : '撤销最后一手（单机练习，可连续悔棋）'}
          >
            <Undo2 size={14} /> 悔棋
          </button>
        )}
        {/* 悔棋/求和/认输：联机对局专用（本地模式与观战不显示，见 1.9.4 验收）。
            可用性由服务端语义决定：悔棋只能由上一手落子方发起、每局最多 3 次，
            有挂起请求时三者都置灰（服务端会回「已有待处理的请求，请等待对手响应」）。 */}
        {!isLocal && !isSpectator && (
          <>
            <button
              className="track-btn"
              data-testid="gomoku-undo"
              onClick={handleUndo}
              disabled={!controls.availability.undo.enabled}
              title={controls.availability.undo.hint}
            >
              <Undo2 size={14} /> 悔棋
            </button>
            <button
              className="track-btn"
              data-testid="gomoku-draw"
              onClick={handleDraw}
              disabled={!controls.availability.draw.enabled}
              title={controls.availability.draw.hint}
            >
              <Handshake size={14} /> 求和
            </button>
            <button
              className="track-btn"
              data-testid="gomoku-resign"
              onClick={handleResign}
              disabled={!controls.availability.resign.enabled}
              title={controls.availability.resign.hint}
            >
              <Flag size={14} /> 认输
            </button>
          </>
        )}
        <button className="track-btn" onClick={handleLeave}>
          <ArrowLeft size={14} /> {session ? '退出房间' : '退出'}
        </button>
      </div>
    </div>
  )
}
