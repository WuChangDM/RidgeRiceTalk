/**
 * 斗地主 A2（1.9.6 task-141）单测：
 * 结算面板字段映射 / 底牌翻明开关 / 倍数构成 / 牌型胶囊 / 叫分流程与超时托管提示。
 *
 * 口径：服务端目前只下发 `revealedBottomCards` + `bids`（A1/task-140 在建权威结算），
 * 倍数与得分明细为**展示口径推导**，因此这里既测纯函数，也测组件按 state 的渲染结果。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import {
  DDZ_BID_SCORES,
  DDZ_BID_TIMEOUT,
  buildBidHud,
  buildMultiplierParts,
  applyHandResultDeltas,
  buildSettlementDeltas,
  buildSettlementFromHandResult,
  canBidScore,
  ddzPatternLabel,
  readAuthoritativeStats,
  readHandResult,
  readRevealedBottomCards,
  resolveBottomCardsView,
  shouldShowTimeoutHint,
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
import { minigameAction } from '@shared/api-core'
import { refreshMinigameState } from '@stores/minigame/authoritative'

const CARD = (rank: number, suit: string, value: string) => ({ rank, suit, value })

describe('doudizhu A2 纯函数', () => {
  it('readRevealedBottomCards：camel/snake 兼容，缺失返回空数组', () => {
    const cards = [CARD(3, '♠', '3'), CARD(9, '♥', '9'), CARD(17, 'joker', '大王')]
    expect(readRevealedBottomCards({ revealedBottomCards: cards })).toHaveLength(3)
    expect(readRevealedBottomCards({ revealed_bottom_cards: cards })).toHaveLength(3)
    expect(readRevealedBottomCards({ bottomCards: cards })).toEqual([])
    expect(readRevealedBottomCards(null)).toEqual([])
    expect(readRevealedBottomCards({ revealedBottomCards: [{}, null] })).toEqual([])
  })

  it('底牌翻明开关：叫分阶段只放牌背、地主确定后放牌面、缺字段只给占位', () => {
    const backs = [CARD(3, '♠', '3'), CARD(4, '♥', '4'), CARD(5, '♣', '5')]
    const bid = resolveBottomCardsView({ phase: 'bid', landlord: null, bottomCards: backs, revealedBottomCards: [] })
    expect(bid).toEqual({ faceUp: false, cards: backs, placeholder: '' })

    const dealt = resolveBottomCardsView({
      phase: 'play',
      landlord: 'p1',
      bottomCards: [],
      revealedBottomCards: backs,
    })
    expect(dealt?.faceUp).toBe(true)
    expect(dealt?.cards).toHaveLength(3)

    const missing = resolveBottomCardsView({ phase: 'play', landlord: 'p1', bottomCards: [], revealedBottomCards: [] })
    expect(missing?.faceUp).toBe(false)
    expect(missing?.placeholder).toBe('底牌已并入地主手牌')

    // 叫分中途服务端就会把 landlord 赋给当前最高分者：此阶段绝不能提前显示「已并入」
    const midBid = resolveBottomCardsView({ phase: 'bid', landlord: 'p2', bottomCards: backs, revealedBottomCards: [] })
    expect(midBid).toEqual({ faceUp: false, cards: backs, placeholder: '' })
    expect(midBid?.placeholder).toBe('')

    const bidNoCards = resolveBottomCardsView({ phase: 'bid', landlord: null, bottomCards: [], revealedBottomCards: [] })
    expect(bidNoCards?.faceUp).toBe(false)
    expect(bidNoCards?.placeholder).toBe('底牌待定')
  })

  it('倍数构成：炸弹/王炸各 ×2、春天再 ×2，封顶 16', () => {
    expect(buildMultiplierParts({ bombs: 1, rockets: 0, cap: 16 })).toMatchObject({ total: 2, text: '炸弹×1' })
    expect(buildMultiplierParts({ bombs: 1, rockets: 1, cap: 16 })).toMatchObject({ total: 4, text: '炸弹×1 · 王炸×1' })
    expect(buildMultiplierParts({ bombs: 2, rockets: 0, spring: true, cap: 16 })).toMatchObject({ total: 8 })
    expect(buildMultiplierParts({ bombs: 3, rockets: 1, antiSpring: true, cap: 16 }).total).toBe(16)
    expect(buildMultiplierParts({ bombs: 0, rockets: 0, cap: 16 })).toMatchObject({ total: 1, text: '' })
  })

  it('结算得分明细：地主对两家农民各计一份（地主 +2/农民 -1，反之亦然）', () => {
    const seats = [
      { userId: 'p1', username: '地主', count: 0, isLandlord: true },
      { userId: 'p2', username: '农民A', count: 5, isLandlord: false },
      { userId: 'p3', username: '农民B', count: 7, isLandlord: false },
    ]
    const landlordWin = buildSettlementDeltas({ winnerId: 'p1', landlordId: 'p1', score: 100, seats })
    expect(landlordWin.map((s) => s.delta)).toEqual([200, -100, -100])

    const farmerWin = buildSettlementDeltas({ winnerId: 'p2', landlordId: 'p1', score: 100, seats })
    expect(farmerWin.map((s) => s.delta)).toEqual([-200, 100, 100])
    expect(buildSettlementDeltas({ winnerId: null, landlordId: 'p1', score: 100, seats }).map((s) => s.delta)).toEqual([-200, 100, 100])
  })

  it('叫分 HUD：最高分、各家文案、未叫人数、可选分数门槛', () => {
    const hud = buildBidHud({ bids: { p1: 0, p2: 2, p3: 3 }, players: ['p1', 'p2', 'p3'] })
    expect(hud.highest).toBe(3)
    expect(hud.pending).toBe(0)
    expect(hud.bySeat).toEqual({ p1: '不叫', p2: '叫2分', p3: '叫3分' })

    const partial = buildBidHud({ bids: { p1: 1 }, players: ['p1', 'p2', 'p3'] })
    expect(partial.highest).toBe(1)
    expect(partial.pending).toBe(2)

    expect(canBidScore(0, 3)).toBe(true)
    expect(canBidScore(3, 3)).toBe(false)
    expect(canBidScore(2, 1)).toBe(true)
    expect(DDZ_BID_SCORES).toEqual([0, 1, 2, 3])
    expect(DDZ_BID_TIMEOUT).toBe(30)
  })

  it('牌型胶囊映射与超时托管提示', () => {
    expect(ddzPatternLabel({ kind: 'rocket' } as any)).toBe('王炸')
    expect(ddzPatternLabel({ kind: 'bomb' } as any)).toBe('炸弹')
    expect(ddzPatternLabel({ kind: 'chain' } as any)).toBe('顺子')
    expect(ddzPatternLabel({ kind: 'airplane' } as any)).toBe('飞机')
    expect(ddzPatternLabel(null)).toBe('')
    expect(shouldShowTimeoutHint(9)).toBe(true)
    expect(shouldShowTimeoutHint(11)).toBe(false)
    expect(shouldShowTimeoutHint(null)).toBe(false)
  })
})

describe('斗地主 A2 组件渲染', () => {
  beforeEach(() => {
    hoisted.state.myRole = 'player'
    hoisted.state.players = [
      { userId: 'me', username: '我' },
      { userId: 'p2', username: '农民A' },
      { userId: 'p3', username: '农民B' },
    ]
  })

  it('叫分阶段：显示各家叫分与当前最高分，低于等于最高分的按钮禁用', () => {
    hoisted.state.gameState = {
      phase: 'bid',
      players: ['me', 'p2', 'p3'],
      currentPlayer: 'me',
      winner: null,
      landlord: '',
      bids: { p2: 2 },
      bottomCards: [CARD(3, '♠', '3'), CARD(4, '♥', '4'), CARD(5, '♣', '5')],
      hands: {},
      handCounts: { me: 17, p2: 17, p3: 17 },
      turnStartedAt: Math.floor(Date.now() / 1000),
    }
    render(<DoudizhuGame onExit={() => {}} />)

    expect(screen.getByTestId('doudizhu-bottom-cards').getAttribute('data-revealed')).toBe('false')
    expect(screen.getByTestId('ddz-bid-bar')).toBeInTheDocument()
    expect(screen.getByTestId('ddz-bid-current')).toHaveTextContent('当前最高：2分')
    expect(screen.getByTestId('ddz-bid-p2')).toHaveTextContent('叫2分')

    expect(screen.getByTestId('ddz-bid-action-0')).not.toBeDisabled()
    expect(screen.getByTestId('ddz-bid-action-2')).toBeDisabled()
    expect(screen.getByTestId('ddz-bid-action-3')).not.toBeDisabled()
  })

  it('出牌阶段：底牌翻明 + 结算面板显示胜负、倍数、炸弹次数与三家得失', () => {
    const revealed = [CARD(11, '♠', 'J'), CARD(12, '♥', 'Q'), CARD(13, '♣', 'K')]
    hoisted.state.players = [
      { userId: 'me', username: '地主' },
      { userId: 'p2', username: '农民A' },
      { userId: 'p3', username: '农民B' },
    ]
    hoisted.state.gameState = {
      phase: 'play',
      players: ['me', 'p2', 'p3'],
      currentPlayer: 'p2',
      winner: 'me',
      landlord: 'me',
      pendingScore: 2,
      revealedBottomCards: revealed,
      bottomCards: [],
      hands: { me: [] },
      handCounts: { me: 0, p2: 6, p3: 8 },
      lastPlay: [CARD(5, '♠', '5'), CARD(5, '♥', '5')],
      lastPlayOwner: 'me',
      turnStartedAt: Math.floor(Date.now() / 1000),
    }
    render(<DoudizhuGame onExit={() => {}} />)

    // 底牌翻明：3 张牌面
    const bottom = screen.getByTestId('doudizhu-bottom-cards')
    expect(bottom.getAttribute('data-revealed')).toBe('true')
    expect(screen.getByTestId('doudizhu-bottom-card-0')).toBeInTheDocument()
    expect(screen.getByTestId('doudizhu-bottom-card-2')).toBeInTheDocument()

    // 倍数顶栏构成（无炸弹时显示 —）
    expect(screen.getByTestId('ddz-multiplier-value')).toHaveTextContent('×1')
    expect(screen.getByTestId('ddz-multiplier-parts')).toBeInTheDocument()

    // 结算面板：胜负 / 底分×倍数 / 炸弹次数 / 三家得失
    expect(screen.getByTestId('ddz-settlement')).toBeInTheDocument()
    expect(screen.getByTestId('doudizhu-win-layer')).toHaveTextContent('你赢了')
    expect(screen.getByTestId('ddz-settlement-team')).toHaveTextContent('地主胜')
    expect(screen.getByTestId('ddz-settlement-total')).toHaveTextContent('2 分')
    expect(screen.getByTestId('ddz-settlement-bombs')).toHaveTextContent('炸弹 0 · 王炸 0')
    expect(screen.getByTestId('ddz-settlement-delta-me')).toHaveTextContent('+4')
    expect(screen.getByTestId('ddz-settlement-delta-p2')).toHaveTextContent('-2')
    expect(screen.getByTestId('ddz-settlement-delta-p3')).toHaveTextContent('-2')
    // 牌型胶囊：上一手对子
    expect(screen.getByTestId('ddz-pattern-pair')).toHaveTextContent('对子')
  })
})

describe('A2 接 A1 权威字段（task-140 契约）', () => {
  const HAND_RESULT = {
    winnerId: 'me',
    winnerRole: 'landlord',
    landlordId: 'me',
    baseScore: 2,
    bombs: 1,
    rockets: 1,
    spring: false,
    antiSpring: false,
    multiplier: 8,
    score: 16,
    deltas: { me: 32, p2: -16, p3: -16 },
    authoritative: true,
  }

  it('readHandResult：关键字段缺失/脏值返回 null，camel 字段完整解析', () => {
    expect(readHandResult(null)).toBeNull()
    expect(readHandResult({})).toBeNull()
    expect(readHandResult({ handResult: { winnerId: 'me' } })).toBeNull()
    expect(readHandResult({ handResult: { ...HAND_RESULT, score: '16' } })).toBeNull()
    expect(readHandResult({ handResult: HAND_RESULT })).toMatchObject({
      winnerId: 'me',
      landlordId: 'me',
      bombs: 1,
      rockets: 1,
      multiplier: 8,
      score: 16,
      authoritative: true,
    })
  })

  it('readAuthoritativeStats：服务端字段缺失返回 null（HUD 回退本地推导）', () => {
    expect(readAuthoritativeStats({ bombs: 2, rockets: 0, multiplier: 4 })).toEqual({
      bombs: 2,
      rockets: 0,
      multiplier: 4,
    })
    expect(readAuthoritativeStats({})).toEqual({ bombs: null, rockets: null, multiplier: null })
    expect(readAuthoritativeStats(null)).toEqual({ bombs: null, rockets: null, multiplier: null })
  })

  it('buildSettlementFromHandResult：不再前端重算倍数，直接采用权威 score/multiplier/deltas', () => {
    const seats = [
      { userId: 'me', username: '地主', count: 0, isLandlord: true },
      { userId: 'p2', username: '农民A', count: 5, isLandlord: false },
      { userId: 'p3', username: '农民B', count: 7, isLandlord: false },
    ]
    const s = buildSettlementFromHandResult({ handResult: HAND_RESULT, userId: 'me', seats })
    expect(s).toMatchObject({
      win: true,
      title: '你赢了',
      baseScore: 2,
      finalMultiplier: 8,
      score: 16,
      spring: false,
    })
    expect(applyHandResultDeltas(HAND_RESULT.deltas, seats).map((x) => x.delta)).toEqual([32, -16, -16])
    expect(applyHandResultDeltas({ me: 1 }, seats).map((x) => x.delta)).toEqual([1, 0, 0])
  })

  it('组件：权威 bombs/rockets/multiplier 优先于本地推导（HUD ×8 + 构成 + 结算 16 分）', () => {
    hoisted.state.myRole = 'player'
    hoisted.state.players = [
      { userId: 'me', username: '地主' },
      { userId: 'p2', username: '农民A' },
      { userId: 'p3', username: '农民B' },
    ]
    hoisted.state.gameState = {
      phase: 'play',
      players: ['me', 'p2', 'p3'],
      currentPlayer: 'p2',
      winner: 'me',
      landlord: 'me',
      pendingScore: 2,
      bombs: 1,
      rockets: 1,
      multiplier: 8,
      revealedBottomCards: [],
      bottomCards: [],
      hands: { me: [] },
      handCounts: { me: 0, p2: 5, p3: 7 },
      lastPlay: [],
      turnStartedAt: Math.floor(Date.now() / 1000),
      handResult: HAND_RESULT,
    }
    render(<DoudizhuGame onExit={() => {}} />)

    expect(screen.getByTestId('ddz-multiplier-value')).toHaveTextContent('×8')
    expect(screen.getByTestId('ddz-multiplier-value').getAttribute('data-multiplier-source')).toBe('server')
    expect(screen.getByTestId('ddz-multiplier-parts')).toHaveTextContent('炸弹×1 · 王炸×1')
    expect(screen.getByTestId('ddz-settlement-total')).toHaveTextContent('16 分')
    expect(screen.getByTestId('ddz-settlement-bombs')).toHaveTextContent('炸弹 1 · 王炸 1')
    expect(screen.getByTestId('ddz-settlement-delta-me')).toHaveTextContent('+32')
    expect(screen.getByTestId('ddz-settlement-delta-p2')).toHaveTextContent('-16')
  })

  it('组件：动作 409（状态已被其他动作更新）提示刷新并重新拉 state，不静默丢动作', async () => {
    hoisted.state.myRole = 'player'
    hoisted.state.players = [
      { userId: 'me', username: '我' },
      { userId: 'p2', username: '农民A' },
    ]
    hoisted.state.gameState = {
      phase: 'bid',
      players: ['me', 'p2'],
      currentPlayer: 'me',
      winner: null,
      landlord: '',
      bids: {},
      bottomCards: [CARD(3, '♠', '3'), CARD(4, '♥', '4'), CARD(5, '♣', '5')],
      hands: {},
      handCounts: { me: 17, p2: 17 },
      turnStartedAt: Math.floor(Date.now() / 1000),
    }
    const { act } = await import('react')
    ;(minigameAction as any).mockRejectedValueOnce(new Error('对局状态已被其他动作更新，请刷新后重试'))
    render(<DoudizhuGame onExit={() => {}} />)
    await act(async () => {
      screen.getByTestId('ddz-bid-action-2').click()
    })
    expect(await screen.findByText('本局状态已更新，正在刷新…')).toBeInTheDocument()
    expect(refreshMinigameState).toHaveBeenCalledWith('s1')
  })
})
