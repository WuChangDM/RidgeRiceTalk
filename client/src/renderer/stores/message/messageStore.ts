import { create } from 'zustand'
import { devtools } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import type { Message, OGPreview, ReplyTo, UnreadUpdate } from '../types'
import { useAuthStore } from '../auth/authStore'
import { readThreadNewCount, writeThreadNewCount } from '@lib/threadUnread'
import { getThreadUnreadCapability } from '@lib/threadUnreadCapability'
import {
  getMessages as apiGetMessages,
  getThread as apiGetThread,
  sendMessage as apiSendMessage,
  markChannelRead as apiMarkChannelRead,
  addReaction as apiAddReaction,
  removeReaction as apiRemoveReaction,
} from '@shared/api-core'
import type { ThreadUnread } from '@shared/types'

/** A9 二期（DES-20261029-01 §八.1）：单线程未读条目（权威值 / 增量累积共用同一形状） */
export interface ThreadUnreadEntry {
  count: number
  lastAt: string
}

/**
 * C-01：openThreadSidebar 打开前抓的未读快照。
 * 打开即已读会把权威条目与一期本地计数从 store 里删掉，markThreadRead 再读 `cur` 必为
 * undefined → 失败回滚拿不到打开前的计数（回滚代码成了死代码）。open 路径改为把快照
 * 显式传进来：既保住「打开即清零」的时序，又能在上报失败时精确恢复。
 */
export interface ThreadReadSnapshot {
  /** 打开前的权威未读数（undefined = 打开前无权威条目） */
  count?: number
  /** 打开前的权威 lastAt（回滚时原样带回，避免时间戳漂移） */
  lastAt?: string
  /** 打开前的一期本地计数（sessionStorage 镜像同源；undefined = 无本地计数） */
  newCount?: number
}

/** A9 二期：mark-read trailing debounce（合并「快速开关线程」产生的连续上报） */
const THREAD_READ_DEBOUNCE_MS = 200
/** A9 二期：单线程增量去重窗口（messageId 环形截断，防重连重放/重复投递重复 +1） */
const THREAD_SEEN_CAP = 50

/** A9 二期：线程已读上报的挂起定时器（module 作用域；store 单例，故与实例同寿命） */
const threadReadTimers = new Map<string, ReturnType<typeof setTimeout>>()
/** A9 二期：已成功上报过的 token（`channelId:parentId` -> lastMessageId | 'latest'），同 token 不重复上报 */
const threadReadDedup = new Map<string, string>()

/**
 * 仅测试用：清空模块级 mark-read 去抖/去重运行时。
 * 这两张 Map 是 module 作用域（与 store 单例同寿命，生产上正是想要的「跨频道快速开关也去重」），
 * 但 vitest 同一文件内的用例共享模块实例 → 前一个用例上报过 `c1:p1` 会让后一个用例被去重跳过。
 * 生产代码不调用；测试在 beforeEach 调用以恢复用例隔离。
 */
export function resetThreadReadRuntimeForTest(): void {
  for (const timer of threadReadTimers.values()) clearTimeout(timer)
  threadReadTimers.clear()
  threadReadDedup.clear()
}

/**
 * task-129：父消息「N 条回复」乐观加计去重集合（`channelId:replyId`，环形截断 200 条）。
 * 服务端权威值（GET messages 的 threadReplyCount）到达后会整条覆盖，这里只在两次拉取之间
 * 保证「本人回复发出 / 他人回复到达」时父消息胶囊立即 +1，且 WS 回声与 REST 响应不会重复加。
 */
const THREAD_REPLY_BUMP_CAP = 200
const threadReplyBumped = new Set<string>()

function markThreadReplyBumped(channelId: string, messageId: string): boolean {
  const key = `${channelId}:${messageId}`
  if (threadReplyBumped.has(key)) return false
  threadReplyBumped.add(key)
  if (threadReplyBumped.size > THREAD_REPLY_BUMP_CAP) {
    const oldest = threadReplyBumped.values().next().value
    if (oldest) threadReplyBumped.delete(oldest)
  }
  return true
}

/** 仅测试用：清空回复加计去重集合（用例间隔离；生产不调用） */
export function resetThreadReplyBumpForTest(): void {
  threadReplyBumped.clear()
}

/**
 * task-129：新线程回复入站时把父消息 `threadReplyCount` 乐观 +1。
 * 背景（缺陷）：A9 后主列表只渲染顶层消息，回复本体被过滤；若父消息胶囊不更新，
 * 用户点「回复」发送后列表毫无变化 → 体感「消息发不出去 / 回复不了」。
 * 只在父消息已加载且已有数字型计数时 +1（老服务端无该字段时保持 undefined，
 * 由 ChannelPanel 的本地 replyCounts 兜底），并按 replyId 去重。
 */
function bumpParentReplyCount(list: Message[], reply: Message): Message[] {
  if (!reply.parentId) return list
  if (!markThreadReplyBumped(reply.channelId, reply.id)) return list
  const parentIdx = list.findIndex((m) => m.id === reply.parentId)
  if (parentIdx < 0) return list
  const parent = list[parentIdx]
  if (typeof parent.threadReplyCount !== 'number') return list
  const next = list.slice()
  next[parentIdx] = { ...parent, threadReplyCount: parent.threadReplyCount + 1 }
  return next
}


