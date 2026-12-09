import { create } from 'zustand'
// DES-20261202-01 §二：功能模块开关（默认值/持久化/锁定清单都在 lib 单点维护）。
import { readFeatureModules, setFeatureModule, LOCKED_MODULES } from '@lib/featureModules'
import { devtools } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import type { ToastItem, ConfirmOptions, ConfirmRequest, InputOptions, InputRequest } from '../types'

/**
 * A1 连接状态机（DES-20261002-01 §3.1）：
 * connecting（启动拨号）→ online →（close）→ reconnecting（指数退避 1s→30s）
 * →（连败≥5，约累计 2 分钟）→ offline（后台仍按 30s 周期静默重试，不放弃）
 * →（任一次拨号成功）→ online。
 */
export type WsConnectionStatus = 'connecting' | 'online' | 'reconnecting' | 'offline'

/** 1.9.5：toast 默认存活时长（用户反馈「不自动消失」后统一为 5s）。 */
const TOAST_DEFAULT_DURATION = 5000
/** 1.9.5：toast 退出动画时长（与 styles.css 的 app-toast-out 保持一致）。 */
const TOAST_EXIT_MS = 220

export interface UIState {
  settingsOpen: boolean
  settingsTab: 'profile' | 'voice-device' | 'voice-settings' | 'voice-sfx' | 'shortcuts' | 'notify' | 'ui' | 'features' | 'server' | 'system' | 'about'
  createChannelOpen: boolean
  createChannelType: 'text' | 'voice'
  createChannelName: string
  toasts: ToastItem[]
  /**
   * U20（DES-20261002-01 §5）：应用内确认对话框请求队列（并发调用按序排队）。
   * 渲染由 ConfirmHost（App 层挂载一次）承担；resolve 函数存模块级 Map 不入 store。
   */
  confirmQueue: ConfirmRequest[]
  /**
   * U20 遗留（M1 顺手批）：应用内输入对话框请求队列（替代 window.prompt）。
   * 渲染由 InputHost（App 层挂载一次）承担；resolve 函数存模块级 Map 不入 store。
   */
  inputQueue: InputRequest[]
  micSliderOpen: boolean
  spkSliderOpen: boolean
  /** A1 状态机：当前 WS 连接状态（权威源） */
  wsStatus: WsConnectionStatus
  /** A1：重连尝试计数（横幅显示「第 N 次」；online 时清零） */
  reconnectAttempt: number
  /** A1：本次会话是否曾成功连上——区分「启动连接中」与「掉线」，横幅只在前者之外显示 */
  everConnected: boolean
  /** A1：「立即重连」请求 nonce——ConnectionBanner 按钮 +1，App.tsx 监听变化执行重置退避立即拨号 */
  reconnectNonce: number
  /** 兼容派生字段（既有消费点 MinigamesPanel 补报成绩依赖其翻转触发），由 setWsStatus 统一维护，勿单独 set */
  wsConnected: boolean
  /** 兼容派生字段：曾连上后断开（reconnecting/offline）为 true */
  wsReconnecting: boolean
  globalLoading: boolean
  /** 虚拟局域网自动重连请求待消费标记（FIX-2026-0830-01） */
  vnetConnectPending: boolean
  /**
   * DES-20261202-01 §二：功能模块开关（id → enabled）。null = 尚未从
   * localStorage 初始化（App 挂载时 initFeatureModules 填充）；侧栏按
   * `featureModules?.[id] !== false` 渲染（null 视为全启用，防闪空）。
   * 云文件锁定 true（LOCKED_MODULES，见 lib/featureModules.ts）。
   */
  featureModules: Record<string, boolean> | null
}

