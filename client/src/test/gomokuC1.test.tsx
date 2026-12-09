/**
 * 五子棋 C1（1.9.6 task-144）单测：
 * 单机悔棋按钮（可见/禁用/回退）、落子涟漪、五连连线一笔画、终局面板、禁手口径。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import GomokuGame from '@components/games/GomokuGame'

const hoisted = vi.hoisted(() => {
  const state: any = {
    currentSession: null,
    players: [] as any[],
    myRole: 'player',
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

function cellAt(r: number, c: number): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-gomoku-cell="${r}-${c}"]`)
  if (!el) throw new Error(`missing cell ${r}-${c}`)
  return el
}

function play(moves: Array<[number, number]>): void {
  for (const [r, c] of moves) fireEvent.click(cellAt(r, c))
}

/** 黑先白后交替：黑 7 行五连，白 0 行四子。 */
const BLACK_WIN_MOVES: Array<[number, number]> = [
  [7, 0], [0, 0],
  [7, 1], [0, 1],
  [7, 2], [0, 2],
  [7, 3], [0, 3],
  [7, 4],
]

beforeEach(() => {
  hoisted.state.gameState = null
  hoisted.state.currentSession = null
  hoisted.state.updateGameState = vi.fn()
  hoisted.state.setCurrentSession = vi.fn()
  hoisted.state.setPlayers = vi.fn()
})

describe('五子棋 C1：单机悔棋', () => {
  it('单机模式显示悔棋按钮；开局禁用，落子后可用，点击回退一手', () => {
    render(<GomokuGame onExit={() => {}} />)
    const undo = screen.getByTestId('gomoku-undo-local') as HTMLButtonElement
    expect(undo).toBeTruthy()
    expect(undo.disabled).toBe(true)

    play([[7, 7], [7, 8]])
    expect(document.querySelector('[data-testid="gomoku-move-count"]')?.textContent).toBe('2')
    expect(undo.disabled).toBe(false)

    fireEvent.click(undo)
    expect(document.querySelector('[data-testid="gomoku-move-count"]')?.textContent).toBe('1')
    expect(cellAt(7, 8)).toBeTruthy()
  })

  it('每次落子都出现落子涟漪（320ms 扩散后随最后落子标记消失）', () => {
    render(<GomokuGame onExit={() => {}} />)
    play([[7, 7]])
    expect(document.querySelector('[data-testid="gomoku-land-ripple"]')).toBeTruthy()
  })
})

describe('五子棋 C1：五连连线 + 终局面板', () => {
  it('五连后画出一笔画连线、5 颗高亮子与终局面板，且禁手口径在侧栏可见', () => {
    render(<GomokuGame onExit={() => {}} />)
    play(BLACK_WIN_MOVES)

    const line = document.querySelector('[data-testid="gomoku-win-line"]')
    expect(line).toBeTruthy()
    expect(line?.getAttribute('pathLength')).toBe('100')
    expect(line?.getAttribute('data-win-length')).toBe('5')
    // 5 颗子逐个 60ms 高亮
    expect(document.querySelectorAll('[data-testid="gomoku-win-stone"]')).toHaveLength(5)

    const result = screen.getByTestId('gomoku-result')
    expect(result.getAttribute('data-result')).toBe('win')
    expect(screen.getByTestId('gomoku-result-title').textContent).toBe('黑棋获胜')
    expect(screen.getByTestId('gomoku-result-detail').textContent).toContain('五连')

    // 终局后悔棋按钮置灰（不允许回退已结束的棋局）
    const undo = screen.getByTestId('gomoku-undo-local') as HTMLButtonElement
    expect(undo.disabled).toBe(true)
    // 禁手不做：侧栏与状态栏口径一致
    expect(screen.getByTestId('gomoku-side').textContent).toContain('无禁手')
  })
})

describe('五子棋 C1：大厅单机入口（让本地对局/单机悔棋可达）', () => {
  it('MinigamesPanel 注册 gobang-local 单人卡片并渲染 GomokuGame', () => {
    const src = readFileSync(join(process.cwd(), 'src/renderer/components/MinigamesPanel.tsx'), 'utf8')
    expect(src).toContain("id: 'gobang-local'")
    expect(src).toContain("category: 'single'")
    expect(src).toContain('localPreview: true')
    expect(src).toContain("case 'gobang-local': return <GomokuGame")
    // 单机卡片不得计入「单机游戏 (N)」计数
    expect(src).toContain('localPreview).length')
  })
})
