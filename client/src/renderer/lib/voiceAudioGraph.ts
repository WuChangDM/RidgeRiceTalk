/**
 * M7-1（task-55）P2-a 播放图核心：单 AudioContext 五总线混音。
 *
 * 设计基线：`文档/设计/M7-设计增量-20261105.md` v1 §4.1–§4.3/§4.8/§4.10。
 *
 * 拓扑：
 *   远端轨 <audio> ──> MediaStreamAudioSourceNode ──> participantGain(voice) ──> voiceBus ─┐
 *   bot-music ─────────────────────────────────────────────────────────────> musicBus ─┤
 *   bot-tts ───────────────────────────────────────────────────────────────> ttsBus ───┤
 *   共享音 ────────────────────────────────────────────────────────────────> ssBus ─────┤
 *   事件音效 ──────────────────────────────────────────────────────────────> sfxBus ────┤
 *                                                                                        ▼
 *                            masterGain ──> limiter(DynamicsCompressor) ──> analyser ──> destination
 *
 * 灰度 `rrt_voice_graph = off | shadow | on`（默认 off）：
 *   - off   ：完全旧路径（不创建 ctx，本模块所有公开方法 no-op；store 侧也不得调用本模块）。
 *   - shadow：图创建并接源/analyser，但 masterGain 不接 destination（静音），旧元素路径出声。
 *   - on    ：图出声，SDK 元素由调用方置 muted/volume=0（本模块在 attach 时统一设置一次）。
 *
 * 边界（task-55 禁止项）：本模块是唯一新增文件，不引入 npm 依赖、不依赖 main/preload/NAE/Rust；
 * `mode=off` 时 store 不调用本模块任何方法，保证与 2.0.2 行为等价。
 */

// ===== 灰度开关 =====

export type VoiceGraphMode = 'off' | 'shadow' | 'on'
export type VoiceBusName = 'voice' | 'music' | 'tts' | 'ss' | 'sfx'

/** localStorage 键（与 `rrt_settings_voice` 分开，避免 M7-2 v2 迁移时互相覆盖） */
export const VOICE_GRAPH_MODE_KEY = 'rrt_voice_graph'
/** mode=off→on / on→off 的换源 ramp（§4.3/§4.10） */
export const VOICE_GRAPH_RAMP_MS = 50

const VALID_MODES: readonly VoiceGraphMode[] = ['off', 'shadow', 'on'] as const
const BUS_NAMES: readonly VoiceBusName[] = ['voice', 'music', 'tts', 'ss', 'sfx'] as const

function normalizeMode(raw: unknown): VoiceGraphMode | null {
  return raw === 'off' || raw === 'shadow' || raw === 'on' ? raw : null
}

function readModeOverride(): VoiceGraphMode | null {
  try {
    return normalizeMode((globalThis as any).__RRT_VOICE_GRAPH_MODE__)
  } catch {
    return null
  }
}

/** 读取灰度模式：localStorage 优先，其次测试注入的全局覆盖；非法/异常一律 off。 */
export function getVoiceGraphMode(): VoiceGraphMode {
  const override = readModeOverride()
  if (override) return override
  try {
    if (typeof localStorage !== 'undefined') {
      return normalizeMode(localStorage.getItem(VOICE_GRAPH_MODE_KEY)) ?? 'off'
    }
  } catch {
    /* localStorage 不可用（隐私模式/测试）→ off */
  }
  return 'off'
}

/** 是否启用播放图（off 为唯一关闭态；shadow/on 都需要图运行）。 */
export function isVoiceGraphEnabled(): boolean {
  return getVoiceGraphMode() !== 'off'
}

/**
 * 设置灰度模式（诊断/测试/后续 UI）。
 * - 持久化到 localStorage 并更新测试覆盖；
 * - 图已存在时按 `switchVoiceGraphMode` 做 50ms ramp 原子换源。
 */
export function setVoiceGraphMode(mode: VoiceGraphMode): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(VOICE_GRAPH_MODE_KEY, mode)
  } catch {
    /* 纯 UI 降级：写失败不阻塞 */
  }
  ;(globalThis as any).__RRT_VOICE_GRAPH_MODE__ = mode
  voiceAudioGraph.applyMode(mode)
}

// ===== 结构类型（便于测试注入 fake AudioContext，避免 jsdom 缺失） =====

interface AudioParamLike {
  value: number
  setValueAtTime: (value: number, startTime: number) => void
  linearRampToValueAtTime: (value: number, endTime: number) => void
  cancelScheduledValues?: (startTime: number) => void
}

interface AudioNodeLike {
  connect: (target: any) => any
  disconnect: () => void
}

interface GainNodeLike extends AudioNodeLike {
  gain: AudioParamLike
}

interface AnalyserNodeLike extends AudioNodeLike {
  fftSize: number
  smoothingTimeConstant: number
  getFloatTimeDomainData: (arr: Float32Array) => void
}

interface CompressorNodeLike extends AudioNodeLike {
  threshold: AudioParamLike
  knee: AudioParamLike
  ratio: AudioParamLike
  attack: AudioParamLike
  release: AudioParamLike
}

interface SourceNodeLike extends AudioNodeLike {}