export interface UIActions {
  openSettings: (tab?: UIState['settingsTab']) => void
  /** DES-20261202-01：功能开关初始化（App 挂载时调；写 lib 同步 localStorage） */
  initFeatureModules: () => void
  /** DES-20261202-01：切换功能模块（锁定模块内部拒绝；成功后同步持久化） */
  toggleFeatureModule: (id: string, enabled: boolean) => boolean
  closeSettings: () => void
  setSettingsTab: (tab: UIState['settingsTab']) => void
  openCreateChannel: (type?: UIState['createChannelType']) => void
  closeCreateChannel: () => void
  setCreateChannelName: (name: string) => void
  addToast: (toast: Omit<ToastItem, 'id'>) => void
  removeToast: (id: string) => void
  /**
   * U20：入队一个确认请求并返回 Promise（true=确认 / false=取消、Esc、点击遮罩）。
   * 事件处理器内 `if (await requestConfirm({...})) …`；组件侧经
   * ConfirmDialog.tsx 导出的 confirmDialog() 调用。
   */
  requestConfirm: (opts: ConfirmOptions) => Promise<boolean>
  /** U20：按 id 结算队首请求（ConfirmHost 确认/取消按钮与 Esc 共用；幂等）。 */
  resolveConfirm: (id: number, ok: boolean) => void
  /**
   * U20 遗留（M1 顺手批）：入队一个输入请求并返回 Promise。
   * resolve 值：确认=输入框当前文本（可能为空串，由调用方自行 trim/校验）；
   * 取消/Esc/点击遮罩=null。组件侧经 InputDialog.tsx 导出的 inputDialog() 调用。
   */
  requestInput: (opts: InputOptions) => Promise<string | null>
  /** U20 遗留：按 id 结算队首输入请求（InputHost 确认/取消按钮与 Esc 共用；幂等）。 */
  resolveInput: (id: number, value: string | null) => void
  requestVnetConnect: () => void
  consumeVnetConnectRequest: () => void
  toggleMicSlider: () => void
  toggleSpkSlider: () => void
  closeSliders: () => void
  /** A1：状态机唯一入口——同步维护兼容派生布尔对 */
  setWsStatus: (status: WsConnectionStatus) => void
  setReconnectAttempt: (attempt: number) => void
  /** A1：ConnectionBanner「立即重连/重试」→ 请求 App 层重置退避立即拨号 */
  requestReconnectNow: () => void
  /** A1：新 WS 会话（登录/切服）前复位状态机 */
  resetConnectionState: () => void
  setGlobalLoading: (loading: boolean) => void
}

export type UIStore = UIState & UIActions

let toastIdCounter = 0

// U20：确认请求的 Promise resolver。存模块级 Map 而非 store：
// 函数不该进 immer/devtools，且 resolve 时先出队再回调，顺序无关紧要。
const confirmResolvers = new Map<number, (ok: boolean) => void>()
let confirmIdCounter = 0

// U20 遗留（M1 顺手批）：输入请求的 resolver，与确认队列同一模式。
const inputResolvers = new Map<number, (value: string | null) => void>()
let inputIdCounter = 0

