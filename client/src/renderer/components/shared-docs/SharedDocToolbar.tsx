import { Bold, Italic, List, Heading1, Heading2, MessageSquare } from 'lucide-react'

interface SharedDocToolbarProps {
  onFormat: (prefix: string, suffix?: string) => void
  onToggleComments: () => void
  commentsActive: boolean
  /** 只读态（非文档所有者且非管理员）：格式化按钮禁用，评论按钮仍可用（读操作） */
  readOnly?: boolean
}

export default function SharedDocToolbar({ onFormat, onToggleComments, commentsActive, readOnly = false }: SharedDocToolbarProps) {
  const buttons = [
    { icon: Heading1, action: () => onFormat('# ', '\n'), title: '标题 1' },
    { icon: Heading2, action: () => onFormat('## ', '\n'), title: '标题 2' },
    { icon: Bold, action: () => onFormat('**', '**'), title: '加粗' },
    { icon: Italic, action: () => onFormat('*', '*'), title: '斜体' },
    { icon: List, action: () => onFormat('- ', '\n'), title: '列表' },
  ]

  return (
    <div style={{
      display: 'flex', gap: 6, alignItems: 'center',
      padding: '8px 12px', background: 'var(--bg-secondary)',
      border: '1px solid var(--border)', borderRadius: 'var(--radius)', marginBottom: 12,
    }}>
      {buttons.map((b, idx) => (
        <button
          key={idx}
          className="icon-btn"
          title={readOnly ? '仅文档所有者或管理员可编辑' : b.title}
          onClick={b.action}
          disabled={readOnly}
          style={readOnly ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
        >
          <b.icon size={16} />
        </button>
      ))}
      <div style={{ flex: 1 }} />
      <button
        className={`icon-btn ${commentsActive ? 'active' : ''}`}
        title="评论"
        onClick={onToggleComments}
        style={commentsActive ? { color: 'var(--accent)' } : {}}
      >
        <MessageSquare size={16} />
      </button>
    </div>
  )
}
