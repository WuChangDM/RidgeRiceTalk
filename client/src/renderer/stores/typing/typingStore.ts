import { create } from 'zustand'
import { devtools } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import { pruneTypers, type TypingMap } from '../../lib/typing'

// T9/审计 N10 —— typing 指示器状态。
// 数据来源：App.tsx 的 ws.onmessage「typing」分支（服务端 BroadcastToChannel 定向推送）。
// 按 channelId 分桶存储，切频道互不干扰；过期清理由 markTyping 顺带与渲染层
// 定时 prune 驱动，超时项消失（服务端无停止事件）。

export interface TypingState {
  // channelId → (userId → 最近一次 typing 时刻 ms)
  typingByChannel: Record<string, TypingMap>
}

export interface TypingActions {
  markTyping: (channelId: string, userId: string, now: number) => void
  // 清理所有频道中已超时的输入者；无变化时不产生新 state（不触发订阅者重渲染）
  prune: (now: number) => void
  clearChannel: (channelId: string) => void
}

export type TypingStore = TypingState & TypingActions

export const useTypingStore = create<TypingStore>()(
  devtools(
    immer((set) => ({
      typingByChannel: {},

      markTyping: (channelId, userId, now) => {
        set((s) => {
          // 写入前先清掉该频道已超时的旧记录，避免长期停留的残影
          const map = pruneTypers(s.typingByChannel[channelId] || {}, now)
          map[userId] = now
          s.typingByChannel[channelId] = map
        }, false, 'typing/mark')
      },

      prune: (now) => {
        set((s) => {
          for (const channelId of Object.keys(s.typingByChannel)) {
            const current = s.typingByChannel[channelId]
            const next = pruneTypers(current, now)
            if (Object.keys(next).length !== Object.keys(current).length) {
              s.typingByChannel[channelId] = next
            }
          }
        }, false, 'typing/prune')
      },

      clearChannel: (channelId) => {
        set((s) => {
          delete s.typingByChannel[channelId]
        }, false, 'typing/clearChannel')
      },
    })),
    { name: 'TypingStore' }
  )
)
