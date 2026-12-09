// A10-S1：相对时间文案（「我的分享·最后访问」等列表列用）。
// 纯函数、win 本地（非 web/shared 共享域逻辑；SettingsModal 的 formatSessionActiveTime
// 是私有实现且带「活跃」后缀，语义不同不复用）。

/** ISO 时间串 → 「刚刚 / N 分钟前 / N 小时前 / N 天前 / YYYY-MM-DD」；空值返回 null。 */
export function formatRelativeTime(iso?: string | null, now: number = Date.now()): string | null {
  if (!iso) return null
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return null
  const diffMs = now - t
  if (diffMs < 0) return new Date(t).toISOString().slice(0, 10)
  const sec = Math.floor(diffMs / 1000)
  if (sec < 60) return '刚刚'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const hour = Math.floor(min / 60)
  if (hour < 24) return `${hour} 小时前`
  const day = Math.floor(hour / 24)
  if (day < 30) return `${day} 天前`
  return new Date(t).toISOString().slice(0, 10)
}
