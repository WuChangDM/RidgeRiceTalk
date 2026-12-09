import type { Channel } from '@stores/types'

/**
 * A1-S3 频道分组/排序纯逻辑（无 UI、无 store 依赖，便于单测与两处复用）。
 *
 * 放独立 lib 而非 channelStore：Sidebar 测试会 vi.mock 整个 channelStore 模块，
 * 若排序函数从 store 导入会拿到 undefined；lib 无依赖，天然规避 mock 联动。
 */

/**
 * 频道展示排序比较器（与服务端列表排序规则对齐的本地兜底）：
 * 服务端按 `(sort_group = '') DESC, sort_group ASC, position ASC, created_at ASC` 返回；
 * 客户端 fetch 后按同规则再排一次（稳定兜底，服务端已排序时结果不变）。
 * 组名比较用 UTF-16 码点序（对齐 SQL 字节序 ASC），不用 localeCompare（区域相关）。
 */
export function compareChannelsForDisplay(a: Channel, b: Channel): number {
  const ga = (a.sortGroup || '').trim()
  const gb = (b.sortGroup || '').trim()
  // 未分组段永远排最前（服务端 `(sort_group = '') DESC` 语义）
  if (ga === '' && gb !== '') return -1
  if (ga !== '' && gb === '') return 1
  if (ga !== gb) return ga < gb ? -1 : 1
  if (a.position !== b.position) return a.position - b.position
  // position 相同（历史数据）按创建时间兜底，保证全序确定
  return (a.createdAt || '').localeCompare(b.createdAt || '')
}

export function sortChannelsForDisplay(channels: Channel[]): Channel[] {
  return [...channels].sort(compareChannelsForDisplay)
}

/** 文字频道按 sortGroup 聚合：保持传入顺序（应为展示排序后的序列），未分组排最前 */
export function groupTextChannels(sorted: Channel[]): { ungrouped: Channel[]; groups: { name: string; items: Channel[] }[] } {
  const ungrouped: Channel[] = []
  const order: string[] = []
  const map = new Map<string, Channel[]>()
  for (const c of sorted) {
    const g = (c.sortGroup || '').trim()
    if (g === '') {
      ungrouped.push(c)
    } else {
      if (!map.has(g)) {
        map.set(g, [])
        order.push(g)
      }
      map.get(g)!.push(c)
    }
  }
  return { ungrouped, groups: order.map((name) => ({ name, items: map.get(name)! })) }
}

/**
 * 分组折叠态持久化（localStorage rrt_channel_group_collapsed）：
 * JSON {"分组名": true}，true = 折叠。解析失败静默回退空表（不阻塞渲染）。
 */
export const CHANNEL_GROUP_COLLAPSED_KEY = 'rrt_channel_group_collapsed'

export function loadCollapsedGroups(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(CHANNEL_GROUP_COLLAPSED_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function saveCollapsedGroups(state: Record<string, boolean>): void {
  try {
    localStorage.setItem(CHANNEL_GROUP_COLLAPSED_KEY, JSON.stringify(state))
  } catch {
    // localStorage 不可用时静默降级（仅失去持久化，不影响本次会话折叠）
  }
}
