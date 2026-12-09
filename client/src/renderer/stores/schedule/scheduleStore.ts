// 日程事件邀请 RSVP store（DES-20261001-01 §9.5）
// 职责：
//   1. 懒加载 + 按 eventId 缓存事件邀请（GET /schedule/events/:id/invites）；
//   2. 受邀人应答（PUT /schedule/events/:id/invite）成功后本地即时更新（不等广播）；
//   3. 消费 App.tsx 转发的 WS 广播：
//      - schedule_invite_updated（受邀人收）→ 全量替换该事件 invites（未受邀人忽略）；
//      - schedule_invite_responded（创建者收）→ 按 eventId+userId 局部更新 status，
//        避免全量 refetch。
// 旧服务端（未实现 invites 接口）下所有写入路径都会静默失败/无数据，事件行为与旧版一致。
import { create } from 'zustand'
import { getEventInvites, respondEventInvite } from '@shared/api-core'
import type { ScheduleEventInvite } from '@shared/api-core'

/** schedule_invite_updated 广播 payload（服务端契约 §9.4） */
export interface ScheduleInviteUpdatedPayload {
  eventId: string
  title?: string
  startsAt?: string
  invites: { userId: string; status: string; displayName?: string }[]
}

/** schedule_invite_responded 广播 payload（服务端契约 §9.4） */
export interface ScheduleInviteRespondedPayload {
  eventId: string
  userId: string
  status: string
}

/** 缓存新鲜窗口：30s 内的懒加载不重复打 GET（详情打开可 force 越过） */
const CACHE_TTL_MS = 30_000

export interface ScheduleStore {
  /** eventId → 邀请列表（含未拉取过的事件不存在键） */
  invitesByEvent: Record<string, ScheduleEventInvite[]>
  /** eventId → 最近一次成功/失败拉取时间（失败也记，避免旧服务端 404 刷屏） */
  invitesLoadedAt: Record<string, number>
  /** eventId → in-flight 请求（并发去重） */
  invitesInflight: Record<string, Promise<ScheduleEventInvite[]>>
  /**
   * 懒加载事件邀请。已缓存且在 TTL 内直接返回缓存；force=true 强制重新拉取。
   * 失败静默（返回旧缓存或空数组），不打断调用方。
   */
  fetchEventInvites: (eventId: string, opts?: { force?: boolean }) => Promise<ScheduleEventInvite[]>
  /** 受邀人应答：调 PUT，成功后本地即时更新自己那条（他端靠广播同步） */
  respondInvite: (eventId: string, status: 'accepted' | 'declined', selfUserId: string) => Promise<void>
  /** WS schedule_invite_updated：全量替换该事件 invites；selfUserId 不在名单内则忽略 */
  applyInviteUpdated: (payload: ScheduleInviteUpdatedPayload, selfUserId?: string) => void
  /** WS schedule_invite_responded：局部更新该事件中该用户的 status（无缓存则忽略） */
  applyInviteResponded: (payload: ScheduleInviteRespondedPayload) => void
}

function normalizeStatus(raw: string): ScheduleEventInvite['status'] {
  return raw === 'accepted' || raw === 'declined' ? raw : 'pending'
}

export const useScheduleStore = create<ScheduleStore>()((set, get) => ({
  invitesByEvent: {},
  invitesLoadedAt: {},
  invitesInflight: {},

  fetchEventInvites: (eventId, opts) => {
    const force = opts?.force === true
    const state = get()
    // 并发去重：同事件 in-flight 请求复用同一 Promise
    const inflight = state.invitesInflight[eventId]
    if (inflight) return inflight
    // TTL 内缓存直接命中（force 越过）
    const cached = state.invitesByEvent[eventId]
    const loadedAt = state.invitesLoadedAt[eventId] || 0
    if (!force && cached && Date.now() - loadedAt < CACHE_TTL_MS) {
      return Promise.resolve(cached)
    }

    const cleanupInflight = () => set((s) => {
      const rest = { ...s.invitesInflight }
      delete rest[eventId]
      return { invitesInflight: rest }
    })

    // Promise.resolve 包裹：getEventInvites 意外返回非 Promise 时也不炸渲染树（吞为失败路径）
    const req = Promise.resolve(getEventInvites(eventId))
      .then((res) => {
        const invites = Array.isArray(res?.data?.invites) ? res.data.invites : []
        set((s) => ({
          invitesByEvent: { ...s.invitesByEvent, [eventId]: invites },
          invitesLoadedAt: { ...s.invitesLoadedAt, [eventId]: Date.now() },
        }))
        cleanupInflight()
        return invites
      })
      .catch(() => {
        // 失败静默：保留旧缓存（可能为 undefined），记录时间防旧服务端 404 连续重试
        set((s) => ({
          invitesLoadedAt: { ...s.invitesLoadedAt, [eventId]: Date.now() },
        }))
        cleanupInflight()
        return get().invitesByEvent[eventId] ?? []
      })

    set((s) => ({ invitesInflight: { ...s.invitesInflight, [eventId]: req } }))
    return req
  },

  respondInvite: async (eventId, status, selfUserId) => {
    await respondEventInvite(eventId, status)
    // 本地即时更新（乐观完成态：PUT 成功即写），不依赖回声广播
    set((s) => {
      const invites = s.invitesByEvent[eventId]
      if (!invites) return {}
      return {
        invitesByEvent: {
          ...s.invitesByEvent,
          [eventId]: invites.map((i) =>
            i.userId === selfUserId ? { ...i, status, respondedAt: new Date().toISOString() } : i,
          ),
        },
      }
    })
  },

  applyInviteUpdated: (payload, selfUserId) => {
    if (!payload || !payload.eventId || !Array.isArray(payload.invites)) return
    // 未受邀人忽略：广播虽只发给受邀人，但客户端二次校验，避免误替换他人事件的缓存
    if (selfUserId && !payload.invites.some((i) => i && i.userId === selfUserId)) return
    const prev = get().invitesByEvent[payload.eventId] || []
    const prevByUser = new Map(prev.map((i) => [i.userId, i]))
    // WS payload 只带 userId+status，无 displayName：保留旧缓存中已知显示名
    const next: ScheduleEventInvite[] = payload.invites.map((i) => {
      const old = prevByUser.get(i.userId)
      return {
        userId: i.userId,
        // U-new-2：新服务端 WS payload 带 displayName；旧服务端缺省时保留旧缓存已知显示名
        displayName: i.displayName || old?.displayName || '',
        status: normalizeStatus(i.status),
        respondedAt: old?.respondedAt ?? null,
      }
    })
    set((s) => ({
      invitesByEvent: { ...s.invitesByEvent, [payload.eventId]: next },
      invitesLoadedAt: { ...s.invitesLoadedAt, [payload.eventId]: Date.now() },
    }))
  },

  applyInviteResponded: (payload) => {
    if (!payload || !payload.eventId || !payload.userId) return
    const invites = get().invitesByEvent[payload.eventId]
    if (!invites) return // 无缓存：无法局部更新，详情打开时会按 eventId 拉取最新
    set((s) => ({
      invitesByEvent: {
        ...s.invitesByEvent,
        [payload.eventId]: invites.map((i) =>
          i.userId === payload.userId
            ? { ...i, status: normalizeStatus(payload.status), respondedAt: new Date().toISOString() }
            : i,
        ),
      },
    }))
  },
}))
