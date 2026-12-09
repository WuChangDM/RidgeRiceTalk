import type { CSSProperties } from 'react'
import { cardFaceColor, cardFaceLabel, cardSvgUrl, type DoudizhuCardLike } from './doudizhuCards'

export interface DoudizhuCardFaceProps {
  card: DoudizhuCardLike
  /** 牌面尺寸（px）；父容器已有固定尺寸时可省略 */
  width?: number
  height?: number
  selected?: boolean
  laizi?: boolean
  /** 叠压布局：由手牌容器下发的负左边距 */
  overlap?: number
  onClick?: () => void
  testId?: string
  /** 暗色主题下白牌描边（亮主题不描边） */
  theme?: string
}

/**
 * 单张牌面（task-80 S1）：优先 SVG（点数+花色一体），资产缺失回退文字牌。
 * 文本节点做视觉隐藏但保留在 DOM 里，保证既有 `textContent` 断言与无障碍可用。
 */
export default function DoudizhuCardFace({
  card,
  width,
  height,
  selected = false,
  laizi = false,
  overlap = 0,
  onClick,
  testId,
  theme,
}: DoudizhuCardFaceProps) {
  const w = width ?? 36
  const h = height ?? 48
  const url = cardSvgUrl(card)
  const label = cardFaceLabel(card)
  const style: CSSProperties = {
    position: 'relative',
    width: w,
    height: h,
    flex: '0 0 auto',
    marginLeft: overlap ? overlap : undefined,
    borderRadius: 4,
    border: selected
      ? '2px solid #f0c75e'
      : laizi
        ? '2px solid #9b59b6'
        : '1px solid var(--border)',
    background: '#fff',
    color: cardFaceColor(card),
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 14,
    fontWeight: 700,
    padding: 0,
    transform: selected ? 'translateY(-6px)' : 'none',
    zIndex: selected ? 2 : 1,
    boxShadow: selected ? '0 6px 14px rgba(0,0,0,.35)' : undefined,
    transition: 'transform 120ms ease, box-shadow 120ms ease, border-color 120ms ease',
    cursor: onClick ? 'pointer' : 'default',
    overflow: 'hidden',
  }
  const inner = (
    <>
      <span
        data-card-label={label}
        style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' }}
      >
        {label}
      </span>
      {url ? (
        <img
          src={url}
          alt={label}
          draggable={false}
          style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block', pointerEvents: 'none' }}
        />
      ) : (
        <span style={{ fontSize: 13 }}>{label}</span>
      )}
      {laizi && (
        <span
          data-testid="doudizhu-laizi-badge"
          style={{
            position: 'absolute', top: -6, right: -6, width: 14, height: 14, borderRadius: '50%',
            background: '#9b59b6', color: '#fff', fontSize: 9,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}
        >
          癞
        </span>
      )}
    </>
  )
  const dataAttrs = {
    'data-testid': testId,
    'data-card': label,
    'data-selected': selected ? 'true' : undefined,
    'data-theme': theme,
    'data-overlap': overlap ? String(overlap) : undefined,
  } as Record<string, string | undefined>
  if (onClick) {
    return (
      <button type="button" onClick={onClick} style={style} {...dataAttrs}>
        {inner}
      </button>
    )
  }
  return (
    <div style={style} {...dataAttrs}>
      {inner}
    </div>
  )
}
