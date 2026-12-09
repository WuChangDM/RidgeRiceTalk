import { useEffect, useRef, useState } from 'react'
import { Monitor, MousePointer2, Keyboard, X, Check, PhoneOff, AlertTriangle, Clock, ScreenShare, Eye, EyeOff, Clipboard } from 'lucide-react'
import { apiPost, apiGet } from '@shared/api-core'
import { useChannelStore } from '@stores/channel/channelStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useAuthStore } from '@stores/auth/authStore'
import { useUIStore } from '@stores/ui/uiStore'
import type { Presence } from '@stores/types'
import {
  type RemoteAssistPermissions,
  DEFAULT_REQUEST_PERMISSIONS,
  normalizePermissions,
  describePermissions,
} from '@lib/remoteAssistPermissions'
import { startAssistShare, stopAssistShare, isAssistShareActive } from '@lib/remoteAssistShare'
import { RemoteAssistViewer, type AssistViewMode } from '@lib/remoteAssistViewer'
import {
  resolveCopyIntent,
  collectLocalSelectionState,
  makeClipboardReqId,
  isClipboardTextTooLarge,
} from '@lib/remoteAssistClipboard'
import RCChatStrip, { type RCChatMessage } from '@components/RCChatStrip'

// T49 远程协助面板（Windows 端）：复用 Web 端逻辑。
// 通过 useChannelStore / usePresenceStore / useAuthStore 获取上下文，
// 通过 window.rrtSendWS 发送 WebSocket 消息（FeaturePanel 约定），
// 通过监听 'rrt:remote_assist' CustomEvent 接收 App.tsx 转发的事件。
//
// X-2 画面回传（DES-2026-0912-07）：
//   - 被控端授权后按 permissions.screen 启动原生屏幕共享发布（@lib/remoteAssistShare），
//     随时可「停止画面回传」（只停画面，保留会话与控制权限）。
//   - 控制端用轻量 viewer（@lib/remoteAssistViewer）订阅该轨并在本面板渲染，
//     不再盲操作。
//   - permissions.screen 缺省为 false：老客户端/老会话行为完全不变（盲操作）。

interface RemoteAssistSession {
  id: string
  requesterId: string
  targetId: string
  channelId: string
  status: 'pending' | 'authorized' | 'rejected' | 'ended' | 'timeout'
  permissions: RemoteAssistPermissions
  expiresAt: string
  createdAt: string
}

interface IncomingRequest {
  sessionId: string
  requesterId: string
  channelId: string
  permissions: RemoteAssistPermissions
  expiresAt: string
}

type View = 'idle' | 'requesting' | 'incoming' | 'controlling' | 'controlled'

// 远程协助最大会话时长（毫秒）。超过自动终止，防止被控方遗忘挂机。
const REMOTE_ASSIST_MAX_DURATION_MS = 30 * 60 * 1000 // 30 分钟
// 鼠标移动事件节流间隔（毫秒）。60Hz ≈ 16.6ms，避免淹没 WebSocket/DataChannel。
const MOUSE_MOVE_THROTTLE_MS = 16

// KeyboardEvent.code 字符串到 keyCode 数字的映射（覆盖常用按键）
// 用于在控制端将 e.code 转为数字 keyCode，便于被控端直接转发到 nut.js
function codeToKeyCode(code: string): number {
  // 字母 KeyA - KeyZ
  const letterMatch = code.match(/^Key([A-Z])$/)
  if (letterMatch) return 65 + letterMatch[1].charCodeAt(0) - 65
  // 数字 Digit0 - Digit9
  const digitMatch = code.match(/^Digit(\d)$/)
  if (digitMatch) return 48 + parseInt(digitMatch[1], 10)
  // 小键盘 Numpad0 - Numpad9
  const numpadMatch = code.match(/^Numpad(\d)$/)
  if (numpadMatch) return 96 + parseInt(numpadMatch[1], 10)
  // 功能键与控制键
  const specialMap: Record<string, number> = {
    Enter: 13, NumpadEnter: 13, Space: 32, Tab: 9, Escape: 27, Backspace: 8,
    ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17, ControlRight: 17,
    AltLeft: 18, AltRight: 18, MetaLeft: 91, MetaRight: 92,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
    Delete: 46, Insert: 45, Home: 36, End: 35, PageUp: 33, PageDown: 34,
    CapsLock: 20, ContextMenu: 93,
    F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119,
    F9: 120, F10: 121, F11: 122, F12: 123,
  }
  return specialMap[code] || 0
}

// JS mouse button 编号到语义字符串的映射
function mapMouseButton(button: number): 'left' | 'right' | 'middle' {
  if (button === 1) return 'middle'
  if (button === 2) return 'right'
  return 'left'
}

