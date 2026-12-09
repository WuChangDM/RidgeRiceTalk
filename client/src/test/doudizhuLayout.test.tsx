import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { render, screen } from '@testing-library/react'
import DoudizhuCardBack from '@components/games/doudizhu/DoudizhuCardBack'
import { cardBackUrl } from '@components/games/doudizhu/doudizhuCards'

const SRC = readFileSync(resolve(__dirname, '../renderer/components/games/DoudizhuGame.tsx'), 'utf8')

describe('斗地主三区布局（task-80 S2）', () => {
  it('牌背资产可用并渲染为 <img>（缺失时斜纹降级不白屏）', () => {
    expect(cardBackUrl()).toContain('poker/back.svg')
    render(<DoudizhuCardBack testId="b1" />)
    const el = screen.getByTestId('b1')
    expect(el.getAttribute('data-card-back')).toBe('true')
    expect(el.querySelector('img')?.getAttribute('src')).toContain('poker/back.svg')
  })

  it('三区顺序：对手区 → 中央区 → 底部（手牌在前、操作条在后）', () => {
    const opponents = SRC.indexOf('className="doudizhu-opponents"')
    const center = SRC.indexOf('doudizhu-center')
    const bottom = SRC.indexOf('doudizhu-bottom')
    const hand = SRC.indexOf('className="doudizhu-hand"')
    const actions = SRC.indexOf('className="doudizhu-actions"')
    expect(opponents).toBeGreaterThan(-1)
    expect(center).toBeGreaterThan(opponents)
    expect(bottom).toBeGreaterThan(center)
    expect(hand).toBeGreaterThan(bottom)
    expect(actions).toBeGreaterThan(hand)
  })

  it('操作条与手牌是 flex 纵向分区，不使用绝对定位（不遮挡手牌）', () => {
    // 手牌与操作条都位于 doudizhu-bottom 的 flex 列内；全文件无 position:absolute 的布局元素
    const bottomBlock = SRC.slice(SRC.indexOf('className="doudizhu-bottom"'))
    expect(bottomBlock).toContain("flexDirection: 'column'")
    expect(bottomBlock.indexOf('doudizhu-hand')).toBeLessThan(bottomBlock.indexOf('doudizhu-actions'))
    expect(SRC).not.toContain("position: 'absolute'")
    expect(SRC).not.toContain('position: "absolute"')
  })

  it('底牌 3 张、翻明/暗双态与地主徽标（A2：改读服务端 revealedBottomCards）', () => {
    expect(SRC).toContain('data-testid="doudizhu-bottom-cards"')
    expect(SRC).toContain("data-revealed={bottomView.faceUp ? 'true' : 'false'}")
    expect(SRC).toContain('readRevealedBottomCards(gameState)')
    expect(SRC).toContain('doudizhu-bottom-card-')
    expect(SRC).toContain('data-testid="doudizhu-landlord-badge"')
  })

  it('容器透传 data-theme（暗/亮两套）', () => {
    expect(SRC).toContain('className="doudizhu-layout"')
    expect(SRC).toContain('data-theme={pageTheme}')
    expect(SRC).toContain("document.documentElement.getAttribute('data-theme')")
  })
})