interface AudioContextLike {
  currentTime: number
  state: 'suspended' | 'running' | 'closed'
  sampleRate: number
  destination: AudioNodeLike
  createGain: () => GainNodeLike
  createDynamicsCompressor: () => CompressorNodeLike
  createAnalyser: () => AnalyserNodeLike
  createMediaStreamSource: (stream: any) => SourceNodeLike
  /** M7-2：事件音效/远端元素接 sfxBus 时使用（浏览器 AudioContext 自带；fake ctx 可缺省）。 */
  createMediaElementSource?: (el: HTMLMediaElement) => SourceNodeLike
  /** M7-3（task-57）：输出设备切换（Electron/Chromium 实验特性，运行时探测）。 */
  setSinkId?: (deviceId: string) => Promise<void>
  /** 浏览器支持时回读当前 sink。 */
  sinkId?: string
  /** M7-3：系统挂起/锁屏时由 store 调 suspend，恢复时 resume。 */
  suspend?: () => Promise<void>
  resume: () => Promise<void>
  close: () => Promise<void>
}

export type VoiceGraphContextFactory = (opts?: { sinkId?: string }) => AudioContextLike

let ctxFactoryForTests: VoiceGraphContextFactory | null = null

/** 测试注入：替换 AudioContext 工厂（返回 null 恢复真实实现）。 */
export function __setVoiceGraphContextFactoryForTests(fn: VoiceGraphContextFactory | null): void {
  ctxFactoryForTests = fn
}

function createContext(opts?: { sinkId?: string }): AudioContextLike {
  if (ctxFactoryForTests) return ctxFactoryForTests(opts)
  const AnyGlobal = globalThis as any
  const Ctor = AnyGlobal.AudioContext || AnyGlobal.webkitAudioContext
  if (!Ctor) throw new Error('AudioContext unavailable')
  const base = { sampleRate: 48000, latencyHint: 'interactive' as const }
  const ctorOpts = opts?.sinkId ? { ...base, sinkId: opts.sinkId } : base
  return new Ctor(ctorOpts) as AudioContextLike
}

// ===== 图状态与轨道表 =====

export interface VoiceGraphTrackOptions {
  /** RemoteTrack.sid；缺失时回退 `identity:bus:seq` */
  trackSid?: string
  /** 归一化后的 identity（voice-native/{uid}:share 已被 store 归一化） */
  identity: string
  bus: VoiceBusName
  /** 已 attach 的 SDK 元素；on 模式下由本模块统一 muted/volume=0 */
  element?: HTMLAudioElement | HTMLVideoElement | null
  /** 优先用 track.mediaStreamTrack 建 source；缺失时回退 element.srcObject */
  mediaStreamTrack?: MediaStreamTrack | null
}

interface TrackEntry {
  key: string
  trackSid: string
  identity: string
  bus: VoiceBusName
  source: SourceNodeLike
  element: HTMLAudioElement | HTMLVideoElement | null
  /** M7-3：重建 ctx 时用同一 MediaStreamTrack 重挂。 */
  mediaStreamTrack: MediaStreamTrack | null
}

export type VoiceDuckState = 'idle' | 'ducking' | 'releasing'

export interface VoiceGraphState {
  mode: VoiceGraphMode
  running: boolean
  ctxState: 'uninitialized' | 'suspended' | 'running' | 'closed'
  trackCount: number
  nodeCount: number
  participantCount: number
  masterMuted: boolean
  masterGain: number
  /** on 模式 destination 是否已连接（shadow 恒 false） */
  destinationConnected: boolean
  /** M7-3：当前输出设备（null=默认） */
  outputDeviceId: string | null
  /** M7-3：当前 ctx 是否支持 setSinkId */
  sinkSupported: boolean
  /** M7-2：solo / ducking / TTS 冻结状态（诊断与 A15 可见性） */
  soloIdentity: string | null
  duckState: VoiceDuckState
  ttsActive: boolean
  musicPercent: number
  ttsPercent: number
  ssPercent: number
  sfxPercent: number
}

// ===== M7-3（task-57）：输出设备（sink）切换 =====

/** 输出设备切换失败码（M7 设计 §6.1；全部需 toast，禁止静默）。 */
export type VoiceGraphDeviceErrorCode =
  | 'SET_SINK_UNSUPPORTED'
  | 'CONTEXT_REBUILD_FAILED'
  | 'DEVICE_BUSY'
  | 'OUTPUT_DEVICE_NOT_FOUND'

export interface VoiceGraphDeviceResult {
  ok: boolean
  /** deviceId 目标（null=系统默认） */
  deviceId: string | null
  /** 是否走了重建 ctx 路径（诊断/测试断言） */
  usedRebuild: boolean
  /** 失败码（ok=false 时必有） */
  code?: VoiceGraphDeviceErrorCode
  /** 已被更新的切换请求取代（后到覆盖先到） */
  superseded?: boolean
}

/** 输出设备切换超时（M7 设计 §6.1：1.5s）。 */
export const VOICE_GRAPH_DEVICE_TIMEOUT_MS = 1500
/** 重建 ctx 前旧图淡出时长（50ms ramp + 10ms 余量，保证 <200ms 断音）。 */
export const VOICE_GRAPH_REBUILD_FADE_MS = 60

function delayMs(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err: any = new Error('device switch timeout')
      err.name = 'TimeoutError'
      reject(err)
    }, ms)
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

/** sink 抛错 → 设计四码（无错误码时按重建兜底）。 */
export function classifySinkError(err: unknown): VoiceGraphDeviceErrorCode {
  const name = (err as any)?.name as string | undefined
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'DEVICE_BUSY'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'OUTPUT_DEVICE_NOT_FOUND'
  if (name === 'NotSupportedError' || name === 'TypeError' || name === 'TimeoutError') return 'SET_SINK_UNSUPPORTED'
  return 'CONTEXT_REBUILD_FAILED'
}

