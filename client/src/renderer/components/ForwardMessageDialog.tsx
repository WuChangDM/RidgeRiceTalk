import { useMemo, useState } from 'react'
import { Check, CornerUpRight, Hash } from 'lucide-react'
import { UiDialog } from '@components/ui/UiDialog'
import { useChannelStore } from '@stores/channel/channelStore'
import type { Message } from '@stores/types'

/**
 * 消息转发（一期）目标选择弹窗：
 * - 列出当前空间的文字频道（复用 channelStore 的频道树数据源，已按展示排序）；
 * - 单选 + 确认/取消，样式复用 UiDialog（焦点圈禁/Esc/遮罩内建）；
 * - 确认后由 onConfirm 回调执行实际转发（ChannelPanel 组装 forwardMessageToChannel），
 *   本组件只负责选择交互与提交态/错误态展示。
 */
export function ForwardMessageDialog({ open, source, onClose, onConfirm }: {
  open: boolean
  /** 转发源消息快照（null = 弹窗关闭态） */
  source: Message | null
  onClose: () => void
  onConfirm: (targetChannelId: string) => Promise<void>
}) {
  const channels = useChannelStore((s) => s.channels)
  // 目标频道单选（null = 未选择，确认按钮禁用）
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 当前空间的文字频道（feature/voice 不参与转发；channels 已按侧栏展示排序）
  const textChannels = useMemo(() => channels.filter((c) => c.type === 'text'), [channels])

  // 打开新一次转发时重置选择与错误态（source 变化即新会话）
  const sourceId = source?.id ?? null
  const [lastSourceId, setLastSourceId] = useState<string | null>(null)
  if (sourceId !== lastSourceId) {
    setLastSourceId(sourceId)
    setSelectedId(null)
    setError(null)
    setSubmitting(false)
  }

  if (!source) return null

  const attachmentCount = (source.attachments || []).length

  const handleConfirm = async () => {
    if (!selectedId || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      await onConfirm(selectedId)
      onClose()
    } catch (err: any) {
      // 失败保持弹窗打开：优先展示服务端 details，其次通用文案
      setError(err?.details || err?.message || '转发失败，请稍后重试')
      setSubmitting(false)
    }
  }

  return (
    <UiDialog open={open} onOpenChange={(o) => { if (!o && !submitting) onClose() }} title="转发消息" width={420}>
      <div className="forward-dialog-body">
        {/* 源消息预览：让用户确认「转的是哪条」 */}
        <div className="forward-source-preview">
          <div className="forward-source-author">{source.username}</div>
          <div className="forward-source-content">
            {source.content || '（无文本内容）'}
            {attachmentCount > 0 && (
              <span className="forward-source-atts">
                {' '}[附件 {attachmentCount} 个]
              </span>
            )}
          </div>
        </div>

        <div className="forward-dialog-label" id="forward-channel-list-label">转发到</div>
        <div className="forward-channel-list" role="listbox" aria-labelledby="forward-channel-list-label">
          {textChannels.length === 0 && (
            <div className="forward-channel-empty">当前空间没有可用的文字频道</div>
          )}
          {textChannels.map((c) => {
            const selected = c.id === selectedId
            const isCurrent = c.id === source.channelId
            return (
              <button
                type="button"
                key={c.id}
                role="option"
                aria-selected={selected}
                className={`forward-channel-item${selected ? ' selected' : ''}`}
                onClick={() => setSelectedId(c.id)}
                onDoubleClick={() => { setSelectedId(c.id); void handleConfirm() }}
              >
                <Hash size={14} style={{ flexShrink: 0 }} />
                <span className="forward-channel-name">{c.name}</span>
                {isCurrent && <span className="forward-channel-badge">当前频道</span>}
                {selected && <Check size={14} style={{ flexShrink: 0, marginLeft: 'auto' }} />}
              </button>
            )
          })}
        </div>

        {error && <div className="forward-dialog-error" role="alert">{error}</div>}
      </div>

      <div className="forward-dialog-footer">
        <button type="button" className="track-btn" disabled={submitting} onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className="track-btn"
          data-testid="forward-dialog-confirm"
          disabled={!selectedId || submitting || textChannels.length === 0}
          style={{
            background: 'var(--accent)', borderColor: 'var(--accent)', color: '#fff',
            opacity: !selectedId || submitting ? 0.5 : 1, cursor: !selectedId || submitting ? 'not-allowed' : 'pointer',
          }}
          onClick={() => { void handleConfirm() }}
        >
          <CornerUpRight size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />
          {submitting ? '转发中…' : '发送'}
        </button>
      </div>
    </UiDialog>
  )
}
