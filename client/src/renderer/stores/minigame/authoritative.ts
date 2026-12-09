import { getMinigameState } from '@shared/api-core'
import { useMinigameStore } from './minigameStore'

/**
 * 解析服务端返回的 state 字段。GetState 返回的是 JSON 字符串，但兼容对象形态。
 * 空的 / 无法解析的 payload 返回 null，调用方据此保留既有局面。
 */
export function parseStatePayload(state: unknown): Record<string, any> | null {
  if (typeof state === 'string' && state) {
    try {
      const parsed = JSON.parse(state)
      if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) return parsed
    } catch {
      return null
    }
    return null
  }
  if (state && typeof state === 'object') return state as Record<string, any>
  return null
}

/**
 * 拉取会话的权威状态并写入 store。
 *
 * 服务端是唯一权威：客户端只负责渲染与提交动作，任何进入对局 / 收到广播 /
 * 断线重连的时机都应调用本函数，避免依赖「发起方提交的 payload」拼局面，
 * 也避免进入对局时 gameState 为 null 而渲染空棋盘。
 */
export function refreshMinigameState(sessionId: string): Promise<void> {
  return getMinigameState(sessionId)
    .then((stateRes: any) => {
      const data = stateRes?.data
      if (!data) return
      const s = useMinigameStore.getState()
      // 期间可能已离开房间 / 换了会话，丢弃过期响应。
      if (!s.currentSession || s.currentSession.sessionId !== sessionId) return
      // 只在状态真的变化时替换 session 对象：轮询每 3s 一次，
      // 无条件 `{...session}` 会让依赖 session 对象的效果每次都重跑。
      if (data.status && data.status !== s.currentSession.status) {
        s.setCurrentSession({ ...s.currentSession, status: data.status })
      }
      s.setPlayers(data.players || [])
      s.setSpectators(data.spectators || [])
      const next = parseStatePayload(data.state)
      if (next) s.setGameState(next)
    })
    .catch((err) => {
      // 轮询失败不阻塞 UI（广播与下一轮轮询会兜底），但必须留痕：
      // 心跳依赖这条请求，静默失败会让「思考超时被判负」无从排查（规则 1）。
      console.warn('[minigame] 拉取权威状态失败 sessionId=%s', sessionId, err)
    })
}
