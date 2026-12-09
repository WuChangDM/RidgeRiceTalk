// T9/审计 N10 —— typing 指示器纯逻辑（发送防抖 / 超时清理 / 文案拼装）。
//
// 服务端协议（ridgericetalk server/internal/realtime/hub.go case "typing"）：
//   入站 { type: "typing", payload: { channelId } }
//   出站 { type: "typing", payload: { userId, channelId } }，经 BroadcastToChannel
//   定向发给该频道的 WS 订阅者（订阅经 AuthorizeChannel 鉴权），非全域广播。
// 服务端没有「停止输入」事件：指示器一律靠客户端超时自然消失。

// 发送防抖：持续输入时每 3s 最多发一次 typing 事件，避免每个按键都广播。
export const TYPING_SEND_DEBOUNCE_MS = 3000

// 显示超时：收到 typing 后最多显示 5s，期间无续发自动消失。
// 必须大于发送防抖窗口（3s），否则对方持续输入也会在两次续发之间闪烁消失。
export const TYPING_DISPLAY_TIMEOUT_MS = 5000

// 是否应当发送 typing 事件：从未发过，或距上次发送已超过防抖窗口。
export function shouldSendTyping(
  lastSentAt: number | null,
  now: number,
  debounceMs: number = TYPING_SEND_DEBOUNCE_MS
): boolean {
  if (lastSentAt === null) return true
  return now - lastSentAt >= debounceMs
}

// channelId 内的输入中用户表：userId → 最近一次 typing 时刻（ms 时间戳）
export type TypingMap = Record<string, number>

// 剔除超过 timeoutMs 未续发的用户（超时自然消失）。返回新对象，不修改入参。
export function pruneTypers(
  map: TypingMap,
  now: number,
  timeoutMs: number = TYPING_DISPLAY_TIMEOUT_MS
): TypingMap {
  const next: TypingMap = {}
  for (const userId of Object.keys(map)) {
    if (now - map[userId] < timeoutMs) next[userId] = map[userId]
  }
  return next
}

// 排除自己：自己的 typing 事件不显示（服务端不剔除发送者，由客户端过滤）。
export function filterSelfTyping(userIds: string[], selfUserId: string | null | undefined): string[] {
  if (!selfUserId) return userIds
  return userIds.filter((id) => id !== selfUserId)
}

// 指示器文案：1 人显示名字；多人显示「N 人正在输入」；无人输入返回 null（不渲染）。
export function formatTypingLabel(userIds: string[], resolveName: (userId: string) => string): string | null {
  if (userIds.length === 0) return null
  if (userIds.length === 1) return `${resolveName(userIds[0])} 正在输入…`
  return `${userIds.length} 人正在输入…`
}
