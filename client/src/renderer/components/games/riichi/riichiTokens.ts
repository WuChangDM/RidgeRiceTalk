/**
 * 日麻牌桌视觉 token（task-79 节点 1）。
 *
 * 设计约束：
 * - 不新增全局硬编码色：这里集中定义组件作用域颜色，其余一律走 `styles.css` 语义 token
 *   （`--text-primary` / `--text-secondary` / `--border` / `--accent` …）。
 * - 暗/亮两套取值由组件按 `useAuthStore(s => s.theme)` 选择，避免依赖只在暗色定义的颜色。
 * - 具体色值在 game-ui rubric（task-89）到位后会再微调，这里先给出「绒布桌 + 米白牌面 + 金边」的骨架。
 */

export type RiichiThemeName = 'dark' | 'light'

export interface RiichiPalette {
  /** 桌面绒布渐变（border-radius 外层） */
  tableGradient: string
  /** 桌面内层高光描边 */
  tableEdge: string
  /** 牌面底色（米白） */
  tileFace: string
  /** 牌面立体边（底边厚块） */
  tileEdge: string
  /** 牌面阴影（厚底 + 投影） */
  tileShadow: string
  /** 赤宝牌描边 */
  redAccent: string
  /** 牌面高亮（可点击/选中） */
  tileHighlight: string
  /** 金色强调（亲/立直/供托/结算） */
  gold: string
  /** 座位卡底色 */
  seatBg: string
  /** 牌河底底色 */
  riverBg: string
  /** 中央宝牌/结算面板底色 */
  centerBg: string
}

const DARK: RiichiPalette = {
  // D1 基准（rubric-riichi + 雀魂 ref-2）：藏青/深蓝青绒布，不用灰块或饱和绿。
  tableGradient: 'linear-gradient(158deg, #16394f 0%, #102b3d 52%, #0a1e2c 100%)',
  tableEdge: 'inset 0 0 0 1px rgba(255, 255, 255, 0.10), inset 0 2px 24px rgba(255, 255, 255, 0.05)',
  tileFace: '#f7f2e4',
  tileEdge: '#cfc3a0',
  tileShadow: '0 3px 0 #b6a884, 0 6px 10px rgba(0, 0, 0, 0.35)',
  redAccent: '#d94f4f',
  tileHighlight: '#ffe9a8',
  gold: '#e8b64c',
  seatBg: 'rgba(6, 24, 20, 0.55)',
  riverBg: 'rgba(0, 0, 0, 0.16)',
  centerBg: 'rgba(6, 24, 20, 0.62)',
}

const LIGHT: RiichiPalette = {
  tableGradient: 'linear-gradient(158deg, #2a5d7a 0%, #1f465e 52%, #163447 100%)',
  tableEdge: 'inset 0 0 0 1px rgba(255, 255, 255, 0.35), inset 0 2px 24px rgba(255, 255, 255, 0.16)',
  tileFace: '#fffdf6',
  tileEdge: '#e0d5b4',
  tileShadow: '0 3px 0 #c8bb95, 0 6px 10px rgba(0, 0, 0, 0.18)',
  redAccent: '#c93b3b',
  tileHighlight: '#fff0bd',
  gold: '#c9922a',
  seatBg: 'rgba(255, 255, 255, 0.80)',
  riverBg: 'rgba(255, 255, 255, 0.14)',
  centerBg: 'rgba(255, 255, 255, 0.82)',
}

export function riichiPalette(theme: RiichiThemeName | string | undefined): RiichiPalette {
  return theme === 'light' ? LIGHT : DARK
}

/** 牌面尺寸（px）：手牌大牌 40×54、牌河/副露/宝牌 26×34、结算小牌 22×30。 */
export const TILE_SIZES = {
  xs: { width: 22, height: 30 },
  sm: { width: 26, height: 34 },
  md: { width: 40, height: 54 },
} as const

export type RiichiTileSize = keyof typeof TILE_SIZES

/** 可达性：系统开启「减少动效」时组件应关闭非必要动画（CSS 侧同样有 media query 兜底）。 */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}
