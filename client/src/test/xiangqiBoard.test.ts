// task-81 批次 B：中国象棋视觉常量与组件落地的锁定用例。
// 参考图 R1/R2/R3 缺失，按文档 80 档口径实现：木纹三段色、46px 棋子 + 2px 侧壁、24px 字面、14 角标位。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  XIANGQI_PIECE_DIAMETER,
  XIANGQI_PIECE_FACE_RADIUS,
  XIANGQI_PIECE_FONT_SIZE,
  XIANGQI_PIECE_LIFT,
  XIANGQI_PIECE_RADIUS,
  XIANGQI_PIECE_SIDE_WALL,
  XIANGQI_STAR_POINTS,
  XIANGQI_WOOD_STOPS,
  xiangqiPieceEdge,
  xiangqiPieceFill,
  xiangqiPieceGlyphFill,
  xiangqiRiverLabels,
} from '../renderer/components/games/xiangqi/xiangqiBoard'

const ROOT = process.cwd()
const COMPONENT = join(ROOT, 'src/renderer/components/games/XiangqiGame.tsx')
const CSS = join(ROOT, 'src/renderer/styles.css')

describe('象棋棋盘/棋子常量', () => {
  it('棋子 46px、侧壁 2px、字面 24px、选中上抬 4px', () => {
    expect(XIANGQI_PIECE_DIAMETER).toBe(46)
    expect(XIANGQI_PIECE_RADIUS).toBe(23)
    expect(XIANGQI_PIECE_SIDE_WALL).toBe(2)
    expect(XIANGQI_PIECE_FACE_RADIUS).toBe(21)
    expect(XIANGQI_PIECE_FONT_SIZE).toBe(24)
    expect(XIANGQI_PIECE_LIFT).toBe(4)
  })

  it('木纹三段色覆盖 #c8a06a~#e0c090', () => {
    expect(XIANGQI_WOOD_STOPS).toHaveLength(3)
    expect(XIANGQI_WOOD_STOPS).toContain('#c8a06a')
    expect(XIANGQI_WOOD_STOPS).toContain('#e0c090')
  })

  it('14 个角标位（4 炮 + 10 兵）不重复且都在棋盘内', () => {
    expect(XIANGQI_STAR_POINTS).toHaveLength(14)
    const keys = new Set(XIANGQI_STAR_POINTS.map((p) => `${p.x},${p.y}`))
    expect(keys.size).toBe(14)
    for (const p of XIANGQI_STAR_POINTS) {
      expect(p.x).toBeGreaterThanOrEqual(0)
      expect(p.x).toBeLessThanOrEqual(8)
      expect([2, 3, 6, 7]).toContain(p.y)
    }
    expect(XIANGQI_STAR_POINTS).toContainEqual({ x: 1, y: 2 })
    expect(XIANGQI_STAR_POINTS).toContainEqual({ x: 7, y: 7 })
  })

  it('棋子材质走作用域变量/defs，不散落 hex', () => {
    expect(xiangqiPieceFill('red')).toBe('url(#xqPieceRed)')
    expect(xiangqiPieceFill('black')).toBe('url(#xqPieceBlack)')
    expect(xiangqiPieceEdge('red')).toBe('var(--xq-piece-red-edge)')
    expect(xiangqiPieceGlyphFill('black')).toBe('var(--xq-glyph-black)')
  })

  it('楚河/汉界两个刻字位', () => {
    const labels = xiangqiRiverLabels()
    expect(labels.map((l) => l.text)).toEqual(['楚 河', '汉 界'])
    expect(labels.map((l) => l.x)).toEqual([1.6, 6.4])
  })
})

describe('象棋视觉落地（组件 + 样式）', () => {
  const src = readFileSync(COMPONENT, 'utf8')
  const css = readFileSync(CSS, 'utf8')

  it('组件使用木纹渐变/颗粒/浮雕刻字与棋子侧壁', () => {
    expect(src).toContain('var(--xq-wood-1)')
    expect(src).toContain('var(--xq-wood-3)')
    expect(src).toContain('url(#xqGrain)')
    expect(src).toContain('paintOrder="stroke"')
    expect(src).toContain('XIANGQI_PIECE_FACE_RADIUS')
    expect(src).toContain('XIANGQI_PIECE_FONT_SIZE')
    expect(src).toContain('data-piece-diameter={XIANGQI_PIECE_DIAMETER}')
    expect(src).toContain('xiangqi-layout')
    expect(src).toContain('xiangqi-board')
    // 旧版浅木色已退役
    expect(src).not.toContain('#f2ddb0')
  })

  it('样式表提供作用域变量、150ms 走子与 reduced-motion 关闭', () => {
    expect(css).toContain('--xq-wood-3: #c8a06a')
    expect(css).toContain('--xq-wood-1: #e0c090')
    expect(css).toContain('.xiangqi-piece')
    expect(css).toContain('transform 150ms ease, opacity 220ms ease')
    const reduceBlocks = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\}/g)].map((m) => m[0])
    const xqReduce = reduceBlocks.find((block) => block.includes('.xiangqi-piece'))
    expect(xqReduce).toBeTruthy()
    expect(xqReduce).toContain('transition: none !important')
  })
})
