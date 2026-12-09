import { useEffect, useRef, useState } from 'react'
import { MessageSquare, ChevronDown, ChevronUp } from 'lucide-react'
import { RC_CHAT_TEXT_MAX_LENGTH } from '@lib/remoteAssistClipboard'

// A7-S2（DES-20261001-01 §8.2）：远程协助会话内聊天条。
// 挂在 RemoteAssistPanel 控制中/被控视图右侧；可折叠，默认展开；
// 折叠时收起为角标按钮，收到新消息显示红点计数。消息即焚：随会话结束由父层清空。

export interface RCChatMessage {
  /** 本地唯一 id（父层生成，作 React key） */
  id: string
  /** 发送者 userId（服务端 from 字段） */
  from: string
  /** 展示名（fromName → presence 成员 → 「对方」回退，父层解析） */
  fromName: string
  text: string
  /** 服务端 at（epoch ms；缺省用本地接收时间） */
  at: number
  /** 是否本人发送（父层按 from === selfId 归一） */
  mine: boolean
}

function formatChatTime(at: number): string {
  const t = new Date(at)
  if (Number.isNaN(t.getTime())) return ''
  const hh = String(t.getHours()).padStart(2, '0')
  const mm = String(t.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export default function RCChatStrip({
  messages,
  onSend,
  disabled = false,
  peerLabel,
}: {
  messages: RCChatMessage[]
  onSend: (text: string) => void
  /** 会话未建立时禁用输入 */
  disabled?: boolean
  /** 对端展示名（头部副标题） */
  peerLabel?: string
}) {
  const [collapsed, setCollapsed] = useState(false)
  const [draft, setDraft] = useState('')
  const [unread, setUnread] = useState(0)
  const prevCountRef = useRef(0)
  const listRef = useRef<HTMLDivElement | null>(null)

  // 折叠时统计「非本人」新消息数作红点；展开即清零。
  useEffect(() => {
    if (messages.length > prevCountRef.current) {
      const added = messages.slice(prevCountRef.current)
      const incoming = added.filter((m) => !m.mine).length
      if (collapsed) {
        if (incoming > 0) setUnread((u) => u + incoming)
      } else {
        setUnread(0)
      }
    }
    prevCountRef.current = messages.length
  }, [messages, collapsed])

  // 展开（或新消息到达且处于展开态）时滚到底部
  useEffect(() => {
    if (collapsed) return
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages, collapsed])

  const handleSend = () => {
    const text = draft.trim()
    if (!text || disabled) return
    onSend(text)
    setDraft('')
    setUnread(0)
  }

  if (collapsed) {
    return (
      <button
        type="button"
        data-testid="rc-chat-toggle"
        onClick={() => { setCollapsed(false); setUnread(0) }}
        aria-label="展开会话聊天"
        style={{
          position: 'relative', display: 'flex', alignItems: 'center', gap: 4,
          padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border-color)',
          background: 'var(--bg-secondary)', color: 'var(--text-secondary)', cursor: 'pointer',
        }}
      >
        <MessageSquare size={14} aria-hidden="true" />
        <span style={{ fontSize: 12 }}>聊天</span>
        {unread > 0 && (
          <span
            data-testid="rc-chat-unread"
            style={{
              position: 'absolute', top: -6, right: -6, minWidth: 16, height: 16,
              borderRadius: 8, background: '#e74c3c', color: '#fff', fontSize: 10,
              display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 4px',
            }}
          >
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>
    )
  }

  return (
    <div
      data-testid="rc-chat-strip"
      style={{
        display: 'flex', flexDirection: 'column', minWidth: 220, width: 260,
        maxHeight: 360, border: '1px solid var(--border-color)', borderRadius: 8,
        background: 'var(--bg-secondary)', overflow: 'hidden', flexShrink: 0,
      }}
      aria-label="远程协助会话聊天"
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px', borderBottom: '1px solid var(--border-color)' }}>
        <MessageSquare size={13} aria-hidden="true" />
        <span style={{ fontSize: 12, fontWeight: 600 }}>会话聊天</span>
        {peerLabel && <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>与 {peerLabel}</span>}
        <button
          type="button"
          data-testid="rc-chat-collapse"
          onClick={() => setCollapsed(true)}
          aria-label="折叠聊天"
          style={{ marginLeft: 'auto', background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', display: 'flex', padding: 2 }}
        >
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      </div>
      <div ref={listRef} data-testid="rc-chat-list" style={{ flex: 1, overflowY: 'auto', padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6, minHeight: 80 }}>
        {messages.length === 0 && (
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>暂无消息，发送第一条吧</span>
        )}
        {messages.map((m) => (
          <div
            key={m.id}
            data-testid="rc-chat-msg"
            style={{
              alignSelf: m.mine ? 'flex-end' : 'flex-start',
              maxWidth: '85%',
              display: 'flex', flexDirection: 'column', gap: 1,
              alignItems: m.mine ? 'flex-end' : 'flex-start',
            }}
          >
            <span style={{ fontSize: 10, color: 'var(--text-secondary)' }}>
              {m.fromName} · {formatChatTime(m.at)}
            </span>
            <span
              style={{
                fontSize: 12, lineHeight: 1.5, padding: '5px 8px', borderRadius: 8,
                whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                background: m.mine ? 'var(--accent)' : 'var(--bg-tertiary)',
                color: m.mine ? '#fff' : 'var(--text-primary)',
              }}
            >
              {m.text}
            </span>
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 8px', borderTop: '1px solid var(--border-color)' }}>
        <input
          data-testid="rc-chat-input"
          value={draft}
          maxLength={RC_CHAT_TEXT_MAX_LENGTH}
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              handleSend()
            }
          }}
          placeholder={disabled ? '会话未建立' : '输入消息，Enter 发送'}
          aria-label="聊天输入"
          style={{
            flex: 1, minWidth: 0, fontSize: 12, padding: '5px 8px', borderRadius: 6,
            border: '1px solid var(--border-color)', background: 'var(--bg-tertiary)',
            color: 'var(--text-primary)', outline: 'none',
          }}
        />
        <span style={{ fontSize: 10, color: 'var(--text-secondary)', flexShrink: 0 }}>{draft.length}/{RC_CHAT_TEXT_MAX_LENGTH}</span>
        <button
          type="button"
          data-testid="rc-chat-send"
          onClick={handleSend}
          disabled={disabled || !draft.trim()}
          aria-label="发送聊天"
          style={{
            background: 'none', border: 'none', cursor: disabled || !draft.trim() ? 'not-allowed' : 'pointer',
            color: draft.trim() && !disabled ? 'var(--accent)' : 'var(--text-secondary)', display: 'flex', padding: 2,
          }}
        >
          <ChevronUp size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
