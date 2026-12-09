import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { isSinglePlayerGame, type GameWithMeta } from '@stores/minigame/minigameStore'
import { bestMove } from '@components/games/TicTacToeLocal'
import TicTacToeLocal from '@components/games/TicTacToeLocal'
import ChessLocalGame from '@components/games/ChessLocalGame'

// 单机游戏不依赖服务端会话，只在与排行榜交互时访问 API —— 全部 mock 掉。
vi.mock('@shared/api-core', () => ({
  submitScore: vi.fn().mockResolvedValue({ data: { bestScore: 0, updated: false } }),
  getMyScore: vi.fn().mockResolvedValue({ data: { bestScore: 0 } }),
  minigameAction: vi.fn().mockResolvedValue({ data: {} }),
  leaveMinigameRoom: vi.fn().mockResolvedValue({ data: {} }),
  getMinigameState: vi.fn().mockResolvedValue({ data: null }),
  getMinigames: vi.fn().mockResolvedValue({ data: [] }),
  getMinigameRooms: vi.fn().mockResolvedValue({ data: { games: [] } }),
  joinMinigameRoom: vi.fn().mockResolvedValue({ data: null }),
  minigameChat: vi.fn().mockResolvedValue({ data: {} }),
  inviteToMinigame: vi.fn().mockResolvedValue({ data: {} }),
}))
import { getMinigames } from '@shared/api-core'
import { useMinigameStore } from '@stores/minigame/minigameStore'
import MinigamesPanel from '@components/MinigamesPanel'

const game = (over: Partial<GameWithMeta>): GameWithMeta => ({
  id: 'x',
  name: 'x',
  players: 1,
  icon: null,
  playersText: '',
  color: '#000',
  ...over,
})

describe('单机/多人分类（设计 §15.3.3）', () => {
  it('按服务端 category 分类', () => {
    expect(isSinglePlayerGame(game({ id: '2048', category: 'single' }))).toBe(true)
    expect(isSinglePlayerGame(game({ id: 'tictactoe-local', category: 'single' }))).toBe(true)
    expect(isSinglePlayerGame(game({ id: 'chess-local', category: 'single' }))).toBe(true)
    expect(isSinglePlayerGame(game({ id: 'tictactoe', category: 'multi', players: 2 }))).toBe(false)
    expect(isSinglePlayerGame(game({ id: 'ludo', category: 'multi', players: 4 }))).toBe(false)
  })

  it('缺少 category 时按 localOnly / 人数回退', () => {
    expect(isSinglePlayerGame(game({ id: '2048', localOnly: true, players: 1 }))).toBe(true)
    expect(isSinglePlayerGame(game({ id: 'gobang', players: 2 }))).toBe(false)
    expect(isSinglePlayerGame(null)).toBe(false)
  })
})

describe('井字棋单机 AI（minimax）', () => {
  it('能直接取胜时不会错过', () => {
    // O 在 3/4，AI 执 O → 必须下 5 取胜
    const board: ('X' | 'O' | null)[] = ['X', null, null, 'O', 'O', null, 'X', null, null]
    expect(bestMove(board, 'O', 'X')).toBe(5)
  })

  it('对手即将连成时必定封堵', () => {
    // X 在 0/1，威胁 2；AI 执 O 必须堵 2（否则立即输）
    const board: ('X' | 'O' | null)[] = ['X', 'X', null, null, 'O', null, null, null, 'O']
    expect(bestMove(board, 'O', 'X')).toBe(2)
  })

  it('空盘返回合法空位', () => {
    const board: ('X' | 'O' | null)[] = Array(9).fill(null)
    const move = bestMove(board, 'O', 'X')
    expect(move).not.toBeNull()
    expect(move! >= 0 && move! < 9).toBe(true)
  })
})

describe('井字棋单机组件', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('玩家落子后 AI 自动应手', async () => {
    vi.useFakeTimers()
    render(<TicTacToeLocal />)
    const cells = screen.getAllByRole('button').filter((b) => !b.textContent)
    // 取第一个空棋盘格（前 9 个空按钮即棋盘）
    const board = cells.slice(0, 9)
    expect(board).toHaveLength(9)

    await act(async () => {
      fireEvent.click(board[4]) // 玩家占中心
    })
    // 玩家棋子立即出现
    expect(screen.getByText('X')).toBeTruthy()

    await act(async () => {
      vi.advanceTimersByTime(600) // 等 AI 应手
    })
    vi.useRealTimers()
    expect(screen.getByText('O')).toBeTruthy()
  })
})

