/**
 * EasyTier rpc-portal 客户端（主进程内部使用）
 *
 * 背景：`easytier-core --rpc-portal 127.0.0.1:15888` 暴露的 **不是 HTTP REST**，
 * 而是自定义 TCP 上的 protobuf RPC（EasyTier 内部 tarpc 实现 `StandAloneServer`）。
 * 因此无法用 fetch/curl 调用，也没有现成 JS SDK —— 本文件实现一个零依赖的最小客户端。
 *
 * 协议（已对 EasyTier v2.6.0 源码 easytier/src/proto/rpc_impl/* 逆向并对照运行实例实证）：
 *   每个 TCP 帧 = 4B 小端长度头(TCPTunnelHeader.len)
 *               + 16B PeerManagerHeader{ from_peer, to_peer, packet_type, flags, fwd, reserved, len }
 *               + prost 编码的 RpcPacket
 *   packet_type: RpcReq=8 / RpcResp=9。RpcPacket.body 承载 RpcRequest/RpcResponse。
 *   服务路由 RpcDescriptor{ domain_name="", proto_name="PeerManageRpc",
 *                          service_name="PeerManageRpc", method_index }。
 *   method_index（api_instance.proto PeerManageRpc，prost 从 1 起编）：
 *     1=ListPeer 2=ListRoute 3=DumpRoute 4=ListForeignNetwork
 *     5=ListGlobalForeignNetwork 6=ShowNodeInfo 7=GetForeignNetworkSummary
 *
 * 兼容性与"软呈现"约定：
 *   - 响应可能被分片（content >1300B 时按 total_pieces/piece_idx 重组）——本客户端实现重组。
 *   - 响应可能经 zstd 压缩（仅当压缩后更小才启用）。本客户端不实现 zstd 解码：
 *     检测到压缩帧时返回 undefined（字段缺失），调用方按"软呈现"省略即可。
 *     实测本场景 payload（数 KB 文本）压缩增益极低，服务端通常发未压缩帧。
 *   - 任何一步失败都返回 undefined，绝不抛出 —— 链路质量字段对 UI 而言一律可选。
 */

import net from 'net'

const TCP_HEADER_SIZE = 4
const PEER_MANAGER_HEADER_SIZE = 16
const PACKET_TYPE_RPC_REQ = 8
const PACKET_TYPE_RPC_RESP = 9
const RPC_SERVICE = 'PeerManageRpc'
const RPC_CONTENT_MTU = 1300

/** 默认调用超时（本机回环，应远小于此） */
const DEFAULT_TIMEOUT_MS = 2000

// ============================================================
// protobuf 编解码（仅覆盖所需 wire types：varint / length-delimited / fixed32 / fixed64）
// ============================================================

function encodeVarint(n: number): Buffer {
  const out: number[] = []
  let v = n >>> 0
  // 支持最多 53 位（JS number 安全整数范围）
  let hi = Math.floor(n / 0x100000000)
  if (hi > 0) {
    // 走 64 位路径：低 32 位 + 高 21 位
    const bytes: number[] = []
    let low = v
    while (true) {
      let b = low & 0x7f
      low >>>= 7
      if (low !== 0 || hi !== 0) {
        b |= 0x80
      }
      bytes.push(b)
      if (low === 0) {
        if (hi === 0) break
        // 继续输出高位
        while (true) {
          let hb = hi & 0x7f
          hi = Math.floor(hi / 128)
          if (hi !== 0) hb |= 0x80
          bytes.push(hb)
          if (hi === 0) break
        }
        break
      }
    }
    return Buffer.from(bytes)
  }
  while (true) {
    let b = v & 0x7f
    v >>>= 7
    if (v !== 0) b |= 0x80
    out.push(b)
    if (v === 0) break
  }
  return Buffer.from(out)
}

function key(field: number, wireType: number): Buffer {
  return encodeVarint((field << 3) | wireType)
}

function lenDelim(field: number, payload: Buffer): Buffer {
  return Buffer.concat([key(field, 2), encodeVarint(payload.length), payload])
}

