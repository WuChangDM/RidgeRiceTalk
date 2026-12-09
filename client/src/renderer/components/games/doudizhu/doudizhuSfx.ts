/**
 * 斗地主音效时机（task-80 S3a）：纯函数式局面差分，key 以 manifest 为准。
 *
 * 去重：同一局面反复渲染返回空数组；同一手牌/同一倒计时秒只播一次。
 * 13 个 ddz.* key：deal/bid/landlord/play-single/play-pair/play-straight/play-bomb/
 * pass/report/multiplier/win/lose/tick；hint 在 manifest 无独立音，映射 ui.click。
 */
export interface DoudizhuSfxSnapshot {
  phase: 'bid' | 'play'
  handLen: number
  winner: string | null
  winnerIsMe: boolean
  minOpp: number
  multiplier: number
  secondsLeft: number | null
}

export function collectDoudizhuSfx(prev: DoudizhuSfxSnapshot | null, next: DoudizhuSfxSnapshot): string[] {
  if (!prev) return []
  const keys: string[] = []
  if (prev.handLen === 0 && next.handLen > 0) keys.push('ddz.deal')
  if (next.winner && next.winner !== prev.winner) keys.push(next.winnerIsMe ? 'ddz.win' : 'ddz.lose')
  if (next.minOpp <= 2 && prev.minOpp > 2) keys.push('ddz.report')
  if (next.multiplier > prev.multiplier) keys.push('ddz.multiplier')
  if (next.secondsLeft != null && next.secondsLeft > 0 && next.secondsLeft <= 5 && next.secondsLeft !== prev.secondsLeft) {
    keys.push('ddz.tick')
  }
  return keys
}

export function collectDoudizhuLandlordSfx(prev: DoudizhuSfxSnapshot | null, next: DoudizhuSfxSnapshot): string[] {
  const out = collectDoudizhuSfx(prev, next)
  if (prev && prev.phase === 'bid' && next.phase === 'play') out.unshift('ddz.landlord')
  return out
}
