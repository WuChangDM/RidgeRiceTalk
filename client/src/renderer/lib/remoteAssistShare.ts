// 远程协助「画面回传」——被控端发布接线（DES-2026-0912-07 §3.3 接线 1）。
//
// 复用既有屏幕共享的**媒体管道**：原生模块整屏采集 → FFmpeg H.264 双流硬编 →
// LiveKit PreEncoded 双轨发布（`native-screenshare/src/publish.rs:93-103` 固定
// video_encoder = PreEncoded，缺此即黑屏）。这里只补被控端侧的「接线」：
//
//   voiceStore.startScreenshareWithOptions 的原生分支强依赖「本端已加入语音频道」
//   （`if (!room || !channelId) throw new Error('未加入语音频道')`），而远程协助
//   明确不要求双方在语音频道内。因此本模块**照搬**那段原生分支，但：
//     - 不做 get().room / voiceChannelId 前置检查；
//     - channelId 取远程协助会话的 session.channelId（服务端 findOrCreateVoiceRoom
//       会按频道 ID 自动建房，故房间总是可得——零服务端改动）；
//     - identity = `{self.id}:share`（复用服务端已放行的虚身份，webhook 会过滤掉
//       它，不写参与者表、不触发出入音效）；
//     - shareAudio:false（本方案边界：只搬视频轨，不回传被控端声音）；
//     - 不发 `POST /api/screenshare/start` 登记（§八.8：远控非「共享」，不污染
//       共享/踢出体系）。
//
// 本模块刻意独立于 voiceStore：不改动语音频道内的屏幕共享路径，保证「现有屏幕
// 共享行为与接线前完全一致」。

import { getVoiceToken } from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { useServerStore } from '@stores/server/serverStore'

// 与 voiceStore 原生分支一致：原生模块固定编码 2560×1440（quality）+
// 1280×720（smooth）双轨；这里传入的尺寸只影响采集/编码初始化。
export const ASSIST_SHARE_WIDTH = 2560
export const ASSIST_SHARE_HEIGHT = 1440

/** 被控端发布结果的语义化返回：失败一律降级为「无画面但会话继续」。 */
export interface AssistShareResult {
  ok: boolean
  /** 原生编码后端（hardware / software）。 */
  backend?: string | null
  /** 失败原因（用于 UI 提示与 share-bench.log 排障）。 */
  reason?: string | null
}

// 本进程内画面回传是否处于发布中。模块级状态与 RemoteAssistPanel 的视图状态
// 解耦：面板卸载/重挂载后仍能判断是否需要停止，避免原生发布连接悬挂。
let shareActive = false

export function isAssistShareActive(): boolean {
  return shareActive
}

/** 仅同步内部簿记（供组件卸载等无法 await 的场景）。 */
export function resetAssistShareState(): void {
  shareActive = false
}

function assistLog(msg: string): void {
  try {
    ;(window as any).electronAPI?.nativeScreenshare?.rendererLog?.('[assist-share] ' + msg)
  } catch {
    // 诊断日志失败不影响主流程
  }
}

/**
 * 被控端启动画面回传。**只有在被控端本人点了授权之后**才允许调用（调用点见
 * RemoteAssistPanel.handleAuthorize，且受 `permissions.screen` 约束）。
 *
 * 任何失败都返回 `{ok:false, reason}` 而不是抛异常：按 §5.5 的要求，画质探针
 * 偶发返回 none 时「降级为无画面（保持现状盲操作），不得因此阻断会话」。
 */
export async function startAssistShare(channelId: string): Promise<AssistShareResult> {
  if (!channelId) return { ok: false, reason: '缺少会话频道 ID' }

  const nativeApi = (window as any).electronAPI?.nativeScreenshare
  if (!nativeApi || typeof nativeApi.startNativeShare !== 'function') {
    return { ok: false, reason: '原生屏幕共享模块不可用（本端无画面回传能力）' }
  }

  try {
    const cap = await nativeApi.getCapability()
    assistLog('getCapability=' + JSON.stringify(cap))
    // 与 voiceStore 同一门禁：只有硬件/软件编码可用时才走原生；
    // capability 为 none / 探针失败时直接降级，不回退 Chromium（远程协助无选源 UI）。
    if (!cap?.ok || (cap.capability !== 'hardware' && cap.capability !== 'software')) {
      return { ok: false, reason: '编码能力探测不可用（' + String(cap?.capability || cap?.reason || 'unknown') + '）' }
    }

    const self = useAuthStore.getState().user
    if (!self) return { ok: false, reason: '未登录' }

    const identity = `${self.id}:share`
    // getVoiceToken 走 POST /api/voice/token { roomId: channelId, identity }。
    // 服务端 findOrCreateVoiceRoom 支持按频道 ID 自动建房，因此双方都不在语音
    // 频道时也能拿到可用房间与 token（DES-2026-0912-07 §2.6）。
    const tokenRes: any = await getVoiceToken(channelId, identity)
    const token = tokenRes?.data?.token
    assistLog('token identity=' + identity + ' http=' + String(tokenRes?.code || '?') + ' room=' + String(tokenRes?.data?.room || '?'))
    if (!token) return { ok: false, reason: '画面回传 token 获取失败' }

    const serverInfo = useServerStore.getState().info
    const url = tokenRes.data.livekitUrl || serverInfo?.livekitUrl
    const room = tokenRes.data.room || `rrt-room-${channelId}`

    const startRes = await nativeApi.startNativeShare({
      srcWidth: ASSIST_SHARE_WIDTH,
      srcHeight: ASSIST_SHARE_HEIGHT,
      // P3-4：远程协助画面回传固定 1080p30 / 6 Mbps（文字可辨优先，带宽远低于游戏档）。
      params: { width: 1920, height: 1080, fps: 30, maxBitrate: 6_000_000 },
      url,
      token,
      room,
      identity,
      shareAudio: false, // 边界：不回传被控端声音
    })

    if (startRes?.ok) {
      shareActive = true
      assistLog('start OK backend=' + String(startRes.backend))
      return { ok: true, backend: startRes.backend ?? null }
    }

    assistLog('start FAILED reason=' + String(startRes?.reason))
    return { ok: false, reason: String(startRes?.reason || '原生采集/编码/发布启动失败') }
  } catch (e: any) {
    assistLog('start EXCEPTION ' + String(e?.message || e))
    return { ok: false, reason: e?.message || String(e) }
  }
}

/**
 * 停止画面回传（幂等）。被控端可在不结束会话的前提下单独调用它
 * （「停止画面回传」按钮 / ESC 紧急终止 / 会话结束 / 组件卸载）。
 */
export async function stopAssistShare(): Promise<void> {
  shareActive = false
  const nativeApi = (window as any).electronAPI?.nativeScreenshare
  if (!nativeApi || typeof nativeApi.stopNativeShare !== 'function') return
  try {
    await nativeApi.stopNativeShare()
    assistLog('stop OK')
  } catch (e: any) {
    assistLog('stop EXCEPTION ' + String(e?.message || e))
  }
}
