import { create } from 'zustand'
import { devtools } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import type { Track, MusicSource } from '../types'
import {
  getBotStatus,
  getBotQueue,
  addToBotQueue,
  removeFromBotQueue,
  botPause,
  botResume,
  botPlayNow,
  botSetMode,
  botSetVolume,
  botSkip,
  botPrevious,
  botQueueClear,
  botTTS,
  recordTTSConsent,
  getTTSConsent,
  revokeTTSConsent as revokeTTSConsentApi,
  neteaseSearch,
  neteaseGetLyric,
  neteaseGetRecommend,
  neteaseGetPlaylists,
  neteaseGetPlaylistDetail,
  neteaseGetQRKey,
  neteaseGetQRCreate,
  neteaseGetQRCheck,
  neteaseGetLoginStatus,
  uploadAudio,
  getBotUploads,
  deleteUpload,
  apiGet,
  apiPost,
} from '@shared/api-core'

// N8（审查-2026-0930）TTS 音色真实化：
// 音色清单不再由客户端硬编码（旧默认值 zh-CN-XiaoxiaoNeural 是 Azure 命名，
// 与服务端 Sherpa-ONNX MeloTTS 引擎完全不匹配，属于虚标 UI）。
// 服务端 GET /api/v1/bots/tts/voices 返回引擎运行时探测的真实音色
//（sherpa NumSpeakers），客户端只展示该清单。
export interface TTSVoiceOption {
  id: string
  name: string
}

export interface TTSVoicesResponse {
  code: string
  data: {
    available: boolean
    engine: string
    model: string
    numSpeakers: number
    voices: TTSVoiceOption[] | null
  }
}

/**
 * 音色归一化（纯函数）：当前选中值仍在服务端清单中则保留，
 * 否则回落到清单第一项；清单为空（引擎不可用/未加载）返回空串，
 * 表示「未选择，使用引擎默认音色」。
 */
export function normalizeVoiceSelection(voices: TTSVoiceOption[], current: string): string {
  if (!voices || voices.length === 0) return ''
  if (voices.some((v) => v.id === current)) return current
  return voices[0].id
}

// 上传任务：上传中的占位条目（展示进度、支持取消）。成功/失败/取消时条目
// 一律立即移除——失败不残留 error 条（NJ-20），改经 onError 回调通知调用方
// （BotsPanel）toast 报错。内部保存 abort 函数以支持取消上传。
export interface UploadTask {
  id: string
  fileName: string
  progress: number
  status: 'uploading'
  abort: () => void
}

// ===== T11（审查-2026-0930）：共享文件夹音频导入 =====
// 服务端契约（ridgericetalk/server/internal/bots/handler.go SharedFolderAudio/SharedFolderImport）：
// - GET  /api/v1/bots/shared-folder/audio
//   → { code:'OK', data:{ items:[{id,name,path,size,mimeType}] } }
//   items = 共享文件夹（SharedFileEntry）中 mime_type 为 audio/* 的全部条目。
// - POST /api/v1/bots/shared-folder/import  body { filePath }（单文件一次调用）
//   → { code:'OK', data: BotUploadAudio }
//   导入语义：服务端校验 filePath 位于 {LocalDataPath}/shared 内（防路径穿越）后，
//   把文件复制到 uploads/audio/ 并写入 BotUploadAudio —— 即导入后进入 bot 曲库
//   （/api/v1/bots/uploads），与本地上传音频同库，可「加入队列」播放。
//   错误：400 filePath 缺失/是目录；403 路径不在共享文件夹内；404 文件不存在。
export interface SharedFolderAudioItem {
  id: string
  name: string
  path: string
  size: number
  mimeType: string
}

export interface SharedFolderImportFailure {
  name: string
  reason: string
}

export interface SharedFolderImportResult {
  total: number
  succeeded: number
  failed: SharedFolderImportFailure[]
}

