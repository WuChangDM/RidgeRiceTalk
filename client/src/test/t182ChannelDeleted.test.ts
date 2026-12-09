import { beforeEach, describe, expect, it, vi } from 'vitest'
import { planChannelDeleted } from '@lib/channelDeleted'
import { handleChannelDeletedEvent } from '@lib/channelDeletedHandler'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMessageStore } from '@stores/message/messageStore'
import { useVoiceStore } from '@stores/voice/voiceStore'
import { useUIStore } from '@stores/ui/uiStore'
import type { Channel } from '@stores/types'

// H3（task-186）：`channel_deleted` 消费。服务端事件形状见 internal/channel/handler.go
// BroadcastChannelDeleted（commit 101c9e1）：{channelId,spaceId,name,type}。

const channel = (id: string, name: string, position = 0): Channel => ({
  id,
  name,
  type: 'text',
  position,
  isPrivate: false,
})

const CHANNELS = [channel('general', '综合'), channel('random', '随便聊聊', 1), channel('voice-1', '开黑', 2)]

const resetStores = () => {
  useChannelStore.setState({ channels: CHANNELS, activeChannelId: 'general', pinnedMessages: { general: ['m1'] } })
  useVoiceStore.setState({ voiceChannelId: null, isInVoiceRoom: false })
  useUIStore.setState({ toasts: [] })
}

describe('planChannelDeleted（纯规划）', () => {
  it('删除当前频道 → 标记 wasActive 并切到列表首项', () => {
    const plan = planChannelDeleted({
      payload: { channelId: 'general', spaceId: 'sp1', name: '综合' },
      channels: CHANNELS,
      activeChannelId: 'general',
      voiceChannelId: null,
    })
    expect(plan).toMatchObject({ removed: true, channelId: 'general', wasActive: true, wasInVoice: false })
    expect(plan.nextActiveChannelId).toBe('random')
  })

  it('删除非当前频道 → 选中态不变；不在该频道语音 → 不触发离开', () => {
    const plan = planChannelDeleted({
      payload: { channelId: 'random' },
      channels: CHANNELS,
      activeChannelId: 'general',
      voiceChannelId: 'voice-1',
    })
    expect(plan).toMatchObject({ removed: true, wasActive: false, wasInVoice: false })
    expect(plan.nextActiveChannelId).toBe('general')
  })

  it('正在被删频道的语音里 → wasInVoice=true（需要 leaveVoice）', () => {
    const plan = planChannelDeleted({
      payload: { channelId: 'voice-1' },
      channels: CHANNELS,
      activeChannelId: 'voice-1',
      voiceChannelId: 'voice-1',
    })
    expect(plan).toMatchObject({ removed: true, wasActive: true, wasInVoice: true })
  })

  it('幂等：未知频道 / 缺 channelId / 重复事件 → removed=false 且不动选中态', () => {
    const unknown = planChannelDeleted({
      payload: { channelId: 'gone' },
      channels: CHANNELS,
      activeChannelId: 'general',
      voiceChannelId: null,
    })
    expect(unknown.removed).toBe(false)
    const missing = planChannelDeleted({ payload: {}, channels: CHANNELS, activeChannelId: 'general', voiceChannelId: null })
    expect(missing.removed).toBe(false)
  })

  it('最后一个频道被删 → nextActiveChannelId=null（空态）', () => {
    const plan = planChannelDeleted({
      payload: { channelId: 'only' },
      channels: [channel('only', '唯一')],
      activeChannelId: 'only',
      voiceChannelId: null,
    })
    expect(plan).toMatchObject({ removed: true, wasActive: true, nextActiveChannelId: null })
  })
})

describe('ensureActiveChannel（自己删除当前频道后的兜底）', () => {
  beforeEach(() => { resetStores() })

  it('选中频道已不在列表 → 切到列表首项', () => {
    useChannelStore.setState({ channels: CHANNELS.filter(c => c.id !== 'general'), activeChannelId: 'general' })
    useChannelStore.getState().ensureActiveChannel()
    expect(useChannelStore.getState().activeChannelId).toBe('random')
  })

  it('选中频道仍在列表 → 不动', () => {
    useChannelStore.getState().ensureActiveChannel()
    expect(useChannelStore.getState().activeChannelId).toBe('general')
  })

  it('列表为空 → 置 null', () => {
    useChannelStore.setState({ channels: [], activeChannelId: 'general' })
    useChannelStore.getState().ensureActiveChannel()
    expect(useChannelStore.getState().activeChannelId).toBeNull()
  })
})

describe('handleChannelDeletedEvent（副作用编排）', () => {
  beforeEach(() => {
    resetStores()
    vi.restoreAllMocks()
  })

  it('当前频道被删：移除列表项、清消息缓存、切到首项、toast', () => {
    const clearMessages = vi.spyOn(useMessageStore.getState(), 'clearChannelMessages').mockImplementation(() => {})
    const result = handleChannelDeletedEvent({ channelId: 'general', name: '综合' })

    expect(result).toMatchObject({ removed: true, nextActiveChannelId: 'random', leftVoice: false })
    expect(useChannelStore.getState().channels.map(c => c.id)).toEqual(['random', 'voice-1'])
    expect(useChannelStore.getState().activeChannelId).toBe('random')
    expect(useChannelStore.getState().pinnedMessages.general).toBeUndefined()
    expect(clearMessages).toHaveBeenCalledWith('general')
    expect(useUIStore.getState().toasts.at(-1)?.title).toBe('频道已删除')
  })

  it('正在该频道语音：调用 leaveVoice（一次），并回报 leftVoice=true', async () => {
    const leaveVoice = vi.fn().mockResolvedValue(undefined)
    useVoiceStore.setState({ voiceChannelId: 'voice-1', isInVoiceRoom: true, leaveVoice } as any)

    const result = handleChannelDeletedEvent({ channelId: 'voice-1', name: '开黑' })
    expect(result.leftVoice).toBe(true)
    await Promise.resolve()
    expect(leaveVoice).toHaveBeenCalledTimes(1)
    // 语音离开后 fake leaveVoice 不会自己清字段，这里只断言调用；真实 store 的 leaveVoice 有幂等复位。
  })

  it('不在该频道语音：不调用 leaveVoice', async () => {
    const leaveVoice = vi.fn().mockResolvedValue(undefined)
    useVoiceStore.setState({ voiceChannelId: 'voice-1', isInVoiceRoom: true, leaveVoice } as any)

    handleChannelDeletedEvent({ channelId: 'random', name: '随便聊聊' })
    await Promise.resolve()
    expect(leaveVoice).not.toHaveBeenCalled()
  })

  it('幂等：重复事件第二次 removed=false，不重复清缓存/离开语音', () => {
    const clearMessages = vi.spyOn(useMessageStore.getState(), 'clearChannelMessages').mockImplementation(() => {})
    handleChannelDeletedEvent({ channelId: 'general' })
    const second = handleChannelDeletedEvent({ channelId: 'general' })
    expect(second.removed).toBe(false)
    expect(clearMessages).toHaveBeenCalledTimes(1)
  })
})
