import { useEffect, useMemo, useState } from 'react'
import { Monitor, AppWindow, X } from 'lucide-react'
import type { StartScreenshareOptions } from '@shared/api-core'
import { screenSharePresets } from '@stores/voice/voiceStore'

type ShareTab = 'screen' | 'window'

interface ScreenShareSource {
  id: string
  name: string
  type: 'screen' | 'window'
  thumbnailDataUrl?: string
}

interface ScreenSharePickerProps {
  channelId: string
  onClose: () => void
  onStart: (opts: StartScreenshareOptions) => void
}

const TABS: { key: ShareTab; label: string; icon: React.ReactNode }[] = [
  { key: 'screen', label: '屏幕', icon: <Monitor size={14} /> },
  { key: 'window', label: '窗口', icon: <AppWindow size={14} /> },
]

const QUALITY_OPTIONS = Object.keys(screenSharePresets)

export default function ScreenSharePicker({ onClose, onStart }: ScreenSharePickerProps) {
  const [tab, setTab] = useState<ShareTab>('screen')
  const [sources, setSources] = useState<ScreenShareSource[]>([])
  const [loading, setLoading] = useState(true)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [quality, setQuality] = useState('720p60')
  const [shareAudio, setShareAudio] = useState(true)
  const [suppressVoice, setSuppressVoice] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    window.electronAPI
      .getScreenShareSources()
      .then((list) => {
        if (cancelled) return
        setSources(list)
        setLoading(false)
      })
      .catch((err) => {
        console.error('[ScreenSharePicker] failed to load sources:', err)
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [])

  const displayedSources = useMemo(() => {
    // 屏幕 tab 显示屏幕源；窗口 tab 显示窗口源（应用与窗口同源，已移除应用 tab）
    return sources.filter((s) => (tab === 'screen' ? s.type === 'screen' : s.type === 'window'))
  }, [sources, tab])

  useEffect(() => {
    setSelectedId(null)
  }, [tab])

  const handleStart = () => {
    if (!selectedId) return
    const preset = screenSharePresets[quality]
    onStart({
      shareType: tab,
      sourceId: selectedId,
      resolution: quality,
      frameRate: preset.frameRate,
      maxBitrate: preset.encoding.maxBitrate,
      shareAudio,
      suppressVoice: shareAudio && suppressVoice,
    })
    onClose()
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-box"
        onClick={(e) => e.stopPropagation()}
        style={{ width: 720, height: 520 }}
      >
        <div className="modal-header">
          <h2>屏幕共享</h2>
          <button className="icon-btn" onClick={onClose} aria-label="关闭" title="关闭">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          <div className="modal-tabs">
            {TABS.map((t) => (
              <button
                key={t.key}
                className={`modal-tab ${tab === t.key ? 'active' : ''}`}
                onClick={() => setTab(t.key)}
                type="button"
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  {t.icon}
                  {t.label}
                </span>
              </button>
            ))}
          </div>

          <div className="modal-content" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {loading ? (
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-secondary)', fontSize: 13 }}>
                正在加载共享源…
              </div>
            ) : displayedSources.length === 0 ? (
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-secondary)', fontSize: 13 }}>
                未找到可用的共享源
              </div>
            ) : (
              <div
                style={{
                  flex: 1,
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 160px))',
                  gap: 12,
                  overflowY: 'auto',
                  paddingRight: 4,
                  alignContent: 'start',
                }}
              >
                {displayedSources.map((source) => (
                  <button
                    key={source.id}
                    onClick={() => setSelectedId(source.id)}
                    type="button"
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'stretch',
                      gap: 8,
                      padding: 8,
                      background: selectedId === source.id ? 'var(--accent-soft)' : 'var(--bg-tertiary)',
                      border: `1px solid ${selectedId === source.id ? 'var(--accent)' : 'var(--border)'}`,
                      borderRadius: 'var(--radius)',
                      cursor: 'pointer',
                      color: 'var(--text-primary)',
                      textAlign: 'center',
                      height: 'fit-content',
                    }}
                  >
                    {source.thumbnailDataUrl ? (
                      <img
                        src={source.thumbnailDataUrl}
                        alt={source.name}
                        style={{ width: '100%', aspectRatio: '16/9', objectFit: 'cover', borderRadius: 4, background: 'var(--bg-primary)' }}
                      />
                    ) : (
                      <div style={{ width: '100%', aspectRatio: '16/9', borderRadius: 4, background: 'var(--bg-primary)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        {source.type === 'screen' ? <Monitor size={24} color="var(--text-secondary)" /> : <AppWindow size={24} color="var(--text-secondary)" />}
                      </div>
                    )}
                    <span style={{ fontSize: 12, lineHeight: 1.3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', width: '100%' }}>
                      {source.name}
                    </span>
                  </button>
                ))}
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
                {/* task-53：原画质选择是原生 <select>（6 档），自动化和真人都难发现；
                    改为带分辨率/码率副标题的分段按钮组，当前档位实色高亮 + aria-pressed。 */}
                <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span style={{ fontSize: 13, color: 'var(--text-primary)' }}>画质</span>
                  <div role="group" aria-label="共享画质" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {QUALITY_OPTIONS.map((q) => {
                      const preset = screenSharePresets[q]
                      const active = q === quality
                      return (
                        <button
                          key={q}
                          type="button"
                          data-quality={q}
                          aria-pressed={active}
                          onClick={() => setQuality(q)}
                          title={`${preset.name} · ${preset.resolution} · ${Math.round(preset.encoding.maxBitrate / 1e6)} Mbps`}
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'flex-start',
                            gap: 2,
                            padding: '6px 10px',
                            borderRadius: 'var(--radius)',
                            cursor: 'pointer',
                            fontSize: 12,
                            lineHeight: 1.25,
                            background: active ? 'var(--accent-soft)' : 'var(--bg-tertiary)',
                            border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
                            color: active ? 'var(--accent)' : 'var(--text-primary)',
                            fontWeight: active ? 600 : 400,
                          }}
                        >
                          <span>{q}</span>
                          <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text-secondary)' }}>
                            {preset.width}×{preset.height} · {Math.round(preset.encoding.maxBitrate / 1e6)}Mbps
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-primary)', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={shareAudio}
                    onChange={(e) => {
                      setShareAudio(e.target.checked)
                      if (!e.target.checked) setSuppressVoice(false)
                    }}
                  />
                  共享系统音频
                </label>

                {shareAudio && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-primary)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={suppressVoice}
                      onChange={(e) => setSuppressVoice(e.target.checked)}
                    />
                    去除本应用语音
                  </label>
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button className="track-btn" onClick={onClose} type="button">
                  取消
                </button>
                <button
                  className="auth-btn"
                  style={{ width: 'auto', padding: '8px 20px' }}
                  onClick={handleStart}
                  disabled={!selectedId}
                  type="button"
                >
                  开始共享
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
