import { useState, useEffect } from 'react'
import { Download, RefreshCw, X, AlertCircle } from 'lucide-react'

// NM-04: 自动更新 UI 通知组件
// 监听主进程的更新事件，在右下角显示通知卡片
export default function UpdateNotification() {
  const [updateInfo, setUpdateInfo] = useState<{ version?: string; releaseNotes?: string; url?: string } | null>(null)
  const [downloaded, setDownloaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    const unsub1 = window.electronAPI?.onUpdateAvailable?.((info: any) => {
      setUpdateInfo(info || {})
      setDismissed(false)
    })
    const unsub2 = window.electronAPI?.onUpdateDownloaded?.(() => {
      setDownloaded(true)
      setDismissed(false)
    })
    const unsub3 = window.electronAPI?.onUpdateError?.((msg: string) => {
      setError(msg)
    })
    return () => {
      unsub1?.()
      unsub2?.()
      unsub3?.()
    }
  }, [])

  if (dismissed) return null
  if (!updateInfo && !downloaded && !error) return null

  return (
    <div style={{
      position: 'fixed',
      bottom: 20,
      right: 20,
      zIndex: 9999,
      background: 'var(--bg-primary, #1f2937)',
      border: '1px solid var(--border, #374151)',
      borderRadius: 12,
      padding: 16,
      minWidth: 320,
      maxWidth: 400,
      boxShadow: '0 10px 25px rgba(0,0,0,0.3)',
      color: 'var(--text-primary, #f3f4f6)',
      fontSize: 13,
    }}>
      <button
        onClick={() => setDismissed(true)}
        style={{ position: 'absolute', top: 8, right: 8, background: 'transparent', border: 'none', cursor: 'pointer', color: 'var(--text-secondary, #9ca3af)', padding: 4 }}
        title="关闭"
      >
        <X size={14} />
      </button>

      {error && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <AlertCircle size={16} color="#e74c3c" />
            <strong>更新失败</strong>
          </div>
          <div style={{ color: 'var(--text-secondary, #9ca3af)', fontSize: 12 }}>{error}</div>
        </>
      )}

      {!error && downloaded && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <RefreshCw size={16} color="#2ecc71" />
            <strong>更新已准备就绪</strong>
          </div>
          <div style={{ color: 'var(--text-secondary, #9ca3af)', marginBottom: 12 }}>
            新版本已下载完成，重启应用以完成安装。
          </div>
          <button
            onClick={() => window.electronAPI?.quitAndInstall?.()}
            style={{
              background: 'var(--accent, #6366f1)', color: '#fff', border: 'none',
              borderRadius: 6, padding: '8px 16px', fontSize: 13, cursor: 'pointer', fontWeight: 500,
            }}
          >
            立即重启
          </button>
        </>
      )}

      {!error && !downloaded && updateInfo && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <Download size={16} color="var(--accent, #6366f1)" />
            <strong>发现新版本{updateInfo.version ? ` v${updateInfo.version}` : ''}</strong>
          </div>
          {updateInfo.releaseNotes && (
            <div style={{ color: 'var(--text-secondary, #9ca3af)', marginBottom: 12, maxHeight: 100, overflow: 'auto', fontSize: 12 }}>
              {updateInfo.releaseNotes}
            </div>
          )}
          {updateInfo.url ? (
            <>
              <div style={{ color: 'var(--text-secondary, #9ca3af)', fontSize: 12, marginBottom: 12 }}>
                绿色版请下载新版本后覆盖安装（不会自动下载）。
              </div>
              <button
                onClick={() => updateInfo.url && window.electronAPI?.openExternal?.(updateInfo.url)}
                style={{
                  background: 'var(--accent, #6366f1)', color: '#fff', border: 'none',
                  borderRadius: 6, padding: '8px 16px', fontSize: 13, cursor: 'pointer', fontWeight: 500,
                }}
              >
                前往下载
              </button>
            </>
          ) : (
            <div style={{ color: 'var(--text-secondary, #9ca3af)', fontSize: 12 }}>
              正在后台下载，下载完成后将通知您重启。
            </div>
          )}
        </>
      )}
    </div>
  )
}
