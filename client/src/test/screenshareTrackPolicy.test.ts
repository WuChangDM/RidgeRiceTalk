import { describe, expect, it } from 'vitest'
import {
  decideTrackSubscription,
  screenshareSubscribeEnabled,
  LEGACY_MOTION_TRACK_NAME,
  SINGLE_TRACK_NAME,
  MOTION_TRACK_NAME,
  SCREENSHARE_VIEWPORT_MIN_WIDTH_PX,
  desiredScreenshareTrackName,
  resolveDesiredTrack,
  emptyTrackAvailability,
  switchTimedOut,
  MANUAL_OVERRIDE_MS,
  SWITCH_CONFIRM_TIMEOUT_MS,
} from '@lib/screenshareTrackPolicy'

// T-P3A-01：单轨订阅策略纯函数。
// 黑屏断点回放：发布侧单轨化后 screen-smooth 不存在，smooth 偏好下旧过滤逻辑把唯一
// 实流 screen-quality 拦在 handleTrackSubscribed 之外（return 不 attach），观看端黑屏。
// 修复后：screen-quality 双模式恒订阅；screen-smooth 恒退订（防御）；空名放行；其他忽略。
describe('decideTrackSubscription（T-P3A-01 单轨策略）', () => {
  it('单轨 screen-quality：quality 偏好（订阅开）→ subscribe', () => {
    expect(decideTrackSubscription({ trackName: SINGLE_TRACK_NAME, subscribeEnabled: true })).toBe('subscribe')
  })

  it('单轨 screen-quality：smooth 偏好（订阅开）→ 仍 subscribe（黑屏断点修复本体）', () => {
    // 修复前：smooth 模式 wantTrackName='screen-smooth'，screen-quality 被过滤 return；
    // 修复后：单轨实流恒订阅，模式偏好不再驱动 trackName 过滤。
    expect(decideTrackSubscription({ trackName: SINGLE_TRACK_NAME, subscribeEnabled: true })).toBe('subscribe')
  })

  it('单轨 screen-quality：订阅关 → unsubscribe（视口降级/隐藏退订将复用）', () => {
    expect(decideTrackSubscription({ trackName: SINGLE_TRACK_NAME, subscribeEnabled: false })).toBe('unsubscribe')
  })

  it('空 trackName（Chromium 回退路径）→ 照订阅开关放行', () => {
    expect(decideTrackSubscription({ trackName: '', subscribeEnabled: true })).toBe('subscribe')
    expect(decideTrackSubscription({ trackName: undefined, subscribeEnabled: false })).toBe('unsubscribe')
  })

  it('screen-smooth 由调用方按期望轨决定（T-P3A-01 恒退订 → T-P3B-09 对称处理）', () => {
    // T-P3A-01 单轨时代：smooth 恒 unsubscribe（防御性收敛）。T-P3B-09 动态双轨
    // 恢复后策略函数不再恒退订——期望与否由调用方（voiceStore 统一评估入口）
    // 收敛后以 subscribeEnabled 传入；此处断言随语义演进更新（历史口径见 git）。
    expect(decideTrackSubscription({ trackName: LEGACY_MOTION_TRACK_NAME, subscribeEnabled: true })).toBe('subscribe')
    expect(decideTrackSubscription({ trackName: LEGACY_MOTION_TRACK_NAME, subscribeEnabled: false })).toBe('unsubscribe')
  })

  // T-P3B-09 双轨语义：screen-smooth 由调用方按「是否期望轨」决定 subscribeEnabled，
  // 策略函数本身不再恒退订——quality/smooth 对称处理。
  it('T-P3B-09：screen-smooth 作为期望轨 → subscribe；非期望轨 → unsubscribe', () => {
    expect(decideTrackSubscription({ trackName: MOTION_TRACK_NAME, subscribeEnabled: true })).toBe('subscribe')
    expect(decideTrackSubscription({ trackName: MOTION_TRACK_NAME, subscribeEnabled: false })).toBe('unsubscribe')
    expect(MOTION_TRACK_NAME).toBe('screen-smooth')
  })

  it('非屏幕共享 trackName → ignore（调用方不动它）', () => {
    expect(decideTrackSubscription({ trackName: 'camera', subscribeEnabled: true })).toBe('ignore')
    expect(decideTrackSubscription({ trackName: 'bot-tts', subscribeEnabled: false })).toBe('ignore')
  })
})

