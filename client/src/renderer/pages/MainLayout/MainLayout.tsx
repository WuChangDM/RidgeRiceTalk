import { useEffect, useState, useCallback } from 'react'
import { Mic, MicOff, Headphones, HeadphoneOff, PhoneOff, Settings, Volume2, Monitor, ChevronDown, ChevronRight, Search, GripVertical, Sun, Moon, Plus, X, MessageSquare, Bell } from 'lucide-react'
import ScreenSharePicker from '@components/ScreenSharePicker'
import NotificationCenter from '@components/NotificationCenter'
import { getNotifications } from '@shared/api-core'
import { VolumeKey, UiTooltip } from '@components/ui'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMessageStore } from '@stores/message/messageStore'
import { useVoiceStore } from '@stores/voice/voiceStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useAuthStore } from '@stores/auth/authStore'
import { useUIStore } from '@stores/ui/uiStore'
import { useServerStore } from '@stores/server/serverStore'
import Sidebar from './Sidebar/Sidebar'
import ChannelPanel from './ChannelPanel/ChannelPanel'
import VoiceRoom from './VoiceRoom/VoiceRoom'
import FeaturePanel from './FeaturePanel/FeaturePanel'
import BotsPanel from '@components/BotsPanel'
import DmPanel from '@components/DmPanel'
import ConnectionBanner from '@components/ConnectionBanner'
import SettingsModal from './SettingsModal'
import { WEB_VOICE_LOCKED_TEXT, VOICE_BANNER_HIGHLIGHT_EVENT } from '@lib/configRefresh'

const STATUS_OPTIONS = [
  { value: 'online', label: '在线', color: '#2ecc71' },
  { value: 'away', label: '离开', color: '#f39c12' },
  { value: 'dnd', label: '请勿打扰', color: '#e74c3c' },
  { value: 'invisible', label: '隐身', color: '#95a5a6' },
] as const

const STATUS_COLORS: Record<string, string> = {
  online: '#2ecc71', away: '#f39c12', dnd: '#e74c3c',
  invisible: '#95a5a6', offline: '#7f8c8d',
}

const ROLE_ORDER: Record<string, number> = { owner: 0, admin: 1, moderator: 2, member: 3 }

