import { useCallback, useEffect, useState } from 'react'
import { Trash2, Upload } from 'lucide-react'
import type { ServerEmoji } from '@shared/types'
import { useEmojiStore, validateEmojiUpload, mapEmojiError } from '@stores/emoji/emojiStore'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useUIStore } from '@stores/ui/uiStore'

/**
 * B7「本服务器」页签（DES-20261002-01 §4.7）：自定义服务器表情网格。
 *
 * - 网格：objectURL 缩略图（鉴权 blob 通道，emojiStore 缓存）+ name tooltip；
 *   点击插入 `:name:`（与 native emoji 同走父级 onPick → composer 光标插入）；
 * - 删除：hover 出删除钮，仅对有权限者显示——口径：创建者本人 / 空间 Owner/Admin /
 *   全局 OWNER/Admin（与服务端一致；moderator 不算）；
 * - 上传：有管理权限者可见；前端校验 [a-z0-9_] 2-32、≤128KB、png/gif/webp，
 *   服务端错误码经 mapEmojiError 映射中文 toast；
 * - 空态：「本服务器还没有自定义表情」+（无权限时）「请联系管理员上传」。
 * 依赖隔离纪律：emoji-picker-react 不出现在本组件（换库不影响此页签，§7.4）。
 */

const FILE_INPUT_ID = 'server-emoji-file-input'

/** 上传权限（响应式）：全局 OWNER/ADMIN 或空间 Owner/Admin */
function useCanManage(): boolean {
  const user = useAuthStore((s) => s.user)
  const spaceRole = usePresenceStore((s) =>
    s.members.find((m) => m.userId === user?.id)?.role,
  )
  return (
    user?.role === 'owner' ||
    user?.role === 'admin' ||
    spaceRole === 'owner' ||
    spaceRole === 'admin'
  )
}

export function ServerEmojiTab({ onPick }: { onPick: (text: string) => void }) {
  const emojis = useEmojiStore((s) => s.emojis)
  const loading = useEmojiStore((s) => s.loading)
  const canManage = useCanManage()
  const userId = useAuthStore((s) => s.user?.id)
  const [showForm, setShowForm] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [name, setName] = useState('')
  const [file, setFile] = useState<File | null>(null)

  // 网格缩略图预加载：emojis 变化时对未缓存的表情触发鉴权 blob 拉取（幂等去重在 store）
  useEffect(() => {
    for (const e of emojis) {
      void useEmojiStore.getState().ensureBlobUrl(e.id)
    }
  }, [emojis])

  const canDelete = useCallback(
    (e: ServerEmoji) => canManage || (!!userId && e.creatorId === userId),
    [canManage, userId],
  )

  const handleDelete = useCallback(async (e: ServerEmoji) => {
    try {
      await useEmojiStore.getState().removeEmoji(e.id)
    } catch (err) {
      useUIStore.getState().addToast({ type: 'error', title: mapEmojiError(err) })
    }
  }, [])

  const submitUpload = useCallback(async () => {
    if (submitting) return
    const trimmed = name.trim()
    if (!trimmed && !file) {
      useUIStore.getState().addToast({ type: 'error', title: '请填写表情名称并选择图片' })
      return
    }
    if (!file) {
      useUIStore.getState().addToast({ type: 'error', title: '请选择图片文件' })
      return
    }
    const invalid = validateEmojiUpload(trimmed, file)
    if (invalid) {
      useUIStore.getState().addToast({ type: 'error', title: invalid })
      return
    }
    try {
      setSubmitting(true)
      // win 端单空间模型：spaceId 省略，服务端取 JWT 当前空间
      await useEmojiStore.getState().createFromPicker(trimmed, file)
      setName('')
      setFile(null)
      setShowForm(false)
    } catch (err) {
      useUIStore.getState().addToast({ type: 'error', title: mapEmojiError(err) })
    } finally {
      setSubmitting(false)
    }
  }, [name, file, submitting])

  return (
    <div className="emoji-server-panel" data-testid="server-emoji-tab">
      {loading && emojis.length === 0 ? (
        <div className="emoji-server-placeholder" role="status">加载中…</div>
      ) : emojis.length === 0 ? (
        <div className="emoji-server-empty" role="status">
          <div>本服务器还没有自定义表情</div>
          {!canManage && <div className="emoji-server-empty-hint">请联系管理员上传</div>}
        </div>
      ) : (
        <div className="emoji-server-grid" role="listbox" aria-label="本服务器自定义表情">
          {emojis.map((e) => (
            <div className="emoji-server-cell" key={e.id}>
              <button
                type="button"
                className="emoji-server-item"
                role="option"
                aria-label={`插入 :${e.name}:`}
                title={`:${e.name}:`}
                onClick={() => onPick(`:${e.name}:`)}
              >
                <EmojiThumb id={e.id} />
              </button>
              {canDelete(e) && (
                <button
                  type="button"
                  className="emoji-server-delete"
                  aria-label={`删除 :${e.name}:`}
                  title="删除"
                  onClick={() => { void handleDelete(e) }}
                >
                  <Trash2 size={12} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {canManage && (
        <div className="emoji-server-upload">
          {showForm ? (
            <div className="emoji-server-upload-form">
              <input
                className="emoji-server-name-input"
                placeholder="名称（小写字母/数字/下划线，2-32 位）"
                value={name}
                maxLength={32}
                autoFocus
                onChange={(ev) => setName(ev.target.value)}
                onKeyDown={(ev) => { if (ev.key === 'Enter') { ev.preventDefault(); void submitUpload() } }}
              />
              <span className="emoji-server-file-name" title={file?.name}>
                {file ? file.name : '未选择文件'}
              </span>
              <input
                type="file"
                id={FILE_INPUT_ID}
                accept="image/png,image/gif,image/webp"
                style={{ display: 'none' }}
                onChange={(ev) => {
                  setFile(ev.target.files?.[0] || null)
                  ev.target.value = ''
                }}
              />
              <button
                type="button"
                className="icon-btn"
                title="选择图片（PNG/GIF/WebP，≤128KB）"
                onClick={() => document.getElementById(FILE_INPUT_ID)?.click()}
              >
                上传
              </button>
              <button
                type="button"
                className="icon-btn"
                title="确认上传"
                disabled={submitting || !name.trim() || !file}
                onClick={() => { void submitUpload() }}
              >
                <Upload size={16} />
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="emoji-server-upload-entry"
              onClick={() => setShowForm(true)}
            >
              <Upload size={14} /> 上传表情
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/** 网格缩略图：objectURL 未就绪时占位（预加载 effect 已触发，就绪后响应式顶替） */
function EmojiThumb({ id }: { id: string }) {
  const url = useEmojiStore((s) => s.blobUrls[id])
  if (!url) return <span className="emoji-server-thumb-placeholder" aria-hidden="true" />
  return <img className="emoji-server-thumb" src={url} alt="" loading="lazy" draggable={false} />
}