function strField(field: number, s: string): Buffer {
  return lenDelim(field, Buffer.from(s, 'utf-8'))
}

function varintField(field: number, n: number): Buffer {
  return Buffer.concat([key(field, 0), encodeVarint(n)])
}

function bytesField(field: number, b: Buffer): Buffer {
  return lenDelim(field, b)
}

interface PField {
  field: number
  wireType: number
  /** varint 数值（wireType=0） */
  num?: number
  /** 原始字节（wireType=2/1/5） */
  buf?: Buffer
}

function readVarint(buf: Buffer, pos: number): [number, number] {
  let shift = 0
  let result = 0
  let i = pos
  while (i < buf.length) {
    const b = buf[i]
    i++
    result += (b & 0x7f) * Math.pow(2, shift)
    if ((b & 0x80) === 0) break
    shift += 7
    if (shift > 56) break // 防御：超长 varint
  }
  return [result, i]
}

/** 解析一段 protobuf 字节为字段列表（不做类型解释） */
function parseFields(buf: Buffer): PField[] {
  const out: PField[] = []
  let i = 0
  while (i < buf.length) {
    const [k, p1] = readVarint(buf, i)
    i = p1
    const field = k >>> 3
    const wireType = k & 7
    if (wireType === 0) {
      const [v, p2] = readVarint(buf, i)
      i = p2
      out.push({ field, wireType, num: v })
    } else if (wireType === 2) {
      const [len, p2] = readVarint(buf, i)
      i = p2
      out.push({ field, wireType, buf: buf.subarray(i, i + len) })
      i += len
    } else if (wireType === 5) {
      out.push({ field, wireType, buf: buf.subarray(i, i + 4) })
      i += 4
    } else if (wireType === 1) {
      out.push({ field, wireType, buf: buf.subarray(i, i + 8) })
      i += 8
    } else {
      // 未知 wire type，停止解析避免死循环
      break
    }
  }
  return out
}

function firstField(fields: PField[], fieldNum: number): PField | undefined {
  return fields.find((f) => f.field === fieldNum)
}

function allFields(fields: PField[], fieldNum: number): PField[] {
  return fields.filter((f) => f.field === fieldNum)
}

// ============================================================
// 线协议消息（与 api_instance.proto / common.proto 对应的最小解码类型）
// ============================================================

export interface EtStunInfo {
  udpNatType?: number
  tcpNatType?: number
}

export interface EtPeerConnStats {
  rxBytes?: number
  txBytes?: number
  latencyUs?: number
}

export interface EtPeerConn {
  connId?: string
  lossRate?: number
  tunnelType?: string
  stats?: EtPeerConnStats
}

export interface EtPeerInfo {
  peerId?: number
  defaultConnId?: string
  conns: EtPeerConn[]
}

export interface EtRoute {
  peerId?: number
  ipv4?: string
  hostname?: string
  cost?: number
  pathLatency?: number
  pathLatencyLatencyFirst?: number
  stun?: EtStunInfo
}

export interface EtNodeInfo {
  peerId?: number
  ipv4Addr?: string
  hostname?: string
  version?: string
  stun?: EtStunInfo
}

/** 解析 Ipv4Inet{ address=1(Ipv4Addr{addr=1 uint32}), network_length=2 } → "a.b.c.d/len" */
function decodeIpv4Inet(buf: Buffer): string | undefined {
  try {
    const f = parseFields(buf)
    const addrMsg = firstField(f, 1)?.buf
    const netLen = firstField(f, 2)?.num
    if (!addrMsg) return undefined
    const addrFields = parseFields(addrMsg)
    const addr = firstField(addrFields, 1)?.num
    if (addr === undefined) return undefined
    const ip = `${(addr >>> 24) & 0xff}.${(addr >>> 16) & 0xff}.${(addr >>> 8) & 0xff}.${addr & 0xff}`
    return netLen !== undefined ? `${ip}/${netLen}` : ip
  } catch {
    return undefined
  }
}