interface GraphCore {
  ctx: AudioContextLike
  buses: Record<VoiceBusName, GainNodeLike>
  masterGain: GainNodeLike
  limiter: CompressorNodeLike
  analyser: AnalyserNodeLike
  tracks: Map<string, TrackEntry>
  participantGains: Map<string, GainNodeLike>
  destinationConnected: boolean
  seq: number
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(1, v))
}

// ===== M7-2（task-56）：dB 音量模型 / ducking / 电平 =====

/** UI 0–100 → dB：0 视为静音（-Infinity），1..100 → 20*log10(p/100)，上限 0dB。 */
export function percentToDb(percent: number): number {
  if (!Number.isFinite(percent) || percent <= 0) return -Infinity
  const p = Math.min(100, percent)
  return 20 * Math.log10(p / 100)
}

/** dB → 线性增益（clamp 到 0..1；-Infinity → 0）。 */
export function dbToGain(db: number): number {
  if (!Number.isFinite(db)) return 0
  return clamp01(Math.pow(10, db / 20))
}

/** 用户 solo 时其余人的固定衰减（-60dB ≈ 0.001，非硬静音，便于恢复）。 */
export const VOICE_SOLO_OTHERS_DB = -60
/** ducking 深度/时序（M7 设计 §4.5） */
export const VOICE_DUCK_DEPTH_DB = -12
export const VOICE_DUCK_ATTACK_MS = 50
export const VOICE_DUCK_RELEASE_MS = 400
export const VOICE_DUCK_HOLD_MS = 250
/** 说话兜底阈值：analyser RMS 低于该值视为静音（≈ -45dBFS） */
export const VOICE_SPEAKING_RMS_THRESHOLD = 0.0056
/** 事件音效走 sfxBus 时允许的最大元素数（防泄漏） */
const MAX_SFX_ELEMENTS = 4

function rampTo(param: AudioParamLike, value: number, ctx: AudioContextLike, rampMs?: number): void {
  const target = clamp01(value)
  const ms = rampMs ?? VOICE_GRAPH_RAMP_MS
  try {
    if (ms <= 0) {
      param.value = target
      return
    }
    const now = ctx.currentTime
    // 先取消未完成自动化，避免多滑条叠加导致漂移
    param.cancelScheduledValues?.(now)
    param.setValueAtTime(param.value, now)
    param.linearRampToValueAtTime(target, now + ms / 1000)
  } catch {
    try {
      param.value = target
    } catch {
      /* fake/异常 ctx：忽略 */
    }
  }
}

class VoiceAudioGraph {
  private core: GraphCore | null = null
  /** 当前生效模式（由 applyMode/getVoiceGraphMode 同步） */
  private mode: VoiceGraphMode = 'off'
  private lastMasterGain = 1
  private masterMuted = false
  /** 切回旧路径时由 store 注入：恢复元素 muted/volume（M7-1 只做镜像，不改旧语义） */
  private legacyElementRestorer: (() => void) | null = null
  private modeSwitchTimer: ReturnType<typeof setTimeout> | null = null
  // M7-3（task-57）：输出设备（真实 sink）与切换序号（后到覆盖先到）
  private outputDeviceId: string | null = null
  private desiredSinkId: string | null = null
  private outputSwitchSeq = 0
  // M7-2（task-56）：总线音量（百分比真源，duck 时在 music 上乘衰减）、solo、duck 状态机
  private busPercents: Record<VoiceBusName, number> = { voice: 100, music: 100, tts: 100, ss: 100, sfx: 100 }
  private participantPercents = new Map<string, number>()
  private soloIdentity: string | null = null
  private duckState: VoiceDuckState = 'idle'
  private ttsActive = false
  private speakingActive = false
  private duckHoldTimer: ReturnType<typeof setTimeout> | null = null
  private duckReleaseTimer: ReturnType<typeof setTimeout> | null = null
  private participantAnalysers = new Map<string, AnalyserNodeLike>()
  private sfxElements = new Set<HTMLAudioElement>()

  constructor() {
    this.mode = getVoiceGraphMode()
  }

  /** store 注入：把元素属性恢复为旧路径应有的值（toggleSpeaker/setSpkVolume/按人音量）。 */
  setLegacyElementRestorer(fn: (() => void) | null): void {
    this.legacyElementRestorer = fn
  }

  /** 懒创建图。失败返回 false（整条链路留在 off，旧元素出声），不抛。 */
  async ensureGraph(): Promise<boolean> {
    const mode = getVoiceGraphMode()
    this.mode = mode
    if (mode === 'off') {
      this.disposeGraph()
      return false
    }
    if (this.core) {
      try {
        if (this.core.ctx.state === 'suspended') await this.core.ctx.resume()
      } catch {
        /* resume 失败保持原状，下一次 attach/Connected 会重试 */
      }
      return this.core.ctx.state !== 'closed'
    }
    try {
      const sinkId = this.mode === 'on' ? this.desiredSinkId : null
      const ctx = createContext(sinkId ? { sinkId } : undefined)
      this.core = this.buildCore(ctx, mode)
      if (sinkId) this.outputDeviceId = sinkId
      try {
        await ctx.resume()
      } catch {
        /* 自动播放策略：保持 suspended，等下一次交互/ensureGraph */
      }
      console.info(`[voice-graph] created mode=${mode} ctx=${ctx.state}`)
      return true
    } catch (err) {
      // 半初始化防护：创建失败必须整体回滚到 off（lead 明确要求）
      console.warn('[voice-graph] create failed, fallback to legacy elements:', err)
      this.disposeGraph()
      return false
    }
  }

