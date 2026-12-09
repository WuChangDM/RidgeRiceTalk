import { create } from 'zustand'
import { devtools } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import type { ServerInfoResponse } from '@shared/types'
import { getServerInfo } from '@shared/api-core'

export interface ServerState {
  info: ServerInfoResponse['data'] | null
  /** A3/N29：热刷新进行中标记（防并发重复拉取） */
  refreshing: boolean
}

export interface ServerActions {
  setInfo: (info: ServerInfoResponse['data'] | null) => void
  reset: () => void
  /**
   * A3/N29（DES-20261002-01 §3.3）：server-info 热刷新。
   * 复用启动路径的 getServerInfo；失败静默保留旧值（仅 console.debug），
   * 供 `server_config_updated` WS 广播（防抖 500ms）与 WS 断连期 5 分钟轮询兜底调用。
   * @returns 本次是否成功覆盖 info
   */
  refreshServerInfo: () => Promise<boolean>
}

export type ServerStore = ServerState & ServerActions

export const useServerStore = create<ServerStore>()(
  devtools(
    immer((set) => ({
      info: null,
      refreshing: false,

      setInfo: (info) => {
        set((s) => { s.info = info }, false, 'server/setInfo')
      },

      reset: () => {
        set((s) => { s.info = null; s.refreshing = false }, false, 'server/reset')
      },

      refreshServerInfo: async () => {
        if (useServerStore.getState().refreshing) return false
        set((s) => { s.refreshing = true }, false, 'server/refresh/start')
        try {
          const res = (await getServerInfo()) as any
          // 兼容两种响应格式：{ data: {...} }（标准包裹）或扁平结构（与 App.tsx 启动路径同语义）
          const data = (res?.data as any) || (res as any)
          if (!data || typeof data !== 'object') {
            console.debug('[serverStore] refreshServerInfo: unexpected response shape, keep stale info')
            return false
          }
          set((s) => { s.info = data }, false, 'server/refresh/success')
          return true
        } catch (err) {
          // 热刷新失败不打断用户：横幅/锁图标保留旧状态，等下一轮广播/轮询
          console.debug('[serverStore] refreshServerInfo failed, keep stale info:', err)
          return false
        } finally {
          set((s) => { s.refreshing = false }, false, 'server/refresh/end')
        }
      },
    })),
    { name: 'ServerStore' }
  )
)