function decodeFloat(buf: Buffer): number | undefined {
  if (buf.length < 4) return undefined
  return buf.readFloatLE(0)
}

function decodeStunInfo(buf: Buffer): EtStunInfo {
  const f = parseFields(buf)
  return {
    udpNatType: firstField(f, 1)?.num,
    tcpNatType: firstField(f, 2)?.num,
  }
}

function decodeTunnelType(buf: Buffer): string | undefined {
  // common.TunnelInfo{ tunnel_type=1 }
  const f = parseFields(buf)
  return firstField(f, 1)?.buf?.toString('utf-8')
}

function decodePeerConn(buf: Buffer): EtPeerConn {
  const f = parseFields(buf)
  const statsBuf = firstField(f, 6)?.buf
  let stats: EtPeerConnStats | undefined
  if (statsBuf) {
    const sf = parseFields(statsBuf)
    stats = {
      rxBytes: firstField(sf, 1)?.num,
      txBytes: firstField(sf, 2)?.num,
      latencyUs: firstField(sf, 5)?.num,
    }
  }
  return {
    connId: firstField(f, 1)?.buf?.toString('utf-8'),
    tunnelType: firstField(f, 5)?.buf ? decodeTunnelType(firstField(f, 5)!.buf!) : undefined,
    stats,
    lossRate: firstField(f, 7)?.buf ? decodeFloat(firstField(f, 7)!.buf!) : undefined,
  }
}

function decodePeerInfo(buf: Buffer): EtPeerInfo {
  const f = parseFields(buf)
  const defaultConn = firstField(f, 3)?.buf
  return {
    peerId: firstField(f, 1)?.num,
    conns: allFields(f, 2).map((c) => decodePeerConn(c.buf!)),
    defaultConnId: defaultConn ? decodeUuid(defaultConn) : undefined,
  }
}

function decodeUuid(buf: Buffer): string | undefined {
  // common.UUID{ part1..part4 uint32 }（足够做 conn_id 匹配，无需格式化为标准串）
  try {
    const f = parseFields(buf)
    const parts = [1, 2, 3, 4].map((n) => firstField(f, n)?.num ?? 0)
    return parts.map((p) => (p >>> 0).toString(16).padStart(8, '0')).join('-')
  } catch {
    return undefined
  }
}

function decodeRoute(buf: Buffer): EtRoute {
  const f = parseFields(buf)
  const ipBuf = firstField(f, 2)?.buf
  const stunBuf = firstField(f, 7)?.buf
  return {
    peerId: firstField(f, 1)?.num,
    ipv4: ipBuf ? decodeIpv4Inet(ipBuf) : undefined,
    hostname: firstField(f, 6)?.buf?.toString('utf-8'),
    cost: firstField(f, 4)?.num,
    pathLatency: firstField(f, 11)?.num,
    pathLatencyLatencyFirst: firstField(f, 14)?.num,
    stun: stunBuf ? decodeStunInfo(stunBuf) : undefined,
  }
}

function decodeNodeInfo(buf: Buffer): EtNodeInfo {
  const f = parseFields(buf)
  const stunBuf = firstField(f, 5)?.buf
  return {
    peerId: firstField(f, 1)?.num,
    ipv4Addr: firstField(f, 2)?.buf?.toString('utf-8'),
    hostname: firstField(f, 4)?.buf?.toString('utf-8'),
    version: firstField(f, 9)?.buf?.toString('utf-8'),
    stun: stunBuf ? decodeStunInfo(stunBuf) : undefined,
  }
}

// ============================================================
// RpcPacket / RpcRequest / RpcResponse 编解码
// ============================================================

function buildRpcDescriptor(methodIndex: number): Buffer {
  return Buffer.concat([
    strField(1, ''), // domain_name（CLI 用 ""）
    strField(2, RPC_SERVICE), // proto_name
    strField(3, RPC_SERVICE), // service_name
    varintField(4, methodIndex), // method_index
  ])
}

