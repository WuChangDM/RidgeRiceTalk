import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gomokuResultView, type GomokuResultInput } from '../renderer/components/games/gomoku/gomokuResult'

const root = process.cwd()
const source = readFileSync(resolve(root, 'src/renderer/components/games/GomokuGame.tsx'), 'utf8')
const css = readFileSync(resolve(root, 'src/renderer/styles.css'), 'utf8')

const base: GomokuResultInput = {
  winner: 'black',
  isLocal: true,
  myColor: null,
  userId: 'u1',
  moves: 31,
  resign: false,
}

describe('gomokuResult（批次 D 终局结算）', () => {
  it('无胜负时不渲染面板', () => {
    expect(gomokuResultView({ ...base, winner: null })).toBeNull()
    expect(gomokuResultView({ ...base, winner: '' })).toBeNull()
  })

  it('本机黑棋五连：黑棋获胜 + 五连 + 手数', () => {
    const view = gomokuResultView(base)!
    expect(view.side).toBe('win')
    expect(view.title).toBe('黑棋获胜')
    expect(view.reasonLabel).toBe('五连')
    expect(view.detail).toBe('共 31 手')
  })

  it('本机白棋获胜与认输原因', () => {
    const win = gomokuResultView({ ...base, winner: 'white' })!
    expect(win.title).toBe('白棋获胜')
    const resign = gomokuResultView({ ...base, winner: 'white', resign: true })!
    expect(resign.reasonLabel).toBe('认输')
  })

  it('满盘和棋为平局', () => {
    const view = gomokuResultView({ ...base, winner: 'draw' })!
    expect(view.side).toBe('draw')
    expect(view.title).toBe('平局')
    expect(view.reasonLabel).toBe('满盘和棋')
  })

  it('联机按 winner===userId 判定你赢了/你输了', () => {
    const win = gomokuResultView({ ...base, isLocal: false, winner: 'u1' })!
    expect(win.side).toBe('win')
    expect(win.title).toBe('你赢了')
    const lose = gomokuResultView({ ...base, isLocal: false, winner: 'u2' })!
    expect(lose.side).toBe('lose')
    expect(lose.title).toBe('你输了')
  })

  it('组件渲染终局面板并限制房主重开', () => {
    expect(source).toContain('data-testid="gomoku-result"')
    expect(source).toContain('data-testid="gomoku-result-title"')
    expect(source).toContain('data-testid="gomoku-result-detail"')
    expect(source).toContain('data-testid="gomoku-result-restart"')
    expect(source).toContain('data-testid="gomoku-result-dismiss"')
    expect(source).toContain('disabled={!isHost}')
    expect(source).toContain('联机对局仅房主可发起「再来一局」')
    expect(source).toContain('data-testid="gomoku-undo"')
    expect(source).toContain('data-testid="gomoku-resign"')
    expect(source).toContain('setLocalHistory((h) => [...h, activeState])')
    // 1.9.4 task-122：联机棋类接入悔棋/求和/认输，按钮可用性改由 availability 判定
    // （服务端语义：只有上一手落子方可悔棋、每局最多 3 次、有挂起请求时置灰）。
    expect(source).toContain('data-testid="gomoku-draw"')
    expect(source).toContain('controls.availability.undo')
    expect(source).toContain('controls.availability.resign')
  })

  it('CSS 提供胜负配色与 reduced-motion 关闭', () => {
    expect(css).toContain('.gomoku-result.is-lose')
    expect(css).toContain('.gomoku-result.is-draw')
    const blocks = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\}/g)].map((m) => m[0])
    const resultBlock = blocks.find((block) => block.includes('.gomoku-result'))
    expect(resultBlock).toBeTruthy()
    expect(resultBlock).toContain('animation: none')
  })

  it('落子入场为 140ms transform/opacity 动画并可由 reduced-motion 关闭', () => {
    expect(css).toContain('@keyframes gomoku-stone-drop')
    expect(css).toContain('.gomoku-stone {')
    expect(css).toContain('animation: gomoku-stone-drop 140ms')
    const blocks = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\}/g)].map((m) => m[0])
    const stoneBlock = blocks.find((block) => block.includes('.gomoku-stone { animation: none !important; }'))
    expect(stoneBlock).toBeTruthy()
  })
})
