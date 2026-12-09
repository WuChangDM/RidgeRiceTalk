import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import RiichiMahjongGame, { mapRiichiState } from '@components/games/RiichiMahjongGame'
import { useAuthStore } from '@stores/auth/authStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'

const minigameAction = vi.fn(async (..._args: any[]) => ({ data: { message: 'ok' } }))
const getMinigameState = vi.fn(async (..._args: any[]) => ({ data: { status: 'playing', state: '{}' } }))

vi.mock('@shared/api-core', () => ({
  minigameAction: (...args: any[]) => minigameAction(...args),
  getMinigameState: (...args: any[]) => getMinigameState(...args),
}))

/** 服务端 GET state 的真实形态：外层 state 字符串 parse 后的对象（snake_case + views）。 */
function serverState(): Record<string, any> {
  return {
    game: 'riichi',
    status: 'playing',
    players: ['u1', 'u2', 'u3', 'u4'],
    currentPlayer: 'u1',
    winner: null,
    snapshot: { seed: 987654, position: { roundWind: 'E', kyoku: 1, honba: 0, riichiSticks: 1, dealerSeat: 0, scores: [24000, 25000, 25000, 25000] } },
    views: [
      {
        seat: 0,
        closed_tiles: ['1m', '2m', '3m', '5m', '6m', '7m', '1p', '4p', '7p', '2s', '3s', '4s', '6z'],
        drawn: '3p',
        legal_actions: [
          { seat: 0, kind: 'discard' },
          { seat: 0, kind: 'riichi', tile: '3p' },
        ],
        seats: [
          { seat: 0, discards: [{ tile: '9m', tsumogiri: false }], melds: [], score: 24000, riichi: false, seat_wind: 'E', concealed_count: 13 },
          { seat: 1, discards: [{ tile: '1p' }], melds: [], score: 25000, riichi: true, seat_wind: 'S', concealed_count: 13 },
          { seat: 2, discards: [], melds: [{ kind: 'pon', tiles: ['5z', '5z', '5z'] }], score: 25000, riichi: false, seat_wind: 'W', concealed_count: 10 },
          { seat: 3, discards: [], melds: [], score: 25000, riichi: false, seat_wind: 'N', concealed_count: 13 },
        ],
        dealer_seat: 0,
        round_wind: 'E',
        kyoku_number: 1,
        honba: 0,
        riichi_sticks: 1,
        remaining_draws: 69,
        dora_indicators: ['7z'],
        discarding_seat: 0,
        match: { matchType: 'east', roundWind: 'E', kyoku: 1, honba: 0, riichiSticks: 1, scores: [24000, 25000, 25000, 25000], finished: false },
      },
      { seat: 1, closed_tiles: [], seats: [], legal_actions: [] },
      { seat: 2, closed_tiles: [], seats: [], legal_actions: [] },
      { seat: 3, closed_tiles: [], seats: [], legal_actions: [] },
    ],
    spectator: {},
  }
}

function seedStores(overrides: { role?: 'player' | 'spectator' } = {}) {
  useAuthStore.setState({ user: { id: 'u1', username: 'me', displayName: '我', role: 'member' } as any })
  useMinigameStore.setState({
    currentSession: { sessionId: 's1', gameType: 'riichi', spaceId: 'sp1', hostId: 'u1', isActive: true, status: 'playing' },
    gameState: serverState(),
    players: [{ userId: 'u1', username: 'me', displayName: '我' }, { userId: 'u2', username: 'b', displayName: '玩家B' }] as any,
    myRole: overrides.role ?? 'player',
  } as any)
}

