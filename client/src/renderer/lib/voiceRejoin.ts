// M5 D3 修复（task-51）：语音 network 类断线后的自动回房控制器。
//
// 背景：LiveKit `RoomEvent.Disconnected` 到达后，voiceStore 直接 `leaveVoice()`
// 清空 `voiceChannelId/room`，网络恢复后没有任何补偿路径 —— 只能用户手动双击频道。
// 本控制器只负责「退避重试的纯逻辑」，真正的回房动作由 store 注入（必须重走
// `joinVoice` 完整路径，以保证 owner 判定、麦克风所有权、NAE 路由与首进房一致）。
//
// 关键约束（Lead 2026-11-05 17:24 六项修正）：
//   A) 退避窗口覆盖 90s 断网：7 次尝试 [2s,5s,10s,20s,30s,30s,30s]（累计 137s，
//      第 6 次尝试发生在约 97s，能命中 90s 后网络恢复）；
//   B) 重入保护：重连尝试进行中同一频道再收 Disconnected（join 失败也会触发）
//      视为「本次尝试失败」，不得重新 start / 清零计数；
//   C) 重连成功由 store 重走 joinVoice 完整路径（本模块不直接操作房间）；
//   D) 每次尝试前重读上下文（登录态/服务器），auth 失效、
//      切服都必须取消并清定时器；online 唤醒 = 立即尝试 + 重置退避索引 + 清定时器；
//   E) 监听器与定时器生命周期：start 注册，settle（成功/耗尽/取消）全部移除；
//   F) 状态由 store 投影为 `reconnecting`，重连期间保留 voiceChannelId/isInVoiceRoom。
//
// 抽成纯逻辑便于单测（fake timers + 注入 EventTarget），不引入 WebRTC 依赖。

import type { DisconnectCategory } from '@lib/voiceAdminState'

/** 7 次尝试的退避间隔（ms）。第 1 次在 start 后 2s，之后按失败次数递增。 */
export const VOICE_REJOIN_DELAYS_MS = [2000, 5000, 10000, 20000, 30000, 30000, 30000] as const
export const VOICE_REJOIN_MAX_ATTEMPTS = VOICE_REJOIN_DELAYS_MS.length

export interface VoiceRejoinState {
  active: boolean
  channelId: string | null
  /** 已经发起过的尝试次数（0 表示尚未发起） */
  attempts: number
  maxAttempts: number
  /** 触发原因，如 network */
  reason: string
}

export interface VoiceRejoinContext {
  isAuthenticated: boolean
  serverUrl: string | null
}

export interface VoiceRejoinDeps {
  getContext: () => VoiceRejoinContext
  /** 由 store 注入：必须调用 joinVoice 完整路径（C） */
  join: (channelId: string) => Promise<void>
  /** start 时（第一次尝试前）回调一次：store 据此立刻投影「重连中」UI 状态 */
  onStarted?: (state: VoiceRejoinState) => void
  onAttemptStart?: (state: VoiceRejoinState) => void
  onAttemptFailed?: (state: VoiceRejoinState, error: unknown) => void
  onRestored?: (state: VoiceRejoinState) => void
  onExhausted?: (state: VoiceRejoinState) => void
  onCancelled?: (reason: string, state: VoiceRejoinState) => void
  setTimeoutImpl?: (fn: () => void, ms: number) => unknown
  clearTimeoutImpl?: (handle: unknown) => void
  /** 测试可注入 EventTarget；默认取全局 window（若存在） */
  eventTarget?: EventTarget | null
}

export interface VoiceRejoinController {
  start(channelId: string, reason?: string): void
  /** 网络恢复唤醒：立即尝试 + 重置退避索引 + 清定时器 */
  notifyOnline(): void
  /** 重连尝试期间收到同频道 Disconnected：记为本次失败并继续退避；返回是否被消费 */
  noteDisconnected(channelId: string): boolean
  cancel(reason: string): void
  isActive(): boolean
  state(): VoiceRejoinState | null
  dispose(): void
}

export function shouldAutoRejoin(input: {
  category: DisconnectCategory
  channelId?: string | null
}): boolean {
  if (!input.channelId) return false
  return input.category === 'network'
}

interface ControllerContext extends VoiceRejoinState {
  /** 本次重连会话的目标服务器，切服即取消 */
  targetServerUrl: string | null
  /** 下一次失败后使用的退避索引（可被 online 唤醒重置为 0） */
  delayIndex: number
  attemptsExhausted: boolean
  inFlight: boolean
  settled: boolean
  timer: unknown
  timerActive: boolean
  listenersBound: boolean
}

