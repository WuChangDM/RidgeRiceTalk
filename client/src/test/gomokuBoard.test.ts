// task-81 批次 B/C：五子棋交叉点棋盘几何、五连判定与视觉落地锁定。
// 参考图缺失：15 路/星位/0.85 格径、最后落子 3s、五连 5×60ms 取自 task81 落地清单，未编造额外参考细节。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  GOMOKU_BOARD_PX,
  GOMOKU_CELL,
  GOMOKU_MARGIN,
  GOMOKU_SIZE,
  GOMOKU_STAR_POINTS,
  GOMOKU_STONE_RADIUS,
  GOMOKU_WIN_LINE_OVERSHOOT,
  buildGomokuWinLinePath,
  countGomokuStones,
  findGomokuWinLine,
  gomokuCellKey,
  gomokuPoint,
} from '../renderer/components/games/gomoku/gomokuBoard'

type Cell = 'black' | 'white' | null
type Board = Cell[][]

function empty(): Board {
  return Array.from({ length: GOMOKU_SIZE }, () => Array<Cell>(GOMOKU_SIZE).fill(null))
}

function put(board: Board, points: Array<[number, number]>, color: Cell): void {
  for (const [r, c] of points) board[r][c] = color
}

const ROOT = process.cwd()
const COMPONENT = join(ROOT, 'src/renderer/components/games/GomokuGame.tsx')
const CSS = join(ROOT, 'src/renderer/styles.css')

describe('五子棋几何常量', () => {
  it('15 路交叉点 + 边距 24 + 格距 32 → 496px 棋盘', () => {
    expect(GOMOKU_SIZE).toBe(15)
    expect(GOMOKU_MARGIN).toBe(24)
    expect(GOMOKU_CELL).toBe(32)
    expect(GOMOKU_BOARD_PX).toBe(496)
    expect(GOMOKU_MARGIN * 2 + GOMOKU_CELL * (GOMOKU_SIZE - 1)).toBe(GOMOKU_BOARD_PX)
  })

  it('棋子直径约为格距 0.85（26–28px）', () => {
    const diameter = GOMOKU_STONE_RADIUS * 2
    expect(diameter).toBeGreaterThanOrEqual(26)
    expect(diameter).toBeLessThanOrEqual(28)
    expect(diameter / GOMOKU_CELL).toBeCloseTo(0.85, 1)
  })

  it('交叉点坐标落在边距与棋盘右/下边界，五点星位含天元', () => {
    expect(gomokuPoint(0, 0)).toEqual({ cx: 24, cy: 24 })
    expect(gomokuPoint(14, 14)).toEqual({ cx: 472, cy: 472 })
    expect(gomokuPoint(7, 7)).toEqual({ cx: 248, cy: 248 })
    expect(GOMOKU_STAR_POINTS).toHaveLength(5)
    expect(GOMOKU_STAR_POINTS).toContainEqual({ r: 7, c: 7 })
    expect(GOMOKU_STAR_POINTS).toContainEqual({ r: 3, c: 3 })
    expect(new Set(GOMOKU_STAR_POINTS.map((p) => gomokuCellKey(p.r, p.c))).size).toBe(5)
  })
})

describe('五连判定', () => {
  it('横/竖/斜/反斜五连都返回整条线', () => {
    const cases: Array<Array<[number, number]>> = [
      [[7, 3], [7, 4], [7, 5], [7, 6], [7, 7]],
      [[3, 7], [4, 7], [5, 7], [6, 7], [7, 7]],
      [[3, 3], [4, 4], [5, 5], [6, 6], [7, 7]],
      [[3, 7], [4, 6], [5, 5], [6, 4], [7, 3]],
    ]
    for (const points of cases) {
      const board = empty()
      put(board, points, 'black')
      const line = findGomokuWinLine(board, points[2][0], points[2][1], 'black')
      expect(line).not.toBeNull()
      expect(line).toHaveLength(5)
    }
  })

  it('四连不算胜；中间断点不算胜；颜色不符不算胜', () => {
    const four = empty()
    put(four, [[7, 3], [7, 4], [7, 5], [7, 6]], 'black')
    expect(findGomokuWinLine(four, 7, 5, 'black')).toBeNull()

    const gap = empty()
    put(gap, [[7, 3], [7, 4], [7, 6], [7, 7], [7, 8]], 'black')
    expect(findGomokuWinLine(gap, 7, 6, 'black')).toBeNull()

    const mixed = empty()
    put(mixed, [[7, 3], [7, 4], [7, 5], [7, 6], [7, 7]], 'white')
    expect(findGomokuWinLine(mixed, 7, 5, 'black')).toBeNull()
    expect(findGomokuWinLine(mixed, 7, 5, null)).toBeNull()
  })

  it('长连六子返回整条六子线（用于逐子高亮）', () => {
    const board = empty()
    put(board, [[7, 2], [7, 3], [7, 4], [7, 5], [7, 6], [7, 7]], 'white')
    const line = findGomokuWinLine(board, 7, 7, 'white')
    expect(line).toHaveLength(6)
    expect(line?.[0]).toEqual({ r: 7, c: 2 })
  })

  it('countGomokuStones 统计双方落子数', () => {
    const board = empty()
    put(board, [[0, 0], [1, 1]], 'black')
    put(board, [[2, 2]], 'white')
    expect(countGomokuStones(board)).toBe(3)
  })
})

