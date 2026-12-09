import { Hash, Volume2, PenLine, Gamepad, FolderOpen, Calendar, FileText, Globe, Plus, Loader2, Monitor, Palette, Mic, MicOff, Headphones, HeadphoneOff, Lock, Music, ChevronDown, ChevronRight, BellOff, Bell, Clock, FolderInput, ArrowUp, ArrowDown } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMuteStore } from '@stores/channel/muteStore'
import { useMessageStore } from '@stores/message/messageStore'
import { useVoiceStore } from '@stores/voice/voiceStore'
import { useAuthStore } from '@stores/auth/authStore'
import { useUIStore } from '@stores/ui/uiStore'
import { useServerStore } from '@stores/server/serverStore'
import { useBotStore } from '@stores/bot/botStore'
import { UiContextMenu, type UiContextMenuItem } from '@components/ui/UiContextMenu'
import { UserVolumeControl } from '@components/UserVolumeControl'
import { isChannelMuted } from '@lib/notificationPolicy'
import { sortChannelsForDisplay, groupTextChannels, loadCollapsedGroups, saveCollapsedGroups } from '@lib/channelSort'
import { WEB_VOICE_LOCKED_TEXT, VOICE_BANNER_HIGHLIGHT_EVENT } from '@lib/configRefresh'
import { joinErrorText } from '@lib/voiceJoinErrors'
import CreateChannelModal from './CreateChannelModal'
import ChannelGroupDialog from './ChannelGroupDialog'
import type { Channel, VoiceParticipant } from '@stores/types'
import { participantDisplayName } from '@stores/types'

const FEATURE_ICONS: Record<string, React.ReactNode> = {
  whiteboard: <PenLine size={14} />,
  minigames: <Gamepad size={14} />,
  cloudfs: <FolderOpen size={14} />,
  schedule: <Calendar size={14} />,
  sharedoc: <FileText size={14} />,
  virtualnet: <Globe size={14} />,
}

// 功能模块列表（对齐 web/voice 的 feature sidebar）。
// DES-20261202-01：lib/featureModules.ts 消费本数组（id 序 = 设置页展示序），
// 此处导出避免双向 import（lib 不 import 组件，组件 import lib）。
export const FEATURE_MODULES: { id: string; label: string; icon: React.ReactNode }[] = [
  { id: 'whiteboard',  label: '白板',     icon: <Palette size={14} /> },
  { id: 'cloudfs',     label: '云文件',   icon: <FolderOpen size={14} /> },
  { id: 'sharedoc',   label: '文档',     icon: <FileText size={14} /> },
  { id: 'schedule',   label: '日程',     icon: <Calendar size={14} /> },
  { id: 'minigames',  label: '小游戏',   icon: <Gamepad size={14} /> },
  { id: 'virtualnet', label: '虚拟网络', icon: <Globe size={14} /> },
  { id: 'remoteassist', label: '远程协助', icon: <Monitor size={14} /> },
]

function ChannelItem({ channel, isActive, onClick, participantCount, connecting, disabled, connected, unread, mentions, muted, ...rest }: {
  channel: Channel
  isActive: boolean
  onClick: () => void
  participantCount?: number
  connecting?: boolean
  disabled?: boolean
  connected?: boolean
  /** T4/N7：未读消息数（活动频道恒为 0，由 App 的清除 effect 保证） */
  unread?: number
  /** T4/N7：未读 @提及数（优先于普通红点显示数字徽标） */
  mentions?: number
  /** T4/S-1：频道是否被当前用户静音（红点变灰 + 条目弱化） */
  muted?: boolean
} & React.ComponentProps<'div'>) {
  const icon = channel.type === 'voice' ? (connecting ? <Loader2 size={14} className="spin" /> : disabled ? <Lock size={14} /> : <Volume2 size={14} />) :
    channel.type === 'feature' ? (FEATURE_ICONS[channel.featureType || ''] || <Hash size={14} />) :
    <Hash size={14} />

  const className = [
    'channel-item',
    isActive ? 'active' : '',
    connected ? 'connected' : '',
    disabled ? 'locked' : '',
    muted ? 'muted' : '',
  ].filter(Boolean).join(' ')

  return (
    <div
      {...rest}
      className={className}
      onClick={onClick}
      role="listitem"
      tabIndex={0}
      aria-label={`${channel.name} ${channel.type === 'voice' ? '语音频道' : '频道'}${muted ? '（已静音）' : ''}`}
      title={disabled ? '语音功能已被管理员关闭' : channel.type === 'voice' ? '双击进入语音频道' : undefined}
      style={disabled ? { opacity: 0.6, cursor: 'not-allowed' } : undefined}
    >
      {icon}
      <span className="channel-name">{channel.name}</span>
      {/* T4/N7 未读指示：mention 数字徽标优先（muted 徽标灰化），普通未读为小圆点（muted 灰点） */}
      {mentions !== undefined && mentions > 0 && (
        <span className={`unread-badge${muted ? ' muted' : ''}`} aria-label={`${mentions} 条提及`}>{mentions > 99 ? '99+' : mentions}</span>
      )}
      {unread !== undefined && unread > 0 && !(mentions !== undefined && mentions > 0) && (
        <span className={`unread-dot${muted ? ' muted' : ''}`} aria-label={`${unread} 条未读`} />
      )}
      {channel.type === 'voice' && participantCount !== undefined && participantCount > 0 && (
        <span className="count">{participantCount}</span>
      )}
    </div>
  )
}

