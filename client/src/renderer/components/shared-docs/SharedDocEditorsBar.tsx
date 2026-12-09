import { Users } from 'lucide-react'
import type { SharedDocEditorInfo } from './sharedDocTypes'

interface SharedDocEditorsBarProps {
  editors: SharedDocEditorInfo[]
  currentUserId?: string
  /** 当前用户对本文档无写权限（非所有者且非管理员）：不显示「正在编辑」类文案 */
  readOnly?: boolean
}

export default function SharedDocEditorsBar({ editors, currentUserId, readOnly = false }: SharedDocEditorsBarProps) {
  if (editors.length === 0) return null

  const others = editors.filter(e => e.userId !== currentUserId)
  const names = others.map(e => e.username || e.userId.slice(0, 6)).join(', ')

  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 6,
      fontSize: 12, color: 'var(--text-secondary)',
    }}>
      <Users size={12} />
      <span>
        {others.length > 0
          ? `${names} 正在编辑`
          : readOnly
            ? '只读查看中'
            : '仅你一人正在编辑'}
      </span>
    </div>
  )
}