describe('小游戏面板：单机/多人两大类别', () => {
  const serverGames = [
    { id: '2048', name: '2048', players: 1, online: false, localOnly: true, category: 'single', scoreDimension: '最高分', scoreOrder: 'desc' },
    { id: 'tictactoe-local', name: '井字棋（单机）', players: 1, online: false, localOnly: true, category: 'single', scoreDimension: '最高连胜', scoreOrder: 'desc' },
    { id: 'chess-local', name: '国际象棋（单机）', players: 1, online: false, localOnly: true, category: 'single', scoreDimension: '最短用时(秒)', scoreOrder: 'asc' },
    { id: 'tictactoe', name: '井字棋', players: 2, online: true, category: 'multi' },
    { id: 'chess', name: '国际象棋', players: 2, online: true, category: 'multi' },
    { id: 'gobang', name: '五子棋', players: 2, online: true, category: 'multi' },
    { id: 'werewolf', name: '狼人杀', players: 6, online: true, category: 'multi' },
    { id: 'ludo', name: '飞行棋', players: 4, minPlayers: 2, online: true, category: 'multi' },
    { id: 'doudizhu', name: '斗地主', players: 3, online: true, category: 'multi' },
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    useMinigameStore.getState().reset()
    ;(getMinigames as any).mockResolvedValue({ data: serverGames })
  })

  it('默认展示单机游戏，且单机不提供「创建房间」', async () => {
    render(<MinigamesPanel />)
    // 单机分类下三个游戏
    await waitFor(() => expect(screen.getByText('井字棋（单机）')).toBeTruthy())
    expect(screen.getByText('2048')).toBeTruthy()
    expect(screen.getByText('国际象棋（单机）')).toBeTruthy()
    // 多人游戏不应出现在单机分类
    expect(screen.queryByText('飞行棋')).toBeNull()
    // 单机不需要房间
    expect(screen.queryByText('创建房间')).toBeNull()
  })

  it('切到多人游戏后展示联机游戏与房间入口', async () => {
    render(<MinigamesPanel />)
    await waitFor(() => expect(screen.getByText('井字棋（单机）')).toBeTruthy())

    fireEvent.mouseDown(screen.getByRole('tab', { name: /多人游戏/ }))
    fireEvent.click(screen.getByRole('tab', { name: /多人游戏/ }))

    await waitFor(() => expect(screen.getByText('飞行棋')).toBeTruthy())
    expect(screen.getByText('斗地主')).toBeTruthy()
    expect(screen.getByText('狼人杀')).toBeTruthy()
    // 单机游戏不再出现
    expect(screen.queryByText('2048')).toBeNull()
    // 单机分类时的「本地练习」入口已移除（多人游戏只能建房/加入）
    expect(screen.queryByText('本地练习')).toBeNull()
  })

  it('点击单机游戏直接进入游戏（无需房间）', async () => {
    render(<MinigamesPanel />)
    await waitFor(() => expect(screen.getByText('2048')).toBeTruthy())

    fireEvent.click(screen.getByText('2048'))

    // 进入 2048 游戏视图（含排行榜入口），且没有房间流程
    await waitFor(() => expect(screen.getByText('分数')).toBeTruthy())
    expect(screen.getByText('排行榜')).toBeTruthy()
    expect(screen.queryByText('创建房间')).toBeNull()
  })
})

describe('国际象棋单机：黑方不再是死局（修复「黑方永不能走子」）', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('玩家走一步后 AI（黑方）会应手，且轮到玩家', async () => {
    vi.useFakeTimers()
    render(<ChessLocalGame onExit={() => {}} />)

    const readBoard = () => screen.getAllByRole('button').slice(0, 64).map((b) => b.textContent || '')
    const before = readBoard()

    // 白兵 e2 → e4：行 6 列 4 → 行 4 列 4
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button')[6 * 8 + 4])
    })
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button')[4 * 8 + 4])
    })

    await act(async () => {
      vi.advanceTimersByTime(700) // 等 AI 走子
    })
    vi.useRealTimers()

    const after = readBoard()
    // 白兵确实前进了
    expect(after[4 * 8 + 4]).toBe('♙')

    // 除白兵两个格子外，还应有黑子位置发生变化（即 AI 确实走了棋）
    const blackSymbols = ['♚', '♛', '♜', '♝', '♞', '♟']
    const blackMovedSquares = after.filter((sym, i) => sym !== before[i] && blackSymbols.includes(before[i]))
    expect(blackMovedSquares.length).toBeGreaterThan(0)

    await waitFor(() => {
      expect(screen.getByText(/轮到你走棋/)).toBeTruthy()
    })
  })
})