describe('五子棋视觉落地（组件 + 样式）', () => {
  const src = readFileSync(COMPONENT, 'utf8')
  const css = readFileSync(CSS, 'utf8')

  it('组件使用交叉点 SVG 棋盘、星位、虚影与逐子高亮延迟', () => {
    expect(src).toContain('data-testid="gomoku-board"')
    expect(src).toContain('GOMOKU_STAR_POINTS.map')
    expect(src).toContain('data-gomoku-cell')
    expect(src).toContain('data-testid="gomoku-ghost"')
    expect(src).toContain("'gomoku-win-stone'")
    expect(src).toContain('data-testid="gomoku-last-mark"')
    expect(src).toContain('animationDelay')
    expect(src).toContain('LAST_MOVE_HOLD_MS = 3000')
    expect(src).toContain('data-testid="gomoku-side"')
    // 旧版 26px 按钮网格与硬编码木色已退役
    expect(src).not.toContain('repeat(${SIZE}, 26px)')
    expect(src).not.toContain('#d4a373')
    expect(src).not.toContain('#b08d55')
  })

  it('样式表提供木色/棋子变量、五连 keyframes 与 reduce-motion 关闭', () => {
    expect(css).toContain('--gm-wood-3: #c79a5c')
    expect(css).toContain('.gomoku-stone.is-win')
    expect(css).toContain('@keyframes gomoku-win-pop')
    expect(css).toContain('@keyframes gomoku-last-fade')
    expect(css).toContain('3000ms linear forwards')
    const reduceBlocks = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\}/g)].map((m) => m[0])
    const gmReduce = reduceBlocks.find((block) => block.includes('.gomoku-stone.is-win'))
    expect(gmReduce).toBeTruthy()
    expect(gmReduce).toContain('.gomoku-last-mark')
    expect(gmReduce).toContain('animation: none !important')
  })
})

describe('五连连线路径（1.9.6-C1）', () => {
  it('按连线棋子中心生成 M/L 折线，坐标与 gomokuPoint 一致', () => {
    const line = [{ r: 7, c: 2 }, { r: 7, c: 3 }, { r: 7, c: 4 }, { r: 7, c: 5 }, { r: 7, c: 6 }]
    const d = buildGomokuWinLinePath(line)
    expect(d).toBe('M88 248 L120 248 L152 248 L184 248 L216 248')
    expect(d?.startsWith('M')).toBe(true)
    // 5 个点 → 1 个 M + 4 个 L
    expect(d?.split('L')).toHaveLength(5)
  })

  it('斜向连线同样串成折线（左上 → 右下）', () => {
    const d = buildGomokuWinLinePath([{ r: 3, c: 3 }, { r: 4, c: 4 }, { r: 5, c: 5 }])
    expect(d).toBe('M120 120 L152 152 L184 184')
  })

  it('少于 2 个点或空数组返回 null（不画线）', () => {
    expect(buildGomokuWinLinePath([])).toBeNull()
    expect(buildGomokuWinLinePath([{ r: 7, c: 7 }])).toBeNull()
  })

  it('长连六子返回完整六点折线（连线覆盖整条长连）', () => {
    const line = Array.from({ length: 6 }, (_, i) => ({ r: 7, c: i }))
    const d = buildGomokuWinLinePath(line)
    expect(d?.split('L')).toHaveLength(6)
  })

  it('overshoot 让线头沿连线方向探出首尾棋子（默认 0 不变）', () => {
    // 水平五连 (7,0..4)：中心 y=248；overshoot=8 → 首点 x=24-8=16，尾点 x=152+8=160
    const d = buildGomokuWinLinePath(
      Array.from({ length: 5 }, (_, i) => ({ r: 7, c: i })),
      GOMOKU_WIN_LINE_OVERSHOOT,
    )
    expect(d).toBe('M16 248 L56 248 L88 248 L120 248 L160 248')
    // 负值/NaN 归一化为 0，不产生反向异常坐标
    expect(buildGomokuWinLinePath([{ r: 7, c: 0 }, { r: 7, c: 1 }], Number.NaN)).toBe('M24 248 L56 248')
  })
})
