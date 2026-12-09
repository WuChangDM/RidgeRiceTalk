// 私信（DM）前端工具：会话对方解析、成员名回显、消息流合并。
//
// 服务端契约（`ridgericetalk/server/internal/dm/service.go:GetOrCreateDMChannel`）：
// DM 会话复用通用 Channel 模型，`type='DM'`，`name` 固定为 `DM:<userAId>-<userBId>`
// （创建时按「发起方-接收方」顺序落库，取回已有会话时不重排），因此客户端只能
// 从 name 反解对方 userID —— 本项目 user id 形如 `u_<随机串>`，历史上不含 '-'，
// 但仍按「先用自己 id 做前缀/后缀匹配、再退回首个 '-' 切分」的保守顺序解析，
// 避免将来 id 含 '-' 时把对方 id 截断。

export const DM_CHANNEL_NAME_PREFIX = 'DM:'

/**
 * 从 DM 会话名解析会话对方 userID。
 *
 * - 名字不是 `DM:` 开头 / 无法解析 → null（调用方按「私信会话」兜底展示）
 * - 已知自己 id：优先按 `DM:<self>-<peer>` / `DM:<peer>-<self>` 前后缀匹配，
 *   这样即便对方 id 里含 '-' 也不会截断
 */
export function parseDmPeerId(
  channelName: string | null | undefined,
  selfUserId: string | null | undefined,
): string | null {
  if (!channelName || !channelName.startsWith(DM_CHANNEL_NAME_PREFIX)) return null
  const rest = channelName.slice(DM_CHANNEL_NAME_PREFIX.length).trim()
  if (!rest) return null
  const self = (selfUserId || '').trim()
  if (self) {
    if (rest.startsWith(`${self}-`)) return rest.slice(self.length + 1) || null
    if (rest.endsWith(`-${self}`)) return rest.slice(0, rest.length - self.length - 1) || null
  }
  const idx = rest.indexOf('-')
  if (idx <= 0 || idx === rest.length - 1) return rest
  const a = rest.slice(0, idx)
  const b = rest.slice(idx + 1)
  return a === self ? b : a
}

/** 会话对方展示名：优先成员列表里的显示名，其次「用户 <id 尾号>」兜底。 */
export function dmPeerLabel(
  peerId: string | null | undefined,
  members: ReadonlyArray<{ userId: string; username: string }> | null | undefined,
): string {
  if (!peerId) return '私信会话'
  const hit = (members || []).find((m) => m.userId === peerId)
  if (hit?.username) return hit.username
  return `用户 ${peerId.replace(/^u_/, '').slice(-6)}`
}

/** 消息流合并：按 id 去重后按 createdAt 升序（缺时间戳的保持原有相对顺序）。 */
export function mergeDmMessages<T extends { id: string; createdAt?: string }>(
  ...lists: Array<ReadonlyArray<T> | null | undefined>
): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const list of lists) {
    for (const item of list || []) {
      if (!item || !item.id || seen.has(item.id)) continue
      seen.add(item.id)
      out.push(item)
    }
  }
  return out
    .map((item, index) => ({ item, index, ts: item.createdAt ? Date.parse(item.createdAt) : NaN }))
    .sort((a, b) => {
      const at = Number.isNaN(a.ts) ? Number.POSITIVE_INFINITY : a.ts
      const bt = Number.isNaN(b.ts) ? Number.POSITIVE_INFINITY : b.ts
      return at === bt ? a.index - b.index : at - bt
    })
    .map((entry) => entry.item)
}

/** 消息时间小标签（HH:mm，非法时间返回空串，避免界面出现 Invalid Date）。 */
export function dmMessageTimeLabel(createdAt: string | null | undefined): string {
  if (!createdAt) return ''
  const ts = Date.parse(createdAt)
  if (Number.isNaN(ts)) return ''
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}
