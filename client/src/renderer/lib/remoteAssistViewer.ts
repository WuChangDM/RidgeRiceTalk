// 远程协助「画面回传」——控制端轻量 viewer（DES-2026-0912-07 §3.3 接线 2）。
//
// 现状：控制端此前是**盲操作**——voiceStore 里「加入 LiveKit 房间并订阅画面」的
// 唯一路径是 joinVoice（语音频道场景），远程协助不要求双方在语音频道内，因此
// 控制端没有任何现成的订阅路径。这里新建一个**独立于 voiceStore 主房间**的
// 轻量 LiveKit 连接：只订阅、绝不发布，不写 voiceStore 状态，从而不污染语音
// 参与者列表、不触发进出音效。
//
// 订阅身份复用 `{uid}:share` 虚身份：服务端 validateVirtualIdentity 只放行
// 「本人」与「本人 + :share」，webhook 的 isVirtualIdentity 会把它过滤掉
// （不写参与者表、不触发出入音效）。控制端只订阅不发布，因此不会触发
// track_published 的 is_screen_sharing 归一化，无共享状态副作用。
//
// 双轨过滤：被控端原生模块固定发布 screen-quality(2560×1440) + screen-smooth
// (1280×720) 两条 PreEncoded 轨（publish.rs:81-82），查看端只订阅当前模式的一条，
// 另一条 setSubscribed(false) 省带宽（语义与 voiceStore:1412-1420 一致）。

import { Room, RoomEvent, Track as LkTrack } from 'livekit-client'
import { getApiBase, getVoiceToken } from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { useServerStore } from '@stores/server/serverStore'

export type AssistViewMode = 'quality' | 'smooth'

export const ASSIST_QUALITY_TRACK = 'screen-quality'
export const ASSIST_SMOOTH_TRACK = 'screen-smooth'

export function wantedTrackName(mode: AssistViewMode): string {
  return mode === 'smooth' ? ASSIST_SMOOTH_TRACK : ASSIST_QUALITY_TRACK
}

/** 原生模块双轨才有 trackName；Chromium 单轨共享无 trackName（放行）。 */
export function isDualModeTrack(trackName: string): boolean {
  return trackName === ASSIST_QUALITY_TRACK || trackName === ASSIST_SMOOTH_TRACK
}

/**
 * LiveKit URL 重写（localhost 兜底）。
 *
 * 与 voiceStore 中的同名私有实现保持一致：服务端未配置 RRT_LIVEKIT_URL 时
 * cfg 默认 `ws://localhost:7880`，需要按当前服务端 host 与项目约定端口 50101
 * 重写，否则远端机器会去连自己的 localhost。
 * （注：voiceStore 内那份是私有的，本次未改动它；两处逻辑如需统一可后续单独处理。）
 */
export function rewriteAssistLiveKitUrl(livekitUrl: string): string {
  if (!livekitUrl) return livekitUrl
  if (!/^wss?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(livekitUrl)) return livekitUrl
  try {
    const apiBase = getApiBase()
    if (!apiBase) return livekitUrl
    const apiHost = new URL(apiBase).hostname
    if (!apiHost || apiHost === 'localhost' || apiHost === '127.0.0.1') return livekitUrl
    return livekitUrl.replace(/(localhost|127\.0\.0\.1)/i, apiHost).replace(/:7880\b/, ':50101')
  } catch {
    return livekitUrl
  }
}

export interface AssistViewerToken {
  token: string
  url: string
  room: string
}

/** 注入点（仅单测使用；运行时全部走真实实现）。 */
export interface RemoteAssistViewerDeps {
  createRoom?: () => Room
  fetchToken?: (channelId: string, identity: string) => Promise<AssistViewerToken>
  currentUserId?: () => string | undefined
}

export interface AssistViewerConnectResult {
  ok: boolean
  reason?: string
}

function assistLog(msg: string): void {
  try {
    ;(window as any).electronAPI?.nativeScreenshare?.rendererLog?.('[assist-viewer] ' + msg)
  } catch {
    // 诊断日志失败不影响主流程
  }
}

/**
 * 轻量订阅端。生命周期由 RemoteAssistPanel 管理：
 *   connect(session.channelId) → attach(<video>) → （被控端停止/会话结束）disconnect()
 */
export class RemoteAssistViewer {
  private room: Room | null = null
  private videoEl: HTMLVideoElement | null = null
  private track: any = null
  private activeTrackName = ''
  private mode: AssistViewMode = 'quality'
  private connected = false
  private deps: RemoteAssistViewerDeps

