import type { CSSProperties } from 'react'
import { WIND_LABELS, riichiTileLabel } from './riichiTiles'
import type { RiichiPalette } from './riichiTokens'
import RiichiTile from './RiichiTile'

export interface RiichiSeatCardData {
  seat: number
  displayName?: string
  userId?: string
  left?: boolean
  score?: number
  dealer?: boolean
  riichi?: boolean
  concealedCount?: number
  /** 该家最近打出的一张牌（用于座位卡下方「刚打」提示，可选） */
  lastDiscard?: string | null
  /** 该家是否正在打牌/思考（高亮） */
  active?: boolean
  /** 被点炮/自摸的和牌家（结算高亮） */
  winner?: boolean
}

export interface RiichiSeatCardProps {
  data: RiichiSeatCardData
  palette: RiichiPalette
  /** 是否自己（自家描边高亮） */
  isSelf?: boolean
}

/**
 * 四家座位卡：风位（东南西北）+ 昵称 + 亲/立直/已离开标记 + 点数 + 手牌张数。
 * 保留 `riichi-seat-${seat}` 测试锚点（task-64 起的证据脚本与单测依赖它）。
 */
export default function RiichiSeatCard({ data, palette, isSelf = false }: RiichiSeatCardProps) {
  const { seat, displayName, userId, left, dealer, riichi, concealedCount, lastDiscard, active, winner } = data
  const wind = WIND_LABELS[seat] ?? '?'

  const cardStyle: CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    padding: '8px 10px',
    borderRadius: 10,
    border: winner
      ? `2px solid ${palette.gold}`
      : active
        ? `2px solid var(--accent)`
        : isSelf
          ? `1px solid var(--accent)`
          : '1px solid var(--border)',
    background: palette.seatBg,
    opacity: left ? 0.55 : 1,
    boxShadow: winner ? `0 0 0 2px ${palette.tileHighlight}` : active ? '0 0 12px var(--accent-soft)' : 'none',
    transition: 'border-color 160ms ease, box-shadow 160ms ease',
    minWidth: 0,
  }

  const tagStyle: CSSProperties = { fontSize: 11, lineHeight: 1.2, padding: '0 4px', borderRadius: 4 }

  return (
    <div data-testid={`riichi-seat-${seat}`} className="riichi-seat-card" style={cardStyle}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
        <span
          className="riichi-wind"
          style={{
            width: 22,
            height: 22,
            flex: '0 0 auto',
            borderRadius: '50%',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: seat === 0 ? 'rgba(232, 182, 76, 0.22)' : 'rgba(255, 255, 255, 0.10)',
            color: seat === 0 ? palette.gold : 'var(--text-primary)',
            fontSize: 13,
            fontWeight: 700,
          }}
          aria-label={`${wind}家`}
        >
          {wind}
        </span>
        <span
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 13,
            fontWeight: 600,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            color: 'var(--text-primary)',
          }}
          title={displayName || userId || '等待玩家'}
        >
          {displayName || userId || '等待玩家'}
        </span>
        {dealer ? (
          <span style={{ ...tagStyle, background: palette.gold, color: '#1a1a1a', fontWeight: 700 }}>亲</span>
        ) : null}
        {riichi ? (
          <span className="riichi-riichi-tag" style={{ ...tagStyle, border: `1px solid ${palette.gold}`, color: palette.gold }}>
            立直
          </span>
        ) : null}
        {left ? <span style={{ ...tagStyle, color: 'var(--text-secondary)' }}>已离开</span> : null}
      </div>

      <div className="riichi-seat-score-row" style={{ display: 'flex', alignItems: 'baseline', gap: 8, whiteSpace: 'nowrap' }}>
        <span style={{ fontSize: 17, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: 'var(--text-primary)' }}>
          {typeof data.score === 'number' ? data.score : '—'}
        </span>
        {typeof concealedCount === 'number' && concealedCount > 0 ? (
          <span className="riichi-hand-count" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>手牌 {concealedCount}</span>
        ) : null}
        {isSelf ? <span style={{ fontSize: 11, color: 'var(--accent)' }}>你</span> : null}
      </div>

      {lastDiscard ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--text-secondary)' }}>
          <span>刚打</span>
          <RiichiTile tile={lastDiscard} size="xs" palette={palette} rotated ariaLabel={`${wind}家刚打${riichiTileLabel(lastDiscard)}`} />
        </div>
      ) : null}
    </div>
  )
}
