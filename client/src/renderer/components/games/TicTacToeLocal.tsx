import { useEffect, useMemo, useState } from 'react'
import { RotateCcw, ArrowLeft, Trophy, Bot, User } from 'lucide-react'
import { submitScore, getMyScore } from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { enqueuePendingScore } from '@lib/pendingScoreQueue'
import LeaderboardPanel from './LeaderboardPanel'

// 井字棋（单机）：玩家 vs 完美 AI（minimax）。
// 排行榜维度 = 最高连胜（服务端 gameType "tictactoe-local"，方向 desc）。
// 设计 §15.3.3：单机游戏无需房间；§15.7.4：每个单机游戏自定义排行榜维度。

const WIN_LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
]

type Cell = 'X' | 'O' | null
type Symbol = 'X' | 'O'

function calculateWinner(board: Cell[]): { winner: Symbol | null; line: number[] } {
  for (const [a, b, c] of WIN_LINES) {
    if (board[a] && board[a] === board[b] && board[a] === board[c]) {
      return { winner: board[a] as Symbol, line: [a, b, c] }
    }
  }
  return { winner: null, line: [] }
}

function isBoardFull(board: Cell[]): boolean {
  return board.every((cell) => cell !== null)
}

function availableMoves(board: Cell[]): number[] {
  const moves: number[] = []
  board.forEach((cell, i) => { if (!cell) moves.push(i) })
  return moves
}

/**
 * minimax：返回在该局面下 AI 的最优得分。
 * depth 用于让 AI 偏爱「更快取胜、更晚落败」。
 */
function minimax(board: Cell[], isAiTurn: boolean, ai: Symbol, human: Symbol, depth: number): number {
  const { winner } = calculateWinner(board)
  if (winner === ai) return 10 - depth
  if (winner === human) return depth - 10
  const moves = availableMoves(board)
  if (moves.length === 0) return 0

  if (isAiTurn) {
    let best = -Infinity
    for (const i of moves) {
      board[i] = ai
      best = Math.max(best, minimax(board, false, ai, human, depth + 1))
      board[i] = null
    }
    return best
  }
  let best = Infinity
  for (const i of moves) {
    board[i] = human
    best = Math.min(best, minimax(board, true, ai, human, depth + 1))
    board[i] = null
  }
  return best
}

/** 选择 AI 的落子位置（并列时取第一个最优解）。导出以便单测校验 AI 行为。 */
export function bestMove(board: Cell[], ai: Symbol, human: Symbol): number | null {
  const moves = availableMoves(board)
  if (moves.length === 0) return null
  let bestScore = -Infinity
  let choice: number | null = null
  for (const i of moves) {
    board[i] = ai
    const score = minimax(board, false, ai, human, 0)
    board[i] = null
    if (score > bestScore) {
      bestScore = score
      choice = i
    }
  }
  return choice
}

export interface TicTacToeLocalProps {
  onExit?: () => void
}