export interface MessageState {
  messages: Record<string, Message[]> // channelId -> messages
  isLoading: boolean
  unreadMap: Record<string, UnreadUpdate> // channelId -> unread info
  // F29 未读定位：channelId -> 该频道首条未读消息 id（null = 无未读 / 未知）。
  // 按频道存放，避免切换频道时把上一个频道的未读位置带到新频道。
  firstUnreadByChannel: Record<string, string | null>
  firstUnreadId: string | null // 兼容旧字段：当前活动频道的首条未读 id
  linkPreviews: Record<string, OGPreview> // url -> preview (cached)
  // 线程侧栏：parentMessageId -> 该父消息直接回复列表（来自 GET /messages/:id/thread）
  threads: Record<string, Message[]>
  threadLoading: Record<string, boolean>
  // A9 一期（DES-20261001-01 §10.1）：线程新回复计数 channelId -> parentId -> 未读新回复数。
  // A9 二期起降级为「权威到达前的首屏占位 / 离线兜底」：权威值一到整频道覆盖（见 threadUnreads）。
  threadNewCount: Record<string, Record<string, number>>
  // A9 二期（DES-20261029-01 §七.1/§八.1）：线程权威未读 channelId -> parentId -> {count,lastAt}。
  // 来源 = GET /channels/:id/unread 的 threadUnreads（整频道覆盖）+ WS thread_unread_changed（单 parent 覆盖/增量）。
  threadUnreads: Record<string, Record<string, ThreadUnreadEntry>>
  // A9 二期：该频道是否已收到过权威值。true 后：旧本地累加（addMessage 路径）不再生效、
  // sessionStorage 读回不再合并（避免把已读线程「复活」）。
  threadAuthority: Record<string, boolean>
  // A9 二期：增量去重 channelId -> parentId -> 最近处理过的 messageId（截断 THREAD_SEEN_CAP）。
  threadSeenIds: Record<string, Record<string, string[]>>
  // A9 二期：线程抽屉「加载更多」可用性（parentId -> hasMore；服务端 total 一并保留在 threads 之外）。
  threadHasMore: Record<string, boolean>
  // 当前打开的线程侧栏父消息 id（null = 未打开）。打开期间该线程新回复实时 append 可见，不计数。
  openThreadParentId: string | null
  /**
   * B4/U18 搜索跳转待办：由跳转入口（历史搜索弹层已移除，能力保留）写入；
   * ChannelPanel 监听并在目标频道就绪后执行定位（目标在已加载页直接 jump，
   * 不在则先 fetchMessagesAround 合并邻域页再 jump），完成后清除。
   * A9 二期：parentId 非空 = 目标本身是线程回复 → 走「打开父消息线程抽屉 + 定位该回复」。
   */
  pendingJumpTarget: { channelId: string; messageId: string; parentId?: string } | null
}

export interface MessageActions {
  fetchMessages: (channelId: string) => Promise<void>
  /**
   * B4/U18 搜索跳转定位：GET /channels/:id/messages?around=<messageId> 拉取以目标消息
   * 为中心的邻域页（含目标、createdAt 升序），与已加载列表**取并集按时间排序**合并。
   * 复用 fetchMessages 的本地条目纪律：pending/failed（未落库）条目保留在尾部，
   * 其 clientMessageId 命中服务端条目时以服务端版本转正。目标不存在/跨频道（404
   * MESSAGE_NOT_FOUND）静默失败，由调用方（ChannelPanel 的 pendingJump 消费者）清理跳转待办。
   * A9 二期：返回服务端 around 重定向信息（目标本身是线程回复时带 threadParentId + focusMessageId）。
   */
  fetchMessagesAround: (
    channelId: string,
    messageId: string,
  ) => Promise<{ threadParentId?: string; focusMessageId?: string } | null>
  /** B4/U18：写入搜索跳转待办（MainLayout 在切换频道后调用）；A9 二期 parentId = 目标为线程回复时的父消息 id */
  setPendingJumpTarget: (channelId: string, messageId: string, parentId?: string) => void
  /**
   * B4/U18：清除跳转待办。传 target 时仅在仍指向同一条时清除（防止误清并发写入的
   * 新跳转）；不传参无条件清除。
   */
  clearPendingJumpTarget: (target?: { channelId: string; messageId: string }) => void
  /**
   * A1 发送 pending 状态机（DES-20261002-01 §3.1）：发送即插入本地 pending 条目
   *（id=`pending-${clientMessageId}`、status='sending'、作者快照=当前登录用户），
   * REST 成功原位替换为服务端消息，失败标记 status='failed' 并 rethrow（调用方保留草稿）。
   */
  sendMessage: (channelId: string, content: string, parentId?: string) => Promise<void>
  /** A1：重试失败消息——原 content + 原 clientMessageId 重发（服务端幂等去重防重复创建） */
  retryMessage: (channelId: string, messageId: string) => Promise<void>
  /** A1：移除本地 pending/failed 条目（用户放弃发送） */
  removeMessage: (channelId: string, messageId: string) => void
  /**
   * 入站消息统一入口（WS 回声 / REST 响应）：同 id / 同 clientMessageId 字段级合并，
   * 新消息 append。见 mergeMessage 的对账规则。
   */
  addMessage: (message: Message) => void
  fetchThread: (parentMessageId: string) => Promise<void>
  /** A9：打开线程侧栏 —— 记录打开状态（打开期间该线程暂停计数）并清零其「N 条新消息」计数（打开即已读） */
  openThreadSidebar: (channelId: string, parentId: string) => void
  /** A9：关闭线程侧栏 —— 恢复计数（此后该线程新回复重新累计） */
  closeThreadSidebar: () => void
  /** A9：进入频道时从 sessionStorage 恢复该频道的线程新回复计数（防刷新丢失）；权威已到达则跳过 */
  loadThreadNewCount: (channelId: string) => void
  // ---- A9 二期（DES-20261029-01 §七.1/§7.4）：线程权威未读 ----
  /** 权威快照整频道覆盖（GET /unread 的 threadUnreads）：替换 + 置 authority + 重置去重基线 + 镜像 sessionStorage */
  setThreadUnreads: (channelId: string, entries: ThreadUnread[]) => void
  /** WS 增量（thread_unread_changed 的 delta 形态）：按 messageId 去重后 +delta，不影响频道 unreadMap */
  bumpThreadUnread: (channelId: string, parentId: string, messageId: string, delta?: number) => void
  /** WS 权威归零（thread_unread_changed 带 unreadCount）：整体覆写该 parent 计数并清理其去重记录 */
  setThreadUnreadCount: (channelId: string, parentId: string, count: number) => void
  /**
   * 打开线程即上报已读（去重键含 parentId、200ms trailing debounce、无未读跳过、失败回滚）。
   * C-01：`snapshot` 仅 openThreadSidebar 传入（打开前计数快照），供失败回滚与 C-02 跳过判据；
   * 直调路径不传 → 行为与之前一致（权威未到时也上报）。
   */
  markThreadRead: (
    channelId: string,
    parentId: string,
    lastMessageId?: string,
    snapshot?: ThreadReadSnapshot,
  ) => void
  addReaction: (messageId: string, emoji: string) => Promise<void>
  removeReaction: (messageId: string, emoji: string) => Promise<void>
  setUnread: (channelId: string, unread: UnreadUpdate) => void
  /** T4/N7：本地推导未读 +1（服务端没有「未读数增加」推送，mention 为 true 时同时累加提及数） */
  bumpUnread: (channelId: string, opts?: { mention?: boolean }) => void
  /** T4/N7：清除某频道未读（进入频道 / mark-read 广播到达时调用）——红点清除接口 */
  clearUnread: (channelId: string) => void
  setFirstUnreadId: (id: string | null, channelId?: string) => void
  /**
   * T5/mark-read：删除某频道的「首条未读」键（回到「未读位置未知」状态）。
   * 与 setFirstUnreadId(null) 的区别：null 键表示「已确认无未读」，会让 F29 滚动决策
   * 不再等待未读信息返回；mark-read 后应删键——切回频道时重新等 GET /unread 的权威
   * 结果再决策（期间可能有新未读），避免凭过期的 null 提前滚到底部漏掉定位。
   */
  clearFirstUnreadAnchor: (channelId: string) => void
  setLinkPreview: (url: string, preview: OGPreview) => void
  clearChannelMessages: (channelId: string) => void
}

