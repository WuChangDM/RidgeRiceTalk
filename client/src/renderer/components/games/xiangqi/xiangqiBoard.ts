// task-81 批次 B：中国象棋棋盘/棋子的几何与材质常量。
// 抽成纯模块，便于单测锁定「木纹三段色、46px 棋子、2px 侧壁、24px 字面、14 个角标位」这些验收口径。
const WARRIOR_FILES = [0, 2, 4, 6, 8]

export const XIANGQI_COLS = 9
export const XIANGQI_ROWS = 10

/** 棋子外径（46px）与侧壁（2px，顶面直径 42px）。 */
export const XIANGQI_PIECE_DIAMETER = 46
export const XIANGQI_PIECE_RADIUS = XIANGQI_PIECE_DIAMETER / 2
export const XIANGQI_PIECE_SIDE_WALL = 2
export const XIANGQI_PIECE_FACE_RADIUS = XIANGQI_PIECE_RADIUS - XIANGQI_PIECE_SIDE_WALL

/** 字面字号 24px：46px 棋子内仍可辨，且与「24px 档可辨」验收一致。 */
export const XIANGQI_PIECE_FONT_SIZE = 24
/** 选中态上抬 4px。 */
export const XIANGQI_PIECE_LIFT = 4

/** 木纹三段色（浅 → 中 → 深），与验收口径 #c8a06a~#e0c090 对应。 */
export const XIANGQI_WOOD_STOPS = ['#e0c090', '#d4b07c', '#c8a06a'] as const

export interface XiangqiPoint { x: number; y: number }

/** 传统角标位：4 个炮位 + 10 个兵/卒位（共 14 个交叉点）。 */
export const XIANGQI_STAR_POINTS: XiangqiPoint[] = [
  { x: 1, y: 2 }, { x: 7, y: 2 }, { x: 1, y: 7 }, { x: 7, y: 7 },
  ...WARRIOR_FILES.map((x) => ({ x, y: 3 })),
  ...WARRIOR_FILES.map((x) => ({ x, y: 6 })),
]

/** 棋子材质 id（SVG defs 中定义，组件按色取用）。 */
export function xiangqiPieceFill(color: 'red' | 'black'): string {
  return color === 'red' ? 'url(#xqPieceRed)' : 'url(#xqPieceBlack)'
}

/** 侧壁/刻字阴影色：统一走组件作用域 CSS 变量，不在组件里散落 hex。 */
export function xiangqiPieceEdge(color: 'red' | 'black'): string {
  return color === 'red' ? 'var(--xq-piece-red-edge)' : 'var(--xq-piece-black-edge)'
}

/** 字面亮色。 */
export function xiangqiPieceGlyphFill(color: 'red' | 'black'): string {
  return color === 'red' ? 'var(--xq-glyph-red)' : 'var(--xq-glyph-black)'
}

/** 楚河汉界刻字：返回上下两层（阴影偏移 + 亮边），供 SVG 渲染浮雕。 */
export function xiangqiRiverLabels(): Array<{ text: string; x: number; y: number }> {
  return [
    { text: '楚 河', x: 1.6, y: 4.5 },
    { text: '汉 界', x: 6.4, y: 4.5 },
  ]
}