  /** 运行时切换模式：50ms ramp + 原子换源；off 走 dispose。 */
  applyMode(next: VoiceGraphMode): void {
    const prev = this.mode
    if (next === prev) return
    this.mode = next
    if (next === 'off') {
      this.disposeGraph()
      this.restoreLegacyElements()
      return
    }
    if (!this.core) {
      // 尚未建图（如 UI 刚切换）：下一次 ensureGraph/attach 按新模式创建
      return
    }
    this.clearModeSwitchTimer()
    const core = this.core
    if (next === 'on') {
      // 先起后停：接 destination → master 从 0 拉到目标（旧元素仍出声）→ 60ms 后静音元素
      if (!core.destinationConnected) {
        try {
          core.analyser.connect(core.ctx.destination)
          core.destinationConnected = true
        } catch (err) {
          console.warn('[voice-graph] connect destination failed:', err)
        }
        rampTo(core.masterGain.gain, 0, core.ctx, 0)
      }
      rampTo(core.masterGain.gain, this.masterMuted ? 0 : this.lastMasterGain, core.ctx)
      this.modeSwitchTimer = setTimeout(() => {
        this.modeSwitchTimer = null
        for (const entry of core.tracks.values()) this.applyElementPolicy(entry.element, 'on')
      }, VOICE_GRAPH_RAMP_MS + 10)
    } else {
      // on→shadow/off：图 50ms 淡出后断开 destination，旧元素恢复（避免双声/爆音）
      rampTo(core.masterGain.gain, 0, core.ctx)
      this.modeSwitchTimer = setTimeout(() => {
        this.modeSwitchTimer = null
        if (core.destinationConnected) {
          try {
            core.analyser.disconnect()
            core.destinationConnected = false
          } catch {
            /* 已断开 */
          }
        }
        this.restoreLegacyElements()
      }, VOICE_GRAPH_RAMP_MS + 10)
    }
    console.info(`[voice-graph] mode ${prev} -> ${next}`)
  }

  /**
   * 挂载远端轨。off（或图未就绪且创建失败）时静默 no-op。
   * F9：同 key 重入先完整卸载旧 source，禁止直接覆盖。
   */
  attachTrack(opts: VoiceGraphTrackOptions): void {
    if (!isVoiceGraphEnabled()) return
    if (!this.core) {
      // track 可能在 Connected 前到达：同步尝试建图，失败则留在旧路径
      void this.ensureGraph().then((ok) => {
        if (ok) this.attachTrack(opts)
      })
      return
    }
    const core = this.core
    const sid = opts.trackSid || ''
    const key = sid || `${opts.identity}:${opts.bus}:${core.seq++}`
    const existing = core.tracks.get(key)
    if (existing) this.unloadEntry(existing)

    let stream: any = null
    try {
      const mst = opts.mediaStreamTrack
      if (mst) {
        stream = new MediaStream([mst])
      } else {
        const srcObj = (opts.element as any)?.srcObject
        stream = srcObj instanceof MediaStream ? srcObj : null
      }
    } catch {
      stream = null
    }
    if (!stream) {
      // 不得静默丢音：仅记录并跳过该轨（旧元素路径仍可出声；on 模式由 store 决定是否回退）
      console.warn(`[voice-graph] attach skipped (no MediaStream) identity=${opts.identity} bus=${opts.bus} sid=${sid}`)
      return
    }
    let source: SourceNodeLike
    try {
      source = core.ctx.createMediaStreamSource(stream)
    } catch (err) {
      console.warn('[voice-graph] createMediaStreamSource failed:', err)
      return
    }
    if (opts.bus === 'voice') {
      const gain = this.ensureParticipantGain(opts.identity)
      try {
        source.connect(gain)
      } catch (err) {
        console.warn('[voice-graph] connect participant gain failed:', err)
      }
    } else {
      try {
        source.connect(core.buses[opts.bus])
      } catch (err) {
        console.warn('[voice-graph] connect bus failed:', err)
      }
    }
    this.applyElementPolicy(opts.element, this.mode)
    core.tracks.set(key, {
      key,
      trackSid: sid,
      identity: opts.identity,
      bus: opts.bus,
      source,
      element: opts.element ?? null,
      mediaStreamTrack: opts.mediaStreamTrack ?? null,
    })
  }

  /** 按 trackSid 卸载（store 在 TrackUnsubscribed 调用）。 */
  detachTrack(trackSid: string): void {
    if (!this.core || !trackSid) return
    const entry = this.core.tracks.get(trackSid)
    if (entry) {
      this.unloadEntry(entry)
      this.core.tracks.delete(entry.key)
      return
    }
    // 无 sid 回退：按 trackSid 字段匹配（兼容 key 回退值）
    for (const [key, e] of this.core.tracks) {
      if (e.trackSid === trackSid) {
        this.unloadEntry(e)
        this.core.tracks.delete(key)
        return
      }
    }
  }

  /** ParticipantDisconnected：清该 identity 全部轨（F9）。 */
  removeParticipant(identity: string): void {
    if (!this.core || !identity) return
    for (const [key, entry] of [...this.core.tracks]) {
      if (entry.identity === identity) {
        this.unloadEntry(entry)
        this.core.tracks.delete(key)
      }
    }
  }

