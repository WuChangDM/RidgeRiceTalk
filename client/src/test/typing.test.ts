// T9/审计 N10 —— typing 指示器纯逻辑用例（发送防抖 / 超时清理 / 自己过滤 / 文案拼装）。
// 服务端协议：入站 typing{channelId}，出站 typing{userId, channelId}（BroadcastToChannel 定向），
// 无「停止输入」事件，指示器靠 5s 超时自然消失。
import { describe, it, expect } from 'vitest'
import {
  TYPING_SEND_DEBOUNCE_MS,
  TYPING_DISPLAY_TIMEOUT_MS,
  shouldSendTyping,
  pruneTypers,
  filterSelfTyping,
  formatTypingLabel,
} from '../renderer/lib/typing'

describe('常量契约', () => {
  it('显示超时必须大于发送防抖窗口（否则持续输入也会闪烁消失）', () => {
    expect(TYPING_SEND_DEBOUNCE_MS).toBe(3000)
    expect(TYPING_DISPLAY_TIMEOUT_MS).toBeGreaterThan(TYPING_SEND_DEBOUNCE_MS)
    expect(TYPING_DISPLAY_TIMEOUT_MS).toBe(5000)
  })
})

describe('shouldSendTyping（发送防抖）', () => {
  it('从未发过 → 发', () => {
    expect(shouldSendTyping(null, 1000)).toBe(true)
  })

  it('距上次发送不足 3s → 不发', () => {
    expect(shouldSendTyping(1000, 1000 + TYPING_SEND_DEBOUNCE_MS - 1)).toBe(false)
  })

  it('恰好 3s → 发', () => {
    expect(shouldSendTyping(1000, 1000 + TYPING_SEND_DEBOUNCE_MS)).toBe(true)
  })

  it('远超 3s → 发', () => {
    expect(shouldSendTyping(1000, 1000 + 60_000)).toBe(true)
  })
})

describe('pruneTypers（5s 超时自然消失）', () => {
  const t0 = 10_000

  it('未超时的保留，超时的剔除', () => {
    const map = { alice: t0, bob: t0 - 4_999 }
    // now-alice=4_999 < 5s 保留；now-bob=9_998 ≥ 5s 剔除
    const next = pruneTypers(map, t0 + 4_999)
    expect(next).toEqual({ alice: t0 })
  })

  it('恰好到达超时阈值即剔除（now - at >= timeout 消失）', () => {
    const map = { alice: t0 }
    expect(pruneTypers(map, t0 + TYPING_DISPLAY_TIMEOUT_MS - 1)).toEqual({ alice: t0 })
    expect(pruneTypers(map, t0 + TYPING_DISPLAY_TIMEOUT_MS)).toEqual({})
  })

  it('空表返回空表，且不修改入参', () => {
    const map: Record<string, number> = {}
    expect(pruneTypers(map, t0)).toEqual({})
    const src = { alice: t0 }
    pruneTypers(src, t0 + 10_000)
    expect(src).toEqual({ alice: t0 })
  })

  it('续发（时间戳更新）会刷新存活期', () => {
    const map = { alice: t0 }
    const refreshed = { ...map, alice: t0 + 4_000 }
    expect(pruneTypers(refreshed, t0 + 8_000)).toEqual({ alice: t0 + 4_000 })
  })
})

describe('filterSelfTyping（自己的事件不显示）', () => {
  it('排除自己，保留他人', () => {
    expect(filterSelfTyping(['me', 'alice', 'bob'], 'me')).toEqual(['alice', 'bob'])
  })

  it('全是自己 → 空数组', () => {
    expect(filterSelfTyping(['me'], 'me')).toEqual([])
  })

  it('无登录用户（selfId 为空）不过滤', () => {
    expect(filterSelfTyping(['alice'], null)).toEqual(['alice'])
  })
})

describe('formatTypingLabel（指示器文案）', () => {
  const resolveName = (id: string) => (id === 'u1' ? '张三' : id === 'u2' ? '李四' : '王五')

  it('无人输入 → null（不渲染）', () => {
    expect(formatTypingLabel([], resolveName)).toBeNull()
  })

  it('单人 → 显示名字', () => {
    expect(formatTypingLabel(['u1'], resolveName)).toBe('张三 正在输入…')
  })

  it('多人 → 显示数量', () => {
    expect(formatTypingLabel(['u1', 'u2'], resolveName)).toBe('2 人正在输入…')
    expect(formatTypingLabel(['u1', 'u2', 'u3'], resolveName)).toBe('3 人正在输入…')
  })
})
