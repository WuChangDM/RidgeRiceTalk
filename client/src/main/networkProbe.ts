import net from 'net'
import dgram from 'dgram'
import type { NetworkProbeResult, NetworkProbeState } from '../shared/networkProbeTypes'
import { DEFAULT_TCP_MEDIA_PORT, DEFAULT_TURN_UDP_PORT, DEFAULT_UDP_MEDIA_PORT } from '../shared/networkProbeTypes'

export type { NetworkProbeResult, NetworkProbeState }
export { DEFAULT_TCP_MEDIA_PORT, DEFAULT_TURN_UDP_PORT, DEFAULT_UDP_MEDIA_PORT }

/**
 * §4.2.1 UDP 媒体端口可达性探测（2.2.0，交接 P1 用户需求 m02243）。
 *
 * 实证口径（2026-11-09，VM 192.168.31.187 实测，见设计文档 §4.2.1）：
 * - LiveKit ICE/媒体 UDP mux 口（默认 7882）对陌生来源的裸 STUN Binding Request
 *   静默丢包不回包（只为已注册 ICE 会话服务）→ 无响应 ≠ UDP 被墙，不能判负。
 * - LiveKit 内嵌 TURN UDP 3478 对任意 STUN Binding Request 回 Binding Response
 *   （RFC 5389 要求）→ 回包 = 确定 UDP 可达（正向信号）。
 * - TCP tcp_port（默认 7881）可 connect 判活（LiveKit TCP mux 对非协议数据会 RST，
 *   探测只做 connect 不发数据）。
 *
 * 因此本模块是「主动正向探针」：
 *   - STUN 回包 → 可把 unknown 升为 udp-ok；
 *   - STUN 不回包 → 保持 unknown（权威降级判定只能来自语音会话内 ICE
 *     selected candidate pair，见渲染层 voiceTransport 状态机）；
 *   - TCP connect 失败 → tcp-unreachable（服务器 TCP 兜底口本身不可达，
 *     这是独立于 UDP 状态的服务端配置/防火墙问题，只进诊断不改变三态）。
 * 永远不把状态主动降为 tcp-fallback（误报零容忍）。
 */

export interface NetworkProbeOptions {
  /** LiveKit 信令地址（ws://host:port 或 wss://...，与 voiceDiagnose 同解析规则） */
  livekitUrl?: string
  /** UDP 媒体端口（server/info mediaUdpPort，缺省 7882） */
  udpPort?: number
  /** TCP 对照端口（缺省 7881） */
  tcpPort?: number
  /** 各探针超时（ms） */
  timeoutMs?: number
}

/** 从 ws://host:port / wss://host:port / http(s)://host:port 解析 host 与端口 */
export function parseEndpoint(url?: string): { host: string; port: number } | null {
  if (!url) return null
  try {
    const httpUrl = url.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:')
    const u = new URL(httpUrl)
    if (!u.hostname) return null
    const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 7880)
    return { host: u.hostname, port }
  } catch {
    return null
  }
}

/** TCP connect 判活（连上即断，不发数据——LiveKit TCP mux 对非协议数据会 RST） */
function tcpConnectProbe(host: string, port: number, timeoutMs: number): Promise<{ ok: boolean; latencyMs: number | null; error?: string }> {
  return new Promise((resolve) => {
    const start = Date.now()
    const socket = new net.Socket()
    let settled = false
    const done = (ok: boolean, error?: string) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch { /* 已销毁 */ }
      resolve({ ok, latencyMs: Date.now() - start, error })
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false, `connect 超时（${timeoutMs}ms）`))
    socket.once('error', (err: Error) => done(false, err.message))
    socket.connect(port, host)
  })
}

/** 最简 STUN Binding Request（RFC 5389：type=0x0001, len=0, cookie + 12B 随机事务 ID） */
function buildStunBindingRequest(): Buffer {
  const buf = Buffer.alloc(20)
  buf.writeUInt16BE(0x0001, 0)
  buf.writeUInt16BE(0x0000, 2)
  buf.writeUInt32BE(0x2112a442, 4)
  for (let i = 8; i < 20; i++) buf[i] = Math.floor(Math.random() * 256)
  return buf
}

/**
 * UDP STUN 探测：发 Binding Request，超时窗口内收到**有效 STUN Binding Response**
 * （type 0x0101/0x0111 + 匹配事务 ID）即真回包。
 * 注意：不能「收到任何包就算」（ICMP 端口不可达在 Windows 上表现为 socket error，
 * 且无连接协议可能收到杂散流量）——必须校验 magic cookie + 事务 ID。
 */
