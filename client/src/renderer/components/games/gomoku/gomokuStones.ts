/**
 * 五子棋棋子资产映射（1.9.6-C1，复用 task-91 `boards/gomoku` 资产）。
 *
 * 资产：`src/renderer/assets/games/boards/gomoku/{black,white}.svg`（48×48，径向球 + 高光，CC0 自绘），
 * 由组件按 `GOMOKU_STONE_RADIUS` 缩放贴到交叉点；取不到 URL 时组件回退到内联渐变圆，
 * 因此这里任何异常都只返回 null，不抛错（棋盘不允许因资产缺失而白屏）。
 *
 * 用 Vite 静态 glob 取 URL（禁止运行时拼 `new URL(..., import.meta.url)`，build 后不会进包）。
 */
// @ts-expect-error import.meta.glob 由 Vite 注入（vite-env.d.ts 未引入 vite/client）
const STONE_SVG = import.meta.glob('../../../assets/games/boards/gomoku/*.svg', {
  query: '?url&no-inline',
  import: 'default',
  eager: true,
}) as Record<string, string>

export type GomokuStoneColor = 'black' | 'white'

/** 资产清单（单测据此断言资产未丢失）。 */
export const GOMOKU_STONE_ASSET_FILES: readonly string[] = ['black.svg', 'white.svg']

/**
 * 资产内棋子圆的直径占画布比例：48×48 画布中 `r=21` → 42/48 = 0.875。
 * 贴图时要按这个比例放大画布，否则 SVG 棋子比内联渐变圆（直径 = 2R）瘦一圈，
 * 视觉上「棋子变小、格与格之间空太多」。
 */
export const GOMOKU_STONE_ART_RATIO = 42 / 48

/** 画布绘制尺寸 = 目标棋子直径 × 该系数（= 1 / GOMOKU_STONE_ART_RATIO）。 */
export const GOMOKU_STONE_DRAW_SCALE = 48 / 42

const STONE_BY_COLOR: Record<GomokuStoneColor, string> = {
  black: 'black.svg',
  white: 'white.svg',
}

export function gomokuStoneAssetName(color: GomokuStoneColor): string {
  return STONE_BY_COLOR[color]
}

/** 取棋子 SVG 的构建后 URL；未找到返回 null（调用方回退渐变圆）。 */
export function gomokuStoneSvgUrl(color: GomokuStoneColor): string | null {
  const assetName = STONE_BY_COLOR[color]
  if (!assetName) return null
  for (const [path, url] of Object.entries(STONE_SVG)) {
    if (path.endsWith(`/${assetName}`)) return url
  }
  return null
}
