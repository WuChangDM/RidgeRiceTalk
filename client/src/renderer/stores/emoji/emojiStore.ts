import { create } from 'zustand'
import { devtools } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import { useEffect } from 'react'
import type { ServerEmoji } from '@shared/types'
import {
  getEmojis,
  createEmoji as apiCreateEmoji,
  deleteEmoji as apiDeleteEmoji,
  fetchEmojiBlob,
} from '@shared/api-core'
import { useAuthStore } from '../auth/authStore'
import { useUIStore } from '../ui/uiStore'
import { usePresenceStore } from '../presence/presenceStore'
import { setEmojiRenderBridge } from '@lib/markdown'

/**
 * B7 空间自定义表情 store（DES-20261002-01 §4.7 轻量版）。
 *
 * 职责：
 * - 列表：进主界面 loadEmojis 拉取本空间表情（win 端单空间模型，spaceId 省略走 JWT 当前空间）；
 * - blob 通道：`GET /emojis/:id/file` 需要 Authorization header，`<img src>` 带不了——
 *   统一走 fetchEmojiBlob（鉴权 fetch → Blob）→ URL.createObjectURL，按表情 id 缓存
 *   objectURL。组件卸载**不**撤销（消息流里同一表情反复出现，缓存即复用）；
 *   登出/token 失效/切服时统一 revokeAll（App.tsx 接线），防跨服务器泄漏；
 * - 广播：服务端 emoji_created/emoji_deleted 按空间定向送达，App.tsx 白名单转发
 *   applyEmojiBroadcast → created 全量刷新 / deleted 局部移除+revoke；
 * - 渲染桥接：模块顶层向 lib/markdown 注入 EmojiRenderBridge（名字集合 + objectURL hook），
 *   markdown 渲染层不直接依赖本 store（保持纯渲染可移植，§7.1）。
 *
 * 纪律：toast 沿用 voiceStore 先例经 useUIStore.getState().addToast；失败静默降级
 * （表情是增强功能，拉取失败不阻塞消息渲染，console.debug 留痕）。
 */

/** 每空间表情数量上限（服务端同值，用于前端提示；权威判定在服务端） */
export const EMOJI_LIMIT_PER_SPACE = 50
/** 前端上传校验：名称 [a-z0-9_] 2-32（与服务端正则同口径） */
export const EMOJI_NAME_PATTERN = /^[a-z0-9_]{2,32}$/
/** 单文件 ≤128KB（服务端同值） */
export const EMOJI_FILE_MAX_BYTES = 128 * 1024
/** 允许的图片类型 */
export const EMOJI_ACCEPTED_TYPES = ['image/png', 'image/gif', 'image/webp']

export interface EmojiState {
  /** 本空间表情列表（loadEmojis 成功后填充） */
  emojis: ServerEmoji[]
  /** id → objectURL 缓存（组件卸载不撤销；登出/切服统一 revoke）。Record 而非 Map：immer 无需 MapSet 插件 */
  blobUrls: Record<string, string>
  loading: boolean
  /** NJ-8：上次 loadEmojis 成功时间戳（ms）；0=尚未加载。picker 打开时的 TTL 判据 */
  lastLoadedAt: number
}

export interface EmojiActions {
  /** 拉取本空间表情列表（进主界面时与广播 created 时调用）；失败静默（debug 日志） */
  loadEmojis: (spaceId?: string) => Promise<void>
  /** id → objectURL；缓存未命中触发异步拉取并返回 undefined（就绪后响应式更新） */
  getBlobUrl: (id: string) => string | undefined
  /** 触发单个表情的 blob 拉取（幂等，in-flight 去重） */
  ensureBlobUrl: (id: string) => Promise<void>
  /** 名字是否命中本空间表情（markdown 桥接快检；store 未加载时自然 false → 原文保留） */
  hasName: (name: string) => boolean
  /** 上传（picker 表单调用）：成功刷新列表 + toast；失败原样抛出由组件映射错误码提示 */
  createFromPicker: (name: string, file: File, spaceId?: string) => Promise<void>
  /** 删除：成功局部移除 + revoke + toast；失败原样抛出（权限不足等） */
  removeEmoji: (id: string) => Promise<void>
  /** 广播消费：emoji_created → 全量刷新；emoji_deleted → 局部移除 + revoke（幂等） */
  applyEmojiBroadcast: (type: 'emoji_created' | 'emoji_deleted', payload?: { id?: string }) => void
  /**
   * B1-2（NJ-8 族）：WS 断线重连后重拉表情列表。
   * emoji_created/emoji_deleted 广播走服务端按用户投递（不依赖订阅），但断线
   * 期间的广播本身会丢——重连后统一重拉一次列表兜底（幂等，孤儿 objectURL 由
   * loadEmojis 的差集清理回收）。
   */
  resubscribe: () => void
  /**
   * NJ-8：picker 打开时保鲜检查——距上次成功加载超过 maxAgeMs（默认 60s）自动重拉。
   * 与广播重拉路径共存：广播即时刷新，本兜底覆盖「断线期间广播丢失 + 无重连事件」
   * 及「他端上传早于本端首次打开 picker」的会话内陈旧列表。幂等（新鲜则 no-op）。
   */
  ensureFreshEmojis: (maxAgeMs?: number) => void
  /** 登出/切服：revoke 全部 objectURL 并清空状态 */
  reset: () => void
}

