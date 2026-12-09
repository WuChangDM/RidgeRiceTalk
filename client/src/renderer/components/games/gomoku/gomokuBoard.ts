// task-81 批次 B/C：五子棋交叉点棋盘几何 + 五连高亮定位。
// 参考图缺失，按 80 档口径：15×15 交叉点、5 个星位、木色棋盘、落子占格 0.85、五连 5×60ms 高亮。
const DIRECTIONS: Array<[number, number]> = [
  [0, 1], [1, 0], [1, 1], [1, -1],
]

export const GOMOKU_SIZE = 15
export const GOMOKU_CELL = 32
export const GOMOKU_MARGIN = 24
export const GOMOKU_BOARD_PX = GOMOKU_MARGIN * 2 + GOMOKU_CELL * (GOMOKU_SIZE - 1)
/** 棋子直径约为格距 0.85（32 × 0.85 ≈ 27.2 → 半径 13.6）。 */
export const GOMOKU_STONE_RADIUS = 13.6

export interface GomokuPoint { r: number; c: number }

/** 标准 15 路星位：四角星 + 天元。 */
export const GOMOKU_STAR_POINTS: GomokuPoint[] = [
  { r: 3, c: 3 }, { r: 3, c: 11 }, { r: 11, c: 3 }, { r: 11, c: 11 }, { r: 7, c: 7 },
]

/** 交叉点在棋盘元素内的像素坐标（左上为 0,0）。 */
export function gomokuPoint(r: number, c: number): { cx: number; cy: number } {
  return { cx: GOMOKU_MARGIN + c * GOMOKU_CELL, cy: GOMOKU_MARGIN + r * GOMOKU_CELL }
}

/**
 * 以 (r,c) 为起点找同色最大连线；长度 ≥5 返回整条线（用于逐子 60ms 高亮），否则 null。
 * 与胜负判定共用，避免规则与视觉两套逻辑。
 */
export function findGomokuWinLine(
  board: Array<Array<'black' | 'white' | null>>,
  r: number,
  c: number,
  color: 'black' | 'white' | null,
): GomokuPoint[] | null {
  if (!color) return null
  for (const [dr, dc] of DIRECTIONS) {
    const line: GomokuPoint[] = [{ r, c }]
    for (const sign of [1, -1] as const) {
      let nr = r + dr * sign
      let nc = c + dc * sign
      while (
        nr >= 0 && nr < GOMOKU_SIZE && nc >= 0 && nc < GOMOKU_SIZE
        && board[nr]?.[nc] === color
      ) {
        if (sign === 1) line.push({ r: nr, c: nc })
        else line.unshift({ r: nr, c: nc })
        nr += dr * sign
        nc += dc * sign
      }
    }
    if (line.length >= 5) return line
  }
  return null
}

export function gomokuCellKey(r: number, c: number): string {
  return `${r}-${c}`
}

/**
 * 五连高亮连线（1.9.6-C1）：把连线棋子中心串成一条 SVG 路径，
 * 组件用 `pathLength={100}` + dashoffset 动画做「一笔画出」效果。
 * 少于 2 个点返回 null（不画线），保持纯函数便于单测。
 *
 * `overshoot`：两端沿连线方向各延长多少像素（默认 0）。组件传
 * `GOMOKU_WIN_LINE_OVERSHOOT` 让线头探出首尾棋子之外，1× 缩放下也能看出「连线」，
 * 而不是被棋子盖住只露出几段碎线。
 */
export const GOMOKU_WIN_LINE_OVERSHOOT = 8

export function buildGomokuWinLinePath(line: GomokuPoint[], overshoot = 0): string | null {
  if (!line || line.length < 2) return null
  const points = line.map(({ r, c }) => gomokuPoint(r, c))
  const extend = (
    from: { cx: number; cy: number },
    toward: { cx: number; cy: number },
    length: number,
  ) => {
    const dx = from.cx - toward.cx
    const dy = from.cy - toward.cy
    const dist = Math.hypot(dx, dy)
    if (!dist) return from
    return { cx: from.cx + (dx / dist) * length, cy: from.cy + (dy / dist) * length }
  }
  const unit = Math.max(0, Number.isFinite(overshoot) ? overshoot : 0)
  const first = points[0]
  const last = points[points.length - 1]
  const head = extend(first, points[1], unit)
  const tail = extend(last, points[points.length - 2], unit)
  const fmt = (n: number) => String(Math.round(n * 100) / 100)
  const parts = [`M${fmt(head.cx)} ${fmt(head.cy)}`]
  for (let i = 1; i < points.length - 1; i += 1) {
    parts.push(`L${fmt(points[i].cx)} ${fmt(points[i].cy)}`)
  }
  parts.push(`L${fmt(tail.cx)} ${fmt(tail.cy)}`)
  return parts.join(' ')
}

/** 落子数（用于步数与先后手轮换）。 */
export function countGomokuStones(board: Array<Array<'black' | 'white' | null>>): number {
  return board.reduce((sum, row) => sum + row.filter(Boolean).length, 0)
}
