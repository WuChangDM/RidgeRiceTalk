import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MessageSquare, Send, X } from 'lucide-react'
import { createDmChannel, getDmChannels, getDmMessages, sendDmMessage } from '@shared/api-core'
import type { DmChannelItem, DmMessageItem } from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useMessageStore } from '@stores/message/messageStore'
import { useUIStore } from '@stores/ui/uiStore'
import { dmMessageTimeLabel, dmPeerLabel, mergeDmMessages, parseDmPeerId } from '@lib/dm'

/**
 * 私信（DM）最小入口：左侧会话列表 + 右侧消息流 + 底部输入框。
 *
 * 服务端契约（`ridgericetalk/server/internal/dm/handler.go`，@275ba1f）：
 * - 会话列表 / 建会话 / 消息分页 / 发消息 四个接口，见 `@shared/api-core` 的
 *   `getDmChannels` / `createDmChannel` / `getDmMessages` / `sendDmMessage`。
 * - 发消息后服务端向该会话广播 `{type:'message', payload}`，App.tsx 已把它写进
 *   `useMessageStore.messages[channelId]`，所以这里直接订阅该 map 做实时追加，
 *   不额外开 WS 通道。
 * - 非会话参与者访问 → 403，错误 message 直接展示（不猜文案）。
 */
