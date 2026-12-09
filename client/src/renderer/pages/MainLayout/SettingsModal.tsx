import { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import { X, User, Mic, Radio, Keyboard, Bell, Palette, Info, Upload, Server, Settings, ChevronDown, Trash2, Music2, MonitorSmartphone, ToggleRight } from 'lucide-react'
import { useAuthStore } from '@stores/auth/authStore'
import { useUIStore } from '@stores/ui/uiStore'
import { useServerStore } from '@stores/server/serverStore'
import { useVoiceStore } from '@stores/voice/voiceStore'
import { useVoiceTransportStore } from '@stores/voice/transportStore'
import { transportStateLabel } from '@lib/voiceTransport'
import type { UserSound, UserSoundSettings } from '@shared/types'
import { getSounds, uploadSound, deleteSound, getSoundSettings, updateSoundSettings, downloadBlob, favoriteSound, unfavoriteSound, listAuthSessions, revokeAuthSession, type AuthSessionItem } from '@shared/api-core'
import { useChannelStore } from '@stores/channel/channelStore'
import { desensitizeIp } from '@lib/ipMask'
import { getApiBase } from '@shared/api-core'
import { APP_ICON_LARGE_URL } from '@lib/appIcon'
// 2.2.0 删旧线：@lib/diagnosticsReport 的原生音频旧线格式化（formatNativeAudioFailureReport/
// nativeAudioFailureDetailLines）已随 audio-processor 下线；EasyTier 侧仍由 VirtualNetPanel 使用。
import { loadNotifySettings, saveNotifySettings, type NotifyPreference } from '@lib/notificationPolicy'
// U7 外观设置（缩放/聊天字号/消息密度）：持久化与应用逻辑在 lib，组件只做 UI 绑定
import {
  loadAppearanceSettings, saveAppearanceSettings, applyAppearanceSettings,
  ZOOM_LEVELS, CHAT_FONT_SIZES, MESSAGE_DENSITIES,
  type AppearanceSettings, type ZoomLevel, type ChatFontSize, type MessageDensity,
} from '@lib/appearanceSettings'
// U11 PTT 键位：录制归一化/冲突检测纯逻辑（可单测）
import { normalizeHotkey, formatHotkey, findReservedConflict } from '@lib/pttHotkey'
// C 档音质档选项
import { GLOBAL_AUDIO_QUALITY_OPTIONS, type GlobalAudioQuality } from '@lib/voiceQuality'
// DES-20261007-01 事件提示音（客户端内置音效）：开关/音量持久化在 lib（rrt.eventSounds.*），组件只做 UI 绑定
import {
  EVENT_SOUND_LABELS, isEventSoundEnabled, setEventSoundEnabled,
  getEventSoundVolume, setEventSoundVolume, previewEventSound,
  type EventSoundKey,
} from '@lib/eventSounds'
import {
  UiDialogRoot, UiDialogContent, UiDialogTitle, UiDialogClose, UiDialog,
  UiSwitch, UiSelect, UiSlider, UiScrollArea, UiCollapsible,
} from '@components/ui'
import VoiceDiagnoseDialog from '@components/VoiceDiagnoseDialog'
import { FEATURE_MODULES } from '@pages/MainLayout/Sidebar/Sidebar'
import { LOCKED_MODULES, FEATURE_DEFAULTS } from '@lib/featureModules'

type TabValue = 'profile' | 'voice-device' | 'voice-settings' | 'voice-sfx' | 'shortcuts' | 'notify' | 'ui' | 'features' | 'server' | 'system' | 'about'

interface SettingsGroup {
  key: string
  label: string
  items: { value: TabValue; label: string; icon: React.ReactNode }[]
}

// serverstate 进度状态机 → 友好文案（U12：裸错误码不应直接上屏）
const SERVER_STATE_LABELS: Record<string, string> = {
  UNINITIALIZED: '未初始化',
  INITIALIZED: '已就绪',
  CLIENT_ACCESS_READY: '已就绪（客户端接入开放）',
  WEB_VOICE_READY: '已就绪（Web 语音开放）',
  WEB_VOICE_LOCKED: '已就绪（Web 语音锁定）',
}

// DES-20261202-01 §二：功能管理 tab 展示清单——序=侧栏 FEATURE_MODULES 序，
// 标签/图标取自侧栏单点维护；desc 为设置页专属说明（锁定/默认值语义来自 lib）。
const FEATURE_SETTINGS = FEATURE_MODULES.map((f) => ({
  ...f,
  desc:
    f.id === 'cloudfs' ? '基础功能（常开）'
    : FEATURE_DEFAULTS[f.id] === false ? '默认关闭，按需开启'
    : '默认开启，可关闭',
}))

const groups: SettingsGroup[] = [
  {
    key: 'account',
    label: '账号',
    items: [
      { value: 'profile', label: '个人资料', icon: <User size={14} /> },
      { value: 'ui', label: '界面外观', icon: <Palette size={14} /> },
    ],
  },
  {
    key: 'voice',
    label: '语音',
    items: [
      { value: 'voice-device', label: '语音设备', icon: <Mic size={14} /> },
      { value: 'voice-settings', label: '语音设置', icon: <Radio size={14} /> },
      { value: 'voice-sfx', label: '语音提示音', icon: <Music2 size={14} /> },
    ],
  },
  {
    key: 'hotkey-notify',
    label: '快捷与通知',
    items: [
      { value: 'shortcuts', label: '快捷键', icon: <Keyboard size={14} /> },
      { value: 'notify', label: '通知', icon: <Bell size={14} /> },
    ],
  },
  {
    key: 'system',
    label: '系统',
    items: [
      { value: 'features', label: '功能管理', icon: <ToggleRight size={14} /> },
      { value: 'system', label: '系统设置', icon: <Settings size={14} /> },
      { value: 'server', label: '服务器状态', icon: <Server size={14} /> },
    ],
  },
  {
    key: 'about',
    label: '关于',
    items: [
      { value: 'about', label: '关于 RidgeRiceTalk', icon: <Info size={14} /> },
    ],
  },
]

const tabTitles: Record<TabValue, string> = {
  profile: '个人资料',
  'voice-device': '语音设备',
  'voice-settings': '语音设置',
  'voice-sfx': '语音提示音',
  shortcuts: '快捷键',
  notify: '通知',
  ui: '界面外观',
  features: '功能管理',
  server: '服务器状态',
  system: '系统设置',
  about: '关于 RidgeRiceTalk',
}

// S-2 多设备标识：会话最近活跃的相对时间展示（仅在设置弹窗内使用）
function formatSessionActiveTime(iso: string): string {
  if (!iso) return ''
  const t = new Date(iso).getTime()
  if (!Number.isFinite(t)) return ''
  const diff = Date.now() - t
  if (diff < 0) return '刚刚活跃'
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚活跃'
  if (min < 60) return `${min} 分钟前活跃`
  const hour = Math.floor(min / 60)
  if (hour < 24) return `${hour} 小时前活跃`
  const day = Math.floor(hour / 24)
  if (day < 30) return `${day} 天前活跃`
  return `活跃于 ${new Date(t).toLocaleDateString()}`
}

export default function SettingsModal() {
  const { settingsOpen, closeSettings, settingsTab, setSettingsTab } = useUIStore()
  // DES-20261202-01 §二：功能管理 tab 数据源（null=未初始化按默认值展示，
  // toggle 失败如锁定模块/存储禁用 → toast 提示）。
  const featureModuleState = useUIStore((s) => s.featureModules)
  const toggleFeatureModule = useUIStore((s) => s.toggleFeatureModule)
  const { user, updateProfile, updateAvatar, logout, updateTheme, theme } = useAuthStore()
  const { info: serverInfo } = useServerStore()
  const {
    aec, agc, autoGain, vadSensitivity, inputMode,
    inputDeviceId, outputDeviceId, spkVolume,
    musicVolume, ttsVolume, ssVolume, setMusicVolume, setTtsVolume, setScreenshareVolume,
    nativeVideoV2, setNativeVideoV2,
    setAec, setAgc, setAutoGain, setVadSensitivity, setInputMode,
    setInputDevice, setOutputDevice, setSpkVolume,
    sfxVolume, sfxMuted, setSfxVolume, toggleSfxMute,
    voiceConnectionMode, setVoiceConnectionMode,
    audioQuality, setAudioQuality,
    pttHotkey, setPttHotkey,
  } = useVoiceStore()
  // §4.2.1 UDP 通道状态行（m02243）
  const voiceTransportState = useVoiceTransportStore((s) => s.state)
  const voiceTransportLastIce = useVoiceTransportStore((s) => s.lastIce)
  const voiceTransportLastProbe = useVoiceTransportStore((s) => s.lastProbe)
  const voiceTransportDetail = useMemo(() => {
    const parts: string[] = []
    if (voiceTransportLastIce) {
      const t = new Date(voiceTransportLastIce.at)
      const hh = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
      parts.push(`会话 ICE：${voiceTransportLastIce.protocol.toUpperCase()}（${hh}）`)
    }
    if (voiceTransportLastProbe) {
      const t = new Date(voiceTransportLastProbe.at)
      const hh = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
      parts.push(`探针：${voiceTransportLastProbe.detail}（${hh}）`)
    }
    if (parts.length === 0) parts.push('暂无探测数据；加入语音频道后自动检测。')
    return parts.join(' · ')
  }, [voiceTransportLastIce, voiceTransportLastProbe])
  // A4/N28：语音连接诊断弹窗（「语音 → 高级」入口，与 VoiceRoom 失败面板共用组件）
  const [voiceDiagnoseOpen, setVoiceDiagnoseOpen] = useState(false)
  const [tab, setTab] = useState<TabValue>(settingsTab as TabValue)
  const [nickname, setNickname] = useState('')
  const [status, setStatus] = useState('')
  const [email, setEmail] = useState('')
  const [avatarPreview, setAvatarPreview] = useState('')
  const [modalTheme, setModalTheme] = useState<'dark' | 'light'>(theme)
  // T4/N6：全局通知偏好（localStorage rrt_settings_notify，变更即广播给 App 的通知判定）
  const [notifyMode, setNotifyMode] = useState<NotifyPreference>('all')
  const fileInputRef = useRef<HTMLInputElement>(null)
  const wasOpenRef = useRef(false)
  const [autoStart, setAutoStart] = useState(false)
  const [minimizeToTray, setMinimizeToTray] = useState(true)
  const [exitConfirm, setExitConfirm] = useState(false)
  const [inputDevices, setInputDevices] = useState<MediaDeviceInfo[]>([])
  const [outputDevices, setOutputDevices] = useState<MediaDeviceInfo[]>([])
  const [appVersion, setAppVersion] = useState('')
  // NJ-15：About 页运行时信息（Electron/Chromium/Node），与「服务器状态」页差异化
  const [runtimeInfo, setRuntimeInfo] = useState<{ electron: string; chrome: string; node: string; platform: string } | null>(null)
  // task-134：诊断可观测性（EasyTier 组件缺失自查 + 诊断包导出）。
  // 2.2.0 删旧线：原生音频旧线诊断（nativeDiag 拉取/复制）已随 audio-processor 移除。
  const [diagBusy, setDiagBusy] = useState(false)
  const [diagError, setDiagError] = useState<string | null>(null)

  // 出入频道音效（服务端权威：音效库 + 个人入/出场绑定，跨设备可用）
  const { addToast } = useUIStore()
  const sfxToast = (title: string, type: 'info' | 'success' | 'error' = 'info') =>
    addToast({ type, title, duration: 3000 } as any)
  const [sfxList, setSfxList] = useState<UserSound[]>([])
  const [sfxSettings, setSfxSettings] = useState<UserSoundSettings | null>(null)
  const [sfxUploading, setSfxUploading] = useState(false)
  const [sfxPreviewingId, setSfxPreviewingId] = useState<string | null>(null)
  const [sfxSubTab, setSfxSubTab] = useState<'settings' | 'library'>('settings')
  const [sfxLibFilter, setSfxLibFilter] = useState<'all' | 'fav' | 'mine' | 'shared'>('all')
  const sfxFileInputRef = useRef<HTMLInputElement>(null)
  const sfxPreviewRef = useRef<HTMLAudioElement | null>(null)

  // About 页：从主进程读应用版本号（DES §8 检查清单第 7 项）
  useEffect(() => {
    window.electronAPI?.getAppVersion?.()
      .then(v => setAppVersion(v || ''))
      .catch(() => setAppVersion(''))
    // NJ-15：Electron/Chromium 运行时版本（旧 preload 无此通道时保持 null，页面回退「-」）
    window.electronAPI?.getAppRuntimeInfo?.()
      .then(info => setRuntimeInfo(info))
      .catch(() => setRuntimeInfo(null))
  }, [])
  const [micTesting, setMicTesting] = useState(false)
  const [micLevel, setMicLevel] = useState(0)
  const micTestAudioRef = useRef<HTMLAudioElement>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const micStreamRef = useRef<MediaStream | null>(null)
  const rafRef = useRef<number | null>(null)

  /** task-134：导出脱敏诊断包。失败必须把原因显示出来（四规则①：不能吞异常返回空包）。 */
  const handleExportDiagnostics = useCallback(async () => {
    setDiagBusy(true)
    setDiagError(null)
    try {
      const api = window.electronAPI
      if (!api?.exportDiagnosticsBundle) {
        setDiagError('当前运行环境不支持导出诊断包（preload 未提供该通道）')
        return
      }
      const res = await api.exportDiagnosticsBundle()
      if (!res?.ok) {
        if (res?.canceled) return
        setDiagError(res?.error || '导出失败（主进程未返回原因）')
        return
      }
      addToast({ type: 'success', title: '诊断包已导出', content: res.file || '', duration: 5000 } as any)
    } catch (e) {
      setDiagError(e instanceof Error ? e.message : String(e))
    } finally {
      setDiagBusy(false)
    }
  }, [addToast])

  useEffect(() => {
    if (!settingsOpen) { wasOpenRef.current = false; return }
    if (wasOpenRef.current) return
    wasOpenRef.current = true
    if (user) {
      setNickname(user.displayName || user.username || '')
      setStatus(user.customStatus || '')
      setEmail(user.email || '')
      setAvatarPreview(user.avatarUrl || '')
      setModalTheme(theme)
    }
  }, [settingsOpen, user, theme])

  useEffect(() => {
    setTab(settingsTab as TabValue)
  }, [settingsTab])

  useEffect(() => {
    return () => {
      if (avatarPreview && avatarPreview.startsWith('blob:')) {
        URL.revokeObjectURL(avatarPreview)
      }
    }
  }, [avatarPreview])

  // ===== U7 界面外观（缩放 / 聊天字号 / 消息密度） =====
  // 持久化与应用统一走 @lib/appearanceSettings（rrt_settings_appearance）；
  // 主题沿用 authStore.updateTheme 既有机制，不并入此键。
  const [appearance, setAppearance] = useState<AppearanceSettings>(() => loadAppearanceSettings())
  const updateAppearance = useCallback((patch: Partial<AppearanceSettings>) => {
    const next = saveAppearanceSettings(patch)
    applyAppearanceSettings(next)
    setAppearance(next)
  }, [])
  const resetAppearance = useCallback(() => {
    const next = saveAppearanceSettings({ zoom: 1, chatFontSize: 14, density: 'comfortable' })
    applyAppearanceSettings(next)
    setAppearance(next)
  }, [])

  // ===== U11 PTT（按键说话）键位录制 =====
  // 录制态：window 捕获下一个组合键（纯修饰键不结算，Esc 取消）。
  // 录制期间向主进程下发 null 暂停 before-input-event 拦截（否则旧键位会被主进程
  // 先 preventDefault，渲染层收不到该按键），结束后无论成败都恢复当前键位。
  const [pttRecording, setPttRecording] = useState(false)
  const [pttConflict, setPttConflict] = useState<string | null>(null)

  const startPttRecording = () => {
    setPttConflict(null)
    setPttRecording(true)
    try { window.electronAPI?.setPttHotkey?.(null) } catch {}
  }

  const cancelPttRecording = useCallback(() => {
    setPttRecording(false)
    // 恢复主进程拦截（无论此前录到什么）
    try { window.electronAPI?.setPttHotkey?.(useVoiceStore.getState().pttHotkey || null) } catch {}
  }, [])

  useEffect(() => {
    if (!pttRecording) return
    const onKeyDown = (e: KeyboardEvent) => {
      // Esc 取消（允许裸 Esc，不作为 PTT 键位候选）
      if (e.code === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault()
        e.stopPropagation()
        cancelPttRecording()
        return
      }
      const hotkey = normalizeHotkey(e)
      if (!hotkey) return // 纯修饰键：等待主键
      e.preventDefault()
      e.stopPropagation()
      const conflict = findReservedConflict(hotkey)
      if (conflict) {
        setPttConflict(`与全局快捷键「${conflict.label}」冲突，请换一个组合`)
        return // 保持录制态，允许继续按键
      }
      setPttHotkey(hotkey)
      setPttRecording(false)
    }
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true } as any)
  }, [pttRecording, cancelPttRecording, setPttHotkey])

  // ===== 系统 Tab =====
  const persistSystemSettings = (next: { minimizeToTray?: boolean; exitConfirm?: boolean }) => {
    try {
      const saved = JSON.parse(localStorage.getItem('rrt_settings_system') || '{}')
      localStorage.setItem('rrt_settings_system', JSON.stringify({ ...saved, ...next }))
    } catch {}
  }
  const handleAutoStartChange = async (checked: boolean) => {
    setAutoStart(checked)
    try { await window.electronAPI?.setLoginItem?.(checked) } catch {}
  }
  const handleMinimizeToTrayChange = (checked: boolean) => {
    setMinimizeToTray(checked)
    persistSystemSettings({ minimizeToTray: checked })
  }
  const handleExitConfirmChange = (checked: boolean) => {
    setExitConfirm(checked)
    persistSystemSettings({ exitConfirm: checked })
  }

  // ===== 登录设备（S-2 多设备标识）：会话列表 + 下线其他设备 =====
  const [authSessions, setAuthSessions] = useState<AuthSessionItem[]>([])
  const [sessionsLoaded, setSessionsLoaded] = useState(false)
  const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null)

  const refreshAuthSessions = () => {
    listAuthSessions()
      .then((res) => { setAuthSessions(res?.data?.sessions || []); setSessionsLoaded(true) })
      .catch(() => setSessionsLoaded(true))
  }

  useEffect(() => {
    if (!settingsOpen || tab !== 'profile') return
    refreshAuthSessions()
  }, [settingsOpen, tab])

  const handleRevokeSession = async (s: AuthSessionItem) => {
    setRevokingSessionId(s.id)
    try {
      await revokeAuthSession(s.id)
      setAuthSessions((prev) => prev.filter((x) => x.id !== s.id))
    } catch {
      // 失败（如会话已被服务端轮换/过期）时重拉列表对齐真实状态
      refreshAuthSessions()
    } finally {
      setRevokingSessionId(null)
    }
  }

  // 登录设备展示：按物理设备去重（同名+同类型+同 IP 只留最近一条），最多 3 台。
  // 根因：portable 迁移曾漏 device-id，旧包每次升级换新 id → 服务端视为新设备。
  const visibleSessions = useMemo(() => {
    const seen = new Set<string>()
    const deduped: AuthSessionItem[] = []
    for (const s of authSessions) {
      const key = s.deviceName ? `${s.deviceName}|${s.deviceType}|${s.ip}` : s.id
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(s)
    }
    const top = deduped.slice(0, 3)
    const current = deduped.find((s) => s.isCurrent)
    if (current && !top.includes(current)) top[top.length - 1] = current
    return top
  }, [authSessions])

  // ===== 语音提示音 Tab：出入频道音效 =====
  useEffect(() => {
    if (!settingsOpen || tab !== 'voice-sfx') return
    getSounds().then((res) => setSfxList(res?.data?.items || [])).catch(() => {})
    getSoundSettings().then((res) => { if (res?.data) setSfxSettings(res.data) }).catch(() => {})
  }, [settingsOpen, tab])

  useEffect(() => {
    if (!settingsOpen) { stopSfxPreview(); stopEventPreview() }
  }, [settingsOpen])

  function stopSfxPreview() {
    if (sfxPreviewRef.current) {
      sfxPreviewRef.current.pause()
      sfxPreviewRef.current = null
    }
    setSfxPreviewingId(null)
  }

  async function previewSfx(id: string) {
    if (sfxPreviewingId === id) { stopSfxPreview(); return }
    stopSfxPreview()
    setSfxPreviewingId(id)
    try {
      const blob = await downloadBlob(`/api/v1/sounds/${id}/file`)
      const url = URL.createObjectURL(blob)
      const audio = new Audio(url)
      audio.volume = Math.max(0, Math.min(1, sfxVolume / 100))
      audio.onended = () => { URL.revokeObjectURL(url); setSfxPreviewingId(null) }
      sfxPreviewRef.current = audio
      await audio.play()
    } catch {
      setSfxPreviewingId(null)
      sfxToast('试听失败', 'error')
    }
  }

  async function handleSfxUpload(file: File) {
    if (file.size > 512 * 1024) { sfxToast('文件过大（上限 512KB）', 'error'); return }
    setSfxUploading(true)
    try {
      const tooLong = await new Promise<boolean>((resolve) => {
        const url = URL.createObjectURL(file)
        const a = new Audio()
        a.preload = 'metadata'
        a.onloadedmetadata = () => { URL.revokeObjectURL(url); resolve((a.duration || 0) > 5.5) }
        a.onerror = () => { URL.revokeObjectURL(url); resolve(false) }
        a.src = url
      })
      if (tooLong) { sfxToast('音效过长（上限 5 秒）', 'error'); return }
      const res = await uploadSound(file)
      if (res?.data) {
        setSfxList((prev) => [res.data, ...prev])
        sfxToast('音效已上传', 'success')
      }
    } catch (e) {
      sfxToast((e as Error)?.message || '上传失败', 'error')
    } finally {
      setSfxUploading(false)
      if (sfxFileInputRef.current) sfxFileInputRef.current.value = ''
    }
  }

  async function handleSfxDelete(s: UserSound) {
    try {
      await deleteSound(s.id)
      setSfxList((prev) => prev.filter((x) => x.id !== s.id))
      setSfxSettings((prev) => prev ? {
        ...prev,
        joinSoundId: prev.joinSoundId === s.id ? null : prev.joinSoundId,
        leaveSoundId: prev.leaveSoundId === s.id ? null : prev.leaveSoundId,
      } : prev)
      sfxToast('已删除', 'success')
    } catch (e) {
      sfxToast((e as Error)?.message || '删除失败', 'error')
    }
  }

  function saveSfxSettings(patch: Partial<UserSoundSettings>) {
    setSfxSettings((prev) => (prev ? { ...prev, ...patch } : prev))
    updateSoundSettings(patch)
      .then((res) => { if (res?.data) setSfxSettings(res.data) })
      .catch(() => sfxToast('保存失败', 'error'))
  }

  async function toggleSfxFavorite(s: UserSound) {
    const next = !s.favorited
    setSfxList((prev) => prev.map((x) => (x.id === s.id ? { ...x, favorited: next } : x)))
    try {
      if (next) await favoriteSound(s.id)
      else await unfavoriteSound(s.id)
    } catch {
      setSfxList((prev) => prev.map((x) => (x.id === s.id ? { ...x, favorited: !next } : x)))
      sfxToast('操作失败', 'error')
    }
  }

  // 音效库分区（预设不进音效库）
  const sfxFav = sfxList.filter((s) => s.favorited)
  const sfxMine = sfxList.filter((s) => !s.isPreset && user && s.userId === user.id)
  const sfxShared = sfxList.filter((s) => !s.isPreset && (!user || s.userId !== user.id))
  const sfxPresets = sfxList.filter((s) => s.isPreset)

  // ===== DES-20261007-01 事件提示音（客户端内置音效）=====
  // 开关/音量真源在 @lib/eventSounds（localStorage rrt.eventSounds.*），本地 state 只驱动重渲染。
  // 试听走 previewEventSound（绕过开关，音量按归属档应用），与上方音效库 previewSfx（服务端 blob）互不干扰。
  const [eventSndEnabled, setEventSndEnabled] = useState<Record<EventSoundKey, boolean>>(() => {
    const m = {} as Record<EventSoundKey, boolean>
    for (const k of Object.keys(EVENT_SOUND_LABELS) as EventSoundKey[]) m[k] = isEventSoundEnabled(k)
    return m
  })
  // 两级音量：进场类（进/离语音频道）与事件类（他人进出场/提及/屏幕共享），0-100
  const [eventSndVolumes, setEventSndVolumes] = useState<{ join: number; event: number }>(() => ({
    join: getEventSoundVolume('join'),
    event: getEventSoundVolume('event'),
  }))
  const [eventPreviewing, setEventPreviewing] = useState<EventSoundKey | null>(null)
  const eventPreviewRef = useRef<HTMLAudioElement | null>(null)

  function stopEventPreview() {
    if (eventPreviewRef.current) {
      try {
        eventPreviewRef.current.pause()
        eventPreviewRef.current.currentTime = 0
      } catch { /* 元素未就绪时忽略 */ }
      eventPreviewRef.current = null
    }
    setEventPreviewing(null)
  }

  function previewEventSoundLocal(k: EventSoundKey) {
    // 复用现有试听模式：播放中再点同一事件 = 停止；切换事件 = 停旧播新
    if (eventPreviewing === k) { stopEventPreview(); return }
    stopEventPreview()
    const el = previewEventSound(k)
    if (!el) return
    eventPreviewRef.current = el
    setEventPreviewing(k)
    // 本地 wav 很短，ended 后自动复位播放态（与 SfxRow 的 ⏸/▶ 交互一致）
    el.addEventListener('ended', () => {
      if (eventPreviewRef.current === el) {
        eventPreviewRef.current = null
        setEventPreviewing(null)
      }
    }, { once: true })
  }

  // ===== 语音设备 Tab =====
  const stopMicTest = () => {
    if (rafRef.current) { cancelAnimationFrame(rafRef.current); rafRef.current = null }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop())
      micStreamRef.current = null
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {})
      audioCtxRef.current = null
    }
    analyserRef.current = null
    setMicTesting(false)
    setTimeout(() => setMicLevel(0), 200)
  }
  const handleMicTest = async () => {
    if (micTesting) { stopMicTest(); return }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: inputDeviceId ? { exact: inputDeviceId } : undefined,
          echoCancellation: aec !== false,
          noiseSuppression: agc !== false,
          autoGainControl: autoGain === true,
        },
      })
      micStreamRef.current = stream
      const ctx = new AudioContext()
      audioCtxRef.current = ctx
      const source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)
      analyserRef.current = analyser
      const data = new Uint8Array(analyser.frequencyBinCount)
      const updateLevel = () => {
        analyser.getByteFrequencyData(data)
        let sum = 0
        for (let i = 0; i < data.length; i++) sum += data[i]
        setMicLevel(Math.round((sum / data.length / 255) * 100))
        rafRef.current = requestAnimationFrame(updateLevel)
      }
      updateLevel()
      const recorder = new MediaRecorder(stream)
      const chunks: Blob[] = []
      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data) }
      recorder.onstop = () => {
        const blob = new Blob(chunks, { type: 'audio/webm' })
        const url = URL.createObjectURL(blob)
        if (micTestAudioRef.current) {
          micTestAudioRef.current.src = url
          micTestAudioRef.current.play().catch(() => {})
        }
        stopMicTest()
      }
      recorder.start()
      setMicTesting(true)
      setTimeout(() => { if (recorder.state !== 'inactive') recorder.stop() }, 5000)
    } catch (e) {
      console.warn('[mic-test] failed:', e)
      stopMicTest()
    }
  }

  useEffect(() => {
    if (!settingsOpen) return
    window.electronAPI?.getLoginItemSettings?.().then((s) => setAutoStart(!!s?.openAtLogin)).catch(() => {})
    try {
      const saved = JSON.parse(localStorage.getItem('rrt_settings_system') || '{}')
      if (typeof saved.minimizeToTray === 'boolean') setMinimizeToTray(saved.minimizeToTray)
      if (typeof saved.exitConfirm === 'boolean') setExitConfirm(saved.exitConfirm)
    } catch {}
    // T4/N6：读取通知偏好
    setNotifyMode(loadNotifySettings().notifyMode)
  }, [settingsOpen])

  useEffect(() => {
    if (!settingsOpen) return
    if (!navigator.mediaDevices?.enumerateDevices) return
    const refresh = async () => {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices()
        setInputDevices(devices.filter((d) => d.kind === 'audioinput'))
        setOutputDevices(devices.filter((d) => d.kind === 'audiooutput'))
      } catch {}
    }
    refresh()
    navigator.mediaDevices.addEventListener?.('devicechange', refresh)
    return () => navigator.mediaDevices.removeEventListener?.('devicechange', refresh)
  }, [settingsOpen])

  useEffect(() => {
    if (!settingsOpen) stopMicTest()
  }, [settingsOpen])

  useEffect(() => {
    return () => stopMicTest()
  }, [])

  const handleSaveProfile = async () => {
    try {
      await updateProfile({ displayName: nickname, customStatus: status, email })
    } catch {}
  }

  const handleThemeChange = (t: 'dark' | 'light') => {
    setModalTheme(t)
    updateTheme(t)
    document.documentElement.setAttribute('data-theme', t)
  }

  const handleTabChange = (v: string) => {
    const t = v as TabValue
    setTab(t)
    setSettingsTab(t)
  }

  const currentGroupLabel = groups.find((g) => g.items.some((it) => it.value === tab))?.label || ''

  // 单个音效行（预设/收藏/上传/共享通用）
  function SfxRow({ s }: { s: UserSound }) {
    const isJoin = sfxSettings?.joinSoundId === s.id
    const isLeave = sfxSettings?.leaveSoundId === s.id
    const own = user && s.userId === user.id
    return (
      <div className={`sfx-item ${isJoin ? 'bound-join' : ''} ${isLeave ? 'bound-leave' : ''}`}>
        <button type="button" className="sfx-play" onClick={() => previewSfx(s.id)} title={sfxPreviewingId === s.id ? '停止' : '试听'}>
          {sfxPreviewingId === s.id ? '⏸' : '▶'}
        </button>
        <div className="sfx-meta">
          <div className="sfx-name">
            {s.title}
            {s.isPreset && <span className="sfx-tag preset">预设</span>}
            {isJoin && <span className="sfx-tag bound-j">入场</span>}
            {isLeave && <span className="sfx-tag bound-l">出场</span>}
          </div>
          <div className="sfx-sub">
            <span>{s.duration}s</span>
            <span>·</span>
            <span>{s.isPreset ? '软件自带' : (own ? '我上传的' : `来自 ${s.uploaderName || '成员'}`)}</span>
          </div>
        </div>
        <div className="sfx-actions">
          {!s.isPreset && (
            <button type="button" className={`sfx-fav ${s.favorited ? 'faved' : ''}`} onClick={() => toggleSfxFavorite(s)} title={s.favorited ? '取消收藏' : '收藏'}>
              {s.favorited ? '★' : '☆'}
            </button>
          )}
          <button type="button" className={`track-btn sfx-setbtn ${isJoin ? 'active-set' : ''}`} onClick={() => saveSfxSettings({ joinSoundId: isJoin ? '' : s.id })}>{isJoin ? '✓入场' : '设入场'}</button>
          <button type="button" className={`track-btn sfx-setbtn ${isLeave ? 'active-set' : ''}`} onClick={() => saveSfxSettings({ leaveSoundId: isLeave ? '' : s.id })}>{isLeave ? '✓出场' : '设出场'}</button>
          {own && (
            <button type="button" className="track-btn sfx-setbtn" style={{ color: 'var(--error)' }} onClick={() => handleSfxDelete(s)} title="删除"><Trash2 size={12} /></button>
          )}
        </div>
      </div>
    )
  }

  return (
    <UiDialogRoot open={settingsOpen} onOpenChange={(o) => { if (!o) closeSettings() }}>
      <UiDialogContent className="ui-dialog settings-dialog" aria-describedby={undefined}>
        <UiDialogTitle asChild><h1 className="sr-only">设置</h1></UiDialogTitle>
        <div className="settings-modal-layout">
          {/* 左侧导航 */}
          <aside className="settings-nav" role="tablist" aria-orientation="vertical" aria-label="设置分类">
            {groups.map((g) => (
              <UiCollapsible
                key={g.key}
                open={true}
                trigger={(
                  <button type="button" className="ui-collapsible-trigger">
                    {g.label}
                    <ChevronDown size={14} />
                  </button>
                )}
              >
                <div className="settings-nav-group">
                  {g.items.map((it) => (
                    <button
                      key={it.value}
                      type="button"
                      role="tab"
                      aria-selected={tab === it.value}
                      className={`settings-nav-item ${tab === it.value ? 'active' : ''}`}
                      onClick={() => handleTabChange(it.value)}
                    >
                      {it.icon}
                      <span>{it.label}</span>
                    </button>
                  ))}
                </div>
              </UiCollapsible>
            ))}
          </aside>

          {/* 右侧内容 */}
          <div className="settings-body">
            <div className="settings-header">
              <div>
                <div className="settings-header-breadcrumb">{currentGroupLabel}</div>
                <h2 className="settings-header-title">{tabTitles[tab]}</h2>
              </div>
              <UiDialogClose asChild>
                <button type="button" className="icon-btn" aria-label="关闭设置"><X size={18} /></button>
              </UiDialogClose>
            </div>
            <UiScrollArea className="settings-scroll">
              <div className="settings-content">
                {tab === 'profile' && (
                  <>
                    <div className="setting-row" style={{ justifyContent: 'center' }}>
                      <div onClick={() => fileInputRef.current?.click()} style={{ position: 'relative', width: 80, height: 80, borderRadius: '50%', background: avatarPreview ? `url(${avatarPreview}) center/cover no-repeat` : 'var(--bg-tertiary)', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', border: '2px dashed var(--border)', overflow: 'hidden' }}>
                        <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: 2, borderRadius: '50%' }}>
                          <Upload size={20} color="#fff" />
                          <span style={{ fontSize: 11, color: '#fff' }}>{avatarPreview ? '更换头像' : '点击上传'}</span>
                        </div>
                        <input ref={fileInputRef} type="file" accept="image/jpeg,image/png,image/gif,image/webp" style={{ display: 'none' }} onChange={async (e) => { const file = e.target.files?.[0]; if (!file) return; try { await updateAvatar(file); if (avatarPreview && avatarPreview.startsWith('blob:')) { URL.revokeObjectURL(avatarPreview) } setAvatarPreview(URL.createObjectURL(file)); } catch {} }} />
                      </div>
                    </div>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>昵称</label>
                      <input className="auth-input" placeholder="我的游戏昵称" value={nickname} onChange={(e) => setNickname(e.target.value)} style={{ width: '100%' }} aria-label="昵称" />
                    </div>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>邮箱</label>
                      <input className="auth-input" type="email" placeholder="your@email.com" value={email} onChange={(e) => setEmail(e.target.value)} style={{ width: '100%' }} aria-label="邮箱" />
                    </div>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>自定义状态</label>
                      <div style={{ display: 'flex', width: '100%', gap: 8 }}>
                        <input className="auth-input" placeholder="🎮 正在打游戏..." value={status} onChange={(e) => setStatus(e.target.value)} style={{ flex: 1 }} aria-label="自定义状态" />
                        {status && <button type="button" className="icon-btn" onClick={() => setStatus('')} aria-label="清除状态"><X size={14} /></button>}
                      </div>
                    </div>
                    <div className="setting-row" style={{ justifyContent: 'flex-end', marginTop: 12, gap: 8 }}>
                      <button type="button" className="track-btn" style={{ padding: '8px 16px', borderRadius: 'var(--radius)', fontSize: 14, fontWeight: 500, color: 'var(--error)' }} onClick={logout}>退出登录</button>
                      <button type="button" className="auth-btn" style={{ width: 'auto', padding: '8px 16px' }} onClick={handleSaveProfile}>保存修改</button>
                    </div>

                    {/* S-2 多设备标识：登录设备管理 */}
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8, marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--border)', width: '100%' }}>
                      <div style={{ display: 'flex', alignItems: 'center', width: '100%', gap: 8 }}>
                        <label style={{ fontSize: 13, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
                          <MonitorSmartphone size={14} /> 登录设备
                        </label>
                      </div>
                      {!sessionsLoaded && <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>加载中…</span>}
                      {sessionsLoaded && authSessions.length === 0 && (
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>暂无活跃会话</span>
                      )}
                      {visibleSessions.map((s) => (
                        <div key={s.id} className="setting-row" style={{ width: '100%', padding: '8px 12px', background: 'var(--bg-tertiary)', borderRadius: 'var(--radius)', gap: 8 }}>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {s.deviceName || '未知设备'}
                              </span>
                              {s.isCurrent && (
                                <span style={{ fontSize: 11, padding: '1px 8px', borderRadius: 10, color: '#2ecc71', background: 'rgba(46,204,113,.12)', flexShrink: 0 }}>本机</span>
                              )}
                            </div>
                            <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                              {/* A4-S3：行内第二行追加脱敏 IP（REST 列表是原文，客户端自脱敏；空显示「—」） */}
                              {[s.deviceType, desensitizeIp(s.ip), formatSessionActiveTime(s.lastActiveAt)].filter(Boolean).join(' · ')}
                            </div>
                          </div>
                          {!s.isCurrent && (
                            <button
                              type="button"
                              className="track-btn"
                              style={{ padding: '4px 10px', fontSize: 12, color: 'var(--error)', flexShrink: 0 }}
                              disabled={revokingSessionId === s.id}
                              onClick={() => handleRevokeSession(s)}
                              aria-label={`下线设备 ${s.deviceName || s.id}`}
                            >
                              {revokingSessionId === s.id ? '下线中…' : '下线此设备'}
                            </button>
                          )}
                        </div>
                      ))}
                      <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>仅显示最近 3 台设备；当前设备无法在此下线，如需退出登录请使用上方「退出登录」。</span>
                    </div>
                  </>
                )}

                {tab === 'ui' && (
                  <>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
                      <label style={{ fontSize: 13 }}>主题</label>
                      <div style={{ display: 'flex', gap: 12 }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                          <input type="radio" name="modalTheme" checked={modalTheme === 'dark'} onChange={() => handleThemeChange('dark')} /> 深色
                        </label>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                          <input type="radio" name="modalTheme" checked={modalTheme === 'light'} onChange={() => handleThemeChange('light')} /> 浅色
                        </label>
                      </div>
                    </div>
                    {/* U7 界面外观三组：缩放 / 聊天字号 / 消息密度（即时生效 + rrt_settings_appearance 持久化） */}
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>界面缩放</label>
                      <div style={{ width: '100%' }}>
                        <UiSelect
                          value={String(appearance.zoom)}
                          onValueChange={(v) => updateAppearance({ zoom: Number(v) as ZoomLevel })}
                          ariaLabel="界面缩放"
                          options={ZOOM_LEVELS.map((z) => ({ value: String(z.value), label: z.label }))}
                        />
                      </div>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>调整整个应用界面的显示比例</span>
                    </div>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>聊天字号</label>
                      <div style={{ width: '100%' }}>
                        <UiSelect
                          value={String(appearance.chatFontSize)}
                          onValueChange={(v) => updateAppearance({ chatFontSize: Number(v) as ChatFontSize })}
                          ariaLabel="聊天字号"
                          options={CHAT_FONT_SIZES.map((f) => ({ value: String(f.value), label: f.label }))}
                        />
                      </div>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>消息气泡正文的字号，切换后立即生效</span>
                    </div>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>消息密度</label>
                      <div style={{ width: '100%' }}>
                        <UiSelect
                          value={appearance.density}
                          onValueChange={(v) => updateAppearance({ density: v as MessageDensity })}
                          ariaLabel="消息密度"
                          options={MESSAGE_DENSITIES.map((d) => ({ value: d.value, label: d.label }))}
                        />
                      </div>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>紧凑模式缩小消息行距与气泡内边距</span>
                    </div>
                    <div className="setting-row" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
                      <button type="button" className="auth-btn" style={{ width: 'auto', padding: '8px 16px' }} onClick={() => handleThemeChange('dark')}>恢复默认</button>
                    </div>
                    <div className="setting-row" style={{ justifyContent: 'flex-end', gap: 8 }}>
                      <button type="button" data-testid="appearance-reset" className="track-btn" style={{ width: 'auto', padding: '8px 16px', fontSize: 13 }} onClick={resetAppearance}>恢复默认外观（缩放/字号/密度）</button>
                    </div>
                  </>
                )}

                {tab === 'notify' && (
                  <>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
                      <label style={{ fontSize: 13 }}>桌面通知</label>
                      <div style={{ display: 'flex', gap: 12 }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                          <input type="radio" name="notifyMode" checked={notifyMode === 'all'} onChange={() => { setNotifyMode('all'); saveNotifySettings({ notifyMode: 'all' }) }} /> 所有消息
                        </label>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                          <input type="radio" name="notifyMode" checked={notifyMode === 'mentions'} onChange={() => { setNotifyMode('mentions'); saveNotifySettings({ notifyMode: 'mentions' }) }} /> 仅 @提及
                        </label>
                      </div>
                    </div>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.7 }}>
                        · 窗口聚焦时不弹系统通知，不打扰当前会话<br />
                        · 右键侧边栏文字频道可按频道静音（1 小时 / 24 小时 / 永久）<br />
                        · 已静音的频道彻底安静：@提及也不弹通知、不计入任务栏徽标，未读以灰点弱化显示
                      </span>
                    </div>
                  </>
                )}

                {tab === 'shortcuts' && (
                  <>
                    {/* U11 按键说话（PTT）键位：点击录制 → 捕获下一个组合键（Esc 取消）。
                        生效范围：窗口聚焦时（主进程 before-input-event）；系统级全局 PTT
                        受 Windows RegisterHotKey 无 keyup 事件限制，一期不做。 */}
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <label>按键说话（PTT）</label>
                      {pttRecording ? (
                        <span data-testid="ptt-recording" style={{ fontSize: 13, color: 'var(--accent)' }}>按下任意组合键…（Esc 取消）</span>
                      ) : (
                        <button
                          type="button"
                          data-testid="ptt-record-btn"
                          className="track-btn"
                          style={{ padding: '4px 12px', fontSize: 13, minWidth: 120 }}
                          onClick={startPttRecording}
                        >
                          {pttHotkey ? formatHotkey(pttHotkey) : '未设置 · 点击录制'}
                        </button>
                      )}
                    </div>
                    {pttConflict && (
                      <div role="alert" data-testid="ptt-conflict" style={{ fontSize: 12, color: 'var(--error)', padding: '4px 12px' }}>{pttConflict}</div>
                    )}
                    <div className="setting-row" style={{ padding: '4px 12px' }}>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.7 }}>
                        · 键位在<strong>窗口聚焦时</strong>生效；窗口失焦后不拦截（一期范围）<br />
                        · 语音设置中选择「PTT」输入模式后，按住该键说话、松开闭麦<br />
                        · 录制时不支持纯修饰键（Ctrl/Alt/Shift 单按）；系统级全局快捷键不受影响
                      </span>
                    </div>
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <label>切换麦克风静音</label>
                      <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>Ctrl + Shift + M</span>
                    </div>
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <label>切换扬声器静音</label>
                      <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>Ctrl + Shift + S</span>
                    </div>
                  </>
                )}

                {tab === 'server' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    {/* NJ-15：状态行=可达性语义。serverInfo 非空即证明 /server-info 拉取成功
                        （客户端 ↔ 服务端链路可达），state 映射作为副行说明服务端初始化阶段 */}
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <label>连接状态</label>
                      <span style={{ fontSize: 13, color: serverInfo ? '#2ecc71' : '#e74c3c' }}>
                        {serverInfo ? '已连接' : '不可达（未获取到服务器信息）'}
                      </span>
                    </div>
                    {serverInfo && (
                      <div className="setting-row" style={{ padding: '8px 12px' }}>
                        <label>服务端状态</label>
                        <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                          {SERVER_STATE_LABELS[serverInfo?.state || ''] || serverInfo?.state || '未知'}
                        </span>
                      </div>
                    )}
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <label>服务器名称</label>
                      <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{serverInfo?.name || '-'}</span>
                    </div>
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <label>服务端地址</label>
                      {/* NJ-15：优先显示客户端实际连接的 apiBase（不依赖 server-info 拉取成功，
                          登录后恒有值）；server-info 缺失时回退服务端自报的 serverUrl */}
                      <span style={{ fontSize: 13, color: 'var(--text-secondary)', wordBreak: 'break-all' }}>
                        {getApiBase() || serverInfo?.serverUrl || '-'}
                      </span>
                    </div>
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <label>LiveKit 地址</label>
                      <span style={{ fontSize: 13, color: 'var(--text-secondary)', wordBreak: 'break-all' }}>{serverInfo?.livekitUrl || '-'}</span>
                    </div>
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <label>Web 语音</label>
                      <span style={{ fontSize: 13, color: serverInfo?.webVoiceEnabled !== false ? '#2ecc71' : '#e74c3c' }}>
                        {serverInfo?.webVoiceEnabled !== false ? '已启用' : '已锁定'}
                      </span>
                    </div>
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <label>客户端接入</label>
                      <span style={{ fontSize: 13, color: serverInfo?.clientAccessEnabled !== false ? '#2ecc71' : '#e74c3c' }}>
                        {serverInfo?.clientAccessEnabled !== false ? '已启用' : '已禁用'}
                      </span>
                    </div>
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <label>版本</label>
                      <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{serverInfo?.version || '-'}</span>
                    </div>
                  </div>
                )}

                {tab === 'about' && (
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, padding: '20px 0' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 24, fontWeight: 700 }}>
                      <img src={APP_ICON_LARGE_URL} alt="" aria-hidden="true" width={32} height={32} draggable={false} />RidgeRiceTalk
                    </div>
                    <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>版本: {appVersion ? `v${appVersion}` : '…'}</div>
                    {/* task-37：客户端对外只发 portable 绿色版，electron-updater 不适用
                        （无安装器/无 app-update.yml/无法自安装），自动更新通道终局禁用——
                        此处明确告知手动更新方式，不显示任何「更新失败」错误态。 */}
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', textAlign: 'center' }}>
                      当前版本为绿色版，请手动下载新版本覆盖
                    </div>
                    {/* NJ-15：与「服务器状态」页差异化——本页展示客户端侧信息
                        （应用版本/运行时），服务器侧信息（服务端版本/LiveKit）见「服务器状态」页 */}
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', textAlign: 'center', lineHeight: 1.8 }}>
                      <div>运行环境: Electron {runtimeInfo?.electron || '-'} · Chromium {runtimeInfo?.chrome || '-'}</div>
                    </div>
                    {/* task-134：导出脱敏诊断包（原生音频/EasyTier 组件状态 + 最近日志；失败展示原因） */}
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
                      <button
                        type="button"
                        data-testid="export-diagnostics"
                        onClick={() => void handleExportDiagnostics()}
                        disabled={diagBusy}
                        style={{
                          fontSize: 12, padding: '6px 16px', borderRadius: 'var(--radius)',
                          border: '1px solid var(--border)', background: 'var(--bg-tertiary)',
                          color: 'var(--text-primary)', cursor: diagBusy ? 'wait' : 'pointer',
                          opacity: diagBusy ? 0.6 : 1,
                        }}
                      >
                        {diagBusy ? '正在导出…' : '导出诊断包'}
                      </button>
                      <span style={{ fontSize: 11, color: 'var(--text-secondary)', textAlign: 'center', lineHeight: 1.6 }}>
                        含原生音频 / EasyTier 组件状态与最近日志（已脱敏，不含令牌、密码等凭据）
                      </span>
                      {diagError && (
                        <span data-testid="export-diagnostics-error" style={{ fontSize: 11, color: 'var(--error)', textAlign: 'center', wordBreak: 'break-all' }}>
                          导出失败：{diagError}
                        </span>
                      )}
                    </div>
                    <div style={{ width: '100%', height: 1, background: 'var(--border)', margin: '16px 0' }} />
                    <div style={{ fontSize: 13, color: 'var(--text-secondary)', textAlign: 'center', lineHeight: 1.6 }}>
                      开源组件许可<br />LiveKit · React · Electron
                    </div>
                    {/* FIX-20261208-01：关于页提供项目 GitHub 仓库入口 */}
                    <div style={{ fontSize: 13, textAlign: 'center' }}>
                      <a
                        href="https://github.com/WuChangDM/RidgeRiceTalk"
                        data-testid="about-github-link"
                        onClick={(e) => { e.preventDefault(); window.open('https://github.com/WuChangDM/RidgeRiceTalk', '_blank', 'noopener') }}
                        style={{ color: 'var(--accent)', cursor: 'pointer', textDecoration: 'none', wordBreak: 'break-all' }}
                      >
                        github.com/WuChangDM/RidgeRiceTalk
                      </a>
                    </div>
                    {/* LGPL-3.0 合规声明（DES-2026-0731-02 §四 / DES-2026-0731-03 §8 第 7 项）：
                        子进程方式调用 EasyTier，需声明使用 + 提供源码链接 */}
                    <div style={{
                      marginTop: 8, padding: '10px 14px', width: '100%', boxSizing: 'border-box',
                      background: 'var(--bg-primary)', borderRadius: 'var(--radius)',
                      border: '1px solid var(--border)', fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.7,
                    }}>
                      <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 4 }}>虚拟局域网</div>
                      本功能使用 EasyTier 实现（GNU LGPL-3.0 协议）。RidgeRiceTalk 通过子进程方式调用，
                      未修改其源码。EasyTier 源码：
                      <a
                        href="https://github.com/EasyTier/EasyTier"
                        onClick={(e) => { e.preventDefault(); window.open('https://github.com/EasyTier/EasyTier', '_blank', 'noopener') }}
                        style={{ color: 'var(--accent)', cursor: 'pointer', textDecoration: 'none', wordBreak: 'break-all' }}
                      >
                        github.com/EasyTier/EasyTier
                      </a>
                    </div>
                  </div>
                )}

                {tab === 'features' && (
                  <>
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        按需启用功能模块，关闭后侧栏入口即时隐藏；云文件为基础能力保持常开。开关仅影响本机界面，不对服务端功能做任何变更。
                      </span>
                    </div>
                    {FEATURE_SETTINGS.map((f) => {
                      const locked = LOCKED_MODULES.includes(f.id)
                      const enabled = locked || featureModuleState?.[f.id] !== false
                      return (
                        <div key={f.id} className="setting-row" style={{ padding: '8px 12px' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            {f.icon}
                            <span>{f.label}</span>
                            <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{f.desc}</span>
                          </label>
                          <UiSwitch
                            checked={enabled}
                            disabled={locked}
                            onCheckedChange={(c) => {
                              const ok = toggleFeatureModule(f.id, c)
                              if (!ok) addToast({ type: 'error', title: locked ? '云文件为基础功能，不可关闭' : '设置写入失败（本地存储不可用）', duration: 3000 })
                            }}
                            label={f.label}
                          />
                        </div>
                      )
                    })}
                  </>
                )}

                {tab === 'system' && (
                  <>
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <label>开机自启</label>
                      <UiSwitch checked={autoStart} onCheckedChange={handleAutoStartChange} label="开机自启" />
                    </div>
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <label>最小化到托盘</label>
                      <UiSwitch checked={minimizeToTray} onCheckedChange={handleMinimizeToTrayChange} label="最小化到托盘" />
                    </div>
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <label>退出确认</label>
                      <UiSwitch checked={exitConfirm} onCheckedChange={handleExitConfirmChange} label="退出确认" />
                    </div>
                    <div className="setting-row" style={{ padding: '8px 12px' }}>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>关闭窗口时将最小化到系统托盘，可在托盘菜单退出应用</span>
                    </div>
                  </>
                )}

                {tab === 'voice-device' && (
                  <>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>麦克风</label>
                      <UiSelect
                        value={inputDeviceId}
                        onValueChange={setInputDevice}
                        ariaLabel="麦克风"
                        options={inputDevices.length === 0
                          ? [{ value: '', label: '请授权麦克风权限' }]
                          : inputDevices.map((d, i) => ({ value: d.deviceId, label: d.label || `麦克风 ${i + 1}` }))}
                      />
                    </div>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>扬声器</label>
                      <UiSelect
                        value={outputDeviceId}
                        onValueChange={setOutputDevice}
                        ariaLabel="扬声器"
                        options={outputDevices.length === 0
                          ? [{ value: '', label: '请授权扬声器权限' }]
                          : outputDevices.map((d, i) => ({ value: d.deviceId, label: d.label || `扬声器 ${i + 1}` }))}
                      />
                    </div>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>输出音量 {spkVolume}%（主音量，覆盖语音/音乐/TTS/共享音）</label>
                      <UiSlider value={spkVolume} onChange={setSpkVolume} min={0} max={100} label="输出音量" />
                    </div>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>音乐音量 {musicVolume}%</label>
                      <UiSlider value={musicVolume} onChange={setMusicVolume} min={0} max={100} label="音乐音量" />
                    </div>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>语音合成（TTS）音量 {ttsVolume}%</label>
                      <UiSlider value={ttsVolume} onChange={setTtsVolume} min={0} max={100} label="语音合成音量" />
                    </div>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>屏幕共享音量 {ssVolume}%</label>
                      <UiSlider value={ssVolume} onChange={setScreenshareVolume} min={0} max={100} label="屏幕共享音量" />
                    </div>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>麦克风测试</label>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
                        <button type="button" className="track-btn" style={{ padding: '6px 12px', fontSize: 13 }} onClick={handleMicTest}>{micTesting ? '停止测试' : '开始测试'}</button>
                        <div style={{ flex: 1, height: 8, background: 'var(--bg-tertiary)', borderRadius: 4, overflow: 'hidden' }}>
                          <div style={{ width: `${micLevel}%`, height: '100%', background: micLevel > 60 ? '#e74c3c' : '#2ecc71', transition: 'width 0.05s' }} />
                        </div>
                      </div>
                      <audio ref={micTestAudioRef} style={{ width: '100%', marginTop: 4 }} />
                    </div>
                  </>
                )}

                {tab === 'voice-settings' && (
                  <>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
                      <label style={{ fontSize: 13 }}>输入模式</label>
                      <div style={{ display: 'flex', gap: 12 }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                          <input type="radio" name="inputMode" checked={inputMode === 'vad'} onChange={() => setInputMode('vad')} /> VAD（推荐）
                        </label>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                          <input type="radio" name="inputMode" checked={inputMode === 'ptt'} onChange={() => setInputMode('ptt')} /> PTT
                        </label>
                      </div>
                    </div>
                    {inputMode === 'vad' && (
                      <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                        <label style={{ fontSize: 13 }}>VAD 灵敏度 {vadSensitivity}%</label>
                        <UiSlider value={vadSensitivity} onChange={setVadSensitivity} min={0} max={100} label="VAD 灵敏度" />
                      </div>
                    )}
                    {/* C 档音质档：全局偏好（自动/高/极清）。频道音质档（创建频道时设定）优先级更高，
                        仅当频道数据缺失时本档兜底；码率在下次进入语音频道时生效。 */}
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <label style={{ fontSize: 13 }}>音质</label>
                      <div style={{ width: '100%' }}>
                        <UiSelect
                          value={audioQuality}
                          onValueChange={(v) => setAudioQuality(v as GlobalAudioQuality)}
                          ariaLabel="音质"
                          options={GLOBAL_AUDIO_QUALITY_OPTIONS}
                        />
                      </div>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        频道自带的音质档（创建频道时设定）优先于本设置；重新进入语音频道后生效
                      </span>
                    </div>
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 12 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                        <label style={{ fontSize: 13 }}>AEC（回声消除）</label>
                        <UiSwitch checked={aec} onCheckedChange={setAec} label="AEC 回声消除" />
                      </div>
                      {/* U19 绑定语义修正（历史错标「AGC（噪声抑制）」已改）：
                          voiceStore.agc → WebRTC noiseSuppression（噪声抑制）；
                          voiceStore.autoGain → WebRTC autoGainControl（自动增益）。
                          两项是独立设置，命名勿再互换（voiceStore.joinVoice audioCaptureDefaults 同此口径）。 */}
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                        <label style={{ fontSize: 13 }}>噪声抑制（NS）</label>
                        <UiSwitch checked={agc} onCheckedChange={setAgc} label="噪声抑制（NS）" />
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                        <label style={{ fontSize: 13 }}>自动增益（AGC）</label>
                        <UiSwitch checked={autoGain} onCheckedChange={setAutoGain} label="自动增益（AGC）" />
                      </div>
                    </div>
                    {/* §4.2.1 UDP 通道状态行（m02243）：常驻展示三态 + 最近观测；变化才 toast，这里不重复提示 */}
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4, padding: '8px 12px', background: 'var(--bg-tertiary)', borderRadius: 'var(--radius)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                        <label style={{ fontSize: 13 }}>语音网络通道</label>
                        <span
                          data-testid="voice-transport-state"
                          style={{
                            fontSize: 12, fontWeight: 500, padding: '2px 8px', borderRadius: 10,
                            color: voiceTransportState === 'udp-ok' ? '#2ecc71' : voiceTransportState === 'tcp-fallback' ? '#f39c12' : '#95a5a6',
                            background: voiceTransportState === 'udp-ok' ? 'rgba(46,204,113,.12)' : voiceTransportState === 'tcp-fallback' ? 'rgba(243,156,18,.12)' : 'rgba(149,165,166,.12)',
                          }}
                        >
                          {transportStateLabel(voiceTransportState)}
                        </span>
                      </div>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }} data-testid="voice-transport-detail">
                        {voiceTransportDetail}
                      </span>
                    </div>
                    {/* T-P41-04：nativeVideoV2 三态选择（off|shadow|on；UI 视觉结构先在
                        web-win/src/components/SettingsModal.tsx 原型定稿再同步到此）。
                        shadow = NAE 解码+统计但呈现仍走 <video>（canvas 只画不显示，对比统计）；
                        on = 呈现切换 canvas；off = Chromium <video> 旧路径（默认）。
                        订阅态在重新进入语音频道后生效（setNativeVideoV2 只改设置与 main 内存位）。 */}
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8, marginTop: 8 }}>
                      <label style={{ fontSize: 13 }}>原生视频下行（屏幕共享观看路径）</label>
                      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }} data-testid="native-video-v2-mode">
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                          <input
                            type="radio"
                            name="nativeVideoV2"
                            checked={nativeVideoV2 === 'off'}
                            onChange={() => void setNativeVideoV2('off')}
                          /> 关闭（默认）
                        </label>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                          <input
                            type="radio"
                            name="nativeVideoV2"
                            checked={nativeVideoV2 === 'shadow'}
                            onChange={() => void setNativeVideoV2('shadow')}
                          /> 影子对比（shadow）
                        </label>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                          <input
                            type="radio"
                            name="nativeVideoV2"
                            checked={nativeVideoV2 === 'on'}
                            onChange={() => void setNativeVideoV2('on')}
                          /> 原生直绘（on）
                        </label>
                      </div>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                        {nativeVideoV2 === 'off'
                          ? 'Chromium 解码观看屏幕共享（现状路径）。'
                          : nativeVideoV2 === 'shadow'
                            ? '原生引擎后台解码+统计（帧率/丢帧落诊断日志），画面仍走原路径，用于对比验证。'
                            : '原生帧直绘：canvas 直接绘制原生引擎解码帧（延迟更低；如遇异常请切回关闭）。'}
                        重新进入语音频道后生效。
                      </span>
                    </div>
                    {/* A4/N28 语音 → 高级：连接模式（TURN/TCP 回退）+ 连接诊断 */}
                    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8, marginTop: 8 }}>
                      <label style={{ fontSize: 13 }}>高级 · 连接模式</label>
                      <div style={{ display: 'flex', gap: 12 }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                          <input
                            type="radio"
                            name="voiceConnectionMode"
                            checked={voiceConnectionMode === 'auto'}
                            onChange={() => setVoiceConnectionMode('auto')}
                          /> 自动（默认）
                        </label>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                          <input
                            type="radio"
                            name="voiceConnectionMode"
                            checked={voiceConnectionMode === 'force_tcp'}
                            onChange={() => setVoiceConnectionMode('force_tcp')}
                          /> 强制 TCP（TURN 中继）
                        </label>
                      </div>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                        UDP 语音被防火墙拦截时，可强制只走 TURN 中继（TCP 3478）。
                        需要服务器部署 LiveKit 时启用 TURN（--enable-turn），否则强制 TCP 将无法连接。
                        重新进入语音频道后生效。
                      </span>
                      <div>
                        <button type="button" className="track-btn" onClick={() => setVoiceDiagnoseOpen(true)}>
                          连接诊断
                        </button>
                      </div>
                    </div>
                  </>
                )}

                {tab === 'voice-sfx' && (
                  <>
                    {/* 子 Tab：提示音设置 / 音效库 */}
                    <div className="sfx-subtabs">
                      <button type="button" className={`sfx-subtab ${sfxSubTab === 'settings' ? 'active' : ''}`} onClick={() => setSfxSubTab('settings')}>提示音设置</button>
                      <button type="button" className={`sfx-subtab ${sfxSubTab === 'library' ? 'active' : ''}`} onClick={() => setSfxSubTab('library')}>音效库<span className="sfx-subtab-cnt">{sfxList.filter(s => !s.isPreset).length}</span></button>
                    </div>

                    {sfxSubTab === 'settings' && (
                      <>
                        <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
                          <label style={{ fontSize: 13, fontWeight: 600 }}>我的入场 / 出场</label>
                          <div className="sfx-bind">
                            <span className="sfx-bind-icon join">🔊</span>
                            <div className="sfx-bind-info">
                              <span className="sfx-bind-name">{sfxSettings?.joinSoundId ? (sfxList.find(s => s.id === sfxSettings.joinSoundId)?.title || '已失效') : '未设置入场音'}</span>
                            </div>
                            {sfxSettings?.joinSoundId && <button type="button" className="track-btn" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => saveSfxSettings({ joinSoundId: '' })}>清除</button>}
                          </div>
                          <div className="sfx-bind">
                            <span className="sfx-bind-icon leave">🔉</span>
                            <div className="sfx-bind-info">
                              <span className="sfx-bind-name">{sfxSettings?.leaveSoundId ? (sfxList.find(s => s.id === sfxSettings.leaveSoundId)?.title || '已失效') : '未设置出场音'}</span>
                            </div>
                            {sfxSettings?.leaveSoundId && <button type="button" className="track-btn" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => saveSfxSettings({ leaveSoundId: '' })}>清除</button>}
                          </div>
                        </div>

                        <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
                          <label style={{ fontSize: 13, fontWeight: 600 }}>播放选项</label>
                          <div className="setting-row" style={{ padding: '4px 0', width: '100%' }}>
                            <label>启用我的出入频道音效</label>
                            <UiSwitch checked={sfxSettings?.enabled ?? true} onCheckedChange={(c) => saveSfxSettings({ enabled: c })} label="启用我的出入频道音效" />
                          </div>
                          <div className="setting-row" style={{ padding: '4px 0', width: '100%' }}>
                            <label>屏蔽他人出入频道音效（本端）</label>
                            <UiSwitch checked={sfxMuted} onCheckedChange={() => toggleSfxMute()} label="屏蔽他人出入频道音效（本端）" />
                          </div>
                          <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6, width: '100%' }}>
                            <label style={{ fontSize: 13 }}>进出音效音量 {sfxVolume}%</label>
                            <UiSlider value={sfxVolume} onChange={setSfxVolume} min={0} max={200} label="进出音效音量" />
                          </div>
                        </div>

                        <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
                          <label style={{ fontSize: 13, fontWeight: 600 }}>预设提示音</label>
                          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 2 }}>软件自带的基础音效，全员可用。</div>
                          <div className="sfx-grid">
                            {sfxPresets.map((s) => <SfxRow key={s.id} s={s} />)}
                          </div>
                        </div>

                        {/* DES-20261007-01 事件提示音：客户端内置音效（与上方音效库绑定音并存，按事件独立开关） */}
                        <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
                          <label style={{ fontSize: 13, fontWeight: 600 }}>事件提示音</label>
                          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 2 }}>客户端内置的本地事件音，离线可用；与上方出入频道绑定音相互独立，可按事件关闭。</div>
                          {(Object.keys(EVENT_SOUND_LABELS) as EventSoundKey[]).map((k) => (
                            <div key={k} className="setting-row" style={{ padding: '4px 0', width: '100%' }}>
                              <label>{EVENT_SOUND_LABELS[k]}</label>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 'auto' }}>
                                <button
                                  type="button"
                                  className="sfx-play"
                                  onClick={() => previewEventSoundLocal(k)}
                                  title={eventPreviewing === k ? '停止' : '试听'}
                                  aria-label={`试听${EVENT_SOUND_LABELS[k]}提示音`}
                                >
                                  {eventPreviewing === k ? '⏸' : '▶'}
                                </button>
                                <UiSwitch
                                  checked={eventSndEnabled[k]}
                                  onCheckedChange={(c) => {
                                    setEventSoundEnabled(k, c)
                                    setEventSndEnabled((prev) => ({ ...prev, [k]: c }))
                                  }}
                                  label={`启用「${EVENT_SOUND_LABELS[k]}」提示音`}
                                />
                              </div>
                            </div>
                          ))}
                          <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6, width: '100%' }}>
                            <label style={{ fontSize: 13 }}>进场音量 {eventSndVolumes.join}%</label>
                            <UiSlider
                              value={eventSndVolumes.join}
                              onChange={(v) => { setEventSoundVolume('join', v); setEventSndVolumes((prev) => ({ ...prev, join: v })) }}
                              min={0} max={100}
                              label="进场音量"
                            />
                          </div>
                          <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6, width: '100%' }}>
                            <label style={{ fontSize: 13 }}>事件音量 {eventSndVolumes.event}%</label>
                            <UiSlider
                              value={eventSndVolumes.event}
                              onChange={(v) => { setEventSoundVolume('event', v); setEventSndVolumes((prev) => ({ ...prev, event: v })) }}
                              min={0} max={100}
                              label="事件音量"
                            />
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>「进场音量」作用于进/离语音频道提示，「事件音量」作用于他人进出场、被提及、屏幕共享开始。</div>
                        </div>
                      </>
                    )}

                    {sfxSubTab === 'library' && (
                      <>
                        <div className="sfx-toolbar">
                          <div className="sfx-filter">
                            {([['all', '全部'], ['fav', '⭐ 收藏'], ['mine', '我上传的'], ['shared', '成员共享']] as const).map(([k, label]) => (
                              <button type="button" key={k} className={`sfx-chip ${sfxLibFilter === k ? 'active' : ''}`} onClick={() => setSfxLibFilter(k)}>{label}</button>
                            ))}
                          </div>
                          <div style={{ flex: 1 }} />
                          <input ref={sfxFileInputRef} type="file" accept=".mp3,.ogg,.wav,audio/mpeg,audio/ogg,audio/wav" style={{ display: 'none' }}
                            onChange={e => { const f = e.target.files?.[0]; if (f) handleSfxUpload(f) }} />
                          <button type="button" className="auth-btn" style={{ width: 'auto', padding: '6px 14px', fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}
                            disabled={sfxUploading} onClick={() => sfxFileInputRef.current?.click()}>
                            <Upload size={14} /> {sfxUploading ? '上传中…' : '上传音效'}
                          </button>
                        </div>

                        {(sfxLibFilter === 'all' || sfxLibFilter === 'fav') && (
                          <>
                            <div className="sfx-label">⭐ 我的收藏</div>
                            <div className="sfx-grid">
                              {sfxFav.length === 0 && <div className="sfx-empty">还没有收藏，点音效行的 ☆ 收藏常用音效</div>}
                              {sfxFav.map((s) => <SfxRow key={s.id} s={s} />)}
                            </div>
                          </>
                        )}
                        {(sfxLibFilter === 'all' || sfxLibFilter === 'mine') && (
                          <>
                            <div className="sfx-label">我上传的</div>
                            <div className="sfx-grid">
                              {sfxMine.length === 0 && <div className="sfx-empty">你还没上传音效</div>}
                              {sfxMine.map((s) => <SfxRow key={s.id} s={s} />)}
                            </div>
                          </>
                        )}
                        {(sfxLibFilter === 'all' || sfxLibFilter === 'shared') && (
                          <>
                            <div className="sfx-label">成员共享</div>
                            <div className="sfx-grid">
                              {sfxShared.length === 0 && <div className="sfx-empty">其他成员还没上传音效</div>}
                              {sfxShared.map((s) => <SfxRow key={s.id} s={s} />)}
                            </div>
                          </>
                        )}
                        <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 10 }}>上传：MP3 / OGG / WAV · 单个 ≤ 512 KB · 时长 ≤ 5 秒 · 最多 20 个。成员的音效可试听、收藏、绑定，只有上传者能删除。</div>
                      </>
                    )}
                  </>
                )}
              </div>
            </UiScrollArea>
          </div>
        </div>
        {/* A4/N28 语音连接诊断弹窗（与 VoiceRoom 失败面板入口共用同一组件） */}
        <VoiceDiagnoseDialog open={voiceDiagnoseOpen} onOpenChange={setVoiceDiagnoseOpen} />
      </UiDialogContent>
    </UiDialogRoot>
  )
}

