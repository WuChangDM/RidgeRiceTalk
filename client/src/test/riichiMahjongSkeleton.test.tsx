import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import RiichiMahjongGame, { riichiTileLabel } from '@components/games/RiichiMahjongGame'

// task-64 骨架阶段验收：入口可见（大厅卡片由 MinigamesPanel 注册，另测）、空牌桌能渲染 4 座/手牌/禁用操作条、
// 退回大厅回调可用；同时锁住 DES-20261030-01 §4 的两条协议约束在 UI 上不被破坏
// （座位 = players 下标顺序、`left:true` 只标记不删位；结算只读 `settlement`）。

describe('日麻牌桌骨架（task-64）', () => {
  it('空牌桌：渲染 4 个座位 + 13 张手牌 + 摸牌位 + 6 个禁用操作按钮', () => {
    render(<RiichiMahjongGame onExit={() => {}} />)

    expect(screen.getByTestId('riichi-table')).toBeTruthy()

    // 座位：players 下标 0..3 = 东南西北，未连服务端时显示「等待玩家」
    const winds = ['东', '南', '西', '北']
    for (let seat = 0; seat < 4; seat += 1) {
      const seatEl = screen.getByTestId(`riichi-seat-${seat}`)
      expect(within(seatEl).getByText(winds[seat])).toBeTruthy()
      expect(seatEl.textContent).toContain('等待玩家')
    }

    const hand = screen.getByTestId('riichi-hand')
    expect(hand.querySelectorAll('[data-testid^="riichi-hand-tile-"]').length).toBe(13)
    expect(screen.getByTestId('riichi-drawn-tile').textContent).toBe('摸')

    const actionButtons = screen.getByTestId('riichi-actions').querySelectorAll('button[data-action]')
    expect(actionButtons.length).toBe(6)
    actionButtons.forEach((btn) => expect((btn as HTMLButtonElement).disabled).toBe(true))

    // 宝牌/结算中心区骨架存在
    expect(screen.getByTestId('riichi-center')).toBeTruthy()
  })

  it('返回按钮触发 onExit（与其它小游戏一致的退出契约）', () => {
    const onExit = vi.fn()
    render(<RiichiMahjongGame onExit={onExit} />)
    fireEvent.click(screen.getByLabelText('返回游戏大厅'))
    expect(onExit).toHaveBeenCalledTimes(1)
  })

  it('传入服务端 state：按 state 渲染点数/牌河/宝牌/结算，left 座位保留但标记已离开', () => {
    render(
      <RiichiMahjongGame
        onExit={() => {}}
        state={{
          players: [
            { userId: 'u-a', displayName: 'testa' },
            { userId: 'u-b', displayName: 'testb' },
            { userId: 'u-c' },
            { userId: 'u-d', left: true },
          ],
          match: { roundWind: 'E', kyoku: 3, honba: 1, riichiSticks: 1, scores: [25000, 32000, 20000, 18000], dealerSeat: 1 },
          wall: { seed: 123456789, remaining: 42 },
          hand: ['1m', '2m', '3m', '4m', '5m', '6m', '7m', '8m', '9m', '1p', '2p', '3p', '7z'],
          drawn: '5p',
          rivers: [['9p'], ['1s', '2s'], [], []],
          dora: ['3s'],
          settlement: { kind: 'ron', winnerSeat: 2, loserSeat: 0, han: 3, fu: 30, points: 5200 },
        }}
      />,
    )

    // 座位顺序 = players 下标（南家 32000、离开者保留座位并标记）
    const southSeat = screen.getByTestId('riichi-seat-1')
    expect(within(southSeat).getByText('32000')).toBeTruthy()
    expect(within(southSeat).getByText('亲')).toBeTruthy()
    const northSeat = screen.getByTestId('riichi-seat-3')
    expect(northSeat.textContent).toContain('已离开')

    // 牌河 / 宝牌 / 结算
    expect(screen.getByTestId('riichi-river-0').textContent).toContain('9筒')
    expect(screen.getByTestId('riichi-river-1').textContent).toContain('1索')
    // 宝牌指示牌按 rubric 移到桌面左上角独立区块（riichi-dora）
    expect(screen.getByTestId('riichi-dora').textContent).toContain('3索')
    expect(screen.getByTestId('riichi-center').textContent).toContain('东3局')
    expect(screen.getByTestId('riichi-settlement').textContent).toContain('荣和')
    expect(screen.getByTestId('riichi-settlement').textContent).toContain('5200点')

    // 摸牌位显示实际牌面
    expect(screen.getByTestId('riichi-drawn-tile').textContent).toBe('5筒')
  })

  it('牌面文本映射：数牌带花色字、字牌用汉字、未知牌原样返回', () => {
    expect(riichiTileLabel('5m')).toBe('5万')
    expect(riichiTileLabel('9p')).toBe('9筒')
    expect(riichiTileLabel('1s')).toBe('1索')
    expect(riichiTileLabel('7z')).toBe('中')
    expect(riichiTileLabel('x')).toBe('x')
  })
})
