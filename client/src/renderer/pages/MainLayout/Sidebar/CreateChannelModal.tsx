import { useEffect, useMemo, useState } from 'react'
import { Hash, Volume2, Loader2 } from 'lucide-react'
import { useUIStore } from '@stores/ui/uiStore'
import { useChannelStore } from '@stores/channel/channelStore'
import { createChannel as apiCreateChannel } from '@shared/api-core'
import { UiDialog, UiSelect } from '@components/ui'

/**
 * A1-S2 创建频道弹窗（N20 修复）。
 *
 * N20 背景：Sidebar 的「+」按钮一直调用 openCreateChannel(type) 置位
 * uiStore.createChannelOpen / createChannelType，但渲染层没有任何组件消费这两个
 * 状态，flag 置位后无任何弹窗出现——创建频道入口完全失效。本组件即该状态的
 * 消费端，挂在 Sidebar 内渲染。
 *
 * 提交契约（服务端 POST /channels，A1-S1 并行实现）：
 *   { name, type, isPrivate, audioQuality?, visibility?, sortGroup? }
 *   - visibility 枚举：public / admin-only / role-specific
 *   - audioQuality 枚举（仅语音频道）：fluent / standard / high / ultra
 *   - sortGroup：可选分组名，服务端 trim + ≤32 rune，超长 400
 */

/** 分组下拉中「新建分组…」的哨兵值（避免与真实分组名冲突） */
export const NEW_GROUP_SENTINEL = '__new_group__'

const VISIBILITY_OPTIONS = [
  { value: 'public', label: '公开（所有人可见）' },
  { value: 'admin-only', label: '仅管理员可见' },
  { value: 'role-specific', label: '指定角色可见' },
]

const AUDIO_QUALITY_OPTIONS = [
  { value: 'fluent', label: '流畅' },
  { value: 'standard', label: '标准' },
  { value: 'high', label: '高音质' },
  { value: 'ultra', label: '超高音质' },
]