/** 勾选切换（纯函数）：按 path 唯一标识，已选则移除、未选则加入，不改变其余顺序。 */
export function toggleSharedFolderSelection(selected: string[], path: string): string[] {
  if (selected.includes(path)) return selected.filter((p) => p !== path)
  return [...selected, path]
}

/** 单条导入错误 → 用户可读中文原因（服务端错误码见 handler/service 契约）。 */
export function describeSharedFolderImportError(err: unknown): string {
  const e = err as { code?: string; message?: string } | undefined
  switch (e?.code) {
    case 'NOT_FOUND':
      return '文件不存在，可能已被移动或删除'
    case 'FORBIDDEN':
      return '文件路径不在共享文件夹内，已拒绝导入'
    case 'BAD_REQUEST':
      return '无效的文件路径'
    default:
      return e?.message || '未知错误'
  }
}

/** 汇总批量导入结果（纯函数）：成功数 = 总数 − 失败数（服务端为单文件接口，客户端逐个调用）。 */
export function buildSharedFolderImportSummary(
  files: readonly { name: string }[],
  failures: readonly SharedFolderImportFailure[],
): SharedFolderImportResult {
  return {
    total: files.length,
    succeeded: files.length - failures.length,
    failed: [...failures],
  }
}

/** 结果反馈文案（纯函数）：成功 N 个 / 失败 N 个；空选择单列。 */
export function formatSharedFolderImportToast(result: SharedFolderImportResult): string {
  if (result.total === 0) return '未选择任何文件'
  if (result.failed.length === 0) return `成功导入 ${result.succeeded} 个文件`
  if (result.succeeded === 0) return `导入失败（${result.failed.length} 个文件全部失败）`
  return `成功导入 ${result.succeeded} 个，失败 ${result.failed.length} 个`
}

export interface BotStatusPatch {
  playing?: boolean
  paused?: boolean
  currentTime?: number
  currentTrack?: Track | null
  volume?: number
  playMode?: BotState['playMode']
}

function tracksEqual(a: Track | null, b: Track | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const aRecord = a as unknown as Record<string, unknown>
  const bRecord = b as unknown as Record<string, unknown>
  const keys = new Set([...Object.keys(aRecord), ...Object.keys(bRecord)])
  for (const key of keys) {
    if (aRecord[key] !== bRecord[key]) return false
  }
  return true
}

export interface BotState {
  currentTrack: Track | null
  botPlaying: boolean
  botPaused: boolean
  currentTime: number
  botQueue: Track[]
  botChannelId: string
  botSourceTab: MusicSource
  botFeatureTab: 'search' | 'daily' | 'playlist' | 'profile'
  playMode: 'order' | 'random' | 'repeat-one' | 'repeat-all'
  queueExpanded: boolean
  neteaseSearchQuery: string
  neteaseSearchResults: any[]
  neteaseSearching: boolean
  neteaseRecommend: any[]
  neteasePlaylists: any[]
  neteasePlaylistDetail: any | null
  neteaseQRKey: string
  neteaseQRImg: string
  neteaseLoginStatus: 'waiting' | 'scanning' | 'success' | 'expired'
  neteaseUser: any | null
  lyricLines: { time: number; text: string }[]
  ttsText: string
  // 当前选中音色（服务端 voices 清单中的 id）；空串 = 未选择，用引擎默认
  ttsVoice: string
  // N8：服务端 TTS 引擎真实音色清单（GET /bots/tts/voices），UI 唯一数据源
  ttsVoices: TTSVoiceOption[]
  // 音色清单加载状态：null=未加载/加载失败（显示引擎默认音色），
  // false=引擎明确不可用，true=引擎就绪
  ttsVoicesAvailable: boolean | null
  ttsSpeed: number
  ttsPitch: number
  ttsVolume: number
  uploadedAudios: any[]
  // 上传任务：上传中的占位条目；成功/失败/取消时立即移除（NJ-20 不残留失败条）
  uploadTasks: UploadTask[]
  // T11：共享文件夹音频导入（服务端 GET/POST /api/v1/bots/shared-folder/*）
  sharedFolderAudio: SharedFolderAudioItem[]
  sharedFolderLoading: boolean
  sharedFolderImporting: boolean
  // 最近一次批量导入结果（成功 N / 失败清单）；null = 无待展示结果
  sharedFolderImportResult: SharedFolderImportResult | null
  volume: number
  // TTS consent 状态：以后端为权威（参考 Mattermost Preferences API），
  // 取代 localStorage 读取，避免共享设备跨用户持久化问题。
  // null = 加载中；true = 已同意；false = 未同意
  hasTtsConsent: boolean | null
}

