import dayjs from 'dayjs'

/**
 * B3 消息同人分组 + 日期分隔（U16/U15，DES-20261002-01 §4.2）。
 *
 * 纯函数、无 React 依赖，便于测试与未来复用（§7.2 组件粒度纪律：
 * 分组/日期逻辑不堆在 ChannelPanel.tsx 里）。
 *
 * 分组规则（Discord 行为）：连续消息满足以下全部条件 → grouped（隐藏头像/作者名，
 * 时间改为 hover 显示）：
 *   1. 同作者（userId 相同）；
 *   2. 同一自然日；
 *   3. 时间间隔 < 5 分钟（以服务端 createdAt 为准——本地时钟不可信；
 *      pending 条目的 createdAt 是发送时刻的本地 ISO 串，格式与服务端一致）；
 *   4. 前条与当前条均非 failed（失败条目始终独立成组，红叹号动作需要完整行头）；
 *   5. 两者间无未读分隔条（未读条优先，被未读打断的不分组）。
 */

/** 分组时间间隔上限：5 分钟 */
const GROUP_INTERVAL_MS = 5 * 60 * 1000

const WEEKDAY_CN = ['日', '一', '二', '三', '四', '五', '六'] as const

/**
 * 日期分隔条标签：今天 / 昨天 / M月D日 周X（今年）/ YYYY年M月D日（跨年）。
 * `now` 为参照当前时刻（测试可注入）；消息时间一律取服务端 createdAt。
 */
export function getDateDividerLabel(createdAt: string, now: Date = new Date()): string {
  const d = dayjs(createdAt)
  if (!d.isValid()) return ''
  const today = dayjs(now)
  if (d.isSame(today, 'day')) return '今天'
  if (d.isSame(today.subtract(1, 'day'), 'day')) return '昨天'
  if (d.isSame(today, 'year')) return `${d.format('M月D日')} 周${WEEKDAY_CN[d.day()]}`
  return d.format('YYYY年M月D日')
}

export interface GroupMeta {
  /** 与前条同人同组（隐藏头像/作者名，时间 hover 显示） */
  grouped: boolean
  /** 该条上方需要插入的日期分隔条标签；null = 不插 */
  dateDivider: string | null
}

export interface GroupOptions {
  /** 参照当前时刻（日期标签的「今天/昨天」判定），测试注入用 */
  now?: Date
  /**
   * 该条上方是否渲染未读分隔条（F29）。未读条优先：同条不重复插日期条，
   * 且未读打断分组（「以下是新消息」是注意力边界，视觉上应独立成组）。
   */
  unreadDividerBefore?: boolean
}

/**
 * 计算相邻两条消息的分组元数据。
 * prev=null（频道首条）→ 不分组、插日期条（首条上方显示起始日期，Discord 同款）。
 */
export function getGroupMeta(
  prev: { userId: string; createdAt: string; status?: 'sending' | 'failed' } | null,
  cur: { userId: string; createdAt: string; status?: 'sending' | 'failed' },
  opts: GroupOptions = {}
): GroupMeta {
  const { now = new Date(), unreadDividerBefore = false } = opts

  // 日期分隔：首条消息（prev 缺失）或与前条跨自然日 → 插标签；未读条优先时不重复插
  let dateDivider: string | null = null
  if (!prev || !dayjs(prev.createdAt).isSame(dayjs(cur.createdAt), 'day')) {
    if (!unreadDividerBefore) dateDivider = getDateDividerLabel(cur.createdAt, now)
  }

  if (!prev) return { grouped: false, dateDivider }

  // 未读分隔条打断分组
  if (unreadDividerBefore) return { grouped: false, dateDivider: null }

  // failed 条目（自身或前条）始终独立成组：红叹号 + 重试/删除动作需要完整行头呈现
  if (prev.status === 'failed' || cur.status === 'failed') return { grouped: false, dateDivider }

  // 跨自然日不分组（日期条已插）
  if (!dayjs(prev.createdAt).isSame(dayjs(cur.createdAt), 'day')) {
    return { grouped: false, dateDivider }
  }

  // 同作者 + 间隔 <5min 才分组；间隔为负（乱序/时钟回拨）保守不分组
  const diff = dayjs(cur.createdAt).valueOf() - dayjs(prev.createdAt).valueOf()
  if (cur.userId === prev.userId && diff >= 0 && diff < GROUP_INTERVAL_MS) {
    return { grouped: true, dateDivider }
  }
  return { grouped: false, dateDivider }
}
