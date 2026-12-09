export interface ElectronAPI {
  minimizeWindow: () => void
  maximizeWindow: () => void
  closeWindow: () => void
  sendNotification: (title: string, body: string) => void
  /** T4/N7：任务栏未读徽标（Windows 呈现为 overlay 红点 + 托盘 tooltip，见 main.ts） */
  setBadgeCount: (count: number) => void
  /** T4/N6：闪烁任务栏图标（窗口重新聚焦时主进程自动停止） */
  flashFrame: (flash?: boolean) => void
  loadServers: () => Promise<{ id: string; name: string; url: string }[]>
  saveServers: (servers: { id: string; name: string; url: string }[]) => Promise<void>
  resolveServerAddress: (input: string) => Promise<{ url: string; source: 'srv' | 'direct' | 'fallback-443' | 'fallback-8080'; error?: string }>
  loadCreds: (serverUrl?: string) => Promise<Record<string, { email?: string; password?: string; token?: string; refreshToken?: string; rememberMe?: boolean; autoLogin?: boolean }>>
  saveCreds: (creds: Record<string, unknown>) => Promise<void>
  clearCreds: (serverUrl: string) => Promise<void>
  getLoginItemSettings: () => Promise<{ openAtLogin: boolean }>
  setLoginItem: (openAtLogin: boolean) => Promise<void>
  /** S-2 多设备标识：本机设备信息（hostname 作 deviceName，登录/refresh 时上报） */
  getDeviceInfo: () => Promise<{ hostname: string; platform: string }>
  /** task-133：安装级稳定 deviceId（主进程持久化到 <userData>/device-id，绿色版为便携 data/） */
  getDeviceId: () => Promise<string>
  getScreenShareSources: () => Promise<{ id: string; name: string; type: 'screen' | 'window'; thumbnailDataUrl?: string }[]>
  onWindowStateChanged: (callback: (state: string) => void) => () => void
  onOpenSettings: (callback: () => void) => () => void
  onGlobalShortcut: (callback: (action: string) => void) => () => void
  onTrayToggleMic: (callback: () => void) => () => void
  onTrayToggleSpeaker: (callback: () => void) => () => void
  isWireGuardAvailable: () => Promise<boolean>
  getWireGuardStatus: () => Promise<{ installed: boolean; running: boolean; localIp?: string; error?: string }>
  connectWireGuard: (config: unknown) => Promise<{ success: boolean; error?: string }>
  disconnectWireGuard: () => Promise<{ success: boolean; error?: string }>
  getWireGuardDiagnostics: () => Promise<string>
  detectWireGuard: () => Promise<{ available: boolean; path?: string; bundled?: boolean }>
  // EasyTier Virtual Network（DES-2026-0731-02；链路质量字段 DES-2026-0731-03，全可选软呈现）
  isEasyTierAvailable: () => Promise<boolean>
  getEasyTierStatus: () => Promise<{
    running: boolean
    pid?: number
    virtualIp?: string
    error?: string
    natType?: string
    link?: { natType?: string; tcpNatType?: string; rxBps?: number; txBps?: number; peerCount?: number }
    peers?: Array<{
      peerId?: number
      hostname?: string
      ip?: string
      latMs?: number
      lossRate?: number
      cost?: number
      tunnelProto?: string
      natType?: string
      rxBps?: number
      txBps?: number
      rxBytes?: number
      txBytes?: number
    }>
  }>
  connectEasyTier: (config: unknown) => Promise<{ success: boolean; error?: string; alreadyRunning?: boolean; virtualIp?: string }>
  disconnectEasyTier: () => Promise<{ success: boolean; error?: string }>
  getEasyTierDiagnostics: () => Promise<string>
  /** 2.2.0 删旧线：getNativeAudioDiagnostics（audio-processor 加载诊断）已移除 */
  /** task-134：EasyTier 组件诊断（二进制路径/是否存在/resourcesPath） */
  getEasytierDiagnosticsDetail: () => Promise<{
    binPath: string
    exists: boolean
    resourcesPath: string
    at: string
    appVersion: string
  }>
  /** task-134：导出诊断包（单个 .jsonl，用户选保存位置；失败返回 ok:false + error） */
  exportDiagnosticsBundle: () => Promise<{ ok: boolean; file?: string; canceled?: boolean; error?: string }>
  /** easytier-core 意外退出广播（FIX-2026-0830-01），返回取消订阅函数 */
  onEasyTierUnexpectedExit: (callback: (info: { pid: number }) => void) => () => void
  getAppVersion: () => Promise<string>
  /** NJ-15：About 页运行时信息（Electron/Chromium/Node 版本；旧 preload 可能未暴露） */
  getAppRuntimeInfo?: () => Promise<{ electron: string; chrome: string; node: string; platform: string }>
  /** U7 界面缩放：主进程 webContents.setZoomFactor（0.5~2 之外拒绝；旧 preload 可能未暴露） */
  setZoomFactor?: (factor: number) => Promise<{ ok: boolean }>
  /** U11 PTT：下发/清除主进程 PTT 拦截键位；null=清除（录制期间暂停拦截；旧 preload 可能未暴露） */
  setPttHotkey?: (hotkey: string | null) => void
  /** U11 PTT：主进程 before-input-event 匹配后的按下/松开事件；返回退订函数（旧 preload 可能未暴露） */
  onPttKey?: (callback: (payload: { phase: 'down' | 'up'; code: string }) => void) => () => void
  selectDirectory: () => Promise<string | null>
  readDirectoryFiles: (dirPath: string) => Promise<{ name: string; size: number; mtime: string }[]>
  readLocalFile: (dirPath: string, fileName: string) => Promise<Uint8Array | null>
  writeFileToPath: (dirPath: string, fileName: string, data: ArrayBuffer) => Promise<boolean>
  checkForUpdates: () => Promise<unknown>
  /** 系统浏览器打开外链（主进程校验 http/https） */
  openExternal: (url: string) => Promise<{ ok: boolean }>
  quitAndInstall: () => Promise<void>
  onUpdateAvailable: (callback: (info: unknown) => void) => () => void
  onUpdateDownloaded: (callback: () => void) => () => void
  onUpdateError: (callback: (msg: string) => void) => () => void
  /** T28 原生语音发布（main 进程编排；旧 preload 可能未暴露） */
  nativeVoice?: NativeVoiceAPI
  /** P4-1 T-P41-04：nativeVideoV2 三态开关同步（main 裁决 video_downlink 用；旧 preload 可能未暴露） */
  nativeVideo?: NativeVideoSwitchAPI
  /** M7-3（task-57）：播放图状态桥（上报/订阅/电源事件；旧 preload 可能未暴露） */
  voiceGraph?: VoiceGraphAPI
  /** A6-S2 剪贴板同步（DES-20261001-01 §7.3）：主进程执行的系统剪贴板读/写；旧 preload 可能未暴露 */
  clipboard?: ElectronClipboardAPI
  /** A4/N28 语音连接诊断（主进程 net/dgram 探测 API/信令 TCP/媒体 UDP 三项；旧 preload 可能未暴露） */
  voiceDiagnose?: (opts: { apiBase: string; livekitUrl?: string; udpPort?: number }) => Promise<
    { key: 'api' | 'signaling' | 'media'; label: string; ok: boolean; detail?: string; latencyMs?: number | null }[]
  >
  /** 托盘图标（单一状态：黑底 + 灰色山脊线，2026-12-03 重设计）兼容桥——不再换图标，保留签名供旧调用静默通过。 */
  traySetState?: (state: string) => void
  /** 托盘未读开关兼容桥——单一图标设计不再显示未读角标，保留签名供旧调用静默通过。 */
  traySetUnread?: (unread: boolean) => void
}

