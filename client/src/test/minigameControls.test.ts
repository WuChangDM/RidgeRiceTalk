// 联机棋类「悔棋 / 求和 / 认输」客户端状态机单测（1.9.4 task-122）。
// 覆盖：请求/等待/接受/拒绝/超限/落子自动收起、求和 60s 倒计时对齐、错误码→文案映射。
import { describe, it, expect } from 'vitest'
import {
  DRAW_OFFER_TTL_MS,
  MAX_UNDO_PER_GAME,
  abortRequest,
  beginRequest,
  controlAvailability,
  countdownSeconds,
  expirePendingDraw,
  finishRequest,
  initialControlState,
  isResignEnd,
  minigameControlErrorText,
  pendingCountdownMs,
  pendingFromServerState,
  reduceControlEvent,
  requestAction,
  responseAction,
  syncFromServerState,
  type AvailabilityInput,
  type ControlState,
} from '../renderer/lib/minigameControls'

const SELF = 'u-self'
const RIVAL = 'u-rival'
const T0 = 1_700_000_000_000

const ctx = (over: Partial<AvailabilityInput> = {}): AvailabilityInput => ({
  active: true,
  ended: false,
  hasMove: true,
  isLastMover: true,
  myUserId: SELF,
  pending: null,
  loading: null,
  undoUsed: 0,
  ...over,
})

describe('控制状态机：请求 / 等待', () => {
  it('初始态无挂起、无 loading、悔棋计数 0', () => {
    expect(initialControlState()).toEqual({ pending: null, loading: null, undoUsed: 0 })
  })

  it('发起求和 → 立即进入等待态（loading=draw）且 60s 后过期', () => {
    const s = beginRequest(initialControlState(), 'draw', SELF, T0)
    expect(s.loading).toBe('draw')
    expect(s.pending).toEqual({ kind: 'draw', fromUserId: SELF, expiresAt: T0 + DRAW_OFFER_TTL_MS })
  })

  it('发起悔棋 → 等待态但无超时（悔棋不设 TTL）', () => {
    const s = beginRequest(initialControlState(), 'undo', SELF, T0)
    expect(s.loading).toBe('undo')
    expect(s.pending).toEqual({ kind: 'undo', fromUserId: SELF, expiresAt: null })
  })

  it('认输没有等待对手环节：只置 loading，不挂 pending', () => {
    const s = beginRequest(initialControlState(), 'resign', SELF, T0)
    expect(s.loading).toBe('resign')
    expect(s.pending).toBeNull()
  })

  it('请求成功后收 loading 但仍等待对手响应', () => {
    const s = finishRequest(beginRequest(initialControlState(), 'undo', SELF, T0))
    expect(s.loading).toBeNull()
    expect(s.pending?.kind).toBe('undo')
  })

  it('请求失败（服务端拒绝）→ loading 与 pending 一并回滚，可立即重试', () => {
    const s = abortRequest(beginRequest(initialControlState(), 'draw', SELF, T0))
    expect(s).toEqual({ pending: null, loading: null, undoUsed: 0 })
  })

  it('action 名与服务端契约一一对应', () => {
    expect(requestAction('resign')).toBe('resign')
    expect(requestAction('draw')).toBe('draw_offer')
    expect(requestAction('undo')).toBe('undo_request')
    expect(responseAction('draw', true)).toBe('draw_accept')
    expect(responseAction('draw', false)).toBe('draw_reject')
    expect(responseAction('undo', true)).toBe('undo_accept')
    expect(responseAction('undo', false)).toBe('undo_reject')
  })
})

