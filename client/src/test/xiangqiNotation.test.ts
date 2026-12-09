// task-81 批次 C：象棋中文纵线记谱、棋谱排版与悔棋/认输 UI 锁定。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  formatXiangqiNotation,
  xiangqiFileNumber,
  xiangqiMoveNotation,
  xiangqiPieceName,
  xiangqiUndoSteps,
} from '../renderer/components/games/xiangqi/xiangqiNotation'

const ROOT = process.cwd()
const COMPONENT = join(ROOT, 'src/renderer/components/games/XiangqiGame.tsx')
const CSS = join(ROOT, 'src/renderer/styles.css')

describe('纵线编号与棋子名', () => {
  it('红方从右往左一~九，黑方从左往右 1~9', () => {
    expect(xiangqiFileNumber('red', 8)).toBe('一')
    expect(xiangqiFileNumber('red', 0)).toBe('九')
    expect(xiangqiFileNumber('red', 4)).toBe('五')
    expect(xiangqiFileNumber('black', 0)).toBe('1')
    expect(xiangqiFileNumber('black', 8)).toBe('9')
  })

  it('红黑棋子名不同（帅/将、仕/士、相/象、兵/卒）', () => {
    expect(xiangqiPieceName('red', 'king')).toBe('帅')
    expect(xiangqiPieceName('black', 'king')).toBe('将')
    expect(xiangqiPieceName('red', 'advisor')).toBe('仕')
    expect(xiangqiPieceName('black', 'bishop')).toBe('象')
    expect(xiangqiPieceName('red', 'pawn')).toBe('兵')
    expect(xiangqiPieceName('black', 'pawn')).toBe('卒')
  })
})

describe('中文纵线记谱', () => {
  it('红炮平中：炮二平五', () => {
    expect(xiangqiMoveNotation({
      color: 'red', piece: 'cannon', from: { x: 7, y: 7 }, to: { x: 4, y: 7 },
    })).toBe('炮二平五')
  })

  it('红马进角：马八进七', () => {
    expect(xiangqiMoveNotation({
      color: 'red', piece: 'knight', from: { x: 1, y: 9 }, to: { x: 2, y: 7 },
    })).toBe('马八进七')
  })

  it('红仕斜上：仕六进五', () => {
    expect(xiangqiMoveNotation({
      color: 'red', piece: 'advisor', from: { x: 3, y: 9 }, to: { x: 4, y: 8 },
    })).toBe('仕六进五')
  })

  it('红帅与红车纵向进退步数', () => {
    expect(xiangqiMoveNotation({
      color: 'red', piece: 'king', from: { x: 4, y: 9 }, to: { x: 4, y: 8 },
    })).toBe('帅五进一')
    expect(xiangqiMoveNotation({
      color: 'red', piece: 'rook', from: { x: 0, y: 9 }, to: { x: 0, y: 3 },
    })).toBe('车九进六')
    expect(xiangqiMoveNotation({
      color: 'red', piece: 'rook', from: { x: 0, y: 3 }, to: { x: 0, y: 9 },
    })).toBe('车九退六')
  })

  it('黑马黑炮用阿拉伯数字：马2进3 / 炮8平5', () => {
    expect(xiangqiMoveNotation({
      color: 'black', piece: 'knight', from: { x: 1, y: 0 }, to: { x: 2, y: 2 },
    })).toBe('马2进3')
    expect(xiangqiMoveNotation({
      color: 'black', piece: 'cannon', from: { x: 7, y: 2 }, to: { x: 4, y: 2 },
    })).toBe('炮8平5')
  })

  it('黑车进退与黑将平移', () => {
    expect(xiangqiMoveNotation({
      color: 'black', piece: 'rook', from: { x: 0, y: 0 }, to: { x: 0, y: 3 },
    })).toBe('车1进3')
    expect(xiangqiMoveNotation({
      color: 'black', piece: 'rook', from: { x: 0, y: 3 }, to: { x: 0, y: 0 },
    })).toBe('车1退3')
    expect(xiangqiMoveNotation({
      color: 'black', piece: 'king', from: { x: 4, y: 0 }, to: { x: 3, y: 0 },
    })).toBe('将5平4')
  })

  it('红兵进一', () => {
    expect(xiangqiMoveNotation({
      color: 'red', piece: 'pawn', from: { x: 0, y: 6 }, to: { x: 0, y: 5 },
    })).toBe('兵九进一')
  })
})

describe('棋谱排版与悔棋步数', () => {
  it('按回合两列排版，黑方缺步时只留红方', () => {
    expect(formatXiangqiNotation(['炮二平五', '马8进7', '马二进三'])).toEqual([
      '1. 炮二平五　马8进7',
      '2. 马二进三',
    ])
    expect(formatXiangqiNotation([])).toEqual([])
  })

  it('悔棋成对回退：0 步不回退，1 步退 1，≥2 步退 2', () => {
    expect(xiangqiUndoSteps(0)).toBe(0)
    expect(xiangqiUndoSteps(1)).toBe(1)
    expect(xiangqiUndoSteps(2)).toBe(2)
    expect(xiangqiUndoSteps(9)).toBe(2)
  })
})

describe('组件与样式落地', () => {
  const src = readFileSync(COMPONENT, 'utf8')
  const css = readFileSync(CSS, 'utf8')

  it('组件提供棋谱栏、悔棋/认输/求和/复制棋谱锚点', () => {
    expect(src).toContain('data-testid="xiangqi-notation"')
    expect(src).toContain('data-testid="xiangqi-undo"')
    expect(src).toContain('data-testid="xiangqi-resign"')
    expect(src).toContain('data-testid="xiangqi-draw"')
    expect(src).toContain('data-testid="xiangqi-copy-notation"')
    expect(src).toContain('formatXiangqiNotation(notationMoves)')
    expect(src).toContain("playXqSfx('xq.undo')")
    expect(src).toContain("playXqSfx('xq.resign')")
  })

  // 1.9.4 task-122：联机悔棋/求和/认输已由服务端支持，原先「暂禁用 + title 说明」的占位
  // 换成真实接线：按钮可用性来自 lib/minigameControls 的 availability，牌桌内出现确认条。
  it('联机控制动作已接线：三按钮可用性来自 availability，并有牌桌内确认条', () => {
    expect(src).toContain('controls.availability.undo')
    expect(src).toContain('controls.availability.draw')
    expect(src).toContain('controls.availability.resign')
    expect(src).toContain('data-testid="xiangqi-control-bar"')
    expect(src).toContain('data-testid="xiangqi-control-accept"')
  })

  it('样式表提供双栏布局与棋谱列表样式', () => {
    expect(css).toContain('.xiangqi-body {')
    expect(css).toContain('.xiangqi-notation {')
    expect(css).toContain('.xiangqi-notation-list')
  })
})
