import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import GomokuGame from '@components/games/GomokuGame'
import Game2048 from '@components/games/Game2048'
import { playGameAudio, resumeGameAudio } from '@lib/audioManager'

vi.mock('@lib/audioManager', () => ({
  playGameAudio: vi.fn(async () => true),
  resumeGameAudio: vi.fn(async () => undefined),
  preloadAllGameAudio: vi.fn(async () => undefined),
}))

const playMock = vi.mocked(playGameAudio)
const resumeMock = vi.mocked(resumeGameAudio)

describe('音效接线（task-78 组件侧：事件 → playGameAudio）', () => {
  beforeEach(() => {
    playMock.mockClear()
    resumeMock.mockClear()
  })

  it('五子棋：本地落子触发 ui.click', async () => {
    const { container } = render(<GomokuGame onExit={vi.fn()} />)
    const boardCells = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-gomoku-cell]'))
    expect(boardCells.length).toBeGreaterThan(0)
    fireEvent.click(boardCells[0])
    await waitFor(() => expect(playMock).toHaveBeenCalled())
    expect(playMock.mock.calls[0][0]).toBe('ui.click')
  })

  it('2048：方向键移动触发音效（有效移动 ui.click / 无效移动 ui.error）', async () => {
    render(<Game2048 onExit={vi.fn()} />)
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    await waitFor(() => expect(playMock).toHaveBeenCalled())
    const playedKeys = playMock.mock.calls.map((call) => call[0])
    expect(playedKeys.some((key) => key === 'ui.click' || key === 'ui.error')).toBe(true)
  })
})