describe('控制状态机：接受 / 拒绝 / 落子自动收起', () => {
  it('对手发起求和 → 确认条状态（pending 归对手，60s 过期）', () => {
    const s = reduceControlEvent(initialControlState(), { eventType: 'draw_offer', playerId: RIVAL }, T0)
    expect(s.pending).toEqual({ kind: 'draw', fromUserId: RIVAL, expiresAt: T0 + DRAW_OFFER_TTL_MS })
  })

  it('自己的请求回声只收 loading，不重建过期时间', () => {
    const waiting = finishRequest(beginRequest(initialControlState(), 'undo', SELF, T0))
    const echoed = reduceControlEvent(waiting, { eventType: 'undo_request', playerId: SELF }, T0 + 5000)
    expect(echoed.pending).toBe(waiting.pending)
  })

  it('接受悔棋 → 清空挂起并累加本局悔棋次数', () => {
    const pending: ControlState = {
      pending: { kind: 'undo', fromUserId: RIVAL, expiresAt: null },
      loading: 'undo',
      undoUsed: 0,
    }
    const s = reduceControlEvent(pending, { eventType: 'undo_accept', playerId: RIVAL }, T0)
    expect(s).toEqual({ pending: null, loading: null, undoUsed: 1 })
  })

  it('悔棋次数按服务端上限封顶（每局最多 3 次）', () => {
    const s = reduceControlEvent(
      { pending: null, loading: null, undoUsed: MAX_UNDO_PER_GAME },
      { eventType: 'undo_accept', playerId: RIVAL },
      T0,
    )
    expect(s.undoUsed).toBe(MAX_UNDO_PER_GAME)
  })

  it('拒绝求和/悔棋 → 确认条收起，次数不变', () => {
    for (const eventType of ['draw_reject', 'undo_reject']) {
      const s = reduceControlEvent(
        { pending: { kind: 'draw', fromUserId: RIVAL, expiresAt: null }, loading: null, undoUsed: 2 },
        { eventType, playerId: RIVAL },
        T0,
      )
      expect(s.pending).toBeNull()
      expect(s.undoUsed).toBe(2)
    }
  })

  it('任一方落子（move_made / play）自动清掉挂起的求和与悔棋', () => {
    for (const eventType of ['move_made', 'play']) {
      const s = reduceControlEvent(
        { pending: { kind: 'undo', fromUserId: RIVAL, expiresAt: null }, loading: 'undo', undoUsed: 1 },
        { eventType, playerId: RIVAL },
        T0,
      )
      expect(s).toEqual({ pending: null, loading: null, undoUsed: 1 })
    }
  })

  it('认输 / 结算 / 对手离开 → 收起确认条', () => {
    for (const eventType of ['resign', 'game_ended', 'player_left']) {
      const s = reduceControlEvent(
        { pending: { kind: 'draw', fromUserId: SELF, expiresAt: T0 + 1000 }, loading: null, undoUsed: 0 },
        { eventType },
        T0,
      )
      expect(s.pending).toBeNull()
    }
  })

  it('重开/开局 → 状态机整体重置（悔棋次数清零）', () => {
    for (const eventType of ['game_start', 'game_restart']) {
      const s = reduceControlEvent({ pending: null, loading: null, undoUsed: 2 }, { eventType }, T0)
      expect(s).toEqual(initialControlState())
    }
  })

  it('未知事件不改变状态', () => {
    const before = beginRequest(initialControlState(), 'undo', SELF, T0)
    expect(reduceControlEvent(before, { eventType: 'spectator_joined' }, T0)).toBe(before)
  })
})

describe('求和 60s 倒计时对齐 TTL', () => {
  it('剩余秒数从 60 递减到 0', () => {
    const pending = { kind: 'draw' as const, fromUserId: SELF, expiresAt: T0 + DRAW_OFFER_TTL_MS }
    expect(countdownSeconds(pendingCountdownMs(pending, T0))).toBe(60)
    expect(countdownSeconds(pendingCountdownMs(pending, T0 + 15_500))).toBe(45)
    expect(countdownSeconds(pendingCountdownMs(pending, T0 + DRAW_OFFER_TTL_MS))).toBe(0)
  })

  it('悔棋无超时 → 无倒计时', () => {
    expect(countdownSeconds(pendingCountdownMs({ kind: 'undo', fromUserId: SELF, expiresAt: null }, T0))).toBeNull()
    expect(countdownSeconds(pendingCountdownMs(null, T0))).toBeNull()
  })

  it('到期即收起确认条（视为拒绝）', () => {
    const pending: ControlState = {
      pending: { kind: 'draw', fromUserId: RIVAL, expiresAt: T0 + DRAW_OFFER_TTL_MS },
      loading: null,
      undoUsed: 0,
    }
    expect(expirePendingDraw(pending, T0 + 1).pending).not.toBeNull()
    expect(expirePendingDraw(pending, T0 + DRAW_OFFER_TTL_MS).pending).toBeNull()
  })
})

describe('权威 state 对账（断线/漏事件自愈）', () => {
  it('服务端 pendingUndo → 本地补出对手确认条', () => {
    const p = pendingFromServerState({ pendingUndo: { from: RIVAL, at: 1 } }, T0)
    expect(p).toEqual({ kind: 'undo', fromUserId: RIVAL, expiresAt: null })
  })

  it('服务端 pendingDraw 以 at+60s 换算剩余时间', () => {
    const at = Math.floor(T0 / 1000) - 10
    const p = pendingFromServerState({ pendingDraw: { from: RIVAL, at } }, T0)
    expect(p?.kind).toBe('draw')
    expect(p?.expiresAt).toBe(at * 1000 + DRAW_OFFER_TTL_MS)
  })

  it('服务端已超时未清理的求和（惰性清理前）按拒绝处理', () => {
    const at = Math.floor(T0 / 1000) - 120
    expect(pendingFromServerState({ pendingDraw: { from: RIVAL, at } }, T0)).toBeNull()
  })

  it('undoCount 单调递增，不被本地旧值回写', () => {
    const s = syncFromServerState(
      { pending: null, loading: null, undoUsed: 2 },
      { undoCount: 1 },
      T0,
    )
    expect(s.undoUsed).toBe(2)
    expect(syncFromServerState(initialControlState(), { undoCount: 2 }, T0).undoUsed).toBe(2)
  })

  it('请求提交中（loading）不被服务器旧 state 闪掉等待态', () => {
    const loading = beginRequest(initialControlState(), 'draw', SELF, T0)
    const s = syncFromServerState(loading, { undoCount: 0 }, T0)
    expect(s.pending).toBe(loading.pending)
  })

  it('无 state 或状态一致时返回同一引用（避免无意义重渲染）', () => {
    const before = initialControlState()
    expect(syncFromServerState(before, null, T0)).toBe(before)
    expect(syncFromServerState(before, {}, T0)).toBe(before)
  })
})

