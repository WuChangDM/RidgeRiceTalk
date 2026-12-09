import { describe, it, expect } from 'vitest'
import { getGroupMeta, getDateDividerLabel } from '@lib/messageGrouping'

/**
 * B3 同人分组 + 日期分隔（U16/U15，DES-20261002-01 §4.2）：
 * 分组规则各分支 + 日期分隔条标签。
 */

const NOW = new Date('2026-10-02T12:00:00')

// 服务端 createdAt 口径（ISO UTC 串）
const at = (iso: string) => ({ userId: 'u1', createdAt: iso })

describe('getGroupMeta 分组规则', () => {
  it('首条消息（prev=null）：不分组、插日期条', () => {
    const meta = getGroupMeta(null, at('2026-10-02T11:00:00Z'), { now: NOW })
    expect(meta.grouped).toBe(false)
    expect(meta.dateDivider).toBeTruthy()
  })

  it('同作者 + 同日 + 间隔<5min → grouped', () => {
    const meta = getGroupMeta(
      at('2026-10-02T11:00:00Z'),
      at('2026-10-02T11:03:00Z'),
      { now: NOW }
    )
    expect(meta.grouped).toBe(true)
    expect(meta.dateDivider).toBeNull() // 同日无日期条
  })

  it('不同作者不分组（同人分组语义）', () => {
    const meta = getGroupMeta(
      { userId: 'u1', createdAt: '2026-10-02T11:00:00Z' },
      { userId: 'u2', createdAt: '2026-10-02T11:01:00Z' },
      { now: NOW }
    )
    expect(meta.grouped).toBe(false)
  })

  it('间隔≥5min 不分组', () => {
    const meta = getGroupMeta(
      at('2026-10-02T11:00:00Z'),
      at('2026-10-02T11:05:00Z'),
      { now: NOW }
    )
    expect(meta.grouped).toBe(false)
  })

  it('同作者跨自然日不分组 + 插日期条（自然日按本地时区划分：UTC+8 下 10-01T15:00Z=本地10-01 23:00 → 10-01T16:00Z=本地10-02 00:00）', () => {
    const meta = getGroupMeta(
      at('2026-10-01T15:00:00Z'),
      at('2026-10-01T16:00:00Z'),
      { now: NOW }
    )
    expect(meta.grouped).toBe(false)
    expect(meta.dateDivider).toBe('今天')
  })

  it('前条 failed 不分组（失败条目始终独立成组）', () => {
    const meta = getGroupMeta(
      { userId: 'u1', createdAt: '2026-10-02T11:00:00Z', status: 'failed' },
      at('2026-10-02T11:01:00Z'),
      { now: NOW }
    )
    expect(meta.grouped).toBe(false)
  })

  it('当前条 failed 不分组（红叹号动作需要完整行头）', () => {
    const meta = getGroupMeta(
      at('2026-10-02T11:00:00Z'),
      { userId: 'u1', createdAt: '2026-10-02T11:01:00Z', status: 'failed' },
      { now: NOW }
    )
    expect(meta.grouped).toBe(false)
  })

  it('未读分隔条优先：打断分组且不重复插日期条（本地时区真跨日）', () => {
    const meta = getGroupMeta(
      at('2026-10-01T15:00:00Z'),
      at('2026-10-01T16:00:00Z'),
      { now: NOW, unreadDividerBefore: true }
    )
    expect(meta.grouped).toBe(false)
    expect(meta.dateDivider).toBeNull() // 未读条已占位，日期条不重复插
  })

  it('间隔为负（乱序/时钟回拨）保守不分组', () => {
    const meta = getGroupMeta(
      at('2026-10-02T11:05:00Z'),
      at('2026-10-02T11:00:00Z'),
      { now: NOW }
    )
    expect(meta.grouped).toBe(false)
  })
})

describe('getDateDividerLabel 日期条标签', () => {
  it('今天', () => {
    expect(getDateDividerLabel('2026-10-02T03:00:00Z', NOW)).toBe('今天')
  })

  it('昨天', () => {
    expect(getDateDividerLabel('2026-10-01T03:00:00Z', NOW)).toBe('昨天')
  })

  it('今年内更早：M月D日 周X', () => {
    expect(getDateDividerLabel('2026-09-25T03:00:00Z', NOW)).toBe('9月25日 周五')
  })

  it('跨年：YYYY年M月D日', () => {
    expect(getDateDividerLabel('2025-12-31T03:00:00Z', NOW)).toBe('2025年12月31日')
  })

  it('非法时间串返回空标签（调用方不渲染空分隔条）', () => {
    expect(getDateDividerLabel('not-a-date', NOW)).toBe('')
  })
})