/** A6-S2：electronAPI.clipboard 的形状（主进程 IPC 原语） */
export interface ElectronClipboardAPI {
  readText: () => Promise<string>
  writeText: (text: string) => Promise<{ ok: boolean }>
}

// 2.2.0 删旧线：T51 原生音频处理模块类型（NativeAudioProcessorConfig / NativeAudioStats /
// NativeAudioAPI）已随 audio-processor 链路与 window.nativeAudio 桥一并移除。

/**
 * 2.2.0 W3：原生语音启动参数（renderer → main → NAE）。
 * `deviceName`/`renderDeviceName` 是 cpal/WASAPI 设备名（不是浏览器 deviceId）。
 */
export interface NativeVoiceStartOptionsAPI {
  url: string
  token: string
  identity: string
  deviceName?: string
  renderDeviceName?: string
  paused?: boolean
  gain?: number
  gainDb?: number
  maxBitrate?: number
  dtx?: boolean
  queueSizeMs?: number
  downlink?: boolean
  /** render|process-loopback|device-loopback|off */
  aecRef?: string
  /** T-P41-03：NAE 视频下行开关（off=立即退订默认；shadow/on=订阅解码入共享内存环） */
  videoDownlink?: boolean
  /** T-P42-05：E2EE 密钥（64 字符 hex；renderer PBKDF2 派生，加密房必传） */
  e2eeKey?: string
}

/** M5-1：引擎状态快照（owner/phase/activeEngine/activeSource/reason） */
export interface NativeVoiceEngineStateAPI {
  owner: 'nae' | 'renderer'
  reason: string
  phase: 'idle' | 'starting' | 'active' | 'failed' | 'stopping'
  switchMode: 'off' | 'on'
  activeEngine: 'nae' | 'legacy-native' | 'none'
  activeSource: 'render' | 'process-loopback' | 'device-loopback' | 'off'
  running: boolean
  status: 'disabled' | 'available' | 'active' | 'failed'
}

