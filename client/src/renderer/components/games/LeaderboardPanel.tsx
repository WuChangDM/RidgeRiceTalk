import { useEffect, useState } from 'react'
import { X, Trophy } from 'lucide-react'
import { getLeaderboard, type LeaderboardEntry } from '@shared/api-core'

interface LeaderboardPanelProps {
  gameType: string;
  currentUserId?: string;
  onClose: () => void;
}

export default function LeaderboardPanel({ gameType, currentUserId, onClose }: LeaderboardPanelProps) {
  const [entries, setEntries] = useState<LeaderboardEntry[]>([])
  const [dimension, setDimension] = useState('')
  const [order, setOrder] = useState<'desc' | 'asc'>('desc')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    getLeaderboard(gameType, 20)
      .then((res: any) => {
        if (cancelled) return
        setEntries(res?.data?.entries || [])
        // 维度与方向由服务端按游戏定义（设计 §15.7.4）：asc 表示越小越好（如通关用时）。
        setDimension(res?.data?.dimension || '')
        setOrder(res?.data?.order === 'asc' ? 'asc' : 'desc')
      })
      .catch((e: any) => {
        if (cancelled) return
        setError(e?.message || '加载排行榜失败')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [gameType])

  // asc 维度（如用时秒数）按秒展示，desc 保持原值。
  const formatScore = (value: number) => {
    const n = Number.isFinite(value) ? value : 0
    return order === 'asc' ? `${n} 秒` : n.toLocaleString()
  }

  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 100,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
    }}>
      <div style={{
        width: 360, maxWidth: '90vw', maxHeight: '80vh',
        background: 'var(--bg-primary)', borderRadius: 'var(--radius)', border: '1px solid var(--border)',
        display: 'flex', flexDirection: 'column',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: 16, borderBottom: '1px solid var(--border)' }}>
          <div style={{ fontSize: 16, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
            <Trophy size={18} color="#f39c12" /> 排行榜
            {dimension && (
              <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-secondary)' }}>
                · {dimension}
              </span>
            )}
          </div>
          <button className="icon-btn" aria-label="关闭排行榜" onClick={onClose}><X size={16} /></button>
        </div>

        <div style={{ overflow: 'auto', padding: 12 }}>
          {loading && <div style={{ textAlign: 'center', padding: 24, color: 'var(--text-secondary)' }}>加载中...</div>}
          {error && <div style={{ color: '#e74c3c', fontSize: 13, padding: 12 }}>{error}</div>}
          {!loading && !error && entries.length === 0 && (
            <div style={{ textAlign: 'center', padding: 24, color: 'var(--text-secondary)' }}>暂无玩家上榜，快来挑战吧！</div>
          )}
          {!loading && entries.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {entries.map((entry) => (
                <div
                  key={entry.userId}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 12,
                    padding: '10px 12px', borderRadius: 8,
                    background: entry.userId === currentUserId ? 'rgba(46,204,113,0.15)' : 'var(--bg-secondary)',
                    fontSize: 14,
                  }}
                >
                  <div style={{ width: 28, textAlign: 'center', fontWeight: 700, color: entry.rank <= 3 ? '#f39c12' : 'var(--text-secondary)' }}>
                    {entry.rank}
                  </div>
                  <div style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {entry.username}
                    {entry.userId === currentUserId && <span style={{ marginLeft: 6, fontSize: 11, color: '#2ecc71' }}>(你)</span>}
                  </div>
                  <div style={{ fontWeight: 700 }}>{formatScore(entry.bestScore)}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
