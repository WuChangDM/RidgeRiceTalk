import { cardBackUrl } from './doudizhuCards'

export interface DoudizhuCardBackProps {
  width?: number
  height?: number
  /** 叠压负左边距（对手手牌长条用） */
  overlap?: number
  testId?: string
  theme?: string
}

/** 牌背（对手手牌、未翻明底牌）；资产缺失时用斜纹占位，保证不白屏。 */
export default function DoudizhuCardBack({ width = 26, height = 34, overlap = 0, testId, theme }: DoudizhuCardBackProps) {
  const url = cardBackUrl()
  return (
    <div
      data-testid={testId}
      data-card-back="true"
      data-theme={theme}
      style={{
        width, height, flex: '0 0 auto',
        marginLeft: overlap ? overlap : undefined,
        borderRadius: 3,
        border: '1px solid var(--border)',
        overflow: 'hidden',
        background: url
          ? '#fff'
          : 'repeating-linear-gradient(45deg, rgba(255,255,255,0.12) 0 3px, rgba(255,255,255,0.05) 3px 6px)',
      }}
    >
      {url && (
        <img src={url} alt="牌背" draggable={false} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
      )}
    </div>
  )
}
