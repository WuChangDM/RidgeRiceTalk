// task-81 批次 D：象棋终局面板文案与战绩摘要（纯函数，便于单测）。
export type XiangqiResultSide = 'win' | 'lose' | 'draw'

export interface XiangqiResultInput {
  winner: string | null
  isLocal: boolean
  myColor: 'red' | 'black' | null
  userId: string
  reason: string
  moves: number
  elapsed: number
  bestTime: number
}

export interface XiangqiResultView {
  side: XiangqiResultSide
  title: string
  reasonLabel: string
  detail: string
  bestTimeText: string
}

/** 终局原因中文标签：将死/困毙/认输/和棋。 */
export function xiangqiReasonLabel(reason: string): string {
  switch (reason) {
    case 'checkmate': return '将死'
    case 'stalemate': return '困毙'
    case 'resign': return '认输'
    case 'draw': return '和棋'
    default: return '对局结束'
  }
}

export function xiangqiTimeText(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/** 无胜负时返回 null（面板不渲染）；胜负以本地 human/ai 或联机 userId 判定。 */
export function xiangqiResultView(input: XiangqiResultInput): XiangqiResultView | null {
  const { winner, isLocal, userId, reason, moves, elapsed, bestTime } = input
  if (!winner) return null

  let side: XiangqiResultSide
  if (winner === 'draw') side = 'draw'
  else if (isLocal) side = winner === 'human' ? 'win' : 'lose'
  else side = winner === userId ? 'win' : 'lose'

  const reasonLabel = winner === 'draw' ? '和棋' : xiangqiReasonLabel(reason)
  const title = side === 'win' ? '胜利' : side === 'lose' ? '惜败' : '和棋'
  const parts = [`共 ${moves} 步`]
  if (isLocal) parts.push(`用时 ${elapsed} 秒`)
  return {
    side,
    title,
    reasonLabel,
    detail: parts.join(' · '),
    bestTimeText: bestTime > 0 ? xiangqiTimeText(bestTime) : '—',
  }
}