  constructor(opts?: { mode?: AssistViewMode; deps?: RemoteAssistViewerDeps }) {
    if (opts?.mode) this.mode = opts.mode
    this.deps = opts?.deps || {}
  }

  isConnected(): boolean {
    return this.connected
  }

  getRoom(): Room | null {
    return this.room
  }

  getMode(): AssistViewMode {
    return this.mode
  }

  /** 当前已挂载的轨道名（无轨道时为 null）——用于测试与排障。 */
  getActiveTrackName(): string | null {
    return this.track ? this.activeTrackName || null : null
  }

  /** 面板挂载/卸载 <video> 元素时调用。 */
  attach(el: HTMLVideoElement | null): void {
    if (this.videoEl === el) return
    this.detachFromVideo()
    this.videoEl = el
    this.applyToVideo()
  }

  /**
   * 加入画面房间并开始订阅。失败不抛异常（控制通道必须继续可用）——
   * 与 §5.5「探针失败降级为盲操作，不阻断会话」同一原则。
   */
  async connect(channelId: string): Promise<AssistViewerConnectResult> {
    if (!channelId) return { ok: false, reason: '缺少会话频道 ID' }
    // 幂等：重连前先拆干净，避免旧连接悬挂
    this.disconnect()

    const uid = (this.deps.currentUserId || (() => useAuthStore.getState().user?.id))()
    if (!uid) return { ok: false, reason: '未登录' }
    const identity = `${uid}:share`

    let tok: AssistViewerToken
    try {
      tok = await (this.deps.fetchToken
        ? this.deps.fetchToken(channelId, identity)
        : defaultFetchToken(channelId, identity))
    } catch (e: any) {
      assistLog('token EXCEPTION ' + String(e?.message || e))
      return { ok: false, reason: e?.message || '画面订阅 token 获取失败' }
    }
    if (!tok?.token) return { ok: false, reason: '画面订阅 token 获取失败' }

    const room = this.deps.createRoom
      ? this.deps.createRoom()
      : new Room({ adaptiveStream: false, dynacast: false })

    this.room = room
    this.connected = false

    room.on(RoomEvent.TrackSubscribed, this.onTrackSubscribed)
    room.on(RoomEvent.TrackUnsubscribed, this.onTrackUnsubscribed)
    room.on(RoomEvent.TrackPublished, this.onTrackPublished)
    room.on(RoomEvent.Disconnected, this.onDisconnected)

    try {
      await room.connect(rewriteAssistLiveKitUrl(tok.url), tok.token)
    } catch (e: any) {
      assistLog('connect FAILED ' + String(e?.message || e))
      this.disconnect()
      return { ok: false, reason: e?.message || '连接画面房间失败' }
    }

    this.connected = true
    assistLog('connect OK room=' + String(tok.room) + ' identity=' + identity)
    // C3 同 voiceStore：入房时双轨可能已发布（TrackSubscribed 不再触发），
    // 对已存在的双轨按当前模式同步订阅状态。
    this.syncSubscriptions()
    return { ok: true }
  }

  /** 切换画质/流畅：退订非当前轨、订阅当前轨（复用已建立的连接，不重连）。 */
  setMode(mode: AssistViewMode): void {
    if (this.mode === mode) return
    this.mode = mode
    if (!this.connected) return
    // 当前挂着的若已不是目标轨，先摘掉，等 TrackSubscribed 到达再挂
    if (this.activeTrackName && this.activeTrackName !== wantedTrackName(mode)) {
      this.clearTrack()
    }
    this.syncSubscriptions()
  }

  /** 拆除订阅：停止监听、摘掉轨道、断开房间（幂等，可重复调用）。 */
  disconnect(): void {
    const room: any = this.room
    this.room = null
    this.connected = false
    this.clearTrack()
    if (!room) return
    try {
      if (typeof room.off === 'function') {
        room.off(RoomEvent.TrackSubscribed, this.onTrackSubscribed)
        room.off(RoomEvent.TrackUnsubscribed, this.onTrackUnsubscribed)
        room.off(RoomEvent.TrackPublished, this.onTrackPublished)
        room.off(RoomEvent.Disconnected, this.onDisconnected)
      }
    } catch {
      // 事件解绑失败不阻断断开
    }
    try {
      room.disconnect?.()
    } catch {
      // 断开异常不外抛：面板的终止路径必须继续走完
    }
  }

  // ───── 内部 ─────

