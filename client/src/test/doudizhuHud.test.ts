import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DoudizhuPattern } from '@shared/doudizhu-rules'
import {
  DDZ_MULTIPLIER_CAP,
  buildDoudizhuSettlement,
  doudizhuBombFlashText,
  doudizhuHotkey,
  doudizhuMultiplierStep,
  doudizhuPatternBadge,
  doudizhuRemainingText,
  isDoudizhuMultiplierPlay,
  moveDoudizhuCursor,
  type DoudizhuSeatSnapshot,
} from '@components/games/doudizhu/doudizhuHud'

const SRC = readFileSync(resolve(__dirname, '../renderer/components/games/DoudizhuGame.tsx'), 'utf8')
const CSS = readFileSync(resolve(__dirname, '../renderer/styles.css'), 'utf8')

const pattern = (kind: string): DoudizhuPattern => ({ kind, mainRank: 10, length: 1 })

const seat = (
  userId: string,
  count: number,
  isLandlord = false,
  username = userId,
): DoudizhuSeatSnapshot => ({ userId, username, count, isLandlord })

// 三家：我=L、小明=F1、小红=F2
const seats = (landlordCount: number, f1: number, f2: number): DoudizhuSeatSnapshot[] => [
  seat('me', landlordCount, true, '我'),
  seat('u2', f1, false, '小明'),
  seat('u3', f2, false, '小红'),
]

