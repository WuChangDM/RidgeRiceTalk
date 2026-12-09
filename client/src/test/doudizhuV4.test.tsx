/**
 * 斗地主 V4（1.9.6 task-161）单测：上一手被新一手压过后的「压制态」。
 *
 * 口径（`文档/设计/小游戏90%对标验收/参考到位后V维比对清单-20261101.md` V4-4）：
 * - 只在**已被压制**时降级（整组下移 12px、不透明度 35%），由 CSS 负责视觉；
 * - 当前 `lastPlay` 是待压的一手，始终正常态；
 * - 同一家再次出牌 = 一轮结束后的新轮次，旧一手属历史而非被压，不降级。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'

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

const CARD = (rank: number, suit: string, value: string) => ({ rank, suit, value })

const baseState = (lastPlay: any[], lastPlayOwner: string) => ({
  phase: 'play',
  players: ['me', 'p2', 'p3'],
  currentPlayer: 'me',
  winner: null,
  landlord: 'me',
  pendingScore: 2,
  bottomCards: [],
  hands: { me: [] },
  handCounts: { me: 5, p2: 5, p3: 5 },
  lastPlay,
  lastPlayOwner,
  turnStartedAt: Math.floor(Date.now() / 1000),
})

describe('斗地主 V4 上一手压制态', () => {
  beforeEach(() => {
    hoisted.state.myRole = 'player'
    hoisted.state.players = [
      { userId: 'me', username: '我' },
      { userId: 'p2', username: '农民A' },
      { userId: 'p3', username: '农民B' },
    ]
  })

  it('换家且新一手压过旧一手：旧一手进入压制态，当前一手保持正常', () => {
    hoisted.state.gameState = baseState([CARD(3, '♠', '3')], 'me')
    const { rerender } = render(<DoudizhuGame onExit={() => {}} />)

    // 首手只是「上一手」，尚无被压制的一方
    expect(screen.queryByTestId('doudizhu-last-play-suppressed')).toBeNull()

    // 农民 A 用 4 压过我的 3 → 我那一手变为压制态
    hoisted.state.gameState = baseState([CARD(4, '♥', '4')], 'p2')
    rerender(<DoudizhuGame onExit={() => {}} />)

    const suppressed = screen.getByTestId('doudizhu-last-play-suppressed')
    expect(suppressed.getAttribute('data-suppressed')).toBe('true')
    expect(suppressed.className).toContain('ddz-last-play-suppressed')
    expect(suppressed).toHaveTextContent('已压制')
    expect(suppressed).toHaveTextContent('我')
    // 被压的是 3（旧一手），牌型胶囊为「单张」
    expect(suppressed.querySelectorAll('.ddz-last-play-mini')).toHaveLength(1)
    expect(screen.getByTestId('ddz-suppressed-pattern')).toHaveTextContent('单张')

    // 当前待压的一手（4）不在压制态
    const current = screen.getByTestId('doudizhu-last-play')
    expect(current.className).not.toContain('ddz-last-play-suppressed')
    expect(current).toHaveTextContent('上一手')
  })

  it('同一家再次出牌或新一手未压过旧一手：不出现压制态', () => {
    hoisted.state.gameState = baseState([CARD(3, '♠', '3')], 'me')
    const { rerender } = render(<DoudizhuGame onExit={() => {}} />)

    // 同一家出牌 = 新轮次，旧一手属历史，不降级
    hoisted.state.gameState = baseState([CARD(4, '♥', '4')], 'me')
    rerender(<DoudizhuGame onExit={() => {}} />)
    expect(screen.queryByTestId('doudizhu-last-play-suppressed')).toBeNull()

    // 旧一手对子 5，新一手单张 4（未压过）——防御性：即使服务端下发异常也不误降级
    hoisted.state.gameState = baseState([CARD(5, '♠', '5'), CARD(5, '♥', '5')], 'me')
    rerender(<DoudizhuGame onExit={() => {}} />)
    hoisted.state.gameState = baseState([CARD(4, '♣', '4')], 'p2')
    rerender(<DoudizhuGame onExit={() => {}} />)
    expect(screen.queryByTestId('doudizhu-last-play-suppressed')).toBeNull()
  })
})