export type MessageStore = MessageState & MessageActions

function normalizeReplyTo(m: any): ReplyTo | null {
  const r = m.replyTo || m.reply_to
  if (!r || !r.id) return null
  const content = typeof r.content === 'string' ? r.content : ''
  return {
    id: r.id,
    username: r.displayName || r.username || '未知用户',
    displayName: r.displayName,
    // 与 GET /channels/:id/messages 一致：摘要截断到 100 字符
    content: content.length > 100 ? `${content.slice(0, 100)}…` : content,
    createdAt: r.createdAt || r.created_at || '',
  }
}

function normalizeMessage(m: any): Message {
  const author = m.author || {}
  const displayName = author.displayName || m.displayName || ''
  return {
    id: m.id,
    channelId: m.channelId || m.channel_id,
    userId: author.id || m.userId,
    username: displayName || author.username || m.username || '未知用户',
    displayName,
    avatar: author.avatar || m.avatar,
    content: m.content,
    type: m.type || 'text',
    parentId: m.parentId || m.parent_id || null,
    // A9 二期（§7.7）：服务端批量下发的线程回复总数；老服务端缺省 undefined（渲染层回退本地统计）
    threadReplyCount: typeof m.threadReplyCount === 'number' ? m.threadReplyCount : (typeof m.thread_reply_count === 'number' ? m.thread_reply_count : undefined),
    replyTo: normalizeReplyTo(m),
    // 消息转发（一期）：转发来源作者显示名快照透传（snake_case 兼容）
    forwardFrom: m.forwardFrom || m.forward_from || null,
    clientMessageId: m.clientMessageId,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    attachments: m.attachments || [],
    embeds: m.embeds,
  }
}

// 服务端 POST /channels/:id/messages 的响应是 model.Message，只带 parentId 不带 replyTo
// （replyTo 由 GET /channels/:id/messages 批量补出）；WS 广播同样只带 parentId。
// 这里用已加载的同频道消息补出引用条所需字段，避免发送/收消息后要等下一次拉取才显示引用。
function attachReplyTo(msg: Message, list: Message[]): Message {
  if (msg.replyTo || !msg.parentId) return msg
  const parent = list.find((m) => m.id === msg.parentId)
  if (!parent) return msg
  return {
    ...msg,
    replyTo: {
      id: parent.id,
      username: parent.username,
      displayName: parent.displayName,
      content: parent.content.length > 100 ? `${parent.content.slice(0, 100)}…` : parent.content,
      createdAt: parent.createdAt,
    },
  }
}

function isBlank(v: string | null | undefined): boolean {
  return !v || v.trim() === ''
}

/** 本地未落库条目（A1 pending/failed）：fetchMessages / fetchMessagesAround 合并时的保留对象 */
function isLocalEntry(m: Message): boolean {
  return m.id.startsWith(PENDING_ID_PREFIX) || m.status === 'sending' || m.status === 'failed'
}

/**
 * A1/M12 作者快照字段级合并（DES-20261002-01 §3.1）：
 * 同 id / 同 clientMessageId 的两条消息（WS 回声、REST 响应、本地 pending 三方竞速）对账——
 * author 展示字段（displayName/avatar/username）按「已有条目 → 本地登录用户快照」顺序补齐，
 * 其余字段一律以新消息为准（服务端权威）。
 * 修复前根因：回声先到且 author 不全时按 id 追加（normalizeMessage 兜底「未知用户」），
 * 随后 REST 响应被 id 去重跳过，缺失字段永不回填。仅对「自己发的」消息启用本地快照兜底，
 * 他人消息不猜（维持「未知用户」等待权威快照）。
 */
