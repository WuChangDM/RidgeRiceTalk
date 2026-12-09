// T4 通知与未读治理 —— 通知判定纯函数用例。
//
// ⚠️ 环境限制（见任务说明）：NAS 映射盘 realpath 问题导致本仓库 vitest 整体不可用，
// 本用例已按可运行标准编写，待环境修复后执行 `npx vitest run src/test/notificationPolicy.test.ts`。
// 硬验收以 `npx tsc --noEmit` 为准。
import { describe, it, expect } from 'vitest'
import {
  shouldNotifyChannelMessage,
  shouldNotifyMention,
  hasMentionForUser,
  previewForNotification,
  isChannelMuted,
  computeBadgeCount,
  loadNotifySettings,
} from '../renderer/lib/notificationPolicy'

const base = {
  isSelf: false,
  windowFocused: false,
  preference: 'all' as const,
  channelMuted: false,
  isMention: false,
}

describe('shouldNotifyChannelMessage', () => {
  it('普通消息 + 偏好 all + 未静音 + 失焦 → 弹', () => {
    expect(shouldNotifyChannelMessage(base)).toBe(true)
  })

  it('自己发的消息不弹', () => {
    expect(shouldNotifyChannelMessage({ ...base, isSelf: true })).toBe(false)
  })

  it('窗口聚焦时不弹（用户正在看）', () => {
    expect(shouldNotifyChannelMessage({ ...base, windowFocused: true })).toBe(false)
  })

  it('偏好「仅提及」时普通消息不弹', () => {
    expect(shouldNotifyChannelMessage({ ...base, preference: 'mentions' })).toBe(false)
  })

  it('偏好「仅提及」时提及消息弹', () => {
    expect(shouldNotifyChannelMessage({ ...base, preference: 'mentions', isMention: true })).toBe(true)
  })

  it('静音频道不弹——含提及也不弹（Discord muted 语义）', () => {
    expect(shouldNotifyChannelMessage({ ...base, channelMuted: true })).toBe(false)
    expect(shouldNotifyChannelMessage({ ...base, channelMuted: true, isMention: true })).toBe(false)
    expect(shouldNotifyChannelMessage({ ...base, channelMuted: true, isMention: true, preference: 'mentions' })).toBe(false)
  })
})

describe('shouldNotifyMention', () => {
  it('失焦 + 未静音 → 弹（偏好维度不拦截 mention）', () => {
    expect(shouldNotifyMention({ isSelf: false, windowFocused: false, channelMuted: false })).toBe(true)
  })
  it('聚焦不弹', () => {
    expect(shouldNotifyMention({ isSelf: false, windowFocused: true, channelMuted: false })).toBe(false)
  })
  it('静音频道不弹', () => {
    expect(shouldNotifyMention({ isSelf: false, windowFocused: false, channelMuted: true })).toBe(false)
  })
  it('自己不弹', () => {
    expect(shouldNotifyMention({ isSelf: true, windowFocused: false, channelMuted: false })).toBe(false)
  })
})

describe('hasMentionForUser', () => {
  it('识别 <@user_x> 与 <@!user_x> 两种 token', () => {
    expect(hasMentionForUser('你好 <@user_123>', 'user_123')).toBe(true)
    expect(hasMentionForUser('你好 <@!user_123>', 'user_123')).toBe(true)
  })
  it('不误伤相似 ID', () => {
    expect(hasMentionForUser('<@user_1234>', 'user_123')).toBe(false)
  })
  it('空内容/空用户返回 false', () => {
    expect(hasMentionForUser(undefined, 'user_1')).toBe(false)
    expect(hasMentionForUser('hi', undefined)).toBe(false)
    expect(hasMentionForUser('', 'user_1')).toBe(false)
  })
})

describe('previewForNotification', () => {
  it('mention token 折叠为 @成员', () => {
    expect(previewForNotification('叫一下 <@user_abc> 来看')).toBe('叫一下 @成员 来看')
  })
  it('超长截断带省略号', () => {
    const long = 'a'.repeat(100)
    expect(previewForNotification(long, 80)).toHaveLength(81)
    expect(previewForNotification(long, 80).endsWith('…')).toBe(true)
  })
  it('空内容返回空串', () => {
    expect(previewForNotification(null)).toBe('')
  })
})

describe('isChannelMuted', () => {
  const NOW = 1_700_000_000_000
  it('无记录 → 未静音', () => {
    expect(isChannelMuted({}, 'ch_1', NOW)).toBe(false)
    expect(isChannelMuted({ ch_1: null }, undefined, NOW)).toBe(false)
  })
  it('null → 永久静音', () => {
    expect(isChannelMuted({ ch_1: null }, 'ch_1', NOW)).toBe(true)
  })
  it('未到期 → 静音；已过期 → 未静音', () => {
    expect(isChannelMuted({ ch_1: new Date(NOW + 60_000).toISOString() }, 'ch_1', NOW)).toBe(true)
    expect(isChannelMuted({ ch_1: new Date(NOW - 60_000).toISOString() }, 'ch_1', NOW)).toBe(false)
  })
  it('解析失败按永久静音（保守尊重用户意图）', () => {
    expect(isChannelMuted({ ch_1: 'not-a-date' }, 'ch_1', NOW)).toBe(true)
  })
})

describe('computeBadgeCount', () => {
  const NOW = 1_700_000_000_000
  const future = new Date(NOW + 60_000).toISOString()
  const past = new Date(NOW - 60_000).toISOString()
  const unreadMap = {
    ch_1: { unread: 3, mentions: 1 },   // 正常计入
    ch_2: { unread: 5, mentions: 0 },   // 静音（永久）→ 不计
    ch_3: { unread: 7, mentions: 0 },   // 限时尚未到期 → 不计
    ch_4: { unread: 9, mentions: 0 },   // 限期已过期 → 计入
    ch_5: { unread: 2, mentions: 0 },   // 活动频道 → 不计
  }
  const mutes = { ch_2: null, ch_3: future, ch_4: past }

  it('按「排除静音/活动频道，只算 unread（mentions 为子集不双计）」汇总', () => {
    expect(computeBadgeCount(unreadMap, mutes, 'ch_5', NOW)).toBe(3 + 9)
  })
  it('空未读 → 0', () => {
    expect(computeBadgeCount({}, mutes, null, NOW)).toBe(0)
  })
  it('负值防御为 0', () => {
    expect(computeBadgeCount({ ch_x: { unread: -5 } }, {}, null, NOW)).toBe(0)
  })
})

describe('loadNotifySettings', () => {
  it('无存储/非法 JSON 回退默认偏好 all', () => {
    // 测试环境无 localStorage：ReferenceError 被 catch，回退默认值
    expect(loadNotifySettings()).toEqual({ notifyMode: 'all' })
  })
})
