import { useState, useRef } from 'react'
import { Send, X } from 'lucide-react'

interface CommentInputProps {
  placeholder?: string
  defaultValue?: string
  onSubmit: (value: string) => void
  onCancel?: () => void
  autoFocus?: boolean
}

export default function CommentInput({ placeholder, defaultValue = '', onSubmit, onCancel, autoFocus }: CommentInputProps) {
  const [value, setValue] = useState(defaultValue)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const handleSubmit = () => {
    const trimmed = value.trim()
    if (!trimmed) return
    onSubmit(trimmed)
    setValue('')
  }

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: 8,
      padding: 10, background: 'var(--bg-secondary)', borderRadius: 'var(--radius)',
    }}>
      <textarea
        ref={textareaRef}
        className="message-input"
        style={{ minHeight: 60, resize: 'vertical', fontSize: 13 }}
        placeholder={placeholder || '输入评论...'}
        value={value}
        onChange={e => setValue(e.target.value)}
        autoFocus={autoFocus}
        onKeyDown={e => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            handleSubmit()
          }
        }}
      />
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        {onCancel && (
          <button className="icon-btn" onClick={onCancel} title="取消">
            <X size={14} />
          </button>
        )}
        <button className="track-btn" onClick={handleSubmit} disabled={!value.trim()}>
          <Send size={14} /> 发送
        </button>
      </div>
    </div>
  )
}
