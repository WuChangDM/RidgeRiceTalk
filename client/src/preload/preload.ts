import { contextBridge, ipcRenderer } from 'electron'
// 2.2.0 删旧线：native-audio-loader 已随 audio-processor 一并移除。

contextBridge.exposeInMainWorld('electronAPI', {
  minimizeWindow: () => ipcRenderer.send('window-minimize'),
  maximizeWindow: () => ipcRenderer.send('window-maximize'),
  closeWindow: () => ipcRenderer.send('window-close'),
  // B2/M13 外链出口：主进程校验 http/https 白名单后 shell.openExternal（见 main.ts open-external）
  openExternal: (url: string) => ipcRenderer.invoke('open-external', url) as Promise<{ ok: boolean }>,
  sendNotification: (title: string, body: string) => ipcRenderer.send('show-notification', { title, body }),
  // T4/N7 任务栏未读徽标（Windows 呈现为 overlay 红点 + 托盘 tooltip，见 main.ts）
  setBadgeCount: (count: number) => ipcRenderer.send('set-badge-count', count),
  // T4/N6 mention 提醒：闪烁任务栏图标（窗口聚焦时主进程自动停止）
  flashFrame: (flash?: boolean) => ipcRenderer.send('flash-frame', flash !== false),
  loadServers: () => ipcRenderer.invoke('load-servers'),
  saveServers: (servers: unknown) => ipcRenderer.invoke('save-servers', servers),
  resolveServerAddress: (input: string) => ipcRenderer.invoke('resolve-server-address', input),
  loadCreds: (serverUrl?: string) => ipcRenderer.invoke('load-creds', serverUrl),
  saveCreds: (creds: unknown) => ipcRenderer.invoke('save-creds', creds),
  clearCreds: (serverUrl: string) => ipcRenderer.invoke('clear-creds', serverUrl),
  getLoginItemSettings: () => ipcRenderer.invoke('get-login-item-settings'),
  setLoginItem: (openAtLogin: boolean) => ipcRenderer.invoke('set-login-item', openAtLogin),
  // S-2 多设备标识：本机设备信息（hostname 作 deviceName，登录/refresh 时上报）
  getDeviceInfo: () => ipcRenderer.invoke('get-device-info') as Promise<{ hostname: string; platform: string }>,
  // task-133：安装级稳定 deviceId（<userData>/device-id 持久化，主进程带并发去重）
  getDeviceId: () => ipcRenderer.invoke('get-device-id') as Promise<string>,
  getScreenShareSources: () => ipcRenderer.invoke('get-screen-share-sources'),
  onWindowStateChanged: (callback: (state: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: string) => callback(state)
    ipcRenderer.on('window-state-changed', handler)
    return () => ipcRenderer.removeListener('window-state-changed', handler)
  },
  onOpenSettings: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on('open-settings', handler)
    return () => ipcRenderer.removeListener('open-settings', handler)
  },
  onGlobalShortcut: (callback: (action: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, action: string) => callback(action)
    ipcRenderer.on('global-shortcut', handler)
    return () => ipcRenderer.removeListener('global-shortcut', handler)
  },
  onTrayToggleMic: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on('tray-toggle-mic', handler)
    return () => ipcRenderer.removeListener('tray-toggle-mic', handler)
  },
  onTrayToggleSpeaker: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on('tray-toggle-speaker', handler)
    return () => ipcRenderer.removeListener('tray-toggle-speaker', handler)
  },
  // WireGuard Virtual Network
  isWireGuardAvailable: () => ipcRenderer.invoke('wg-available'),
  getWireGuardStatus: () => ipcRenderer.invoke('wg-status'),
  connectWireGuard: (config: unknown) => ipcRenderer.invoke('wg-connect', config),
  disconnectWireGuard: () => ipcRenderer.invoke('wg-disconnect'),
  getWireGuardDiagnostics: () => ipcRenderer.invoke('wg-diagnostics'),
  detectWireGuard: () => ipcRenderer.invoke('wireguard:detect'),
  // EasyTier Virtual Network（DES-2026-0731-02）
  // 替代 WireGuard，使用 EasyTier 实现去中心化组网。
  // 凭证由服务端 API 下发，客户端本地启动 easytier-core 子进程。
  isEasyTierAvailable: () => ipcRenderer.invoke('et-available'),
  getEasyTierStatus: () => ipcRenderer.invoke('et-status'),
  connectEasyTier: (config: unknown) => ipcRenderer.invoke('et-connect', config),
  disconnectEasyTier: () => ipcRenderer.invoke('et-disconnect'),
  getEasyTierDiagnostics: () => ipcRenderer.invoke('et-diagnostics'),
  // task-134 诊断可观测性：绿色包「组件不可用」时导出可读原因（EasyTier），
  // 失败一律返回 { ok:false, error }，渲染层必须展示原因、不许静默。
  // 2.2.0 删旧线：getNativeAudioDiagnostics（diagnostics:native 频道）已移除。
  getEasytierDiagnosticsDetail: () => ipcRenderer.invoke('diagnostics:easytier'),
  exportDiagnosticsBundle: () => ipcRenderer.invoke('diagnostics:export') as Promise<{
    ok: boolean
    file?: string
    canceled?: boolean
    error?: string
  }>,
  // easytier-core 意外退出广播（FIX-2026-0830-01，App 层订阅弹模态提醒）
  onEasyTierUnexpectedExit: (callback: (info: { pid: number }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, info: { pid: number }) => callback(info)
    ipcRenderer.on('et-unexpected-exit', handler)
    return () => ipcRenderer.removeListener('et-unexpected-exit', handler)
  },
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  // NJ-15：About 页运行时信息（Electron/Chromium/Node 版本）
  getAppRuntimeInfo: () => ipcRenderer.invoke('get-runtime-info') as Promise<{ electron: string; chrome: string; node: string; platform: string }>,
  // U7 界面缩放：主进程 webContents.setZoomFactor（渲染层零 electron 直连惯例）
  setZoomFactor: (factor: number) => ipcRenderer.invoke('set-zoom-factor', factor) as Promise<{ ok: boolean }>,
  // U11 PTT 键位：下发/清除主进程 before-input-event 拦截键（null=清除，录制期间也用它暂停拦截）
  setPttHotkey: (hotkey: string | null) => ipcRenderer.send('set-ptt-hotkey', hotkey),
  // U11 PTT 键事件：主进程 before-input-event 匹配后的 keyDown/keyUp 转发（已 preventDefault）
  onPttKey: (callback: (payload: { phase: 'down' | 'up'; code: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { phase: 'down' | 'up'; code: string }) => callback(payload)
    ipcRenderer.on('ptt-key', handler)
    return () => ipcRenderer.removeListener('ptt-key', handler)
  },
  // 云文件夹本地目录映射
  selectDirectory: () => ipcRenderer.invoke('select-directory'),
  readDirectoryFiles: (dirPath: string) => ipcRenderer.invoke('read-directory-files', dirPath),
  readLocalFile: (dirPath: string, fileName: string) => ipcRenderer.invoke('read-local-file', dirPath, fileName),
  writeFileToPath: (dirPath: string, fileName: string, data: ArrayBuffer) => ipcRenderer.invoke('write-file-to-path', dirPath, fileName, data),
  // 自动更新
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  quitAndInstall: () => ipcRenderer.invoke('quit-and-install'),
  onUpdateAvailable: (callback: (info: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, info: unknown) => callback(info)
    ipcRenderer.on('update-available', handler)
    return () => ipcRenderer.removeListener('update-available', handler)
  },
  onUpdateDownloaded: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on('update-downloaded', handler)
    return () => ipcRenderer.removeListener('update-downloaded', handler)
  },
  onUpdateError: (callback: (msg: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, msg: string) => callback(msg)
    ipcRenderer.on('update-error', handler)
    return () => ipcRenderer.removeListener('update-error', handler)
  },
  // 屏幕共享双模式（原生模块）：状态探针 + B2 帧推送/基准
  nativeScreenshare: {
    getStatus: () => ipcRenderer.invoke('native-screenshare:status'),
    pushFrame: (payload: { data: ArrayBuffer; width: number; height: number; format: string; timestampUs: number }) =>
      ipcRenderer.invoke('native-screenshare:push-frame', payload),
    getFrameStats: () => ipcRenderer.invoke('native-screenshare:frame-stats'),
    resetFrameStats: () => ipcRenderer.invoke('native-screenshare:frame-reset'),
    benchFrameIngress: (opts: { width: number; height: number; frames: number; bytesPerPixel?: number }) =>
      ipcRenderer.invoke('native-screenshare:frame-bench', opts),
    // renderer 联动：采集/编码/发布控制（原生模块独立 LiveKit 连接，虚身份 {uid}:share）
    getCapability: () => ipcRenderer.invoke('native-screenshare:capability'),
    startNativeShare: (opts: { srcWidth: number; srcHeight: number; url: string; token: string; room: string; identity: string; backend?: string | null; params?: { width: number; height: number; fps: number; maxBitrate?: number } | null; shareAudio?: boolean; excludeAppAudio?: boolean; contentAdaptive?: boolean }) =>
      ipcRenderer.invoke('native-screenshare:start', opts),
    stopNativeShare: () => ipcRenderer.invoke('native-screenshare:stop'),
    /**
     * T-P3A-04：运行中切档（不打断采集）：stopPublish → startEncodeWithParams
     *（新档位）→ startPublish（缓存连接上下文）→ 重发共享音频。参数口径与
     * startNativeShare 的 params 一致（maxBitrate 单位 bit/s）。
     * T-P3A-06：contentKind（"text"|"motion"）透传编码参数表（T-P3A-05 两档）。
     */
    switchNativeShareProfile: (params: { width: number; height: number; fps: number; maxBitrate?: number; contentKind?: string; token?: string }) =>
      ipcRenderer.invoke('native-screenshare:switch-profile', params),
    getShareStats: () => ipcRenderer.invoke('native-screenshare:stats'),
    /**
     * T-P3B-07：720p60 运动轨编码侧按需启停（应用层 simulcast 编码半部）。
     * motion 档固定 PROFILE_SMOOTH60（1280x720@60 2.0M/2.5M）；返回 true=生效。
     * 发布侧（screen-smooth 轨上线）在 T-P3B-08 接线。
     */
    setMotionTrackEnabled: (enabled: boolean) => ipcRenderer.invoke('native-screenshare:motion-track', enabled),
    /**
     * T-P3B-08：screen-smooth 轨发布侧按需启停（双轨发布半部）。
     * 前置：startPublish 已建房间 + setMotionTrackEnabled(true) 编码在跑；
     * 返回 true=smooth 轨已发布/已退订。UI/内容联动 T-P3B-10 接线。
     */
    setSmoothTrackEnabled: (enabled: boolean) => ipcRenderer.invoke('native-screenshare:smooth-track', enabled),
    /**
     * T-P3B-10：内容自适应总开关（运行中切换；默认开）。
     * false：编码侧停内容态联动（motion 启停/quality 满帧提档），手动语义接管。
     */
    setContentAdaptive: (enabled: boolean) => ipcRenderer.invoke('native-screenshare:content-adaptive', enabled),
    // 诊断：renderer 观看/共享链路日志（写 share-bench.log）
    rendererLog: (msg: string) => ipcRenderer.send('native-screenshare:renderer-log', msg),
    // 零拷贝帧通道：send 请求后主进程 event.reply 一次性返回（event.ports 携带 MessagePort）
    openFrameChannel: () => new Promise<MessagePort>((resolve, reject) => {
      const timeout = setTimeout(() => {
        ipcRenderer.removeAllListeners('native-screenshare:frame-channel')
        reject(new Error('open frame channel timeout'))
      }, 5000)
      ipcRenderer.once('native-screenshare:frame-channel', (...args: unknown[]) => {
        clearTimeout(timeout)
        // event.reply 的 ports 在回调第二参数（Electron MessagePortMain → 渲染进程 MessagePort）
        const ports = (args[1] as MessagePort[]) || []
        const port = ports[0] || (args[0] as any)?.ports?.[0]
        if (port) resolve(port)
        else reject(new Error('no port in frame-channel reply (args=' + args.length + ')'))
      })
      ipcRenderer.send('native-screenshare:open-frame-channel')
    }),
    // P4-1 T-P41-03：NAE 视频帧下行通道（main 泵读共享内存环 → 推帧；
    // 消息 shape {seq,width,height,timestampUs,data: ArrayBuffer}）。
    // 契约：resolve(请求 id: string)。port 本体经 window.postMessage 二次转移进
    // 主世界——contextBridge 不能把 MessagePort 交给主世界（round7 台架实证：
    // 跨桥后主世界 onmessage 永不派发；Electron《MessagePorts》教程同款两步转移）。
    // 回复路由走 id→handler map（round8 实证：观看态快速重排会并发多个 open，
    // .once 单监听会被陈旧回显消耗，新请求饿死）。
    openVideoFrameChannel: (() => {
      const handlers = new Map<string, { resolve: (id: string) => void; reject: (e: Error) => void }>()
      ipcRenderer.on('native-screenshare:video-frame-channel', (event, msg) => {
        const id = msg && typeof msg === 'object' ? (msg as { id?: unknown }).id : undefined
        const h = typeof id === 'string' ? handlers.get(id) : undefined
        if (!h) return // 陈旧回显（请求已超时移除）：忽略，port 随泵自停回收
        handlers.delete(id)
        const ports = ((event as unknown as { ports?: MessagePort[] })?.ports) || []
        const port = ports[0]
        if (!port) {
          h.reject(new Error('no port in video-frame-channel reply'))
          return
        }
        window.postMessage({ type: 'rrt:video-frame-port', id }, '*', [port])
        h.resolve(id)
      })
      return () => new Promise<string>((resolve, reject) => {
        const reqId = 'vfc-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36)
        const timeout = setTimeout(() => {
          handlers.delete(reqId)
          reject(new Error('open video frame channel timeout'))
        }, 5000)
        handlers.set(reqId, {
          resolve: (id) => { clearTimeout(timeout); resolve(id) },
          reject: (e) => { clearTimeout(timeout); reject(e) },
        })
        ipcRenderer.send('native-screenshare:open-video-frame-channel', reqId)
      })
    })(),
    videoFrameChannelError: (callback: (msg: string) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, msg: string) => callback(msg)
      ipcRenderer.on('native-screenshare:video-frame-channel-error', handler)
      return () => ipcRenderer.removeListener('native-screenshare:video-frame-channel-error', handler)
    },
  },
  // 托盘图标加载诊断（用于验证图标是否正确加载）
  trayDiag: () => ipcRenderer.invoke('tray-diag'),
  // 托盘图标（单一状态：黑底 + 灰色山脊线，2026-12-03 重设计）兼容桥——不再换图标，保留签名供旧调用静默通过
  traySetState: (state: string) => ipcRenderer.send('tray:set-state', state),
  traySetUnread: (unread: boolean) => ipcRenderer.send('tray:set-unread', unread),
  // A4/N28 语音连接诊断（DES-20261002-01 §3.4 (3)）：主进程 net/dgram 逐项探测
  voiceDiagnose: (opts: { apiBase: string; livekitUrl?: string; udpPort?: number }) =>
    ipcRenderer.invoke('voice-diagnose', opts),
  // §4.2.1 UDP 可达性主动探针（2.2.0，m02243）：STUN 正向 + TCP 对照，渲染层 transportStore 消费
  networkProbe: (opts: { livekitUrl?: string; udpPort?: number; tcpPort?: number }) =>
    ipcRenderer.invoke('network-probe', opts) as Promise<import('../shared/networkProbeTypes').NetworkProbeResult | null>,
  // T28 原生语音发布（DES-20261001-01 §13.4）：main 进程编排器
  // （2.2.0 删旧线：NAE 在 native-screenshare .node 内自采自发，{uid}:voice-native 独立连接发布）
  nativeVoice: {
    getStatus: () => ipcRenderer.invoke('native-voice:getStatus'),
    /** M5-1：引擎状态快照（owner/phase/activeEngine/activeSource/reason） */
    getEngineState: () => ipcRenderer.invoke('native-voice:getEngineState'),
    /** M5-1：M5-2 复用的稳定会话启动接口 */
    startNativeSession: (opts: { url: string; token: string; identity: string; deviceName?: string; renderDeviceName?: string; paused?: boolean; gain?: number; gainDb?: number; maxBitrate?: number; dtx?: boolean; queueSizeMs?: number; downlink?: boolean; aecRef?: string; videoDownlink?: boolean; e2eeKey?: string }) =>
      ipcRenderer.invoke('native-voice:startNativeSession', opts),
    /** M5-1：稳定会话停止接口（幂等） */
    stopNativeSession: () => ipcRenderer.invoke('native-voice:stopNativeSession'),
    /** M5-2 / 2.2.0 W2：失败清理（不派发 switch/stopped，保留 failed 状态；失败后停麦只收听） */
    abortSession: () => ipcRenderer.invoke('native-voice:abortSession'),
    /** M5-2 / 2.2.0 W2：nativeAudioMode 二态用户设置（off=只收听 / on=自研发麦） */
    setSwitchMode: (mode: 'off' | 'on') => ipcRenderer.invoke('native-voice:setSwitchMode', mode),
    /** M5-2 / 2.2.0 W2：应用二态迁移计划（缺省用当前解析结果） */
    applySwitchPlan: (mode?: 'off' | 'on') => ipcRenderer.invoke('native-voice:applySwitchPlan', mode),
    start: (opts: { url: string; token: string; identity: string; deviceName?: string; renderDeviceName?: string; paused?: boolean; gain?: number; gainDb?: number; maxBitrate?: number; dtx?: boolean; queueSizeMs?: number; downlink?: boolean; aecRef?: string; videoDownlink?: boolean; e2eeKey?: string }) =>
      ipcRenderer.invoke('native-voice:start', opts),
    stop: () => ipcRenderer.invoke('native-voice:stop'),
    setPaused: (paused: boolean) => ipcRenderer.invoke('native-voice:setPaused', paused),
    setGain: (gain: number) => ipcRenderer.invoke('native-voice:setGain', gain),
    /** T-AUD-02：运行中热切换 AEC 参考源（render|process-loopback|device|off） */
    setAecRef: (ref: string) => ipcRenderer.invoke('native-voice:setAecRef', ref),
    /**
     * P4-2 T-P42-02：会话内屏幕共享发布命令（NAE 语音会话同一条 LiveKit 连接承载
     * 共享轨，{uid}:share 虚身份退役）。旧 .node 无 naeShare* 导出时返回
     * { ok:false, reason:'not-supported' }，调用方回退 legacy native-screenshare:start。
     */
    shareStart: (opts: { width: number; height: number; shareAudio: boolean; excludeAppAudio?: boolean }) =>
      ipcRenderer.invoke('native-voice:shareStart', opts),
    /** 完整编排：WGC 采集 + 编码（档位参数）+ naeShareStart 发轨（任一步失败回滚） */
    shareStartWithProfile: (opts: {
      srcWidth: number; srcHeight: number
      params: { width: number; height: number; fps: number; maxBitrate?: number; contentKind?: string }
      shareAudio: boolean; excludeAppAudio?: boolean; contentAdaptive?: boolean
    }) => ipcRenderer.invoke('native-voice:shareStartWithProfile', opts),
    /** 停止共享（视频+音频+smooth 全退订；语音会话保持不断） */
    shareStop: () => ipcRenderer.invoke('native-voice:shareStop'),
    /** screen-smooth 轨发布/退订（T-P3B-08 语义；motion 编码须已开） */
    shareSetSmooth: (enabled: boolean) => ipcRenderer.invoke('native-voice:shareSetSmooth', enabled),
    /** T-P42-02：NAE 路径运行中切档（停发布→重建编码器→重发轨；语音会话不断） */
    shareSwitchProfile: (opts: {
      srcWidth: number; srcHeight: number
      params: { width: number; height: number; fps: number; maxBitrate?: number; contentKind?: string }
      shareAudio: boolean; excludeAppAudio?: boolean; contentAdaptive?: boolean
    }) => ipcRenderer.invoke('native-voice:shareSwitchProfile', opts),
    /** T-P42-02：NAE 共享统计（对齐器数据源；naeStats 直传含 share_* 字段） */
    naeShareStats: () => ipcRenderer.invoke('native-voice:naeShareStats'),
    /**
     * T-P42-03（K-P42-2 销账）：NAE 电平窗口（五总线+每用户 identity/rms/peak/db），
     * 读取即重置窗口。说话高亮数据源（renderer 轮询 users[].identity+rmsDb）。
     */
    naeLevels: () => ipcRenderer.invoke('native-voice:naeLevels'),
    /** T-P42-03（K-P42-1 销账）：按人增益（0–2.0；affected=受影响轨道数） */
    naeSetUserGain: (identity: string, gain: number) =>
      ipcRenderer.invoke('native-voice:naeSetUserGain', identity, gain),
    /** T-P42-03（K-P42-1 销账）：按人静音（affected=受影响轨道数） */
    naeSetUserMuted: (identity: string, muted: boolean) =>
      ipcRenderer.invoke('native-voice:naeSetUserMuted', identity, muted),
    /** T-P42-04：总线增益（bus=voice|music|tts|ss|sfx，0–2.0；ok=false=会话未在跑） */
    naeSetBusGain: (bus: string, gain: number) =>
      ipcRenderer.invoke('native-voice:naeSetBusGain', bus, gain),
    /** T-P42-04：总线静音（bus=voice|music|tts|ss|sfx；ok=false=会话未在跑） */
    naeSetBusMuted: (bus: string, muted: boolean) =>
      ipcRenderer.invoke('native-voice:naeSetBusMuted', bus, muted),
    onStats: (callback: (stats: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, stats: unknown) => callback(stats)
      ipcRenderer.on('native-voice:stats', handler)
      return () => ipcRenderer.removeListener('native-voice:stats', handler)
    },
    onState: (callback: (state: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: unknown) => callback(state)
      ipcRenderer.on('native-voice:state', handler)
      return () => ipcRenderer.removeListener('native-voice:state', handler)
    },
  },
  // P4-1 T-P41-04：nativeVideoV2 三态用户设置同步（main 侧裁决 video_downlink 用）
  nativeVideo: {
    /** 同步三态开关（off|shadow|on）；非法值 main 按 off 落地 */
    setSwitchMode: (mode: 'off' | 'shadow' | 'on') => ipcRenderer.invoke('native-video:setSwitchMode', mode),
    /** 读生效值（env RRT_NATIVE_VIDEO_V2 > 用户设置 > 默认 off） */
    getSwitchMode: () => ipcRenderer.invoke('native-video:getSwitchMode'),
  },
  // M7-3（task-57）：播放图状态上报/订阅 + 电源事件（M7 设计 §6.1/§7）。
  // 仅暴露只读/上报能力：main 负责合并 native-voice 引擎信息后广播，不下发命令。
  voiceGraph: {
    report: (report: {
      mode?: 'off' | 'shadow' | 'on'
      running?: boolean
      outputDeviceId?: string | null
      sinkSupported?: boolean
      backend?: 'web-graph' | 'legacy-elements'
    }) => ipcRenderer.invoke('voice-graph:report', report),
    getState: () => ipcRenderer.invoke('voice-graph:getState'),
    onState: (callback: (state: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: unknown) => callback(state)
      ipcRenderer.on('voice-graph:state', handler)
      return () => ipcRenderer.removeListener('voice-graph:state', handler)
    },
    onPower: (
      callback: (event: { type: 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen'; at: number }) => void,
    ) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        event: { type: 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen'; at: number },
      ) => callback(event)
      ipcRenderer.on('voice-graph:power', handler)
      return () => ipcRenderer.removeListener('voice-graph:power', handler)
    },
  },
  // 远程协助控制（FIX-2026-0731-01 阶段二）
  // 渲染进程通过此桥接调用主进程 nut.js 注入鼠标/键盘事件。
  // 仅在被控方授权后调用 start()，控制结束时调用 stop()。
  remoteControl: {    start: () => ipcRenderer.invoke('remote-control:start'),
    stop: () => ipcRenderer.invoke('remote-control:stop'),
    status: () => ipcRenderer.invoke('remote-control:status'),
    move: (x: number, y: number) => ipcRenderer.invoke('remote-control:move', x, y),
    button: (button: 'left' | 'right' | 'middle', isDown: boolean) =>
      ipcRenderer.invoke('remote-control:button', button, isDown),
    scroll: (deltaY: number) => ipcRenderer.invoke('remote-control:scroll', deltaY),
    keyTap: (keyCode: number) => ipcRenderer.invoke('remote-control:key-tap', keyCode),
    keyEvent: (keyCode: number, isDown: boolean) =>
      ipcRenderer.invoke('remote-control:key-event', keyCode, isDown),
    onEnded: (callback: (reason: string) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: { reason: string }) =>
        callback(payload.reason)
      ipcRenderer.on('remote-control:ended', handler)
      return () => ipcRenderer.removeListener('remote-control:ended', handler)
    },
  },
  // A6-S2 剪贴板同步（DES-20261001-01 §7.3）：Electron 内置 clipboard 的主进程原语。
  // 渲染进程不可直接访问系统剪贴板，读/写都经 IPC 到主进程执行。
  clipboard: {
    readText: () => ipcRenderer.invoke('clipboard:read-text') as Promise<string>,
    writeText: (text: string) => ipcRenderer.invoke('clipboard:write-text', text) as Promise<{ ok: boolean }>,
  },
})

