import { useState, useEffect, useCallback } from 'react'
import { RotateCcw, ArrowLeft, Trophy, BarChart3 } from 'lucide-react'
import { submitScore, getMyScore } from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { enqueuePendingScore } from '@lib/pendingScoreQueue'
import LeaderboardPanel from './LeaderboardPanel'
import { playGameAudio } from '@lib/audioManager'

const SIZE = 4

function getInitialBoard(): number[][] {
  const board = Array.from({ length: SIZE }, () => Array(SIZE).fill(0))
  addRandomTile(board)
  addRandomTile(board)
  return board
}

function addRandomTile(board: number[][]): boolean {
  const empty: { r: number; c: number }[] = []
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (board[r][c] === 0) empty.push({ r, c })
    }
  }
  if (empty.length === 0) return false
  const { r, c } = empty[Math.floor(Math.random() * empty.length)]
  board[r][c] = Math.random() < 0.9 ? 2 : 4
  return true
}

function slideRowLeft(row: number[]): { row: number[]; moved: boolean; score: number } {
  let moved = false
  let score = 0
  const filtered = row.filter(v => v !== 0)
  const merged: number[] = []
  let i = 0
  while (i < filtered.length) {
    if (i + 1 < filtered.length && filtered[i] === filtered[i + 1]) {
      const val = filtered[i] * 2
      merged.push(val)
      score += val
      moved = true
      i += 2
    } else {
      merged.push(filtered[i])
      i++
    }
  }
  while (merged.length < SIZE) merged.push(0)
  if (!moved) {
    for (let k = 0; k < SIZE; k++) {
      if (row[k] !== merged[k]) {
        moved = true
        break
      }
    }
  }
  return { row: merged, moved, score }
}

function moveLeft(board: number[][]): { board: number[][]; moved: boolean; score: number } {
  let moved = false
  let score = 0
  const newBoard = board.map(row => {
    const res = slideRowLeft(row)
    score += res.score
    if (res.moved) moved = true
    return res.row
  })
  return { board: newBoard, moved, score }
}

function rotateLeft(matrix: number[][]): number[][] {
  const n = matrix.length
  return Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => matrix[c][n - 1 - r])
  )
}

function rotateRight(matrix: number[][]): number[][] {
  const n = matrix.length
  return Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => matrix[n - 1 - c][r])
  )
}

// 导出纯函数供单测直接断言四个方向（组件本身仍走键盘事件调用）。
export function moveBoard(board: number[][], direction: 'up' | 'down' | 'left' | 'right') {
  let temp = board
  // 1.9.5（用户反馈 2048 方向反向）：上下必须用「左旋→moveLeft→右旋」的正交旋转对，
  // 例如上 = rotateLeft + moveLeft + rotateRight；此前 up/down 的旋转用反，
  // 上移实际执行了下移、下移执行了上移（左右正常）。
  if (direction === 'up') temp = rotateLeft(temp)
  if (direction === 'down') temp = rotateRight(temp)
  if (direction === 'right') temp = rotateLeft(rotateLeft(temp))
  let res = moveLeft(temp)
  if (direction === 'up') res.board = rotateRight(res.board)
  if (direction === 'down') res.board = rotateLeft(res.board)
  if (direction === 'right') res.board = rotateRight(rotateRight(res.board))
  return res
}

function canMove(board: number[][]): boolean {
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (board[r][c] === 0) return true
      if (c + 1 < SIZE && board[r][c] === board[r][c + 1]) return true
      if (r + 1 < SIZE && board[r][c] === board[r + 1][c]) return true
    }
  }
  return false
}

const COLORS: Record<number, { bg: string; text: string }> = {
  0: { bg: 'var(--bg-secondary)', text: 'transparent' },
  2: { bg: '#eee4da', text: '#776e65' },
  4: { bg: '#ede0c8', text: '#776e65' },
  8: { bg: '#f2b179', text: '#f9f6f2' },
  16: { bg: '#f59563', text: '#f9f6f2' },
  32: { bg: '#f67c5f', text: '#f9f6f2' },
  64: { bg: '#f65e3b', text: '#f9f6f2' },
  128: { bg: '#edcf72', text: '#f9f6f2' },
  256: { bg: '#edcc61', text: '#f9f6f2' },
  512: { bg: '#edc850', text: '#f9f6f2' },
  1024: { bg: '#edc53f', text: '#f9f6f2' },
  2048: { bg: '#edc22e', text: '#f9f6f2' },
}

