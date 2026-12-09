import { useState, useRef, useEffect, useCallback, useMemo, memo } from 'react'
import { Send, Pin, ChevronDown, Image, Film, File, Download, X, Play, Reply, MessageSquare, AlertCircle, CornerUpRight } from 'lucide-react'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMessageStore } from '@stores/message/messageStore'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useTypingStore } from '@stores/typing/typingStore'
import { useUIStore } from '@stores/ui/uiStore'
import type { Message, MessageAttachment } from '@stores/types'
import { sendMessageWithFiles, downloadChannelFile, getUnreadInfo, markChannelRead } from '@shared/api-core'
import { noteThreadUnreadCapabilityFromUnread } from '@lib/threadUnreadCapability'
import { MediaLightbox, type MediaLightboxSlide } from '@components/MediaLightbox'
import { EmojiPickerButton } from '@components/EmojiPickerButton'
import { MessageBody } from '@lib/markdown'
import { getGroupMeta, type GroupMeta } from '@lib/messageGrouping'
import { shouldSendTyping, filterSelfTyping, formatTypingLabel } from '@lib/typing'
// B7 二期候选提前（M1 顺手批）：GIF 视口外暂停（IntersectionObserver 门控 img 挂载）
import { ViewportGifImage, isAnimatedImageName } from '@lib/viewportMedia'

// 消息线程/回复的目标：既是「正在回复的对象」，也是线程侧栏的父消息。
// 用最小字段集而不是完整 Message，是因为被回复的父消息可能不在已加载窗口内
// （列表只取最近一页），此时只有服务端 replyTo 给的这几个字段可用。
type ReplyRef = { id: string; username: string; content: string; createdAt: string }

function toReplyRef(m: Message): ReplyRef {
  return { id: m.id, username: m.username, content: m.content, createdAt: m.createdAt }
}

/**
 * A9 二期（DES-20261029-01 §八.2）：线程元信息胶囊文案。
 * 回复数 + 新未读数都有 → 「N 条回复 · M 新」；只有其一 → 「N 条回复」/「M 条新回复」（0 不显示）。
 */
function threadPillLabel(replyCount: number, newReplyCount: number): string {
  const parts: string[] = []
  if (replyCount > 0) parts.push(`${replyCount} 条回复`)
  if (newReplyCount > 0) parts.push(replyCount > 0 ? `${newReplyCount} 新` : `${newReplyCount} 条新回复`)
  return parts.join(' · ')
}

// T5/M9-①：sendMessageWithFiles（@shared/api-core）已支持 parentId 尾参
//（服务端 CreateMessage 的 multipart 分支读 c.PostForm("parentId")），
// 线程回复带附件直接走 api-core，不再在调用点自行组装 FormData。

function formatTime(d: string) {
  const date = new Date(d)
  return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`
}

function extractUrls(text: string): string[] {
  const urlRegex = /(https?:\/\/[^\s<>"{}|\\^`\[\]]+)/gi
  return text.match(urlRegex) || []
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

// 待发送附件：携带上传状态，用于在卡片上显示进度/错误，并支持取消与重试。
// - queued：已选择未发送
// - uploading：点发送后正在上传，progress 实时更新
// - error：上传失败或被取消，error 给出原因，可整体重试
type PendingFile = {
  id: string
  file: File
  progress: number
  status: 'queued' | 'uploading' | 'error'
  error?: string
}

// 上传任务状态：idle 无任务；uploading 进行中（持有 AbortController 可取消）；error 已失败可重试
type UploadState = { status: 'idle' } | { status: 'uploading'; controller: AbortController } | { status: 'error' }

// 视频附件:前端提取第一帧作为 poster(对标 TeamSpeak 客户端方案,服务器零负担)
// - preload="metadata" 只加载元数据,不下载完整视频
// - canvas 截取第一帧缓存到 localStorage,下次打开直接用缓存
// - 点击播放按钮才创建 <video> 并加载视频内容
function VideoAttachment({ att, onOpen }: { att: MessageAttachment; onOpen?: (att: MessageAttachment) => void }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [poster, setPoster] = useState<string | null>(() => {
    try { return localStorage.getItem(`video-poster-${att.id}`) } catch { return null }
  })
  const [error, setError] = useState(false)

  // 进入视口后提取视频第一帧
  useEffect(() => {
    if (poster) return
    let cancelled = false
    const video = document.createElement('video')
    video.preload = 'metadata'
    video.muted = true
    video.src = att.fileUrl

    const onLoaded = () => {
      if (cancelled) return
      try {
        const canvas = document.createElement('canvas')
        const w = video.videoWidth || 400
        const h = video.videoHeight || 300
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.drawImage(video, 0, 0, w, h)
          const dataUrl = canvas.toDataURL('image/jpeg', 0.7)
          setPoster(dataUrl)
          try {
            localStorage.setItem(`video-poster-${att.id}`, dataUrl)
          } catch {
            try {
              const keys: string[] = []
              for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i)
                if (k && k.startsWith('video-poster-')) keys.push(k)
              }
              keys.slice(0, Math.ceil(keys.length / 2)).forEach(k => localStorage.removeItem(k))
              localStorage.setItem(`video-poster-${att.id}`, dataUrl)
            } catch { /* 缓存失败不影响功能 */ }
          }
        }
      } catch {
        // canvas 提取失败,忽略
      }
    }

    const onError = () => {
      if (cancelled) return
      setError(true)
    }

    video.addEventListener('loadeddata', onLoaded)
    video.addEventListener('error', onError)

    return () => {
      cancelled = true
      video.removeEventListener('loadeddata', onLoaded)
      video.removeEventListener('error', onError)
      video.src = ''
    }
  }, [att.id, att.fileUrl, poster])

  if (error) {
    return (
      <div className="message-attachment file" style={{
        marginTop: 6, display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px',
        background: 'var(--bg-secondary)', borderRadius: 6, border: '1px solid var(--border)'
      }}>
        <File size={24} color="var(--text-secondary)" />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {att.fileName}
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{formatFileSize(att.fileSize)}</div>
        </div>
        <button
          className="icon-btn"
          title="下载文件"
          onClick={() => downloadChannelFile(att.id, att.fileName)}
          style={{ flexShrink: 0 }}
        >
          <Download size={16} />
        </button>
      </div>
    )
  }

  return (
    <div
      className="message-attachment video"
      ref={containerRef}
      style={{ marginTop: 6, maxWidth: 400, position: 'relative', cursor: 'pointer' }}
      onClick={() => onOpen?.(att)}
      role="button"
      aria-label="播放视频"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen?.(att)
        }
      }}
    >
      <div
        style={{
          width: '100%', maxHeight: 300, borderRadius: 6, background: 'var(--bg-tertiary)',
          position: 'relative', display: 'flex', alignItems: 'center',
          justifyContent: 'center', minHeight: 150, overflow: 'hidden',
        }}
      >
        {poster ? (
          <img src={poster} alt={att.fileName} style={{ width: '100%', maxHeight: 300, objectFit: 'contain' }} />
        ) : (
          <Film size={48} color="var(--text-secondary)" />
        )}
        <div style={{
          position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'rgba(0,0,0,0.3)',
        }}>
          <div style={{
            width: 56, height: 56, borderRadius: '50%', background: 'rgba(255,255,255,0.9)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <Play size={28} color="#000" fill="#000" style={{ marginLeft: 3 }} />
          </div>
        </div>
        <div style={{
          position: 'absolute', bottom: 0, left: 0, right: 0, padding: '4px 8px',
          background: 'rgba(0,0,0,0.5)', color: '#fff', fontSize: 11,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          {att.fileName}
        </div>
      </div>
    </div>
  )
}

function AttachmentRenderer({ att, onMediaOpen }: { att: MessageAttachment; onMediaOpen?: (att: MessageAttachment) => void }) {
  const thumbUrl = att.thumbUrl ? `${att.thumbUrl}` : att.fileUrl

  if (att.type === 'image') {
    // B7 二期候选提前（M1 顺手批）：GIF 附件视口外暂停解码（长频道滚动省 CPU）；
    // 其余静态图维持原样。blob/直链 src 通道不变，仅「是否挂载 img」做视口门控。
    const animated = isAnimatedImageName(att.fileName)
    return (
      <div
        className="message-attachment image"
        style={{ marginTop: 6, cursor: 'pointer' }}
        onClick={() => onMediaOpen?.(att)}
        role="button"
        aria-label="查看图片"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onMediaOpen?.(att)
          }
        }}
      >
        {animated ? (
          <ViewportGifImage
            src={thumbUrl}
            alt={att.fileName}
            style={{ maxWidth: '100%', maxHeight: 300, borderRadius: 6, objectFit: 'cover' }}
          />
        ) : (
          <img
            src={thumbUrl}
            alt={att.fileName}
            style={{ maxWidth: '100%', maxHeight: 300, borderRadius: 6, objectFit: 'cover' }}
            onContextMenu={(e) => e.preventDefault()}
          />
        )}
      </div>
    )
  }

  if (att.type === 'video') {
    return <VideoAttachment att={att} onOpen={onMediaOpen} />
  }

  return (
    <div className="message-attachment file" style={{
      marginTop: 6, display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px',
      background: 'var(--bg-secondary)', borderRadius: 6, border: '1px solid var(--border)'
    }}>
      <File size={24} color="var(--text-secondary)" />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {att.fileName}
        </div>
        <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{formatFileSize(att.fileSize)}</div>
      </div>
      <button
        className="icon-btn"
        title="下载文件"
        onClick={() => downloadChannelFile(att.id, att.fileName)}
        style={{ flexShrink: 0 }}
      >
        <Download size={16} />
      </button>
    </div>
  )
}

