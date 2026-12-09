import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import RiichiMahjongGame, { mapRiichiState } from '@components/games/RiichiMahjongGame'
import RiichiActionBar from '@components/games/riichi/RiichiActionBar'
import RiichiMeldRow from '@components/games/riichi/RiichiMeldRow'
import RiichiSettlementPanel from '@components/games/riichi/RiichiSettlementPanel'
import RiichiTile from '@components/games/riichi/RiichiTile'
import { riichiPalette } from '@components/games/riichi/riichiTokens'
import { isRedFive, riichiTileLabel, tileSvgFile, tileSvgUrl } from '@components/games/riichi/riichiTiles'

// task-79 节点 1：`games/riichi/` 纯展示组件拆分后的渲染契约 + task-85 供托取值修复。
// 这些锚点（data-tile / data-testid / 文案）同时是 game-ui rubric 与真机截图脚本的对照依据。

const palette = riichiPalette('dark')

describe('日麻牌面组件（task-79）', () => {
  it('牌码 → 资源文件名/赤宝判定/文案', () => {
    expect(tileSvgFile('5m')).toBe('5m.svg')
    expect(tileSvgFile('0p')).toBe('0p.svg')
    expect(isRedFive('0p')).toBe(true)
    expect(isRedFive('5p')).toBe(false)
    expect(isRedFive('0z')).toBe(false)
    expect(riichiTileLabel('0s')).toBe('赤5索')
    expect(riichiTileLabel('6z')).toBe('發')
    // 资源经 Vite glob 注入；构建/测试环境都应能解析出 URL
    expect(tileSvgUrl('1m')).toBeTruthy()
  })

  it('渲染单张牌：data-tile 锚点 + 可读文案（SVG 走图片，文案走隐藏节点）', () => {
    render(<RiichiTile tile="7z" palette={palette} testId="rt" />)
    const tile = screen.getByTestId('rt')
    expect(tile.getAttribute('data-tile')).toBe('7z')
    expect(tile.textContent).toBe('中')
  })

  it('立直牌横置：宽高互换（副露/立直展示用）', () => {
    render(<RiichiTile tile="3s" palette={palette} testId="rotated" rotated />)
    const tile = screen.getByTestId('rotated')
    expect(tile.getAttribute('style')).toContain('rotate(-90deg)')
  })
})

describe('日麻手牌与摸牌位（task-79）', () => {
  const baseState = {
    players: [
      { userId: 'u-a', displayName: 'testa' },
      { userId: 'u-b', displayName: 'testb' },
      { userId: 'u-c', displayName: 'testc' },
      { userId: 'u-d', displayName: 'testd' },
    ],
    match: { roundWind: 'E', kyoku: 1, honba: 0, riichiSticks: 1, scores: [25000, 25000, 25000, 25000], dealerSeat: 0 },
    wall: { remaining: 60 },
    hand: ['1m', '2m', '3m', '4m', '5m', '6m', '7m', '8m', '9m', '1p', '2p', '3p', '7z'],
    drawn: '0p',
    rivers: [['9p'], [], [], []],
    dora: ['3s'],
  } as const

  it('13 张大牌 + 摸牌位分离，摸牌位带入场动效类', () => {
    render(<RiichiMahjongGame onExit={() => {}} state={baseState as any} />)
    const hand = screen.getByTestId('riichi-hand')
    expect(hand.querySelectorAll('[data-testid^="riichi-hand-tile-"]').length).toBe(13)
    const drawn = screen.getByTestId('riichi-drawn-tile')
    expect(drawn.getAttribute('data-tile')).toBe('0p')
    expect(drawn.textContent).toBe('赤5筒')
    expect(drawn.className).toContain('riichi-drawn-in')
  })

  it('无摸牌时摸牌位是虚线占位（文案「摸」）', () => {
    render(<RiichiMahjongGame onExit={() => {}} state={{ ...baseState, drawn: null } as any} />)
    expect(screen.getByTestId('riichi-drawn-tile').textContent).toBe('摸')
  })

  it('副露区按服务端 melds 渲染，被叫的牌横置', () => {
    render(<RiichiMeldRow palette={palette} melds={[{ kind: 'pon', tiles: ['1p', '1p', '1p'], called: '1p' }]} />)
    const melds = screen.getByTestId('riichi-melds')
    expect(within(melds).getByTestId('riichi-meld-0').getAttribute('data-kind')).toBe('pon')
    expect(within(melds).getAllByText('1筒').length).toBe(3)
  })
})

