// task-143 B1：象棋棋子刻字面改用自绘 SVG 的资产与映射用例。
// 目的：锁死「14 个资产存在且非空」「7 棋种 × 红黑映射齐全」「盘中 32 子全部可解析」。
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  XIANGQI_PIECE_ASSET_FILES,
  XIANGQI_PIECE_ROLE_FILE,
  xiangqiPieceAssetName,
  xiangqiPieceSvgUrl,
  type XiangqiPieceColor,
  type XiangqiPieceType,
} from '@components/games/xiangqi/xiangqiPieces'
import { XIANGQI_PIECE_DIAMETER } from '@components/games/xiangqi/xiangqiBoard'

// vitest 以仓库根为 root 运行（jsdom 下 import.meta.url 不是 file: 协议，改用 cwd）
const ASSET_DIR = join(process.cwd(), 'src', 'renderer', 'assets', 'games', 'boards', 'xiangqi')
const COLORS: XiangqiPieceColor[] = ['red', 'black']
const TYPES: XiangqiPieceType[] = ['king', 'advisor', 'bishop', 'knight', 'rook', 'cannon', 'pawn']

/** 开局 32 子清单（每色 1 将/2 士/2 象/2 马/2 车/2 炮/5 兵）。 */
const INITIAL_PIECE_COUNTS: Record<XiangqiPieceType, number> = {
  king: 1, advisor: 2, bishop: 2, knight: 2, rook: 2, cannon: 2, pawn: 5,
}

describe('象棋棋子 SVG 资产（task-143 B1）', () => {
  it('14 个自绘 SVG 全部存在且非空', () => {
    expect(XIANGQI_PIECE_ASSET_FILES).toHaveLength(14)
    for (const file of XIANGQI_PIECE_ASSET_FILES) {
      const full = join(ASSET_DIR, file)
      expect(existsSync(full), `${file} 缺失`).toBe(true)
      expect(statSync(full).size, `${file} 为空`).toBeGreaterThan(400)
    }
    const onDisk = readdirSync(ASSET_DIR).filter((f) => f.toLowerCase().endsWith('.svg')).sort()
    expect(onDisk).toEqual([...XIANGQI_PIECE_ASSET_FILES].sort())
  })

  it('7 棋种 × 红黑映射到对应文件名', () => {
    const expected: Record<string, string> = {
      king: 'jiang', advisor: 'shi', bishop: 'xiang', knight: 'ma',
      rook: 'ju', cannon: 'pao', pawn: 'bing',
    }
    expect(XIANGQI_PIECE_ROLE_FILE).toEqual(expected)
    for (const color of COLORS) {
      for (const type of TYPES) {
        const name = xiangqiPieceAssetName(color, type)
        expect(name).toBe(`${color}-${expected[type]}.svg`)
        const url = xiangqiPieceSvgUrl(color, type)
        expect(url, `${color}/${type} 未解析到 URL`).toBeTruthy()
        expect(url).toContain(`xiangqi/${color}-${expected[type]}.svg`)
      }
    }
  })

  it('开局 32 子全部可解析（按色+棋种去重复用 14 资产）', () => {
    let resolved = 0
    for (const color of COLORS) {
      for (const type of TYPES) {
        for (let i = 0; i < INITIAL_PIECE_COUNTS[type]; i += 1) {
          expect(xiangqiPieceSvgUrl(color, type), `${color}/${type}#${i}`).toBeTruthy()
          resolved += 1
        }
      }
    }
    expect(resolved).toBe(32)
    // 32 子去重后只指向 14 个资产
    const distinct = new Set(
      COLORS.flatMap((color) => TYPES.map((type) => xiangqiPieceSvgUrl(color, type))),
    )
    expect(distinct.size).toBe(14)
  })

  it('未知棋种/颜色返回 null（调用方回退系统字体刻字）', () => {
    expect(xiangqiPieceAssetName('red', 'wizard')).toBeNull()
    expect(xiangqiPieceSvgUrl('green', 'king')).toBeNull()
  })

  it('棋子几何口径未变（外径 46px）', () => {
    expect(XIANGQI_PIECE_DIAMETER).toBe(46)
  })
})
