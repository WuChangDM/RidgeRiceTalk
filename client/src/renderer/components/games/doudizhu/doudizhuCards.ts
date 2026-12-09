/**
 * 斗地主牌面资产映射（task-80 S1）。
 *
 * 资产：`src/renderer/assets/games/poker/` 55 张 SVG（52 张 + 大小王 + 牌背），
 * 命名 `<点数><花色字母>.svg`（S/H/D/C）+ `red-joker.svg`/`black-joker.svg`。
 * 用 Vite 静态 glob 取 URL（禁止运行时拼 `new URL(..., import.meta.url)`，build 后不会进包）。
 */
// @ts-expect-error import.meta.glob 由 Vite 注入（vite-env.d.ts 未引入 vite/client）
const CARD_SVG = import.meta.glob('../../../assets/games/poker/*.svg', {
  query: '?url&no-inline',
  import: 'default',
  eager: true,
}) as Record<string, string>

const SUIT_LETTER: Record<string, string> = {
  '♠': 'S',
  '♥': 'H',
  '♦': 'D',
  '♣': 'C',
}

export interface DoudizhuCardLike {
  rank: number
  suit: string
  value: string
}

function assetKeyFor(card: DoudizhuCardLike): string | null {
  if (card.suit === 'joker' || card.rank >= 16) return card.rank >= 17 ? 'red-joker' : 'black-joker'
  const letter = SUIT_LETTER[card.suit]
  if (!letter) return null
  return `${card.value}${letter}`
}

/** 牌面 SVG URL；资产缺失返回 null（调用方回退文字牌，绝不抛错）。 */
export function cardSvgUrl(card: DoudizhuCardLike): string | null {
  const key = assetKeyFor(card)
  if (!key) return null
  return CARD_SVG[`../../../assets/games/poker/${key}.svg`] ?? null
}

/** 牌面文本（含花色），用于无障碍与单测断言。 */
export function cardFaceLabel(card: DoudizhuCardLike): string {
  if (card.suit === 'joker' || card.rank >= 16) return card.rank >= 17 ? '大王' : '小王'
  return `${card.value}${card.suit}`
}

/** 花色颜色：红桃/方块红，黑桃/梅花黑，王金色。 */
export function cardFaceColor(card: DoudizhuCardLike): string {
  if (card.suit === 'joker' || card.rank >= 16) return '#f39c12'
  return card.suit === '♥' || card.suit === '♦' ? '#e74c3c' : '#1a1a1a'
}

/** 牌背资产（对手手牌/未翻明底牌）；缺失返回 null。 */
export function cardBackUrl(): string | null {
  return CARD_SVG['../../../assets/games/poker/back.svg'] ?? null
}