// T-P3A-02 → T-P3B-09：视口自适应合并态。T-P3A-02 时代视口宽是订阅总开关判定因子
//（<960 整轨退订，单轨无 simulcast setVideoQuality 无效）；T-P3B-09 动态双轨恢复后
// 视口只决定期望轨（desiredScreenshareTrackName），smooth 缺失降级 quality 不退订
//（resolveDesiredTrack）——subscribeEnabled 收敛为「隐藏/手动暂停的否定因子」，
// viewportWidthPx 参数保留向后兼容但忽略（历史口径见 git）。
describe('screenshareSubscribeEnabled（T-P3B-09 隐藏/暂停收敛态）', () => {
  it('页面可见 → 可订阅（宽窄视口都订——选轨交给 desired/resolve，不再整轨退订）', () => {
    expect(screenshareSubscribeEnabled({ viewportWidthPx: SCREENSHARE_VIEWPORT_MIN_WIDTH_PX, pageHidden: false })).toBe(true)
    expect(screenshareSubscribeEnabled({ viewportWidthPx: 1920, pageHidden: false })).toBe(true)
    expect(screenshareSubscribeEnabled({ viewportWidthPx: SCREENSHARE_VIEWPORT_MIN_WIDTH_PX - 1, pageHidden: false })).toBe(true)
    expect(screenshareSubscribeEnabled({ viewportWidthPx: 0, pageHidden: false })).toBe(true)
  })

  it('页面隐藏 → 恒退订（宽视口也不订；不是 video.pause）', () => {
    expect(screenshareSubscribeEnabled({ viewportWidthPx: 1920, pageHidden: true })).toBe(false)
    expect(screenshareSubscribeEnabled({ viewportWidthPx: 500, pageHidden: true })).toBe(false)
  })

  it('视口未测量（null）且可见 → 按可订阅处理（T-P3A-01 语义不变）', () => {
    expect(screenshareSubscribeEnabled({ viewportWidthPx: null, pageHidden: false })).toBe(true)
  })

  it('T-P3B-09 语义组合：页面可见且 <960 → screen-quality 得 subscribe（降级续订不黑屏）', () => {
    const subscribeEnabled = screenshareSubscribeEnabled({ viewportWidthPx: 800, pageHidden: false })
    expect(decideTrackSubscription({ trackName: SINGLE_TRACK_NAME, subscribeEnabled })).toBe('subscribe')
  })

  it('合并态与单轨决策组合：页面隐藏 → screen-quality 得 unsubscribe；恢复可见 → subscribe', () => {
    const hidden = screenshareSubscribeEnabled({ viewportWidthPx: 1600, pageHidden: true })
    expect(decideTrackSubscription({ trackName: SINGLE_TRACK_NAME, subscribeEnabled: hidden })).toBe('unsubscribe')
    const visible = screenshareSubscribeEnabled({ viewportWidthPx: 1600, pageHidden: false })
    expect(decideTrackSubscription({ trackName: SINGLE_TRACK_NAME, subscribeEnabled: visible })).toBe('subscribe')
  })

  it('合并态为 false 时 screen-smooth 也 unsubscribe（隐藏/暂停下任何视频轨都退）', () => {
    const subscribeEnabled = screenshareSubscribeEnabled({ viewportWidthPx: 400, pageHidden: true })
    expect(decideTrackSubscription({ trackName: LEGACY_MOTION_TRACK_NAME, subscribeEnabled })).toBe('unsubscribe')
    expect(decideTrackSubscription({ trackName: SINGLE_TRACK_NAME, subscribeEnabled })).toBe('unsubscribe')
  })

  // T-P3A-03：手动暂停开关并入合并态（与隐藏正交，任一退订因素即整体退订）
  it('手动暂停（manualVideoPaused）→ 即使可见也退订', () => {
    expect(screenshareSubscribeEnabled({ viewportWidthPx: 1920, pageHidden: false, manualVideoPaused: true })).toBe(false)
  })

  it('手动暂停后恢复（manualVideoPaused=false）→ 重订', () => {
    expect(screenshareSubscribeEnabled({ viewportWidthPx: 1920, pageHidden: false, manualVideoPaused: false })).toBe(true)
  })

  it('manualVideoPaused 缺省（undefined）→ 行为与显式 false 一致（向后兼容）', () => {
    expect(screenshareSubscribeEnabled({ viewportWidthPx: 1000, pageHidden: false })).toBe(true)
    expect(screenshareSubscribeEnabled({ viewportWidthPx: 1000, pageHidden: false, manualVideoPaused: undefined })).toBe(true)
  })
})

