/**
 * A4/N28 语音连接诊断（DES-20261002-01 §3.4 (3)）
 *
 * 探测本体在主进程（src/main/voiceDiagnose.ts，node net/dgram），
 * 经 IPC `voice-diagnose` 暴露；本文件是渲染层的映射纯函数 + 调用入口。
 */

export type VoiceDiagnoseKey = 'api' | 'signaling' | 'media'

/** 单项诊断结果（与主进程 VoiceDiagnoseItem 形状一致） */
export interface VoiceDiagnoseItem {
  key: VoiceDiagnoseKey
  label: string
  ok: boolean
  detail?: string
  latencyMs?: number | null
}

/** 逐项目标描述（与主进程探测项一一对应） */
export const DIAGNOSE_TARGETS: { key: VoiceDiagnoseKey; label: string; hint: string }[] = [
  { key: 'api', label: 'API 服务（HTTP）', hint: 'GET /api/health' },
  { key: 'signaling', label: 'LiveKit 信令（TCP 7880）', hint: 'WebSocket 建连' },
  { key: 'media', label: '语音媒体（UDP 7882）', hint: 'STUN 探测（2026-11-09 口径：无回包不判负）' },
]

/** 单项结果 → 文案（✓/✗ + 延迟/原因），供弹窗与测试共用 */
export function formatDiagnoseItem(item: VoiceDiagnoseItem): string {
  const mark = item.ok ? '✓' : '✗'
  const target = DIAGNOSE_TARGETS.find((t) => t.key === item.key)
  const label = item.label || target?.label || item.key
  if (item.ok) {
    const latency = typeof item.latencyMs === 'number' && item.latencyMs >= 0 ? ` · ${item.latencyMs}ms` : ''
    // 2026-11-09 口径：media 项 ok=true 但带 detail（静默未回包的说明）时也要展示说明，
    // 否则用户看到「✓ 可达」却不知道这是「不能判负」的保守口径
    const note = item.detail?.trim() ? `（${item.detail.trim()}）` : ''
    return `${mark} ${label}${latency}${note}`
  }
  const reason = item.detail?.trim() ? `：${item.detail.trim()}` : ''
  return `${mark} ${label} 不可达${reason}`
}

/**
 * 全量结果 → 弹窗摘要（headline + 逐项行 + 是否有失败项）。
 * 纯函数，便于单测断言文案映射。
 */
export function describeDiagnoseResults(items: VoiceDiagnoseItem[]): {
  headline: string
  lines: string[]
  allOk: boolean
} {
  const allOk = items.length > 0 && items.every((i) => i.ok)
  return {
    headline: allOk ? '语音链路全部连通' : '语音链路存在不通项，请按下方指引排查',
    lines: items.map(formatDiagnoseItem),
    allOk,
  }
}

/** 自托管防火墙指引（弹窗固定展示） */
export const VOICE_FIREWALL_GUIDE =
  '自托管排查指引：请在服务器防火墙/安全组放行 TCP 7880（LiveKit 信令）与 UDP 7882（语音媒体流）。' +
  '若使用强制 TCP（TURN 中继）模式仍无法连接，需要在部署 LiveKit 时开启 TURN（--enable-turn，UDP/TCP 3478）并放行对应端口。'

/**
 * 渲染层诊断入口：取当前 API 地址与 LiveKit 地址发起 IPC 探测。
 * electronAPI 桥缺失（旧 preload/非 Electron 环境）时返回 null 交由调用方提示。
 * udpPort：server/info 的 mediaUdpPort（2026-11-09 §4.2.1 起透传，缺省 7882）。
 */
export async function runVoiceDiagnose(livekitUrl?: string | null, udpPort?: number | null): Promise<VoiceDiagnoseItem[] | null> {
  const api = (window as unknown as {
    electronAPI?: { voiceDiagnose?: (opts: { apiBase: string; livekitUrl?: string; udpPort?: number }) => Promise<VoiceDiagnoseItem[]> }
  }).electronAPI
  if (!api?.voiceDiagnose) return null
  const { getApiBase } = await import('@shared/api-core')
  const apiBase = getApiBase() || ''
  return api.voiceDiagnose({ apiBase, livekitUrl: livekitUrl || undefined, udpPort: udpPort ?? undefined })
}
