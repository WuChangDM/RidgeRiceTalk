// task-81 批次 C：中国象棋中文纵线记谱（红方中文数字、黑方阿拉伯数字）+ 棋谱排版。
// 只做「着法文本」纯函数，便于单测；棋盘状态仍以服务端/本地规则为准。
export type XiangqiNotationColor = 'red' | 'black'
export type XiangqiNotationPiece =
  | 'king' | 'advisor' | 'bishop' | 'knight' | 'rook' | 'cannon' | 'pawn'

export interface XiangqiNotationPoint { x: number; y: number }

export interface XiangqiNotationInput {
  color: XiangqiNotationColor
  piece: XiangqiNotationPiece
  from: XiangqiNotationPoint
  to: XiangqiNotationPoint
}

const CHINESE_NUMERALS = ['一', '二', '三', '四', '五', '六', '七', '八', '九'] as const

const PIECE_NAMES: Record<XiangqiNotationColor, Record<XiangqiNotationPiece, string>> = {
  red: { king: '帅', advisor: '仕', bishop: '相', knight: '马', rook: '车', cannon: '炮', pawn: '兵' },
  black: { king: '将', advisor: '士', bishop: '象', knight: '马', rook: '车', cannon: '炮', pawn: '卒' },
}

/** 纵线编号：红方从右往左一~九（x=8 → 一），黑方从左往右 1~9（x=0 → 1）。 */
export function xiangqiFileNumber(color: XiangqiNotationColor, x: number): string {
  if (color === 'red') return CHINESE_NUMERALS[8 - x] ?? ''
  return String(x + 1)
}

export function xiangqiPieceName(color: XiangqiNotationColor, piece: XiangqiNotationPiece): string {
  return PIECE_NAMES[color][piece]
}

/** 汉字/阿拉伯步数：车炮将帅兵卒纵向走子的格数。 */
function stepCount(color: XiangqiNotationColor, steps: number): string {
  if (color === 'red') return CHINESE_NUMERALS[steps - 1] ?? String(steps)
  return String(steps)
}

/**
 * 单步着法：`车九进一`、`炮二平五`、`马8进7`、`仕六进五`。
 * 纵向走子（同列）记「进/退 + 格数」；斜走（马/相/仕）记「进/退 + 目标纵线」；
 * 横向走子记「平 + 目标纵线」。红方前进 = y 减小，黑方前进 = y 增大。
 */
export function xiangqiMoveNotation(input: XiangqiNotationInput): string {
  const { color, piece, from, to } = input
  const name = xiangqiPieceName(color, piece)
  const file = xiangqiFileNumber(color, from.x)
  const forward = color === 'red' ? to.y < from.y : to.y > from.y
  const action = to.y === from.y ? '平' : forward ? '进' : '退'
  const diagonalMover = piece === 'knight' || piece === 'bishop' || piece === 'advisor'
  const value = to.y === from.y || diagonalMover
    ? xiangqiFileNumber(color, to.x)
    : stepCount(color, Math.abs(to.y - from.y))
  return `${name}${file}${action}${value}`
}

/** 棋谱按回合排版：`1. 炮二平五　马8进7`；红方先行，黑方缺步时留空。 */
export function formatXiangqiNotation(moves: string[]): string[] {
  const lines: string[] = []
  for (let i = 0; i < moves.length; i += 2) {
    const red = moves[i] ?? ''
    const black = moves[i + 1] ?? ''
    lines.push(black ? `${i / 2 + 1}. ${red}　${black}` : `${i / 2 + 1}. ${red}`)
  }
  return lines
}

/** 悔棋一次回退的步数：本地人机对局按「人一步 + AI 一步」成对回退。 */
export function xiangqiUndoSteps(snapshotCount: number): number {
  if (snapshotCount <= 0) return 0
  return snapshotCount >= 2 ? 2 : 1
}
