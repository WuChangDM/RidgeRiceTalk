import type { NotificationItem } from '@shared/api-core'

/**
 * 通知中心的纯函数helper（1.9.4 task-118）。
 *
 * 只做展示层的映射/合并，不碰任何 store：未读红点（频道 unreadMap）仍由
 * App.tsx + messageStore 驱动，本模块与它无关，避免误改既有未读逻辑。
 */

/** 通知类型 → 中文标签（服务端 type：mention/dm/invite/system）。 */
export function notificationTypeLabel(type: string): string {
  switch (type) {
    case 'mention':
      return '提及'
    case 'dm':
      return '私信'
    case 'invite':
      return '邀请'
    case 'system':
      return '系统'
    default:
      return '通知'
  }
}

/** 通知类型 → 视觉 tone（样式类后缀，未知类型回落 neutral）。 */
export function notificationTypeTone(type: string): 'mention' | 'dm' | 'invite' | 'system' | 'neutral' {
  switch (type) {
    case 'mention':
      return 'mention'
    case 'dm':
      return 'dm'
    case 'invite':
      return 'invite'
    case 'system':
      return 'system'
    default:
      return 'neutral'
  }
}

/**
 * 按 id 去重合并两页通知，保持「第一页在前、新页在后」的顺序。
 * 服务端按 created_at DESC 返回，分页只会更旧，故不做二次排序。
 */
export function mergeNotifications(
  existing: NotificationItem[],
  incoming: NotificationItem[],
): NotificationItem[] {
  const seen = new Set<string>()
  const out: NotificationItem[] = []
  for (const n of [...existing, ...incoming]) {
    if (!n?.id || seen.has(n.id)) continue
    seen.add(n.id)
    out.push(n)
  }
  return out
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / 昨天 / MM-DD / YYYY-MM-DD。 */
export function notificationTimeLabel(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const diff = now - t
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 172_800_000) return '昨天'
  const d = new Date(t)
  const pad = (n: number) => String(n).padStart(2, '0')
  const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()}-${md}`
}

/** 通知是否未读（readAt 为空即未读；服务端用 null 表示未读）。 */
export function isNotificationUnread(n: NotificationItem): boolean {
  return !n?.readAt
}
