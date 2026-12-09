/**
 * 1.9.6-F2（task-166）棋盘纵向溢出单测：
 * 1) styles.css 里棋盘宽度 = clamp(可辨识下限, 视口高度预算, 原尺寸)，且受 100% 约束；
 * 2) 预算常量按 1280×800 / 1440×900 实测反算，须保证锚点：1280×800 象棋宽 ≥380（单格 ≥34、棋子 ≥30）、
 *    五子棋宽 ≥470（每格 ≥30）；1440×900 象棋宽 ≥460、五子棋宽 ≥470；
 * 3) 短视口压缩 chrome（而不是压缩棋盘），窄屏与终局态各有更保守的预算/取消下限；
 * 4) 组件不再写死棋盘像素尺寸，五子棋命中热区改用百分比，缩放后仍与网格对齐。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render } from '@testing-library/react'
import GomokuGame from '@components/games/GomokuGame'

const hoisted = vi.hoisted(() => {
  const state: any = {
    currentSession: null,
    players: [] as any[],
    myRole: 'player',
    gameState: null as any,
    updateGameState: vi.fn(),
    setCurrentSession: vi.fn(),
    setPlayers: vi.fn(),
  }
  return { state }
})

vi.mock('@stores/minigame/minigameStore', () => ({
  useMinigameStore: ((selector: any) => selector(hoisted.state)) as any,
}))
vi.mock('@stores/auth/authStore', () => ({
  useAuthStore: ((selector: any) => selector({ user: { id: 'me', username: '我' } })) as any,
}))
vi.mock('@shared/api-core', () => ({
  minigameAction: vi.fn(async () => ({ ok: true })),
  leaveMinigameRoom: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@lib/audioManager', () => ({ playGameAudio: vi.fn(async () => true) }))
vi.mock('@stores/minigame/authoritative', () => ({ refreshMinigameState: vi.fn(async () => {}) }))

const css = readFileSync(join(process.cwd(), 'src/renderer/styles.css'), 'utf8')
const xiangqiSrc = readFileSync(join(process.cwd(), 'src/renderer/components/games/XiangqiGame.tsx'), 'utf8')
const gomokuSrc = readFileSync(join(process.cwd(), 'src/renderer/components/games/GomokuGame.tsx'), 'utf8')

/** F2 段起点（此前还有一份 .xiangqi-layout 木纹变量块，必须只读 F2 那一段）。 */
const F2 = css.indexOf('1.9.6-F2')

/** 读取 F2 段内指定选择器块的 `--board-viewport-budget: calc(100vh - Npx)` 的 N。 */
function budgetOffset(selector: string): number {
  const start = css.indexOf(`\n${selector} {`, F2)
  expect(start, `未找到 ${selector} 规则块`).toBeGreaterThan(F2)
  const block = css.slice(start, css.indexOf('}', start))
  const m = block.match(/--board-viewport-budget:\s*calc\(100vh\s*-\s*(\d+)px\)/)
  expect(m, `${selector} 缺少预算常量`).not.toBeNull()
  return Number(m![1])
}

function floorWidth(selector: string): number {
  const start = css.indexOf(`\n${selector} {`, F2)
  expect(start, `未找到 ${selector} 规则块`).toBeGreaterThan(F2)
  const block = css.slice(start, css.indexOf('}', start))
  const m = block.match(/--board-min-w:\s*(\d+)px/)
  expect(m, `${selector} 缺少可辨识下限`).not.toBeNull()
  return Number(m![1])
}

const XQ_MAX = 500
const GM_MAX = 496
const widthAt = (height: number, selector: string, max: number) =>
  Math.min(max, Math.max(floorWidth(selector), height - budgetOffset(selector)))

beforeEach(() => {
  hoisted.state.gameState = null
  hoisted.state.currentSession = null
})

