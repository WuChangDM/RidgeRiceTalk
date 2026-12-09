import { create } from 'zustand'
import { devtools } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import { Room, RoomEvent, Track as LkTrack, DisconnectReason } from 'livekit-client'
import { getVoiceGraphMode, isVoiceGraphEnabled, voiceAudioGraph, VOICE_SPEAKING_RMS_THRESHOLD } from '@lib/voiceAudioGraph'
import type { StartScreenshareOptions } from '@shared/api-core'
import type { VoiceParticipant, VoiceConnectionStatus } from '../types'
import { useAuthStore } from '@stores/auth/authStore'
import { useServerStore } from '@stores/server/serverStore'
import { useUIStore } from '@stores/ui/uiStore'
import {
  getApiBase,
  getVoiceToken,
  joinVoiceChannel as apiJoinVoiceChannel,
  leaveVoiceChannel as apiLeaveVoiceChannel,
  getVoiceParticipants,
  getScreenshareStatus,
  getSoundSettings,
  fetchSoundFile,
  startScreenshare as apiStartScreenshare,
  stopScreenshare as apiStopScreenshare,
  apiPostVoiceMediaStats,
} from '@shared/api-core'
// 2.2.0 删旧线：@lib/nativeAudioProcessor（audio-processor 链路）已移除；
// 原生音频状态统一由 nativeVoiceStatus（NAE 编排器）承载，nativeAudio* 三字段退役。
import { WEB_VOICE_LOCKED_TEXT } from '@lib/configRefresh'
import { buildRelayRtcConfig, type VoiceJoinError, type VoiceJoinErrorKind } from '@lib/voiceJoinErrors'
// C 档音质档：全局档位 + 频道档位覆盖 → publishDefaults.audioPreset.maxBitrate（映射口径见模块注释）
import { resolveAudioBitrate, DEFAULT_GLOBAL_AUDIO_QUALITY, type GlobalAudioQuality } from '@lib/voiceQuality'
import { micVolumeToDb } from '@lib/micGain'
import { isDrawableFrame, seqGate, i420PlaneSlices, i420ToRgba, NaeVideoGlRenderer } from '@lib/naeVideoRing'
// DES-20261007-01 事件提示音（客户端内置音效，与上方服务端音效库的绑定音并存）
import { playEventSound } from '@lib/eventSounds'
import { explainVoiceDisconnect, shouldFlagAdminMuted } from '@lib/voiceAdminState'
import { shouldAutoRejoin, createVoiceRejoinController, type VoiceRejoinState } from '@lib/voiceRejoin'
// T-P3A-01：观看端单轨订阅策略（trackName 取舍统一入口）；T-P3B-09：动态双轨选轨
import {
  decideTrackSubscription,
  screenshareSubscribeEnabled as screenshareSubscribeEnabledOf,
  SCREENSHARE_VIEWPORT_MIN_WIDTH_PX,
  SINGLE_TRACK_NAME,
  MOTION_TRACK_NAME,
  desiredScreenshareTrackName,
  resolveDesiredTrack,
  emptyTrackAvailability,
  switchTimedOut,
  MANUAL_OVERRIDE_MS,
  SWITCH_CONFIRM_TIMEOUT_MS,
  type ScreenshareTrackAvailability,
  type SwitchPhase,
} from '@lib/screenshareTrackPolicy'
import { useChannelStore } from '@stores/channel/channelStore'

/**
 * LiveKit URL 重写
 *
 * 分支 1（localhost 兜底）：
 *   当服务端未配置 RRT_LIVEKIT_URL 环境变量时，cfg.LiveKitURL 默认 ws://localhost:7880
 *   客户端用当前已连接的服务端 host 替换 localhost，端口保持不变（直连 7880）。
 *   历史行为会把 7880 改成 50101（旧 nginx 约定），NAT/EIP 部署下必然连错端口，已移除。
 *
 * 注意：不再对 nginx 代理路径（wss://<host>:50100/livekit）做改写。
 *   HTTPS 部署后，客户端必须通过 Nginx WSS 反代（wss://<host>:50100/livekit）连接 LiveKit，
 *   不能直连 50101（LiveKit 50101 是非 TLS 端口，wss:// 会失败）。
 *   Nginx 负责 TLS 终止并将 /livekit 反代到 http://127.0.0.1:50101。
 *   （与 web/voice/src/utils/livekit.ts 保持一致）
 */
function rewriteLiveKitUrl(livekitUrl: string): string {
  if (!livekitUrl) return livekitUrl

  // localhost 兜底重写分支
  // 当 host 为 localhost 或 127.0.0.1 时，用当前服务端 apiHost 替换
  if (/^wss?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(livekitUrl)) {
    try {
      const apiBase = getApiBase()
      if (!apiBase) return livekitUrl
      const apiHost = new URL(apiBase).hostname
      // 仅当 API host 非 localhost 时执行替换（避免本地开发场景误改）
      if (!apiHost || apiHost === 'localhost' || apiHost === '127.0.0.1') return livekitUrl
      // 替换 host：localhost/127.0.0.1 → apiHost；端口保持（直连部署 7880）
      return livekitUrl.replace(/(localhost|127\.0\.0\.1)/i, apiHost)
    } catch {
      return livekitUrl
    }
  }

  return livekitUrl
}

/**
 * 2.2.0 W3：把浏览器 deviceId 解析成 cpal/WASAPI 设备名（enumerateDevices 的 label）。
 * Rust 采集/渲染按设备名精确匹配；label 不可用（未授权/设备消失）时返回 undefined，
 * 由 Rust 使用系统默认设备（显式传错名字会 NoDevice 失败）。
 */
async function resolveCpalDeviceName(
  deviceId: string | null | undefined,
  kind: 'audioinput' | 'audiooutput',
): Promise<string | undefined> {
  const id = (deviceId ?? '').trim()
  if (!id || id === 'default') return undefined
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    const label = devices.find((d) => d.kind === kind && d.deviceId === id)?.label?.trim()
    return label || undefined
  } catch {
    return undefined
  }
}

// 屏幕共享共享者显示名解析：优先自己（auth 用户 displayName），其次当前频道
// 参与者列表（服务端下发 displayName），最后回退到服务端/参与者原始名。
// LiveKit token 的 name claim 是 username（登录名），不能直接用作展示名。
// 在模块加载后才被调用（useVoiceStore 惰性引用，运行时已初始化）。
function resolveScreenshareOwnerName(userId: string | undefined, fallback: string | undefined): string {
  if (!userId) return fallback || '未知用户'
  const self = useAuthStore.getState().user
  if (self && userId === self.id) return self.displayName || self.username || fallback || '未知用户'
  const st = useVoiceStore.getState()
  const members = (st.voiceChannelId && st.participants[st.voiceChannelId]) || []
  const member = members.find((p) => p.userId === userId)
  return member?.displayName || member?.username || fallback || '未知用户'
}

// T28 原生语音虚身份后缀：{uid}:voice-native（独立连接发布的麦克风轨）。
// 观看端把该身份归一化为真实 uid，A3 按人音量（dataset.identity === uid）
// 与成员列表显示都能直接命中；与屏幕共享 {uid}:share 的剥离规则同型。
export const VOICE_NATIVE_IDENTITY_SUFFIX = ':voice-native'

export function normalizeVirtualIdentity(identity: string): string {
  return identity.endsWith(VOICE_NATIVE_IDENTITY_SUFFIX)
    ? identity.slice(0, -VOICE_NATIVE_IDENTITY_SUFFIX.length)
    : identity
}

/** T28：nativeVoice IPC 桥是否可用（electronAPI.nativeVoice 由 preload 暴露） */
function nativeVoiceApi(): NonNullable<typeof window.electronAPI>['nativeVoice'] | null {
  try {
    return (window as any).electronAPI?.nativeVoice ?? null
  } catch {
    return null
  }
}

/**
 * V-01：主进程 `native-voice:state` 的最小状态形状（main `nativeVoice.ts` healthCheck 在
 * 采集线程停止 / 发布断连时 dispatch runtimeFailure，经此处到达）。
 */
export interface NativeVoiceRuntimeState {
  status?: 'disabled' | 'available' | 'active' | 'failed'
  reason?: string | null
}

/** V-01：主进程 `native-voice:stats` 形状（STATS_INTERVAL_MS=1000 推送，非每帧） */
export interface NativeVoiceRuntimeStats {
  running?: boolean
  connected?: boolean
  droppedChunks?: number
  lastError?: string | null
  /** 2.2.0 W3：下行输出流状态（Rust 独占播放判定；旧产物无字段） */
  renderRunning?: boolean
  renderFrames?: number
}

/**
 * V-01：故障 toast 节流窗口。主进程 healthCheck 每类故障只报一次，但订阅可能被重复
 * 注册（多窗口/重挂载）且 stats 兜底与 state 事件可能同 tick 双触发，故再兜一层。
 */
const NATIVE_RUNTIME_TOAST_THROTTLE_MS = 10_000
let nativeRuntimeFailureToastAt = 0
/** 订阅退订函数（module 级 → initNativeVoiceBridge 幂等，重复调用不会叠加监听） */
let nativeVoiceBridgeOff: (() => void) | null = null

// ===== M7-3（task-57）：设备管理辅助 =====
/** 设备切换失败 toast 时长 */
const VOICE_DEVICE_TOAST_MS = 5000
/** NAE 输入设备切换单次重启超时（M7 设计 §6.2：1–2s 静音，超时回退） */
const VOICE_DEVICE_SWITCH_TIMEOUT_MS = 2000
/** 设备热插拔/电源订阅退订函数（module 级 → initVoiceDeviceManager 幂等） */
let voiceDeviceManagerOff: (() => void) | null = null
/** voice-graph 状态上报节流（≤1 次/秒） */
let lastVoiceGraphReportAt = 0

function withTimeoutMs<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/** 输出设备切换失败码 → 中文提示（M7 设计 §6.1；禁止静默）。 */
export function graphDeviceErrorText(code?: string): string {
  switch (code) {
    case 'SET_SINK_UNSUPPORTED':
      return '当前音频环境不支持切换输出设备'
    case 'CONTEXT_REBUILD_FAILED':
      return '重建音频输出失败'
    case 'DEVICE_BUSY':
      return '输出设备被占用或拒绝访问'
    case 'OUTPUT_DEVICE_NOT_FOUND':
      return '找不到目标输出设备'
    default:
      return '未知错误'
  }
}

/** preload 的 voiceGraph 桥（旧 preload 可能未暴露）。 */
function voiceGraphApi(): any | null {
  try {
    return (window as any).electronAPI?.voiceGraph ?? null
  } catch {
    return null
  }
}

/** M7-3：把播放图状态上报给 main（限频 ≤1 次/秒；桥缺失时静默）。 */
export function reportVoiceGraphStateBestEffort(force = false): void {
  const api = voiceGraphApi()
  if (!api || typeof api.report !== 'function') return
  const now = Date.now()
  if (!force && now - lastVoiceGraphReportAt < 1000) return
  lastVoiceGraphReportAt = now
  try {
    const st = voiceAudioGraph.getState()
    void api.report({
      mode: st.mode,
      running: st.running,
      outputDeviceId: st.outputDeviceId,
      sinkSupported: st.sinkSupported,
      backend: st.mode === 'off' ? 'legacy-elements' : 'web-graph',
    })
  } catch {
    /* 诊断链路失败不影响音频主流程 */
  }
}

/** M7-3：测试专用——退订设备/电源监听并清节流状态（生产不调用）。 */
export function resetVoiceDeviceManagerForTest(): void {
  voiceDeviceManagerOff?.()
  voiceDeviceManagerOff = null
  lastVoiceGraphReportAt = 0
}

/** V-01：测试专用——退订并清空节流状态（生产不调用） */
export function resetNativeVoiceRuntimeForTest(): void {
  nativeVoiceBridgeOff?.()
  nativeVoiceBridgeOff = null
  nativeRuntimeFailureToastAt = 0
  cancelMicOwnershipPoll()
}

/** task-33/J6：异步激活撤麦轮询（250ms × ≤16 次 = 4s；切换/退房/下一次二态调用时取消）。 */
const MIC_OWNERSHIP_POLL_MS = 250
const MIC_OWNERSHIP_POLL_MAX = 16
let micOwnershipPollTimer: ReturnType<typeof setInterval> | null = null
let micOwnershipPollSeq = 0

function cancelMicOwnershipPoll(): void {
  micOwnershipPollSeq += 1
  if (micOwnershipPollTimer) {
    clearInterval(micOwnershipPollTimer)
    micOwnershipPollTimer = null
  }
}

/**
 * task-33（task-27 J6 双发）：按 main 的**实际**引擎态收敛 renderer 主身份麦克风。
 * 热切 on 时 startNaeCapture 返回的 state.running 可能尚未就绪（Rust nae_stats 未刷新），
 * 由 active 状态推送 / 1s stats 兜底调用本函数（幂等）。
 * - running && activeEngine==='nae'（或 activeSource 非空）→ 撤 renderer 麦；
 * - 其余情况**只撤麦不恢复**：2.2.0 W2 删兜底后渲染层 WebRTC 麦克风不再是任何路径的
 *   发麦者，恢复发麦会重新引入「NAE 失败 → 浏览器麦」的旧行为；发麦/停麦由
 *   join 期门控（nativeAudioV2==='off'）。
 * - legacy-native（诊断链路）绝不在此撤麦，避免误伤。
 */
async function enforceMicOwnershipByEngine(
  room: Room | null,
  muted: boolean,
  nvApi: any | null = nativeVoiceApi(),
): Promise<'nae' | 'renderer' | 'skipped'> {
  if (!room || !nvApi || typeof nvApi.getEngineState !== 'function') return 'skipped'
  let st: any
  try {
    const res = await nvApi.getEngineState()
    st = res?.state
  } catch { return 'skipped' }
  if (!st) return 'skipped'
  if (st.running === true) {
    if (st.activeEngine === 'nae' || st.activeSource) {
      try { await room.localParticipant.setMicrophoneEnabled(false) } catch {}
      return 'nae'
    }
    return 'skipped'
  }
  // 未运行：只保证「NAE 未跑时不残留渲染层麦」（防双发），绝不主动开麦。
  // muted 只为保持签名稳定（调用方语义），不再影响分支。
  void muted
  return 'skipped'
}

/**
 * DES-20261007-01 托盘状态机：语音状态 → 托盘图标（渲染层驱动，主进程被动接收）。
 * 本函数只负责语音相关三态：voice（语音中）/ voice-muted（语音中且麦克风静音）/ online（已离开）。
 * unread（未读）由 App 层在未读总数派生处经 traySetUnread 下发；offline（未登录/断连）由 App 层驱动。
 * preload 桥缺失（异常环境）时静默，不影响语音主流程。
 */
function sendTrayState(state: 'online' | 'voice' | 'voice-muted' | 'unread' | 'offline'): void {
  try { (window as any).electronAPI?.traySetState?.(state) } catch { /* 桥缺失时静默 */ }
}

/** M5 D3（task-51）：离开语音的来源。自动重连中仅 `user/kick/server-shutdown/switch/auth` 会取消重连。 */
export type VoiceLeaveOrigin =
  | 'user'
  | 'self'
  | 'kick'
  | 'server-shutdown'
  | 'network'
  | 'switch'
  | 'auth'
  | 'unknown'

export interface VoiceState {
  room: Room | null
  voiceChannelId: string | null
  isInVoiceRoom: boolean
  status: VoiceConnectionStatus
  muted: boolean
  /** H3（task-186）：服务端把本端标为静音（管理员操作），用户本地没按静音键 */
  adminMuted: boolean
  speakerMuted: boolean
  micVolume: number
  spkVolume: number
  // A3 按人独立音量（DES-20261001-01 §四）：userId -> 0-100。只持久化 ≠100 的键（rrt_user_volumes）。
  // 与全局静音（el.muted）正交；实际元素音量 = user%/100 × spkVolume/100（两者共用 el.volume）。
  userVolumes: Record<string, number>
  participants: Record<string, VoiceParticipant[]> // channelId -> participants
  // 房间内有屏幕共享（远端他人共享 OR 本地共享），用于"观看"入口展示
  screenshareActive: boolean
  // 本地正在发起屏幕共享；控制底部"共享屏幕/停止共享"按钮的文案与点击行为（ISSUE-078）
  screenshareSharing: boolean
  screenshareWatching: boolean
  screenShareSourceType: 'screen' | 'window' | 'application' | null
  screenShareQuality: string | null
  screenShareAudio: boolean
  screenShareSuppressVoice: boolean
  screenshareOwnerInfo: { userId: string; username: string } | null
  screenshareFrameRate: number | null
  screenshareViewerCount: number | null
  screenshareMaxViewers: number | null
  // 观看端模式偏好：画质 / 流畅。T-P3A-01 起发布侧单轨（仅 screen-quality 实流），
  // 本字段降级为 UI 偏好标记（T-P3A-02 视口策略 / P3-b 动态双轨选轨时复用），
  // 不再驱动 trackName 过滤。
  screenShareViewMode: 'quality' | 'smooth'
  /**
   * T-P3A-02：观看端共享视口显示宽（px，VoiceRoom ResizeObserver 500ms 防抖上报）。
   * null = 尚未测量（初始默认按订阅处理）。<960 触发整轨退订（单轨无 simulcast，
   * setVideoQuality 无效），≥960 重订。仅影响 ScreenShare 视频轨，音频轨不动。
   */
  screenshareViewportWidth: number | null
  /** T-P3A-02：页面隐藏标记（visibilitychange），hidden 时共享视频退订、可见后按视口宽重订 */
  screensharePageHidden: boolean
  /**
   * T-P3A-03：观看端「暂停视频」手动开关（替代旧画质/流畅双模式按钮组）。
   * true 时共享视频退订（音频轨不动）；与视口/隐藏正交——手动暂停后拉宽窗口
   * 不重订，直到用户点「恢复视频」。进入新一轮观看时重置 false。
   */
  screenshareVideoPaused: boolean
  /**
   * T-P3B-09：房间内 ScreenShare 视频轨可用性（TrackPublished/Unpublished 维护）。
   * quality=screen-quality 在线；smooth=screen-smooth 在线（发布端 setSmoothTrackEnabled
   * 按需发布）。期望轨收敛（resolveDesiredTrack）与 smooth 降级判定依赖本集合。
   */
  screenshareTrackAvailability: ScreenshareTrackAvailability
  /** T-P3A-06：发布端切档过渡态（switchScreenshareProfile 置位；UI 禁用档位按钮组）。 */
  screenShareSwitching: boolean
  /**
   * T-P3B-09：用户手动选轨覆盖截止时刻（Date.now()）。setScreenShareViewMode 置位
   * now+MANUAL_OVERRIDE_MS，窗口内视口变化不自动覆盖用户选择；new一轮观看重置 0。
   */
  screenshareManualOverrideUntil: number
  // 观看端共享音量（0-100）与静音——控制 video 元素的 volume/muted
  ssVolume: number
  ssMuted: boolean
  // 出入频道音效音量（0-100）与屏蔽——本端播放偏好，存 rrt_settings_voice
  sfxVolume: number
  sfxMuted: boolean
  // M7-2（task-56）：music/tts 总线音量（0-100）、deafen、solo 目标（solo 不持久化）
  musicVolume: number
  ttsVolume: number
  deafened: boolean
  soloUserId: string | null
  connectionLatency: number
  reconnectAttempt: number
  /**
   * M5 D3（task-51）：network 类断线后的自动回房状态。null = 未在重连。
   * 重连期间 `status='reconnecting'`，`voiceChannelId/isInVoiceRoom` 保留（面板按钮可点）。
   */
  voiceRejoin: VoiceRejoinState | null
  aec: boolean
  agc: boolean
  autoGain: boolean
  vadSensitivity: number
  inputMode: 'vad' | 'ptt'
  inputDeviceId: string
  outputDeviceId: string
  // 2.2.0 删旧线：nativeAudioEnabled/nativeAudioStatus/nativeAudioReason（T51 旧链路三字段）已移除。
  /**
   * M5-2 / 2.2.0 W3：nativeAudioMode 二态用户设置（字段名沿用 nativeAudioV2 以兼容持久化）。
   * - off：只收听、不发麦；远端声音由 renderer 播放（用户显式选择）
   * - on（默认）：自研引擎接管麦克风发布与扬声器播放（2.2.0 起唯一发麦/播放路径）
   * 'shadow' 已删除：旧持久化值在加载时迁移为 'off'（诊断态从不发麦，迁移为 on 会意外接管）。
   * 持久化于 rrt_settings_voice.nativeAudioV2（字符串二态，不写裸 localStorage）。
   */
  nativeAudioV2: 'off' | 'on'
  /**
   * T-P41-03：nativeVideoV2 三态用户设置（off|shadow|on），持久化于 rrt_settings_voice。
   * - off（默认）：NAE 立即退订远端视频，观看走 renderer <video> 旧路径（2.3.x 行为不变）；
   * - shadow：NAE 解码+统计（video_downlink=true，帧入共享内存环），呈现仍走 <video>，
   *   canvas 只画不显示（对比统计）；
   * - on：呈现切换到 canvas（native 帧直绘）。
   * 迁移：非法/缺失值 → 'off'（T-P41-04 才有 decideVideoOwner 纯函数与设置 UI，
   * 本卡先落状态字段与透传链，保证卡面验收②「B 开启 shadow」可执行）。
   */
  nativeVideoV2: 'off' | 'shadow' | 'on'
  // T28 原生语音发布状态机（DES-20261001-01 §13.4；2.2.0 W2 删兜底）：
  // disabled（开关关/能力不足）→ available（双自检通过）→ active（发布中）
  // → failed(reason)（失败停麦 + 只收听 + toast；不再回退 WebRTC 发麦）
  nativeVoiceStatus: 'disabled' | 'available' | 'active' | 'failed'
  nativeVoiceReason: string | null
  /** 当前麦克风是否经原生路径发布（{uid}:voice-native 虚连接）；false = 主连接 WebRTC 轨 */
  nativeVoiceActive: boolean
  /**
   * T-P41-03：native 视频帧通道是否已激活（nativeVideoV2≠off 且在观看态时，
   * VoiceRoom attachNativeVideo(canvas) 成功打开 MessagePort 后置 true）。
   * false = canvas 未接管，观看走 <video> 旧路径。
   */
  nativeVideoActive: boolean
  /** M7-3（task-57）：设备列表变化版本号（devicechange 防抖后自增，供 UI 刷新）。 */
  audioDeviceRevision: number
  // A4/N28：最近一次加入失败的分类结果。joinVoice 开始与 leaveVoice 时清空；
  // VoiceRoom 错误面板与 Sidebar 兜底 toast 消费（kind → 文案见 @lib/voiceJoinErrors）。
  joinError: VoiceJoinError | null
  // A4/N28：连接模式——auto（默认，ICE 全候选）/ force_tcp（强制走 TURN 中继）。
  // 持久化于 rrt_settings_voice（与 aec/agc 等语音设置同键）。
  voiceConnectionMode: 'auto' | 'force_tcp'
  // C 档音质档：auto（跟随频道，默认）/ high（96k）/ ultra（128k）。
  // joinVoice 时被频道 voiceQuality 覆盖（优先级与映射见 @lib/voiceQuality）；下次进房生效。
  audioQuality: GlobalAudioQuality
  // U11 PTT（按键说话）键位：'Ctrl+Alt+KeyV' 形如（normalizeHotkey 归一化格式），''=未设置。
  // 主进程 before-input-event 拦截（窗口聚焦时），keyup/keyDown 经 onPttKey 回来驱动 setPttPressed。
  // 持久化于 rrt_settings_voice.pttHotkey。
  pttHotkey: string
}

type ScreenshareState = Pick<
  VoiceState,
  | 'screenshareActive'
  | 'screenshareSharing'
  | 'screenshareWatching'
  | 'screenShareSourceType'
  | 'screenShareQuality'
  | 'screenShareAudio'
  | 'screenShareSuppressVoice'
  | 'screenshareOwnerInfo'
  | 'screenshareFrameRate'
  | 'screenshareViewerCount'
  | 'screenshareMaxViewers'
  | 'screenshareViewportWidth'
  | 'screensharePageHidden'
  | 'screenshareVideoPaused'
  | 'screenshareTrackAvailability'
  | 'screenShareSwitching'
>

function resetScreenshareState(state: ScreenshareState): void {
  state.screenshareTrackAvailability = emptyTrackAvailability()
  state.screenshareActive = false
  state.screenshareSharing = false
  state.screenshareWatching = false
  state.screenShareSourceType = null
  state.screenShareQuality = null
  state.screenShareAudio = false
  state.screenShareSuppressVoice = false
  state.screenshareOwnerInfo = null
  state.screenshareFrameRate = null
  state.screenshareViewerCount = null
  state.screenshareMaxViewers = null
  state.screenShareSwitching = false
}

export interface VoiceActions {
  joinVoice: (channelId: string, opts?: { relayOnce?: boolean; rejoin?: boolean }) => Promise<void>
  leaveVoice: (opts?: { origin?: VoiceLeaveOrigin }) => Promise<void>
  cancelJoin: () => void
  toggleMic: () => void
  /** H3：收到服务端参与者列表后同步「管理员已静音」态（true 时弹一次提示） */
  noteAdminMuted: (muted: boolean) => void
  toggleSpeaker: () => void
  setMicVolume: (v: number) => void
  setSpkVolume: (v: number) => void
  // A3 按人独立音量：设置（立即生效 + 300ms 防抖持久化）/ 重置（回 100 并清除持久化键）/
  // 手动重应用到元素（新轨道继承由 handleTrackSubscribed 内部调用）。
  setUserVolume: (userId: string, v: number) => void
  resetUserVolume: (userId: string) => void
  applyUserVolume: (userId: string) => void
  toggleScreenshare: () => Promise<boolean>
  startScreenshareWithOptions: (opts: StartScreenshareOptions) => Promise<void>
  stopScreenshare: () => Promise<void>
  setScreenshareWatching: (watching: boolean) => void
  setScreenshareVideoElement: (el: HTMLVideoElement | null) => void
  /**
   * T-P41-03：native 视频帧通道入口——VoiceRoom 把观看 canvas 交给 store，
   * 由 store 管理 MessagePort 生命周期（与 screenshareVideoEl 模块级变量同风格）。
   * canvas=null 主动分离（关 port、停绘制、清 nativeVideoActive）。
   */
  attachNativeVideo: (canvas: HTMLCanvasElement | null) => void
  setScreenshareVolume: (v: number) => void
  toggleScreenshareMute: () => void
  setSfxVolume: (v: number) => void
  toggleSfxMute: () => void
  // M7-2（task-56）：音量模型 / solo / deafen / speaking
  setMasterVolume: (v: number) => void
  setMusicVolume: (v: number) => void
  setTtsVolume: (v: number) => void
  toggleDeafen: () => void
  setSolo: (userId: string | null) => void
  toggleSolo: (userId: string) => void
  handleActiveSpeakersChanged: (speakers: any[]) => void
  setScreenShareViewMode: (mode: 'quality' | 'smooth') => void
  /**
   * T-P3A-02：观看端视口自适应策略入口（调用方：VoiceRoom ResizeObserver 500ms 防抖）。
   * 视口显示宽 <960px 时对房间内 ScreenShare 视频轨整轨退订（单轨无 simulcast，
   * setVideoQuality 无效，降级唯一手段是 setSubscribed(false)，调研 §5）；
   * ≥960 重订。音频轨（ScreenShareAudio）不动。
   */
  applyScreenshareViewportPolicy: (widthPx: number) => void
  /**
   * T-P3B-09：统一评估入口——按当前合并态（视口/隐藏/手动暂停/手动覆盖/轨可用性）
   * 收敛出「实际应订轨」并把房间内 ScreenShare 视频轨订阅集合收敛到该轨。
   * 调用方：入会同步/TrackPublished/TrackUnpublished/视口策略/页面隐藏/手动暂停/
   * 模式切换。无缝切换（先订新/首帧到退旧/2s 兜底）在本入口编排。
   */
  applyScreenshareTrackPolicy: (reason: string) => void
  /** T-P3B-09：无缝切轨首帧确认（handleTrackSubscribed loadeddata 后调用） */
  notifyScreenshareSwitchFirstFrame: () => void
  /**
   * T-P3A-02：页面隐藏退订（visibilitychange hidden→退订视频、visible→按当前
   * 视口宽度重订）。不是 video.pause——退订才省解码与下行带宽；音频轨不退。
   */
  setScreensharePageHidden: (hidden: boolean) => void
  /**
   * T-P3A-03：观看端手动暂停/恢复共享视频（按钮驱动）。暂停即退订视频轨
   * （省带宽，音频持续）；恢复按当前视口/可见性合并态重订。
   */
  setScreenshareVideoPaused: (paused: boolean) => void
  /**
   * T-P3A-06：发布端运行中切档（不打断共享）。置 switching 过渡态 →
   * switchNativeShareProfile（T-P3A-04 编排：stopPublish→startEncode→
   * startPublish→重发共享音频）→ 成功更新横幅元数据（本地）+ 服务端重登记
   * （重复 start 报 ALREADY_ACTIVE 属已知语义，容忍失败——横幅以本地为准）→
   * finally 清 switching。极端失败（stopPublish 后无法重发）兜底全重启共享。
   */
  switchScreenshareProfile: (resolution: string) => Promise<void>
  fetchParticipants: (channelId: string) => Promise<void>
  addParticipant: (channelId: string, p: VoiceParticipant) => void
  removeParticipant: (channelId: string, userId: string) => void
  setParticipants: (channelId: string, list: VoiceParticipant[]) => void
  setConnectionLatency: (latency: number) => void
  handleTrackSubscribed: (track: any, publication: any, participant?: any) => void
  handleTrackUnsubscribed: (track: any, publication: any, participant?: any) => void
  // C1：远端轨道发布时按当前观看模式退订非当前模式的双轨（避免双倍带宽）
  handleTrackPublished: (publication: any, participant?: any) => void
  handleScreenshareState: (payload: any) => void
  setAec: (v: boolean) => void
  setAgc: (v: boolean) => void
  setAutoGain: (v: boolean) => void
  setVadSensitivity: (v: number) => void
  setInputMode: (m: 'vad' | 'ptt') => void
  setInputDevice: (id: string) => void
  setOutputDevice: (id: string) => void
  // 2.2.0 删旧线：setNativeAudioEnabled / refreshNativeAudioStatus（T51 旧链路）已移除。
  /** M5-2 / 2.2.0 W2：nativeAudioMode 二态（off/on）；持久化并同步 main/应用迁移计划。 */
  /**
   * T-P41-04：nativeVideoV2 三态设置（off/shadow/on）；持久化 + 同步 main
   * （main 按 env > 用户设置裁决 video_downlink）。会话运行中切换仅改持久化与
   * main 内存位：订阅态变更在下次 NAE 会话启动生效（no mid-session resubscribe，
   * 与 audioQuality「下次进房生效」同语义）；呈现层（canvas 显隐）由 VoiceRoom
   * 按 nativeVideoV2/nativeVideoActive 即时响应，无需本 action 干预。
   */
  setNativeVideoV2: (mode: 'off' | 'shadow' | 'on') => void
  // V-01：订阅主进程原生音频状态/统计（幂等，返回退订函数）——主界面挂载时调用
  initNativeVoiceBridge: () => () => void
  /** M7-3（task-57）：设备热插拔 + 电源事件订阅（App 级一次，返回清理函数）。 */
  initVoiceDeviceManager: () => () => void
  // V-01：主进程状态回传：active 同步；failed 置状态 + toast + 停麦只收听（不静默、不回退发麦）
  handleNativeVoiceState: (state: NativeVoiceRuntimeState) => void
  // V-01：统计兜底：running 但 connected=false（发布线程断连）按 failed 处理
  handleNativeVoiceStats: (stats: NativeVoiceRuntimeStats) => void
  // A4/N28：连接模式（自动/强制 TCP）设置；即时持久化 rrt_settings_voice
  setVoiceConnectionMode: (mode: 'auto' | 'force_tcp') => void
  // C 档音质档：即时持久化；码率在下次 joinVoice 生效（publishDefaults 构造时定）
  setAudioQuality: (q: GlobalAudioQuality) => void
  // U11 PTT 键位：持久化 + 同步主进程 before-input-event 拦截（null/'' 清除）
  setPttHotkey: (hotkey: string) => void
  // U11 PTT 按下/松开（onPttKey 驱动）：down=开麦 up=闭麦（复用 toggleMic 语义）。
  // 仅 inputMode==='ptt' 且在语音房间内生效；模块级 pttActive 防重复触发。
  setPttPressed: (pressed: boolean) => void
}

