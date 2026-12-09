// 联机棋类「悔棋 / 求和 / 认输」组件接线测试（1.9.4 task-122）。
// 覆盖验收清单：请求/等待/接受/拒绝/落子自动收起、两盘棋的本地模式隐藏、认输二次确认、
// 求和 60s 倒计时对齐 TTL、错误码 → 文案（无专属码时透传服务端 message）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'

vi.mock('@shared/api-core', () => ({
  minigameAction: vi.fn(),
  leaveMinigameRoom: vi.fn(),
  getMinigameState: vi.fn(),
  getMinigames: vi.fn(),
  getMinigameRooms: vi.fn(),
  joinMinigameRoom: vi.fn(),
  minigameChat: vi.fn(),
  inviteToMinigame: vi.fn(),
  submitScore: vi.fn(),
  getMyScore: vi.fn(),
}))

import { minigameAction, leaveMinigameRoom, getMyScore, submitScore } from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'
import { useUIStore } from '@stores/ui/uiStore'
import { ConfirmHost } from '@components/ui/ConfirmDialog'
import { DRAW_OFFER_TTL_MS, MINIGAME_CONTROL_EVENT } from '@lib/minigameControls'
import GomokuGame from '@components/games/GomokuGame'
import XiangqiGame from '@components/games/XiangqiGame'

const SELF = 'u-self'
const RIVAL = 'u-rival'
const SESSION_ID = 'sess-gomoku-1'

type Cell = 'black' | 'white' | null

const emptyBoard = (): Cell[][] => Array.from({ length: 15 }, () => Array<Cell>(15).fill(null))

const emptyXiangqiBoard = (): ({ color: 'red' | 'black' } | null)[][] =>
  Array.from({ length: 10 }, () => Array<{ color: 'red' | 'black' } | null>(9).fill(null))

const session = (over: Record<string, unknown> = {}) =>
  ({
    sessionId: SESSION_ID,
    gameType: 'gomoku',
    gameName: '五子棋',
    hostId: SELF,
    status: 'playing',
    players: [
      { userId: SELF, username: '自己' },
      { userId: RIVAL, username: '对手' },
    ],
    spectators: [],
    ...over,
  }) as any

/** 跑到「我在玩」的联机局面：players[0] 是我（黑棋）。 */
function seedGomokuGame(over: {
  currentPlayer?: string
  lastMove?: { r: number; c: number } | null
  lastMoveColor?: Cell
  winner?: string | null
  endReason?: string | null
} = {}) {
  const board = emptyBoard()
  const lastMove = over.lastMove === undefined ? { r: 7, c: 7 } : over.lastMove
  const lastMoveColor = over.lastMoveColor === undefined ? 'white' : over.lastMoveColor
  if (lastMove && lastMoveColor) board[lastMove.r][lastMove.c] = lastMoveColor
  useMinigameStore.getState().setCurrentSession(session())
  useMinigameStore.getState().setPlayers([
    { userId: SELF, username: '自己' },
    { userId: RIVAL, username: '对手' },
  ])
  useMinigameStore.getState().setMyRole('player')
  useMinigameStore.getState().setGameState({
    board,
    currentPlayer: over.currentPlayer ?? RIVAL,
    players: [SELF, RIVAL],
    winner: over.winner ?? null,
    started: true,
    lastMove,
    endReason: over.endReason ?? null,
  })
}

/** 模拟 App.tsx 对 minigame_event 的转发。 */
function broadcast(eventType: string, playerId: string, data?: unknown) {
  act(() => {
    window.dispatchEvent(
      new CustomEvent(MINIGAME_CONTROL_EVENT, {
        detail: { gameId: SESSION_ID, eventType, playerId, data },
      }),
    )
  })
}

const renderGomoku = () =>
  render(
    <>
      <GomokuGame onExit={() => {}} />
      <ConfirmHost />
    </>,
  )

