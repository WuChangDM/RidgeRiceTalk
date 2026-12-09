import { create } from 'zustand'
import { getChannelMutes, setChannelMute as apiSetChannelMute } from '@shared/api-core'
import type { ChannelMute } from '@shared/api-core'

// T4/S-1 客户端静音状态：
//   * 登录进入主界面后 fetchMutes() 批量拉取（GET /channels/mutes）；
//   * 拉取前先读 localStorage 缓存，避免启动窗口期内误弹已静音频道的通知；
//   * setChannelMute 乐观更新本地，失败回滚（调用方负责 toast 提示）；
//   * 过期判断统一走 notificationPolicy.isChannelMuted（此处只存原始 mutedUntil）。

const CACHE_KEY = 'rrt_channel_mutes_v1'

export interface MuteState {
  /** channelId -> mutedUntil（ISO 字符串；null = 永久静音） */
  mutes: Record<string, string | null>
  /** 是否已完成过一次服务端拉取 */
  loaded: boolean
  fetchMutes: () => Promise<void>
  setChannelMute: (channelId: string, muted: boolean, durationMinutes?: number) => Promise<void>
}

function readCache(): Record<string, string | null> {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeCache(mutes: Record<string, string | null>): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(mutes))
  } catch {
    // 缓存失败不影响功能（下次启动直接拉服务端）
  }
}

function mutesFromRows(rows: ChannelMute[] | undefined | null): Record<string, string | null> {
  const map: Record<string, string | null> = {}
  ;(rows || []).forEach((row) => {
    if (row?.channelId) map[row.channelId] = row.mutedUntil ?? null
  })
  return map
}

export const useMuteStore = create<MuteState>()((set, get) => ({
  mutes: typeof window !== 'undefined' ? readCache() : {},
  loaded: false,

  fetchMutes: async () => {
    const res = (await getChannelMutes()) as any
    // 服务端 errors.Success 包装为 { code, data: ChannelMute[] }（data 直接是数组）
    const rows: ChannelMute[] = res?.data?.items ?? res?.data ?? []
    const mutes = mutesFromRows(rows)
    set({ mutes, loaded: true })
    writeCache(mutes)
  },

  setChannelMute: async (channelId, muted, durationMinutes) => {
    const prev = get().mutes
    // 乐观更新：UI 即时反馈（灰点/菜单勾选）
    const next = { ...prev }
    if (muted) {
      next[channelId] = durationMinutes && durationMinutes > 0
        ? new Date(Date.now() + durationMinutes * 60000).toISOString()
        : null
    } else {
      delete next[channelId]
    }
    set({ mutes: next })
    writeCache(next)
    try {
      await apiSetChannelMute(channelId, muted, durationMinutes)
    } catch (err) {
      // 回滚到操作前状态，向上抛给调用方提示
      set({ mutes: prev })
      writeCache(prev)
      throw err
    }
  },
}))