  /** 只清轨、保留 ctx/图（task-51 自动重连期间使用）。 */
  clearTracks(): void {
    if (!this.core) return
    for (const entry of [...this.core.tracks.values()]) this.unloadEntry(entry)
    this.core.tracks.clear()
  }

  setBusGain(bus: VoiceBusName, gain01: number, rampMs?: number): void {
    if (!this.core) return
    rampTo(this.core.buses[bus].gain, gain01, this.core.ctx, rampMs)
  }

  setParticipantGain(identity: string, gain01: number, rampMs?: number): void {
    if (!this.core || !identity) return
    const gain = this.ensureParticipantGain(identity)
    rampTo(gain.gain, gain01, this.core.ctx, rampMs)
  }

  setMasterGain(gain01: number, rampMs?: number): void {
    this.lastMasterGain = clamp01(gain01)
    if (!this.core) return
    rampTo(this.core.masterGain.gain, this.masterMuted ? 0 : this.lastMasterGain, this.core.ctx, rampMs)
  }

  setMasterMuted(muted: boolean): void {
    this.masterMuted = muted
    if (!this.core) return
    rampTo(this.core.masterGain.gain, muted ? 0 : this.lastMasterGain, this.core.ctx)
  }

  // ----- M7-2（task-56）：百分比音量 / solo / ducking / 电平 / 事件音效 -----

  /** 全局音量（0–100 → dB → gain），master 覆盖所有 bus。 */
  setMasterVolumePercent(percent: number, rampMs?: number): void {
    const p = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0
    // 0–100 → dB（20log10）→ 线性增益；与旧 p/100 数学等价，但共享同一 dB 口径。
    this.setMasterGain(dbToGain(percentToDb(p)), rampMs)
  }

  setBusVolumePercent(bus: VoiceBusName, percent: number, rampMs?: number): void {
    const p = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0
    this.busPercents[bus] = p
    if (!this.core) return
    if (bus === 'music') {
      this.applyMusicGain(rampMs)
      return
    }
    rampTo(this.core.buses[bus].gain, p / 100, this.core.ctx, rampMs)
  }

  /** 按人音量（0–100）；solo 时非 solo 用户固定 -60dB。 */
  setParticipantVolumePercent(identity: string, percent: number, rampMs?: number): void {
    if (!identity) return
    const p = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0
    this.participantPercents.set(identity, p)
    if (!this.core) return
    const gain = this.ensureParticipantGain(identity)
    rampTo(gain.gain, this.effectiveParticipantGain(identity), this.core.ctx, rampMs)
  }

  /** M7-2：solo 目标 identity（null=取消）。 */
  setSolo(identity: string | null): void {
    this.soloIdentity = identity || null
    if (!this.core) return
    // 以已建好的 participantGain 为准（attachTrack 会先建 gain，但未必写入 participantPercents）。
    for (const [id, gain] of this.core.participantGains) {
      rampTo(gain.gain, this.effectiveParticipantGain(id), this.core.ctx)
    }
    console.info(`[voice-graph] solo ${this.soloIdentity ?? 'off'}`)
  }

  getSolo(): string | null {
    return this.soloIdentity
  }

  /** M7-2：说话活动（ActiveSpeakersChanged 主 + analyser 兜底都汇入这里）→ 仅 music bus duck。 */
  setSpeakingActivity(active: boolean): void {
    if (this.speakingActive === active) return
    this.speakingActive = active
    if (!this.core) return
    if (this.ttsActive) {
      // TTS 活跃：music 冻结 0dB（避免叠加服务端 TTS duck），说话状态不改变输出
      this.duckState = 'idle'
      this.clearDuckTimers()
      this.applyMusicGain()
      return
    }
    if (active) {
      this.clearDuckTimers()
      this.duckState = 'ducking'
      this.applyMusicGain(VOICE_DUCK_ATTACK_MS)
      return
    }
    if (this.duckState !== 'ducking') return
    // 停止说话：先保持 250ms（避免句间停顿抖动），再 400ms 释放回基准音量
    this.duckState = 'releasing'
    this.duckHoldTimer = setTimeout(() => {
      this.duckHoldTimer = null
      if (this.ttsActive || !this.core) return
      this.applyMusicGain(VOICE_DUCK_RELEASE_MS)
      this.duckReleaseTimer = setTimeout(() => {
        this.duckReleaseTimer = null
        if (!this.ttsActive) this.duckState = 'idle'
      }, VOICE_DUCK_RELEASE_MS)
    }, VOICE_DUCK_HOLD_MS)
  }

  /** M7-2：TTS 活跃时 music bus 冻结 0dB（A6 硬约束）。 */
  setTtsActive(active: boolean): void {
    this.ttsActive = active
    if (!this.core) return
    this.clearDuckTimers()
    if (active) {
      this.duckState = 'idle'
      this.applyMusicGain(VOICE_DUCK_ATTACK_MS)
      return
    }
    if (this.speakingActive) {
      this.duckState = 'ducking'
      this.applyMusicGain(VOICE_DUCK_ATTACK_MS)
    } else {
      this.duckState = 'idle'
      this.applyMusicGain()
    }
  }

  getDuckState(): VoiceDuckState {
    return this.duckState
  }

  isTtsActive(): boolean {
    return this.ttsActive
  }

  /** 说话兜底电平：0..1 RMS（无轨/图关闭返回 0）。 */
  getParticipantLevelRms(identity: string): number {
    if (!this.core || !identity) return 0
    const analyser = this.participantAnalysers.get(identity)
    if (!analyser) return 0
    try {
      const buf = new Float32Array(analyser.fftSize)
      analyser.getFloatTimeDomainData(buf)
      let sum = 0
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
      return Math.sqrt(sum / buf.length)
    } catch {
      return 0
    }
  }

