import { useState } from 'react'
import { X, FileText } from 'lucide-react'

interface SharedDocVersionViewProps {
  versionNo: number
  title: string
  content: string
  createdAt: string
  onClose: () => void
}

export default function SharedDocVersionView({ versionNo, title, content, createdAt, onClose }: SharedDocVersionViewProps) {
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
          width: 680, maxWidth: '94vw', maxHeight: '84vh', overflow: 'auto', padding: 20,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
          <div>
            <h3 style={{ fontSize: 16, margin: '0 0 4px' }}><FileText size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />版本 {versionNo}</h3>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{title} · {createdAt}</div>
          </div>
          <button className="icon-btn" onClick={onClose}><X size={18} /></button>
        </div>
        <pre style={{
          whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'monospace',
          fontSize: 14, lineHeight: 1.7, background: 'var(--bg-secondary)', padding: 14, borderRadius: 'var(--radius)',
          minHeight: 200,
        }}
        >
          {content}
        </pre>
      </div>
    </div>
  )
}
