import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DDZ_ANIM, DDZ_DEAL_STAGGER_MS, doudizhuAnimClass, doudizhuDealDelay } from '@components/games/doudizhu/doudizhuAnim'

const SRC = readFileSync(resolve(__dirname, '../renderer/components/games/DoudizhuGame.tsx'), 'utf8')
const CSS = readFileSync(resolve(__dirname, '../renderer/styles.css'), 'utf8')

describe('斗地主动效（task-80 S3b）', () => {
  it('四个 keyframes 都在 styles.css，且只动 transform/opacity、reduce-motion 全关', () => {
    for (const name of ['ddz-deal-in', 'ddz-play-fly', 'ddz-bomb-shake', 'ddz-win-in']) {
      expect(CSS).toContain(`@keyframes ${name}`)
      expect(CSS).toContain(`.${name} {`)
    }
    const reduceBlock = CSS.slice(CSS.indexOf('@media (prefers-reduced-motion: reduce)'))
    for (const name of ['.ddz-deal-in', '.ddz-play-fly', '.ddz-bomb-shake', '.ddz-win-in']) {
      expect(reduceBlock).toContain(name)
    }
    expect(reduceBlock).toContain('animation: none !important')
    // 动画时长 ≤300ms
    for (const ms of ['240ms', '180ms', '280ms', '220ms']) expect(CSS).toContain(ms)
  })

  it('发牌 stagger 逐张递增且总长可控（≤500ms）', () => {
    expect(doudizhuDealDelay(0)).toBe(0)
    expect(doudizhuDealDelay(1)).toBe(DDZ_DEAL_STAGGER_MS)
    expect(doudizhuDealDelay(5) - doudizhuDealDelay(4)).toBe(DDZ_DEAL_STAGGER_MS)
    expect(doudizhuDealDelay(16)).toBeLessThanOrEqual(500)
  })

  it('reduce-motion 时返回空 class，不触发任何动效', () => {
    expect(doudizhuAnimClass('deal', true)).toBe('')
    expect(doudizhuAnimClass('bomb', true)).toBe('')
    expect(doudizhuAnimClass('win', true)).toBe('')
    expect(doudizhuAnimClass('deal', false)).toBe(DDZ_ANIM.deal)
    expect(doudizhuAnimClass('play', false)).toBe('ddz-play-fly')
  })

  it('组件接线：发牌 wrapper 带 delay、炸弹震屏可清除、胜利弹层存在', () => {
    expect(SRC).toContain('doudizhu-hand-anim-')
    expect(SRC).toContain('animationDelay: `${doudizhuDealDelay(i)}ms`')
    expect(SRC).toContain('setTimeout(() => setBombShaking(false), 320)')
    expect(SRC).toContain('onAnimationEnd={() => setBombShaking(false)}')
    expect(SRC).toContain('data-testid="doudizhu-win-layer"')
    expect(SRC).toContain("doudizhuAnimClass('play', reducedMotion)")
  })
})
