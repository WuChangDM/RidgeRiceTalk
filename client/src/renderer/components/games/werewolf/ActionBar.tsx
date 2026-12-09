import { Moon, Eye, Vote } from 'lucide-react'
import type { WerewolfPhase } from './JudgeBanner'

interface ActionBarProps {
  phase: WerewolfPhase
  myRole: string
  isAlive: boolean
  isSpectator: boolean
  selectedTarget: string | null
  onAction: (action: 'kill' | 'check' | 'vote') => void
  loading?: boolean
}

// 行动区：根据 角色+阶段 渲染大号行动按钮。
// 夜晚狼人"击杀"、预言家"验人"、投票阶段"投票放逐"；其余显示等待提示。
export default function ActionBar({ phase, myRole, isAlive, isSpectator, selectedTarget, onAction, loading }: ActionBarProps) {
  if (isSpectator) {
    return <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>观战模式中</div>
  }
  if (!isAlive) {
    return <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>你已出局，等待对局结束</div>
  }

  let btn: { label: string; Icon: any; action: 'kill' | 'check' | 'vote'; enabled: boolean } | null = null
  if (phase === 'night' && myRole === 'werewolf') {
    btn = { label: '击杀', Icon: Moon, action: 'kill', enabled: !!selectedTarget }
  } else if (phase === 'night' && myRole === 'seer') {
    btn = { label: '验人', Icon: Eye, action: 'check', enabled: !!selectedTarget }
  } else if (phase === 'vote') {
    btn = { label: '投票放逐', Icon: Vote, action: 'vote', enabled: !!selectedTarget }
  }

  if (!btn) {
    const hint =
      phase === 'night'
        ? '夜晚行动中，等待天亮…'
        : phase === 'day'
          ? '白天讨论中，稍后进入投票…'
          : ''
    return <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{hint}</div>
  }

  return (
    <button
      className="track-btn"
      onClick={() => onAction(btn!.action)}
      disabled={!btn.enabled || loading}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        width: '100%',
        maxWidth: 480,
        padding: '14px 0',
        fontSize: 16,
        fontWeight: 700,
        background: btn.enabled ? 'var(--accent)' : 'var(--bg-tertiary)',
        color: btn.enabled ? '#fff' : 'var(--text-secondary)',
        border: 'none',
        borderRadius: 'var(--radius)',
        cursor: btn.enabled && !loading ? 'pointer' : 'not-allowed',
        opacity: loading ? 0.7 : 1,
      }}
    >
      <btn.Icon size={18} />
      {btn.label}
      {!btn.enabled && <span style={{ fontSize: 12, fontWeight: 400 }}>（请先选择目标）</span>}
    </button>
  )
}
