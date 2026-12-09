import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import RiichiMahjongGame, { mapRiichiState } from '@components/games/RiichiMahjongGame'
import { isHandSorted, riichiTileSortKey, sortHandTiles } from '@lib/riichiHand'

describe('sortHandTiles（日麻理牌）', () => {
  it('混合花色按 万→筒→索→字 排列', () => {
    expect(sortHandTiles(['1z', '2s', '1p', '1m', '5p'])).toEqual(['1m', '1p', '5p', '2s', '1z'])
  })

  it('同花色按点数升序', () => {
    expect(sortHandTiles(['9m', '1m', '5m', '3m'])).toEqual(['1m', '3m', '5m', '9m'])
  })

  it('字牌按 1z..7z（东南西北白发中）', () => {
    expect(sortHandTiles(['7z', '1z', '5z', '3z', '2z', '4z', '6z'])).toEqual([
      '1z', '2z', '3z', '4z', '5z', '6z', '7z',
    ])
  })

  it('赤宝 0m/0p/0s 当 5 排序且牌码保留（可继续渲染赤色）', () => {
    expect(sortHandTiles(['0p', '4p', '6p', '0m', '3m'])).toEqual(['3m', '0m', '4p', '0p', '6p'])
    expect(sortHandTiles(['0s'])[0]).toBe('0s')
  })

  it('同点重复牌保持相对顺序（稳定排序）', () => {
    const input = ['5m', '0m', '5m']
    expect(sortHandTiles(input)).toEqual(['5m', '0m', '5m'])
  })

  it('不修改入参数组', () => {
    const input = ['9s', '1m', '5z']
    const snapshot = [...input]
    sortHandTiles(input)
    expect(input).toEqual(snapshot)
  })

  it('空数组/单张安全', () => {
    expect(sortHandTiles([])).toEqual([])
    expect(sortHandTiles(undefined as unknown as string[])).toEqual([])
    expect(sortHandTiles(['3z'])).toEqual(['3z'])
  })

  it('未知牌码不抛错并原样保留在末尾', () => {
    const result = sortHandTiles(['zz', '9p', '1m'])
    expect(result.slice(0, 2)).toEqual(['1m', '9p'])
    expect(result[2]).toBe('zz')
  })

  it('isHandSorted 判断与排序键单调', () => {
    expect(isHandSorted(['1m', '2m', '1p'])).toBe(true)
    expect(isHandSorted(['1p', '2m'])).toBe(false)
    expect(riichiTileSortKey('1m')).toBeLessThan(riichiTileSortKey('1p'))
  })
})

describe('渲染：手牌自动排序 + 摸牌独立最右', () => {
  it('乱序手牌按序渲染，摸牌单独在 riichi-hand 之外', () => {
    const raw = {
      players: ['u1', 'u2', 'u3', 'u4'],
      status: 'playing',
      awaiting: [],
      views: [
        {
          seat: 0,
          closed_tiles: ['9s', '5p', '1m', '3z', '0p'],
          drawn: '2z',
          seats: [
            { seat: 0, discards: [], melds: [], score: 25000 },
            { seat: 1, discards: [], melds: [], score: 25000 },
            { seat: 2, discards: [], melds: [], score: 25000 },
            { seat: 3, discards: [], melds: [], score: 25000 },
          ],
          dora_indicators: ['1m'],
          remaining_draws: 69,
          match: { roundWind: 'east', kyoku: 1, honba: 0, riichiSticks: 0 },
        },
      ],
    }
    const state = mapRiichiState(raw as any, { userId: 'u1', playerNames: { u1: '我', u2: '乙', u3: '丙', u4: '丁' } })
    render(<RiichiMahjongGame onExit={() => {}} state={state as any} />)
    const hand = screen.getByTestId('riichi-hand')
    const tiles = [...hand.querySelectorAll('[data-testid^="riichi-hand-tile-"]')]
    expect(tiles.map((el) => el.getAttribute('data-tile'))).toEqual(['1m', '5p', '0p', '9s', '3z'])
    const drawn = screen.getByTestId('riichi-drawn-tile')
    expect(drawn.getAttribute('data-tile')).toBe('2z')
    expect(tiles.some((el) => el === drawn)).toBe(false)
  })
})