export type VoiceStore = VoiceState & VoiceActions

export interface ScreenSharePreset {
  name: string
  resolution: string
  width: number
  height: number
  frameRate: number
  encoding: { maxBitrate: number; maxFramerate: number }
  videoCodec: string
  scalabilityMode?: string
  contentHint: string
}

export const screenSharePresets: Record<string, ScreenSharePreset> = {
  '720p30': { name: '720p 30fps', resolution: '1280x720', width: 1280, height: 720, frameRate: 30, encoding: { maxBitrate: 2500000, maxFramerate: 30 }, videoCodec: 'vp9', scalabilityMode: 'L1T3', contentHint: 'detail' },
  // FIX-2026-0808-04: 60fps 档改用 H.264（Windows 硬件编码优先；软编 OpenH264 下 720p60 也较稳定）
  '720p60': { name: '720p 60fps', resolution: '1280x720', width: 1280, height: 720, frameRate: 60, encoding: { maxBitrate: 5000000, maxFramerate: 60 }, videoCodec: 'h264', contentHint: 'motion' },
  '1080p30': { name: '1080p 30fps', resolution: '1920x1080', width: 1920, height: 1080, frameRate: 30, encoding: { maxBitrate: 5000000, maxFramerate: 30 }, videoCodec: 'vp9', scalabilityMode: 'L1T3', contentHint: 'detail' },
  // FIX-2026-0808-04: 1080p60 改用 H.264（Windows 硬件编码）。VP9 软编 1080p60 动画内容仅 ~16fps，
  // H.264 硬编（NVENC/QSV/AMF）性能远超软编，对齐 Oopz/Kook 的 60fps 体验。
  '1080p60': { name: '1080p 60fps', resolution: '1920x1080', width: 1920, height: 1080, frameRate: 60, encoding: { maxBitrate: 10000000, maxFramerate: 60 }, videoCodec: 'h264', contentHint: 'motion' },
  '2K30': { name: '2K 30fps', resolution: '2560x1440', width: 2560, height: 1440, frameRate: 30, encoding: { maxBitrate: 10000000, maxFramerate: 30 }, videoCodec: 'vp9', scalabilityMode: 'L1T3', contentHint: 'detail' },
  '2K60': { name: '2K 60fps', resolution: '2560x1440', width: 2560, height: 1440, frameRate: 60, encoding: { maxBitrate: 15000000, maxFramerate: 60 }, videoCodec: 'vp9', scalabilityMode: 'L1T3', contentHint: 'motion' },
}

// ===== T-P3C-08：房间级视频码率上限（服务端 token metadata 下发）与丢包上报 =====

// 当前房间的服务端码率上限（kbps）。0 = 不限（AdminConfig 显式 0 或解析失败）。
// joinVoice 成功后从 token 写入；leaveVoice 清零。仅对屏幕共享发布路径生效
//（P3-c 只治视频；麦克风音频不设限）。
let roomVideoCapKbps = 0

// 「被钳制」warn 只提示一次（每房间每会话），避免重复共享反复刷控制台。
let roomVideoCapWarned = false

/**
 * 从 voice token 解出服务端下发的 video_max_kbps（T-P3C-03 metadata 三键之一）。
 *
 * 数据源取 token JWT payload 而非 room/localParticipant.metadata：
 * - token metadata 是我们服务端签发时就已确定的值，语义即「该房间当前上限」；
 * - LiveKit 房间级 metadata 我们未设置（Room.metadata 为空），participant.metadata
 *   需 SFU join response 回填才有值且时序在 connect 之后——直接解 JWT 零依赖、
 *   在 startScreenshare 前任意时刻可读。
 * 解析失败静默返回 0（=不限，与 T-P3C-02「0=不限」语义一致）。
 */
export function parseVideoCapFromToken(token: string): number {
  try {
    const parts = token.split('.')
    if (parts.length < 2) return 0
    // base64url → base64（JS atob 不认 -/_）
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    while (b64.length % 4 !== 0) b64 += '='
    const payload = JSON.parse(atob(b64))
    const mdRaw = payload?.metadata
    if (typeof mdRaw !== 'string' || !mdRaw) return 0
    const md = JSON.parse(mdRaw)
    const cap = Number(md?.video_max_kbps)
    if (!Number.isFinite(cap) || cap < 0) return 0
    // 0 = 服务端「不限」语义（T-P3C-02 合法值），原样返回
    return Math.floor(cap)
  } catch {
    return 0
  }
}

/** 按房间上限钳制档位码率：cap>0 且档位超过上限时取 min 并返回 true（被钳制）。 */
export function clampBitrateToCap(presetBitrate: number, capKbps: number): { bitrate: number; clamped: boolean } {
  if (capKbps > 0 && presetBitrate > capKbps * 1000) {
    return { bitrate: capKbps * 1000, clamped: true }
  }
  return { bitrate: presetBitrate, clamped: false }
}

