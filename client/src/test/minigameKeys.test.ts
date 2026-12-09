import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  XIANGQI_CURSOR_START,
  moveXiangqiCursor,
  xiangqiKeyAction,
} from '../renderer/components/games/xiangqi/xiangqiKeys'
import {
  GOMOKU_CURSOR_START,
  gomokuKeyAction,
  moveGomokuCursor,
} from '../renderer/components/games/gomoku/gomokuKeys'

const root = process.cwd()
const xiangqiSource = readFileSync(resolve(root, 'src/renderer/components/games/XiangqiGame.tsx'), 'utf8')
const gomokuSource = readFileSync(resolve(root, 'src/renderer/components/games/GomokuGame.tsx'), 'utf8')
const css = readFileSync(resolve(root, 'src/renderer/styles.css'), 'utf8')

describe('xiangqiKeys（批次 C 键盘操作）', () => {
  it('按键映射为方向/确认/取消，其余为空', () => {
    expect(xiangqiKeyAction('ArrowUp')).toBe('up')
    expect(xiangqiKeyAction('ArrowDown')).toBe('down')
    expect(xiangqiKeyAction('ArrowLeft')).toBe('left')
    expect(xiangqiKeyAction('ArrowRight')).toBe('right')
    expect(xiangqiKeyAction('Enter')).toBe('confirm')
    expect(xiangqiKeyAction('Escape')).toBe('cancel')
    expect(xiangqiKeyAction('a')).toBeNull()
    expect(xiangqiKeyAction('Tab')).toBeNull()
  })

  it('空光标从红帅位出发并按 9×10 边界夹住', () => {
    const next = moveXiangqiCursor(null, 'left')
    expect(XIANGQI_CURSOR_START).toEqual({ x: 4, y: 9 })
    expect(next).toEqual({ x: 3, y: 9 })
    expect(moveXiangqiCursor({ x: 0, y: 9 }, 'left')).toEqual({ x: 0, y: 9 })
    expect(moveXiangqiCursor({ x: 8, y: 0 }, 'right')).toEqual({ x: 8, y: 0 })
    expect(moveXiangqiCursor({ x: 8, y: 0 }, 'up')).toEqual({ x: 8, y: 0 })
    expect(moveXiangqiCursor({ x: 0, y: 9 }, 'down')).toEqual({ x: 0, y: 9 })
  })

  it('方向移动一次一格且不修改传入对象', () => {
    const cursor = { x: 4, y: 5 }
    const next = moveXiangqiCursor(cursor, 'down')
    expect(next).toEqual({ x: 4, y: 6 })
    expect(cursor).toEqual({ x: 4, y: 5 })
  })

  it('组件接入键盘 effect 与光标锚点', () => {
    expect(xiangqiSource).toContain("addEventListener('keydown', onKeyDown)")
    expect(xiangqiSource).toContain('data-testid="xiangqi-key-cursor"')
    expect(xiangqiSource).toContain("if (action === 'confirm')")
    expect(xiangqiSource).toContain('handleBoardClick(keyCursor.x, keyCursor.y)')
    expect(xiangqiSource).toContain("target?.isContentEditable")
    expect(xiangqiSource).toContain('.xq-key-cursor')
  })
})

describe('gomokuKeys（批次 C 键盘操作）', () => {
  it('按键映射为方向/确认/取消，其余为空', () => {
    expect(gomokuKeyAction('ArrowUp')).toBe('up')
    expect(gomokuKeyAction('Enter')).toBe('confirm')
    expect(gomokuKeyAction('Escape')).toBe('cancel')
    expect(gomokuKeyAction('x')).toBeNull()
  })

  it('空光标从天元出发并按 15×15 边界夹住', () => {
    expect(GOMOKU_CURSOR_START).toEqual({ r: 7, c: 7 })
    expect(moveGomokuCursor(null, 'right')).toEqual({ r: 7, c: 8 })
    expect(moveGomokuCursor({ r: 0, c: 0 }, 'up')).toEqual({ r: 0, c: 0 })
    expect(moveGomokuCursor({ r: 14, c: 14 }, 'right')).toEqual({ r: 14, c: 14 })
    expect(moveGomokuCursor({ r: 14, c: 14 }, 'down')).toEqual({ r: 14, c: 14 })
  })

  it('组件接入键盘 effect、光标锚点与虚影联动', () => {
    expect(gomokuSource).toContain("addEventListener('keydown', onKeyDown)")
    expect(gomokuSource).toContain('data-testid="gomoku-key-cursor"')
    expect(gomokuSource).toContain('void handleClick(keyCursor.r, keyCursor.c)')
    expect(gomokuSource).toContain('setHoverPoint(next)')
    expect(css).toContain('.gomoku-key-cursor')
  })
})