export type EmojiStore = EmojiState & EmojiActions

/** in-flight 拉取去重（不放 store state：无渲染语义） */
const inflightBlobs = new Set<string>()

/** 前端上传校验：返回错误文案，null 表示通过（与服务端校验同口径的前置快检） */
export function validateEmojiUpload(name: string, file: File): string | null {
  if (!EMOJI_NAME_PATTERN.test(name)) return '名称限小写字母、数字、下划线，2-32 位'
  if (file.size > EMOJI_FILE_MAX_BYTES) return '表情文件不能超过 128KB'
  if (!EMOJI_ACCEPTED_TYPES.includes(file.type)) return '仅支持 PNG/GIF/WebP 图片'
  return null
}

/** 服务端错误码 → 中文提示（api-core 已优先取 chinese_message，此处兜底映射） */
export function mapEmojiError(err: unknown): string {
  const code: string = (err as any)?.code || ''
  const byCode: Record<string, string> = {
    EMOJI_PERMISSION_DENIED: '你没有权限管理自定义表情',
    EMOJI_NOT_FOUND: '表情不存在或已被删除',
    EMOJI_NAME_TAKEN: '该表情名称已被占用',
    EMOJI_NAME_INVALID: '名称限小写字母、数字、下划线，2-32 位',
    EMOJI_LIMIT_REACHED: '本空间自定义表情数量已达上限',
    EMOJI_FILE_TOO_LARGE: '表情文件不能超过 128KB',
    EMOJI_FILE_INVALID: '仅支持 PNG/GIF/WebP 图片',
  }
  const fallback = (err as any)?.message || '操作失败，请稍后再试'
  return byCode[code] || fallback
}

export const useEmojiStore = create<EmojiStore>()(
  devtools(
    immer((set, get) => ({
      emojis: [],
      blobUrls: {},
      loading: false,
      lastLoadedAt: 0,

      loadEmojis: async (spaceId) => {
        set((s) => { s.loading = true }, false, 'emoji/load/start')
        try {
          const res = (await getEmojis(spaceId)) as any
          const list: ServerEmoji[] = Array.isArray(res?.data) ? res.data : []
          set((s) => {
            // 孤儿 objectURL 差集清理（审核 R-5①）：新列表已不含的表情，其 objectURL
            // 无法再被渲染命中，就地 revoke 回收（组件卸载不撤销策略下，列表刷新是
            // 批量回收入口；命中渲染中的表情因 store 响应式订阅会自动降级为文本占位）
            const validIds = new Set(list.map((e) => e.id))
            for (const [id, url] of Object.entries(s.blobUrls)) {
              if (!validIds.has(id)) {
                try { URL.revokeObjectURL(url) } catch { /* 忽略 */ }
                delete s.blobUrls[id]
              }
            }
            s.emojis = list
            s.loading = false
            // NJ-8：记录成功加载时间，供 picker 打开时的 TTL 保鲜判据
            s.lastLoadedAt = Date.now()
          }, false, 'emoji/load/success')
        } catch (err) {
          // 表情是增强功能：拉取失败静默降级（picker 空态、消息原名保留），不打扰用户
          console.debug('[emojiStore] 表情列表拉取失败:', err)
          set((s) => { s.loading = false }, false, 'emoji/load/error')
        }
      },

      getBlobUrl: (id) => {
        const hit = get().blobUrls[id]
        if (hit) return hit
        void get().ensureBlobUrl(id)
        return undefined
      },

      ensureBlobUrl: async (id) => {
        if (inflightBlobs.has(id)) return
        const emoji = get().emojis.find((e) => e.id === id)
        if (!emoji) return
        const path = emoji.url || `/api/v1/emojis/${encodeURIComponent(id)}/file`
        inflightBlobs.add(id)
        try {
          const blob = await fetchEmojiBlob(path)
          // 世代守卫（审核 R-5②）：await 期间若发生 reset（切服/登出）或列表刷新把该
          // 表情移除，旧回调不得再把旧服数据写进新世代缓存
          if (!get().emojis.some((e) => e.id === id)) return
          const objectUrl = URL.createObjectURL(blob)
          set((s) => { s.blobUrls[id] = objectUrl }, false, 'emoji/blob/ready')
        } catch (err) {
          console.debug('[emojiStore] 表情图片拉取失败:', id, err)
        } finally {
          inflightBlobs.delete(id)
        }
      },

      hasName: (name) => get().emojis.some((e) => e.name === name),

      createFromPicker: async (name, file, spaceId) => {
        await apiCreateEmoji(spaceId, name, file)
        // 成功：立即全量刷新（广播 emoji_created 也会到，applyEmojiBroadcast 幂等）
        await get().loadEmojis(spaceId)
        useUIStore.getState().addToast({ type: 'success', title: `表情 :${name}: 已上传` })
      },

      removeEmoji: async (id) => {
        await apiDeleteEmoji(id)
        set((s) => {
          const hit = s.blobUrls[id]
          if (hit) {
            try { URL.revokeObjectURL(hit) } catch { /* 忽略 */ }
            delete s.blobUrls[id]
          }
          s.emojis = s.emojis.filter((e) => e.id !== id)
        }, false, 'emoji/remove')
        useUIStore.getState().addToast({ type: 'success', title: '表情已删除' })
      },

      applyEmojiBroadcast: (type, payload) => {
        if (type === 'emoji_created') {
          // 全量刷新：广播 payload 只带 id/name 等摘要，creatorId/url 等完整字段拉列表拿
          void get().loadEmojis()
          return
        }
        // emoji_deleted：局部移除 + revoke（本人删除已在 removeEmoji 处理，此处幂等兜底）
        const id = payload?.id
        if (!id) return
        set((s) => {
          const hit = s.blobUrls[id]
          if (hit) {
            try { URL.revokeObjectURL(hit) } catch { /* 忽略 */ }
            delete s.blobUrls[id]
          }
          s.emojis = s.emojis.filter((e) => e.id !== id)
        }, false, 'emoji/broadcast/deleted')
      },

      // B1-2：WS 重连后重拉列表（断线期间的增删广播丢失的兜底；失败静默）
      resubscribe: () => {
        void get().loadEmojis()
      },

      // NJ-8：picker 打开时的 TTL 保鲜检查。仅在超过 maxAgeMs 未刷新时重拉，
      // 避免每次打开 picker 都打接口；正在加载中不重复发起（loadEmojis 自身幂等）。
      ensureFreshEmojis: (maxAgeMs = 60_000) => {
        const { lastLoadedAt, loading } = get()
        if (loading) return
        if (lastLoadedAt > 0 && Date.now() - lastLoadedAt < maxAgeMs) return
        void get().loadEmojis()
      },

      reset: () => {
        for (const url of Object.values(get().blobUrls)) {
          try { URL.revokeObjectURL(url) } catch { /* 忽略 */ }
        }
        set((s) => {
          s.blobUrls = {}
          s.emojis = []
          s.loading = false
          s.lastLoadedAt = 0
        }, false, 'emoji/reset')
      },
    })),
    { name: 'EmojiStore' }
  )
)