export default function MainLayout() {
  const { channels, activeChannelId, activeArea, setActiveArea } = useChannelStore()
  const {
    voiceChannelId, isInVoiceRoom, status: voiceStatus, connectionLatency, muted, speakerMuted, adminMuted,
    micVolume, spkVolume, leaveVoice, toggleMic, toggleSpeaker, deafened,
    setMicVolume, setSpkVolume, screenshareSharing,
    startScreenshareWithOptions, stopScreenshare, joinError,
  } = useVoiceStore()
  const { user, updateStatus, theme, updateTheme, isAuthenticated } = useAuthStore()
  const { openSettings, addToast, toasts } = useUIStore()
  const { members, fetchMembers } = usePresenceStore()
  const { info: serverInfo } = useServerStore()
  const activeChannel = channels.find((c) => c.id === activeChannelId)
  const [statusMenuOpen, setStatusMenuOpen] = useState(false)
  // 1.9.5（用户要求）：右上角「搜索消息」入口与 Ctrl+K 快捷键已移除；
  // messageStore 的 pendingJumpTarget / around 跳转能力保留（通知中心、私信等仍复用）。
  const [screenSharePickerOpen, setScreenSharePickerOpen] = useState(false)
  const [memberSearch, setMemberSearch] = useState('')
  const [showOffline, setShowOffline] = useState(false)
  // 1.9.4 task-119 私信（DM）最小入口：顶栏「私信」按钮与成员行「私信」按钮打开同一浮层，
  // 后者带上对方 userId（DmPanel 内部走 createDmChannel 幂等建/取会话）。
  const [dmOpen, setDmOpen] = useState(false)
  const [dmPeer, setDmPeer] = useState<{ id: string; name: string } | null>(null)
  // 1.9.4 task-118 通知中心：顶栏铃铛入口 + 抽屉。notifUnread 只反映**通知中心自己的**
  // 未读数（由 NotificationCenter 回调），与频道未读红点（messageStore.unreadMap）无关。
  const [notifOpen, setNotifOpen] = useState(false)
  const [notifUnread, setNotifUnread] = useState(0)
  // 通知铃铛未读数：登录后立即拉一次 + 30s 轮询 + 窗口聚焦补拉。
  // 不新增 WS 通道（复用通知中心 HTTP 接口）；失败静默，不打扰用户。
  // 抽屉打开时 NotificationCenter 仍会自行再拉一次，二者互不覆盖。
  useEffect(() => {
    if (!isAuthenticated) return
    let alive = true
    const load = () => {
      getNotifications({ limit: 1 })
        .then((res) => { if (alive) setNotifUnread(res.data.unreadCount) })
        .catch(() => { /* 静默：未登录/网络抖动 */ })
    }
    load()
    const timer = window.setInterval(load, 30_000)
    const onFocus = () => load()
    window.addEventListener('focus', onFocus)
    return () => {
      alive = false
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [isAuthenticated])
  // 服务器切换下拉
  const [serverDropdownOpen, setServerDropdownOpen] = useState(false)
  const [serverList, setServerList] = useState<{ id: string; name: string; url: string }[]>([])
  const [addServerOpen, setAddServerOpen] = useState(false)
  const [newServerName, setNewServerName] = useState('')
  const [newServerUrl, setNewServerUrl] = useState('')
  const currentServer = serverList[0] || null

  // 加载服务器列表
  useEffect(() => {
    const load = async () => {
      try {
        const saved = await window.electronAPI?.loadServers?.()
        if (saved?.length) {
          setServerList(saved)
        }
      } catch (e) { console.error('Failed to load servers:', e) }
    }
    load()
  }, [])

  // 切换服务器：保存新顺序（选中的放第一个）+ reload
  const handleSwitchServer = useCallback(async (server: { id: string; name: string; url: string }) => {
    setServerDropdownOpen(false)
    if (server.id === serverList[0]?.id) return
    // 把选中的服务器放到列表第一个，然后保存
    const reordered = [server, ...serverList.filter(s => s.id !== server.id)]
    try { await window.electronAPI?.saveServers?.(reordered) } catch (e) { console.error('Failed to save servers:', e) }
    // 通过设置 API base + reload 让 App.tsx 重新初始化
    window.location.reload()
  }, [serverList])

  // 添加服务器
  const handleAddServer = useCallback(async () => {
    if (!newServerName.trim() || !newServerUrl.trim()) return
    const newServer = { id: Date.now().toString(), name: newServerName.trim(), url: newServerUrl.trim() }
    const updated = [...serverList, newServer]
    try { await window.electronAPI?.saveServers?.(updated) } catch (e) { console.error('Failed to save servers:', e) }
    setServerList(updated)
    setAddServerOpen(false)
    setNewServerName('')
    setNewServerUrl('')
  }, [newServerName, newServerUrl, serverList])

  // 删除服务器
  const handleDeleteServer = useCallback(async (serverId: string) => {
    const updated = serverList.filter(s => s.id !== serverId)
    try { await window.electronAPI?.saveServers?.(updated) } catch (e) { console.error('Failed to save servers:', e) }
    setServerList(updated)
    if (currentServer?.id === serverId) {
      if (updated.length > 0) {
        handleSwitchServer(updated[0])
      } else {
        // 没有服务器了，reload 回到 server-select
        window.location.reload()
      }
    }
  }, [serverList, currentServer, handleSwitchServer])

  const clientAccessEnabled = serverInfo?.clientAccessEnabled !== false
  const webVoiceEnabled = serverInfo?.webVoiceEnabled !== false

  // A3/N29：Sidebar 点击锁定语音频道 → 横幅 2s 高亮强调（闪烁边框），引导用户注意到关闭原因
  const [voiceBannerHighlight, setVoiceBannerHighlight] = useState(false)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const onHighlight = () => {
      setVoiceBannerHighlight(true)
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => setVoiceBannerHighlight(false), 2000)
    }
    window.addEventListener(VOICE_BANNER_HIGHLIGHT_EVENT, onHighlight)
    return () => {
      window.removeEventListener(VOICE_BANNER_HIGHLIGHT_EVENT, onHighlight)
      if (timer) clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    fetchMembers()
    const interval = setInterval(fetchMembers, 30000)
    return () => clearInterval(interval)
  }, [])

  // 成员列表（从 Sidebar 移到这里，对齐 web-win 的 member-sidebar）
  const filteredMembers = members.filter((m) => m.username.toLowerCase().includes(memberSearch.toLowerCase()))
  const onlineMembers = filteredMembers.filter((m) => m.status !== 'offline').sort((a, b) => (ROLE_ORDER[a.role] || 99) - (ROLE_ORDER[b.role] || 99))
  const offlineMembers = filteredMembers.filter((m) => m.status === 'offline').sort((a, b) => a.username.localeCompare(b.username))

  // 仅在语音区且非音乐机器人面板时显示右侧成员列表（对齐 web/voice 的 showMemberSidebar 逻辑，保留语音房间内成员列表显示）
  const showMemberSidebar = activeArea === 'voice' && activeChannelId !== 'bots'

  return (
    <div className="main-layout">
      <h1 className="sr-only">RidgeRiceTalk 主界面</h1>
      <div className="app-toast-stack" aria-live="polite" aria-atomic="false">
        {toasts.map(t => (
          <div
            key={t.id}
            className={`app-toast app-toast-${t.type}${t.leaving ? ' app-toast-leaving' : ''}`}
            role={t.type === 'error' ? 'alert' : 'status'}
          >
            <strong>{t.title}</strong>
            {t.content && <span>{t.content}</span>}
          </div>
        ))}
      </div>
      {/* ===== Top Bar（对齐 web/voice 最新设计） ===== */}
      <div className="top-bar">
        <div className="top-bar-left" style={{ position: 'relative' }}>
          <button className="top-btn" onClick={() => setServerDropdownOpen(!serverDropdownOpen)} aria-label="服务器切换" title="点击切换服务器">
            <span style={{ fontSize: 10, marginRight: 4 }}>▾</span>
            <span>{serverInfo?.name || currentServer?.name || 'RidgeRiceTalk'}</span>
          </button>
          {serverDropdownOpen && (
            <div className="server-dropdown">
              {serverList.map((sv) => {
                // 1.9.5（用户反馈「多个服务器异常高亮」）：原先 class 与 ▸ 各用一次
                // `currentServer.id === sv.id || serverInfo.name === sv.name`，
                // 存在同 id 但名称不同的连接态（或两台服务器同名）时会有多个条目同时高亮。
                // 现在只算一次 isCurrent：id 优先，仅在拿不到当前 id 时才用名称兜底。
                const isCurrent = currentServer?.id
                  ? currentServer.id === sv.id
                  : serverInfo?.name === sv.name
                return (
                  <div key={sv.id} className={`server-dropdown-item${isCurrent ? ' active' : ''}`} aria-current={isCurrent ? 'true' : undefined}>
                    <div className="server-dropdown-main" onClick={() => handleSwitchServer(sv)}>
                      <div className="server-dropdown-name">{isCurrent ? '▸ ' : ''}{sv.name}</div>
                      <div className="server-dropdown-addr">{sv.url}</div>
                    </div>
                    <div className="server-dropdown-actions">
                      <button className="icon-btn" title="删除" onClick={() => handleDeleteServer(sv.id)} aria-label={`删除 ${sv.name}`}>
                        <X size={12} />
                      </button>
                    </div>
                  </div>
                )
              })}
              <div className="server-dropdown-divider" />
              {addServerOpen ? (
                <div style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <input className="server-input" placeholder="服务器名称" value={newServerName} onChange={e => setNewServerName(e.target.value)} style={{ width: '100%' }} />
                  <input className="server-input" placeholder="服务器地址 (如 http://1.2.3.4:50100)" value={newServerUrl} onChange={e => setNewServerUrl(e.target.value)} style={{ width: '100%' }} />
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button className="top-btn active" onClick={handleAddServer} style={{ flex: 1, justifyContent: 'center' }}>添加</button>
                    <button className="top-btn" onClick={() => { setAddServerOpen(false); setNewServerName(''); setNewServerUrl('') }} style={{ flex: 1, justifyContent: 'center' }}>取消</button>
                  </div>
                </div>
              ) : (
                <button className="server-dropdown-add" onClick={() => setAddServerOpen(true)}>
                  <Plus size={14} /> 添加服务器
                </button>
              )}
            </div>
          )}
        </div>
        <div className="top-bar-right">
          <UiTooltip label="语音区" desc="语音频道与通话">
            <button
              className={`top-btn ${activeArea === 'voice' ? 'active' : ''}`}
              onClick={() => setActiveArea('voice')}
              aria-label="切换到语音区"
            >
              <Volume2 size={14} /> 语音
            </button>
          </UiTooltip>
          <UiTooltip label="功能区" desc="白板 / 机器人 / 云文件等">
            <button
              className={`top-btn ${activeArea === 'feature' ? 'active' : ''}`}
              onClick={() => setActiveArea('feature')}
              aria-label="切换到功能区"
            >
              <GripVertical size={14} /> 功能
            </button>
          </UiTooltip>
          <div style={{ width: 1, height: 20, background: 'var(--border)', margin: '0 4px' }} />
          {/* 1.9.4 task-118 通知中心入口：顶栏铃铛（未读小圆点只反映通知中心未读数） */}
          <button
            className="icon-btn notification-bell-btn"
            aria-label="通知中心"
            title={notifUnread > 0 ? `通知中心（${notifUnread} 条未读）` : '通知中心'}
            data-testid="open-notifications"
            onClick={() => setNotifOpen(true)}
          >
            <Bell size={16} />
            {notifUnread > 0 && (
              <span className="notification-bell-dot" data-testid="notification-bell-dot" aria-hidden="true" />
            )}
          </button>
          {/* 1.9.4 task-119 私信入口：顶栏常驻按钮（不依赖右侧成员栏是否显示） */}
          <button
            className="icon-btn"
            aria-label="私信"
            title="私信"
            data-testid="open-dm"
            onClick={() => { setDmPeer(null); setDmOpen(true) }}
          >
            <MessageSquare size={16} />
          </button>
          <UiTooltip label={theme === 'dark' ? '切换到浅色' : '切换到深色'}>
            <button
              className="icon-btn"
              aria-label="切换主题"
              onClick={() => updateTheme(theme === 'dark' ? 'light' : 'dark')}
            >
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
          </UiTooltip>
          <UiTooltip label="设置" desc="设备 / 通知 / 界面">
            <button
              className="icon-btn"
              aria-label="设置"
              onClick={() => openSettings()}
            >
            <Settings size={16} />
          </button>
          </UiTooltip>
        </div>
      </div>

      <div className="main-body">
        {/* ===== Left Sidebar (频道列表 + 语音控制栏) ===== */}
        <div className={`left-sidebar${activeArea === 'feature' ? ' feature' : ''}`}>
          <Sidebar />

          {/* 语音控制条 —— 常驻用户卡片 + 加入后叠加连接面板（DES-2026-0726-02） */}
          {activeArea === 'voice' && (
          <div className="voice-control-bar" role="toolbar" aria-label="语音控制">
            {/* 连接面板：仅在加入语音后出现（状态 + 会话动作） */}
            {isInVoiceRoom && (
              <div className="vc-panel">
                <div className="vc-panel-status">
                  <span className={`vc-dot ${
                    voiceStatus === 'connected' ? 'good'
                    : voiceStatus === 'connecting' || voiceStatus === 'reconnecting' ? 'warn'
                    : 'bad'
                  }`} />
                  <span className={`vc-status-text${voiceStatus === 'reconnect_failed' ? ' bad' : ''}`}>
                    {voiceStatus === 'connected' ? '语音已连接'
                    : voiceStatus === 'connecting' ? '连接中'
                    : voiceStatus === 'reconnecting' ? '重新连接中'
                    : '连接失败'}
                  </span>
                  {voiceStatus === 'connected' && (
                    <>
                      <span className="vc-channel-name">#{channels.find((c) => c.id === voiceChannelId)?.name || '语音频道'}</span>
                      <span className={`vc-latency ${connectionLatency < 50 ? 'good' : connectionLatency < 150 ? 'fair' : 'poor'}`}>
                        {connectionLatency >= 0 ? `${connectionLatency}ms` : '--'}
                      </span>
                    </>
                  )}
                </div>
                <div className="vc-panel-actions">
                  <button
                    className={`vc-act-btn${screenshareSharing ? ' active' : ''}`}
                    title={screenshareSharing ? '停止共享' : '屏幕共享'}
                    disabled={voiceStatus !== 'connected'}
                    onClick={async () => {
                      if (screenshareSharing) {
                        try { await stopScreenshare() } catch (err: any) { addToast({ type: 'error', title: '停止共享失败', content: err?.message || '请重试', duration: 4000 }) }
                      } else { setScreenSharePickerOpen(true) }
                    }}
                    aria-label={screenshareSharing ? '停止共享' : '屏幕共享'}
                  >
                    <Monitor size={14} /> {screenshareSharing ? '共享中' : '屏幕共享'}
                  </button>
                  <button
                    className="vc-act-btn danger"
                    title={voiceStatus === 'connecting' ? '取消加入' : '断开连接'}
                    onClick={() => leaveVoice()}
                    aria-label={voiceStatus === 'connecting' ? '取消加入' : '断开连接'}
                  >
                    {voiceStatus === 'connecting' ? <><X size={14} /> 取消</> : <><PhoneOff size={14} /> 断开</>}
                  </button>
                </div>
              </div>
            )}

            {/* 常驻用户卡片（任何时刻可切麦/耳机、换状态） */}
            <div className="vc-user" style={{ position: 'relative' }}>
              <div className="vc-avatar" style={{ position: 'relative', cursor: 'pointer' }} onClick={() => setStatusMenuOpen(o => !o)} aria-label="切换在线状态" title="点击切换状态">
                {user?.avatarUrl ? (
                  <img src={user.avatarUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '50%' }} />
                ) : (
                  user?.displayName?.[0] || user?.username?.[0] || '?'
                )}
                <span style={{ position: 'absolute', bottom: 0, right: 0, width: 10, height: 10, borderRadius: '50%', background: STATUS_OPTIONS.find(s => s.value === (user?.status || 'online'))?.color || '#2ecc71', border: '2px solid var(--bg-tertiary)' }} />
              </div>
              <div className="vc-info">
                <div className="vc-name">{user?.displayName || user?.username || '未登录'}</div>
              </div>
              <div className="vc-keys">
                {/* H3（task-186）：管理员静音必须是「可见状态」，不能只是静默失声。 */}
                {adminMuted && !muted && (
                  <span
                    data-testid="mic-admin-muted-badge"
                    title="管理员已静音你的麦克风（本端解除可能被立即重新静音）"
                    style={{ fontSize: 10, color: 'var(--warning, #e0a800)', marginRight: 2, whiteSpace: 'nowrap' }}
                  >
                    管理员静音
                  </span>
                )}
                <VolumeKey
                  icon={<Mic size={16} />} mutedIcon={<MicOff size={16} />}
                  muted={muted || adminMuted} volume={micVolume}
                  onMuteToggle={toggleMic} onVolumeChange={setMicVolume}
                  label={adminMuted ? '麦克风（管理员已静音）' : '麦克风'}
                />
                <VolumeKey
                  icon={<Headphones size={16} />} mutedIcon={<HeadphoneOff size={16} />}
                  muted={speakerMuted || deafened} volume={spkVolume}
                  onMuteToggle={toggleSpeaker} onVolumeChange={setSpkVolume}
                  label={deafened ? '扬声器（已屏蔽所有声音）' : '扬声器'}
                />
              </div>
              {statusMenuOpen && (
                <div style={{
                  position: 'absolute', bottom: '100%', left: 0, marginBottom: 8,
                  background: 'var(--bg-secondary)', border: '1px solid var(--border)',
                  borderRadius: 'var(--radius)', padding: 4, zIndex: 100, minWidth: 140,
                  boxShadow: '0 4px 16px rgba(0,0,0,0.3)',
                }} role="menu" aria-label="状态选择">
                  {STATUS_OPTIONS.map(opt => (
                    <button key={opt.value} role="menuitem" style={{
                      display: 'flex', alignItems: 'center', gap: 8, width: '100%',
                      padding: '8px 12px', background: 'transparent', border: 'none',
                      color: 'var(--text-primary)', fontSize: 13, cursor: 'pointer',
                      borderRadius: 4, textAlign: 'left',
                    }}
                      onClick={() => { updateStatus(opt.value); setStatusMenuOpen(false) }}
                    >
                      <span style={{ width: 8, height: 8, borderRadius: '50%', background: opt.color, flexShrink: 0 }} />
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          )}
        </div>

        {/* ===== Content Area ===== */}
        <div className="content-area">
          {/* A1 连接状态横幅：掉线重连（黄）/无法连接（红），恢复在线走绿 toast 不常驻 */}
          <ConnectionBanner />
          {!clientAccessEnabled && (
            <div style={{ background: 'rgba(231,76,60,0.15)', color: '#e74c3c', padding: '10px 16px', fontSize: 13, borderBottom: '1px solid rgba(231,76,60,0.3)', textAlign: 'center' }} role="alert">
              ⚠️ 该服务器当前禁止客户端接入，部分功能可能不可用。
            </div>
          )}
          {clientAccessEnabled && !webVoiceEnabled && (
            <div
              className={voiceBannerHighlight ? 'web-voice-banner web-voice-banner-highlight' : 'web-voice-banner'}
              style={{ background: 'rgba(230,126,34,0.15)', color: '#e67e22', padding: '10px 16px', fontSize: 13, borderBottom: '1px solid rgba(230,126,34,0.3)', textAlign: 'center' }}
              role="alert"
            >
              ⚠️ {WEB_VOICE_LOCKED_TEXT}
            </div>
          )}
          {activeArea === 'voice' && activeChannelId === 'bots' ? (
            <BotsPanel />
          ) : activeArea === 'feature' ? (
            <FeaturePanel />
          ) : activeArea === 'voice' && activeChannel?.type === 'voice' && (voiceChannelId === activeChannelId || (!isInVoiceRoom && !!joinError && joinError.channelId === activeChannelId)) ? (
            <VoiceRoom />
          ) : (
            <ChannelPanel />
          )}
        </div>

        {/* ===== Member Sidebar (右侧成员列表，仅文字频道时显示) ===== */}
        {showMemberSidebar && (
          <div className="member-sidebar">
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>成员 — {onlineMembers.length}</div>
            <div className="member-search">
              <Search size={12} color="var(--text-secondary)" />
              <input placeholder="搜索成员" value={memberSearch} onChange={e => setMemberSearch(e.target.value)} />
            </div>
            {onlineMembers.map((m) => (
              <div key={m.userId} className="member-row">
                <div className="member-avatar-wrap">
                  <div className="member-avatar" style={m.avatarUrl ? { backgroundImage: `url(${m.avatarUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' } : undefined}>
                    {m.avatarUrl ? '' : m.username[0]}
                  </div>
                  <div className="member-status-dot" style={{ background: STATUS_COLORS[m.status] || '#2ecc71' }} />
                </div>
                <div className="member-details">
                  <div className="member-name">
                    {m.username}
                    <span style={{ fontSize: 11, marginLeft: 4 }}>{m.role === 'owner' ? '👑' : m.role === 'admin' ? '🛡️' : '👤'}</span>
                  </div>
                  {m.gameStatus && <div className="member-game">{m.gameStatus}</div>}
                </div>
                <button
                  type="button"
                  className="member-dm-btn"
                  title={`给 ${m.username} 发私信`}
                  aria-label={`给 ${m.username} 发私信`}
                  data-testid={`member-dm-${m.userId}`}
                  onClick={() => { setDmPeer({ id: m.userId, name: m.username }); setDmOpen(true) }}
                >
                  <MessageSquare size={12} />
                </button>
              </div>
            ))}
            {offlineMembers.length > 0 && (
              <>
                <div className="member-group-title" style={{ marginTop: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer' }} onClick={() => setShowOffline(o => !o)}>
                  <span>离线 — {offlineMembers.length}</span>
                  {showOffline ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </div>
                {showOffline && offlineMembers.map((m) => (
                  <div key={m.userId} className="member-row">
                    <div className="member-avatar-wrap">
                      <div className="member-avatar offline">{m.username[0]}</div>
                      <div className="member-status-dot" style={{ background: '#7f8c8d' }} />
                    </div>
                    <div className="member-details">
                      <div className="member-name">{m.username}</div>
                    </div>
                    <button
                      type="button"
                      className="member-dm-btn"
                      title={`给 ${m.username} 发私信`}
                      aria-label={`给 ${m.username} 发私信`}
                      data-testid={`member-dm-${m.userId}`}
                      onClick={() => { setDmPeer({ id: m.userId, name: m.username }); setDmOpen(true) }}
                    >
                      <MessageSquare size={12} />
                    </button>
                  </div>
                ))}
              </>
            )}
          </div>
        )}
      </div>

      <SettingsModal />

      {/* 1.9.4 task-119 私信浮层（会话列表 + 消息流 + 输入框） */}
      <DmPanel
        open={dmOpen}
        onClose={() => { setDmOpen(false); setDmPeer(null) }}
        initialPeerId={dmPeer?.id ?? null}
        initialPeerName={dmPeer?.name ?? null}
      />

      {/* 1.9.4 task-118 通知中心抽屉（列表 + nextCursor 分页 + 单条/全部已读） */}
      <NotificationCenter
        open={notifOpen}
        onClose={() => setNotifOpen(false)}
        onUnreadCountChange={setNotifUnread}
      />

      {screenSharePickerOpen && voiceChannelId && (
        <ScreenSharePicker
          channelId={voiceChannelId}
          onClose={() => setScreenSharePickerOpen(false)}
          onStart={async (opts) => {
            try { await startScreenshareWithOptions(opts) } catch (err: any) { addToast({ type: 'error', title: '屏幕共享失败', content: err?.message || '请重试', duration: 4000 }) }
          }}
        />
      )}
    </div>
  )
}