// 2.2.0 删旧线：window.nativeAudio 桥（T51 audio-processor 链路）已整体移除；
// 原生音频状态/控制统一走 window.nativeVoice（native-voice:* IPC，NAE 入口）。

declare global {
  interface Window {
    electronAPI: {
      minimizeWindow: () => void
      maximizeWindow: () => void
      closeWindow: () => void
      sendNotification: (title: string, body: string) => void
      setBadgeCount: (count: number) => void
      flashFrame: (flash?: boolean) => void
      loadServers: () => Promise<{ id: string; name: string; url: string }[]>
      saveServers: (servers: { id: string; name: string; url: string }[]) => Promise<void>
      resolveServerAddress: (input: string) => Promise<{ url: string; source: 'srv' | 'direct' | 'fallback-443' | 'fallback-8080'; error?: string }>
      loadCreds: (serverUrl?: string) => Promise<Record<string, { email?: string; password?: string; token?: string; refreshToken?: string; rememberMe?: boolean; autoLogin?: boolean }>>
      saveCreds: (creds: Record<string, unknown>) => Promise<void>
      clearCreds: (serverUrl: string) => Promise<void>
      getLoginItemSettings: () => Promise<{ openAtLogin: boolean }>
      setLoginItem: (openAtLogin: boolean) => Promise<void>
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
      // EasyTier Virtual Network（DES-2026-0731-02）
      isEasyTierAvailable: () => Promise<boolean>
      /**
       * 查询连接状态。除 running/pid/virtualIp 外，可能包含链路质量字段
       * （natType/link/peers）——全部可选，EasyTier 路由/NAT 判定有已知误报
       * （issue #933/#1548），UI 按"软呈现"处理：缺失即不渲染该列。
       */
      getEasyTierStatus: () => Promise<EasyTierStatusResult>
      connectEasyTier: (config: unknown) => Promise<{ success: boolean; error?: string; alreadyRunning?: boolean; virtualIp?: string }>
      disconnectEasyTier: () => Promise<{ success: boolean; error?: string }>
      getEasyTierDiagnostics: () => Promise<string>
      /** easytier-core 意外退出广播（FIX-2026-0830-01），返回取消订阅函数 */
      onEasyTierUnexpectedExit: (callback: (info: { pid: number }) => void) => () => void
      getAppVersion: () => Promise<string>
      /** U7 界面缩放：主进程 webContents.setZoomFactor（0.5~2 之外拒绝） */
      setZoomFactor: (factor: number) => Promise<{ ok: boolean }>
      /** U11 PTT：下发/清除主进程 PTT 拦截键位；null=清除（录制期间暂停拦截） */
      setPttHotkey: (hotkey: string | null) => void
      /** U11 PTT：主进程 before-input-event 匹配后的按下/松开事件，返回退订函数 */
      onPttKey: (callback: (payload: { phase: 'down' | 'up'; code: string }) => void) => () => void
      selectDirectory: () => Promise<string | null>
      readDirectoryFiles: (dirPath: string) => Promise<{ name: string; size: number; mtime: string }[]>
      readLocalFile: (dirPath: string, fileName: string) => Promise<Uint8Array | null>
      writeFileToPath: (dirPath: string, fileName: string, data: ArrayBuffer) => Promise<boolean>
      checkForUpdates: () => Promise<unknown>
      quitAndInstall: () => Promise<void>
      onUpdateAvailable: (callback: (info: unknown) => void) => () => void
      onUpdateDownloaded: (callback: () => void) => () => void
      onUpdateError: (callback: (msg: string) => void) => () => void
      trayDiag: () => Promise<{ path: string; exists: boolean; size?: number; empty?: boolean; error?: string }>
      /** 托盘图标（单一状态）兼容桥——不再换图标，保留签名供旧调用静默通过 */
      traySetState: (state: string) => void
      /** 托盘未读开关兼容桥——单一图标设计不再显示未读角标 */
      traySetUnread: (unread: boolean) => void
      /** A4/N28 语音连接诊断（主进程 net/dgram 探测 API/信令/媒体三项） */
      voiceDiagnose: (opts: { apiBase: string; livekitUrl?: string; udpPort?: number }) => Promise<
        { key: 'api' | 'signaling' | 'media'; label: string; ok: boolean; detail?: string; latencyMs?: number | null }[]
      >
      /** §4.2.1 UDP 可达性主动探针（主进程 net/dgram；STUN 正向 + TCP 对照） */
      networkProbe: (opts: { livekitUrl?: string; udpPort?: number; tcpPort?: number }) => Promise<
        import('../shared/networkProbeTypes').NetworkProbeResult | null
      >
      nativeScreenshare: {
        getStatus: () => Promise<{ available: boolean; reason: string | null; version: string | null; encoders: string[] }>
        pushFrame: (payload: { data: ArrayBuffer; width: number; height: number; format: string; timestampUs: number }) => Promise<{ ok: boolean; frames?: number; reason?: string | null }>
        getFrameStats: () => Promise<{ ok: boolean; stats?: { frames: number; bytes: number; lastWidth: number; lastHeight: number; lastTimestampUs: number }; reason?: string | null }>
        resetFrameStats: () => Promise<{ ok: boolean }>
        benchFrameIngress: (opts: { width: number; height: number; frames: number; bytesPerPixel?: number }) => Promise<{ ok: boolean; width?: number; height?: number; frames?: number; totalMs?: number; perFrameMs?: number; reason?: string | null }>
        openFrameChannel: () => Promise<MessagePort>
        /** P4-1 T-P41-03：NAE 视频帧下行通道。resolve(请求 id)；port 经 window.postMessage('rrt:video-frame-port') 二次转移进主世界 */
        openVideoFrameChannel: () => Promise<string>
        videoFrameChannelError: (callback: (msg: string) => void) => () => void
        getCapability: () => Promise<{ ok: boolean; capability?: string; probe?: { nvenc: boolean; qsv: boolean; amf: boolean; libx264: boolean; chosen: string | null; probeChosen?: string | null; running?: boolean; fallbackReason?: string | null }; reason?: string | null }>
        startNativeShare: (opts: { srcWidth: number; srcHeight: number; url: string; token: string; room: string; identity: string; backend?: string | null; params?: { width: number; height: number; fps: number; maxBitrate?: number; contentKind?: string } | null; shareAudio?: boolean; excludeAppAudio?: boolean }) => Promise<{ ok: boolean; backend?: string; reason?: string | null }>
        stopNativeShare: () => Promise<{ ok: boolean; reason?: string | null }>
        /** T-P3A-04：运行中切档编排（stopPublish→新档位 encode→startPublish→重发音频）；T-P3A-06 contentKind 透传 */
        switchNativeShareProfile: (params: { width: number; height: number; fps: number; maxBitrate?: number; contentKind?: string; token?: string }) => Promise<{ ok: boolean; backend?: string; reason?: string | null }>
        getShareStats: () => Promise<{ ok: boolean; capture?: any; encode?: any; publish?: any; reason?: string | null }>
        /** T-P3B-07：motion 轨编码侧启停（true=生效；依赖 quality 编码在运行） */
        setMotionTrackEnabled: (enabled: boolean) => Promise<boolean>
        rendererLog: (msg: string) => void
      }
      remoteControl: {
        start: () => Promise<{ active: boolean }>
        stop: () => Promise<{ active: boolean }>
        status: () => Promise<{ active: boolean }>
        move: (x: number, y: number) => Promise<void>
        button: (button: 'left' | 'right', isDown: boolean) => Promise<void>
        scroll: (deltaY: number) => Promise<void>
        keyTap: (keyCode: number) => Promise<void>
        keyEvent: (keyCode: number, isDown: boolean) => Promise<void>
        onEnded: (callback: (reason: string) => void) => () => void
      }
      clipboard: {
        readText: () => Promise<string>
        writeText: (text: string) => Promise<{ ok: boolean }>
      }
      nativeVoice: {
        getStatus: () => Promise<{
          ok: boolean
          capability: { moduleLoadOk: boolean; captureSelfTestOk: boolean; reason: string | null; devices: { id: string; name: string; default: boolean }[] }
          state: { status: string; reason: string | null; switchOn: boolean }
          stats: Record<string, unknown>
        }>
        start: (opts: { url: string; token: string; identity: string; deviceName?: string; renderDeviceName?: string; paused?: boolean; gain?: number; gainDb?: number; maxBitrate?: number; dtx?: boolean; queueSizeMs?: number; downlink?: boolean; aecRef?: string; videoDownlink?: boolean }) => Promise<{ ok: boolean; reason?: string }>
        stop: () => Promise<{ ok: boolean }>
        setPaused: (paused: boolean) => Promise<{ ok: boolean; paused: boolean }>
        setGain: (gain: number) => Promise<{ ok: boolean }>
        /** T-P42-02：NAE 会话内共享发布命令（旧 .node 无导出时 not-supported） */
        shareStart: (opts: { width: number; height: number; shareAudio: boolean; excludeAppAudio?: boolean }) =>
          Promise<{ ok: boolean; reason?: string | null }>
        shareStartWithProfile: (opts: {
          srcWidth: number; srcHeight: number
          params: { width: number; height: number; fps: number; maxBitrate?: number; contentKind?: string }
          shareAudio: boolean; excludeAppAudio?: boolean; contentAdaptive?: boolean
        }) => Promise<{ ok: boolean; backend?: string; reason?: string | null }>
        shareStop: () => Promise<{ ok: boolean; reason?: string | null }>
        shareSetSmooth: (enabled: boolean) => Promise<{ ok: boolean; reason?: string | null }>
        /** T-P42-02：NAE 路径运行中切档（语音会话不断） */
        shareSwitchProfile: (opts: {
          srcWidth: number; srcHeight: number
          params: { width: number; height: number; fps: number; maxBitrate?: number; contentKind?: string }
          shareAudio: boolean; excludeAppAudio?: boolean; contentAdaptive?: boolean
        }) => Promise<{ ok: boolean; backend?: string; reason?: string | null }>
        /** T-P42-02：NAE 共享统计（naeStats 直传，share_* 字段 camelCase） */
        naeShareStats: () => Promise<{ ok: boolean; stats?: Record<string, unknown> | null; reason?: string | null }>
        onStats: (callback: (stats: unknown) => void) => () => void
        onState: (callback: (state: unknown) => void) => () => void
      }
      /** P4-1 T-P41-04：nativeVideoV2 三态开关同步（main 裁决 video_downlink 用） */
      nativeVideo: {
        setSwitchMode: (mode: 'off' | 'shadow' | 'on') => Promise<{ ok: boolean; mode: 'off' | 'shadow' | 'on' }>
        getSwitchMode: () => Promise<{ ok: boolean; mode: 'off' | 'shadow' | 'on' }>
      }
    }
  }
}

