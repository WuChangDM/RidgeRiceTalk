import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { minigameAction } from '@shared/api-core'
import { useUIStore } from '@stores/ui/uiStore'
import {
  DRAW_OFFER_TTL_MS,
  MINIGAME_CONTROL_EVENT,
  abortRequest,
  beginRequest,
  controlAvailability,
  countdownSeconds,
  expirePendingDraw,
  finishRequest,
  initialControlState,
  pendingCountdownMs,
  reduceControlEvent,
  requestAction,
  responseAction,
  syncFromServerState,
  minigameControlErrorText,
  type Availability,
  type ControlActionKind,
  type ControlKind,
  type ControlState,
  type MinigameControlEvent,
} from '@lib/minigameControls'

export interface UseMinigameControlsArgs {
  /** 当前联机对局 sessionId；本地模式为 null。 */
  sessionId: string | null
  myUserId: string
  /** 联机对局且非观战：false 时完全不订阅、不发请求（本地模式不渲染这三个按钮）。 */
  active: boolean
  /** 权威 gameState：用于挂起请求/悔棋次数对账（断线、漏事件、刷新后自愈）。 */
  serverState?: unknown
  /** 对局是否已结束（winner/draw 有值）。 */
  ended: boolean
  /** 本局是否已有落子。 */
  hasMove: boolean
  /** 我是不是「上一手落子方」（服务端对 undo_request 的硬校验）。 */
  isLastMover: boolean
}

export interface MinigameControls {
  state: ControlState
  /** 求和倒计时剩余秒数（无挂起求和时为 null）。 */
  countdown: number | null
  /** 三个按钮的可用性（悔棋/求和/认输）。 */
  availability: Record<ControlActionKind, Availability>
  /** 发起悔棋/求和/认输（认输由调用方先做二次确认）。 */
  request: (kind: ControlActionKind) => Promise<void>
  /** 同意/拒绝对手的悔棋或求和请求。 */
  respond: (kind: ControlKind, accept: boolean) => Promise<void>
}

/**
 * 联机棋类「悔棋 / 求和 / 认输」的客户端接线。
 *
 * 事件来源：App.tsx 在 `minigame_event` 分支把整个广播 payload 以
 * `MINIGAME_CONTROL_EVENT` 自定义事件转发到 window；本 hook 按 gameId 过滤后归并到状态机。
 * 之所以不在 App.tsx 里直接改 store：确认条/等待态是「牌桌内」的瞬时 UI，多个棋类组件
 * 各自持有，放进全局 store 反而要在每个组件里清理。
 */