describe('1.9.6-F2 棋盘按视口高度等比缩放（CSS 约束）', () => {
  it('棋盘宽度 = clamp(下限, 视口预算, 原尺寸) 且五子棋保持正方形', () => {
    expect(css).toContain('width: min(max(var(--board-min-w), var(--board-viewport-budget)), 500px, 100%)')
    expect(css).toContain('width: min(max(var(--board-min-w), var(--board-viewport-budget)), 496px, 100%)')
    expect(css).toContain('aspect-ratio: 1 / 1')
    // SVG 随容器缩放（viewBox 原比例），不裁切不变形
    expect(css).toMatch(/\.gomoku-board svg,\s*\n\.xiangqi-board svg \{[\s\S]{0,120}width: 100%/)
    // 终局面板出现时预算再收紧且取消下限（结算卡优先首屏可见）
    expect(css).toMatch(/\.gomoku-layout:has\(\.gomoku-result\)[^}]*calc\(100vh - \d+px\)[^}]*--board-min-w: 0px/)
    expect(css).toMatch(/\.xiangqi-layout:has\(\.xiangqi-result\)[^}]*calc\(100vh - \d+px\)[^}]*--board-min-w: 0px/)
  })

  it('1280×800 / 1440×900 满足几何锚点（B 象棋单格≥34、棋子≥30；C 五子棋每格≥30）', () => {
    const xq800 = widthAt(800, '.xiangqi-layout', XQ_MAX)
    const gm800 = widthAt(800, '.gomoku-layout', GM_MAX)
    expect(xq800).toBeGreaterThanOrEqual(380)
    expect(gm800).toBeGreaterThanOrEqual(470)
    // 象棋单格 = 宽/500*54，棋子 = 宽/500*46；五子棋每格 = 宽/15
    expect((xq800 / 500) * 54).toBeGreaterThanOrEqual(34)
    expect((xq800 / 500) * 46).toBeGreaterThanOrEqual(30)
    expect(gm800 / 15).toBeGreaterThanOrEqual(30)

    // 1440×900 高屏预算单独放宽，不得回退到溢出
    expect(widthAt(900, '.xiangqi-layout', XQ_MAX)).toBeGreaterThanOrEqual(460)
    expect(widthAt(900, '.gomoku-layout', GM_MAX)).toBeGreaterThanOrEqual(470)
  })

  it('短视口压缩 chrome、窄屏与小额视口降级', () => {
    // 800 高（1280×800）压缩 chrome，把空间让给棋盘
    expect(css).toMatch(/@media \(max-height: 920px\) \{[\s\S]{0,600}\.xiangqi-layout,[\s\S]{0,80}gap: 6px;/)
    expect(css).toMatch(/@media \(max-height: 920px\) \{[\s\S]{0,1600}\.xiangqi-hint \{[\s\S]{0,80}font-size: 11px;/)
    // 窄屏（≤900px 宽，如 860×1000）预算按实测重算
    expect(css).toMatch(/@media \(max-width: 900px\) \{[\s\S]{0,400}\.xiangqi-layout \{[\s\S]{0,120}calc\(100vh - 600px\)/)
    expect(css).toMatch(/@media \(max-width: 900px\) \{[\s\S]{0,800}\.gomoku-layout \{[\s\S]{0,120}calc\(100vh - 530px\)/)
    // 下限机制：预算小于下限时取下限（900×720 允许页面纵向滚动，不牺牲可辨识度）
    expect(floorWidth('.xiangqi-layout')).toBeGreaterThanOrEqual(380)
    expect(floorWidth('.gomoku-layout')).toBeGreaterThanOrEqual(470)
  })

  it('五子棋棋盘不再写死像素尺寸，命中热区用百分比定位', () => {
    expect(gomokuSrc).not.toContain('width: GOMOKU_BOARD_PX, height: GOMOKU_BOARD_PX')
    expect(gomokuSrc).toContain('/ GOMOKU_BOARD_PX) * 100}%')
    const { container } = render(<GomokuGame onExit={() => {}} />)
    const board = container.querySelector('.gomoku-board') as HTMLElement
    expect(board.style.width).toBe('')
    expect(board.style.height).toBe('')
    const hit = container.querySelector('.gomoku-hit') as HTMLElement
    expect(hit.style.left.endsWith('%')).toBe(true)
    expect(hit.style.width.endsWith('%')).toBe(true)
  })

  it('象棋棋盘同样不受内联像素宽度限制（缩放交给 CSS 预算）', () => {
    // 象棋 svg 保留 viewBox 与 width/height 属性作为坐标换算基准，但不得写 style 宽度，
    // 否则会盖掉 CSS 的 clamp 约束。
    expect(xiangqiSrc).toContain('viewBox=')
    expect(xiangqiSrc).not.toMatch(/xiangqi-board[\s\S]{0,200}style=\{\{ width/)
    // chrome 已改类名驱动（否则 CSS 无法在短视口压缩标题/用时卡）
    expect(xiangqiSrc).toContain('className="xiangqi-title"')
    expect(xiangqiSrc).toContain('className="xiangqi-stats"')
    expect(xiangqiSrc).toContain('className="xiangqi-actions"')
  })
})
