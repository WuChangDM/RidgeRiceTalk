import { useState, useEffect, useRef, useCallback } from 'react'
import { useAuthStore } from '@stores/auth/authStore'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMessageStore } from '@stores/message/messageStore'
import { useVoiceStore } from '@stores/voice/voiceStore'
import { useUIStore } from '@stores/ui/uiStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useTypingStore } from '@stores/typing/typingStore'
import { useServerStore } from '@stores/server/serverStore'
import { useMinigameStore } from '@stores/minigame/minigameStore'
import { useVoiceTransportStore, setVoiceTransportToastSink, runTransportProbe, probeIntervalMs } from '@stores/voice/transportStore'
import type { VoiceRoomLike } from '@lib/voiceTransport'
import { refreshMinigameState, parseStatePayload } from '@stores/minigame/authoritative'
import { createSilentReloginGuard } from '@lib/silentRelogin'
import { handleChannelDeletedEvent } from '@lib/channelDeletedHandler'
import { useBotStore } from '@stores/bot/botStore'
import { useScheduleStore } from '@stores/schedule/scheduleStore'
import { useEmojiStore } from '@stores/emoji/emojiStore'
import {
  setApiBase,
  createWS,
  getServerInfo,
  apiPut,
  getApiBase,
  resolveServerBaseUrl,
  // B1-3（N37）：WS 实时消息路径与 REST 同源归一化（附件 URL 拼 base+token）
  normalizeMessage,
  // B1-1（NJ-7）：过期原因 → 区分文案
  describeAuthExpiredReason,
  // B1-2①：WS 建连前 token 保鲜
  ensureFreshTokenForWS,
  type RefreshFailureReason,
} from '@shared/api-core'
import {
  shouldNotifyChannelMessage,
  shouldNotifyMention,
  hasMentionForUser,
  previewForNotification,
  isChannelMuted,
  computeBadgeCount,
  loadNotifySettings,
  NOTIFY_SETTINGS_CHANGED_EVENT,
} from './lib/notificationPolicy'
import { useMuteStore } from '@stores/channel/muteStore'
// DES-20261007-01 事件提示音（客户端内置音效：@ 提及等，本地播放）
import { playEventSound } from './lib/eventSounds'
import { syncBotChannelSubscription } from './lib/botSubscription'
import { isServerConfigUpdated, createDebouncedRefresher } from './lib/configRefresh'
// U7 界面外观：启动恢复缩放/字号/密度（持久化与应用逻辑在 lib）
import { applyAppearanceSettings, loadAppearanceSettings } from './lib/appearanceSettings'
// A9 二期 C-08：WS 线程未读事件本身即「服务端支持线程未读」的能力证据
import { noteThreadUnreadSupported } from './lib/threadUnreadCapability'
import { ExternalLink, WifiOff } from 'lucide-react'
import TitleBar from '@components/TitleBar'
import { UiDialog } from '@components/ui/UiDialog'
// U20：应用内确认对话框宿主（替代散落的原生 window.confirm），App 层挂载一次覆盖全部视图
import { ConfirmHost } from '@components/ui/ConfirmDialog'
// U20 遗留（M1 顺手批）：应用内输入对话框宿主（替代散落的原生 window.prompt）
import { InputHost } from '@components/ui/InputDialog'
// T-P42-05（DES-20261124-01 §4）：加密房口令输入宿主（joinVoice 弹口令/口令不符重弹；
// 取消=不入房。App 层挂载一次，与 ConfirmHost/InputHost 并列）
import UpdateNotification from '@components/UpdateNotification'
import LoadingScreen from '@components/LoadingScreen'
import AuthScreen from '@pages/Auth/AuthScreen'
import MainLayout from '@pages/MainLayout/MainLayout'
import ServerSelectScreen from '@components/ServerSelectScreen'

// 订阅 / 取消订阅小游戏房间（服务端按 sessionId 路由房间广播）。
function sendRoomSubscription(type: 'subscribe_room' | 'unsubscribe_room', sessionId: string) {
  const sendWS = (window as any).rrtSendWS as ((msg: any) => void) | undefined
  if (!sendWS || !sessionId) return
  sendWS({ type, payload: { sessionId } })
}

/**
 * B1-2：WS 断线重连成功（onopen）后的统一补订/重拉事件。
 * 文字频道（N19 全量补订）、语音频道、bot 频道、小游戏房间订阅由 App onopen 直接处理；
 * 面板自持状态的两类订阅——白板协作（subscribe_whiteboard）与共享文档协同
 * （subscribe doc_<id>）——由面板监听本事件自行重订 + 重拉数据（断线期间他人
 * 的笔画/编辑广播已丢，重拉才能补齐）。
 */
export { WS_RESUBSCRIBE_EVENT } from './lib/wsResubscribe'
import { WS_RESUBSCRIBE_EVENT } from './lib/wsResubscribe'
import { MINIGAME_CONTROL_EVENT } from './lib/minigameControls'

