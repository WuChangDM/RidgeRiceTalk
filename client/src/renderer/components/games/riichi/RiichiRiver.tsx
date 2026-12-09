import type { RiichiMeld } from '../RiichiMahjongGame'
import { WIND_LABELS } from './riichiTiles'
import type { RiichiPalette } from './riichiTokens'
import RiichiTile from './RiichiTile'

export interface RiichiRiverProps {
  seat: number
  discards: string[]
  palette: RiichiPalette
  /** 该家正在打牌（本回合行动者） */
  active?: boolean
  /** 该家刚打出的最后一张（与 discards 末项一致，单独高亮） */
  highlightLast?: boolean
  /** 摆放在桌面九宫格中的位置：上两家占首行、下两家占末行（与东南西北固定座次一致） */
  gridArea?: Record<string, unknown>
  /** 对手手牌张数：渲染橙黄牌背长条（rubric D1「对手手牌为橙黄牌背长条」） */
  handBacks?: number
  /** 该家副露（放在牌河下方，节省独立区域） */
  melds?: RiichiMeld[]
}

/**
 * 橙黄牌背长条（对手手牌），单张按 `--riichi-tile-w/h-xs` 比例缩放（1.9.6 P2-1：
 * 由 8×22 放大到 ≈12×28），保留三段色阶 + 内高光，间距 2px，最多 13 张。
 */
function HandBacks({ count }: { count: number }) {
  const n = Math.max(0, Math.min(count, 13))
  if (n === 0) return null
  return (
    <div
      data-testid="riichi-hand-backs"
      title={`对手手牌 ${n} 张`}
      style={{ display: 'flex', gap: 2, alignItems: 'center', flex: '0 0 auto', overflow: 'visible' }}
    >
      {Array.from({ length: n }).map((_, i) => (
        <span key={i} className="riichi-hand-back" />
      ))}
    </div>
  )
}

/**
 * 单家牌河（4 格之一）：风家标题 + 副露 + 逐张牌（最后一张高亮）+ 对手手牌背。
 * 测试锚点 `riichi-river-${seat}` 与 task-64 的证据脚本保持一致。
 */
export default function RiichiRiver({
  seat,
  discards,
  palette,
  active = false,
  highlightLast = true,
  gridArea,
  handBacks = 0,
  melds = [],
}: RiichiRiverProps) {
  const wind = WIND_LABELS[seat] ?? '?'
  const tiles = discards ?? []
  const style: Record<string, unknown> = {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    minWidth: 0,
    minHeight: 0,
    padding: 6,
    borderRadius: 10,
    background: palette.riverBg,
    border: active ? '1px solid var(--accent)' : '1px solid transparent',
    transition: 'border-color 160ms ease, background 160ms ease',
    ...(gridArea ?? {}),
  }

  return (
    <div data-testid={`riichi-river-${seat}`} className="riichi-river" style={style as never}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--text-secondary)' }}>
        <span>{wind}家</span>
        {active ? <span style={{ color: 'var(--accent)', fontWeight: 600 }}>打牌中</span> : null}
        {handBacks > 0 ? <HandBacks count={handBacks} /> : null}
        <span style={{ marginLeft: 'auto' }}>{tiles.length} 张</span>
      </div>
      {melds.length > 0 ? (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {melds.map((meld, meldIndex) => (
            <span key={meldIndex} style={{ display: 'inline-flex', gap: 1 }}>
              {(meld.tiles ?? []).map((tile, tileIndex) => (
                <RiichiTile
                  key={`${tile}-${tileIndex}`}
                  tile={tile}
                  size="xs"
                  palette={palette}
                  rotated={!!meld.called && tile === meld.called}
                />
              ))}
            </span>
          ))}
        </div>
      ) : null}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3, alignContent: 'flex-start' }}>
        {tiles.length === 0 ? (
          <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>—</span>
        ) : (
          tiles.map((tile, index) => (
            <RiichiTile
              key={`${tile}-${index}`}
              tile={tile}
              size="sm"
              palette={palette}
              highlight={highlightLast && index === tiles.length - 1}
              ariaLabel={`${wind}家第${index + 1}张${tile}`}
            />
          ))
        )}
      </div>
    </div>
  )
}