export interface BotActions {
  fetchBotStatus: (channelId: string) => Promise<void>
  applyBotStatus: (status: BotStatusPatch) => void
  fetchBotQueue: (channelId: string) => Promise<void>
  playTrack: (track: Track) => Promise<void>
  addToQueue: (channelId: string, track: Track) => Promise<void>
  removeFromQueue: (id: string) => Promise<void>
  handlePrevTrack: () => void
  handleNextTrack: () => void
  togglePlayPause: () => Promise<void>
  setPlayMode: (mode: BotState['playMode']) => Promise<void>
  setQueueExpanded: (expanded: boolean) => void
  setBotSourceTab: (tab: MusicSource) => void
  setBotFeatureTab: (tab: BotState['botFeatureTab']) => void
  setBotChannelId: (id: string) => void
  searchNetease: (query: string) => Promise<void>
  fetchNeteaseRecommend: () => Promise<void>
  fetchNeteasePlaylists: (uid: string) => Promise<void>
  fetchPlaylistDetail: (id: string) => Promise<void>
  startNeteaseQRLogin: () => Promise<void>
  checkNeteaseQRStatus: () => Promise<void>
  parseLyric: (raw: string) => { time: number; text: string }[]
  setTtsText: (text: string) => void
  setTtsVoice: (voice: string) => void
  fetchTTSVoices: () => Promise<void>
  setTtsSpeed: (speed: number) => void
  setTtsPitch: (pitch: number) => void
  setTtsVolume: (volume: number) => void
  sendTTS: (channelId?: string) => Promise<void>
  /**
   * U20：记录并落库 TTS 声纹同意（recordTTSConsent + hasTtsConsent=true）。
   * 同意的「询问用户」交互上移到调用组件（BotsPanel handleSendTTS 经 confirmDialog），
   * store 不操作 UI——本 action 只负责「用户已同意后的状态落库」。
   * NJ-27：落库失败（登录过期/网络异常）原样抛出，由调用方给用户可见反馈；
   * 不再静默吞错（旧实现静默导致「点同意后无任何反馈」且 sendTTS 必然再抛
   * BOT_TTS_CONSENT_REQUIRED，形成「同意→失败→再询问」死循环）。
   */
  grantTTSConsent: () => Promise<void>
  fetchTTSConsent: () => Promise<void>
  revokeTTSConsent: () => Promise<void>
  fetchUploads: () => Promise<void>
  /**
   * 启动本地上传。占位条目仅在上传期间存在：成功/失败/取消时立即移除。
   * NJ-20：失败不再置 error 态驻留列表（旧残条逻辑已清除），改为回调
   * onError(错误消息)，由调用方（BotsPanel）复用面板 toast 机制报错。
   * 返回任务 id（可用于 cancelUpload）。
   */
  startUpload: (file: File, onError?: (message: string) => void) => string
  cancelUpload: (taskId: string) => void
  deleteAudioUpload: (id: string) => Promise<void>
  // T11：共享文件夹音频导入
  fetchSharedFolderAudio: () => Promise<void>
  importSharedFolderAudio: (files: SharedFolderAudioItem[]) => Promise<SharedFolderImportResult>
  resetSharedFolderImport: () => void
  setCurrentTime: (time: number) => void
  setVolume: (volume: number) => Promise<void>
}

