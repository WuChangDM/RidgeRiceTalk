import type { CSSProperties } from 'react'
import type { RiichiActionKind } from '../RiichiMahjongGame'
import type { RiichiPalette } from './riichiTokens'

export interface RiichiActionButtonDef {
  /** 按钮展示的动作族：服务端可能给多个同类 kind（如和 = tsumo/ron、杠 = minkan/ankan/kakan） */
  kinds: RiichiActionKind[]
  label: string
}

export const RIICHI_ACTION_BUTTONS: RiichiActionButtonDef[] = [
  { kinds: ['chi'], label: '吃' },
  { kinds: ['pon'], label: '碰' },
  { kinds: ['minkan', 'ankan', 'kakan'], label: '杠' },
  { kinds: ['riichi'], label: '立直' },
  { kinds: ['tsumo', 'ron'], label: '和' },
  { kinds: ['pass'], label: '过' },
]

export interface RiichiActionBarProps {
  /** 服务端 `legal_actions` 里的可用动作种类 */
  legalKinds: Set<RiichiActionKind> | RiichiActionKind[]
  onAction: (kind: RiichiActionKind) => void
  /** 提示文案（含错误态） */
  hint: string
  /** 提示是否为错误色 */
  hintIsError?: boolean
  /** 整体禁用（旁观/等待/请求中） */
  disabled?: boolean
  busy?: boolean
  palette: RiichiPalette
}

function hasKind(kinds: RiichiActionBarProps['legalKinds'], kind: RiichiActionKind): boolean {
  return kinds instanceof Set ? kinds.has(kind) : kinds.includes(kind)
}

/**
 * 操作条：吃/碰/杠/立直/和/过。
 * 三态：可用（实色）→ 推荐（和/立直/吃碰，金边 + 呼吸）；禁用（灰）。
 * 测试锚点：`riichi-actions` 容器、按钮 `data-action`、`riichi-actions-hint`。
 */
export default function RiichiActionBar({
  legalKinds,
  onAction,
  hint,
  hintIsError = false,
  disabled = false,
  busy = false,
  palette,
}: RiichiActionBarProps) {
  const recommended = new Set<RiichiActionKind>()
  const winKind: RiichiActionKind | null = hasKind(legalKinds, 'ron')
    ? 'ron'
    : hasKind(legalKinds, 'tsumo')
      ? 'tsumo'
      : null
  if (winKind) recommended.add(winKind)
  for (const kind of ['riichi', 'pon', 'chi'] as const) {
    if (hasKind(legalKinds, kind)) {
      recommended.add(kind)
      break
    }
  }

  const btnStyle = (enabled: boolean, isRecommended: boolean): CSSProperties => ({
    minWidth: 56,
    height: 34,
    borderRadius: 8,
    border: isRecommended ? `1px solid ${palette.gold}` : '1px solid var(--border)',
    background: isRecommended ? 'rgba(232, 182, 76, 0.18)' : 'var(--bg-secondary)',
    color: enabled ? 'var(--text-primary)' : 'var(--text-secondary)',
    fontWeight: isRecommended ? 700 : 500,
    fontSize: 14,
    cursor: enabled ? 'pointer' : 'not-allowed',
    opacity: enabled ? 1 : 0.6,
    boxShadow: isRecommended ? `0 0 0 1px ${palette.tileHighlight} inset` : 'none',
    transition: 'transform 100ms ease, box-shadow 140ms ease, background 140ms ease',
  })

  return (
    <div
      data-testid="riichi-actions"
      className="riichi-actions"
      style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
    >
      {RIICHI_ACTION_BUTTONS.map(({ kinds, label }) => {
        const availableKind = kinds.find((kind) => hasKind(legalKinds, kind)) ?? null
        const enabled = !disabled && !busy && availableKind !== null
        const isRecommended = enabled && availableKind !== null && recommended.has(availableKind)
        return (
          <button
            key={label}
            type="button"
            className={['track-btn', 'riichi-action-btn', isRecommended ? 'is-recommended' : ''].filter(Boolean).join(' ')}
            disabled={!enabled}
            onClick={() => {
              if (availableKind) onAction(availableKind)
            }}
            title={enabled ? `提交${label}` : '当前无可用动作'}
            aria-label={label}
            aria-pressed={isRecommended || undefined}
            data-action={availableKind ?? kinds[0]}
            data-kinds={kinds.join(',')}
            data-recommended={isRecommended ? 'true' : 'false'}
            style={btnStyle(enabled, isRecommended)}
          >
            {label}
          </button>
        )
      })}
      <span
        data-testid="riichi-actions-hint"
        style={{ fontSize: 12, color: hintIsError ? 'var(--danger, #e5484d)' : 'var(--text-secondary)' }}
      >
        {hint}
      </span>
    </div>
  )
}