describe('斗地主 HUD（task-80 P1）', () => {
  it('牌型胶囊：14 种牌型都有中文标签与 ddz-pattern-* 锚点', () => {
    const kinds = [
      'solo', 'pair', 'trio', 'trioWithSolo', 'trioWithPair', 'chain', 'pairsChain',
      'airplane', 'airplaneWithSolos', 'airplaneWithPairs', 'bomb', 'rocket',
      'fourWithDualSolo', 'fourWithDualPair',
    ]
    for (const kind of kinds) {
      const badge = doudizhuPatternBadge(pattern(kind))
      expect(badge, kind).not.toBeNull()
      expect(badge!.testId).toBe(`ddz-pattern-${kind}`)
      expect(badge!.label.length).toBeGreaterThan(0)
    }
    expect(doudizhuPatternBadge(pattern('rocket'))!.label).toBe('王炸')
    expect(doudizhuPatternBadge(pattern('bomb'))!.tone).toBe('bomb')
    expect(doudizhuPatternBadge(pattern('solo'))!.label).toBe('单张')
    expect(doudizhuPatternBadge(null)).toBeNull()
    expect(doudizhuPatternBadge(pattern('unknown-kind'))).toBeNull()
  })

  it('倍数：炸弹/王炸逐次 ×2、封顶 16，普通牌型不变', () => {
    expect(isDoudizhuMultiplierPlay(pattern('bomb'))).toBe(true)
    expect(isDoudizhuMultiplierPlay(pattern('rocket'))).toBe(true)
    expect(isDoudizhuMultiplierPlay(pattern('pair'))).toBe(false)
    expect(doudizhuMultiplierStep(1, pattern('bomb'))).toBe(2)
    expect(doudizhuMultiplierStep(2, pattern('rocket'))).toBe(4)
    expect(doudizhuMultiplierStep(4, pattern('pair'))).toBe(4)
    expect(doudizhuMultiplierStep(8, pattern('bomb'))).toBe(DDZ_MULTIPLIER_CAP)
    expect(doudizhuMultiplierStep(16, pattern('bomb'))).toBe(DDZ_MULTIPLIER_CAP)
    expect(doudizhuMultiplierStep(0, null)).toBe(1)
  })

  it('炸弹飘字带翻倍前后倍数，非炸弹不飘字', () => {
    const text = doudizhuBombFlashText(pattern('bomb'), 1, 2)
    expect(text).toContain('炸弹')
    expect(text).toContain('×1 → ×2')
    expect(doudizhuBombFlashText(pattern('rocket'), 2, 4)).toContain('王炸')
    expect(doudizhuBombFlashText(pattern('pair'), 1, 1)).toBeNull()
    expect(doudizhuBombFlashText(null, 1, 1)).toBeNull()
  })

  it('结算：无胜者返回 null；底分×倍数、三家剩余、胜负', () => {
    expect(
      buildDoudizhuSettlement({
        winnerId: null, userId: 'me', landlordId: 'me', baseScore: 3, multiplier: 2,
        seats: seats(0, 5, 6),
      }),
    ).toBeNull()

    const win = buildDoudizhuSettlement({
      winnerId: 'me', userId: 'me', landlordId: 'me', baseScore: 3, multiplier: 4,
      seats: seats(0, 5, 6),
    })!
    expect(win.win).toBe(true)
    expect(win.title).toBe('你赢了')
    expect(win.score).toBe(12)
    expect(win.finalMultiplier).toBe(4)
    expect(win.seats).toHaveLength(3)
    expect(win.spring).toBe(false)
    expect(win.antiSpring).toBe(false)

    const lose = buildDoudizhuSettlement({
      winnerId: 'u2', userId: 'me', landlordId: 'me', baseScore: 2, multiplier: 1,
      seats: seats(8, 0, 4),
    })!
    expect(lose.win).toBe(false)
    expect(lose.title).toBe('你输了')
  })

  it('结算：春天（地主赢且两农民 17 张）倍数 ×2；反春（地主只出一手）倍数 ×2', () => {
    const spring = buildDoudizhuSettlement({
      winnerId: 'me', userId: 'me', landlordId: 'me', baseScore: 3, multiplier: 2,
      seats: seats(0, 17, 17),
    })!
    expect(spring.spring).toBe(true)
    expect(spring.reason).toBe('春天 ×2')
    expect(spring.finalMultiplier).toBe(4)
    expect(spring.score).toBe(12)

    const anti = buildDoudizhuSettlement({
      winnerId: 'u2', userId: 'me', landlordId: 'me', baseScore: 2, multiplier: 1,
      seats: seats(18, 0, 6),
    })!
    expect(anti.antiSpring).toBe(true)
    expect(anti.reason).toBe('反春 ×2')
    expect(anti.finalMultiplier).toBe(2)
    expect(anti.score).toBe(4)

    // 地主已出过 4 张（剩 16）不算反春
    const normal = buildDoudizhuSettlement({
      winnerId: 'u2', userId: 'me', landlordId: 'me', baseScore: 2, multiplier: 1,
      seats: seats(16, 0, 6),
    })!
    expect(normal.antiSpring).toBe(false)
    expect(normal.finalMultiplier).toBe(1)
  })

  it('键盘映射：Enter 出牌、Esc 取消、←→ 选牌、Space 提示/过、H/P', () => {
    expect(doudizhuHotkey('Enter', { hasSelection: true, canPass: false })).toBe('play')
    expect(doudizhuHotkey('Escape', { hasSelection: true, canPass: false })).toBe('cancel')
    expect(doudizhuHotkey('ArrowLeft', { hasSelection: false, canPass: false })).toBe('prev')
    expect(doudizhuHotkey('ArrowRight', { hasSelection: false, canPass: false })).toBe('next')
    expect(doudizhuHotkey(' ', { hasSelection: false, canPass: false })).toBe('hint')
    expect(doudizhuHotkey(' ', { hasSelection: true, canPass: false })).toBe('play')
    expect(doudizhuHotkey('h', { hasSelection: false, canPass: false })).toBe('hint')
    expect(doudizhuHotkey('p', { hasSelection: false, canPass: true })).toBe('pass')
    expect(doudizhuHotkey('p', { hasSelection: false, canPass: false })).toBeNull()
    expect(doudizhuHotkey('q', { hasSelection: false, canPass: true })).toBeNull()
  })

  it('手牌游标：-1 起，→ 落 0，越界夹住', () => {
    expect(moveDoudizhuCursor(-1, 'next', 5)).toBe(0)
    expect(moveDoudizhuCursor(0, 'next', 5)).toBe(1)
    expect(moveDoudizhuCursor(4, 'next', 5)).toBe(4)
    expect(moveDoudizhuCursor(0, 'prev', 5)).toBe(0)
    expect(moveDoudizhuCursor(3, 'prev', 5)).toBe(2)
    expect(moveDoudizhuCursor(-1, 'prev', 5)).toBe(0)
    expect(moveDoudizhuCursor(2, 'next', 0)).toBe(-1)
  })

  it('三家剩余文案：自己显示「我」，其余显示昵称', () => {
    const text = doudizhuRemainingText(
      [seat('me', 17, true, '我'), seat('u2', 12, false, '小明'), seat('u3', 2, false, '小红')],
      'me',
    )
    expect(text).toBe('我 17 · 小明 12 · 小红 2')
    expect(doudizhuRemainingText([], 'me')).toBe('')
  })

  it('组件接线：顶栏/飘字/结算/快捷提示/底牌占位锚点齐全', () => {
    for (const anchor of [
      'data-testid="ddz-multiplier"',
      'data-testid="ddz-multiplier-value"',
      'data-testid="ddz-base-score"',
      'data-testid="ddz-remaining"',
      'data-testid="ddz-bomb-flash"',
      'data-testid="ddz-settlement"',
      'data-testid="ddz-settlement-score"',
      'data-testid="ddz-settlement-total"',
      'data-testid="ddz-settlement-seats"',
      'data-testid="ddz-restart"',
      'data-testid="ddz-shortcuts"',
      'data-testid="ddz-selected-pattern"',
      'data-testid={lastPlayBadge.testId}',
      'data-testid={selectedBadge.testId}',
      'data-testid="doudizhu-bottom-placeholder"',
    ]) {
      expect(SRC, anchor).toContain(anchor)
    }
    // 键盘 effect + 提示/过兜底 + 再来一局调用
    expect(SRC).toContain("window.addEventListener('keydown', onKeyDown)")
    expect(SRC).toContain('doudizhuHotkey(e.key')
    // 按钮/链接上的 Enter/Space 不再二次触发
    expect(SRC).toContain("tag === 'BUTTON'")
    expect(SRC).toContain("handleHint(false) && canPass")
    expect(SRC).toContain("minigameAction(session.sessionId, 'game_restart', {})")
    expect(SRC).toContain('disabled={!isHost}')
    // 底牌清空兼容（A2）：只认 revealedBottomCards，缺字段给占位、不臆造牌值
    expect(SRC).toContain('resolveBottomCardsView({')
    expect(SRC).toContain('bottomView.placeholder ? (')
    expect(SRC).toContain("data-revealed={bottomView.faceUp ? 'true' : 'false'}")
    // 手牌 44×60（rubric 44-46px）
    expect(SRC).toContain('width={44}')
    expect(SRC).toContain('height={60}')
  })

  it('样式：飘字/低牌脉冲 keyframes 存在且 reduce-motion 有开关', () => {
    expect(CSS).toContain('@keyframes ddz-bomb-flash-in')
    expect(CSS).toContain('.ddz-bomb-flash {')
    expect(CSS).toContain('@keyframes ddz-remain-pulse')
    expect(CSS).toContain('.ddz-remain-low {')
    expect(CSS).toContain('.ddz-pattern-capsule {')
    expect(CSS).toContain('.ddz-settlement {')
    // 取所有 reduce-motion 块，找到含 ddz 的那一块（styles.css 末尾还会追加其它游戏的块）
    const reduceBlocks = [...CSS.matchAll(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\}/g)].map((m) => m[0])
    const ddzReduce = reduceBlocks.find((block) => block.includes('.ddz-bomb-flash'))
    expect(ddzReduce).toBeTruthy()
    expect(ddzReduce).toContain('.ddz-remain-low')
    expect(ddzReduce).toContain('animation: none !important')
  })
})
