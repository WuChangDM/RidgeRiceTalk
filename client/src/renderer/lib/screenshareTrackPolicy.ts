/**
 * T-P3A-01（P3-a 跨端接线）→ T-P3B-09（P3-b 动态双轨）：观看端屏幕共享订阅策略纯函数。
 *
 * 背景：发布侧自 P3-2 起单轨化——原生模块只发布一条 `screen-quality` PreEncoded 轨
 * （publish.rs 起始注释），旧的 `screen-smooth` 运动轨不存在。而 voiceStore 观看端
 * 仍按「画质/流畅」双模式对 trackName 过滤（旧双轨口径），smooth 偏好下唯一实流
 * screen-quality 被 handleTrackSubscribed 的 wantTrackName 过滤拦掉——单轨化后的
 * 黑屏断点本体。T-P3B-07/08 动态双轨恢复后，本模块升级为双轨语义：
 * - 发布侧可按需发布 `screen-smooth`（1280x720@60 运动轨，setSmoothTrackEnabled）；
 * - 观看端按视口宽选期望轨（<960 期望 smooth 小分辨率省下行，≥960 期望 quality），
 *   无缝切换 = 先订新轨、首帧到再退旧轨（voiceStore 编排，2s 超时兜底）；
 * - 期望 smooth 而发布端未开 motion 轨时自动降级 quality（轨可用性来自
 *   TrackPublished/Unpublished 维护的 trackAvailability 集合）。
 *
 * 职责：把「轨道取舍」集中为纯函数，输入 trackName + 当前订阅开关态，输出三态决策，
 * voiceStore 的 6 处调用点（C3 入会同步/C2 模式切换/视口策略/页面隐藏/手动暂停/
 * TrackSubscribed 过滤/TrackPublished 退订）统一走本函数，避免散落 if 双轨过滤口径
 * 不一致（P3-a 修复前 4 处口径漂移正是黑屏根因）。
 */

/** 原生管线唯一实流轨（发布侧 publish.rs 固定单轨名，quality=共享原始分辨率档） */
export const SINGLE_TRACK_NAME = 'screen-quality'

/** 动态双轨的运动轨名（T-P3B-08 发布侧 setSmoothTrackEnabled(true) 时按需发布） */
export const MOTION_TRACK_NAME = 'screen-smooth'

/** 旧双轨时代的运动轨名（T-P3B-09 起语义升级为 MOTION_TRACK_NAME；旧名保留供迁移） */
export const LEGACY_MOTION_TRACK_NAME = MOTION_TRACK_NAME

/**
 * T-P3A-02：视口选轨阈值（观看容器显示宽 px）。T-P3A-02 时代 <960 对 ScreenShare
 * 视频轨整轨退订；T-P3B-09 动态双轨恢复后 <960 只决定期望轨为 screen-smooth
 * （desiredScreenshareTrackName），≥960 期望 screen-quality。960 为 P3 调研 §5
 * 最小可看宽口径，纯常量便于单测引用与阈值调整。
 */
export const SCREENSHARE_VIEWPORT_MIN_WIDTH_PX = 960

/**
 * 共享视频「订阅总开关」合并态。
 * T-P3A-02 时代 = 视口宽 × 页面可见性（<960 整轨退订）；T-P3A-03 并入手动暂停；
 * T-P3B-09 起视口退出总开关判定（改由 desiredScreenshareTrackName 选轨 +
 * resolveDesiredTrack 降级，小视口不再黑屏），收敛为「页面隐藏 / 手动暂停」的
 * 否定因子——任一为真即整体退订（音频轨除外，调用方豁免）。事件驱动调用点
 * （入会同步/TrackPublished/TrackSubscribed）与策略 action 统一经此取值。
 */
export function screenshareSubscribeEnabled(input: {
  /**
   * T-P3A-02 时代是订阅总开关的判定因子（<960 整轨退订）；T-P3B-09 起废弃——
   * 视口只决定期望轨（desiredScreenshareTrackName），发布端 motion 轨未开时由
   * resolveDesiredTrack 降级 quality 继续订阅（不黑屏）。参数保留向后兼容，忽略。
   */
  viewportWidthPx?: number | null
  pageHidden: boolean
  manualVideoPaused?: boolean
}): boolean {
  if (input.pageHidden) return false
  if (input.manualVideoPaused) return false
  return true
}

/** 订阅决策三态 */
export type TrackSubscriptionDecision = 'subscribe' | 'unsubscribe' | 'ignore'

export interface TrackPolicyInput {
  /** 待判定的 ScreenShare 视频轨 trackName（Chromium 回退路径发布时可能为空串） */
  trackName: string | null | undefined
  /**
   * 当前观看端是否还开着「订阅屏幕共享」总开关。
   * false 时任何 screen-quality 轨都应退订（如 T-P3A-02 的视口 <960 降级/页面隐藏退订
   * 将复用本函数，而不是各自再写一份 trackName 判断）。
   */
  subscribeEnabled: boolean
}