export default function CreateChannelModal() {
  const { createChannelOpen, createChannelType, closeCreateChannel, addToast } = useUIStore()
  const { channels, fetchChannels, setActiveChannel } = useChannelStore()

  const [name, setName] = useState('')
  const [visibility, setVisibility] = useState('public')
  const [audioQuality, setAudioQuality] = useState('standard')
  // '' = 不分组；NEW_GROUP_SENTINEL = 新建分组；其他值 = 选用现有分组名
  const [groupChoice, setGroupChoice] = useState('')
  const [newGroupName, setNewGroupName] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const isVoice = createChannelType === 'voice'

  // 弹窗每次打开时重置表单（对齐 store closeCreateChannel 清 name 的语义）
  useEffect(() => {
    if (createChannelOpen) {
      setName('')
      setVisibility('public')
      setAudioQuality('standard')
      setGroupChoice('')
      setNewGroupName('')
      setError('')
      setSubmitting(false)
    }
  }, [createChannelOpen])

  // 现有分组名列表：来自当前文字频道的非空 sortGroup，去重后按码点序
  const existingGroups = useMemo(
    () => Array.from(new Set(
      channels
        .filter((c) => c.type === 'text' && (c.sortGroup || '').trim() !== '')
        .map((c) => (c.sortGroup || '').trim()),
    )).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    [channels],
  )

  const groupOptions = [
    { value: '', label: '不分组' },
    ...existingGroups.map((g) => ({ value: g, label: g })),
    { value: NEW_GROUP_SENTINEL, label: '新建分组…' },
  ]

  const handleSubmit = async () => {
    if (submitting) return
    const trimmed = name.trim()
    if (trimmed === '') {
      setError('请输入频道名称')
      return
    }
    if (trimmed.length > 50) {
      setError('频道名称不能超过 50 个字符')
      return
    }
    // 分组名最终值：新建走输入行校验（服务端 trim + ≤32 rune，提前拦减少 400）
    let sortGroup: string | undefined
    if (groupChoice === NEW_GROUP_SENTINEL) {
      const g = newGroupName.trim()
      if (g === '') {
        setError('请输入新分组名称')
        return
      }
      if (g.length > 32) {
        setError('分组名称不能超过 32 个字符')
        return
      }
      sortGroup = g
    } else if (groupChoice !== '') {
      sortGroup = groupChoice
    }

    setSubmitting(true)
    try {
      const payload: Record<string, unknown> = {
        name: trimmed,
        type: createChannelType,
        visibility,
        ...(isVoice ? { audioQuality } : {}),
        ...(sortGroup ? { sortGroup } : {}),
      }
      const res = (await apiCreateChannel(payload)) as any
      await fetchChannels()
      const newId: string | undefined = res?.data?.id || res?.id
      if (newId) setActiveChannel(newId)
      closeCreateChannel()
      addToast({ type: 'success', title: '频道已创建', content: `「${trimmed}」创建成功`, duration: 3000 })
    } catch (err: any) {
      addToast({ type: 'error', title: '创建频道失败', content: err?.message || '请稍后重试', duration: 4000 })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <UiDialog
      open={createChannelOpen}
      onOpenChange={(open) => { if (!open) closeCreateChannel() }}
      title="创建频道"
      width={420}
    >
      <h3 style={{ margin: '0 0 14px', fontSize: 16 }}>创建频道</h3>

      {/* 频道名称 */}
      <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>频道名称</label>
      <input
        className={`auth-input${error && name.trim() === '' ? ' auth-input-error' : ''}`}
        placeholder="输入频道名称（1-50 个字符）"
        value={name}
        maxLength={60}
        aria-label="频道名称"
        onChange={(e) => { setName(e.target.value); setError('') }}
      />

      {/* 类型只读展示（由入口的 + 按钮决定，弹窗内不可改） */}
      <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>频道类型</label>
      <div
        aria-label="频道类型"
        style={{
          display: 'flex', alignItems: 'center', gap: 6, padding: '8px 12px', marginBottom: 12,
          background: 'var(--bg-tertiary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)',
          fontSize: 14, color: 'var(--text-secondary)',
        }}
      >
        {isVoice ? <Volume2 size={14} /> : <Hash size={14} />}
        <span>{isVoice ? '语音频道' : '文字频道'}</span>
      </div>

      {/* 可见性（服务端枚举：public / admin-only / role-specific） */}
      <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>可见性</label>
      <div style={{ marginBottom: 12 }}>
        <UiSelect value={visibility} onValueChange={setVisibility} options={VISIBILITY_OPTIONS} ariaLabel="可见性" />
      </div>

      {/* 音质档（仅语音频道，服务端枚举：fluent / standard / high / ultra，默认 standard） */}
      {isVoice && (
        <>
          <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>音质</label>
          <div style={{ marginBottom: 12 }}>
            <UiSelect value={audioQuality} onValueChange={setAudioQuality} options={AUDIO_QUALITY_OPTIONS} ariaLabel="音质" />
          </div>
        </>
      )}

      {/* 分组（可选）：现有分组 / 新建分组 / 不分组 */}
      <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>分组</label>
      <div style={{ marginBottom: 12 }}>
        <UiSelect value={groupChoice} onValueChange={(v) => { setGroupChoice(v); setError('') }} options={groupOptions} ariaLabel="分组" />
      </div>
      {groupChoice === NEW_GROUP_SENTINEL && (
        <input
          className="auth-input"
          placeholder="输入新分组名称（1-32 个字符）"
          value={newGroupName}
          maxLength={40}
          aria-label="新分组名称"
          onChange={(e) => { setNewGroupName(e.target.value); setError('') }}
        />
      )}

      {error !== '' && (
        <p role="alert" style={{ margin: '0 0 10px', fontSize: 12, color: 'var(--error)' }}>{error}</p>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button type="button" className="track-btn" onClick={() => closeCreateChannel()}>取消</button>
        <button
          type="button"
          className="auth-btn"
          onClick={handleSubmit}
          disabled={submitting}
          aria-label="创建"
        >
          {submitting ? <Loader2 size={14} className="spin" /> : null}
          创建频道
        </button>
      </div>
    </UiDialog>
  )
}
