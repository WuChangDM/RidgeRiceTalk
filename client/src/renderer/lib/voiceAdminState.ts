// H3（task-186）：管理员踢人/静音的判定纯逻辑。
//
// 这两件事客户端拿不到「管理员操作」的显式事件，只能从两个可观测信号反推：
//   1) LiveKit `RoomEvent.Disconnected` 的 `DisconnectReason`：
//      `PARTICIPANT_REMOVED`（枚举值 4，`node_modules/livekit-client` 的
//      `livekit.DisconnectReason` 中 `SERVER_SHUTDOWN=3 / PARTICIPANT_REMOVED=4`）
//      来自服务端 RemoveParticipant API —— 即「被管理员踢出语音」；
//   2) `voice_participants_updated` 广播里自己那条 `isMuted=true`，而本地
//      `voiceStore.muted === false`（用户没按静音键）→ 判定为「管理员静音」。
//
// 之所以抽成纯函数：语音 store 是 2000+ 行、依赖 WebRTC/Electron 的巨物，
// 直接在 store 里断言这些分支要么跑不起来，要么得 mock 一大片。

/** LiveKit `DisconnectReason.PARTICIPANT_REMOVED`（服务端 RemoveParticipant API 触发） */
export const DISCONNECT_REASON_PARTICIPANT_REMOVED = 4
/** LiveKit `DisconnectReason.SERVER_SHUTDOWN`（服务端重启/关停） */
export const DISCONNECT_REASON_SERVER_SHUTDOWN = 3

export type DisconnectCategory = 'self' | 'kick' | 'server-shutdown' | 'network'

export interface DisconnectExplanation {
  category: DisconnectCategory
  /** 提示标题（空串 = 不弹提示，如用户自己离开） */
  title: string
  /** 提示内容 */
  content: string
}

/**
 * 把 LiveKit 断开原因翻译成给用户看的提示。
 *
 * 关键语义（task-186）：
 *   · 被踢 → 明确说「被管理员移出」，且**不自动重连**（调用方不得调用 joinVoice）；
 *   · 服务端关停 → 说「服务端重启」，同样不自动重连（半分钟后服务端起来用户自己再进）；
 *   · 其它 → 沿用「非预期断线」的通用提示。
 */
export function explainVoiceDisconnect(reason: number | undefined): DisconnectExplanation {
  // 1 = CLIENT_INITIATED（用户自己点离开）；undefined 视为未知原因
  if (reason === 1) return { category: 'self', title: '', content: '' }
  if (reason === DISCONNECT_REASON_PARTICIPANT_REMOVED) {
    return {
      category: 'kick',
      title: '你已被移出语音频道',
      content: '管理员已将你踢出该语音频道，请联系管理员后重新加入（不会自动重连）',
    }
  }
  if (reason === DISCONNECT_REASON_SERVER_SHUTDOWN) {
    return {
      category: 'server-shutdown',
      title: '语音服务已断开',
      content: '语音服务正在重启，请稍后重新加入频道（不会自动重连）',
    }
  }
  return { category: 'network', title: '语音连接已断开', content: '非预期断线，请重新加入' }
}

/**
 * 是否应把「服务端说我在静音」标记为「管理员已静音」。
 *
 * 只在「本地没静音 + 服务端说静音 + 之前不是管理员静音态」时翻转，
 * 避免用户自己点静音（本地 muted=true）被误标成管理员操作，
 * 也避免每次全量广播都重复弹提示。
 */
export function shouldFlagAdminMuted(input: {
  localMuted: boolean
  remoteMuted: boolean | undefined
  previousAdminMuted: boolean
}): boolean {
  if (input.remoteMuted !== true) return false
  if (input.localMuted) return false
  return !input.previousAdminMuted
}