export function createVoiceRejoinController(deps: VoiceRejoinDeps): VoiceRejoinController {
  const setTimeoutImpl =
    deps.setTimeoutImpl ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms))
  const clearTimeoutImpl =
    deps.clearTimeoutImpl ??
    ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>))
  const eventTarget: EventTarget | null =
    deps.eventTarget !== undefined
      ? deps.eventTarget
      : typeof window !== 'undefined'
        ? window
        : null

  let ctx: ControllerContext | null = null

  function snapshot(c: ControllerContext): VoiceRejoinState {
    return {
      active: c.active,
      channelId: c.channelId,
      attempts: c.attempts,
      maxAttempts: c.maxAttempts,
      reason: c.reason,
    }
  }

  function clearTimer(c: ControllerContext): void {
    if (c.timerActive) {
      clearTimeoutImpl(c.timer)
      c.timer = null
      c.timerActive = false
    }
  }

  function handleOnline(): void {
    const c = ctx
    if (!c || c.settled) return
    // online 唤醒：清定时器、重置退避索引、立即尝试
    clearTimer(c)
    c.delayIndex = 0
    void attempt()
  }

  function bindListeners(c: ControllerContext): void {
    if (!eventTarget || c.listenersBound) return
    eventTarget.addEventListener('online', handleOnline)
    eventTarget.addEventListener('rrt:ws-online', handleOnline)
    c.listenersBound = true
  }

  function unbindListeners(c: ControllerContext): void {
    if (!eventTarget || !c.listenersBound) return
    eventTarget.removeEventListener('online', handleOnline)
    eventTarget.removeEventListener('rrt:ws-online', handleOnline)
    c.listenersBound = false
  }

  function settle(kind: 'restored' | 'exhausted' | 'cancelled', cancelReason?: string): void {
    const c = ctx
    if (!c || c.settled) return
    c.settled = true
    c.active = false
    clearTimer(c)
    unbindListeners(c)
    const state = snapshot(c)
    ctx = null
    if (kind === 'restored') deps.onRestored?.(state)
    else if (kind === 'exhausted') deps.onExhausted?.(state)
    else deps.onCancelled?.(cancelReason ?? 'unknown', state)
  }

  function scheduleNext(c: ControllerContext): void {
    if (c.settled) return
    if (c.attemptsExhausted) {
      settle('exhausted')
      return
    }
    const index = Math.min(c.delayIndex, VOICE_REJOIN_DELAYS_MS.length - 1)
    const delay = VOICE_REJOIN_DELAYS_MS[index]
    c.delayIndex = Math.min(c.delayIndex + 1, VOICE_REJOIN_DELAYS_MS.length - 1)
    clearTimer(c)
    c.timer = setTimeoutImpl(() => {
      c.timerActive = false
      c.timer = null
      void attempt()
    }, delay)
    c.timerActive = true
    // eslint-disable-next-line no-console
    console.info(
      `[voice] reconnect scheduled attempt ${c.attempts + 1}/${c.maxAttempts} in ${delay}ms reason=${c.reason} channel=${c.channelId}`,
    )
  }

  function failAttempt(c: ControllerContext, error: unknown): void {
    if (c.settled) return
    c.inFlight = false
    if (c.attempts >= c.maxAttempts) {
      c.attemptsExhausted = true
      deps.onAttemptFailed?.(snapshot(c), error)
      settle('exhausted')
      return
    }
    deps.onAttemptFailed?.(snapshot(c), error)
    scheduleNext(c)
  }

  async function attempt(): Promise<void> {
    const c = ctx
    if (!c || c.settled || c.inFlight) return

    // 每次尝试前重读上下文（D）：登录失效 / 切服都取消
    let context: VoiceRejoinContext
    try {
      context = deps.getContext()
    } catch (err) {
      deps.onAttemptFailed?.(snapshot(c), err)
      c.attemptsExhausted = true
      settle('exhausted')
      return
    }
    if (!context.isAuthenticated) {
      settle('cancelled', 'auth')
      return
    }
    if (c.targetServerUrl !== null && context.serverUrl !== c.targetServerUrl) {
      settle('cancelled', 'switch-server')
      return
    }

    c.attempts += 1
    c.inFlight = true
    // eslint-disable-next-line no-console
    console.info(
      `[voice] reconnect attempt ${c.attempts}/${c.maxAttempts} reason=${c.reason} channel=${c.channelId}`,
    )
    deps.onAttemptStart?.(snapshot(c))

    const current = c
    try {
      await deps.join(current.channelId ?? '')
    } catch (err) {
      if (ctx !== current || current.settled) return
      // 已被 noteDisconnected 记为本次失败（inFlight=false）时，旧 join promise 的
      // 迟到 reject 不得再次计一次失败/重启（B 重入保护）。
      if (!current.inFlight) return
      failAttempt(current, err)
      return
    }
    if (ctx !== current || current.settled) return
    if (current.inFlight) {
      current.inFlight = false
      settle('restored')
    }
  }

  return {
    start(channelId: string, reason = 'network'): void {
      if (!channelId) return
      const existing = ctx
      if (existing && !existing.settled) {
        if (existing.channelId === channelId) return // 重入保护（B）：不重置计数
        settle('cancelled', 'switch-channel')
      }
      const snapshotContext: VoiceRejoinContext = deps.getContext()
      const created: ControllerContext = {
        active: true,
        channelId,
        attempts: 0,
        maxAttempts: VOICE_REJOIN_MAX_ATTEMPTS,
        reason,
        targetServerUrl: snapshotContext.serverUrl,
        delayIndex: 0,
        attemptsExhausted: false,
        inFlight: false,
        settled: false,
        timer: null,
        timerActive: false,
        listenersBound: false,
      }
      ctx = created
      deps.onStarted?.(snapshot(created))
      bindListeners(created)
      scheduleNext(created)
    },

    notifyOnline(): void {
      handleOnline()
    },

    noteDisconnected(channelId: string): boolean {
      const c = ctx
      if (!c || c.settled) return false
      if (c.channelId !== channelId) return false
      if (!c.inFlight) return false
      // 本次尝试期间再断（join 失败也会触发 Disconnected）：按失败继续退避（B）
      failAttempt(c, new Error('disconnected-during-rejoin-attempt'))
      return true
    },

    cancel(reason: string): void {
      if (!ctx) return
      settle('cancelled', reason)
    },

    isActive(): boolean {
      return !!ctx && !ctx.settled
    },

    state(): VoiceRejoinState | null {
      return ctx ? snapshot(ctx) : null
    },

    dispose(): void {
      if (!ctx) return
      settle('cancelled', 'dispose')
    },
  }
}