export default function RemoteAssistPanel() {
  const { activeChannelId } = useChannelStore()
  const { members } = usePresenceStore()
  const currentUser = useAuthStore((s) => s.user)

  const [view, setView] = useState<View>('idle')
  const [targetId, setTargetId] = useState<string>('')
  const [perms, setPerms] = useState<RemoteAssistPermissions>(DEFAULT_REQUEST_PERMISSIONS)
  const [activeSession, setActiveSession] = useState<RemoteAssistSession | null>(null)
  const [incoming, setIncoming] = useState<IncomingRequest | null>(null)
  const [countdown, setCountdown] = useState<number>(30)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  // X-2：被控端画面回传是否正在发布（决定「停止画面回传」横幅与按钮）
  const [shareSending, setShareSending] = useState(false)
  // X-2：控制端画面订阅状态
  const [viewerStatus, setViewerStatus] = useState<'idle' | 'connecting' | 'live' | 'failed'>('idle')
  const [viewerReason, setViewerReason] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<AssistViewMode>('quality')

  const controlAreaRef = useRef<HTMLDivElement | null>(null)
  const countdownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // 鼠标移动事件节流：上次 mouse_move 发送时间戳，60Hz 限流
  const lastMouseMoveRef = useRef<number>(0)
  // 会话超时定时器引用
  const sessionTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // X-2：控制端画面订阅端（不进 voiceStore，避免污染语音状态）
  const viewerRef = useRef<RemoteAssistViewer | null>(null)
  const videoElRef = useRef<HTMLVideoElement | null>(null)
  // H14：被控端 nut.js 控制会话是否由本组件开启。用于保证 rc.start()/rc.stop()
  // 成对，并让「组件卸载」只在确实开启过控制时才停（否则 React StrictMode 的
  // mount→unmount→mount 双调用会把刚恢复的受控会话停掉）。
  const controlStartedRef = useRef<boolean>(false)
  // H14：控制事件监听 effect 只注册一次（[] 依赖），直接读 view/activeSession
  // 会拿到挂载时的陈旧闭包值，因此用 ref 镜像最新值供监听器判断。
  const viewRef = useRef<View>('idle')
  const activeSessionRef = useRef<RemoteAssistSession | null>(null)
  // X-2：控制端 viewer 是否已建立（stale 守卫用，避免旧会话的 connect 结果落到新会话上）
  const knownSessionIdRef = useRef<string | null>(null)

  // ───── A6-S2 剪贴板同步（DES-20261001-01 §7.3）─────
  // 「剪贴板同步」开关：默认开，持久化到 localStorage（rrt_rc_clipboard_sync）。
  // 关闭后：工具条按钮禁用、Ctrl+C 不再分流（走浏览器默认），被控端仍可被动收发
  //（开关是控制端会话级意愿；被控端防御靠 sessionId 校验与服务端路由）。
  const [clipboardSyncEnabled, setClipboardSyncEnabled] = useState<boolean>(() => {
    try { return localStorage.getItem('rrt_rc_clipboard_sync') !== 'false' } catch { return true }
  })
  // pull 请求在途集合：data 回程按 reqId 配对，防伪造/过期响应写剪贴板
  const pendingPullsRef = useRef<Set<string>>(new Set())

  const toggleClipboardSync = (on: boolean) => {
    setClipboardSyncEnabled(on)
    try { localStorage.setItem('rrt_rc_clipboard_sync', on ? 'true' : 'false') } catch { /* 无痕环境忽略 */ }
  }

  // ───── A7-S2 会话内聊天（DES-20261001-01 §8.2）─────
  const [chatMessages, setChatMessages] = useState<RCChatMessage[]>([])
  const chatSeqRef = useRef(0)

  // 轻量 toast（不依赖面板内联提示条，剪贴板/聊天事件在任意视图都可见）
  const toast = (title: string, content: string, type: 'info' | 'error' = 'info') => {
    try {
      useUIStore.getState().addToast({ type, title, content, duration: 3000 } as any)
    } catch { /* store 不可用时静默 */ }
  }

  // from → 展示名：优先服务端 fromName，其次 presence 成员，回退「对方」
  const resolveChatFromName = (from: string, fromName?: string): string => {
    if (fromName) return fromName
    if (from && from === currentUser?.id) return currentUser?.displayName || currentUser?.username || '我'
    return members.find((x: Presence) => x.userId === from)?.username || '对方'
  }

  const appendChatMessage = (msg: RCChatMessage) => {
    chatSeqRef.current += 1
    setChatMessages((prev) => [...prev, msg])
  }

  // 对端用户名解析（requester / target）
  const resolveUsername = (uid: string): string => {
    const m = members.find((x: Presence) => x.userId === uid)
    return m?.username || '未知用户'
  }

  // 发送 WebSocket 消息（使用 FeaturePanel 全局 helper）
  const sendWS = (msg: any): boolean => {
    const fn = (window as any).rrtSendWS as ((m: any) => void) | undefined
    if (!fn) return false
    fn(msg)
    return true
  }

  // 主进程 nut.js 控制会话的启停统一收敛到这两个 helper。
  // H14：此前只有「手动结束会话」一条路径调用 rc.stop()，其余终止路径
  // （对方结束、组件卸载）会把主进程的 controlActive 留在 true，
  // 使 ESC 全局快捷键不注销、注入门禁不关闭。
  const startRemoteControl = async (): Promise<void> => {
    const rc = (window as any).electronAPI?.remoteControl
    if (!rc || controlStartedRef.current) return
    await rc.start()
    controlStartedRef.current = true
  }

  const stopRemoteControl = async (): Promise<void> => {
    controlStartedRef.current = false
    const rc = (window as any).electronAPI?.remoteControl
    if (!rc || typeof rc.stop !== 'function') return
    try {
      // 某些运行环境（旧 preload / 测试替身）的 stop() 可能同步返回 undefined，
      // 直接 .catch() 会抛 TypeError，把终止路径变成一个未处理的 rejection。
      await rc.stop()
    } catch {
      // 主进程控制会话已随 ESC/对端终止自行退出：这里只同步簿记，异常不外抛。
    }
  }

  // ───── A6-S2 剪贴板收发（控制端主动 / 被控端被动）─────
  // C→S 契约：remote_assist_clipboard {sessionId, targetId, op:"push"|"pull", text?}
  //（控制端→）；remote_assist_clipboard_data {sessionId, targetId, reqId, text}（被控端→）。
  const getClipboardBridge = () => (window as any).electronAPI?.clipboard as
    | { readText: () => Promise<string>; writeText: (text: string) => Promise<unknown> }
    | undefined

  // 控制端：把一段本地文本 push 给被控端（按钮用本地剪贴板内容；Ctrl+C 分流用选区文本）
  const pushTextToRemote = async (text: string): Promise<void> => {
    const sess = activeSessionRef.current
    if (!sess || viewRef.current !== 'controlling') return
    if (!clipboardSyncEnabled) return
    if (!text) return
    if (isClipboardTextTooLarge(text)) {
      toast('复制到远程失败', '剪贴板内容超过 32KB 上限', 'error')
      return
    }
    sendWS({
      type: 'remote_assist_clipboard',
      payload: { sessionId: sess.id, targetId: sess.targetId, op: 'push', text },
    })
  }

  // 控制端：「复制到远程」按钮 —— 本地剪贴板 → push
  const handlePushClipboard = async (): Promise<void> => {
    if (!clipboardSyncEnabled) return
    const bridge = getClipboardBridge()
    if (!bridge?.readText) {
      toast('复制到远程失败', '当前环境不支持剪贴板读取', 'error')
      return
    }
    try {
      const text = await bridge.readText()
      await pushTextToRemote(text || '')
    } catch {
      toast('复制到远程失败', '读取本地剪贴板失败', 'error')
    }
  }

  // 控制端：「从远程复制」/ Ctrl+C 无选区分流 —— 发 pull，data 回程写本地剪贴板
  const handlePullClipboard = (): void => {
    const sess = activeSessionRef.current
    if (!sess || viewRef.current !== 'controlling') return
    if (!clipboardSyncEnabled) return
    const reqId = makeClipboardReqId()
    pendingPullsRef.current.add(reqId)
    sendWS({
      type: 'remote_assist_clipboard',
      payload: { sessionId: sess.id, targetId: sess.targetId, op: 'pull', reqId },
    })
  }

  // 被控端：收 push → 写本机剪贴板 + toast
  const handleControlledPush = async (sessionId: string, text: string): Promise<void> => {
    if (viewRef.current !== 'controlled' || sessionId !== activeSessionRef.current?.id) return
    const bridge = getClipboardBridge()
    if (!bridge?.writeText) return
    try {
      await bridge.writeText(text)
      toast('剪贴板同步', '对端已写入你的剪贴板')
    } catch {
      // 写入失败不打断会话（可能权限/IPC 瞬时抖动）
    }
  }

  // 被控端：收 pull → 读本机剪贴板回 data
  const handleControlledPull = async (sessionId: string, reqId: string): Promise<void> => {
    if (viewRef.current !== 'controlled' || sessionId !== activeSessionRef.current?.id) return
    const sess = activeSessionRef.current
    const bridge = getClipboardBridge()
    if (!sess || !bridge?.readText) return
    let text = ''
    try {
      text = (await bridge.readText()) || ''
    } catch {
      text = ''
    }
    sendWS({
      type: 'remote_assist_clipboard_data',
      payload: { sessionId, targetId: sess.requesterId, reqId, text },
    })
  }

  // 控制端：收 data → 校验 reqId 在途后写本地剪贴板 + toast
  const handleClipboardData = async (sessionId: string, reqId: string, text: string): Promise<void> => {
    if (viewRef.current !== 'controlling' || sessionId !== activeSessionRef.current?.id) return
    if (!pendingPullsRef.current.has(reqId)) return
    pendingPullsRef.current.delete(reqId)
    const bridge = getClipboardBridge()
    if (!bridge?.writeText) return
    try {
      await bridge.writeText(text)
      toast('剪贴板同步', '已把远程剪贴板复制到本机')
    } catch {
      toast('从远程复制失败', '写入本地剪贴板失败', 'error')
    }
  }

  // 控制端 Ctrl+C 智能分流（DES §7.3）：有本地选区/焦点在输入框 → 浏览器默认复制
  // + 顺带 push 选区文本；无选区 → 阻止默认并发 pull。
  const interceptCtrlC = (e: React.KeyboardEvent<HTMLDivElement>): boolean => {
    if (!(e.ctrlKey && (e.key === 'c' || e.key === 'C'))) return false
    // 剪贴板同步关闭：不拦截，浏览器默认行为原样保留
    if (!clipboardSyncEnabled) return false
    const { hasTextSelection, focusInEditable } = collectLocalSelectionState(document)
    if (resolveCopyIntent({ hasTextSelection, focusInEditable }) === 'pull') {
      e.preventDefault()
      handlePullClipboard()
      return true
    }
    // local-with-push：不 preventDefault（保留浏览器默认复制），顺带 push 选区文本
    let selText = ''
    try { selText = document.getSelection()?.toString() || '' } catch { selText = '' }
    if (selText) void pushTextToRemote(selText)
    return true
  }

  // ───── A7-S2 会话内聊天 ─────
  const handleChatSend = (text: string): void => {
    const sess = activeSessionRef.current
    if (!sess || (viewRef.current !== 'controlling' && viewRef.current !== 'controlled')) return
    const trimmed = (text || '').slice(0, 2000)
    if (!trimmed) return
    const peerId = viewRef.current === 'controlling' ? sess.targetId : sess.requesterId
    sendWS({
      type: 'remote_assist_chat',
      payload: { sessionId: sess.id, targetId: peerId, text: trimmed },
    })
    // 本地乐观回显（服务端不回显给发送者）
    appendChatMessage({
      id: `local-${++chatSeqRef.current}`,
      from: currentUser?.id || '',
      fromName: currentUser?.displayName || currentUser?.username || '我',
      text: trimmed,
      at: Date.now(),
      mine: true,
    })
  }

  // 会话终止路径共用的本地状态复位（A6/A7：pending pull 与聊天记录即焚）
  const resetSessionAuxState = (): void => {
    pendingPullsRef.current.clear()
    setChatMessages([])
  }

  // ───── X-2 被控端：画面回传发布 ─────
  // 调用点只有两处：被控端本人点「授权」之后、或刷新后恢复已授权会话时。
  // 绝不自动开启：permissions.screen 缺省 false，且以被控端本地收到的
  // incoming.permissions 为准（服务端也只在授权后透传）。
  const startShare = async (channelId: string): Promise<void> => {
    setShareSending(false)
    const res = await startAssistShare(channelId)
    setShareSending(res.ok)
    if (!res.ok) {
      // §5.5：探针不可用/发布失败一律降级为「无画面但会话继续」，不阻断控制通道
      setInfo(`画面回传未启动（${res.reason || '未知原因'}），会话继续，对方仍可盲操作`)
    } else {
      setInfo('画面回传已开启，对方将看到你的屏幕（可随时点「停止画面回传」）')
    }
  }

  const stopShare = async (): Promise<void> => {
    await stopAssistShare()
    setShareSending(false)
  }

  // ───── X-2 控制端：画面订阅 ─────
  const teardownViewer = (): void => {
    viewerRef.current?.disconnect()
    viewerRef.current = null
    setViewerStatus('idle')
    setViewerReason(null)
  }

  const setupViewer = async (session: RemoteAssistSession, channelId: string): Promise<void> => {
    if (!session.permissions.screen) {
      // screen=false：完全保持老行为（无 video，仅控制区）
      teardownViewer()
      return
    }
    if (viewerRef.current?.isConnected() && knownSessionIdRef.current === session.id) return
    teardownViewer()
    knownSessionIdRef.current = session.id
    setViewerStatus('connecting')
    const viewer = new RemoteAssistViewer({ mode: viewMode })
    viewerRef.current = viewer
    const res = await viewer.connect(channelId)
    // 守卫：等待期间会话可能已结束/被替换，此时丢弃本次结果并立即拆除
    if (viewerRef.current !== viewer) return
    if (!res.ok) {
      setViewerStatus('failed')
      setViewerReason(res.reason || null)
      setInfo(`画面订阅失败（${res.reason || '未知原因'}），可继续盲操作`)
      return
    }
    if (videoElRef.current) viewer.attach(videoElRef.current)
    setViewerStatus('live')
  }

  // H14：把最新 view/activeSession 镜像进 ref，供只注册一次的监听器判断。
  useEffect(() => {
    viewRef.current = view
  }, [view])
  useEffect(() => {
    activeSessionRef.current = activeSession
  }, [activeSession])

  // 监听 App.tsx 转发过来的 remote_assist 事件
  useEffect(() => {
    const handler = (e: Event) => {
      const ce = e as CustomEvent<{ type: string; payload: any }>
      const { type, payload } = ce.detail || {}
      if (!type || !payload) return

      switch (type) {
        case 'remote_assist_request': {
          // 收到对端发起的控制请求 → 展示授权弹窗并启动倒计时
          setIncoming({
            sessionId: payload.sessionId,
            requesterId: payload.requesterId,
            channelId: payload.channelId,
            // 归一化：旧服务端/旧客户端载荷不含 screen → false（保持盲操作）
            permissions: normalizePermissions(payload.permissions),
            expiresAt: payload.expiresAt,
          })
          setView('incoming')
          setError(null)
          break
        }
        case 'remote_assist_authorize': {
          // 对端已授权 → 切换到控制视图
          setInfo('对方已授权远程控制，开始建立控制通道')
          setActiveSession({
            id: payload.sessionId,
            requesterId: payload.requesterId,
            targetId: payload.targetId,
            channelId: payload.channelId,
            status: 'authorized',
            permissions: normalizePermissions(payload.permissions),
            expiresAt: '',
            createdAt: '',
          })
          setView('controlling')
          break
        }
        case 'remote_assist_reject': {
          setError('对方拒绝了远程协助请求')
          setView('idle')
          setActiveSession(null)
          teardownViewer()
          break
        }
        case 'remote_assist_end': {
          // M10：服务端强制结束（reason=duration_limit）与用户结束共用这一
          // 事件类型；前者给出明确的「已达 30 分钟上限」提示，其余保持原样。
          // 两条路径的清理动作完全一致：复位视图 + 停主进程控制会话 +
          // 停画面回传 + 断开 viewer。
          if (payload?.reason === 'duration_limit') {
            setInfo('远程协助会话已达 30 分钟上限，已自动结束')
          } else {
            setInfo(`远程协助会话已结束（${payload?.reason || 'unknown'}）`)
          }
          setView('idle')
          setActiveSession(null)
          setIncoming(null)
          resetSessionAuxState()
          // H14：对方结束会话（或服务端超时）时也要停掉被控端的主进程控制会话。
          void stopRemoteControl()
          // X-2：同时拆掉两条链路——被控端停画面回传，控制端断开 viewer
          void stopAssistShare()
          setShareSending(false)
          teardownViewer()
          break
        }
        case 'remote_assist_control': {
          // 被控端：收到控制事件并应用到本机
          // 桌面端可通过 electronAPI 调用原生输入 API 执行（此处仅记录演示）
          // H14 纵深防御：仅当本端确实处于被控状态、且事件 sessionId 与当前
          // 已授权会话一致时才应用。服务端已做同样的校验（hub.go 的
          // OnRemoteAssistControl），这里防的是旧版/漏配校验的服务端。
          if (viewRef.current !== 'controlled') break
          if (!payload.sessionId || payload.sessionId !== activeSessionRef.current?.id) break
          applyControlEvent(payload)
          break
        }
        case 'remote_assist_clipboard_push': {
          // A6-S2：控制端推来的剪贴板内容 → 被控端写本机剪贴板 + toast。
          // 服务端只投给 target；此处再按视图 + sessionId 防御（旧服务端/伪造事件）。
          void handleControlledPush(String(payload.sessionId || ''), String(payload.text ?? ''))
          break
        }
        case 'remote_assist_clipboard_pull': {
          // A6-S2：控制端请求读取被控端剪贴板 → 读后以 data 回程（reqId 配对）。
          void handleControlledPull(String(payload.sessionId || ''), String(payload.reqId || ''))
          break
        }
        case 'remote_assist_clipboard_data': {
          // A6-S2：被控端回传的剪贴板内容 → 控制端写本机剪贴板（reqId 必须在途）。
          void handleClipboardData(String(payload.sessionId || ''), String(payload.reqId || ''), String(payload.text ?? ''))
          break
        }
        case 'remote_assist_chat': {
          // A7-S2：会话内聊天（双方可收）。只接受当前会话的消息——
          // 第三者/旧会话的 chat 一律丢弃（服务端已按双方定向，此处为纵深防御）。
          if (!payload.sessionId || payload.sessionId !== activeSessionRef.current?.id) break
          if (viewRef.current !== 'controlling' && viewRef.current !== 'controlled') break
          const from = String(payload.from || '')
          const text = String(payload.text ?? '')
          if (!text) break
          // 监听器只注册一次，用户/成员列表必须即时从 store 读（不能用挂载期闭包）
          const selfId = useAuthStore.getState().user?.id
          const mems = usePresenceStore.getState().members
          const fallbackName = from === selfId
            ? (useAuthStore.getState().user?.displayName || useAuthStore.getState().user?.username || '我')
            : ((mems as Presence[]).find((x) => x.userId === from)?.username || '对方')
          appendChatMessage({
            id: `ws-${++chatSeqRef.current}`,
            from,
            fromName: payload.fromName || fallbackName,
            text,
            at: typeof payload.at === 'number' ? payload.at : Date.now(),
            mine: !!selfId && from === selfId,
          })
          break
        }
      }
    }
    window.addEventListener('rrt:remote_assist', handler as EventListener)
    return () => window.removeEventListener('rrt:remote_assist', handler as EventListener)
  }, [])

  // 倒计时：incoming 状态下显示剩余秒数
  useEffect(() => {
    if (view !== 'incoming' || !incoming) {
      if (countdownTimerRef.current) {
        clearInterval(countdownTimerRef.current)
        countdownTimerRef.current = null
      }
      return
    }
    const expires = new Date(incoming.expiresAt).getTime()
    const tick = () => {
      const remain = Math.max(0, Math.ceil((expires - Date.now()) / 1000))
      setCountdown(remain)
      if (remain <= 0) {
        setIncoming(null)
        setView('idle')
        setError('远程协助请求已超时')
        if (countdownTimerRef.current) {
          clearInterval(countdownTimerRef.current)
          countdownTimerRef.current = null
        }
      }
    }
    tick()
    countdownTimerRef.current = setInterval(tick, 1000)
    return () => {
      if (countdownTimerRef.current) {
        clearInterval(countdownTimerRef.current)
        countdownTimerRef.current = null
      }
    }
  }, [view, incoming])

  // 发起请求
  const handleSendRequest = async () => {
    // NJ-16：频道上下文改为可选——无频道上下文（刚进入空间未选频道）也能发起，
    // 不再误报「请先选择一个频道」/服务端「频道不存在」。有值才随请求携带。
    if (!targetId) {
      setError('请选择目标用户')
      return
    }
    setError(null)
    setInfo(null)
    setView('requesting')
    try {
      const res: any = await apiPost('/api/remote-assist/request', {
        targetId,
        ...(activeChannelId ? { channelId: activeChannelId } : {}),
        permissions: perms,
      })
      const session = res?.data?.session
      if (session) {
        setActiveSession(session)
        setInfo('已发送请求，等待对方授权（30 秒倒计时）')
      }
    } catch (err: any) {
      setError(err?.message || '发起请求失败')
      setView('idle')
    }
  }

  // 被控端：授权
  // 注意：这里点「授权」即**一次同意请求方列出的全部权限**（§4.2/§八.3）。
  // 关键帧：screen 只有在请求方请求了、且被控端本人在此确认后才会启动画面回传。
  const handleAuthorize = async () => {
    if (!incoming) return
    try {
      await apiPost(`/api/remote-assist/${incoming.sessionId}/authorize`)
      // 启动主进程 nut.js 控制会话（注册 ESC 终止快捷键）
      await startRemoteControl()
      const session: RemoteAssistSession = {
        id: incoming.sessionId,
        requesterId: incoming.requesterId,
        targetId: currentUser?.id || '',
        channelId: incoming.channelId,
        status: 'authorized',
        permissions: incoming.permissions,
        expiresAt: '',
        createdAt: '',
      }
      setActiveSession(session)
      setView('controlled')
      setIncoming(null)
      setInfo('已授权，对方可以开始远程控制（按 ESC 可紧急终止）')
      // X-2：仅当授权包含 screen 时才启动画面回传（默认关闭，绝不自动开启）
      if (session.permissions.screen) {
        await startShare(session.channelId)
      }
    } catch (err: any) {
      setError(err?.message || '授权失败')
    }
  }

  // 被控端：拒绝
  const handleReject = async () => {
    if (!incoming) return
    try {
      await apiPost(`/api/remote-assist/${incoming.sessionId}/reject`)
    } catch (err: any) {
      setError(err?.message || '拒绝失败')
    } finally {
      setIncoming(null)
      setView('idle')
    }
  }

  // 任一方：结束会话
  const handleEnd = async () => {
    if (!activeSession) return
    try {
      await apiPost(`/api/remote-assist/${activeSession.id}/end`)
    } catch (err: any) {
      setError(err?.message || '结束会话失败')
    } finally {
      // 停止主进程 nut.js 控制会话（注销 ESC 快捷键）
      await stopRemoteControl()
      // X-2：媒体链路必须与控制链路一起拆（§4.3）
      await stopAssistShare()
      setShareSending(false)
      teardownViewer()
      setView('idle')
      setActiveSession(null)
      resetSessionAuxState()
      setInfo('远程协助会话已结束')
    }
  }

  // 控制端：发送鼠标/键盘事件（通过 WebSocket）
  const sendControlEvent = (eventType: string, data: any) => {
    if (!activeSession) return
    sendWS({
      type: 'remote_assist_control',
      payload: {
        sessionId: activeSession.id,
        targetId: activeSession.targetId,
        eventType,
        data,
      },
    })
  }

  // 控制端：捕获鼠标事件并发送（仅当 mouse 权限开启）
  // mouse_move 节流到 60Hz，避免淹没 WebSocket/DataChannel；mouse_down/mouse_up 立即发送
  const handleMouseEvent = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!activeSession?.permissions.mouse) return
    const rect = controlAreaRef.current?.getBoundingClientRect()
    if (!rect) return
    const x = (e.clientX - rect.left) / rect.width
    const y = (e.clientY - rect.top) / rect.height
    const type = e.type === 'mousedown' ? 'mouse_down' : e.type === 'mouseup' ? 'mouse_up' : 'mouse_move'
    if (type === 'mouse_move') {
      const now = Date.now()
      if (now - lastMouseMoveRef.current < MOUSE_MOVE_THROTTLE_MS) return
      lastMouseMoveRef.current = now
    }
    sendControlEvent(type, { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)), button: e.button })
  }

  // 控制端：捕获键盘事件并发送（仅当 keyboard 权限开启）
  // 同时传 keyCode（数字，供被控端直接转发到 nut.js）和 code（字符串，作 fallback）
  const handleKeyEvent = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // A6-S2：远程视图聚焦时 Ctrl+C 智能分流（有本地选区→默认复制+push；无选区→pull），
    // 不再把 Ctrl+C 作为 key_down 发给远程（否则远程侧会触发它自己的复制）。
    if (interceptCtrlC(e)) return
    if (!activeSession?.permissions.keyboard) return
    const type = e.type === 'keydown' ? 'key_down' : 'key_up'
    const keyCode = typeof e.keyCode === 'number' && e.keyCode > 0 ? e.keyCode : codeToKeyCode(e.code)
    sendControlEvent(type, {
      keyCode,
      key: e.key,
      code: e.code,
      modifiers: { ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey },
    })
    e.preventDefault()
  }

  // 被控端：应用收到的控制事件
  // 桌面客户端通过 electronAPI.remoteControl 桥接主进程 nut.js 注入鼠标/键盘事件。
  // Web 端无 electronAPI，事件被忽略（符合"仅 Win 可被控"的权限模型）。
  const applyControlEvent = async (payload: any) => {
    const rc = (window as any).electronAPI?.remoteControl
    if (!rc) return // 非桌面端无法注入
    const { eventType, data } = payload || {}
    try {
      switch (eventType) {
        case 'mouse_move':
          await rc.move(data.x, data.y)
          break
        case 'mouse_down':
          await rc.move(data.x, data.y)
          await rc.button(mapMouseButton(data.button), true)
          break
        case 'mouse_up':
          await rc.move(data.x, data.y)
          await rc.button(mapMouseButton(data.button), false)
          break
        case 'wheel':
          await rc.scroll(data.deltaY || 0)
          break
        case 'key_down':
          if (data.keyCode > 0) await rc.keyEvent(data.keyCode, true)
          break
        case 'key_up':
          if (data.keyCode > 0) await rc.keyEvent(data.keyCode, false)
          break
        default:
          // 未知事件类型忽略
          break
      }
    } catch {
      // 单次指令失败不中断会话（可能因 IPC 瞬时抖动）
    }
  }

  // 在组件挂载时拉取一次活跃会话列表，便于刷新后恢复状态
  useEffect(() => {
    apiGet('/api/remote-assist/sessions')
      .then((res: any) => {
        const list: RemoteAssistSession[] = res?.data?.sessions || []
        if (list.length > 0) {
          const s = list[0]
          // 刷新恢复：权限同样要归一化，避免旧会话行（无 screen 字段）被误判
          s.permissions = normalizePermissions(s.permissions)
          setActiveSession(s)
          if (s.status === 'authorized') {
            setView(s.requesterId === currentUser?.id ? 'controlling' : 'controlled')
            if (s.requesterId !== currentUser?.id) {
              // 被控方刷新后恢复：重新启动主进程控制会话
              void startRemoteControl().catch(() => {})
              // X-2：若授权包含 screen 且原生发布已随刷新中断，则重新启动画面回传。
              // isAssistShareActive() 保证不会对已在发布的连接重复发起。
              if (s.permissions.screen && !isAssistShareActive()) {
                void startShare(s.channelId)
              }
            }
          }
        }
      })
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 被控端：监听主进程 ESC 键终止事件（remote-control:ended）
  // 主进程 remoteControl.ts 注册了 ESC 全局快捷键，按下时通过 IPC 通知渲染进程。
  // 收到后立即结束会话并清理状态。
  useEffect(() => {
    const rc = (window as any).electronAPI?.remoteControl
    if (!rc || typeof rc.onEnded !== 'function') return
    const unsubscribe = rc.onEnded((reason: string) => {
      setInfo(`远程控制已终止（原因：${reason}）`)
      setView('idle')
      setActiveSession(null)
      resetSessionAuxState()
      // 主进程在 ESC 分支里已自行 stopControl()，这里只同步本组件的簿记。
      controlStartedRef.current = false
      // X-2：ESC 紧急终止必须同时停画面回传（§4.3）
      void stopAssistShare()
      setShareSending(false)
      // 通知对端控制方会话已结束（被控方主动终止）
      if (activeSession) {
        apiPost(`/api/remote-assist/${activeSession.id}/end`).catch(() => {})
      }
    })
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe()
    }
  }, [activeSession])

  // H14：组件卸载（关闭面板 / 切换页面）时停止被控端的主进程控制会话，
  // 避免 controlActive 残留。仅在确实由本组件开启过控制时停止。
  // X-2：画面回传是同一条"被控端主动中断"链路，一并停止；控制端的 viewer
  // 连接也必须断开（否则房间连接会在面板关闭后悬挂）。
  useEffect(() => {
    return () => {
      if (controlStartedRef.current) void stopRemoteControl()
      if (isAssistShareActive()) void stopAssistShare()
      viewerRef.current?.disconnect()
      viewerRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // X-2 控制端：进入 controlling 视图且有 screen 权限时建立订阅，退出时拆除。
  // 依赖只有 view：会话内容变化不会导致重复连接（viewer 内部幂等）。
  useEffect(() => {
    if (view !== 'controlling') {
      teardownViewer()
      return
    }
    const sess = activeSessionRef.current
    if (!sess) return
    void setupViewer(sess, sess.channelId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view])

  // X-2 控制端：画质/流畅切换（复用连接，只改订阅的轨）
  useEffect(() => {
    viewerRef.current?.setMode(viewMode)
  }, [viewMode])

  // X-2 控制端：<video> 元素挂载/卸载时同步给 viewer
  const bindVideoEl = (el: HTMLVideoElement | null): void => {
    videoElRef.current = el
    if (el && viewerRef.current?.isConnected()) viewerRef.current.attach(el)
    else viewerRef.current?.attach(null)
  }

  // 会话超时：controlling/controlled 状态下启动 30 分钟倒计时，到期自动终止
  // 防止被控方遗忘挂机导致安全风险
  useEffect(() => {
    if (view !== 'controlling' && view !== 'controlled') {
      if (sessionTimeoutRef.current) {
        clearTimeout(sessionTimeoutRef.current)
        sessionTimeoutRef.current = null
      }
      return
    }
    sessionTimeoutRef.current = setTimeout(() => {
      setInfo('远程协助会话已达最大时长（30 分钟），自动终止')
      handleEnd()
    }, REMOTE_ASSIST_MAX_DURATION_MS)
    return () => {
      if (sessionTimeoutRef.current) {
        clearTimeout(sessionTimeoutRef.current)
        sessionTimeoutRef.current = null
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view])

  // ───── 渲染 ─────

  return (
    <div className="feature-panel" role="main" aria-label="远程协助面板">
      <div className="feature-panel-header" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Monitor size={18} aria-hidden="true" />
        <span>远程协助</span>
      </div>

      {error && (
        <div role="alert" style={{ marginTop: 12, padding: '8px 12px', background: 'rgba(231,76,60,0.1)', border: '1px solid rgba(231,76,60,0.3)', borderRadius: 6, color: '#e74c3c', fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{error}</span>
          <button onClick={() => setError(null)} style={{ marginLeft: 'auto', background: 'none', border: 'none', color: '#e74c3c', cursor: 'pointer' }} aria-label="关闭错误提示">×</button>
        </div>
      )}
      {info && (
        <div style={{ marginTop: 12, padding: '8px 12px', background: 'rgba(52,152,219,0.1)', border: '1px solid rgba(52,152,219,0.3)', borderRadius: 6, color: '#3498db', fontSize: 13 }}>
          {info}
        </div>
      )}

      {/* 发起请求区 */}
      {(view === 'idle' || view === 'requesting') && !incoming && (
        <div style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ fontSize: 14, color: 'var(--text-secondary)' }}>
            选择一位空间成员发起远程协助请求。对方需在 30 秒内授权才能建立控制通道。
          </div>
          <div>
            <label htmlFor="ra-target" style={{ display: 'block', fontSize: 13, marginBottom: 4 }}>目标用户</label>
            <select
              id="ra-target"
              value={targetId}
              onChange={(e) => setTargetId(e.target.value)}
              style={{ width: '100%', padding: '8px 10px', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)', border: '1px solid var(--border-color)' }}
            >
              <option value="">请选择...</option>
              {members.filter((m) => m.status !== 'offline' && m.userId !== currentUser?.id).map((m) => (
                <option key={m.userId} value={m.userId}>{m.username}</option>
              ))}
            </select>
          </div>
          <div>
            <label style={{ display: 'block', fontSize: 13, marginBottom: 6 }}>请求权限</label>
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={perms.mouse}
                  onChange={(e) => setPerms((p) => ({ ...p, mouse: e.target.checked }))}
                />
                <MousePointer2 size={14} aria-hidden="true" /> 鼠标控制
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={perms.keyboard}
                  onChange={(e) => setPerms((p) => ({ ...p, keyboard: e.target.checked }))}
                />
                <Keyboard size={14} aria-hidden="true" /> 键盘控制
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={perms.screen}
                  onChange={(e) => setPerms((p) => ({ ...p, screen: e.target.checked }))}
                />
                <ScreenShare size={14} aria-hidden="true" /> 屏幕画面（对方需明确同意）
              </label>
            </div>
          </div>
          <button
            onClick={handleSendRequest}
            disabled={view === 'requesting' || !targetId}
            style={{
              padding: '8px 16px', borderRadius: 6, border: 'none',
              background: view === 'requesting' ? 'var(--bg-tertiary)' : 'var(--accent)',
              color: '#fff', fontSize: 14, cursor: view === 'requesting' || !targetId ? 'not-allowed' : 'pointer',
            }}
          >
            {view === 'requesting' ? '请求中...' : '发起远程协助请求'}
          </button>
        </div>
      )}

      {/* 被控端授权弹窗 */}
      {view === 'incoming' && incoming && (
        <div role="dialog" aria-modal="true" aria-label="远程协助授权" style={{
          marginTop: 16, padding: 16, background: 'var(--bg-secondary)',
          border: '1px solid var(--border-color)', borderRadius: 8,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <AlertTriangle size={16} color="#f39c12" aria-hidden="true" />
            <strong style={{ fontSize: 14 }}>收到远程协助请求</strong>
          </div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 12 }}>
            <strong>{resolveUsername(incoming.requesterId)}</strong> 请求远程控制你的电脑
            <br />
            请求权限：{describePermissions(incoming.permissions)}
          </div>
          {/* X-2 §4.2/§5.4：画面回传必须在授权弹窗里明示——整屏（含通知、密码框、
              其他窗口）都会被对方看到，且只有被控端本人点「授权」才会开始。 */}
          {incoming.permissions.screen && (
            <div style={{
              marginBottom: 12, padding: '8px 10px', borderRadius: 6, fontSize: 13,
              background: 'rgba(231,76,60,0.1)', border: '1px solid rgba(231,76,60,0.35)', color: '#e74c3c',
              display: 'flex', gap: 6, alignItems: 'flex-start',
            }}>
              <ScreenShare size={14} aria-hidden="true" style={{ marginTop: 2, flexShrink: 0 }} />
              <span>
                对方将看到你的屏幕（当前主显示器全屏）。若你的屏幕上有密码、通知或其他窗口，也会一并被看到。
                授权后可在面板上随时点「停止画面回传」。
              </span>
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 12, fontSize: 13, color: '#f39c12' }}>
            <Clock size={14} aria-hidden="true" />
            <span>剩余 {countdown} 秒</span>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              onClick={handleAuthorize}
              style={{
                flex: 1, padding: '8px 12px', borderRadius: 6, border: 'none',
                background: '#2ecc71', color: '#fff', fontSize: 13, cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4,
              }}
            >
              <Check size={14} aria-hidden="true" /> 授权
            </button>
            <button
              onClick={handleReject}
              style={{
                flex: 1, padding: '8px 12px', borderRadius: 6, border: 'none',
                background: '#e74c3c', color: '#fff', fontSize: 13, cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4,
              }}
            >
              <X size={14} aria-hidden="true" /> 拒绝
            </button>
          </div>
        </div>
      )}

      {/* 控制端：远程控制视图 */}
      {view === 'controlling' && activeSession && (
        <div style={{ marginTop: 16, display: 'flex', gap: 12, alignItems: 'flex-start' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 8 }}>
            正在远程控制 <strong>{resolveUsername(activeSession.targetId)}</strong> 的电脑
            <br />
            授权权限：{describePermissions(activeSession.permissions)}
          </div>
          {/* A6-S2：剪贴板同步开关（会话头部；默认开，localStorage 持久化） */}
          <label
            data-testid="rc-clipboard-sync-label"
            style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)', marginBottom: 8, cursor: 'pointer' }}
          >
            <input
              type="checkbox"
              data-testid="rc-clipboard-sync"
              checked={clipboardSyncEnabled}
              onChange={(e) => toggleClipboardSync(e.target.checked)}
            />
            剪贴板同步
          </label>
          {/* A6-S2：剪贴板工具条（开关关闭时禁用） */}
          <div style={{ display: 'flex', gap: 8, marginBottom: 8 }} role="toolbar" aria-label="剪贴板工具条">
            <button
              type="button"
              data-testid="rc-clipboard-push"
              onClick={() => void handlePushClipboard()}
              disabled={!clipboardSyncEnabled}
              title="把本机剪贴板内容推送给对方"
              style={{
                padding: '5px 10px', borderRadius: 6, fontSize: 12, cursor: clipboardSyncEnabled ? 'pointer' : 'not-allowed',
                border: '1px solid var(--border-color)', background: 'transparent', color: clipboardSyncEnabled ? 'var(--text-primary)' : 'var(--text-secondary)',
                display: 'flex', alignItems: 'center', gap: 4,
              }}
            >
              <Clipboard size={12} aria-hidden="true" /> 复制到远程
            </button>
            <button
              type="button"
              data-testid="rc-clipboard-pull"
              onClick={handlePullClipboard}
              disabled={!clipboardSyncEnabled}
              title="读取对方剪贴板内容到本机"
              style={{
                padding: '5px 10px', borderRadius: 6, fontSize: 12, cursor: clipboardSyncEnabled ? 'pointer' : 'not-allowed',
                border: '1px solid var(--border-color)', background: 'transparent', color: clipboardSyncEnabled ? 'var(--text-primary)' : 'var(--text-secondary)',
                display: 'flex', alignItems: 'center', gap: 4,
              }}
            >
              <Clipboard size={12} aria-hidden="true" /> 从远程复制
            </button>
          </div>
          {/* X-2：画面回传区。此前这里只有一块占位 div（盲操作），现在渲染被控端回传的实时画面。
              screen=false（老行为/被控端不授权画面）时不渲染 video，保持纯控制区。 */}
          {activeSession.permissions.screen && (
            <div style={{ marginBottom: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, fontSize: 13 }}>
                {viewerStatus === 'live' ? (
                  <span style={{ color: '#2ecc71', display: 'flex', alignItems: 'center', gap: 4 }}>
                    <Eye size={14} aria-hidden="true" /> 画面已连接
                  </span>
                ) : viewerStatus === 'connecting' ? (
                  <span style={{ color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 4 }}>
                    <Eye size={14} aria-hidden="true" /> 正在连接画面...
                  </span>
                ) : viewerStatus === 'failed' ? (
                  <span style={{ color: '#f39c12', display: 'flex', alignItems: 'center', gap: 4 }}>
                    <EyeOff size={14} aria-hidden="true" /> 画面不可用{viewerReason ? `（${viewerReason}）` : ''}
                  </span>
                ) : (
                  <span style={{ color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 4 }}>
                    <EyeOff size={14} aria-hidden="true" /> 等待被控端回传画面
                  </span>
                )}
                <div style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
                  {(['quality', 'smooth'] as AssistViewMode[]).map((m) => (
                    <button
                      key={m}
                      onClick={() => setViewMode(m)}
                      aria-pressed={viewMode === m}
                      style={{
                        padding: '2px 8px', borderRadius: 4, fontSize: 12, cursor: 'pointer',
                        border: '1px solid var(--border-color)',
                        background: viewMode === m ? 'var(--accent)' : 'transparent',
                        color: viewMode === m ? '#fff' : 'var(--text-secondary)',
                      }}
                    >
                      {m === 'quality' ? '画质' : '流畅'}
                    </button>
                  ))}
                </div>
              </div>
              <video
                ref={bindVideoEl}
                autoPlay
                playsInline
                muted
                aria-label="被控端屏幕画面"
                data-testid="remote-assist-video"
                style={{
                  width: '100%', height: 320, borderRadius: 8, objectFit: 'contain',
                  background: '#000', border: '1px solid var(--border-color)', display: 'block',
                }}
              />
            </div>
          )}
          <div
            ref={controlAreaRef}
            onMouseMove={handleMouseEvent}
            onMouseDown={handleMouseEvent}
            onMouseUp={handleMouseEvent}
            onKeyDown={handleKeyEvent}
            onKeyUp={handleKeyEvent}
            tabIndex={0}
            role="application"
            aria-label="远程控制区域，点击聚焦后可发送键盘事件"
            style={{
              width: '100%', height: activeSession.permissions.screen ? 72 : 320, borderRadius: 8,
              background: 'var(--bg-tertiary)', border: '2px dashed var(--border-color)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              color: 'var(--text-secondary)', fontSize: 13, outline: 'none',
              cursor: activeSession.permissions.mouse ? 'crosshair' : 'default',
            }}
          >
            {activeSession.permissions.screen
              ? '点击此处聚焦后发送键盘/鼠标事件（坐标为整屏比例）'
              : '点击此处聚焦后发送键盘事件，移动鼠标发送坐标'}
          </div>
          <button
            onClick={handleEnd}
            style={{
              marginTop: 12, padding: '8px 16px', borderRadius: 6, border: 'none',
              background: '#e74c3c', color: '#fff', fontSize: 13, cursor: 'pointer',
              display: 'flex', alignItems: 'center', gap: 4,
            }}
          >
            <PhoneOff size={14} aria-hidden="true" /> 结束会话
          </button>
          </div>
          {/* A7-S2：会话内聊天条（控制端右侧） */}
          <RCChatStrip
            messages={chatMessages}
            onSend={handleChatSend}
            peerLabel={resolveUsername(activeSession.targetId)}
          />
        </div>
      )}

      {/* 被控端：远程被控制视图 */}
      {view === 'controlled' && activeSession && (
        <div style={{ marginTop: 16, display: 'flex', gap: 12, alignItems: 'flex-start' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 8 }}>
            <strong>{resolveUsername(activeSession.requesterId)}</strong> 正在远程控制你的电脑
            <br />
            授权权限：{describePermissions(activeSession.permissions)}
          </div>
          {/* X-2 §4.3：画面回传的常驻提示 + 独立「停止画面回传」（保留会话与鼠标/键盘）。
              授权了画面权限但发布失败（探针不可用等）时给出明确降级提示。 */}
          {activeSession.permissions.screen && shareSending && (
            <div style={{
              padding: 12, borderRadius: 8, background: 'rgba(231,76,60,0.12)',
              border: '1px solid rgba(231,76,60,0.45)', color: '#e74c3c', fontSize: 13,
              display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8,
            }}>
              <ScreenShare size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
              <strong>你的屏幕正在被回传</strong>（对方能看到你的整屏画面）
              <button
                onClick={() => void stopShare()}
                style={{
                  marginLeft: 'auto', padding: '6px 12px', borderRadius: 6, border: 'none',
                  background: '#e74c3c', color: '#fff', fontSize: 12, cursor: 'pointer', flexShrink: 0,
                }}
              >
                停止画面回传
              </button>
            </div>
          )}
          {activeSession.permissions.screen && !shareSending && (
            <div style={{
              padding: 10, borderRadius: 8, background: 'var(--bg-tertiary)',
              border: '1px solid var(--border-color)', color: 'var(--text-secondary)', fontSize: 13,
              display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8,
            }}>
              <EyeOff size={14} aria-hidden="true" />
              <span>画面回传未开启（对方只能盲操作）</span>
              <button
                onClick={() => void startShare(activeSession.channelId)}
                style={{
                  marginLeft: 'auto', padding: '6px 12px', borderRadius: 6,
                  border: '1px solid var(--border-color)', background: 'transparent',
                  color: 'var(--text-primary)', fontSize: 12, cursor: 'pointer',
                }}
              >
                开启画面回传
              </button>
            </div>
          )}
          <div style={{
            padding: 16, borderRadius: 8, background: 'rgba(243,156,18,0.1)',
            border: '1px solid rgba(243,156,18,0.3)', color: '#f39c12', fontSize: 13,
          }}>
            <AlertTriangle size={14} aria-hidden="true" style={{ display: 'inline', marginRight: 6 }} />
            被控端：所有控制事件正在被记录到审计日志
          </div>
          <button
            onClick={handleEnd}
            style={{
              marginTop: 12, padding: '8px 16px', borderRadius: 6, border: 'none',
              background: '#e74c3c', color: '#fff', fontSize: 13, cursor: 'pointer',
              display: 'flex', alignItems: 'center', gap: 4,
            }}
          >
            <PhoneOff size={14} aria-hidden="true" /> 终止受控
          </button>
          </div>
          {/* A7-S2：会话内聊天条（被控端右侧） */}
          <RCChatStrip
            messages={chatMessages}
            onSend={handleChatSend}
            peerLabel={resolveUsername(activeSession.requesterId)}
          />
        </div>
      )}
    </div>
  )
}
