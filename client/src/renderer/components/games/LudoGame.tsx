import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, Plane, Dice5, Trophy } from 'lucide-react'
import { minigameAction, leaveMinigameRoom } from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'
import { playGameAudio } from '@lib/audioManager'

interface LudoState {
  currentPlayer: string | null
  players: string[]
  playerColors?: Record<string, string>
  positions: Record<string, number[]>
  lastRoll: number
  rolled: boolean
  winner: string | null
  started: boolean
}

const COLOR_MAP: Record<string, string> = {
  red: '#e74c3c',
  blue: '#3498db',
  green: '#2ecc71',
  yellow: '#f1c40f',
}

export default function LudoGame({ onExit }: { onExit: () => void }) {
  const user = useAuthStore((s) => s.user)
  const session = useMinigameStore((s) => s.currentSession)
  const storePlayers = useMinigameStore((s) => s.players)
  const myRole = useMinigameStore((s) => s.myRole)
  const gameState = useMinigameStore((s) => s.gameState) as LudoState | null
  const updateGameState = useMinigameStore((s) => s.updateGameState)
  const setCurrentSession = useMinigameStore((s) => s.setCurrentSession)
  const setPlayers = useMinigameStore((s) => s.setPlayers)

  const [error, setError] = useState<string | null>(null)

  const userId = user?.id || ''
  const isSpectator = myRole === 'spectator'
  const isLocal = !session

  const isMyTurn = !isSpectator && gameState?.currentPlayer === userId

  useEffect(() => {
    if (isLocal || gameState || isSpectator) return
    if (storePlayers.length >= 2) {
      const players = storePlayers.map((p) => p.userId)
      const positions: Record<string, number[]> = {}
      players.forEach((id) => { positions[id] = [-1, -1, -1, -1] })
      updateGameState(() => ({
        currentPlayer: players[0] || null,
        players,
        positions,
        lastRoll: 0,
        rolled: false,
        winner: null,
        started: true,
      }))
    }
  }, [isLocal, gameState, storePlayers, isSpectator, updateGameState])

  const handleRoll = async () => {
    if (!session || !isMyTurn) return
    try {
      await minigameAction(session.sessionId, 'roll_dice', {})
      void playGameAudio('ui.click')
    } catch (e: any) {
      setError(e?.message || '掷骰子失败')
      void playGameAudio('ui.error')
    }
  }

  const handleMove = async (pawnIndex: number) => {
    if (!session || !isMyTurn) return
    try {
      await minigameAction(session.sessionId, 'move_pawn', { pawnIndex })
      void playGameAudio('ui.click')
    } catch (e: any) {
      setError(e?.message || '移动失败')
      void playGameAudio('ui.error')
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

  const statusText = useMemo(() => {
    if (gameState?.winner) return `获胜者: ${storePlayers.find((p) => p.userId === gameState.winner)?.username || gameState.winner}`
    if (isSpectator) return '观战模式中'
    // 服务端 state 无 started 字段，改用「是否已拿到权威局面」判定，
    // 否则对局中会一直显示等待文案。
    if (!gameState) return '正在同步对局…'
    if (isMyTurn) return gameState?.rolled ? '请选择棋子移动' : '请掷骰子'
    return '等待其他玩家…'
  }, [gameState, isSpectator, isMyTurn, storePlayers])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16, padding: 20, width: '100%' }}>
      <div style={{ fontSize: 20, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
        <Plane size={22} /> 飞行棋
      </div>
      <div style={{ fontSize: 16, color: 'var(--text-secondary)' }}>{statusText}</div>

      {error && <div style={{ color: '#e74c3c', fontSize: 13 }}>{error}</div>}

      {isMyTurn && !gameState?.rolled && (
        <button className="track-btn" onClick={handleRoll} style={{ padding: '10px 24px' }}>
          <Dice5 size={18} /> 掷骰子
        </button>
      )}

      {gameState?.lastRoll ? <div style={{ fontSize: 18, fontWeight: 600 }}>🎲 {gameState.lastRoll}</div> : null}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, width: '100%', maxWidth: 360 }}>
        {storePlayers.map((p) => {
          const color = gameState?.playerColors?.[p.userId] || 'red'
          const positions = gameState?.positions?.[p.userId] || [-1, -1, -1, -1]
          return (
            <div key={p.userId} style={{
              background: 'var(--bg-secondary)', borderRadius: 'var(--radius)', padding: 12,
              borderLeft: `4px solid ${COLOR_MAP[color] || COLOR_MAP.red}`,
            }}
            >
              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 8 }}>
                {p.username} {p.userId === userId && '(你)'}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {positions.map((pos, idx) => (
                  <button
                    key={idx}
                    disabled={!isMyTurn || p.userId !== userId || !gameState?.rolled}
                    onClick={() => handleMove(idx)}
                    style={{
                      width: 44, height: 44, borderRadius: '50%', border: '2px solid var(--border)',
                      background: COLOR_MAP[color] || COLOR_MAP.red,
                      color: '#fff', fontWeight: 700, cursor: (!isMyTurn || p.userId !== userId || !gameState?.rolled) ? 'default' : 'pointer',
                      opacity: (!isMyTurn || p.userId !== userId || !gameState?.rolled) ? 0.6 : 1,
                    }}
                  >
                    {pos < 0 ? '起' : pos}
                  </button>
                ))}
              </div>
            </div>
          )
        })}
      </div>

      <button className="track-btn" onClick={handleLeave}>
        <ArrowLeft size={14} /> {session ? '退出房间' : '退出'}
      </button>
    </div>
  )
}