// ── markdown 渲染桥接注入（模块顶层一次性） ─────────────────────────────
// markdown.tsx 保持纯渲染层：通过注入的 bridge 取「名字是否命中 + objectURL hook」，
// 依赖方向 emojiStore → lib/markdown（反向零依赖），未来移植 markdown.tsx 到其他端
// 不携带 store 代码（§7.1 可移植性）。
setEmojiRenderBridge({
  hasName: (name) => useEmojiStore.getState().hasName(name),
  useEmojiUrl: (name) => {
    const url = useEmojiStore((s) => {
      const hit = s.emojis.find((e) => e.name === name)
      return hit ? s.blobUrls[hit.id] : undefined
    })
    // 未就绪时触发拉取（就绪后上方响应式订阅触发重渲，img 顶替占位文本）
    const emojiId = useEmojiStore((s) => s.emojis.find((e) => e.name === name)?.id)
    const ready = !!url
    usePullEmoji(emojiId, ready)
    return url
  },
})

// 内部辅助 hook：避免在注入对象字面量里内联 useEffect 声明（保持可读）
function usePullEmoji(id: string | undefined, ready: boolean) {
  useEffect(() => {
    if (!id || ready) return
    void useEmojiStore.getState().ensureBlobUrl(id)
  }, [id, ready])
}

// ── 权限判定（picker 上传/删除按钮显隐口径） ───────────────────────────
// 服务端权限：上传=全局 OWNER / 空间 Owner / 空间管理员；删除=创建者本人 / 空间管理员 / 全局 OWNER。
// 前端口径（如实从简）：全局角色取 authStore.user.role；空间角色取 presenceStore.members
// 中当前用户的 role（getMembers 返回的空间成员角色，owner/admin）。moderator 不算管理员。
export function canManageEmojis(): boolean {
  const user = useAuthStore.getState().user
  if (!user) return false
  if (user.role === 'owner' || user.role === 'admin') return true
  const member = getPresenceRole(user.id)
  return member === 'owner' || member === 'admin'
}

export function canDeleteEmoji(creatorId?: string): boolean {
  if (canManageEmojis()) return true
  const user = useAuthStore.getState().user
  return !!user && !!creatorId && user.id === creatorId
}

function getPresenceRole(userId: string): string | undefined {
  return usePresenceStore.getState().members.find((m) => m.userId === userId)?.role
}