/**
 * 订阅策略（T-P3A-01 单轨 → T-P3B-09 双轨语义）：
 * - trackName === 'screen-quality' → subscribeEnabled 决定 subscribe/unsubscribe
 * - trackName 为空（Chromium 回退单轨无名字）→ subscribeEnabled 决定，照旧放行
 * - trackName === 'screen-smooth'（T-P3B-08 发布侧按需发布的 motion 轨）→
 *   由 subscribeEnabled 决定——调用方（voiceStore）先用 desiredScreenshareTrackName +
 *   resolveDesiredTrack 收敛出「实际应订轨」，只对期望轨置 subscribeEnabled=true，
 *   非期望轨 subscribeEnabled=false（无缝切换时旧轨在首帧确认后才退）。
 * - 其他 trackName（非屏幕共享视频轨）→ 'ignore'（调用方不应动它）
 */
export function decideTrackSubscription({ trackName, subscribeEnabled }: TrackPolicyInput): TrackSubscriptionDecision {
  const name = trackName || ''
  if (name === SINGLE_TRACK_NAME) return subscribeEnabled ? 'subscribe' : 'unsubscribe'
  if (name === MOTION_TRACK_NAME) return subscribeEnabled ? 'subscribe' : 'unsubscribe'
  // Chromium 回退路径：旧链路无 trackName 的 ScreenShare 轨照旧放行
  if (!name) return subscribeEnabled ? 'subscribe' : 'unsubscribe'
  return 'ignore'
}

/**
 * T-P3B-09：按视口宽选「期望轨」。
 * - 视口宽 <960：期望 motion 轨（screen-smooth，发布端固定 1280x720，小视口足够且
 *   省下行解码）；
 * - ≥960 或视口未测量（null）：期望 quality 轨（screen-quality）。
 * 期望轨不等于可订轨——发布端可能未开运动轨，调用方需以 trackAvailability 收敛
 * （见 resolveDesiredTrack）。
 */
export function desiredScreenshareTrackName(viewportWidthPx: number | null): string {
  if (viewportWidthPx !== null && viewportWidthPx < SCREENSHARE_VIEWPORT_MIN_WIDTH_PX) return MOTION_TRACK_NAME
  return SINGLE_TRACK_NAME
}

/** 手动选轨覆盖窗口：用户 setScreenShareViewMode 后此时间内自动选轨不覆盖（T-P3B-09 验收④） */
export const MANUAL_OVERRIDE_MS = 60_000

/**
 * T-P3B-09：把「期望轨」收敛为「实际应订轨」。
 * 期望 motion 但发布端未开 motion 轨（trackAvailability.smooth=false）→ 自动降级
 * quality（不黑屏，UI 可提示）；期望 quality 恒可行（quality 轨是共享存在标志）。
 */
export function resolveDesiredTrack(input: {
  desired: string
  smoothAvailable: boolean
}): string {
  if (input.desired === MOTION_TRACK_NAME && !input.smoothAvailable) return SINGLE_TRACK_NAME
  return input.desired
}

/** T-P3B-09：轨可用性记录（voiceStore TrackPublished/Unpublished 维护） */
export interface ScreenshareTrackAvailability {
  quality: boolean
  smooth: boolean
}

export function emptyTrackAvailability(): ScreenshareTrackAvailability {
  return { quality: false, smooth: false }
}

/**
 * T-P3B-09：无缝切换编排的时序判定（纯函数便于单测）。
 * 切轨流程：目标轨 setSubscribed(true) → 等 TrackSubscribed + 首帧
 * （loadeddata/requestVideoFrameCallback）→ 旧轨 setSubscribed(false)；
 * 全程超时 SWITCH_TIMEOUT_MS 未确认 → 回退旧轨订阅并告警。
 */
export const SWITCH_CONFIRM_TIMEOUT_MS = 2_000

export type SwitchPhase = 'idle' | 'subscribing-new' | 'awaiting-first-frame' | 'fallback'

export interface SwitchStateInput {
  phase: SwitchPhase
  /** 切换开始时刻（Date.now()），由调用方传入以便纯函数判定 */
  startedAt: number | null
  now: number
}

/** 超时未确认 → 需要兜底回退（调用方对旧轨 setSubscribed(true) 并告警） */
export function switchTimedOut(s: SwitchStateInput): boolean {
  if (s.phase === 'idle' || s.phase === 'fallback') return false
  if (s.startedAt === null) return false
  return s.now - s.startedAt > SWITCH_CONFIRM_TIMEOUT_MS
}