export type BotStore = BotState & BotActions

export const useBotStore = create<BotStore>()(
  devtools(
    immer((set, get) => ({
      currentTrack: null,
      botPlaying: false,
      botPaused: false,
      currentTime: 0,
      botQueue: [],
      botChannelId: 'default',
      botSourceTab: 'netease',
      botFeatureTab: 'search',
      playMode: 'order',
      queueExpanded: false,
      neteaseSearchQuery: '',
      neteaseSearchResults: [],
      neteaseSearching: false,
      neteaseRecommend: [],
      neteasePlaylists: [],
      neteasePlaylistDetail: null,
      neteaseQRKey: '',
      neteaseQRImg: '',
      neteaseLoginStatus: 'waiting',
      neteaseUser: null,
      lyricLines: [],
      ttsText: '',
      // N8：不再硬编码 Azure 音色名，初始为空（引擎默认音色），
      // 由 fetchTTSVoices 从服务端真实清单中归一化
      ttsVoice: '',
      ttsVoices: [],
      ttsVoicesAvailable: null,
      ttsSpeed: 0,
      ttsPitch: 0,
      ttsVolume: 0,
      uploadedAudios: [],
      uploadTasks: [],
      // T11：共享文件夹导入初始态（未加载清单 / 无导入结果）
      sharedFolderAudio: [],
      sharedFolderLoading: false,
      sharedFolderImporting: false,
      sharedFolderImportResult: null,
      volume: Number(localStorage.getItem('rrt_bot_volume') || '80'),
      // TTS consent 初始 null（加载中），由 fetchTTSConsent 异步填充
      hasTtsConsent: null,

      applyBotStatus: (status) => {
        set((s) => {
          let trackChanged = false
          if (typeof status.playing === 'boolean') s.botPlaying = status.playing
          if (typeof status.paused === 'boolean') s.botPaused = status.paused

          if ('currentTrack' in status) {
            if (status.currentTrack === null) {
              s.currentTrack = null
              s.currentTime = 0
            } else if (status.currentTrack?.id) {
              const incoming = status.currentTrack
              const nextTrack = !incoming.cover && s.currentTrack?.cover
                ? { ...incoming, cover: s.currentTrack.cover }
                : incoming
              trackChanged = s.currentTrack?.id !== nextTrack.id
              if (!tracksEqual(s.currentTrack, nextTrack)) s.currentTrack = nextTrack
              if (trackChanged) s.currentTime = 0
            }
          }

          if (status.currentTrack !== null && typeof status.currentTime === 'number') {
            s.currentTime = status.currentTime
          }
          if (typeof status.volume === 'number') s.volume = status.volume
          if (status.playMode) s.playMode = status.playMode
        }, false, 'bot/status/apply')
      },

      fetchBotStatus: async (channelId) => {
        try {
          const res = (await getBotStatus(channelId)) as any
          if (res?.data) get().applyBotStatus(res.data)
        } catch {}
      },

      fetchBotQueue: async (channelId) => {
        try {
          const res = (await getBotQueue(channelId)) as any
          if (res?.data?.items) {
            set((s) => { s.botQueue = res.data.items }, false, 'bot/queue')
          }
        } catch {}
      },

      playTrack: async (track) => {
        const channelId = get().botChannelId
        if (channelId) {
          await botPlayNow(track.id, channelId)
        }
        set((s) => {
          s.currentTrack = track
          s.botPlaying = true
          s.botPaused = false
        }, false, 'bot/play')
        try {
          const lyricRes = await neteaseGetLyric(track.id).catch(() => ({ lrc: { lyric: '' } }))
          const rawLyric = (lyricRes as any)?.lrc?.lyric || ''
          set((s) => {
            s.lyricLines = get().parseLyric(rawLyric)
          }, false, 'bot/lyric')
        } catch {}
      },

      addToQueue: async (channelId, track) => {
        await addToBotQueue(channelId, track.title, track.artist, track.duration, track.source, track.id, track.cover, track.album)
        await get().fetchBotQueue(channelId)
      },

      removeFromQueue: async (id) => {
        await removeFromBotQueue(id)
        await get().fetchBotQueue(get().botChannelId)
      },

      handlePrevTrack: async () => {
        const { botChannelId } = get()
        if (!botChannelId) return
        try {
          await botPrevious(botChannelId)
        } catch (e) {
          console.error('bot previous error:', e)
        }
      },

      handleNextTrack: async () => {
        const { botChannelId } = get()
        if (!botChannelId) return
        try {
          await botSkip(botChannelId)
        } catch (e) {
          console.error('bot skip error:', e)
        }
      },

      togglePlayPause: async () => {
        const channelId = get().botChannelId
        if (!channelId) return
        try {
          // 先拉权威状态：即使漏收 bot_state_update，也不会依据旧布尔值发送错误命令。
          await get().fetchBotStatus(channelId)
          const latest = get()
          if (latest.botPaused) {
            await botResume(channelId)
          } else if (latest.botPlaying) {
            await botPause(channelId)
          } else if (latest.currentTrack?.id) {
            await botPlayNow(latest.currentTrack.id, channelId)
          } else {
            return
          }
          await get().fetchBotStatus(channelId)
        } catch (e) {
          console.error('bot play/pause error:', e)
        }
      },

      setPlayMode: async (mode) => {
        const channelId = get().botChannelId
        if (channelId) {
          await botSetMode(mode, channelId)
        }
        set((s) => { s.playMode = mode }, false, 'bot/playMode')
      },

      setQueueExpanded: (expanded) => {
        set((s) => { s.queueExpanded = expanded }, false, 'bot/queueExpanded')
      },

      setBotSourceTab: (tab) => {
        set((s) => { s.botSourceTab = tab }, false, 'bot/sourceTab')
      },

      setBotFeatureTab: (tab) => {
        set((s) => { s.botFeatureTab = tab }, false, 'bot/featureTab')
      },

      setBotChannelId: (id) => {
        set((s) => { s.botChannelId = id }, false, 'bot/channelId')
      },

      searchNetease: async (query) => {
        if (!query.trim()) return
        set((s) => { s.neteaseSearching = true }, false, 'bot/search/start')
        try {
          const res = (await neteaseSearch(query.trim())) as any
          const songs = res?.result?.songs || []
          set((s) => {
            s.neteaseSearchResults = songs.map((song: any) => ({
              id: String(song.id),
              title: song.name,
              artist: (song.ar || []).map((a: any) => a.name).join(' / '),
              album: song.al?.name || '',
              duration: Math.floor((song.dt || 0) / 1000),
              cover: song.al?.picUrl || '',
            }))
            s.neteaseSearching = false
          }, false, 'bot/search/success')
        } catch (error) {
          set((s) => {
            s.neteaseSearching = false
            s.neteaseSearchResults = []
          }, false, 'bot/search/error')
          throw error
        }
      },

      fetchNeteaseRecommend: async () => {
        try {
          const res = (await neteaseGetRecommend()) as any
          set((s) => { s.neteaseRecommend = res?.data?.dailySongs || [] }, false, 'bot/recommend')
        } catch {}
      },

      fetchNeteasePlaylists: async (uid) => {
        try {
          const res = (await neteaseGetPlaylists(uid)) as any
          set((s) => { s.neteasePlaylists = res?.playlist || [] }, false, 'bot/playlists')
        } catch {}
      },

      fetchPlaylistDetail: async (id) => {
        try {
          const res = (await neteaseGetPlaylistDetail(id)) as any
          set((s) => { s.neteasePlaylistDetail = res?.playlist }, false, 'bot/playlistDetail')
        } catch {}
      },

      startNeteaseQRLogin: async () => {
        try {
          const keyRes = (await neteaseGetQRKey()) as any
          const key = keyRes?.data?.unikey
          if (!key) return
          const qrRes = (await neteaseGetQRCreate(key)) as any
          set((s) => {
            s.neteaseQRKey = key
            s.neteaseQRImg = qrRes?.data?.qrimg || ''
            s.neteaseLoginStatus = 'waiting'
          }, false, 'bot/qr/start')
        } catch {}
      },

      checkNeteaseQRStatus: async () => {
        const key = get().neteaseQRKey
        if (!key || get().neteaseLoginStatus === 'success') return
        try {
          const res = (await neteaseGetQRCheck(key)) as any
          if (res?.code === 803) {
            set((s) => { s.neteaseLoginStatus = 'success' }, false, 'bot/qr/success')
            const statusRes = (await neteaseGetLoginStatus()) as any
            if (statusRes?.data?.profile) {
              set((s) => { s.neteaseUser = statusRes.data.profile }, false, 'bot/qr/user')
            }
          } else if (res?.code === 802) {
            set((s) => { s.neteaseLoginStatus = 'scanning' }, false, 'bot/qr/scanning')
          } else if (res?.code === 800) {
            set((s) => { s.neteaseLoginStatus = 'expired' }, false, 'bot/qr/expired')
          }
        } catch {}
      },

      parseLyric: (raw) => {
        const lines: { time: number; text: string }[] = []
        raw.split('\n').forEach((line) => {
          // Support [mm:ss.xx], [mm:ss.xxx], [mm:ss]
          const m = line.match(/^\[(\d{2}):(\d{2})(?:\.(\d{2,3}))?\](.*)$/)
          if (m) {
            const ms = m[3] ? parseInt(m[3].padEnd(3, '0')) / 1000 : 0
            const time = parseInt(m[1]) * 60 + parseInt(m[2]) + ms
            lines.push({ time, text: m[4].trim() })
          }
        })
        return lines
      },

      setTtsText: (text) => {
        set((s) => { s.ttsText = text }, false, 'bot/ttsText')
      },

      setTtsVoice: (voice) => {
        set((s) => { s.ttsVoice = voice }, false, 'bot/ttsVoice')
      },

      // N8：从服务端拉取 TTS 引擎真实音色清单（Sherpa-ONNX 运行时探测）。
      // 失败（网络异常/旧服务端无此接口）保持空清单 + available=null，
      // UI 显示「使用引擎默认音色」，不阻断 TTS 功能。
      fetchTTSVoices: async () => {
        try {
          const res = (await apiGet<TTSVoicesResponse>('/api/v1/bots/tts/voices')) as TTSVoicesResponse
          const voices = Array.isArray(res?.data?.voices) ? res.data.voices : []
          set((s) => {
            s.ttsVoices = voices
            s.ttsVoicesAvailable = res?.data?.available === true
            s.ttsVoice = normalizeVoiceSelection(voices, s.ttsVoice)
          }, false, 'bot/ttsVoicesFetched')
        } catch (e) {
          console.error('Failed to fetch TTS voices:', e)
          set((s) => {
            s.ttsVoices = []
            s.ttsVoicesAvailable = null
            s.ttsVoice = ''
          }, false, 'bot/ttsVoicesFetchFailed')
        }
      },

      setTtsSpeed: (speed) => {
        set((s) => { s.ttsSpeed = speed }, false, 'bot/ttsSpeed')
      },

      setTtsPitch: (pitch) => {
        set((s) => { s.ttsPitch = pitch }, false, 'bot/ttsPitch')
      },

      setTtsVolume: (volume) => {
        set((s) => { s.ttsVolume = volume }, false, 'bot/ttsVolume')
      },

      // U20：同意询问的 UI 交互（原两处 window.confirm）已上移到 BotsPanel.handleSendTTS
      //（confirmDialog），store 只保留纯数据流：
      //   * hasTtsConsent === null（consent 加载中）→ 抛 BOT_TTS_CONSENT_LOADING，
      //     由调用方给用户可见反馈（NJ-27：不再静默 return 吞掉点击）；
      //   * hasTtsConsent === false → 抛 BOT_TTS_CONSENT_REQUIRED，由调用方
      //     （组件先 confirm 再 grantTTSConsent 后重试）兜底处理服务端权威拒绝。
      sendTTS: async (channelId) => {
        const text = get().ttsText
        if (!text.trim()) return
        // consent 加载中：不再静默吞点击（NJ-27），抛出由调用方 toast 反馈
        if (get().hasTtsConsent === null) {
          const loadingErr = new Error('TTS 授权状态加载中，请稍后重试') as Error & { code?: string }
          loadingErr.code = 'BOT_TTS_CONSENT_LOADING'
          throw loadingErr
        }
        if (!get().hasTtsConsent) {
          const err = new Error('TTS 文字播报需要先同意声纹数据使用条款') as Error & { code?: string }
          err.code = 'BOT_TTS_CONSENT_REQUIRED'
          throw err
        }
        const { ttsVoice, ttsSpeed, ttsPitch, ttsVolume } = get()
        // voice 为空 = 使用引擎默认音色，不发该字段（服务端按 sid=0 处理）
        const voiceParam = ttsVoice || undefined
        try {
          await botTTS(text.trim(), channelId, voiceParam, ttsSpeed, ttsPitch, ttsVolume)
        } catch (e) {
          // 失败保留 ttsText 供重试；服务端权威拒绝（consent 过期）同样原样抛出由组件处理
          throw e
        }
        set((s) => { s.ttsText = '' }, false, 'bot/ttsSent')
      },

      // NJ-27：落库失败不再静默（旧实现 catch 后只 console.error，调用方拿不到
      // 失败信号，用户点「同意」后无任何反馈且发送必然再失败）。失败原样抛出，
      // 由调用方（BotsPanel.handleSendTTS）toast 反馈并终止同意循环。
      grantTTSConsent: async () => {
        await recordTTSConsent()
        set((s) => { s.hasTtsConsent = true }, false, 'bot/ttsConsentGranted')
      },

      fetchTTSConsent: async () => {
        try {
          const res = (await getTTSConsent()) as any
          set((s) => { s.hasTtsConsent = res?.data?.consented === true }, false, 'bot/ttsConsentFetched')
        } catch (e) {
          console.error('Failed to fetch TTS consent:', e)
          // 拉取失败默认为未同意（保守策略）
          set((s) => { s.hasTtsConsent = false }, false, 'bot/ttsConsentFetchFailed')
        }
      },

      revokeTTSConsent: async () => {
        try {
          await revokeTTSConsentApi()
        } catch (e) {
          console.error('Failed to revoke TTS consent:', e)
        }
        set((s) => { s.hasTtsConsent = false }, false, 'bot/ttsConsentRevoked')
      },

      fetchUploads: async () => {
        try {
          const res = (await getBotUploads()) as any
          set((s) => { s.uploadedAudios = res?.data?.items || [] }, false, 'bot/uploads')
        } catch {}
      },

      startUpload: (file, onError) => {
        const taskId = `${Date.now()}-${Math.random().toString(36).slice(2)}`
        const controller = new AbortController()

        const task: UploadTask = {
          id: taskId,
          fileName: file.name,
          progress: 0,
          status: 'uploading',
          abort: () => {
            controller.abort()
            set((s) => { s.uploadTasks = s.uploadTasks.filter(t => t.id !== taskId) }, false, 'bot/upload/cancel')
          },
        }

        set((s) => { s.uploadTasks = [task, ...s.uploadTasks] }, false, 'bot/upload/start')

        uploadAudio(
          file,
          (loaded, total) => {
            const percent = total > 0 ? Math.round((loaded / total) * 100) : 0
            set((s) => {
              const t = s.uploadTasks.find(x => x.id === taskId)
              if (t) t.progress = percent
            }, false, 'bot/upload/progress')
          },
          controller.signal
        ).then(async () => {
          await get().fetchUploads()
          set((s) => { s.uploadTasks = s.uploadTasks.filter(t => t.id !== taskId) }, false, 'bot/upload/success')
        }).catch((err: any) => {
          if (err?.message === '上传已取消' || controller.signal.aborted) {
            // abort() 中已移除
          } else {
            // NJ-20：失败立即移除条目并回调报错——旧实现置 error 态驻留列表
            // （先与后续成功条目并存，后改为 8 秒自动清除仍有窗口期）且用户无
            // 失败感知；现交由调用方（BotsPanel）toast 明确报错。
            set((s) => { s.uploadTasks = s.uploadTasks.filter(t => t.id !== taskId) }, false, 'bot/upload/error')
            onError?.(err?.message || '上传失败，请稍后重试')
          }
        })

        return taskId
      },

      cancelUpload: (taskId) => {
        const task = get().uploadTasks.find(t => t.id === taskId)
        task?.abort()
      },

      deleteAudioUpload: async (id) => {
        await deleteUpload(id)
        await get().fetchUploads()
      },

      // T11：拉取共享文件夹中可导入的音频清单。
      // 失败时抛出（由 UI toast 提示），并清空清单回到空态。
      fetchSharedFolderAudio: async () => {
        set((s) => { s.sharedFolderLoading = true }, false, 'bot/sharedFolder/start')
        try {
          const res = (await apiGet<{ code: string; data: { items: SharedFolderAudioItem[] } }>('/api/v1/bots/shared-folder/audio')) as any
          const items = Array.isArray(res?.data?.items) ? res.data.items : []
          set((s) => {
            s.sharedFolderAudio = items
            s.sharedFolderLoading = false
          }, false, 'bot/sharedFolder/success')
        } catch (e) {
          console.error('Failed to fetch shared folder audio:', e)
          set((s) => {
            s.sharedFolderAudio = []
            s.sharedFolderLoading = false
          }, false, 'bot/sharedFolder/error')
          throw e
        }
      },

      // T11：批量导入（服务端为单文件接口，逐个调用后聚合结果）。
      // 不抛异常：单文件失败仅记录原因；有成功则刷新曲库（导入产物在 /bots/uploads）。
      importSharedFolderAudio: async (files) => {
        if (!files.length) return buildSharedFolderImportSummary([], [])
        set((s) => { s.sharedFolderImporting = true }, false, 'bot/sharedFolderImport/start')
        const failures: SharedFolderImportFailure[] = []
        for (const file of files) {
          try {
            await apiPost('/api/v1/bots/shared-folder/import', { filePath: file.path })
          } catch (err) {
            failures.push({ name: file.name, reason: describeSharedFolderImportError(err) })
          }
        }
        const result = buildSharedFolderImportSummary(files, failures)
        set((s) => {
          s.sharedFolderImporting = false
          s.sharedFolderImportResult = result
        }, false, 'bot/sharedFolderImport/done')
        if (result.succeeded > 0) {
          await get().fetchUploads()
        }
        return result
      },

      resetSharedFolderImport: () => {
        set((s) => { s.sharedFolderImportResult = null }, false, 'bot/sharedFolderImport/reset')
      },

      setCurrentTime: (time) => {
        set((s) => { s.currentTime = time }, false, 'bot/currentTime')
      },

      setVolume: async (v) => {
        const channelId = get().botChannelId
        if (channelId) {
          await botSetVolume(v, channelId)
        }
        set((s) => { s.volume = v }, false, 'bot/volume')
        localStorage.setItem('rrt_bot_volume', String(v))
      },
    })),
    { name: 'BotStore' }
  )
)