export default function App() {
  const [view, setView] = useState<'loading' | 'server-select' | 'server-not-ready' | 'auth' | 'main'>('loading')
  const [currentServer, setCurrentServer] = useState<{ id: string; name: string; url: string } | null>(null)
  const [moduleDisabledBanner, setModuleDisabledBanner] = useState<{ name: string; countdown: number } | null>(null)
  const moduleTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // 虚拟局域网意外断开提醒（FIX-2026-0830-01）
  const [vnetDisconnectAlert, setVnetDisconnectAlert] = useState<{ pid: number } | null>(null)
  // ISSUE-081: server-info 下发的 serverUrl 与用户输入协议不一致时的提示；以及经校验后实际生效的地址
  const [serverUrlMismatch, setServerUrlMismatch] = useState<{ userUrl: string; reportedUrl: string; ignored: boolean } | null>(null)
  const [effectiveServerUrl, setEffectiveServerUrl] = useState<string | null>(null)

  const { user, isAuthenticated, autoLogin, login, logout, theme } = useAuthStore()
  const { fetchChannels } = useChannelStore()
  const activeChannelId = useChannelStore((s) => s.activeChannelId)
  // N19：订阅 effect 需要全量频道列表（新频道创建/列表刷新后自动补订）
  const channels = useChannelStore((s) => s.channels)
  const { addMessage, setUnread, bumpUnread, clearUnread, setFirstUnreadId, clearFirstUnreadAnchor } = useMessageStore()
  const unreadMap = useMessageStore((s) => s.unreadMap)
  const mutes = useMuteStore((s) => s.mutes)
  const { voiceChannelId, leaveVoice, handleScreenshareState } = useVoiceStore()
  const wsConnected = useUIStore((s) => s.wsConnected)
  // DES-20261007-01：连接状态明细（offline 判定用——offline 态托盘显示离线图标）
  const wsStatus = useUIStore((s) => s.wsStatus)
  // A1：立即重连请求 nonce——ConnectionBanner 按钮 → uiStore.requestReconnectNow → 此处消费
  const reconnectNonce = useUIStore((s) => s.reconnectNonce)
  const { setWsStatus, setReconnectAttempt, resetConnectionState, requestReconnectNow, addToast } = useUIStore()
  // DES-20261202-01 §二：功能模块开关——挂载时从 localStorage 填充（null→全量，
  // 侧栏/FeaturePanel 即时响应；只跑一次，幂等）。
  const initFeatureModules = useUIStore((s) => s.initFeatureModules)
  useEffect(() => { initFeatureModules() }, [initFeatureModules])
  const { fetchMembers, updateMemberStatus } = usePresenceStore()
  const { info: serverInfo, setInfo: setServerInfo, reset: resetServerInfo } = useServerStore()
  const botChannelId = useBotStore((s) => s.botChannelId)

  const wsRef = useRef<WebSocket | null>(null)
  const wsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const wsPingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const wsPongTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // AUTH-1-A（1.9.4）：会话过期时先用「记住的密码」静默重登，避免直接踢回登录页。
  // 「限流 + 读凭据 + login」收在 `@lib/silentRelogin`（10 分钟内最多 2 次），便于单测。
  const silentReloginGuardRef = useRef(createSilentReloginGuard())
  // A1：connect 桥接引用——「立即重连」nonce 监听 effect（本 effect 之外）经此调用
  const connectRef = useRef<(() => void) | null>(null)
  const heartbeatIntervalRef = useRef(30000)
  const wsSubscribedVoiceChannelRef = useRef<string | null>(null)
  // T9+N19：已订阅的文字频道集合。订阅与连接绑定（onopen 清空后由订阅 effect 全量补订），
  // 连接存续期间只增不减——切换频道不退订，后台频道才能持续收到实时消息驱动未读/通知。
  const wsSubscribedTextChannelsRef = useRef<Set<string>>(new Set())
  const wsBotChannelRef = useRef<string | null>(null)
  const currentServerRef = useRef(currentServer)
  currentServerRef.current = currentServer

  // T4/N6 通知判定上下文：
  //   * windowFocusedRef —— Electron renderer 的 window focus/blur 即窗口激活状态；
  //   * notifySettingsRef —— 全局通知偏好快照（SettingsModal 保存时广播刷新）。
  // 放 ref 而非 state：WS onmessage 高频路径不需要因它们触发重渲染。
  const windowFocusedRef = useRef(true)
  const notifySettingsRef = useRef(loadNotifySettings())
  // A3/N29：server_config_updated 广播 → 防抖 500ms 刷新 server-info（管理端批量改配置会连发多条）。
  // useRef 持有防抖器避免 WS onmessage 闭包捕获陈旧实例；卸载时 cancel 防泄漏。
  const serverConfigRefreshRef = useRef(
    createDebouncedRefresher(() => {
      useServerStore.getState().refreshServerInfo()
    }, 500)
  )
  useEffect(() => () => serverConfigRefreshRef.current.cancel(), [])
  useEffect(() => {
    const onFocus = () => { windowFocusedRef.current = true }
    const onBlur = () => { windowFocusedRef.current = false }
    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    windowFocusedRef.current = document.hasFocus()
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
    }
  }, [])
  useEffect(() => {
    const onPrefChange = (e: Event) => {
      const detail = (e as CustomEvent).detail
      if (detail?.notifyMode) notifySettingsRef.current = { notifyMode: detail.notifyMode }
    }
    window.addEventListener(NOTIFY_SETTINGS_CHANGED_EVENT, onPrefChange)
    return () => window.removeEventListener(NOTIFY_SETTINGS_CHANGED_EVENT, onPrefChange)
  }, [])

  // T4/S-1：进入主界面后拉取频道静音清单（缓存已先读，失败静默——判定按未静音兜底）
  useEffect(() => {
    if (view !== 'main') return
    useMuteStore.getState().fetchMutes().catch(() => {})
  }, [view])

  // B7：进入主界面拉取本空间自定义表情（picker 页签 + `:name:` 渲染桥接的数据源；
  // 增删由 emoji_created/emoji_deleted 广播驱动刷新，此处只在进主界面时拉一次）
  useEffect(() => {
    if (view !== 'main' || !isAuthenticated) return
    useEmojiStore.getState().loadEmojis().catch(() => {})
  }, [view, isAuthenticated])

  // V-01（P0）：订阅主进程原生音频状态/统计。main `nativeVoice.ts` healthCheck 在采集
  // 线程停止 / 发布断连时 dispatch runtimeFailure，经 `native-voice:state` 推送；此前
  // 渲染层零订阅 → 通话中麦克风静默中断且设置页仍显示「已生效」。进入主界面后注册一次
  // （store 内幂等），由 voiceStore 负责 toast + 恢复 WebRTC 轨 + 置 fallback。
  useEffect(() => {
    if (view !== 'main' || !isAuthenticated) return
    return useVoiceStore.getState().initNativeVoiceBridge()
  }, [view, isAuthenticated])

  // §4.2.1 UDP 通道状态机（2.2.0，m02243）：应用级监控，与视图解耦。
  // 会话内每 30s + 连接/重连事件读 ICE selected pair（权威三态）；
  // 无会话时按 5min 周期（RRT_UDP_PROBE_INTERVAL_MS 可配）跑主进程正向探针。
  // 状态只有变化才 toast（transportStore 状态机保证），toast sink 接到 uiStore。
  useEffect(() => {
    if (view !== 'main' || !isAuthenticated) return
    setVoiceTransportToastSink((t) => {
      useUIStore.getState().addToast({ type: t.type, title: t.title, content: t.content, duration: 6000 })
    })
    const cleanupEvents: Array<() => void> = []

    // ① 会话内 ICE 轮询（30s；加入语音房间时立即补一次）
    let iceTimer: ReturnType<typeof setInterval> | null = null
    let inVoice = false
    const syncIceTimer = () => {
      const nowInVoice = !!useVoiceStore.getState().room
      if (nowInVoice === inVoice) return
      inVoice = nowInVoice
      if (iceTimer) { clearInterval(iceTimer); iceTimer = null }
      if (!inVoice) return
      void useVoiceTransportStore.getState().observeRoom(useVoiceStore.getState().room as unknown as VoiceRoomLike)
      iceTimer = setInterval(() => {
        void useVoiceTransportStore.getState().observeRoom(useVoiceStore.getState().room as unknown as VoiceRoomLike)
      }, 30_000)
    }
    syncIceTimer()
    // 测试环境可能 mock 掉 zustand subscribe（不返回退订函数）——防御性包装
    const rawUnsub = useVoiceStore.subscribe(syncIceTimer)
    const unsubVoice = typeof rawUnsub === 'function' ? rawUnsub : () => {}

    // ② 无会话时主动探针（周期 + 触发即探）
    let probeTimer: ReturnType<typeof setInterval> | null = null
    const runProbe = () => {
      const info = useServerStore.getState().info
      void runTransportProbe(info?.livekitUrl ?? null, info?.mediaUdpPort ?? null)
        .then((r) => useVoiceTransportStore.getState().applyProbe(r))
    }
    probeTimer = setInterval(runProbe, probeIntervalMs())
    runProbe() // 启动即探一次

    // ③ 网络状态变化事件 → 立即补探（online/offline，浏览器原生事件）
    const onOnline = () => runProbe()
    window.addEventListener('online', onOnline)
    cleanupEvents.push(() => window.removeEventListener('online', onOnline))

    return () => {
      unsubVoice()
      if (iceTimer) clearInterval(iceTimer)
      if (probeTimer) clearInterval(probeTimer)
      for (const off of cleanupEvents) off()
      setVoiceTransportToastSink(null)
    }
  }, [view, isAuthenticated])

  // T6-C1：小游戏「在线心跳」挂在应用级，与面板视图/挂载完全解耦。
  // 服务端 1v1 断线判负宽限期 60s（server/features/minigames/forfeit.go:23），
  // 心跳载体 = GetState（server/features/minigames/handler.go:887-897，拉状态即心跳，
  // 服务端 15s 节流写回）。旧实现只在 MinigamesPanel 且 view==='rooms' 时轮询，于是：
  //   * 真正下棋时 view==='game' → 完全没有心跳，长思考 >60s 被判负；
  //   * 切走小游戏面板（组件卸载）/窗口最小化 → 同样没有心跳，被判负。
  // 这里用 store 订阅而非 render 期 selector：避免每次会话变化都让 App 重渲染；
  // 只有「进入一局 playing 会话」时才挂 10s 定时器（10s ≪ 60s 宽限，且心跳写回有节流）。
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null
    let currentId: string | null = null
    const sync = () => {
      const session = useMinigameStore.getState().currentSession
      const id = session && session.status === 'playing' ? session.sessionId : null
      if (id === currentId) return
      currentId = id
      if (timer) {
        clearInterval(timer)
        timer = null
      }
      if (!id) return
      void refreshMinigameState(id)
      timer = setInterval(() => { void refreshMinigameState(id) }, 10000)
    }
    sync()
    const unsubscribe = useMinigameStore.subscribe(sync)
    return () => {
      unsubscribe()
      if (timer) clearInterval(timer)
    }
  }, [])

  // B7：登出/token 失效（isAuthenticated→false）时统一 revoke 表情 objectURL 并清列表，
  // 防止上一会话的 blob 跨登录态泄漏；切服（auth 态可能不变）由 handleSelectServer 单独 reset
  useEffect(() => {
    if (!isAuthenticated) useEmojiStore.getState().reset()
  }, [isAuthenticated])

  // T4/N7：进入频道即本地清除该频道未读红点。服务端 mark-read（T5 已接入 ChannelPanel：
  // 进入频道定位点 / 滚动到底部时上报）广播的 unread_count_changed 会经下方分支再次
  // setUnread(0)，两条路径都收敛到同一份 unreadMap。
  useEffect(() => {
    if (activeChannelId) clearUnread(activeChannelId)
  }, [activeChannelId, clearUnread])

  // T4/N7：任务栏徽标 = 未静音、非当前频道的未读总数（mention 不双计）。
  // Windows 无数字徽标能力，主进程用 overlay 红点 + 托盘 tooltip 呈现（见 main.ts）。
  // DES-20261007-01：同一份未读总数同步驱动托盘 unread 图标（主进程仅在 online 态显示，
  // voice 优先；此处只下发布尔，换挡逻辑在 main.ts resolveTrayIconKey）。
  useEffect(() => {
    const total = computeBadgeCount(unreadMap, mutes, activeChannelId)
    try { window.electronAPI?.setBadgeCount?.(total) } catch { /* 桥接缺失时静默 */ }
    try { window.electronAPI?.traySetUnread?.(total > 0) } catch { /* 桥接缺失时静默 */ }
  }, [unreadMap, mutes, activeChannelId])

  // DES-20261007-01 托盘 offline 态：未登录（登录页/服务器选择页）或 WS 断连时下发 offline，
  // 恢复时回 online（若此时仍在语音中则直接恢复语音态，避免把 voiceStore 下发的语音图标冲掉）。
  // 渲染层驱动、主进程被动接收（与语音态同一状态机：主进程里 voice > unread > online/offline）。
  useEffect(() => {
    if (view !== 'main' || !isAuthenticated || wsStatus === 'offline') {
      try { window.electronAPI?.traySetState?.('offline') } catch { /* 桥接缺失时静默 */ }
      return
    }
    const v = useVoiceStore.getState()
    const state = v.isInVoiceRoom && v.status === 'connected' ? (v.muted ? 'voice-muted' : 'voice') : 'online'
    try { window.electronAPI?.traySetState?.(state) } catch { /* 桥接缺失时静默 */ }
  }, [view, isAuthenticated, wsStatus])

  // Load servers from disk
  useEffect(() => {
    const load = async () => {
      try {
        const saved = await window.electronAPI?.loadServers?.()
        if (saved?.length) {
          setCurrentServer(saved[0])
        } else {
          setView('server-select')
        }
      } catch {
        setView('server-select')
      }
    }
    load()
  }, [])

  // Check server info then auto-login when server selected
  useEffect(() => {
    if (!currentServer || view !== 'loading') return
    const attempt = async () => {
      try {
        setApiBase(currentServer.url)
        const info = await getServerInfo()
        // 兼容两种响应格式：{ data: {...} }（标准包裹）或扁平结构 {...}（server-info 直接返回字段）
        const data = (info?.data as any) || (info as any)
        setServerInfo(data || null)

        if (!data?.initialized) {
          setView('server-not-ready')
          return
        }

        // ISSUE-081: 不得盲信 server-info 下发的 serverUrl。服务端地址由 state 的
        // useHttps 开关决定，可能与实际 TLS 终止协议不一致（典型：https 部署但
        // useHttps=false → http://…:443，nginx 对明文请求返回 400）。协议不一致时
        // 先探测下发地址可达性：不可达则保留用户输入并给出协议不匹配提示，避免静默降级。
        let effectiveUrl = currentServer.url
        if (data?.serverUrl && data.serverUrl !== currentServer.url) {
          const resolved = await resolveServerBaseUrl(data.serverUrl)
          if (resolved) {
            setApiBase(resolved)
            effectiveUrl = resolved
            if (resolved !== data.serverUrl) {
              // 下发地址与用户输入协议不一致且不可达 → 已忽略下发地址
              setServerUrlMismatch({ userUrl: resolved, reportedUrl: data.serverUrl, ignored: true })
            }
          } else {
            // 下发地址与用户输入均不可达：保留用户输入并提示，由用户核对协议
            setServerUrlMismatch({ userUrl: currentServer.url, reportedUrl: data.serverUrl, ignored: false })
          }
        }
        setEffectiveServerUrl(effectiveUrl)

        if (data?.clientAccessEnabled === false) {
          // Show server-select with an alert would require more state; for now go to auth where login will fail with clear message
          setView('auth')
          return
        }

        const success = await autoLogin(effectiveUrl)
        if (success) {
          await fetchChannels()
          await fetchMembers()
          setView('main')
        } else {
          setView('auth')
        }
      } catch (err: any) {
        console.error('Server info check failed:', err)
        setView('server-select')
      }
    }
    attempt()
  }, [currentServer])

  // Theme sync
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
  }, [theme])

  // Token 过期自动登出：api-core 在 token 失效且刷新失败时派发 rrt:auth-expired 事件，
  // 此处监听并跳转到登录页，避免用户停留在主界面导致后续 API 全部失败。
  // B1-1（NJ-7）：detail.reason 区分「登录已过期」与「会话已失效（可能被其他设备
  // 下线/改密码）」，弹 toast 说明原因后回登录页。
  useEffect(() => {
    const handleAuthExpired = async (e?: Event) => {
      const reason = ((e as CustomEvent)?.detail?.reason || 'revoked') as RefreshFailureReason
      // AUTH-1-A：access/refresh 都无法续期时，先用「记住的密码」静默重登一次；
      // 成功则用户无感继续（常见于 owner/admin 会话 15 分钟 TTL 到点）。
      // 限流/无凭据/login 失败都在 guard 内返回 false → 落回原有登出流程。
      const serverUrl = effectiveServerUrl || currentServerRef.current?.url || ''
      const relogged = await silentReloginGuardRef.current.attempt(serverUrl, {
        loadCreds: async () =>
          ((await window.electronAPI?.loadCreds?.()) || {}) as Record<
            string,
            { email?: string; password?: string } | undefined
          >,
        login,
      })
      if (relogged) {
        await fetchChannels()
        await fetchMembers()
        // 重登后旧 WS 已被服务端按过期 token 断开且不会自动重跑 effect → 显式请求重连。
        requestReconnectNow()
        return
      }
      addToast({ type: 'error', title: describeAuthExpiredReason(reason), duration: 5000 })
      leaveVoice()
      logout()
      resetServerInfo()
      if (wsRef.current) { try { wsRef.current.close() } catch {} wsRef.current = null }
      setView('auth')
    }
    window.addEventListener('rrt:auth-expired', handleAuthExpired as EventListener)
    return () => window.removeEventListener('rrt:auth-expired', handleAuthExpired as EventListener)
  }, [logout, leaveVoice, resetServerInfo, addToast, effectiveServerUrl, login, fetchChannels, fetchMembers, requestReconnectNow])

  // WebSocket connection
  useEffect(() => {
    if (!isAuthenticated || !currentServer) return
    if (wsRef.current) { try { wsRef.current.close() } catch {} }
    // A1：新会话（登录/切服重跑 effect）复位状态机——connecting + everConnected=false，
    // 避免上一会话的「曾连上」状态残留导致首连前闪断线横幅。
    resetConnectionState()

    // B1-2①：重连建连前保证 token 新鲜。服务端对过期/版本不匹配的 token 在 WS
    // 握手阶段直接 401 拒绝（server routes.go），此前客户端拿 localStorage 旧 token
    // 反复重连形成死循环——期间所有实时事件（小游戏房间/远程协助/表情与配置广播）
    // 全断，且 onopen 的补订逻辑永远没有机会执行（NJ-12/NJ-17 的共同根因）。
    // 刷新失败（会话被撤销/refresh token 也过期）→ 派发带原因的 auth-expired 走
    // 登出流程，不再空转重试。
    const connect = () => {
      ensureFreshTokenForWS()
        .catch((err: any) => {
          // task-46③：网络类失败（离线/5xx/超时）不得登出——按 WS 指数退避继续重连，
          // 等网络恢复后由 refresh 单飞补刷；仅凭证失效才派发 auth-expired 走登出。
          if (err?.retryable) {
            scheduleReconnect()
            return null
          }
          const reason: RefreshFailureReason = err?.reason || 'revoked'
          window.dispatchEvent(new CustomEvent('rrt:auth-expired', { detail: { reason } }))
          return null
        })
        .then((token) => {
          if (!token) return
          openSocket()
        })
    }

    const openSocket = () => {
      const ws = createWS('/ws')
      wsRef.current = ws
      // Expose a global helper so feature panels can send WebSocket messages
      ;(window as any).rrtSendWS = (msg: any) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(msg))
        }
      }

      const startHeartbeat = (interval: number) => {
        if (wsPingTimerRef.current) clearInterval(wsPingTimerRef.current)
        if (wsPongTimerRef.current) clearTimeout(wsPongTimerRef.current)
        wsPingTimerRef.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }))
          }
        }, interval)
        wsPongTimerRef.current = setTimeout(() => {
          try { ws.close() } catch {}
        }, 60000)
      }

      const clearHeartbeat = () => {
        if (wsPingTimerRef.current) { clearInterval(wsPingTimerRef.current); wsPingTimerRef.current = null }
        if (wsPongTimerRef.current) { clearTimeout(wsPongTimerRef.current); wsPongTimerRef.current = null }
      }

      ws.onopen = () => {
        // A1：曾连上后掉线（reconnecting/offline）又拨通 → 绿 toast「连接已恢复」；
        // 首次连上只置 online（everConnected 由 setWsStatus 标记），不弹 toast 不闪横幅。
        const prev = useUIStore.getState()
        const wasDisconnected = prev.everConnected && (prev.wsStatus === 'reconnecting' || prev.wsStatus === 'offline')
        setWsStatus('online')
        if (wasDisconnected) {
          addToast({ type: 'success', title: '连接已恢复' })
        }
        // Broadcast own online status via WebSocket
        const currentUser = useAuthStore.getState().user
        if (currentUser?.id) {
          ws.send(JSON.stringify({
            type: 'presence_update',
            payload: { status: 'online', customStatus: currentUser.customStatus || '' }
          }))
        }
        if (voiceChannelId) {
          ws.send(JSON.stringify({ type: 'subscribe', payload: { channelId: voiceChannelId } }))
          wsSubscribedVoiceChannelRef.current = voiceChannelId
        }
        // 新连接不能沿用旧连接的订阅引用；每次 onopen 都按当前 store 补订阅。
        wsBotChannelRef.current = null
        // 文字频道订阅同样绑定连接：清空集合，由订阅 effect（channels×wsConnected）全量补订（N19）。
        wsSubscribedTextChannelsRef.current = new Set()
        syncBotChannelSubscription(ws, useBotStore.getState().botChannelId, wsBotChannelRef)
        // 小游戏房间订阅同样绑定在连接上：掉线重连后若不补订阅，
        // 该玩家整局都收不到对手的动作广播（棋盘/局面会一直冻结）。
        const minigameSessionId = useMinigameStore.getState().currentSession?.sessionId
        if (minigameSessionId) sendRoomSubscription('subscribe_room', minigameSessionId)
        // B1-2：重连后统一恢复各订阅面的会话内状态——
        //   ①小游戏拉权威 state（断线期间对局推进/成员进出不丢）；
        //   ②表情列表重拉（断线期间的 emoji_created/deleted 广播丢失兜底，NJ-8 族）；
        //   ③面板自持订阅（白板协作 subscribe_whiteboard / 文档协同 subscribe doc_）
        //     经事件让面板自行重订 + 重拉数据（其广播按白板/文档订阅路由，断线期丢失）。
        useMinigameStore.getState().resubscribe()
        useEmojiStore.getState().resubscribe()
        window.dispatchEvent(new CustomEvent(WS_RESUBSCRIBE_EVENT))
        // task-51（M5 D3）：主 WS 恢复连通能力时唤醒语音自动回房控制器。
        // 与浏览器 `online` 事件互补：部分网络恢复（如代理中断）不触发 navigator.onLine，
        // 但主 WS 重连成功即证明到服务端链路已恢复，应立刻重试语音（不等下一次退避）。
        window.dispatchEvent(new CustomEvent('rrt:ws-online'))
        startHeartbeat(heartbeatIntervalRef.current)
      }

      ws.onmessage = (event: MessageEvent) => {
        try {
          const data = JSON.parse(event.data)
          if (data.type === 'welcome' && typeof data.heartbeatInterval === 'number') {
            heartbeatIntervalRef.current = data.heartbeatInterval
            startHeartbeat(data.heartbeatInterval)
          } else if (data.type === 'pong') {
            if (wsPongTimerRef.current) clearTimeout(wsPongTimerRef.current)
            wsPongTimerRef.current = setTimeout(() => {
              try { ws.close() } catch {}
            }, 60000)
          } else if (data.type === 'channel_message' || data.type === 'message') {
            // 服务端 message/handler.go 广播的 type 是 "message"；"channel_message" 为历史别名
            // （修复前客户端只监听别名、服务端只发真名，OS 通知与实时 addMessage 实际都未生效）。
            // B1-3（N37/NJ-9）：WS payload 与 REST 同源归一化——服务端广播的附件是
            // 相对路径（/api/channel-files/...），此前未拼 base+access_token，file://
            // 上下文 <img>/<video> 加载不到 → 实时消息附件碎图（REST 拉取的历史消息正常）。
            // addMessage 内部合并逻辑幂等，二次 normalize 无副作用。
            const msg = normalizeMessage(data.payload)
            addMessage(msg)
            if (msg.userId !== useAuthStore.getState().user?.id) {
              const channelId = msg.channelId || msg.channel_id
              const isMention = hasMentionForUser(msg.content, useAuthStore.getState().user?.id)
              // DES-20261007-01 事件提示音：被 @ 提及（本地判定通道）。与下方 OS 通知并存：
              // 提示音只看提及事实，不受窗口聚焦/频道静音/通知偏好压制（@ 的高优属性）；
              // 下方 mention_notification 广播通道也会触发同一音效，eventSounds 内部 1.5s 去重防双响。
              if (isMention) playEventSound('mention')
              // N7：非当前频道的消息本地推导未读；当前频道的未读由视图清除 effect 即时清零。
              // onmessage 闭包跨频道切换长期存活，activeChannelId 必须从 store 实时读，
              // 不能用组件 state（会捕获连接建立时的旧值）。
              const currentActive = useChannelStore.getState().activeChannelId
              if (channelId && channelId !== currentActive) {
                bumpUnread(channelId, { mention: isMention })
              }
              // N6：OS 通知策略——窗口聚焦不弹；频道静音不弹（含提及）；偏好「仅提及」时普通消息不弹
              if (channelId && shouldNotifyChannelMessage({
                isSelf: false,
                windowFocused: windowFocusedRef.current,
                preference: notifySettingsRef.current.notifyMode,
                channelMuted: isChannelMuted(useMuteStore.getState().mutes, channelId),
                isMention,
              })) {
                const author = msg.displayName || msg.userName || msg.username || '有人'
                window.electronAPI?.sendNotification?.('RidgeRiceTalk', `${author}: ${previewForNotification(msg.content)}`)
              }
            }
          } else if (data.type === 'voice_room_update') {
            // handled by voice store polling
          } else if (data.type === 'presence_update') {
            const p = data.payload
            updateMemberStatus(p.userId, p.status, p.customStatus)
          } else if (data.type === 'typing') {
            // T9：输入中指示器——服务端按频道订阅者定向转发（hub.go case "typing"）。
            // 自己的事件不显示；服务端无停止事件，指示器靠 store 5s 超时自然消失。
            const p = data.payload || {}
            const channelId = p.channelId || p.channel_id
            const userId = p.userId || p.user_id
            const selfId = useAuthStore.getState().user?.id
            if (channelId && userId && userId !== selfId) {
              useTypingStore.getState().markTyping(channelId, userId, Date.now())
            }
          } else if (data.type === 'voice_participant_joined') {
            const p = data.payload
            useVoiceStore.getState().addParticipant(p.channelId || p.channel_id, {
              userId: p.userId || p.user_id,
              username: p.username || p.displayName || '未知用户',
              displayName: p.displayName || '',
              avatarUrl: p.avatar || p.avatarUrl,
              speaking: false,
              muted: false,
              deafened: false,
              isScreenSharing: false,
            })
          } else if (data.type === 'voice_participant_left') {
            const p = data.payload
            useVoiceStore.getState().removeParticipant(p.channelId || p.channel_id, p.userId || p.user_id)
          } else if (data.type === 'voice_participants_updated') {
            // Authoritative full list snapshot from the server. Replace local
            // state to ensure consistency with the DB regardless of any
            // dropped or out-of-order join/leave events.
            const p = data.payload
            const list = Array.isArray(p?.participants) ? p.participants : []
            useVoiceStore.getState().setParticipants(
              p.channelId,
              list.map((u: any) => ({
                userId: u.userId,
                username: u.username || u.displayName || '未知用户',
                displayName: u.displayName || '',
                avatarUrl: u.avatar,
                speaking: u.isSpeaking,
                muted: u.isMuted,
                deafened: false,
                isScreenSharing: u.isScreenSharing,
                joinSoundId: u.joinSoundId,
                leaveSoundId: u.leaveSoundId,
              })),
            )
            // H3（task-186）：全量快照里自己那条的 isMuted 与本地不一致 → 管理员静音。
            // 判据在 @lib/voiceAdminState.shouldFlagAdminMuted（本地没静音 + 服务端说静音才翻转）。
            const selfId = useAuthStore.getState().user?.id
            if (selfId) {
              const selfRow = list.find((u: any) => u.userId === selfId)
              if (selfRow) useVoiceStore.getState().noteAdminMuted(!!selfRow.isMuted)
            }
          } else if (data.type === 'channel_deleted') {
            // H3（task-186）：服务端删频道后广播 {channelId,spaceId,name,type}（commit 101c9e1）。
            // 编排在 @lib/channelDeletedHandler：移除列表项 → 清消息缓存 → 若正在该频道语音则 leaveVoice
            // → 切到列表首项 → toast。未知/重复事件幂等返回（广播可能重复或本地已自行删除）。
            handleChannelDeletedEvent(data.payload || {})
          } else if (data.type === 'unread_update' || data.type === 'unread_count_changed') {
            // 服务端真实事件是 unread_count_changed（mark-read 时广播 unreadCount/mentionCount）；
            // "unread_update" 为客户端历史监听名，保留兼容。两者 payload 均按 channelId 归一写入。
            const p = data.payload || {}
            const channelId = p.channelId || p.channel_id
            if (channelId) {
              const unread = typeof p.unreadCount === 'number' ? p.unreadCount : (typeof p.unread === 'number' ? p.unread : 0)
              const mentions = typeof p.mentionCount === 'number' ? p.mentionCount : (typeof p.mentions === 'number' ? p.mentions : 0)
              // T5：服务端广播显式带 firstUnreadMessageId（mark-read 后为 ""，表示无未读），
              // 据此同步 F29「首条未读」定位锚点（含多端场景：另一设备 mark-read，本端同步）。
              // 空串 = 删锚点键（回到「未读位置未知」，与 ChannelPanel mark-read 本地路径同语义；
              // 置 null 会被当成「已确认无未读」而跳过「等 GET /unread 返回再决策」的阻塞）。
              if (typeof p.firstUnreadMessageId === 'string') {
                if (p.firstUnreadMessageId) setFirstUnreadId(p.firstUnreadMessageId, channelId)
                else clearFirstUnreadAnchor(channelId)
              }
              setUnread(channelId, { channelId, unread, mentions, firstUnreadId: p.firstUnreadMessageId ?? p.firstUnreadId ?? null })
            }
          } else if (data.type === 'thread_unread_changed') {
            // A9 二期（DES-20261029-01 §7.3）：线程未读变更。两条形态共用一个事件：
            //   · 增量形态 {channelId,parentId,messageId,authorId,delta} → 非作者才 +delta（恒 1，按 messageId 去重）
            //   · 归零形态 {channelId,parentId,unreadCount:0}（mark-read 广播）→ 整体覆写该 parent
            // **绝不影响频道级 unreadMap**（线程未读是独立计数，不是频道未读子集）。
            // 旧客户端：本分支之前的事件链对未知 type 静默丢弃，此处新增不影响既有兜底行为。
            // C-08（A′）：旧服务端不会发该事件 → 收到即证明支持，把能力从 unknown/old 提升为 new。
            noteThreadUnreadSupported()
            const p = data.payload || {}
            const channelId = p.channelId || p.channel_id
            const parentId = p.parentId || p.parent_id
            if (channelId && parentId) {
              const selfId = useAuthStore.getState().user?.id
              const authorId = p.authorId || p.author_id
              if (typeof p.unreadCount === 'number') {
                useMessageStore.getState().setThreadUnreadCount(channelId, parentId, p.unreadCount)
              } else if (!authorId || authorId !== selfId) {
                const delta = typeof p.delta === 'number' && p.delta > 0 ? p.delta : 1
                useMessageStore.getState().bumpThreadUnread(channelId, parentId, p.messageId || p.message_id || '', delta)
              }
            }
          } else if (data.type === 'module.disabled') {
            const moduleName = data.payload?.moduleName || '某模块'
            if (moduleTimerRef.current) clearInterval(moduleTimerRef.current)
            setModuleDisabledBanner({ name: moduleName, countdown: 300 })
            moduleTimerRef.current = setInterval(() => {
              setModuleDisabledBanner(prev => {
                if (!prev) return null
                if (prev.countdown <= 1) {
                  clearInterval(moduleTimerRef.current!)
                  window.location.reload()
                  return null
                }
                return { ...prev, countdown: prev.countdown - 1 }
              })
            }, 1000)
          } else if (data.type === 'bot_state_update') {
            const payload = data.payload || data.data || data
            const status = payload.status || payload
            useBotStore.getState().applyBotStatus(status)
          } else if (data.type === 'bot_queue_update') {
            // Server payload shape: { botId, channelId, items: [...] }
            const payload = data.payload || data.data || data
            const items = payload.items || payload.queue
            if (Array.isArray(items)) useBotStore.setState({ botQueue: items })
          } else if (data.type === 'sharedoc_updated' || data.type === 'sharedoc_restored' ||
                     data.type === 'sharedoc_comment_created' || data.type === 'sharedoc_comment_updated' ||
                     data.type === 'sharedoc_comment_deleted' || data.type === 'sharedoc_comment_resolved' ||
                     data.type === 'sharedoc_comment_reopened' ||
                     ['doc_editor_joined', 'doc_editor_left', 'doc_cursor', 'doc_selection', 'doc_op'].includes(data.type)) {
            window.dispatchEvent(new CustomEvent('sharedoc:event', { detail: data }))
          } else if (data.type === 'schedule_reminder') {
            const p = data.payload || data
            const start = p?.startTime ? new Date(p.startTime).toLocaleString() : ''
            addToast({ type: 'info', title: `日程提醒：${p?.title || ''}`, content: `${start} ${p?.location || ''}`.trim(), duration: 5000 })
            window.electronAPI?.sendNotification?.('日程提醒', `${p?.title || ''} ${start}`)
          } else if (data.type === 'schedule_event_created' || data.type === 'schedule_event_updated' || data.type === 'schedule_event_deleted') {
            // N11: 服务端日程事件变更广播，转发给 SchedulePanel 实时刷新（复用 sharedoc:event 模式）
            window.dispatchEvent(new CustomEvent('schedule:event', { detail: data }))
          } else if (data.type === 'schedule_invite_updated' || data.type === 'schedule_invite_responded') {
            // A8-S3（DES-20261001-01 §9.4-9.5）: 日程邀请 RSVP 广播 → scheduleStore 局部更新，避免全量 refetch。
            // updated（受邀人收）= 全量替换该事件 invites；responded（创建者收）= 按 eventId+userId 局部更新 status。
            const p = data.payload || data.data || data
            if (data.type === 'schedule_invite_updated') {
              useScheduleStore.getState().applyInviteUpdated(p, useAuthStore.getState().user?.id)
            } else {
              useScheduleStore.getState().applyInviteResponded(p)
            }
          } else if (data.type === 'mention_notification') {
            const p = data.payload || data
            addToast({ type: 'info', title: `${p?.fromUsername || '有人'} 提到了你`, content: p?.context || '' })
            // DES-20261007-01 事件提示音：mention_notification 广播通道触发提及音。
            // channel_message 的本地判定通道可能已播同一提及，eventSounds 内部 1.5s 去重防双响。
            playEventSound('mention')
            // T4/N6+S-1：mention OS 通知同样受策略约束（聚焦/静音频道不弹）；
            // 弹出时闪烁任务栏图标吸引注意，窗口聚焦时主进程会自动停止闪烁。
            if (shouldNotifyMention({
              isSelf: false,
              windowFocused: windowFocusedRef.current,
              channelMuted: isChannelMuted(useMuteStore.getState().mutes, p?.channelId),
            })) {
              window.electronAPI?.sendNotification?.(`${p?.fromUsername || '有人'} 提到了你`, previewForNotification(p?.context))
              window.electronAPI?.flashFrame?.(true)
            }
          } else if (data.type === 'emoji_created' || data.type === 'emoji_deleted') {
            // B7：空间自定义表情增删广播（服务端按空间定向送达）→ emojiStore 刷新：
            // created 全量重拉（广播 payload 只带摘要）；deleted 局部移除 + revoke objectURL。
            useEmojiStore.getState().applyEmojiBroadcast(data.type, data.payload || data)
          } else if (data.type === 'screenshare_state') {
            handleScreenshareState(data.payload || data)
          } else if (isServerConfigUpdated(data)) {
            // A3/N29：服务端配置热刷新广播（PUT /admin/network 成功后 Hub 全局广播，
            // payload 只带变更键名如 keys:["webVoiceEnabled"]）。防抖 500ms 拉取 server-info，
            // 横幅/锁图标随 serverStore 响应式消失；广播缓冲满可能丢失，断连期由 5 分钟轮询兜底。
            serverConfigRefreshRef.current.trigger()
          } else if (data.type === 'minigame_event' && data.payload?.gameId) {
            const { gameId, eventType, playerId, username, role, data: eventData, status, state: broadcastState } = data.payload
            const currentSession = useMinigameStore.getState().currentSession
            if (!currentSession || gameId !== currentSession.sessionId) return

            // 棋类控制动作（悔棋/求和/认输）：确认条、等待态、60 秒倒计时都属于「牌桌内」的
            // 瞬时 UI，由各棋类组件的 lib/useMinigameControls 自行维护。这里把原始广播转发到
            // window，组件按 gameId 过滤后归并到本地状态机（不在全局 store 里存 pending）。
            window.dispatchEvent(
              new CustomEvent(MINIGAME_CONTROL_EVENT, {
                detail: { gameId, eventType, playerId, username, data: eventData },
              }),
            )

            if (eventType === 'player_joined') {
              if (role === 'spectator') {
                useMinigameStore.getState().addSpectator({ userId: playerId, username })
              } else {
                useMinigameStore.getState().addPlayer({ userId: playerId, username })
              }
            } else if (eventType === 'player_left') {
              useMinigameStore.getState().removePlayer(playerId)
              useMinigameStore.getState().removeSpectator(playerId)
            } else if (eventType === 'game_ended' || eventType === 'room_expired') {
              useMinigameStore.getState().reset()
            } else if (eventType === 'game_start' || eventType === 'game_restart') {
              useMinigameStore.getState().setCurrentSession({ ...currentSession, status: 'playing' })
              // 公开信息游戏（棋类）广播直接带权威 state，隐藏信息游戏需重新拉取。
              const authoritative = parseStatePayload(broadcastState)
              if (authoritative) {
                useMinigameStore.getState().setGameState(authoritative)
              } else {
                refreshMinigameState(gameId)
              }
            } else if (eventType === 'move_made' && eventData) {
              // 服务端为权威：公开信息游戏的广播携带完整 state，直接采用。
              // 仅在缺失时回退到「按动作 payload 拼局面」（隐藏信息游戏路径）。
              const authoritative = parseStatePayload(broadcastState)
              if (authoritative) {
                useMinigameStore.getState().setGameState(authoritative)
              } else {
                const prevState = useMinigameStore.getState().gameState
                useMinigameStore.getState().setGameState({
                  ...prevState,
                  board: eventData.board,
                  currentPlayer: eventData.nextPlayer ?? eventData.currentPlayer ?? null,
                  winner: eventData.winner ?? null,
                  winLine: eventData.winLine ?? prevState?.winLine ?? [],
                  lastMove: eventData.lastMove ?? null,
                })
                refreshMinigameState(gameId)
              }
            } else if (
              eventType === 'resign' ||
              eventType === 'draw_offer' ||
              eventType === 'draw_accept' ||
              eventType === 'draw_reject' ||
              eventType === 'undo_request' ||
              eventType === 'undo_accept' ||
              eventType === 'undo_reject'
            ) {
              // 棋类控制动作（1.9.4）：服务端广播 eventType 就是动作名，公开信息游戏附带权威
              // state（含 pendingDraw/pendingUndo/undoCount、悔棋后的盘面与 currentPlayer）。
              // 悔棋接受必须直接采用该 state，否则盘面不会回退（本地无法自行重算）。
              const authoritative = parseStatePayload(broadcastState)
              if (authoritative) {
                useMinigameStore.getState().setGameState(authoritative)
              } else {
                refreshMinigameState(gameId)
              }
            } else if (
              eventType === 'play' ||
              eventType === 'bid' ||
              eventType === 'roll_dice' ||
              eventType === 'move_pawn' ||
              eventType === 'werewolf_kill' ||
              eventType === 'seer_check' ||
              eventType === 'vote' ||
              eventType === 'next_phase' ||
              // task-74：日麻等隐藏信息引擎的广播 eventType 直接是动作名（服务端 handler.go:781
              // eventType = body.Action），不含 state；此前未列入 → 对手弃牌/吃碰后客户端不刷新，
              // 轮到本人时仍显示旧快照（legal_actions 为空、手牌不可点）。这里统一拉权威 state。
              eventType === 'discard' ||
              eventType === 'pass' ||
              eventType === 'chi' ||
              eventType === 'pon' ||
              eventType === 'minkan' ||
              eventType === 'ankan' ||
              eventType === 'kakan' ||
              eventType === 'riichi' ||
              eventType === 'tsumo' ||
              eventType === 'ron' ||
              eventType === 'rinshan' ||
              eventType === 'handoff' ||
              eventType === 'kyushukyuhai'
            ) {
              // 引擎动作事件：所有玩家拉取权威 state 同步阶段/存活/手牌
              refreshMinigameState(gameId)
            }
            if (status && status !== currentSession.status) {
              useMinigameStore.getState().setCurrentSession({ ...currentSession, status })
            }
          } else if (data.type === 'whiteboard_stroke' && data.payload?.whiteboardId) {
            window.dispatchEvent(new CustomEvent('rrt:whiteboard_stroke', { detail: data.payload }))
          } else if (data.type === 'whiteboard_clear' && data.payload?.whiteboardId) {
            window.dispatchEvent(new CustomEvent('rrt:whiteboard_clear', { detail: data.payload }))
          } else if (data.type === 'whiteboard_deleted') {
            window.dispatchEvent(new CustomEvent('rrt:whiteboard_deleted', { detail: data.payload }))
          } else if (data.type === 'whiteboard_archived') {
            window.dispatchEvent(new CustomEvent('rrt:whiteboard_archived', { detail: data.payload }))
          } else if (data.type === 'whiteboard_cursor' && data.payload?.whiteboardId) {
            // A2-S2 协作光标 presence：同 whiteboard_* 事件族转发给 WhiteboardPanel
            window.dispatchEvent(new CustomEvent('rrt:whiteboard_cursor', { detail: data.payload }))
          } else if (data.type === 'screenshare_annotation' && data.payload) {
            // A5-S2 屏幕共享标注：S→C 广播（含共享者本人回显）转发给 VoiceRoom 叠加层，
            // 共享者侧按 segId 去重（本地已即时渲染），见 @lib/screenAnnotate。
            window.dispatchEvent(new CustomEvent('rrt:screenshare_annotation', { detail: data.payload }))
          } else if (data.type === 'minigame_chat' && data.payload?.sessionId) {
            window.dispatchEvent(new CustomEvent('rrt:minigame_chat', { detail: data.payload }))
          } else if (data.type === 'minigame_invite' && data.payload?.sessionId) {
            // 小游戏邀请：panel 负责弹窗/跳转，这里统一转发并给出即时提示。
            window.dispatchEvent(new CustomEvent('rrt:minigame_invite', { detail: data.payload }))
            addToast({ type: 'info', title: '游戏邀请', content: data.payload.message || '有人邀请你加入游戏房间' })
          } else if (data.type === 'error' && data.payload?.message) {
            // 服务端拒绝订阅/操作时（如 ROOM_ACCESS_DENIED）此前被静默丢弃，用户毫无感知。
            addToast({ type: 'error', title: '操作失败', content: data.payload.message })
          } else if (data.type === 'security_alert' && data.payload?.kind === 'new_login') {
            // A4-S2/S3（DES-20261001-01 §5.2-5.3）：异地登录提醒。服务端已把 ip 脱敏，
            // 发给除新登录连接外的本账号其他连接——收到即说明本机是「旧设备」。
            const p = data.payload || {}
            const detail = `你的账号刚在新地点登录：${p.deviceName || '未知设备'} · ${p.ip || '未知网络'}`
            addToast({ type: 'info', title: '安全提醒', content: detail, duration: 5000 })
            window.electronAPI?.sendNotification?.('安全提醒', detail)
          } else if (['remote_assist_request', 'remote_assist_authorize', 'remote_assist_reject', 'remote_assist_end', 'remote_assist_control',
                      'remote_assist_clipboard_push', 'remote_assist_clipboard_pull', 'remote_assist_clipboard_data', 'remote_assist_chat'].includes(data.type)) {
            // T49 远程协助信令：转发到 RemoteAssistPanel。
            // A6-S2 剪贴板（push/pull→被控端，data→控制端）与 A7-S2 会话内聊天（双方）
            // 复用同一白名单通道，面板内按 sessionId + 视图过滤。
            window.dispatchEvent(new CustomEvent('rrt:remote_assist', { detail: { type: data.type, payload: data.payload || data } }))
          }
        } catch {}
      }

        ws.onclose = () => {
        clearHeartbeat()
        wsSubscribedVoiceChannelRef.current = null
        wsBotChannelRef.current = null
        scheduleReconnect()
      }

      ws.onerror = () => {
        clearHeartbeat()
        wsBotChannelRef.current = null
        scheduleReconnect()
      }
    }

    // A1 连接状态机（DES-20261002-01 §3.1）：指数退避 1s→30s。onerror/onclose 对同一次
    // 失败往往连续触发——已有待执行拨号时直接返回，每次失败只计数+调度一次。
    // 曾连上且连续失败 ≥5 次（约累计 2 分钟）→ offline（红色横幅）；后台仍按 30s
    // 周期静默重试、永不放弃；任意一次拨通 → online（+绿 toast「连接已恢复」）。
    const scheduleReconnect = () => {
      if (wsTimerRef.current) return
      const st = useUIStore.getState()
      const attempt = st.reconnectAttempt
      setWsStatus(st.everConnected && attempt + 1 >= 5 ? 'offline' : 'reconnecting')
      setReconnectAttempt(attempt + 1)
      const delay = Math.min(1000 * Math.pow(2, attempt), 30000)
      wsTimerRef.current = setTimeout(() => {
        wsTimerRef.current = null
        const { isAuthenticated: authed } = useAuthStore.getState()
        if (authed && currentServerRef.current) connect()
      }, delay)
    }

    connect()
    connectRef.current = connect
    return () => {
      connectRef.current = null
      if (wsTimerRef.current) clearTimeout(wsTimerRef.current)
      if (wsPingTimerRef.current) clearInterval(wsPingTimerRef.current)
      if (wsPongTimerRef.current) clearTimeout(wsPongTimerRef.current)
      if (wsRef.current) { try { wsRef.current.close() } catch {} wsRef.current = null }
      wsSubscribedVoiceChannelRef.current = null
      wsBotChannelRef.current = null
      delete (window as any).rrtSendWS
    }
  }, [isAuthenticated, currentServer])

  // A1：ConnectionBanner「立即重连/重试」——uiStore.reconnectNonce 自增时消费：
  // 取消挂起的退避拨号、清零计数、关闭旧连接（摘掉 handlers 防其 close 再触发
  // scheduleReconnect），立即重新拨号。connect 在 WS effect 内定义，经 connectRef 桥接。
  useEffect(() => {
    if (!reconnectNonce) return
    if (wsTimerRef.current) { clearTimeout(wsTimerRef.current); wsTimerRef.current = null }
    const old = wsRef.current
    if (old) {
      old.onclose = null
      old.onerror = null
      try { old.close() } catch {}
      wsRef.current = null
    }
    setReconnectAttempt(0)
    const { isAuthenticated: authed } = useAuthStore.getState()
    if (authed && currentServerRef.current) connectRef.current?.()
  }, [reconnectNonce, setReconnectAttempt])

  // Subscribe/unsubscribe voice channel via WebSocket (for screenshare_state / voice_participants_updated events)
  useEffect(() => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    if (wsSubscribedVoiceChannelRef.current && wsSubscribedVoiceChannelRef.current !== voiceChannelId) {
      ws.send(JSON.stringify({ type: 'unsubscribe', payload: { channelId: wsSubscribedVoiceChannelRef.current } }))
    }
    if (voiceChannelId) {
      ws.send(JSON.stringify({ type: 'subscribe', payload: { channelId: voiceChannelId } }))
      wsSubscribedVoiceChannelRef.current = voiceChannelId
    }
    // 断开（voiceChannelId 变 null）时保留对刚离开频道的订阅，继续接收该频道成员变化——
    // 否则收不到服务端"自己已离开"的权威快照，自己会一直残留在成员列表里。
    // 参考 KOOK/Discord：不加入频道也能看到频道内成员。
  }, [voiceChannelId])

  // T9+N19：订阅全部可见文字频道（幂等补订、切换不退订）。服务端 message/typing 等
  // 频道定向事件经 BroadcastToChannel 只投给已订阅该频道的连接，此前「只订当前频道、
  // 切换即退订」导致后台频道的实时消息/未读红点（N7）/OS 通知（N6）全断（T26 S4 实锤，
  // known_issues N19）。语义对齐 Discord 网关：连接存续期间订阅全部可见文字频道，
  // 自托管规模转发开销可控；addMessage 按 msg.channelId 归位不会跨频道串台。
  // 依赖 wsConnected：断线重连后 onopen 清空订阅集 → 本 effect 全量补订。
  // 订阅触发的 sync_snapshot 无对应分支会被忽略。
  useEffect(() => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    for (const ch of channels) {
      if (ch.type !== 'text') continue
      if (wsSubscribedTextChannelsRef.current.has(ch.id)) continue
      ws.send(JSON.stringify({ type: 'subscribe', payload: { channelId: ch.id } }))
      wsSubscribedTextChannelsRef.current.add(ch.id)
    }
  }, [channels, wsConnected])

  // 频道在连接打开后变化时立即同步；若当前仍 CONNECTING，onopen 会读取 store 补订阅。
  useEffect(() => {
    const ws = wsRef.current
    if (!ws) return
    syncBotChannelSubscription(ws, botChannelId, wsBotChannelRef)
  }, [botChannelId])

  // A3/N29 + B1-4（N36）轮询兜底：server_config_updated 经 WS 广播，广播缓冲满或
  // 断连期间都可能丢失。此前只在 WS 非 online 时轮询——实测配置广播丢失后，只要
  // WS 看似在线（广播实际没送到）就永远没有自愈窗口。改为登录主界面期间**始终**
  // 每 5 分钟拉一次 server-info（成本可忽略，refreshServerInfo 自带并发防抖），
  // 广播通道正常时变更仍由广播即时生效，轮询仅作兜底收敛。
  useEffect(() => {
    if (view !== 'main' || !isAuthenticated) return
    const interval = setInterval(() => {
      useServerStore.getState().refreshServerInfo()
    }, 5 * 60 * 1000)
    return () => clearInterval(interval)
  }, [view, isAuthenticated])

  // Measure voice connection latency via HTTP RTT to the server.
  // 之前 setConnectionLatency 定义后无人调用，win 端连接面板恒显示 '--'；此处补上测量链路。
  useEffect(() => {
    if (!isAuthenticated) return
    const measure = async () => {
      const base = getApiBase()
      if (!base) return
      const start = performance.now()
      try {
        await fetch(`${base}/api/health?_=${Date.now()}`, { method: 'HEAD', cache: 'no-store' })
      } catch {
        // 网络失败时保持上次值，不清空
      }
      const rtt = Math.round(performance.now() - start)
      useVoiceStore.getState().setConnectionLatency(rtt > 0 ? rtt : 1)
    }
    measure()
    const interval = setInterval(measure, 3000)
    return () => clearInterval(interval)
  }, [isAuthenticated])

  // U7：启动时恢复界面外观（缩放/字号/密度，rrt_settings_appearance）；设置变更由 SettingsModal 经 lib 即时应用
  useEffect(() => {
    applyAppearanceSettings(loadAppearanceSettings())
  }, [])

  // Global shortcuts from tray and keyboard
  useEffect(() => {
    const unsubMic = window.electronAPI?.onTrayToggleMic?.(() => {
      useVoiceStore.getState().toggleMic()
    })
    const unsubSpk = window.electronAPI?.onTrayToggleSpeaker?.(() => {
      useVoiceStore.getState().toggleSpeaker()
    })
    const unsubSettings = window.electronAPI?.onOpenSettings?.(() => {
      useUIStore.getState().openSettings()
    })
    const unsubGlobal = window.electronAPI?.onGlobalShortcut?.((action: string) => {
      if (action === 'toggle-mic') useVoiceStore.getState().toggleMic()
      if (action === 'toggle-speaker') useVoiceStore.getState().toggleSpeaker()
    })
    // U11 PTT 键事件：主进程 before-input-event 匹配 PTT 键位后的按下/松开转发，
    // 驱动 voiceStore.setPttPressed（开麦/闭麦；仅 PTT 输入模式且在语音房间内生效）。
    const unsubPtt = window.electronAPI?.onPttKey?.((payload) => {
      useVoiceStore.getState().setPttPressed(payload.phase === 'down')
    })
    // easytier-core 意外退出 → 模态提醒（FIX-2026-0830-01）：
    // 不依赖虚拟网络面板是否挂载，任何页面都能收到
    const unsubVnetExit = window.electronAPI?.onEasyTierUnexpectedExit?.((info) => {
      setVnetDisconnectAlert(info ?? { pid: 0 })
    })
    return () => {
      unsubMic?.()
      unsubSpk?.()
      unsubSettings?.()
      unsubGlobal?.()
      unsubPtt?.()
      unsubVnetExit?.()
    }
  }, [])

  // Handle beforeunload
  useEffect(() => {
    const handler = () => {
      leaveVoice()
      if (user?.id) {
        // 用 apiPut 自动拼接 API_BASE，避免 file:// 上下文下相对路径被解析成 file:///C:/api/...
        apiPut(`/api/users/${user.id}/status`, { status: 'offline' }).catch(() => {})
      }
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [user])

  const handleSelectServer = useCallback((server: { id: string; name: string; url: string }) => {
    setCurrentServer(server)
    setServerInfo(null)
    resetServerInfo()
    // B7：切服时 revoke 上一服务器的表情 objectURL 并清列表（新主界面 effect 会重拉）
    useEmojiStore.getState().reset()
    setServerUrlMismatch(null)
    setEffectiveServerUrl(null)
    setApiBase(server.url)
    setView('loading')
  }, [])



  const handleLoginSuccess = useCallback(() => {
    fetchChannels()
    fetchMembers()
    // Ensure own status is online in presence store immediately
    const currentUser = useAuthStore.getState().user
    if (currentUser?.id) {
      usePresenceStore.getState().updateMemberStatus(currentUser.id, 'online', currentUser.customStatus)
    }
    setView('main')
  }, [fetchChannels, fetchMembers])

  return (
    <div className="app" data-theme={theme}>
      <TitleBar />
      <UpdateNotification />
      <ConfirmHost />
      <InputHost />
      {moduleDisabledBanner && (
        <div style={{
          position: 'fixed', top: 32, left: 0, right: 0, zIndex: 9999,
          background: '#e67e22', color: '#fff', padding: '10px 20px',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 13,
        }} role="alert">
          <span>⚠️ 管理员已禁用「{moduleDisabledBanner.name}」，将在 {moduleDisabledBanner.countdown} 秒后自动刷新</span>
          <button onClick={() => { if (moduleTimerRef.current) clearInterval(moduleTimerRef.current); setModuleDisabledBanner(null) }} style={{ background: 'transparent', border: 'none', color: '#fff', cursor: 'pointer', fontSize: 16 }}>✕</button>
        </div>
      )}
      {view === 'loading' && <LoadingScreen />}
      {/* 虚拟局域网意外断开提醒（FIX-2026-0830-01） */}
      <UiDialog
        open={vnetDisconnectAlert !== null}
        onOpenChange={(o) => { if (!o) setVnetDisconnectAlert(null) }}
        title="虚拟局域网连接已断开"
      >
        <div style={{ padding: 20 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
            <WifiOff size={20} color="#e74c3c" />
            <strong style={{ fontSize: 15 }}>虚拟局域网连接已断开</strong>
          </div>
          <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.7 }}>
            虚拟局域网进程意外退出（PID: {vnetDisconnectAlert?.pid}），已与服务器断开连接。
            你可以重新连接以恢复局域网联机。
          </p>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
            <button
              type="button"
              className="track-btn"
              onClick={() => setVnetDisconnectAlert(null)}
            >知道了</button>
            <button
              type="button"
              className="track-btn"
              style={{ background: 'var(--accent)', borderColor: 'var(--accent)', color: '#fff' }}
              onClick={() => {
                // 切到虚拟网络页 + 请求自动重连（面板消费 pending 后执行 handleConnect）
                const ch = useChannelStore.getState()
                ch.setFeaturePanelTab('virtualnet')
                ch.setActiveArea('feature')
                useUIStore.getState().requestVnetConnect()
                setVnetDisconnectAlert(null)
              }}
            >重新连接</button>
          </div>
        </div>
      </UiDialog>
      {view === 'server-select' && (
        <ServerSelectScreen onSelect={handleSelectServer} />
      )}
      {view === 'server-not-ready' && currentServer && (
        <div className="server-select-screen">
          <div className="auth-box" style={{ width: 420, maxWidth: '90vw', textAlign: 'center' }}>
            <div style={{ fontSize: 32, marginBottom: 12 }}>⚠️</div>
            <h2 style={{ margin: '0 0 8px' }}>服务器尚未初始化</h2>
            <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 20 }}>
              当前服务器「{currentServer.name}」尚未完成初始化配置，无法登录。
            </p>
            {serverInfo?.adminUrl ? (
              <>
                <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 12 }}>
                  请前往管理后台完成初始化：
                </p>
                <a
                  href={serverInfo.adminUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="auth-btn"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6, textDecoration: 'none' }}
                >
                  打开管理后台 <ExternalLink size={14} />
                </a>
              </>
            ) : null}
            <button
              className="track-btn"
              style={{ marginTop: 16 }}
              onClick={() => setView('server-select')}
            >
              返回服务器列表
            </button>
          </div>
        </div>
      )}
      {view === 'auth' && currentServer && (
        <AuthScreen
          serverName={currentServer.name}
          serverUrl={effectiveServerUrl || serverInfo?.serverUrl || currentServer.url}
          adminUrl={serverInfo?.adminUrl}
          initialized={serverInfo?.initialized !== false}
          serverUrlMismatch={serverUrlMismatch}
          onBack={() => setView('server-select')}
          onLoginSuccess={handleLoginSuccess}
        />
      )}
      {view === 'main' && <MainLayout />}
    </div>
  )
}