export const useUIStore = create<UIStore>()(
  devtools(
    immer((set, get) => ({
      settingsOpen: false,
      settingsTab: 'profile',
      createChannelOpen: false,
      createChannelType: 'text',
      createChannelName: '',
      toasts: [],
      confirmQueue: [],
      inputQueue: [],
      micSliderOpen: false,
      spkSliderOpen: false,
      wsStatus: 'connecting',
      reconnectAttempt: 0,
      everConnected: false,
      reconnectNonce: 0,
      wsConnected: false,
      wsReconnecting: false,
      globalLoading: false,
      vnetConnectPending: false,
      featureModules: null,

      initFeatureModules: () => {
        // lib/featureModules 顶层读 localStorage（renderer 世界）——App 挂载时才
        // 调（测试/SSR 不经过 App）；null→全量状态填充后侧栏立即响应。
        set((s) => { s.featureModules = readFeatureModules() }, false, 'ui/featureModules/init')
      },
      toggleFeatureModule: (id, enabled) => {
        if (LOCKED_MODULES.includes(id)) return false
        if (!setFeatureModule(id, enabled)) return false
        set((s) => { s.featureModules = readFeatureModules() }, false, 'ui/featureModules/toggle')
        return true
      },

      openSettings: (tab) => {
        set((s) => {
          s.settingsOpen = true
          if (tab) s.settingsTab = tab
        }, false, 'ui/settings/open')
      },

      closeSettings: () => {
        set((s) => { s.settingsOpen = false }, false, 'ui/settings/close')
      },

      setSettingsTab: (tab) => {
        set((s) => { s.settingsTab = tab }, false, 'ui/settings/tab')
      },

      openCreateChannel: (type) => {
        set((s) => {
          s.createChannelOpen = true
          if (type) s.createChannelType = type
        }, false, 'ui/createChannel/open')
      },

      closeCreateChannel: () => {
        set((s) => {
          s.createChannelOpen = false
          s.createChannelName = ''
        }, false, 'ui/createChannel/close')
      },

      setCreateChannelName: (name) => {
        set((s) => { s.createChannelName = name }, false, 'ui/createChannel/name')
      },

      addToast: (toast) => {
        const id = `toast-${++toastIdCounter}`
        set((s) => {
          s.toasts.push({ ...toast, id })
        }, false, 'ui/toast/add')
        // 1.9.5（用户反馈 toast 不消失）：统一 5s 自动消失。
        // 以前 `duration: 0` 表示常驻（错误/安全提醒大量这样传），导致右下角堆积不散；
        // 现在 0 / 缺省 / 负数一律按 TOAST_DEFAULT_DURATION 处理，仅「阻塞型」popup 走 confirm 弹窗而非 toast。
        const raw = typeof toast.duration === 'number' ? toast.duration : TOAST_DEFAULT_DURATION
        setTimeout(() => {
          get().removeToast(id)
        }, raw > 0 ? raw : TOAST_DEFAULT_DURATION)
      },

      removeToast: (id) => {
        // 1.9.5：先标记 leaving（触发右移滑出动画，220ms 与 CSS 保持一致），再真正移除。
        // 幂等：重复调用不会重复排定时器。
        const exists = get().toasts.some((t) => t.id === id)
        if (!exists) return
        set((s) => {
          s.toasts = s.toasts.map((t) => (t.id === id ? { ...t, leaving: true } : t))
        }, false, 'ui/toast/leaving')
        setTimeout(() => {
          set((s) => {
            s.toasts = s.toasts.filter((t) => t.id !== id)
          }, false, 'ui/toast/remove')
        }, TOAST_EXIT_MS)
      },

      requestConfirm: (opts) => {
        const id = ++confirmIdCounter
        const promise = new Promise<boolean>((resolve) => {
          confirmResolvers.set(id, resolve)
        })
        set((s) => {
          s.confirmQueue.push({ ...opts, id })
        }, false, 'ui/confirm/request')
        return promise
      },

      resolveConfirm: (id, ok) => {
        // 幂等：id 不在表内说明已结算（如按钮 click 与 Enter 冒泡双触发），直接忽略
        const resolve = confirmResolvers.get(id)
        if (!resolve) return
        confirmResolvers.delete(id)
        set((s) => {
          s.confirmQueue = s.confirmQueue.filter((r) => r.id !== id)
        }, false, 'ui/confirm/resolve')
        resolve(ok)
      },

      requestInput: (opts) => {
        const id = ++inputIdCounter
        const promise = new Promise<string | null>((resolve) => {
          inputResolvers.set(id, resolve)
        })
        set((s) => {
          s.inputQueue.push({ ...opts, id })
        }, false, 'ui/input/request')
        return promise
      },

      resolveInput: (id, value) => {
        // 幂等：与 resolveConfirm 同一防御（按钮 click 与 Enter 双触发安全）
        const resolve = inputResolvers.get(id)
        if (!resolve) return
        inputResolvers.delete(id)
        set((s) => {
          s.inputQueue = s.inputQueue.filter((r) => r.id !== id)
        }, false, 'ui/input/resolve')
        resolve(value)
      },

      // 虚拟局域网自动重连请求（FIX-2026-0830-01）：App 层意外断开弹窗点
      // "重新连接"时置 pending，VirtualNetPanel 消费后清除——面板未挂载时
      // 请求保留，挂载后首跑即执行；已消费不重放（卸载重挂不误触发）
      requestVnetConnect: () => {
        set((s) => {
          s.vnetConnectPending = true
        }, false, 'ui/vnet/requestConnect')
      },

      consumeVnetConnectRequest: () => {
        set((s) => {
          s.vnetConnectPending = false
        }, false, 'ui/vnet/consumeConnect')
      },

      toggleMicSlider: () => {
        set((s) => {
          s.micSliderOpen = !s.micSliderOpen
          s.spkSliderOpen = false
        }, false, 'ui/slider/mic')
      },

      toggleSpkSlider: () => {
        set((s) => {
          s.spkSliderOpen = !s.spkSliderOpen
          s.micSliderOpen = false
        }, false, 'ui/slider/spk')
      },

      closeSliders: () => {
        set((s) => {
          s.micSliderOpen = false
          s.spkSliderOpen = false
        }, false, 'ui/slider/close')
      },

      // A1：状态机唯一入口。online 时顺带清零重连计数并标记 everConnected；
      // 兼容布尔对同步派生：wsConnected = online；wsReconnecting = 曾连上后的
      // reconnecting/offline（保留 MinigamesPanel 等既有消费点的翻转触发语义）。
      setWsStatus: (status) => {
        set((s) => {
          s.wsStatus = status
          s.wsConnected = status === 'online'
          s.wsReconnecting = status === 'reconnecting' || status === 'offline'
          if (status === 'online') {
            s.everConnected = true
            s.reconnectAttempt = 0
          }
        }, false, 'ui/ws/status')
      },

      setReconnectAttempt: (attempt) => {
        set((s) => { s.reconnectAttempt = attempt }, false, 'ui/ws/attempt')
      },

      requestReconnectNow: () => {
        set((s) => { s.reconnectNonce += 1 }, false, 'ui/ws/requestReconnect')
      },

      resetConnectionState: () => {
        set((s) => {
          s.wsStatus = 'connecting'
          s.wsConnected = false
          s.wsReconnecting = false
          s.reconnectAttempt = 0
          s.everConnected = false
        }, false, 'ui/ws/reset')
      },

      setGlobalLoading: (loading) => {
        set((s) => { s.globalLoading = loading }, false, 'ui/loading')
      },
    })),
    { name: 'UIStore' }
  )
)
