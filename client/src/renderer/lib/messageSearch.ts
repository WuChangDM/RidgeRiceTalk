import { apiGet } from '@shared/api-core'
import type { MessageSearchResult } from '@shared/types'

/**
 * U18 边界接 UI（M1 顺手批）：带服务端过滤参数的全局消息搜索。
 *
 * 服务端 GET /messages/search 已支持 from/before/after（server/internal/message/handler.go：
 * from=作者 user_id 精确匹配；before/after=RFC3339 时间戳，语义 严格 < 与 严格 >），
 * 但共享层 searchAllMessages（web/shared，勿改——src/shared 为同步产物）只透传 q/limit。
 * 本模块是 renderer 侧薄封装：同一端点补齐过滤参数，并复用相同的 snake_case →
 * camelCase 归一化。可见性边界仍由服务端把守（按调用者可见文字频道过滤）。
 */

/** 服务端过滤参数（均可选；空值不透传）。 */
export interface MessageSearchFilters {
  /** 作者 user_id（服务端 m.user_id = from） */
  from?: string
  /** 截止时间，RFC3339（服务端严格 created_at < before） */
  before?: string
  /** 起始时间，RFC3339（服务端严格 created_at > after） */
  after?: string
}

/** 与 shared 层 searchAllMessages 相同的响应归一化（snake_case → camelCase）。 */
async function searchMessages(path: string): Promise<{ results: MessageSearchResult[]; total: number }> {
  const res = await apiGet<{ code: string; data: { results: any[]; total: number } }>(path)
  const raw = res.data?.results || []
  const results: MessageSearchResult[] = raw.map((r: any) => ({
    id: r.message_id,
    channelId: r.channel_id,
    channelName: r.channel_name,
    authorId: r.author_id,
    author: r.author,
    content: r.content,
    createdAt: r.created_at,
  }))
  return { results, total: res.data?.total ?? results.length }
}

/** 全局搜索（带 from/before/after 过滤）。 */
export async function searchAllMessagesFiltered(
  q: string,
  filters: MessageSearchFilters = {},
  limit = 25,
): Promise<{ results: MessageSearchResult[]; total: number }> {
  const params = new URLSearchParams()
  params.set('q', q.trim())
  params.set('limit', String(limit))
  if (filters.from) params.set('from', filters.from)
  if (filters.before) params.set('before', filters.before)
  if (filters.after) params.set('after', filters.after)
  return searchMessages(`/api/messages/search?${params.toString()}`)
}

/**
 * 本地日期（<input type="date"> 的 yyyy-mm-dd，本地时区）→ RFC3339。
 * startOfDay=true 取当日 00:00:00.000（作 after，服务端严格 > 含当日零点起）；
 * 否则取 23:59:59.999（作 before，含当日全天）。非法/空串返回 null（不透传）。
 */
export function dateToRFC3339(dateStr: string, startOfDay: boolean): string | null {
  if (!dateStr) return null
  const d = new Date(`${dateStr}T${startOfDay ? '00:00:00.000' : '23:59:59.999'}`)
  if (Number.isNaN(d.getTime())) return null
  return d.toISOString()
}

/**
 * UI 过滤态 → 服务端过滤参数（纯函数，便于单测）。
 * 作者空串=不限（不传 from）；日期空串=不限（不传对应端）。
 */
export function buildSearchFilters(ui: { authorId: string; startDate: string; endDate: string }): MessageSearchFilters {
  const filters: MessageSearchFilters = {}
  if (ui.authorId) filters.from = ui.authorId
  const after = dateToRFC3339(ui.startDate, true)
  if (after) filters.after = after
  const before = dateToRFC3339(ui.endDate, false)
  if (before) filters.before = before
  return filters
}
