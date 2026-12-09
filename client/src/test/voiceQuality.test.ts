import { describe, it, expect } from 'vitest'
import {
  resolveAudioBitrate,
  DEFAULT_AUDIO_BITRATE,
} from '@lib/voiceQuality'

// C 档语音音质档：档位映射与「频道覆盖全局」优先级（@lib/voiceQuality 纯逻辑）。
// 映射口径：频道 fluent→32k / standard→64k / high→96k / ultra→128k；
// 全局 auto→跟随频道（无频道数据兜底 64k）/ high→96k / ultra→128k。

describe('voiceQuality / resolveAudioBitrate', () => {
  it('频道档位覆盖全局档位（优先级最高）', () => {
    // 频道 fluent（32k）即使用户全局选极清也以频道为准
    expect(resolveAudioBitrate('ultra', 'fluent')).toBe(32_000)
    expect(resolveAudioBitrate('high', 'standard')).toBe(64_000)
    expect(resolveAudioBitrate('auto', 'ultra')).toBe(128_000)
    expect(resolveAudioBitrate('high', 'high')).toBe(96_000)
  })

  it('频道数据缺失/非法时回落全局档位', () => {
    expect(resolveAudioBitrate('auto', undefined)).toBe(DEFAULT_AUDIO_BITRATE)
    expect(resolveAudioBitrate('auto', '')).toBe(DEFAULT_AUDIO_BITRATE)
    expect(resolveAudioBitrate('auto', 'bogus')).toBe(DEFAULT_AUDIO_BITRATE)
    expect(resolveAudioBitrate('high', undefined)).toBe(96_000)
    expect(resolveAudioBitrate('ultra', undefined)).toBe(128_000)
    expect(resolveAudioBitrate('ultra', 'not-a-quality')).toBe(128_000)
  })

  it('默认（auto + 无频道数据）= 64k', () => {
    expect(resolveAudioBitrate('auto', null)).toBe(64_000)
  })

  it('频道四档枚举完整映射', () => {
    expect(resolveAudioBitrate('auto', 'fluent')).toBe(32_000)
    expect(resolveAudioBitrate('auto', 'standard')).toBe(64_000)
    expect(resolveAudioBitrate('auto', 'high')).toBe(96_000)
    expect(resolveAudioBitrate('auto', 'ultra')).toBe(128_000)
  })
})
