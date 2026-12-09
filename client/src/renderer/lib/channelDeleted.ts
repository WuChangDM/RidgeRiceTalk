// H3（task-186）：消费服务端 `channel_deleted` 广播的纯逻辑与编排。
//
// 事件形状（服务端 `internal/channel/handler.go` BroadcastChannelDeleted，
// 见 commit 101c9e1 与《实时通信专项设计文档》§15）：
//   { type: 'channel_deleted', payload: { channelId, spaceId, name, type } }
//
// 拆成「纯规划」+「副作用编排」两层，原因是：
//   · 规划（planChannelDeleted）只吃 channel 列表与当前选中态，可在 vitest 里直接断言；
//   · 编排（handleChannelDeletedEvent）才去碰 messageStore / voiceStore —— 语音 store
//     反向依赖 channelStore，若在 channelStore 里直接 import voiceStore 会形成循环依赖。
//
// 注意：客户端 `Channel` 类型没有 spaceId 字段（服务端事件里带，但本地列表不带），
// 所以「切到同空间第一个频道」无法在纯规划里判定，退化为「切到频道列表首项」——
// 对单空间自托管部署（本项目主场景）与「同空间首项」等价。

import { sortChannelsForDisplay } from '@lib/channelSort'
import type { Channel } from '@stores/types'

export interface ChannelDeletedPayload {
  channelId?: string
  spaceId?: string
  name?: string
  type?: string
}

export interface ChannelDeletedPlan {
  /** 事件是否真的移除了一条已知频道；false = 未知频道/重复事件（幂等直接返回） */
  removed: boolean
  /** 被删频道的 id（仅 removed=true 时有值） */
  channelId: string | null
  /** 被删频道的展示名（用于提示文案；事件里没带 name 时回落到本地快照） */
  name: string
  /** 删除后应切到的频道（列表首项）；null = 没有可用频道 */
  nextActiveChannelId: string | null
  /** 当前是否正停在这个频道（需要清消息缓存 + 切走） */
  wasActive: boolean
  /** 当前是否在该频道的语音里（需要 leaveVoice） */
  wasInVoice: boolean
}

const emptyPlan = (channelId: string | null, name: string): ChannelDeletedPlan => ({
  removed: false,
  channelId,
  name,
  nextActiveChannelId: null,
  wasActive: false,
  wasInVoice: false,
})

/**
 * 计算「收到 channel_deleted 后应该做什么」。
 *
 * 幂等语义（服务端广播可能重复/乱序，且客户端自己删频道后本地已移除）：
 * 频道不在列表里 → `removed:false`，调用方不得再清消息/离开语音。
 */
export function planChannelDeleted(input: {
  payload: ChannelDeletedPayload | null | undefined
  channels: Channel[]
  activeChannelId: string | null
  voiceChannelId: string | null
}): ChannelDeletedPlan {
  const payload = input.payload || {}
  const channelId = typeof payload.channelId === 'string' ? payload.channelId : ''
  if (!channelId) return emptyPlan(null, '')

  const existing = input.channels.find(c => c.id === channelId)
  if (!existing) return emptyPlan(channelId, typeof payload.name === 'string' ? payload.name : '')

  const remaining = input.channels.filter(c => c.id !== channelId)
  const wasActive = input.activeChannelId === channelId
  // 删除后切到排序首项：优先保留「当前可见频道列表里用户最先会看到的那个」。
  const fallback = sortChannelsForDisplay(remaining)[0] || null

  return {
    removed: true,
    channelId,
    name: (typeof payload.name === 'string' && payload.name) || existing.name,
    nextActiveChannelId: wasActive ? (fallback ? fallback.id : null) : input.activeChannelId,
    wasActive,
    wasInVoice: input.voiceChannelId === channelId,
  }
}
