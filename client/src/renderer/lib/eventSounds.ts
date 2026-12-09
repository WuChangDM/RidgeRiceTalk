/**
 * 客户端事件提示音（DES-20261007-01 · 任务 2）
 *
 * 职责：为客户端本地事件（进/离语音频道、他人进出场、被 @ 提及、屏幕共享开始）
 * 播放内置提示音（src/renderer/assets/sounds/event-*.wav，随渲染层打包，无网络依赖）。
 *
 * 与既有音效的关系（并存，互不替换）：
 *   - 语音频道的「我的入场/出场音」是服务端音效库绑定（getSoundSettings/fetchSoundFile，
 *     见 voiceStore 的 ownJoinSoundUrl/ownLeaveSoundUrl），跨设备生效；
 *   - 本模块是客户端内置的基础事件音，本地播放、离线可用；两类音可同时触发，
 *     用户可在 设置 → 语音提示音 → 事件提示音 里按事件关掉本模块的开关。
 *
 * 设置持久化：localStorage，key 前缀 rrt.eventSounds.（每个事件独立开关 + 两级音量）。
 * 音量分级：进场类（join/leave）与事件类（peer-join/peer-leave/mention/screenshare）
 * 各一条 0-100 滑条，默认进场 60%、事件 80%。
 */

// vite ?url 导入：构建期把 wav 复制进产物并返回 URL（类型声明见 vite-env.d.ts）
import joinUrl from '../assets/sounds/event-join.wav?url'
import leaveUrl from '../assets/sounds/event-leave.wav?url'
import peerJoinUrl from '../assets/sounds/event-peer-join.wav?url'
import peerLeaveUrl from '../assets/sounds/event-peer-leave.wav?url'
import mentionUrl from '../assets/sounds/event-mention.wav?url'
import screenshareUrl from '../assets/sounds/event-screenshare.wav?url'
// M7-2（task-56）：事件音效并入播放图 sfxBus（受全局音量/静音覆盖）
import { getVoiceGraphMode, voiceAudioGraph } from './voiceAudioGraph'

/** 事件提示音事件键（voiceStore / App.tsx 触发点按此调用 playEventSound） */
export type EventSoundKey = 'join' | 'leave' | 'peer-join' | 'peer-leave' | 'mention' | 'screenshare'

/** 音量分级：进场类（自己进/离频道）走 join 档，其余事件走 event 档 */
type VolumeBucket = 'join' | 'event'

const SOUND_URLS: Record<EventSoundKey, string> = {
  join: joinUrl,
  leave: leaveUrl,
  'peer-join': peerJoinUrl,
  'peer-leave': peerLeaveUrl,
  mention: mentionUrl,
  screenshare: screenshareUrl,
}

// 设置文案（SettingsModal 事件提示音列表按此顺序渲染）
export const EVENT_SOUND_LABELS: Record<EventSoundKey, string> = {
  join: '进语音频道',
  leave: '离开语音频道',
  'peer-join': '他人进场',
  'peer-leave': '他人离场',
  mention: '被提及',
  screenshare: '屏幕共享开始',
}

// 每个事件归属的音量档
const VOLUME_BUCKET: Record<EventSoundKey, VolumeBucket> = {
  join: 'join',
  leave: 'join',
  'peer-join': 'event',
  'peer-leave': 'event',
  mention: 'event',
  screenshare: 'event',
}

const LS_PREFIX = 'rrt.eventSounds.'

// 默认音量：进场 60%、事件 80%（0-100）
const DEFAULT_VOLUMES: Record<VolumeBucket, number> = { join: 60, event: 80 }

// Audio 复用池：每个事件常驻一个 Audio 元素（首次播放后才真正加载，之后复用零延迟）。
// 快速连发（如多人同时进出）时重置 currentTime 从头播，不叠加多个元素。
const audioPool: Partial<Record<EventSoundKey, HTMLAudioElement>> = {}

// mention 去重窗口：同一提及可能同时到达两条通道（channel_message 的 isMention 判定 +
// 服务端 mention_notification 广播），1.5s 内只播一次，避免双响。
const MENTION_DEDUPE_MS = 1500
let lastMentionAt = 0

function readBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(LS_PREFIX + key)
    if (raw === null) return fallback
    return raw === '1'
  } catch {
    return fallback
  }
}

function writeBool(key: string, value: boolean): void {
  try { localStorage.setItem(LS_PREFIX + key, value ? '1' : '0') } catch { /* 隐私模式等场景静默 */ }
}

function readVolume(bucket: VolumeBucket): number {
  try {
    const raw = localStorage.getItem(LS_PREFIX + 'volume.' + bucket)
    const n = raw === null ? NaN : Number(raw)
    if (Number.isFinite(n)) return Math.max(0, Math.min(100, n))
  } catch { /* 读失败用默认 */ }
  return DEFAULT_VOLUMES[bucket]
}

function writeVolume(bucket: VolumeBucket, value: number): void {
  const clamped = Math.max(0, Math.min(100, Math.round(value)))
  try { localStorage.setItem(LS_PREFIX + 'volume.' + bucket, String(clamped)) } catch { /* 静默 */ }
}

// ===== 对外设置 API（SettingsModal 事件提示音卡片使用）=====

/** 某事件是否开启（默认全开） */
export function isEventSoundEnabled(key: EventSoundKey): boolean {
  return readBool('enabled.' + key, true)
}

/** 开/关某事件（持久化） */
export function setEventSoundEnabled(key: EventSoundKey, enabled: boolean): void {
  writeBool('enabled.' + key, enabled)
}

/** 某音量档当前值（0-100） */
export function getEventSoundVolume(bucket: VolumeBucket): number {
  return readVolume(bucket)
}

/** 设置某音量档（0-100，越界收敛；持久化） */
export function setEventSoundVolume(bucket: VolumeBucket, value: number): void {
  writeVolume(bucket, value)
}

/**
 * 播放事件提示音。
 * 播放前检查该事件开关；音量按归属档（进场/事件）应用；Audio 复用池避免重复加载延迟。
 * 所有失败静默（提示音不属于关键路径，不能打断业务）。
 */
export function playEventSound(event: EventSoundKey): void {
  playEventSoundInternal(event, false)
}

/**
 * 试听事件提示音（设置页用）：绕过事件开关（关着也能试听），音量仍按归属档应用。
 * 返回复用池中的 Audio 元素供调用方挂 ended 回调复位播放态；失败返回 null。
 */
export function previewEventSound(event: EventSoundKey): HTMLAudioElement | null {
  return playEventSoundInternal(event, true)
}

function playEventSoundInternal(event: EventSoundKey, ignoreEnabled: boolean): HTMLAudioElement | null {
  try {
    if (!ignoreEnabled && !isEventSoundEnabled(event)) return null
    // mention 双通道去重（见 MENTION_DEDUPE_MS 注释）；试听路径不受去重限制
    if (event === 'mention' && !ignoreEnabled) {
      const now = Date.now()
      if (now - lastMentionAt < MENTION_DEDUPE_MS) return null
      lastMentionAt = now
    }
    // M7-2（task-56）：graph=on 时事件音走 sfxBus（master 静音/音量对事件音同样生效）；
    // playTransientSfx 返回 true 即已接管（含无 createMediaElementSource 时静默跳过，避免绕过 master）。
    if (getVoiceGraphMode() === 'on') {
      const graphVolume = readVolume(VOLUME_BUCKET[event])
      if (voiceAudioGraph.playTransientSfx(SOUND_URLS[event], graphVolume)) return null
    }
    let audio = audioPool[event]
    if (!audio) {
      audio = new Audio(SOUND_URLS[event])
      audio.preload = 'auto'
      audioPool[event] = audio
    }
    audio.volume = Math.max(0, Math.min(1, readVolume(VOLUME_BUCKET[event]) / 100))
    // 复用元素：若上一条未播完，从头重播（不叠加多个元素、不阻塞业务逻辑）
    try { audio.currentTime = 0 } catch { /* 部分实现未就绪时忽略 */ }
    audio.play().catch(() => { /* 自动播放策略等场景静默 */ })
    return audio
  } catch {
    return null // 提示音永不抛错
  }
}
