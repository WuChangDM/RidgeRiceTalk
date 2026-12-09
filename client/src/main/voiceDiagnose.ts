import net from 'net'
import dgram from 'dgram'
import { DEFAULT_TCP_MEDIA_PORT, DEFAULT_TURN_UDP_PORT, DEFAULT_UDP_MEDIA_PORT, type NetworkProbeResult } from '../shared/networkProbeTypes'

/**
 * A4/N28 语音连接诊断（DES-20261002-01 §3.4 (3)，对标 Discord Voice Diagnostics 只读探测）
 *
 * 由 main 进程执行（渲染进程无 raw socket 权限），经 IPC `voice-diagnose` 暴露：
 *   1. api       —— HTTP GET {apiBase}/api/health（3s 超时）
 *   2. signaling —— LiveKit 信令 TCP connect（从 livekitUrl 解析 host/port，默认 7880）
 *   3. media     —— UDP 媒体口 + TURN 3478 STUN 探测
 *
 * **2026-11-09 口径修正（设计文档 §4.2.1，随 UDP 可达性探测任务一并修正）**：
 * LiveKit ICE/媒体 UDP mux 口（7882）对来自陌生源地址的 STUN Binding Request
 * **静默丢包不回包**（实证见设计文档）——旧版「无响应=不可达」在健康服务器上必然误报。
 * 新口径三值：
 *   - `ok=true`  ：收到有效 STUN Binding Response（媒体口或 TURN 回包）→ UDP 确定可达；
 *   - `ok=true, detail='…未回包（正常）…'`：无回包（不能判负）→ 按可达处理（不吓用户），
 *     文案注明「以会话内实测为准」；
 *   - `ok=false` ：仅当 UDP socket 层报错（如 ICMP unreachable）——此时才真不可达。
 * 诊断弹窗仍是只读工具；常态三态监控由 transportStore（ICE 权威信号）负责。
 */

export interface VoiceDiagnoseItem {
  key: 'api' | 'signaling' | 'media'
  label: string
  ok: boolean
  detail?: string
  latencyMs?: number | null
}

export interface VoiceDiagnoseOptions {
  apiBase: string
  livekitUrl?: string
  /** UDP 媒体端口（server/info mediaUdpPort，缺省 7882） */
  udpPort?: number
}

/** 从 ws://host:port 或 http://host:port 解析 host 与信令端口（默认 7880） */
export function parseLivekitEndpoint(livekitUrl?: string): { host: string; port: number } | null {
  if (!livekitUrl) return null
  try {
    const httpUrl = livekitUrl.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https://')
    const u = new URL(httpUrl)
    if (!u.hostname) return null
    const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 7880)
    return { host: u.hostname, port }
  } catch {
    return null
  }
}

/** TCP connect 探测（连上即断开） */
function tcpProbe(host: string, port: number, timeoutMs: number): Promise<{ ok: boolean; detail?: string; latencyMs: number }> {
  return new Promise((resolve) => {
    const start = Date.now()
    const socket = new net.Socket()
    let settled = false
    const done = (ok: boolean, detail?: string) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch { /* 已销毁 */ }
      resolve({ ok, detail, latencyMs: Date.now() - start })
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false, `连接超时（${timeoutMs}ms）`))
    socket.once('error', (err: Error) => done(false, err.message))
    socket.connect(port, host)
  })
}

/** 最简 STUN Binding Request（RFC 5389：type=0x0001, len=0, magic cookie + 12B 随机事务 ID） */
function buildStunBindingRequest(): Buffer {
  const buf = Buffer.alloc(20)
  buf.writeUInt16BE(0x0001, 0) // message type: binding request
  buf.writeUInt16BE(0x0000, 2) // message length
  buf.writeUInt32BE(0x2112a442, 4) // magic cookie
  for (let i = 8; i < 20; i++) buf[i] = Math.floor(Math.random() * 256)
  return buf
}

/** 校验 STUN Binding Response：type 0x0101（success）/0x0111（error）+ cookie + 事务 ID */
function isStunBindingResponse(msg: Buffer, txid: Buffer): boolean {
  if (!msg || msg.length < 20) return false
  const type = msg.readUInt16BE(0)
  if (type !== 0x0101 && type !== 0x0111) return false
  if (msg.readUInt32BE(4) !== 0x2112a442) return false
  return msg.subarray(8, 20).equals(txid)
}

/**
 * UDP STUN 探测（严格校验版，与 networkProbe.ts 同规则）：
 * 收到**有效** Binding Response（匹配事务 ID）= responded；无响应/杂散包 = 未回包；
 * socket error = err（真不可达信号）。
 */