export default function TicTacToeLocal({ onExit }: TicTacToeLocalProps) {
  const user = useAuthStore((s) => s.user)

  const [board, setBoard] = useState<Cell[]>(() => Array(9).fill(null))
  // 玩家执 X 先手；切换先手即重开一局。
  const [humanSymbol, setHumanSymbol] = useState<Symbol>('X')
  const [streak, setStreak] = useState(0)
  const [bestStreak, setBestStreak] = useState(() => Number(localStorage.getItem('rrt_ttt_streak') || 0))
  const [serverBest, setServerBest] = useState(0)
  const [showLeaderboard, setShowLeaderboard] = useState(false)

  const aiSymbol: Symbol = humanSymbol === 'X' ? 'O' : 'X'
  const { winner, line } = useMemo(() => calculateWinner(board), [board])
  const draw = !winner && isBoardFull(board)
  const gameOver = !!winner || draw

  // 服务端已有的最高连胜（排行榜权威值）。
  useEffect(() => {
    getMyScore('tictactoe-local')
      .then((res: any) => {
        const bs = res?.data?.bestScore || 0
        setServerBest(bs)
        setBestStreak((prev) => Math.max(prev, bs))
      })
      .catch(() => { /* 离线/未登录时仅本地记录 */ })
  }, [])

  const submitStreak = async (value: number) => {
    if (value <= 0 || value <= serverBest) return
    try {
      const res: any = await submitScore('tictactoe-local', value)
      const newBest = res?.data?.bestScore || value
      setServerBest(newBest)
      setBestStreak((prev) => Math.max(prev, newBest))
    } catch {
      // 提交失败不影响本地对战；S-4：落盘待补报队列，恢复联网后由 MinigamesPanel 补报
      if (user?.id) enqueuePendingScore({ userId: user.id, gameType: 'tictactoe-local', score: value, scoreOrder: 'desc' })
    }
  }

  // 结算连胜：胜 +1（并尝试刷新排行榜），平/负清零。
  // 只在 gameOver 翻转时结算一次；streak 取该次渲染的值，不放入依赖。
  useEffect(() => {
    if (!gameOver) return
    if (winner === humanSymbol) {
      const next = streak + 1
      setStreak(next)
      if (next > bestStreak) {
        setBestStreak(next)
        localStorage.setItem('rrt_ttt_streak', String(next))
      }
      void submitStreak(next)
    } else {
      setStreak(0)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameOver])

  // AI 回合：轮到电脑且未结束时自动落子。
  useEffect(() => {
    if (gameOver) return
    const currentTurn: Symbol = board.filter(Boolean).length % 2 === 0 ? 'X' : 'O'
    if (currentTurn !== aiSymbol) return
    const timer = setTimeout(() => {
      const next = [...board]
      const move = bestMove(next, aiSymbol, humanSymbol)
      if (move === null) return
      next[move] = aiSymbol
      setBoard(next)
    }, 350)
    return () => clearTimeout(timer)
  }, [board, gameOver, aiSymbol, humanSymbol])

  const humanTurn = !gameOver && (board.filter(Boolean).length % 2 === 0 ? 'X' : 'O') === humanSymbol

  const handleCellClick = (index: number) => {
    if (board[index] || gameOver || !humanTurn) return
    const next = [...board]
    next[index] = humanSymbol
    setBoard(next)
  }

  const handleRestart = () => {
    setBoard(Array(9).fill(null))
  }

  const handleSwitchFirst = () => {
    setHumanSymbol((prev) => (prev === 'X' ? 'O' : 'X'))
    setBoard(Array(9).fill(null))
    // 换先手等同重新开始一轮连胜挑战。
    setStreak(0)
  }

  const statusText = useMemo(() => {
    if (winner === humanSymbol) return '你赢了！'
    if (winner === aiSymbol) return '电脑获胜'
    if (draw) return '平局！'
    return humanTurn ? `轮到你落子（${humanSymbol}）` : '电脑思考中…'
  }, [winner, draw, humanTurn, humanSymbol, aiSymbol])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 20, padding: 20 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%', maxWidth: 360, justifyContent: 'space-between' }}>
        <div style={{ fontSize: 20, fontWeight: 600 }}>井字棋（单机）</div>
        <button className="track-btn" onClick={() => setShowLeaderboard(true)}>
          <Trophy size={14} /> 排行榜
        </button>
      </div>

      <div style={{ display: 'flex', gap: 12 }}>
        <div style={{ background: 'var(--bg-secondary)', padding: '6px 14px', borderRadius: 6, textAlign: 'center' }}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>当前连胜</div>
          <div style={{ fontSize: 16, fontWeight: 600 }}>{streak}</div>
        </div>
        <div style={{ background: 'var(--bg-secondary)', padding: '6px 14px', borderRadius: 6, textAlign: 'center' }}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>最高连胜</div>
          <div style={{ fontSize: 16, fontWeight: 600 }}>{bestStreak}</div>
        </div>
      </div>

      <div style={{ fontSize: 16, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 8 }}>
        {winner === humanSymbol ? <Trophy size={16} /> : null}
        {statusText}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 80px)', gap: 4 }}>
        {board.map((cell, i) => (
          <button
            key={i}
            onClick={() => handleCellClick(i)}
            disabled={!!cell || gameOver || !humanTurn}
            style={{
              width: 80,
              height: 80,
              fontSize: 32,
              fontWeight: 700,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: line.includes(i) ? 'var(--accent-soft)' : 'var(--bg-secondary)',
              border: `1px solid ${line.includes(i) ? 'var(--accent)' : 'var(--border)'}`,
              borderRadius: 8,
              color: cell === 'X' ? '#f39c12' : '#3498db',
              cursor: cell || gameOver || !humanTurn ? 'default' : 'pointer',
            }}
          >
            {cell}
          </button>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', justifyContent: 'center' }}>
        <button className="track-btn" onClick={handleRestart}><RotateCcw size={14} /> 重新开始</button>
        <button className="track-btn" onClick={handleSwitchFirst}>
          {humanSymbol === 'X' ? <Bot size={14} /> : <User size={14} />}
          {humanSymbol === 'X' ? '让电脑先手' : '让我先手'}
        </button>
        {onExit && (
          <button className="track-btn" onClick={onExit}><ArrowLeft size={14} /> 返回</button>
        )}
      </div>

      <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
        电脑为完美 AI（minimax），连胜越多排行榜排名越高；平局或落败将清零连胜。
      </div>

      {showLeaderboard && (
        <LeaderboardPanel gameType="tictactoe-local" currentUserId={user?.id} onClose={() => setShowLeaderboard(false)} />
      )}
    </div>
  )
}
