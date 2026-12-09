// T4/N6+N7 通知与未读治理：判定逻辑抽成纯函数，供 App.tsx WS 分发与 vitest 用例复用。
// 语义对齐 Discord：
//   * 窗口聚焦 → 一律不打扰；
//   * 频道被静音 → 彻底安静（含 @提及也不弹系统通知、不计入徽标）；
//   * 全局偏好「仅提及」→ 只有 @提及 弹通知；
//   * 未读红点/徽标按频道本地推导，进入频道即清除（服务端 mark-read 广播同样清零）。

export type NotifyPreference = 'all' | 'mentions'

export interface ChannelMessageNotifyInput {
  isSelf: boolean
  windowFocused: boolean
  preference: NotifyPreference
  channelMuted: boolean
  isMention: boolean
}

/**
 * 判定一条频道消息是否弹 OS 通知。
 * 注意取舍：静音频道里 @提及 也不弹（Discord muted 语义 = 该频道彻底安静，
 * 用户想要提醒可以单独取消静音，而不是把静音降级为「仅提及」）。
 */
export function shouldNotifyChannelMessage(input: ChannelMessageNotifyInput): boolean {
  if (input.isSelf) return false
  if (input.windowFocused) return false
  if (input.channelMuted) return false
  if (input.preference === 'mentions' && !input.isMention) return false
  return true
}

/**
 * mention_notification 专用判定：被 @ 时只有「聚焦」与「频道静音」能压住通知。
 * 「仅提及」偏好本来就是为 mention 开的，因此偏好维度不拦截。
 */
export function shouldNotifyMention(input: Omit<ChannelMessageNotifyInput, 'preference' | 'isMention'>): boolean {
  if (input.isSelf) return false
  if (input.windowFocused) return false
  if (input.channelMuted) return false
  return true
}

/** 消息文本是否 @ 了指定用户（服务端 mention token 形如 <@user_x> / <@!user_x>）。 */
export function hasMentionForUser(content: string | undefined | null, userId: string | undefined | null): boolean {
  if (!content || !userId) return false
  return content.includes(`<@${userId}>`) || content.includes(`<@!${userId}>`)
}

/** 通知正文预览：把 mention token 折叠成 @成员，避免把原始 <@user_xxx> 露给用户。 */
export function previewForNotification(content: string | undefined | null, maxLen = 80): string {
  const text = (content || '').replace(/<@!?[a-zA-Z0-9_]+>/g, '@成员')
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text
}

/** 静音判定：mutedUntil=null 永久；解析失败按永久（保守尊重用户意图）；过期即未静音。 */
export function isChannelMuted(
  mutes: Record<string, string | null>,
  channelId: string | undefined | null,
  now: number = Date.now(),
): boolean {
  if (!channelId) return false
  const until = mutes[channelId]
  if (until === undefined) return false
  if (until === null) return true
  const t = Date.parse(until)
  return Number.isNaN(t) || t > now
}

/**
 * 任务栏徽标未读总数（N7）：
 *   * 排除当前活动频道（用户正在看）；
 *   * 排除静音频道（对齐 Discord：muted 不计入任务栏徽标）；
 *   * 只累计 unread（mentions 是 unread 的子集，避免双计）。
 */
export function computeBadgeCount(
  unreadMap: Record<string, { unread?: number; mentions?: number }>,
  mutes: Record<string, string | null>,
  activeChannelId?: string | null,
  now: number = Date.now(),
): number {
  let total = 0
  for (const [channelId, info] of Object.entries(unreadMap)) {
    if (channelId === activeChannelId) continue
    if (isChannelMuted(mutes, channelId, now)) continue
    total += Math.max(0, info?.unread || 0)
  }
  return total
}

// ---- 全局通知偏好（localStorage，沿用 SettingsModal 的 rrt_settings_* 键模式）----

const NOTIFY_PREF_KEY = 'rrt_settings_notify'

export interface NotifySettings {
  /** all = 所有非本人消息；mentions = 仅 @提及 */
  notifyMode: NotifyPreference
}

export const DEFAULT_NOTIFY_SETTINGS: NotifySettings = { notifyMode: 'all' }

/** 偏好变更事件名：SettingsModal 保存后广播，App.tsx 监听刷新判定用的快照。 */
export const NOTIFY_SETTINGS_CHANGED_EVENT = 'rrt:notify-settings-changed'

export function loadNotifySettings(): NotifySettings {
  try {
    const raw = localStorage.getItem(NOTIFY_PREF_KEY)
    if (!raw) return { ...DEFAULT_NOTIFY_SETTINGS }
    const parsed = JSON.parse(raw)
    return { notifyMode: parsed?.notifyMode === 'mentions' ? 'mentions' : 'all' }
  } catch {
    return { ...DEFAULT_NOTIFY_SETTINGS }
  }
}

export function saveNotifySettings(next: NotifySettings): void {
  try {
    localStorage.setItem(NOTIFY_PREF_KEY, JSON.stringify(next))
    window.dispatchEvent(new CustomEvent(NOTIFY_SETTINGS_CHANGED_EVENT, { detail: next }))
  } catch {
    // 存储失败不影响主流程（下次启动回退默认偏好）
  }
}