function buildRpcRequest(inner: Buffer, timeoutMs: number): Buffer {
  return Buffer.concat([bytesField(2, inner), varintField(3, timeoutMs)])
}

function buildRpcPacket(transactionId: number, descriptor: Buffer, body: Buffer): Buffer {
  return Buffer.concat([
    varintField(1, 0), // from_peer
    varintField(2, 0), // to_peer
    varintField(3, transactionId), // transaction_id (int64)
    bytesField(4, descriptor),
    bytesField(5, body),
    varintField(6, 1), // is_request = true
  ])
}

function buildFrame(rpcPacketBytes: Buffer): Buffer {
  const pm = Buffer.alloc(PEER_MANAGER_HEADER_SIZE)
  pm.writeUInt32LE(0, 0) // from_peer
  pm.writeUInt32LE(0, 4) // to_peer
  pm.writeUInt8(PACKET_TYPE_RPC_REQ, 8) // packet_type
  pm.writeUInt8(0, 9) // flags
  pm.writeUInt8(0, 10) // forward_counter
  pm.writeUInt8(0, 11) // reserved
  pm.writeUInt32LE(rpcPacketBytes.length, 12) // len
  const tcp = Buffer.alloc(TCP_HEADER_SIZE)
  tcp.writeUInt32LE(PEER_MANAGER_HEADER_SIZE + rpcPacketBytes.length, 0)
  return Buffer.concat([tcp, pm, rpcPacketBytes])
}

/** zstd 帧魔数（小端 0xFD2FB528）。服务端仅在压缩更小时启用；命中则放弃解码。 */
const ZSTD_MAGIC = 0xfd2fb528

interface RpcResponseParts {
  /** RpcResponse.response（f1）原始字节；错误时 undefined */
  response?: Buffer
  hasError: boolean
  compressed: boolean
}

function decodeRpcResponseBody(body: Buffer): RpcResponseParts {
  const f = parseFields(body)
  const respBuf = firstField(f, 1)?.buf
  const errField = firstField(f, 2)
  let compressed = false
  if (respBuf && respBuf.length >= 4) {
    compressed = respBuf.readUInt32LE(0) === ZSTD_MAGIC
  }
  return { response: respBuf, hasError: errField !== undefined, compressed }
}

// ============================================================
// 帧重组（分片） + 底层调用
// ============================================================

interface Piece {
  pieceIdx: number
  totalPieces: number
  body: Buffer
  descriptor?: Buffer
  compressionInfo?: Buffer
}

/**
 * 发起一次 PeerManageRpc 调用，返回响应体的 `response` 原始字节（prost 编码的目标消息）。
 * 失败/超时/压缩无法解码时返回 undefined。
 */
