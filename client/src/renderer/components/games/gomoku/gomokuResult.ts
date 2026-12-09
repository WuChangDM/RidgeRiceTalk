// task-81 批次 D：五子棋终局结算文案（纯函数，便于单测）。
export type GomokuResultSide = 'win' | 'lose' | 'draw'

export interface GomokuResultInput {
  winner: string | null
  isLocal: boolean
  myColor: 'black' | 'white' | null
  userId: string
  moves: number
  resign: boolean
}

export interface GomokuResultView {
  side: GomokuResultSide
  title: string
  reasonLabel: string
  detail: string
}

export function gomokuResultView(input: GomokuResultInput): GomokuResultView | null {
  const { winner, isLocal, userId, moves, resign } = input
  if (!winner) return null

  const isDraw = winner === 'draw'
  const side: GomokuResultSide = isDraw ? 'draw' : isLocal ? 'win' : winner === userId ? 'win' : 'lose'
  const reasonLabel = isDraw ? '满盘和棋' : resign ? '认输' : '五连'
  const title = isDraw
    ? '平局'
    : isLocal
      ? `${winner === 'black' ? '黑棋' : '白棋'}获胜`
      : winner === userId
        ? '你赢了'
        : '你输了'
  return { side, title, reasonLabel, detail: `共 ${moves} 手` }
}
