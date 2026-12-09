import { useState } from 'react'
import { X, GitCompare } from 'lucide-react'

interface DiffItem {
  type: 'equal' | 'insert' | 'delete'
  value: string
}

interface SharedDocDiffPanelProps {
  a: number
  b: number
  diff: DiffItem[]
  onClose: () => void
}

export default function SharedDocDiffPanel({ a, b, diff, onClose }: SharedDocDiffPanelProps) {
  const [mode, setMode] = useState<'inline' | 'split'>('inline')

  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 210,
    }}
    onClick={onClose}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          background: 'var(--bg-primary)', borderRadius: 'var(--radius)',
          width: 720, maxWidth: '94vw', maxHeight: '84vh', overflow: 'auto', padding: 20,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
          <h3 style={{ fontSize: 16, margin: 0 }}><GitCompare size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />版本对比：{a} vs {b}</h3>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <select
              value={mode}
              onChange={e => setMode(e.target.value as any)}
              style={{ fontSize: 13, padding: '4px 8px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'var(--bg-secondary)', color: 'var(--text-primary)' }}
            >
              <option value="inline">统一视图</option>
              <option value="split">左右对比</option>
            </select>
            <button className="icon-btn" onClick={onClose}><X size={18} /></button>
          </div>
        </div>

        {mode === 'inline' ? (
          <pre style={{
            whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'monospace',
            fontSize: 13, lineHeight: 1.7, background: 'var(--bg-secondary)', padding: 14, borderRadius: 'var(--radius)',
          }}
          >
            {diff.map((item, idx) => (
              <span
                key={idx}
                style={{
                  background:
                    item.type === 'insert' ? 'rgba(34,197,94,0.25)' :
                    item.type === 'delete' ? 'rgba(239,68,68,0.25)' : 'transparent',
                  color:
                    item.type === 'insert' ? '#16a34a' :
                    item.type === 'delete' ? '#dc2626' : 'var(--text-primary)',
                  textDecoration: item.type === 'delete' ? 'line-through' : 'none',
                  borderRadius: 2, padding: '0 2px',
                }}
              >
                {item.value}
              </span>
            ))}
          </pre>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div style={{ background: 'var(--bg-secondary)', padding: 12, borderRadius: 'var(--radius)', fontSize: 13 }}>
              <div style={{ fontWeight: 600, marginBottom: 8 }}>版本 {a}</div>
              <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'monospace', margin: 0 }}>
                {diff.filter(d => d.type !== 'insert').map((item, idx) => (
                  <span
                    key={idx}
                    style={{
                      background: item.type === 'delete' ? 'rgba(239,68,68,0.25)' : 'transparent',
                      color: item.type === 'delete' ? '#dc2626' : 'var(--text-primary)',
                      textDecoration: item.type === 'delete' ? 'line-through' : 'none',
                    }}
                  >
                    {item.value}
                  </span>
                ))}
              </pre>
            </div>
            <div style={{ background: 'var(--bg-secondary)', padding: 12, borderRadius: 'var(--radius)', fontSize: 13 }}>
              <div style={{ fontWeight: 600, marginBottom: 8 }}>版本 {b}</div>
              <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'monospace', margin: 0 }}>
                {diff.filter(d => d.type !== 'delete').map((item, idx) => (
                  <span
                    key={idx}
                    style={{
                      background: item.type === 'insert' ? 'rgba(34,197,94,0.25)' : 'transparent',
                      color: item.type === 'insert' ? '#16a34a' : 'var(--text-primary)',
                    }}
                  >
                    {item.value}
                  </span>
                ))}
              </pre>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