async function callRpc(
  host: string,
  port: number,
  methodIndex: number,
  requestBody: Buffer,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    let settled = false
    const done = (v: Buffer | undefined) => {
      if (!settled) {
        settled = true
        try {
          socket.destroy()
        } catch {
          /* ignore */
        }
        resolve(v)
      }
    }

    const socket = new net.Socket()
    let rxBuf = Buffer.alloc(0)
    const pieces: Piece[] = []
    const expectedTid = 1

    const timer = setTimeout(() => done(undefined), timeoutMs)

    const finishIfComplete = (): void => {
      if (pieces.length === 0) return
      const total = pieces[0].totalPieces
      if (total === 0) return
      if (pieces.length < total) return
      // 按 piece_idx 排序重组
      const sorted = [...pieces].sort((a, b) => a.pieceIdx - b.pieceIdx)
      const body = Buffer.concat(sorted.map((p) => p.body))
      // compression_info 只在首个分片
      const ci = sorted[0].compressionInfo
      let algo = 0
      if (ci) {
        const cif = parseFields(ci)
        algo = firstField(cif, 1)?.num ?? 0
      }
      if (algo === 2 /* Zstd */) {
        // 不支持 zstd 解码 → 软呈现（字段缺失）
        done(undefined)
        return
      }
      const parts = decodeRpcResponseBody(body)
      if (parts.hasError || parts.compressed || !parts.response) {
        done(undefined)
        return
      }
      done(parts.response)
    }

    socket.on('data', (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk])
      // 尽可能多地解出完整帧
      while (true) {
        if (rxBuf.length < TCP_HEADER_SIZE) break
        const bodyLen = rxBuf.readUInt32LE(0)
        const frameLen = TCP_HEADER_SIZE + bodyLen
        if (rxBuf.length < frameLen) break
        const frame = rxBuf.subarray(0, frameLen)
        rxBuf = rxBuf.subarray(frameLen)
        // 跳过 16B PeerManagerHeader，取 RpcPacket
        if (frame.length < TCP_HEADER_SIZE + PEER_MANAGER_HEADER_SIZE) continue
        const pmType = frame.readUInt8(TCP_HEADER_SIZE + 8)
        if (pmType !== PACKET_TYPE_RPC_RESP) continue
        const pktBytes = frame.subarray(TCP_HEADER_SIZE + PEER_MANAGER_HEADER_SIZE)
        const pf = parseFields(pktBytes)
        const tid = firstField(pf, 3)?.num ?? 0
        if (tid !== expectedTid) continue // 非本次调用
        const totalPieces = firstField(pf, 7)?.num ?? 0
        const pieceIdx = firstField(pf, 8)?.num ?? 0
        const bodyField = firstField(pf, 5)?.buf
        const descField = firstField(pf, 4)?.buf
        const ciField = firstField(pf, 10)?.buf
        if (!bodyField) continue
        // 兼容旧协议：total_pieces=0 && piece_idx=0 表示单帧完整
        const effTotal = totalPieces === 0 && pieceIdx === 0 ? 1 : totalPieces
        pieces.push({
          pieceIdx,
          totalPieces: effTotal,
          body: bodyField,
          descriptor: descField,
          compressionInfo: ciField,
        })
        finishIfComplete()
        if (settled) return
      }
    })

    socket.on('error', () => done(undefined))
    socket.on('close', () => done(undefined))

    socket.connect(port, host, () => {
      const descriptor = buildRpcDescriptor(methodIndex)
      const request = buildRpcRequest(requestBody, timeoutMs)
      const packet = buildRpcPacket(expectedTid, descriptor, request)
      socket.write(buildFrame(packet))
    })
  })
}

// ============================================================
// 对外 API
// ============================================================

/** ListPeerRequest{}（instance=None → 服务端解析到唯一运行实例） */
const EMPTY_REQUEST = Buffer.alloc(0)

export async function rpcShowNodeInfo(host: string, port: number): Promise<EtNodeInfo | undefined> {
  const resp = await callRpc(host, port, 6, EMPTY_REQUEST)
  if (!resp) return undefined
  try {
    const f = parseFields(resp)
    const nodeBuf = firstField(f, 1)?.buf
    return nodeBuf ? decodeNodeInfo(nodeBuf) : undefined
  } catch {
    return undefined
  }
}

export interface EtListPeerResult {
  peers: EtPeerInfo[]
  myInfo?: EtNodeInfo
}

export async function rpcListPeer(host: string, port: number): Promise<EtListPeerResult | undefined> {
  const resp = await callRpc(host, port, 1, EMPTY_REQUEST)
  if (!resp) return undefined
  try {
    const f = parseFields(resp)
    const peers = allFields(f, 1).map((p) => decodePeerInfo(p.buf!))
    const myBuf = firstField(f, 2)?.buf
    return { peers, myInfo: myBuf ? decodeNodeInfo(myBuf) : undefined }
  } catch {
    return undefined
  }
}

export async function rpcListRoute(host: string, port: number): Promise<EtRoute[] | undefined> {
  const resp = await callRpc(host, port, 2, EMPTY_REQUEST)
  if (!resp) return undefined
  try {
    const f = parseFields(resp)
    return allFields(f, 1).map((r) => decodeRoute(r.buf!))
  } catch {
    return undefined
  }
}
