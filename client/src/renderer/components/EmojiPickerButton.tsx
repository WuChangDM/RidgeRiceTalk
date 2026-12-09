import { useCallback, useEffect, useState } from 'react'
import { Smile } from 'lucide-react'
import EmojiPicker, { type EmojiClickData, SkinTones, Theme } from 'emoji-picker-react'
import { UiPopover } from '@components/ui/UiPopover'
import { ServerEmojiTab } from '@components/ServerEmojiTab'
import { useEmojiStore } from '@stores/emoji/emojiStore'

/**
 * B5/U17 表情面板入口（DES-20261002-01 §4.4）：
 * - composer 第 4 钮（lucide Smile）→ UiPopover 内嵌 emoji-picker-react（native emoji，零外部图片请求）；
 * - 插入由父级 onPick 处理（光标位置插入依赖 B6 的 inputRef）；
 * - 最近使用：localStorage `rrt.recentEmoji`（上限 24）；
 * - 皮肤色：localStorage `rrt.emojiSkin`，回传 picker 受控；
 * - 搜索：库自带搜索框；
 * - B7「本服务器」页签（§4.7）：自渲染 ServerEmojiTab（网格+点击插入 `:name:`），
 *   不依赖 emoji 库的自定义能力（换库不影响此页签，§7.4）。
 * - U17 边界收口（M1 顺手批）：插入后面板保持打开（连续插多个表情不必反复开面板），
 *   焦点仍回流 composer 原位（父级 insertEmoji 的 pendingSelectionRef 机制不变）；
 *   仅 Esc / 再点表情按钮 / 点击面板外部（含 composer 本体）时关闭——由
 *   UiPopover persistOnFocusOutside + Radix Esc/pointer-down-outside 内建语义组合实现。
 */

const RECENT_KEY = 'rrt.recentEmoji'
const SKIN_KEY = 'rrt.emojiSkin'
export const RECENT_EMOJI_LIMIT = 24

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function safeSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* 隐私模式等场景写入失败不影响功能 */
  }
}

/** 读取最近使用表情（损坏/越界数据容错，返回新数组） */
export function readRecentEmoji(): string[] {
  const raw = safeGet(RECENT_KEY)
  if (!raw) return []
  try {
    const list = JSON.parse(raw)
    if (!Array.isArray(list)) return []
    return list.filter((e): e is string => typeof e === 'string').slice(0, RECENT_EMOJI_LIMIT)
  } catch {
    return []
  }
}

/** 记录一次使用：去重后前插，截断到上限。返回新列表（已写回 localStorage）。 */
export function pushRecentEmoji(emoji: string): string[] {
  const next = [emoji, ...readRecentEmoji().filter((e) => e !== emoji)].slice(0, RECENT_EMOJI_LIMIT)
  safeSet(RECENT_KEY, JSON.stringify(next))
  return next
}

function readSkinTone(): SkinTones {
  const raw = safeGet(SKIN_KEY)
  const valid = Object.values(SkinTones) as string[]
  return (raw && valid.includes(raw) ? (raw as SkinTones) : SkinTones.NEUTRAL)
}

export function EmojiPickerButton({
  onPick,
  title = '表情',
  disabled = false,
  theme = 'dark',
}: {
  /** 选中表情回调（父级负责插入 composer 光标位置并记录最近使用以外的副作用） */
  onPick: (emoji: string) => void
  title?: string
  disabled?: boolean
  /** 主题：跟随客户端当前主题（暗色对齐现有主题变量） */
  theme?: 'dark' | 'light'
}) {
  const [open, setOpen] = useState(false)
  const [recent, setRecent] = useState<string[]>(() => readRecentEmoji())
  const [skinTone, setSkinTone] = useState<SkinTones>(() => readSkinTone())
  const [tab, setTab] = useState<'emoji' | 'server'>('emoji')

  // popover 关闭时重置回表情页签，避免下次打开停留在占位页
  useEffect(() => {
    if (!open) setTab('emoji')
  }, [open])

  // NJ-8：picker 打开时保鲜检查——距上次加载超过 60s 自动重拉服务器表情列表
  //（与 emoji_created 广播重拉共存；断线期间广播丢失或他端上传早于本端首次
  // 打开 picker 的陈旧列表由此兜底）
  useEffect(() => {
    if (open) useEmojiStore.getState().ensureFreshEmojis()
  }, [open])

  // U17（M1 顺手批）：选中后**不**关闭面板（连续插入），焦点回流 composer 由父级
  // onPick（insertEmoji 的 pendingSelectionRef 副作用）完成——插入焦点回流的既有实现保留；
  // 面板对「焦点移出」保持打开（persistOnFocusOutside），仅在 Esc/点外/再点按钮时关闭。
  const handleEmojiClick = useCallback((data: EmojiClickData) => {
    onPick(data.emoji)
    setRecent(pushRecentEmoji(data.emoji))
  }, [onPick])

  // B7：服务器表情选中 → 插入 `:name:`（同一 onPick 通道），面板同样保持打开（U17）
  const handleServerPick = useCallback((text: string) => {
    onPick(text)
  }, [onPick])

  const handleSkinToneChange = useCallback((tone: SkinTones) => {
    setSkinTone(tone)
    safeSet(SKIN_KEY, tone)
  }, [])

  return (
    <UiPopover
      trigger={
        <button
          type="button"
          className="icon-btn"
          title={title}
          aria-label={title}
          aria-expanded={open}
          disabled={disabled}
        >
          <Smile size={18} />
        </button>
      }
      open={open}
      onOpenChange={setOpen}
      side="top"
      contentClassName="emoji-picker-popover"
      persistOnFocusOutside
    >
      {/* B7：页签结构（「表情」= emoji-picker-react；「本服务器」= 自渲染 ServerEmojiTab，
          依赖隔离——换 emoji 库只动表情页签，§7.4） */}
      <div className="emoji-picker-tabs" role="tablist" aria-label="表情类型">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'emoji'}
          className={`emoji-picker-tab ${tab === 'emoji' ? 'active' : ''}`}
          onClick={() => setTab('emoji')}
        >
          表情
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'server'}
          className={`emoji-picker-tab ${tab === 'server' ? 'active' : ''}`}
          onClick={() => setTab('server')}
        >
          本服务器
        </button>
      </div>
      {tab === 'server' ? (
        <ServerEmojiTab onPick={handleServerPick} />
      ) : (
        <>
          {recent.length > 0 && (
            <div className="emoji-recent" aria-label="最近使用">
              <span className="emoji-recent-label">最近</span>
              {recent.map((emoji) => (
                <button
                  type="button"
                  key={emoji}
                  className="emoji-recent-item"
                  aria-label={`插入 ${emoji}`}
                  onClick={() => {
                    onPick(emoji)
                    setRecent(pushRecentEmoji(emoji))
                    // U17：不关闭面板，支持连续插入
                  }}
                >
                  {emoji}
                </button>
              ))}
            </div>
          )}
          <EmojiPicker
            onEmojiClick={handleEmojiClick}
            theme={theme === 'dark' ? Theme.DARK : Theme.LIGHT}
            // 库的皮肤色是非受控（defaultSkinTone 只在挂载时读一次）；popover 关闭即卸载，
            // 每次打开都会带上持久化的选择，onSkinToneChange 实时写回 localStorage
            defaultSkinTone={skinTone}
            onSkinToneChange={handleSkinToneChange}
            lazyLoadEmojis
            previewConfig={{ showPreview: false }}
            style={{ border: 'none' }}
          />
        </>
      )}
    </UiPopover>
  )
}