/**
 * EasyTier 连接状态（getEasyTierStatus 返回值）。
 * 链路质量字段（natType/link/peers）全部可选，"软呈现"。
 */
export interface EasyTierStatusResult {
  running: boolean
  pid?: number
  virtualIp?: string
  error?: string
  /** 本机 NAT 类型（UDP），如 'PortRestricted'/'Symmetric'，可能缺失 */
  natType?: string
  /** 本机链路质量摘要（NAT + 速率 + 在线 peer 数），可能缺失 */
  link?: {
    natType?: string
    tcpNatType?: string
    rxBps?: number
    txBps?: number
    peerCount?: number
  }
  /** 各 peer 的链路质量（延迟/丢包/直连中转/NAT/速率），可能缺失 */
  peers?: Array<{
    peerId?: number
    hostname?: string
    ip?: string
    /** 延迟（毫秒） */
    latMs?: number
    /** 丢包率（0~1 小数） */
    lossRate?: number
    /** 路由开销：1=直连，>1=中转跳数 */
    cost?: number
    /** 直连/中转判定：'p2p' 或 'relay(n)' */
    tunnelProto?: string
    natType?: string
    /** 接收速率（字节/秒，两次采样差值，首次查询可能缺失） */
    rxBps?: number
    /** 发送速率（字节/秒） */
    txBps?: number
    rxBytes?: number
    txBytes?: number
  }>
}

// 2.2.0 删旧线：NativeAudioProcessorConfig / NativeAudioStats / NativeAudioAPI
// 与 window.nativeAudio 桥一并移除（audio-processor 链路下线）。