describe('日麻结算面板（task-79）', () => {
  it('荣和：类型/役种逐行/番符/点数/顺位/继续按钮', () => {
    const onContinue = vi.fn()
    render(
      <RiichiSettlementPanel
        palette={palette}
        onContinue={onContinue}
        players={[
          { userId: 'u-a', displayName: 'testa' },
          { userId: 'u-b', displayName: 'testb' },
          { userId: 'u-c' },
          { userId: 'u-d' },
        ]}
        scores={[25000, 33000, 22000, 20000]}
        dealerSeat={1}
        mySeat={0}
        settlement={{ kind: 'ron', winnerSeat: 1, loserSeat: 0, han: 3, fu: 40, points: 5200, yaku: ['立直', '一盃口'], deltas: [-5200, 5200, 0, 0] }}
      />,
    )
    const panel = screen.getByTestId('riichi-settlement')
    expect(panel.textContent).toContain('荣和')
    expect(panel.textContent).toContain('5200点')
    expect(panel.textContent).toContain('3 番 / 40 符')
    expect(screen.getAllByTestId('riichi-yaku').length).toBe(2)
    expect(screen.getByTestId('riichi-settlement-seat-1').textContent).toContain('5200')
    expect(screen.getByTestId('riichi-settlement-seat-1').textContent).toContain('· 亲')
    expect(screen.getByText('确定')).toBeTruthy()
    expect(onContinue).not.toHaveBeenCalled()
  })

  it('流局：不展示役种，提示听牌信息缺失口径', () => {
    render(<RiichiSettlementPanel palette={palette} settlement={{ kind: 'draw', deltas: [0, 0, 0, 0] }} />)
    const panel = screen.getByTestId('riichi-settlement')
    expect(panel.textContent).toContain('流局')
    expect(screen.queryAllByTestId('riichi-yaku').length).toBe(0)
    expect(panel.textContent).toContain('—')
  })

  it('字段缺失统一显示 —（不自造番符/点数）', () => {
    render(<RiichiSettlementPanel palette={palette} settlement={{ kind: 'ron' }} />)
    const panel = screen.getByTestId('riichi-settlement')
    expect(panel.textContent).toContain('荣和')
    expect(panel.textContent).toContain('— 番 / — 符')
    expect(panel.textContent).not.toMatch(/\d+ 番/)
  })
})

describe('日麻操作条三态（task-79）', () => {
  it('和牌可用时「和」为推荐态，其余禁用；提示文案跟随', () => {
    render(
      <RiichiActionBar
        palette={palette}
        legalKinds={new Set(['ron', 'pass'] as const)}
        onAction={() => {}}
        hint="可用动作 2 项"
      />,
    )
    const ron = screen.getByRole('button', { name: '和' })
    expect((ron as HTMLButtonElement).disabled).toBe(false)
    expect(ron.getAttribute('data-recommended')).toBe('true')
    expect((screen.getByRole('button', { name: '吃' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('riichi-actions-hint').textContent).toBe('可用动作 2 项')
  })

  it('立直可用时立直为推荐态', () => {
    render(<RiichiActionBar palette={palette} legalKinds={['riichi', 'discard'] as any} onAction={() => {}} hint="可用动作 2 项" />)
    expect(screen.getByRole('button', { name: '立直' }).getAttribute('data-recommended')).toBe('true')
  })
})

describe('task-85：供托取服务端权威 riichi_sticks', () => {
  it('mapRiichiState 优先 view.riichi_sticks，match.riichiSticks 为空也不丢供托', () => {
    const mapped = mapRiichiState({
      players: ['u-a', 'u-b', 'u-c', 'u-d'],
      views: [
        null,
        null,
        null,
        { riichi_sticks: 2, seats: [], closed_tiles: [], match: { riichiSticks: 0, kyoku: 2 } },
      ],
      status: 'playing',
    } as any, { userId: 'u-d' } as any)
    expect(mapped?.match?.riichiSticks).toBe(2)
  })

  it('state 无 riichi_sticks 时回退 match.riichiSticks', () => {
    const mapped = mapRiichiState({
      players: ['u-a'],
      views: [{ seats: [], closed_tiles: [], match: { riichiSticks: 1 } }],
    } as any, { userId: 'u-a' } as any)
    expect(mapped?.match?.riichiSticks).toBe(1)
  })

  it('旁观视角读顶层 spectator 的供托', () => {
    const mapped = mapRiichiState({
      players: ['u-a'],
      views: [],
      spectator: { riichi_sticks: 3, seats: [] },
      status: 'playing',
    } as any)
    expect(mapped?.spectator).toBe(true)
    expect(mapped?.match?.riichiSticks).toBe(3)
  })
})
