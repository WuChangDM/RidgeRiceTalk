import type { RiichiMeld } from '../RiichiMahjongGame'
import type { RiichiPalette } from './riichiTokens'
import RiichiTile from './RiichiTile'

export interface RiichiMeldRowProps {
  melds: RiichiMeld[]
  palette: RiichiPalette
  /** 暗杠是否对所有人可见牌面（自家/结算时可见，他人视角服务端只给张数） */
  revealConcealed?: boolean
}

const MELD_KIND_LABEL: Record<string, string> = {
  chi: '吃',
  pon: '碰',
  minkan: '明杠',
  ankan: '暗杠',
  kakan: '加杠',
}

/**
 * 副露区：每家亮出的面子（吃/碰/杠），被叫的牌横置。
 * 纯展示；张数与种类以服务端 `melds[].kind/tiles/called` 为准。
 */
export default function RiichiMeldRow({ melds, palette, revealConcealed = true }: RiichiMeldRowProps) {
  const list = melds ?? []
  if (list.length === 0) return null

  return (
    <div data-testid="riichi-melds" className="riichi-melds" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>副露</span>
      {list.map((meld, meldIndex) => {
        const concealed = meld.kind === 'ankan' && !revealConcealed
        return (
          <div
            key={`${meld.kind}-${meldIndex}`}
            data-testid={`riichi-meld-${meldIndex}`}
            data-kind={meld.kind}
            style={{ display: 'flex', alignItems: 'center', gap: 2 }}
          >
            <span style={{ fontSize: 10, color: 'var(--text-secondary)', marginRight: 2 }}>
              {MELD_KIND_LABEL[meld.kind] ?? meld.kind}
            </span>
            {(meld.tiles ?? []).map((tile, tileIndex) => {
              const called = !!meld.called && tile === meld.called && !concealed
              return (
                <RiichiTile
                  key={`${tile}-${tileIndex}`}
                  tile={tile}
                  size="sm"
                  palette={palette}
                  rotated={called}
                  dimmed={concealed}
                  ariaLabel={`副露${meld.kind}${tile}`}
                />
              )
            })}
          </div>
        )
      })}
    </div>
  )
}