function stunProbe(host: string, port: number, timeoutMs: number): Promise<{ responded: boolean; latencyMs: number | null; error?: string }> {
  return new Promise((resolve) => {
    const start = Date.now()
    let socket: dgram.Socket
    try {
      socket = dgram.createSocket('udp4')
    } catch (err) {
      resolve({ responded: false, latencyMs: null, error: err instanceof Error ? err.message : String(err) })
      return
    }
    const req = buildStunBindingRequest()
    const txid = Buffer.from(req.subarray(8, 20))
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const done = (responded: boolean, error?: string) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try { socket.close() } catch { /* 已关闭 */ }
      resolve({ responded, latencyMs: responded ? Date.now() - start : null, error })
    }
    socket.on('message', (msg) => {
      if (isStunBindingResponse(msg, txid)) done(true)
      // 其他报文（杂散）忽略，继续等
    })
    socket.on('error', (err) => done(false, err.message))
    timer = setTimeout(() => done(false, `无响应（${timeoutMs}ms）`), timeoutMs)
    socket.send(req, port, host, (err) => {
      if (err) done(false, err.message)
    })
  })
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
 * 执行一轮主动探测（渲染层按周期/事件触发调用，经 IPC `network-probe`）。
 * 无 livekitUrl 时返回 null（未配置服务器，不做无意义探测）。
 * 所有探针并行发起、互不阻断；单项失败只记录不抛错（探测本身不能炸）。
 */
export async function runNetworkProbe(opts: NetworkProbeOptions): Promise<NetworkProbeResult | null> {
  const endpoint = parseEndpoint(opts.livekitUrl)
  if (!endpoint) return null
  const host = endpoint.host
  const udpPort = opts.udpPort ?? DEFAULT_UDP_MEDIA_PORT
  const tcpPort = opts.tcpPort ?? DEFAULT_TCP_MEDIA_PORT
  const timeoutMs = opts.timeoutMs ?? 3000

  // 并行：媒体口 STUN + TCP 对照（TCP 对照只判活，不改变三态）
  const [media, tcp] = await Promise.all([
    stunProbe(host, udpPort, timeoutMs),
    tcpConnectProbe(host, tcpPort, timeoutMs),
  ])

  // 媒体口无响应时补一发 TURN 3478 正向探针（回包=确定 UDP 可达）
  let triedTurn = false
  let turn: { responded: boolean; latencyMs: number | null; error?: string } = { responded: false, latencyMs: null }
  if (!media.responded) {
    triedTurn = true
    turn = await stunProbe(host, DEFAULT_TURN_UDP_PORT, timeoutMs)
  }

  const udpStunResponded = media.responded || turn.responded
  const parts: string[] = []
  parts.push(udpStunResponded
    ? (media.responded ? `UDP ${udpPort} STUN 响应 ${media.latencyMs ?? '?'}ms` : `TURN ${DEFAULT_TURN_UDP_PORT} STUN 响应 ${turn.latencyMs ?? '?'}ms`)
    : `UDP ${udpPort}${triedTurn ? ` 与 ${DEFAULT_TURN_UDP_PORT}` : ''} 无响应（不判负，以会话内 ICE 为准）`)
  parts.push(tcp.ok ? `TCP ${tcpPort} 可达 ${tcp.latencyMs ?? '?'}ms` : `TCP ${tcpPort} 不可达${tcp.error ? `：${tcp.error}` : ''}`)

  return {
    udpStunResponded,
    udpPort,
    udpLatencyMs: media.responded ? media.latencyMs : (turn.responded ? turn.latencyMs : null),
    triedTurn,
    turnStunResponded: turn.responded,
    tcpReachable: tcp.ok,
    tcpPort,
    tcpLatencyMs: tcp.latencyMs,
    at: Date.now(),
    detail: parts.join('；'),
  }
}

/**
 * 主动探针结果 → 三态映射（只做正向升级，永不主动降级）。
 * `previous` 为渲染层状态机当前态：会话内 ICE 判定过的 tcp-fallback 不被主动探针翻案
 * （权威信号只在语音会话里出现）。
 */
export function applyProbeToState(previous: NetworkProbeState, probe: NetworkProbeResult | null): NetworkProbeState {
  if (!probe) return previous
  if (probe.udpStunResponded) return 'udp-ok'
  // 无响应：保持原状态（unknown 或会话判定的 tcp-fallback；不误报、不翻案）
  return previous
}
