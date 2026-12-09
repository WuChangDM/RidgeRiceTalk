import { useEffect, useState } from 'react'
import { Moon, Sun, Vote } from 'lucide-react'

export type WerewolfPhase = 'night' | 'day' | 'vote'

interface JudgeBannerProps {
  phase: WerewolfPhase
  day: number
  phaseStartedAt?: number
  phaseDuration?: number // 秒
  // 阶段提示语（由父组件按角色/状态生成，如"狼人请行动"）
  hint: string
}

// 系统法官播报栏：阶段图标 + 第 N 天 + 法官口播 + 倒计时进度条。
// 倒计时由服务端 phaseStartedAt + phaseDuration 驱动，前端本地渲染。
export default function JudgeBanner({ phase, day, phaseStartedAt, phaseDuration, hint }: JudgeBannerProps) {
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null)

  useEffect(() => {
    if (!phaseStartedAt || !phaseDuration) {
      setSecondsLeft(null)
      return
    }
    const update = () => {
      const elapsed = Math.floor(Date.now() / 1000) - phaseStartedAt
      setSecondsLeft(Math.max(0, phaseDuration - elapsed))
    }
    update()
    const t = setInterval(update, 1000)
    return () => clearInterval(t)
  }, [phaseStartedAt, phaseDuration, phase])

  const { Icon, label } =
    phase === 'night'
      ? { Icon: Moon, label: `第 ${day} 夜` }
      : phase === 'day'
        ? { Icon: Sun, label: `第 ${day} 天 · 白天` }
        : { Icon: Vote, label: `第 ${day} 天 · 投票` }

  const low = secondsLeft != null && secondsLeft <= 10

  return (
    <div
      style={{
        width: '100%',
        background: 'var(--bg-secondary)',
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius)',
        padding: '12px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15, fontWeight: 600 }}>
          <Icon size={18} color="var(--accent)" />
          <span>{label}</span>
          <span style={{ fontSize: 13, fontWeight: 400, color: 'var(--text-secondary)' }}>{hint}</span>
        </div>
        {secondsLeft != null && (
          <div style={{ fontSize: 14, fontWeight: 700, color: low ? 'var(--error)' : 'var(--text-primary)', minWidth: 36, textAlign: 'right' }}>
            {secondsLeft}s
          </div>
        )}
      </div>
      {secondsLeft != null && phaseDuration != null && (
        <div style={{ width: '100%', height: 5, background: 'var(--bg-tertiary)', borderRadius: 3, overflow: 'hidden' }}>
          <div
            style={{
              width: `${(secondsLeft / phaseDuration) * 100}%`,
              height: '100%',
              background: low ? 'var(--error)' : 'var(--accent)',
              transition: 'width 1s linear',
            }}
          />
        </div>
      )}
    </div>
  )
}
