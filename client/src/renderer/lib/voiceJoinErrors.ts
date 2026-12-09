/**
 * A4/N28 语音加入失败分类与文案（DES-20261002-01 §3.4）
 *
 * voiceStore.joinVoice 失败时写入 joinError { kind, detail, channelId, relayAttempted? }；
 * VoiceRoom 错误面板与 Sidebar 兜底 toast 都经 joinErrorText() 取统一文案，纯函数便于单测。
 */

export type VoiceJoinErrorKind =
  | 'token_failed'       // GET /api/voice/token 非 200 / 网络错
  | 'signaling_failed'   // room.connect reject（信令 7880 不可达）
  | 'media_timeout'      // 10s 连接计时器到（ICE 未完成，典型：UDP 7882 被防火墙拦截）
  | 'joined_api_failed'  // POST /voice/join 失败

export interface VoiceJoinError {
  kind: VoiceJoinErrorKind
  detail: string
  /** 失败所属频道——MainLayout 据此决定是否在当前频道渲染错误面板 */
  channelId: string | null
  /** 本次失败是否已尝试过 relay（强制 TCP）——用于追加「服务器未启用 TURN」指引 */
  relayAttempted?: boolean
}

/** kind → 用户可操作文案（与设计 §3.4 表格对齐） */
export const JOIN_ERROR_KIND_TEXT: Record<VoiceJoinErrorKind, string> = {
  token_failed: '无法获取语音凭证：网络异常或账号权限不足，请稍后重试。',
  signaling_failed: '无法连接语音服务器（信令端口 TCP 7880 不可达）：请检查服务器防火墙是否放行 7880 端口。',
  media_timeout: '媒体连接超时（10 秒内未完成连接）：服务器 UDP 7882 端口可能被防火墙拦截，可尝试「以 TCP 模式重试」。',
  joined_api_failed: '加入语音频道失败：服务器拒绝了本次加入请求。',
}

/** 单条 joinError 的完整展示文案：kind 主文案 +（TCP 重试仍失败时的 TURN 指引） */
export function joinErrorText(err: Pick<VoiceJoinError, 'kind' | 'detail' | 'relayAttempted'>): string {
  const base = err.detail?.trim() ? `${JOIN_ERROR_KIND_TEXT[err.kind]}（${err.detail.trim()}）` : JOIN_ERROR_KIND_TEXT[err.kind]
  if (err.kind === 'media_timeout' && err.relayAttempted) {
    return '强制 TCP（TURN 中继）模式连接仍超时：服务器可能未启用 TURN 中继，请联系管理员在部署 LiveKit 时加 --enable-turn 参数。'
  }
  return base
}

/**
 * 构造强制 TCP（仅中继）时的 RTCConfiguration。
 *
 * 字段核实（node_modules/livekit-client/dist/src/options.d.ts）：
 * - rtcConfig 位于 RoomConnectOptions（Room.connect(url, token, opts) 第三参数），
 *   类型 RTCConfiguration（DOM 标准）；
 * - RTCIceServer 的地址字段名为 urls（复数，string | string[]）；
 * - iceTransportPolicy: 'relay' 使浏览器只收集中继候选（STUN 不产生候选），
 *   因此即便信令下发的 iceServers 含 stun: 条目也无需过滤——policy 已天然屏蔽。
 * 若上游 token 响应带 iceServers，则防御性过滤只保留 turn:/turns: 再透传。
 */
export function buildRelayRtcConfig(rawServers?: unknown): RTCConfiguration {
  const cfg: RTCConfiguration = { iceTransportPolicy: 'relay' }
  if (Array.isArray(rawServers)) {
    const turns = rawServers
      .map((s) => (s && typeof s === 'object' ? (s as { urls?: unknown }).urls : undefined))
      .flat()
      .filter((u): u is string => typeof u === 'string' && /^(turn|turns):/i.test(u))
    if (turns.length) cfg.iceServers = turns.map((u) => ({ urls: u }))
  }
  return cfg
}