  /**
   * M7-2：事件音效走 sfxBus（受全局音量/静音覆盖）。
   * 返回 true 表示已由图接管（调用方不得再走 legacy Audio 路径，否则会绕过 master 静音）。
   */
  playTransientSfx(url: string, volumePercent: number): boolean {
    if (this.mode !== 'on') return false
    const core = this.core
    if (!core || typeof Audio === 'undefined') return false
    if (this.sfxElements.size >= MAX_SFX_ELEMENTS) return true
    const createMediaElementSource = core.ctx.createMediaElementSource
    if (typeof createMediaElementSource !== 'function') return true
    try {
      const el = new Audio(url)
      el.volume = clamp01(volumePercent / 100)
      const source = createMediaElementSource.call(core.ctx, el)
      source.connect(core.buses.sfx)
      this.sfxElements.add(el)
      const cleanup = () => {
        try { source.disconnect() } catch { /* ignore */ }
        this.sfxElements.delete(el)
      }
      el.addEventListener('ended', cleanup, { once: true })
      el.addEventListener('error', cleanup, { once: true })
      // jsdom/部分环境 play() 不返回 Promise，不能直接 .catch（否则抛 TypeError）
      const playResult = el.play() as unknown as Promise<void> | undefined
      if (playResult && typeof playResult.catch === 'function') {
        void playResult.catch(() => cleanup())
      }
      return true
    } catch (err) {
      console.warn('[voice-graph] play sfx failed, skip to keep master mute semantics:', err)
      return true
    }
  }

  /** 主输出峰值（0..1，供 A2 证据/诊断；off/suspended 返回 0）。 */
  getMasterPeak(): number {
    if (!this.core || this.core.ctx.state !== 'running') return 0
    try {
      const buf = new Float32Array(this.core.analyser.fftSize)
      this.core.analyser.getFloatTimeDomainData(buf)
      let peak = 0
      for (let i = 0; i < buf.length; i++) {
        const v = Math.abs(buf[i])
        if (v > peak) peak = v
      }
      return peak
    } catch {
      return 0
    }
  }

  /** 当前输出设备（null=默认）。 */
  getOutputDeviceId(): string | null {
    return this.outputDeviceId
  }

  /** 当前 ctx 是否支持 setSinkId（不支持时切换走重建）。 */
  isSinkSupported(): boolean {
    if (this.core) return typeof (this.core.ctx as any).setSinkId === 'function'
    const AnyGlobal = globalThis as any
    const proto = AnyGlobal.AudioContext?.prototype
    return !!(proto && typeof proto.setSinkId === 'function')
  }

  /**
   * M7-3：切换输出设备。
   * - off：只记录意图；
   * - shadow/未建图：只更新 desired/state，**零 ctx 调用**（下次 ensureGraph 用 desired 建图）；
   * - on：优先 ctx.setSinkId（1.5s 超时）→ 不可用/失败且非设备类错误 → 重建 ctx（带 sinkId）并重放增益/静音/solo + 重挂全部轨；
   * - 并发后到覆盖先到（outputSwitchSeq）。
   */
  async setOutputDevice(deviceId: string | null): Promise<VoiceGraphDeviceResult> {
    const seq = ++this.outputSwitchSeq
    this.desiredSinkId = deviceId
    const mode = getVoiceGraphMode()
    if (mode === 'off') {
      this.outputDeviceId = deviceId
      return { ok: true, deviceId, usedRebuild: false }
    }
    const core = this.core
    if (mode === 'shadow' || !core) {
      // shadow 只更新期望值，绝不触碰 ctx（lead 约束 3）
      this.outputDeviceId = deviceId
      return { ok: true, deviceId, usedRebuild: false }
    }
    const canSink = typeof (core.ctx as any).setSinkId === 'function'
    if (canSink) {
      try {
        await withTimeout((core.ctx as any).setSinkId(deviceId), VOICE_GRAPH_DEVICE_TIMEOUT_MS)
        if (seq !== this.outputSwitchSeq) return { ok: true, deviceId, usedRebuild: false, superseded: true }
        this.outputDeviceId = deviceId
        return { ok: true, deviceId, usedRebuild: false }
      } catch (err) {
        if (seq !== this.outputSwitchSeq) return { ok: true, deviceId, usedRebuild: false, superseded: true }
        const code = classifySinkError(err)
        // 设备类错误重试无意义；能力/未知错误走重建兜底
        if (code === 'DEVICE_BUSY' || code === 'OUTPUT_DEVICE_NOT_FOUND') {
          return { ok: false, deviceId, usedRebuild: false, code }
        }
      }
    }
    const ok = await this.rebuildContextWithSink(deviceId, seq)
    if (!ok) return { ok: false, deviceId, usedRebuild: true, code: 'CONTEXT_REBUILD_FAILED' }
    if (seq !== this.outputSwitchSeq) return { ok: true, deviceId, usedRebuild: true, superseded: true }
    this.outputDeviceId = deviceId
    return { ok: true, deviceId, usedRebuild: true }
  }

  /** M7-3：系统挂起（powerMonitor suspend/lock-screen）。失败不抛。 */
  async suspend(): Promise<void> {
    const core = this.core
    if (!core || typeof core.ctx.suspend !== 'function') return
    try {
      await core.ctx.suspend()
    } catch {
      /* 挂起失败不影响主流程；resume 侧兜底 */
    }
  }

