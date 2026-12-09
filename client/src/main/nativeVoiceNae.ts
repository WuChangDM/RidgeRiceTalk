/**
 * M5-1b：NAE（native-screenshare/src/nae）在 main 进程的薄封装。
 *
 * 设计要点：
 * - 不引入新状态机：编排器（nativeVoice.ts）仍是唯一状态机，这里只做 napi 调用与字段归一化。
 * - 所有函数对旧 .node（未导出 nae*）保持安全：可用性探测返回 false，调用方据此回退。
 * - 用于「NAE 拥有麦克风发布」的过渡模型（renderer 保留房间连接但禁止发布麦克风轨）。
 */

/**
 * napi：nae_start_capture 的入参。
 *
 * 2.2.0 W3：napi-rs 2.16 的 `#[napi(object)]` 字段名按 camelCase 生成，
 * Rust 侧用 `#[napi(js_name)]` 把 `device_id`/`render_device_id` 显式对齐到
 * `deviceName`/`renderDeviceName`。**本接口的字段名必须与 Rust JS 属性逐字一致**，
 * 写成 snake_case 会被静默忽略（历史 bug：设备/码率/队列/增益全部失效）。
 */
export interface NaeStartOptionsLike {
  url: string
  token: string
  identity: string
  /** cpal 设备名（WASAPI friendly name），不是浏览器 deviceId */
  deviceName?: string
  maxBitrate?: number
  dtx?: boolean
  queueSizeMs?: number
  gainDb?: number
  renderDeviceName?: string
  downlink?: boolean
  /** render|process-loopback|device-loopback|off */
  aecRef?: string
  /**
   * P4-1 T-P41-03：是否订阅远端视频（napi `video_downlink`；camelCase 直通）。
   * 默认 false=立即退订（2.2.x 行为不变）。nativeVideoV2 shadow/on 态才传 true。
   */
  videoDownlink?: boolean
  /**
   * T-P42-05（DES-20261124-01）：E2EE 密钥（64 字符 hex）。非空 = 本会话
   * RoomOptions.encryption=Gcm 全轨加密；不传/空 = 明文会话（2.2.x 行为不变）。
   *
   * 注意：本接口是 startNae 的**入参**形状（调用方传 e2eeKey）；napi-rs 对
   * rust 字段 `e2ee_key` 生成的 JS 属性名实为 `e2EeKey`（数字边界断词，
   * 台架三组对照实验实证：传 e2eeKey/e2ee_key 均被 napi 静默忽略 → 明文会话），
   * startNae 内部负责改名透传。
   */
  e2eeKey?: string
}

/** napi：nae_stats 的返回（camelCase 归一化前的原始形状）。 */
export interface NaeStatsRaw {
  running?: boolean
  connected?: boolean
  frames_captured?: number
  frames_published?: number
  frames_dropped?: number
  frames_silence?: number
  stream_warnings?: number
  last_stream_warning?: string | null
  underruns?: number
  capture_errors?: number
  publish_errors?: number
  last_error?: string | null
  sample_rate?: number
  frame_ms?: number
  channels?: number
  /** 2.2.0 P1 下行：输出流是否在跑 / 已渲染帧数（旧产物无此字段） */
  render_running?: boolean
  render_frames?: number
  /** T-P41-05 验收③：音频共存回归判读字段（rust nae_stats NaeStatsSnapshot，nae/mod.rs:270+） */
  render_underruns?: number
  downlink_tracks?: number
  downlink_frames?: number
  downlink_dropped?: number
  mixer_frames?: number
  mixer_underruns?: number
  /** T-P42-05：E2EE 状态面（rust NaeStats.e2ee；napi-rs 数字边界断词 → JS 键 `e2Ee`） */
  e2Ee?: {
    enabled?: boolean
    localState?: string | null
    local_state?: string | null
    transitions?: string[]
    lastStateAtMs?: number
    last_state_at_ms?: number
  } | null
}

/** 归一化后的 NAE 统计（供编排器 currentStats 使用）。 */
export interface NaeStatsSnapshot {
  running: boolean
  connected: boolean
  publishedFrames: number
  droppedChunks: number
  lastError: string | null
  framesCaptured: number
  underruns: number
  captureErrors: number
  publishErrors: number
  /** 2.2.0 W3：下行输出流状态（用于「Rust 播放生效」判定；旧产物恒 false/0） */
  renderRunning: boolean
  renderFrames: number
  /** T-P41-05 验收③：音频共存回归判读字段（rust nae_stats 直传；旧产物缺字段时为 0） */
  renderUnderruns: number
  downlinkTracks: number
  downlinkFrames: number
  downlinkDropped: number
  mixerFrames: number
  mixerUnderruns: number
  /**
   * T-P42-05：E2EE 状态面（rust NaeStats.e2ee；验收①「FrameCryptor Ok(JSONL)」
   * 的 main 层取数点）。null/undefined = 旧 .node 或明文会话（enabled=false）。
   */
  e2ee?: {
    enabled: boolean
    localState: string | null
    /** "state=count" 列表（如 "Ok=6"），键为 SDK EncryptionState Debug 形态 */
    transitions: string[]
    lastStateAtMs: number
  } | null
}

