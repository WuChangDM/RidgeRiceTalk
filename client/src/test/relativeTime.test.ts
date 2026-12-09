import { describe, it, expect } from 'vitest'
import { formatRelativeTime } from '../renderer/lib/relativeTime'

// A10-S1：「下载 / 最后访问」双值列的相对时间文案。
const NOW = Date.parse('2026-10-01T12:00:00Z')

describe('formatRelativeTime', () => {
  it('空值/非法值返回 null', () => {
    expect(formatRelativeTime(undefined, NOW)).toBeNull()
    expect(formatRelativeTime(null, NOW)).toBeNull()
    expect(formatRelativeTime('', NOW)).toBeNull()
    expect(formatRelativeTime('not-a-date', NOW)).toBeNull()
  })

  it('60 秒内显示「刚刚」', () => {
    expect(formatRelativeTime('2026-10-01T11:59:30Z', NOW)).toBe('刚刚')
  })

  it('分钟/小时/天逐档', () => {
    expect(formatRelativeTime('2026-10-01T11:58:00Z', NOW)).toBe('2 分钟前')
    expect(formatRelativeTime('2026-10-01T09:00:00Z', NOW)).toBe('3 小时前')
    expect(formatRelativeTime('2026-09-28T12:00:00Z', NOW)).toBe('3 天前')
  })

  it('超过 30 天回退日期串', () => {
    expect(formatRelativeTime('2026-08-01T12:00:00Z', NOW)).toBe('2026-08-01T00:00:00.000Z'.slice(0, 10))
  })

  it('未来时间（时钟偏差）不产生负数档位，直接回退日期', () => {
    expect(formatRelativeTime('2026-10-02T12:00:00Z', NOW)).toBe('2026-10-02')
  })
})

/**
 * R-01（Medium，task-33）：日期串回退分支用 `toISOString()` 取 UTC 日期，
 * 在 UTC+8 凌晨 0~8 点会把「今天/昨天」显示成前一天（中国用户主要时区）。
 *
 * 期望：日期串按**本地时区**取日历日（当前实现为 UTC，故 it.fails）。
 * 该文件在 UTC 环境（CI/容器）下无时区差，跳过并注明；UTC+8（开发机/中国用户）必跑。
 */
const isUTC8 = new Date('2026-10-02T12:00:00Z').getTimezoneOffset() === -480

describe.skipIf(!isUTC8)('formatRelativeTime 日期串按本地时区（R-01，UTC+8 专属）', () => {
  it.fails('R-01 超过 30 天的日期串在 UTC+8 凌晨应显示本地日期（修复后转正）', () => {
    // 2026-10-02 02:00（UTC+8）= 2026-10-01T18:00Z，本地日历日应为 10-02
    expect(formatRelativeTime('2026-10-01T18:00:00Z', Date.parse('2026-12-01T00:00:00Z'))).toBe('2026-10-02')
  })

  it.fails('R-01 未来时间的日期串在 UTC+8 凌晨应显示本地日期（修复后转正）', () => {
    // now=2026-10-01T17:00Z（=10-02 01:00 UTC+8），消息时间 10-01T18:00Z → 本地 10-02
    expect(formatRelativeTime('2026-10-01T18:00:00Z', Date.parse('2026-10-01T17:00:00Z'))).toBe('2026-10-02')
  })
})