beforeEach(() => {
  vi.clearAllMocks()
  ;(minigameAction as any).mockResolvedValue({ code: 0, data: { message: 'ok' } })
  ;(leaveMinigameRoom as any).mockResolvedValue(undefined)
  ;(getMyScore as any).mockResolvedValue({ data: { bestScore: 0 } })
  ;(submitScore as any).mockResolvedValue({ code: 0 })
  useAuthStore.setState({ user: { id: SELF, username: '自己', role: 'member' } } as any)
  useUIStore.setState({ wsConnected: false, toasts: [], confirmQueue: [] } as any)
  useMinigameStore.getState().reset()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('GomokuGame / 联机控制按钮', () => {
  it('本地模式不渲染悔棋/求和/认输（验收：本地模式隐藏）', () => {
    renderGomoku()
    expect(screen.queryByTestId('gomoku-undo')).toBeNull()
    expect(screen.queryByTestId('gomoku-draw')).toBeNull()
    expect(screen.queryByTestId('gomoku-resign')).toBeNull()
    // 本地对局仍可重新开始/退出
    expect(screen.getByText('重新开始')).toBeInTheDocument()
  })

  it('联机模式渲染三个按钮；我是上一手落子方时悔棋可点并发 undo_request', async () => {
    // 我执黑，最后一手是黑棋且现在轮到对手 → 我才是「上一手落子方」
    seedGomokuGame({ lastMoveColor: 'black', currentPlayer: RIVAL })
    renderGomoku()

    const undo = screen.getByTestId('gomoku-undo')
    expect(undo).toBeEnabled()
    expect(screen.getByTestId('gomoku-draw')).toBeEnabled()
    expect(screen.getByTestId('gomoku-resign')).toBeEnabled()

    fireEvent.click(undo)
    await waitFor(() =>
      expect(minigameAction).toHaveBeenCalledWith(SESSION_ID, 'undo_request'),
    )
    // 请求后进入等待态：按钮置灰（不可重复发），牌桌内出现等待条
    await waitFor(() => expect(screen.getByTestId('gomoku-undo')).toBeDisabled())
    const bar = await screen.findByTestId('gomoku-control-bar')
    expect(bar).toHaveAttribute('data-mode', 'waiting')
    expect(bar.textContent).toContain('悔棋请求已发送')
  })

  it('不是上一手落子方时悔棋置灰，并给出原因', () => {
    // 我执黑，最后一手是对手的白棋 → 我不能撤回对手的落子
    seedGomokuGame({ lastMoveColor: 'white', currentPlayer: SELF })
    renderGomoku()
    const undo = screen.getByTestId('gomoku-undo')
    expect(undo).toBeDisabled()
    expect(undo.getAttribute('title')).toContain('上一手落子方')
  })

  it('对手求和 → 确认条出现（不遮挡棋盘，位于棋盘容器之前）；同意后发 draw_accept 并收起', async () => {
    seedGomokuGame({ lastMoveColor: 'white', currentPlayer: SELF })
    const { container } = renderGomoku()
    broadcast('draw_offer', RIVAL)

    const bar = await screen.findByTestId('gomoku-control-bar')
    expect(bar).toHaveAttribute('data-mode', 'incoming')
    expect(bar.textContent).toContain('对手请求和棋')
    // 确认条必须在棋桌容器之前（棋盘上方），不能覆盖棋盘
    const body = container.querySelector('.gomoku-body')!
    expect(bar.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(screen.getByTestId('gomoku-control-accept'))
    await waitFor(() => expect(minigameAction).toHaveBeenCalledWith(SESSION_ID, 'draw_accept'))
    await waitFor(() => expect(screen.queryByTestId('gomoku-control-bar')).toBeNull())
  })

  it('拒绝求和 → draw_reject，并保留对局继续', async () => {
    seedGomokuGame({ lastMoveColor: 'white', currentPlayer: SELF })
    renderGomoku()
    broadcast('draw_offer', RIVAL)
    fireEvent.click(await screen.findByTestId('gomoku-control-reject'))
    await waitFor(() => expect(minigameAction).toHaveBeenCalledWith(SESSION_ID, 'draw_reject'))
  })

  it('落子成功（move_made 广播）自动收起挂起的确认条', async () => {
    seedGomokuGame({ lastMoveColor: 'white', currentPlayer: SELF })
    renderGomoku()
    broadcast('draw_offer', RIVAL)
    expect(await screen.findByTestId('gomoku-control-bar')).toBeInTheDocument()

    broadcast('move_made', SELF, {})
    await waitFor(() => expect(screen.queryByTestId('gomoku-control-bar')).toBeNull())
  })

  it('求和 60 秒无响应 → 收起确认条并按拒绝提示（对齐服务端 TTL）', async () => {
    vi.useFakeTimers()
    seedGomokuGame({ lastMoveColor: 'white', currentPlayer: SELF })
    renderGomoku()
    broadcast('draw_offer', RIVAL)
    expect(screen.getByTestId('gomoku-control-bar')).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(DRAW_OFFER_TTL_MS - 1000)
    })
    expect(screen.getByTestId('gomoku-control-bar')).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(screen.queryByTestId('gomoku-control-bar')).toBeNull()
    expect(useUIStore.getState().toasts.some((t) => t.title.includes('求和请求已超时'))).toBe(true)
  })

  it('认输需二次确认：取消不发请求，确认后才 resign', async () => {
    seedGomokuGame({ lastMoveColor: 'white', currentPlayer: SELF })
    renderGomoku()

    fireEvent.click(screen.getByTestId('gomoku-resign'))
    await waitFor(() => expect(useUIStore.getState().confirmQueue).toHaveLength(1))
    expect(screen.getAllByText('确认认输？').length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: '继续对局' }))
    await waitFor(() => expect(useUIStore.getState().confirmQueue).toHaveLength(0))
    expect(minigameAction).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('gomoku-resign'))
    fireEvent.click(await screen.findByTestId('confirm-dialog-accept'))
    await waitFor(() => expect(minigameAction).toHaveBeenCalledWith(SESSION_ID, 'resign'))
  })

  it('本局已结束时三个按钮全部置灰', () => {
    seedGomokuGame({ lastMoveColor: 'black', currentPlayer: SELF, winner: 'black' })
    renderGomoku()
    expect(screen.getByTestId('gomoku-undo')).toBeDisabled()
    expect(screen.getByTestId('gomoku-draw')).toBeDisabled()
    expect(screen.getByTestId('gomoku-resign')).toBeDisabled()
  })

  it('无专属错误码时直接展示服务端 message', async () => {
    seedGomokuGame({ lastMoveColor: 'white', currentPlayer: SELF })
    const err = Object.assign(new Error('已有待处理的请求，请等待对手响应'), {
      code: 'MINIGAME_INVALID_ACTION',
    })
    ;(minigameAction as any).mockRejectedValueOnce(err)
    renderGomoku()

    fireEvent.click(screen.getByTestId('gomoku-draw'))
    await waitFor(() =>
      expect(
        useUIStore.getState().toasts.some((t) => t.content === '已有待处理的请求，请等待对手响应'),
      ).toBe(true),
    )
    // 失败后不得留下幽灵确认条
    expect(screen.queryByTestId('gomoku-control-bar')).toBeNull()
  })
})

