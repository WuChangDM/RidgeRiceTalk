/**
 * §4.2.1 UDP 可达性探测：主进程 ↔ 渲染层共享类型与 IPC 载荷形状。
 * 放 `src/shared`（跨进程共享源，与 api-core 同目录约定）。
 */

export type NetworkProbeState = 'udp-ok' | 'tcp-fallback' | 'unknown'

/** 默认探测端口（与服务端 DefaultNetworkConfig / config.DefaultConfig 对齐） */
export const DEFAULT_UDP_MEDIA_PORT = 7882
export const DEFAULT_TCP_MEDIA_PORT = 7881
/** LiveKit 内嵌 TURN 默认 UDP 端口（use_external_ip: true 时自动启用并监听） */
export const DEFAULT_TURN_UDP_PORT = 3478

/** 主进程 networkProbe.ts 的一轮探测结果（IPC `network-probe` invoke 返回值） */
export interface NetworkProbeResult {
  /** UDP 媒体口/TURN 探针（正向判定：true=收到有效 STUN 响应=确定 UDP 可达） */
  udpStunResponded: boolean
  /** UDP 探测端口 */
  udpPort: number
  udpLatencyMs: number | null
  /** 是否尝试了 TURN 3478（媒体口无响应时的补充正向探针） */
  triedTurn: boolean
  turnStunResponded: boolean
  /** TCP 对照端口 connect 是否可达（独立诊断信号，不改变三态） */
  tcpReachable: boolean
  tcpPort: number
  tcpLatencyMs: number | null
  /** 探测时间（epoch ms） */
  at: number
  /** 供日志/诊断的摘要 */
  detail: string
}
