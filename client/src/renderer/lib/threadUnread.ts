// A9 一期（DES-20261001-01 §10.1）—— 线程新回复计数的 sessionStorage 持久化（纯函数）。
//
// 背景：线程已可用（线程侧栏）但无未读驱动。一期为纯客户端方案：
// 收到 message WS 事件且 payload.parentId 命中已加载父消息时累加计数，
// 内存（messageStore.threadNewCount）+ sessionStorage（rrt_thread_new_{channelId}）
// 双写防刷新丢失。二期服务端权威未读上线后由其接管。
// 明确不做：跨频道未读、线程独立静音；频道级未读行为不受本模块影响。
//
// 所有读写都 try-catch：sessionStorage 不可用（隐私模式 / 配额满）时静默降级为纯内存计数。

export type ThreadNewCountMap = Record<string, number> // parentId -> 未读新回复数

export const threadNewCountStorageKey = (channelId: string): string => `rrt_thread_new_${channelId}`

// 读回某频道的线程新回复计数（刷新恢复用）。坏数据 / 缺失一律返回空对象。
export function readThreadNewCount(channelId: string): ThreadNewCountMap {
  try {
    const raw = sessionStorage.getItem(threadNewCountStorageKey(channelId))
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: ThreadNewCountMap = {}
    for (const [parentId, count] of Object.entries(parsed)) {
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) out[parentId] = count
    }
    return out
  } catch {
    return {}
  }
}

// 整频道覆写写入（调用方传入内存中的最新全量，保持 sessionStorage 与内存一致）。
export function writeThreadNewCount(channelId: string, counts: ThreadNewCountMap): void {
  try {
    sessionStorage.setItem(threadNewCountStorageKey(channelId), JSON.stringify(counts))
  } catch { /* 降级为纯内存 */ }
}