export interface NaeProbeSnapshot {
  available: boolean
  enabled: boolean
  hasCaptureDevice: boolean
  version: string | null
  reason: string | null
}

/** 旧 .node 没有 nae* 导出时返回 false（M5-1b 允许与旧产物共存）。 */
export function naeModuleAvailable(share: any): boolean {
  return !!share && typeof share.naeStartCapture === 'function' && typeof share.naeStopCapture === 'function'
}

/** NAE 能力探测（共享 .node：native-screenshare）。 */
export function probeNae(share: any): NaeProbeSnapshot {
  if (!naeModuleAvailable(share)) {
    return { available: false, enabled: false, hasCaptureDevice: false, version: null, reason: 'native-screenshare 未导出 naeStartCapture（旧产物）' }
  }
  try {
    const info = typeof share.naeProbe === 'function' ? share.naeProbe() : null
    return {
      available: true,
      enabled: !!info?.enabled,
      hasCaptureDevice: !!info?.hasCaptureDevice,
      version: typeof info?.version === 'string' ? info.version : null,
      reason: typeof info?.reason === 'string' ? info.reason : null,
    }
  } catch (e: any) {
    return { available: true, enabled: false, hasCaptureDevice: false, version: null, reason: 'naeProbe 调用失败: ' + (e?.message || String(e)) }
  }
}

/**
 * 启动 NAE 采集（可选同时发布）。返回 ok=false 时调用方必须回退 renderer 发布。
 *
 * 注意：napi 的 nae_start_capture 内部会 claim 引擎并起 cpal 采集线程；
 * 失败时 Rust 侧自行清理（见 engine.rs），这里只负责把错误转成 reason。
 */
export function startNae(share: any, opts: NaeStartOptionsLike): { ok: boolean; reason?: string; result?: any } {
  if (!naeModuleAvailable(share)) {
    return { ok: false, reason: 'native-screenshare 未导出 naeStartCapture（旧产物）' }
  }
  try {
    // T-P42-05：napi-rs 对 rust `e2ee_key` 生成的 JS 属性名是 `e2EeKey`
    // （数字边界断词；台架对照实验实证）。这里把调用方的 e2eeKey 改名透传，
    // 传错名会被 napi 静默忽略 → 加密房静默降级明文。
    const { e2eeKey, ...rest } = opts
    const napiOpts = { ...rest, ...(e2eeKey ? { e2EeKey: e2eeKey } : {}) }
    const result = share.naeStartCapture(napiOpts)
    return { ok: true, result }
  } catch (e: any) {
    const msg = e?.message || String(e)
    return { ok: false, reason: 'NAE 启动失败: ' + msg }
  }
}

/** 停止 NAE（幂等：未启动/旧产物均不抛）。返回值仅用于日志/诊断。 */
export function stopNae(share: any): { stopped: boolean; framesPublished: number; error?: string } {
  if (!share || typeof share.naeStopCapture !== 'function') return { stopped: false, framesPublished: 0 }
  try {
    const res = share.naeStopCapture()
    return {
      stopped: !!res?.stopped,
      framesPublished: typeof res?.framesPublished === 'number' ? res.framesPublished : 0,
    }
  } catch (e: any) {
    return { stopped: false, framesPublished: 0, error: e?.message || String(e) }
  }
}

/**
 * 2.2.0 W3：上行静音（只停发麦，不停会话/下行）。旧 .node 无此导出 → false，
 * 调用方回退到旧的「停引擎」语义。
 */
export function setNaeUplinkMuted(share: any, muted: boolean): boolean {
  if (!share || typeof share.naeSetUplinkMuted !== 'function') return false
  try {
    return share.naeSetUplinkMuted(muted) === true
  } catch {
    return false
  }
}

/** T-AUD-02：naeSetAecRef 的 napi 返回 shape（napi-rs camelCase）。 */
export interface NaeSetAecRefResultLike {
  applied: boolean
  source: string
  reason: string
  previous: string
  rebuildApm: boolean
}

