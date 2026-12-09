import { describe, expect, it } from 'vitest'
import { formatShareMeta, formatViewerCount, formatVideoPauseButton } from '@lib/screenshareLabels'

// task-53（P1 体验修复）：屏幕共享横幅/观看数文案回归。
// 实测证据：共享端横幅曾渲染「1080p30 @ --fps」；观看数写成「1/50 观看」易被读成序号。
describe('formatShareMeta', () => {
  it('共享端帧率未知 → 显示「发送中」，不出现 --', () => {
    const text = formatShareMeta({ quality: '1080p30', frameRate: null, isSharer: true })
    expect(text).toBe('1080p30 · 发送中')
    expect(text).not.toContain('--')
  })

  it('共享端帧率已知 → 画质 + 帧率', () => {
    expect(formatShareMeta({ quality: '1080p30', frameRate: 30, isSharer: true })).toBe('1080p30 @ 30fps')
  })

  it('观看端帧率未知 → 只显示画质档位', () => {
    expect(formatShareMeta({ quality: '720p60', frameRate: undefined, isSharer: false })).toBe('720p60')
  })

  it('观看端帧率已知 → 画质 + 帧率', () => {
    expect(formatShareMeta({ quality: '720p60', frameRate: 60, isSharer: false })).toBe('720p60 @ 60fps')
  })

  it('帧率 0 / NaN 视为未知', () => {
    expect(formatShareMeta({ quality: '1080p30', frameRate: 0, isSharer: true })).toBe('1080p30 · 发送中')
    expect(formatShareMeta({ quality: '1080p30', frameRate: Number.NaN, isSharer: false })).toBe('1080p30')
  })

  it('未在共享 → null（调用方不渲染）', () => {
    expect(formatShareMeta({ quality: null, frameRate: 30, isSharer: true })).toBeNull()
  })
})

describe('formatViewerCount', () => {
  it('人数与上限都有 → 「观看者 1/50」', () => {
    expect(formatViewerCount(1, 50)).toBe('观看者 1/50')
  })

  it('0 人也照常显示', () => {
    expect(formatViewerCount(0, 50)).toBe('观看者 0/50')
  })

  it('只有人数 → 「观看者 3」', () => {
    expect(formatViewerCount(3, null)).toBe('观看者 3')
  })

  it('人数未知 → null', () => {
    expect(formatViewerCount(null, 50)).toBeNull()
    expect(formatViewerCount(undefined, undefined)).toBeNull()
  })
})

// T-P3A-03：观看端「暂停/恢复视频」按钮态（替代旧画质/流畅双轨按钮组）。
// 静态走查门槛：VoiceRoom 按钮区不得再出现 1440p30/720p60 硬编码文案。
describe('formatVideoPauseButton（T-P3A-03 手动开关按钮态）', () => {
  it('未暂停 → 「暂停视频」aria-pressed=false', () => {
    expect(formatVideoPauseButton({ videoPaused: false })).toEqual({
      pressed: false,
      label: '暂停视频',
      title: expect.stringContaining('暂停'),
    })
  })

  it('已暂停 → 「恢复视频」aria-pressed=true', () => {
    expect(formatVideoPauseButton({ videoPaused: true })).toEqual({
      pressed: true,
      label: '恢复视频',
      title: expect.stringContaining('重新订阅'),
    })
  })

  it('两态文案都不含旧双轨档位硬编码（1440p30/720p60）', () => {
    for (const videoPaused of [false, true]) {
      const b = formatVideoPauseButton({ videoPaused })
      expect(b.label).not.toMatch(/1440p|720p/)
      expect(b.title).not.toMatch(/1440p|720p/)
    }
  })

  it('两态提示都注明音频不受影响（暂停不退音频轨）', () => {
    expect(formatVideoPauseButton({ videoPaused: false }).title).toContain('音频不受影响')
    expect(formatVideoPauseButton({ videoPaused: true }).title).toContain('音频不受影响')
  })
})
