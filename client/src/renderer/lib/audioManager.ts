/**
 * 小游戏音效内核（task-78，DES-20261030 §6 落地）。
 *
 * 设计要点：
 * - 资产：`src/renderer/assets/sounds/games/**` 的 39 个 WAV + `manifest.json`（事件 key / 分组 / 基准音量）。
 *   全部通过 `import.meta.glob(..., { query: '?url', eager: true })` 收集，**禁止**运行时拼接 URL，
 *   否则 build 后资源不会进 dist/asar（dev 正常、出包无声，最难排查的一类问题）。
 * - 播放：WebAudio（AudioContext + GainNode 树 master → group → 单次播放），首次播放成功后
 *   `fetch → decodeAudioData` 预解码并缓存 AudioBuffer，之后 `source.start(0)` 毫米级发声（预算 <50ms）。
 * - 降噪：同一 key 200ms 内去重；同时发声 ≤6；超出时按分组优先级丢弃低优先级事件而不是排队。
 * - 容错：无 AudioContext（happy-dom / 老旧环境）、解码失败、play 抛错一律静默，绝不向 UI 抛错；
 *   解码失败时降级用 HTMLAudioElement 播一次（不缓存失败态以外的东西）。
 * - 设置：`rrt.gameAudio.settings` 存 master/muted/分组音量；`rrt.gameAudio.events` 存逐事件开关。
 *   默认静音状态、分辨率等都从 localStorage 读，缺省值见 {@link DEFAULT_SETTINGS}。
 * - prefers-reduced-motion：开启减少动效时，非关键分组（ui/table）音量压到 75%，voice/result 不动，
 *   既不静音（反馈仍需听见）也不冒犯用户。
 */
import manifest from '../assets/sounds/games/manifest.json'

export type GameAudioGroup = 'ui' | 'table' | 'voice' | 'result'

export interface GameAudioEvent {
  key: string
  file: string
  group: GameAudioGroup
  volume: number
  defaultOn: boolean
  bytes?: number
  durationMs?: number
}

interface ManifestShape {
  version: number
  master?: number
  groups: Record<GameAudioGroup, number>
  priority: Record<GameAudioGroup, number>
  games: Record<string, Record<string, Omit<GameAudioEvent, 'key'> & { key: string }>>
}

const MANIFEST = manifest as unknown as ManifestShape

/** 事件 key → 打包后 URL（Vite 静态分析，eager 保证进包）。 */
// 本项目 vite-env.d.ts 未引入 vite/client 类型，故此处对 import.meta.glob 做一次性豁免；
// 运行时由 Vite 编译期替换，构建产物里是确定的 URL 映射表。
// @ts-expect-error import.meta.glob 由 Vite 注入
// `?no-inline` 是必须的：默认 assetsInlineLimit=4096，短音效（如 ui/click.wav 1.1KB）
// 会被内联成 data URI，`dist/*.wav` 数量与字节数就不等于源资产，打包验收会对不上。
const SOUND_URLS = import.meta.glob('../assets/sounds/games/**/*.wav', {
  query: '?url&no-inline',
  import: 'default',
  eager: true,
}) as Record<string, string>

export const AUDIO_SETTINGS_STORAGE_KEY = 'rrt.gameAudio.settings'
export const AUDIO_EVENTS_STORAGE_KEY = 'rrt.gameAudio.events'

const DEDUPE_WINDOW_MS = 200
const MAX_VOICES = 6
const REDUCED_MOTION_SCALE = 0.75

export interface GameAudioSettings {
  master: number
  muted: boolean
  groups: Record<GameAudioGroup, number>
}

export const DEFAULT_SETTINGS: GameAudioSettings = {
  master: 70,
  muted: false,
  groups: { ...MANIFEST.groups },
}

const GROUPS: GameAudioGroup[] = ['ui', 'table', 'voice', 'result']

// ---------------------------------------------------------------------------
// 事件表
// ---------------------------------------------------------------------------

let eventIndex: Map<string, GameAudioEvent> | null = null

function buildEventIndex(): Map<string, GameAudioEvent> {
  const index = new Map<string, GameAudioEvent>()
  for (const game of Object.values(MANIFEST.games)) {
    for (const event of Object.values(game)) {
      if (event && typeof event.key === 'string') index.set(event.key, event as GameAudioEvent)
    }
  }
  return index
}

