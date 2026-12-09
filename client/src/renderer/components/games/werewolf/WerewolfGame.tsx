import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { minigameAction, leaveMinigameRoom, getMinigameState } from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'
import JudgeBanner, { type WerewolfPhase } from './JudgeBanner'
import SeatRing from './SeatRing'
import RoleCard from './RoleCard'
import ActionBar from './ActionBar'

interface WerewolfState {
  phase: WerewolfPhase
  currentPlayer: string | null
  players: string[]
  alive: string[]
  roles?: Record<string, string>
  winner: string | null
  nightActions?: Record<string, any>
  votes?: Record<string, string>
  day?: number
  phaseStartedAt?: number
  phaseDurations?: Record<string, number>
  lastKilled?: string
  lastEliminated?: string
  started: boolean
}

// 狼人杀（联机）：服务端引擎为权威，系统法官按倒计时驱动阶段推进。
// DES-2026-0718：UI 以"桌为中心"——播报栏 + 座位环 + 身份卡 + 行动区。
// 玩家只做自己角色的动作；阶段推进无需任何人点"下一阶段"。
export default function WerewolfGame({ onExit }: { onExit: () => void }) {
  const user = useAuthStore((s: any) => s.user)
  const session = useMinigameStore((s: any) => s.currentSession)
  const storePlayers = useMinigameStore((s: any) => s.players)
  const myRole = useMinigameStore((s: any) => s.myRole)
  const gameState = useMinigameStore((s: any) => s.gameState) as WerewolfState | null
  const updateGameState = useMinigameStore((s: any) => s.updateGameState)
  const setCurrentSession = useMinigameStore((s: any) => s.setCurrentSession)
  const setPlayers = useMinigameStore((s: any) => s.setPlayers)

  const [error, setError] = useState<string | null>(null)
  const [selectedTarget, setSelectedTarget] = useState<string | null>(null)
  const [seerResult, setSeerResult] = useState<{ target: string; isWerewolf: boolean } | null>(null)
  const [acting, setActing] = useState(false)

  const userId = user?.id || ''
  const isSpectator = myRole === 'spectator'
  const isLocal = !session

  const myGameRole = useMemo(() => gameState?.roles?.[userId] || 'villager', [gameState?.roles, userId])
  const phase: WerewolfPhase = gameState?.phase || 'night'
  const day = gameState?.day || 1
  const alivePlayers = gameState?.alive || gameState?.players || []
  const isAlive = alivePlayers.includes(userId)
  const started = !!(gameState?.started || gameState?.phase || gameState?.roles)
  const phaseStartedAt = gameState?.phaseStartedAt
  const phaseDuration = gameState?.phaseDurations?.[phase]

  // 初始化兜底（权威 state 到达后由服务端驱动）
  useEffect(() => {
    if (isLocal || gameState || isSpectator) return
    if (storePlayers.length >= 2) {
      const players = storePlayers.map((p: any) => p.userId)
      updateGameState(() => ({
        phase: 'night',
        currentPlayer: players[0] || null,
        players,
        alive: players,
        winner: null,
        day: 1,
        started: true,
      }))
    }
  }, [isLocal, gameState, storePlayers, isSpectator, updateGameState])

  // 阶段切换时清空选中目标；仅在进入新的夜晚时清空验人结果。
  // 服务端在白天仍保留 nightActions.seerResult/seerTarget 供预言家查看，
  // 此前客户端一到白天就清空，预言家永远看不到自己的查验结果。
  useEffect(() => {
    setSelectedTarget(null)
    if (phase === 'night') setSeerResult(null)
  }, [phase])

  // 阶段推进轮询：系统法官按倒计时在服务端推进（TickTimeout 惰性触发），
  // 前端每 2s 拉取权威 state 以同步阶段/死讯/放逐（含倒计时到点后的自动推进）。
  useEffect(() => {
    if (!session) return
    const pull = () => {
      getMinigameState(session.sessionId).then((res: any) => {
        const data = res?.data
        if (!data) return
        const st = typeof data.state === 'string' ? JSON.parse(data.state) : data.state
        if (st && Object.keys(st).length > 0) useMinigameStore.getState().setGameState(st)
      }).catch(() => { /* 忽略 */ })
    }
    const t = setInterval(pull, 2000)
    return () => clearInterval(t)
  }, [session])

  const handleAction = async (action: 'kill' | 'check' | 'vote') => {
    if (!session || !selectedTarget || acting) return
    setError(null)
    setActing(true)
    try {
      const actionName = action === 'kill' ? 'werewolf_kill' : action === 'check' ? 'seer_check' : 'vote'
      await minigameAction(session.sessionId, actionName, { target: selectedTarget })
      if (action === 'check') {
        // 验人结果从权威 state 读取，并按 nightActions.seerTarget 归属，
        // 避免「目标已切换、结果还是上一次」时把结果标到错误的人身上。
        const res: any = await getMinigameState(session.sessionId)
        const st = typeof res?.data?.state === 'string' ? JSON.parse(res.data.state) : res?.data?.state
        const seerTarget: string = st?.nightActions?.seerTarget || selectedTarget
        const isWerewolf = !!st?.nightActions?.seerResult
        const targetName = storePlayers.find((p: any) => p.userId === seerTarget)?.username || seerTarget
        setSeerResult({ target: targetName, isWerewolf })
      }
      setSelectedTarget(null)
    } catch (e: any) {
      setError(e?.message || '操作失败')
    } finally {
      setActing(false)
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

  const hint = useMemo(() => {
    if (gameState?.winner) return gameState.winner === 'werewolves' ? '狼人阵营获胜' : '好人阵营获胜'
    if (phase === 'night') {
      if (myGameRole === 'werewolf') return '狼人请行动'
      if (myGameRole === 'seer') return '预言家请验人'
      return '天黑请闭眼'
    }
    if (phase === 'day') return '公布死讯 · 讨论'
    return '请投票放逐'
  }, [gameState?.winner, phase, myGameRole])

  const centerContent = useMemo(() => {
    if (gameState?.winner) return `游戏结束：${gameState.winner === 'werewolves' ? '狼人阵营获胜' : '好人阵营获胜'}`
    if (phase === 'day') {
      const killed = gameState?.lastKilled
      const name = killed ? storePlayers.find((p: any) => p.userId === killed)?.username || killed : null
      return name ? `昨夜 ${name} 被杀` : '昨夜平安夜'
    }
    if (phase === 'vote') {
      const elim = gameState?.lastEliminated
      if (elim) {
        const name = storePlayers.find((p: any) => p.userId === elim)?.username || elim
        return `${name} 被放逐`
      }
      return '投票放逐中…'
    }
    return '夜晚进行中…'
  }, [gameState?.winner, gameState?.lastKilled, gameState?.lastEliminated, phase, storePlayers])

  const canAct = isAlive && !isSpectator && (
    (phase === 'night' && (myGameRole === 'werewolf' || myGameRole === 'seer')) ||
    phase === 'vote'
  )

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14, padding: 20, width: '100%', maxWidth: 640 }}>
      <JudgeBanner phase={phase} day={day} phaseStartedAt={phaseStartedAt} phaseDuration={phaseDuration} hint={hint} />

      {error && <div style={{ color: 'var(--error)', fontSize: 13 }}>{error}</div>}

      {started && (
        <SeatRing
          players={storePlayers}
          alive={alivePlayers}
          myUserId={userId}
          myRole={myGameRole}
          roles={gameState?.roles}
          selectedTarget={selectedTarget}
          onSelect={setSelectedTarget}
          canAct={canAct}
          centerContent={centerContent}
        />
      )}

      {!isSpectator && started && <RoleCard role={myGameRole} seerResult={seerResult} />}

      {started && (
        <ActionBar
          phase={phase}
          myRole={myGameRole}
          isAlive={isAlive}
          isSpectator={isSpectator}
          selectedTarget={selectedTarget}
          onAction={handleAction}
          loading={acting}
        />
      )}

      <button className="track-btn" onClick={handleLeave} style={{ marginTop: 4 }}>
        <ArrowLeft size={14} /> {session ? '退出房间' : '退出'}
      </button>
    </div>
  )
}