function PinnedBanner({ channelId, pinnedIds, messages }: { channelId: string; pinnedIds: string[]; messages: Message[] }) {
  const [collapsed, setCollapsed] = useState(false)
  const pinned = messages.filter(m => pinnedIds.includes(m.id))
  if (pinned.length === 0) return null
  return (
    <div style={{ background: 'var(--bg-tertiary)', borderBottom: '1px solid var(--border)', padding: '6px 12px', fontSize: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer' }} onClick={() => setCollapsed(c => !c)}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--accent)', fontWeight: 500 }}>
          <Pin size={12} /> {pinned.length} 条置顶消息
        </span>
        <ChevronDown size={12} style={{ transform: collapsed ? 'rotate(-90deg)' : 'none', transition: '0.2s', color: 'var(--text-secondary)' }} />
      </div>
      {!collapsed && pinned.map(m => (
        <div key={m.id} style={{ marginTop: 4, color: 'var(--text-secondary)', paddingLeft: 18, borderLeft: '2px solid var(--accent)' }}>
          <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{m.username}: </span>{m.content.slice(0, 80)}{m.content.length > 80 ? '...' : ''}
        </div>
      ))}
    </div>
  )
}

/**
 * 消息气泡（memo 化，B2/M13 + B3/U16）：
 * - 正文统一走 MessageBody（markdown 快检分流 + 提及桥接渲染）；
 * - grouped（U16 同人分组）：隐藏头像/作者名行头，时间改 hover 行右浮显示，
 *   头像位渲染 32px 占位保持缩进对齐（Discord 同款）；
 * - dateDivider（U15 日期分隔）：条目上方渲染日期分隔条；
 * - failed 条目永不 grouped（分组纯函数保证），红叹号动作始终有完整行头。
 */
const MessageBubble = memo(function MessageBubble({
  message, isSelf, replyCount, newReplyCount, highlighted, highlightLong, onMediaOpen, mentionResolver,
  onReply, onJumpTo, onOpenThread, registerRef, unreadDivider, grouped, dateDivider,
  onRetry, onRemove,
}: {
  message: Message
  isSelf: boolean
  replyCount: number
  // A9：该消息线程的未读新回复数（>0 时渲染「N 条新消息」高亮胶囊）
  newReplyCount: number
  highlighted: boolean
  // B4/U18：搜索跳转定位的高亮加长档（2s），与内部跳转的 1.6s 区分
  highlightLong?: boolean
  onMediaOpen?: (att: MessageAttachment) => void
  mentionResolver?: (userId: string) => string | undefined
  onReply?: (m: Message) => void
  onJumpTo?: (messageId: string) => void
  onOpenThread?: (target: ReplyRef) => void
  registerRef?: (id: string, el: HTMLDivElement | null) => void
  // F29: 该消息是本次进入频道后的首条未读 → 在其上方渲染「以下是新消息」分隔条
  unreadDivider?: boolean
  // U16：与前条同人同组 → 隐藏头像/作者名，时间 hover 显示（分组规则见 messageGrouping.ts）
  grouped?: boolean
  // U15：该条上方需插入的日期分隔条标签（null = 不插）
  dateDivider?: string | null
  // A1 发送 pending 状态机：failed 条目的「重试 / 删除」动作回调
  onRetry?: (m: Message) => void
  onRemove?: (m: Message) => void
}) {
  const urls = extractUrls(message.content)
  const replyTo = message.replyTo

  return (
    <>
      {dateDivider && (
        <div className="date-divider" role="separator" aria-label={`日期分隔：${dateDivider}`}>
          <span>{dateDivider}</span>
        </div>
      )}
      {unreadDivider && (
        <div className="unread-divider" role="separator" aria-label="以下是新消息">
          <span>以下是新消息</span>
        </div>
      )}
      <div
        className={`message-row ${isSelf ? 'self' : ''}${highlighted ? (highlightLong ? ' highlight highlight-long' : ' highlight') : ''}${grouped ? ' grouped' : ''}`}
        data-message-id={message.id}
        ref={(el) => registerRef?.(message.id, el)}
      >
      {/* 悬停工具条（复用 styles.css 既有 .message-actions）*/}
      <div className="message-actions">
        <button type="button" className="action-btn" title="回复该消息" onClick={() => onReply?.(message)}>
          <Reply size={12} style={{ verticalAlign: '-2px', marginRight: 3 }} />回复
        </button>
        {replyCount > 0 && (
          <button type="button" className="action-btn" title="查看该消息的回复" onClick={() => onOpenThread?.(toReplyRef(message))}>
            <MessageSquare size={12} style={{ verticalAlign: '-2px', marginRight: 3 }} />查看回复 {replyCount}
          </button>
        )}
      </div>
      {!isSelf && (
        grouped ? (
          // U16 分组：头像位 32px 占位，保持与上一条的正文缩进对齐
          <div className="message-avatar-spacer" aria-hidden="true" />
        ) : (
          <div className="message-avatar" aria-hidden="true">
            {message.avatar ? <img src={message.avatar} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '50%' }} /> : message.username[0]}
          </div>
        )
      )}
      <div className="message-content">
        {!grouped && (
          <div className="message-header">
            <span className="message-author">{message.username}</span>
            <span className="message-time">{formatTime(message.createdAt)}</span>
            {/* A1 发送失败标记：红叹号 + 「未送达」，hover/聚焦出「重试/删除」动作（.msg-fail-actions） */}
            {message.status === 'failed' && (
              <span className="msg-fail" title="发送失败">
                <AlertCircle size={13} />
                <span>未送达</span>
                <span className="msg-fail-actions">
                  <button type="button" aria-label="重试" onClick={() => onRetry?.(message)}>重试</button>
                  <button type="button" aria-label="删除" onClick={() => onRemove?.(message)}>删除</button>
                </span>
              </span>
            )}
            {/* A9 二期（DES-20261029-01 §八.2）：线程元信息胶囊。
                · threadReplyCount（服务端批量下发）→ 「N 条回复」，0 隐藏；
                · 权威线程未读 → 「M 新」；两者都有 → 「N 条回复 · M 新」。
                点击 = 定位父消息 + 打开线程抽屉（打开即清零未读并上报 mark-read）。 */}
            {(replyCount > 0 || newReplyCount > 0) && (
              <button
                type="button"
                className={newReplyCount > 0 ? 'thread-new-pill' : 'thread-reply-pill'}
                title={newReplyCount > 0 ? `定位到该消息并查看 ${newReplyCount} 条新回复` : `查看该消息的 ${replyCount} 条回复`}
                aria-label={threadPillLabel(replyCount, newReplyCount)}
                onClick={() => { onJumpTo?.(message.id); onOpenThread?.(toReplyRef(message)) }}
                style={{
                  display: 'inline-flex', alignItems: 'center', marginLeft: 8,
                  padding: '0 8px', borderRadius: 999,
                  background: newReplyCount > 0 ? 'var(--accent)' : 'transparent',
                  color: newReplyCount > 0 ? '#fff' : 'var(--text-secondary)',
                  border: newReplyCount > 0 ? 'none' : '1px solid var(--border, rgba(255,255,255,.16))',
                  fontSize: 11, fontWeight: 600, lineHeight: '16px', cursor: 'pointer',
                }}
              >
                {threadPillLabel(replyCount, newReplyCount)}
              </button>
            )}
          </div>
        )}
        {grouped && (
          // U16：分组条目的 hover 时间戳（行右浮，CSS 控制显隐）
          <span className="message-hover-time" aria-hidden="true">{formatTime(message.createdAt)}</span>
        )}
        {/* 引用条：被回复消息的摘要，点主体定位原消息，点「查看回复」开线程侧栏 */}
        {replyTo && (
          <div className="message-quote">
            <button
              type="button"
              className="message-quote-main"
              title="跳转到被回复的消息"
              onClick={() => onJumpTo?.(replyTo.id)}
            >
              <Reply size={12} style={{ flexShrink: 0 }} />
              <span className="message-quote-author">{replyTo.displayName || replyTo.username}</span>
              <span className="message-quote-text">{replyTo.content || '（无文本内容）'}</span>
            </button>
            <button
              type="button"
              className="message-quote-thread"
              title="查看该消息所在的回复线程"
              onClick={() => onOpenThread?.({
                id: replyTo.id, username: replyTo.username, content: replyTo.content, createdAt: replyTo.createdAt,
              })}
            >
              查看回复
            </button>
          </div>
        )}
        {/* 转发标识行（一期，QQ/微信范式）：气泡顶部小字「转发自 {原作者}」，
            与上方引用条同族的次级信息行；附件消息也显示（挂在正文/附件之前） */}
        {message.forwardFrom && (
          <div className="message-forward" role="note" aria-label={`转发自 ${message.forwardFrom}`}>
            <CornerUpRight size={12} style={{ flexShrink: 0 }} />
            <span className="message-forward-text">转发自 {message.forwardFrom}</span>
          </div>
        )}
        {message.content && (
          <div className="message-bubble">
            <MessageBody content={message.content} mentionResolver={mentionResolver} />
          </div>
        )}
        {/* Attachments */}
        {message.attachments && message.attachments.length > 0 && (
          <div className="message-attachments">
            {message.attachments.map((att) => (
              <AttachmentRenderer key={att.id} att={att} onMediaOpen={onMediaOpen} />
            ))}
          </div>
        )}
        {urls.length > 0 && (
          <div className="message-embeds" style={{ marginTop: 8 }}>
            {urls.map((url) => (
              <a key={url} href={url} target="_blank" rel="noopener noreferrer" className="link-preview" style={{ display: 'block', padding: 8, background: 'var(--bg-tertiary)', borderRadius: 6, marginBottom: 4, fontSize: 13, color: 'var(--accent)', textDecoration: 'none' }}>
                🔗 {url}
              </a>
            ))}
          </div>
        )}
      </div>
      {isSelf && (
        grouped ? (
          <div className="message-avatar-spacer" aria-hidden="true" />
        ) : (
          <div className="message-avatar" aria-hidden="true">
            {message.avatar ? <img src={message.avatar} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '50%' }} /> : message.username[0]}
          </div>
        )
      )}
      </div>
    </>
  )
})

