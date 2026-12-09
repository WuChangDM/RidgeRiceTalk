/**
 * 象棋棋子 SVG 资产映射（task-143 B1）。
 *
 * 资产：`src/renderer/assets/games/boards/xiangqi/` 14 张自绘 CC0 SVG（红/黑 × 7 棋种，64×64），
 * 盘中 32 子按「色 + 棋种」去重复用。此前棋子刻字走系统字体
 * （`'Noto Serif SC','SimSun',serif`），无该字体的机器会回退宋体/缺字，字形不可控；
 * 改用 SVG 后刻字是矢量路径，跨机器一致。
 *
 * 用 Vite 静态 glob 取 URL（运行时拼 `new URL(..., import.meta.url)` 在 jsdom/单测下不可靠，
 * 且 build 产物不一定进包），与 `doudizhuCards.ts` 保持同一写法。
 */
// @ts-expect-error import.meta.glob 由 Vite 注入（vite-env.d.ts 未引入 vite/client）
const PIECE_SVG = import.meta.glob('../../../assets/games/boards/xiangqi/*.svg', {
  query: '?url&no-inline',
  import: 'default',
  eager: true,
}) as Record<string, string>

export type XiangqiPieceColor = 'red' | 'black'
export type XiangqiPieceType = 'king' | 'advisor' | 'bishop' | 'knight' | 'rook' | 'cannon' | 'pawn'

/** 棋种 → 资产文件名（帅=jiang、仕=shi、相=xiang、马=ma、车=ju、炮=pao、兵=bing）。 */
export const XIANGQI_PIECE_ROLE_FILE: Record<XiangqiPieceType, string> = {
  king: 'jiang',
  advisor: 'shi',
  bishop: 'xiang',
  knight: 'ma',
  rook: 'ju',
  cannon: 'pao',
  pawn: 'bing',
}

/** 全部 14 个资产文件名（红/黑 × 7 棋种），供单测锁死清单。 */
export const XIANGQI_PIECE_ASSET_FILES: string[] = (['red', 'black'] as const).flatMap((color) =>
  (Object.keys(XIANGQI_PIECE_ROLE_FILE) as XiangqiPieceType[]).map(
    (type) => `${color}-${XIANGQI_PIECE_ROLE_FILE[type]}.svg`,
  ),
)

/** 棋子对应的资产文件名；未知棋种返回 null。 */
export function xiangqiPieceAssetName(color: string, type: string): string | null {
  if (color !== 'red' && color !== 'black') return null
  const file = XIANGQI_PIECE_ROLE_FILE[type as XiangqiPieceType]
  return file ? `${color}-${file}.svg` : null
}

/** 棋子刻字面 SVG URL；资产缺失返回 null（调用方回退系统字体刻字，绝不抛错）。 */
export function xiangqiPieceSvgUrl(color: string, type: string): string | null {
  const name = xiangqiPieceAssetName(color, type)
  if (!name) return null
  return PIECE_SVG[`../../../assets/games/boards/xiangqi/${name}`] ?? null
}