export default function DmPanel({
  open,
  onClose,
  initialPeerId,
  initialPeerName,
}: {
  open: boolean
  onClose: () => void
  initialPeerId?: string | null
  initialPeerName?: string | null
}) {
  const selfId = useAuthStore((s) => s.user?.id) || ''
  const members = usePresenceStore((s) => s.members)
  const addToast = useUIStore((s) => s.addToast)

  const [channels, setChannels] = useState<DmChannelItem[]>([])
  const [channelsLoading, setChannelsLoading] = useState(false)
  const [channelsError, setChannelsError] = useState('')
  const [activeId, setActiveId] = useState<string | null>(null)
  const [fetchedMessages, setFetchedMessages] = useState<DmMessageItem[]>([])
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [messagesError, setMessagesError] = useState('')
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const openingPeerRef = useRef<string | null>(null)

  const channelPeerId = useCallback(
    (ch: DmChannelItem) => parseDmPeerId(ch.name, selfId),
    [selfId],
  )

  const loadChannels = useCallback(async () => {
    setChannelsLoading(true)
    setChannelsError('')
    try {
      const res = await getDmChannels()
      setChannels(res.data || [])
    } catch (err: any) {
      setChannelsError(err?.message || '私信会话加载失败')
      setChannels([])
    } finally {
      setChannelsLoading(false)
    }
  }, [])

  // 打开面板即拉会话列表（每次打开都刷新，保证新建的会话不丢）
  useEffect(() => {
    if (!open) return
    void loadChannels()
  }, [open, loadChannels])

  // 从成员列表点「私信」进来：按 recipientId 建/取会话后直接切到该会话。
  // 只对「本次传入的 peer」生效，用户手动切换会话后不回弹。
  useEffect(() => {
    if (!open || !initialPeerId) return
    if (openingPeerRef.current === initialPeerId) return
    openingPeerRef.current = initialPeerId
    let cancelled = false
    void (async () => {
      try {
        const res = await createDmChannel(initialPeerId)
        const ch = res.data
        if (cancelled || !ch?.id) return
        setChannels((prev) => (prev.some((c) => c.id === ch.id) ? prev : [ch, ...prev]))
        setActiveId(ch.id)
      } catch (err: any) {
        if (cancelled) return
        addToast({
          type: 'error',
          title: '打开私信失败',
          content: err?.message || '请稍后重试',
          duration: 4000,
        })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, initialPeerId, addToast])

  // 切换会话：拉最近 50 条（服务端上限 100，默认 50）
  useEffect(() => {
    if (!open || !activeId) {
      setFetchedMessages([])
      setMessagesError('')
      return
    }
    let cancelled = false
    setMessagesLoading(true)
    setMessagesError('')
    void (async () => {
      try {
        const res = await getDmMessages(activeId, { limit: 50 })
        if (cancelled) return
        setFetchedMessages(res.data.items || [])
      } catch (err: any) {
        if (cancelled) return
        setMessagesError(err?.message || '消息加载失败')
        setFetchedMessages([])
      } finally {
        if (!cancelled) setMessagesLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, activeId])

  // WS 实时消息：App.tsx 的 message 分支已写入 messageStore.messages[channelId]
  const liveMessages = useMessageStore((s) => (activeId ? s.messages[activeId] : undefined))
  const messages = useMemo(
    () => mergeDmMessages<DmMessageItem>(fetchedMessages, liveMessages as unknown as DmMessageItem[]),
    [fetchedMessages, liveMessages],
  )

  const activeChannel = channels.find((c) => c.id === activeId) || null
  const activePeerId = activeChannel ? channelPeerId(activeChannel) : null
  const activePeerLabel = activePeerId
    ? dmPeerLabel(activePeerId, members)
    : (initialPeerName || '私信会话')

  const handleOpenChannel = (ch: DmChannelItem) => {
    setActiveId(ch.id)
    setDraft('')
  }

  const handleSend = async () => {
    const content = draft.trim()
    if (!content || !activeId || sending) return
    setSending(true)
    try {
      const res = await sendDmMessage(activeId, content)
      const msg = res.data
      if (msg?.id) {
        // 服务端返回完整消息 → 立即追加（去重靠 id，WS 回显不会重复）
        setFetchedMessages((prev) => mergeDmMessages(prev, [msg]))
      }
      setDraft('')
    } catch (err: any) {
      addToast({
        type: 'error',
        title: '发送失败',
        content: err?.message || '请稍后重试',
        duration: 4000,
      })
    } finally {
      setSending(false)
    }
  }

  // Esc 关闭（面板是浮层，避免用户只能点 × ）
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  return (
    <div className="dm-panel-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="dm-panel" role="dialog" aria-label="私信" data-testid="dm-panel">
        <div className="dm-panel-header">
          <span className="dm-panel-title"><MessageSquare size={14} /> 私信</span>
          <button className="dm-close-btn" aria-label="关闭私信" title="关闭" data-testid="dm-close" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div className="dm-panel-body">
          {/* 左：会话列表 */}
          <div className="dm-channel-list" data-testid="dm-channel-list">
            {channelsLoading && <div className="dm-hint" data-testid="dm-loading-channels">加载中…</div>}
            {!channelsLoading && channelsError && (
              <div className="dm-hint dm-hint-error" data-testid="dm-channels-error">{channelsError}</div>
            )}
            {!channelsLoading && !channelsError && channels.length === 0 && (
              <div className="dm-hint" data-testid="dm-empty-channels">
                还没有私信会话，在右侧成员列表点「私信」发起一个
              </div>
            )}
            {channels.map((ch) => {
              const peerId = channelPeerId(ch)
              const label = dmPeerLabel(peerId, members)
              return (
                <button
                  key={ch.id}
                  type="button"
                  className={`dm-channel-item${ch.id === activeId ? ' active' : ''}`}
                  data-testid={`dm-channel-${ch.id}`}
                  onClick={() => handleOpenChannel(ch)}
                  title={label}
                >
                  <span className="dm-channel-avatar">{label.slice(0, 1)}</span>
                  <span className="dm-channel-name">{label}</span>
                </button>
              )
            })}
          </div>

          {/* 右：消息流 + 输入框 */}
          <div className="dm-conversation">
            <div className="dm-conversation-header">{activePeerLabel}</div>
            <div className="dm-message-list" data-testid="dm-message-list">
              {messagesLoading && <div className="dm-hint" data-testid="dm-loading-messages">加载中…</div>}
              {!messagesLoading && messagesError && (
                <div className="dm-hint dm-hint-error" data-testid="dm-messages-error">{messagesError}</div>
              )}
              {!messagesLoading && !messagesError && !activeId && (
                <div className="dm-hint" data-testid="dm-empty-conversation">选择一个会话开始聊天</div>
              )}
              {!messagesLoading && !messagesError && activeId && messages.length === 0 && (
                <div className="dm-hint" data-testid="dm-empty-messages">还没有消息，发一条打个招呼吧</div>
              )}
              {messages.map((m) => {
                const mine = !!m.userId && m.userId === selfId
                return (
                  <div
                    key={m.id}
                    className={`dm-message${mine ? ' self' : ''}`}
                    data-testid={`dm-message-${m.id}`}
                  >
                    <div className="dm-message-meta">
                      <span className="dm-message-author">{mine ? '我' : (m.username || '未知用户')}</span>
                      <span className="dm-message-time">{dmMessageTimeLabel(m.createdAt)}</span>
                    </div>
                    <div className="dm-message-content">{m.content}</div>
                  </div>
                )
              })}
            </div>
            <div className="dm-input-row">
              <textarea
                className="dm-input"
                data-testid="dm-input"
                placeholder={activeId ? '输入消息，Enter 发送，Shift+Enter 换行' : '先选择一个会话'}
                value={draft}
                disabled={!activeId || sending}
                rows={2}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void handleSend()
                  }
                }}
              />
              <button
                type="button"
                className="dm-send-btn"
                data-testid="dm-send"
                disabled={!activeId || sending || !draft.trim()}
                onClick={() => void handleSend()}
                aria-label="发送私信"
                title="发送"
              >
                <Send size={14} /> {sending ? '发送中' : '发送'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