export default function ChannelPanel() {
  const { channels, activeChannelId, pinMessage, unpinMessage } = useChannelStore()
  const { messages, isLoading, fetchMessages, fetchMessagesAround, sendMessage, retryMessage, removeMessage, threads, threadLoading, fetchThread, firstUnreadByChannel, setFirstUnreadId, clearUnread, clearFirstUnreadAnchor, threadNewCount, threadUnreads, threadAuthority, setThreadUnreads, openThreadSidebar, closeThreadSidebar, loadThreadNewCount, pendingJumpTarget, clearPendingJumpTarget } = useMessageStore()
  const { user } = useAuthStore()
  const { members } = usePresenceStore()
  const { addToast } = useUIStore()
  // A9 二期（DES §7.4）：WS 重连成功后重新拉权威线程未读（时机③）
  const reconnectNonce = useUIStore((s) => s.reconnectNonce)
  // @提及 解析器：userID → 当前显示名（presence members 已映射 displayName||username）。
  const mentionResolver = useMemo(() => {
    const map = new Map<string, string>()
    members.forEach((m) => map.set(m.userId, m.username))
    return (userId: string) => map.get(userId)
  }, [members])

  // T9/typing：本频道其他正在输入的成员。selector 返回排序后的 id 串
  //（字符串按 Object.is 稳定比较，避免数组新引用引发多余渲染）；
  // 自己的事件在 App.tsx onmessage 已过滤，此处再兜底排除一次。
  const typingKey = useTypingStore((s) => {
    const map = activeChannelId ? s.typingByChannel[activeChannelId] : undefined
    return map ? Object.keys(map).sort().join(',') : ''
  })
  const typingUserIds = useMemo(
    () => filterSelfTyping(typingKey ? typingKey.split(',') : [], user?.id),
    [typingKey, user?.id]
  )
  const typingLabel = useMemo(
    () => formatTypingLabel(typingUserIds, (id) => mentionResolver(id) || '有人'),
    [typingUserIds, mentionResolver]
  )
  const [draft, setDraft] = useState('')
  // B6：composer <textarea> 引用——@候选/emoji 插入后的焦点回流与光标定位、自增高都靠它
  const inputRef = useRef<HTMLTextAreaElement>(null)
  // B6：中文输入法组合态标记（compositionstart~compositionend 之间 Enter 是候选确认，不发送）
  const composingRef = useRef(false)
  // B6/B5：程序化插入（@token / emoji）后待落位的光标位置。等受控 value 提交到 DOM 后
  // 在 draft 副作用里 focus + setSelectionRange（rAF 时序在测试环境不稳定，改用副作用保证）
  const pendingSelectionRef = useRef<number | null>(null)
  // U17：@候选键盘高亮索引（↑↓ 移动、Enter 选中；候选变化时重置）
  const [mentionActiveIdx, setMentionActiveIdx] = useState(0)
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([])
  const [uploadState, setUploadState] = useState<UploadState>({ status: 'idle' })
  // @提及 输入选择器：当 draft 以 "@" 结尾或正在输入 @名字 时弹出成员列表
  const [mentionQuery, setMentionQuery] = useState<string | null>(null)
  // 回复目标：非空时输入区上方显示「正在回复 X」状态条，发送时作为 parentId
  const [replyTarget, setReplyTarget] = useState<ReplyRef | null>(null)
  // 线程侧栏目标：非空时右侧展开该消息及其全部回复
  const [threadTarget, setThreadTarget] = useState<ReplyRef | null>(null)
  // 跳转定位：刚被定位到的消息 id，用于短暂高亮；highlightMs 区分内部跳转（1.6s）
  // 与 B4/U18 搜索跳转（2s 加长档，CSS .message-row.highlight-long）
  const [highlightId, setHighlightId] = useState<string | null>(null)
  const [highlightMs, setHighlightMs] = useState(1600)
  // F29 未读定位：本频道已按未读位置定位成功的「频道 + 消息」。
  // 用 state（而不是 ref）保存，分隔条才能在定位后重新渲染出来。
  const [unreadJump, setUnreadJump] = useState<{ channelId: string; messageId: string } | null>(null)
  // F29 未读定位：滚动决策状态 —— 当前频道 / 该频道是否已完成首次决策 / 上次滚动时的末条消息 id。
  // 换频道即重置：每次进入频道都要重新决定（未读位置优先，否则滚到底部）。
  const scrollDecisionRef = useRef<{ channelId: string | null; decided: boolean; lastMessageId: string | null }>({ channelId: null, decided: false, lastMessageId: null })
  const messageRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const activeChannel = channels.find((c) => c.id === activeChannelId)
  const channelMessages = activeChannelId ? messages[activeChannelId] || [] : []

  // 回复数：仅统计已加载消息中的直接回复（服务端无「批量查回复数」接口，不额外发请求）
  const replyCounts = useMemo(() => {
    const map = new Map<string, number>()
    channelMessages.forEach((m) => {
      if (m.parentId) map.set(m.parentId, (map.get(m.parentId) || 0) + 1)
    })
    return map
  }, [channelMessages])

  // A9 二期（DES-20261029-01 §八.2/§7.6.1）：主列表只渲染顶层消息（parentId 为空）。
  // 服务端已过滤，但 WS 实时 append 的线程回复仍会进 messages 缓存，渲染层再挡一层，
  // 避免旧服务端/竞态下把回复当顶层消息画在主列表里（回复只在线程抽屉可见）。
  const topLevelMessages = useMemo(() => channelMessages.filter((m) => !m.parentId), [channelMessages])

  /**
   * A9 二期（DES §七.4）：线程未读数的统一读取口。
   * 有权威值 → 权威；该频道已确认权威但该 parent 无值 → 0（已读）；
   * 从未收到权威 → 回退一期 sessionStorage 本地计数（首屏占位/离线兜底）。
   */
  const threadUnreadFor = useCallback((parentId: string): number => {
    if (!activeChannelId) return 0
    const auth = threadUnreads[activeChannelId]?.[parentId]?.count
    if (typeof auth === 'number') return auth
    if (threadAuthority[activeChannelId]) return 0
    return threadNewCount[activeChannelId]?.[parentId] || 0
  }, [activeChannelId, threadUnreads, threadAuthority, threadNewCount])

  // 抽屉头部未读徽标：打开瞬间 store 已乐观清零，故徽标在打开后自然消失（DES §八.3）
  const threadDrawerUnread = threadTarget ? threadUnreadFor(threadTarget.id) : 0

  const registerMessageRef = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) messageRefs.current.set(id, el)
    else messageRefs.current.delete(id)
  }, [])

  // B2：MessageBubble memo 化后回调需引用稳定，否则 memo 失效（每帧全量重渲）。
  const handleReply = useCallback((m: Message) => setReplyTarget(toReplyRef(m)), [])

  // ---- A1：failed 条目动作——重试（原 content+clientMessageId，服务端幂等）/ 删除（仅移除本地条目） ----
  const handleRetryFailed = useCallback((m: Message) => {
    if (!activeChannelId || !m.clientMessageId) return
    retryMessage(activeChannelId, m.id)
      .then(() => {
        // 重试成功且草稿仍是该消息原文时清空，避免用户再按 Enter 造成重复发送
        setDraft((d) => (d.trim() === m.content ? '' : d))
      })
      .catch(() => { /* 失败回到 failed 态，气泡标记保留 */ })
  }, [activeChannelId, retryMessage])

  const handleRemoveFailed = useCallback((m: Message) => {
    if (activeChannelId) removeMessage(activeChannelId, m.id)
  }, [activeChannelId, removeMessage])

  // 定位到原消息（复用既有 scrollIntoView 做法）；原消息不在已加载窗口内时静默不动。
  // B4/U18：highlightMs 可传 2000 走加长高亮档（搜索跳转），默认保持既有 1.6s。
  const jumpToMessage = useCallback((messageId: string, jumpHighlightMs = 1600) => {
    const el = messageRefs.current.get(messageId)
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    setHighlightId(messageId)
    setHighlightMs(jumpHighlightMs)
  }, [])

  // T5/mark-read：上报已读到某条消息（POST /api/channels/:id/mark-read）。
  // 防抖：同一「频道 + 消息」只上报一次；失败回滚标记允许下次重试。
  // 成功后乐观收敛（不等服务端 unread_count_changed 广播）：清红点 + 删未读定位锚点键
  //（删键而非置 null：null 表示「已确认无未读」会让 F29 决策不再等未读信息返回，
  // 切回频道时应重新等 GET /unread 的权威结果，避免凭过期 null 提前滚到底部漏掉新未读定位）。
  const markReadRef = useRef<{ channelId: string | null; messageId: string | null }>({ channelId: null, messageId: null })
  const markRead = useCallback((channelId: string, messageId: string | null) => {
    if (!messageId || !channelId) return
    const last = markReadRef.current
    if (last.channelId === channelId && last.messageId === messageId) return
    markReadRef.current = { channelId, messageId }
    markChannelRead(channelId, messageId)
      .then(() => {
        clearUnread(channelId)
        clearFirstUnreadAnchor(channelId)
      })
      .catch(() => {
        const cur = markReadRef.current
        if (cur.channelId === channelId && cur.messageId === messageId) {
          markReadRef.current = { channelId: null, messageId: null }
        }
      })
  }, [clearUnread, clearFirstUnreadAnchor])

  useEffect(() => {
    if (!highlightId) return
    const timer = setTimeout(() => setHighlightId(null), highlightMs)
    return () => clearTimeout(timer)
  }, [highlightId, highlightMs])

  // T9/typing：定时清理超时的输入者。对方停止输入不发停止事件（服务端协议无此事件），
  // 指示器靠 5s 超时自然消失；store.prune 无变化时不产生新 state、不触发重渲染。
  useEffect(() => {
    const timer = setInterval(() => { useTypingStore.getState().prune(Date.now()) }, 1000)
    return () => { clearInterval(timer) }
  }, [])

  // A9 二期：打开线程抽屉的统一入口。
  // 1) 立即乐观清零该线程未读并上报 mark-read（带当前已知最后一条回复 id）；
  // 2) 拉线程回复，拿到「真正最后一条」后再补一次 mark-read（token 变了 → 合并为一次请求，
  //    见 store 的 200ms trailing debounce，最终请求会带上准确的 lastMessageId）；
  // 3) focusMessageId 非空（搜索 around 重定向）→ 抽屉打开后定位到该条回复。
  const openThreadInternal = useCallback((ref: ReplyRef, focusMessageId?: string) => {
    setThreadTarget(ref)
    if (!activeChannelId) return
    openThreadSidebar(activeChannelId, ref.id)
    void fetchThread(ref.id).then(() => {
      const replies = useMessageStore.getState().threads[ref.id] || []
      const lastId = replies.length > 0 ? replies[replies.length - 1].id : undefined
      useMessageStore.getState().markThreadRead(activeChannelId, ref.id, lastId)
      if (focusMessageId) requestAnimationFrame(() => jumpToMessage(focusMessageId, 2000))
    })
  }, [activeChannelId, openThreadSidebar, fetchThread, jumpToMessage])

  const openThread = useCallback((target: ReplyRef) => openThreadInternal(target), [openThreadInternal])

  // A9：关闭线程侧栏的统一出口——同时清除 store 的「当前打开线程」标记，
  // 恢复该线程的新回复计数（此后新回复重新累计「N 条新回复」）
  const closeThread = useCallback(() => {
    setThreadTarget(null)
    closeThreadSidebar()
  }, [closeThreadSidebar])

  // A9 二期（DES-20261029-01 §7.6.5）：按父消息 id 打开线程抽屉，可选定位到线程内某条回复。
  // 父消息可能不在当前已加载窗口（搜索命中回复 / around 重定向场景）→ 用最小 ReplyRef 兜底渲染。
  const openThreadByParent = useCallback((parentId: string, focusMessageId?: string) => {
    if (!activeChannelId) return
    const list = useMessageStore.getState().messages[activeChannelId] || []
    const parent = list.find((m) => m.id === parentId)
    const ref: ReplyRef = parent
      ? toReplyRef(parent)
      : { id: parentId, username: '原消息', content: '（原消息不在当前窗口，仅显示线程回复）', createdAt: '' }
    openThreadInternal(ref, focusMessageId)
  }, [activeChannelId, openThreadInternal])

  // 切换频道时清掉回复目标与线程侧栏，避免把回复发到别的频道；
  // A9：进入频道时从 sessionStorage 恢复该频道的线程新回复计数（防刷新丢失）
  useEffect(() => {
    setReplyTarget(null)
    setThreadTarget(null)
    closeThreadSidebar()
    if (activeChannelId) loadThreadNewCount(activeChannelId)
  }, [activeChannelId, closeThreadSidebar, loadThreadNewCount])

  // 跨消息图片+视频混合预览状态：聚合当前频道所有媒体附件，实现连续浏览
  const [mediaOpen, setMediaOpen] = useState(false)
  const [mediaIndex, setMediaIndex] = useState(0)

  // A9：线程侧栏回复列表滚底——打开侧栏、以及侧栏开着时新回复实时 append 后，
  // 都把列表滚到底部让最新回复可见（DES §10.1「打开 drawer 滚到底」）
  const threadListRef = useRef<HTMLDivElement>(null)
  const threadReplyLen = threadTarget ? (threads[threadTarget.id] || []).length : 0
  useEffect(() => {
    if (!threadTarget) return
    const el = threadListRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [threadTarget, threadReplyLen])

  const mediaItems = useMemo<MediaLightboxSlide[]>(() => {
    const items: MediaLightboxSlide[] = []
    channelMessages.forEach((m) => {
      m.attachments?.forEach((att) => {
        if (att.type === 'image') {
          const width = att.width || undefined
          const height = att.height || undefined
          const srcSet: { src: string; width: number; height: number }[] = []
          if (att.thumbUrl && width && height) {
            const thumbWidth = Math.min(400, width)
            const thumbHeight = Math.round(thumbWidth * height / width)
            srcSet.push({ src: att.thumbUrl, width: thumbWidth, height: thumbHeight })
          }
          if (width && height) {
            srcSet.push({ src: att.fileUrl, width, height })
          }
          items.push({
            type: 'image',
            src: att.fileUrl,
            alt: att.fileName,
            fileName: att.fileName,
            attachmentId: att.id,
            width,
            height,
            srcSet: srcSet.length > 0 ? srcSet : undefined,
          })
        } else if (att.type === 'video') {
          let poster: string | undefined
          try {
            poster = localStorage.getItem(`video-poster-${att.id}`) || undefined
          } catch { /* ignore */ }
          items.push({
            type: 'video',
            sources: [{ src: att.fileUrl, type: att.mimeType }],
            poster,
            fileName: att.fileName,
            attachmentId: att.id,
            width: att.width || undefined,
            height: att.height || undefined,
          })
        }
      })
    })
    return items
  }, [channelMessages])

  const mediaIndexMap = useMemo(() => {
    const map = new Map<string, number>()
    mediaItems.forEach((item, idx) => map.set(item.attachmentId, idx))
    return map
  }, [mediaItems])

  const handleMediaOpen = useCallback((att: MessageAttachment) => {
    const idx = mediaIndexMap.get(att.id)
    if (idx !== undefined) {
      setMediaIndex(idx)
      setMediaOpen(true)
    }
  }, [mediaIndexMap])

  useEffect(() => {
    if (activeChannelId && activeChannel?.type === 'text') {
      fetchMessages(activeChannelId)
    }
  }, [activeChannelId, activeChannel?.type])

  // F29 未读定位：进入文字频道时拉取该频道未读信息（GET /api/channels/:id/unread）。
  // 失败（含接口不可用）不提示、不影响消息加载，退化为「滚到底部」。
  useEffect(() => {
    if (!activeChannelId || activeChannel?.type !== 'text') return
    let cancelled = false
    ;(async () => {
      try {
        const res = (await getUnreadInfo(activeChannelId)) as any
        if (cancelled) return
        // 服务端 message.UnreadInfo 的字段是 firstUnreadMessageId（不是 firstUnreadId）
        const unreadId = res?.data?.firstUnreadMessageId
        setFirstUnreadId(unreadId || null, activeChannelId)
        // C-08（A′）：按 /unread 响应形状嗅探服务端是否支持线程未读（含 threadUnreads 数组=新，
        // 缺该字段=旧 1.8.x），结果按 origin 缓存供 markThreadRead 决定是否上报（旧服务端只本地清零）。
        // 网络失败不进这里，能力保持未知（保守不动）。
        noteThreadUnreadCapabilityFromUnread(res?.data)
        // A9 二期（DES §7.1/§7.4）：threadUnreads 权威快照整频道覆盖。
        // 老服务端不返回该字段（undefined）→ 保持「从未收到权威」，继续走本地计数兜底。
        if (Array.isArray(res?.data?.threadUnreads)) {
          setThreadUnreads(activeChannelId, res.data.threadUnreads)
        }
      } catch {
        if (!cancelled) setFirstUnreadId(null, activeChannelId)
      }
    })()
    return () => { cancelled = true }
  }, [activeChannelId, activeChannel?.type, setFirstUnreadId, setThreadUnreads, reconnectNonce])

  // F29 未读定位：本频道「首条未读」必须是本频道自己的未读值，避免串频道。
  // 键不存在 = 未读信息还没回来（此时不能做滚动决策）；键存在为 null = 已确认无未读。
  const unreadKnown = !!activeChannelId && activeChannelId in firstUnreadByChannel
  const firstUnreadId = activeChannelId ? firstUnreadByChannel[activeChannelId] || null : null
  // 分隔条挂在「本频道已定位到的首条未读」上方；未读不在已加载窗口内时没有可挂载的行，也就无分隔条
  const unreadDividerId = unreadJump && unreadJump.channelId === activeChannelId ? unreadJump.messageId : null

  // B3/U16+U15：预计算每条消息的分组元数据（同人分组 / 日期分隔条）。
  // 未读分隔条（F29）优先：挂在未读锚点上的条目不插日期条、也不与前行分组。
  const groupMetas = useMemo<GroupMeta[]>(() => {
    return topLevelMessages.map((m, i) => {
      const prev = i > 0 ? topLevelMessages[i - 1] : null
      return getGroupMeta(prev, m, { unreadDividerBefore: unreadDividerId === m.id })
    })
  }, [topLevelMessages, unreadDividerId])

  // 进入频道后的滚动决策（参考 KOOK/OOPZ）：
  //   1) 首条未读在已加载消息窗口内 → 定位到该消息（复用「点击引用条跳转」的同一套 ref 机制）；
  //   2) 无未读 / 未读不在窗口内（更早分页）/ 未读接口失败 → 滚到底部。
  // 决策必须等「消息已加载」与「未读信息已返回」同时成立，否则会先滚到底部再跳到未读处（两段抖动）。
  // 每次进入频道只决策一次：之后新消息到达仍按既有行为滚到底部，不会把视图反复拽回未读位置。
  useEffect(() => {
    // 换频道先重置决策状态：即使新频道还没有消息（下面会提前返回），也算「已离开」，
    // 否则回到原频道时会被误判成「已决策过」而不再按未读定位。
    const decision = scrollDecisionRef.current
    if (decision.channelId !== activeChannelId) {
      decision.channelId = activeChannelId
      decision.decided = false
      decision.lastMessageId = null
    }
    if (!activeChannelId || topLevelMessages.length === 0) return
    const lastMessageId = topLevelMessages[topLevelMessages.length - 1].id
    if (!decision.decided) {
      // 未读信息未返回前不做决定，否则会先滚到底部再跳到未读处（两段抖动）
      if (!unreadKnown) return
      decision.decided = true
      decision.lastMessageId = lastMessageId
      if (firstUnreadId && channelMessages.some((m) => m.id === firstUnreadId)) {
        setUnreadJump({ channelId: activeChannelId, messageId: firstUnreadId })
        // 等 MessageBubble 的 ref 回调注册完成后再定位
        requestAnimationFrame(() => jumpToMessage(firstUnreadId))
        // T5/mark-read：进入频道定位到未读处 → 已读到定位点（该条及之前算已读，其后仍计未读）
        markRead(activeChannelId, firstUnreadId)
      } else {
        setUnreadJump(null)
        requestAnimationFrame(() => {
          messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
        })
        // T5/mark-read：无未读（或未读在更早分页不在窗口内）→ 已读到最新一条
        markRead(activeChannelId, lastMessageId)
      }
      return
    }
    // 已决策：只有末条消息变化（真有新消息）才滚到底部。
    // 同一批消息被重新拉取一遍（切回频道、发送失败重试）不算新消息，否则会把视图从
    // 未读位置拽回底部；未读信息的刷新同样不产生滚动。
    if (decision.lastMessageId === lastMessageId) return
    decision.lastMessageId = lastMessageId
    requestAnimationFrame(() => {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
    })
  }, [activeChannelId, channelMessages, topLevelMessages, firstUnreadId, unreadKnown, jumpToMessage, markRead])

  // ---- B4/U18 + A9 二期：搜索结果/around 跳转定位 ----
  // 降级链（DES-20261029-01 §7.6.5，Lead 追加契约 1）：
  //   ① 目标已在已加载窗口 → 直接 jump（2s 加长高亮）；
  //   ② pendingJumpTarget.parentId 有值（搜索命中线程回复）→ 打开父消息线程抽屉并定位；
  //   ③ around 响应带 threadParentId（服务端重定向：目标是回复，页以父消息为中心）→ 开该线程并定位 focusMessageId；
  //   ④ 全部失败 → toast「目标消息不在当前频道」（不再只做「找不到就滚到底」）。
  useEffect(() => {
    if (!pendingJumpTarget || pendingJumpTarget.channelId !== activeChannelId || !activeChannelId) return
    if (isLoading) return // 频道消息拉取中：等列表就绪再决定（effect 会随 isLoading 变化重跑）
    const target = { channelId: pendingJumpTarget.channelId, messageId: pendingJumpTarget.messageId }
    // ② 搜索命中线程回复：直接开父消息线程（不依赖 around 页里能否出现回复）
    if (pendingJumpTarget.parentId) {
      clearPendingJumpTarget(target)
      openThreadByParent(pendingJumpTarget.parentId, pendingJumpTarget.messageId)
      return
    }
    const loaded = useMessageStore.getState().messages[activeChannelId] || []
    if (loaded.some((m) => m.id === target.messageId)) {
      clearPendingJumpTarget(target)
      requestAnimationFrame(() => jumpToMessage(target.messageId, 2000))
      return
    }
    clearPendingJumpTarget(target)
    void fetchMessagesAround(activeChannelId, target.messageId).then((redirect) => {
      // ③ 服务端 around 重定向：目标是线程回复 → 页为父消息页，开线程并定位 focusMessageId
      if (redirect?.threadParentId) {
        openThreadByParent(redirect.threadParentId, redirect.focusMessageId || target.messageId)
        return
      }
      const after = useMessageStore.getState().messages[activeChannelId] || []
      if (after.some((m) => m.id === target.messageId)) {
        // 等合并后的列表提交、MessageBubble ref 注册完成（rAF 时序，与 F29 定位同款）
        requestAnimationFrame(() => jumpToMessage(target.messageId, 2000))
        return
      }
      // ④ 兜底：明确告知，而不是静默滚到底让用户以为「跳到了但没高亮」
      addToast({ type: 'info', title: '目标消息不在当前频道', content: '已定位邻域页与线程，仍未找到该消息' })
    })
  }, [pendingJumpTarget, activeChannelId, isLoading, clearPendingJumpTarget, fetchMessagesAround, jumpToMessage, openThreadByParent, addToast])

  // T5/mark-read：滚动到底部（新消息全部可见）→ 已读到最新一条。markRead 内部按
  // 「频道 + 消息 ID」幂等，滚动事件反复触发不会重复上报。
  const messageListRef = useRef<HTMLDivElement>(null)
  const handleListScroll = useCallback(() => {
    const el = messageListRef.current
    if (!el || !activeChannelId) return
    if (el.scrollTop + el.clientHeight < el.scrollHeight - 48) return
    const list = messages[activeChannelId] || []
    const lastId = list.length > 0 ? list[list.length - 1].id : null
    if (lastId) markRead(activeChannelId, lastId)
  }, [activeChannelId, messages, markRead])

  const handleSend = useCallback(async () => {
    const hasContent = draft.trim().length > 0
    const hasFiles = pendingFiles.length > 0
    if ((!hasContent && !hasFiles) || !activeChannelId) return
    // 上传进行中，拒绝重复触发（发送按钮已禁用，此处为防御性拦截）
    if (uploadState.status === 'uploading') return
    // 回复目标快照：发送过程中用户可能已取消回复
    const parentId = replyTarget?.id

    if (hasFiles) {
      const controller = new AbortController()
      // 生成 clientMessageId 让服务端幂等性检查生效，避免网络重试/竞争导致重复创建消息
      const clientMessageId = `cm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      setUploadState({ status: 'uploading', controller })
      // 进入上传态：清空历史 error，重置进度
      setPendingFiles(prev => prev.map(p => ({ ...p, status: 'uploading', progress: 0, error: undefined })))
      const onProgress = (loaded: number, total: number) => {
        const pct = total > 0 ? Math.min(100, Math.round(loaded / total * 100)) : 0
        setPendingFiles(prev => prev.map(p => ({ ...p, progress: pct })))
      }
      try {
        // T5/M9-①：统一走 sendMessageWithFiles（尾参 parentId），进度/取消能力保留
        await sendMessageWithFiles(activeChannelId, draft.trim(), pendingFiles.map(p => p.file), clientMessageId, onProgress, controller.signal, parentId)
        // 成功：清空 pending 与 draft，刷新消息列表
        setPendingFiles([])
        setDraft('')
        setReplyTarget(null)
        setUploadState({ status: 'idle' })
        fetchMessages(activeChannelId)
      } catch (err: any) {
        // 失败/取消：保留 pending 卡片，标记错误，不清空 draft，便于用户重试或修改
        const isCancelled = controller.signal.aborted || err?.message === '上传已取消'
        // 优先展示 details（服务端 AppError.Details 携带具体约束冲突等诊断信息），其次 message
        const errMsg = isCancelled ? '已取消' : (err?.details || err?.message || '上传失败')
        setPendingFiles(prev => prev.map(p => ({
          ...p,
          status: 'error',
          error: errMsg,
        })))
        setUploadState({ status: 'error' })
      }
    } else {
      // A1 发送可靠性：await + try/catch——草稿只在发送成功后清空，失败保留原文
      //（气泡上出现 failed 标记可重试/删除），不再静默丢消息。
      try {
        await sendMessage(activeChannelId, draft.trim(), parentId)
        setDraft('')
        setReplyTarget(null)
        // task-129（回复发不出体感）：A9 后主列表只渲染顶层消息，回复本体被过滤；
        // 发送成功后立刻按权威数据刷新一次，让父消息「N 条回复」胶囊/线程入口当场出现。
        if (parentId) fetchMessages(activeChannelId)
      } catch {
        // 失败反馈由 messageStore 的 pending 条目（status='failed'）承载，草稿保留供复制/重发
      }
    }
  }, [draft, pendingFiles, activeChannelId, uploadState.status, replyTarget, sendMessage, fetchMessages])

  // ---- @提及 输入选择器（Discord 风格：输入 @ 弹成员列表，选中插入 <@user_xxx>）----
  // 检测 draft 末尾是否正在输入 @名字（前一个是空格或开头）。
  const detectMentionQuery = useCallback((text: string): string | null => {
    const atIdx = text.lastIndexOf('@')
    if (atIdx < 0) return null
    const before = atIdx === 0 ? '' : text[atIdx - 1]
    if (before !== ' ' && before !== '\n' && before !== '') return null
    const q = text.slice(atIdx + 1)
    // 查询串不能包含会破坏 token 的字符
    if (/[\s@<>]/.test(q)) return null
    return q
  }, [])

  // T9/typing：输入防抖发送 typing 事件（3s 内不重复发；停止输入不发停止事件，
  // 靠接收端超时消失）。换频道后防抖窗口独立计算。
  const lastTypingSentRef = useRef<{ channelId: string | null; at: number | null }>({ channelId: null, at: null })
  const sendTypingSignal = useCallback((channelId: string | null) => {
    if (!channelId) return
    const now = Date.now()
    const last = lastTypingSentRef.current
    const lastAt = last.channelId === channelId ? last.at : null
    if (!shouldSendTyping(lastAt, now)) return
    lastTypingSentRef.current = { channelId, at: now }
    try { (window as any).rrtSendWS?.({ type: 'typing', payload: { channelId } }) } catch { /* WS 未就绪时静默跳过 */ }
  }, [])

  const handleDraftChange = useCallback((value: string) => {
    setDraft(value)
    setMentionQuery(detectMentionQuery(value))
    // T9：正在输入 → 广播 typing（防抖 3s）
    sendTypingSignal(activeChannelId)
  }, [detectMentionQuery, sendTypingSignal, activeChannelId])

  // 过滤成员：按显示名/用户名前缀匹配，排除自己
  const mentionCandidates = useMemo(() => {
    if (mentionQuery === null) return []
    const q = mentionQuery.toLowerCase()
    return members
      .filter((m) => m.userId !== user?.id)
      .filter((m) => (m.username || '').toLowerCase().includes(q))
      .slice(0, 8)
  }, [mentionQuery, members, user?.id])

  // 候选变化时重置键盘高亮索引（↑↓/Enter 用的活动项回到第一个）
  useEffect(() => {
    setMentionActiveIdx(0)
  }, [mentionQuery, members])

  // B6：@候选插入升级为光标感知——替换「光标前正在输入的 @查询串」（而非文末假设），
  // 插入后焦点回流 composer 且光标置于 token 之后（pendingSelectionRef + draft 副作用落位）。
  const insertMention = useCallback((m: { userId: string }) => {
    const el = inputRef.current
    const q = mentionQuery || ''
    const caret = el?.selectionStart ?? draft.length
    const before = draft.slice(0, caret)
    const after = draft.slice(caret)
    // 光标前正好是「@查询串」→ 原位替换；否则退回旧的「文末 @查询串」匹配（防御异常光标态）
    const atIdx = before.lastIndexOf('@')
    let base = before
    let tail = after
    if (atIdx >= 0 && before.slice(atIdx + 1) === q) {
      base = before.slice(0, atIdx)
    } else if (draft.endsWith(`@${q}`)) {
      base = draft.slice(0, draft.length - q.length - 1)
      tail = ''
    }
    const token = `<@${m.userId}> `
    handleDraftChange(base + token + tail)
    setMentionQuery(null)
    pendingSelectionRef.current = (base + token).length
  }, [draft, mentionQuery, handleDraftChange])

  // B5/U17：表情插入到光标位置（selectionStart/End 区间替换），焦点回流 + 光标置于插入内容之后
  const insertEmoji = useCallback((emoji: string) => {
    const el = inputRef.current
    const start = el?.selectionStart ?? draft.length
    const end = el?.selectionEnd ?? draft.length
    handleDraftChange(draft.slice(0, start) + emoji + draft.slice(end))
    pendingSelectionRef.current = start + emoji.length
  }, [draft, handleDraftChange])

  // B6/B5：程序化插入后的焦点回流与光标落位——等受控 value 提交到 DOM 后执行
  //（draft 变化的副作用里做，保证 setSelectionRange 作用在新值上）
  useEffect(() => {
    if (pendingSelectionRef.current === null) return
    const pos = Math.min(pendingSelectionRef.current, draft.length)
    pendingSelectionRef.current = null
    const el = inputRef.current
    if (el) {
      el.focus()
      try { el.setSelectionRange(pos, pos) } catch { /* 部分 mock 环境不支持，忽略 */ }
    }
  }, [draft])

  // B6：composer 自增高（1~6 行）——高度跟随 scrollHeight，上限由 CSS max-height（140px）
  // 兜底，超出后 textarea 内部滚动。
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [draft])

  const handleFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files || [])
    setPendingFiles(prev => {
      const next: PendingFile[] = selected.map(f => ({
        id: crypto.randomUUID(),
        file: f,
        progress: 0,
        status: 'queued',
      }))
      return [...prev, ...next].slice(0, 10)
    })
    e.target.value = ''
  }, [])

  const removePendingFile = useCallback((id: string) => {
    setPendingFiles(prev => {
      const next = prev.filter(p => p.id !== id)
      // 全部移除后，重置上传状态
      if (next.length === 0) {
        setUploadState({ status: 'idle' })
      }
      return next
    })
  }, [])

  // 取消正在进行的上传：触发 AbortController，handleSend 的 catch 会标记为"已取消"
  const handleCancelUpload = useCallback(() => {
    if (uploadState.status === 'uploading') {
      uploadState.controller.abort()
    }
  }, [uploadState])

  if (!activeChannel || activeChannel.type !== 'text') {
    return (
      <div className="channel-panel empty" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-secondary)', fontSize: 14 }}>
        选择一个文字频道开始聊天
      </div>
    )
  }

  return (
    <div className="channel-panel" role="main" aria-label={`${activeChannel.name} 频道`}>
      <div className="channel-main">
      {activeChannel.pinnedMessageIds && activeChannel.pinnedMessageIds.length > 0 && (
        <PinnedBanner channelId={activeChannelId!} pinnedIds={activeChannel.pinnedMessageIds} messages={channelMessages} />
      )}
      <div className="message-list" role="log" aria-live="polite" aria-label="消息列表" ref={messageListRef} onScroll={handleListScroll}>
        {topLevelMessages.length === 0 && (
          <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13, marginTop: 24 }}>
            暂无消息，发送第一条消息吧
          </div>
        )}
        {topLevelMessages.map((m, i) => (
          <MessageBubble
            key={m.id}
            message={m}
            isSelf={m.userId === user?.id}
            // A9 二期（§7.7）：优先用服务端批量下发的 threadReplyCount；老服务端缺省回退本地统计
            replyCount={typeof m.threadReplyCount === 'number' ? m.threadReplyCount : (replyCounts.get(m.id) || 0)}
            // A9 二期（§八.1）：胶囊数据源从一期 threadNewCount 切到权威 threadUnreads（无权威时兜底本地）
            newReplyCount={threadUnreadFor(m.id)}
            highlighted={highlightId === m.id}
            // B4/U18：搜索跳转的 2s 加长高亮档
            highlightLong={highlightId === m.id && highlightMs >= 2000}
            onMediaOpen={handleMediaOpen}
            mentionResolver={mentionResolver}
            onReply={handleReply}
            onJumpTo={jumpToMessage}
            onOpenThread={openThread}
            registerRef={registerMessageRef}
            unreadDivider={unreadDividerId === m.id}
            // B3：同人分组 + 日期分隔（预计算元数据，规则见 messageGrouping.ts）
            grouped={groupMetas[i]?.grouped}
            dateDivider={groupMetas[i]?.dateDivider}
            // A1：failed 条目动作回调（useCallback 稳定引用，保 memo 生效）
            onRetry={handleRetryFailed}
            onRemove={handleRemoveFailed}
          />
        ))}
        <div ref={messagesEndRef} />
      </div>

      {/* 跨消息图片+视频混合 Lightbox */}
      <MediaLightbox
        open={mediaOpen}
        close={() => setMediaOpen(false)}
        slides={mediaItems}
        startIndex={mediaIndex}
      />

      {/* Pending files - Discord 范式：每个附件卡片含图标/名称/大小/进度条/取消按钮 */}
      {pendingFiles.length > 0 && (
        <div style={{ display: 'flex', gap: 8, padding: '6px 12px', borderTop: '1px solid var(--border)', background: 'var(--bg-secondary)', overflowX: 'auto' }}>
          {pendingFiles.map((p) => {
            const f = p.file
            const isUploading = p.status === 'uploading'
            const isError = p.status === 'error'
            return (
              <div
                key={p.id}
                style={{
                  display: 'flex', flexDirection: 'column', gap: 4, padding: '6px 8px 4px',
                  background: 'var(--bg-tertiary)', borderRadius: 6, fontSize: 12, minWidth: 140, maxWidth: 200,
                  border: isError ? '1px solid #e74c3c' : '1px solid transparent',
                  position: 'relative',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {f.type.startsWith('image/') ? <Image size={14} /> : f.type.startsWith('video/') ? <Film size={14} /> : <File size={14} />}
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                  {/* 上传中×按钮=取消上传；其他状态×按钮=移除该 pending 文件 */}
                  <button
                    className="icon-btn"
                    style={{ padding: 0, flexShrink: 0 }}
                    title={isUploading ? '取消上传' : '移除'}
                    onClick={() => isUploading ? handleCancelUpload() : removePendingFile(p.id)}
                  >
                    <X size={12} />
                  </button>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{formatFileSize(f.size)}</div>
                {/* 上传中：底部进度条 + 百分比 */}
                {isUploading && (
                  <>
                    <div style={{ height: 3, background: 'var(--border)', borderRadius: 2, overflow: 'hidden', width: '100%' }}>
                      <div style={{ width: `${p.progress}%`, height: '100%', background: 'var(--accent)', transition: 'width 0.2s' }} />
                    </div>
                    <div style={{ fontSize: 10, color: 'var(--text-secondary)', textAlign: 'right' }}>{p.progress}%</div>
                  </>
                )}
                {/* 失败：错误信息 */}
                {isError && (
                  <div style={{ fontSize: 10, color: '#e74c3c', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p.error}>
                    {p.error}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* 回复状态条：显示正在回复的对象 + 取消 */}
      {replyTarget && (
        <div className="reply-bar" role="status">
          <Reply size={12} style={{ flexShrink: 0 }} />
          <span className="reply-bar-label">
            正在回复 <b>{replyTarget.username}</b>
          </span>
          <span className="reply-bar-text">{replyTarget.content || '（无文本内容）'}</span>
          <button
            className="icon-btn"
            style={{ padding: 0, flexShrink: 0 }}
            title="取消回复"
            aria-label="取消回复"
            onClick={() => setReplyTarget(null)}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* T9/typing：输入中指示器（消息列表底部一行小字；多人显示「N 人正在输入…」） */}
      {typingLabel && (
        <div className="typing-indicator" role="status" aria-live="polite"
          style={{ padding: '2px 14px', fontSize: 12, color: 'var(--text-secondary)' }}>
          {typingLabel}
        </div>
      )}

      {/* Input area — OOPZ/Kook 布局：附件按钮组（左）+ 输入框（中 flex:1）+ 发送按钮（右） */}
      <div className="message-input-area">
        <div className="message-input-actions">
          {/* 1.9.5（用户要求）：图片/视频/文件三个入口合并为一个「上传文件」入口。
              单个 file input 不设 accept → 图片/视频/任意附件都能选到（入口本身只有这一个按钮，
              不存在误触风险）；handleFileSelect 的图片预览、视频 poster、大小校验逻辑保持不变。
              注：之前 1.9.3 的 accept="image/*,video/*" 会把 PDF/压缩包等附件挡在选择框外。 */}
          <input type="file" multiple style={{ display: 'none' }} id="win-file-upload" onChange={handleFileSelect} />
          <button className="icon-btn" title="上传文件（图片 / 视频 / 附件）" aria-label="上传文件" onClick={() => document.getElementById('win-file-upload')?.click()}>
            <File size={18} />
          </button>
          {/* B5/U17：composer 第 4 钮——表情面板（插入走 insertEmoji 光标位置） */}
          <EmojiPickerButton onPick={insertEmoji} />
        </div>
        {/* B6：自增高 textarea（1~6 行）；Enter 发送 / Shift+Enter 换行；中文输入法组合中不发送 */}
        <textarea
          ref={inputRef}
          className="message-input message-input-textarea"
          rows={1}
          placeholder={`在 #${activeChannel.name} 发送消息`}
          value={draft}
          onChange={(e) => handleDraftChange(e.target.value)}
          onCompositionStart={() => { composingRef.current = true }}
          onCompositionEnd={() => { composingRef.current = false }}
          onKeyDown={(e) => {
            // 中文输入法组合中：Enter 是候选确认（isComposing / keyCode 229 双保险），不发送不拦截
            if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter' && !e.shiftKey) {
              // 上传中拦截 Enter，避免重复触发
              if (uploadState.status === 'uploading') {
                e.preventDefault()
                return
              }
              // @选择器打开时：↑↓ 移动高亮、Enter 选中活动候选（Discord 行为）
              if (mentionCandidates.length > 0) {
                e.preventDefault()
                insertMention(mentionCandidates[Math.min(mentionActiveIdx, mentionCandidates.length - 1)])
                return
              }
              // textarea 中 Enter 默认是换行，发送前必须 preventDefault（Shift+Enter 走默认换行）
              e.preventDefault()
              handleSend()
            } else if (mentionCandidates.length > 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
              e.preventDefault()
              const delta = e.key === 'ArrowDown' ? 1 : -1
              setMentionActiveIdx((i) => (i + delta + mentionCandidates.length) % mentionCandidates.length)
            } else if (e.key === 'Escape') {
              // 先关 @选择器，其次取消回复
              if (mentionQuery !== null) setMentionQuery(null)
              else if (replyTarget) setReplyTarget(null)
            }
          }}
          aria-label="消息输入框"
        />
        {mentionCandidates.length > 0 && (
          <div className="mention-picker">
            {mentionCandidates.map((m, i) => (
              <button
                type="button"
                key={m.userId}
                className={`mention-picker-item${i === mentionActiveIdx ? ' active' : ''}`}
                onClick={() => insertMention(m)}
              >
                <span className="mention-picker-avatar">
                  {m.avatarUrl ? (
                    <img src={m.avatarUrl} alt="" style={{ width: '100%', height: '100%', borderRadius: '50%', objectFit: 'cover' }} />
                  ) : (
                    (m.username || '?')[0]
                  )}
                </span>
                <span className="mention-picker-name">{m.username}</span>
              </button>
            ))}
          </div>
        )}
        <button
          className="icon-btn send-btn"
          onClick={handleSend}
          disabled={uploadState.status === 'uploading'}
          aria-label="发送消息"
          aria-disabled={uploadState.status === 'uploading'}
          style={uploadState.status === 'uploading' ? { opacity: 0.5, cursor: 'not-allowed' } : undefined}
        >
          <Send size={18} />
        </button>
      </div>
      {/* 断线提示由顶部 ConnectionBanner 承载（offline 红横幅），composer 处不再重复 */}
      </div>

      {/* 线程侧栏：父消息 + 其全部回复（GET /api/messages/:id/thread） */}
      {threadTarget && (
        <aside className="thread-drawer" aria-label="回复线程">
          <div className="thread-drawer-header">
            <MessageSquare size={14} />
            <span className="thread-drawer-title">回复线程</span>
            {/* A9 二期（DES §八.3）：抽屉头部未读徽标（>0 显示，红色系与频道未读一致）；打开即清零 */}
            {threadDrawerUnread > 0 && (
              <span
                className="unread-badge"
                aria-label={`${threadDrawerUnread} 条未读回复`}
                style={{ marginLeft: 6, background: 'var(--danger, #e5484d)', color: '#fff', borderRadius: 999, padding: '0 6px', fontSize: 11, fontWeight: 700, lineHeight: '16px' }}
              >
                {threadDrawerUnread > 99 ? '99+' : threadDrawerUnread}
              </span>
            )}
            <button className="icon-btn" title="关闭" aria-label="关闭回复线程" onClick={closeThread}>
              <X size={14} />
            </button>
          </div>
          <div className="thread-drawer-parent">
            <div className="thread-drawer-author">{threadTarget.username}</div>
            <div className="thread-drawer-content">{threadTarget.content || '（无文本内容）'}</div>
          </div>
          <div className="thread-drawer-list" ref={threadListRef}>
            {threadLoading[threadTarget.id] && <div className="thread-drawer-empty">加载中…</div>}
            {!threadLoading[threadTarget.id] && (threads[threadTarget.id] || []).length === 0 && (
              <div className="thread-drawer-empty">暂无回复</div>
            )}
            {(threads[threadTarget.id] || []).map((r) => (
              <div key={r.id} className="thread-drawer-item">
                <div className="thread-drawer-item-head">
                  <span className="thread-drawer-author">{r.username}</span>
                  <span className="message-time">{formatTime(r.createdAt)}</span>
                </div>
                <div className="thread-drawer-item-body">{r.content}</div>
              </div>
            ))}
          </div>
          <button
            type="button"
            className="thread-drawer-reply"
            onClick={() => { setReplyTarget(threadTarget); closeThread() }}
          >
            回复该消息
          </button>
        </aside>
      )}
    </div>
  )
}
