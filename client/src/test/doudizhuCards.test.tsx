import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { cardFaceColor, cardFaceLabel, cardSvgUrl } from '@components/games/doudizhu/doudizhuCards'
import DoudizhuCardFace from '@components/games/doudizhu/DoudizhuCardFace'

const spade = { rank: 14, suit: '♠', value: 'A' }
const heart10 = { rank: 10, suit: '♥', value: '10' }
const bigJoker = { rank: 17, suit: 'joker', value: '大王' }
const smallJoker = { rank: 16, suit: 'joker', value: '小王' }

describe('doudizhu 牌面（task-80 S1）', () => {
  it('按点数+花色映射到 SVG 资产', () => {
    expect(cardSvgUrl(spade)).toContain('poker/A')
    expect(cardSvgUrl(spade)).toContain('.svg')
    expect(cardSvgUrl(heart10)).toContain('poker/10H.svg')
  })

  it('大小王映射到独立资产且标签正确', () => {
    expect(cardSvgUrl(bigJoker)).toContain('red-joker.svg')
    expect(cardSvgUrl(smallJoker)).toContain('black-joker.svg')
    expect(cardFaceLabel(bigJoker)).toBe('大王')
    expect(cardFaceLabel(smallJoker)).toBe('小王')
  })

  it('牌面文本同时含点数与花色，颜色按花色区分', () => {
    expect(cardFaceLabel(spade)).toBe('A♠')
    expect(cardFaceLabel(heart10)).toBe('10♥')
    expect(cardFaceColor(heart10)).toBe('#e74c3c')
    expect(cardFaceColor(spade)).not.toBe('#e74c3c')
  })

  it('渲染 <img> 且保留隐藏文本标签（textContent 可断言）', () => {
    render(<DoudizhuCardFace card={spade} testId="c1" />)
    const el = screen.getByTestId('c1')
    expect(el.textContent).toContain('A♠')
    expect(el.querySelector('img')?.getAttribute('src')).toContain('poker/A')
    expect(el.getAttribute('data-card')).toBe('A♠')
  })

  it('选中态：上浮 + 金色描边 + data-selected', () => {
    render(<DoudizhuCardFace card={spade} selected testId="c2" />)
    const el = screen.getByTestId('c2')
    expect(el.getAttribute('data-selected')).toBe('true')
    expect(el.style.border).toContain('#f0c75e')
    expect(el.style.transform).toContain('translateY(-6px)')
  })

  it('癞子徽标与叠压负边距', () => {
    render(<DoudizhuCardFace card={spade} laizi overlap={-18} testId="c3" />)
    expect(screen.getByTestId('doudizhu-laizi-badge')).toBeTruthy()
    const el = screen.getByTestId('c3')
    expect(el.getAttribute('data-overlap')).toBe('-18')
    expect(el.style.marginLeft).toBe('-18px')
  })

  it('亮/暗主题都渲染（data-theme 透传）', () => {
    const { rerender } = render(<DoudizhuCardFace card={spade} theme="dark" testId="c4" />)
    expect(screen.getByTestId('c4').getAttribute('data-theme')).toBe('dark')
    rerender(<DoudizhuCardFace card={spade} theme="light" testId="c4" />)
    expect(screen.getByTestId('c4').getAttribute('data-theme')).toBe('light')
  })
})