// T-P3B-09：动态双轨选轨纯函数。
describe('desiredScreenshareTrackName（T-P3B-09 视口选轨）', () => {
  it('视口宽 <960 → 期望 smooth（motion 轨 1280x720）', () => {
    expect(desiredScreenshareTrackName(SCREENSHARE_VIEWPORT_MIN_WIDTH_PX - 1)).toBe(MOTION_TRACK_NAME)
    expect(desiredScreenshareTrackName(0)).toBe(MOTION_TRACK_NAME)
  })

  it('视口宽 ≥960 → 期望 quality', () => {
    expect(desiredScreenshareTrackName(SCREENSHARE_VIEWPORT_MIN_WIDTH_PX)).toBe(SINGLE_TRACK_NAME)
    expect(desiredScreenshareTrackName(1920)).toBe(SINGLE_TRACK_NAME)
  })

  it('视口未测量（null）→ 期望 quality（不改变 T-P3A-01 初始语义）', () => {
    expect(desiredScreenshareTrackName(null)).toBe(SINGLE_TRACK_NAME)
  })
})

describe('resolveDesiredTrack（T-P3B-09 smooth 降级）', () => {
  it('期望 smooth 且 motion 轨在线 → 保持 smooth', () => {
    expect(resolveDesiredTrack({ desired: MOTION_TRACK_NAME, smoothAvailable: true })).toBe(MOTION_TRACK_NAME)
  })

  it('期望 smooth 但 motion 轨未开 → 自动降级 quality（不黑屏）', () => {
    expect(resolveDesiredTrack({ desired: MOTION_TRACK_NAME, smoothAvailable: false })).toBe(SINGLE_TRACK_NAME)
  })

  it('期望 quality 恒 quality（quality 轨是共享存在标志）', () => {
    expect(resolveDesiredTrack({ desired: SINGLE_TRACK_NAME, smoothAvailable: false })).toBe(SINGLE_TRACK_NAME)
    expect(resolveDesiredTrack({ desired: SINGLE_TRACK_NAME, smoothAvailable: true })).toBe(SINGLE_TRACK_NAME)
  })

  it('emptyTrackAvailability 初始两轨全 false', () => {
    expect(emptyTrackAvailability()).toEqual({ quality: false, smooth: false })
  })
})

describe('switchTimedOut（T-P3B-09 无缝切轨超时判定）', () => {
  const T0 = 1_000_000

  it('切换中且超时 → 需要兜底回退', () => {
    expect(switchTimedOut({ phase: 'subscribing-new', startedAt: T0, now: T0 + SWITCH_CONFIRM_TIMEOUT_MS + 1 })).toBe(true)
    expect(switchTimedOut({ phase: 'awaiting-first-frame', startedAt: T0, now: T0 + SWITCH_CONFIRM_TIMEOUT_MS * 2 })).toBe(true)
  })

  it('切换中但未超时 → 不兜底（等首帧）', () => {
    expect(switchTimedOut({ phase: 'subscribing-new', startedAt: T0, now: T0 + SWITCH_CONFIRM_TIMEOUT_MS - 100 })).toBe(false)
    expect(switchTimedOut({ phase: 'awaiting-first-frame', startedAt: T0, now: T0 })).toBe(false)
  })

  it('idle/fallback 态或未记录开始时刻 → 恒不兜底', () => {
    expect(switchTimedOut({ phase: 'idle', startedAt: T0, now: T0 + 999_999 })).toBe(false)
    expect(switchTimedOut({ phase: 'fallback', startedAt: T0, now: T0 + 999_999 })).toBe(false)
    expect(switchTimedOut({ phase: 'subscribing-new', startedAt: null, now: T0 + 999_999 })).toBe(false)
  })

  it('手动覆盖窗口常量 = 60s、切轨超时常量 = 2s（卡面口径）', () => {
    expect(MANUAL_OVERRIDE_MS).toBe(60_000)
    expect(SWITCH_CONFIRM_TIMEOUT_MS).toBe(2_000)
  })
})
