import { describe, expect, it, vi } from 'vitest'
import { syncBotChannelSubscription } from '../renderer/lib/botSubscription'

describe('syncBotChannelSubscription', () => {
  it('连接打开后订阅当前 Bot 频道', () => {
    const send = vi.fn()
    const ref = { current: null as string | null }

    const subscribed = syncBotChannelSubscription(
      { readyState: WebSocket.OPEN, send },
      'voice-1',
      ref,
    )

    expect(subscribed).toBe(true)
    expect(ref.current).toBe('voice-1')
    expect(send).toHaveBeenCalledWith(JSON.stringify({
      type: 'subscribe',
      payload: { channelId: 'voice-1' },
    }))
  })

  it('切换频道时退订旧频道再订阅新频道', () => {
    const send = vi.fn()
    const ref = { current: 'voice-1' as string | null }

    syncBotChannelSubscription(
      { readyState: WebSocket.OPEN, send },
      'voice-2',
      ref,
    )

    expect(send.mock.calls.map(([message]) => JSON.parse(message))).toEqual([
      { type: 'unsubscribe', payload: { channelId: 'voice-1' } },
      { type: 'subscribe', payload: { channelId: 'voice-2' } },
    ])
    expect(ref.current).toBe('voice-2')
  })

  it('连接尚未打开时不写入已订阅引用', () => {
    const send = vi.fn()
    const ref = { current: null as string | null }

    expect(syncBotChannelSubscription(
      { readyState: WebSocket.CONNECTING, send },
      'voice-1',
      ref,
    )).toBe(false)
    expect(ref.current).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })
})
