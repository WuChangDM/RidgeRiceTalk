/**
 * 日麻手牌排序（雀魂式理牌）。
 *
 * 服务端 `view.hand`（`closed_tiles`）返回的是"摸切顺序"，UI 需要按日麻惯例理牌：
 *   万 m → 筒 p → 索 s → 字 z（東南西北白發中 = 1z..7z），同花色点数升序。
 * 赤宝（0m/0p/0s）视为 5 参与排序，但牌码原样返回，渲染层据 `isRedFive` 保留赤色。
 *
 * 纯函数，不修改入参；未知/非法牌码不抛错，按原顺序附在末尾（保证不丢牌）。
 */
const SUIT_ORDER: Record<string, number> = { m: 0, p: 1, s: 2, z: 3 }

interface ParsedTile {
  suit: string
  /** 排序用点数：赤 5（0m/0p/0s）按 5 计 */
  rank: number
  known: boolean
}

function parseTile(tile: string): ParsedTile {
  const code = typeof tile === 'string' ? tile.trim().toLowerCase() : ''
  const suit = code.slice(-1)
  const rankChar = code.slice(0, -1)
  const rank = Number(rankChar)
  const known = code.length >= 2 && suit in SUIT_ORDER && Number.isInteger(rank) && rank >= 0 && rank <= 9
  return {
    suit,
    // 赤宝 0 → 5，参与同花色升序且排在 5 的位置
    rank: known && rank === 0 ? 5 : rank,
    known,
  }
}

/** 单张牌的排序键：花色优先，其次点数（赤 5 与普通 5 相邻）。 */
export function riichiTileSortKey(tile: string): number {
  const { suit, rank, known } = parseTile(tile)
  if (!known) return Number.MAX_SAFE_INTEGER
  return SUIT_ORDER[suit] * 100 + rank
}

/** 返回排序后的新数组；入参不被修改。 */
export function sortHandTiles(tiles: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(tiles) || tiles.length === 0) return []
  // 装饰下标做稳定排序：同键保持服务端原始相对顺序（赤 5 与普通 5 相遇时也稳定）
  return tiles
    .map((tile, index) => ({ tile, index, key: riichiTileSortKey(tile) }))
    .sort((a, b) => (a.key === b.key ? a.index - b.index : a.key - b.key))
    .map((entry) => entry.tile)
}

/** 是否已按理牌顺序排列（供渲染层判断是否需要播放排牌动效）。 */
export function isHandSorted(tiles: readonly string[]): boolean {
  for (let i = 1; i < tiles.length; i += 1) {
    if (riichiTileSortKey(tiles[i - 1]) > riichiTileSortKey(tiles[i])) return false
  }
  return true
}
