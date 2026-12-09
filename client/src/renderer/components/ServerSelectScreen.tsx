import React, { useState, useEffect, useRef } from 'react'
import { Plus, X, Settings, ChevronDown, Server, ExternalLink, Copy, Check } from 'lucide-react'
import { setApiBase, getServerInfo } from '@shared/api-core'
import { confirmDialog } from '@components/ui/ConfirmDialog'
import type { ServerInfoResponse } from '@shared/types'
import { APP_ICON_LARGE_URL } from '@lib/appIcon'

export interface ServerInfo {
  id: string
  name: string
  url: string
}

interface ServerSelectScreenProps {
  onSelect: (server: ServerInfo) => void
}

export default function ServerSelectScreen({ onSelect }: ServerSelectScreenProps) {
  const [servers, setServers] = useState<ServerInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [showAdd, setShowAdd] = useState(false)
  const [addUrl, setAddUrl] = useState('')
  const [addError, setAddError] = useState<React.ReactNode>('')
  const [addLoading, setAddLoading] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [copied, setCopied] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    loadServers()
  }, [])

  useEffect(() => {
    if (showAdd && inputRef.current) {
      inputRef.current.focus()
    }
  }, [showAdd])

  const loadServers = async () => {
    try {
      const list = await window.electronAPI?.loadServers?.()
      if (Array.isArray(list)) {
        setServers(list)
      }
    } catch (e) {
      console.error('Failed to load servers:', e)
    } finally {
      setLoading(false)
    }
  }

  const persistServers = async (list: ServerInfo[]) => {
    setServers(list)
    try {
      await window.electronAPI?.saveServers?.(list)
    } catch (e) {
      console.error('Failed to save servers:', e)
    }
  }

  const copyAdminUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // ignore
    }
  }

  const testAndAddServer = async () => {
    const raw = addUrl.trim()
    if (!raw) {
      setAddError('请输入服务器地址')
      return
    }

    setAddLoading(true)
    setAddError('')

    try {
      // Ask main process to resolve SRV / fallback to a concrete URL
      let resolvedUrl: string
      try {
        const result = await window.electronAPI?.resolveServerAddress?.(raw)
        resolvedUrl = result?.url || `https://${raw}`
      } catch (err: any) {
        setAddError(err?.message || '地址解析失败')
        setAddLoading(false)
        return
      }

      // Check duplicate
      if (servers.some(s => s.url === resolvedUrl)) {
        setAddError('该服务器已在列表中')
        setAddLoading(false)
        return
      }

      // Test connection and fetch server info
      setApiBase(resolvedUrl)
      let info: ServerInfoResponse | undefined
      try {
        info = await getServerInfo()
      } catch (err: any) {
        // Network error or server unreachable
        setAddError('无法连接到服务器，请检查地址或网络')
        setAddLoading(false)
        return
      }

      // 兼容两种响应格式：{ data: {...} }（标准包裹）或扁平结构 {...}（server-info 直接返回字段）
      const data = (info?.data as any) || (info as any)

      if (!data?.initialized) {
        setAddError(
          <span>
            该服务器尚未完成初始化配置。
            {data?.adminUrl ? (
              <>
                {' '}请前往管理后台完成初始化：
                <a
                  href={data.adminUrl}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: 'var(--accent)', textDecoration: 'underline', marginLeft: 4 }}
                >
                  打开 <ExternalLink size={10} style={{ display: 'inline' }} />
                </a>
                <button
                  onClick={() => copyAdminUrl(data.adminUrl!)}
                  style={{ background: 'transparent', border: 'none', color: 'var(--accent)', cursor: 'pointer', marginLeft: 6 }}
                  title="复制管理后台地址"
                >
                  {copied ? <Check size={12} /> : <Copy size={12} />}
                </button>
              </>
            ) : null}
          </span>
        )
        setAddLoading(false)
        return
      }

      if (data?.clientAccessEnabled === false) {
        setAddError('该服务器当前禁止客户端接入')
        setAddLoading(false)
        return
      }

      const name = data?.name || '未命名服务器'
      const newServer: ServerInfo = {
        id: Date.now().toString(),
        name,
        url: resolvedUrl,
      }

      await persistServers([...servers, newServer])
      setShowAdd(false)
      setAddUrl('')
      onSelect(newServer)
    } catch (err: any) {
      setAddError(err?.message || '连接失败')
    } finally {
      setAddLoading(false)
    }
  }

  const handleSelect = (server: ServerInfo) => {
    setApiBase(server.url)
    onSelect(server)
  }

  const handleDelete = async (id: string) => {
    const filtered = servers.filter(s => s.id !== id)
    await persistServers(filtered)
  }

  const handleEditSave = async (id: string) => {
    const name = editName.trim()
    if (!name) return
    const updated = servers.map(s => s.id === id ? { ...s, name } : s)
    await persistServers(updated)
    setEditingId(null)
  }

  if (loading) {
    return (
      <div className="server-select-screen">
        <div className="spinner" />
        <div style={{ color: 'var(--text-secondary)', fontSize: 14, marginTop: 12 }}>正在加载...</div>
      </div>
    )
  }

  return (
    <div className="server-select-screen">
      <div className="auth-box" style={{ width: 420, maxWidth: '90vw' }}>
        <div style={{ textAlign: 'center', marginBottom: 24 }}>
          {/* 图标统一：黑底 + 灰色山脊线（256px 主图，避免 32px 放大发虚） */}
          <div style={{ marginBottom: 8 }}>
            <img src={APP_ICON_LARGE_URL} alt="" aria-hidden="true" width={56} height={56} style={{ display: 'inline-block' }} draggable={false} />
          </div>
          <h1 style={{ fontSize: 20, fontWeight: 600, margin: 0 }}>RidgeRiceTalk</h1>
          <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '8px 0 0' }}>选择或添加服务器以继续</p>
        </div>

        {servers.length === 0 && !showAdd && (
          <div style={{ textAlign: 'center', padding: '24px 0', color: 'var(--text-secondary)', fontSize: 14 }}>
            暂无服务器，点击下方按钮添加
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16 }}>
          {servers.map(server => (
            <div
              key={server.id}
              className="server-item"
              onClick={() => handleSelect(server)}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}>
                <Server size={18} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                <div style={{ minWidth: 0, overflow: 'hidden' }}>
                  {editingId === server.id ? (
                    <input
                      className="auth-input"
                      value={editName}
                      onChange={e => setEditName(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') handleEditSave(server.id) }}
                      onBlur={() => handleEditSave(server.id)}
                      autoFocus
                      style={{ fontSize: 13, padding: '4px 8px', height: 28 }}
                      onClick={e => e.stopPropagation()}
                    />
                  ) : (
                    <div style={{ fontSize: 14, fontWeight: 500, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {server.name}
                    </div>
                  )}
                  <div style={{ fontSize: 11, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {server.url}
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                <button
                  className="icon-btn"
                  style={{ width: 28, height: 28 }}
                  onClick={e => {
                    e.stopPropagation()
                    setEditingId(server.id)
                    setEditName(server.name)
                  }}
                  title="编辑"
                >
                  <Settings size={13} />
                </button>
                <button
                  className="icon-btn"
                  style={{ width: 28, height: 28, color: 'var(--error)' }}
                  onClick={e => {
                    e.stopPropagation()
                    // U20：原生 confirm → 应用内确认对话框（danger 变体）
                    void (async () => {
                      const ok = await confirmDialog({
                        title: '删除服务器',
                        message: `确定删除服务器 "${server.name}" 吗？`,
                        confirmText: '删除',
                        danger: true,
                      })
                      if (ok) handleDelete(server.id)
                    })()
                  }}
                  title="删除"
                >
                  <X size={13} />
                </button>
                <ChevronDown size={14} style={{ color: 'var(--text-secondary)', transform: 'rotate(-90deg)' }} />
              </div>
            </div>
          ))}
        </div>

        {showAdd ? (
          <div style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: 16, background: 'var(--bg-tertiary)' }}>
            <label style={{ fontSize: 13, display: 'block', marginBottom: 6 }}>服务器地址</label>
            <input
              ref={inputRef}
              className="auth-input"
              placeholder="例如: 192.168.1.5:8080 或 example.com"
              value={addUrl}
              onChange={e => { setAddUrl(e.target.value); setAddError('') }}
              onKeyDown={e => { if (e.key === 'Enter') testAndAddServer() }}
              style={{ width: '100%', marginBottom: 8 }}
            />
            {addError && (
              <div style={{ fontSize: 12, color: 'var(--error)', marginBottom: 8 }}>{addError}</div>
            )}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button className="track-btn" onClick={() => { setShowAdd(false); setAddError('') }}>取消</button>
              <button className="auth-btn" style={{ width: 'auto', padding: '8px 20px' }} onClick={testAndAddServer} disabled={addLoading}>
                {addLoading ? '连接中...' : '连接'}
              </button>
            </div>
          </div>
        ) : (
          <button
            className="auth-btn"
            style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}
            onClick={() => setShowAdd(true)}
          >
            <Plus size={16} /> 添加服务器
          </button>
        )}
      </div>
    </div>
  )
}
