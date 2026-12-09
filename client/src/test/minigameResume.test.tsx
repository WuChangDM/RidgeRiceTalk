import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

// task-75：冷启动/刷新后恢复进行中小游戏对局入口（P1 产品缺口）。
// 只测面板层「查 /rooms → 筛我在局内 → 显示恢复条 → 点击恢复」链路，
// 牌桌渲染细节由 riichiMahjongSkeleton / riichiMahjongAdapter 覆盖。
vi.mock('@shared/api-core', () => ({
  getMinigames: vi.fn(),
  getMinigameRooms: vi.fn(),
  getMinigameState: vi.fn(),
  joinMinigameRoom: vi.fn(),
  leaveMinigameRoom: vi.fn(),
  minigameAction: vi.fn(),
  minigameChat: vi.fn(),
  inviteToMinigame: vi.fn(),
  submitScore: vi.fn(),
  getMyScore: vi.fn(),
}))

import {
  getMinigames,
  getMinigameRooms,
  getMinigameState,
  minigameAction,
} from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useUIStore } from '@stores/ui/uiStore'
import MinigamesPanel from '@components/MinigamesPanel'

const SELF = { id: 'u-self', username: '自己', role: 'member' }

const room = (over: Record<string, any> = {}) => ({
  sessionId: 'game-mine-1',
  gameType: 'riichi',
  gameName: '日本麻将',
  hostId: 'u-self',
  status: 'playing',
  players: [{ userId: 'u-self', username: '自己' }, { userId: 'u-p2', username: '玩家2' }],
  spectators: [],
  playerCount: 2,
  spectatorCount: 0,
  ...over,
})

const statePayload = (state: Record<string, any>) => ({ data: { status: 'playing', players: [], spectators: [], state: JSON.stringify(state) } })

beforeEach(() => {
  vi.clearAllMocks()
  useAuthStore.setState({ user: SELF } as any)
  usePresenceStore.setState({ members: [] } as any)
  useUIStore.setState({ wsConnected: false } as any)
  useMinigameStore.getState().reset()
  useMinigameStore.getState().setView('lobby')
  ;(getMinigames as any).mockResolvedValue({
    data: [
      { id: 'riichi', name: '日本麻将', players: 4, category: 'multi', online: true },
      { id: '2048', name: '2048', players: 1, category: 'single' },
    ],
  })
  ;(getMinigameRooms as any).mockResolvedValue({ data: { games: [] } })
  ;(getMinigameState as any).mockResolvedValue(statePayload({}))
  ;(minigameAction as any).mockResolvedValue({ data: {} })
})

describe('冷启动恢复进行中对局入口（task-75）', () => {
  it('/rooms 返回我在局内且 status=playing → 显示恢复条', async () => {
    ;(getMinigameRooms as any).mockResolvedValue({ data: { games: [room()] } })
    render(<MinigamesPanel />)
    expect(await screen.findByTestId('minigame-resume-bar')).toBeTruthy()
    expect(screen.getByText(/你有一局进行中的「日本麻将」/)).toBeTruthy()
    expect(screen.getByText(/回到对局/)).toBeTruthy()
  })

  it('不在局内 → 不显示恢复条', async () => {
    ;(getMinigameRooms as any).mockResolvedValue({
      data: { games: [room({ players: [{ userId: 'u-p2', username: '玩家2' }] })] },
    })
    render(<MinigamesPanel />)
    await waitFor(() => expect(getMinigameRooms).toHaveBeenCalled())
    expect(screen.queryByTestId('minigame-resume-bar')).toBeNull()
  })

  it('status=ended → 不显示恢复条', async () => {
    ;(getMinigameRooms as any).mockResolvedValue({ data: { games: [room({ status: 'ended' })] } })
    render(<MinigamesPanel />)
    await waitFor(() => expect(getMinigameRooms).toHaveBeenCalled())
    expect(screen.queryByTestId('minigame-resume-bar')).toBeNull()
  })

  it('点击恢复条 → 调 GetState 并切到牌桌（渲染手牌）', async () => {
    ;(getMinigameRooms as any).mockResolvedValue({ data: { games: [room()] } })
    const view0 = {
      seat: 0,
      closed_tiles: ['1m', '2m', '3m', '4m', '5m', '6m', '7m', '8m', '9m', '1p', '2p', '3p', '4p'],
      drawn: '5m',
      legal_actions: [{ seat: 0, kind: 'discard' }],
      seats: [{ seat: 0, discards: [], melds: [], score: 25000 }, { seat: 1, discards: [], melds: [], score: 25000 }],
      dealer_seat: 0,
      remaining_draws: 66,
      dora_indicators: ['1z'],
      match: { matchType: 'east', roundWind: 1, kyoku: 1, honba: 0, riichiSticks: 0, handIndex: 0, finished: false },
    }
    ;(getMinigameState as any).mockResolvedValue(
      statePayload({ game: 'riichi', status: 'playing', players: ['u-self', 'u-p2'], views: [view0, view0], awaiting: [0], handIndex: 0 })
    )
    render(<MinigamesPanel />)
    const bar = await screen.findByTestId('minigame-resume-bar')
    expect(bar).toBeTruthy()
    fireEvent.click(screen.getByTestId('minigame-resume-game-mine-1'))
    await waitFor(() => {
      expect(getMinigameState).toHaveBeenCalledWith('game-mine-1')
    })
    // 牌桌渲染：手牌 13 张 + 摸牌位
    await waitFor(() => {
      expect(screen.getAllByTestId(/^riichi-hand-tile-/).length).toBe(13)
    })
    expect(useMinigameStore.getState().view).toBe('game')
    expect(useMinigameStore.getState().currentSession?.sessionId).toBe('game-mine-1')
  })
})