/** M5-2 / 2.2.0 W2：二态迁移计划（applySwitchPlan 返回；与 main/nativeVoiceOwner.SwitchPlan 对齐） */
export interface NativeVoiceSwitchPlanAPI {
  targetMode: 'off' | 'on'
  owner: 'nae' | 'renderer'
  reason: string
  phase: 'idle' | 'starting' | 'active' | 'failed' | 'stopping'
  actions: Array<'none' | 'stop-nae' | 'start-nae'>
  deferReason: string
  /** 谁发布麦克风：'nae' = 原生引擎（唯一发麦路径）；'none' = 只收听 */
  micPublishing: 'nae' | 'none'
}

/** T28 原生语音发布桥（main 进程编排器，preload electronAPI.nativeVoice） */
export interface NativeVoiceAPI {
  getStatus: () => Promise<{
    ok: boolean
    capability: { moduleLoadOk: boolean; captureSelfTestOk: boolean; reason: string | null; devices: { id: string; name: string; default: boolean }[] }
    state: {
      status: 'disabled' | 'available' | 'active' | 'failed'
      reason: string | null
      switchOn: boolean
      /** M5-1 新增 optional（旧 main 可能不返回） */
      switchMode?: 'off' | 'on'
      phase?: 'idle' | 'starting' | 'active' | 'failed' | 'stopping'
      activeSource?: 'render' | 'process-loopback' | 'device-loopback' | 'off'
    }
    stats: Record<string, unknown>
  }>
  /** M5-1：引擎状态快照（旧 main 可能未暴露，调用方需容错） */
  getEngineState?: () => Promise<{ ok: boolean; state: NativeVoiceEngineStateAPI }>
  /** M5-1：M5-2 复用的稳定会话启动接口（旧 main 可能未暴露，调用方需容错） */
  startNativeSession?: (opts: NativeVoiceStartOptionsAPI) => Promise<{ ok: boolean; reason?: string }>
  /** M5-1：稳定会话停止接口（幂等；旧 main 可能未暴露） */
  stopNativeSession?: () => Promise<{ ok: boolean }>
  /** M5-2：失败清理（不派发 switch/stopped，保留 failed 状态；旧 main 可能未暴露） */
  abortSession?: () => Promise<{ ok: boolean }>
  /** M5-2 / 2.2.0 W2：nativeAudioMode 二态用户设置（旧 main 可能未暴露，调用方需容错） */
  setSwitchMode?: (mode: 'off' | 'on') => Promise<{ ok: boolean; mode?: 'off' | 'on'; error?: string }>
  /** M5-2 / 2.2.0 W2：应用二态迁移计划（off/on；缺省用当前解析结果） */
  applySwitchPlan?: (mode?: 'off' | 'on') => Promise<{ ok: boolean; plan?: NativeVoiceSwitchPlanAPI; state?: NativeVoiceEngineStateAPI }>
  start: (opts: NativeVoiceStartOptionsAPI) => Promise<{ ok: boolean; reason?: string }>
  stop: () => Promise<{ ok: boolean }>
  setPaused: (paused: boolean) => Promise<{ ok: boolean; paused: boolean }>
  setGain: (gain: number) => Promise<{ ok: boolean }>
  /** T-AUD-02：运行中热切换 AEC 参考源（旧 main 未暴露时调用方需容错） */
  setAecRef?: (ref: string) => Promise<{ ok: boolean; reason?: string; result?: { applied: boolean; source: string; reason: string; previous: string; rebuildApm: boolean } }>
  /** T-P42-02：NAE 会话内共享发布命令（旧 preload/main 未暴露时调用方需容错） */
  shareStart?: (opts: { width: number; height: number; shareAudio: boolean; excludeAppAudio?: boolean }) =>
    Promise<{ ok: boolean; reason?: string | null }>
  /** T-P42-02：完整编排（WGC 采集+编码+发轨，任一步失败回滚） */
  shareStartWithProfile?: (opts: {
    srcWidth: number; srcHeight: number
    params: { width: number; height: number; fps: number; maxBitrate?: number; contentKind?: string }
    shareAudio: boolean; excludeAppAudio?: boolean; contentAdaptive?: boolean
  }) => Promise<{ ok: boolean; backend?: string; reason?: string | null }>
  /** T-P42-02：停止共享（轨退订+停采集编码；语音会话保持） */
  shareStop?: () => Promise<{ ok: boolean; reason?: string | null }>
  /** T-P42-02：screen-smooth 轨发布/退订（motion 编码须已开） */
  shareSetSmooth?: (enabled: boolean) => Promise<{ ok: boolean; reason?: string | null }>
  /** T-P42-02：NAE 路径运行中切档（停发布→重建编码器→重发轨；语音会话不断） */
  shareSwitchProfile?: (opts: {
    srcWidth: number; srcHeight: number
    params: { width: number; height: number; fps: number; maxBitrate?: number; contentKind?: string }
    shareAudio: boolean; excludeAppAudio?: boolean; contentAdaptive?: boolean
  }) => Promise<{ ok: boolean; backend?: string; reason?: string | null }>
  /** T-P42-02：NAE 共享统计（naeStats 直传，share_* 字段 camelCase；对齐器数据源） */
  naeShareStats?: () => Promise<{ ok: boolean; stats?: Record<string, unknown> | null; reason?: string | null }>
  /**
   * T-P42-03（K-P42-2 销账）：NAE 电平窗口（五总线+每用户）。旧 preload/main 未
   * 暴露时为 undefined，调用方需容错（fallback RoomEvent ActiveSpeakersChanged）。
   */
  naeLevels?: () => Promise<{
    ok: boolean
    levels?: { buses: Array<{ bus: string; rms: number; peak: number; rmsDb: number; peakDb: number; samples: number }>; users: Array<{ identity: string; rms: number; peak: number; rmsDb: number; peakDb: number; samples: number }>; active: boolean } | null
    reason?: string | null
  }>
  /** T-P42-03（K-P42-1 销账）：按人增益（0–2.0；affected=受影响轨道数）。旧 preload 未暴露时 undefined，调用方容错 */
  naeSetUserGain?: (identity: string, gain: number) => Promise<{ ok: boolean; affected?: number; reason?: string | null }>
  /** T-P42-03（K-P42-1 销账）：按人静音。旧 preload 未暴露时 undefined，调用方容错 */
  naeSetUserMuted?: (identity: string, muted: boolean) => Promise<{ ok: boolean; affected?: number; reason?: string | null }>
  /** T-P42-04：总线增益（voice|music|tts|ss|sfx，0–2.0）。旧 preload 未暴露时 undefined，调用方容错 */
  naeSetBusGain?: (bus: string, gain: number) => Promise<{ ok: boolean; applied?: boolean; reason?: string | null }>
  /** T-P42-04：总线静音（voice|music|tts|ss|sfx；applied=false=会话未在跑）。旧 preload 未暴露时 undefined，调用方容错 */
  naeSetBusMuted?: (bus: string, muted: boolean) => Promise<{ ok: boolean; applied?: boolean; reason?: string | null }>
  onStats: (callback: (stats: unknown) => void) => () => void
  onState: (callback: (state: unknown) => void) => () => void
}