describe('悔棋/求和/认输按钮可用性', () => {
  it('非联机（本地模式）一律不可用', () => {
    for (const kind of ['undo', 'draw', 'resign'] as const) {
      const a = controlAvailability(kind, ctx({ active: false }))
      expect(a.enabled).toBe(false)
    }
  })

  it('对局结束 / 正在提交 → 三按钮都不可用', () => {
    expect(controlAvailability('undo', ctx({ ended: true })).hint).toBe('本局已结束')
    expect(controlAvailability('draw', ctx({ loading: 'draw' })).enabled).toBe(false)
  })

  it('悔棋可用性取决于「我是不是上一手落子方」', () => {
    expect(controlAvailability('undo', ctx()).enabled).toBe(true)
    const notMover = controlAvailability('undo', ctx({ isLastMover: false }))
    expect(notMover.enabled).toBe(false)
    expect(notMover.hint).toContain('只有上一手落子方')
  })

  it('无落子历史 → 悔棋不可用（对齐 MINIGAME_NO_MOVE_TO_UNDO）', () => {
    expect(controlAvailability('undo', ctx({ hasMove: false })).hint).toBe('当前没有可悔的棋步')
  })

  it('每局最多 3 次：用满后按钮灰掉并提示', () => {
    const a = controlAvailability('undo', ctx({ undoUsed: MAX_UNDO_PER_GAME }))
    expect(a.enabled).toBe(false)
    expect(a.hint).toContain('每局最多 3 次')
  })

  it('已有挂起请求 → 三按钮都不可用（服务端「已有待处理的请求」）', () => {
    const pending = { kind: 'draw' as const, fromUserId: RIVAL, expiresAt: T0 + DRAW_OFFER_TTL_MS }
    expect(controlAvailability('undo', ctx({ pending })).enabled).toBe(false)
    expect(controlAvailability('resign', ctx({ pending })).hint).toContain('对手有一条待处理的请求')
  })

  it('自己已发出请求 → 提示等待对手，不可重复发', () => {
    const pending = { kind: 'undo' as const, fromUserId: SELF, expiresAt: null }
    const a = controlAvailability('undo', ctx({ pending }))
    expect(a.enabled).toBe(false)
    expect(a.hint).toBe('悔棋请求已发送，等待对手确认')
  })

  it('求和与认输在空闲时可用并给出操作说明', () => {
    expect(controlAvailability('draw', ctx()).enabled).toBe(true)
    expect(controlAvailability('resign', ctx()).enabled).toBe(true)
  })
})

describe('错误码 → 文案映射', () => {
  it('5 个专属码 → 固定中文文案', () => {
    expect(minigameControlErrorText({ code: 'MINIGAME_NOT_IN_ROOM' })).toBe('你不在该对局房间中')
    expect(minigameControlErrorText({ code: 'MINIGAME_GAME_ALREADY_ENDED' })).toBe('本局已结束')
    expect(minigameControlErrorText({ code: 'MINIGAME_NO_MOVE_TO_UNDO' })).toBe('当前没有可悔的棋步')
    expect(minigameControlErrorText({ code: 'MINIGAME_NOTHING_TO_UNDO' })).toBe('只有上一手落子方可悔棋')
    expect(minigameControlErrorText({ code: 'MINIGAME_NOT_YOUR_TURN' })).toBe('还没轮到你操作')
  })

  it('其余统一 MINIGAME_INVALID_ACTION：直接展示服务端 message', () => {
    expect(
      minigameControlErrorText({
        code: 'MINIGAME_INVALID_ACTION',
        message: '已有待处理的请求，请等待对手响应',
      }),
    ).toBe('已有待处理的请求，请等待对手响应')
    expect(minigameControlErrorText({ message: '不能响应自己发起的请求' })).toBe('不能响应自己发起的请求')
    expect(minigameControlErrorText({ message: '本局悔棋次数已用完（每局最多 3 次）' })).toBe(
      '本局悔棋次数已用完（每局最多 3 次）',
    )
  })

  it('无 code 无 message 时兜底文案', () => {
    expect(minigameControlErrorText(new Error(''))).toBe('操作失败，请稍后重试')
    expect(minigameControlErrorText(null)).toBe('操作失败，请稍后重试')
  })
})

describe('结算面板认输标识', () => {
  it('联机取权威 endReason=resign', () => {
    expect(isResignEnd({ endReason: 'resign', winner: RIVAL })).toBe(true)
    expect(isResignEnd({ endReason: 'draw_agreed', draw: true })).toBe(false)
    expect(isResignEnd(null)).toBe(false)
  })

  it('本地取本地 endReason', () => {
    expect(isResignEnd(null, 'resign')).toBe(true)
    expect(isResignEnd({ endReason: 'resign' }, 'checkmate')).toBe(false)
  })
})
