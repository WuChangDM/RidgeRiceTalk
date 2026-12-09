import { useEffect, useState } from 'react'
import { useUIStore } from '@stores/ui/uiStore'

/**
 * A1 连接状态横幅（DES-20261002-01 §3.1，N27 客户端面）：
 * - reconnecting：黄色「连接已断开，正在重连（第 N 次）…」+「立即重连」
 * - offline：红色「无法连接到服务器，新消息可能无法送达」+「重试」
 * - 恢复在线的绿 toast 在 App.tsx onopen 处理，此处不做常驻恢复横幅
 * 仅在「曾连上后掉线」时渲染——启动连接中（connecting）不显示，避免首连闪横幅。
 */
export default function ConnectionBanner() {
  const wsStatus = useUIStore((s) => s.wsStatus)
  const reconnectAttempt = useUIStore((s) => s.reconnectAttempt)
  const everConnected = useUIStore((s) => s.everConnected)
  const requestReconnectNow = useUIStore((s) => s.requestReconnectNow)
  // NJ-25 防闪烁：短暂重连（如心跳修复前的 ~1s 断连抖动）不闪横幅，
  // reconnecting 持续 3s 才显示；offline（连续失败）仍立即提示。
  const [reconnectPersisted, setReconnectPersisted] = useState(false)
  useEffect(() => {
    if (wsStatus !== 'reconnecting') {
      setReconnectPersisted(false)
      return
    }
    const t = setTimeout(() => setReconnectPersisted(true), 3000)
    return () => clearTimeout(t)
  }, [wsStatus])

  if (!everConnected || wsStatus === 'online' || wsStatus === 'connecting') return null

  const isOffline = wsStatus === 'offline'
  if (!isOffline && !reconnectPersisted) return null
  return (
    <div
      className={`conn-banner ${isOffline ? 'conn-banner-offline' : 'conn-banner-reconnecting'}`}
      role="alert"
      data-testid="connection-banner"
    >
      <span className="conn-banner-text">
        {isOffline
          ? '无法连接到服务器，新消息可能无法送达'
          : `连接已断开，正在重连（第 ${reconnectAttempt} 次）…`}
      </span>
      <button
        type="button"
        className="conn-banner-btn"
        onClick={requestReconnectNow}
        aria-label={isOffline ? '重试' : '立即重连'}
      >
        {isOffline ? '重试' : '立即重连'}
      </button>
    </div>
  )
}
