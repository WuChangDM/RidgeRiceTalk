import { Eye, Moon, Users } from 'lucide-react'

interface RoleCardProps {
  role: string // villager | werewolf | seer
  seerResult?: { target: string; isWerewolf: boolean } | null
}

// 身份卡：展示"你的身份" + 阵营色 + 预言家验人结果。
export default function RoleCard({ role, seerResult }: RoleCardProps) {
  const meta =
    role === 'werewolf'
      ? { label: '狼人', Icon: Moon, color: 'var(--error)', bg: 'rgba(231,76,60,0.12)', desc: '夜晚与队友共同击杀一名玩家' }
      : role === 'seer'
        ? { label: '预言家', Icon: Eye, color: 'var(--accent)', bg: 'var(--accent-soft)', desc: '夜晚可查验一名玩家的阵营' }
        : { label: '村民', Icon: Users, color: 'var(--text-secondary)', bg: 'var(--bg-tertiary)', desc: '白天发言与投票，找出狼人' }

  return (
    <div
      style={{
        width: '100%',
        maxWidth: 480,
        background: meta.bg,
        border: `1px solid ${meta.color}40`,
        borderRadius: 'var(--radius)',
        padding: '10px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <meta.Icon size={16} color={meta.color} />
        <span style={{ fontSize: 14, fontWeight: 600, color: meta.color }}>你的身份：{meta.label}</span>
      </div>
      <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{meta.desc}</div>
      {seerResult && (
        <div
          style={{
            fontSize: 13,
            marginTop: 4,
            padding: '4px 10px',
            borderRadius: 6,
            background: seerResult.isWerewolf ? 'rgba(231,76,60,0.15)' : 'rgba(46,204,113,0.15)',
            color: seerResult.isWerewolf ? 'var(--error)' : 'var(--success)',
            fontWeight: 600,
          }}
        >
          查验结果：{seerResult.target} 是{seerResult.isWerewolf ? '狼人' : '好人'}
        </div>
      )}
    </div>
  )
}
