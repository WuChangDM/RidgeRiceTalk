import { describe, it, expect } from 'vitest'
import {
  isNotificationUnread,
  mergeNotifications,
  notificationTimeLabel,
  notificationTypeLabel,
  notificationTypeTone,
} from '@lib/notifications'

// 1.9.4 task-118 通知中心展示层纯函数。

const n = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  type: 'mention',
  title: id,
  body: '',
  readAt: null,
  createdAt: '2026-10-31T08:00:00Z',
  ...over,
}) as any

describe('notifications 展示层 helper', () => {
  it('类型 → 中文标签与 tone，未知类型回落', () => {
    expect(notificationTypeLabel('mention')).toBe('提及')
    expect(notificationTypeLabel('dm')).toBe('私信')
    expect(notificationTypeLabel('invite')).toBe('邀请')
    expect(notificationTypeLabel('system')).toBe('系统')
    expect(notificationTypeLabel('whatever')).toBe('通知')
    expect(notificationTypeTone('dm')).toBe('dm')
    expect(notificationTypeTone('whatever')).toBe('neutral')
  })

  it('分页合并按 id 去重且保持「旧页在前、新页在后」的顺序', () => {
    const merged = mergeNotifications([n('a'), n('b')], [n('b'), n('c')])
    expect(merged.map((x) => x.id)).toEqual(['a', 'b', 'c'])
  })

  it('合并时跳过缺 id 的脏数据', () => {
    const merged = mergeNotifications([n('a')], [{ ...n('x'), id: '' } as any])
    expect(merged.map((x) => x.id)).toEqual(['a'])
  })

  it('相对时间：刚刚 / 分钟 / 小时 / 昨天 / 月日', () => {
    const now = Date.parse('2026-10-31T12:00:00Z')
    expect(notificationTimeLabel('2026-10-31T11:59:30Z', now)).toBe('刚刚')
    expect(notificationTimeLabel('2026-10-31T11:40:00Z', now)).toBe('20 分钟前')
    expect(notificationTimeLabel('2026-10-31T09:00:00Z', now)).toBe('3 小时前')
    expect(notificationTimeLabel('2026-10-30T09:00:00Z', now)).toBe('昨天')
    expect(notificationTimeLabel('2026-10-01T09:00:00Z', now)).toBe('10-01')
    expect(notificationTimeLabel('2025-10-01T09:00:00Z', now)).toBe('2025-10-01')
    expect(notificationTimeLabel('')).toBe('')
    expect(notificationTimeLabel('not-a-date')).toBe('')
  })

  it('readAt 为空即未读', () => {
    expect(isNotificationUnread(n('a'))).toBe(true)
    expect(isNotificationUnread(n('b', { readAt: '2026-10-31T09:00:00Z' }))).toBe(false)
  })
})