/** 全部事件（按 manifest 顺序，供设置面板渲染）。 */
export function listGameAudioEvents(): GameAudioEvent[] {
  if (!eventIndex) eventIndex = buildEventIndex()
  return Array.from(eventIndex.values())
}

/** 单事件元数据；未知 key 返回 undefined（调用方应静默）。 */
export function getGameAudioEvent(key: string): GameAudioEvent | undefined {
  if (!eventIndex) eventIndex = buildEventIndex()
  return eventIndex.get(key)
}

/** 事件对应的打包后 URL；缺失时 dev 警告一次并返回 undefined（不抛错）。 */
export function soundUrlForEvent(key: string): string | undefined {
  const event = getGameAudioEvent(key)
  if (!event) return undefined
  const url = SOUND_URLS[`../assets/sounds/games/${event.file}`]
  if (!url && !warnedMissing.has(key)) {
    warnedMissing.add(key)
    console.warn(`[gameAudio] 音效文件缺失：${event.file}（key=${key}）`)
  }
  return url
}

const warnedMissing = new Set<string>()

// ---------------------------------------------------------------------------
// 设置持久化
// ---------------------------------------------------------------------------

function readJson<T>(key: string): T | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const raw = localStorage.getItem(key)
    if (!raw) return null
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // 隐私模式 / 配额满：仅丢失持久化，不影响本次播放
  }
}

function normalizeSettings(raw: Partial<GameAudioSettings> | null): GameAudioSettings {
  const source = raw ?? {}
  const groups: Record<GameAudioGroup, number> = { ...DEFAULT_SETTINGS.groups }
  if (source.groups) {
    for (const group of GROUPS) {
      const value = source.groups[group]
      if (typeof value === 'number' && Number.isFinite(value)) groups[group] = clamp(value, 0, 100)
    }
  }
  return {
    master: typeof source.master === 'number' && Number.isFinite(source.master) ? clamp(source.master, 0, 100) : DEFAULT_SETTINGS.master,
    muted: source.muted === true,
    groups,
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

let settings: GameAudioSettings = normalizeSettings(readJson<Partial<GameAudioSettings>>(AUDIO_SETTINGS_STORAGE_KEY))
let eventOverrides: Record<string, boolean> = readJson<Record<string, boolean>>(AUDIO_EVENTS_STORAGE_KEY) ?? {}

type SettingsListener = (next: GameAudioSettings) => void
const settingsListeners = new Set<SettingsListener>()

export function getGameAudioSettings(): GameAudioSettings {
  return { master: settings.master, muted: settings.muted, groups: { ...settings.groups } }
}

export function subscribeGameAudioSettings(listener: SettingsListener): () => void {
  settingsListeners.add(listener)
  return () => settingsListeners.delete(listener)
}

function commitSettings(next: GameAudioSettings): void {
  settings = next
  writeJson(AUDIO_SETTINGS_STORAGE_KEY, settings)
  applyGainSettings()
  for (const listener of settingsListeners) {
    try {
      listener(getGameAudioSettings())
    } catch {
      // 订阅方异常不影响内核
    }
  }
}

export function setGameAudioMasterVolume(volume: number): void {
  commitSettings({ ...settings, master: clamp(volume, 0, 100) })
}

export function setGameAudioMuted(muted: boolean): void {
  commitSettings({ ...settings, muted: muted === true })
}

export function setGameAudioGroupVolume(group: GameAudioGroup, volume: number): void {
  if (!GROUPS.includes(group)) return
  commitSettings({ ...settings, groups: { ...settings.groups, [group]: clamp(volume, 0, 100) } })
}

/** 逐事件开关；默认值来自 manifest.defaultOn。 */
export function isGameAudioEventEnabled(key: string): boolean {
  if (key in eventOverrides) return eventOverrides[key] === true
  return getGameAudioEvent(key)?.defaultOn !== false
}

export function setGameAudioEventEnabled(key: string, enabled: boolean): void {
  eventOverrides = { ...eventOverrides, [key]: enabled }
  writeJson(AUDIO_EVENTS_STORAGE_KEY, eventOverrides)
}

// ---------------------------------------------------------------------------
// WebAudio 图
// ---------------------------------------------------------------------------

let ctx: AudioContext | null = null
let masterGain: GainNode | null = null
const groupGains = new Map<GameAudioGroup, GainNode>()
const bufferCache = new Map<string, AudioBuffer>()
const decodeInFlight = new Map<string, Promise<AudioBuffer | null>>()
const lastPlayedAt = new Map<string, number>()
let warnedNoContext = false
let warnedDecode = false
let warnedOnce = new Set<string>()

interface ActiveVoice {
  key: string
  priority: number
  stop: () => void
}
const activeVoices: ActiveVoice[] = []

function getAudioContextCtor(): (new (options?: AudioContextOptions) => AudioContext) | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as {
    AudioContext?: new (options?: AudioContextOptions) => AudioContext
    webkitAudioContext?: new (options?: AudioContextOptions) => AudioContext
  }
  return w.AudioContext ?? w.webkitAudioContext ?? null
}

function ensureContext(): AudioContext | null {
  if (ctx) return ctx
  const Ctor = getAudioContextCtor()
  if (!Ctor) {
    if (!warnedNoContext) {
      warnedNoContext = true
      console.warn('[gameAudio] 当前环境不支持 WebAudio，音效已降级为静音')
    }
    return null
  }
  try {
    ctx = new Ctor()
    masterGain = ctx.createGain()
    masterGain.connect(ctx.destination)
    for (const group of GROUPS) {
      const node = ctx.createGain()
      node.connect(masterGain)
      groupGains.set(group, node)
    }
    applyGainSettings()
    return ctx
  } catch {
    ctx = null
    return null
  }
}

function applyGainSettings(): void {
  if (!ctx) return
  const master = settings.muted ? 0 : settings.master / 100
  if (masterGain) masterGain.gain.value = master
  for (const group of GROUPS) {
    const node = groupGains.get(group)
    if (node) node.gain.value = settings.groups[group] / 100
  }
}

/** 用户手势后解挂 AudioContext（浏览器/Electron 自动播放策略）。 */
export async function resumeGameAudio(): Promise<void> {
  const context = ensureContext()
  if (!context) return
  if (context.state === 'suspended') {
    try {
      await context.resume()
    } catch {
      // 手势不足等情况：静默，后续 play 会再试
    }
  }
}

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
  } catch {
    return false
  }
}

