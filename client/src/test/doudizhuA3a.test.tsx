/**
 * 斗地主 A3-a（1.9.6 task-156）单测：
 * 手牌降序 / 拖拽框选命中 / 三键主色 / 断线与托管徽标 / 退出二次确认 / 超时整句。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { act } from 'react'
import {
  DDZ_SUIT_ORDER,
  ddzSuitOrder,
  selectHandIndicesInMarquee,
  sortDdzHandDesc,
} from '@components/games/doudizhu/doudizhuA2'

const hoisted = vi.hoisted(() => {
  const state: any = {
    currentSession: { sessionId: 's1', hostId: 'me', gameType: 'doudizhu' },
    players: [] as any[],
    myRole: 'player' as 'player' | 'spectator',
    gameState: null as any,
    updateGameState: vi.fn(),
    setCurrentSession: vi.fn(),
    setPlayers: vi.fn(),
  }
  return { state }
})

vi.mock('@stores/minigame/minigameStore', () => ({
  useMinigameStore: ((selector: any) => selector(hoisted.state)) as any,
}))
vi.mock('@stores/auth/authStore', () => ({
  useAuthStore: ((selector: any) => selector({ user: { id: 'me', username: '我' } })) as any,
}))
vi.mock('@shared/api-core', () => ({
  minigameAction: vi.fn(async () => ({ ok: true })),
  leaveMinigameRoom: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@lib/audioManager', () => ({ playGameAudio: vi.fn(async () => true) }))
vi.mock('@stores/minigame/authoritative', () => ({ refreshMinigameState: vi.fn(async () => {}) }))

import DoudizhuGame from '@components/games/DoudizhuGame'
import { leaveMinigameRoom } from '@shared/api-core'

const CARD = (rank: number, suit: string, value: string) => ({ rank, suit, value })

const PLAY_STATE = () => ({
  phase: 'play',
  players: ['me', 'p2'],
  currentPlayer: 'me',
  winner: null,
  landlord: 'me',
  pendingScore: 2,
  revealedBottomCards: [],
  bottomCards: [],
  hands: { me: [CARD(3, '♠', '3'), CARD(10, '♥', '10'), CARD(17, 'joker', '大王'), CARD(10, '♠', '10')] },
  handCounts: { me: 4, p2: 5 },
  lastPlay: [],
  turnStartedAt: Math.floor(Date.now() / 1000),
})

describe('doudizhu A3-a 纯函数', () => {
  it('sortDdzHandDesc：点数降序、同点按花色固定序、稳定', () => {
    const cards = [
      CARD(3, '♠', '3'),
      CARD(10, '♥', '10'),
      CARD(17, 'joker', '大王'),
      CARD(10, '♠', '10'),
      CARD(10, '♣', '10'),
    ]
    const sorted = sortDdzHandDesc(cards)
    expect(sorted.map((c) => c.value)).toEqual(['大王', '10', '10', '10', '3'])
    expect(sorted.map((c) => c.suit)).toEqual(['joker', '♠', '♥', '♣', '♠'])
    // 稳定：同点数同花色保持原顺序
    const dup = [CARD(5, '♠', '5a'), CARD(5, '♠', '5b')]
    expect(sortDdzHandDesc(dup).map((c) => c.value)).toEqual(['5a', '5b'])
    expect(DDZ_SUIT_ORDER['♠']).toBeLessThan(ddzSuitOrder('♦'))
    expect(ddzSuitOrder('未知')).toBe(9)
  })

  it('selectHandIndicesInMarquee：框与手牌部分相交即命中，按手牌顺序升序返回', () => {
    const rects = [
      { index: 0, left: 0, top: 0, right: 40, bottom: 60 },
      { index: 1, left: 30, top: 0, right: 70, bottom: 60 },
      { index: 2, left: 200, top: 0, right: 240, bottom: 60 },
    ]
    expect(selectHandIndicesInMarquee(rects, { left: 20, top: 10, right: 60, bottom: 50 })).toEqual([0, 1])
    expect(selectHandIndicesInMarquee(rects, { left: 100, top: 10, right: 120, bottom: 50 })).toEqual([])
    // 反向拖拽（右下→左上）同样生效
    expect(selectHandIndicesInMarquee(rects, { left: 60, top: 50, right: 20, bottom: 10 })).toEqual([0, 1])
  })
})

describe('doudizhu A3-a 组件', () => {
  beforeEach(() => {
    hoisted.state.myRole = 'player'
    hoisted.state.gameState = PLAY_STATE()
    hoisted.state.players = [
      { userId: 'me', username: '我' },
      { userId: 'p2', username: '农民A' },
    ]
    vi.clearAllMocks()
  })

  it('手牌按点数降序渲染（大王 > 10♠ > 10♥ > 3♠）', () => {
    render(<DoudizhuGame onExit={() => {}} />)
    const labels = [0, 1, 2, 3].map((i) =>
      screen.getByTestId(`doudizhu-hand-card-${i}`).getAttribute('data-card'),
    )
    expect(labels).toEqual(['大王', '10♠', '10♥', '3♠'])
  })

  it('三键语义主色：提示/不出为次级，出牌为主色', () => {
    hoisted.state.gameState = { ...PLAY_STATE(), lastPlay: [CARD(3, '♠', '3')], lastPlayOwner: 'p2' }
    render(<DoudizhuGame onExit={() => {}} />)
    expect(screen.getByTestId('ddz-action-play').className).toContain('ddz-btn-play')
    expect(screen.getByTestId('ddz-action-hint').className).toContain('ddz-btn-hint')
    expect(screen.getByTestId('ddz-action-pass').className).toContain('ddz-btn-pass')
  })

  it('断线徽标：离线事件出现「已断线，正在重连…」，恢复在线后消失', async () => {
    render(<DoudizhuGame onExit={() => {}} />)
    expect(screen.queryByTestId('ddz-offline-badge')).toBeNull()
    await act(async () => {
      window.dispatchEvent(new Event('offline'))
    })
    expect(screen.getByTestId('ddz-offline-badge')).toHaveTextContent('已断线，正在重连…')
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })
    expect(screen.queryByTestId('ddz-offline-badge')).toBeNull()
  })

  it('托管徽标：轮到自己且倒计时归零时显示「托管中（超时自动不出）」', async () => {
    hoisted.state.gameState = { ...PLAY_STATE(), turnStartedAt: Math.floor(Date.now() / 1000) - 60 }
    render(<DoudizhuGame onExit={() => {}} />)
    await waitFor(() => expect(screen.getByTestId('ddz-trustee-badge')).toHaveTextContent('托管中（超时自动不出）'))
  })

  it('超时提示整句统一为「剩余 Xs（超时自动不出）」', async () => {
    hoisted.state.gameState = { ...PLAY_STATE(), turnStartedAt: Math.floor(Date.now() / 1000) - 25 }
    render(<DoudizhuGame onExit={() => {}} />)
    const hint = await screen.findByTestId('ddz-timeout-hint')
    expect(hint.textContent).toMatch(/剩余 \d+s（超时自动不出）/)
  })

  it('退出二次确认：取消不离开；确认才调用 leaveMinigameRoom', async () => {
    render(<DoudizhuGame onExit={() => {}} />)
    await act(async () => {
      screen.getByTestId('ddz-exit').click()
    })
    expect(screen.getByTestId('ddz-leave-confirm')).toBeInTheDocument()
    expect(screen.getByTestId('ddz-leave-confirm')).toHaveTextContent('对局中退出将判负/放弃本局')
    await act(async () => {
      screen.getByTestId('ddz-leave-confirm-cancel').click()
    })
    expect(screen.queryByTestId('ddz-leave-confirm')).toBeNull()
    expect(leaveMinigameRoom).not.toHaveBeenCalled()

    await act(async () => {
      screen.getByTestId('ddz-exit').click()
    })
    await act(async () => {
      screen.getByTestId('ddz-leave-confirm-ok').click()
    })
    await waitFor(() => expect(leaveMinigameRoom).toHaveBeenCalledWith('s1'))
  })
})