export function useMinigameControls({
  sessionId,
  myUserId,
  active,
  serverState,
  ended,
  hasMove,
  isLastMover,
}: UseMinigameControlsArgs): MinigameControls {
  const [state, setState] = useState<ControlState>(initialControlState)
  const [now, setNow] = useState(() => Date.now())
  const addToast = useUIStore((s) => s.addToast)
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId

  // 离开对局 / 切回本地：清空挂起态与悔棋计数（下一局重新计）。
  useEffect(() => {
    if (!active || !sessionId) {
      setState((prev) => (prev.pending || prev.loading || prev.undoUsed ? initialControlState() : prev))
    } else {
      setState((prev) => (prev.undoUsed ? initialControlState() : prev))
    }
  }, [active, sessionId])

  // 权威 state 对账：断线重连/漏事件/刷新后，确认条与悔棋次数以服务端为准。
  useEffect(() => {
    if (!active || !serverState) return
    setState((prev) => syncFromServerState(prev, serverState, Date.now()))
  }, [active, serverState])

  useEffect(() => {
    if (!active || !sessionId) return
    const onEvent = (event: Event) => {
      const detail = (event as CustomEvent<MinigameControlEvent>).detail
      if (!detail || detail.gameId !== sessionId) return
      const eventType = detail.eventType || ''
      const mine = !!detail.playerId && detail.playerId === myUserId
      setState((prev) => reduceControlEvent(prev, detail, Date.now()))
      if (mine) return
      // 对手动作提示：自己动作的回声不重复提示（避免「我自己求和」也弹一遍）。
      if (eventType === 'draw_offer') {
        addToast({
          type: 'info',
          title: '对手请求和棋',
          content: '可在牌桌上方同意或拒绝，60 秒内未响应视为拒绝',
        })
      } else if (eventType === 'undo_request') {
        addToast({ type: 'info', title: '对手请求悔棋', content: '同意后盘面回退一手，可直接拒绝' })
      } else if (eventType === 'draw_accept') {
        addToast({ type: 'success', title: '和棋达成', content: '双方同意和棋，本局平局' })
      } else if (eventType === 'draw_reject') {
        addToast({ type: 'warning', title: '求和被拒绝', content: '对局继续' })
      } else if (eventType === 'undo_accept') {
        addToast({ type: 'success', title: '悔棋已生效', content: '盘面回退一手，对局继续' })
      } else if (eventType === 'undo_reject') {
        addToast({ type: 'warning', title: '悔棋被拒绝', content: '对局继续' })
      }
    }
    window.addEventListener(MINIGAME_CONTROL_EVENT, onEvent)
    return () => window.removeEventListener(MINIGAME_CONTROL_EVENT, onEvent)
  }, [active, sessionId, myUserId, addToast])

  // 求和倒计时（对齐服务端 60s TTL）：只在有挂起求和时起表。
  const drawPending = state.pending?.kind === 'draw' ? state.pending : null
  const drawExpiresAt = drawPending?.expiresAt ?? null
  useEffect(() => {
    if (!active || drawExpiresAt == null) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [active, drawExpiresAt])

  // 到期视为拒绝：收起确认条并提示（服务端在下一次动作时才惰性清理）。
  useEffect(() => {
    if (!active || drawExpiresAt == null || drawExpiresAt > now) return
    setState((prev) => expirePendingDraw(prev, now))
    addToast({
      type: 'warning',
      title: '求和请求已超时',
      content: `${Math.round(DRAW_OFFER_TTL_MS / 1000)} 秒内未响应，按拒绝处理`,
    })
  }, [active, drawExpiresAt, now, addToast])

  const request = useCallback(
    async (kind: ControlActionKind) => {
      const sid = sessionRef.current
      if (!active || !sid) return
      setState((prev) => beginRequest(prev, kind, myUserId, Date.now()))
      try {
        const res = (await minigameAction(sid, requestAction(kind))) as
          | { data?: { idempotent?: boolean } }
          | undefined
        // 重复认输：服务端返回 200 + data.idempotent=true，不重复结算也不再提示。
        if (res?.data?.idempotent === true) {
          setState((prev) => abortRequest(prev))
          return
        }
        setState((prev) => finishRequest(prev))
        if (kind === 'draw') {
          addToast({
            type: 'info',
            title: '求和请求已发送',
            content: '对手 60 秒内未响应视为拒绝',
          })
        } else if (kind === 'undo') {
          addToast({ type: 'info', title: '悔棋请求已发送', content: '等待对手确认' })
        }
      } catch (e) {
        setState((prev) => abortRequest(prev))
        addToast({
          type: 'error',
          title: kind === 'resign' ? '认输失败' : kind === 'draw' ? '求和失败' : '悔棋失败',
          content: minigameControlErrorText(e),
        })
      }
    },
    [active, myUserId, addToast],
  )

  const respond = useCallback(
    async (kind: ControlKind, accept: boolean) => {
      const sid = sessionRef.current
      if (!active || !sid) return
      setState((prev) => ({ ...prev, loading: kind }))
      try {
        await minigameAction(sid, responseAction(kind, accept))
        setState((prev) => ({ ...prev, pending: null, loading: null }))
      } catch (e) {
        setState((prev) => abortRequest(prev))
        addToast({ type: 'error', title: '操作失败', content: minigameControlErrorText(e) })
      }
    },
    [active, addToast],
  )

  const countdown = useMemo(
    () => countdownSeconds(pendingCountdownMs(state.pending, now)),
    [state.pending, now],
  )

  const availability = useMemo(() => {
    const input = {
      active,
      ended,
      hasMove,
      isLastMover,
      myUserId,
      pending: state.pending,
      loading: state.loading,
      undoUsed: state.undoUsed,
    }
    return {
      undo: controlAvailability('undo', input),
      draw: controlAvailability('draw', input),
      resign: controlAvailability('resign', input),
    }
  }, [active, ended, hasMove, isLastMover, myUserId, state.pending, state.loading, state.undoUsed])

  return { state, countdown, availability, request, respond }
}
