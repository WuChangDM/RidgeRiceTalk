// T9/审计 N10 —— typingStore 行为用例（markTyping 超时清理 / prune 无变化不触发重渲染）。
import { describe, it, expect, beforeEach } from 'vitest'
import { useTypingStore } from '../renderer/stores/typing/typingStore'

const CH = 'ch-typing-test'

beforeEach(() => {
  useTypingStore.setState({ typingByChannel: {} })
})

describe('typingStore', () => {
  it('markTyping 写入输入者并更新时间戳', () => {
    useTypingStore.getState().markTyping(CH, 'alice', 1_000)
    useTypingStore.getState().markTyping(CH, 'alice', 2_000)
    expect(useTypingStore.getState().typingByChannel[CH]).toEqual({ alice: 2_000 })
  })

  it('markTyping 写入前清理该频道已超时的旧记录', () => {
    useTypingStore.getState().markTyping(CH, 'alice', 10_000)
    useTypingStore.getState().markTyping(CH, 'bob', 14_000)
    // now=15_000：alice 已停发 5s（超时），bob 仍在窗口内 → 只保留 bob 与新写入者
    useTypingStore.getState().markTyping(CH, 'carol', 15_000)
    expect(Object.keys(useTypingStore.getState().typingByChannel[CH]).sort()).toEqual(['bob', 'carol'])
  })

  it('prune 剔除所有频道的超时记录（保留空表，selector 视为无输入）', () => {
    useTypingStore.getState().markTyping(CH, 'alice', 10_000)
    useTypingStore.getState().markTyping('ch-other', 'bob', 26_000)
    // now=30_000：alice 超时（20s 未续发），bob 仍在窗口内（4s）
    useTypingStore.getState().prune(30_000)
    expect(useTypingStore.getState().typingByChannel[CH]).toEqual({})
    expect(useTypingStore.getState().typingByChannel['ch-other']).toEqual({ bob: 26_000 })
  })

  it('prune 无变化时不产生新 state（不触发订阅者重渲染）', () => {
    useTypingStore.getState().markTyping(CH, 'alice', 10_000)
    const before = useTypingStore.getState().typingByChannel
    useTypingStore.getState().prune(11_000)
    expect(useTypingStore.getState().typingByChannel).toBe(before)
  })

  it('clearChannel 清空指定频道且不影响其他频道', () => {
    useTypingStore.getState().markTyping(CH, 'alice', 1_000)
    useTypingStore.getState().markTyping('ch-other', 'bob', 1_000)
    useTypingStore.getState().clearChannel(CH)
    expect(useTypingStore.getState().typingByChannel[CH]).toBeUndefined()
    expect(useTypingStore.getState().typingByChannel['ch-other']).toEqual({ bob: 1_000 })
  })
})