function effectiveVolume(event: GameAudioEvent, volumeScale: number): number {
  let scale = volumeScale
  if ((event.group === 'ui' || event.group === 'table') && prefersReducedMotion()) {
    scale *= REDUCED_MOTION_SCALE
  }
  const value = (settings.master / 100) * (settings.groups[event.group] / 100) * (event.volume / 100) * scale
  return clamp(value, 0, 1)
}

// ---------------------------------------------------------------------------
// 预加载 / 播放
// ---------------------------------------------------------------------------

async function fetchArrayBuffer(url: string): Promise<ArrayBuffer | null> {
  try {
    const response = await fetch(url)
    if (!response.ok) return null
    return await response.arrayBuffer()
  } catch {
    return null
  }
}

/** 预解码单个事件；失败返回 null（调用方静默降级）。 */
export async function preloadGameAudioEvent(key: string): Promise<AudioBuffer | null> {
  const cached = bufferCache.get(key)
  if (cached) return cached
  const pending = decodeInFlight.get(key)
  if (pending) return pending
  const context = ensureContext()
  const url = soundUrlForEvent(key)
  if (!context || !url) return null
  const task = (async () => {
    const data = await fetchArrayBuffer(url)
    if (!data) return null
    try {
      const buffer = await context.decodeAudioData(data)
      bufferCache.set(key, buffer)
      return buffer
    } catch {
      if (!warnedDecode) {
        warnedDecode = true
        console.warn('[gameAudio] 音效解码失败，已降级（不阻塞游戏）')
      }
      return null
    } finally {
      decodeInFlight.delete(key)
    }
  })()
  decodeInFlight.set(key, task)
  return task
}

/** 预加载全部小游戏音效（进入小游戏视图时调用一次即可，重复调用幂等）。 */
export async function preloadAllGameAudio(): Promise<void> {
  await Promise.allSettled(listGameAudioEvents().map((event) => preloadGameAudioEvent(event.key)))
}

/** 预加载某款游戏（manifest 的游戏分组名，如 `riichi`）。 */
export async function preloadGameAudio(game: string): Promise<void> {
  const events = MANIFEST.games[game]
  if (!events) return
  await Promise.allSettled(Object.values(events).map((event) => preloadGameAudioEvent(event.key)))
}