  /** M7-3：系统恢复（powerMonitor resume/unlock-screen）。 */
  async resume(): Promise<void> {
    const core = this.core
    if (!core) return
    try {
      if (core.ctx.state === 'suspended') await core.ctx.resume()
    } catch {
      /* ignore */
    }
  }

  /** 创建一路图核心（ensureGraph 与重建共用）。 */
  private buildCore(ctx: AudioContextLike, mode: VoiceGraphMode): GraphCore {
    const buses = {} as Record<VoiceBusName, GainNodeLike>
    for (const name of BUS_NAMES) {
      const bus = ctx.createGain()
      bus.gain.value = this.busPercents[name] / 100
      buses[name] = bus
    }
    const masterGain = ctx.createGain()
    masterGain.gain.value = this.masterMuted ? 0 : this.lastMasterGain
    const limiter = ctx.createDynamicsCompressor()
    // DES §12.7 Q2：只 limiter，不做响度归一化（起始参数，M7-2 验证后微调）
    limiter.threshold.value = -6
    limiter.knee.value = 0
    limiter.ratio.value = 12
    limiter.attack.value = 0.003
    limiter.release.value = 0.25
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 256
    analyser.smoothingTimeConstant = 0.3
    for (const name of BUS_NAMES) buses[name].connect(masterGain)
    masterGain.connect(limiter)
    limiter.connect(analyser)
    if (mode === 'on') {
      try {
        analyser.connect(ctx.destination)
      } catch (err) {
        console.warn('[voice-graph] connect destination failed:', err)
      }
    }
    return {
      ctx,
      buses,
      masterGain,
      limiter,
      analyser,
      tracks: new Map(),
      participantGains: new Map(),
      destinationConnected: mode === 'on',
      seq: 0,
    }
  }

  /**
   * M7-3：重建 ctx 到指定 sink（旧图 50ms 淡出 → close → 新 ctx → 重连图 → 重放目标值 → 重挂轨）。
   * 目标值直接复用 M7-2 的 busPercents/participantPercents/lastMasterGain/masterMuted，不重复造。
   */
  private async rebuildContextWithSink(deviceId: string | null, seq: number): Promise<boolean> {
    const core = this.core
    if (!core) return false
    const saved = [...core.tracks.values()].map((entry) => ({
      trackSid: entry.trackSid,
      identity: entry.identity,
      bus: entry.bus,
      element: entry.element,
      mediaStreamTrack: entry.mediaStreamTrack,
    }))
    try {
      rampTo(core.masterGain.gain, 0, core.ctx)
    } catch {
      /* ignore */
    }
    await delayMs(VOICE_GRAPH_REBUILD_FADE_MS)
    if (seq !== this.outputSwitchSeq) return false
    this.core = null
    try {
      for (const entry of core.tracks.values()) this.unloadEntry(entry)
      core.tracks.clear()
      core.participantGains.clear()
      if (core.destinationConnected) core.analyser.disconnect()
      core.masterGain.disconnect()
    } catch {
      /* ignore */
    }
    this.participantAnalysers.clear()
    try {
      void core.ctx.close().catch(() => {})
    } catch {
      /* ignore */
    }

    let nextCtx: AudioContextLike
    try {
      nextCtx = createContext(deviceId ? { sinkId: deviceId } : undefined)
      this.core = this.buildCore(nextCtx, this.mode)
    } catch (err) {
      console.warn('[voice-graph] rebuild ctx failed, keep legacy elements:', err)
      try {
        void nextCtx!?.close?.().catch?.(() => {})
      } catch {
        /* ignore */
      }
      return false
    }
    const next = this.core
    // 重放 M7-2 目标值（bus 百分比/duck 已在 buildCore 中按 busPercents 设置）
    this.applyMusicGain(0)
    for (const [identity, gain] of next.participantGains) {
      rampTo(gain.gain, this.effectiveParticipantGain(identity), next.ctx, 0)
    }
    // 逐轨重挂（attachTrack 会用新 core 重新建 source 并应用元素策略）
    for (const item of saved) {
      this.attachTrack({
        trackSid: item.trackSid || undefined,
        identity: item.identity,
        bus: item.bus,
        element: item.element,
        mediaStreamTrack: item.mediaStreamTrack,
      })
    }
    try {
      await nextCtx.resume()
    } catch {
      /* autoplay：保持 suspended，后续交互恢复 */
    }
    console.info(
      `[voice-graph] context rebuilt sink=${deviceId ?? 'default'} tracks=${next.tracks.size} state=${nextCtx.state}`,
    )
    return true
  }

  getState(): VoiceGraphState {
    const core = this.core
    return {
      mode: this.mode,
      running: !!core && core.ctx.state !== 'closed',
      ctxState: core ? (core.ctx.state as VoiceGraphState['ctxState']) : 'uninitialized',
      trackCount: core ? core.tracks.size : 0,
      nodeCount: core
        ? BUS_NAMES.length + 3 + core.tracks.size + core.participantGains.size
        : 0,
      participantCount: core ? core.participantGains.size : 0,
      masterMuted: this.masterMuted,
      masterGain: this.lastMasterGain,
      destinationConnected: core ? core.destinationConnected : false,
      outputDeviceId: this.outputDeviceId,
      sinkSupported: this.isSinkSupported(),
      soloIdentity: this.soloIdentity,
      duckState: this.duckState,
      ttsActive: this.ttsActive,
      musicPercent: this.busPercents.music,
      ttsPercent: this.busPercents.tts,
      ssPercent: this.busPercents.ss,
      sfxPercent: this.busPercents.sfx,
    }
  }