describe('XiangqiGame / 联机控制按钮', () => {
  const seedXiangqi = () => {
    const board = emptyXiangqiBoard()
    board[9][4] = { color: 'red' }
    useMinigameStore.getState().setCurrentSession(session({ gameType: 'xiangqi', gameName: '中国象棋' }))
    useMinigameStore.getState().setPlayers([
      { userId: SELF, username: '自己' },
      { userId: RIVAL, username: '对手' },
    ])
    useMinigameStore.getState().setMyRole('player')
    useMinigameStore.getState().setGameState({
      board,
      currentPlayer: SELF,
      players: [SELF, RIVAL],
      winner: null,
      lastMove: { from: { x: 4, y: 6 }, to: { x: 4, y: 9 } },
    })
  }

  it('联机状态渲染悔棋/求和/认输三按钮', async () => {
    seedXiangqi()
    render(<XiangqiGame onExit={() => {}} />)
    // 联机分支不拉本地排行榜，稍等一帧让挂载副作用落定（避免 act 警告）
    await act(async () => {})
    expect(screen.getByTestId('xiangqi-undo')).toBeInTheDocument()
    expect(screen.getByTestId('xiangqi-draw')).toBeInTheDocument()
    expect(screen.getByTestId('xiangqi-resign')).toBeInTheDocument()
  })

  it('本地模式不渲染这三个按钮', async () => {
    render(<XiangqiGame onExit={() => {}} />)
    // 本地模式会异步拉排行榜成绩（getMyScore），等它落定再断言，避免 act 警告
    await act(async () => {})
    expect(screen.queryByTestId('xiangqi-undo')).toBeNull()
    expect(screen.queryByTestId('xiangqi-draw')).toBeNull()
    expect(screen.queryByTestId('xiangqi-resign')).toBeNull()
  })
})
