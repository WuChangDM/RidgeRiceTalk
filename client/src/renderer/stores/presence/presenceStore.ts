import { create } from 'zustand'
import { devtools } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import type { Presence, UserStatus } from '../types'
import { getMembers } from '@shared/api-core'

export interface PresenceState {
  members: Presence[]
  isLoading: boolean
  memberSearch: string
  offlineExpanded: boolean
}

export interface PresenceActions {
  fetchMembers: () => Promise<void>
  updateMemberStatus: (userId: string, status: UserStatus, customStatus?: string) => void
  updateMemberGameStatus: (userId: string, gameStatus: string) => void
  setMemberSearch: (search: string) => void
  setOfflineExpanded: (expanded: boolean) => void
  getOnlineMembers: () => Presence[]
  getOfflineMembers: () => Presence[]
}

export type PresenceStore = PresenceState & PresenceActions

export const usePresenceStore = create<PresenceStore>()(
  devtools(
    immer((set, get) => ({
      members: [],
      isLoading: false,
      memberSearch: '',
      offlineExpanded: false,

      fetchMembers: async () => {
        set((s) => { s.isLoading = true }, false, 'presence/fetch/start')
        try {
          const res = (await getMembers()) as any
          if (res?.data) {
            const members: Presence[] = res.data.map((m: any) => ({
              userId: m.userId || m.id,
              username: m.displayName || m.username || '未知用户',
              avatarUrl: m.avatar,
              status: m.status || 'offline',
              customStatus: m.customStatus,
              role: m.role?.toLowerCase() || 'member',
              gameStatus: m.gameStatus,
              lastSeen: m.lastSeen ? new Date(m.lastSeen) : undefined,
            }))
            set((s) => {
              s.members = members
              s.isLoading = false
            }, false, 'presence/fetch/success')
          }
        } catch {
          set((s) => { s.isLoading = false }, false, 'presence/fetch/error')
        }
      },

      updateMemberStatus: (userId, status, customStatus) => {
        set((s) => {
          const member = s.members.find((m) => m.userId === userId)
          if (member) {
            member.status = status
            if (customStatus !== undefined) member.customStatus = customStatus
          }
        }, false, 'presence/updateStatus')
      },

      updateMemberGameStatus: (userId, gameStatus) => {
        set((s) => {
          const member = s.members.find((m) => m.userId === userId)
          if (member) member.gameStatus = gameStatus
        }, false, 'presence/updateGame')
      },

      setMemberSearch: (search) => {
        set((s) => { s.memberSearch = search }, false, 'presence/search')
      },

      setOfflineExpanded: (expanded) => {
        set((s) => { s.offlineExpanded = expanded }, false, 'presence/offlineExpanded')
      },

      getOnlineMembers: () => {
        const search = get().memberSearch.toLowerCase()
        return get().members.filter(
          (m) => m.status !== 'offline' && m.username.toLowerCase().includes(search)
        )
      },

      getOfflineMembers: () => {
        const search = get().memberSearch.toLowerCase()
        return get().members.filter(
          (m) => m.status === 'offline' && m.username.toLowerCase().includes(search)
        )
      },
    })),
    { name: 'PresenceStore' }
  )
)