function stunProbeUdp(host: string, port: number, timeoutMs: number): Promise<{ responded: boolean; err?: string; latencyMs: number | null }> {
  return new Promise((resolve) => {
    const start = Date.now()
    let socket: dgram.Socket
    try {
      socket = dgram.createSocket('udp4')
    } catch (err) {
      resolve({ responded: false, err: err instanceof Error ? err.message : String(err), latencyMs: null })
      return
    }
    const req = buildStunBindingRequest()
    const txid = Buffer.from(req.subarray(8, 20))
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const done = (responded: boolean, err?: string) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try { socket.close() } catch { /* 已关闭 */ }
      resolve({ responded, err, latencyMs: responded ? Date.now() - start : null })
    }
    socket.on('message', (msg) => {
      if (isStunBindingResponse(msg, txid)) done(true)
    })
    socket.on('error', (err: Error) => done(false, err.message))
    timer = setTimeout(() => done(false), timeoutMs)
    socket.send(req, port, host, (err) => {
      if (err) done(false, err.message)
    })
  })
}

/** 复用 networkProbe 一轮探测（媒体口 STUN + TURN 补充 + TCP 对照），诊断与监控共用同一实现 */
export { runNetworkProbe } from './networkProbe'
export type { NetworkProbeResult } from '../shared/networkProbeTypes'

/** 执行三项探测；单项失败不阻断后续项 */
export async function diagnoseVoiceConnectivity(opts: VoiceDiagnoseOptions): Promise<VoiceDiagnoseItem[]> {
  const items: VoiceDiagnoseItem[] = []

  // 1) API：GET /api/health
  const apiBase = (opts.apiBase || '').replace(/\/+$/, '')
  if (apiBase) {
    const start = Date.now()
    try {
      const res = await fetch(`${apiBase}/api/health`, { method: 'GET', cache: 'no-store', signal: AbortSignal.timeout(3000) })
      items.push({
        key: 'api', label: 'API 服务（HTTP）',
        ok: res.ok, detail: res.ok ? undefined : `HTTP ${res.status}`,
        latencyMs: Date.now() - start,
      })
    } catch (err) {
      items.push({
        key: 'api', label: 'API 服务（HTTP）', ok: false,
        detail: err instanceof Error ? err.message : String(err), latencyMs: Date.now() - start,
      })
    }
  } else {
    items.push({ key: 'api', label: 'API 服务（HTTP）', ok: false, detail: '未配置服务器地址' })
  }

  // 2) LiveKit 信令（TCP）
  const endpoint = parseLivekitEndpoint(opts.livekitUrl)
  if (endpoint) {
    const sig = await tcpProbe(endpoint.host, endpoint.port, 3000)
    items.push({
      key: 'signaling', label: `LiveKit 信令（TCP ${endpoint.port}）`,
      ok: sig.ok, detail: sig.detail, latencyMs: sig.latencyMs,
    })
    // 3) 语音媒体（UDP）：媒体口 + TURN 3478 双探针，新口径（§4.2.1）：
    //    回包=确定可达；无回包=不可判（LiveKit 媒体口对陌生源静默是正常行为）；
    //    只有 socket error 才报不可达。
    const udpPort = opts.udpPort ?? DEFAULT_UDP_MEDIA_PORT
    const media = await stunProbeUdp(endpoint.host, udpPort, 2000)
    if (media.responded) {
      items.push({
        key: 'media', label: `语音媒体（UDP ${udpPort}）`,
        ok: true, latencyMs: media.latencyMs,
        detail: `STUN 响应 ${media.latencyMs}ms（LiveKit 媒体口对探测回包，UDP 可达）`,
      })
    } else if (media.err) {
      items.push({
        key: 'media', label: `语音媒体（UDP ${udpPort}）`,
        ok: false, detail: `UDP 探测报错：${media.err}`,
      })
    } else {
      // 媒体口静默（正常）：TURN 3478 补充正向探针
      const turn = await stunProbeUdp(endpoint.host, DEFAULT_TURN_UDP_PORT, 2000)
      if (turn.responded) {
        items.push({
          key: 'media', label: `语音媒体（UDP ${udpPort}）`,
          ok: true, latencyMs: turn.latencyMs,
          detail: `媒体口未回包（LiveKit 对陌生探测源静默属正常）；TURN ${DEFAULT_TURN_UDP_PORT} 响应 ${turn.latencyMs}ms，UDP 可达`,
        })
      } else if (turn.err) {
        items.push({
          key: 'media', label: `语音媒体（UDP ${udpPort}）`,
          ok: false, detail: `媒体口静默；TURN ${DEFAULT_TURN_UDP_PORT} 报错：${turn.err}`,
        })
      } else {
        items.push({
          key: 'media', label: `语音媒体（UDP ${udpPort}）`,
          ok: true, detail: '未回包（LiveKit 媒体口对陌生探测源静默属正常，不能判定不通）；实际通道以加入语音房间后的实测为准',
        })
      }
    }
  } else {
    items.push({ key: 'signaling', label: 'LiveKit 信令（TCP 7880）', ok: false, detail: '未配置 LiveKit 地址' })
    items.push({ key: 'media', label: `语音媒体（UDP ${DEFAULT_UDP_MEDIA_PORT}）`, ok: false, detail: '未配置 LiveKit 地址' })
  }

  return items
}