  private onTrackSubscribed = (track: any, publication: any) => {
    if (!track || track.kind !== LkTrack.Kind.Video) return
    if (publication?.source !== LkTrack.Source.ScreenShare) return
    const trackName: string = publication?.trackName || ''
    if (isDualModeTrack(trackName) && trackName !== wantedTrackName(this.mode)) {
      // 非当前模式的另一条轨：退订省带宽，留待 setMode 切回
      try {
        publication.setSubscribed?.(false)
      } catch {}
      return
    }
    this.setTrack(track, trackName)
  }

  private onTrackUnsubscribed = (track: any, publication: any) => {
    // 被控端停止回传 / 会话结束：LiveKit 会把已发布的轨撤下 →
    // 这里必须清掉本地轨道引用，否则 <video> 会定格在最后一帧。
    if (publication?.source && publication.source !== LkTrack.Source.ScreenShare) return
    if (this.track && (!track || track === this.track)) this.clearTrack()
  }

  private onTrackPublished = (publication: any) => {
    if (publication?.source !== LkTrack.Source.ScreenShare) return
    const trackName: string = publication?.trackName || ''
    if (!isDualModeTrack(trackName)) return
    if (trackName === wantedTrackName(this.mode)) return
    try {
      publication.setSubscribed?.(false)
    } catch {}
  }

  private onDisconnected = () => {
    this.connected = false
    this.clearTrack()
  }

  private syncSubscriptions(): void {
    const room: any = this.room
    if (!room) return
    const want = wantedTrackName(this.mode)
    try {
      const remotes = room.remoteParticipants?.values?.()
      if (!remotes) return
      for (const participant of remotes) {
        const pubs = participant?.getTrackPublications?.() || []
        for (const pub of pubs) {
          if (pub.source !== LkTrack.Source.ScreenShare) continue
          const trackName: string = pub.trackName || ''
          if (!isDualModeTrack(trackName)) continue
          try {
            pub.setSubscribed?.(trackName === want)
          } catch {}
        }
      }
    } catch {
      // 同步失败不致命：TrackSubscribed 到达时仍会按模式过滤
    }
  }

  private setTrack(track: any, trackName: string): void {
    if (this.track === track) {
      this.activeTrackName = trackName
      this.applyToVideo()
      return
    }
    this.clearTrack()
    this.track = track
    this.activeTrackName = trackName
    assistLog('attached track=' + trackName + ' el=' + (this.videoEl ? 'SET' : 'NULL'))
    this.applyToVideo()
  }

  private clearTrack(): void {
    const track = this.track
    this.track = null
    this.activeTrackName = ''
    this.detachFromVideo(track)
    if (track) {
      try {
        track.detach?.()
      } catch {}
    }
  }

  private detachFromVideo(track: any = this.track): void {
    const el = this.videoEl
    if (el) {
      try {
        el.srcObject = null
      } catch {
        // happy-dom / 旧实现可能不允许写入，忽略
      }
      try {
        if (track) track.detach?.(el)
      } catch {}
    }
  }

  private applyToVideo(): void {
    const el = this.videoEl
    const track = this.track
    if (!el) return
    if (!track) {
      try {
        el.srcObject = null
      } catch {}
      return
    }
    // 优先走 LiveKit 的 track.attach(el)：它是官方挂载入口，会登记 attachedElements
    // 并自行同步 <video>.srcObject（上游 attachToElement），使随后的 detach()、
    // 静音与自适应码率的元素跟踪都生效。只有 attach 没把 srcObject 填上时
    // （替身轨、或只暴露 mediaStreamTrack 的普通轨）才自行拼 MediaStream 兜底。
    try {
      track.attach?.(el)
    } catch {
      // attach 失败：退到下面的 srcObject 兜底
    }
    const mst = track.mediaStreamTrack
    if (!el.srcObject && mst) {
      try {
        el.srcObject = new MediaStream([mst])
      } catch {
        // happy-dom / 旧实现不允许写入 srcObject，忽略
      }
    }
    try {
      const p = el.play?.()
      if (p && typeof (p as any).catch === 'function') (p as any).catch(() => {})
    } catch {
      // play 不可用不影响挂载
    }
  }
}

async function defaultFetchToken(channelId: string, identity: string): Promise<AssistViewerToken> {
  const res: any = await getVoiceToken(channelId, identity)
  const serverInfo = useServerStore.getState().info
  return {
    token: res?.data?.token,
    url: res?.data?.livekitUrl || serverInfo?.livekitUrl,
    room: res?.data?.room || `rrt-room-${channelId}`,
  }
}
