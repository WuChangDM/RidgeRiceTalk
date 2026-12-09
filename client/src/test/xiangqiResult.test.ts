import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  xiangqiReasonLabel,
  xiangqiResultView,
  xiangqiTimeText,
  type XiangqiResultInput,
} from '../renderer/components/games/xiangqi/xiangqiResult'

const root = process.cwd()
const source = readFileSync(resolve(root, 'src/renderer/components/games/XiangqiGame.tsx'), 'utf8')
const css = readFileSync(resolve(root, 'src/renderer/styles.css'), 'utf8')

const base: XiangqiResultInput = {
  winner: 'human',
  isLocal: true,
  myColor: 'red',
  userId: 'u1',
  reason: 'checkmate',
  moves: 24,
  elapsed: 95,
  bestTime: 0,
}

describe('xiangqiResult（批次 D 终局面板文案）', () => {
  it('终局原因映射为中文标签', () => {
    expect(xiangqiReasonLabel('checkmate')).toBe('将死')
    expect(xiangqiReasonLabel('stalemate')).toBe('困毙')
    expect(xiangqiReasonLabel('resign')).toBe('认输')
    expect(xiangqiReasonLabel('draw')).toBe('和棋')
    expect(xiangqiReasonLabel('')).toBe('对局结束')
  })

  it('用时格式化为 m:ss', () => {
    expect(xiangqiTimeText(0)).toBe('0:00')
    expect(xiangqiTimeText(65)).toBe('1:05')
    expect(xiangqiTimeText(-3)).toBe('0:00')
  })

  it('无胜负时不渲染面板', () => {
    expect(xiangqiResultView({ ...base, winner: null })).toBeNull()
    expect(xiangqiResultView({ ...base, winner: '' })).toBeNull()
  })

  it('本机将死获胜：胜利 + 将死 + 步数用时', () => {
    const view = xiangqiResultView(base)!
    expect(view.side).toBe('win')
    expect(view.title).toBe('胜利')
    expect(view.reasonLabel).toBe('将死')
    expect(view.detail).toBe('共 24 步 · 用时 95 秒')
    expect(view.bestTimeText).toBe('—')
  })

  it('本机认输判负：惜败 + 认输，最快成绩格式化', () => {
    const view = xiangqiResultView({ ...base, winner: 'ai', reason: 'resign', bestTime: 65 })!
    expect(view.side).toBe('lose')
    expect(view.title).toBe('惜败')
    expect(view.reasonLabel).toBe('认输')
    expect(view.bestTimeText).toBe('1:05')
  })

  it('本机困毙按胜负方判定，和棋不显示胜负文案', () => {
    expect(xiangqiResultView({ ...base, winner: 'ai', reason: 'stalemate' })!.title).toBe('惜败')
    const draw = xiangqiResultView({ ...base, winner: 'draw', reason: 'draw' })!
    expect(draw.side).toBe('draw')
    expect(draw.title).toBe('和棋')
    expect(draw.reasonLabel).toBe('和棋')
  })

  it('联机以 winner===userId 判定胜负，且 detail 不含本机用时', () => {
    const win = xiangqiResultView({ ...base, isLocal: false, winner: 'u1' })!
    expect(win.side).toBe('win')
    expect(win.detail).toBe('共 24 步')
    const lose = xiangqiResultView({ ...base, isLocal: false, winner: 'u2' })!
    expect(lose.side).toBe('lose')
    expect(lose.title).toBe('惜败')
  })

  it('组件渲染终局面板锚点并限制房主重开', () => {
    expect(source).toContain('data-testid="xiangqi-result"')
    expect(source).toContain('data-testid="xiangqi-result-title"')
    expect(source).toContain('data-testid="xiangqi-result-detail"')
    expect(source).toContain('data-testid="xiangqi-result-restart"')
    expect(source).toContain('data-testid="xiangqi-result-dismiss"')
    expect(source).toContain('disabled={!isHost}')
    expect(source).toContain('setResultDismissed(false)')
    expect(source).toContain("data-result={resultView.side}")
    expect(source).toContain('联机对局仅房主可发起「再来一局」')
  })

  it('CSS 提供胜负配色与 reduced-motion 关闭', () => {
    expect(css).toContain('.xiangqi-result.is-win')
    expect(css).toContain('.xiangqi-result.is-lose')
    const blocks = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\}/g)].map((m) => m[0])
    const resultBlock = blocks.find((block) => block.includes('.xiangqi-result'))
    expect(resultBlock).toBeTruthy()
    expect(resultBlock).toContain('animation: none')
  })

  it('吃子 220ms 淡出与悬停音效接入', () => {
    expect(source).toContain('xq-capture-fade')
    expect(source).toContain('animation: xq-capture-fade 220ms ease forwards')
    expect(source).toContain("playXqSfx('xq.hover')")
    expect(source).toContain('setTimeout(() => setFading([]), 220)')
    expect(source).toContain('.xq-capture-fade { animation: none; opacity: 0; }')
  })
})
