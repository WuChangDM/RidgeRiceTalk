import { useState } from 'react'
import { X, History, GitCompare } from 'lucide-react'
import type { SharedDocVersion } from './sharedDocTypes'

interface SharedDocVersionsPanelProps {
  versions: SharedDocVersion[]
  currentVersion: number
  onClose: () => void
  onRestore: (versionNo: number) => void
  onView: (versionNo: number) => void
  onCompare: (a: number, b: number) => void
  /** 只读态：恢复版本属写操作，非所有者/管理员禁用 */
  readOnly?: boolean
}

export default function SharedDocVersionsPanel({
  versions,
  currentVersion,
  onClose,
  onRestore,
  onView,
  onCompare,
  readOnly = false,
}: SharedDocVersionsPanelProps) {
  const [selected, setSelected] = useState<number[]>([])

  const toggleSelect = (no: number) => {
    setSelected(prev => {
      if (prev.includes(no)) return prev.filter(n => n !== no)
      if (prev.length >= 2) return [prev[1], no]
      return [...prev, no]
    })
  }

  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200,
    }}
    onClick={onClose}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          background: 'var(--bg-primary)', borderRadius: 'var(--radius)',
          width: 560, maxWidth: '92vw', maxHeight: '84vh', overflow: 'auto', padding: 20,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
          <h3 style={{ fontSize: 16, margin: 0 }}><History size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />版本历史</h3>
          <button className="icon-btn" onClick={onClose}><X size={18} /></button>
        </div>

        {versions.length === 0 && (
          <div style={{ color: 'var(--text-secondary)', fontSize: 13 }}>暂无历史版本</div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {versions.map(v => {
            const isCurrent = v.versionNo === currentVersion
            const isSelected = selected.includes(v.versionNo)
            return (
              <div
                key={v.id}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  padding: 10, background: 'var(--bg-secondary)', borderRadius: 'var(--radius)', fontSize: 13,
                  border: isSelected ? '1px solid var(--accent)' : '1px solid transparent',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => toggleSelect(v.versionNo)}
                  />
                  <div>
                    <div style={{ fontWeight: 500 }}>
                      版本 {v.versionNo} {isCurrent && <span style={{ color: 'var(--accent)', fontSize: 11 }}>当前</span>}
                    </div>
                    <div style={{ color: 'var(--text-secondary)', fontSize: 12 }}>{v.editedBy} · {v.createdAt}</div>
                    {v.note && <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>备注：{v.note}</div>}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button className="track-btn" onClick={() => onView(v.versionNo)}>查看</button>
                  <button
                    className="track-btn"
                    onClick={() => onRestore(v.versionNo)}
                    disabled={readOnly}
                    title={readOnly ? '仅文档所有者或管理员可编辑' : undefined}
                    style={readOnly ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
                  >
                    恢复
                  </button>
                </div>
              </div>
            )
          })}
        </div>

        {selected.length === 2 && (
          <div style={{ marginTop: 16, display: 'flex', justifyContent: 'flex-end' }}>
            <button className="auth-btn" style={{ width: 'auto', padding: '8px 16px' }} onClick={() => onCompare(selected[0], selected[1])}>
              <GitCompare size={14} style={{ marginRight: 4 }} />
              对比选中版本
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
