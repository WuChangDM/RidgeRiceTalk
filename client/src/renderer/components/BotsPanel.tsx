import { useState, useRef, useEffect, useCallback } from 'react'
import { Play, Pause, SkipForward, SkipBack, Volume2, VolumeX, Search, Upload, X, Music, ChevronDown, Repeat, Radio, ListMusic, User, Trash2, FolderInput } from 'lucide-react'
import { useBotStore } from '@stores/bot/botStore'
import { useChannelStore } from '@stores/channel/channelStore'
import { useVoiceStore } from '@stores/voice/voiceStore'
import { useUIStore } from '@stores/ui/uiStore'
import type { Track } from '@stores/types'
import { toggleSharedFolderSelection, formatSharedFolderImportToast } from '@stores/bot/botStore'
import {
  botSeek, botQueueClear, botPlayNow, addToBotQueue, getBotQueue,
  reorderBotQueue, enqueueUpload, neteaseLogout, neteaseGetLyric,
  neteaseGetPlaylistDetail, neteaseGetQRKey, neteaseGetQRCreate,
  getBotUploads, deleteUpload, botSetVolume,
} from '@shared/api-core'
import { VolumeKey, SeekBar, UiSlider, UiTabs, UiPopover, UiSortableList, UiProgress } from '@components/ui'
import { confirmDialog } from '@components/ui/ConfirmDialog'
import { formatBytes } from '@lib/format'

const formatDuration = (s: number) => {
  if (!s || s < 0) return '0:00'
  const m = Math.floor(s / 60)
  const sec = Math.floor(s % 60)
  return `${m}:${sec.toString().padStart(2, '0')}`
}

function normalizeNeteaseSong(s: any): Track {
  const artists = s.ar || s.artists || []
  // 注意：NetEase /search 返回 album 对象（含 picUrl），/song/detail 返回 al 对象（含 picUrl）
  // 但 /search 有时也返回空 al: {}，因此不能简单用 s.al || s.album
  // 必须优先取有 picUrl 的对象
  const alObj = s.al || {}
  const albumObj = s.album || {}
  const albumObjWithCover = (alObj.picUrl && alObj.picUrl !== '') ? alObj :
                            (albumObj.picUrl && albumObj.picUrl !== '') ? albumObj : (alObj.name ? alObj : albumObj)
  const durationRaw = s.duration || s.dt || 0
  return {
    id: String(s.id),
    title: s.name,
    artist: artists.map((a: any) => a.name).join('/'),
    album: albumObjWithCover.name || '',
    cover: (alObj.picUrl || albumObj.picUrl || ''),
    duration: Math.floor(durationRaw / 1000),
    source: 'netease',
  }
}

