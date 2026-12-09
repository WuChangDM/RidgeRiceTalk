// 1.9.5 task-128（用户反馈）：2048 方向键上下反向的回归测试。
// 直接测纯函数 moveBoard，构造已知棋盘断言四个方向的落点。
import { describe, it, expect } from 'vitest'
import { moveBoard } from '../renderer/components/games/Game2048'

const empty = () => [
  [0, 0, 0, 0],
  [0, 0, 0, 0],
  [0, 0, 0, 0],
  [0, 0, 0, 0],
]

describe('2048 方向键（task-128）', () => {
  it('上移：牌向上靠，最大牌出现在第一行', () => {
    const board = empty()
    board[3][0] = 2
    const { board: after, moved } = moveBoard(board, 'up')
    expect(moved).toBe(true)
    expect(after[0][0]).toBe(2)
    expect(after[3][0]).toBe(0)
  })

  it('下移：牌向下靠（不与上移混淆）', () => {
    const board = empty()
    board[0][0] = 2
    const { board: after } = moveBoard(board, 'down')
    expect(after[3][0]).toBe(2)
    expect(after[0][0]).toBe(0)
  })

  it('上移合并：同列 2+2 合并到最上格，得 4 且计分 4', () => {
    const board = empty()
    board[2][0] = 2
    board[3][0] = 2
    const { board: after, score } = moveBoard(board, 'up')
    expect(after[0][0]).toBe(4)
    expect(after[1][0]).toBe(0)
    expect(score).toBe(4)
  })

  it('下移合并：同列 2+2 合并到最下格', () => {
    const board = empty()
    board[0][1] = 2
    board[1][1] = 2
    const { board: after } = moveBoard(board, 'down')
    expect(after[3][1]).toBe(4)
    expect(after[0][1]).toBe(0)
  })

  it('左/右保持原语义（左右未反向）', () => {
    const board = empty()
    board[0][3] = 2
    expect(moveBoard(board, 'left').board[0][0]).toBe(2)
    const board2 = empty()
    board2[0][0] = 2
    expect(moveBoard(board2, 'right').board[0][3]).toBe(2)
  })

  it('无位移时 moved=false（不产生新牌）', () => {
    const board = empty()
    board[0][0] = 2
    expect(moveBoard(board, 'up').moved).toBe(false)
  })
})