export default function Game2048({ onExit }: { onExit: () => void }) {
  const user = useAuthStore((s) => s.user)
  const [board, setBoard] = useState(getInitialBoard)
  const [score, setScore] = useState(0)
  const [best, setBest] = useState(() => Number(localStorage.getItem('rrt_2048_best') || 0))
  const [serverBest, setServerBest] = useState(0)
  const [won, setWon] = useState(false)
  const [over, setOver] = useState(false)
  const [showLeaderboard, setShowLeaderboard] = useState(false)

  useEffect(() => {
    getMyScore('2048').then((res: any) => {
      const bs = res?.data?.bestScore || 0
      setServerBest(bs)
      setBest((prev) => Math.max(prev, bs))
    }).catch(() => {})
  }, [])

  const submitIfBest = async (currentScore: number) => {
    if (currentScore <= 0) return
    // 服务端只保留更好成绩，因此仅当可能刷新服务端记录时才提交。
    if (currentScore <= serverBest) return
    try {
      const res: any = await submitScore('2048', currentScore)
      const newBest = res?.data?.bestScore || currentScore
      setServerBest(newBest)
      setBest((prev) => Math.max(prev, newBest))
    } catch {
      // S-4：离线/提交失败时落盘待补报队列，恢复联网后由 MinigamesPanel 补报
      if (user?.id) enqueuePendingScore({ userId: user.id, gameType: '2048', score: currentScore, scoreOrder: 'desc' })
    }
  }

  const reset = () => {
    // 重开前结算当前这一局的分数（否则中途重开的最佳分会被丢弃）。
    void submitIfBest(score)
    setBoard(getInitialBoard())
    setScore(0)
    setWon(false)
    setOver(false)
  }

  const handleExit = () => {
    void submitIfBest(score)
    onExit()
  }

  const handleMove = useCallback((direction: 'up' | 'down' | 'left' | 'right') => {
    if (over) return
    const res = moveBoard(board, direction)
    if (!res.moved) {
      void playGameAudio('ui.error')
      return
    }
    void playGameAudio('ui.click')
    const next = res.board.map(row => [...row])
    addRandomTile(next)
    const nextScore = score + res.score

    // 状态更新保持纯净（不在 updater 内做副作用）：StrictMode 下 updater 会被调用两次，
    // 此前的写法会重复计分/重复提交。
    setBoard(next)
    setScore(nextScore)
    if (nextScore > best) {
      setBest(nextScore)
      localStorage.setItem('rrt_2048_best', String(nextScore))
    }
    if (next.some(row => row.some(v => v >= 2048))) {
      if (!won) void playGameAudio('ui.panel-open')
      setWon(true)
    }
    if (!canMove(next)) {
      setOver(true)
      void playGameAudio('ui.panel-close')
      void submitIfBest(nextScore)
    }
  }, [board, score, best, serverBest, over])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault()
        const map: Record<string, 'up' | 'down' | 'left' | 'right'> = {
          ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
        }
        handleMove(map[e.key])
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [handleMove])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 20, padding: 20, width: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, width: '100%', maxWidth: 400, justifyContent: 'space-between' }}>
        <div style={{ fontSize: 24, fontWeight: 700 }}>2048</div>
        <div style={{ display: 'flex', gap: 12 }}>
          <div style={{ background: 'var(--bg-secondary)', padding: '6px 12px', borderRadius: 6, textAlign: 'center' }}>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>分数</div>
            <div style={{ fontSize: 16, fontWeight: 600 }}>{score}</div>
          </div>
          <div style={{ background: 'var(--bg-secondary)', padding: '6px 12px', borderRadius: 6, textAlign: 'center' }}>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>最佳</div>
            <div style={{ fontSize: 16, fontWeight: 600 }}>{best}</div>
          </div>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${SIZE}, 80px)`, gap: 8, padding: 8, background: 'var(--bg-tertiary)', borderRadius: 8 }}>
        {board.map((row, r) => row.map((val, c) => {
          const style = COLORS[val] || { bg: '#3c3a32', text: '#f9f6f2' }
          return (
            <div key={`${r}-${c}`} style={{
              width: 80, height: 80, borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center',
              background: style.bg, color: style.text, fontSize: val >= 1000 ? 22 : 28, fontWeight: 700,
              transition: 'all 0.15s ease',
            }}>
              {val || ''}
            </div>
          )
        }))}
      </div>

      {(won || over) && (
        <div style={{ fontSize: 18, fontWeight: 600, color: won ? 'var(--success)' : 'var(--error)' }}>
          {won ? '你赢了！' : '游戏结束'}
        </div>
      )}

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', justifyContent: 'center' }}>
        <button className="track-btn" onClick={reset}><RotateCcw size={14} /> 重新开始</button>
        <button className="track-btn" onClick={() => setShowLeaderboard(true)}>
          <Trophy size={14} /> 排行榜
        </button>
        <button className="track-btn" onClick={handleExit}><ArrowLeft size={14} /> 返回</button>
      </div>

      {showLeaderboard && (
        <LeaderboardPanel gameType="2048" currentUserId={user?.id} onClose={() => setShowLeaderboard(false)} />
      )}
    </div>
  )
}

export { LeaderboardPanel }