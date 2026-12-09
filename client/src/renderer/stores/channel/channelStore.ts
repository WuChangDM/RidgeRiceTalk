import { create } from 'zustand'
import { devtools } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import type { Channel, CreateChannelInput, ActiveArea } from '../types'
import { getChannels as apiGetChannels, createChannel as apiCreateChannel, updateChannel as apiUpdateChannel, deleteChannel as apiDeleteChannel } from '@shared/api-core'
import { sortChannelsForDisplay } from '@lib/channelSort'

// A1-S3：展示排序纯逻辑在 @lib/channelSort（Sidebar 与 store 共用；此处 re-export 便于单测发现）
export { sortChannelsForDisplay, compareChannelsForDisplay } from '@lib/channelSort'

export interface ChannelState {
  channels: Channel[]
  activeChannelId: string | null
  activeArea: ActiveArea
  featurePanelTab: string | null
  isLoading: boolean
  pinnedMessages: Record<string, string[]> // channelId -> messageIds
}

export interface ChannelActions {
  fetchChannels: () => Promise<void>
  setActiveChannel: (channelId: string | null) => void
  setActiveArea: (area: ActiveArea) => void
  setFeaturePanelTab: (tab: string | null) => void
  createChannel: (data: CreateChannelInput) => Promise<void>
  updateChannel: (id: string, data: Partial<Channel>) => Promise<void>
  deleteChannel: (id: string) => Promise<void>
  pinMessage: (channelId: string, messageId: string) => void
  unpinMessage: (channelId: string, messageId: string) => void
  setChannels: (channels: Channel[]) => void
  /**
   * H3（task-186）：从本地列表移除一条已被服务端删除的频道。
   * 纯状态操作（不碰语音/消息 store，避免循环依赖）；幂等：频道不存在时返回 null。
   * `nextActiveChannelId` 由 `planChannelDeleted` 计算，仅在当前频道被删时生效。
   */
  applyChannelRemoval: (channelId: string, nextActiveChannelId: string | null) => Channel | null
  /**
   * H3（task-186）：选中频道已不在列表（自己删除 / fetchChannels 刷新后消失）时切到列表首项。
   * 单独一个 action 是因为 `applyChannelRemoval` 只能处理「删除瞬间频道还在」的路径。
   */
  ensureActiveChannel: () => void
}

export type ChannelStore = ChannelState & ChannelActions

export const useChannelStore = create<ChannelStore>()(
  devtools(
    immer((set, get) => ({
      channels: [],
      activeChannelId: null,
      activeArea: 'voice',
      featurePanelTab: null,
      isLoading: false,
      pinnedMessages: {},

      fetchChannels: async () => {
        set((s) => { s.isLoading = true }, false, 'channel/fetch/start')
        try {
          const res = (await apiGetChannels()) as any
          if (res?.data) {
            const channels: Channel[] = sortChannelsForDisplay(res.data.map((c: any) => ({
              id: c.id,
              name: c.name,
              type: c.type?.toLowerCase() === 'voice' ? 'voice' : c.type?.toLowerCase() === 'text' ? 'text' : 'feature',
              featureType: c.featureType || c.feature_type || undefined,
              position: c.position || 0,
              // A1-S1：分组名（snake/camel 双兼容），空串归一为 undefined = 未分组
              sortGroup: (c.sortGroup || c.sort_group || '').trim() || undefined,
              // C 档/U20：语音频道音质档（服务端权威 voice_quality → GET /channels 回传）。
              // 上一批映射遗漏该字段导致 joinVoice 的频道档位覆盖永远读空（退化到全局档），
              // 本次随类型正式化一并修复；非法值由 resolveAudioBitrate 运行时白名单兜底。
              voiceQuality: c.voiceQuality || undefined,
              isPrivate: c.isPrivate || false,
              description: c.description,
              createdAt: c.createdAt,
              updatedAt: c.updatedAt,
              pinnedMessageIds: c.pinnedMessageIds || c.pinned_message_ids || undefined,
            })))
            set((s) => {
              s.channels = channels
              if (!s.activeChannelId && channels.length > 0) {
                s.activeChannelId = channels[0].id
              }
              s.isLoading = false
            }, false, 'channel/fetch/success')
          }
        } catch {
          set((s) => { s.isLoading = false }, false, 'channel/fetch/error')
        }
      },

      setActiveChannel: (channelId) => {
        set((s) => {
          s.activeChannelId = channelId
        }, false, 'channel/setActive')
      },

      setActiveArea: (area) => {
        set((s) => {
          s.activeArea = area
        }, false, 'channel/setActiveArea')
      },

      setFeaturePanelTab: (tab) => {
        set((s) => {
          s.featurePanelTab = tab
        }, false, 'channel/setFeaturePanelTab')
      },

      createChannel: async (data) => {
        await apiCreateChannel(data)
        await get().fetchChannels()
      },

      updateChannel: async (id, data) => {
        await apiUpdateChannel(id, data)
        await get().fetchChannels()
      },

      deleteChannel: async (id) => {
        await apiDeleteChannel(id)
        await get().fetchChannels()
        // H3：删的就是当前频道时，服务端广播可能晚于本次刷新到达（或已被 fetch 先移除），
        // 这里主动兜底一次，避免 activeChannelId 指向已不存在的频道。
        get().ensureActiveChannel()
      },

      pinMessage: (channelId, messageId) => {
        set((s) => {
          const pins = s.pinnedMessages[channelId] || []
          if (!pins.includes(messageId)) {
            s.pinnedMessages[channelId] = [...pins, messageId]
          }
        }, false, 'channel/pinMessage')
      },

      unpinMessage: (channelId, messageId) => {
        set((s) => {
          const pins = s.pinnedMessages[channelId] || []
          s.pinnedMessages[channelId] = pins.filter((id) => id !== messageId)
        }, false, 'channel/unpinMessage')
      },

      setChannels: (channels) => {
        set((s) => {
          s.channels = channels
        }, false, 'channel/setChannels')
      },

      ensureActiveChannel: () => {
        const { activeChannelId, channels } = get()
        if (!activeChannelId) return
        if (channels.some(c => c.id === activeChannelId)) return
        set((s) => { s.activeChannelId = s.channels[0]?.id ?? null }, false, 'channel/ensureActive')
      },

      applyChannelRemoval: (channelId, nextActiveChannelId) => {
        const removedChannel = get().channels.find(c => c.id === channelId) || null
        if (!removedChannel) return null
        set((s) => {
          s.channels = s.channels.filter(c => c.id !== channelId)
          delete s.pinnedMessages[channelId]
          if (s.activeChannelId === channelId) s.activeChannelId = nextActiveChannelId
        }, false, 'channel/applyRemoval')
        return removedChannel
      },
    })),
    { name: 'ChannelStore' }
  )
)
