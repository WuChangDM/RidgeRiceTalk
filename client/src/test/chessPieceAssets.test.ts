// task-81 批次 A 红线：国际象棋棋子必须使用本仓自绘 SVG，旧第三方棋子目录及其署名文件不得残留。
// 该用例同时守住「全仓源码 0 命中旧素材关键词」，防止后续再被引用回来。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// vitest 以仓库根为 root 运行（jsdom 下 import.meta.url 不是 file: 协议，改用 cwd）
const ROOT = process.cwd()
const SRC = join(ROOT, 'src')
const CHESS_CDN = join(SRC, 'renderer', 'assets', 'games', 'boards', 'chess')
const CHESS_LOCAL = join(SRC, 'renderer', 'components', 'games', 'ChessLocalGame.tsx')

const COLORS = ['w', 'b'] as const
const TYPES = ['k', 'q', 'r', 'b', 'n', 'p'] as const
const PIECE_FILES = COLORS.flatMap((c) => TYPES.map((t) => `${c}-${t}.svg`))

const TEXT_EXT = ['.ts', '.tsx', '.css', '.md', '.json', '.svg', '.html']

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      walk(full, out)
    } else if (TEXT_EXT.some((ext) => full.toLowerCase().endsWith(ext))) {
      out.push(full)
    }
  }
  return out
}

describe('国际象棋棋子资产（task-81 批次 A）', () => {
  it('自绘 12 个 SVG 全部存在且非空', () => {
    for (const file of PIECE_FILES) {
      const full = join(CHESS_CDN, file)
      expect(existsSync(full), `${file} 缺失`).toBe(true)
      expect(statSync(full).size, `${file} 为空`).toBeGreaterThan(200)
    }
    expect(readdirSync(CHESS_CDN).filter((f) => f.endsWith('.svg')).sort()).toEqual([...PIECE_FILES].sort())
  })

  it('旧第三方棋子目录已删除', () => {
    expect(existsSync(join(SRC, 'renderer', 'assets', 'pieces'))).toBe(false)
  })

  it('ChessLocalGame 的 12 条 new URL 指向自绘 SVG，且不再引用旧目录', () => {
    const src = readFileSync(CHESS_LOCAL, 'utf8')
    for (const c of COLORS) {
      for (const t of TYPES) {
        expect(src).toContain(`new URL('../../assets/games/boards/chess/${c}-${t}.svg', import.meta.url).href`)
      }
    }
    expect(src).not.toContain('assets/pieces/')
    // 12 条 URL，不多不少
    expect(src.match(/new URL\('\.\.\/\.\.\/assets\/games\/boards\/chess\//g)?.length).toBe(12)
  })

  it('全仓 src 文本 0 命中旧素材关键词', () => {
    // 拼接构造关键词，避免本测试文件自身被扫描命中
    const legacy = ['cburn' + 'ett', 'CC ' + 'BY-SA', 'CC-' + 'BY-SA']
    const hits: string[] = []
    for (const file of walk(SRC)) {
      const text = readFileSync(file, 'utf8').toLowerCase()
      for (const token of legacy) {
        if (text.includes(token.toLowerCase())) hits.push(`${file} :: ${token}`)
      }
    }
    expect(hits).toEqual([])
  })
})
