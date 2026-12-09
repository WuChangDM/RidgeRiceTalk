import { Crown, Skull } from 'lucide-react'

export interface SeatPlayer {
  userId: string
  username: string
}

interface SeatRingProps {
  players: SeatPlayer[]
  alive: string[]
  myUserId: string
  myRole: string // villager | werewolf | seer
  roles?: Record<string, string> // 仅本人可见自己角色；狼人可见其他狼人
  selectedTarget: string | null
  onSelect: (userId: string) => void
  // 是否可选中目标（当前阶段需要选目标行动）
  canAct: boolean
  centerContent?: React.ReactNode
}

// 座位环：玩家围坐桌面，头像/昵称/死亡骷髅/选中高亮/狼人队友可见。
// 中央为"桌面"区（死讯/阶段说明）。
export default function SeatRing({
  players,
  alive,
  myUserId,
  myRole,
  roles,
  selectedTarget,
  onSelect,
  canAct,
  centerContent,
}: SeatRingProps) {
  const isAlive = (uid: string) => alive.includes(uid)
  // 狼人视角可见其他狼人队友
  const isWolfTeammate = (uid: string) =>
    myRole === 'werewolf' && uid !== myUserId && roles?.[uid] === 'werewolf'

  const targetable = (uid: string) => canAct && isAlive(uid) && uid !== myUserId

  return (
    <div style={{ width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16 }}>
      {/* 座位环：上排 / 中排（中央桌面）/ 下排 */}
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 12, maxWidth: 560 }}>
        {players.map((p) => {
          const aliveP = isAlive(p.userId)
          const isMe = p.userId === myUserId
          const selected = selectedTarget === p.userId
          const clickable = targetable(p.userId)
          return (
            <button
              key={p.userId}
              onClick={() => clickable && onSelect(p.userId)}
              disabled={!clickable}
              style={{
                position: 'relative',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 4,
                padding: '10px 12px',
                minWidth: 76,
                borderRadius: 'var(--radius)',
                border: `2px solid ${selected ? 'var(--accent)' : isMe ? 'var(--accent-soft)' : 'var(--border)'}`,
                background: selected
                  ? 'var(--accent-soft)'
                  : isMe
                    ? 'var(--bg-tertiary)'
                    : 'var(--bg-secondary)',
                opacity: aliveP ? 1 : 0.45,
                cursor: clickable ? 'pointer' : 'default',
                transition: 'border-color 0.15s, background 0.15s',
              }}
            >
              <div
                style={{
                  position: 'relative',
                  width: 40,
                  height: 40,
                  borderRadius: '50%',
                  background: aliveP ? 'var(--accent)' : '#7f8c8d',
                  color: '#fff',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 16,
                  fontWeight: 700,
                }}
              >
                {(p.username || '?').slice(0, 1).toUpperCase()}
                {!aliveP && (
                  <span style={{ position: 'absolute', bottom: -4, right: -4 }}>
                    <Skull size={14} color="var(--error)" />
                  </span>
                )}
                {isWolfTeammate(p.userId) && (
                  <span style={{ position: 'absolute', top: -4, right: -4 }} title="狼人队友">
                    <Crown size={13} color="var(--error)" />
                  </span>
                )}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-primary)', maxWidth: 76, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {p.username}
                {isMe && <span style={{ color: 'var(--text-secondary)' }}>（你）</span>}
              </div>
            </button>
          )
        })}
      </div>

      {/* 中央桌面区 */}
      {centerContent && (
        <div
          style={{
            width: '100%',
            maxWidth: 480,
            background: 'var(--bg-tertiary)',
            border: '1px dashed var(--border)',
            borderRadius: 'var(--radius)',
            padding: 16,
            textAlign: 'center',
            color: 'var(--text-secondary)',
            fontSize: 14,
          }}
        >
          {centerContent}
        </div>
      )}
    </div>
  )
}