  /** 离开/切房：关闭 ctx、清空全部节点与轨道。 */
  disposeGraph(): void {
    this.outputSwitchSeq += 1
    this.outputDeviceId = null
    this.clearModeSwitchTimer()
    this.clearDuckTimers()
    this.sfxElements.forEach((el) => { try { el.pause() } catch { /* ignore */ } })
    this.sfxElements.clear()
    this.participantAnalysers.clear()
    const core = this.core
    this.core = null
    if (!core) return
    try {
      for (const entry of [...core.tracks.values()]) this.unloadEntry(entry)
      core.tracks.clear()
      core.participantGains.clear()
      if (core.destinationConnected) {
        try {
          core.analyser.disconnect()
        } catch {
          /* ignore */
        }
      }
      core.masterGain.disconnect()
    } catch {
      /* ignore */
    }
    try {
      void core.ctx.close().catch(() => {})
    } catch {
      /* ignore */
    }
    console.info('[voice-graph] disposed')
  }

  /** 供 store/tests 重置（不写 localStorage）。 */
  __resetForTests(): void {
    this.clearModeSwitchTimer()
    this.clearDuckTimers()
    this.disposeGraph()
    this.participantAnalysers.clear()
    this.participantPercents.clear()
    this.busPercents = { voice: 100, music: 100, tts: 100, ss: 100, sfx: 100 }
    this.soloIdentity = null
    this.duckState = 'idle'
    this.ttsActive = false
    this.speakingActive = false
    this.legacyElementRestorer = null
    this.lastMasterGain = 1
    this.masterMuted = false
    this.outputDeviceId = null
    this.desiredSinkId = null
    this.outputSwitchSeq = 0
    this.mode = getVoiceGraphMode()
  }

  // ----- 内部 -----

  private ensureParticipantGain(identity: string): GainNodeLike {
    const core = this.core!
    const existing = core.participantGains.get(identity)
    if (existing) return existing
    const gain = core.ctx.createGain()
    gain.gain.value = this.effectiveParticipantGain(identity)
    gain.connect(core.buses.voice)
    core.participantGains.set(identity, gain)
    // M7-2：每人独立 analyser（接在 participantGain 后并联，不参与输出），供说话兜底与诊断电平
    try {
      const analyser = core.ctx.createAnalyser()
      analyser.fftSize = 256
      analyser.smoothingTimeConstant = 0.3
      gain.connect(analyser)
      this.participantAnalysers.set(identity, analyser)
    } catch (err) {
      console.warn('[voice-graph] participant analyser unavailable:', err)
    }
    return gain
  }

  private effectiveParticipantGain(identity: string): number {
    const percent = this.participantPercents.get(identity) ?? 100
    if (this.soloIdentity && this.soloIdentity !== identity) return dbToGain(VOICE_SOLO_OTHERS_DB)
    return percent / 100
  }

  /** music bus 目标 = 用户音量 × duck 系数（TTS 活跃时恒为 1，即冻结在用户音量）。 */
  private applyMusicGain(rampMs?: number): void {
    const core = this.core
    if (!core) return
    const base = this.busPercents.music / 100
    const ducked = this.duckState === 'ducking'
    const factor = this.ttsActive || !ducked ? 1 : dbToGain(VOICE_DUCK_DEPTH_DB)
    rampTo(core.buses.music.gain, base * factor, core.ctx, rampMs)
  }

  private clearDuckTimers(): void {
    if (this.duckHoldTimer) { clearTimeout(this.duckHoldTimer); this.duckHoldTimer = null }
    if (this.duckReleaseTimer) { clearTimeout(this.duckReleaseTimer); this.duckReleaseTimer = null }
  }

  private unloadEntry(entry: TrackEntry): void {
    try {
      entry.source.disconnect()
    } catch {
      /* ignore */
    }
    // 元素归 store 管理；此处只断开图引用（顺序：source.disconnect → 元素由 store remove）
  }

  private applyElementPolicy(el: HTMLAudioElement | HTMLVideoElement | null | undefined, mode: VoiceGraphMode): void {
    if (!el) return
    if (mode === 'on') {
      // on：唯一设置点（lead 要求元素静音只允许一处统一设置）
      try {
        el.muted = true
        el.volume = 0
      } catch {
        /* ignore */
      }
    }
  }

  private restoreLegacyElements(): void {
    try {
      this.legacyElementRestorer?.()
    } catch (err) {
      console.warn('[voice-graph] restore legacy elements failed:', err)
    }
  }

  private clearModeSwitchTimer(): void {
    if (this.modeSwitchTimer) {
      clearTimeout(this.modeSwitchTimer)
      this.modeSwitchTimer = null
    }
  }
}

export const voiceAudioGraph = new VoiceAudioGraph()

/** 诊断/E2E 钩子：CDP 读取 voice-graph 状态（仅 renderer，无 Node 能力）。 */
if (typeof window !== 'undefined') {
  ;(window as any).__voiceAudioGraph = voiceAudioGraph
}

/** 测试重置：恢复真实 AudioContext 工厂并清理图/覆盖。 */
export function __resetVoiceAudioGraphForTests(): void {
  ctxFactoryForTests = null
  try {
    delete (globalThis as any).__RRT_VOICE_GRAPH_MODE__
  } catch {
    ;(globalThis as any).__RRT_VOICE_GRAPH_MODE__ = undefined
  }
  voiceAudioGraph.__resetForTests()
}
