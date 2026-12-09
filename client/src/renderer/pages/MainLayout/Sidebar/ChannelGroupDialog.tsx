import { useEffect, useMemo, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { useChannelStore } from '@stores/channel/channelStore'
import { useUIStore } from '@stores/ui/uiStore'
import { UiDialog } from '@components/ui'
import { NEW_GROUP_SENTINEL } from './CreateChannelModal'
import type { Channel } from '@stores/types'

/**
 * A1-S3「移动到分组…」弹窗。
 *
 * 由 Sidebar 频道右键菜单唤起，对单个频道调整 sortGroup：
 *   - 选择现有分组（单选）
 *   - 新建分组（输入行，服务端 trim + ≤32 rune）
 *   - 移出分组（PATCH sortGroup='' —— 服务端指针语义：空串=移出，未传=不改）
 *
 * 确认走 channelStore.updateChannel（内部 PATCH /channels/:id 后 fetchChannels 刷新）。
 */
export default function ChannelGroupDialog({ channel, onClose }: {
  channel: Channel | null
  onClose: () => void
}) {
  const { channels, updateChannel } = useChannelStore()
  const { addToast } = useUIStore()

  // '' = 移出分组（未分组）；NEW_GROUP_SENTINEL = 新建分组；其他 = 现有分组名
  const [selected, setSelected] = useState('')
  const [newGroupName, setNewGroupName] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const currentGroup = (channel?.sortGroup || '').trim()

  // 弹窗打开（channel 变化）时重置为该频道当前分组
  useEffect(() => {
    if (channel) {
      setSelected(currentGroup)
      setNewGroupName('')
      setError('')
      setSubmitting(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel?.id, channel?.sortGroup])

  // 现有分组名列表（全库去重、码点序，与 Sidebar 分组头一致）
  const existingGroups = useMemo(
    () => Array.from(new Set(
      channels
        .filter((c) => (c.sortGroup || '').trim() !== '')
        .map((c) => (c.sortGroup || '').trim()),
    )).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    [channels],
  )

  if (!channel) return null

  const handleSubmit = async () => {
    if (submitting) return
    let next = selected
    if (selected === NEW_GROUP_SENTINEL) {
      const g = newGroupName.trim()
      if (g === '') {
        setError('请输入新分组名称')
        return
      }
      if (g.length > 32) {
        setError('分组名称不能超过 32 个字符')
        return
      }
      next = g
    }
    if (next === currentGroup) {
      // 未变化：直接关闭，不打扰服务端
      onClose()
      return
    }
    setSubmitting(true)
    try {
      // PATCH sortGroup：'' = 移出分组，非空 = 归入分组（服务端指针语义）
      await updateChannel(channel.id, { sortGroup: next })
      addToast({
        type: 'success',
        title: '分组已更新',
        content: next === '' ? `「${channel.name}」已移出分组` : `「${channel.name}」已移入「${next}」`,
        duration: 3000,
      })
      onClose()
    } catch (err: any) {
      addToast({ type: 'error', title: '分组更新失败', content: err?.message || '请稍后重试', duration: 4000 })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <UiDialog
      open={!!channel}
      onOpenChange={(open) => { if (!open) onClose() }}
      title="移动到分组"
      width={400}
    >
      <h3 style={{ margin: '0 0 4px', fontSize: 16 }}>移动到分组</h3>
      <p style={{ margin: '0 0 12px', fontSize: 12, color: 'var(--text-secondary)' }}>
        「{channel.name}」{currentGroup === '' ? '当前未分组' : `当前在「${currentGroup}」`}
      </p>

      <div role="radiogroup" aria-label="目标分组" style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, cursor: 'pointer' }}>
          <input type="radio" name="channel-group" checked={selected === ''} onChange={() => { setSelected(''); setError('') }} />
          移出分组
        </label>
        {existingGroups.map((g) => (
          <label key={g} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, cursor: 'pointer' }}>
            <input type="radio" name="channel-group" checked={selected === g} onChange={() => { setSelected(g); setError('') }} />
            {g}
          </label>
        ))}
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, cursor: 'pointer' }}>
          <input
            type="radio"
            name="channel-group"
            checked={selected === NEW_GROUP_SENTINEL}
            onChange={() => { setSelected(NEW_GROUP_SENTINEL); setError('') }}
          />
          新建分组…
        </label>
        {selected === '__new_group__' && (
          <input
            className="auth-input"
            style={{ marginLeft: 24, marginBottom: 0, width: 'calc(100% - 24px)' }}
            placeholder="输入新分组名称（1-32 个字符）"
            value={newGroupName}
            maxLength={40}
            aria-label="新分组名称"
            onChange={(e) => { setNewGroupName(e.target.value); setError('') }}
          />
        )}
      </div>

      {error !== '' && (
        <p role="alert" style={{ margin: '0 0 10px', fontSize: 12, color: 'var(--error)' }}>{error}</p>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button type="button" className="track-btn" onClick={onClose}>取消</button>
        <button type="button" className="auth-btn" onClick={handleSubmit} disabled={submitting} aria-label="确认移动">
          {submitting ? <Loader2 size={14} className="spin" /> : null}
          确认
        </button>
      </div>
    </UiDialog>
  )
}
