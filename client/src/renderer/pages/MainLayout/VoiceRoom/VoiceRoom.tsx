import { useEffect, useRef, useCallback, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { Volume2, VolumeX, Monitor, X, Mic, MicOff, Headphones, HeadphoneOff, Maximize2, Minimize2, AlertTriangle } from 'lucide-react'
import { useChannelStore } from '@stores/channel/channelStore'
import { useVoiceStore, screenSharePresets } from '@stores/voice/voiceStore'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { participantDisplayName } from '@stores/types'
import { VolumeKey } from '@components/ui'
import { UserVolumeControl } from '@components/UserVolumeControl'
import VoiceDiagnoseDialog from '@components/VoiceDiagnoseDialog'
import { joinErrorText } from '@lib/voiceJoinErrors'
import { formatShareMeta, formatViewerCount, formatVideoPauseButton } from '@lib/screenshareLabels'
import SSAnnotateToolbar, { type SSAnnotateToolOption } from './SSAnnotateToolbar'
import {
  DEFAULT_ANNOTATE_COLOR,
  createAnnotateState, beginStroke, appendPoint, commitDraft,
  applyRemoteAnnotation, eraseAt, renderSegments, getVideoContentRect,
  pointerToNormalized, createStrokeSender, newSegId,
  type AnnotateState, type AnnotatePoint, type AnnotateSendMsg, type ContentRect,
} from '@lib/screenAnnotate'

export default function VoiceRoom() {
  const { channels, activeChannelId } = useChannelStore()
  const {
    voiceChannelId, isInVoiceRoom, status, muted, speakerMuted,
    participants, screenshareActive, screenshareWatching, screenshareSharing,
    screenshareOwnerInfo, screenShareQuality, screenshareFrameRate,
    screenShareAudio, screenShareSuppressVoice, screenshareViewerCount, screenshareMaxViewers,
    ssVolume, ssMuted, setScreenshareVolume, toggleScreenshareMute,
    setScreenshareWatching, setScreenshareVideoElement, fetchParticipants,
    applyScreenshareViewportPolicy, setScreensharePageHidden,
    screenshareVideoPaused, setScreenshareVideoPaused,
    screenShareSwitching, switchScreenshareProfile,
    joinError, joinVoice,
    // T-P41-03：native 视频帧通道（canvas 绘制路径）
    nativeVideoV2, nativeVideoActive, attachNativeVideo,
  } = useVoiceStore()
  const { user } = useAuthStore()
  const { members } = usePresenceStore()
  // 用 callback ref 绑定观看 video 元素：元素挂载/卸载时立即同步到 voiceStore，
  // 避免 useEffect([watching]) 在播放器尚未渲染完成时错过 attach（时序竞态导致
  // screenshareVideoEl 恒为 null → 观看自己/他人共享黑屏）。
  // A5-S2：同时本地保留引用，供标注层做视频内容区（letterbox）换算。
  const videoElRef = useRef<HTMLVideoElement | null>(null)
  const ssVideoRef = useCallback((el: HTMLVideoElement | null) => {
    videoElRef.current = el
    setScreenshareVideoElement(el)
  }, [setScreenshareVideoElement])
  // T-P41-03：native 视频绘制 canvas（callback ref 同模式，挂载/卸载即同步 store）。
  const ssNativeVideoRef = useCallback((el: HTMLCanvasElement | null) => {
    attachNativeVideo(el)
  }, [attachNativeVideo])
  const ssPlayerRef = useRef<HTMLDivElement>(null)
  const ssHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [ssControlsVisible, setSsControlsVisible] = useState(true)
  const [ssFullscreen, setSsFullscreen] = useState(false)
  // A3 按人音量：瓦片 hover 与滑条面板展开态（uid 级，保证同时最多一个展开）
  const [hoverUid, setHoverUid] = useState<string | null>(null)
  const [volumePanelUid, setVolumePanelUid] = useState<string | null>(null)
  // A4/N28：连接诊断弹窗（失败面板「连接诊断」按钮入口）
  const [diagnoseOpen, setDiagnoseOpen] = useState(false)

  // 全屏观看（FIX-2026-0808-04：对齐 Oopz/Kook 大屏观看体验）
  const toggleSsFullscreen = useCallback(() => {
    const el = ssPlayerRef.current
    if (!el) return
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {})
    } else {
      el.requestFullscreen().catch(() => {})
    }
  }, [])

  useEffect(() => {
    const handler = () => setSsFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', handler)
    return () => document.removeEventListener('fullscreenchange', handler)
  }, [])

  const channel = channels.find((c) => c.id === activeChannelId)
  // Use voice participants as primary data source, enrich with presence avatars
  const roomParticipants = voiceChannelId ? participants[voiceChannelId] || [] : []
  const enrichedParticipants = roomParticipants.map((p) => {
    const member = members.find((m) => m.userId === p.userId)
    return {
      ...p,
      avatarUrl: member?.avatarUrl || p.avatarUrl,
    }
  }).sort((a, b) => (a.userId === user?.id ? -1 : b.userId === user?.id ? 1 : 0))

  useEffect(() => {
    if (!voiceChannelId || !isInVoiceRoom) return
    const interval = setInterval(() => fetchParticipants(voiceChannelId), 5000)
    return () => clearInterval(interval)
  }, [voiceChannelId, isInVoiceRoom])

  const handleSsMouseMove = useCallback(() => {
    setSsControlsVisible(true)
    if (ssHideTimer.current) clearTimeout(ssHideTimer.current)
    ssHideTimer.current = setTimeout(() => setSsControlsVisible(false), 3000)
  }, [])

  useEffect(() => {
    return () => { if (ssHideTimer.current) clearTimeout(ssHideTimer.current) }
  }, [])

  // -----------------------------------------------------------------------
  // A5-S2（DES-20261001-01 §6.3）屏幕共享标注/画笔叠加层
  // -----------------------------------------------------------------------
  // 共享者判定：screenshareSharing 是本地发起共享的权威标志（只由 start/stop 维护）；
  // ownerInfo.userId===自己 作为回环轨路径的兜底（handleTrackSubscribed 也会写入自己）。
  const isSharer = screenshareSharing || (!!screenshareOwnerInfo && screenshareOwnerInfo.userId === user?.id)
  const annotateEnabled = screenshareActive && screenshareWatching
  // task-53：共享横幅/观看数文案统一走纯函数（共享端帧率未上报时显示「发送中」，不再出现 '--'）
  const shareMeta = formatShareMeta({ quality: screenShareQuality, frameRate: screenshareFrameRate, isSharer })
  const viewerCountLabel = formatViewerCount(screenshareViewerCount, screenshareMaxViewers)
  // T-P3A-03：暂停/恢复视频按钮态（纯函数，测试在 screenshareLabels.test.ts）
  const videoPauseBtn = formatVideoPauseButton({ videoPaused: screenshareVideoPaused })

  const [annoTool, setAnnotateTool] = useState<SSAnnotateToolOption>('pen')
  const [annoColor, setAnnotateColor] = useState<string>(DEFAULT_ANNOTATE_COLOR)
  const [annoState, setAnnoState] = useState<AnnotateState>(createAnnotateState)
  const annoStateRef = useRef<AnnotateState>(annoState)
  const annoCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const localSegIdsRef = useRef<Set<string>>(new Set()) // 本端已发送段——回显按 segId 去重防双绘
  const senderRef = useRef<ReturnType<typeof createStrokeSender> | null>(null)
  const drawingRef = useRef(false)
  const [canvasSize, setCanvasSize] = useState({ w: 0, h: 0 })

  // 统一更新入口：同步 ref（指针事件回调与橡皮命中需要读最新段列表）
  const updateAnno = useCallback((fn: (s: AnnotateState) => AnnotateState) => {
    setAnnoState((s) => {
      const next = fn(s)
      annoStateRef.current = next
      return next
    })
  }, [])

  // 发送：服务端对 screenshare_annotate 限 20 msg/s 独立桶，客户端 50ms 打包留余量
  const sendAnnotate = useCallback((msg: AnnotateSendMsg) => {
    ;(window as any).rrtSendWS?.({
      type: 'screenshare_annotate',
      payload: { channelId: voiceChannelId, ...msg },
    })
  }, [voiceChannelId])

  const getSender = useCallback(() => {
    if (!senderRef.current) senderRef.current = createStrokeSender(sendAnnotate)
    return senderRef.current
  }, [sendAnnotate])

  // 视频内容显示区（object-fit: contain 的 letterbox 矩形，CSS 像素）
  const computeContent = useCallback((): ContentRect => {
    const canvas = annoCanvasRef.current
    if (!canvas) return { x: 0, y: 0, w: 0, h: 0 }
    const rect = canvas.getBoundingClientRect()
    return getVideoContentRect(videoElRef.current, rect.width, rect.height)
  }, [])

  const normPointOf = useCallback((e: ReactPointerEvent<HTMLCanvasElement>): AnnotatePoint => {
    const canvas = annoCanvasRef.current
    if (!canvas) return [0, 0]
    const rect = canvas.getBoundingClientRect()
    return pointerToNormalized(
      e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height, computeContent()
    )
  }, [computeContent])

  // 画布尺寸同步：跟随播放器容器 + devicePixelRatio（重绘依赖 canvasSize 触发）
  useEffect(() => {
    const player = ssPlayerRef.current
    const canvas = annoCanvasRef.current
    if (!player || !canvas || !annotateEnabled) return
    const sync = () => {
      const w = player.clientWidth
      const h = player.clientHeight
      if (w <= 0 || h <= 0) return
      const dpr = window.devicePixelRatio || 1
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
      setCanvasSize({ w, h })
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(player)
    return () => ro.disconnect()
  }, [annotateEnabled])

  // T-P3A-02：观看容器视口宽自适应——<960px 整轨退订 / ≥960 重订（500ms 防抖）。
  // 播放器容器不在观看模式时不存在（条件渲染），本 effect 随其挂载/卸载启停。
  // 首次同步不防抖：进入观看时立即上报一次基线宽，让 store 有测量值。
  useEffect(() => {
    const player = ssPlayerRef.current
    if (!player || !screenshareWatching || !screenshareActive) return
    let timer: ReturnType<typeof setTimeout> | null = null
    let first = true
    const report = () => {
      const w = player.clientWidth
      if (w > 0) applyScreenshareViewportPolicy(w)
    }
    const onResize = () => {
      if (first) { first = false; report(); return }
      if (timer) clearTimeout(timer)
      timer = setTimeout(report, 500)
    }
    onResize()
    const ro = new ResizeObserver(onResize)
    ro.observe(player)
    return () => {
      ro.disconnect()
      if (timer) clearTimeout(timer)
    }
  }, [screenshareWatching, screenshareActive, applyScreenshareViewportPolicy])

  // T-P3A-02：页面隐藏退订/恢复重订（document.visibilitychange）。
  // hidden → store 退订共享视频轨（非 video.pause，退订才停解码+下行带宽）；
  // visible → 按当前已存视口宽重订（≥960 才订）。全局挂一次，不在 store 里挂是
  // 为了保持 store 可单测（无 DOM 依赖）。
  useEffect(() => {
    const onVis = () => setScreensharePageHidden(document.hidden)
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [setScreensharePageHidden])

  // 重绘（ctx 在 happy-dom 等无 2D 上下文场景为 null，renderSegments 内部跳过）
  useEffect(() => {
    const canvas = annoCanvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const dpr = window.devicePixelRatio || 1
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, canvasSize.w, canvasSize.h)
    const all = annoState.draft ? [...annoState.segments, annoState.draft] : annoState.segments
    renderSegments(ctx, all, getVideoContentRect(videoElRef.current, canvasSize.w, canvasSize.h))
  }, [annoState, canvasSize])

  // 远端标注事件（App.tsx 转发 S→C 广播，含共享者本人回显）
  useEffect(() => {
    const handler = (e: Event) => {
      const payload = (e as CustomEvent).detail
      if (!payload || typeof payload !== 'object') return
      updateAnno((s) => applyRemoteAnnotation(s, payload, localSegIdsRef.current))
    }
    window.addEventListener('rrt:screenshare_annotation', handler)
    return () => window.removeEventListener('rrt:screenshare_annotation', handler)
  }, [updateAnno])

  // 共享结束：叠加层自动清空（服务端停止时也会代发 clear，这里兜底本地态）
  useEffect(() => {
    if (screenshareActive) return
    localSegIdsRef.current = new Set()
    senderRef.current?.dispose()
    senderRef.current = null
    drawingRef.current = false
    updateAnno(() => createAnnotateState())
  }, [screenshareActive, updateAnno])

  // 离开/切换频道：清空（避免上一频道的标注串台）
  useEffect(() => {
    localSegIdsRef.current = new Set()
    senderRef.current?.dispose()
    senderRef.current = null
    drawingRef.current = false
    updateAnno(() => createAnnotateState())
  }, [voiceChannelId, updateAnno])

  const handleAnnotateClear = useCallback(() => {
    updateAnno(() => createAnnotateState())
    ;(window as any).rrtSendWS?.({ type: 'screenshare_annotate', payload: { channelId: voiceChannelId, tool: 'clear' } })
  }, [voiceChannelId, updateAnno])

  const eraseAtPoint = useCallback((p: AnnotatePoint) => {
    const { state: next, segId } = eraseAt(annoStateRef.current, p)
    if (!segId) return
    annoStateRef.current = next
    setAnnoState(next)
    localSegIdsRef.current.add(segId)
    ;(window as any).rrtSendWS?.({ type: 'screenshare_annotate', payload: { channelId: voiceChannelId, tool: 'eraser', segId } })
  }, [voiceChannelId])

  const handleAnnoPointerDown = useCallback((e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!isSharer || !annotateEnabled) return
    const p = normPointOf(e)
    if (annoTool === 'eraser') {
      eraseAtPoint(p)
      return
    }
    drawingRef.current = true
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch {}
    const segId = newSegId()
    localSegIdsRef.current.add(segId)
    getSender().begin(segId, annoTool, annoColor, p)
    updateAnno((s) => beginStroke(s, { tool: annoTool, point: p, color: annoColor, segId }))
  }, [isSharer, annotateEnabled, annoTool, annoColor, eraseAtPoint, normPointOf, getSender, updateAnno])

  const handleAnnoPointerMove = useCallback((e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return
    const p = normPointOf(e)
    if (annoTool === 'eraser') {
      eraseAtPoint(p) // 拖动橡皮：路径上的段依次删除
      return
    }
    getSender().addPoint(p)
    updateAnno((s) => appendPoint(s, p))
  }, [annoTool, eraseAtPoint, normPointOf, getSender, updateAnno])

  const handleAnnoPointerUp = useCallback(() => {
    if (!drawingRef.current) return
    drawingRef.current = false
    getSender().end()
    updateAnno((s) => commitDraft(s))
  }, [getSender, updateAnno])

  if (!channel || channel.type !== 'voice') return null

  return (
    <div className="voice-room" role="main" aria-label={`${channel.name} 语音频道`}>
      <div className="voice-room-title">
        <Volume2 size={18} /> {channel.name}
        <span style={{ color: 'var(--text-secondary)', fontSize: 13, fontWeight: 400 }}>
          · {enrichedParticipants.length} 人在线
        </span>
      </div>

      {status === 'connecting' && (
        <div className="voice-connecting" style={{ textAlign: 'center', padding: 40, color: 'var(--text-secondary)' }}>
          <div className="spinner" style={{ margin: '0 auto 16px' }} />
          <div>正在连接语音频道...</div>
          <button className="track-btn" style={{ marginTop: 16 }} onClick={() => useVoiceStore.getState().cancelJoin()}>取消连接</button>
        </div>
      )}

      {/* A4/N28：加入失败分类面板——MainLayout 在 joinError.channelId === 当前频道时也渲染本组件。
          media_timeout 给「以 TCP 模式重试」（单次 relay，不改全局设置）与「连接诊断」；
          token/signaling 给「重试」；joined_api_failed 同样可重试。 */}
      {!isInVoiceRoom && status !== 'connecting' && joinError && joinError.channelId === activeChannelId && (
        <div className="voice-join-error" role="alert" aria-label="加入语音频道失败">
          <div className="voice-join-error-title">
            <AlertTriangle size={16} /> 无法加入语音频道
          </div>
          <div style={{ lineHeight: 1.7 }}>{joinErrorText(joinError)}</div>
          <div className="voice-join-error-actions">
            {joinError.channelId && (
              <button className="track-btn" onClick={() => joinVoice(joinError.channelId!, { relayOnce: false }).catch(() => { /* 分类与兜底 toast 已由 store/Sidebar 处理 */ })}>
                重试
              </button>
            )}
            {joinError.kind === 'media_timeout' && joinError.channelId && (
              <button
                className="track-btn"
                style={{ background: 'var(--accent)', borderColor: 'var(--accent)', color: '#fff' }}
                onClick={() => joinVoice(joinError.channelId!, { relayOnce: true }).catch(() => { /* 同上 */ })}
                title="本次连接强制只走 TURN 中继（TCP），不修改全局连接模式设置"
              >
                以 TCP 模式重试
              </button>
            )}
            <button className="track-btn" onClick={() => setDiagnoseOpen(true)}>连接诊断</button>
          </div>
        </div>
      )}

      {screenshareActive && !screenshareWatching && (
        <div className="screenshare-preview" style={{ marginBottom: 16, minHeight: 280 }}>
          <div className="screenshare-bg" />
          <div className="screenshare-overlay" onClick={() => setScreenshareWatching(true)} role="button" tabIndex={0} aria-label="观看屏幕共享">
            <Monitor size={28} />
            <div className="screenshare-hint">
              {screenshareOwnerInfo ? `${screenshareOwnerInfo.username} 正在共享屏幕` : '观看屏幕共享'}
            </div>
            {(shareMeta || viewerCountLabel) && (
              <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.85)', marginTop: 4 }}>
                {shareMeta}
                {shareMeta && screenShareAudio ? ' · 含音频' : ''}
                {viewerCountLabel ? ` · ${viewerCountLabel}` : ''}
              </div>
            )}
          </div>
        </div>
      )}

      {screenshareActive && screenshareWatching && (
        <div className="screenshare-player" style={{ marginBottom: 16 }} ref={ssPlayerRef} onMouseMove={handleSsMouseMove}>
          <video className="ss-video-area" ref={ssVideoRef} autoPlay playsInline style={{ width: '100%', height: '100%', background: '#000', borderRadius: 'var(--radius)' }} />
          {/* T-P41-03：native 帧绘制层（nativeVideoV2=on 时盖在 <video> 上出画；shadow 态
              只画不显示供对比统计；off 不挂载）。zIndex 3：位于标注层(4)/顶栏(10)之下，
              高于 <video>（静态流内容）——观看端远端标注渲染不受 native 路径影响。
              出画判据以 nativeVideo fps/naeShareStats 为准（display:block 不构成出画证明）。 */}
          {nativeVideoV2 !== 'off' && !screenshareSharing && (
            <canvas
              className="ss-native-video-layer"
              ref={ssNativeVideoRef}
              style={{
                position: 'absolute', inset: 0, width: '100%', height: '100%',
                zIndex: 3,
                display: nativeVideoActive && nativeVideoV2 === 'on' ? 'block' : 'none',
                pointerEvents: 'none',
                background: '#000',
              }}
            />
          )}
          {/* A5-S2 标注叠加层：跟随播放器尺寸（devicePixelRatio 适配）；观看端 pointer-events 关闭只渲染远端段 */}
          <canvas
            className="ss-annotate-layer"
            ref={annoCanvasRef}
            style={{
              position: 'absolute', inset: 0, width: '100%', height: '100%',
              zIndex: 4,
              pointerEvents: isSharer ? 'auto' : 'none',
              touchAction: 'none',
              cursor: isSharer ? 'crosshair' : 'default',
            }}
            onPointerDown={handleAnnoPointerDown}
            onPointerMove={handleAnnoPointerMove}
            onPointerUp={handleAnnoPointerUp}
            onPointerCancel={handleAnnoPointerUp}
          />
          {isSharer && (
            <SSAnnotateToolbar
              tool={annoTool}
              color={annoColor}
              onToolChange={setAnnotateTool}
              onColorChange={setAnnotateColor}
              onClear={handleAnnotateClear}
            />
          )}
          <div className={`ss-top-bar ${ssControlsVisible ? '' : 'ss-hidden'}`} style={{ zIndex: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span>{screenshareOwnerInfo ? `${screenshareOwnerInfo.username} 正在共享屏幕` : '屏幕共享中'}</span>
              {shareMeta && (
                <span style={{ fontSize: 12, opacity: 0.85 }}>{shareMeta}</span>
              )}
              {screenShareAudio !== undefined && (
                <span style={{ fontSize: 12, opacity: 0.85 }}>{screenShareAudio ? '共享音频开启' : '无音频'}</span>
              )}
              {screenShareSuppressVoice && (
                <span style={{ fontSize: 12, opacity: 0.85 }}>已去除本应用语音</span>
              )}
              {viewerCountLabel && (
                <span style={{ fontSize: 12, opacity: 0.85 }}>{viewerCountLabel}</span>
              )}
            </div>
            {/* T-P3A-06：共享者视角运行中切档组（不打断共享）。样式沿用 ScreenSharePicker
                分段按钮（active 实色高亮 + data-quality + aria-pressed）；switching 过渡态
                全组禁用并显示「切换中…」（验收②门槛：≤2s 恢复）。仅原生路径生效，
                switchScreenshareProfile 内部对 Chromium 回退路径 toast 说明后 no-op。 */}
            {isSharer && (
              <div
                role="group"
                aria-label="共享档位"
                data-switching={screenShareSwitching ? 'true' : undefined}
                style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}
              >
                {Object.keys(screenSharePresets).map((q) => {
                  const preset = screenSharePresets[q]
                  const active = q === screenShareQuality
                  return (
                    <button
                      key={q}
                      type="button"
                      data-quality={q}
                      aria-pressed={active}
                      disabled={screenShareSwitching || active}
                      onClick={() => switchScreenshareProfile(q)}
                      title={`切换到 ${preset.name}（${preset.width}×${preset.height} · ${Math.round(preset.encoding.maxBitrate / 1e6)} Mbps）`}
                      style={{
                        padding: '3px 8px',
                        borderRadius: 'var(--radius)',
                        cursor: screenShareSwitching || active ? 'default' : 'pointer',
                        fontSize: 12,
                        lineHeight: 1.25,
                        background: active ? 'var(--accent-soft)' : 'var(--bg-tertiary)',
                        border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
                        color: active ? 'var(--accent)' : 'var(--text-secondary)',
                        fontWeight: active ? 600 : 400,
                        opacity: screenShareSwitching && !active ? 0.6 : 1,
                      }}
                    >
                      {q}
                    </button>
                  )
                })}
                {screenShareSwitching && (
                  <span data-testid="ss-switching-hint" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>切换中…</span>
                )}
              </div>
            )}
          </div>
          <div className={`ss-bottom-bar ${ssControlsVisible ? '' : 'ss-hidden'}`} style={{ zIndex: 10 }}>
            {/* T-P3A-03：旧「画质 1440p30/流畅 720p60」双轨按钮组已移除（单轨时代标签
                与实流不符，档位真实信息由横幅 shareMeta 承载）。替换为手动暂停/恢复
                视频开关：暂停即退订视频轨省带宽（音频持续），恢复按视口/可见性重订。
                按钮态走 formatVideoPauseButton 纯函数（实色高亮 + aria-pressed 模式沿用 task-53）。 */}
            <button
              type="button"
              className={videoPauseBtn.pressed ? 'ss-mode-active' : ''}
              aria-pressed={videoPauseBtn.pressed}
              onClick={() => setScreenshareVideoPaused(!screenshareVideoPaused)}
              title={videoPauseBtn.title}
              style={{
                display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer',
                marginRight: 10,
                padding: '4px 10px', borderRadius: 4, fontSize: 12,
                background: videoPauseBtn.pressed ? 'var(--accent)' : 'var(--bg-tertiary)',
                color: videoPauseBtn.pressed ? '#fff' : 'var(--text-secondary)',
                border: `1px solid ${videoPauseBtn.pressed ? 'var(--accent)' : 'var(--border)'}`,
                fontWeight: videoPauseBtn.pressed ? 600 : 400,
              }}
            >
              {videoPauseBtn.label}
            </button>
            <VolumeKey
              icon={<Volume2 size={14} />}
              mutedIcon={<VolumeX size={14} />}
              muted={ssMuted}
              volume={ssVolume}
              onMuteToggle={toggleScreenshareMute}
              onVolumeChange={setScreenshareVolume}
              label="共享音量"
            />
            <button onClick={() => setScreenshareWatching(false)}><X size={14} /> 退出观看</button>
            <button onClick={toggleSsFullscreen} aria-label={ssFullscreen ? '退出全屏' : '全屏观看'} title={ssFullscreen ? '退出全屏' : '全屏观看'}>
              {ssFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />} {ssFullscreen ? '退出全屏' : '全屏'}
            </button>
          </div>
        </div>
      )}

      <div className="participants-grid">
        {enrichedParticipants.map((p) => {
          const isSelf = p.userId === user?.id
          const isMuted = isSelf ? muted : p.muted
          const isDeafened = isSelf ? speakerMuted : p.deafened
          const isSpeaking = p.speaking
          return (
            <div
              className="participant-card"
              key={p.userId}
              onMouseEnter={() => { setHoverUid(p.userId); setVolumePanelUid((cur) => (cur && cur !== p.userId ? null : cur)) }}
              onMouseLeave={() => setHoverUid((cur) => (cur === p.userId ? null : cur))}
              style={{ position: 'relative', ...(isSpeaking ? {
                boxShadow: '0 0 12px #2ecc71, 0 0 4px #2ecc71',
                borderColor: '#2ecc71',
              } : {}) }}
            >
              {isSelf && <div className="participant-tag">(你)</div>}
              <div className="participant-avatar">
                {p.avatarUrl ? (
                  <img src={p.avatarUrl} alt={participantDisplayName(p)} style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '50%' }} />
                ) : (
                  participantDisplayName(p)[0]
                )}
              </div>
              <div className="participant-name">{participantDisplayName(p)}</div>
              <div className="participant-audio-status" style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                {isMuted ? (
                  <MicOff size={12} color="#e74c3c" />
                ) : (
                  <Mic size={12} color="#2ecc71" />
                )}
                {isDeafened ? (
                  <HeadphoneOff size={12} color="#e74c3c" />
                ) : (
                  <Headphones size={12} color="#2ecc71" />
                )}
              </div>
              {/* A3 按人音量入口：仅远端成员显示（自己的声音无需按人调音） */}
              {!isSelf && (
                <UserVolumeControl
                  userId={p.userId}
                  displayName={participantDisplayName(p)}
                  speakerMuted={speakerMuted}
                  visible={hoverUid === p.userId}
                  open={volumePanelUid === p.userId}
                  onToggleOpen={() => setVolumePanelUid((cur) => (cur === p.userId ? null : p.userId))}
                />
              )}
            </div>
          )
        })}
      </div>

      {/* A4/N28 语音连接诊断弹窗（与设置页入口共用同一组件） */}
      <VoiceDiagnoseDialog open={diagnoseOpen} onOpenChange={setDiagnoseOpen} />
    </div>
  )
}
