import { useState, useEffect, useCallback, useRef } from 'react'
import {
  Globe, Wifi, WifiOff, Copy, Check, Shield,
  Play, StopCircle, Server, Activity,
  RefreshCw, AlertTriangle, Loader2, ChevronRight
} from 'lucide-react'
import { getVirtualNetStatus, getVirtualNetNodes, connectVirtualNet, disconnectVirtualNet, reportVirtualNetIP } from '../../shared/api-core'
import { useUIStore } from '@stores/ui/uiStore'
import { UiCollapsible } from '@components/ui/UiCollapsible'
// task-151：EasyTier 组件缺失时「查看原因 / 复制诊断」可读文本（纯函数，便于单测）
import { formatEasyTierFailureReport } from '@lib/diagnosticsReport'
import { UiContextMenu } from '@components/ui/UiContextMenu'

// ============================================================
// 类型定义（DES-2026-0731-03 §3）
// ============================================================

interface VNetNode {
  id: string
  name: string
  hostname?: string
  ip: string
  status: string
  isSelf?: boolean
  lastSeen?: string
  os?: string
}

/** getEasyTierStatus().peers[i] —— 全部可选，软呈现：缺失即不渲染 */
interface PeerQuality {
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
}

interface EtStatus {
  running: boolean
  pid?: number
  virtualIp?: string
  error?: string
  natType?: string
  link?: {
    natType?: string
    tcpNatType?: string
    rxBps?: number
    txBps?: number
    peerCount?: number
  }
  peers?: PeerQuality[]
}

type ConnState = 'unavailable' | 'disconnected' | 'connecting' | 'connected' | 'disconnecting' | 'error'

// ============================================================
// 常量与工具（面板级常量，不再散落硬编码 —— DES §5.1）
// ============================================================

const COLOR = { online: '#2ecc71', warn: '#f1c40f', offline: '#7f8c8d' } as const

/** 渲染层连接看门狗（NJ-34）：主进程验证窗口 60s 内必回结果，留 30s 余量；
 * 超过后仍停留「连接中」（IPC 链路异常等）则本地兜底回滚为可重试态 */
export const CONNECT_WATCHDOG_MS = 90_000

type LatencyClass = 'good' | 'fair' | 'poor'
const latencyClass = (ms: number): LatencyClass => (ms < 50 ? 'good' : ms < 150 ? 'fair' : 'poor')

