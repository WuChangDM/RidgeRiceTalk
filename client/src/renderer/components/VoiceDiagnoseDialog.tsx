import { useCallback, useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { UiDialog } from '@components/ui/UiDialog'
import {
  runVoiceDiagnose,
  formatDiagnoseItem,
  VOICE_FIREWALL_GUIDE,
  type VoiceDiagnoseItem,
} from '@lib/voiceDiagnose'
import { useServerStore } from '@stores/server/serverStore'

/**
 * A4/N28 语音连接诊断弹窗（DES-20261002-01 §3.4 (3)）。
 * 两个入口共用：VoiceRoom 失败面板「连接诊断」按钮 + 设置页「语音 → 高级 → 连接诊断」按钮。
 * 打开即探测（主进程 net/dgram），逐项 ✓/✗ + 自托管防火墙指引。
 */
export default function VoiceDiagnoseDialog({ open, onOpenChange }: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [items, setItems] = useState<VoiceDiagnoseItem[] | null>(null)
  const [running, setRunning] = useState(false)
  const [bridgeMissing, setBridgeMissing] = useState(false)
  const livekitUrl = useServerStore((s) => s.info?.livekitUrl)
  const mediaUdpPort = useServerStore((s) => s.info?.mediaUdpPort)

  const runDiag = useCallback(async () => {
    setRunning(true)
    setBridgeMissing(false)
    try {
      const result = await runVoiceDiagnose(livekitUrl, mediaUdpPort)
      if (result === null) {
        setBridgeMissing(true)
        setItems(null)
      } else {
        setItems(result)
      }
    } catch {
      setBridgeMissing(true)
      setItems(null)
    } finally {
      setRunning(false)
    }
  }, [livekitUrl, mediaUdpPort])

  // 打开即探测
  useEffect(() => {
    if (open) runDiag()
  }, [open, runDiag])

  return (
    <UiDialog open={open} onOpenChange={onOpenChange} title="语音连接诊断" width={520}>
      <div style={{ padding: 20 }} role="dialog" aria-label="语音连接诊断结果">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <strong style={{ fontSize: 15 }}>语音连接诊断</strong>
          <button className="track-btn" onClick={runDiag} disabled={running} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <RefreshCw size={13} className={running ? 'spin' : ''} /> 重新检测
          </button>
        </div>

        {running && items === null && (
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', padding: '16px 0' }}>
            正在探测语音链路（API / 信令 / 媒体）...
          </div>
        )}

        {bridgeMissing && (
          <div style={{ fontSize: 13, color: '#e67e22', padding: '8px 0' }}>
            当前环境不支持本地诊断（electronAPI.voiceDiagnose 不可用）。请更新客户端或检查服务器地址配置。
          </div>
        )}

        {items && items.length > 0 && (
          <>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 10, color: items.every((i) => i.ok) ? '#2ecc71' : '#e74c3c' }}>
              {items.every((i) => i.ok) ? '语音链路全部连通' : '语音链路存在不通项，请按下方指引排查'}
            </div>
            <div className="voice-diagnose-list" role="list" aria-label="诊断项">
              {items.map((item) => (
                <div
                  key={item.key}
                  role="listitem"
                  className={item.ok ? 'voice-diagnose-item-ok' : 'voice-diagnose-item-fail'}
                >
                  {formatDiagnoseItem(item)}
                </div>
              ))}
            </div>
            <div style={{ marginTop: 14, padding: '10px 12px', background: 'var(--bg-tertiary)', borderRadius: 'var(--radius)', fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.7 }}>
              {VOICE_FIREWALL_GUIDE}
            </div>
          </>
        )}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '0 20px 16px' }}>
        <button className="track-btn" onClick={() => onOpenChange(false)}>关闭</button>
      </div>
    </UiDialog>
  )
}
