import { useEffect, useMemo, useState } from 'react'
import { RotateCcw, ArrowLeft, Trophy } from 'lucide-react'
import { minigameAction, leaveMinigameRoom } from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'
import { refreshMinigameState } from '@stores/minigame/authoritative'

const WIN_LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
]

interface TicTacToeState {
  board: (string | null)[]
  currentPlayer: string | null
  players: string[]
  winner: string | 'draw' | null
  winLine: number[]
  started: boolean
}

function calculateWinner(board: (string | null)[]): { winner: string | null; line: number[] } {
  for (const [a, b, c] of WIN_LINES) {
    if (board[a] && board[a] === board[b] && board[a] === board[c]) {
      return { winner: board[a], line: [a, b, c] }
    }
  }
  return { winner: null, line: [] }
}

export default function TicTacToeOnline({ onExit }: { onExit: () => void }) {
  const user = useAuthStore((s) => s.user)
  const session = useMinigameStore((s) => s.currentSession)
  const storePlayers = useMinigameStore((s) => s.players)
  const myRole = useMinigameStore((s) => s.myRole)
  const gameState = useMinigameStore((s) => s.gameState) as TicTacToeState | null
  const updateGameState = useMinigameStore((s) => s.updateGameState)
  const setCurrentSession = useMinigameStore((s) => s.setCurrentSession)

  const [error, setError] = useState<string | null>(null)

  const userId = user?.id || ''
  const isSpectator = myRole === 'spectator'

  const mySymbol = useMemo(() => {
    const players = gameState?.players || []
    if (players[0] === userId) return 'X'
    if (players[1] === userId) return 'O'
    return null
  }, [gameState?.players, userId])

  const isMyTurn = gameState?.currentPlayer === userId
  const winner = gameState?.winner || null
  const winLine = gameState?.winLine || []

  useEffect(() => {
    if (!gameState) {
      const players = storePlayers.slice(0, 2).map((p) => p.userId)
      updateGameState(() => ({
        board: Array(9).fill(null),
        currentPlayer: players[0] || null,
        players,
        winner: null,
        winLine: [],
        started: players.length >= 2,
      }))
    }
  }, [gameState, storePlayers, updateGameState])

  const handleCellClick = async (index: number) => {
    if (!session || !gameState || !mySymbol || !isMyTurn || winner || gameState.board[index]) return

    const newBoard = [...gameState.board]
    newBoard[index] = mySymbol
    const result = calculateWinner(newBoard)
    const nextPlayer = result.winner
      ? null
      : gameState.players.find((p) => p !== userId) || null

    updateGameState((state) => ({
      ...state,
      board: newBoard,
      currentPlayer: nextPlayer,
      winner: result.winner,
      winLine: result.line,
    }))

    try {
      await minigameAction(session.sessionId, 'move_made', {
        index,
        symbol: mySymbol,
        board: newBoard,
        nextPlayer,
        winner: result.winner,
        winLine: result.line,
      })
    } catch (e: any) {
      setError(e?.message || '落子失败')
      // 被拒（非本方回合/占位）：丢弃乐观写入，回到服务端权威局面。
      void refreshMinigameState(session.sessionId)
    }
  }

  const handleRestart = async () => {
    if (!session) return
    // 交给服务端重置，成功后由广播/权威刷新回填（不本地抢先清盘，避免与服务端错位）。
    try {
      await minigameAction(session.sessionId, 'game_restart', {})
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
      onExit()
    }
  }

  const statusText = useMemo(() => {
    if (winner === 'draw') return '平局！'
    if (winner) {
      // 权威 state 的 winner 是 userId；本地乐观写入的是棋符（X/O），两种都兼容。
      if (winner === userId) return '获胜者：你'
      if (winner === 'X' || winner === 'O') return `获胜者：${winner === mySymbol ? '你' : '对手'}`
      return '获胜者：对手'
    }
    if (!gameState) return '正在同步对局…'
    if (isSpectator) return '观战模式中'
    if (isMyTurn) return `轮到你落子（${mySymbol}）`
    return '等待对手落子…'
  }, [winner, userId, mySymbol, gameState, isSpectator, isMyTurn])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 20, padding: 20 }}>
      <div style={{ fontSize: 20, fontWeight: 600 }}>井字棋</div>
      <div style={{ fontSize: 16, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 8 }}>
        {winner && winner !== 'draw' ? <Trophy size={16} /> : null}
        {statusText}
      </div>

      {error && (
        <div style={{ color: '#e74c3c', fontSize: 13 }}>{error}</div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 80px)', gap: 4 }}>
        {(gameState?.board || Array(9).fill(null)).map((cell, i) => (
          <button
            key={i}
            onClick={() => handleCellClick(i)}
            style={{
              width: 80,
              height: 80,
              fontSize: 32,
              fontWeight: 700,
              background: winLine.includes(i) ? 'rgba(46,204,113,0.3)' : 'var(--bg-secondary)',
              border: '2px solid var(--border)',
              borderRadius: 8,
              color: cell === 'X' ? '#e74c3c' : '#3498db',
              cursor: cell || winner || !isMyTurn ? 'default' : 'pointer',
            }}
          >
            {cell}
          </button>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 12 }}>
        <button className="track-btn" onClick={handleRestart}>
          <RotateCcw size={14} /> 重新开始
        </button>
        <button className="track-btn" onClick={handleLeave}>
          <ArrowLeft size={14} /> 退出房间
        </button>
      </div>
    </div>
  )
}
