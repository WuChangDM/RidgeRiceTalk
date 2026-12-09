/** 斗地主动效（task-80 S3b）：class 名与节奏集中在这里，便于单测与统一口径。 */
export const DDZ_ANIM = {
  deal: 'ddz-deal-in',
  play: 'ddz-play-fly',
  bomb: 'ddz-bomb-shake',
  bombFlash: 'ddz-bomb-flash-in',
  win: 'ddz-win-in',
} as const

/** 发牌逐张 stagger：每张 20ms，总长 ≤ 500ms（17 张 = 320ms + 240ms 动画）。 */
export const DDZ_DEAL_STAGGER_MS = 20

export function doudizhuDealDelay(index: number): number {
  return Math.max(0, index) * DDZ_DEAL_STAGGER_MS
}

/** `prefers-reduced-motion: reduce` 时返回空串（不加任何动效 class）。 */
export function doudizhuAnimClass(name: keyof typeof DDZ_ANIM, reduced: boolean): string {
  return reduced ? '' : DDZ_ANIM[name]
}

export function prefersReducedMotionNow(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}