// 语音频道下方的参与者列表（对齐 web/voice 的 voice-participants）
function VoiceParticipantsList({ participants, currentUserId, muted, speakerMuted }: {
  participants: VoiceParticipant[]
  currentUserId?: string
  muted: boolean
  speakerMuted: boolean
}) {
  if (participants.length === 0) return null
  // 自己置顶
  const sorted = [...participants].sort((a, b) => {
    if (a.userId === currentUserId) return -1
    if (b.userId === currentUserId) return 1
    return (a.username || '').localeCompare(b.username || '')
  })
  return (
    <div className="voice-participants">
      {sorted.map((p) => {
        const isSelf = p.userId === currentUserId
        const isMicMuted = isSelf ? muted : p.muted
        const isSpkMuted = isSelf ? speakerMuted : p.deafened
        const isSpeaking = p.speaking
        return (
          <ParticipantRow
            key={p.userId}
            participant={p}
            isSelf={isSelf}
            isMicMuted={isMicMuted}
            isSpkMuted={isSpkMuted}
            isSpeaking={isSpeaking}
            speakerMuted={speakerMuted}
          />
        )
      })}
    </div>
  )
}

// 单个参与者行（A3：提成组件以持有自身 hover 态，hover 时显示按人音量滑条）
function ParticipantRow({ participant, isSelf, isMicMuted, isSpkMuted, isSpeaking, speakerMuted }: {
  participant: VoiceParticipant
  isSelf: boolean
  isMicMuted: boolean
  isSpkMuted: boolean
  isSpeaking: boolean
  speakerMuted: boolean
}) {
  const [hover, setHover] = useState(false)
  const p = participant
  return (
    <div
      className={`voice-participant ${isSelf ? 'self' : ''} ${isSpeaking ? 'speaking' : ''}`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <div className="vp-avatar">
        {p.avatarUrl ? (
          <img src={p.avatarUrl} alt="" style={{ width: '100%', height: '100%', borderRadius: '50%', objectFit: 'cover' }} />
        ) : (
          participantDisplayName(p)?.[0] || '?'
        )}
      </div>
      <div className="vp-name">
        {participantDisplayName(p)}
        {isSelf && <span style={{ marginLeft: 4, color: 'var(--text-secondary)', fontSize: 11 }}>(你)</span>}
      </div>
      <div className="vp-audio-status" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        {isMicMuted ? (
          <MicOff size={12} color="var(--error)" />
        ) : (
          <Mic size={12} color={isSpeaking ? 'var(--accent)' : 'var(--text-secondary)'} />
        )}
        {isSpkMuted ? (
          <HeadphoneOff size={12} color="var(--error)" />
        ) : (
          <Headphones size={12} color="var(--text-secondary)" />
        )}
        {p.isScreenSharing && <Monitor size={12} color="var(--accent)" />}
      </div>
      {/* A3 按人音量（窄版仅滑条）：仅远端成员显示 */}
      {!isSelf && (
        <UserVolumeControl
          userId={p.userId}
          displayName={participantDisplayName(p)}
          speakerMuted={speakerMuted}
          visible={hover}
          compact
        />
      )}
    </div>
  )
}

export default function Sidebar() {
  const { channels, activeChannelId, activeArea, setActiveChannel, setActiveArea, featurePanelTab, setFeaturePanelTab } = useChannelStore()
  const { isInVoiceRoom, voiceChannelId, participants, joinVoice, status: voiceStatus, muted, speakerMuted, fetchParticipants } = useVoiceStore()
  const { user } = useAuthStore()
  const { openCreateChannel, addToast } = useUIStore()
  const { info: serverInfo } = useServerStore()
  // DES-20261202-01：功能模块开关——侧栏只渲染已启用模块（reactive：设置页
  // 切换后立即生效；uiStore.featureModules 由 FeatureSwitch 页维护）。
  const featureModules = useUIStore((s) => s.featureModules)
  const enabledFeatureModules = useMemo(
    () => FEATURE_MODULES.filter((f) => featureModules?.[f.id] !== false),
    [featureModules],
  )
  const { currentTrack, botPlaying, botPaused } = useBotStore()
  // T4/N7：未读红点数据源（unread_update / unread_count_changed / 本地推导统一写入 unreadMap）
  const unreadMap = useMessageStore((s) => s.unreadMap)
  // T4/S-1：频道静音状态与操作
  const muteMap = useMuteStore((s) => s.mutes)

  // A1-S3：分组折叠态（localStorage 持久化）与「移动到分组」弹窗目标频道
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(loadCollapsedGroups)
  const [groupDialogChannel, setGroupDialogChannel] = useState<Channel | null>(null)

  const textChannels = channels.filter((c: Channel) => c.type === 'text')
  const voiceChannels = channels.filter((c: Channel) => c.type === 'voice')

  // A1-S3：本地排序兜底（服务端已按未分组在前/组名字典序/position 排序，此处保证
  // setChannels 等旁路写入时顺序仍确定），再按 sortGroup 聚合为「未分组 + 具名分组」
  const sortedTextChannels = useMemo(() => sortChannelsForDisplay(textChannels), [channels])
  const sortedVoiceChannels = useMemo(() => sortChannelsForDisplay(voiceChannels), [channels])
  const textGrouping = useMemo(() => groupTextChannels(sortedTextChannels), [sortedTextChannels])

  const handleToggleGroup = (name: string) => {
    setCollapsedGroups((prev) => {
      const next = { ...prev, [name]: !prev[name] }
      saveCollapsedGroups(next)
      return next
    })
  }

  // A1-S3/N21：与相邻频道交换 position（两次 PATCH，每次只改 position），完成后 refetch
  const handleMoveChannel = async (a: Channel, b: Channel | undefined) => {
    if (!b || a.id === b.id) return
    const posA = a.position
    const posB = b.position
    if (posA === posB) {
      // 历史数据 position 相同：交换无法产生变化，提示并跳过
      addToast({ type: 'warning', title: '无法调整顺序', content: '两个频道排序值相同，请先在管理后台修正', duration: 4000 })
      return
    }
    try {
      // store.updateChannel 内部 PATCH 后各自 fetchChannels：两次交换共两次刷新，最终态一致
      await useChannelStore.getState().updateChannel(a.id, { position: posB })
      await useChannelStore.getState().updateChannel(b.id, { position: posA })
    } catch (err: any) {
      addToast({ type: 'error', title: '调整顺序失败', content: err?.message || '请稍后重试', duration: 4000 })
    }
  }

  const webVoiceEnabled = serverInfo?.webVoiceEnabled !== false

  // 成员可见性（DES-2026-0726-02 第九·五章）：未加入语音频道也能看到各频道内成员及状态。
  // 对全部语音频道周期拉取 participants（UI 本已支持渲染，这里补数据）。窗口隐藏时暂停以省资源。
  useEffect(() => {
    if (!webVoiceEnabled || voiceChannels.length === 0) return
    const fetchAll = () => {
      if (document.hidden) return
      voiceChannels.forEach((c) => { fetchParticipants(c.id).catch(() => {}) })
    }
    fetchAll()
    const interval = setInterval(fetchAll, 12000)
    const onVis = () => { if (!document.hidden) fetchAll() }
    document.addEventListener('visibilitychange', onVis)
    return () => { clearInterval(interval); document.removeEventListener('visibilitychange', onVis) }
    // voiceChannels 引用随 store 更新，重挂载时重建轮询
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webVoiceEnabled, voiceChannels.length])

  // 1.9.5（用户反馈）：语音频道设计为「双击进入」，单击只选中频道（展开成员、切到语音区）不 join。
  // 文字/功能频道维持单击切换。
  const handleSelect = async (channelId: string) => {
    const channel = channels.find((c: Channel) => c.id === channelId)
    if (!channel) return
    setActiveChannel(channelId)
    setActiveArea('voice')
  }

  // 双击语音频道才真正加入（保留原有 webVoiceEnabled 锁定提示 + 加入失败分类 toast）。
  const handleJoinVoice = async (channelId: string) => {
    const channel = channels.find((c: Channel) => c.id === channelId)
    if (!channel || channel.type !== 'voice') return
    setActiveChannel(channelId)
    setActiveArea('voice')
    if (!webVoiceEnabled) {
      // A3/N29：消灭静默死点——锁定频道点击给出 warning toast（同横幅文案）+ 横幅高亮强调
      addToast({ type: 'warning', title: '语音频道不可用', content: WEB_VOICE_LOCKED_TEXT, duration: 5000 })
      window.dispatchEvent(new CustomEvent(VOICE_BANNER_HIGHLIGHT_EVENT))
      return
    }
    if (!isInVoiceRoom || voiceChannelId !== channelId) {
      try {
        await joinVoice(channelId)
      } catch (err: any) {
        // A4/N28：兜底 toast 保留，但优先展示 store 里的分类原因（kind → 可操作文案）
        const joinErr = useVoiceStore.getState().joinError
        addToast({
          type: 'error',
          title: '加入语音频道失败',
          content: joinErr ? joinErrorText(joinErr) : (err?.message || '请稍后重试'),
          duration: joinErr?.kind === 'media_timeout' ? 8000 : 4000,
        })
      }
    }
  }

  const getVoiceParticipantCount = (id: string) => {
    return participants[id]?.length || 0
  }

  // 功能模块点击：切换到功能区 + 设置 featurePanelTab
  const handleFeatureSelect = (tabId: string) => {
    setFeaturePanelTab(tabId)
    setActiveArea('feature')
  }

  // T4/S-1：静音/取消静音（乐观更新在 store 内完成，失败回滚并提示）
  const handleSetMute = async (channel: Channel, muted: boolean, durationMinutes?: number) => {
    try {
      await useMuteStore.getState().setChannelMute(channel.id, muted, durationMinutes)
      addToast({
        type: 'success',
        title: muted ? '已静音频道' : '已取消静音',
        content: muted ? `「${channel.name}」的新消息不再弹通知、不计入徽标${durationMinutes ? `（${Math.round(durationMinutes / 60) >= 1 ? `${Math.round(durationMinutes / 60)} 小时` : `${durationMinutes} 分钟`}后自动恢复）` : ''}` : `「${channel.name}」已恢复通知`,
        duration: 3000,
      })
    } catch (err: any) {
      addToast({ type: 'error', title: '静音设置失败', content: err?.message || '请稍后重试', duration: 4000 })
    }
  }

  // T4/S-1：频道右键菜单（对齐 Discord 档位：1 小时 / 24 小时 / 永久，静音后可取消）
  // A1-S3 追加「整理」段：移动到分组（仅文字频道）+ 上移/下移（N21，与同类型相邻频道交换 position）
  const buildChannelMenuItems = (channel: Channel): UiContextMenuItem[] => {
    const muted = isChannelMuted(muteMap, channel.id)
    const items: UiContextMenuItem[] = muted
      ? [
          { key: 'unmute', label: '取消静音', icon: <Bell size={13} />, onSelect: () => { handleSetMute(channel, false) } },
        ]
      : [
          { key: 'label', type: 'label', label: '静音频道' },
          { key: 'mute-1h', label: '静音 1 小时', icon: <Clock size={13} />, onSelect: () => { handleSetMute(channel, true, 60) } },
          { key: 'mute-24h', label: '静音 24 小时', icon: <Clock size={13} />, onSelect: () => { handleSetMute(channel, true, 60 * 24) } },
          { key: 'mute-forever', label: '永久静音', icon: <BellOff size={13} />, onSelect: () => { handleSetMute(channel, true) } },
        ]

    // 当前类型频道的展示排序序列（跨分组；上移/下移即在该序列内与相邻项交换 position）
    const seq = sortChannelsForDisplay(channel.type === 'voice' ? voiceChannels : textChannels)
    const idx = seq.findIndex((c) => c.id === channel.id)
    items.push({ key: 'organize-label', type: 'label', label: '整理' })
    if (channel.type === 'text') {
      items.push({ key: 'move-group', label: '移动到分组…', icon: <FolderInput size={13} />, onSelect: () => { setGroupDialogChannel(channel) } })
    }
    items.push(
      { key: 'move-up', label: '上移', icon: <ArrowUp size={13} />, disabled: idx <= 0, onSelect: () => { handleMoveChannel(channel, seq[idx - 1]) } },
      { key: 'move-down', label: '下移', icon: <ArrowDown size={13} />, disabled: idx < 0 || idx >= seq.length - 1, onSelect: () => { handleMoveChannel(channel, seq[idx + 1]) } },
    )
    return items
  }

  // A1-S3：单个文字频道条目（直属列表与分组段共用）
  const renderTextChannelItem = (c: Channel) => {
    const isActive = activeChannelId === c.id
    const unreadInfo = unreadMap[c.id]
    return (
      <UiContextMenu key={c.id} items={buildChannelMenuItems(c)}>
        <ChannelItem
          channel={c}
          isActive={isActive}
          onClick={() => handleSelect(c.id)}
          unread={isActive ? 0 : (unreadInfo?.unread || 0)}
          mentions={isActive ? 0 : (unreadInfo?.mentions || 0)}
          muted={isChannelMuted(muteMap, c.id)}
        />
      </UiContextMenu>
    )
  }

  // 虚拟网络频道栏状态徽标（DES-2026-0731-03 §3.7）：
  // 已连接显示绿点+在线节点数；未连接保持安静不显示。仅 Electron（electronAPI 存在时）轮询。
  const [vnStatus, setVnStatus] = useState<{ connected: boolean; peerCount: number | null }>({ connected: false, peerCount: null })
  useEffect(() => {
    if (typeof window === 'undefined' || !window.electronAPI?.getEasyTierStatus) return
    const poll = async () => {
      if (document.hidden) return
      try {
        const s = await window.electronAPI.getEasyTierStatus()
        setVnStatus({ connected: !!s?.running, peerCount: s?.link?.peerCount ?? null })
      } catch {
        setVnStatus({ connected: false, peerCount: null })
      }
    }
    poll()
    const interval = setInterval(poll, 5000)
    const onVis = () => { if (!document.hidden) poll() }
    document.addEventListener('visibilitychange', onVis)
    return () => { clearInterval(interval); document.removeEventListener('visibilitychange', onVis) }
  }, [])

  // 注意：不渲染外层 .left-sidebar，由 MainLayout 提供。
  // 结构：bot-status-bar (固定顶部，对齐 web 端) + sidebar-scroll (可滚动内容)
  return (
    <>
      {activeArea === 'voice' && (serverInfo as any)?.botsModuleEnabled !== false && (
        <div
          className="bot-status-bar"
          onClick={() => { setActiveArea('voice'); setActiveChannel('bots') }}
          role="button"
          tabIndex={0}
          aria-label="音乐机器人"
        >
          <Music size={14} />
          <span style={{ flex: 1 }}>
            {botPlaying && !botPaused && currentTrack ? `▶ ${currentTrack.title}` : currentTrack ? `⏸ ${currentTrack.title}` : '⏸ 未在播放'}
          </span>
          <ChevronDown size={14} />
        </div>
      )}
      <div className="sidebar-scroll">
        {activeArea === 'voice' ? (
          <>
            {/* 文字频道 */}
            <div className="channel-section-title">
              <span>文字频道</span>
              <Plus size={14} style={{ cursor: 'pointer' }} onClick={() => openCreateChannel?.('text')} />
            </div>
            {/* A1-S3：未分组频道保持直属列表（排在最前），其后按分组名渲染可折叠分组段 */}
            {textGrouping.ungrouped.map(renderTextChannelItem)}
            {textGrouping.groups.map((g) => {
              const isCollapsed = !!collapsedGroups[g.name]
              // 折叠时任一子频道有未读 → 分组头汇总徽标（mention 数字优先，复用 unread-badge/unread-dot 样式）
              let sumUnread = 0
              let sumMentions = 0
              if (isCollapsed) {
                for (const c of g.items) {
                  if (activeChannelId === c.id) continue
                  const u = unreadMap[c.id]
                  sumUnread += u?.unread || 0
                  sumMentions += u?.mentions || 0
                }
              }
              return (
                <div key={`group-${g.name}`} className="channel-group">
                  <div
                    className="channel-group-header"
                    role="button"
                    tabIndex={0}
                    aria-expanded={!isCollapsed}
                    aria-label={`分组 ${g.name}`}
                    onClick={() => handleToggleGroup(g.name)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') handleToggleGroup(g.name) }}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 4, padding: '5px 8px',
                      fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)',
                      cursor: 'pointer', userSelect: 'none',
                    }}
                  >
                    {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                    <span>{g.name}</span>
                    <span style={{ opacity: 0.7, fontWeight: 400 }} className="channel-group-count">({g.items.length})</span>
                    {isCollapsed && sumMentions > 0 && (
                      <span className="unread-badge" aria-label={`${sumMentions} 条提及`} style={{ marginLeft: 'auto' }}>
                        {sumMentions > 99 ? '99+' : sumMentions}
                      </span>
                    )}
                    {isCollapsed && sumMentions <= 0 && sumUnread > 0 && (
                      <span className="unread-dot" aria-label={`${sumUnread} 条未读`} style={{ marginLeft: 'auto' }} />
                    )}
                  </div>
                  {!isCollapsed && g.items.map(renderTextChannelItem)}
                </div>
              )
            })}

            {/* 语音频道 */}
            <div className="channel-section-title">
              <span>语音频道</span>
              <Plus size={14} style={{ cursor: 'pointer' }} onClick={() => openCreateChannel?.('voice')} />
            </div>
            {sortedVoiceChannels.map((c: Channel) => {
              const isConnectingThis = voiceStatus === 'connecting' && voiceChannelId === c.id
              const isConnectedThis = voiceChannelId === c.id && isInVoiceRoom
              const channelParticipants = participants[c.id] || []
              return (
                <div key={c.id}>
                  {/* A1-S3/N21：语音频道同样提供右键整理菜单（上移/下移；无移动到分组） */}
                  <UiContextMenu items={buildChannelMenuItems(c)}>
                    <ChannelItem
                      channel={c}
                      isActive={activeChannelId === c.id}
                      onClick={() => handleSelect(c.id)}
                      onDoubleClick={() => handleJoinVoice(c.id)}
                      participantCount={getVoiceParticipantCount(c.id)}
                      connecting={isConnectingThis}
                      disabled={!webVoiceEnabled}
                      connected={isConnectedThis}
                    />
                  </UiContextMenu>
                  {/* 展开的参与者列表（对齐 web/voice 的 voice-participants） */}
                  {channelParticipants.length > 0 && (
                    <VoiceParticipantsList
                      participants={channelParticipants}
                      currentUserId={user?.id}
                      muted={muted}
                      speakerMuted={speakerMuted}
                    />
                  )}
                </div>
              )
            })}
          </>
        ) : (
          <>
            {/* 功能模块（对齐 web/voice 的 feature-item） */}
            <div className="channel-section-title">
              <span>功能模块</span>
            </div>
            {enabledFeatureModules.map((f) => (
              <div
                key={f.id}
                className={`feature-item ${featurePanelTab === f.id ? 'active' : ''}`}
                onClick={() => handleFeatureSelect(f.id)}
                role="button"
                tabIndex={0}
                aria-label={f.label}
              >
                {f.icon} {f.label}
                {/* 虚拟网络状态徽标：已连接显示绿点+在线节点数（DES §3.7） */}
                {f.id === 'virtualnet' && vnStatus.connected && (
                  <span style={{
                    marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 4,
                    fontSize: 11, color: 'var(--accent)',
                  }}>
                    <span className="vc-dot good" />
                    {vnStatus.peerCount != null ? vnStatus.peerCount : ''}
                  </span>
                )}
              </div>
            ))}
          </>
        )}
      </div>
      {/* N20 修复：创建频道弹窗消费 uiStore.createChannelOpen/createChannelType（此前无组件消费，+ 按钮失效） */}
      <CreateChannelModal />
      {/* A1-S3：移动到分组弹窗（右键菜单唤起） */}
      <ChannelGroupDialog channel={groupDialogChannel} onClose={() => setGroupDialogChannel(null)} />
    </>
  )
}