/**
 * T-AUD-01/02：运行中热切换 AEC 参考源（render|process-loopback|device|off 及别名）。
 * 不改会话参数、不断 LiveKit 连接；跨 AEC on/off 边界时 Rust 侧就地重建 APM 链。
 *
 * 与 `setNaeUplinkMuted` 同族：旧 .node 无 `naeSetAecRef` 导出 → `{ok:false, reason}`，
 * 不抛异常（调用方据此走「下次会话生效」路径）。非法 ref 值 Rust 返回
 * NAE_INVALID_OPTIONS，也归约成 `{ok:false, reason}`。
 */
export function setNaeAecRef(share: any, ref: string): { ok: boolean; reason?: string; result?: NaeSetAecRefResultLike } {
  if (!share || typeof share.naeSetAecRef !== 'function') {
    return { ok: false, reason: 'native-screenshare 未导出 naeSetAecRef（旧产物）' }
  }
  try {
    const r = share.naeSetAecRef(ref) as NaeSetAecRefResultLike | null | undefined
    if (!r || typeof r !== 'object') {
      return { ok: false, reason: 'naeSetAecRef 返回异常 shape' }
    }
    return { ok: true, result: r }
  } catch (e: any) {
    return { ok: false, reason: 'naeSetAecRef 调用失败: ' + (e?.message || String(e)) }
  }
}

/** 读取 NAE 统计（旧产物/未启动返回 null，不抛）。 */
export function readNaeStats(share: any): NaeStatsSnapshot | null {
  if (!share || typeof share.naeStats !== 'function') return null
  try {
    const s = share.naeStats() as NaeStatsRaw | null
    if (!s || typeof s !== 'object') return null
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
    // napi-rs 会把 Rust 结构体字段自动转成 camelCase（frames_published → framesPublished）；
    // 旧产物/手写 shape 可能是 snake_case，两者都兼容。
    const pick = (camel: unknown, snake: unknown): number => num(camel ?? snake)
    const raw = s as Record<string, unknown>
    return {
      running: !!s.running,
      connected: !!s.connected,
      publishedFrames: pick(raw.framesPublished, s.frames_published),
      droppedChunks: pick(raw.framesDropped, s.frames_dropped),
      lastError: (() => {
        const v = raw.lastError ?? s.last_error
        return typeof v === 'string' && v ? v : null
      })(),
      framesCaptured: pick(raw.framesCaptured, s.frames_captured),
      underruns: num(raw.underruns ?? s.underruns),
      captureErrors: pick(raw.captureErrors, s.capture_errors),
      publishErrors: pick(raw.publishErrors, s.publish_errors),
      renderRunning: !!(raw.renderRunning ?? raw.render_running ?? s.render_running),
      renderFrames: pick(raw.renderFrames, s.render_frames),
      // T-P41-05 验收③：音频共存回归判读字段透传（rust nae_stats 字段名见 nae/mod.rs NaeStatsSnapshot）
      renderUnderruns: pick(raw.renderUnderruns, s.render_underruns),
      downlinkTracks: pick(raw.downlinkTracks, s.downlink_tracks),
      downlinkFrames: pick(raw.downlinkFrames, s.downlink_frames),
      downlinkDropped: pick(raw.downlinkDropped, s.downlink_dropped),
      mixerFrames: pick(raw.mixerFrames, s.mixer_frames),
      mixerUnderruns: pick(raw.mixerUnderruns, s.mixer_underruns),
      // T-P42-05：E2EE 状态面透传（旧 .node 无此字段 → undefined，不猜）。
      // napi-rs 对 rust `e2ee` 单词生成的 JS 键是 `e2Ee`（数字边界断词，台架实证），
      // 手写 shape 可能是 e2ee——两者都兼容。
      e2ee: (() => {
        const e = (raw.e2Ee ?? raw.e2ee) as Record<string, unknown> | null | undefined
        if (!e || typeof e !== 'object') return undefined
        const state = e.localState ?? e.local_state
        return {
          enabled: !!e.enabled,
          localState: typeof state === 'string' && state ? state : null,
          transitions: Array.isArray(e.transitions) ? e.transitions.filter((t): t is string => typeof t === 'string') : [],
          lastStateAtMs: num(e.lastStateAtMs ?? e.last_state_at_ms),
        }
      })(),
    }
  } catch {
    return null
  }
}

/** 读取 NAE 的 AEC 参考源（M4 canonical 名；旧产物/未启动返回 undefined）。 */
export function readNaeAecSource(share: any): string | undefined {
  if (!share || typeof share.naeAecRefStatus !== 'function') return undefined
  try {
    const st = share.naeAecRefStatus()
    return typeof st?.source === 'string' && st.source ? st.source : undefined
  } catch {
    return undefined
  }
}
