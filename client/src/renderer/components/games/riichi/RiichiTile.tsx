import type { CSSProperties, MouseEventHandler } from 'react'
import { isRedFive, riichiTileLabel, tileSvgUrl } from './riichiTiles'
import { TILE_SIZES, type RiichiPalette, type RiichiTileSize } from './riichiTokens'

/** 视觉隐藏但保留在无障碍树/文本内容里的标签样式（读屏 + 单测锚点）。 */
const HIDDEN_LABEL_STYLE: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  margin: -1,
  padding: 0,
  border: 0,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
}

export interface RiichiTileProps {
  /** 牌码（服务端协议：`1m`/`5p`/`7z`/`0s`…） */
  tile: string
  /** 尺寸档位：手牌 md、牌河/副露/宝牌 sm、结算 xs */
  size?: RiichiTileSize
  /** 配色（暗/亮由父组件选定，避免依赖只在暗色定义的 token） */
  palette: RiichiPalette
  /** 高亮（可点击/已选中/和牌张） */
  highlight?: boolean
  /** 变暗（禁用态、被吃碰的牌） */
  dimmed?: boolean
  /** 横置（副露里的被叫牌、立直牌） */
  rotated?: boolean
  /** 牌面上浮现的动作字（吃/碰/杠/立直/和），用于牌河定位提示 */
  badge?: string | null
  /** 可点击时使用 button 语义（手牌/摸牌位） */
  onClick?: MouseEventHandler<HTMLElement>
  disabled?: boolean
  /** 额外样式（间距、上浮等由父组件控制） */
  style?: CSSProperties
  /** 测试锚点（如 `riichi-hand-tile-0`） */
  testId?: string
  ariaLabel?: string
  /** 尺寸覆盖（px），优先级高于 size */
  width?: number
  height?: number
  className?: string
}

/**
 * 单张牌：优先渲染 task-77 的 SVG 牌面（米白厚底），资源缺失时回退到文字牌。
 * 纯展示组件，不含任何规则判断。
 */
export default function RiichiTile({
  tile,
  size = 'sm',
  palette,
  highlight = false,
  dimmed = false,
  rotated = false,
  badge = null,
  onClick,
  disabled = false,
  style,
  testId,
  ariaLabel,
  width,
  height,
  className,
}: RiichiTileProps) {
  const dims = TILE_SIZES[size]
  // 尺寸走 CSS 变量（`--riichi-tile-w-md` 等，在 riichi.css 里按屏宽分档），
  // 这样手牌能在 1440/1280/1024/900 四档下自动缩放而不需要 JS 量屏。
  const varW = `var(--riichi-tile-w-${size}, ${dims.width}px)`
  const varH = `var(--riichi-tile-h-${size}, ${dims.height}px)`
  const boxWidth = width != null ? `${width}px` : rotated ? varH : varW
  const boxHeight = height != null ? `${height}px` : rotated ? varW : varH
  const red = isRedFive(tile)
  const url = tileSvgUrl(tile)

  const baseStyle: CSSProperties = {
    width: boxWidth,
    height: boxHeight,
    flex: '0 0 auto',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
    padding: 0,
    borderRadius: Math.max(3, Math.round(dims.height * 0.12)),
    border: `1px solid ${red ? palette.redAccent : highlight ? palette.gold : palette.tileEdge}`,
    background: palette.tileFace,
    boxShadow: highlight ? `0 0 0 2px ${palette.tileHighlight}, ${palette.tileShadow}` : palette.tileShadow,
    opacity: dimmed ? 0.55 : 1,
    overflow: 'hidden',
    transform: rotated ? 'rotate(-90deg)' : undefined,
    transition: 'transform 140ms ease, box-shadow 140ms ease, opacity 140ms ease',
    cursor: onClick && !disabled ? 'pointer' : 'default',
    ...style,
  }

  // SVG 牌面是位图语义，读屏与既有单测仍需要「5万 / 東 / 赤5筒」这样的文本，
  // 因此始终附带一个视觉隐藏的标签节点（对 data-testid 的 textContent 友好）。
  const content = url ? (
    <>
      <img
        src={url}
        alt=""
        draggable={false}
        style={{ width: '100%', height: '100%', display: 'block', objectFit: 'contain', pointerEvents: 'none' }}
      />
      <span className="riichi-tile-label" style={HIDDEN_LABEL_STYLE}>
        {riichiTileLabel(tile)}
      </span>
    </>
  ) : (
    <span style={{ fontSize: Math.max(10, Math.round((width ?? dims.width) * 0.36)), fontWeight: 700, color: '#2b2b2b', lineHeight: 1 }}>
      {riichiTileLabel(tile)}
    </span>
  )

  const badgeNode = badge ? (
    <span
      style={{
        position: 'absolute',
        top: -8,
        right: -8,
        minWidth: 16,
        height: 16,
        padding: '0 3px',
        borderRadius: 8,
        background: palette.gold,
        color: '#1a1a1a',
        fontSize: 10,
        fontWeight: 700,
        lineHeight: '16px',
        textAlign: 'center',
      }}
    >
      {badge}
    </span>
  ) : null

  if (onClick) {
    return (
      <button
        type="button"
        className={['riichi-tile', `riichi-tile--${size}`, className].filter(Boolean).join(' ')}
        data-tile={tile}
        data-testid={testId}
        aria-label={ariaLabel ?? riichiTileLabel(tile)}
        disabled={disabled}
        onClick={onClick}
        style={baseStyle}
      >
        {content}
        {badgeNode}
      </button>
    )
  }

  return (
    <div className={['riichi-tile', className].filter(Boolean).join(' ')} data-tile={tile} data-testid={testId} style={baseStyle}>
      {content}
      {badgeNode}
    </div>
  )
}
