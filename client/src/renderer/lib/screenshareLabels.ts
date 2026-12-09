/**
 * task-53（P1 体验修复）：屏幕共享面板文案纯函数。
 *
 * 背景：共享端横幅曾渲染出 `1080p30 @ --fps`（`screenshareFrameRate` 为 null 时
 * 由调用方兜底成字符串 '--'），观看数写成 `1/50 观看` 容易被读成「第 1 个/共 50 个」。
 * 这里把两处文案集中成纯函数，便于单测固定预期，避免 UI 里散落三元表达式。
 */

export interface ShareMetaInput {
  /** 真实画质档位（如 1080p30）；未开共享时为 null */
  quality: string | null
  /** 服务端/轨上回报的帧率；共享端在采集未上报时为 null */
  frameRate: number | null | undefined
  /** 当前端是否为共享发起方 */
  isSharer: boolean
}

/**
 * 共享横幅文案：
 * - 共享端：帧率未知时显示「1080p30 · 发送中」（不再出现 '--'），已知则「1080p30 @ 30fps」
 * - 观看端：帧率未知时只显示画质档位，已知才带帧率
 * - 未开共享返回 null（调用方不渲染）
 */
export function formatShareMeta({ quality, frameRate, isSharer }: ShareMetaInput): string | null {
  if (!quality) return null
  if (frameRate != null && Number.isFinite(frameRate) && frameRate > 0) {
    return `${quality} @ ${Math.round(frameRate)}fps`
  }
  return isSharer ? `${quality} · 发送中` : quality
}

/** 观看数文案：`观看者 1/50`，人数缺失时返回 null */
export function formatViewerCount(count: number | null | undefined, max: number | null | undefined): string | null {
  if (count == null || !Number.isFinite(count)) return null
  if (max != null && Number.isFinite(max) && max > 0) return `观看者 ${count}/${max}`
  return `观看者 ${count}`
}

/**
 * T-P3A-03：观看端「暂停/恢复视频」按钮态纯函数。
 * 旧「画质 1440p30 / 流畅 720p60」双轨按钮组已移除（单轨时代标签与实流不符），
 * 替换为手动开关（驱动 setSubscribed 退订/重订，与视口/隐藏策略正交合并）。
 * 返回 aria-pressed 与文案/提示，供 VoiceRoom ss-bottom-bar 按钮渲染。
 */
export interface VideoPauseButtonState {
  /** 当前手动暂停态（true = 已暂停，按钮显示「恢复视频」） */
  videoPaused: boolean
}

export function formatVideoPauseButton({ videoPaused }: VideoPauseButtonState): {
  pressed: boolean
  label: string
  title: string
} {
  return videoPaused
    ? { pressed: true, label: '恢复视频', title: '重新订阅共享视频（音频不受影响）' }
    : { pressed: false, label: '暂停视频', title: '暂停拉取共享视频以省带宽（音频不受影响）' }
}
