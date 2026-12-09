// 1.9.6-C1：五子棋棋子资产（task-91 `boards/gomoku`）存在性 + URL 映射锁定。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  GOMOKU_STONE_ART_RATIO,
  GOMOKU_STONE_ASSET_FILES,
  GOMOKU_STONE_DRAW_SCALE,
  gomokuStoneAssetName,
  gomokuStoneSvgUrl,
} from '../renderer/components/games/gomoku/gomokuStones'

const ROOT = process.cwd()
const ASSET_DIR = join(ROOT, 'src/renderer/assets/games/boards/gomoku')

describe('五子棋棋子资产', () => {
  it('black/white 两个 SVG 存在且非空（>300B）', () => {
    expect([...GOMOKU_STONE_ASSET_FILES]).toEqual(['black.svg', 'white.svg'])
    for (const file of GOMOKU_STONE_ASSET_FILES) {
      const svg = readFileSync(join(ASSET_DIR, file), 'utf8')
      expect(svg).toContain('<svg')
      expect(Buffer.byteLength(svg)).toBeGreaterThan(300)
    }
  })

  it('颜色 → 资产名映射唯一', () => {
    expect(gomokuStoneAssetName('black')).toBe('black.svg')
    expect(gomokuStoneAssetName('white')).toBe('white.svg')
    expect(new Set(GOMOKU_STONE_ASSET_FILES).size).toBe(GOMOKU_STONE_ASSET_FILES.length)
  })

  it('构建后可解析出非内联的棋子 URL（?url&no-inline 防止被内联成 data URI）', () => {
    const black = gomokuStoneSvgUrl('black')
    const white = gomokuStoneSvgUrl('white')
    expect(black).toBeTruthy()
    expect(white).toBeTruthy()
    expect(black).not.toBe(white)
    for (const url of [black!, white!]) {
      // 形如 `/src/renderer/assets/games/boards/gomoku/black.svg?no-inline`
      expect(url).toMatch(/gomoku\/(black|white)\.svg\?no-inline$/)
      expect(url.startsWith('data:')).toBe(false)
    }
  })

  it('贴图尺寸按资产内圆占比放大（棋子直径与渐变圆一致，不缩水）', () => {
    // 48 画布内 r=21 → 圆直径 42，占画布 0.875；绘制尺寸 = 目标直径 / 0.875
    expect(GOMOKU_STONE_ART_RATIO).toBeCloseTo(42 / 48, 6)
    expect(GOMOKU_STONE_DRAW_SCALE).toBeCloseTo(1 / GOMOKU_STONE_ART_RATIO, 6)
    expect(GOMOKU_STONE_DRAW_SCALE).toBeCloseTo(48 / 42, 6)
  })
})
