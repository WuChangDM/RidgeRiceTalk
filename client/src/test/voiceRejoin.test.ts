// M5 D3（task-51）：语音断线自动回房控制器单测。
//
// 覆盖 Lead 2026-11-05 17:24 六项修正：
//   A 退避 7 次 [2s,5s,10s,20s,30s,30s,30s] 覆盖 90s 断网（第 6 次约 97s 命中）
//   B 重连尝试中同频道再次 Disconnected → 记为本次失败并继续退避（不重启/不清零）
//   D 每次尝试前重读上下文：auth/切服取消；online 唤醒=立即尝试+重置退避+清定时器
//   E 监听器/定时器在成功/耗尽/取消后全部移除，且不重复注册

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createVoiceRejoinController,
  shouldAutoRejoin,
  VOICE_REJOIN_DELAYS_MS,
  VOICE_REJOIN_MAX_ATTEMPTS,
  type VoiceRejoinContext,
  type VoiceRejoinState,
} from '@lib/voiceRejoin'

interface Harness {
  controller: ReturnType<typeof createVoiceRejoinController>
  join: ReturnType<typeof vi.fn>
  delays: number[]
  context: VoiceRejoinContext
  restored: VoiceRejoinState[]
  failed: { state: VoiceRejoinState; error: unknown }[]
  exhausted: VoiceRejoinState[]
  cancelled: { reason: string; state: VoiceRejoinState }[]
  attemptStates: VoiceRejoinState[]
}

function createHarness(overrides: Partial<VoiceRejoinContext> = {}): Harness {
  const delays: number[] = []
  const restored: VoiceRejoinState[] = []
  const failed: { state: VoiceRejoinState; error: unknown }[] = []
  const exhausted: VoiceRejoinState[] = []
  const cancelled: { reason: string; state: VoiceRejoinState }[] = []
  const attemptStates: VoiceRejoinState[] = []
  const context: VoiceRejoinContext = {
    isAuthenticated: true,
    serverUrl: 'http://127.0.0.1:18080',
    ...overrides,
  }
  const join = vi.fn(async () => undefined)
  const controller = createVoiceRejoinController({
    getContext: () => context,
    join: join as unknown as (channelId: string) => Promise<void>,
    onAttemptStart: (state) => attemptStates.push(state),
    onAttemptFailed: (state, error) => failed.push({ state, error }),
    onRestored: (state) => restored.push(state),
    onExhausted: (state) => exhausted.push(state),
    onCancelled: (reason, state) => cancelled.push({ reason, state }),
    setTimeoutImpl: (fn, ms) => {
      delays.push(ms)
      return globalThis.setTimeout(fn, ms)
    },
    clearTimeoutImpl: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    eventTarget: window,
  })
  return { controller, join, delays, context, restored, failed, exhausted, cancelled, attemptStates }
}