/** P4-1 T-P41-04：nativeVideoV2 三态开关桥（preload electronAPI.nativeVideo；旧 preload 可能未暴露） */
export interface NativeVideoSwitchAPI {
  /** 同步三态开关（off|shadow|on）；非法值 main 按 off 落地 */
  setSwitchMode: (mode: 'off' | 'shadow' | 'on') => Promise<{ ok: boolean; mode: 'off' | 'shadow' | 'on' }>
  /** 读生效值（env RRT_NATIVE_VIDEO_V2 > 用户设置 > 默认 off） */
  getSwitchMode: () => Promise<{ ok: boolean; mode: 'off' | 'shadow' | 'on' }>
}

/** M7-3（task-57）：main 合并后的播放图状态（M7 设计 §7，只读诊断/UI 用）。 */
export interface VoiceGraphStatePayload {
  schemaVersion: 1
  mode: 'off' | 'shadow' | 'on'
  running: boolean
  outputDeviceId: string | null
  sinkSupported: boolean
  backend: 'web-graph' | 'legacy-elements'
  activeEngine: string
  activeSource: string
  refSource: string
  lastReportAt: number
}

/** M7-3（task-57）：renderer → main 的状态上报（字段白名单，deviceId 由 main 脱敏）。 */
export interface VoiceGraphReportPayload {
  mode?: 'off' | 'shadow' | 'on'
  running?: boolean
  outputDeviceId?: string | null
  sinkSupported?: boolean
  backend?: 'web-graph' | 'legacy-elements'
}

export interface VoiceGraphPowerEvent {
  type: 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen'
  at: number
}

export interface VoiceGraphAPI {
  report: (report: VoiceGraphReportPayload) => Promise<VoiceGraphStatePayload>
  getState: () => Promise<VoiceGraphStatePayload>
  onState: (callback: (state: VoiceGraphStatePayload) => void) => () => void
  onPower: (callback: (event: VoiceGraphPowerEvent) => void) => () => void
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
    // 2.2.0 删旧线：window.nativeAudio（T51 audio-processor 桥）已移除。
  }
}