export const useVoiceStore = create<VoiceStore>()(
  devtools(
    immer((set, get) => {
      let connectTimer: ReturnType<typeof setTimeout> | null = null
      // 自己的出场音：进房时预取，离开时本地立即播放（Discord "User Leave" / TeamSpeak
      // sound scheme 风格）。本地播放无网络时序依赖，快速进出永远可靠。
      let ownLeaveSoundUrl: string | null = null
      let ownLeaveSoundVolume = 100
      // 自己的进场音：进房时预取，连接成功后本地播放。
      // LiveKit 不会把"自己触发的 sfx 广播"回传给发布者，故需本地播一份给自己听。
      let ownJoinSoundUrl: string | null = null
      let ownJoinSoundVolume = 100
      // 自己当前正在播放的进/出场音元素：快速"退出→再加入"时，新的一条播放前先停掉
      // 上一条（cancel + revoke），避免出场音未播完又与进场音重叠。
      let ownSfxAudio: HTMLAudioElement | null = null
      // 播放自己的进/出场音：先停掉上一条未播完的，再播当前这条；播完/被打断后清引用并 revoke。
      const playOwnSfx = (url: string, volume: number) => {
        if (ownSfxAudio) {
          try { ownSfxAudio.pause() } catch {}
          try { URL.revokeObjectURL(ownSfxAudio.src) } catch {}
          ownSfxAudio = null
        }
        try {
          const audio = new Audio(url)
          ownSfxAudio = audio
          audio.volume = Math.max(0, Math.min(1, volume / 100))
          // 播放完成后才 revoke：play() 后立即 revokeObjectURL 会让小音效 blob
          // 来不及加载就失效（MEDIA_ERR_SRC_NOT_SUPPORTED），导致无声。
          audio.addEventListener('ended', () => {
            try { URL.revokeObjectURL(url) } catch {}
            if (ownSfxAudio === audio) ownSfxAudio = null
          }, { once: true })
          audio.play().catch(() => {})
        } catch {}
      }
      let remoteAudioEls: HTMLAudioElement[] = []
      // M18: bot 双音轨音频元素（按 participant identity 索引），独立于 remoteAudioEls
      let botMusicAudioEls: Map<string, HTMLAudioElement> = new Map()
      let botTtsAudioEls: Map<string, HTMLAudioElement> = new Map()
      // 出入频道音效轨（按 trackSid 索引，并发 sfx 共享 identity 故不能用 identity 作 key）
      let botSfxAudioEls: Map<string, HTMLAudioElement> = new Map()
      let screenshareVideoEl: HTMLVideoElement | null = null
      // T-P41-03：native 视频帧通道（MessagePort + 绘制状态，与 screenshareVideoEl 同风格）。
      let nativeVideoCanvasEl: HTMLCanvasElement | null = null
      let nativeVideoPort: MessagePort | null = null
      let nativeVideoLastSeq = 0
      let nativeVideoDrawn = 0
      let nativeVideoDropped = 0
      let nativeVideoStatsAt = 0
      // T-P41-05 验收①缺口修复：软转换单帧 36.2ms 超过 30fps 帧预算（33.3ms，
      // 台架 Node 基准实测）——onmessage 内同步转换会让 MessagePort 队列积压
      // ~600ms 级延迟（e2e on 均值 730ms vs chromium 452ms 实证）。改为 rAF
      // 合并绘制：onmessage 只存待绘帧（恒留最新，旧帧计 dropped），rAF 回调
      // 统一转换+绘制——单帧超预算时丢的是旧帧而非延迟累积，队列深度恒 ≤1。
      let nativeVideoPendingFrame: {
        seq: number
        width: number
        height: number
        data: ArrayBuffer
        /** K-P43-A C-1 打点：main 泵发出时刻（Date.now 墙钟，无则 0） */
        pumpWallMs?: number
        /** K-P43-A C-1 打点：renderer onmessage 到达时刻 */
        arriveWallMs?: number
      } | null = null
      // K-P43-A C-1：分段时延累计（IPC 段 = arrive-pump；rAF 合并段 = draw-arrive）。
      // renderStats 5s 周期日志输出均值，台架复跑 ratio 归因用（观测用，不进 UI）。
      let nativeVideoIpcSumMs = 0
      let nativeVideoRafSumMs = 0
      let nativeVideoLatencyN = 0
      let nativeVideoRafHandle = 0
      let activeScreenShareTrack: any = null
      let activeScreenShareAudioTrack: any = null // 远端共享音频轨（本地共享的系统音走 srcObject 内含）
      // M7-2（task-56）：ActiveSpeakersChanged 缺失/滞后时的 analyser 兜底（200ms 轮询，连续 2 次命中≈400ms）
      let speakingFallbackTimer: ReturnType<typeof setInterval> | null = null
      const speakingHits = new Map<string, number>()
      let localScreenShareTracks: MediaStreamTrack[] = []
      // T-P3A-06：缓存最近一次原生路径成功启动的调用参数，供切档 IPC 失败后
      // 全重启兜底恢复共享（原生 stop/start 全路径需 shareType/sourceId/shareAudio
      // 等原始入参，这些不在 switch-profile 的参数域里）。stopScreenshare 时清空。
      let lastNativeShareOpts: StartScreenshareOptions | null = null
      // T-P42-02：本端共享发布路径标记——'nae'=并入 NAE 语音会话（native-voice:share*），
      // 'legacy'=旧 .node {uid}:share 独立连接（native-screenshare:*，兼容期保留），
      // null=Chromium 回退。切档/停止/对齐器据此分流（两套 IPC 通道与统计形状不同）。
      let lastNativeSharePath: 'nae' | 'legacy' | null = null
      // T-P42-03：全原生模式标记——joinVoice 时 nativeAudioV2=on && nativeVideoV2=on
      // 且 NAE 会话成功启动，本端不再 new Room()（LiveKit 连接由 NAE 会话独占承载，
      // identity 收口为 {uid}:voice-native 唯一连接）。语义：room=null 但 isInVoiceRoom=
      // true 的合法态；participants 经 REST 轮询（fetchParticipants，3s）、说话高亮经
      // naeLevels 轮询、按人音量经 naeSetUserGain/naeSetUserMuted 驱动。
      // 兼容期回退：任一前提不满足（开关/桥/会话失败）→ 走原 Chromium Room 路径。
      let rendererRoomSkipped = false
      // T-P42-03：全原生模式 participants REST 轮询句柄（3s；joinVoice 启动，leaveVoice 清）
      let fullNativeParticipantsTimer: ReturnType<typeof setInterval> | null = null
      // T-P42-03：全原生模式说话高亮轮询句柄（naeLevels，~30Hz 窗口读取即重置；
      // 与 legacy speakingFallback 200ms 同形但数据源不同）
      let fullNativeSpeakingTimer: ReturnType<typeof setInterval> | null = null
      // T-P42-03：说话高亮迟滞（连续命中/落下计数，防 rmsDb 抖动闪烁；对齐 legacy
      // speakingFallback 连续 2 次语义）
      const fullNativeSpeakingHits = new Map<string, number>()
      // T-P3B-10：发布侧双轨对齐监视器句柄（startScreensharePublishAligner 启动，
      // stopScreenshare 停止）。编码侧 motion（Rust content_policy_tick 自动启停）与
      // 发布侧 screen-smooth 轨的在线状态对齐器。
      let ssPublishAlignerTimer: ReturnType<typeof setInterval> | null = null
      // 对齐器在途调用去重（setSmoothTrackEnabled 是异步 IPC，1s 轮询可能在在途时重入）
      let ssPublishAlignerBusy = false
      // 连续失配计数（迟滞）：切档/ABR 码率重开期间 start_impl stop→重建会让
      // motionEnabled 短暂为 false——单次采样失配不动手，连续 2 次才对齐，
      // 避免误退订 screen-smooth 造成观看端可用性抖动。
      let ssAlignMismatchStreak = 0
      // 诊断：观看/共享链路日志（走主进程写 share-bench.log）
      const ssLog = (msg: string) => {
        try { (window as any).electronAPI?.nativeScreenshare?.rendererLog?.(msg) } catch {}
      }
      // ===== T-P3C-08：30s 节流丢包上报（服务端 T-P3C-06 media-stats 端点）=====
      // 数据源：本端订阅的远端轨 receiver stats（packetsLost/packetsReceived）。
      // 口径为「本端接收侧丢包率」——单发布端房间即共享发布者的下行质量；
      // 服务端 ReportPacketLoss 钳 [0,100] 落 RoomMediaStat.PacketLossPct，
      // admin 实时指标卡片 15s 内随巡检快照展示。取不到样本时跳过本轮不上报。
      let packetLossTimer: ReturnType<typeof setInterval> | null = null
      let packetLossReporting = false
      const PACKET_LOSS_REPORT_MS = 30_000
      const stopPacketLossReporter = () => {
        if (packetLossTimer) {
          clearInterval(packetLossTimer)
          packetLossTimer = null
        }
        packetLossReporting = false
      }
      const startPacketLossReporter = (channelId: string) => {
        stopPacketLossReporter()
        packetLossReporting = true
        const report = async () => {
          const room = get().room
          if (!room || !packetLossReporting) { stopPacketLossReporter(); return }
          try {
            let lost = 0
            let received = 0
            // 汇总所有远端参与者的音频+视频轨 receiver stats（接收侧丢包口径）
            room.remoteParticipants?.forEach?.((rp: any) => {
              rp.trackPublications?.forEach?.((pub: any) => {
                const track = pub?.track
                if (!track || typeof track.getReceiverStats !== 'function') return
                void track.getReceiverStats().then((st: any) => {
                  if (!st) return
                  lost += st.packetsLost ?? 0
                  received += st.packetsReceived ?? 0
                }).catch(() => {})
              })
            })
            // getReceiverStats 是逐轨异步的：给一拍让 promise 落地再取累计值
            await new Promise((r) => setTimeout(r, 50))
            // 无任何接收样本（纯发布房/订阅为空）：跳过本轮，不把 0/0 当 0% 上报
            if (received + lost <= 0) return
            const pct = (lost / (lost + received)) * 100
            void apiPostVoiceMediaStats(channelId, Math.round(pct * 10) / 10).catch(() => {})
          } catch {
            // 统计失败静默：下一轮重试
          }
        }
        packetLossTimer = setInterval(report, PACKET_LOSS_REPORT_MS)
      }
      // T-P3B-10：发布侧双轨对齐监视器——1s 轮询 encode.motionEnabled（编码侧，
      // Rust 策略 tick 驱动）与发布侧 smooth 在线状态，连续 2 次失配才调对齐
      //（幂等：两侧各已实现状态不变早退；对齐器再以 busy 标志去重在途调用）。
      // 共享停止（stopScreenshare）时停表。
      // T-P42-02：双模式——lastNativeSharePath='nae' 时数据源为 nvApi.naeShareStats
      //（naeStats 直传：encodeMotionEnabled 与 shareSmoothPublished 同一快照）、
      // 驱动为 nvApi.shareSetSmooth；'legacy'/其余为旧 getShareStats +
      // setSmoothTrackEnabled（native-screenshare:* 通道）。
      const startScreensharePublishAligner = () => {
        if (ssPublishAlignerTimer) return
        ssPublishAlignerBusy = false
        ssAlignMismatchStreak = 0
        ssLog('publish aligner: started (1s poll motion<->smoothPublished, streak=2)')
        ssPublishAlignerTimer = setInterval(() => {
          if (ssPublishAlignerBusy) return
          const nvApi = nativeVoiceApi()
          const nativeApi = (window as any).electronAPI?.nativeScreenshare
          if (lastNativeSharePath === 'nae') {
            // T-P42-02：NAE 单轨语义——motion 已并入 quality 轨编码 profile
            // （content=motion），无 screen-smooth 兼容轨（shareSmoothPublished 恒
            // false），legacy 的 motion<->smooth 对齐驱动不适用。此处只保留哨兵：
            // 共享已停（stats 不可得/视频轨未发布）→ 停表退出。
            if (!nvApi?.naeShareStats) return
            if (get().screenShareSwitching) return
            ssPublishAlignerBusy = true
            void (async () => {
              try {
                const res = await nvApi.naeShareStats!()
                const st: any = res?.stats
                if (!res?.ok || !st || !st.shareVideoPublished) {
                  stopScreensharePublishAligner()
                }
              } catch (e: any) {
                ssLog('publish aligner(nae) poll error: ' + String(e?.message || e))
              } finally {
                ssPublishAlignerBusy = false
              }
            })()
            return
          }
          if (!nativeApi?.getShareStats || !nativeApi?.setSmoothTrackEnabled) return
          // 切档过渡期跳过（screenShareSwitching 覆盖 start_impl 重开窗口）
          if (get().screenShareSwitching) return
          ssPublishAlignerBusy = true
          void (async () => {
            try {
              const st = await nativeApi.getShareStats()
              // 共享已停（stats 不可得/未在跑）：停表退出
              if (!st?.ok || !st?.publish?.running) {
                stopScreensharePublishAligner()
                return
              }
              const motionOn = !!st.encode?.motionEnabled
              const smoothOn = !!st.publish?.smoothPublished
              if (motionOn !== smoothOn) {
                ssAlignMismatchStreak += 1
                if (ssAlignMismatchStreak >= 2) {
                  ssAlignMismatchStreak = 0
                  ssLog(`publish aligner: motion=${motionOn} smoothPublished=${smoothOn} (streak≥2) → setSmoothTrackEnabled(${motionOn})`)
                  await nativeApi.setSmoothTrackEnabled(motionOn)
                }
              } else {
                ssAlignMismatchStreak = 0
              }
            } catch (e: any) {
              ssLog('publish aligner poll error: ' + String(e?.message || e))
            } finally {
              ssPublishAlignerBusy = false
            }
          })()
        }, 1000)
      }
      const stopScreensharePublishAligner = () => {
        if (!ssPublishAlignerTimer) return
        clearInterval(ssPublishAlignerTimer)
        ssPublishAlignerTimer = null
        ssPublishAlignerBusy = false
        ssLog('publish aligner: stopped')
      }
      // T-P3A-02：共享视频订阅总开关合并态（视口宽 + 页面可见性）。
      // 4 个事件驱动调用点（C3 入会同步/C2 模式切换/TrackSubscribed/TrackPublished）
      // 统一经此取值：视口 <960 或页面隐藏期间新到的 ScreenShare 轨不再被硬编码
      // subscribeEnabled:true 订回（否则发布端重开共享/重新入会会绕过视口降级）。
      // 未测量（null）与 Chromium 回退路径按可订阅处理，不改变 T-P3A-01 语义。
      const screenshareSubscribeEnabled = (): boolean =>
        screenshareSubscribeEnabledOf({
          viewportWidthPx: get().screenshareViewportWidth,
          pageHidden: get().screensharePageHidden,
          manualVideoPaused: get().screenshareVideoPaused,
        })
      // T-P3B-09：无缝切轨编排状态（闭包持有，不进 store 快照——与 activeScreenShareTrack
      // 同模式）。先订新轨→首帧确认（TrackSubscribed 后 video loadeddata）→退旧轨；
      // SWITCH_CONFIRM_TIMEOUT_MS 未确认→回退旧轨订阅并告警日志。
      let ssSwitchPhase: SwitchPhase = 'idle'
      let ssSwitchStartedAt: number | null = null
      let ssSwitchTargetTrack: string | null = null // 期望新轨名（'screen-smooth'/'screen-quality'）
      let ssSwitchPrevTrack: string | null = null // 切换前的旧轨名（超时回退目标）
      let ssSwitchTimer: ReturnType<typeof setTimeout> | null = null
      let ssSwitchOnFirstFrame: (() => void) | null = null
      const clearSwitchState = () => {
        if (ssSwitchTimer) { clearTimeout(ssSwitchTimer); ssSwitchTimer = null }
        ssSwitchOnFirstFrame = null
        ssSwitchPhase = 'idle'
        ssSwitchStartedAt = null
        ssSwitchTargetTrack = null
        ssSwitchPrevTrack = null
      }
      // T-P3B-09：当前实际订阅中的轨名（TrackSubscribed/Unsubscribed 维护；
      // null=未订任何 screenshare 视频轨）
      let ssActiveTrackName: string | null = null
      // TeamSpeak 本地事件音：成员快照 diff 用——上一份各频道参与者 userId 集合（判断谁新进/谁离开）
      const lastParticipantIds: Record<string, Set<string>> = {}
      // 播放他人进出音（本端 sfxVolume/sfxMuted 控制音量与屏蔽）。fetchSoundFile 已带鉴权。
      const playPeerSound = (soundId: string | undefined, isJoin: boolean) => {
        if (!soundId) return
        const st = get()
        if (st.sfxMuted) return // 屏蔽他人出入频道音效（本端）
        const volume = st.sfxVolume
        if (volume <= 0) return
        fetchSoundFile(soundId).then((blob) => {
          const url = URL.createObjectURL(blob)
          try {
            const audio = new Audio(url)
            audio.volume = Math.max(0, Math.min(1, volume / 100))
            const urlToRevoke = url
            audio.addEventListener('ended', () => { try { URL.revokeObjectURL(urlToRevoke) } catch {} }, { once: true })
            audio.play().catch(() => {})
          } catch {
            try { URL.revokeObjectURL(url) } catch {}
          }
        }).catch((e) => {
          console.warn('[Voice] play peer ' + (isJoin ? 'join' : 'leave') + ' sound failed:', e)
        })
      }
      let savedVoice: any = {}
      try { savedVoice = JSON.parse(localStorage.getItem('rrt_settings_voice') || '{}') } catch {}

      // M7-2（task-56）：音量持久化 v2（rrt_voice_volumes_v2）——master/mic/music/tts/screenshare/sfx/users。
      // - v1 rrt_user_volumes 仅含按人音量：首次读到 v2 缺失时迁移，迁移成功删除旧键（写失败保留旧键，下次重试）
      // - 300ms 防抖；写失败仅 warn，不阻塞任何音量动作
      const readVolumePercent = (v: unknown, fallback: number) =>
        typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : fallback
      let savedVolumes: any = null
      try { savedVolumes = JSON.parse(localStorage.getItem('rrt_voice_volumes_v2') || 'null') } catch {}
      let savedUserVolumes: Record<string, number> = {}
      let volumesMigrated = false
      const savedUsersRaw = savedVolumes && typeof savedVolumes === 'object' ? savedVolumes.users : null
      if (savedUsersRaw && typeof savedUsersRaw === 'object') {
        for (const [k, v] of Object.entries(savedUsersRaw)) {
          if (typeof v === 'number' && v >= 0 && v <= 100) savedUserVolumes[k] = v
        }
      } else {
        try {
          const rawUserVolumes = JSON.parse(localStorage.getItem('rrt_user_volumes') || '{}')
          if (rawUserVolumes && typeof rawUserVolumes === 'object') {
            for (const [k, v] of Object.entries(rawUserVolumes)) {
              if (typeof v === 'number' && v >= 0 && v <= 100) savedUserVolumes[k] = v
            }
            volumesMigrated = Object.keys(savedUserVolumes).length > 0
          }
        } catch {}
      }
      let volumePersistTimer: ReturnType<typeof setTimeout> | null = null
      const persistVolumesNow = () => {
        const st = get()
        try {
          localStorage.setItem('rrt_voice_volumes_v2', JSON.stringify({
            version: 2,
            master: st.spkVolume,
            mic: st.micVolume,
            music: st.musicVolume,
            tts: st.ttsVolume,
            screenshare: st.ssVolume,
            sfx: st.sfxVolume,
            users: st.userVolumes,
          }))
        } catch (err) {
          console.warn('[Voice] persist rrt_voice_volumes_v2 failed (non-blocking):', err)
        }
      }
      if (volumesMigrated) {
        try {
          // 注意：此时 store 仍在 createState 初始化期内，get() 尚不可用（会返回 undefined），
          // 迁移写入必须直接用本地已知默认值 + 旧键数据，不能调 persistVolumesNow()。
          localStorage.setItem('rrt_voice_volumes_v2', JSON.stringify({
            version: 2,
            master: 100,
            mic: 100,
            music: 100,
            tts: 100,
            screenshare: 100,
            sfx: typeof savedVoice.sfxVolume === 'number' ? savedVoice.sfxVolume : 100,
            users: savedUserVolumes,
          }))
          localStorage.removeItem('rrt_user_volumes')
        } catch (err) {
          console.warn('[Voice] migrate rrt_user_volumes -> v2 failed:', err)
        }
      }
      const schedulePersistUserVolumes = () => {
        if (volumePersistTimer) clearTimeout(volumePersistTimer)
        volumePersistTimer = setTimeout(() => {
          volumePersistTimer = null
          persistVolumesNow()
        }, 300)
      }
      // ===== 2.2.0 W3：Rust 独占播放时 renderer 元素全部让位（避免双播） =====
      // NAE 下行把远端音频混音后从 cpal 输出；renderer 仍持有 LiveKit 轨（只收听模式要能回退），
      // 但元素必须静音。`renderFrames>0` 才认定 Rust 真的在出声；3s 内没有渲染帧则判定
      // 下行未生效，自动恢复 renderer 播放（fail-open，避免整段无声）。
      let nativeDownlinkFallback = false
      let nativeDownlinkStartedAt = 0
      let nativeDownlinkRenderSeen = false
      let nativeDownlinkFallbackNotified = false

      const nativeDownlinkOwned = (): boolean => {
        const s = get()
        return !!s.nativeVoiceActive && s.nativeVoiceStatus === 'active' && !nativeDownlinkFallback
      }

      const resetNativeDownlinkWatch = () => {
        nativeDownlinkFallback = false
        nativeDownlinkStartedAt = Date.now()
        nativeDownlinkRenderSeen = false
        nativeDownlinkFallbackNotified = false
      }

      // M7-1（task-55）修复：on 模式下图形承担全部出声，SDK 元素必须始终 muted/volume=0；
      // 所有旧元素音量/静音写入统一经此入口，避免 attach 后或音量/静音切换把元素重新放开造成双声。
      // 2.2.0 W3：NAE 下行生效期间同理（Rust 是唯一出声路径）。
      const writeLegacyRemoteAudio = (
        el: HTMLAudioElement | HTMLVideoElement | null | undefined,
        next: { volume: number; muted: boolean },
      ) => {
        if (!el) return
        if (getVoiceGraphMode() === 'on' || nativeDownlinkOwned()) {
          el.muted = true
          el.volume = 0
          return
        }
        el.volume = Math.max(0, Math.min(1, next.volume))
        el.muted = next.muted
      }

      /** 把当前音量/静音语义重新投影到所有远端元素（含 bot 与共享音）。 */
      const applyLegacyAudioRouting = () => {
        const s = get()
        remoteAudioEls.forEach((el) => {
          const uid = el.dataset.identity || ''
          const userVol = s.userVolumes[uid] ?? 100
          writeLegacyRemoteAudio(el, { volume: (userVol / 100) * (s.spkVolume / 100), muted: s.speakerMuted })
        })
        botMusicAudioEls.forEach((el) => writeLegacyRemoteAudio(el, { volume: 1, muted: false }))
        botTtsAudioEls.forEach((el) => writeLegacyRemoteAudio(el, { volume: 1, muted: false }))
        writeLegacyRemoteAudio(screenshareVideoEl, { volume: s.ssVolume / 100, muted: s.ssMuted })
      }

      // 把某人的按人音量应用到其所有远端音频元素。
      // 元素定位：attach 时在 dataset.identity 记录说话人 identity（= userId）；
      // 同一人可能有多条普通音轨（remoteAudioEls 是数组），故遍历过滤而非 Map 索引。
      // 与全局的关系：全局静音走 el.muted（toggleSpeaker），两者互不覆盖；
      // 全局音量与按人音量共用 el.volume，故相乘合成，避免任一侧抹平另一侧。
      const applyUserVolumeEls = (uid: string) => {
        const userVol = get().userVolumes[uid] ?? 100
        const spkVol = get().spkVolume
        const v = Math.max(0, Math.min(1, (userVol / 100) * (spkVol / 100)))
        remoteAudioEls.forEach((el) => {
          if (el.dataset.identity === uid) writeLegacyRemoteAudio(el, { volume: v, muted: el.muted })
        })
        // M7-1（task-55）：最小镜像——同一 0–1 值同步到图 participantGain；
        // off 下不调用（与 2.0.2 等价），dB 映射/duck/持久化归 M7-2。
        if (isVoiceGraphEnabled()) voiceAudioGraph.setParticipantVolumePercent(uid, userVol)
        // T-P42-03：全原生模式下行由 NAE mixer 出声——按人增益直接驱动 naeSetUserGain
        //（合成口径与 legacy 相同：user% × spk% → 0–2.0 线性；旧 preload 无桥时静默跳过）。
        // mixer 轨道 identity 带 VOICE_NATIVE_IDENTITY_SUFFIX（{uid}:voice-native），裸
        // uid 在 set_user_gain 精确匹配下 affected=0——必须拼后缀才能命中（台架实测）。
        if (rendererRoomSkipped) {
          const nv = nativeVoiceApi()
          const gain = Math.max(0, Math.min(2, (userVol / 100) * (spkVol / 100)))
          const nativeIdentity = uid + VOICE_NATIVE_IDENTITY_SUFFIX
          try { void (nv as any)?.naeSetUserGain?.(nativeIdentity, gain)?.catch?.(() => {}) } catch {}
        }
      }

      const persistVoiceSettings = () => {
        try {
          const s = get()
          localStorage.setItem('rrt_settings_voice', JSON.stringify({
            aec: s.aec,
            agc: s.agc,
            autoGain: s.autoGain,
            vadSensitivity: s.vadSensitivity,
            inputMode: s.inputMode,
            inputDeviceId: s.inputDeviceId,
            outputDeviceId: s.outputDeviceId,
            // M5-2 / 2.2.0 W2：nativeAudioMode 字符串二态（off/on）；旧线开关不再持久化。
            nativeAudioV2: s.nativeAudioV2,
            // T-P41-03：nativeVideoV2 三态（off/shadow/on），NAE 视频下行开关。
            nativeVideoV2: s.nativeVideoV2,
            sfxVolume: s.sfxVolume,
            sfxMuted: s.sfxMuted,
            voiceConnectionMode: s.voiceConnectionMode,
            audioQuality: s.audioQuality,
            pttHotkey: s.pttHotkey,
          }))
        } catch {}
      }

      const clearTimers = () => {
        if (connectTimer) { clearTimeout(connectTimer); connectTimer = null }
      }

      const clearAudioElements = () => {
        remoteAudioEls.forEach((el) => el.remove())
        remoteAudioEls = []
        botMusicAudioEls.forEach((el) => el.remove())
        botMusicAudioEls.clear()
        botTtsAudioEls.forEach((el) => el.remove())
        botTtsAudioEls.clear()
        botSfxAudioEls.forEach((el) => el.remove())
        botSfxAudioEls.clear()
        if (isVoiceGraphEnabled()) voiceAudioGraph.setTtsActive(false)
      }

      // M7-1（task-55）：图切回旧路径（on→shadow/off）时按旧语义恢复元素属性，
      // 保证「关图即回到 2.0.2 行为」；legacy 路径自己仍会写元素属性，这里只兜底图切换瞬间。
      voiceAudioGraph.setLegacyElementRestorer(applyLegacyAudioRouting)

      // M7-2（task-56）：把 store 音量真源一次性投影到图（建图/重连后调用）。
      // off 下不调用任何图方法（与 2.0.2 等价）。
      const applyGraphVolumes = () => {
        if (!isVoiceGraphEnabled()) return
        const st = get()
        voiceAudioGraph.setMasterMuted(st.speakerMuted || st.deafened)
        voiceAudioGraph.setMasterVolumePercent(st.spkVolume)
        voiceAudioGraph.setBusVolumePercent('music', st.musicVolume)
        voiceAudioGraph.setBusVolumePercent('tts', st.ttsVolume)
        voiceAudioGraph.setBusVolumePercent('ss', st.ssMuted ? 0 : st.ssVolume)
        voiceAudioGraph.setBusVolumePercent('sfx', st.sfxVolume)
        voiceAudioGraph.setSolo(st.soloUserId)
        for (const [uid, vol] of Object.entries(st.userVolumes)) {
          voiceAudioGraph.setParticipantVolumePercent(uid, vol)
        }
      }

      // M7-2（task-56）：ActiveSpeakersChanged 主通道缺失/滞后时，用每人 analyser RMS 兜底。
      const stopSpeakingFallback = () => {
        if (speakingFallbackTimer) {
          clearInterval(speakingFallbackTimer)
          speakingFallbackTimer = null
        }
        speakingHits.clear()
      }
      const startSpeakingFallback = (room: any) => {
        stopSpeakingFallback()
        if (!isVoiceGraphEnabled()) return
        speakingFallbackTimer = setInterval(() => {
          if (get().room !== room || !isVoiceGraphEnabled()) return
          const ch = get().voiceChannelId
          if (!ch) return
          const list = get().participants[ch] || []
          if (list.length === 0) return
          const speaking = new Set<string>()
          for (const p of list) {
            const rms = voiceAudioGraph.getParticipantLevelRms(p.userId)
            if (rms >= VOICE_SPEAKING_RMS_THRESHOLD) {
              speakingHits.set(p.userId, (speakingHits.get(p.userId) || 0) + 1)
            } else {
              speakingHits.delete(p.userId)
            }
            if ((speakingHits.get(p.userId) || 0) >= 2) speaking.add(p.userId)
          }
          set((s) => {
            const arr = s.participants[ch]
            if (!arr) return
            for (const p of arr) p.speaking = speaking.has(p.userId)
          }, false, 'voice/speaking/fallback')
          voiceAudioGraph.setSpeakingActivity(speaking.size > 0)
        }, 200)
      }

      // 2.2.0 删旧线：cleanupNativeAudio（T51 流水线清理）已移除；NAE 会话由 nvApi.stop/abortSession 承担。

      // U11：启动（及页面 reload）时把恢复的 PTT 键位同步给主进程 before-input-event 拦截。
      // 主进程不持久化键位（localStorage 属渲染层），以渲染层下发为准。
      try { (window as any).electronAPI?.setPttHotkey?.(savedVoice.pttHotkey || null) } catch {}
      // U11 PTT 当前按下态（模块级，防 down/up 乱序与重复下发）
      let pttActive = false

      return {
        room: null,
        voiceChannelId: null,
        isInVoiceRoom: false,
        status: 'idle',
        muted: false,
        adminMuted: false,
        speakerMuted: false,
        micVolume: readVolumePercent(savedVolumes?.mic, 100),
        spkVolume: readVolumePercent(savedVolumes?.master, 100),
        userVolumes: savedUserVolumes,
        participants: {},
        screenshareActive: false,
        screenshareSharing: false,
        screenshareWatching: false,
        screenShareSourceType: null,
        screenShareQuality: null,
        screenShareAudio: false,
        screenShareSuppressVoice: false,
        screenshareOwnerInfo: null,
        screenshareFrameRate: null,
        screenshareViewerCount: null,
        screenshareMaxViewers: null,
        screenShareViewMode: 'quality', // 默认画质模式（细节优先）
        ssVolume: readVolumePercent(savedVolumes?.screenshare, 100),
        ssMuted: false,
        sfxVolume: readVolumePercent(savedVolumes?.sfx, typeof savedVoice.sfxVolume === 'number' ? savedVoice.sfxVolume : 100),
        sfxMuted: typeof savedVoice.sfxMuted === 'boolean' ? savedVoice.sfxMuted : false,
        musicVolume: readVolumePercent(savedVolumes?.music, 100),
        ttsVolume: readVolumePercent(savedVolumes?.tts, 100),
        deafened: false,
        soloUserId: null,
        connectionLatency: -1,
        reconnectAttempt: 0,
        screenshareViewportWidth: null,
        screensharePageHidden: false,
        screenshareVideoPaused: false,
        screenshareTrackAvailability: emptyTrackAvailability(),
        screenshareManualOverrideUntil: 0,
        screenShareSwitching: false,
        voiceRejoin: null,
        aec: typeof savedVoice.aec === 'boolean' ? savedVoice.aec : true,
        agc: typeof savedVoice.agc === 'boolean' ? savedVoice.agc : true,
        autoGain: typeof savedVoice.autoGain === 'boolean' ? savedVoice.autoGain : false,
        vadSensitivity: typeof savedVoice.vadSensitivity === 'number' ? savedVoice.vadSensitivity : 50,
        inputMode: savedVoice.inputMode === 'ptt' ? 'ptt' : 'vad',
        inputDeviceId: typeof savedVoice.inputDeviceId === 'string' ? savedVoice.inputDeviceId : '',
        outputDeviceId: typeof savedVoice.outputDeviceId === 'string' ? savedVoice.outputDeviceId : '',
        // 2.2.0 删旧线：nativeAudioEnabled/Status/Reason 已移除（T51 旧链路）。
        // M5-2 / 2.2.0 W3：nativeAudioMode 二态默认 on（自研引擎接管麦克风与扬声器）。
        // 保留显式 'off'（用户选择只收听）；未知/缺失值按默认 on。
        // 迁移：旧值 'shadow'（只探针不发麦）→ 'off'——迁移为 on 会在升级后意外让 NAE 接管发麦。
        // DES-20261208-01：设置项已下线，引擎恒开（忽略历史 off/shadow 持久化值）。
        nativeAudioV2: 'on',
        // T-P41-04：nativeVideoV2 三态，默认 off（NAE 不订视频，2.3.x 行为不变）；
        // 非法/缺失值一律迁移 off（口径与 main/nativeVideoOwner.migrateVideoSwitchMode
        // 一致——该纯函数单测覆盖；renderer 内联同款因 tsconfig 分层不含 src/main）。
        nativeVideoV2:
          savedVoice.nativeVideoV2 === 'shadow' || savedVoice.nativeVideoV2 === 'on' ? savedVoice.nativeVideoV2 : 'off',
        // T28 原生语音发布状态机
        nativeVoiceStatus: 'disabled',
        nativeVoiceReason: null,
        nativeVoiceActive: false,
        // T-P41-03：native 视频帧通道激活态（MessagePort 打开成功后 true）
        nativeVideoActive: false,
        audioDeviceRevision: 0,
        joinError: null,
        // A4/N28：连接模式默认 auto；持久化恢复时容错（非合法值一律回 auto）
        voiceConnectionMode: savedVoice.voiceConnectionMode === 'force_tcp' ? 'force_tcp' : 'auto',
        // C 档音质档：默认 auto（跟随频道）；容错恢复
        audioQuality: savedVoice.audioQuality === 'high' || savedVoice.audioQuality === 'ultra'
          ? savedVoice.audioQuality
          : DEFAULT_GLOBAL_AUDIO_QUALITY,
        // U11 PTT 键位：''=未设置（不拦截任何键，避免误伤输入框打字）
        pttHotkey: typeof savedVoice.pttHotkey === 'string' ? savedVoice.pttHotkey : '',

        joinVoice: async (channelId, opts) => {
          clearTimers()
          const relayOnce = opts?.relayOnce === true
          // M5 D3（task-51）：非自动重连来源的手动进房（双击频道/切换频道）取消进行中的自动重连。
          if (opts?.rejoin !== true) {
            rejoinController.cancel('manual')
          }
          // 失败阶段标记：catch 里据此归类 token_failed / signaling_failed（post=已连接后的阶段）
          let failureStage: 'token' | 'connect' | 'post' = 'token'

          const serverInfo = useServerStore.getState().info
          if (serverInfo?.initialized && serverInfo.webVoiceEnabled === false) {
            throw new Error(WEB_VOICE_LOCKED_TEXT)
          }

          const oldRoom = get().room
          if (oldRoom) {
            await oldRoom.disconnect()
            clearAudioElements()
          }

          // 预取自己的进场/出场音文件（Discord 本地通知风格）：进房时拉取，
          // 进场音在连接成功后本地播放、出场音在离开时本地立即播放。
          // 无网络时序依赖，快速进出永远可靠。
          ownJoinSoundUrl = null
          ownJoinSoundVolume = 100
          ownLeaveSoundUrl = null
          ownLeaveSoundVolume = 100
          try {
            const sres = (await getSoundSettings()) as any
            const st = sres?.data
            if (st?.enabled !== false) {
              if (st?.joinSoundId) {
                const blob = await fetchSoundFile(st.joinSoundId)
                if (ownJoinSoundUrl) URL.revokeObjectURL(ownJoinSoundUrl)
                ownJoinSoundUrl = URL.createObjectURL(blob)
                ownJoinSoundVolume = typeof st.joinVolume === 'number' ? Math.max(0, Math.min(200, st.joinVolume)) : 100
              }
              if (st?.leaveSoundId) {
                const blob = await fetchSoundFile(st.leaveSoundId)
                if (ownLeaveSoundUrl) URL.revokeObjectURL(ownLeaveSoundUrl)
                ownLeaveSoundUrl = URL.createObjectURL(blob)
                ownLeaveSoundVolume = typeof st.leaveVolume === 'number' ? Math.max(0, Math.min(200, st.leaveVolume)) : 100
              }
            }
          } catch (e) {
            console.warn('[Voice] prefetch own join/leave sound failed:', e)
          }

          set((s) => {
            s.voiceChannelId = channelId
            s.isInVoiceRoom = true
            s.status = 'connecting'
            s.joinError = null
            resetScreenshareState(s)
          }, false, 'voice/join/start')

          // task-51 修复 2：自动重连失败时确保断开本次创建的 Room（connect 超时/中途
          // throw 的路径不会经过正常 disconnect，可能残留设备占用/发布）。
          let pendingRoom: Room | null = null
          try {
            const res = (await getVoiceToken(channelId)) as any
            if (!res?.data?.token) throw new Error('No voice token received')
            const token = res.data.token
            const serverInfo = useServerStore.getState().info
            const livekitUrl = res.data.livekitUrl || serverInfo?.livekitUrl
            if (!livekitUrl) throw new Error('LiveKit URL not configured')


            // C 档音质档：码率 = 频道 voiceQuality 覆盖 > 全局档位 > 64k（口径见 @lib/voiceQuality）。
            // 频道档位是服务端权威（voice_quality 落库 + GET /channels 回传 voiceQuality）；
            // U20 批次类型正式化：Channel.voiceQuality 已入 @shared/types 与 store 运行时
            // Channel（channelStore.fetchChannels 映射保留），此处直接读正式字段。
            const channelQuality = useChannelStore.getState().channels.find((c) => c.id === channelId)?.voiceQuality
            const audioBitrate = resolveAudioBitrate(get().audioQuality, channelQuality)

            // ===== T-P42-03 全原生分支：双全开且桥可用 → renderer 不再建 Room =====
            // NAE 会话即用户唯一 LiveKit 连接（{uid}:voice-native，JWT 承载 identity），
            // 音频/视频下行与共享发布全部经 NAE（P3/T-P41/T-P42-02 已收口）。
            // participants 走 REST 轮询、说话高亮走 naeLevels、按人音量走 naeSetUserGain。
            // 任一前提不满足（audio off / video off / 桥缺失）→ 落回下方 Chromium Room
            // 路径（兼容期回退，语义不变）。
            const nvApiFull = nativeVoiceApi()
            // 任一前提不满足（audio off / video off / 桥缺失）→ 落回下方
            // Chromium Room 路径（语义不变）。
            const fullNativeCandidate =
              (!!nvApiFull &&
                typeof (nvApiFull as any).start === 'function' &&
                get().nativeAudioV2 === 'on' && get().nativeVideoV2 === 'on')
            if (fullNativeCandidate) {
              failureStage = 'post'
              try {
                const self = useAuthStore.getState().user
                if (!self) throw new Error('未登录')
                const identity = `${self.id}${VOICE_NATIVE_IDENTITY_SUFFIX}`
                const tokenRes = await getVoiceToken(channelId, identity) as any
                if (!tokenRes?.data?.token) throw new Error('native voice token failed')
                const nvUrl = tokenRes.data.livekitUrl || serverInfo?.livekitUrl
                if (!nvUrl) throw new Error('LiveKit URL not configured')
                const deviceName = await resolveCpalDeviceName(get().inputDeviceId, 'audioinput')
                const renderDeviceName = await resolveCpalDeviceName(get().outputDeviceId, 'audiooutput')
                const startRes = await (nvApiFull as any).start({
                  url: nvUrl,
                  token: tokenRes.data.token,
                  identity,
                  deviceName,
                  renderDeviceName,
                  paused: get().muted,
                  gainDb: micVolumeToDb(get().micVolume),
                  maxBitrate: audioBitrate,
                  dtx: true,
                  queueSizeMs: 20,
                  videoDownlink: true,
                })
                if (!startRes?.ok) throw new Error(startRes?.reason || '原生发布启动失败')
                set((s) => {
                  s.room = null
                  s.nativeVoiceActive = true
                  s.nativeVoiceStatus = 'active'
                  s.nativeVoiceReason = null
                }, false, 'voice/fullNative/active')
                rendererRoomSkipped = true
                roomVideoCapKbps = parseVideoCapFromToken(tokenRes.data.token)
                roomVideoCapWarned = false
                // T-P42-03：全原生模式不启动 renderer 丢包上报器——其数据源是
                // renderer Room 的 receiver stats（回调 !room 即自停），本端接收侧
                // 统计由 NAE 会话承载，renderer 无该数据面。
                // 进场音/事件音/托盘：与 Room 路径同语义（本地事件模型，不依赖房间事件）
                if (ownJoinSoundUrl) {
                  playOwnSfx(ownJoinSoundUrl, ownJoinSoundVolume)
                  ownJoinSoundUrl = null
                }
                playEventSound('join')
                sendTrayState(get().muted ? 'voice-muted' : 'voice')
                // REST participants 轮询（权威快照；WS voice_participants_updated 快照
                // 事件在此模式也照常消费，轮询只兜「事件丢失/静默不一致」）
                void get().fetchParticipants(channelId)
                if (fullNativeParticipantsTimer) clearInterval(fullNativeParticipantsTimer)
                fullNativeParticipantsTimer = setInterval(() => {
                  const ch = get().voiceChannelId
                  if (!ch || !get().isInVoiceRoom) return
                  void get().fetchParticipants(ch)
                }, 3000)
                // 说话高亮：naeLevels 轮询（≈30Hz 窗口读取即重置；迟滞 2 帧）
                if (fullNativeSpeakingTimer) clearInterval(fullNativeSpeakingTimer)
                fullNativeSpeakingTimer = setInterval(() => {
                  const nv = nativeVoiceApi()
                  if (!nv?.naeLevels) return
                  void nv.naeLevels().then((r) => {
                    if (!r?.ok || !r.levels) return
                    const ch = get().voiceChannelId
                    if (!ch) return
                    const ids = new Set<string>()
                    for (const u of r.levels.users || []) {
                      const id = normalizeVirtualIdentity(String(u.identity || ''))
                      if (!id || id === useAuthStore.getState().user?.id) continue
                      // 迟滞：连续 2 帧超阈才算「说话」，连续 2 帧低于才算停（对齐 legacy fallback）
                      const hits = (fullNativeSpeakingHits.get(id) ?? 0)
                      const above = (u.rmsDb ?? -120) > -45 // ≈VOICE_SPEAKING_RMS_THRESHOLD(0.0056)=-45dB
                      const next = above ? Math.min(2, hits + 1) : Math.max(-2, hits - 1)
                      fullNativeSpeakingHits.set(id, next)
                      if (next >= 2) ids.add(id)
                    }
                    set((s) => {
                      const arr = s.participants[ch]
                      if (!arr) return
                      for (const p of arr) p.speaking = ids.has(p.userId)
                    }, false, 'voice/speaking/fullNative')
                  }).catch(() => {})
                }, 120)
                // 服务端登记进房（参与者表/广播）
                try { await apiJoinVoiceChannel(channelId) } catch (e) {
                  console.warn('[Voice] full-native join API failed:', e)
                }
                // 屏幕共享房间态拉取（与 Room 路径同语义）
                try {
                  const ssRes = (await getScreenshareStatus(channelId)) as any
                  const ssData = ssRes?.data
                  if (ssData?.active) {
                    const selfId = useAuthStore.getState().user?.id
                    const isGhostSelf = ssData.userId && selfId && ssData.userId === selfId && !get().screenshareSharing
                    if (isGhostSelf) {
                      apiStopScreenshare(channelId).catch(() => {})
                    } else {
                      set((s) => {
                        s.screenshareActive = true
                        s.screenshareOwnerInfo = ssData.userId
                          ? { userId: ssData.userId, username: resolveScreenshareOwnerName(ssData.userId, ssData.username) }
                          : null
                        s.screenShareQuality = ssData.resolution || null
                        s.screenshareFrameRate = ssData.frameRate || null
                        s.screenShareAudio = !!ssData.shareAudio
                        s.screenShareSuppressVoice = !!ssData.suppressVoice
                      }, false, 'voice/fullNative/screenshare-state')
                    }
                  }
                } catch {}
                set((s) => { s.status = 'connected' }, false, 'voice/fullNative/connected')
                return
              } catch (e) {
                // 全原生失败 → 回退 Chromium Room 路径（兼容期语义：换桥/换设置可救）
                console.warn('[Voice] full-native join failed, falling back to Chromium room:', e)
                rendererRoomSkipped = false
                if (fullNativeParticipantsTimer) { clearInterval(fullNativeParticipantsTimer); fullNativeParticipantsTimer = null }
                if (fullNativeSpeakingTimer) { clearInterval(fullNativeSpeakingTimer); fullNativeSpeakingTimer = null }
                fullNativeSpeakingHits.clear()
                set((s) => {
                  s.nativeVoiceActive = false
                  s.nativeVoiceStatus = 'failed'
                  s.nativeVoiceReason = e instanceof Error ? e.message : String(e)
                }, false, 'voice/fullNative/fallback')
                failureStage = 'connect'
                // 继续走下方 Room 路径（不 rethrow）
              }
            }

            const room = new Room({
              adaptiveStream: true,
              dynacast: true,
              audioCaptureDefaults: {
                echoCancellation: get().aec !== false,
                // 注意绑定语义（U19 修正过 UI 错标）：voiceStore.agc 喂给 WebRTC noiseSuppression；
                // autoGainControl 用独立的 autoGain。二者是不同设置项，勿再合并。
                noiseSuppression: get().agc !== false,
                autoGainControl: get().autoGain === true,
                deviceId: get().inputDeviceId || undefined,
                // P0-3：livekit-client 的 defaultCaptureOptions 会注入 voiceIsolation:true
                // （浏览器原生「语音隔离」），与降噪叠加会出现「水下感/吞字」，且设置页
                // 的 AEC/NS/AGC 三个开关无法覆盖它。这里显式关闭；NS 只由上面的
                // noiseSuppression 决定（对应 设置 → 语音 → 噪声抑制）。
                voiceIsolation: false,
              },
              // livekit-client 2.19 无 audioBitrate 字段，音频码率经 publishDefaults.audioPreset；
              // Room 内部对 publishDefaults 浅合并，只传 audioPreset 不影响其余默认。
              publishDefaults: { audioPreset: { maxBitrate: audioBitrate } },
            })
            pendingRoom = room

            room
              .on(RoomEvent.Connected, () => {
                // 守卫：仅处理当前活跃房间的连接成功事件
                // 与 Disconnected 守卫对称，防止旧房间异步 Connected 事件误清新房间定时器与状态
                if (get().room !== room) return
                clearTimers()
                set((s) => {
                  s.status = 'connected'
                }, false, 'voice/connected')
                // M7-1（task-55）：图懒创建；创建失败自动留在 off，旧元素路径继续出声。
                // M7-2（task-56）：建图成功后投影音量真源 + 启动说话兜底轮询。
                if (isVoiceGraphEnabled()) {
                  void voiceAudioGraph.ensureGraph().then((ok) => {
                    if (!ok || get().room !== room) return
                    applyGraphVolumes()
                    startSpeakingFallback(room)
                    // M7-3：建图/重连后应用期望输出设备（on 模式带 sinkId 重建；shadow 仅更新期望值）
                    void voiceAudioGraph.setOutputDevice(get().outputDeviceId || null).then(() => {
                      reportVoiceGraphStateBestEffort()
                    })
                  })
                }
                // 自己的进场音：连接成功后本地播放（TeamSpeak 本地事件音模型——
                // 服务端不再广播音频，自己进场音的唯一来源就是本地播放）。
                // 预取阶段已按个人 enabled 开关判断；不受 sfxMuted（屏蔽他人）影响。
                // 走 playOwnSfx：若上一条（出场音）未播完先打断，避免进/出音重叠。
                if (ownJoinSoundUrl) {
                  playOwnSfx(ownJoinSoundUrl, ownJoinSoundVolume)
                  ownJoinSoundUrl = null
                }
                // DES-20261007-01 事件提示音：自己成功进频道（与上方服务端绑定的进场音并存，
                // 独立开关见 设置→语音提示音→事件提示音）；托盘同步为语音态（静音则 voice-muted）
                playEventSound('join')
                sendTrayState(get().muted ? 'voice-muted' : 'voice')
                // C3：观看端加入时，共享轨可能已发布（TrackPublished 不再触发）。
                // T-P3A-01 单轨化：统一走 screenshareTrackPolicy——screen-quality 恒订阅
                // （旧双轨口径在 smooth 偏好下会把它退订，导致入会即黑屏）。
                // T-P3B-09 双轨：先从已发布轨刷新 trackAvailability，再走统一评估入口
                // （按视口宽选轨；发布端 motion 轨未开时自动降级 quality）。
                try {
                  const avail = emptyTrackAvailability()
                  for (const participant of room.remoteParticipants.values()) {
                    for (const pub of participant.getTrackPublications()) {
                      if (pub.source !== LkTrack.Source.ScreenShare) continue
                      if (pub.kind === LkTrack.Kind.Audio) continue
                      if (pub.trackName === SINGLE_TRACK_NAME) avail.quality = true
                      if (pub.trackName === MOTION_TRACK_NAME) avail.smooth = true
                    }
                  }
                  set((s) => { s.screenshareTrackAvailability = avail }, false, 'voice/track/avail-sync')
                  get().applyScreenshareTrackPolicy('join-sync')
                } catch {}
              })
              .on(RoomEvent.Disconnected, (reason) => {
                // 守卫：仅处理当前活跃房间的断开事件
                // leaveVoice 中 room.disconnect() 未 await，旧房间的 Disconnected 事件异步触发时
                // 若用户已重新加入新房间，get().room 已是新房间，需忽略避免误断新房间与重置状态
                if (get().room !== room) return
                // H3（task-186）：断开原因分档——管理员踢人（PARTICIPANT_REMOVED）与服务端重启
                // 要给出可区分的提示，且**绝不自动重连**（这是踢人语义的一部分：不许用户被动回房间）。
                const explanation = explainVoiceDisconnect(typeof reason === 'number' ? reason : undefined)
                const channelId = get().voiceChannelId
                // M5 D3（task-51）：network 类断线自动回房前先处理「重连尝试中的再次断线」。
                // joinVoice 失败也会触发本事件：此时 controller 视为本次尝试失败并继续退避，
                // 不得重新 start / 清零计数，也不得再次 leaveVoice（避免递归清理）。
                if (explanation.category === 'network' && channelId) {
                  if (rejoinController.noteDisconnected(channelId)) return
                  if (shouldAutoRejoin({ category: explanation.category, channelId })) {
                    // 保留 voiceChannelId/isInVoiceRoom 让面板按钮可点；清空房间/原生/共享运行时，
                    // 屏幕共享不自动恢复（resetScreenshareState）。重连成功后由 joinVoice 完整路径重建。
                    const nvApi = nativeVoiceApi()
                    if (nvApi) {
                      try { nvApi.stop().catch(() => {}) } catch {}
                    }
                    if (activeScreenShareTrack) {
                      activeScreenShareTrack.detach()
                      activeScreenShareTrack = null
                    }
                    screenshareVideoEl = null
                    stopSpeakingFallback()
                    clearAudioElements()
                    set((s) => {
                      s.room = null
                      s.status = 'reconnecting'
                      s.reconnectAttempt = 0
                      s.nativeVoiceActive = false
                      s.nativeVoiceStatus = 'disabled'
                      s.nativeVoiceReason = null
                      s.joinError = null
                      resetScreenshareState(s)
                    }, false, 'voice/rejoin/pending')
                    useUIStore.getState().addToast({
                      type: 'warning',
                      title: '语音连接已断开',
                      content: '正在尝试自动重连…',
                      duration: 4000,
                    })
                    rejoinController.start(channelId, explanation.category)
                    return
                  }
                }
                if (isVoiceGraphEnabled()) voiceAudioGraph.clearTracks()
                get().leaveVoice({ origin: explanation.category })
                if (explanation.title) {
                  useUIStore.getState().addToast({
                    type: explanation.category === 'network' ? 'warning' : 'error',
                    title: explanation.title,
                    content: explanation.content,
                    duration: explanation.category === 'kick' ? 8000 : 4000,
                  })
                }
              })
              .on(RoomEvent.Reconnecting, () => {
                set((s) => { s.status = 'reconnecting' }, false, 'voice/reconnecting')
              })
              .on(RoomEvent.Reconnected, () => {
                // 守卫：仅处理当前活跃房间的重连成功事件（与 Connected/Disconnected 对称）
                if (get().room !== room) return
                set((s) => { s.status = 'connected' }, false, 'voice/reconnected')
                // M7-1（task-55）：LiveKit 自愈后若 ctx 被挂起/图丢失，重新拉起。
                // M7-2（task-56）：重连成功后重新投影音量 + 兜底轮询。
                if (isVoiceGraphEnabled()) {
                  void voiceAudioGraph.ensureGraph().then((ok) => {
                    if (!ok || get().room !== room) return
                    applyGraphVolumes()
                    startSpeakingFallback(room)
                    // M7-3：建图/重连后应用期望输出设备（on 模式带 sinkId 重建；shadow 仅更新期望值）
                    void voiceAudioGraph.setOutputDevice(get().outputDeviceId || null).then(() => {
                      reportVoiceGraphStateBestEffort()
                    })
                  })
                }
                // 服务端重启（CleanupOnStartup 清了 voice_participants）或 LiveKit 短暂中断后，
                // 本地 LiveKit 重连成功但服务端 DB 里可能已没有自己的参与者记录，导致成员列表塌陷。
                // 幂等重调 /api/voice/join 重建 DB 记录（服务端已存在则 return nil），
                // 并触发 voice_participants_updated 广播让全房间列表恢复。
                const chId = get().voiceChannelId
                if (chId) {
                  apiJoinVoiceChannel(chId).catch(() => {})
                }
              })
              .on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
                get().handleTrackSubscribed(track, publication, participant)
              })
              .on(RoomEvent.TrackUnsubscribed, (track, publication, participant) => {
                get().handleTrackUnsubscribed(track, publication, participant)
              })
              .on(RoomEvent.TrackPublished, (publication, participant) => {
                get().handleTrackPublished(publication, participant)
              })
              .on(RoomEvent.TrackUnpublished, (publication, participant) => {
                // T-P3B-09：发布端 motion 轨下线（setSmoothTrackEnabled(false)/stop）→
                // 刷新可用性并重评估（期望 smooth 时自动降级 quality）。
                if (get().room !== room) return
                if (!publication || publication.source !== LkTrack.Source.ScreenShare) return
                if (publication.kind === LkTrack.Kind.Audio) return
                const name = publication.trackName || ''
                if (name !== SINGLE_TRACK_NAME && name !== MOTION_TRACK_NAME) return
                set((s) => {
                  const avail = { ...s.screenshareTrackAvailability }
                  if (name === SINGLE_TRACK_NAME) avail.quality = false
                  if (name === MOTION_TRACK_NAME) avail.smooth = false
                  s.screenshareTrackAvailability = avail
                }, false, 'voice/track/avail-unpub')
                ssLog(`track unpublished: ${name} → availability=${JSON.stringify(get().screenshareTrackAvailability)}`)
                get().applyScreenshareTrackPolicy('track-unpublished:' + name)
              })
              .on(RoomEvent.ParticipantDisconnected, (participant: any) => {
                // M7-1（task-55）：参与者离开 → 清该 identity 在播放图内的残留 source（F9）。
                // off 下不启用图，保持旧元素清理路径不变（TrackUnsubscribed 仍会 remove 元素）。
                if (get().room !== room) return
                if (!isVoiceGraphEnabled()) return
                const identity = normalizeVirtualIdentity(participant?.identity || '')
                if (identity) voiceAudioGraph.removeParticipant(identity)
              })

            // M7-2（task-56）：LiveKit 活跃说话人（主通道）；mock/旧 SDK 无该枚举时静默跳过。
            const activeSpeakersEvent = (RoomEvent as any).ActiveSpeakersChanged
            if (activeSpeakersEvent) {
              room.on(activeSpeakersEvent, (speakers: any[]) => {
                if (get().room !== room) return
                get().handleActiveSpeakersChanged(speakers || [])
              })
            }

            connectTimer = setTimeout(() => {
              // A4/N28：10s 内连接未完成（ICE 未收敛，典型为 UDP 7882 被防火墙拦截）
              // → 分类 media_timeout。此前此路径静默断开，用户毫无感知。
              // 不走 leaveVoice：其语义是「用户离开」（播出场音、清 joinError）；
              // 超时属加入失败，仅复位加入中状态，joinError 留给错误面板/兜底 toast。
              set((s) => {
                s.joinError = {
                  kind: 'media_timeout',
                  detail: relayOnce ? '强制 TCP（TURN 中继）连接超时' : 'ICE 候选交换未在 10 秒内完成',
                  channelId,
                  relayAttempted: relayOnce,
                }
              }, false, 'voice/join/media-timeout')
              // 先复位 room 引用再 disconnect：Disconnected 事件（可能异步到达）经
              // get().room !== room 守卫直接返回，不会误走 leaveVoice 清掉 joinError
              set((s) => {
                s.room = null
                s.status = 'idle'
                s.isInVoiceRoom = false
                s.voiceChannelId = null
              }, false, 'voice/join/timeout-reset')
              try { room.disconnect() } catch {}
            }, 10000)

            // 在 connect 前将 room 写入状态，使 Connected 守卫 (get().room !== room) 能正确放行
            // 否则 Connected 事件在 await room.connect() 期间触发时，get().room 仍为 null，
            // 守卫会误判为旧房间事件而跳过 clearTimers()，导致 10s 定时器触发误断开
            set((s) => { s.room = room as any }, false, 'voice/room/pre-connect')

            // LiveKit URL localhost 兜底重写（服务端未配置 RRT_LIVEKIT_URL 时）
            const rewrittenLivekitUrl = rewriteLiveKitUrl(livekitUrl)

            // 可达性预检：先 HEAD 探测 livekitUrl，避免 10s 超时
            // ws:// → http://, wss:// → https://（fetch 不支持 ws 协议）
            // 注意：预检失败仅打印警告，不阻止连接（与 web/voice 一致）
            // Electron file:// origin fetch HTTPS 自签名证书会失败，但不能因此阻止连接
            const probeUrl = rewrittenLivekitUrl.replace(/^ws:\/\//, 'http://').replace(/^wss:\/\//, 'https://')
            try {
              await fetch(probeUrl, { method: 'HEAD', mode: 'no-cors' })
            } catch (e) {
              console.warn('[Voice] LiveKit probe failed:', e)
            }

            // A4/N28：强制 TCP / 单次 TCP 重试 → ICE 仅走 TURN 中继。
            // rtcConfig 经 Room.connect 第三参（RoomConnectOptions.rtcConfig）透传，
            // iceTransportPolicy:'relay' 让浏览器只收集中继候选（STUN 候选天然被排除）；
            // 字段核实与防御性过滤见 buildRelayRtcConfig 注释（@lib/voiceJoinErrors）。
            // 自动模式保持两参调用形状不变（入房参数与接线前逐字节一致）。
            const wantRelay = relayOnce || get().voiceConnectionMode === 'force_tcp'
            const connectOpts = wantRelay
              ? ({ rtcConfig: buildRelayRtcConfig((res.data as any)?.iceServers) } as any)
              : undefined
            failureStage = 'connect'
            if (connectOpts) {
              await room.connect(rewrittenLivekitUrl, token, connectOpts)
            } else {
              await room.connect(rewrittenLivekitUrl, token)
            }
            failureStage = 'post'
            // 竞态守卫：connect resolve 前 10s 计时器已触发（已复位 room/state）→ 视为失败退出，
            // 避免后续 startAudio/原生发布/join API 在已被判死的会话上继续执行。
            if (get().room !== room) {
              throw new Error('voice join superseded by connect timeout')
            }

            // T-P3C-08：解析服务端下发的房间视频码率上限（token metadata
            // video_max_kbps，T-P3C-03 签发）。存模块级 roomVideoCapKbps 供
            // startScreenshare 两路径钳制；leaveVoice 清零。解析失败=0（不限）。
            roomVideoCapKbps = parseVideoCapFromToken(token)
            roomVideoCapWarned = false
            if (roomVideoCapKbps > 0) {
              console.info(`[Voice] room video cap from token metadata: ${roomVideoCapKbps}kbps`)
            }
            // T-P3C-08：启动 30s 节流丢包上报（服务端 T-P3C-06 media-stats 端点）。
            startPacketLossReporter(channelId)

            // 解锁 audio playback：Electron autoplay 策略可能阻止音频播放
            // room.startAudio() 在用户交互上下文中（点击加入语音频道）调用 play()，
            // 确保后续 bot 音乐/远程用户音频能正常播放
            try {
              await room.startAudio()
            } catch (audioErr: any) {
              console.warn('[Voice] startAudio failed (autoplay may be blocked):', audioErr)
            }

            // T28 / 2.2.0 W2: 麦克风初始化——nativeAudioMode=on 时，经 main 进程
            // 编排器走原生发布（{uid}:voice-native 独立连接），NAE 是**唯一**发麦路径；
            // 失败只停麦只收听（不再回退 WebRTC，见 §4 W2）。

            const voiceState = get()
            // 2.2.0 W2：渲染层不再发布麦克风（NAE 是唯一发麦路径），join 末尾统一撤麦即可。

            const nvApi = nativeVoiceApi()

            // M5-1b（D1/D3）/ 2.2.0 W2：owner=nae 时才尝试原生发布（唯一发麦路径）；
            // owner=renderer（off / 能力不足）一律不发布麦克风（只收听）。
            let engineOwner: string | null = null
            let engineReason: string = ''
            let engineSwitchMode: string = ''
            if (nvApi) {
              // M5-2：进房前把用户二态设置同步给 main（env 紧急总开关优先由 main 处理）。
              try { await (nvApi as any).setSwitchMode?.(voiceState.nativeAudioV2) } catch {}
              try {
                const es: any = await (nvApi as any).getEngineState?.()
                engineOwner = typeof es?.state?.owner === 'string' ? es.state.owner : null
                engineReason = typeof es?.state?.reason === 'string' ? es.state.reason : ''
                engineSwitchMode = typeof es?.state?.switchMode === 'string' ? es.state.switchMode : ''
              } catch { /* 旧 main 无 getEngineState：按旧路径尝试 */ }
            }

            if (voiceState.nativeAudioV2 === 'on' && nvApi && (engineOwner === null || engineOwner === 'nae')) {
              try {
                // 1) 虚身份 token（服务端 GenerateTokenWithIdentity 放行 {uid}:voice-native）
                const self = useAuthStore.getState().user
                if (!self) throw new Error('未登录')
                const identity = `${self.id}${VOICE_NATIVE_IDENTITY_SUFFIX}`
                const tokenRes = await getVoiceToken(channelId, identity) as any
                if (!tokenRes?.data?.token) throw new Error('native voice token failed')
                const nvUrl = tokenRes.data.livekitUrl || serverInfo?.livekitUrl
                if (!nvUrl) throw new Error('LiveKit URL not configured')
                // 2) main 进程编排器：采集自检 → 独立连接发布
                // 2.2.0 W3：设备字段传 cpal 设备名（由浏览器 deviceId 的 label 解析），
                // 不再把不透明 deviceId 交给 Rust（会 NoDevice）。
                const deviceName = await resolveCpalDeviceName(voiceState.inputDeviceId, 'audioinput')
                const renderDeviceName = await resolveCpalDeviceName(voiceState.outputDeviceId, 'audiooutput')
                const startRes = await nvApi.start({
                  url: nvUrl,
                  token: tokenRes.data.token,
                  identity,
                  deviceName,
                  renderDeviceName,
                  paused: voiceState.muted,
                  // P0-4：传给原生编排器的是 dB（-20..+12），不再传 0-2 线性倍率
                  gainDb: micVolumeToDb(voiceState.micVolume),
                  // P0-1/P0-5/P0-7：码率档位随启动参数传入原生发布端；
                  // LiveKit Rust SDK 只暴露 max_bitrate（application/complexity 不可达）。
                  maxBitrate: audioBitrate,
                  dtx: true,
                  queueSizeMs: 20,
                  // T-P41-04：NAE 视频下行开关注入（off=立即退订默认；shadow/on=订阅解码入环）。
                  // main 侧 decideVideoDownlink 按 env > 用户设置终裁，此值仅作意图信号。
                  videoDownlink: voiceState.nativeVideoV2 !== 'off',
                })
                if (!startRes?.ok) throw new Error(startRes?.reason || '原生发布启动失败')
                // 原生路径成功：主连接不发布麦克风（join 末尾统一撤麦，NAE 独占发麦）
                set((s) => {
                  s.nativeVoiceActive = true
                  s.nativeVoiceStatus = 'active'
                  s.nativeVoiceReason = null
                }, false, 'voice/nativeVoice/active')
                // 2.2.0 W3：Rust 接管出声——立即让 renderer 元素静音（含已 attach 的轨），
                // 并启动下行验证（stats.renderFrames>0 才认为真的在出声）。
                resetNativeDownlinkWatch()
                applyLegacyAudioRouting()
              } catch (e) {
                const reason = e instanceof Error ? e.message : String(e)
                console.warn('[Voice] 原生语音发布失败，停麦只收听:', reason)
                // 2.2.0 W2：失败不再回退浏览器麦克风——清理可能残留的原生会话，
                // join 末尾无条件撤麦，保证主连接上不会出现渲染层麦。
                // M5-2：必须用 abortSession（不派发 switch/stopped），否则 main 的
                // stopSession 会把刚落的 failed 状态覆盖成 disabled（C6 注入实测）。
                try {
                  if (typeof (nvApi as any).abortSession === 'function') await (nvApi as any).abortSession()
                  else await nvApi.stop()
                } catch {}
                set((s) => {
                  s.nativeVoiceActive = false
                  s.nativeVoiceStatus = 'failed'
                  s.nativeVoiceReason = reason
                }, false, 'voice/nativeVoice/failed')
                applyLegacyAudioRouting()
                useUIStore.getState().addToast({
                  type: 'warning',
                  title: '原生音频不可用，已停止发麦',
                  content: `原生音频引擎启动失败（${reason}），本次仅收听他人；可在「设置 → 关于」查看原因并导出诊断包`,
                  duration: 6000,
                })
              }
            } else if (voiceState.nativeAudioV2 === 'on' && nvApi && engineOwner === 'renderer') {
              // M5-1b / 2.2.0 W2：owner=renderer（能力不足）——不发麦、只收听，
              // 不弹 toast（进房即已知，设置页状态徽标会显示原因）。
              const disabledBySwitch = engineSwitchMode === 'off' || engineReason === 'switch-off'
              set((s) => {
                s.nativeVoiceActive = false
                s.nativeVoiceStatus = disabledBySwitch ? 'disabled' : 'failed'
                s.nativeVoiceReason = engineReason || null
              }, false, 'voice/nativeVoice/owner-renderer')
            } else if (voiceState.nativeAudioV2 !== 'off') {
              // 开关开但桥不可用：视为 failed。
              set((s) => {
                s.nativeVoiceActive = false
                s.nativeVoiceStatus = 'failed'
                s.nativeVoiceReason = 'nativeVoice 桥不可用'
              }, false, 'voice/nativeVoice/disabled')
            } else {
              set((s) => {
                s.nativeVoiceActive = false
                s.nativeVoiceStatus = 'disabled'
                s.nativeVoiceReason = '用户已关闭原生音频引擎'
              }, false, 'voice/nativeVoice/disabled')
            }

            // 2.2.0 W2 发麦门控：渲染层 WebRTC 麦克风路径已随兜底删除——**任何模式都不发布**
            // （off = 只收听；on = NAE 独占发麦）。显式置 false 而非省略：确保主连接上不存在
            // 残留的麦克风轨（如重连/复用场景），避免与 NAE 虚身份双发。
            try {
              await room.localParticipant.setMicrophoneEnabled(false)
            } catch (micErr) {
              console.warn('[Voice] Microphone disable failed:', micErr)
            }

            if (get().outputDeviceId && !isVoiceGraphEnabled()) {
              try { await room.switchActiveDevice('audiooutput', get().outputDeviceId) } catch {}
            }
            // M7-3：图启用时输出设备由播放图接管（ensureGraph/Connected 后应用 sinkId）
            if (isVoiceGraphEnabled()) {
              try { await voiceAudioGraph.setOutputDevice(get().outputDeviceId || null) } catch {}
            }

            // s.room 已在 connect 前设置（voice/room/pre-connect），此处不再重复赋值
            // task-51：自动重连尝试中，后端 join 失败必须抛回 controller 触发下一次退避，
            // 不能走「leaveVoice + toast」路径（否则重连上下文被清、且每次重试弹错误）。
            let joinApiError: unknown = null
            try {
              await apiJoinVoiceChannel(channelId)
            } catch (err) {
              joinApiError = err
            }
            if (joinApiError) {
              try { room.disconnect() } catch {}
              if (opts?.rejoin === true) throw joinApiError
              get().leaveVoice()
              // A4/N28：后端 join 失败并入 joined_api_failed 分类（既有专门 toast 语义保留；
              // leaveVoice 会清 joinError，故在其后写入）
              set((s) => {
                s.joinError = {
                  kind: 'joined_api_failed',
                  detail: (joinApiError as any)?.message || '后端 join 失败',
                  channelId,
                }
              }, false, 'voice/join/joined-api-failed')
              useUIStore.getState().addToast({
                type: 'error',
                title: '加入语音失败',
                content: (joinApiError as any)?.message || '后端 join 失败，请重试',
                duration: 5000,
              })
            }

            // 拉取当前频道屏幕共享状态，用于在用户点击“观看”前提示
            try {
              const ssRes = (await getScreenshareStatus(channelId)) as any
              const data = ssRes?.data
              if (data?.active) {
                // 幽灵共享兜底：若服务端认为共享者是自己，但本地 screenshareSharing=false
                // （说明是上次意外断连的残留，而非本次真在共享），不采信并主动清理服务端残留。
                // 对齐 KOOK/Oopz/TeamSpeak：重进频道 = 全新会话，默认不共享。
                const selfId = useAuthStore.getState().user?.id
                const isGhostSelf = data.userId && selfId && data.userId === selfId && !get().screenshareSharing
                if (isGhostSelf) {
                  apiStopScreenshare(channelId).catch(() => {})
                } else {
                  set((s) => {
                    s.screenshareActive = true
                    s.screenshareOwnerInfo = data.userId
                      ? { userId: data.userId, username: resolveScreenshareOwnerName(data.userId, data.username) }
                      : null
                    s.screenShareQuality = data.resolution || null
                    s.screenshareFrameRate = data.frameRate || null
                    s.screenShareAudio = !!data.shareAudio
                    s.screenShareSuppressVoice = !!data.suppressVoice
                    s.screenshareViewerCount = data.viewerCount ?? null
                    s.screenshareMaxViewers = data.maxViewers ?? null
                  }, false, 'voice/screenshare/status')
                }
              }
            } catch {
              // 屏幕共享状态不是关键路径，失败可忽略
            }
          } catch (err: any) {
            clearTimers()
            // 加入失败：回收未播放的进场音 blob
            if (ownJoinSoundUrl) {
              try { URL.revokeObjectURL(ownJoinSoundUrl) } catch {}
              ownJoinSoundUrl = null
            }
            if (opts?.rejoin === true) {
              // task-51：自动重连的一次尝试失败——保留 voiceChannelId/isInVoiceRoom 供下一次
              // 退避重试；状态保持 reconnecting，不写 joinError、不弹 toast（由 controller 汇总提示）。
              // 修复 2：connect/超时等路径可能留下未断开的 Room，先确保 disconnect 再清引用。
              if (pendingRoom) {
                try { pendingRoom.disconnect() } catch {}
                pendingRoom = null
              }
              try {
                const nvApi = nativeVoiceApi()
                if (nvApi) nvApi.stop().catch(() => {})
              } catch {}
              set((s) => {
                s.room = null
                s.status = 'reconnecting'
              }, false, 'voice/join/rejoin-error')
              throw err
            }
            set((s) => {
              s.room = null
              s.status = 'idle'
              s.isInVoiceRoom = false
              s.voiceChannelId = null
            }, false, 'voice/join/error')
            // A4/N28 失败分类：10s 计时器已先置 media_timeout（disconnect 引发的 reject
            // 汇入此 catch）则保留原分类；否则按失败阶段归类 token_failed / signaling_failed。
            const existing = get().joinError
            if (!(existing && existing.kind === 'media_timeout' && existing.channelId === channelId)) {
              const kind: VoiceJoinErrorKind = failureStage === 'connect' ? 'signaling_failed' : 'token_failed'
              set((s) => {
                s.joinError = { kind, detail: err?.message || String(err ?? '未知错误'), channelId }
              }, false, 'voice/join/classify')
            }
            throw err
          }
        },

        leaveVoice: async (opts) => {
          // M5 D3（task-51）：离开语音（用户手动/被踢/服务端关停/切服/登出）取消自动重连。
          rejoinController.cancel(opts?.origin ?? 'user')
          clearTimers()
          cancelMicOwnershipPoll()
          // T-P42-03：全原生模式轮询随离房收敛（participants/speaking），标记复位
          if (fullNativeParticipantsTimer) { clearInterval(fullNativeParticipantsTimer); fullNativeParticipantsTimer = null }
          if (fullNativeSpeakingTimer) { clearInterval(fullNativeSpeakingTimer); fullNativeSpeakingTimer = null }
          fullNativeSpeakingHits.clear()
          rendererRoomSkipped = false
          // T-P3C-08：停丢包上报器并清房间码率上限（跨会话不残留）。
          stopPacketLossReporter()
          roomVideoCapKbps = 0
          roomVideoCapWarned = false
          const room = get().room
          const channelId = get().voiceChannelId
          if (get().screenshareSharing) {
            get().stopScreenshare().catch(() => {})
          }
          if (activeScreenShareTrack) {
            activeScreenShareTrack.detach()
            activeScreenShareTrack = null
          }
          screenshareVideoEl = null
          // T-P41-03：离房分离 native 视频帧通道（关 port、清 nativeVideoActive）
          get().attachNativeVideo(null)
          // T-P3B-09：离房清切轨编排与订轨名（防跨会话悬挂定时器/回退到旧房间轨）
          clearSwitchState()
          ssActiveTrackName = null
          // 自己的出场音：本地立即播放（TeamSpeak sound scheme 风格），不依赖广播。
          // 预取阶段已按个人 enabled 开关判断；不受 sfxMuted（屏蔽他人）影响。
          // 若加入失败/未连接成功，尚未播放的进场音也在此回收，避免 blob 泄漏。
          if (ownJoinSoundUrl) {
            try { URL.revokeObjectURL(ownJoinSoundUrl) } catch {}
            ownJoinSoundUrl = null
          }
          if (ownLeaveSoundUrl) {
            // 走 playOwnSfx：若上一条（如进场音）未播完先打断，避免进/出音重叠。
            playOwnSfx(ownLeaveSoundUrl, ownLeaveSoundVolume)
            ownLeaveSoundUrl = null
          }
          // DES-20261007-01 事件提示音：自己离开/断开频道（非预期断线也经此收敛，
          // Disconnected 处理器会调用 leaveVoice）；托盘回到 online 态。
          // 与上方服务端绑定的出场音并存，独立开关见 设置→语音提示音→事件提示音。
          playEventSound('leave')
          sendTrayState('online')

          // 先通知服务端离开（他人会听到你的出场音广播），随后立即断开本地连接
          if (channelId) {
            apiLeaveVoiceChannel(channelId).catch(() => {})
          }
          if (room) {
            room.disconnect()
          }
          // T28：离开语音时停掉原生发布会话（{uid}:voice-native 虚连接不残留）
          const nvApi = nativeVoiceApi()
          if (nvApi) {
            try { await nvApi.stop() } catch {}
          }
          // M7-1（task-55）：离开语音销毁图（off 下不调用，保持 2.0.2 等价）。
          stopSpeakingFallback()
          if (isVoiceGraphEnabled()) voiceAudioGraph.disposeGraph()
          clearAudioElements()
          set((s) => {
            // 主动断开：立即把自己从该频道成员列表移除（乐观更新）。
            // 否则要等 ~12s 轮询或服务端 WS 快照才消失，期间自己仍显示在频道内。
            const selfId = useAuthStore.getState().user?.id
            if (channelId && selfId && s.participants[channelId]) {
              s.participants[channelId] = s.participants[channelId].filter((p) => p.userId !== selfId)
            }
            s.room = null
            s.voiceChannelId = null
            s.isInVoiceRoom = false
            s.status = 'idle'
            resetScreenshareState(s)
            s.reconnectAttempt = 0
            s.voiceRejoin = null
            s.nativeVoiceActive = false
            s.nativeVoiceStatus = 'disabled'
            s.nativeVoiceReason = null
            s.joinError = null
            s.adminMuted = false
          }, false, 'voice/leave')
        },

        cancelJoin: () => {
          rejoinController.cancel('manual')
          clearTimers()
          cancelMicOwnershipPoll()
          const room = get().room
          if (get().screenshareSharing) {
            get().stopScreenshare().catch(() => {})
          }
          if (room) room.disconnect()
          if (activeScreenShareTrack) {
            activeScreenShareTrack.detach()
            activeScreenShareTrack = null
          }
          screenshareVideoEl = null
          // T-P41-03：取消加入同样分离 native 视频帧通道
          get().attachNativeVideo(null)
          // T28：取消加入同样停掉原生会话（可能已在连接中途启动）
          const nvApiCancel = nativeVoiceApi()
          if (nvApiCancel) {
            nvApiCancel.stop().catch(() => {})
          }
          // M7-1（task-55）：取消加入销毁图（off 下不调用，保持 2.0.2 等价）。
          stopSpeakingFallback()
          if (isVoiceGraphEnabled()) voiceAudioGraph.disposeGraph()
          clearAudioElements()
          const channelId = get().voiceChannelId
          if (channelId) apiLeaveVoiceChannel(channelId).catch(() => {})
          // DES-20261007-01：取消加入同样视为离开语音上下文（提示音 + 托盘回 online）
          playEventSound('leave')
          sendTrayState('online')
          set((s) => {
            s.room = null
            s.voiceChannelId = null
            s.isInVoiceRoom = false
            s.status = 'idle'
            s.nativeVoiceActive = false
            s.nativeVoiceStatus = 'disabled'
            s.nativeVoiceReason = null
            s.joinError = null
            s.voiceRejoin = null
          }, false, 'voice/cancel')
        },

        noteAdminMuted: (muted) => {
          const shouldFlag = shouldFlagAdminMuted({
            localMuted: get().muted,
            remoteMuted: muted,
            previousAdminMuted: get().adminMuted,
          })
          if (!muted) {
            if (get().adminMuted) set((s) => { s.adminMuted = false }, false, 'voice/adminMuted/clear')
            return
          }
          if (!shouldFlag) return
          set((s) => { s.adminMuted = true }, false, 'voice/adminMuted/set')
          useUIStore.getState().addToast({
            type: 'warning',
            title: '管理员已静音你的麦克风',
            content: '该静音由管理员设置，你可以在本端解除，但可能会被立即重新静音',
            duration: 6000,
          })
        },

        toggleMic: () => {
          const newMuted = !get().muted
          // H3：管理员静音后用户强行开麦 → 明确告知「可能被再次静音」，避免「点了没反应」的困惑。
          if (!newMuted && get().adminMuted) {
            useUIStore.getState().addToast({
              type: 'info',
              title: '管理员已静音你的麦克风',
              content: '已尝试开启麦克风；若被管理员重新静音属预期行为',
              duration: 5000,
            })
          }
          set((s) => { s.muted = newMuted }, false, 'voice/toggleMic')
          // DES-20261007-01：语音中静音切换 → 托盘 voice / voice-muted 换挡
          // （托盘菜单/全局快捷键也走本入口；非语音房间时托盘不受麦克风影响）
          if (get().isInVoiceRoom) {
            sendTrayState(newMuted ? 'voice-muted' : 'voice')
          }
          // T28: 原生路径发布中 → main 编排器 setPaused（NAE 停引擎，不再发布任何帧）
          if (get().nativeVoiceActive) {
            nativeVoiceApi()?.setPaused(newMuted).catch(() => {})
            return
          }
          // 2.2.0 W2：渲染层 WebRTC 麦克风路径已删——NAE 未接管时本端只收听，
          // 取消静音不发布任何轨（静音位仅记录用户意图，供 NAE 重启时 setPaused 使用）。
        },

        toggleSpeaker: () => {
          const newMuted = !get().speakerMuted
          set((s) => { s.speakerMuted = newMuted }, false, 'voice/toggleSpeaker')
          remoteAudioEls.forEach((el) => { writeLegacyRemoteAudio(el, { volume: el.volume, muted: newMuted }) })
          // M7-1（task-55）：镜像到图 master（off 下不调用，保持 2.0.2 等价）。
          // M7-2（task-56）：deafen 与全局静音合并为单一 master 静音源。
          if (isVoiceGraphEnabled()) voiceAudioGraph.setMasterMuted(newMuted || get().deafened)
          // T-P42-03：全原生模式全局静音 → 对全部当前参与者下发 naeSetUserMuted
          //（NAE mixer 无 master 静音位；按人静音逐一下发，0 affected 静默）。
          // identity 须带 VOICE_NATIVE_IDENTITY_SUFFIX 才能命中 mixer 轨道（同 naeSetUserGain）。
          if (rendererRoomSkipped) {
            const nv = nativeVoiceApi()
            const ch = get().voiceChannelId
            const list = ch ? get().participants[ch] || [] : []
            for (const p of list) {
              if (p.userId === useAuthStore.getState().user?.id) continue
              try { void (nv as any)?.naeSetUserMuted?.(p.userId + VOICE_NATIVE_IDENTITY_SUFFIX, newMuted)?.catch?.(() => {}) } catch {}
            }
          }
        },

        setMicVolume: (v) => {
          const clamped = Math.max(0, Math.min(100, v))
          set((s) => { s.micVolume = clamped }, false, 'voice/micVolume')
          schedulePersistUserVolumes()
          // T28: 原生路径发布中 → 增益作用于编排器泵（f32 采样乘系数）
          if (get().nativeVoiceActive) {
            nativeVoiceApi()?.setGain(micVolumeToDb(clamped)).catch(() => {})
            return
          }
          // LiveKit mic volume control if available
          const room = get().room
          if (room) {
            try {
              (room.localParticipant as any).setVolume?.(clamped / 100)
            } catch {}
          }
        },

        setSpkVolume: (v) => {
          const clamped = Math.max(0, Math.min(100, v))
          set((s) => { s.spkVolume = clamped }, false, 'voice/spkVolume')
          // A3: 全局音量与按人音量共用 el.volume，相乘合成，避免全局滑条抹平按人设置
          remoteAudioEls.forEach((el) => {
            const userVol = get().userVolumes[el.dataset.identity || ''] ?? 100
            writeLegacyRemoteAudio(el, { volume: (userVol / 100) * (clamped / 100), muted: el.muted })
          })
          // M7-1（task-55）：全局音量镜像到图 master（off 下不调用，保持 2.0.2 等价）。
          // M7-2（task-56）：走 0–100 → dB → gain 的百分比入口（数学等价）。
          if (isVoiceGraphEnabled()) voiceAudioGraph.setMasterVolumePercent(clamped)
          // T-P42-03：全原生模式下全局滑条也走 NAE——按人增益的合成口径是
          // user% × spk%，全局变化须对每个远端用户重算下发（naeSetUserGain 带
          // VOICE_NATIVE_IDENTITY_SUFFIX 命中 mixer 轨道，同 setUserVolume）。
          if (rendererRoomSkipped) {
            const nv = nativeVoiceApi()
            const ch = get().voiceChannelId
            const list = ch ? get().participants[ch] || [] : []
            for (const p of list) {
              if (p.userId === useAuthStore.getState().user?.id) continue
              const userVol = get().userVolumes[p.userId] ?? 100
              const gain = Math.max(0, Math.min(2, (userVol / 100) * (clamped / 100)))
              try { void (nv as any)?.naeSetUserGain?.(p.userId + VOICE_NATIVE_IDENTITY_SUFFIX, gain)?.catch?.(() => {}) } catch {}
            }
          }
          schedulePersistUserVolumes()
        },

        // A3 按人独立音量（DES-20261001-01 §四）：0-100，立即生效 + 300ms 防抖持久化。
        // 与 toggleSpeaker 正交：el.muted 管全局静音、el.volume 管音量，互不覆盖。
        setUserVolume: (uid, v) => {
          const clamped = Math.max(0, Math.min(100, Math.round(v)))
          set((s) => { s.userVolumes[uid] = clamped }, false, 'voice/userVolume')
          applyUserVolumeEls(uid)
          schedulePersistUserVolumes()
        },

        resetUserVolume: (uid) => {
          set((s) => { delete s.userVolumes[uid] }, false, 'voice/userVolumeReset')
          applyUserVolumeEls(uid)
          schedulePersistUserVolumes()
        },

        applyUserVolume: (uid) => {
          applyUserVolumeEls(uid)
        },

        setSfxVolume: (v) => {
          const clamped = Math.max(0, Math.min(100, v))
          set((s) => { s.sfxVolume = clamped }, false, 'voice/sfxVolume')
          botSfxAudioEls.forEach((el) => { el.volume = clamped / 100 })
          if (isVoiceGraphEnabled()) voiceAudioGraph.setBusVolumePercent('sfx', clamped)
          persistVoiceSettings()
          schedulePersistUserVolumes()
        },

        toggleSfxMute: () => {
          const newMuted = !get().sfxMuted
          set((s) => { s.sfxMuted = newMuted }, false, 'voice/toggleSfxMute')
          botSfxAudioEls.forEach((el) => { el.muted = newMuted })
          if (isVoiceGraphEnabled()) voiceAudioGraph.setBusVolumePercent('sfx', newMuted ? 0 : get().sfxVolume)
          persistVoiceSettings()
          schedulePersistUserVolumes()
        },

        // M7-2（task-56）：语义化音量入口（UI 可逐步切到这些名字；setSpkVolume 保留兼容）
        setMasterVolume: (v) => {
          get().setSpkVolume(v)
        },

        setMusicVolume: (v) => {
          const clamped = Math.max(0, Math.min(100, Math.round(v)))
          set((s) => { s.musicVolume = clamped }, false, 'voice/musicVolume')
          if (isVoiceGraphEnabled()) voiceAudioGraph.setBusVolumePercent('music', clamped)
          schedulePersistUserVolumes()
        },

        setTtsVolume: (v) => {
          const clamped = Math.max(0, Math.min(100, Math.round(v)))
          set((s) => { s.ttsVolume = clamped }, false, 'voice/ttsVolume')
          if (isVoiceGraphEnabled()) voiceAudioGraph.setBusVolumePercent('tts', clamped)
          schedulePersistUserVolumes()
        },

        // deafen = master 静音 + 停说话高亮；不影响本地发麦。
        toggleDeafen: () => {
          const next = !get().deafened
          set((s) => { s.deafened = next }, false, 'voice/deafen')
          if (isVoiceGraphEnabled()) voiceAudioGraph.setMasterMuted(get().speakerMuted || next)
          if (next) {
            const ch = get().voiceChannelId
            if (ch) set((s) => {
              const arr = s.participants[ch]
              if (arr) for (const p of arr) p.speaking = false
            }, false, 'voice/deafen/speaking-reset')
            // off 下不调用图（与 2.0.2 等价）
            if (isVoiceGraphEnabled()) voiceAudioGraph.setSpeakingActivity(false)
          }
        },

        setSolo: (userId) => {
          const target = userId || null
          set((s) => { s.soloUserId = target }, false, 'voice/solo')
          if (isVoiceGraphEnabled()) voiceAudioGraph.setSolo(target)
        },

        toggleSolo: (userId) => {
          get().setSolo(get().soloUserId === userId ? null : userId)
        },

        // ActiveSpeakersChanged（主通道）：更新 participants[].speaking 并驱动 music duck。
        handleActiveSpeakersChanged: (speakers) => {
          const ch = get().voiceChannelId
          if (!ch) return
          const ids = new Set<string>()
          for (const sp of speakers || []) {
            const raw = sp?.identity ?? sp?.participant?.identity ?? ''
            const id = normalizeVirtualIdentity(String(raw))
            if (id) ids.add(id)
          }
          const list = get().participants[ch] || []
          const anySpeaking = list.some((p) => ids.has(p.userId))
          set((s) => {
            const arr = s.participants[ch]
            if (!arr) return
            for (const p of arr) p.speaking = ids.has(p.userId)
          }, false, 'voice/speaking/active')
          if (isVoiceGraphEnabled()) voiceAudioGraph.setSpeakingActivity(anySpeaking)
        },

        // T-P3B-09：统一评估入口。收敛口径：
        // 1. 期望轨 = desiredScreenshareTrackName(视口宽)；手动覆盖窗口内（60s）以
        //    screenShareViewMode 为准（quality→quality 轨/smooth→smooth 轨）；
        // 2. 实际应订轨 = resolveDesiredTrack（期望 smooth 但发布端未开 motion 轨时
        //    降级 quality，不黑屏）；
        // 3. 房间内 ScreenShare 视频轨逐轨 setSubscribed：应订轨 true（无缝切换时旧轨
        //    保持 true 等首帧确认后再退）；其他轨 false；subscribeEnabled=false（隐藏/
        //    手动暂停/视口未测量兜底）时全部退订；
        // 4. 切换编排：应订轨 != 当前订的轨 → 先订新轨、等首帧（notifyFirstFrame）后
        //    退旧轨；SWITCH_CONFIRM_TIMEOUT_MS 超时 → 回退旧轨订阅并告警。
        applyScreenshareTrackPolicy: (reason) => {
          const s = get()
          const room = s.room
          if (!room) return
          const subscribeEnabled = screenshareSubscribeEnabled()
          // 收敛实际应订轨
          const manualActive = Date.now() < s.screenshareManualOverrideUntil
          const desired = manualActive
            ? (s.screenShareViewMode === 'smooth' ? MOTION_TRACK_NAME : SINGLE_TRACK_NAME)
            : desiredScreenshareTrackName(s.screenshareViewportWidth)
          const target = resolveDesiredTrack({ desired, smoothAvailable: s.screenshareTrackAvailability.smooth })
          // 退订总开关关闭：全部退订（隐藏/手动暂停/视口<960 且无 smooth 轨兜底），清编排
          if (!subscribeEnabled) {
            if (ssSwitchPhase !== 'idle') clearSwitchState()
            for (const participant of room.remoteParticipants.values()) {
              for (const pub of participant.getTrackPublications()) {
                if (pub.source !== LkTrack.Source.ScreenShare) continue
                if (pub.kind === LkTrack.Kind.Audio) continue // 音频轨永不退订（T-P3A-02 语义）
                const remotePub = pub as any
                if (typeof remotePub.setSubscribed !== 'function') continue
                const decision = decideTrackSubscription({ trackName: pub.trackName, subscribeEnabled: false })
                if (decision === 'ignore') continue
                try { remotePub.setSubscribed(false) } catch {}
              }
            }
            ssActiveTrackName = null
            ssLog(`track policy(${reason}): disabled → unsubscribe all video (audio kept)`)
            return
          }
          // 已订轨 == 目标轨且无进行中切换 → 幂等不动
          if (ssActiveTrackName === target && ssSwitchPhase === 'idle') return
          // 无缝切轨编排：目标轨先订，旧轨等首帧确认后退
          const isSwitch = ssActiveTrackName !== null && ssActiveTrackName !== target
          if (isSwitch) {
            if (ssSwitchPhase === 'idle') {
              // 启动切换：先订新轨（旧轨保持订阅，避免黑屏），等 TrackSubscribed+首帧
              ssSwitchPhase = 'subscribing-new'
              ssSwitchStartedAt = Date.now()
              ssSwitchTargetTrack = target
              ssSwitchPrevTrack = ssActiveTrackName
              ssLog(`track switch(${reason}): ${ssSwitchPrevTrack} → ${target} (subscribe new first, retire old after first frame)`)
              for (const participant of room.remoteParticipants.values()) {
                for (const pub of participant.getTrackPublications()) {
                  if (pub.source !== LkTrack.Source.ScreenShare) continue
                  if (pub.kind === LkTrack.Kind.Audio) continue
                  const remotePub = pub as any
                  if (typeof remotePub.setSubscribed !== 'function') continue
                  const decision = decideTrackSubscription({ trackName: pub.trackName, subscribeEnabled: pub.trackName === target })
                  if (decision === 'ignore') continue
                  try { remotePub.setSubscribed(decision === 'subscribe') } catch {}
                }
              }
              // 2s 超时兜底：新轨未确认 → 回退旧轨订阅并告警（同时退目标轨，防双轨并存）
              ssSwitchTimer = setTimeout(() => {
                if (ssSwitchPhase === 'idle' || ssSwitchPhase === 'fallback') return
                const failedTarget = ssSwitchTargetTrack
                ssLog(`track switch TIMEOUT after ${SWITCH_CONFIRM_TIMEOUT_MS}ms: target=${failedTarget} → fallback to ${ssSwitchPrevTrack}`)
                ssSwitchPhase = 'fallback'
                const fallback = ssSwitchPrevTrack
                clearSwitchState()
                const r2 = get().room
                if (r2) {
                  for (const participant of r2.remoteParticipants.values()) {
                    for (const pub of participant.getTrackPublications()) {
                      if (pub.source !== LkTrack.Source.ScreenShare) continue
                      if (pub.kind === LkTrack.Kind.Audio) continue
                      const isFallback = fallback && pub.trackName === fallback
                      const isFailedTarget = failedTarget && pub.trackName === failedTarget
                      if (!isFallback && !isFailedTarget) continue
                      const remotePub = pub as any
                      if (typeof remotePub.setSubscribed !== 'function') continue
                      try { remotePub.setSubscribed(!!isFallback) } catch {}
                    }
                  }
                }
                if (fallback) ssActiveTrackName = fallback
              }, SWITCH_CONFIRM_TIMEOUT_MS)
              return
            }
            // 切换进行中：目标轨变了（快速拖拽跨阈值）→ 重置编排重新收敛
            //（旧的先订新轨语义保留：此时新旧两条轨都订着，直接把集合收敛到新目标）
            if (ssSwitchTargetTrack !== target) {
              ssLog(`track switch retarget(${reason}): ${ssSwitchTargetTrack} → ${target}`)
              clearSwitchState()
              for (const participant of room.remoteParticipants.values()) {
                for (const pub of participant.getTrackPublications()) {
                  if (pub.source !== LkTrack.Source.ScreenShare) continue
                  if (pub.kind === LkTrack.Kind.Audio) continue
                  const remotePub = pub as any
                  if (typeof remotePub.setSubscribed !== 'function') continue
                  const decision = decideTrackSubscription({ trackName: pub.trackName, subscribeEnabled: pub.trackName === target })
                  if (decision === 'ignore') continue
                  try { remotePub.setSubscribed(decision === 'subscribe') } catch {}
                }
              }
              ssLog(`track policy(${reason}): retarget → ${target} (direct converge)`)
            }
            return // 同目标，等首帧/超时流程
          }
          // 无切换（首订/重订同一条轨）：直接把订阅集合收敛到目标轨
          for (const participant of room.remoteParticipants.values()) {
            for (const pub of participant.getTrackPublications()) {
              if (pub.source !== LkTrack.Source.ScreenShare) continue
              if (pub.kind === LkTrack.Kind.Audio) continue
              const remotePub = pub as any
              if (typeof remotePub.setSubscribed !== 'function') continue
              const decision = decideTrackSubscription({ trackName: pub.trackName, subscribeEnabled: pub.trackName === target })
              if (decision === 'ignore') continue
              try { remotePub.setSubscribed(decision === 'subscribe') } catch {}
            }
          }
          ssLog(`track policy(${reason}): active=${ssActiveTrackName ?? 'none'} → ${target} (direct)`)
        },

        // T-P3B-09：首帧确认回调（handleTrackSubscribed 内新轨 attached 且 video
        // 元素 loadeddata 时调用）。确认到达 → 退旧轨、清编排。
        notifyScreenshareSwitchFirstFrame: () => {
          if (ssSwitchPhase !== 'subscribing-new' && ssSwitchPhase !== 'awaiting-first-frame') return
          const prev = ssSwitchPrevTrack
          const target = ssSwitchTargetTrack
          ssLog(`track switch first-frame confirmed: target=${target}, retiring old=${prev}`)
          clearSwitchState()
          ssActiveTrackName = target
          const room = get().room
          if (!room || !prev) return
          for (const participant of room.remoteParticipants.values()) {
            for (const pub of participant.getTrackPublications()) {
              if (pub.source !== LkTrack.Source.ScreenShare) continue
              if (pub.kind === LkTrack.Kind.Audio) continue
              if (pub.trackName !== prev) continue
              const remotePub = pub as any
              if (typeof remotePub.setSubscribed !== 'function') continue
              try { remotePub.setSubscribed(false) } catch {}
            }
          }
        },

        // C2：观看端画质/流畅偏好切换。
        // T-P3B-09：动态双轨恢复后偏好重新驱动选轨——手动切换置 60s 覆盖窗口
        // （screenshareManualOverrideUntil，验收④：窗口内自动选轨不覆盖用户选择），
        // 随后走统一评估入口（无缝切换编排在本入口）。
        setScreenShareViewMode: (mode: 'quality' | 'smooth') => {
          set((s) => {
            s.screenShareViewMode = mode
            s.screenshareManualOverrideUntil = Date.now() + MANUAL_OVERRIDE_MS
          }, false, 'voice/setScreenShareViewMode')
          ssLog(`manual view mode: ${mode} (auto policy suspended ${MANUAL_OVERRIDE_MS}ms)`)
          get().applyScreenshareTrackPolicy('manual-view-mode')
        },

        // T-P3A-02 → T-P3B-09：观看端视口自适应策略（VoiceRoom ResizeObserver 500ms 防抖调用）。
        // T-P3B-09 双轨语义：<960px 期望 smooth 轨（1280x720 固定小分辨率，省下行解码），
        // ≥960 期望 quality 轨——不再是「<960 整轨退订」（发布端 motion 轨未开时由
        // resolveDesiredTrack 自动降级 quality）。跨阈值时走统一评估入口（无缝切换）。
        applyScreenshareViewportPolicy: (widthPx) => {
          const w = Math.max(0, Math.round(widthPx))
          const prev = get().screenshareViewportWidth
          const prevDesired = prev !== null ? desiredScreenshareTrackName(prev) : null
          const nowDesired = desiredScreenshareTrackName(w)
          set((s) => { s.screenshareViewportWidth = w }, false, 'voice/ssViewportPolicy')
          // 手动覆盖窗口内：记录宽度但不自动改轨（验收④）
          if (Date.now() < get().screenshareManualOverrideUntil) {
            ssLog(`viewport policy: width=${w} manual override active → auto track selection suspended`)
            return
          }
          // 期望轨未变且订阅总开关态未变 → 幂等不动（setSubscribed 同值调用会产生信令噪声）
          const prevEnabled = screenshareSubscribeEnabledOf({ viewportWidthPx: prev, pageHidden: get().screensharePageHidden, manualVideoPaused: get().screenshareVideoPaused })
          const nowEnabled = screenshareSubscribeEnabledOf({ viewportWidthPx: w, pageHidden: get().screensharePageHidden, manualVideoPaused: get().screenshareVideoPaused })
          if (prev !== null && prevDesired === nowDesired && prevEnabled === nowEnabled) return
          ssLog(`viewport policy: width=${w} threshold=${SCREENSHARE_VIEWPORT_MIN_WIDTH_PX} desired=${nowDesired} → applyScreenshareTrackPolicy`)
          get().applyScreenshareTrackPolicy('viewport-resize')
        },

        // T-P3A-02：页面隐藏/恢复（document.visibilitychange）。
        // hidden → 退订共享视频（不是 video.pause——退订才停解码与下行带宽）；音频轨不退
        //（共享场景声音常被旁听）。visible → 按当前合并态走统一评估入口重订。
        // T-P3B-09：隐藏同时清切轨编排（隐藏期间不需要无缝切换）。
        setScreensharePageHidden: (hidden) => {
          const prev = get().screensharePageHidden
          if (prev === hidden) return
          set((s) => { s.screensharePageHidden = hidden }, false, 'voice/ssPageHidden')
          const s = get()
          const subscribeEnabled = screenshareSubscribeEnabledOf({ viewportWidthPx: s.screenshareViewportWidth, pageHidden: hidden, manualVideoPaused: s.screenshareVideoPaused })
          ssLog(`page visibility: hidden=${hidden} width=${s.screenshareViewportWidth ?? 'unmeasured'} → ${subscribeEnabled ? 'resubscribe' : 'unsubscribe'}`)
          get().applyScreenshareTrackPolicy('page-visibility')
        },

        // T-P3A-03：观看端手动暂停/恢复共享视频（替代旧画质/流畅双模式按钮组）。
        // 暂停 → 立即退订视频轨（音频轨不动）；恢复 → 按当前合并态走统一评估入口
        // 重订（视口/可见性收敛）。T-P3B-09：暂停同时清切轨编排。
        setScreenshareVideoPaused: (paused) => {
          const prev = get().screenshareVideoPaused
          if (prev === paused) return
          set((s) => { s.screenshareVideoPaused = paused }, false, 'voice/ssVideoPaused')
          const s = get()
          const subscribeEnabled = screenshareSubscribeEnabledOf({
            viewportWidthPx: s.screenshareViewportWidth,
            pageHidden: s.screensharePageHidden,
            manualVideoPaused: paused,
          })
          ssLog(`manual video pause: paused=${paused} width=${s.screenshareViewportWidth ?? 'unmeasured'} → ${subscribeEnabled ? 'resubscribe' : 'unsubscribe'}`)
          get().applyScreenshareTrackPolicy('manual-pause')
        },

        setAec: (v) => {
          set((s) => { s.aec = v }, false, 'voice/aec')
          persistVoiceSettings()
        },

        setAgc: (v) => {
          set((s) => { s.agc = v }, false, 'voice/agc')
          persistVoiceSettings()
        },

        setAutoGain: (v) => {
          set((s) => { s.autoGain = v }, false, 'voice/autoGain')
          persistVoiceSettings()
        },

        setVadSensitivity: (v) => {
          const clamped = Math.max(0, Math.min(100, v))
          set((s) => { s.vadSensitivity = clamped }, false, 'voice/vadSensitivity')
          persistVoiceSettings()
        },

        setInputMode: (m) => {
          set((s) => { s.inputMode = m }, false, 'voice/inputMode')
          persistVoiceSettings()
        },

        setInputDevice: (id) => {
          const prev = get().inputDeviceId
          if (prev === id) return
          set((s) => { s.inputDeviceId = id }, false, 'voice/inputDevice')
          persistVoiceSettings()
          const room = get().room
          // T-P42-03：全原生模式（rendererRoomSkipped）下 room=null 是合法态——
          // NAE 设备热切换（stop→start 新设备）只依赖 nvApi，不依赖 renderer Room。
          // 仅「无 room 且非全原生」才直接返回（未加入语音/无原生面，无设备可切）。
          if (!room && !rendererRoomSkipped) return
          const nvApi = nativeVoiceApi()
          // M7-3（task-57）：NAE owner 下必须 stop→start 新设备；仅 owner=renderer/off 走 SDK。
          void (async () => {
            let engine: { owner?: string; running?: boolean; activeEngine?: string; activeSource?: string } | null = null
            try {
              engine = nvApi?.getEngineState ? ((await nvApi.getEngineState())?.state as any) : null
            } catch {
              engine = null
            }
            const naeOwnsMic = !!(engine && engine.running === true && (engine.activeEngine === 'nae' || engine.activeSource))
            // T-P42-03：无 NAE 引擎但全原生标记在（会话刚失败清理等竞态）——无 Room
            // 可走 SDK 设备切换，按切换失败收敛（与下方 NAE 重启失败同语义）。
            if ((!naeOwnsMic || !nvApi) && !room) {
              useUIStore.getState().addToast({
                type: 'warning',
                title: '麦克风切换失败',
                content: '当前无可用设备切换通道，请重试或重新加入频道',
                duration: VOICE_DEVICE_TOAST_MS,
              })
              return
            }
            if (!naeOwnsMic || !nvApi) {
              try {
                // 不变式：room=null 已在上方 (…)&&!room 守卫 return，此处必非空
                await room!.switchActiveDevice('audioinput', id)
              } catch (e) {
                useUIStore.getState().addToast({
                  type: 'warning',
                  title: '麦克风切换失败',
                  content: e instanceof Error ? e.message : '设备不可用，请重试',
                  duration: VOICE_DEVICE_TOAST_MS,
                })
              }
              return
            }
            const startNae = async (deviceId: string): Promise<boolean> => {
              const channelId = get().voiceChannelId
              const self = useAuthStore.getState().user
              if (!channelId || !self) return false
              const identity = `${self.id}${VOICE_NATIVE_IDENTITY_SUFFIX}`
              const tokenRes = (await getVoiceToken(channelId, identity)) as any
              if (!tokenRes?.data?.token) throw new Error('native voice token failed')
              const serverInfo = useServerStore.getState().info
              const nvUrl = tokenRes.data.livekitUrl || serverInfo?.livekitUrl
              if (!nvUrl) throw new Error('LiveKit URL not configured')
              const res = await nvApi.start({
                url: nvUrl,
                token: tokenRes.data.token,
                identity,
                deviceName: await resolveCpalDeviceName(deviceId, 'audioinput'),
                renderDeviceName: await resolveCpalDeviceName(get().outputDeviceId, 'audiooutput'),
                paused: get().muted,
                gainDb: micVolumeToDb(get().micVolume),
                maxBitrate: resolveAudioBitrate(get().audioQuality, null),
                dtx: true,
                queueSizeMs: 20,
                // T-P41-04：设备切换重启 NAE 会话时保持视频下行开关（与 join 同口径；
                // main 侧 decideVideoDownlink 终裁）。
                videoDownlink: get().nativeVideoV2 !== 'off',
              })
              return !!res?.ok
            }
            useUIStore.getState().addToast({
              type: 'info',
              title: '正在切换麦克风',
              content: '原生音频处理将短暂重启（约 1–2 秒）…',
              duration: 2000,
            })
            try { rejoinController.cancel('device') } catch { /* 无重连 */ }
            let switched = false
            let usedDevice = id
            try {
              try { await nvApi.stop() } catch { /* 已停止 */ }
              switched = await withTimeoutMs(startNae(id), VOICE_DEVICE_SWITCH_TIMEOUT_MS, 'MIC_SWITCH_TIMEOUT')
            } catch (e) {
              console.warn('[Voice] NAE 麦克风切换失败，尝试回退旧设备:', e)
              switched = false
            }
            if (!switched && prev && prev !== id) {
              try {
                try { await nvApi.stop() } catch { /* 已停止 */ }
                switched = await withTimeoutMs(startNae(prev), VOICE_DEVICE_SWITCH_TIMEOUT_MS, 'NAE_RESTART_FAILED')
                usedDevice = prev
              } catch (e) {
                console.warn('[Voice] NAE 旧设备回退失败:', e)
                switched = false
              }
            }
            if (switched) {
              set((s) => {
                s.inputDeviceId = usedDevice
                s.nativeVoiceActive = true
                s.nativeVoiceStatus = 'active'
                s.nativeVoiceReason = null
              }, false, 'voice/inputDevice/switched')
              persistVoiceSettings()
              useUIStore.getState().addToast({
                type: 'success',
                title: '麦克风已切换',
                content: usedDevice === prev ? '新设备不可用，已回退到原麦克风' : '已应用新的麦克风设备',
                duration: 3000,
              })
              return
            }
            // 新设备与旧设备均失败：2.2.0 W2 停麦只收听（reason=nae-device-failed，不静默改 owner、不回退浏览器麦）
            try { await nvApi.stop() } catch { /* 已停止 */ }
            set((s) => {
              s.nativeVoiceActive = false
              s.nativeVoiceStatus = 'failed'
              s.nativeVoiceReason = 'nae-device-failed'
            }, false, 'voice/inputDevice/failed')
            // T-P42-03：全原生模式无 renderer Room（本就无 renderer 麦可撤），跳过撤麦
            if (room) try { await room.localParticipant.setMicrophoneEnabled(false) } catch { /* 已撤麦 */ }
            useUIStore.getState().addToast({
              type: 'warning',
              title: '麦克风切换失败',
              content: '原生音频引擎未能启动，本端已停止发麦（仅收听）；可重试或重启客户端',
              duration: 6000,
            })
          })()
        },

        setOutputDevice: (id) => {
          const prev = get().outputDeviceId
          if (prev === id) return
          set((s) => { s.outputDeviceId = id }, false, 'voice/outputDevice')
          persistVoiceSettings()
          const room = get().room
          const mode = getVoiceGraphMode()
          // 图未启用：沿用 SDK 输出设备切换（旧元素路径）
          if (mode === 'off') {
            if (room) {
              void room.switchActiveDevice('audiooutput', id).catch((e: unknown) => {
                set((s) => { s.outputDeviceId = prev }, false, 'voice/outputDevice/rollback')
                persistVoiceSettings()
                useUIStore.getState().addToast({
                  type: 'warning',
                  title: '输出设备切换失败',
                  content: e instanceof Error ? e.message : '设备不可用，请重试',
                  duration: VOICE_DEVICE_TOAST_MS,
                })
              })
            }
            return
          }
          // M7-3：图启用时由播放图接管输出（shadow 只更新期望值，on 走 setSinkId/重建）
          void (async () => {
            try {
              const res = await voiceAudioGraph.setOutputDevice(id || null)
              reportVoiceGraphStateBestEffort(true)
              if (res.ok) {
                if (mode === 'shadow' && room) {
                  try { await room.switchActiveDevice('audiooutput', id) } catch { /* shadow 下 SDK 失败不阻塞 */ }
                }
                return
              }
              set((s) => { s.outputDeviceId = prev }, false, 'voice/outputDevice/rollback')
              persistVoiceSettings()
              try { await voiceAudioGraph.setOutputDevice(prev || null) } catch { /* 回滚期望值 */ }
              useUIStore.getState().addToast({
                type: 'warning',
                title: '输出设备切换失败',
                content: `${graphDeviceErrorText(res.code)}，已回退到原设备`,
                duration: VOICE_DEVICE_TOAST_MS,
              })
            } catch (e) {
              set((s) => { s.outputDeviceId = prev }, false, 'voice/outputDevice/rollback')
              persistVoiceSettings()
              useUIStore.getState().addToast({
                type: 'warning',
                title: '输出设备切换失败',
                content: e instanceof Error ? e.message : '未知错误，已回退到原设备',
                duration: VOICE_DEVICE_TOAST_MS,
              })
            }
          })()
        },


        /**
         * T-P41-04：nativeVideoV2 三态设置。持久化 + 同步 main（main 按 env > 用户设置
         * 裁决 video_downlink）。订阅态变更在下次 NAE 会话启动生效；呈现层（canvas 显隐）
         * 由 VoiceRoom 按 nativeVideoV2/nativeVideoActive 即时响应，本 action 不动会话。
         */
        setNativeVideoV2: (mode) => {
          // 迁移口径与 main/nativeVideoOwner.migrateVideoSwitchMode 一致（非法值→off）
          const valid = mode === 'shadow' || mode === 'on' ? mode : 'off'
          set((s) => { s.nativeVideoV2 = valid }, false, 'voice/nativeVideoV2')
          persistVoiceSettings()
          const api = (window as any).electronAPI?.nativeVideo
          if (api?.setSwitchMode) {
            void api.setSwitchMode(valid).catch(() => { /* 旧 main：下次 start 时 main 读不到新值，按默认 off */ })
          }
        },

        // 2.2.0 删旧线：refreshNativeAudioStatus（T51 旧链路状态刷新）已移除；
        // nativeVoice 状态经 initNativeVoiceBridge 的 onState/onStats 推送（V-01）。

        // ===== V-01（P0）：原生音频运行期故障 → 渲染层可见 + 自动回退 =====
        // 背景：main `nativeVoice.ts` healthCheck 在采集线程停止 / 发布断连时 dispatch
        // runtimeFailure，经 `native-voice:state` 推送；此前渲染层零订阅，导致通话中
        // 麦克风静默中断、设置页仍显示「已生效」。订阅后按「同步状态 → 恢复 WebRTC 轨
        // → toast」处理，口径与 join 期失败回退（switch-fallback）保持一致。
        initNativeVoiceBridge: () => {
          if (nativeVoiceBridgeOff) return nativeVoiceBridgeOff
          const offDevices = get().initVoiceDeviceManager()
          const nvApi = nativeVoiceApi()
          if (!nvApi || typeof nvApi.onState !== 'function') {
            // 旧 preload / 浏览器环境无此桥：不注册，保持既有行为（设备/电源订阅仍生效）
            nativeVoiceBridgeOff = offDevices
            return nativeVoiceBridgeOff
          }
          const offState = nvApi.onState((st: unknown) => {
            get().handleNativeVoiceState((st || {}) as NativeVoiceRuntimeState)
          })
          const offStats = typeof nvApi.onStats === 'function'
            ? nvApi.onStats((st: unknown) => {
                // 主进程 1s 一推；正常状态直接返回，不产生任何 setState
                get().handleNativeVoiceStats((st || {}) as NativeVoiceRuntimeStats)
              })
            : () => {}
          nativeVoiceBridgeOff = () => {
            try { offDevices() } catch { /* 已退订 */ }
            try { offState() } catch { /* 已退订 */ }
            try { offStats() } catch { /* 已退订 */ }
            nativeVoiceBridgeOff = null
          }
          return nativeVoiceBridgeOff
        },

        initVoiceDeviceManager: () => {
          if (voiceDeviceManagerOff) return voiceDeviceManagerOff
          // M7-3：电源事件（main powerMonitor 单向推送）→ 播放图 suspend/resume
          const vg = voiceGraphApi()
          let offPower: (() => void) | null = null
          if (vg && typeof vg.onPower === 'function') {
            offPower = vg.onPower((evt: { type?: string }) => {
              const type = evt?.type
              if (type === 'suspend' || type === 'lock-screen') {
                void voiceAudioGraph.suspend()
              } else if (type === 'resume' || type === 'unlock-screen') {
                void voiceAudioGraph.resume()
              }
              reportVoiceGraphStateBestEffort(true)
            })
          }
          // M7-3：devicechange（App 级，500ms debounce；新增设备只 bump revision 不自动切）
          let changeTimer: ReturnType<typeof setTimeout> | null = null
          const onDeviceChange = () => {
            if (changeTimer) clearTimeout(changeTimer)
            changeTimer = setTimeout(() => {
              changeTimer = null
              void (async () => {
                set((s) => { s.audioDeviceRevision += 1 }, false, 'voice/devices/changed')
                const st = get()
                if (!st.isInVoiceRoom) return
                let devices: MediaDeviceInfo[] = []
                try {
                  devices = await navigator.mediaDevices.enumerateDevices()
                } catch {
                  return
                }
                const exists = (kind: MediaDeviceKind, id: string) =>
                  id === 'default' || devices.some((d) => d.kind === kind && d.deviceId === id)
                const outId = get().outputDeviceId
                if (outId && !exists('audiooutput', outId)) {
                  get().setOutputDevice('default')
                  useUIStore.getState().addToast({
                    type: 'info',
                    title: '输出设备已断开',
                    content: '已切换到默认输出设备',
                    duration: 4000,
                  })
                }
                const inId = get().inputDeviceId
                if (inId && !exists('audioinput', inId)) {
                  get().setInputDevice('default')
                  useUIStore.getState().addToast({
                    type: 'info',
                    title: '麦克风已断开',
                    content: '已切换到默认麦克风',
                    duration: 4000,
                  })
                }
              })()
            }, 500)
          }
          if (typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
            navigator.mediaDevices.addEventListener('devicechange', onDeviceChange)
          }
          reportVoiceGraphStateBestEffort(true)
          voiceDeviceManagerOff = () => {
            if (changeTimer) {
              clearTimeout(changeTimer)
              changeTimer = null
            }
            try { offPower?.() } catch { /* 已退订 */ }
            if (typeof navigator !== 'undefined' && navigator.mediaDevices?.removeEventListener) {
              navigator.mediaDevices.removeEventListener('devicechange', onDeviceChange)
            }
            voiceDeviceManagerOff = null
          }
          return voiceDeviceManagerOff
        },

        handleNativeVoiceState: (state) => {
          const status = state?.status
          if (status !== 'active' && status !== 'failed' && status !== 'disabled' && status !== 'available') return
          const s = get()
          // 未通话：只同步设置页展示（不 toast、不碰轨道）
          if (!s.isInVoiceRoom) {
            set((st) => {
              st.nativeVoiceActive = false
              st.nativeVoiceStatus = status
              st.nativeVoiceReason = state.reason ?? null
            }, false, 'voice/nativeVoice/runtime-state')
            return
          }
          if (status === 'active') {
            const wasActive = s.nativeVoiceActive
            set((st) => {
              st.nativeVoiceActive = true
              st.nativeVoiceStatus = 'active'
              st.nativeVoiceReason = null
            }, false, 'voice/nativeVoice/runtime-active')
            // 2.2.0 W3：Rust 接管出声，renderer 元素让位；首次激活时重置下行验证窗口。
            if (!wasActive) resetNativeDownlinkWatch()
            applyLegacyAudioRouting()
            // task-33 J6：运行期异步激活（热切 on 后主进程推 active）也要收敛 renderer 麦，
            // 不能只更新标志位；幂等，失败仅内部告警。
            void enforceMicOwnershipByEngine(s.room, s.muted)
            return
          }
          if (status === 'disabled' || status === 'available') {
            // 2.2.0 W3：运行期停用（用户关开关 / 会话停止）→ Rust 不再出声，
            // 必须把 renderer 元素的播放权还回去，否则整段无声。
            const wasActive = s.nativeVoiceActive
            set((st) => {
              st.nativeVoiceActive = false
              st.nativeVoiceStatus = status
              st.nativeVoiceReason = state.reason ?? null
            }, false, 'voice/nativeVoice/runtime-idle')
            if (wasActive) applyLegacyAudioRouting()
            return
          }
          if (status !== 'failed') return
          cancelMicOwnershipPoll()
          const reason = state.reason || '原生音频处理已中断'
          // ① 状态置 failed（不得静默：设置页、成员列表、诊断据此显示）
          set((st) => {
            st.nativeVoiceActive = false
            st.nativeVoiceStatus = 'failed'
            st.nativeVoiceReason = reason
          }, false, 'voice/nativeVoice/runtime-failed')
          // 2.2.0 W3：Rust 不再出声 → 恢复 renderer 播放（只收听）
          applyLegacyAudioRouting()
          // ② 2.2.0 W2：**停麦只收听**——不再恢复渲染层 WebRTC 发麦（旧 fallback 行为）。
          //    主连接麦克风轨显式置 false（幂等），避免残留轨继续上行。
          const room = s.room
          if (room) {
            try {
              void room.localParticipant.setMicrophoneEnabled(false).catch((e: unknown) => {
                console.warn('[Voice] 运行期失败停麦失败:', e)
              })
            } catch (e) {
              console.warn('[Voice] 运行期失败停麦失败:', e)
            }
          }
          // ③ 用户可见提示（节流防订阅重复/双触发刷屏）
          const now = Date.now()
          if (now - nativeRuntimeFailureToastAt >= NATIVE_RUNTIME_TOAST_THROTTLE_MS) {
            nativeRuntimeFailureToastAt = now
            useUIStore.getState().addToast({
              type: 'warning',
              title: '原生音频异常，已停止发麦',
              content: `原生音频处理已中断（${reason}），本端现在只收听；可重试或重启客户端`,
              duration: 8000,
            })
          }
        },

        handleNativeVoiceStats: (stats) => {
          const s = get()
          // 仅在「正在经原生路径发布」时兜底；stats 每秒一次，不参与常规渲染
          if (!s.isInVoiceRoom || !s.nativeVoiceActive) return
          // 2.2.0 W3：确认 Rust 下行真的在出声（renderFrames>0）。3s 内始终没有渲染帧
          // （旧 .node 无下行 / 输出设备不可用）→ fail-open：恢复 renderer 播放并提示，
          // 不允许「NAE 看着在跑、实际整段无声」。
          if (!nativeDownlinkRenderSeen && !nativeDownlinkFallback && s.nativeVoiceStatus === 'active') {
            if (typeof stats?.renderFrames === 'number' && stats.renderFrames > 0) {
              nativeDownlinkRenderSeen = true
            } else if (nativeDownlinkStartedAt > 0 && Date.now() - nativeDownlinkStartedAt > 3000 && !nativeDownlinkFallbackNotified) {
              nativeDownlinkFallbackNotified = true
              nativeDownlinkFallback = true
              applyLegacyAudioRouting()
              useUIStore.getState().addToast({
                type: 'warning',
                title: '原生下行未生效，已切回本端播放',
                content: '原生引擎没有输出音频（旧原生模块或输出设备不可用），本端已恢复由客户端播放远端声音',
                duration: 8000,
              })
            }
          }
          if (stats?.running === true) {
            // task-33 J6 1s 级兜底：NAE 已 running 但 renderer 主身份轨可能仍未静音（幂等）。
            void enforceMicOwnershipByEngine(s.room, s.muted)
          }
          if (stats?.running === true && stats.connected === false) {
            get().handleNativeVoiceState({
              status: 'failed',
              reason: stats.lastError || '原生发布连接已断开',
            })
          }
        },

        // A4/N28：连接模式（自动/强制 TCP）。force_tcp 时 joinVoice 的 rtcConfig 带
        // iceTransportPolicy:'relay'（ICE 仅走 TURN 中继）；即时持久化 rrt_settings_voice。
        setVoiceConnectionMode: (mode) => {
          set((s) => { s.voiceConnectionMode = mode }, false, 'voice/voiceConnectionMode')
          persistVoiceSettings()
        },

        // C 档音质档：即时持久化；码率在下次 joinVoice 生效（publishDefaults 在 Room 构造时定）。
        setAudioQuality: (q) => {
          set((s) => { s.audioQuality = q }, false, 'voice/audioQuality')
          persistVoiceSettings()
        },

        // U11 PTT 键位：持久化 + 即时同步主进程（before-input-event 拦截以主进程最新下发为准）。
        // 录制 UI 在 SettingsModal；录制期间由 UI 层临时下发 null 暂停拦截，结束后恢复本值。
        setPttHotkey: (hotkey) => {
          set((s) => { s.pttHotkey = hotkey }, false, 'voice/pttHotkey')
          persistVoiceSettings()
          try { (window as any).electronAPI?.setPttHotkey?.(hotkey || null) } catch {}
        },

        // U11 PTT 按下/松开：down=开麦、up=闭麦（复用 toggleMic 的原生/流水线/WebRTC 三路语义）。
        // 仅 inputMode==='ptt' 且在语音房间内生效；pttActive 防重复（长按自动重复已由主进程过滤，
        // 这里兜底处理 down 重复下发 / up 无对应 down 的乱序）。
        setPttPressed: (pressed) => {
          if (get().inputMode !== 'ptt') return
          if (!get().isInVoiceRoom) return
          if (pressed === pttActive) return
          pttActive = pressed
          const wantMuted = !pressed
          if (get().muted !== wantMuted) get().toggleMic()
        },

        setScreenshareVideoElement: (el) => {
          screenshareVideoEl = el
          ssLog('setScreenshareVideoElement el=' + (el ? 'SET' : 'NULL') + ' activeTrack=' + (activeScreenShareTrack ? 'YES' : 'NO'))
          if (activeScreenShareTrack && el) {
            // 本地轨（MediaStreamTrack）用 srcObject 绑定；远端 LiveKit 轨把视频+音频合并进 srcObject，
            // 使共享系统音随 video 一起播放，从而可用 video.volume/muted 控制（观看端音量/静音）。
            if (typeof activeScreenShareTrack.attach === 'function') {
              // 远端 LiveKit 轨
              const mediaStreamTracks: MediaStreamTrack[] = []
              if (activeScreenShareTrack.mediaStreamTrack) mediaStreamTracks.push(activeScreenShareTrack.mediaStreamTrack)
              if (activeScreenShareAudioTrack?.mediaStreamTrack) mediaStreamTracks.push(activeScreenShareAudioTrack.mediaStreamTrack)
              if (mediaStreamTracks.length > 0) {
                try {
                  el.srcObject = new MediaStream(mediaStreamTracks)
                  el.play().catch(() => {})
                } catch {
                  activeScreenShareTrack.attach(el) // 兜底
                }
              } else {
                activeScreenShareTrack.attach(el)
              }
            } else {
              try {
                el.srcObject = new MediaStream([activeScreenShareTrack])
                el.play().catch(() => {})
              } catch {}
            }
            // 应用当前观看端音量/静音
            writeLegacyRemoteAudio(el as HTMLVideoElement, { volume: get().ssVolume / 100, muted: get().ssMuted })
          }
        },

        /**
         * T-P41-03：native 视频帧通道——打开 MessagePort，onmessage 驱动 canvas 绘制。
         * 数据链：main 泵（33ms naeVideoReadLatest）→ port transferable ArrayBuffer
         * → seqGate（乱序拒绝防回画）→ I420→RGBA 软转换 → putImageData。
         * 绘制帧率/丢帧计数每 10s 经 rendererLog 落盘 share-bench.log（验收④证据）。
         * 生命周期：模块级变量管理（与 screenshareVideoEl 同风格）；canvas=null 分离。
         */
        attachNativeVideo: (canvas) => {
          const detach = () => {
            if (nativeVideoPort) {
              try { nativeVideoPort.close() } catch {}
              nativeVideoPort = null
            }
            if (nativeVideoRafHandle) {
              cancelAnimationFrame(nativeVideoRafHandle)
              nativeVideoRafHandle = 0
            }
            nativeVideoPendingFrame = null
            nativeVideoCanvasEl = null
            nativeVideoLastSeq = 0
            if (get().nativeVideoActive) {
              set((s) => { s.nativeVideoActive = false }, false, 'voice/nativeVideo/detach')
            }
            ssLog('nativeVideo: detached')
          }
          if (!canvas) { detach(); return }

          // 重复 attach 同一 canvas：幂等（已在画就不重开 port）
          if (nativeVideoCanvasEl === canvas && nativeVideoPort) return
          detach()

          const api = (window as any).electronAPI?.nativeScreenshare
          if (!api?.openVideoFrameChannel) {
            ssLog('nativeVideo: openVideoFrameChannel 不可用（旧 preload/main），保持 <video> 路径')
            return
          }
          nativeVideoCanvasEl = canvas
          void (async () => {
            let port: MessagePort | null = null
            try {
              // preload 契约：openVideoFrameChannel resolve 请求 id；port 本体经
              // window.postMessage('rrt:video-frame-port') 二次转移进主世界
              // （contextBridge 跨世界后 onmessage 不派发——T-P41-03 round7 实证）。
              const reqId: string = await api.openVideoFrameChannel()
              port = await new Promise<MessagePort>((resolvePort, rejectPort) => {
                const onMsg = (ev: MessageEvent) => {
                  const d = ev.data as { type?: string; id?: string } | null
                  if (!d || d.type !== 'rrt:video-frame-port') return
                  if (d.id !== reqId) return // 陈旧请求的 port：忽略（等超时 reject）
                  window.removeEventListener('message', onMsg)
                  resolvePort(ev.ports[0])
                }
                window.addEventListener('message', onMsg)
                setTimeout(() => {
                  window.removeEventListener('message', onMsg)
                  rejectPort(new Error('video-frame port handoff timeout'))
                }, 5000)
              })
              if (!port) {
                ssLog('nativeVideo: openVideoFrameChannel 返回空 port，保持 <video> 路径')
                if (nativeVideoCanvasEl === canvas) nativeVideoCanvasEl = null
                return
              }
              // MessagePort 不 start() 不派发消息队列（round7 实证 598 帧零 onmessage）
              port.start()
              // openVideoFrameChannel 5s 超时竞速后可能已 detach（频道切走/卸载）
              if (nativeVideoCanvasEl !== canvas) { try { port.close() } catch {} return }
              nativeVideoPort = port
              nativeVideoLastSeq = 0
              nativeVideoDrawn = 0
              nativeVideoDropped = 0
              nativeVideoStatsAt = performance.now()
              set((s) => { s.nativeVideoActive = true }, false, 'voice/nativeVideo/attach')

              // T-P43-02：绘制路径 WebGL 直绘优先（G-P41-05-A 主刀）。canvas
              // 上下文类型首取即锁定：先取 webgl（成功=GL 直绘），失败才 getContext('2d')
              // 软转换兜底——顺序反了会把 canvas 锁成 2d 类型导致 GL 永不可用。
              let glRenderer: NaeVideoGlRenderer | null = null
              const glCanvas: HTMLCanvasElement | null = canvas
              try {
                glRenderer = new NaeVideoGlRenderer(canvas.getContext('webgl', { alpha: false, antialias: false }) as any)
                ssLog('nativeVideo: WebGL 直绘已启用（BT.601 shader，CPU 零逐像素转换）')
              } catch (e: any) {
                glRenderer = null
                ssLog('nativeVideo: WebGL 初始化失败 ' + (e?.message || String(e)) + '，回落 canvas2D 软转换')
              }
              const ctx = glRenderer ? null : canvas.getContext('2d')
              const renderStats = (force: boolean) => {
                const now = performance.now()
                if (!force && now - nativeVideoStatsAt < 10_000) return
                const sec = (now - nativeVideoStatsAt) / 1000
                if (sec <= 0) return
                const fps = Math.round((nativeVideoDrawn / sec) * 10) / 10
                // K-P43-A C-1：分段时延均值（IPC=MessagePort 克隆+派发；raf=待绘帧
                // 合并等待）。打点字段缺失（旧 main 泵）时 n=0 跳过——不误报。
                const ipcAvg = nativeVideoLatencyN > 0 ? (nativeVideoIpcSumMs / nativeVideoLatencyN).toFixed(1) : 'n/a'
                const rafAvg = nativeVideoLatencyN > 0 ? (nativeVideoRafSumMs / nativeVideoLatencyN).toFixed(1) : 'n/a'
                ssLog(`nativeVideo: fps=${fps} drawn=${nativeVideoDrawn} dropped=${nativeVideoDropped} lastSeq=${nativeVideoLastSeq} ipc=${ipcAvg}ms raf=${rafAvg}ms n=${nativeVideoLatencyN} win=${Math.round(sec)}s`)
                nativeVideoDrawn = 0
                nativeVideoDropped = 0
                nativeVideoIpcSumMs = 0
                nativeVideoRafSumMs = 0
                nativeVideoLatencyN = 0
                nativeVideoStatsAt = now
              }

              port.onmessage = (ev: MessageEvent) => {
                const msg = ev.data as { seq?: number; width?: number; height?: number; timestampUs?: number; pumpWallMs?: number; data?: ArrayBuffer }
                if (!msg || typeof msg.seq !== 'number' || !(msg.data instanceof ArrayBuffer)) return
                const width = typeof msg.width === 'number' ? msg.width : 0
                const height = typeof msg.height === 'number' ? msg.height : 0
                const planesLen = msg.data.byteLength
                if (!isDrawableFrame({ seq: msg.seq, width, height }, planesLen)) {
                  nativeVideoDropped += 1
                  return
                }
                const gate = seqGate(nativeVideoLastSeq, msg.seq)
                if (!gate.accept) {
                  nativeVideoDropped += 1
                  renderStats(false)
                  return
                }
                nativeVideoLastSeq = msg.seq
                if (gate.discontinuity) ssLog(`nativeVideo: seq 跳变 +${gate.delta}（流断层），接受最新帧`)
                // T-P41-05：只存待绘帧（恒留最新），转换+绘制交给 rAF 回调——
                // T-P43-02：绘制路径升级 WebGL 三纹理直绘（G-P41-05-A 主刀，
                // DES-20261215-01 方案 B）：CPU 零逐像素转换（软转换 36.2ms→0ms），
                // YUV→RGB 组合在 fragment shader（ANGLE→Chromium GPU 进程 D3D11）；
                // WebGL 初始化失败（驱动/远程桌面）回落 canvas2D 软转换兜底。
                if (nativeVideoPendingFrame) nativeVideoDropped += 1 // 旧待绘帧被更新覆盖
                // K-P43-A C-1 打点：到达时刻（renderer 墙钟）与 main 泵时刻
                // （pumpWallMs，同 Date.now 时基）进待绘帧，rAF 绘制时结算 IPC 段
                // + rAF 合并段——renderStats 周期日志输出分段均值。
                const arriveWallMs = Date.now()
                const pumpWallMs = typeof msg.pumpWallMs === 'number' ? msg.pumpWallMs : 0
                nativeVideoPendingFrame = { seq: msg.seq, width, height, data: msg.data, pumpWallMs, arriveWallMs }
                if (!nativeVideoRafHandle) {
                  const tick = () => {
                    nativeVideoRafHandle = 0
                    const frame = nativeVideoPendingFrame
                    nativeVideoPendingFrame = null
                    const target = nativeVideoCanvasEl
                    if (!frame || !target) return
                    // C-1 打点结算：rAF 绘制时刻（第三段锚）。IPC 段 =
                    // arrive - pump（结构化克隆+派发），rAF 合并段 = draw - arrive。
                    if (frame.pumpWallMs && frame.arriveWallMs) {
                      const drawWallMs = Date.now()
                      const ipcMs = frame.arriveWallMs - frame.pumpWallMs
                      const rafMs = drawWallMs - frame.arriveWallMs
                      if (ipcMs >= 0 && ipcMs < 2000 && rafMs >= 0 && rafMs < 2000) {
                        nativeVideoIpcSumMs += ipcMs
                        nativeVideoRafSumMs += rafMs
                        nativeVideoLatencyN += 1
                      }
                    }
                    // WebGL 直绘（attach 时已初始化；失败一次性降级 2D 不再重试）
                    if (glRenderer && target === glCanvas) {
                      const planes = new Uint8Array(frame.data)
                      const { y, u, v } = i420PlaneSlices(planes, frame.width, frame.height)
                      if (target.width !== frame.width || target.height !== frame.height) {
                        target.width = frame.width
                        target.height = frame.height
                      }
                      if (glRenderer.drawI420({ y, u, v, width: frame.width, height: frame.height })) {
                        nativeVideoDrawn += 1
                        renderStats(false)
                        return
                      }
                      ssLog('nativeVideo: GL drawI420 失败，降级 canvas2D 软转换')
                      glRenderer = null
                    }
                    const tCtx = ctx ?? target.getContext('2d')
                    if (!tCtx) { nativeVideoDropped += 1; return }
                    if (target.width !== frame.width || target.height !== frame.height) {
                      target.width = frame.width
                      target.height = frame.height
                    }
                    const planes = new Uint8Array(frame.data)
                    // U/V 各 w*h/4（i420PlaneSlices；此前切片错位曾致全画面纯蓝）。
                    const { y, u, v } = i420PlaneSlices(planes, frame.width, frame.height)
                    const img = tCtx.createImageData(frame.width, frame.height)
                    i420ToRgba(y, u, v, frame.width, frame.height, img.data)
                    tCtx.putImageData(img, 0, 0)
                    nativeVideoDrawn += 1
                    renderStats(false)
                  }
                  nativeVideoRafHandle = requestAnimationFrame(tick)
                }
              }
              port.onmessageerror = () => {
                nativeVideoDropped += 1
                ssLog('nativeVideo: onmessageerror（反序列化失败），计数')
              }
              ssLog('nativeVideo: port opened（MessageChannel 就绪，等 main 泵推帧）')
            } catch (e: any) {
              ssLog('nativeVideo: attach 失败 ' + (e?.message || String(e)) + '，保持 <video> 路径')
              if (nativeVideoCanvasEl === canvas) nativeVideoCanvasEl = null
              if (port) { try { port.close() } catch {} }
            }
          })()
        },

        setScreenshareVolume: (v) => {
          const clamped = Math.max(0, Math.min(100, Math.round(v)))
          set((s) => { s.ssVolume = clamped; if (clamped > 0) s.ssMuted = false }, false, 'voice/ss/volume')
          writeLegacyRemoteAudio(screenshareVideoEl, { volume: clamped / 100, muted: clamped > 0 ? false : get().ssMuted })
          // M7-1（task-55）：on 模式下 ssVolume/ssMuted 必须镜像到图 ss bus（元素已被静音）。
          if (isVoiceGraphEnabled()) {
            voiceAudioGraph.setBusVolumePercent('ss', get().ssMuted ? 0 : clamped)
          }
          schedulePersistUserVolumes()
        },

        toggleScreenshareMute: () => {
          const next = !get().ssMuted
          set((s) => { s.ssMuted = next }, false, 'voice/ss/mute')
          writeLegacyRemoteAudio(screenshareVideoEl, { volume: get().ssVolume / 100, muted: next })
          if (isVoiceGraphEnabled()) {
            voiceAudioGraph.setBusVolumePercent('ss', next ? 0 : get().ssVolume)
          }
          schedulePersistUserVolumes()
        },

        toggleScreenshare: async () => {
          const channelId = get().voiceChannelId
          // T-P42-03：全原生模式 room=null 合法（见 startScreenshareWithOptions 守卫）
          if (!channelId || (!get().room && !rendererRoomSkipped)) return false
          if (get().screenshareSharing) {
            await get().stopScreenshare()
            return false
          }
          // 由 UI 打开选择器，不要直接启动
          return true
        },

        startScreenshareWithOptions: async (opts) => {
          const room = get().room
          const channelId = get().voiceChannelId
          // T-P42-03：全原生模式 room=null 合法（共享经 NAE 会话发布，naeSessionActive
          // 判定在下方）——守卫放宽为「Room 或全原生标记二者其一」。
          if ((!room && !rendererRoomSkipped) || !channelId) throw new Error('未加入语音频道')

          // 如果正在共享，先停止（观看他人共享不阻塞本地发起）
          if (get().screenshareSharing) {
            await get().stopScreenshare()
          }

          // ===== renderer 联动：原生模块可用时走原生路径 =====
          // T-P42-02 主链路：NAE 语音会话运行中（nativeAudioV2=on 且会话 active）→
          // 共享视频/音频并入 NAE 会话同一条 LiveKit 连接（naeShareStart 命令通道），
          // {uid}:share 虚身份退役。NAE 会话不在（nativeAudioV2=off/会话未起）或旧
          // .node（无 naeShare* 导出）→ 回退 legacy {uid}:share 独立连接路径（兼容期保留）。
          const nvApi = nativeVoiceApi()
          const naeSessionActive = !!nvApi && get().nativeVoiceActive && get().nativeVoiceStatus === 'active'
          const nativeApi = (window as any).electronAPI?.nativeScreenshare
          if (nvApi && naeSessionActive && opts.shareType === 'screen') {
            try {
              const cap = await nativeApi.getCapability()
              ssLog('startScreenshare getCapability=' + JSON.stringify(cap))
              if (cap?.ok && (cap.capability === 'hardware' || cap.capability === 'software')) {
                const self = useAuthStore.getState().user
                if (!self) throw new Error('未登录')
                // P3-4：档位全链透传。src 尺寸 = 采集源（物理屏幕像素），编码输出 = 档位
                // （width/height/fps/maxBitrate 来自 screenSharePresets，Rust 侧真正用于构造编码器）。
                const nativePreset = screenSharePresets[opts.resolution]
                if (!nativePreset) throw new Error('不支持的共享画质')
                // T-P3C-08：服务端房间码率上限钳制（token metadata video_max_kbps）——
                // 档位高于上限时取 min(preset, cap)，共享不中断只降画质；每会话 warn 一次。
                const capClamp = clampBitrateToCap(nativePreset.encoding.maxBitrate, roomVideoCapKbps)
                if (capClamp.clamped && !roomVideoCapWarned) {
                  roomVideoCapWarned = true
                  console.warn(
                    `[Screenshare] 服务端码率上限生效：档位 ${nativePreset.encoding.maxBitrate / 1000}kbps ` +
                    `被钳制到 ${capClamp.bitrate / 1000}kbps（房间上限 ${roomVideoCapKbps}kbps，T-P3C-08）`,
                  )
                }
                const dpr = (window as any).devicePixelRatio || 1
                const srcW = Math.max(2, Math.round(((window as any).screen?.width || nativePreset.width) * dpr))
                const srcH = Math.max(2, Math.round(((window as any).screen?.height || nativePreset.height) * dpr))
                // T-P42-02：共享并入 NAE 会话（无 token 请求——复用会话主身份的 LiveKit
                // 连接；naeShareStartWithProfile 编排采集+编码+发轨）。identity/url/room
                // 全部不再需要，{uid}:share 虚身份退役。
                const startRes = await nvApi.shareStartWithProfile!({
                  srcWidth: srcW, srcHeight: srcH,
                  params: {
                    width: nativePreset.width,
                    height: nativePreset.height,
                    fps: nativePreset.frameRate,
                    maxBitrate: capClamp.bitrate,
                    // T-P3A-06：内容档透传（T-P3A-05 编码参数表两档）
                    contentKind: nativePreset.contentHint === 'motion' ? 'motion' : 'text',
                  },
                  shareAudio: !!opts.shareAudio,
                  excludeAppAudio: !!opts.suppressVoice,
                  // T-P3B-10：内容自适应总开关透传（默认开——内容态联动 motion 启停/
                  // quality 满帧提档；显式传递保证调用链可见，主进程 `!== false` 兜底）
                  contentAdaptive: true,
                })
                if (startRes?.ok) {
                  ssLog('NAE session share start OK backend=' + String(startRes.backend))
                  lastNativeShareOpts = { ...opts } // T-P3A-06：切档失败全重启兜底的入参快照
                  lastNativeSharePath = 'nae' // T-P42-02：切档/停止/对齐器分流标记
                  // DES-20261007-01 事件提示音：屏幕共享开始（原生路径成功点）
                  playEventSound('screenshare')
                  // 原生路径成功：更新状态（不 publishTrack 到 renderer 的 room）
                  set((s) => {
                    s.screenshareActive = true
                    s.screenshareSharing = true
                    s.screenShareSourceType = opts.shareType
                    s.screenShareQuality = opts.resolution
                    s.screenShareAudio = opts.shareAudio
                    s.screenShareSuppressVoice = opts.suppressVoice
                    s.screenshareOwnerInfo = self ? { userId: self.id, username: self.displayName || self.username || '你' } : null
                  }, false, 'voice/screenshare/start-native')
                  // T-P3B-10：发布侧双轨对齐监视器——NAE 路径经 naeShareSetSmooth 驱动
                  //（对齐器内部按 API 可用性自动切换，见 startScreensharePublishAligner）。
                  startScreensharePublishAligner()
                  // 服务端登记（与 Chromium 路径一致）
                  try {
                    // P3-4：服务端登记必须用「实际档位」，不再写死 60fps/5Mbps（否则观看端横幅虚标）。
                    // T-P3C-08：登记用钳后码率（capClamp.bitrate），与编码侧实际一致。
                    await apiStartScreenshare(channelId, {
                      ...opts,
                      resolution: opts.resolution,
                      frameRate: nativePreset.frameRate,
                      maxBitrate: capClamp.bitrate,
                    })
                  } catch {}
                  return
                }
                // NAE 路径失败：回退 legacy（旧 .node/会话竞态等；记录原因，不阻塞）
                ssLog('NAE share start FAILED reason=' + String(startRes?.reason) + ' → fallback legacy')
                console.warn('[Screenshare] NAE session share failed, fallback to legacy:', startRes?.reason)
              }
            } catch (e) {
              console.warn('[Screenshare] NAE share path error, fallback to legacy:', e)
            }
          }

          // ===== Chromium 单轨路径（现状，回退） =====
          // T-P42-03：全原生模式（rendererRoomSkipped）下 room=null——NAE 路径失败后
          // 无 renderer Room 可回退（Chromium 路径需要 Room.localParticipant 发轨），
          // 直接抛错而不是在 room.localParticipant 上崩 TypeError。
          if (!room) throw new Error('屏幕共享启动失败：全原生模式下 NAE 共享路径不可用且无 renderer Room 回退')
          const sources = await window.electronAPI.getScreenShareSources()
          const source = sources.find((s) => {
            if (s.id !== opts.sourceId) return false
            if (opts.shareType === 'screen') return s.type === 'screen'
            return s.type === 'window'
          })
          if (!source) throw new Error('找不到指定的共享源')

          const preset = screenSharePresets[opts.resolution]
          if (!preset) throw new Error('不支持的共享画质')

          const constraints: MediaStreamConstraints = {
            audio: opts.shareAudio
              ? ({ mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: opts.sourceId } } as any)
              : false,
            video: {
              mandatory: {
                chromeMediaSource: 'desktop',
                chromeMediaSourceId: opts.sourceId,
                maxWidth: preset.width,
                maxHeight: preset.height,
                maxFrameRate: preset.frameRate,
              },
            } as any,
          }

          const stream = await navigator.mediaDevices.getUserMedia(constraints)
          const videoTrack = stream.getVideoTracks()[0]
          let audioTrack = opts.shareAudio ? stream.getAudioTracks()[0] : undefined
          if (!videoTrack) throw new Error('无法获取屏幕共享视频轨道')

          // P0 优化：设置 contentHint（motion=游戏/动态，detail=文字/静态屏幕）
          videoTrack.contentHint = preset.contentHint

          // T-P3C-08：Chromium 回退路径同钳服务端房间上限（screenShareEncoding
          // 取 min(preset, cap)），与原生路径口径一致；每会话 warn 一次。
          const chromiumCapClamp = clampBitrateToCap(preset.encoding.maxBitrate, roomVideoCapKbps)
          if (chromiumCapClamp.clamped && !roomVideoCapWarned) {
            roomVideoCapWarned = true
            console.warn(
              `[Screenshare] 服务端码率上限生效（Chromium 路径）：档位 ${preset.encoding.maxBitrate / 1000}kbps ` +
              `被钳制到 ${chromiumCapClamp.bitrate / 1000}kbps（房间上限 ${roomVideoCapKbps}kbps，T-P3C-08）`,
            )
          }

          await room.localParticipant.publishTrack(videoTrack, {
            source: LkTrack.Source.ScreenShare,
            videoCodec: preset.videoCodec as 'vp9' | 'vp8' | 'h264' | 'av1',
            // h264 无 SVC，不传 scalabilityMode（避免服务端按 SVC 协商）
            ...(preset.scalabilityMode ? { scalabilityMode: preset.scalabilityMode as any } : {}),
            screenShareEncoding: { ...preset.encoding, maxBitrate: chromiumCapClamp.bitrate },
          })

          if (audioTrack) {
            // Chromium 回退路径不支持"去除本应用声音"（getUserMedia 桌面音频无法按进程排除）。
            // 该能力仅原生硬编路径（WASAPI Process Loopback）提供，见 DES-2026-0816。
            if (opts.suppressVoice) {
              console.warn('[Screenshare] suppressVoice 在 Chromium 回退路径不支持，忽略（含频道语音）')
            }
            await room.localParticipant.publishTrack(audioTrack, {
              source: LkTrack.Source.ScreenShareAudio,
            })
          } else if (opts.shareAudio) {
            console.warn('[Screenshare] 系统音频轨道不可用')
          }

          localScreenShareTracks = [videoTrack, ...(audioTrack ? [audioTrack] : [])]
          videoTrack.onended = () => {
            get().stopScreenshare().catch(() => {})
          }

          // 自己观看自己的共享：LiveKit 对本地发布的轨道不触发 TrackSubscribed（那是远端订阅回调），
          // 所以 activeScreenShareTrack 在自共享时恒为 null、本地轨从不 attach —— 这是"自己观看黑屏"的根因。
          // 此处直接把本地视频轨设为活动轨并绑到观看元素（本地轨是 MediaStreamTrack，用 srcObject 而非 LiveKit attach）。
          activeScreenShareTrack = videoTrack
          ssLog('Chromium path: activeScreenShareTrack=local videoTrack el=' + (screenshareVideoEl ? 'SET' : 'NULL'))
          if (screenshareVideoEl) {
            try {
              screenshareVideoEl.srcObject = new MediaStream([videoTrack])
              screenshareVideoEl.play().catch(() => {})
            } catch {}
          }

          // 服务端可能返回 SCREEN_SHARE_ALREADY_ACTIVE(409)：同频道已有他人共享会话。
          // 该约束是"单共享"时代的残留（web 端已支持多路观看，LiveKit 轨已发布成功），
          // 本地共享不应因此被回滚——跳过状态登记，继续完成本地状态切换。
          try {
            await apiStartScreenshare(channelId, {
              ...opts,
              resolution: preset.resolution,
              frameRate: preset.frameRate,
              // T-P3C-08：登记用钳后码率（与 Chromium 发布侧一致）
              maxBitrate: chromiumCapClamp.bitrate,
            })
          } catch (apiErr: any) {
            const code = apiErr?.code || apiErr?.data?.code || ''
            const msg = String(apiErr?.message || apiErr || '')
            if (code === 'SCREEN_SHARE_ALREADY_ACTIVE' || msg.includes('SCREEN_SHARE_ALREADY_ACTIVE')) {
              console.warn('[Screenshare] server session registry conflict (already active), continuing local share')
            } else {
              throw apiErr
            }
          }

          set((s) => {
            s.screenshareActive = true
            s.screenshareSharing = true
            s.screenShareSourceType = opts.shareType
            s.screenShareQuality = opts.resolution
            s.screenShareAudio = opts.shareAudio
            s.screenShareSuppressVoice = opts.suppressVoice
            // 自己共享时把 ownerInfo 设为自己，供顶栏/预览显示"你 正在共享屏幕"
            const self = useAuthStore.getState().user
            s.screenshareOwnerInfo = self
              ? { userId: self.id, username: self.displayName || self.username || '你' }
              : null
          }, false, 'voice/screenshare/start')
          // DES-20261007-01 事件提示音：屏幕共享开始（Chromium 回退路径成功点；
          // 原生路径在其自身成功分支已播，两路互斥不会双响）
          playEventSound('screenshare')
        },

        // T-P3A-06：发布端运行中切档（不打断共享）。
        switchScreenshareProfile: async (resolution: string) => {
          const s = get()
          const channelId = s.voiceChannelId
          // 前置约束：原生共享进行中、未在切换、目标档位合法。Chromium 回退路径
          // 无运行中切档能力（需 stop/start 整轨重采），不支持即整体 no-op。
          const nativeApi = (window as any).electronAPI?.nativeScreenshare
          if (!s.screenshareSharing || s.screenShareSwitching) return
          const preset = screenSharePresets[resolution]
          if (!nativeApi || !channelId || !preset) {
            useUIStore.getState().addToast({
              type: 'warning',
              title: '切档失败',
              content: !preset ? `不支持的共享档位：${resolution}` : '当前共享路径不支持运行中切档',
              duration: 4000,
            })
            return
          }

          set((st) => { st.screenShareSwitching = true }, false, 'voice/screenshare/switch-begin')
          ssLog(`switch profile begin ${s.screenShareQuality ?? '?'} → ${resolution}`)
          const restoreIdle = () => {
            if (get().screenShareSwitching) {
              set((st) => { st.screenShareSwitching = false }, false, 'voice/screenshare/switch-end')
            }
          }
          // T-P42-02：NAE 路径切档分支（并入会话的共享）。无 token（复用会话主身份
          // 连接）；编排 = shareSwitchProfile（naeShareStop→重建编码器→naeShareStart，
          // 采集与会话不动 → 语音不断）。后续 motion/viewmode 联动与 legacy 分支共用。
          const nvApiSwitch = nativeVoiceApi()
          if (lastNativeSharePath === 'nae' && nvApiSwitch?.shareSwitchProfile) {
            try {
              const self = useAuthStore.getState().user
              if (!self) throw new Error('未登录')
              const switchCapClamp = clampBitrateToCap(preset.encoding.maxBitrate, roomVideoCapKbps)
              const dpr = (window as any).devicePixelRatio || 1
              const srcW = Math.max(2, Math.round(((window as any).screen?.width || preset.width) * dpr))
              const srcH = Math.max(2, Math.round(((window as any).screen?.height || preset.height) * dpr))
              const res = await nvApiSwitch.shareSwitchProfile({
                srcWidth: srcW, srcHeight: srcH,
                params: {
                  width: preset.width,
                  height: preset.height,
                  fps: preset.frameRate,
                  maxBitrate: switchCapClamp.bitrate,
                  contentKind: preset.contentHint === 'motion' ? 'motion' : 'text',
                },
                shareAudio: !!s.screenShareAudio,
                excludeAppAudio: !!s.screenShareSuppressVoice,
                contentAdaptive: preset.contentHint !== 'motion',
              })
              if (!res?.ok) {
                throw new Error(String(res?.reason ?? 'nae switch-profile IPC failed'))
              }
              // 成功：观看端偏好联动（与 legacy 成功路径一致）
              try {
                const isMotionPreset = preset.contentHint === 'motion'
                // T-P42-02：NAE 单轨语义——motion 语义已在 quality 轨编码 profile
                // 生效（content=motion），无 screen-smooth 轨可重发，撤 legacy
                // T-P3B-10 的 set_smooth 联动；只保留观看端偏好切换。
                get().setScreenShareViewMode(isMotionPreset ? 'smooth' : 'quality')
                ssLog(`nae switch profile: viewmode=${isMotionPreset ? 'smooth' : 'quality'} (single-track, motion in quality profile)`)
              } catch (le: any) {
                ssLog('nae switch profile viewmode linkage FAILED ' + String(le?.message || le))
              }
              set((st) => {
                st.screenShareQuality = resolution
                st.screenshareFrameRate = preset.frameRate
              }, false, 'voice/screenshare/switch-meta')
              ssLog(`nae switch profile ok ${resolution} (${preset.width}x${preset.height}@${preset.frameRate})`)
              const origin = lastNativeShareOpts
              if (origin) {
                try {
                  await apiStartScreenshare(channelId, {
                    ...origin,
                    resolution,
                    frameRate: preset.frameRate,
                    maxBitrate: preset.encoding.maxBitrate,
                  })
                  ssLog('nae switch profile re-register ok')
                } catch (e: any) {
                  const code = e?.code || e?.data?.code || ''
                  const msg = String(e?.message || e || '')
                  if (code === 'SCREEN_SHARE_ALREADY_ACTIVE' || msg.includes('SCREEN_SHARE_ALREADY_ACTIVE')) {
                    ssLog('nae switch profile re-register ALREADY_ACTIVE (tolerated, meta local-first)')
                  } else {
                    ssLog('nae switch profile re-register FAILED ' + msg)
                  }
                }
              }
              return
            } catch (e: any) {
              const reason = String(e?.message || e || 'unknown')
              ssLog(`nae switch profile FAILED ${resolution} reason=${reason}`)
              // 判据（对齐 legacy）：naeStats.shareVideoPublished 仍在 → 旧/新档继续出流，
              // toast 后返回；已停流 → 走全重启兜底（stopScreenshare + 缓存 opts 重启），
              // 仍失败才停共享并提示用户手动重开。
              let statsOk = false
              try {
                const nvStats = await nvApiSwitch.naeShareStats?.()
                const st: any = nvStats?.stats
                statsOk = !!(nvStats?.ok && st?.shareVideoPublished && st?.encodeBackend)
              } catch {}
              if (statsOk) {
                useUIStore.getState().addToast({
                  type: 'error',
                  title: '切档失败',
                  content: `已保留原档位继续共享（${reason}）`,
                  duration: 5000,
                })
                return
              }
              const fallbackOpts = lastNativeShareOpts
              try {
                if (fallbackOpts) {
                  ssLog('nae switch profile fallback full-restart')
                  await get().stopScreenshare()
                  await get().startScreenshareWithOptions(fallbackOpts)
                  useUIStore.getState().addToast({
                    type: 'warning',
                    title: '切档失败已恢复',
                    content: `已恢复原档位共享（${reason}）`,
                    duration: 5000,
                  })
                } else {
                  await get().stopScreenshare()
                  useUIStore.getState().addToast({
                    type: 'error',
                    title: '切档失败',
                    content: `共享已停止，请重新发起共享（${reason}）`,
                    duration: 6000,
                  })
                }
              } catch (e2: any) {
                ssLog('nae switch profile fallback FAILED ' + String(e2?.message || e2))
                useUIStore.getState().addToast({
                  type: 'error',
                  title: '切档失败',
                  content: `共享恢复失败，请手动重新共享（${String(e2?.message || e2)}）`,
                  duration: 6000,
                })
              }
              return
            } finally {
              restoreIdle()
            }
          }
          // T-P3A-06：切档前重取 {uid}:share token。服务端 LiveKit token TTL 仅 8 分钟
          //（voice/service.go SetValidFor），switch-profile 若复用 start 时缓存的 token，
          // 共享超 8 分钟后任何切档必 401 → 走全重启慢路径（实测 ~3s，超 ≤2s 门槛）。
          // 每次切档都取新 token（不做过期预判，换取链路确定性）。
          let freshToken: string | undefined
          try {
            const self = useAuthStore.getState().user
            const identity = `${self?.id ?? ''}:share`
            const tokenRes = await getVoiceToken(channelId, identity) as any
            if (tokenRes?.data?.token) {
              freshToken = tokenRes.data.token
              ssLog('switch profile token refreshed identity=' + identity)
            } else {
              ssLog('switch profile token refresh failed (keep cached token)')
            }
          } catch (te: any) {
            ssLog('switch profile token refresh FAILED ' + String(te?.message || te) + ' (keep cached token)')
          }
          try {
            // T-P3C-08：切档目标码率同钳房间上限（运行中切换不触发新一轮 warn，
            // 与启动钳制口径一致——共享不中断只降画质）。
            const switchCapClamp = clampBitrateToCap(preset.encoding.maxBitrate, roomVideoCapKbps)
            const res = await nativeApi.switchNativeShareProfile({
              width: preset.width,
              height: preset.height,
              fps: preset.frameRate,
              maxBitrate: switchCapClamp.bitrate,
              // T-P3A-05/06 接线：contentHint 运动档 → 原生 contentKind=motion（编码参数表切档）
              contentKind: preset.contentHint === 'motion' ? 'motion' : 'text',
              // T-P3A-06：新 token 随切档下发（undefined 时主进程沿用缓存 token）
              token: freshToken,
            })
            if (!res?.ok) {
              throw new Error(String(res?.reason ?? 'switch-profile IPC failed'))
            }
            // T-P3B-10：选「流畅」语义档（60fps motion hint）视作发布端手动开 motion 轨，
            // 走 setScreenShareViewMode('smooth') 联动（60s 覆盖窗口压制内容自动选轨；
            // 观看端期望 smooth 与发布端 motion 在线一致）；选回 detail 档视作手动关。
            // setContentAdaptive(false) 让 Rust 策略 tick 让位手动语义（fps_cap 撤销、
            // 不自动翻转 motion），直到下次 startScreenshareWithOptions 重开时恢复自动。
            try {
              const isMotionPreset = preset.contentHint === 'motion'
              if (typeof nativeApi.setContentAdaptive === 'function') {
                await nativeApi.setContentAdaptive(!isMotionPreset)
                ssLog(`switch profile: contentAdaptive=${!isMotionPreset}（${isMotionPreset ? '手动 motion 档，自动联动让位' : '恢复自动内容联动'}）`)
              }
              if (typeof nativeApi.setMotionTrackEnabled === 'function') {
                const mOk = await nativeApi.setMotionTrackEnabled(isMotionPreset)
                ssLog(`switch profile: manual motion ${isMotionPreset ? 'on' : 'off'} -> ${mOk}`)
              }
              // 对齐器仍在跑（共享进行中）：把发布侧 screen-smooth 立即对齐，不等 1s tick
              if (isMotionPreset && typeof nativeApi.setSmoothTrackEnabled === 'function') {
                await nativeApi.setSmoothTrackEnabled(true).catch(() => {})
              }
              // 观看端偏好联动（T-P3B-09 覆盖窗口语义）：本端自观看时视作用户手动选择
              get().setScreenShareViewMode(isMotionPreset ? 'smooth' : 'quality')
            } catch (le: any) {
              ssLog('switch profile motion/viewmode linkage FAILED ' + String(le?.message || le))
            }
            // 成功：横幅元数据以本地为准立即更新（服务端重复 start 报
            // ALREADY_ACTIVE 不刷新 session——notes ⑧ known issue，容忍失败）。
            set((st) => {
              st.screenShareQuality = resolution
              st.screenshareFrameRate = preset.frameRate
            }, false, 'voice/screenshare/switch-meta')
            ssLog(`switch profile ok ${resolution} (${preset.width}x${preset.height}@${preset.frameRate})`)
            const origin = lastNativeShareOpts
            if (origin) {
              try {
                await apiStartScreenshare(channelId, {
                  ...origin,
                  resolution,
                  frameRate: preset.frameRate,
                  maxBitrate: preset.encoding.maxBitrate,
                })
                ssLog('switch profile re-register ok')
              } catch (e: any) {
                const code = e?.code || e?.data?.code || ''
                const msg = String(e?.message || e || '')
                if (code === 'SCREEN_SHARE_ALREADY_ACTIVE' || msg.includes('SCREEN_SHARE_ALREADY_ACTIVE')) {
                  ssLog('switch profile re-register ALREADY_ACTIVE (tolerated, meta local-first)')
                } else {
                  ssLog('switch profile re-register FAILED ' + msg)
                }
              }
            }
            return
          } catch (e: any) {
            const reason = String(e?.message || e || 'unknown')
            ssLog(`switch profile FAILED ${resolution} reason=${reason}`)
            // 主进程 switch-profile 失败已尽力回滚（编码/发布失败会停采集并清缓存，
            // 返回时共享已停）。判据：stats 仍在出帧 → 旧档位继续，toast 后返回；
            // 已停流 → 走全重启兜底（stopScreenshare + 缓存 opts 重启），仍失败才
            // 停共享并提示用户手动重开。
            let statsOk = false
            try {
              // stats 为扁平结构 { ok, capture, encode, publish, shareAudio }；
              // publish.running 是「仍在出流」的权威信号（napi 字段已 camelCase）。
              const st = await nativeApi.getShareStats()
              statsOk = !!(st?.ok && st?.publish?.running && st?.encode?.backend)
            } catch {}
            if (statsOk) {
              useUIStore.getState().addToast({
                type: 'error',
                title: '切档失败',
                content: `已保留原档位继续共享（${reason}）`,
                duration: 5000,
              })
              return
            }
            const fallbackOpts = lastNativeShareOpts
            try {
              if (fallbackOpts) {
                ssLog('switch profile fallback full-restart')
                await get().stopScreenshare()
                await get().startScreenshareWithOptions(fallbackOpts)
                useUIStore.getState().addToast({
                  type: 'warning',
                  title: '切档失败已恢复',
                  content: `已恢复原档位共享（${reason}）`,
                  duration: 5000,
                })
              } else {
                await get().stopScreenshare()
                useUIStore.getState().addToast({
                  type: 'error',
                  title: '切档失败',
                  content: `共享已停止，请重新发起共享（${reason}）`,
                  duration: 6000,
                })
              }
            } catch (e2: any) {
              ssLog('switch profile fallback FAILED ' + String(e2?.message || e2))
              useUIStore.getState().addToast({
                type: 'error',
                title: '切档失败',
                content: `共享恢复失败，请手动重新共享（${String(e2?.message || e2)}）`,
                duration: 6000,
              })
            }
          } finally {
            restoreIdle()
          }
        },

        stopScreenshare: async () => {
          const room = get().room
          const channelId = get().voiceChannelId
          lastNativeShareOpts = null // T-P3A-06：切档兜底上下文随停止失效
          stopScreensharePublishAligner() // T-P3B-10：对齐器随共享停止停表

          const sharePath = lastNativeSharePath
          lastNativeSharePath = null // T-P42-02：路径标记随停止失效
          // 原生路径：停止原生模块的采集/编码/发布（{uid}:share 虚身份连接）
          const nvApiStop = nativeVoiceApi()
          if (sharePath === 'nae' && nvApiStop?.shareStop) {
            // T-P42-02：NAE 路径——退订三轨+停音频泵（会话线程）+ 停采集编码（main 侧）；
            // 语音会话保持不断（验收③）
            try {
              const res = await nvApiStop.shareStop()
              ssLog('nae share stop path=nae ok=' + String(res?.ok) + (res?.reason ? ' reason=' + res.reason : ''))
            } catch (e: any) {
              ssLog('nae share stop FAILED ' + String(e?.message || e))
            }
          }
          const nativeApi = (window as any).electronAPI?.nativeScreenshare
          if (nativeApi) {
            try { await nativeApi.stopNativeShare() } catch {}
          }

          if (room) {
            const videoPub = room.localParticipant.getTrackPublication(LkTrack.Source.ScreenShare)
            if (videoPub?.track) {
              try { await room.localParticipant.unpublishTrack(videoPub.track, true) } catch {}
            }
            const audioPub = room.localParticipant.getTrackPublication(LkTrack.Source.ScreenShareAudio)
            if (audioPub?.track) {
              try { await room.localParticipant.unpublishTrack(audioPub.track, true) } catch {}
            }
          }

          localScreenShareTracks.forEach((track) => { try { track.stop() } catch {} })
          localScreenShareTracks = []
          // 停止共享后清空活动轨引用，避免悬挂到已停止的本地轨
          if (activeScreenShareTrack) {
            try { activeScreenShareTrack.detach?.() } catch {}
            activeScreenShareTrack = null
          }
          activeScreenShareAudioTrack = null
          if (screenshareVideoEl) {
            try { screenshareVideoEl.srcObject = null } catch {}
          }

          if (channelId) {
            await apiStopScreenshare(channelId).catch(() => {})
          }

          set((s) => {
            s.screenshareActive = s.screenshareWatching
            s.screenshareSharing = false
            // 若当前观看的是自己的共享（ownerInfo 是自己），停止后退出观看面板；
            // 观看的是他人共享则保留观看状态（他人共享由 track 事件另行维护）
            const selfId = useAuthStore.getState().user?.id
            if (s.screenshareOwnerInfo && selfId && s.screenshareOwnerInfo.userId === selfId) {
              s.screenshareWatching = false
              s.screenshareActive = false
            }
            s.screenShareSourceType = null
            s.screenShareQuality = null
            s.screenShareAudio = false
            s.screenShareSuppressVoice = false
            s.screenshareOwnerInfo = null
          }, false, 'voice/screenshare/stop')
        },

        setScreenshareWatching: (watching) => {
          set((s) => {
            s.screenshareWatching = watching
            // task-53（T-P3A-01 后语义）：每次开始观看把偏好回到「画质」。单轨时代本
            // 字段只是 UI 偏好标记（不再驱动订阅），重置沿用 task-53 防残留的初衷；
            // T-P3B-09 动态双轨恢复后该偏好重新参与选轨（手动覆盖窗口随重置清零）。
            if (watching) s.screenShareViewMode = 'quality'
            // T-P3A-03：进入新一轮观看重置手动暂停（上轮暂停态不跨会话残留）
            if (watching) s.screenshareVideoPaused = false
            // T-P3B-09：新一轮观看清手动覆盖（60s 窗口不跨观看会话）+ 切轨编排复位
            s.screenshareManualOverrideUntil = 0
          }, false, 'voice/screenshare/watch')
          if (watching) get().applyScreenshareTrackPolicy('watch-start')
        },

        fetchParticipants: async (channelId) => {
          try {
            const res = (await getVoiceParticipants(channelId)) as any
            // 只要服务端返回了数据（含权威空列表）就更新本地——否则频道空了时旧成员会残留
            if (!res?.data) return
            const items = Array.isArray(res.data) ? res.data : (res.data?.participants || [])
            const parts: VoiceParticipant[] = items.map((p: any) => ({
              userId: p.userId || p.id,
              username: p.username || '未知用户',
              displayName: p.displayName || '',
              avatarUrl: p.avatar,
              speaking: false,
              muted: p.muted || false,
              deafened: p.deafened || false,
              isScreenSharing: p.isScreenSharing || false,
              joinSoundId: p.joinSoundId,
              leaveSoundId: p.leaveSoundId,
            }))
            // 走 setParticipants（含 diff 音效播放 + 记录 lastParticipantIds），
            // 与 WS 快照路径一致，避免轮询/WS 交替导致漏播或重复。
            get().setParticipants(channelId, parts)
          } catch {}
        },

        setConnectionLatency: (latency) => {
          set((s) => { s.connectionLatency = latency }, false, 'voice/latency')
        },

        addParticipant: (channelId, p) => {
          set((s) => {
            const list = s.participants[channelId] || []
            if (!list.find((x) => x.userId === p.userId)) {
              s.participants[channelId] = [...list, p]
            }
          }, false, 'voice/addParticipant')
        },

        removeParticipant: (channelId, userId) => {
          set((s) => {
            const list = s.participants[channelId] || []
            s.participants[channelId] = list.filter((x) => x.userId !== userId)
          }, false, 'voice/removeParticipant')
        },

        setParticipants: (channelId, list) => {
          // TeamSpeak 本地事件音：对比上一份快照，新加入者播其绑定的进场音、
          // 消失者播其绑定的出场音（仅他人；自己进出由 joinVoice/leaveVoice 本地播放）。
          if (channelId) {
            const prev = lastParticipantIds[channelId]
            const next = new Set(list.map((p) => p.userId))
            if (prev) {
              const selfId = useAuthStore.getState().user?.id
              for (const p of list) {
                // 新加入（上一份没有）且不是自己 → 播放其进场音
                if (!prev.has(p.userId) && p.userId !== selfId) {
                  playPeerSound(p.joinSoundId, true)
                  // DES-20261007-01 事件提示音：他人进场（内置音，独立于上方服务端绑定音，
                  // 开关见 设置→语音提示音→事件提示音）
                  playEventSound('peer-join')
                }
              }
              for (const uid of prev) {
                // 离开（本份没有）且不是自己 → 播放其出场音
                if (!next.has(uid) && uid !== selfId) {
                  const gone = (get().participants[channelId] || []).find((x) => x.userId === uid)
                  if (gone) playPeerSound(gone.leaveSoundId, false)
                  // DES-20261007-01 事件提示音：他人离场（内置音，同上独立开关）
                  playEventSound('peer-leave')
                }
              }
            }
            lastParticipantIds[channelId] = next
          }
          set((s) => { s.participants[channelId] = list }, false, 'voice/setParticipants')
        },

        handleTrackSubscribed: (track, publication, participant) => {
          if (track.kind === LkTrack.Kind.Audio) {
            const trackName = publication?.trackName
            const identity = participant?.identity || ''
            if (trackName === 'bot-music') {
              // M18: bot 音乐轨道，独立维护，不进入 remoteAudioEls
              const el = track.attach() as HTMLAudioElement
              el.className = 'lk-remote-audio bot-music-audio'
              el.dataset.trackSid = (track as any).sid || ''
              el.dataset.botTrack = 'bot-music'
              el.dataset.botIdentity = identity
              el.autoplay = true
              writeLegacyRemoteAudio(el, { volume: 1, muted: false })
              document.body.appendChild(el)
              botMusicAudioEls.set(identity, el)
              if (isVoiceGraphEnabled()) {
                voiceAudioGraph.attachTrack({ trackSid: (track as any).sid, identity, bus: 'music', element: el, mediaStreamTrack: track.mediaStreamTrack })
              }
            } else if (trackName === 'bot-tts') {
              // M18: bot TTS 轨道，独立维护，默认 100% 音量
              const el = track.attach() as HTMLAudioElement
              el.className = 'lk-remote-audio bot-tts-audio'
              el.dataset.trackSid = (track as any).sid || ''
              el.dataset.botTrack = 'bot-tts'
              el.dataset.botIdentity = identity
              el.autoplay = true
              writeLegacyRemoteAudio(el, { volume: 1, muted: false })
              document.body.appendChild(el)
              botTtsAudioEls.set(identity, el)
              if (isVoiceGraphEnabled()) voiceAudioGraph.setTtsActive(true)
              if (isVoiceGraphEnabled()) {
                voiceAudioGraph.attachTrack({ trackSid: (track as any).sid, identity, bus: 'tts', element: el, mediaStreamTrack: track.mediaStreamTrack })
              }
            } else if (trackName === 'bot-sfx' || identity.startsWith('bot-sfx-')) {
              // TeamSpeak 本地事件音模型：服务端不再广播进出音效，bot-sfx 轨已废弃。
              // 不订阅播放（避免残留轨误播）；这里保持空分支即可，轨道不会被 attach。
              // eslint-disable-next-line no-empty
            } else if (publication.source === LkTrack.Source.ScreenShareAudio) {
              // 远端共享系统音：不建独立音频元素，记录引用并（若已在观看）合并进 video.srcObject，
              // 由 video.volume/muted 统一控制观看端音量。
              activeScreenShareAudioTrack = track
              if (isVoiceGraphEnabled()) {
                voiceAudioGraph.attachTrack({ trackSid: (track as any).sid, identity, bus: 'ss', element: screenshareVideoEl, mediaStreamTrack: track.mediaStreamTrack })
              }
              if (screenshareVideoEl && activeScreenShareTrack) {
                const tracks: MediaStreamTrack[] = []
                if (activeScreenShareTrack.mediaStreamTrack) tracks.push(activeScreenShareTrack.mediaStreamTrack)
                if (track.mediaStreamTrack) tracks.push(track.mediaStreamTrack)
                if (tracks.length > 0) {
                  try {
                    screenshareVideoEl.srcObject = new MediaStream(tracks)
                    screenshareVideoEl.play().catch(() => {})
                    writeLegacyRemoteAudio(screenshareVideoEl, { volume: get().ssVolume / 100, muted: get().ssMuted })
                    if (isVoiceGraphEnabled()) {
                      voiceAudioGraph.setBusGain('ss', get().ssMuted ? 0 : get().ssVolume / 100)
                    }
                  } catch {}
                }
              }
            } else {
              const el = track.attach() as HTMLAudioElement
              el.className = 'lk-remote-audio'
              el.dataset.trackSid = (track as any).sid || ''
              // A3: 记录说话人 identity（= userId），按人音量据此定位元素
              // T28: {uid}:voice-native（原生麦克风虚连接）归一化为真实 uid——
              // A3 按人音量（dataset.identity === uid）与成员显示都能命中；
              // 与屏幕共享 {uid}:share 的剥离规则同型（:share 不进此分支，普通音轨即 {uid}）
              const ownerId = normalizeVirtualIdentity(identity)
              el.dataset.identity = ownerId
              el.autoplay = true
              // A3: 新轨道继承已存按人音量（与全局音量相乘），并应用全局静音
              writeLegacyRemoteAudio(el, { volume: ((get().userVolumes[ownerId] ?? 100) / 100) * (get().spkVolume / 100), muted: get().speakerMuted })
              document.body.appendChild(el)
              remoteAudioEls.push(el)
              if (isVoiceGraphEnabled()) {
                voiceAudioGraph.attachTrack({ trackSid: (track as any).sid, identity: ownerId, bus: 'voice', element: el, mediaStreamTrack: track.mediaStreamTrack })
                voiceAudioGraph.setParticipantVolumePercent(ownerId, get().userVolumes[ownerId] ?? 100)
              }
            }
          }
          if (track.kind === LkTrack.Kind.Video && publication.source === LkTrack.Source.ScreenShare) {
            // T-P3B-09 双轨语义（原 T-P3A-01 单轨过滤）：screen-quality 与 screen-smooth
            // 均可订阅（由统一评估入口决定哪条在订）；空名（Chromium 回退）照常放行；
            // 订阅总开关关闭（隐藏/手动暂停）时退订收敛。attach 后首帧（loadeddata）
            // 触发无缝切轨确认（notifyScreenshareSwitchFirstFrame → 退旧轨）。
            const trackName = publication?.trackName || ''
            const decision = decideTrackSubscription({ trackName, subscribeEnabled: screenshareSubscribeEnabled() })
            if (decision !== 'subscribe') {
              // 非期望轨到达本回调（旧订阅状态/切换被否决），主动退订收敛。
              const remotePub = publication as any
              try {
                if (decision === 'unsubscribe' && typeof remotePub.setSubscribed === 'function') {
                  remotePub.setSubscribed(false)
                  ssLog('handleTrackSubscribed rejected track name=' + trackName + ' (unsubscribed)')
                }
              } catch {}
              return
            }
            activeScreenShareTrack = track
            // T-P3B-09：维护当前订轨名 + 切轨编排推进到等首帧
            ssActiveTrackName = trackName || SINGLE_TRACK_NAME
            if (ssSwitchPhase === 'subscribing-new' && (trackName || SINGLE_TRACK_NAME) === ssSwitchTargetTrack) {
              ssSwitchPhase = 'awaiting-first-frame'
            }
            ssLog('handleTrackSubscribed name=' + trackName + ' policy=subscribe el=' + (screenshareVideoEl ? 'SET' : 'NULL') + ' hasMST=' + (track.mediaStreamTrack ? 'YES' : 'NO'))
            ssLog('handleTrackSubscribed name=' + trackName + ' policy=subscribe el=' + (screenshareVideoEl ? 'SET' : 'NULL') + ' hasMST=' + (track.mediaStreamTrack ? 'YES' : 'NO'))
            if (screenshareVideoEl) {
              // 合并视频+（可能的）共享音频轨进 srcObject，使共享音随 video 播放、可控音量
              const tracks: MediaStreamTrack[] = []
              if (track.mediaStreamTrack) tracks.push(track.mediaStreamTrack)
              if (activeScreenShareAudioTrack?.mediaStreamTrack) tracks.push(activeScreenShareAudioTrack.mediaStreamTrack)
              if (tracks.length > 0) {
                try {
                  screenshareVideoEl.srcObject = new MediaStream(tracks)
                  screenshareVideoEl.play().catch(() => {})
                  writeLegacyRemoteAudio(screenshareVideoEl, { volume: get().ssVolume / 100, muted: get().ssMuted })
                } catch {
                  track.attach(screenshareVideoEl) // 兜底
                }
              } else {
                track.attach(screenshareVideoEl)
              }
              // T-P3B-09：首帧确认（无缝切轨第二段）。loadeddata = 首帧已解码可渲染；
              // 若切轨编排等的就是这条轨，确认后退旧轨。非编排态下 loadeddata 无副作用。
              {
                const el = screenshareVideoEl
                const onFirstFrame = () => { get().notifyScreenshareSwitchFirstFrame() }
                el.addEventListener('loadeddata', onFirstFrame, { once: true })
              }
            } else {
              // 无 video 元素（预览卡未挂载）：编排等不到首帧，由 2s 超时兜底。
              // 直接视作已确认（画面元素缺位时退旧轨无意义且会让编排悬挂）。
              get().notifyScreenshareSwitchFirstFrame()
            }
            set((s) => {
              s.screenshareActive = true
              s.screenshareWatching = true
              // 虚身份归一化（C3）：legacy 以 {uid}:share 发布双轨、T-P42-02 起 NAE 会话以
              // {uid}:voice-native 承载共享轨——观看端显示都需剥离虚身份后缀归一化为真实 uid
              //（normalizeVirtualIdentity 处理 :voice-native；:share 同型手工剥离）。
              // 共享者名字优先用参与者列表的 displayName（服务端下发真实显示名），
              // 自己则用本地 auth 用户的显示名——LiveKit token 的 name claim 是 username（如 "alice"），
              // 直接透传会把"爱丽丝"显示成 "alice"。
              if (participant) {
                const rawIdentity = participant.identity || ''
                const ownerId = normalizeVirtualIdentity(
                  rawIdentity.endsWith(':share') ? rawIdentity.slice(0, -6) : rawIdentity,
                )
                const rawName = participant.name || rawIdentity
                const rawOwnerName = rawName.endsWith(':share') ? rawName.slice(0, -6) : rawName
                let ownerName = ''
                const self = useAuthStore.getState().user
                if (self && ownerId === self.id) {
                  ownerName = self.displayName || self.username || ''
                }
                if (!ownerName) {
                  const channelId = get().voiceChannelId
                  const members = (channelId && get().participants[channelId]) || []
                  const member = members.find((p) => p.userId === ownerId)
                  ownerName = member?.displayName || member?.username || ''
                }
                if (!ownerName) ownerName = rawOwnerName
                s.screenshareOwnerInfo = { userId: ownerId, username: ownerName || '未知用户' }
              } else {
                s.screenshareOwnerInfo = null
              }
            }, false, 'voice/track/screenshare')
          }
        },

        handleTrackUnsubscribed: (track, publication, participant) => {
          if (track.kind === LkTrack.Kind.Audio) {
            const trackName = publication?.trackName
            const identity = participant?.identity || ''
            track.detach()
            // M7-1（task-55）：按 trackSid 卸载图内 source（F9 生命周期）。
            const graphTrackSid = (track as any).sid
            if (isVoiceGraphEnabled() && graphTrackSid) voiceAudioGraph.detachTrack(graphTrackSid)
            if (trackName === 'bot-music') {
              const el = botMusicAudioEls.get(identity)
              if (el) {
                el.remove()
                botMusicAudioEls.delete(identity)
              }
            } else if (trackName === 'bot-tts') {
              const el = botTtsAudioEls.get(identity)
              if (el) {
                el.remove()
                botTtsAudioEls.delete(identity)
              }
              if (isVoiceGraphEnabled()) voiceAudioGraph.setTtsActive(botTtsAudioEls.size > 0)
            } else if (trackName === 'bot-sfx' || identity.startsWith('bot-sfx-')) {
              // bot-sfx 轨已废弃（服务端不再广播）；退订时无需清理（从未 attach）
            } else if (publication.source === LkTrack.Source.ScreenShareAudio) {
              // 共享音频轨退订：清引用（视频轨退订时统一清 srcObject）
              activeScreenShareAudioTrack = null
            } else {
              const sid = (track as any).sid
              remoteAudioEls = remoteAudioEls.filter((el) => {
                if (sid && el.dataset.trackSid === sid) {
                  el.remove()
                  return false
                }
                return true
              })
            }
          }
          if (track.kind === LkTrack.Kind.Video && publication.source === LkTrack.Source.ScreenShare) {
            track.detach()
            // 双轨切换（C2 画质/流畅）或 Chromium 单轨退订时，若发布者仍在共享
            // （房间内还有 ScreenShare 轨），这是模式切换/本地轨清理而非共享结束——
            // 保留观看状态，由目标轨的 TrackSubscribed 重新 attach，避免被退出/黑屏。
            // Chromium 单轨无 trackName，故不能只认 screen-quality/smooth 双轨。
            const stillSharing = (() => {
              try {
                for (const p of get().room?.remoteParticipants?.values() ?? []) {
                  for (const pub of p.getTrackPublications()) {
                    if (pub.source === LkTrack.Source.ScreenShare) return true
                  }
                }
              } catch {}
              return false
            })()
            if (stillSharing) {
              // 双轨模式切换：非当前轨退订时保留画面与观看状态。
              // 不清 srcObject、不动 activeScreenShareTrack——目标模式的轨已（或即将）
              // 通过 TrackSubscribed 覆盖 activeScreenShareTrack 并 attach，此处清空
              // 会让切换瞬间黑屏（本次时序：unsub quality 晚于 smooth 的 TrackSubscribed）。
              // T-P3B-09：退订的正是当前订轨（无缝切换第二段/评估入口收敛）时更新
              // ssActiveTrackName，供下次评估幂等判定。
              const unsubName = publication?.trackName || ''
              if (unsubName && ssActiveTrackName === unsubName) {
                ssActiveTrackName = null
                ssLog('handleTrackUnsubscribed active track retired: ' + unsubName)
              }
              ssLog('handleTrackUnsubscribed stillSharing=true (mode switch, keep watching)')
              return
            }
            activeScreenShareTrack = null
            activeScreenShareAudioTrack = null
            if (screenshareVideoEl) {
              try { screenshareVideoEl.srcObject = null } catch {}
            }
            set((s) => {
              s.screenshareWatching = false
              // screenshareActive 表示"房间内有共享"：远端观看结束后仅在本地未共享时复位
              s.screenshareActive = s.screenshareSharing
              s.screenshareOwnerInfo = null
            }, false, 'voice/track/unsub')
          }
        },

        handleTrackPublished: (publication, participant) => {
          // T-P3B-09（原 C1/T-P3A-01）：ScreenShare 视频轨发布 → 刷新 trackAvailability
          // 后走统一评估入口（按视口宽选轨/无缝切换/降级 quality）；音频轨只登记不驱动。
          if (!publication || publication.source !== LkTrack.Source.ScreenShare) return
          if (publication.kind === LkTrack.Kind.Audio) return
          const name = publication.trackName || ''
          if (name !== SINGLE_TRACK_NAME && name !== MOTION_TRACK_NAME) return
          set((s) => {
            const avail = { ...s.screenshareTrackAvailability }
            if (name === SINGLE_TRACK_NAME) avail.quality = true
            if (name === MOTION_TRACK_NAME) avail.smooth = true
            s.screenshareTrackAvailability = avail
          }, false, 'voice/track/avail-pub')
          ssLog(`track published: ${name} → availability=${JSON.stringify(get().screenshareTrackAvailability)}`)
          get().applyScreenshareTrackPolicy('track-published:' + name)
        },

        handleScreenshareState: (payload: any) => {
          // 服务端共享状态广播。active/元数据描述的是"房间内有共享"，事件主体 userId
          // 可能是任意共享者；本地共享状态 screenshareSharing 只由 start/stopScreenshare 维护。
          // 注意不能与 screenshareActive 解耦：VoiceRoom 的"观看"预览卡依赖 active=true。
          const p = payload || {}
          const active = p.active === true
          const isSelf = !!p.userId && p.userId === useAuthStore.getState().user?.id
          set((s) => {
            if (active) {
              s.screenshareActive = true
              if (!isSelf) {
                s.screenshareOwnerInfo = { userId: p.userId, username: resolveScreenshareOwnerName(p.userId, p.username) }
                s.screenShareQuality = p.resolution || null
                s.screenshareFrameRate = p.frameRate || null
                s.screenShareAudio = !!p.shareAudio
                s.screenShareSuppressVoice = !!p.suppressVoice
              }
              s.screenshareViewerCount = p.viewerCount ?? null
              s.screenshareMaxViewers = p.maxViewers ?? null
            } else if (!s.screenshareSharing) {
              // 本地仍在共享时忽略 inactive 广播（server 侧可能先处理了他人的停止事件）
              s.screenshareActive = false
              s.screenshareWatching = false
              s.screenshareOwnerInfo = null
              s.screenShareQuality = null
              s.screenshareFrameRate = null
              s.screenShareAudio = false
              s.screenShareSuppressVoice = false
              s.screenshareViewerCount = p.viewerCount ?? null
              s.screenshareMaxViewers = p.maxViewers ?? null
            }
          }, false, 'voice/screenshare/state')
        },
      }
    }),
    { name: 'VoiceStore' }
  )
)

