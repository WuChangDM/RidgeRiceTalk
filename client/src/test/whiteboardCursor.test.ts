import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  createCursorThrottle, colorForUser, hashUserId, pruneRemoteCursors,
  CURSOR_COLORS, CURSOR_SEND_INTERVAL_MS, CURSOR_DISPLAY_TIMEOUT_MS,
  type RemoteCursorMap,
} from '@lib/whiteboardCursor'

// A2-S2（DES-20261001-01 §3.4）—— 白板协作光标纯逻辑单测。

describe('createCursorThrottle 节流器', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const setup = () => {
    const sent: { x: number; y: number; action: string }[] = []
    const send = (x: number, y: number, action: string) => sent.push({ x, y, action })
    return { sent, throttle: createCursorThrottle(send, CURSOR_SEND_INTERVAL_MS) }
  }

  it('空闲首次 move 立即发出（leading），10Hz 窗口内合并为最新坐标', () => {
    const { sent, throttle } = setup()

    throttle.move(0.1, 0.2)
    expect(sent).toEqual([{ x: 0.1, y: 0.2, action: 'move' }])

    // 窗口内再 move：不立即发，只合并
    throttle.move(0.3, 0.4)
    throttle.move(0.5, 0.6)
    expect(sent).toHaveLength(1)
    expect(throttle.hasPendingMove()).toBe(true)

    // 窗口到期：尾随补发最新位置，保证最终位置必达
    vi.advanceTimersByTime(CURSOR_SEND_INTERVAL_MS)
    expect(sent).toEqual([
      { x: 0.1, y: 0.2, action: 'move' },
      { x: 0.5, y: 0.6, action: 'move' },
    ])
    expect(throttle.hasPendingMove()).toBe(false)
  })

  it('窗口到期无待发则链终止，不再发多余消息', () => {
    const { sent, throttle } = setup()

    throttle.move(0.2, 0.2)
    expect(sent).toHaveLength(1)

    vi.advanceTimersByTime(CURSOR_SEND_INTERVAL_MS * 5)
    expect(sent).toHaveLength(1)
  })

  it('持续移动稳定在 10Hz（每窗口至多一拍），远低于未节流频次', () => {
    const { sent, throttle } = setup()

    // 1000ms 内每 10ms 一次（未节流应为 100 次）
    for (let t = 0; t < 1000; t += 10) {
      throttle.move(t / 1000, t / 1000)
      vi.advanceTimersByTime(10)
    }
    vi.advanceTimersByTime(CURSOR_SEND_INTERVAL_MS)

    // leading(1) + 每个窗口尾随一拍 ≈ 11 次；上限放宽到 15 留边界余量
    expect(sent.length).toBeGreaterThanOrEqual(10)
    expect(sent.length).toBeLessThanOrEqual(15)
    // 最后一拍必是最新坐标（尾随保证最终位置必达）
    expect(sent[sent.length - 1]).toEqual({ x: 0.99, y: 0.99, action: 'move' })
  })

  it('leave 立即发出并丢弃待发 move，之后不再补发', () => {
    const { sent, throttle } = setup()

    throttle.move(0.1, 0.1)
    throttle.move(0.9, 0.9) // 进入待发
    expect(sent).toHaveLength(1)

    throttle.leave()
    expect(sent).toHaveLength(2)
    expect(sent[1].action).toBe('leave')

    vi.advanceTimersByTime(CURSOR_SEND_INTERVAL_MS * 3)
    expect(sent).toHaveLength(2) // 待发 move 已被丢弃，不补发
  })

  it('leave 后再次 move 重新开启节流窗口（leading 立即发）', () => {
    const { sent, throttle } = setup()

    throttle.move(0.1, 0.1)
    throttle.leave()
    throttle.move(0.4, 0.4)

    expect(sent).toHaveLength(3)
    expect(sent[1].action).toBe('leave')
    expect(sent[2]).toEqual({ x: 0.4, y: 0.4, action: 'move' })
  })

  it('flush 立即补发待发 move 并终止节流链', () => {
    const { sent, throttle } = setup()

    throttle.move(0.1, 0.1)
    throttle.move(0.8, 0.8)
    throttle.flush()

    expect(sent).toEqual([
      { x: 0.1, y: 0.1, action: 'move' },
      { x: 0.8, y: 0.8, action: 'move' },
    ])
    expect(throttle.hasPendingMove()).toBe(false)

    vi.advanceTimersByTime(CURSOR_SEND_INTERVAL_MS * 3)
    expect(sent).toHaveLength(2)
  })

  it('dispose 静默丢弃待发 move，不发任何消息', () => {
    const { sent, throttle } = setup()

    throttle.move(0.1, 0.1)
    throttle.move(0.8, 0.8)
    throttle.dispose()

    vi.advanceTimersByTime(CURSOR_SEND_INTERVAL_MS * 3)
    expect(sent).toHaveLength(1) // 只有 leading 那一拍
  })
})

describe('colorForUser 光标配色', () => {
  it('同一 userId 恒定同色（多次调用稳定）', () => {
    for (const id of ['user-1', 'abc', '723169646487932928', '中文用户']) {
      expect(colorForUser(id)).toBe(colorForUser(id))
    }
  })

  it('返回值始终在 8 色板内', () => {
    for (let i = 0; i < 200; i++) {
      expect(CURSOR_COLORS).toContain(colorForUser(`user-${i}`))
    }
  })

  it('不同 userId 尽量异色（40 个 id 至少铺开 6 色）', () => {
    const used = new Set<string>()
    for (let i = 0; i < 40; i++) {
      used.add(colorForUser(`user-${i}`))
    }
    expect(used.size).toBeGreaterThanOrEqual(6)
  })

  it('hashUserId 对同一 id 稳定且为非负整数', () => {
    const h = hashUserId('user-42')
    expect(h).toBe(hashUserId('user-42'))
    expect(Number.isInteger(h)).toBe(true)
    expect(h).toBeGreaterThanOrEqual(0)
  })
})

describe('pruneRemoteCursors 超时清理', () => {
  const cursorsWith = (entries: [string, number][]): RemoteCursorMap =>
    new Map(entries.map(([id, ts]) => [id, { x: 0.5, y: 0.5, ts }]))

  it('超时（now - ts > 5000）的光标被移除，未超时保留', () => {
    const cursors = cursorsWith([['a', 0], ['b', 2000], ['c', 4999], ['d', 5000]])
    const pruned = pruneRemoteCursors(cursors, 8000, CURSOR_DISPLAY_TIMEOUT_MS)

    expect(pruned.has('a')).toBe(false) // 8000ms 未续发，超时移除
    expect(pruned.has('b')).toBe(false) // 6000ms 未续发，超时移除
    expect(pruned.has('c')).toBe(true) // 3001ms 未续发，保留
    expect(pruned.has('d')).toBe(true) // 3000ms 未续发，保留
  })

  it('无超时光标时返回原引用（避免无谓重渲染）', () => {
    const cursors = cursorsWith([['a', 0]])
    expect(pruneRemoteCursors(cursors, 4000, 5000)).toBe(cursors)
  })

  it('空表安全', () => {
    const empty: RemoteCursorMap = new Map()
    expect(pruneRemoteCursors(empty, 10000, 5000).size).toBe(0)
  })
})
