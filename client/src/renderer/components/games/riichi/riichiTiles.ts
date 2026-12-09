/**
 * 日麻牌面工具：牌码 ↔ 牌面文案 ↔ 牌面 SVG 资源（task-79 节点 1）。
 *
 * - 牌码沿用服务端协议：`1m`–`9m` / `1p`–`9p` / `1s`–`9s` / `1z`–`7z`，`0m/0p/0s` 为赤宝牌。
 * - SVG 走 Vite 静态 glob（`?url&no-inline`，短文件不内联成 data URI），禁止运行时拼 `new URL()`，
 *   否则 build 后资源不会进 dist/asar（见 task-78 ASSETS.md §10.1）。
 */

export type RiichiTileCode = string

// `import.meta.glob` 由 Vite 注入；项目 vite-env.d.ts 未引入 `vite/client` 类型，这里局部豁免。
// @ts-expect-error import.meta.glob 仅存在于 Vite 运行时
const TILE_SVG_MODULES = import.meta.glob('../../../assets/games/riichi/*.svg', {
  query: '?url&no-inline',
  import: 'default',
  eager: true,
}) as Record<string, string>

const TILE_SVG_PREFIX = '../../../assets/games/riichi/'

export const WIND_LABELS = ['东', '南', '西', '北'] as const

export const HONOR_LABELS: Record<string, string> = {
  '1z': '東',
  '2z': '南',
  '3z': '西',
  '4z': '北',
  '5z': '白',
  '6z': '發',
  '7z': '中',
}

const SUIT_LABELS: Record<string, string> = { m: '万', p: '筒', s: '索' }

/** 牌码 → 资源文件名（如 `5m` → `5m.svg`、赤五 `0p` → `0p.svg`）。 */
export function tileSvgFile(code: RiichiTileCode): string {
  return `${code}.svg`
}

/** 牌码 → 牌面资源 URL；资源缺失返回 undefined（渲染层回退文字牌）。 */
export function tileSvgUrl(code: RiichiTileCode): string | undefined {
  return TILE_SVG_MODULES[TILE_SVG_PREFIX + tileSvgFile(code)]
}

/** 是否赤宝牌（牌码首位为 0）。 */
export function isRedFive(code: RiichiTileCode): boolean {
  return code.length === 2 && code[0] === '0' && code[1] !== 'z'
}

/** 牌面显示文本：`5m`→`5万`、`7z`→`中`、赤五 `0p`→`赤5筒`。骨架/兜底与测试都用它。 */
export function riichiTileLabel(tile: RiichiTileCode): string {
  if (HONOR_LABELS[tile]) return HONOR_LABELS[tile]
  if (tile.length === 2) {
    const suit = SUIT_LABELS[tile[1]]
    if (suit) {
      return tile[0] === '0' ? `赤5${suit}` : `${tile[0]}${suit}`
    }
  }
  return tile
}

/** 排序用数值：同花色按点数，字牌 4 后接 5–7（以便稳定展示，不做规则判断）。 */
export function tileSortValue(code: RiichiTileCode): number {
  const suitOrder: Record<string, number> = { m: 0, p: 1, s: 2, z: 3 }
  const suit = code[1] ?? ''
  const rank = Number(code[0]) || 0
  return (suitOrder[suit] ?? 9) * 10 + (rank === 0 ? 5 : rank)
}