// M5 D3（task-51）：network 类断线自动回房控制器（纯逻辑在 @lib/voiceRejoin）。
// 放入位置在 store 初始化之后：create 的初始化函数不直接引用它（仅 action 运行时用），
// 此处创建可避免 TDZ，并让回调通过 getState/setState 驱动 store。
const rejoinController: ReturnType<typeof createVoiceRejoinController> = createVoiceRejoinController({
  getContext: () => ({
    isAuthenticated: !!useAuthStore.getState().user,
    // 切服判定：API base 变化即视为换了服务器（自动重连不得跨服务器继续）。
    serverUrl: getApiBase(),
  }),
  // 必须重走 joinVoice 完整路径（C）：owner 判定/麦克风所有权/NAE 路由与首进房一致。
  join: (channelId) => useVoiceStore.getState().joinVoice(channelId, { rejoin: true }),
  // start 时立刻投影「重连中」，否则要等第一次退避到点后 UI 才变（D3 验收看首断即重连态）。
  onStarted: (state) => {
    useVoiceStore.setState({
      voiceRejoin: state,
      status: 'reconnecting',
      reconnectAttempt: state.attempts,
    })
  },
  onAttemptStart: (state) => {
    useVoiceStore.setState({
      voiceRejoin: state,
      status: 'reconnecting',
      reconnectAttempt: state.attempts,
    })
  },
  onAttemptFailed: (state) => {
    useVoiceStore.setState({
      voiceRejoin: state,
      status: 'reconnecting',
      reconnectAttempt: state.attempts,
    })
  },
  onRestored: () => {
    useVoiceStore.setState({ voiceRejoin: null, reconnectAttempt: 0 })
  },
  onExhausted: () => {
    useVoiceStore.setState({
      voiceRejoin: null,
      status: 'idle',
      isInVoiceRoom: false,
      voiceChannelId: null,
      room: null,
    })
    useUIStore.getState().addToast({
      type: 'error',
      title: '语音重连失败',
      content: '网络仍未恢复，请双击频道重新加入语音',
      duration: 6000,
    })
  },
  onCancelled: (reason) => {
    // task-51 修复 1：auth（登出/清 token）或 switch-server 在重连中取消时，控制器不再
    // 继续重试，但 store 仍停在「假重连中」（status=reconnecting、isInVoiceRoom=true、
    // voiceChannelId 指向已失效房）。此处幂等复位到 idle；手动 leave/cancelJoin 路径会
    // 自行复位，重复调用无副作用。音频元素在进入重连态时已由 Disconnected 分支清空。
    const st = useVoiceStore.getState()
    if (st.status === 'reconnecting' || st.room === null) {
      useVoiceStore.setState({
        voiceRejoin: null,
        status: 'idle',
        isInVoiceRoom: false,
        voiceChannelId: null,
        room: null,
        reconnectAttempt: 0,
      })
      console.info(`[voice] reconnect cancelled reason=${reason}; room context reset`)
    } else {
      useVoiceStore.setState({ voiceRejoin: null })
    }
  },
})

// E2E/自动化排障钩子：CDP 下直接读共享三态（在 store 初始化完成后赋值，避免 TDZ）
if (typeof window !== 'undefined') {
  ;(window as any).__voiceStore = useVoiceStore
}

// T-P41-04：store 加载即把持久化恢复出的三态同步给 main（decideVideoDownlink 裁决用）。
// 用户不点设置 UI 也要生效（否则 main 停留默认 off，env 未设时 shadow/on 永远不订阅）。
// 旧 preload/main 无此桥时静默跳过（videoDownlink 由 joinVoice opts 兜底）。
if (typeof window !== 'undefined') {
  const api = (window as any).electronAPI?.nativeVideo
  if (api?.setSwitchMode) {
    void api.setSwitchMode(useVoiceStore.getState().nativeVideoV2).catch(() => {})
  }
}
