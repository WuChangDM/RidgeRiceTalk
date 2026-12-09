import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import RiichiMahjongGame from '@components/games/RiichiMahjongGame'
import RiichiRiver from '@components/games/riichi/RiichiRiver'
import RiichiSeatCard from '@components/games/riichi/RiichiSeatCard'
import { riichiPalette } from '@components/games/riichi/riichiTokens'

// 1.9.6-D1（task-145）日麻 P2 增量回归：
// P2-1 对手牌背放大到 ≈12×28、P2-3 桌面立直棒、P2-6 座位卡点数行单行收口。
// 只断言「增量元素存在且由变量驱动」，不动 task-79/task-85 已达标锚点。

const palette = riichiPalette('dark')

const baseState = {
  game: 'riichi' as const,
  players: [
    { userId: 'u-a', displayName: 'testa' },
    { userId: 'u-b', displayName: 'testb' },
    { userId: 'u-c', displayName: 'testc' },
    { userId: 'u-d', displayName: 'testd' },
  ],
  match: { roundWind: 'E' as const, kyoku: 1, honba: 0, riichiSticks: 1, scores: [25000, 25000, 25000, 25000], dealerSeat: 0 },
  wall: { remaining: 60 },
  hand: ['1m', '2m', '3m', '4m', '5m', '6m', '7m', '8m', '9m', '1p', '2p', '3p', '7z'],
  drawn: '0p',
  rivers: [['9p'], [], [], []],
  dora: ['3s'],
  mySeat: 2,
  seatViews: [
    { seat: 0, concealedCount: 13, score: 25000 },
    { seat: 1, concealedCount: 13, score: 25000 },
    { seat: 2, concealedCount: 13, score: 25000 },
    { seat: 3, concealedCount: 13, score: 25000 },
  ],
}

describe('日麻 P2-1 对手牌背（task-145）', () => {
  it('13 张牌背按 --riichi-tile-w/h-xs 变量缩放，不再是写死的 8×22', () => {
    render(<RiichiRiver seat={1} discards={[]} palette={palette} handBacks={13} />)
    const backs = screen.getByTestId('riichi-hand-backs')
    const spans = Array.from(backs.querySelectorAll('span'))
    expect(spans).toHaveLength(13)
    // 尺寸走 CSS 类（jsdom 不支持含 var() 的 inline calc，故用类 + 样式源码断言）
    for (const span of spans) expect(span.className).toBe('riichi-hand-back')
    const css = readFileSync('src/renderer/components/games/riichi/riichi.css', 'utf8')
    expect(css).toContain('calc(var(--riichi-tile-w-xs, 22px) * 0.55)')
    expect(css).toContain('calc(var(--riichi-tile-h-xs, 30px) * 0.93)')
    // 内高光（三段色阶里的高光段）
    expect(css).toContain('inset 0 1px 0 rgba(255, 255, 255, 0.45)')
  })

  it('张数上限 13、为 0 时不渲染牌背容器', () => {
    const { unmount } = render(<RiichiRiver seat={1} discards={[]} palette={palette} handBacks={20} />)
    expect(screen.getByTestId('riichi-hand-backs').querySelectorAll('span')).toHaveLength(13)
    unmount()
    render(<RiichiRiver seat={1} discards={[]} palette={palette} handBacks={0} />)
    expect(screen.queryByTestId('riichi-hand-backs')).toBeNull()
  })
})

describe('日麻 P2-6 座位卡单行收口（task-145）', () => {
  it('点数行带 riichi-seat-score-row（nowrap），手牌数带 riichi-hand-count 供 900 断点隐藏', () => {
    render(
      <RiichiSeatCard
        palette={palette}
        isSelf
        data={{ seat: 3, displayName: 'owner64', score: 25000, concealedCount: 13, riichi: true }}
      />,
    )
    const card = screen.getByTestId('riichi-seat-3')
    const scoreRow = card.querySelector('.riichi-seat-score-row') as HTMLElement
    expect(scoreRow).toBeTruthy()
    expect(scoreRow.getAttribute('style')).toContain('white-space: nowrap')
    const handCount = card.querySelector('.riichi-hand-count') as HTMLElement
    expect(handCount.textContent).toBe('手牌 13')
    // 已达标锚点未被破坏：昵称、立直标签仍在
    expect(card.textContent).toContain('owner64')
    expect(card.textContent).toContain('立直')
  })
})

describe('日麻 P2-3 桌面立直棒（task-145）', () => {
  it('自家已立直 → 手牌右侧出现 1 根立直棒（复用 riichi-stick-drop 动画）', () => {
    render(
      <RiichiMahjongGame
        onExit={() => {}}
        state={{ ...baseState, seatViews: baseState.seatViews.map((sv) => (sv.seat === 2 ? { ...sv, riichi: true } : sv)) } as any}
      />,
    )
    const sticks = screen.getByTestId('riichi-table-sticks')
    expect(sticks.querySelectorAll('.riichi-table-stick')).toHaveLength(1)
    expect(sticks.querySelector('.riichi-table-stick')?.className).toContain('riichi-stick-drop')
  })

  it('自家未立直（他家立直）→ 不渲染立直棒、不占位；顶栏供托读数不受影响', () => {
    render(
      <RiichiMahjongGame
        onExit={() => {}}
        state={{ ...baseState, seatViews: baseState.seatViews.map((sv) => (sv.seat === 0 ? { ...sv, riichi: true } : sv)) } as any}
      />,
    )
    expect(screen.queryByTestId('riichi-table-sticks')).toBeNull()
    expect(screen.getByTestId('riichi-riichi-sticks').textContent).toContain('供托')
    expect(screen.getByTestId('riichi-riichi-sticks').textContent).toContain('1')
  })
})