function stopVoice(voice: ActiveVoice): void {
  try {
    voice.stop()
  } catch {
    // 已自然结束
  }
  const index = activeVoices.indexOf(voice)
  if (index >= 0) activeVoices.splice(index, 1)
}

function canTakeVoice(priority: number): boolean {
  if (activeVoices.length < MAX_VOICES) return true
  // 满载：只在存在更低优先级时抢占（丢弃最弱的那条，避免排队造成延迟音）
  let weakest: ActiveVoice | null = null
  for (const voice of activeVoices) {
    if (!weakest || voice.priority < weakest.priority) weakest = voice
  }
  if (weakest && priority > weakest.priority) {
    stopVoice(weakest)
    return true
  }
  return false
}

function playWithElement(key: string, volume: number): void {
  try {
    if (typeof Audio === 'undefined') return
    const url = soundUrlForEvent(key)
    if (!url) return
    const element = new Audio(url)
    element.volume = volume
    const result = element.play()
    if (result && typeof result.catch === 'function') result.catch(() => undefined)
  } catch {
    // 静默
  }
}

export interface PlayGameAudioOptions {
  /** 单次音量缩放（0–1），用于「倒计时每秒 -6dB」这类衰减。 */
  volumeScale?: number
  /** 播放速率（0.5–2），默认 1。 */
  rate?: number
}

/**
 * 播放单个事件。任何失败都静默（返回 false），不向调用方抛错。
 */
export async function playGameAudio(key: string, options: PlayGameAudioOptions = {}): Promise<boolean> {
  const event = getGameAudioEvent(key)
  if (!event) {
    if (!warnedOnce.has(key)) {
      warnedOnce.add(key)
      console.warn(`[gameAudio] 未知音效事件：${key}`)
    }
    return false
  }
  if (!isGameAudioEventEnabled(key)) return false
  const volume = effectiveVolume(event, options.volumeScale ?? 1)
  if (volume <= 0 || settings.muted) return false

  const now = Date.now()
  const last = lastPlayedAt.get(key) ?? 0
  if (now - last < DEDUPE_WINDOW_MS) return false
  lastPlayedAt.set(key, now)

  const priority = MANIFEST.priority[event.group] ?? 0
  if (!canTakeVoice(priority)) return false

  const context = ensureContext()
  if (!context) {
    playWithElement(key, volume)
    return false
  }
  if (context.state === 'suspended') {
    try {
      await context.resume()
    } catch {
      // 手势不足时先按元素降级，避免完全无声
      playWithElement(key, volume)
      return false
    }
  }

  const buffer = await preloadGameAudioEvent(key)
  if (!buffer) {
    playWithElement(key, volume)
    return false
  }

  try {
    const source = context.createBufferSource()
    source.buffer = buffer
    source.playbackRate.value = clamp(options.rate ?? 1, 0.5, 2)
    const gain = context.createGain()
    gain.gain.value = volume
    const groupNode = groupGains.get(event.group) ?? masterGain
    if (!groupNode) return false
    source.connect(gain)
    gain.connect(groupNode)
    const voice: ActiveVoice = {
      key,
      priority,
      stop: () => {
        try {
          source.stop()
        } catch {
          // 已结束
        }
      },
    }
    source.onended = () => stopVoice(voice)
    activeVoices.push(voice)
    source.start(0)
    return true
  } catch {
    return false
  }
}

/** 当前同时发声数（测试与诊断用）。 */
export function getActiveGameAudioVoices(): number {
  return activeVoices.length
}

/** 已解码缓存数（测试与诊断用）。 */
export function getGameAudioBufferCount(): number {
  return bufferCache.size
}

/** 仅测试使用：重置模块内状态（不影响 localStorage）。 */
export function resetGameAudioForTest(): void {
  for (const voice of [...activeVoices]) stopVoice(voice)
  activeVoices.length = 0
  bufferCache.clear()
  decodeInFlight.clear()
  lastPlayedAt.clear()
  eventIndex = null
  warnedOnce = new Set()
  warnedMissing.clear()
  warnedNoContext = false
  warnedDecode = false
  ctx = null
  masterGain = null
  groupGains.clear()
  settings = normalizeSettings(null)
  eventOverrides = {}
  settingsListeners.clear()
}