function mergeMessage(existing: Message | undefined, incoming: Message): Message {
  const merged: Message = { ...incoming }
  if (existing) {
    if (isBlank(merged.displayName) && !isBlank(existing.displayName)) merged.displayName = existing.displayName
    if (isBlank(merged.avatar) && !isBlank(existing.avatar)) merged.avatar = existing.avatar
    if ((isBlank(merged.username) || merged.username === '未知用户') && !isBlank(existing.username)) {
      merged.username = existing.username
    }
    if (!merged.userId && existing.userId) merged.userId = existing.userId
  }
  const self = useAuthStore.getState().user
  if (self && merged.userId === self.id) {
    if (isBlank(merged.displayName)) merged.displayName = self.displayName
    if (isBlank(merged.avatar) && self.avatarUrl) merged.avatar = self.avatarUrl
    if (isBlank(merged.username) || merged.username === '未知用户') {
      merged.username = self.displayName || self.username
    }
  }
  return merged
}

/** pending 条目的本地 id 前缀（与真实服务端 id 空间隔离） */
const PENDING_ID_PREFIX = 'pending-'

/** A9 二期：服务端 threadUnreads 条目归一化（camelCase 主口径，snake_case 防御） */
function normalizeThreadUnread(t: any): { parentId: string; count: number; lastAt: string } {
  return {
    parentId: t?.parentId || t?.parent_id || '',
    count: typeof t?.count === 'number' ? t.count : 0,
    lastAt: t?.lastAt || t?.last_at || '',
  }
}

/**
 * A9 二期：把权威/累积计数镜像回 sessionStorage（首屏占位用）。
 * 仅写 count（一期格式 `parentId -> number` 不变），权威到达后仍写，但读取时受 threadAuthority 门禁。
 */
function writeThreadMirror(channelId: string, perParent: Record<string, ThreadUnreadEntry>): void {
  const counts: Record<string, number> = {}
  for (const [parentId, entry] of Object.entries(perParent)) {
    if (entry && entry.count > 0) counts[parentId] = entry.count
  }
  writeThreadNewCount(channelId, counts)
}