const formatBps = (bps?: number): string | null => {
  if (bps == null) return null
  if (bps < 1024) return `${bps} B/s`
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`
  return `${(bps / 1024 / 1024).toFixed(1)} MB/s`
}

/** cost==1 → 直连（p2p），否则中转（镜像 easytier-cli 派生规则） */
const isDirect = (cost?: number): boolean | null => (cost == null ? null : cost === 1)

/** 主进程 error 文本 → 用户可读文案（DES §3.5） */
const mapError = (raw: string): string => {
  if (!raw) return '连接失败，请重试'
  // NJ-34：主进程连接验证超时 / 启动失败文案已含真实原因（日志尾部）与
  // 可行动指引（UAC 确认 / 手动清理），原样透传，不再二次改写丢失信息
  if (raw.includes('连接超时')) return raw
  if (raw.startsWith('EasyTier 启动失败')) return raw
  if (raw.includes('UAC 提权失败') || raw.includes('拒绝了管理员权限'))
    return '需要管理员授权才能创建虚拟网卡，请点击重试并在弹窗中选择"是"'
  if (raw.includes('已在运行')) return '已有连接在进行，请先断开'
  if (raw.includes('二进制未找到') || raw.includes('二进制缺失')) return 'EasyTier 组件缺失，请重新安装客户端'
  if (raw.includes('启动后立即退出')) return '虚拟网卡启动失败，请尝试以管理员身份运行客户端'
  if (raw.includes('VIRTUALNET_DISABLED')) return '服务器未开启该功能'
  if (raw.includes('VIRTUALNET_QUOTA_EXCEEDED')) return '节点数已满，请联系管理员'
  // ALREADY_CONNECTED 已由 handleConnect 幂等重连处理，理论上走不到这里；兜底给可行动提示
  if (raw.includes('VIRTUALNET_ALREADY_CONNECTED')) return '已有连接在进行，请先断开再重试'
  return raw
}

/**
 * task-133 附带：服务端（95ff2af）断开幂等语义——当前空间没有历史 session 时
 * 返回 400 `VIRTUALNET_NOT_CONNECTED`。对用户来说就是「本来已断开」，不应弹错误。
 */
const isVirtualNetNotConnectedError = (err: any): boolean => {
  const code = err?.code || err?.data?.code
  if (code === 'VIRTUALNET_NOT_CONNECTED') return true
  const msg = String(err?.message || err?.details || '')
  return msg.includes('VIRTUALNET_NOT_CONNECTED')
}

// ============================================================
// 组件
// ============================================================

export default function VirtualNetPanel() {
  const addToast = useUIStore(s => s.addToast)

  const [connState, setConnState] = useState<ConnState>('disconnected')
  const [enabled, setEnabled] = useState(true) // 服务端是否启用（默认 true 避免初始闪烁 banner）
  const [etAvailable, setEtAvailable] = useState(true)
  const [nodes, setNodes] = useState<VNetNode[]>([])
  const [nodesLoading, setNodesLoading] = useState(false)
  const [localIp, setLocalIp] = useState('')
  const [networkName, setNetworkName] = useState('')
  const [serverAddr, setServerAddr] = useState('')
  const [quality, setQuality] = useState<EtStatus | null>(null)
  const [errorMsg, setErrorMsg] = useState('')
  const [uacWaitHint, setUacWaitHint] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [diagOpen, setDiagOpen] = useState(false)
  const [offlineOpen, setOfflineOpen] = useState(false)
  // task-151：EasyTier 缺失时可展开「查看原因」（二进制路径/是否存在/resourcesPath/版本）
  const [etReasonOpen, setEtReasonOpen] = useState(false)
  const [etDetail, setEtDetail] = useState<{ binPath: string; exists: boolean; resourcesPath: string; at: string; appVersion: string } | null>(null)
  const [etDiagBusy, setEtDiagBusy] = useState(false)
  const [etDiagError, setEtDiagError] = useState<string | null>(null)

  const uacTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const watchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const stateRef = useRef(connState)
  stateRef.current = connState

  // ---------- 数据获取 ----------

  const refreshNodes = useCallback(async () => {
    setNodesLoading(true)
    try {
      const res = await getVirtualNetNodes()
      if (res?.code === 'OK' && Array.isArray(res.data)) {
        setNodes(res.data as VNetNode[])
      }
    } catch {
      // 节点列表获取失败保持上次数据
    } finally {
      setNodesLoading(false)
    }
  }, [])

  const refreshBackend = useCallback(async () => {
    try {
      const res = await getVirtualNetStatus()
      const data = res?.data
      if (data) {
        setEnabled(data.enabled !== false && data.easytierAvailable !== false)
        if (data.networkName) setNetworkName(data.networkName)
        if (data.serverAddr) setServerAddr(data.serverAddr)
      }
    } catch {
      // 后端不可达保持现状
    }
  }, [])

  const refreshIpc = useCallback(async () => {
    try {
      const s: EtStatus | undefined = await window.electronAPI?.getEasyTierStatus?.()
      if (!s) return
      setQuality(s)
      const cur = stateRef.current
      if (s.running && cur === 'disconnected') {
        // 状态恢复（FIX-2026-0830-01）：切页面回来/客户端重启后 easytier 仍在运行，
        // 直接恢复已连接态（主进程是唯一真相源，UI 只是投影）。
        // 仅从 disconnected 恢复：connecting 由 handleConnect 流程管理，
        // disconnecting 期间进程尚在退出，不得拉回 connected
        setConnState('connected')
        if (s.virtualIp) setLocalIp(s.virtualIp)
        return
      }
      if (cur === 'connected' || cur === 'connecting') {
        if (!s.running && cur === 'connected') {
          // 子进程异常退出 → UI 修正为断开（FIX-2026-0830-01：模态提醒由主进程
          // 意外退出广播 → App 层负责，这里只修正状态避免双重提醒）
          setConnState('disconnected')
          setLocalIp('')
        }
        if (s.virtualIp) setLocalIp(s.virtualIp)
      }
    } catch {
      // IPC 失败保持现状
    }
  }, [])

  // 挂载：一次性检查二进制可用性 + 后端状态 + 真实连接状态恢复
  useEffect(() => {
    window.electronAPI?.isEasyTierAvailable?.()
      .then(avail => setEtAvailable(!!avail))
      .catch(() => setEtAvailable(false))
    refreshBackend()
    refreshNodes()
    refreshIpc()
  }, [refreshBackend, refreshNodes, refreshIpc])

  // 轮询：后端 5s（面板可见期间）；IPC 2s（常态轮询，含断开态——
  // 进程在跑就恢复已连接，FIX-2026-0830-01）
  useEffect(() => {
    const backendTimer = setInterval(() => { refreshBackend(); refreshNodes() }, 5000)
    const ipcTimer = setInterval(refreshIpc, 2000)
    return () => { clearInterval(backendTimer); clearInterval(ipcTimer) }
  }, [refreshBackend, refreshNodes, refreshIpc])

  // ---------- 操作 ----------

  const handleConnect = async () => {
    setConnState('connecting')
    setErrorMsg('')
    setUacWaitHint(false)
    // UAC 等待提示：8s 未决追加（DES §3.5）
    uacTimerRef.current = setTimeout(() => setUacWaitHint(true), 8000)
    // NJ-34 连接看门狗：主进程验证窗口（60s）内必回结果；若 IPC 链路异常导致
    // 超时后仍停留「连接中」，本地兜底回滚为可重试态（error），杜绝永久卡死。
    watchdogRef.current = setTimeout(() => {
      if (stateRef.current === 'connecting') {
        const msg = '连接超时（90 秒无响应）：长时间未收到连接结果，请重试'
        setConnState('error')
        setErrorMsg(msg)
        addToast({ type: 'error', title: '连接失败', content: msg, duration: 5000 })
      }
    }, CONNECT_WATCHDOG_MS)
    try {
      // 顺序不可反：先拿凭证再起子进程（DES §6.1）
      // 幂等重连（2026-07-31 修复）：服务端旧会话残留时 connectVirtualNet 会抛
      // Error(code='VIRTUALNET_ALREADY_CONNECTED')（api-core 对非 2xx 直接 throw），
      // 先 disconnect 清理旧会话再重新 connect，避免误报"连接失败"。
      let credRes
      try {
        credRes = await connectVirtualNet()
      } catch (e: any) {
        if (e?.code === 'VIRTUALNET_ALREADY_CONNECTED') {
          await disconnectVirtualNet().catch(() => null)
          credRes = await connectVirtualNet()
        } else {
          throw e
        }
      }
      if (credRes?.code !== 'OK' || !credRes.data) {
        throw new Error(credRes?.code || '获取连接凭证失败')
      }
      const cred = credRes.data
      if (cred.networkName) setNetworkName(cred.networkName)
      if (cred.serverAddr) setServerAddr(cred.serverAddr)

      const result = await window.electronAPI?.connectEasyTier?.({
        networkName: cred.networkName,
        networkSecret: cred.networkSecret,
        serverAddr: cred.serverAddr,
        nodeName: cred.nodeName,
        mtu: cred.mtu,
      })
      if (!result?.success) {
        throw new Error(result?.error || '虚拟网卡启动失败')
      }
      setConnState('connected')
      // NJ-34：主进程验证成功时已确认虚拟 IP 分配，直显免去一轮 2s 轮询
      if (result.virtualIp) setLocalIp(result.virtualIp)
      if (result.alreadyRunning) {
        // 收养已运行进程（FIX-2026-0830-01）：不重复播放连接成功提示
        addToast({ type: 'info', title: '虚拟局域网本就在运行，已恢复连接显示', duration: 3000 })
      } else {
        addToast({ type: 'success', title: '已连接虚拟局域网', duration: 3000 })
      }
      await refreshIpc()
      await refreshNodes()

      // 等待 3 秒让 EasyTier 分配虚拟 IP，然后上报给服务端
      setTimeout(async () => {
        try {
          const status = await window.electronAPI?.getEasyTierStatus?.()
          if (status?.virtualIp) {
            await reportVirtualNetIP(status.virtualIp).catch(() => {})
            await refreshNodes() // 刷新节点列表以显示更新后的 IP
          }
        } catch {
          // 上报失败不影响连接状态
        }
      }, 3000)
    } catch (err: any) {
      const raw = err?.message || String(err)
      setErrorMsg(mapError(raw))
      setConnState('error')
      addToast({ type: 'error', title: '连接失败', content: mapError(raw), duration: 5000 })
    } finally {
      if (uacTimerRef.current) { clearTimeout(uacTimerRef.current); uacTimerRef.current = null }
      if (watchdogRef.current) { clearTimeout(watchdogRef.current); watchdogRef.current = null }
      setUacWaitHint(false)
    }
  }

  // 自动重连（FIX-2026-0830-01）：消费 App 层意外断开弹窗的"重新连接"请求
  //（pending 在面板挂载时仍为 true 则立即执行；消费后清除，卸载重挂不重放）
  const vnetConnectPending = useUIStore(s => s.vnetConnectPending)
  const consumeVnetConnectRequest = useUIStore(s => s.consumeVnetConnectRequest)
  useEffect(() => {
    if (vnetConnectPending) {
      consumeVnetConnectRequest()
      if (stateRef.current === 'disconnected') handleConnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vnetConnectPending])

  const handleDisconnect = async () => {
    setConnState('disconnecting')
    setErrorMsg('')
    try {
      // 顺序不可反：先停子进程，再清后端会话（DES §6.1）
      const result = await window.electronAPI?.disconnectEasyTier?.()
      if (result && !result.success) {
        setErrorMsg(mapError(result.error || '断开失败'))
        setConnState('connected')
        return
      }
      // task-133 附带（服务端 95ff2af 幂等契约）：当前空间无历史 session 时断开返回
      // 400 VIRTUALNET_NOT_CONNECTED —— 对用户而言「已经是断开状态」，静默视为成功；
      // 其他 4xx/5xx 继续上抛走下方统一错误处理。
      await disconnectVirtualNet().catch((err) => {
        if (!isVirtualNetNotConnectedError(err)) throw err
      })
      setConnState('disconnected')
      setLocalIp('')
      setQuality(null)
      addToast({ type: 'info', title: '已断开虚拟局域网', duration: 3000 })
    } catch (err: any) {
      setErrorMsg(mapError(err?.message || '断开失败'))
      setConnState('connected')
    }
  }

  const handleCopy = (text: string, key: string, toastTitle = '已复制虚拟 IP') => {
    navigator.clipboard.writeText(text)
    setCopiedKey(key)
    addToast({ type: 'success', title: toastTitle, duration: 2000 })
    setTimeout(() => setCopiedKey(k => (k === key ? null : k)), 2000)
  }

  const handleCopyDiagnostics = async () => {
    // task-134：支持人员需要「哪台机器/哪个版本/组件在哪」，因此带上 app 版本与平台
    const [diag, appVersion] = await Promise.all([
      Promise.resolve(window.electronAPI?.getEasyTierDiagnostics?.()).catch(() => ''),
      Promise.resolve(window.electronAPI?.getAppVersion?.()).catch(() => ''),
    ])
    const text = `RidgeRiceTalk VirtualNet Diagnostics
App version: ${appVersion || 'unknown'}
Platform: ${navigator.platform || 'unknown'}
User agent: ${navigator.userAgent}
Status: ${connState}
Local IP: ${localIp || 'N/A'}
Network: ${networkName || 'N/A'}
Server: ${serverAddr || 'N/A'}
NAT: ${quality?.link?.natType || quality?.natType || 'N/A'}
Peers: ${quality?.link?.peerCount ?? 'N/A'}
${diag || '(no diagnostic output)'}`
    handleCopy(text, 'diag', '已复制诊断信息')
  }

  /**
   * task-151：展开/收起 EasyTier 缺失原因（主进程给出二进制路径 / 是否存在 / resourcesPath / 版本）。
   * 首次展开时才去读诊断，避免每次进面板都多打一次 IPC。
   */
  const handleToggleEasyTierReason = async () => {
    if (etReasonOpen) { setEtReasonOpen(false); return }
    setEtDiagError(null)
    setEtDiagBusy(true)
    try {
      const detail = await window.electronAPI?.getEasytierDiagnosticsDetail?.()
      if (detail) setEtDetail(detail)
      setEtReasonOpen(true)
    } catch (e) {
      setEtDiagError(e instanceof Error ? e.message : String(e))
      setEtReasonOpen(true)
    } finally {
      setEtDiagBusy(false)
    }
  }

  /** task-151：banner 内直接导出诊断包（含 EasyTier/原生音频状态与日志尾部；失败显示原因）。 */
  const handleExportDiagnostics = async () => {
    setEtDiagError(null)
    const api = window.electronAPI
    if (!api?.exportDiagnosticsBundle) {
      setEtDiagError('当前运行环境不支持导出诊断包（preload 未提供该通道）')
      return
    }
    setEtDiagBusy(true)
    try {
      const res = await api.exportDiagnosticsBundle()
      if (!res?.ok) {
        if (res?.canceled) return
        setEtDiagError(res?.error || '导出失败（主进程未返回原因）')
        return
      }
      addToast({ type: 'success', title: '诊断包已导出', content: res.file || '', duration: 5000 } as any)
    } catch (e) {
      setEtDiagError(e instanceof Error ? e.message : String(e))
    } finally {
      setEtDiagBusy(false)
    }
  }

  // ---------- 派生数据 ----------

  const onlineNodes = nodes.filter(n => n.status === 'online' || n.status === 'active')
  const offlineNodes = nodes.filter(n => n.status !== 'online' && n.status !== 'active')
  // 排序：自己 → 在线（名称序）→ 离线（DES §3.4）
  const sortedOnline = [...onlineNodes].sort((a, b) => {
    if (a.isSelf) return -1
    if (b.isSelf) return 1
    return a.name.localeCompare(b.name)
  })

  /**
   * 按 hostname / ip 将后端名册与本地链路质量 join（DES §3.4）。
   * 优先用 hostname（EasyTier 节点名 rrt-<userId>）精确匹配 peer；
   * 旧字段 name 现在是显示名（displayName），不再参与 hostname 匹配。
   */
  const qualityFor = (node: VNetNode): PeerQuality | undefined =>
    quality?.peers?.find(p =>
      (node.hostname && p.hostname === node.hostname) ||
      (p.ip && p.ip === node.ip)
    )

  // 本机链路摘要：到服务器的 peer 延迟（取 peers 中最小 latMs，缺失即不显示）
  const selfLatencies = (quality?.peers || []).map(p => p.latMs).filter((v): v is number => v != null)
  const selfLatMs = selfLatencies.length ? Math.min(...selfLatencies) : undefined

  const statusCfg: Record<ConnState, { dot: string; label: string; color: string }> = {
    unavailable: { dot: '', label: '不可用', color: COLOR.offline },
    disconnected: { dot: '', label: '未连接', color: COLOR.offline },
    connecting: { dot: 'warn', label: '连接中…', color: COLOR.warn },
    connected: { dot: 'good', label: '已连接', color: 'var(--accent)' },
    disconnecting: { dot: '', label: '断开中…', color: COLOR.offline },
    error: { dot: 'bad', label: '连接失败', color: 'var(--error)' },
  }
  // 状态头不可用态（服务端未启用 / 组件缺失）优先于操作态展示
  const headerUnavailable = !etAvailable || !enabled
  const cfg = headerUnavailable ? statusCfg.unavailable : statusCfg[connState]

  // ============================================================
  // 渲染
  // ============================================================

  return (
    <div className="feature-panel">
      {/* 页头：h2 + 右侧节点计数（既有惯例） */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
        <h2 style={{ fontSize: 18 }}>虚拟局域网</h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-secondary)' }}>
          <Shield size={14} color="var(--accent)" />
          <span>{onlineNodes.length}/{nodes.length} 节点在线</span>
        </div>
      </div>

      {/* EasyTier 组件缺失 banner（DES §3.5 / §15.9） */}
      {!etAvailable && (
        <div style={{
          background: 'rgba(231, 76, 60, 0.08)', border: '1px solid rgba(231, 76, 60, 0.2)',
          borderRadius: 'var(--radius)', padding: 16, marginBottom: 20,
          color: 'var(--error)', fontSize: 14,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <AlertTriangle size={16} />
            <strong>EasyTier 组件缺失</strong>
          </div>
          <div>客户端内置的 EasyTier 组件缺失，虚拟局域网暂不可用。请先重新安装客户端；若已重装仍提示（常见于杀毒软件/系统策略拦截组件解压），请点「复制诊断信息」或「导出诊断包」并附给支持人员，也可点「查看原因」自查组件路径。</div>
          <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
            <button
              type="button"
              data-testid="virtualnet-copy-diagnostics"
              onClick={() => void handleCopyDiagnostics()}
              style={{
                fontSize: 12, padding: '4px 12px', borderRadius: 'var(--radius)',
                border: '1px solid currentColor', background: 'transparent',
                color: 'inherit', cursor: 'pointer',
              }}
            >
              复制诊断信息
            </button>
            <button
              type="button"
              data-testid="virtualnet-view-reason"
              onClick={() => void handleToggleEasyTierReason()}
              disabled={etDiagBusy}
              style={{
                fontSize: 12, padding: '4px 12px', borderRadius: 'var(--radius)',
                border: '1px solid currentColor', background: 'transparent',
                color: 'inherit', cursor: etDiagBusy ? 'wait' : 'pointer', opacity: etDiagBusy ? 0.6 : 1,
              }}
            >
              {etReasonOpen ? '收起原因' : '查看原因'}
            </button>
            <button
              type="button"
              data-testid="virtualnet-export-diagnostics"
              onClick={() => void handleExportDiagnostics()}
              disabled={etDiagBusy}
              style={{
                fontSize: 12, padding: '4px 12px', borderRadius: 'var(--radius)',
                border: '1px solid currentColor', background: 'transparent',
                color: 'inherit', cursor: etDiagBusy ? 'wait' : 'pointer', opacity: etDiagBusy ? 0.6 : 1,
              }}
            >
              {etDiagBusy ? '处理中…' : '导出诊断包'}
            </button>
          </div>
          {/* task-151：缺失原因明细（路径 / 是否存在 / 资源目录 / 版本），供用户自查或复制给支持人员 */}
          {etReasonOpen && (
            <div
              data-testid="virtualnet-easytier-reason"
              style={{
                marginTop: 10, padding: '8px 10px', borderRadius: 'var(--radius)',
                background: 'rgba(0,0,0,0.18)', fontSize: 12, lineHeight: 1.7, wordBreak: 'break-all',
              }}
            >
              {etDetail ? (
                formatEasyTierFailureReport(etDetail).split('\n').map((line) => <div key={line}>{line}</div>)
              ) : etDiagError ? (
                <div>读取诊断失败：{etDiagError}</div>
              ) : (
                <div>正在读取诊断…</div>
              )}
              {etDiagError && etDetail && <div style={{ marginTop: 4 }}>导出/读取错误：{etDiagError}</div>}
            </div>
          )}
          {etDiagError && !etReasonOpen && (
            <div data-testid="virtualnet-diagnostics-error" style={{ marginTop: 8, fontSize: 12 }}>
              诊断操作失败：{etDiagError}
            </div>
          )}
        </div>
      )}

      {/* 服务端未启用 banner */}
      {!enabled && etAvailable && (
        <div style={{
          background: 'rgba(241, 196, 15, 0.08)', border: '1px solid rgba(241, 196, 15, 0.2)',
          borderRadius: 'var(--radius)', padding: 16, marginBottom: 20,
          color: COLOR.warn, fontSize: 14,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <AlertTriangle size={16} />
            <strong>服务器未启用虚拟局域网</strong>
          </div>
          <div>当前服务器未开启虚拟局域网功能，请联系管理员开启。</div>
        </div>
      )}

      {/* 状态卡 */}
      <div style={{
        background: 'var(--bg-secondary)', border: '1px solid var(--border)',
        borderRadius: 'var(--radius)', padding: 20, marginBottom: 20,
        opacity: connState === 'disconnecting' ? 0.6 : 1,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
          {/* 状态头：.vc-dot + 状态文字（语音状态条同款写法） */}
          <div className="vc-panel-status" role="status" aria-live="polite">
            <span className={`vc-dot ${cfg.dot}`} style={cfg.dot ? undefined : { background: cfg.color }} />
            <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)' }}>连接状态</span>
            <span className="vc-status-text" style={{ color: cfg.color }}>{cfg.label}</span>
          </div>
          {connState === 'disconnected' && (
            <button className="auth-btn" style={{ width: 'auto', padding: '8px 24px' }} onClick={handleConnect} disabled={!etAvailable || !enabled}>
              <Play size={14} /> 进入连接
            </button>
          )}
          {connState === 'connecting' && (
            <button className="auth-btn" style={{ width: 'auto', padding: '8px 24px', opacity: 0.7 }} disabled>
              <Loader2 size={14} className="spin" /> 连接中…
            </button>
          )}
          {connState === 'connected' && (
            <button className="track-btn" style={{ color: 'var(--error)', padding: '8px 16px', borderRadius: 'var(--radius)' }} onClick={handleDisconnect}>
              <StopCircle size={14} /> 断开
            </button>
          )}
          {connState === 'disconnecting' && (
            <button className="track-btn" style={{ padding: '8px 16px', borderRadius: 'var(--radius)', opacity: 0.7 }} disabled>
              <Loader2 size={14} className="spin" /> 断开中…
            </button>
          )}
          {connState === 'error' && (
            <button className="auth-btn" style={{ width: 'auto', padding: '8px 24px' }} onClick={handleConnect}>
              <RefreshCw size={14} /> 重试
            </button>
          )}
        </div>

        {/* UAC 提示（DES §3.5 / §7 文案） */}
        {(connState === 'disconnected' || connState === 'error') && etAvailable && enabled && (
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 12 }}>
            首次连接需要管理员授权（Windows 将弹出确认框）
          </div>
        )}
        {connState === 'connecting' && uacWaitHint && (
          <div style={{ fontSize: 12, color: COLOR.warn, marginBottom: 12 }}>
            请在 Windows 弹出的确认框中选择"是"
          </div>
        )}

        {/* 错误说明 */}
        {connState === 'error' && errorMsg && (
          <div style={{
            background: 'rgba(231, 76, 60, 0.08)', border: '1px solid rgba(231, 76, 60, 0.2)',
            borderRadius: 'var(--radius)', padding: 12, marginBottom: 16,
            color: 'var(--error)', fontSize: 13,
          }}>
            {errorMsg}
          </div>
        )}

        {/* 内嵌信息行 */}
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', background: 'var(--bg-primary)', borderRadius: 'var(--radius)', padding: 14 }}>
          {connState === 'connected' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 160px' }}>
              <Wifi size={14} color="var(--text-secondary)" />
              <div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>本机虚拟 IP</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--accent)', fontFamily: 'monospace' }}>
                    {localIp || '获取中…'}
                  </span>
                  {localIp && (
                    <button className="icon-btn" style={{ width: 22, height: 22 }} onClick={() => handleCopy(localIp, 'ip')} title="复制虚拟 IP">
                      {copiedKey === 'ip' ? <Check size={12} color="var(--accent)" /> : <Copy size={12} />}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 160px' }}>
            <Server size={14} color="var(--text-secondary)" />
            <div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>网络</div>
              <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)' }}>{networkName || '-'}</div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 160px' }}>
            <Activity size={14} color="var(--text-secondary)" />
            <div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>服务器</div>
              <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)', fontFamily: 'monospace', wordBreak: 'break-all' }}>
                {serverAddr ? serverAddr.replace(/^udp:\/\//, '') : '-'}
              </div>
            </div>
          </div>
          {/* 本机链路质量摘要：软呈现，缺失即整组隐藏（DES §3.3 / R6） */}
          {connState === 'connected' && selfLatMs != null && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 160px' }}>
              <Activity size={14} color="var(--text-secondary)" />
              <div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>延迟</div>
                <div className={`vc-latency ${latencyClass(selfLatMs)}`} style={{ fontSize: 14, fontWeight: 600 }}>
                  {selfLatMs} ms
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 节点列表 */}
      <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', overflow: 'hidden', marginBottom: 20 }}>
        {connState === 'connected' ? (
          nodesLoading && nodes.length === 0 ? (
            <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-secondary)', fontSize: 14 }}>
              <Loader2 size={20} className="spin" style={{ margin: '0 auto 8px', opacity: 0.5 }} />
              <div>加载中…</div>
            </div>
          ) : sortedOnline.length === 0 && offlineNodes.length === 0 ? (
            <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-secondary)', fontSize: 14 }}>
              <Globe size={32} style={{ marginBottom: 8, opacity: 0.5 }} />
              <div>还没有其他成员在线</div>
              <div style={{ fontSize: 12, marginTop: 4 }}>邀请好友打开客户端连接吧</div>
            </div>
          ) : (
            <div style={{ padding: '8px 0' }}>
              {sortedOnline.map(node => {
                const q = qualityFor(node)
                const direct = isDirect(q?.cost)
                return (
                  <UiContextMenu key={node.id} items={[
                    { key: 'copy-ip', label: '复制虚拟 IP', icon: <Copy size={12} />, onSelect: () => handleCopy(node.ip, `n-${node.id}`) },
                    { key: 'copy-name', label: '复制节点名', onSelect: () => handleCopy(node.name, `nn-${node.id}`, '已复制节点名') },
                  ]}>
                    <div className="member-row" style={node.isSelf ? { background: 'var(--bg-hover)', boxShadow: 'inset 2px 0 0 var(--accent)' } : undefined}>
                      <span className="member-status-dot online" style={{ position: 'static', border: 'none', flexShrink: 0 }} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{node.name}</span>
                          {node.isSelf && <span style={{ fontSize: 11, color: 'var(--accent)', flexShrink: 0 }}>（我）</span>}
                          {/* 虚拟 IP 内联展示在名称后方（点击复制）；未上报时显示占位符 */}
                          <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--text-secondary)', fontFamily: 'monospace', cursor: node.ip ? 'pointer' : 'default', flexShrink: 0 }}
                            title={node.ip ? '点击复制虚拟 IP' : '等待对方上报虚拟 IP'}
                            onClick={() => node.ip && handleCopy(node.ip, `n-${node.id}`)}>
                            {node.ip || '—'}
                          </span>
                        </div>
                        {node.os && (
                          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{node.os}</div>
                        )}
                      </div>
                      {/* 直连/中转标签 + 延迟：字段缺失即不渲染（DES §3.4） */}
                      {direct != null && (
                        <span title={direct ? '与好友直接点对点连接，延迟最低' : '经服务器转发，延迟会略高；网络环境允许时会自动切换为直连'}
                          style={{
                            fontSize: 11, padding: '2px 8px', borderRadius: 9999,
                            background: direct ? 'var(--accent-soft)' : 'var(--bg-hover)',
                            color: direct ? 'var(--accent)' : 'var(--text-secondary)',
                          }}>
                          {direct ? '直连' : '中转'}
                        </span>
                      )}
                      {q?.latMs != null && (
                        <span className={`vc-latency ${latencyClass(q.latMs)}`} style={{ marginLeft: 0, fontFamily: 'monospace', fontSize: 12 }}
                          aria-label={`延迟 ${q.latMs} 毫秒`}>
                          {q.latMs}ms
                        </span>
                      )}
                    </div>
                  </UiContextMenu>
                )
              })}
              {/* 离线分组（.member-group-title 模式，DES §3.4） */}
              {offlineNodes.length > 0 && (
                <>
                  <div className="member-group-title" style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4, padding: '0 8px' }}
                    onClick={() => setOfflineOpen(o => !o)}>
                    <ChevronRight size={12} style={{ transform: offlineOpen ? 'rotate(90deg)' : 'none', transition: '0.15s' }} />
                    离线 — {offlineNodes.length}
                  </div>
                  {offlineOpen && offlineNodes.map(node => (
                    <div key={node.id} className="member-row" style={{ opacity: 0.6 }}>
                      <span className="member-status-dot offline" style={{ position: 'static', border: 'none', flexShrink: 0 }} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{node.name}</span>
                          <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--text-secondary)', fontFamily: 'monospace', flexShrink: 0 }}>{node.ip || '—'}</span>
                        </div>
                        {node.os && (
                          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{node.os}</div>
                        )}
                      </div>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{node.lastSeen || '离线'}</span>
                    </div>
                  ))}
                </>
              )}
            </div>
          )
        ) : (
          <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-secondary)', fontSize: 14 }}>
            <Globe size={32} style={{ marginBottom: 8, opacity: 0.5, color: 'var(--text-secondary)' }} />
            <div>还没有连接虚拟局域网</div>
            <div style={{ fontSize: 12, marginTop: 4 }}>连接后可以和好友局域网联机玩游戏</div>
          </div>
        )}
      </div>

      {/* 诊断信息折叠区（连接后可见，DES §3.6） */}
      {connState === 'connected' && (
        <UiCollapsible
          open={diagOpen}
          onOpenChange={setDiagOpen}
          trigger={
            <button style={{
              display: 'flex', alignItems: 'center', gap: 4, width: '100%',
              background: 'none', border: 'none', padding: '4px 0', cursor: 'pointer',
              fontSize: 12, color: 'var(--text-secondary)', textAlign: 'left',
            }}>
              <ChevronRight size={14} style={{ transform: diagOpen ? 'rotate(90deg)' : 'none', transition: '0.15s' }} />
              诊断信息
            </button>
          }
        >
          <div style={{
            background: 'var(--bg-secondary)', border: '1px solid var(--border)',
            borderRadius: 'var(--radius)', padding: 14, marginTop: 8, fontSize: 12,
          }}>
            {/* A. 本地链路 */}
            <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 16px', color: 'var(--text-secondary)', marginBottom: 12 }}>
              <span>本机虚拟 IP</span><span style={{ fontFamily: 'monospace', color: 'var(--text-primary)' }}>{localIp || '—'}</span>
              <span>进程 PID</span><span style={{ fontFamily: 'monospace', color: 'var(--text-primary)' }}>{quality?.pid ?? '—'}</span>
              <span>网络名</span><span style={{ fontFamily: 'monospace', color: 'var(--text-primary)' }}>{networkName || '—'}</span>
              <span>服务器地址</span><span style={{ fontFamily: 'monospace', color: 'var(--text-primary)' }}>{serverAddr || '—'}</span>
            </div>
            {/* B. 链路质量：字段缺失即整行隐藏（DES §3.6 / R6） */}
            {(quality?.link?.natType || quality?.natType) && (
              <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 16px', color: 'var(--text-secondary)', marginBottom: 12 }}>
                <span title="影响直连成功率，对称型 NAT 会走中转">NAT 类型</span>
                <span style={{ fontFamily: 'monospace', color: 'var(--text-primary)' }}>{quality?.link?.natType || quality?.natType}</span>
                {quality?.link?.tcpNatType && (
                  <>
                    <span>NAT 类型 (TCP)</span>
                    <span style={{ fontFamily: 'monospace', color: 'var(--text-primary)' }}>{quality.link.tcpNatType}</span>
                  </>
                )}
                {formatBps(quality?.link?.txBps) && (
                  <>
                    <span>上传速率</span>
                    <span style={{ fontFamily: 'monospace', color: 'var(--text-primary)' }}>{formatBps(quality?.link?.txBps)}</span>
                  </>
                )}
                {formatBps(quality?.link?.rxBps) && (
                  <>
                    <span>下载速率</span>
                    <span style={{ fontFamily: 'monospace', color: 'var(--text-primary)' }}>{formatBps(quality?.link?.rxBps)}</span>
                  </>
                )}
                {quality?.link?.peerCount != null && (
                  <>
                    <span>在线 peer</span>
                    <span style={{ fontFamily: 'monospace', color: 'var(--text-primary)' }}>{quality.link.peerCount}</span>
                  </>
                )}
              </div>
            )}
            <button className="track-btn" style={{ padding: '4px 12px', fontSize: 12 }} onClick={handleCopyDiagnostics}>
              {copiedKey === 'diag' ? <Check size={12} color="var(--accent)" /> : <Copy size={12} />} 复制诊断信息
            </button>
          </div>
        </UiCollapsible>
      )}
    </div>
  )
}
