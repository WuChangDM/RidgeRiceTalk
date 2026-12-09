// A9 二期 C-08（DES-20261029-01 §七）—— 服务端「线程未读」能力嗅探（纯函数 + API origin 分键缓存）。
//
// 背景：A9 二期客户端会把「打开线程」上报为 `POST /channels/:id/mark-read {threadParentId}`。
// 1.8.x 旧服务端不认识 threadParentId，会把回复消息 id 当作**频道**水位处理 → 打开线程等于
// 把整个频道标已读（并按 channel 广播 unread_count_changed(0)），用户频道未读凭空消失。
// 旧服务端也不发 threadUnreads 字段，因此可以用 GET /channels/:id/unread 的响应形状嗅探能力：
//   · data.threadUnreads 是数组  → 新服务端（支持），正常上报
//   · data 是对象但缺该字段      → 旧服务端（不支持），只做本地清零、绝不上报
//   · 还没拿到响应 / 缓存为空    → 未知，保守不动（不清零也不上报）
//
// 缓存按**后端 API origin**（getApiBase()，而非 window.location.origin —— 后者在 Electron
// 渲染进程里是应用自身地址、与自托管服务器无关）分键写入 localStorage，键：
// `rrt_server_caps:<api origin>`，值为 'new' | 'old'。切换自托管服务器后自动换键，
// 内存缓存同时失效，避免把 A 服务器的结论带到 B 服务器。
//
// 明确不做：探测服务端版本号（version.Server 与客户端版本语义独立，做门控会恒真误判）。

import { getApiBase } from '@shared/api-core'

export type ThreadUnreadCapability = 'new' | 'old' | 'unknown'

const STORAGE_KEY_PREFIX = 'rrt_server_caps:'

/** 内存缓存（null = 本次运行在该 origin 下还没嗅探过；与 localStorage 同源） */
let cached: ThreadUnreadCapability | null = null
/** 内存缓存对应的后端 origin（用于切服时失效） */
let cachedOrigin: string | null = null

/** 当前后端 origin（getApiBase 尚未设置 / 非法 URL 时回退 'unknown'） */
export function threadUnreadBackendOrigin(): string {
  try {
    const base = getApiBase()
    if (!base) return 'unknown'
    return new URL(base).origin
  } catch {
    return 'unknown'
  }
}

/** 缓存键：按后端 origin 分键，避免切换服务器后沿用上一台的能力判断 */
export function threadUnreadCapabilityStorageKey(): string {
  return `${STORAGE_KEY_PREFIX}${threadUnreadBackendOrigin()}`
}

/** 当前已知能力（未嗅探过 = 'unknown'） */
export function getThreadUnreadCapability(): ThreadUnreadCapability {
  const origin = threadUnreadBackendOrigin()
  // 切服后内存缓存作废：不同服务器能力可能不同
  if (cachedOrigin !== origin) {
    cached = null
    cachedOrigin = null
  }
  if (cached) return cached
  try {
    const raw = localStorage.getItem(threadUnreadCapabilityStorageKey())
    if (raw === 'new' || raw === 'old') {
      cached = raw
      cachedOrigin = origin
    }
  } catch { /* localStorage 不可用 → 本次运行保持 unknown（保守不动） */ }
  return cached ?? 'unknown'
}

function persist(capability: 'new' | 'old'): void {
  const origin = threadUnreadBackendOrigin()
  cached = capability
  cachedOrigin = origin
  try { localStorage.setItem(`${STORAGE_KEY_PREFIX}${origin}`, capability) } catch { /* 降级为纯内存 */ }
}

/**
 * 依据 GET /channels/:id/unread 的响应体嗅探能力（调用方只在拿到 2xx 响应时调用）。
 * 注意：网络失败 / 无响应不要调用本函数（保持未知，避免把偶发故障误判成旧服务端）。
 */
export function noteThreadUnreadCapabilityFromUnread(data: unknown): void {
  if (!data || typeof data !== 'object') return
  const payload = data as { threadUnreads?: unknown }
  persist(Array.isArray(payload.threadUnreads) ? 'new' : 'old')
}

/** WS 收到 thread_unread_changed 本身即为能力强证据（旧服务端不可能发出该事件） */
export function noteThreadUnreadSupported(): void {
  persist('new')
}

/** 仅测试用：清空内存与 localStorage 缓存（用例隔离；生产代码不调用） */
export function resetThreadUnreadCapabilityForTest(): void {
  cached = null
  cachedOrigin = null
  try { localStorage.removeItem(threadUnreadCapabilityStorageKey()) } catch { /* ignore */ }
}