export const useMessageStore = create<MessageStore>()(
  devtools(
    immer((set, get) => {
      // ---- A1 发送 pending 状态机内部实现（DES-20261002-01 §3.1） ----
      // 发送即插入本地条目：作者快照取当前登录用户，REST 返回前就有回显（对标 Discord）。
      const insertPending = (channelId: string, content: string, clientMessageId: string, parentId?: string) => {
        const u = useAuthStore.getState().user
        const pending: Message = {
          id: `${PENDING_ID_PREFIX}${clientMessageId}`,
          channelId,
          userId: u?.id || '',
          username: u?.displayName || u?.username || '未知用户',
          displayName: u?.displayName || '',
          avatar: u?.avatarUrl || '',
          content,
          type: 'text',
          parentId: parentId ?? null,
          clientMessageId,
          createdAt: new Date().toISOString(),
          status: 'sending',
          attachments: [],
        }
        set((s) => {
          const list = s.messages[channelId] || []
          // 幂等守卫：同 clientMessageId 的条目已存在（回声先到的极端时序）则不重复插入
          if (list.some((m) => m.clientMessageId === clientMessageId)) return
          s.messages[channelId] = [...list, pending]
        }, false, 'message/send/pending')
      }

      const deliverPending = async (channelId: string, content: string, clientMessageId: string, parentId?: string) => {
        try {
          const res = (await apiSendMessage(channelId, content, clientMessageId, parentId)) as any
          if (!res?.data) throw new Error('服务端未返回消息数据')
          // 对账统一走 addMessage：按 id 字段级合并 / 按 clientMessageId 原位替换 pending / append
          get().addMessage(res.data)
        } catch (err) {
          // REST 失败：本地条目标记 failed（红叹号 + 重试/删除），不丢消息，rethrow 让调用方保留草稿
          set((s) => {
            const list = s.messages[channelId] || []
            const idx = list.findIndex((m) => m.clientMessageId === clientMessageId && m.id.startsWith(PENDING_ID_PREFIX))
            if (idx >= 0) {
              const next = list.slice()
              next[idx] = { ...list[idx], status: 'failed' }
              s.messages[channelId] = next
            }
          }, false, 'message/send/failed')
          throw err
        }
      }

      return {
      messages: {},
      isLoading: false,
      unreadMap: {},
      firstUnreadByChannel: {},
      firstUnreadId: null,
      linkPreviews: {},
      threads: {},
      threadLoading: {},
      threadNewCount: {},
      threadUnreads: {},
      threadAuthority: {},
      threadSeenIds: {},
      threadHasMore: {},
      openThreadParentId: null,
      pendingJumpTarget: null,

      // B4/U18 搜索跳转：拉取目标消息邻域页并与已加载列表并集合并（createdAt 升序去重）。
      // 本地 pending/failed 条目沿用 fetchMessages 的保留纪律（尾部 + clientMessageId 转正），
      // 既有服务端条目以已有版本优先（保留此前合并出的 author 快照），不因 around 页重复出现而回退。
      fetchMessagesAround: async (channelId, messageId) => {
        try {
          const res = (await apiGetMessages(channelId, { around: messageId })) as any
          if (!res?.data?.items) return null
          const items: Message[] = res.data.items.map(normalizeMessage)
          set((s) => {
            const existing = s.messages[channelId] || []
            const byCmid = new Map<string, Message>()
            items.forEach((m) => { if (m.clientMessageId) byCmid.set(m.clientMessageId, m) })
            // 1) 本地未落库条目保留（已落库的以服务端版本转正，不重复显示）
            const kept: Message[] = []
            for (const m of existing) {
              if (!isLocalEntry(m)) continue
              if (m.clientMessageId && byCmid.has(m.clientMessageId)) continue
              kept.push(m)
            }
            // 2) 服务端条目并集（既有 ∪ around 页）按 id 去重、createdAt 升序
            const seen = new Set<string>()
            const union = [...existing.filter((m) => !isLocalEntry(m)), ...items]
              .filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)))
              .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
            s.messages[channelId] = [...union, ...kept]
          }, false, 'message/fetchAround/success')
          // A9 二期（§7.6.2）：around 目标本身是线程回复 → 服务端改以父消息取页并回带重定向字段，
          // 交由 ChannelPanel 改走「打开线程抽屉 + 定位 focusMessageId」。
          return {
            threadParentId: res.data.threadParentId || res.data.thread_parent_id || undefined,
            focusMessageId: res.data.focusMessageId || res.data.focus_message_id || undefined,
          }
        } catch (err) {
          // 目标不存在 / 跨频道 / 网络失败：行为保持静默（不重试不提示，跳转待办由
          // ChannelPanel 消费侧清理），但 debug 留痕便于排查（审核 R-7：空 catch 完全静默）
          console.debug(`[messageStore] fetchMessagesAround 失败（channel=${channelId}, message=${messageId}）:`, err)
          return null
        }
      },

      setPendingJumpTarget: (channelId, messageId, parentId) => {
        set((s) => {
          s.pendingJumpTarget = { channelId, messageId, parentId }
        }, false, 'message/setPendingJumpTarget')
      },

      clearPendingJumpTarget: (target) => {
        set((s) => {
          if (target) {
            const cur = s.pendingJumpTarget
            if (cur && cur.channelId === target.channelId && cur.messageId === target.messageId) {
              s.pendingJumpTarget = null
            }
          } else {
            s.pendingJumpTarget = null
          }
        }, false, 'message/clearPendingJumpTarget')
      },

      fetchMessages: async (channelId) => {
        set((s) => { s.isLoading = true }, false, 'message/fetch/start')
        try {
          const res = (await apiGetMessages(channelId)) as any
          if (res?.data?.items) {
            const items: Message[] = res.data.items.map(normalizeMessage)
            set((s) => {
              // 竞速修复（A1 批遗留问题）：原先 s.messages[channelId] = items 整体覆盖，
              // 会冲掉「进频道立即发言 / 断线切频道回来」竞速产生的本地 pending/failed 条目
              //（用户消息凭空消失）。改为合并：服务端 items 为权威主体，
              // 本地未落库条目（id=pending-* / status=sending|failed）保留在尾部；
              // 其 clientMessageId 命中服务端条目 = 消息实际已投递成功（REST 响应丢失场景）
              // → 以服务端版本转正、丢弃本地 pending，不重复显示。
              const existing = s.messages[channelId] || []
              const byCmid = new Map<string, Message>()
              items.forEach((m) => { if (m.clientMessageId) byCmid.set(m.clientMessageId, m) })
              const kept: Message[] = []
              for (const m of existing) {
                const isLocalEntry = m.id.startsWith(PENDING_ID_PREFIX) || m.status === 'sending' || m.status === 'failed'
                if (!isLocalEntry) continue // 非本地未落库条目：以服务端为准（保持原整体覆盖语义）
                if (m.clientMessageId && byCmid.has(m.clientMessageId)) continue // 已落库 → 服务端版本转正
                kept.push(m)
              }
              // 同真实 id 命中：按 A1 字段级合并规则回填 author 快照缺失字段（对账与 addMessage 同口径）
              const merged = items.map((m) => {
                const local = existing.find((x) => x.id === m.id)
                return local ? mergeMessage(local, m) : m
              })
              s.messages[channelId] = [...merged, ...kept]
              s.isLoading = false
            }, false, 'message/fetch/success')
          }
        } catch {
          set((s) => { s.isLoading = false }, false, 'message/fetch/error')
        }
      },

      // A1：发送即插入 pending 本地条目 → REST 投递（成功对账替换 / 失败标记 failed 并 rethrow）
      sendMessage: async (channelId, content, parentId) => {
        const clientMessageId = `cm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        insertPending(channelId, content, clientMessageId, parentId)
        await deliverPending(channelId, content, clientMessageId, parentId)
      },

      // A1：重试失败消息——沿用原 content + 原 clientMessageId（服务端幂等去重防重复创建）
      retryMessage: async (channelId, messageId) => {
        const msg = (get().messages[channelId] || []).find((m) => m.id === messageId)
        if (!msg || !msg.clientMessageId) return
        set((s) => {
          const list = s.messages[channelId] || []
          const idx = list.findIndex((m) => m.id === messageId)
          if (idx >= 0) {
            const next = list.slice()
            next[idx] = { ...list[idx], status: 'sending' }
            s.messages[channelId] = next
          }
        }, false, 'message/retry/start')
        await deliverPending(channelId, msg.content, msg.clientMessageId, msg.parentId || undefined)
      },

      // A1：用户放弃发送——移除本地 pending/failed 条目
      removeMessage: (channelId, messageId) => {
        set((s) => {
          const list = s.messages[channelId] || []
          s.messages[channelId] = list.filter((m) => m.id !== messageId)
        }, false, 'message/remove')
      },

      // 入站消息统一入口（WS 回声 / REST 响应）：同 id / 同 clientMessageId 字段级合并，新消息 append
      addMessage: (message) => {
        const incoming = normalizeMessage(message)
        set((s) => {
          const list = s.messages[incoming.channelId] || []
          const byIdIdx = list.findIndex((m) => m.id === incoming.id)
          if (byIdIdx >= 0) {
            // A1/M12 同 id：字段级合并——REST 响应晚于回声到达时回填 author 缺失字段；
            // 回声晚于 REST 到达时保留已有完整快照（不倒退成「未知用户」）
            const next = list.slice()
            next[byIdIdx] = mergeMessage(list[byIdIdx], incoming)
            s.messages[incoming.channelId] = next
            // 线程侧栏同 id 条目同步合并回填
            const parentId = incoming.parentId
            if (parentId && s.threads[parentId]) {
              s.threads[parentId] = s.threads[parentId].map((m) => (m.id === incoming.id ? mergeMessage(m, incoming) : m))
            }
            return
          }
          // A1 pending 替换：回声携带真实 id 且命中本地 pending 的 clientMessageId → 原位替换
          //（回声先于 REST 响应到达时，pending 立即转正，不再等 REST；REST 到达走上方同 id 合并）
          const cmid = incoming.clientMessageId
          if (cmid) {
            const pIdx = list.findIndex((m) => m.clientMessageId === cmid && m.id.startsWith(PENDING_ID_PREFIX))
            if (pIdx >= 0) {
              const next = list.slice()
              next[pIdx] = attachReplyTo(mergeMessage(list[pIdx], incoming), list)
              // task-129：回复转正时父消息胶囊即时 +1（去重后仅加一次）
              s.messages[incoming.channelId] = bumpParentReplyCount(next, next[pIdx])
              return
            }
          }
          // 新消息：append（引用条补全 + 线程侧栏追加 + A9 新回复计数）
          const withReply = attachReplyTo(mergeMessage(undefined, incoming), list)
          // task-129：父消息「N 条回复」乐观 +1（本人发送 / 他人 WS 回复都走这里，服务端权威值到达后覆盖）
          s.messages[incoming.channelId] = bumpParentReplyCount([...list, withReply], withReply)
          if (withReply.parentId && s.threads[withReply.parentId] && !s.threads[withReply.parentId].some((m) => m.id === withReply.id)) {
            // A9：侧栏实时 append —— 线程已加载（侧栏打开过/开着）时新回复直接追加
            s.threads[withReply.parentId] = [...s.threads[withReply.parentId], withReply]
          }
          // A9 二期（DES-20261029-01 §八.2）：线程未读独立计数——移除一期「父消息必须已加载」前置
          //（线程独立未读必须能对任意 parent 计数；胶囊渲染受主列表是否含该父消息限制，但不影响计数）。
          // 防双计数：仅在「该频道从未收到过权威值」时由消息流本地累加；权威到达后交给
          // WS thread_unread_changed 增量（同 messageId 去重），本路径不再 +1。
          // 条件：带 parentId（是线程回复）、非自己发、该线程侧栏当前未打开、同 messageId 未计过。
          const selfId = useAuthStore.getState().user?.id
          const parentId = withReply.parentId
          if (
            parentId &&
            withReply.userId !== selfId &&
            s.openThreadParentId !== parentId &&
            !s.threadAuthority[incoming.channelId]
          ) {
            const seenPerParent = { ...(s.threadSeenIds[incoming.channelId] || {}) }
            const seen = seenPerParent[parentId] || []
            if (!seen.includes(withReply.id)) {
              const perEntry = { ...(s.threadUnreads[incoming.channelId] || {}) }
              const prev = perEntry[parentId]
              perEntry[parentId] = { count: (prev?.count || 0) + 1, lastAt: withReply.createdAt || new Date().toISOString() }
              s.threadUnreads[incoming.channelId] = perEntry
              seenPerParent[parentId] = [...seen, withReply.id].slice(-THREAD_SEEN_CAP)
              s.threadSeenIds[incoming.channelId] = seenPerParent
              // 一期 sessionStorage 镜像保留（首屏占位）：同步写 count 视图
              const perChannel: Record<string, number> = {}
              for (const [pid, e] of Object.entries(perEntry)) if (e.count > 0) perChannel[pid] = e.count
              s.threadNewCount[incoming.channelId] = perChannel
              writeThreadNewCount(incoming.channelId, perChannel)
            }
          }
        }, false, 'message/add')
      },

      // 线程侧栏数据：GET /api/messages/:id/thread
      // 注意：服务端响应用的是 data.messages（handler.go GetThread），而 api-core 的
      // getThread 目前只归一化 data.items —— 两个 key 都取，兼容后续 api-core 修正。
      fetchThread: async (parentMessageId) => {
        set((s) => { s.threadLoading[parentMessageId] = true }, false, 'message/thread/start')
        try {
          const res = (await apiGetThread(parentMessageId)) as any
          const raw = res?.data?.items ?? res?.data?.messages ?? []
          const items = raw.map(normalizeMessage)
          set((s) => {
            s.threads[parentMessageId] = items
            // A9 二期（DES §7.6/§八.5）：保留 hasMore（此前被丢弃），供抽屉分页/「加载更多」判断
            s.threadHasMore[parentMessageId] = !!res?.data?.hasMore
            s.threadLoading[parentMessageId] = false
          }, false, 'message/thread/success')
        } catch {
          set((s) => { s.threadLoading[parentMessageId] = false }, false, 'message/thread/error')
        }
      },

      openThreadSidebar: (channelId, parentId) => {
        // 打开抽屉时已知的最后一条回复 id（有缓存则带上，让 mark-read 只标到该条；无则服务端全标已读）
        const lastKnown = (get().threads[parentId] || []).slice(-1)[0]?.id
        // C-01：先抓打开前的快照——下面 set 会删掉权威条目与一期本地计数，
        // markThreadRead 再读就只剩 undefined，失败回滚将无从恢复。
        const authPrev = get().threadUnreads[channelId]?.[parentId]
        const newPrev = get().threadNewCount[channelId]?.[parentId]
        const snapshot: ThreadReadSnapshot = {
          count: authPrev?.count,
          lastAt: authPrev?.lastAt,
          newCount: newPrev,
        }
        set((s) => {
          s.openThreadParentId = parentId
          // 打开即已读：权威映射与一期镜像同时乐观清零（服务端权威随后由 mark-read 广播收敛）。
          // 注意：必须「删除条目」而不是留 count:0——留 0 会让 markThreadRead 误判「无未读」而跳过上报。
          const authPer = { ...(s.threadUnreads[channelId] || {}) }
          if (authPer[parentId]) {
            delete authPer[parentId]
            s.threadUnreads[channelId] = authPer
            writeThreadMirror(channelId, authPer)
            const seenPer = { ...(s.threadSeenIds[channelId] || {}) }
            delete seenPer[parentId]
            s.threadSeenIds[channelId] = seenPer
          }
          const perChannel = { ...(s.threadNewCount[channelId] || {}) }
          if (perChannel[parentId] !== undefined) {
            // 打开即清零（打开 = 已读）：内存与 sessionStorage 同步收敛
            delete perChannel[parentId]
            s.threadNewCount[channelId] = perChannel
            writeThreadNewCount(channelId, perChannel)
          }
        }, false, 'message/openThreadSidebar')
        // A9 二期（DES §八.3）：打开抽屉即上报线程已读（去重 + debounce，避免快速开关产生请求风暴）
        // C-01：把打开前快照一并传下去，上报失败才能把未读原样恢复。
        get().markThreadRead(channelId, parentId, lastKnown, snapshot)
      },

      closeThreadSidebar: () => {
        set((s) => {
          s.openThreadParentId = null
        }, false, 'message/closeThreadSidebar')
      },

      loadThreadNewCount: (channelId) => {
        // A9 二期：权威已到达 → sessionStorage 仅作镜像，不再回灌（否则已读线程会被「复活」）
        if (get().threadAuthority[channelId]) return
        const saved = readThreadNewCount(channelId)
        if (Object.keys(saved).length === 0) return
        set((s) => {
          // merge 而非覆盖：内存里可能有恢复后才产生的新计数
          s.threadNewCount[channelId] = { ...(s.threadNewCount[channelId] || {}), ...saved }
          // 同步进权威视图：权威未到达前，胶囊统一从 threadUnreads 读，避免两套数据源打架
          const merged = { ...(s.threadUnreads[channelId] || {}) }
          for (const [parentId, count] of Object.entries(saved)) {
            if (!merged[parentId]) merged[parentId] = { count, lastAt: '' }
          }
          s.threadUnreads[channelId] = merged
        }, false, 'message/loadThreadNewCount')
      },

      // ---- A9 二期（DES-20261029-01 §7.4）：权威覆盖 / 增量 / 归零 ----
      setThreadUnreads: (channelId, entries) => {
        set((s) => {
          const map: Record<string, ThreadUnreadEntry> = {}
          for (const raw of entries || []) {
            const t = normalizeThreadUnread(raw)
            // 服务端只返回未读 > 0 的线程；count 必须 > 0 才入表（0 表示已读，不渲染）
            if (t.parentId && t.count > 0) map[t.parentId] = { count: t.count, lastAt: t.lastAt }
          }
          // 规则 2：权威覆盖即重置基线——整频道替换（不是合并），并清空该频道去重集合
          s.threadUnreads[channelId] = map
          s.threadAuthority[channelId] = true
          s.threadSeenIds[channelId] = {}
          // 一期 sessionStorage 降级为镜像（首屏占位）
          const counts: Record<string, number> = {}
          for (const [pid, e] of Object.entries(map)) counts[pid] = e.count
          s.threadNewCount[channelId] = counts
          writeThreadNewCount(channelId, counts)
        }, false, 'message/threadUnread/authoritative')
      },

      bumpThreadUnread: (channelId, parentId, messageId, delta = 1) => {
        set((s) => {
          // 规则 1：按 messageId 去重，重连重放/重复投递不重复 +1
          const seenPer = { ...(s.threadSeenIds[channelId] || {}) }
          const seen = seenPer[parentId] || []
          if (messageId && seen.includes(messageId)) return
          const perEntry = { ...(s.threadUnreads[channelId] || {}) }
          const prev = perEntry[parentId]
          perEntry[parentId] = {
            count: (prev?.count || 0) + delta,
            lastAt: new Date().toISOString(),
          }
          s.threadUnreads[channelId] = perEntry
          if (messageId) {
            seenPer[parentId] = [...seen, messageId].slice(-THREAD_SEEN_CAP)
            s.threadSeenIds[channelId] = seenPer
          }
          const counts: Record<string, number> = {}
          for (const [pid, e] of Object.entries(perEntry)) if (e.count > 0) counts[pid] = e.count
          s.threadNewCount[channelId] = counts
          writeThreadNewCount(channelId, counts)
        }, false, 'message/threadUnread/bump')
      },

      setThreadUnreadCount: (channelId, parentId, count) => {
        set((s) => {
          // 规则 3：归零事件（mark-read 形态）优先——整体覆写该 parent 并清理其去重记录
          const authPer = { ...(s.threadUnreads[channelId] || {}) }
          const prev = authPer[parentId]
          if (count <= 0) delete authPer[parentId]
          else authPer[parentId] = { count, lastAt: prev?.lastAt || new Date().toISOString() }
          s.threadUnreads[channelId] = authPer
          const seenPer = { ...(s.threadSeenIds[channelId] || {}) }
          delete seenPer[parentId]
          s.threadSeenIds[channelId] = seenPer
          writeThreadMirror(channelId, authPer)
        }, false, 'message/threadUnread/setCount')
      },

      markThreadRead: (channelId, parentId, lastMessageId, snapshot) => {
        const key = `${channelId}:${parentId}`
        const token = lastMessageId || 'latest'
        const cur = get().threadUnreads[channelId]?.[parentId]
        const snapCount = snapshot && typeof snapshot.count === 'number' ? snapshot.count : undefined
        const snapNew = snapshot && typeof snapshot.newCount === 'number' ? snapshot.newCount : 0
        // C-01/C-02：open 路径的条目已被 openThreadSidebar 删掉（cur 必为 undefined），
        // 打开前到底有没有未读只能看快照：快照明确「无未读」→ 直接跳过，不为已读线程白发请求。
        // 直调路径（无快照）保持旧语义：权威未到也上报，避免漏标已读。
        let hasUnread: boolean
        if (cur) hasUnread = cur.count > 0
        else if (snapshot) hasUnread = (snapCount || 0) > 0 || snapNew > 0
        else hasUnread = true
        if (!hasUnread && (snapshot || !lastMessageId)) return
        // C-08（A′）：旧服务端（1.8.x）不认识 threadParentId，会把回复消息 id 当频道水位 →
        // 打开线程就会误清整个频道未读（并广播 unread_count_changed(0)）。故：
        //   · 旧服务端 → 不上报，仅本地清零（UI 即时收敛，不产生错误的服务端副作用）
        //   · 能力未知（还没拿到 /unread 响应、也无 WS 证据）→ 保守不动：既不清零也不上报
        const capability = getThreadUnreadCapability()
        if (capability === 'unknown') return
        if (capability === 'old') {
          get().setThreadUnreadCount(channelId, parentId, 0)
          return
        }
        // 去重：同键同 token 已成功上报过 → 不再发（快速重复打开同一线程）
        if (threadReadDedup.get(key) === token) return
        // 乐观清零（本地立即收敛，权威由 WS thread_unread_changed 归零形态兜底）
        // C-01：回滚基线取「当前条目 ?? 打开前快照」——open 路径当前条目已被删除，靠快照兜住。
        const prevCount = cur?.count ?? snapCount
        const prevLastAt = cur?.lastAt ?? snapshot?.lastAt
        get().setThreadUnreadCount(channelId, parentId, 0)
        // trailing debounce：合并「快速开关 / 连点多个线程」的连续上报
        const pending = threadReadTimers.get(key)
        if (pending) clearTimeout(pending)
        threadReadTimers.set(key, setTimeout(() => {
          threadReadTimers.delete(key)
          apiMarkChannelRead(channelId, lastMessageId, { threadParentId: parentId })
            .then(() => { threadReadDedup.set(key, token) })
            .catch(() => {
              // 失败回滚：恢复打开前的计数，允许下次重试（去重表不写入）
              if (typeof prevCount !== 'number' || prevCount <= 0) return
              const now = get().threadUnreads[channelId]?.[parentId]?.count
              if (now) return
              set((s) => {
                const authPer = { ...(s.threadUnreads[channelId] || {}) }
                authPer[parentId] = { count: prevCount, lastAt: prevLastAt || new Date().toISOString() }
                s.threadUnreads[channelId] = authPer
                writeThreadMirror(channelId, authPer)
              }, false, 'message/threadUnread/rollback')
              // C-01：open 时同时删掉了一期本地计数（含 sessionStorage 镜像），回滚要一并恢复，
              // 否则「无权威/旧服务端」场景下失败后徽标仍永久消失。
              if (snapshot && typeof snapshot.newCount === 'number' && snapshot.newCount > 0) {
                const restoreNew = snapshot.newCount
                set((s) => {
                  const perChannel = { ...(s.threadNewCount[channelId] || {}) }
                  perChannel[parentId] = restoreNew
                  s.threadNewCount[channelId] = perChannel
                  writeThreadNewCount(channelId, perChannel)
                }, false, 'message/threadUnread/rollback/newCount')
              }
            })
        }, THREAD_READ_DEBOUNCE_MS))
      },

      addReaction: async (messageId, emoji) => {
        await apiAddReaction(messageId, emoji)
        // Refresh messages for the active channel would be handled by caller
      },

      removeReaction: async (messageId, emoji) => {
        await apiRemoveReaction(messageId, emoji)
      },

      setUnread: (channelId, unread) => {
        set((s) => {
          s.unreadMap[channelId] = unread
        }, false, 'message/setUnread')
      },

      bumpUnread: (channelId, opts) => {
        set((s) => {
          const cur = s.unreadMap[channelId]
          const prevUnread = cur?.unread || 0
          const prevMentions = cur?.mentions || 0
          s.unreadMap[channelId] = {
            channelId,
            unread: prevUnread + 1,
            // mentions 是 unread 的子集（提及消息同时也是一条未读消息），只单独计数不双算
            mentions: prevMentions + (opts?.mention ? 1 : 0),
            firstUnreadId: cur?.firstUnreadId ?? null,
          }
        }, false, 'message/bumpUnread')
      },

      clearUnread: (channelId) => {
        set((s) => {
          delete s.unreadMap[channelId]
        }, false, 'message/clearUnread')
      },

      setFirstUnreadId: (id, channelId) => {
        set((s) => {
          if (channelId) s.firstUnreadByChannel[channelId] = id
          else if (id === null) s.firstUnreadByChannel = {}
          s.firstUnreadId = id
        }, false, 'message/setFirstUnreadId')
      },

      clearFirstUnreadAnchor: (channelId) => {
        set((s) => {
          delete s.firstUnreadByChannel[channelId]
          s.firstUnreadId = null
        }, false, 'message/clearFirstUnreadAnchor')
      },

      setLinkPreview: (url, preview) => {
        set((s) => {
          s.linkPreviews[url] = preview
        }, false, 'message/setLinkPreview')
      },

      clearChannelMessages: (channelId) => {
        set((s) => {
          delete s.messages[channelId]
          delete s.firstUnreadByChannel[channelId]
        }, false, 'message/clear')
      },
      }
    }),
    { name: 'MessageStore' }
  )
)