export default function BotsPanel() {
  const {
    currentTrack, botPlaying, botPaused, currentTime, botQueue, volume, playMode,
    botChannelId, botSourceTab, botFeatureTab, queueExpanded,
    neteaseSearchResults, neteaseSearching,
    neteaseRecommend, neteasePlaylists, neteasePlaylistDetail,
    neteaseQRImg, neteaseLoginStatus, neteaseUser,
    lyricLines,
    ttsText, ttsVoice, ttsVoices, ttsVoicesAvailable, ttsSpeed, ttsPitch, ttsVolume,
    uploadedAudios, uploadTasks,
    sharedFolderAudio, sharedFolderLoading, sharedFolderImporting, sharedFolderImportResult,
    fetchBotStatus, fetchBotQueue,
    handlePrevTrack, handleNextTrack, togglePlayPause,
    removeFromQueue,
    setPlayMode, setQueueExpanded,
    setBotSourceTab, setBotFeatureTab, setBotChannelId,
    searchNetease, fetchNeteaseRecommend, fetchNeteasePlaylists,
    checkNeteaseQRStatus,
    setTtsText, setTtsVoice, setTtsSpeed, setTtsPitch, setTtsVolume,
    sendTTS, revokeTTSConsent, fetchTTSConsent, fetchTTSVoices,
    startUpload, cancelUpload, fetchUploads,
    fetchSharedFolderAudio, importSharedFolderAudio, resetSharedFolderImport,
    setCurrentTime,
  } = useBotStore()

  const { channels } = useChannelStore()
  const { participants } = useVoiceStore()
  const { addToast } = useUIStore()

  const [searchQuery, setSearchQuery] = useState('')
  const [botChannelDropdownOpen, setBotChannelDropdownOpen] = useState(false)
  const [lyricsExpanded, setLyricsExpanded] = useState(false)
  // T11：共享文件夹导入区块展开态与勾选集（以 path 为唯一键）
  const [sharedFolderOpen, setSharedFolderOpen] = useState(false)
  const [sharedFolderSelection, setSharedFolderSelection] = useState<string[]>([])

  const lyricsRef = useRef<HTMLDivElement>(null)
  const activeLyricLineRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const qrTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // 音量防抖：拖动时 300ms 内只发一次 API；静音前记忆原值
  const volumeDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const volumeBeforeMuteRef = useRef<number | null>(null)

  const voiceChannels = channels.filter((c: any) => c.type === 'voice')
  const progressPercent = currentTrack ? Math.min(100, (currentTime / (currentTrack.duration || 1)) * 100) : 0
  void progressPercent // 进度展示已由 SeekBar 接管（Slider.Range），保留变量避免误用

  const toast = (title: string, type: 'info' | 'success' | 'error' = 'info') =>
    addToast({ type, title, duration: 3000 } as any)

  // 自动选择第一个语音频道作为 bot 输出目标
  useEffect(() => {
    if (botChannelId === 'default' && voiceChannels.length > 0) {
      setBotChannelId(voiceChannels[0].id)
    }
  }, [voiceChannels, botChannelId, setBotChannelId])

  // botChannelId 变更时拉取状态 + 队列
  useEffect(() => {
    if (botChannelId && botChannelId !== 'default') {
      fetchBotStatus(botChannelId)
      fetchBotQueue(botChannelId)
    }
  }, [botChannelId, fetchBotStatus, fetchBotQueue])

  // 本地秒级计时器：播放中时每秒自增 currentTime，避免 WS 推送延迟导致进度条卡顿。
  // WS 推送的权威值会覆盖本地累计值（在 App.tsx 的 bot_state_update 处理中）。
  useEffect(() => {
    if (!botPlaying || botPaused || !currentTrack) return
    const timer = setInterval(() => {
      const { currentTime, currentTrack: ct } = useBotStore.getState()
      if (!ct) return
      const max = ct.duration || 0
      const next = Math.min(currentTime + 1, max)
      useBotStore.setState({ currentTime: next })
    }, 1000)
    return () => clearInterval(timer)
  }, [botPlaying, botPaused, currentTrack])

  // 二维码扫码轮询
  useEffect(() => {
    if (neteaseLoginStatus === 'waiting' || neteaseLoginStatus === 'scanning') {
      qrTimerRef.current = setInterval(() => { checkNeteaseQRStatus() }, 2000)
      return () => { if (qrTimerRef.current) clearInterval(qrTimerRef.current) }
    }
  }, [neteaseLoginStatus, checkNeteaseQRStatus])

  // 歌词自动滚动
  useEffect(() => {
    if (lyricsExpanded && activeLyricLineRef.current && lyricsRef.current) {
      activeLyricLineRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [currentTime, lyricsExpanded])

  // 切到网易云「每日推荐」时拉取
  useEffect(() => {
    if (botSourceTab === 'netease' && botFeatureTab === 'daily' && neteaseUser && neteaseRecommend.length === 0) {
      fetchNeteaseRecommend()
    }
  }, [botSourceTab, botFeatureTab, neteaseUser, neteaseRecommend.length, fetchNeteaseRecommend])

  // 切到网易云「我的歌单」时拉取
  useEffect(() => {
    if (botSourceTab === 'netease' && botFeatureTab === 'playlist' && neteaseUser && neteasePlaylists.length === 0) {
      fetchNeteasePlaylists(String(neteaseUser.userId || ''))
    }
  }, [botSourceTab, botFeatureTab, neteaseUser, neteasePlaylists.length, fetchNeteasePlaylists])

  // 切到「本地上传」时拉取
  useEffect(() => {
    if (botSourceTab === 'upload' && uploadedAudios.length === 0) {
      fetchUploads()
    }
  }, [botSourceTab, uploadedAudios.length, fetchUploads])

  // TTS consent 状态拉取：TTS tab 打开时从后端拉取（取代 localStorage 读取）
  useEffect(() => {
    if (botSourceTab === 'tts') {
      fetchTTSConsent()
      // N8：音色清单来自服务端引擎探测，tab 打开时拉取（重复拉取幂等，
      // 服务端重启/换模型后重开面板即刷新）
      fetchTTSVoices()
    }
  }, [botSourceTab, fetchTTSConsent, fetchTTSVoices])

  // ===== Handlers =====

  const handleSearch = async () => {
    if (!searchQuery.trim()) return
    try {
      await searchNetease(searchQuery)
    } catch (error: any) {
      const code = error?.code
      if (code === 'BOT_NETEASE_VERIFICATION_REQUIRED' || code === -462) {
        toast('网易云触发安全验证，请使用二维码登录完成验证，或先改用本地上传', 'error')
      } else {
        toast('搜索失败：' + (error?.message || '音乐服务暂不可用'), 'error')
      }
    }
  }

  const handlePlayTrack = async (track: any) => {
    try {
      await botPlayNow(track.id, botChannelId)
      useBotStore.setState({ currentTrack: track, currentTime: 0 })
      await fetchBotStatus(botChannelId)
      if ((track.source || 'netease') === 'netease') {
        const lyricRes = await neteaseGetLyric(track.id).catch(() => ({ lrc: { lyric: '' } })) as any
        useBotStore.setState({ lyricLines: useBotStore.getState().parseLyric(lyricRes?.lrc?.lyric || '') })
      } else {
        useBotStore.setState({ lyricLines: [] })
      }
    } catch (e: any) {
      toast('播放失败: ' + (e?.message || '未知错误'), 'error')
    }
  }

  const handleAddToQueueAndPlay = async (track: any, playNow = false, insertAtHead = false) => {
    try {
      const added = await addToBotQueue(botChannelId, track.title, track.artist, track.duration, 'netease', track.id, track.cover, track.album, insertAtHead ? 0 : undefined)
      const queueRes = await getBotQueue(botChannelId)
      useBotStore.setState({ botQueue: queueRes.data?.items || [] })
      if (playNow || !currentTrack) {
        const queueId = added?.data?.id || track.id
        useBotStore.setState({ currentTrack: { ...track, id: queueId }, currentTime: 0 })
        try {
          await botPlayNow(queueId, botChannelId)
          await fetchBotStatus(botChannelId)
          if ((track.source || 'netease') === 'netease') {
            const lyricRes = await neteaseGetLyric(track.id).catch(() => ({ lrc: { lyric: '' } })) as any
            useBotStore.setState({ lyricLines: useBotStore.getState().parseLyric(lyricRes?.lrc?.lyric || '') })
          } else {
            useBotStore.setState({ lyricLines: [] })
          }
        } catch (playErr: any) {
          const msg = playErr?.message || ''
          if (msg.includes('not found') || msg.includes('not available')) {
            toast('该歌曲因版权限制暂不可播放，已加入队列', 'info')
          } else {
            console.error('play error:', playErr)
          }
          useBotStore.setState({ currentTrack: null })
        }
      }
    } catch (e: any) {
      console.error('add to queue error:', e)
      toast('加入队列失败: ' + (e?.message || '未知错误'), 'error')
    }
  }

  const handleMoveToHeadAndPlay = async (track: any) => {
    try {
      const queueRes = await getBotQueue(botChannelId)
      const items = queueRes.data?.items || []
      const idx = items.findIndex((t: any) => t.id === track.id)
      if (idx <= 0) {
        await handlePlayTrack(track)
        return
      }
      const reordered = [track.id, ...items.filter((t: any) => t.id !== track.id).map((t: any) => t.id)]
      await reorderBotQueue(botChannelId, reordered)
      const refreshed = await getBotQueue(botChannelId)
      useBotStore.setState({ botQueue: refreshed.data?.items || [] })
      await handlePlayTrack(track)
    } catch (e: any) {
      console.error('move to head error:', e)
      toast('优先播放失败: ' + (e?.message || '未知错误'), 'error')
    }
  }

  const handleSeek = async (sec: number) => {
    if (!currentTrack) return
    setCurrentTime(sec)
    try { await botSeek(sec, botChannelId) } catch (e) { console.error('seek error', e) }
  }

  // 防抖音量 API 调用：本地 store 立即更新，API 延迟 300ms 发送；失败回滚
  const debouncedSetVolume = useCallback((newVol: number, oldVol: number) => {
    if (volumeDebounceRef.current) clearTimeout(volumeDebounceRef.current)
    volumeDebounceRef.current = setTimeout(async () => {
      try {
        await botSetVolume(newVol, botChannelId)
        localStorage.setItem('rrt_bot_volume', String(newVol))
      } catch (e) {
        console.error('set volume error:', e)
        useBotStore.setState({ volume: oldVol })
        toast('音量设置失败，请稍后重试', 'error')
      }
    }, 300)
  }, [botChannelId]) // eslint-disable-line react-hooks/exhaustive-deps

  // 音量键：单击切静音（记忆原值，修复旧版写死 80 的问题），拖动调音量
  const handleMuteToggle = useCallback(() => {
    const oldVol = volume
    if (oldVol === 0) {
      const restore = volumeBeforeMuteRef.current ?? 80
      useBotStore.setState({ volume: restore })
      debouncedSetVolume(restore, oldVol)
      volumeBeforeMuteRef.current = null
    } else {
      volumeBeforeMuteRef.current = oldVol
      useBotStore.setState({ volume: 0 })
      debouncedSetVolume(0, oldVol)
    }
  }, [volume, debouncedSetVolume])

  const handleVolumeChange = useCallback((v: number) => {
    const oldVol = volume
    useBotStore.setState({ volume: v })
    if (v !== 0) volumeBeforeMuteRef.current = null
    debouncedSetVolume(v, oldVol)
  }, [volume, debouncedSetVolume])

  // 播放队列拖拽排序：乐观更新本地顺序，随后调 API；失败回滚重新拉取
  const handleReorderQueue = useCallback(async (ids: string[]) => {
    const prev = botQueue
    const byId = new Map(prev.map((t: any) => [t.id, t]))
    const optimistic = ids.map(id => byId.get(id)).filter(Boolean) as any[]
    useBotStore.setState({ botQueue: optimistic })
    try {
      await reorderBotQueue(botChannelId, ids)
    } catch (e: any) {
      console.error('reorder queue error:', e)
      toast('排序失败: ' + (e?.message || '未知错误'), 'error')
      useBotStore.setState({ botQueue: prev })
    }
  }, [botQueue, botChannelId]) // eslint-disable-line react-hooks/exhaustive-deps

  const handlePlayModeRepeat = () => {
    // 只切换单曲循环 on/off
    const mode = playMode === 'repeat-one' ? 'order' : 'repeat-one'
    setPlayMode(mode)
  }

  const handleClearQueue = async () => {
    try {
      await botQueueClear(botChannelId)
      useBotStore.setState({ botQueue: [] })
    } catch (e) {
      console.error(e)
    }
  }

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    // NJ-20：上传失败立即移除任务条并 toast 报错（复用面板 toast 机制），
    // 不再遗留与成功条目并存的失败残条
    startUpload(file, (message) => toast(`上传失败：${message}`, 'error'))
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  // ===== T11：共享文件夹音频导入 =====
  // 展开区块即拉取清单（重复展开重新拉取，保持与服务端一致）；失败 toast 提示。
  const openSharedFolder = () => {
    setSharedFolderOpen(true)
    resetSharedFolderImport()
    fetchSharedFolderAudio().catch((e: any) => {
      toast('获取共享文件夹音频失败: ' + (e?.message || '未知错误'), 'error')
    })
  }

  const closeSharedFolder = () => {
    setSharedFolderOpen(false)
    setSharedFolderSelection([])
    resetSharedFolderImport()
  }

  const handleToggleSelect = (path: string) => {
    setSharedFolderSelection((prev) => toggleSharedFolderSelection(prev, path))
  }

  const sharedFolderAllSelected =
    sharedFolderAudio.length > 0 && sharedFolderAudio.every((f: any) => sharedFolderSelection.includes(f.path))

  const handleToggleSelectAll = () => {
    setSharedFolderSelection(sharedFolderAllSelected ? [] : sharedFolderAudio.map((f: any) => f.path))
  }

  // 逐个调用服务端单文件导入接口，聚合结果反馈（成功 N / 失败清单）。
  // store 内部已聚合失败不抛出，这里的 catch 仅为防御性兜底。
  const handleSharedFolderImport = async () => {
    const files = sharedFolderAudio.filter((f: any) => sharedFolderSelection.includes(f.path))
    if (files.length === 0 || sharedFolderImporting) return
    try {
      const result = await importSharedFolderAudio(files)
      toast(formatSharedFolderImportToast(result), result.failed.length === 0 ? 'success' : 'info')
      setSharedFolderSelection([])
    } catch (e: any) {
      toast('导入失败: ' + (e?.message || '未知错误'), 'error')
    }
  }

  const handleDeleteUpload = async (id: string) => {
    // U20：原生 confirm → 应用内确认对话框（danger 变体）
    const ok = await confirmDialog({
      title: '删除上传文件',
      message: '确定删除此文件？',
      confirmText: '删除',
      danger: true,
    })
    if (!ok) return
    try {
      await deleteUpload(id)
      const res = await getBotUploads() as any
      useBotStore.setState({ uploadedAudios: res?.data?.items || [] })
    } catch (e: any) {
      toast('删除失败: ' + (e?.message || '未知错误'), 'error')
    }
  }

  const handleEnqueueUpload = async (id: string) => {
    try {
      const res = await enqueueUpload(id, botChannelId)
      const queueRes = await getBotQueue(botChannelId)
      const items = queueRes.data?.items || []
      useBotStore.setState({ botQueue: items })
      // 与 web 端 handleAddToQueueAndPlay 对齐：当前无播放时自动开播。
      // 队列接口的 items 可能与 enqueue 响应尚未收敛（写入/读取时序），
      // 队首选 enqueue 返回的条目兜底；botPlaying 由 WS bot_state_update 回写。
      if (!currentTrack) {
        const head = items[0] || res?.data
        if (head?.id) {
          useBotStore.setState({ currentTrack: head, currentTime: 0 })
          try {
            await botPlayNow(head.id, botChannelId)
            await fetchBotStatus(botChannelId)
          } catch (playErr: any) {
            console.error('auto play error:', playErr)
            useBotStore.setState({ currentTrack: null })
          }
        }
      }
      toast('已加入队列', 'success')
    } catch (e: any) {
      toast('加入队列失败: ' + (e?.message || '未知错误'), 'error')
    }
  }

  const handleGenerateQR = async () => {
    try {
      const keyRes = await neteaseGetQRKey() as any
      const key = keyRes?.data?.unikey
      if (!key) { toast('服务端未返回二维码密钥', 'error'); return }
      const imgRes = await neteaseGetQRCreate(key) as any
      useBotStore.setState({
        neteaseQRKey: key,
        neteaseQRImg: imgRes?.data?.qrimg || '',
        neteaseLoginStatus: 'waiting',
      })
    } catch (e: any) {
      toast('二维码生成失败: ' + (e?.message || '未知错误'), 'error')
    }
  }

  const handleLogout = async () => {
    try { await neteaseLogout() } catch {}
    useBotStore.setState({
      neteaseUser: null, neteaseQRKey: '', neteaseQRImg: '', neteaseLoginStatus: 'waiting',
    })
  }

  const handlePlaylistClick = async (pl: any) => {
    try {
      const detail = await neteaseGetPlaylistDetail(pl.id) as any
      const tracks = (detail?.playlist?.tracks || []).map((s: any) => normalizeNeteaseSong(s))
      useBotStore.setState({ neteasePlaylistDetail: { ...pl, tracks } })
    } catch (e) {
      toast('获取歌单详情失败', 'error')
    }
  }

  const handlePlayAllInPlaylist = async (insertAtHead = false) => {
    if (!neteasePlaylistDetail?.tracks?.length) return
    try {
      const tracks = neteasePlaylistDetail.tracks
      if (insertAtHead) {
        for (let i = tracks.length - 1; i >= 0; i--) {
          const t = tracks[i]
          await addToBotQueue(botChannelId, t.title, t.artist, t.duration, 'netease', t.id, t.cover, t.album, 0)
        }
        toast(`已优先添加 ${tracks.length} 首歌曲`, 'success')
      } else {
        for (const t of tracks) {
          await addToBotQueue(botChannelId, t.title, t.artist, t.duration, 'netease', t.id, t.cover, t.album)
        }
        toast(`已添加 ${tracks.length} 首歌曲到队列`, 'success')
      }
      const queueRes = await getBotQueue(botChannelId)
      useBotStore.setState({ botQueue: queueRes.data?.items || [] })
    } catch (e: any) {
      toast((insertAtHead ? '全部优先失败: ' : '播放全部失败: ') + (e?.message || '未知错误'), 'error')
    }
  }

  // TTS 声纹使用条款同意询问文案（U20：从 botStore 上移到组件层，store 不操作 UI）
  const TTS_CONSENT_MESSAGE =
    '使用 TTS 文字播报功能需要您同意声纹数据使用条款。\n\n' +
    '您的语音数据将用于生成语音播报，不会用于其他目的。\n\n' +
    '点击「同意」表示同意，点击「拒绝」表示不使用该功能。'

  const handleSendTTS = async () => {
    if (!ttsText.trim()) return
    // U20：同意确认在组件层先行（store 只做纯数据流）。
    // 1) 前置检查：本地已标记未同意 → 先询问，同意后落库再发送
    const bot = useBotStore.getState()
    // NJ-27：consent 加载中不再静默吞点击，给用户可见反馈
    if (bot.hasTtsConsent === null) {
      toast('TTS 授权状态加载中，请稍后重试', 'info')
      return
    }
    if (!bot.hasTtsConsent) {
      const ok = await confirmDialog({
        title: 'TTS 声纹数据使用条款',
        message: TTS_CONSENT_MESSAGE,
        confirmText: '同意',
        cancelText: '拒绝',
      })
      if (!ok) return
      // NJ-27：同意落库失败（登录过期/网络异常）必须反馈并终止，
      // 否则 sendTTS 必然再抛 BOT_TTS_CONSENT_REQUIRED，形成「同意→失败→再询问」死循环
      try {
        await bot.grantTTSConsent()
      } catch (e: any) {
        toast('同意记录失败: ' + (e?.message || '未知错误') + '，请重新登录后重试', 'error')
        return
      }
    }
    // 2) 发送；服务端权威拒绝（consent 过期/不一致）时兜底再询问一次后重试
    try {
      await sendTTS(botChannelId)
    } catch (e: any) {
      if (e?.code === 'BOT_TTS_CONSENT_REQUIRED') {
        const ok = await confirmDialog({
          title: 'TTS 声纹数据使用条款',
          message: TTS_CONSENT_MESSAGE,
          confirmText: '同意',
          cancelText: '拒绝',
        })
        if (!ok) return
        try {
          await useBotStore.getState().grantTTSConsent()
        } catch (e1: any) {
          toast('同意记录失败: ' + (e1?.message || '未知错误') + '，请重新登录后重试', 'error')
          return
        }
        try {
          await sendTTS(botChannelId)
        } catch (e2: any) {
          toast('发送失败: ' + (e2?.message || '未知错误'), 'error')
        }
      } else if (e?.code === 'BOT_TTS_CONSENT_LOADING') {
        toast(e?.message || 'TTS 授权状态加载中，请稍后重试', 'info')
      } else {
        toast('发送失败: ' + (e?.message || '未知错误'), 'error')
      }
    }
  }

  return (
    <div className="bots-panel">
      <div className="bot-panel">
        {/* ===== ① 大播放器 ===== */}
        <div className="bot-player-large">
          <div className="bpl-main">
            <div className="bpl-cover">
              {currentTrack?.cover
                ? <img src={currentTrack.cover} alt="" width={160} height={160} style={{ width: '100%', height: '100%', borderRadius: 8, objectFit: 'cover' }} />
                : <Music size={48} opacity={0.3} />}
            </div>
            <div className="bpl-info">
              <div className="bpl-title">{currentTrack?.title || '未在播放'}</div>
              <div className="bpl-artist">{currentTrack?.artist || '-'}</div>
              <div className="bpl-album">{currentTrack?.album || '-'}</div>
              <div className="bpl-controls">
                <button className="bpl-control-btn" onClick={handlePrevTrack} title="上一首" aria-label="上一首"><SkipBack size={18} /></button>
                <button className="bpl-control-btn bpl-play" onClick={togglePlayPause} title={botPlaying && !botPaused ? '暂停' : '播放'} aria-label={botPlaying && !botPaused ? '暂停' : '播放'}>
                  {botPlaying && !botPaused ? <Pause size={22} /> : <Play size={22} />}
                </button>
                <button className="bpl-control-btn" onClick={handleNextTrack} title="下一首" aria-label="下一首"><SkipForward size={18} /></button>
                <button className={`bpl-control-btn ${playMode === 'repeat-one' ? 'active' : ''}`} onClick={handlePlayModeRepeat} title={playMode === 'repeat-one' ? '单曲循环' : '顺序播放'} aria-label="播放模式"><Repeat size={16} /></button>
                <VolumeKey
                  icon={<Volume2 size={16} />}
                  mutedIcon={<VolumeX size={16} />}
                  muted={volume === 0}
                  volume={volume}
                  onMuteToggle={handleMuteToggle}
                  onVolumeChange={handleVolumeChange}
                  label="音量"
                />
              </div>
              <div className="bpl-progress">
                <span className="bpl-time">{formatDuration(currentTime)}</span>
                <div style={{ flex: 1, display: 'flex', alignItems: 'center' }}>
                  <SeekBar
                    value={currentTime}
                    max={currentTrack?.duration || 0}
                    disabled={!currentTrack}
                    onPreview={(t) => setCurrentTime(t)}
                    onSeek={handleSeek}
                  />
                </div>
                <span className="bpl-time">{currentTrack ? formatDuration(currentTrack.duration) : '0:00'}</span>
              </div>
            </div>
          </div>
          {/* 歌词面板（可折叠） */}
          <button
            className="bpl-control-btn"
            style={{ alignSelf: 'flex-start', marginTop: 8 }}
            onClick={() => setLyricsExpanded(!lyricsExpanded)}
            title={lyricsExpanded ? '收起歌词' : '展开歌词'}
            aria-label={lyricsExpanded ? '收起歌词' : '展开歌词'}
            aria-expanded={lyricsExpanded}
          >
            <ListMusic size={16} />
          </button>
          {lyricsExpanded && (
            <div className="bpl-lyrics" ref={lyricsRef}>
              {lyricLines.length === 0 ? (
                <div className="bpl-lyric-line" style={{ color: 'var(--text-secondary)' }}>暂无歌词</div>
              ) : (
                lyricLines.map((line, i) => {
                  const isActive = currentTime >= line.time && (i === lyricLines.length - 1 || currentTime < lyricLines[i + 1].time)
                  return (
                    <div
                      key={i}
                      className={`bpl-lyric-line ${isActive ? 'active' : ''}`}
                      ref={isActive ? activeLyricLineRef : null}
                    >
                      {line.text || '·'}
                    </div>
                  )
                })
              )}
            </div>
          )}
        </div>

        {/* ===== ② 输出频道选择 ===== */}
        <div className="bot-output-bar">
          <div className="bot-output-label"><Volume2 size={14} /> 正在输出到</div>
          <div className="bot-output-current">
            <span className="bot-output-channel-name">
              {voiceChannels.find((c: any) => c.id === botChannelId)?.name || '默认'}
            </span>
            <span className="bot-output-channel-count">● {participants?.[botChannelId]?.length || 0} 人在线</span>
          </div>
          <UiPopover
            open={botChannelDropdownOpen}
            onOpenChange={setBotChannelDropdownOpen}
            side="bottom"
            sideOffset={6}
            contentClassName="bot-output-popover"
            trigger={
              <button className="bot-output-toggle" onClick={() => setBotChannelDropdownOpen(!botChannelDropdownOpen)}>
                <ChevronDown size={14} className={botChannelDropdownOpen ? 'open' : ''} /> 切换
              </button>
            }
          >
            <div className="bot-output-dropdown">
              {voiceChannels.length === 0 ? (
                <div className="bot-output-empty">暂无语音频道，请先创建语音频道</div>
              ) : (
                voiceChannels.map((c: any) => (
                  <div
                    key={c.id}
                    className={`bot-output-dropdown-item ${botChannelId === c.id ? 'active' : ''}`}
                    onClick={() => { setBotChannelId(c.id); setBotChannelDropdownOpen(false); }}
                  >
                    <Volume2 size={14} />
                    <span className="bot-output-dropdown-name">{c.name}</span>
                    <span className="bot-output-dropdown-count">{participants?.[c.id]?.length || 0}人</span>
                    {botChannelId === c.id && <span className="bot-output-dropdown-badge">当前</span>}
                  </div>
                ))
              )}
            </div>
          </UiPopover>
        </div>

        {/* ===== ③ 播放队列 ===== */}
        <div className="bot-queue">
          <div
            className="bot-queue-header"
            onClick={() => setQueueExpanded(!queueExpanded)}
            role="button"
            tabIndex={0}
            onKeyDown={e => (e.key === 'Enter' || e.key === ' ') && setQueueExpanded(!queueExpanded)}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <ChevronDown size={14} style={{ transform: queueExpanded ? '' : 'rotate(-90deg)' }} />
              播放队列 ({botQueue.length}首){currentTrack ? ` · ${currentTrack.title} - ${currentTrack.artist}` : ''}
            </span>
            <span style={{ fontSize: 12 }}>{queueExpanded ? '收起 ▲' : '展开 ▼'}</span>
          </div>
          {queueExpanded && (
            <div className="bot-queue-list">
              {/* NJ-22：当前播放曲目与待播队列分离呈现——正在播放的曲目固定
                  显示在列表顶部并标 active；待播列表不再按「第 0 项」猜高亮
                  （切歌后当前曲目已被移出待播队列，旧逻辑会把 active 错标在
                  剩余待播项上，而真正在播的曲目反而不在列表中） */}
              {currentTrack && (
                <div className="queue-item active" aria-label="正在播放">
                  <div className="qi-num" title="正在播放"><Volume2 size={12} /></div>
                  <div className="qi-info"><div>{currentTrack.title}</div><div>{currentTrack.artist}</div></div>
                  <div className="qi-time">{formatDuration(currentTrack.duration)}</div>
                  <span style={{ fontSize: 11, whiteSpace: 'nowrap' }}>正在播放</span>
                </div>
              )}
              {botQueue.length === 0 ? (
                <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13, padding: '12px 0' }}>
                  {currentTrack ? '待播队列为空' : '队列为空'}
                </div>
              ) : (
                <UiSortableList
                  items={botQueue}
                  onReorder={handleReorderQueue}
                  ariaLabel="播放队列（拖拽排序）"
                >
                  {(t: any, i: number, handleProps) => (
                    <div className="queue-item">
                      <div className="qi-handle ui-sortable-handle" {...handleProps} title="拖拽排序" aria-label={`拖拽调整 ${t.title} 的顺序`} role="button" tabIndex={0}>≡</div>
                      <div className="qi-num">{i + 1}</div>
                      <div className="qi-info"><div>{t.title}</div><div>{t.artist}</div></div>
                      <div className="qi-time">{formatDuration(t.duration)}</div>
                      <button className="qi-btn" onClick={() => handlePlayTrack(t)} title="立即播放">⏵ 播放</button>
                      <button className="qi-btn" onClick={() => handleMoveToHeadAndPlay(t)} title="优先播放">⬆ 优先</button>
                      <button
                        className="qi-btn qi-del"
                        onClick={() => removeFromQueue(t.id)}
                        title="移除"
                        aria-label="移除"
                      ><X size={14} /></button>
                    </div>
                  )}
                </UiSortableList>
              )}
              {botQueue.length > 0 && (
                <div style={{ textAlign: 'right', padding: '8px 12px' }}>
                  <button className="qi-btn qi-del" onClick={handleClearQueue}>清空队列</button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* ===== ④ 音源 Tab ===== */}
        <UiTabs
          value={botSourceTab}
          onValueChange={(v) => setBotSourceTab(v as any)}
          listAriaLabel="音源选择"
          items={[
            { value: 'netease', label: '网易云', icon: <Radio size={14} /> },
            { value: 'upload', label: '本地上传', icon: <Upload size={14} /> },
            { value: 'tts', label: 'TTS', icon: <Volume2 size={14} /> },
          ]}
        />

        {/* ===== 网易云 ===== */}
        {botSourceTab === 'netease' && (
          <>
            <UiTabs
              value={botFeatureTab}
              onValueChange={(v) => {
                setBotFeatureTab(v as any)
                // 退出歌单详情时清除
                if (v !== 'playlist' && neteasePlaylistDetail) {
                  useBotStore.setState({ neteasePlaylistDetail: null })
                }
              }}
              listAriaLabel="网易云功能"
              items={[
                { value: 'search', label: '搜索' },
                { value: 'daily', label: '每日推荐' },
                { value: 'playlist', label: '我的歌单' },
                { value: 'profile', label: '个人信息' },
              ]}
            />

            {/* 搜索 */}
            {botFeatureTab === 'search' && (
              <div className="bot-section">
                <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
                  <input
                    className="bots-search-input"
                    placeholder="搜索歌曲…"
                    style={{ flex: 1, padding: '8px 12px', background: 'var(--bg-tertiary)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-primary)', fontSize: 13, outline: 'none' }}
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && handleSearch()}
                    aria-label="搜索歌曲"
                  />
                  <button
                    className="bots-search-btn"
                    style={{ padding: '0 16px', background: 'var(--accent)', border: 'none', borderRadius: 6, color: '#fff', cursor: 'pointer', fontSize: 13 }}
                    onClick={handleSearch}
                    disabled={neteaseSearching}
                  >
                    <Search size={14} /> {neteaseSearching ? '搜索中…' : '搜索'}
                  </button>
                </div>
                {neteaseSearchResults.length === 0 && !neteaseSearching && (
                  <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13, padding: 20 }}>
                    输入关键词搜索网易云音乐
                  </div>
                )}
                {neteaseSearching && (
                  <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13, padding: 20 }}>搜索中…</div>
                )}
                {neteaseSearchResults.map((t: any) => (
                  <div className="track-row" key={t.id}>
                    <div className="track-info" style={{ flex: 1 }}>
                      <div className="track-title">{t.title}</div>
                      <div className="track-artist">{t.artist} · {t.album}</div>
                    </div>
                    <div className="track-artist" style={{ minWidth: 60, fontSize: 11 }}>{formatDuration(t.duration)}</div>
                    <button className="track-btn" onClick={() => handleAddToQueueAndPlay(t, true, false)}>⏵ 播放</button>
                    <button className="track-btn" onClick={() => handleAddToQueueAndPlay(t, false, true)}>⬆ 优先</button>
                  </div>
                ))}
              </div>
            )}

            {/* 每日推荐 */}
            {botFeatureTab === 'daily' && (
              <div className="bot-section">
                {neteaseRecommend.length === 0 && (
                  <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13, padding: 20 }}>
                    {neteaseUser ? '加载中…' : '登录网易云账号后查看每日推荐'}
                  </div>
                )}
                {neteaseRecommend.map((t: any) => (
                  <div className="track-row" key={t.id}>
                    <div className="track-info" style={{ flex: 1 }}>
                      <div className="track-title">{t.title}</div>
                      <div className="track-artist">{t.artist} · {t.album}</div>
                    </div>
                    <div className="track-artist" style={{ minWidth: 60, fontSize: 11 }}>{formatDuration(t.duration)}</div>
                    <button className="track-btn" onClick={() => handleAddToQueueAndPlay(t, true, false)}>⏵ 播放</button>
                    <button className="track-btn" onClick={() => handleAddToQueueAndPlay(t, false, true)}>⬆ 优先</button>
                  </div>
                ))}
              </div>
            )}

            {/* 我的歌单 - 列表 */}
            {botFeatureTab === 'playlist' && !neteasePlaylistDetail && (
              <div className="bot-section">
                {neteasePlaylists.length === 0 && (
                  <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13, padding: 20 }}>
                    {neteaseUser ? '暂无歌单' : '登录网易云账号后查看歌单'}
                  </div>
                )}
                <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                  {neteasePlaylists.map((pl: any) => (
                    <div
                      key={pl.id}
                      className="playlist-card"
                      onClick={() => handlePlaylistClick(pl)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') handlePlaylistClick(pl) }}
                      style={{ cursor: 'pointer' }}
                    >
                      <div className="playlist-cover">
                        {pl.coverImgUrl
                          ? <img src={pl.coverImgUrl} alt="" width={140} height={140} style={{ width: '100%', height: '100%', borderRadius: 8, objectFit: 'cover' }} />
                          : <ListMusic size={32} />}
                      </div>
                      <div className="playlist-name">{pl.name}</div>
                      <div className="playlist-count">{pl.trackCount || 0}首</div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 我的歌单 - 详情 */}
            {botFeatureTab === 'playlist' && neteasePlaylistDetail && (
              <div className="bot-section">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
                  <button className="qi-btn" onClick={() => useBotStore.setState({ neteasePlaylistDetail: null })}>← 返回</button>
                  <span style={{ fontWeight: 600 }}>{neteasePlaylistDetail.name}</span>
                </div>
                <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
                  <button className="track-btn" onClick={() => handlePlayAllInPlaylist(false)}>⏵ 播放全部</button>
                  <button className="track-btn" onClick={() => handlePlayAllInPlaylist(true)}>⬆ 全部优先</button>
                </div>
                {neteasePlaylistDetail.tracks?.map((t: any) => (
                  <div className="track-row" key={t.id}>
                    <div className="track-info" style={{ flex: 1 }}>
                      <div className="track-title">{t.title}</div>
                      <div className="track-artist">{t.artist} · {t.album}</div>
                    </div>
                    <div className="track-artist" style={{ minWidth: 60, fontSize: 11 }}>{formatDuration(t.duration)}</div>
                    <button className="track-btn" onClick={() => handleAddToQueueAndPlay(t, true, false)}>⏵ 播放</button>
                    <button className="track-btn" onClick={() => handleAddToQueueAndPlay(t, false, true)}>⬆ 优先</button>
                  </div>
                ))}
              </div>
            )}

            {/* 个人信息 */}
            {botFeatureTab === 'profile' && (
              <div className="bot-section">
                {!neteaseUser ? (
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, padding: 20 }}>
                    <div style={{ width: 120, height: 120, background: 'var(--bg-tertiary)', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <User size={48} opacity={0.3} />
                    </div>
                    <div style={{ fontSize: 14, color: 'var(--text-secondary)' }}>未登录网易云账号</div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>登录后可访问个人歌单、每日推荐等</div>
                    {neteaseQRImg ? (
                      <>
                        {neteaseQRImg.startsWith('data:image/svg+xml') ? (
                          <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13, padding: '20px 0' }}>
                            <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 8 }}>网易云 API 未配置</div>
                            <div>请联系管理员配置环境变量</div>
                            <div style={{ fontFamily: 'monospace', background: 'var(--bg-tertiary)', padding: '4px 8px', borderRadius: 4, marginTop: 8, fontSize: 12 }}>RRT_NETEASE_API_ENDPOINT</div>
                            <button
                              style={{ width: 'auto', padding: '6px 16px', marginTop: 12, background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer' }}
                              onClick={() => useBotStore.setState({ neteaseQRImg: '', neteaseQRKey: '' })}
                            >返回</button>
                          </div>
                        ) : (
                          <>
                            <img src={neteaseQRImg} alt="二维码" width={120} height={120} style={{ width: 120, height: 120, borderRadius: 8 }} />
                            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                              状态: {neteaseLoginStatus === 'waiting' ? '等待扫码…' : neteaseLoginStatus === 'scanning' ? '扫码成功，确认登录…' : neteaseLoginStatus === 'expired' ? '二维码已过期' : '登录成功'}
                            </div>
                            {neteaseLoginStatus === 'expired' && (
                              <button
                                style={{ width: 'auto', padding: '6px 16px', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer' }}
                                onClick={handleGenerateQR}
                              >刷新二维码</button>
                            )}
                          </>
                        )}
                      </>
                    ) : (
                      <button
                        style={{ width: 'auto', padding: '10px 20px', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer' }}
                        onClick={handleGenerateQR}
                      >生成登录二维码</button>
                    )}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, padding: 20 }}>
                    <img src={neteaseUser.avatarUrl} alt="" width={80} height={80} style={{ width: 80, height: 80, borderRadius: '50%', objectFit: 'cover' }} />
                    <div style={{ fontSize: 16, fontWeight: 600 }}>{neteaseUser.nickname}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Lv.{neteaseUser.level || 0}</div>
                    <div style={{ display: 'flex', gap: 16, fontSize: 13, color: 'var(--text-secondary)' }}>
                      <span>歌单: {neteaseUser.playlistCount || 0}</span>
                      <span>收藏: {neteaseUser.followeds || 0}</span>
                    </div>
                    <button
                      style={{ width: 'auto', padding: '6px 16px', background: 'var(--bg-secondary)', color: 'var(--text-primary)', border: '1px solid var(--border)', borderRadius: 6, cursor: 'pointer' }}
                      onClick={handleLogout}
                    >退出登录</button>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* ===== 本地上传 ===== */}
        {botSourceTab === 'upload' && (
          <div className="bot-section">
            <input
              type="file"
              accept="audio/*"
              ref={fileInputRef}
              style={{ display: 'none' }}
              onChange={handleFileUpload}
            />
            <div style={{ display: 'flex', gap: 12, marginBottom: 16 }}>
              <button
                style={{ width: 'auto', padding: '10px 20px', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }}
                disabled={uploadTasks.some(t => t.status === 'uploading')}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} /> 上传音频文件
              </button>
              {/* T11：共享文件夹导入入口（服务端已备好 GET/POST /bots/shared-folder/*） */}
              <button
                style={{ width: 'auto', padding: '10px 20px', background: 'var(--bg-secondary)', color: 'var(--text-primary)', border: '1px solid var(--border)', borderRadius: 6, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }}
                onClick={sharedFolderOpen ? closeSharedFolder : openSharedFolder}
                aria-expanded={sharedFolderOpen}
              >
                <FolderInput size={14} /> 从共享文件夹导入
              </button>
            </div>
            <div style={{ height: 1, background: 'var(--border)', marginBottom: 16 }} />
            {/* T11：共享文件夹导入区块 —— 清单 → 勾选/全选 → 导入 → 结果反馈 */}
            {sharedFolderOpen && (
              <div style={{ marginBottom: 16, padding: 12, background: 'var(--bg-secondary)', borderRadius: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600 }}>
                    <FolderInput size={14} /> 从共享文件夹导入音频
                  </div>
                  <button className="qi-btn qi-del" title="关闭" aria-label="关闭共享文件夹导入" onClick={closeSharedFolder}>
                    <X size={14} />
                  </button>
                </div>
                {sharedFolderImportResult && (
                  <div style={{ marginBottom: 8, fontSize: 12, padding: '8px 10px', background: 'var(--bg-tertiary)', borderRadius: 4 }}>
                    <div>{formatSharedFolderImportToast(sharedFolderImportResult)}</div>
                    {sharedFolderImportResult.failed.length > 0 && (
                      <div style={{ marginTop: 4, color: 'var(--danger, #ef4444)' }}>
                        {sharedFolderImportResult.failed.map((f) => (
                          <div key={f.name}>· {f.name}：{f.reason}</div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                {sharedFolderLoading ? (
                  <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13, padding: 12 }}>加载中…</div>
                ) : sharedFolderAudio.length === 0 ? (
                  <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13, padding: 12 }}>
                    共享文件夹中暂无可导入的音频文件
                  </div>
                ) : (
                  <>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text-secondary)', marginBottom: 8, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={sharedFolderAllSelected}
                        onChange={handleToggleSelectAll}
                        aria-label="全选共享文件夹音频"
                      />
                      全选（{sharedFolderAudio.length} 个文件）
                    </label>
                    <div style={{ maxHeight: 220, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2 }}>
                      {sharedFolderAudio.map((f: any) => (
                        <label
                          key={f.id}
                          style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer', padding: '4px 6px', borderRadius: 4 }}
                        >
                          <input
                            type="checkbox"
                            checked={sharedFolderSelection.includes(f.path)}
                            onChange={() => handleToggleSelect(f.path)}
                            aria-label={`选择 ${f.name}`}
                          />
                          <span style={{ flex: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name}</span>
                          <span style={{ fontSize: 11, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{formatBytes(f.size || 0)}</span>
                        </label>
                      ))}
                    </div>
                    <div style={{ marginTop: 10, display: 'flex', justifyContent: 'flex-end' }}>
                      <button
                        className="track-btn"
                        disabled={sharedFolderImporting || sharedFolderSelection.length === 0}
                        onClick={handleSharedFolderImport}
                      >
                        {sharedFolderImporting ? '导入中…' : `导入所选 (${sharedFolderSelection.length})`}
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}
            {uploadTasks.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: uploadedAudios.length > 0 ? 16 : 0 }}>
                {uploadTasks.map((task) => (
                  <div key={task.id} style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 12px', background: 'var(--bg-secondary)', borderRadius: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, overflow: 'hidden' }}>
                        <Music size={14} color="var(--text-secondary)" />
                        <span style={{ fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{task.fileName}</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        {task.status === 'uploading' && (
                          <button className="qi-btn qi-del" title="取消上传" aria-label="取消上传" onClick={() => cancelUpload(task.id)}>
                            <X size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                    {task.status === 'uploading' && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <div style={{ flex: 1 }}>
                          <UiProgress value={task.progress} />
                        </div>
                        <span style={{ fontSize: 11, color: 'var(--text-secondary)', minWidth: 36, textAlign: 'right' }}>{task.progress}%</span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            {uploadedAudios.length === 0 ? (
              <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13, padding: 20 }}>
                暂无上传的音频文件
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {uploadedAudios.map((item: any) => (
                  <div
                    key={item.id}
                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 12px', background: 'var(--bg-secondary)', borderRadius: 6 }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, overflow: 'hidden' }}>
                      <Music size={14} color="var(--text-secondary)" />
                      <span style={{ fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {item.name || item.filename || '未命名'}
                      </span>
                      <span style={{ fontSize: 11, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                        · {item.duration > 0 ? formatDuration(item.duration) : '-'} · {formatBytes(item.fileSize || 0)}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <button className="track-btn" onClick={() => handleEnqueueUpload(item.id)}>加入队列</button>
                      <button className="qi-btn qi-del" title="删除" aria-label="删除" onClick={() => handleDeleteUpload(item.id)}>
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ===== TTS ===== */}
        {botSourceTab === 'tts' && (
          <div className="bot-section">
            <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
              <input
                placeholder="输入要播报的文字…"
                aria-label="TTS 文字输入"
                style={{ flex: 1, padding: '8px 12px', background: 'var(--bg-tertiary)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-primary)', fontSize: 13, outline: 'none' }}
                value={ttsText}
                onChange={e => setTtsText(e.target.value)}
              />
              <button
                style={{ width: 'auto', padding: '0 16px', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}
                onClick={handleSendTTS}
                disabled={!ttsText.trim()}
              >
                <Volume2 size={14} /> 发送
              </button>
            </div>
            <div className="tts-settings">
              <div className="tts-row">
                <label>语速</label>
                <div style={{ flex: 1, display: 'flex', alignItems: 'center' }}><UiSlider value={ttsSpeed} onChange={setTtsSpeed} min={0} max={100} label="TTS 语速" /></div>
                <span style={{ fontSize: 11, color: 'var(--text-secondary)', minWidth: 30, textAlign: 'right' }}>{ttsSpeed}</span>
              </div>
              {/* N8 音色真实化：清单来自服务端 GET /bots/tts/voices（引擎运行时探测），
                  仅 1 项时禁用下拉；空清单（引擎不可用/未加载）显示默认音色提示 */}
              <div className="tts-row">
                <label>音色</label>
                {ttsVoices.length > 1 ? (
                  <select
                    value={ttsVoice}
                    onChange={e => setTtsVoice(e.target.value)}
                    aria-label="TTS 音色"
                    style={{ flex: 1, padding: '6px 10px', background: 'var(--bg-tertiary)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-primary)', fontSize: 13, outline: 'none' }}
                  >
                    {ttsVoices.map(v => (
                      <option key={v.id} value={v.id}>{v.name}</option>
                    ))}
                  </select>
                ) : ttsVoices.length === 1 ? (
                  <select
                    value={ttsVoices[0].id}
                    disabled
                    aria-label="TTS 音色"
                    title="当前引擎仅 1 个音色"
                    style={{ flex: 1, padding: '6px 10px', background: 'var(--bg-tertiary)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-secondary)', fontSize: 13, outline: 'none', cursor: 'not-allowed', opacity: 0.7 }}
                  >
                    <option value={ttsVoices[0].id}>{ttsVoices[0].name}（当前引擎仅 1 个音色）</option>
                  </select>
                ) : (
                  <span style={{ flex: 1, fontSize: 12, color: 'var(--text-secondary)' }}>
                    {ttsVoicesAvailable === false ? 'TTS 引擎不可用，无法获取音色清单' : '使用引擎默认音色'}
                  </span>
                )}
              </div>
              <div className="tts-row" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                💡 音色清单来自服务端 TTS 引擎实时探测；音调与音量由服务端音频后处理实现
              </div>
              <div className="tts-row">
                <label>音调</label>
                <div style={{ flex: 1, display: 'flex', alignItems: 'center' }}><UiSlider value={ttsPitch} onChange={setTtsPitch} min={0} max={100} label="TTS 音调" /></div>
                <span style={{ fontSize: 11, color: 'var(--text-secondary)', minWidth: 30, textAlign: 'right' }}>{ttsPitch}</span>
              </div>
              <div className="tts-row">
                <label>音量</label>
                <div style={{ flex: 1, display: 'flex', alignItems: 'center' }}><UiSlider value={ttsVolume} onChange={setTtsVolume} min={0} max={100} label="TTS 音量" /></div>
                <span style={{ fontSize: 11, color: 'var(--text-secondary)', minWidth: 30, textAlign: 'right' }}>{ttsVolume}</span>
              </div>
            </div>
            <div style={{ marginTop: 12, fontSize: 12, color: 'var(--text-secondary)' }}>
              💡 TTS 播报不进入音乐队列，不影响当前播放<br />
              播报格式："[你的用户名]说：[你输入的文字]"
            </div>
            <button
              style={{ marginTop: 8, padding: '4px 10px', background: 'transparent', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 12 }}
              onClick={revokeTTSConsent}
            >
              撤回 TTS 数据使用同意
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
