// C 档「语音音质档」（DES-20261002-01 §5）：全局档位 + 频道档位覆盖的码率解析。
//
// livekit-client 2.19.0 已无 audioBitrate 字段（旧版遗留名），正确路径是
// RoomOptions.publishDefaults.audioPreset.maxBitrate（类型源 node_modules/livekit-client/src/room/track/options.ts：
//   interface AudioPreset { maxBitrate: number; priority?: RTCPriorityType }
//   AudioPresets.musicStereo=64k / musicHighQuality=96k / musicHighQualityStereo=128k）。
// Room 构造时对 publishDefaults 做 {...默认, ...传入} 浅合并，只传 audioPreset 不影响其余默认。
//
// 两层口径（优先级：频道档位 > 全局档位 > 默认 64k）：
//   * 频道档位 voiceQuality：服务端权威（POST /channels 落库 voice_quality，
//     GET /channels 回传 JSON 字段 voiceQuality），枚举 fluent/standard/high/ultra，
//     创建时默认 standard——正常情况下频道总带档位；
//   * 全局档位 audioQuality：本端偏好，'auto'（跟随频道，默认）/'high'/'ultra'，
//     仅当频道数据缺失（老服务端/异常数据）时兜底生效。
// 映射为自定义（服务端未定义各档码率），对齐任务给定档位并覆盖频道四档：
//   fluent→32k、standard→64k、high→96k、ultra→128k。

export type GlobalAudioQuality = 'auto' | 'high' | 'ultra'

// U20 批次类型正式化：档位枚举单一真源为 @shared/types 的 VoiceQuality
// （web/shared 与 win/src/shared 同步产物），此处别名导出保持既有引用兼容。
export type { VoiceQuality as ChannelAudioQuality } from '../../shared/types'

import type { VoiceQuality } from '../../shared/types'

export const GLOBAL_AUDIO_QUALITY_OPTIONS: { value: GlobalAudioQuality; label: string }[] = [
  { value: 'auto', label: '自动（64kbps，跟随频道）' },
  { value: 'high', label: '高（96kbps）' },
  { value: 'ultra', label: '极清（128kbps）' },
]

export const DEFAULT_GLOBAL_AUDIO_QUALITY: GlobalAudioQuality = 'auto'

/** 默认码率：自动档 / 无频道数据时的兜底。 */
export const DEFAULT_AUDIO_BITRATE = 64_000

/** 频道档位 → 最大码率（bps）。 */
export const CHANNEL_QUALITY_BITRATE: Record<VoiceQuality, number> = {
  fluent: 32_000,
  standard: 64_000,
  high: 96_000,
  ultra: 128_000,
}

/** 全局档位 → 码率（auto 不直接使用，见 resolveAudioBitrate）。 */
const GLOBAL_QUALITY_BITRATE: Record<Exclude<GlobalAudioQuality, 'auto'>, number> = {
  high: 96_000,
  ultra: 128_000,
}

/**
 * 解析本次 join 应使用的最大音频码率（bps）。
 * 优先级：频道 voiceQuality（有效枚举值）> 全局档位 > DEFAULT_AUDIO_BITRATE。
 *
 * 入参保持 string 宽口径：channelQuality 来自网络 JSON（GET /channels），
 * 老服务端/异常数据可能返回任意字符串，运行时白名单校验必须保留——
 * TS 类型（VoiceQuality）只在编译期约束字段声明，不约束运行时值。
 *
 * @param globalQuality 全局音质档（voiceStore.audioQuality）
 * @param channelQuality 频道对象上的 voiceQuality 原始值（可能 undefined/空/非法值）
 */
export function resolveAudioBitrate(
  globalQuality: GlobalAudioQuality,
  channelQuality: string | undefined | null,
): number {
  if (
    channelQuality === 'fluent' ||
    channelQuality === 'standard' ||
    channelQuality === 'high' ||
    channelQuality === 'ultra'
  ) {
    return CHANNEL_QUALITY_BITRATE[channelQuality]
  }
  if (globalQuality !== 'auto') return GLOBAL_QUALITY_BITRATE[globalQuality]
  return DEFAULT_AUDIO_BITRATE
}
