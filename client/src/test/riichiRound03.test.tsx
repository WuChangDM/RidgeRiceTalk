import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import RiichiMahjongGame, { mapRiichiState } from '@components/games/RiichiMahjongGame'
import RiichiSettlementPanel from '@components/games/riichi/RiichiSettlementPanel'
import { riichiPalette } from '@components/games/riichi/riichiTokens'
import { useAuthStore } from '@stores/auth/authStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'

const minigameAction = vi.fn(async (..._args: any[]) => ({ data: { message: 'ok' } }))
const getMinigameState = vi.fn(async (..._args: any[]) => ({ data: { status: 'playing', state: '{}' } }))
vi.mock('@shared/api-core', () => ({
  minigameAction: (...args: any[]) => minigameAction(...args),
  getMinigameState: (...args: any[]) => getMinigameState(...args),
}))
const playGameAudio = vi.fn(async (..._args: any[]) => true)
vi.mock('@lib/audioManager', () => ({
  playGameAudio: (...args: any[]) => playGameAudio(...args),
  resumeGameAudio: vi.fn(),
}))

function serverState(legal: string[] = ['discard', 'handoff']) {
  return {
    game: 'riichi',
    status: 'playing',
    players: ['u1', 'u2', 'u3', 'u4'],
    views: [
      {
        seat: 0,
        closed_tiles: ['1m', '2m', '3m', '5m', '6m', '7m', '1p', '4p', '7p', '2s', '3s', '4s', '6z'],
        drawn: null,
        legal_actions: legal.map((kind) => ({ seat: 0, kind })),
        seats: [
          { seat: 0, discards: [], melds: [], score: 23000, riichi: false, seat_wind: 'E', concealed_count: 13 },
          { seat: 1, discards: [], melds: [], score: 27000, riichi: false, seat_wind: 'S', concealed_count: 13 },
          { seat: 2, discards: [], melds: [], score: 25000, riichi: false, seat_wind: 'W', concealed_count: 13 },
          { seat: 3, discards: [], melds: [], score: 25000, riichi: false, seat_wind: 'N', concealed_count: 13 },
        ],
        dealer_seat: 0,
        round_wind: 'E',
        kyoku_number: 1,
        honba: 0,
        riichi_sticks: 0,
        remaining_draws: 50,
        dora_indicators: ['7z'],
        match: { matchType: 'east', roundWind: 'E', kyoku: 1, honba: 0, riichiSticks: 0, scores: [23000, 27000, 25000, 25000], finished: false },
        handResult: { kind: 'ron', winner: 1, loser: 0, han: 2, fu: 30, total: 2000, yaku: ['立直'], deltas: [-2000, 2000, 0, 0] },
      },
      { seat: 1, closed_tiles: [], seats: [], legal_actions: [] },
      { seat: 2, closed_tiles: [], seats: [], legal_actions: [] },
      { seat: 3, closed_tiles: [], seats: [], legal_actions: [] },
    ],
    spectator: {},
  }
}

function seedStores() {
  useAuthStore.setState({ user: { id: 'u1', username: 'me', displayName: '我', role: 'member' } as any })
  useMinigameStore.setState({
    currentSession: { sessionId: 's1', gameType: 'riichi', spaceId: 'sp1', hostId: 'u1', isActive: true, status: 'playing' },
    players: [
      { seat: 0, userId: 'u1', username: 'me' },
      { seat: 1, userId: 'u2', username: 'p2' },
    ] as any,
    myRole: 'player',
    gameState: null,
  })
}

const palette = riichiPalette('dark')
const settlement = { kind: 'ron' as const, winnerSeat: 1, loserSeat: 0, han: 2, fu: 30, points: 2000, yaku: ['立直'], deltas: [-2000, 2000, 0, 0] }

describe('结算面板确定按钮（task-105 P1）', () => {
  beforeEach(() => { playGameAudio.mockClear(); minigameAction.mockClear() })

  it('存在 onContinue 时渲染「确定」按钮，点击回调一次', () => {
    const onContinue = vi.fn()
    render(<RiichiSettlementPanel settlement={settlement as any} palette={palette} onContinue={onContinue} />)
    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    expect(onContinue).toHaveBeenCalledTimes(1)
    expect(screen.getByText('役种')).toBeTruthy()
  })

  it('合法 handoff：点确定发 handoff 并刷新局面', async () => {
    seedStores()
    const raw = serverState(['discard', 'handoff'])
    const state = mapRiichiState(raw as any, { userId: 'u1', playerNames: { u1: '我', u2: 'p2' } })
    render(<RiichiMahjongGame onExit={() => {}} state={state as any} />)
    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    await waitFor(() => expect(minigameAction).toHaveBeenCalledWith('s1', 'handoff', {}))
    await waitFor(() => expect(getMinigameState).toHaveBeenCalledWith('s1'))
  })

  it('无合法 handoff：点确定只本地关闭面板，不发请求', async () => {
    seedStores()
    const raw = serverState(['discard'])
    const state = mapRiichiState(raw as any, { userId: 'u1', playerNames: { u1: '我', u2: 'p2' } })
    render(<RiichiMahjongGame onExit={() => {}} state={state as any} />)
    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    await waitFor(() => expect(minigameAction).not.toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByTestId('riichi-settlement')).toBeNull())
  })
})

describe('三个音效接线（task-105 P2）', () => {
  beforeEach(() => { playGameAudio.mockClear() })

  it('结算首次渲染播 riichi.ron + riichi.score', async () => {
    seedStores()
    const state = mapRiichiState(serverState(['discard']) as any, { userId: 'u1', playerNames: { u1: '我', u2: 'p2' } })
    render(<RiichiMahjongGame onExit={() => {}} state={state as any} />)
    await waitFor(() => expect(playGameAudio.mock.calls.map((c) => c[0])).toContain('riichi.ron'))
    expect(playGameAudio.mock.calls.map((c) => c[0])).toContain('riichi.score')
  })

  it('本人回合 8s 未出牌播 riichi.warn', async () => {
    vi.useFakeTimers()
    seedStores()
    const state = mapRiichiState(serverState(['discard', 'riichi']) as any, { userId: 'u1', playerNames: { u1: '我', u2: 'p2' } })
    render(<RiichiMahjongGame onExit={() => {}} state={state as any} />)
    vi.advanceTimersByTime(8000)
    expect(playGameAudio.mock.calls.map((c) => c[0])).toContain('riichi.warn')
    vi.useRealTimers()
  })
})
