import type { RiichiSettlement, RiichiSeat } from '../RiichiMahjongGame'
import { WIND_LABELS } from './riichiTiles'
import type { RiichiPalette } from './riichiTokens'

export interface RiichiSettlementPanelProps {
  settlement: RiichiSettlement
  palette: RiichiPalette
  players?: RiichiSeat[]
  /** 四家当前点数（用于顺位）；缺省时用 deltas 反推 */
  scores?: number[]
  dealerSeat?: number
  mySeat?: number
  /** 继续/查看牌桌（流局、结算后） */
  onContinue?: () => void
  continueLabel?: string
}

function formatScore(value: number | undefined): string {
  if (typeof value !== 'number' || Number.isNaN(value)) return '—'
  return `${value > 0 ? '+' : ''}${value}`
}

/**
 * 和牌/流局结算面板（task-79）。
 *
 * 数据口径（Lead 硬约束）：**全部取服务端 `handResult`**——役种只用 `settlement.yaku` 原样展示，
 * 缺失字段显示 `—`，前端绝不自算役种/番符/点数。
 * 分析点：`riichi-settlement` 为 task-64 起的既有测试锚点，保留。
 */
export default function RiichiSettlementPanel({
  settlement,
  palette,
  players = [],
  scores = [],
  dealerSeat = 0,
  mySeat,
  onContinue,
  continueLabel = '确定',
}: RiichiSettlementPanelProps) {
  const isDraw = settlement.kind === 'draw'
  const kindLabel = isDraw ? '流局' : settlement.kind === 'ron' ? '荣和' : '自摸'
  const winnerSeat = settlement.winnerSeat
  const winnerName =
    typeof winnerSeat === 'number' ? players[winnerSeat]?.displayName || players[winnerSeat]?.userId || `${WIND_LABELS[winnerSeat] ?? ''}家` : '—'
  const yaku = settlement.yaku ?? []
  const deltas = settlement.deltas ?? []
  const totalScores = [0, 1, 2, 3].map((seat) => {
    const score = scores[seat]
    if (typeof score === 'number') return score
    return 25000 + (typeof deltas[seat] === 'number' ? deltas[seat] : 0)
  })
  const ranking = [0, 1, 2, 3].sort((a, b) => totalScores[b] - totalScores[a])

  const rowStyle = { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 } as const
  const dimStyle = { color: 'var(--text-secondary)' } as const

  return (
    <div
      data-testid="riichi-settlement"
      className="riichi-settlement"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: 12,
        minWidth: 300,
        maxWidth: 460,
        borderRadius: 12,
        background: palette.centerBg,
        border: `1px solid ${palette.gold}`,
        boxShadow: '0 8px 28px rgba(0, 0, 0, 0.35)',
        color: 'var(--text-primary)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
        <span style={{ fontSize: 18, fontWeight: 700, color: palette.gold }}>{kindLabel}</span>
        {!isDraw ? <span style={{ fontSize: 13 }}>{winnerName}</span> : null}
        <span style={{ marginLeft: 'auto', fontSize: 20, fontWeight: 800, fontVariantNumeric: 'tabular-nums' }}>
          {typeof settlement.points === 'number' ? `${settlement.points}点` : '—'}
        </span>
      </div>

      <div style={rowStyle} data-testid="riichi-settlement-hanfu">
        <span style={dimStyle}>番符</span>
        <span>{isDraw ? '—' : `${settlement.han ?? '—'} 番 / ${settlement.fu ?? '—'} 符`}</span>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <span style={{ ...dimStyle, fontSize: 11 }}>役种</span>
        {isDraw ? (
          <span style={{ fontSize: 12, ...dimStyle }}>流局：听牌信息由服务端提供后展示（当前 —）</span>
        ) : yaku.length === 0 ? (
          <span style={{ fontSize: 12, ...dimStyle }}>—</span>
        ) : (
          yaku.map((name, index) => (
            <div key={`${name}-${index}`} data-testid="riichi-yaku" style={rowStyle}>
              <span style={{ width: 6, height: 6, borderRadius: 3, background: palette.gold, flex: '0 0 auto' }} />
              <span>{String(name)}</span>
            </div>
          ))
        )}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        <span style={{ ...dimStyle, fontSize: 11 }}>顺位 / 点数</span>
        {ranking.map((seat, rank) => {
          const delta = deltas[seat]
          const isWinner = !isDraw && seat === winnerSeat
          return (
            <div key={seat} data-testid={`riichi-settlement-seat-${seat}`} style={{ ...rowStyle, fontWeight: isWinner ? 700 : 400 }}>
              <span style={{ width: 18, ...dimStyle }}>{rank + 1}</span>
              <span style={{ width: 18 }}>{WIND_LABELS[seat]}</span>
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {players[seat]?.displayName || players[seat]?.userId || '—'}
                {seat === dealerSeat ? ' · 亲' : ''}
                {seat === mySeat ? ' · 你' : ''}
              </span>
              <span style={{ fontVariantNumeric: 'tabular-nums' }}>{totalScores[seat]}</span>
              <span
                style={{
                  width: 56,
                  textAlign: 'right',
                  fontVariantNumeric: 'tabular-nums',
                  color: typeof delta === 'number' && delta > 0 ? palette.gold : typeof delta === 'number' && delta < 0 ? 'var(--error, #e5484d)' : 'var(--text-secondary)',
                }}
              >
                {formatScore(delta)}
              </span>
            </div>
          )
        })}
      </div>

      {onContinue ? (
        <button type="button" className="track-btn" onClick={onContinue} style={{ alignSelf: 'flex-end', minWidth: 88 }}>
          {continueLabel}
        </button>
      ) : null}
    </div>
  )
}