async function flushPromises(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('shouldAutoRejoin', () => {
  const base = { channelId: 'ch-1' } as const

  it('仅 network 类才自动回房', () => {
    expect(shouldAutoRejoin({ ...base, category: 'network' })).toBe(true)
    expect(shouldAutoRejoin({ ...base, category: 'kick' })).toBe(false)
    expect(shouldAutoRejoin({ ...base, category: 'server-shutdown' })).toBe(false)
    expect(shouldAutoRejoin({ ...base, category: 'self' })).toBe(false)
  })

  it('无频道上下文不恢复', () => {
    expect(shouldAutoRejoin({ ...base, channelId: null, category: 'network' })).toBe(false)
    expect(shouldAutoRejoin({ ...base, channelId: '', category: 'network' })).toBe(false)
  })
})

describe('voiceRejoin controller', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('start 后按第一个退避 2s 发起尝试，成功后 onRestored 且 active=false', async () => {
    const h = createHarness()
    h.controller.start('ch-1', 'network')
    expect(h.join).not.toHaveBeenCalled()
    expect(h.delays).toEqual([VOICE_REJOIN_DELAYS_MS[0]])

    await vi.advanceTimersByTimeAsync(VOICE_REJOIN_DELAYS_MS[0])
    await flushPromises()

    expect(h.join).toHaveBeenCalledTimes(1)
    expect(h.join).toHaveBeenCalledWith('ch-1')
    expect(h.restored).toHaveLength(1)
    expect(h.restored[0].attempts).toBe(1)
    expect(h.controller.isActive()).toBe(false)
    expect(h.controller.state()).toBeNull()
  })

  it('A：7 次失败后耗尽，退避序列为 [2,5,10,20,30,30,30] 秒', async () => {
    const h = createHarness()
    h.join.mockRejectedValue(new Error('still offline'))
    h.controller.start('ch-1', 'network')

    // 第 1 次
    await vi.advanceTimersByTimeAsync(2000)
    // 依次推进剩余退避
    const expected = [5000, 10000, 20000, 30000, 30000, 30000]
    for (const delay of expected) {
      await vi.advanceTimersByTimeAsync(delay)
      await flushPromises()
    }
    await flushPromises()

    expect(h.join).toHaveBeenCalledTimes(VOICE_REJOIN_MAX_ATTEMPTS)
    expect(h.exhausted).toHaveLength(1)
    expect(h.exhausted[0].attempts).toBe(VOICE_REJOIN_MAX_ATTEMPTS)
    expect(h.controller.isActive()).toBe(false)
    // 耗尽后继续推进时间不应再有尝试
    await vi.advanceTimersByTimeAsync(120000)
    expect(h.join).toHaveBeenCalledTimes(VOICE_REJOIN_MAX_ATTEMPTS)
  })

  it('A：90s 断网恢复——第 6 次尝试（约 97s）成功', async () => {
    const h = createHarness()
    for (let i = 0; i < 5; i += 1) h.join.mockRejectedValueOnce(new Error('offline'))
    h.join.mockResolvedValueOnce(undefined)
    h.controller.start('ch-1', 'network')

    // 推进到第 6 次尝试：2+5+10+20+30+30 = 97s
    await vi.advanceTimersByTimeAsync(2000)
    await vi.advanceTimersByTimeAsync(5000)
    await vi.advanceTimersByTimeAsync(10000)
    await vi.advanceTimersByTimeAsync(20000)
    await vi.advanceTimersByTimeAsync(30000)
    await vi.advanceTimersByTimeAsync(30000)
    await flushPromises()

    expect(h.join).toHaveBeenCalledTimes(6)
    expect(h.restored).toHaveLength(1)
    expect(h.restored[0].attempts).toBe(6)
    expect(h.exhausted).toHaveLength(0)
  })

  it('B：重连进行中同频道再次 Disconnected 记为本次失败并继续退避（不重启/不清零）', async () => {
    const h = createHarness()
    const releaseRef: { fn: null | (() => void) } = { fn: null }
    h.join.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          releaseRef.fn = () => reject(new Error('join disconnected'))
        }),
    )
    h.controller.start('ch-1', 'network')
    await vi.advanceTimersByTimeAsync(2000)
    await flushPromises()
    expect(h.join).toHaveBeenCalledTimes(1)

    // 重连尝试进行中收到同频道 Disconnected → 消费为本次失败
    expect(h.controller.noteDisconnected('ch-1')).toBe(true)
    expect(h.failed).toHaveLength(1)
    expect(h.attemptStates.map((s) => s.attempts)).toEqual([1])

    // 旧 join promise 稍后 reject，不得再计一次失败/重启
    releaseRef.fn?.()
    await flushPromises()
    expect(h.failed).toHaveLength(1)
    expect(h.join).toHaveBeenCalledTimes(1)

    // 继续按下一个退避（5s）发起第 2 次尝试
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()
    expect(h.join).toHaveBeenCalledTimes(2)
  })

  it('B：非当前频道/非进行中的 Disconnected 不被消费', async () => {
    const h = createHarness()
    h.controller.start('ch-1', 'network')
    expect(h.controller.noteDisconnected('ch-2')).toBe(false)
    expect(h.controller.noteDisconnected('ch-1')).toBe(false) // 尚未发起尝试
    await vi.advanceTimersByTimeAsync(2000)
    await flushPromises()
    expect(h.join).toHaveBeenCalledTimes(1)
    expect(h.controller.noteDisconnected('ch-2')).toBe(false)
  })

  it('D：每次尝试前重读上下文——未登录取消 auth 且不调用 join', async () => {
    const h = createHarness({ isAuthenticated: false })
    h.controller.start('ch-1', 'network')
    await vi.advanceTimersByTimeAsync(2000)
    await flushPromises()
    expect(h.join).not.toHaveBeenCalled()
    expect(h.cancelled).toEqual([expect.objectContaining({ reason: 'auth' })])
    expect(h.controller.isActive()).toBe(false)
  })

  it('D：服务器切换取消（switch-server）', async () => {
    const h = createHarness()
    h.controller.start('ch-1', 'network')
    h.context.serverUrl = 'http://10.0.0.2:18080'
    await vi.advanceTimersByTimeAsync(2000)
    await flushPromises()
    expect(h.join).not.toHaveBeenCalled()
    expect(h.cancelled[0]?.reason).toBe('switch-server')
  })

  it('D：online 唤醒立即尝试、重置退避索引并清当前定时器', async () => {
    const h = createHarness()
    h.join.mockRejectedValue(new Error('offline'))
    h.controller.start('ch-1', 'network')
    // 第 1 次尝试失败后，下一次应等 5s
    await vi.advanceTimersByTimeAsync(2000)
    await flushPromises()
    expect(h.join).toHaveBeenCalledTimes(1)

    // 只推进 1s（还没到 5s），触发 online：立即尝试
    await vi.advanceTimersByTimeAsync(1000)
    window.dispatchEvent(new Event('online'))
    await flushPromises()
    expect(h.join).toHaveBeenCalledTimes(2)

    // online 触发的尝试失败后，退避索引已重置 → 下一次等待 2s（而非 10s）
    await vi.advanceTimersByTimeAsync(2000)
    await flushPromises()
    expect(h.join).toHaveBeenCalledTimes(3)
  })

  it('D/E：rrt:ws-online 同样唤醒；成功后监听器移除不再触发', async () => {
    const h = createHarness()
    h.controller.start('ch-1', 'network')
    await vi.advanceTimersByTimeAsync(2000)
    await flushPromises()
    expect(h.join).toHaveBeenCalledTimes(1)
    expect(h.restored).toHaveLength(1)

    // 已 settled：再派发事件不应发起新尝试（监听器已移除）
    window.dispatchEvent(new CustomEvent('rrt:ws-online'))
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(120000)
    expect(h.join).toHaveBeenCalledTimes(1)
  })

  it('E：cancel 清定时器/移除监听，之后推进时间不再有尝试', async () => {
    const h = createHarness()
    h.controller.start('ch-1', 'network')
    h.controller.cancel('manual')
    expect(h.controller.isActive()).toBe(false)
    expect(h.cancelled[0]?.reason).toBe('manual')

    await vi.advanceTimersByTimeAsync(120000)
    window.dispatchEvent(new Event('online'))
    await flushPromises()
    expect(h.join).not.toHaveBeenCalled()
  })

  it('E：重复 start 同频道不重置计数、不重复注册监听', async () => {
    const h = createHarness()
    h.join.mockRejectedValue(new Error('offline'))
    h.controller.start('ch-1', 'network')
    await vi.advanceTimersByTimeAsync(2000)
    await flushPromises()
    expect(h.join).toHaveBeenCalledTimes(1)

    h.controller.start('ch-1', 'network') // 重入保护：忽略
    expect(h.controller.state()?.attempts).toBe(1)

    // 监听器只有一个：online 只触发一次尝试
    await vi.advanceTimersByTimeAsync(1000)
    window.dispatchEvent(new Event('online'))
    await flushPromises()
    expect(h.join).toHaveBeenCalledTimes(2)
  })

  it('切频道 start 会取消旧重连并重新开始', async () => {
    const h = createHarness()
    h.controller.start('ch-1', 'network')
    h.controller.start('ch-2', 'network')
    expect(h.cancelled[0]?.reason).toBe('switch-channel')
    expect(h.controller.state()?.channelId).toBe('ch-2')
    await vi.advanceTimersByTimeAsync(2000)
    await flushPromises()
    expect(h.join).toHaveBeenCalledWith('ch-2')
  })

  it('state() 暴露 attempts/maxAttempts/channelId；dispose 取消', async () => {
    const h = createHarness()
    h.controller.start('ch-1', 'network')
    expect(h.controller.state()).toEqual({
      active: true,
      channelId: 'ch-1',
      attempts: 0,
      maxAttempts: VOICE_REJOIN_MAX_ATTEMPTS,
      reason: 'network',
    })
    h.controller.dispose()
    expect(h.cancelled[0]?.reason).toBe('dispose')
  })
})