describe('日麻状态适配（service → UI 类型）', () => {
  beforeEach(() => {
    minigameAction.mockClear()
    getMinigameState.mockClear()
  })

  it('把服务端 views[seat] 映射为 UI 视图（手牌/摸牌/牌河/宝牌/座位/点数）', () => {
    const mapped = mapRiichiState(serverState(), { userId: 'u1' })
    expect(mapped).not.toBeNull()
    expect(mapped!.mySeat).toBe(0)
    expect(mapped!.hand).toHaveLength(13)
    expect(mapped!.drawn).toBe('3p')
    expect(mapped!.rivers?.[0]).toEqual(['9m'])
    expect(mapped!.dora).toEqual(['7z'])
    expect(mapped!.wall?.remaining).toBe(69)
    expect(mapped!.match?.scores).toEqual([24000, 25000, 25000, 25000])
    expect(mapped!.seatViews?.map((v) => v.score)).toEqual([24000, 25000, 25000, 25000])
    expect(mapped!.legalActions?.map((a) => a.kind)).toEqual(['discard', 'riichi'])
    expect(mapped!.spectator).toBe(false)
    expect(mapped!.settlement).toBeNull()
  })

  it('非玩家（观战）映射为 spectator 且无手牌', () => {
    const mapped = mapRiichiState(serverState(), { userId: 'spectator-x' })
    expect(mapped!.spectator).toBe(true)
    expect(mapped!.hand).toEqual([])
    expect(mapped!.mySeat).toBeUndefined()
  })

  it('观战者读顶层 spectator 对象：牌河/宝牌/剩余牌数可见、无手牌', () => {
    const raw = serverState()
    raw.spectator = {
      seats: [
        { seat: 0, discards: [{ tile: '9m' }], melds: [], score: 24000, concealed_count: 13 },
        { seat: 1, discards: [{ tile: '1p' }], melds: [], score: 25000, concealed_count: 13 },
        { seat: 2, discards: [{ tile: '5z' }], melds: [], score: 25000, concealed_count: 13 },
        { seat: 3, discards: [{ tile: '1z' }], melds: [], score: 25000, concealed_count: 13 },
      ],
      dora_indicators: ['7z'],
      remaining_draws: 66,
      discarding_seat: 0,
      match: { matchType: 'east', roundWind: 'east', kyoku: 1, honba: 0, riichiSticks: 0, scores: [24000, 25000, 25000, 25000] },
    }
    const mapped = mapRiichiState(raw, { userId: 'viewer-x' })
    expect(mapped!.spectator).toBe(true)
    expect(mapped!.hand).toEqual([])
    expect(mapped!.rivers?.[0]).toEqual(['9m'])
    expect(mapped!.rivers?.[3]).toEqual(['1z'])
    expect(mapped!.dora).toEqual(['7z'])
    expect(mapped!.wall?.remaining).toBe(66)
    expect(mapped!.discardingSeat).toBe(0)
  })

  it('handResult（snake）映射为 settlement（座位按 players 下标换算）', () => {
    const raw = serverState()
    raw.views[0].handResult = {
      kind: 'ron', winner: 'u2', loser: 'u1', han: 2, fu: 30, total: 2000,
      yaku: ['立直', '断幺九'], deltas: [-2000, 2000, 0, 0], scores: [22000, 27000, 25000, 25000],
    }
    const mapped = mapRiichiState(raw, { userId: 'u1' })
    expect(mapped!.settlement).toMatchObject({ kind: 'ron', winnerSeat: 1, loserSeat: 0, han: 2, fu: 30, points: 2000 })
    expect(mapped!.settlement?.deltas).toEqual([-2000, 2000, 0, 0])
  })
})

describe('日麻牌桌接线（弃牌提交）', () => {
  beforeEach(() => {
    minigameAction.mockClear()
    getMinigameState.mockClear()
    seedStores()
  })

  it('轮到我时手牌可点，点击弃牌提交 discard 并回拉权威 state', async () => {
    render(<RiichiMahjongGame onExit={() => {}} />)
    expect(screen.getByTestId('riichi-table')).toBeTruthy()
    const firstTile = screen.getByTestId('riichi-hand-tile-0') as HTMLButtonElement
    expect(firstTile.disabled).toBe(false)
    fireEvent.click(firstTile)
    await waitFor(() => expect(minigameAction).toHaveBeenCalledWith('s1', 'discard', { tile: '1m' }))
    expect(getMinigameState).toHaveBeenCalledWith('s1')
  })

  it('旁观者手牌不渲染、动作全禁用', () => {
    useAuthStore.setState({ user: { id: 'viewer', username: 'v', displayName: '观战', role: 'member' } as any })
    render(<RiichiMahjongGame onExit={() => {}} />)
    expect(screen.queryByTestId('riichi-hand-tile-0')).toBeNull()
    const pon = document.querySelector('[data-action="pon"]') as HTMLButtonElement
    expect(pon.disabled).toBe(true)
  })

  it('轮到别人且自己无可用动作时，动作条提示等待并说明「过」的用法', () => {
    const raw = serverState()
    raw.views[0].legal_actions = []
    raw.views[0].discarding_seat = 1
    useMinigameStore.setState({ gameState: raw } as any)
    render(<RiichiMahjongGame onExit={() => {}} />)
    expect(screen.getByTestId('riichi-actions-hint').textContent).toContain('等待其他玩家操作')
    expect(screen.getByTestId('riichi-actions-hint').textContent).toContain('「过」')
  })

  it('吃牌按钮按 legal_actions 启用，点击提交 chi（带 called 与 tiles）', async () => {
    const raw = serverState()
    raw.views[0].legal_actions = [
      { seat: 0, kind: 'chi', called: '3p', tiles: ['1p', '2p'] },
    ]
    raw.views[0].discarding_seat = 3
    useMinigameStore.setState({ gameState: raw } as any)
    render(<RiichiMahjongGame onExit={() => {}} />)
    const chi = document.querySelector('[data-action="chi"]') as HTMLButtonElement
    expect(chi.disabled).toBe(false)
    fireEvent.click(chi)
    await waitFor(() =>
      expect(minigameAction).toHaveBeenCalledWith('s1', 'chi', { tiles: ['1p', '2p'], called: '3p' }),
    )
  })
})
