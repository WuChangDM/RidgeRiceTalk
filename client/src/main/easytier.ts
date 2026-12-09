/**
 * EasyTier Virtual Network Manager (Main Process)
 *
 * DES-2026-0731-02: 替代 wireguard.ts，使用 EasyTier 实现去中心化组网。
 *
 * 架构：
 *   - 服务端作为公网入口节点（部署时由 deploy-baremetal.sh vpn stage 启动）
 *   - 客户端通过 easytier-core 子进程加入网络
 *   - 网络凭证（network_name + network_secret）由服务端 API 下发
 *   - 客户端子进程在 Windows 上需要管理员权限创建 TUN 网卡
 *
 * 子进程管理：
 *   - joinNetwork: 通过 UAC 提权启动 easytier-core 子进程
 *   - leaveNetwork: 终止子进程（taskkill /F /T /PID）
 *   - getStatus: 检查进程是否存活 + 查询虚拟网卡 IP
 *   - 应用退出时自动清理子进程
 *
 * LGPL-3.0 合规：
 *   - 本项目通过子进程方式调用 easytier-core，不修改其源码
 *   - 不触发 LGPL 协议传染义务
 *   - 仅需在 About 页面声明使用 EasyTier 并提供源码链接
 */

import { execFile, spawn } from 'child_process'
import { promisify } from 'util'
import path from 'path'
import fs from 'fs'
import os from 'os'
import { fileURLToPath } from 'url'
import { rpcShowNodeInfo, rpcListPeer, rpcListRoute } from './easytier-rpc'
import type { EtPeerInfo, EtRoute } from './easytier-rpc'
import { runJoinVerify } from './easytier-join-verify'

const execFileAsync = promisify(execFile)

const __filename = fileURLToPath(import.meta.url)
const _dirname = path.dirname(__filename)

// ============================================================
// 路径解析
// ============================================================

/**
 * 解析 easytier-core 二进制路径。
 * 开发环境：从 resources/easytier 读取（npm postinstall 脚本下载）
 * 生产环境：从 process.resourcesPath/easytier 读取（electron-builder extraResources）
 */
function resolveEasytierPath(): string {
  // 开发环境：项目根目录下的 resources/easytier/easytier-core.exe
  const devPath = path.join(_dirname, '../../resources/easytier/easytier-core.exe')
  // 生产环境：electron-builder extraResources 打包到 resources/easytier/
  // （process.resourcesPath 仅 Electron 主进程存在，此处恒有值；
  //  兜底空串防御被非 Electron 工具链直接加载的场景）
  const prodPath = path.join(process.resourcesPath || '', 'easytier', 'easytier-core.exe')
  return fs.existsSync(devPath) ? devPath : prodPath
}

const EASYTIER_BIN = resolveEasytierPath()

// easytier-core 文件日志目录（--file-log-level debug --file-log-dir，验证失败时读取定位根因）
// 注意：不能用 Start-Process -RedirectStandardError——它与 -Verb RunAs 属于互斥参数集，
//      会抛 AmbiguousParameterSet 导致 UAC 提权整体失败（2026-07-31 实测确认）。
const ET_LOG_DIR = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'RidgeRiceTalk',
  'easytier-logs'
)

// 子进程 PID 持久化文件（用于跨进程恢复状态）
const PID_FILE = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'RidgeRiceTalk',
  'easytier.pid'
)

// ============================================================
// 类型定义
// ============================================================

export interface EasyTierConfig {
  networkName: string   // EasyTier 网络名称（服务端下发）
  networkSecret: string // 网络密钥（服务端下发，所有客户端共享）
  serverAddr: string    // 公网入口地址（udp://<ip>:<port>）
  nodeName: string      // 客户端节点名称（rrt-<username>）
  mtu?: number          // MTU，默认 1380
}

export interface EasyTierStatus {
  running: boolean
  pid?: number
  virtualIp?: string
  error?: string
  /** 本机 NAT 类型（UDP），软呈现，可能缺失 */
  natType?: string
  /** 链路质量摘要（tx/rx 速率等），依赖本地 RPC，可能缺失 */
  link?: EasyTierLinkSummary
  /** 各 peer 的链路质量（延迟/丢包/直连中转/NAT/速率），可能缺失 */
  peers?: EasyTierPeerLink[]
}

/**
 * 单个 peer 的链路质量（对齐 easytier-cli peer 输出）。
 * 全部字段可选 —— EasyTier 路由/NAT 判定有已知误报（issue #933/#1548），
 * UI 按"软呈现"处理：字段缺失即不渲染该列，不做大字强调。
 */
export interface EasyTierPeerLink {
  /** peer 节点 ID */
  peerId?: number
  /** peer 主机名（EasyTier 网络内） */
  hostname?: string
  /** peer 虚拟 IPv4（可能带前缀，如 10.126.126.2/24） */
  ip?: string
  /** 延迟（毫秒）。cost==1 时取连接延迟，否则取路由 path_latency（中转跳延迟） */
  latMs?: number
  /** 丢包率（0~1 小数，如 0.025 表示 2.5%） */
  lossRate?: number
  /** 路由开销：1=直连(p2p)，>1=中转跳数（relay(n)） */
  cost?: number
  /** 隧道协议（直连/中转判定）：'p2p' 表示直连，'relay(n)' 表示经 n 跳中转 */
  tunnelProto?: string
  /** peer NAT 类型（UDP） */
  natType?: string
  /** 接收速率（字节/秒，基于两次采样差值；首次查询可能缺失） */
  rxBps?: number
  /** 发送速率（字节/秒，基于两次采样差值；首次查询可能缺失） */
  txBps?: number
  /** 累计接收字节（便于前端自行换算） */
  rxBytes?: number
  /** 累计发送字节 */
  txBytes?: number
}

/** 本机链路质量摘要 */
export interface EasyTierLinkSummary {
  /** 本机 NAT 类型（UDP） */
  natType?: string
  /** 本机 NAT 类型（TCP） */
  tcpNatType?: string
  /** 到所有直连 peer 的累计接收速率（字节/秒） */
  rxBps?: number
  /** 到所有直连 peer 的累计发送速率（字节/秒） */
  txBps?: number
  /** 在线 peer 数（不含本机） */
  peerCount?: number
}

// ============================================================
// 辅助函数
// ============================================================

/**
 * 确保 PID 文件目录存在。
 */
function ensurePidDir(): void {
  const pidDir = path.dirname(PID_FILE)
  if (!fs.existsSync(pidDir)) {
    fs.mkdirSync(pidDir, { recursive: true })
  }
}

/**
 * 持久化子进程 PID（用于退出后恢复或检测残留进程）。
 */
function savePid(pid: number): void {
  ensurePidDir()
  fs.writeFileSync(PID_FILE, String(pid), { encoding: 'utf-8' })
}

/**
 * 读取持久化的 PID。
 */
function loadPid(): number | null {
  if (!fs.existsSync(PID_FILE)) return null
  try {
    const pidStr = fs.readFileSync(PID_FILE, 'utf-8').trim()
    const pid = parseInt(pidStr, 10)
    return isNaN(pid) ? null : pid
  } catch {
    return null
  }
}

/**
 * 清除 PID 文件。
 */
function clearPid(): void {
  if (fs.existsSync(PID_FILE)) {
    try {
      fs.unlinkSync(PID_FILE)
    } catch {
      // ignore
    }
  }
}

/**
 * 检查指定 PID 的进程是否存活。
 */
async function isProcessAlive(pid: number): Promise<boolean> {
  try {
    // tasklist 查询指定 PID（不需要管理员权限）
    const { stdout } = await execFileAsync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'])
    return stdout.includes(String(pid))
  } catch {
    return false
  }
}

/**
 * 通过 UAC 提权运行命令（Windows）。
 * 使用 PowerShell Start-Process -Verb RunAs 触发 UAC 弹窗。
 * 返回被提权进程的 PID（用于后续管理）。
 * 注意：不能同时用 -RedirectStandardError/-RedirectStandardOutput（与 -Verb RunAs
 *      互斥，会抛 AmbiguousParameterSet）。easytier 自身日志用 --file-log-level debug
 *      落盘到 ET_LOG_DIR（见 joinNetwork 参数），验证失败时读取定位根因。
 */
function runElevatedAsync(filePath: string, args: string[]): Promise<{ pid: number; error?: string }> {
  return new Promise((resolve) => {
    // 构造 PowerShell 命令：启动提权进程并返回其 PID
    // -PassThru 返回进程对象，Select-Object -ExpandProperty Id 获取 PID
    const escapedFilePath = `"${filePath}"`
    const escapedArgs = args.map(a => `"${a}"`).join(',')
    const psCommand = `Start-Process -FilePath ${escapedFilePath} -ArgumentList ${escapedArgs} -Verb RunAs -WindowStyle Hidden -PassThru | Select-Object -ExpandProperty Id`

    const ps = spawn('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      psCommand
    ], {
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    ps.stdout.on('data', (d) => { stdout += d.toString() })
    ps.stderr.on('data', (d) => { stderr += d.toString() })
    ps.on('close', (code) => {
      const pidStr = stdout.trim()
      const pid = parseInt(pidStr, 10)
      if (!isNaN(pid) && pid > 0) {
        resolve({ pid })
      } else {
        resolve({ pid: 0, error: `PowerShell 退出码 ${code}，stderr: ${stderr}` })
      }
    })
    ps.on('error', (err) => {
      resolve({ pid: 0, error: err.message })
    })
  })
}

/** 读取 easytier-core 文件日志尾部（用于验证失败时返回真实错误原因）。 */
function readEasyTierLogTail(maxLines = 30): string {
  try {
    if (!fs.existsSync(ET_LOG_DIR)) return ''
    const files = fs.readdirSync(ET_LOG_DIR).filter(f => f.endsWith('.log'))
    if (files.length === 0) return ''
    const latest = files.sort().reverse()[0]
    const content = fs.readFileSync(path.join(ET_LOG_DIR, latest), 'utf-8')
    return content.split('\n').filter(l => l.trim()).slice(-maxLines).join('\n')
  } catch {
    return ''
  }
}

/**
 * 通过 taskkill 终止进程树（不需要管理员权限，但如果子进程是提权启动的则失败）。
 */
async function killProcessTree(pid: number): Promise<boolean> {
  try {
    // /T 终止子进程树，/F 强制终止
    await execFileAsync('taskkill', ['/F', '/T', '/PID', String(pid)])
    return true
  } catch {
    return false
  }
}

/**
 * 通过 UAC 提权终止进程树（用于子进程以管理员权限启动的情况）。
 */
async function killProcessTreeElevated(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    const psCommand = `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`
    const ps = spawn('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Start-Process -FilePath powershell -ArgumentList '-NoProfile','-Command','${psCommand}' -Verb RunAs -Wait`
    ], {
      windowsHide: true,
    })

    ps.on('close', () => resolve(true))
    ps.on('error', () => resolve(false))
  })
}

// ============================================================
// 意外退出监控（FIX-2026-0830-01）
//
// easytier-core 经 UAC 提权启动，主进程不持有其进程句柄
//（PowerShell Start-Process 拿到 PID 后即退出），因此用轮询检测：
// 进程消失且非 disconnect 流程发起 → 清理 PID 文件并广播意外退出。
// 客户端崩溃/强杀后重启的场景由 getStatus 自愈启动 watcher（见 getStatus）。
// ============================================================

let exitWatchTimer: ReturnType<typeof setInterval> | null = null
let exitWatchPid = 0
/** disconnect 流程置 true，watcher 看到进程消失时不作为意外退出上报 */
let intentionalStop = false
let onUnexpectedExitCb: ((info: { pid: number }) => void) | null = null

/** 注册意外退出回调（main.ts 用于向渲染层广播）。重复注册覆盖前者。 */
export function setUnexpectedExitListener(cb: ((info: { pid: number }) => void) | null): void {
  onUnexpectedExitCb = cb
}

function startExitWatch(pid: number): void {
  stopExitWatch()
  intentionalStop = false
  exitWatchPid = pid
  exitWatchTimer = setInterval(async () => {
    if (await isProcessAlive(pid)) return
    stopExitWatch()
    clearPid()
    if (!intentionalStop && onUnexpectedExitCb) {
      onUnexpectedExitCb({ pid })
    }
  }, 3000)
  // 定时器不阻塞进程退出
  if (exitWatchTimer && typeof exitWatchTimer === 'object' && 'unref' in exitWatchTimer) {
    (exitWatchTimer as NodeJS.Timeout).unref()
  }
}

function stopExitWatch(): void {
  if (exitWatchTimer) {
    clearInterval(exitWatchTimer)
    exitWatchTimer = null
  }
  exitWatchPid = 0
}

// ============================================================
// 连接验证状态机（NJ-34）：超时回滚 + 真实失败原因
//
// 纯函数实现抽到 easytier-join-verify.ts（可注入时钟/回调，vitest 直测，
// 且不把 Electron 专属全局拉进渲染层 tsconfig 程序）。本文件只做集成：
// 真实的 UAC 启动 / 进程存活 / RPC 虚拟 IP / 文件日志读取注入状态机。
// ============================================================

// ============================================================
// 公共 API
// ============================================================

/**
 * 检查 EasyTier 二进制是否可用。
 */
export async function isEasyTierAvailable(): Promise<boolean> {
  return fs.existsSync(EASYTIER_BIN)
}

/**
 * 获取 EasyTier 二进制路径（用于诊断信息）。
 */
export function getEasyTierBinPath(): string {
  return EASYTIER_BIN
}

/**
 * 加入 EasyTier 虚拟网络。
 *
 * 通过 UAC 提权启动 easytier-core 子进程。
 * NJ-34：启动后进入验证窗口（JOIN_VERIFY_TIMEOUT_MS，60s）——窗口内达成
 * 「进程存活且 RPC 报告虚拟 IP 已分配」才返回成功；UAC 未决超时 / 提权失败 /
 * 进程秒退 / 存活但未入网，均清理 PID 状态并携带日志尾部真实原因返回失败，
 * 渲染层据此回滚为可重试态（不再永久停留「连接中」）。
 * 进程参数：
 *   -d                                  DHCP 自动分配虚拟网卡 IP（默认从 10.0.0.1 起）
 *   --network-name <name>               网络名称（服务端下发）
 *   --network-secret <secret>           网络密钥（服务端下发）
 *   -p udp://<server>:<port>            公网入口地址
 *   --hostname <node-name>              本节点名称
 *   --mtu 1380                          MTU（适配 NAT）
 *   -l udp://0.0.0.0:0                  本地监听随机端口
 *   --accept-dns false                  禁用 MagicDNS（v2.6.x 有效参数）
 *   --multi-thread true                 启用多线程
 *   --rpc-portal 127.0.0.1:15888        本地 RPC 端口（用于查询状态）
 */
export async function joinNetwork(config: EasyTierConfig): Promise<{
  success: boolean
  error?: string
  alreadyRunning?: boolean
  /** 验证窗口内 RPC 报告的本机虚拟 IP（已剥离前缀；收养路径不返回） */
  virtualIp?: string
}> {
  // 参数校验
  if (!config || typeof config !== 'object') {
    return { success: false, error: '无效的配置对象' }
  }
  if (!config.networkName || typeof config.networkName !== 'string') {
    return { success: false, error: '缺少 networkName' }
  }
  if (!config.networkSecret || typeof config.networkSecret !== 'string') {
    return { success: false, error: '缺少 networkSecret' }
  }
  if (!config.serverAddr || typeof config.serverAddr !== 'string') {
    return { success: false, error: '缺少 serverAddr' }
  }
  if (!config.nodeName || typeof config.nodeName !== 'string') {
    return { success: false, error: '缺少 nodeName' }
  }

  // 二进制检查
  if (!(await isEasyTierAvailable())) {
    return { success: false, error: `EasyTier 二进制未找到: ${EASYTIER_BIN}` }
  }

  // 已有进程在运行 → 收养（FIX-2026-0830-01）：
  // 客户端崩溃/强杀后 easytier（提权进程）必然残留，重启客户端 PID 文件仍在。
  // 报错"请先断开"会与 UI 的未连接态形成死锁（无断开按钮可点），因此改为
  // 校验后直接复用：rpc-portal（本应用独占 127.0.0.1:15888）有应答即确认是
  // 我们的 easytier，返回 alreadyRunning 让 UI 恢复已连接态。
  const existingPid = loadPid()
  if (existingPid && await isProcessAlive(existingPid)) {
    let adopted = false
    try {
      adopted = (await queryLinkInfo(RPC_HOST, RPC_PORT)) !== null
    } catch {
      adopted = false
    }
    if (adopted) {
      startExitWatch(existingPid)
      return { success: true, alreadyRunning: true }
    }
    return {
      success: false,
      error: `EasyTier 进程已在运行（PID: ${existingPid}）但无响应，请在任务管理器中结束 easytier-core.exe 后重试`,
    }
  }

  // 清理残留的 PID 文件
  clearPid()

  const mtu = config.mtu || 1380
  // 注1：--enable-magic-dns 在 EasyTier v2.6.x 不存在（会导致进程启动即退出），
  //      禁用 MagicDNS 用 --accept-dns false（v2.6.x 实测有效）。
  // 注2（2026-07-31 修复"虚拟网卡启动失败"）：虚拟网卡地址不能用 -i/--ipv4 0.0.0.0。
  //      -i/--ipv4 是本节点的虚拟网卡 IP，传 0.0.0.0 这个非法地址会让 wintun
  //      创建适配器失败（rust tun error Failed to create adapter）。
  //      改用 -d/--dhcp 由 EasyTier 自动分配虚拟 IP（默认从 10.0.0.1 起），
  //      虚拟 IP 通过本地 RPC（getStatus 解析 virtual_ipv4）读回展示。
  // 注3：easytier 文件日志（--file-log-level debug --file-log-dir）落盘到 ET_LOG_DIR，
  //      joinNetwork 验证失败时读取日志尾部返回真实退出原因。
  //      不能用 Start-Process -RedirectStandardError——与 -Verb RunAs 互斥。
  const args = [
    '-d',
    '--network-name', config.networkName,
    '--network-secret', config.networkSecret,
    '-p', config.serverAddr,
    '--hostname', config.nodeName,
    '--mtu', String(mtu),
    '-l', 'udp://0.0.0.0:0',
    '--accept-dns', 'false',
    '--multi-thread', 'true',
    '--rpc-portal', '127.0.0.1:15888',
    '--default-protocol', 'udp',
    '--file-log-level', 'debug',
    '--file-log-dir', ET_LOG_DIR,
  ]

  try {
    // NJ-34：提权启动 + 入网验证统一关进超时窗口（runJoinVerify）。
    // 无人值守场景 UAC 未确认时 PowerShell 长期阻塞，旧实现（固定等 2 秒后
    // 只查进程存活）要么永不 resolve、要么「进程活着但没连上」误报成功；
    // 现在窗口内必须达成「进程存活且 RPC 报告虚拟 IP 已分配」才算成功，
    // 否则清理 PID 状态并携带日志尾部真实原因回报失败。
    const outcome = await runJoinVerify(
      async () => {
        const r = await runElevatedAsync(EASYTIER_BIN, args)
        // PID 立即落盘（与旧实现一致）：验证期间主进程意外退出时，
        // 下次启动仍可凭 PID 文件收养残留进程（FIX-2026-0830-01 语义保留）
        if (r.pid > 0) savePid(r.pid)
        return r
      },
      {
        now: () => Date.now(),
        sleep: (ms) => new Promise<void>(resolve => setTimeout(resolve, ms)),
        isAlive: isProcessAlive,
        queryVirtualIp: async () => {
          try {
            const link = await queryLinkInfo(RPC_HOST, RPC_PORT)
            return link?.virtualIp ?? null
          } catch {
            return null
          }
        },
        readLogTail: () => readEasyTierLogTail(15),
      }
    )

    if (outcome.ok) {
      startExitWatch(outcome.pid)
      return { success: true, virtualIp: outcome.virtualIp }
    }

    // 失败回滚：清理 PID 状态。验证超时且进程仍存活时尽力普通终止
    // （提权进程大概率杀不掉，不再弹二次 UAC，追加手动清理指引），
    // 避免残留进程占用 rpc-portal 导致重试时新进程端口冲突。
    clearPid()
    if (outcome.phase === 'verify-timeout' && outcome.pid && await isProcessAlive(outcome.pid)) {
      await killProcessTree(outcome.pid)
      if (await isProcessAlive(outcome.pid)) {
        return {
          success: false,
          error: `${outcome.reason}（后台进程仍在运行，重试前请在任务管理器结束 easytier-core.exe）`,
        }
      }
    }
    return { success: false, error: outcome.reason }
  } catch (err: any) {
    return { success: false, error: err?.message || String(err) }
  }
}

/**
 * 离开 EasyTier 虚拟网络。
 *
 * 终止 easytier-core 子进程。
 * 由于子进程以管理员权限运行，需要通过 UAC 提权终止。
 */
export async function leaveNetwork(): Promise<{ success: boolean; error?: string }> {
  // 用户主动断开：停止退出监控（watcher 看到进程消失不得上报意外退出）
  intentionalStop = true
  stopExitWatch()

  const pid = loadPid()
  if (!pid) {
    // 没有 PID 文件，可能从未连接或已清理
    return { success: true }
  }

  // 检查进程是否存活
  if (!(await isProcessAlive(pid))) {
    clearPid()
    return { success: true }
  }

  // 先尝试普通终止（可能子进程不是提权启动的）
  let killed = await killProcessTree(pid)

  // 普通终止失败，尝试提权终止
  if (!killed) {
    killed = await killProcessTreeElevated(pid)
  }

  // 等待 1 秒让进程完全退出
  await new Promise(resolve => setTimeout(resolve, 1000))

  // 最终验证
  if (await isProcessAlive(pid)) {
    // 进程仍在运行（提权终止被拒等）→ 恢复监控：此时断开并未发生，
    // 进程后续退出仍属意外断开，需要提醒用户
    startExitWatch(pid)
    return { success: false, error: `无法终止 EasyTier 进程（PID: ${pid}），请手动在任务管理器中结束` }
  }

  clearPid()
  return { success: true }
}

/**
 * 查询 EasyTier 连接状态。
 *
 * 检查子进程是否存活，并通过本地 rpc-portal（127.0.0.1:15888）查询：
 *   - 本机虚拟 IP（ShowNodeInfo）
 *   - 本机 NAT 类型
 *   - 各 peer 的延迟/丢包/直连中转/NAT/速率（ListPeer + ListRoute 派生）
 *
 * 注：rpc-portal 是 protobuf RPC（非 HTTP REST，见 easytier-rpc.ts）。
 * 所有链路质量字段均"软呈现"——RPC 失败或字段缺失时省略，不影响 running/virtualIp。
 */
export async function getStatus(): Promise<EasyTierStatus> {
  if (!(await isEasyTierAvailable())) {
    return { running: false, error: 'EasyTier 二进制未找到' }
  }

  const pid = loadPid()
  if (!pid) {
    return { running: false }
  }

  if (!(await isProcessAlive(pid))) {
    clearPid()
    return { running: false }
  }

  const status: EasyTierStatus = { running: true, pid }

  // watcher 自愈：客户端重启后（崩溃/强杀残留场景）主进程没有 watcher，
  // 借 UI 的状态轮询在这里补启动，保证残留进程的意外退出也能被广播
  if (!exitWatchTimer) {
    startExitWatch(pid)
  }

  // 通过本地 rpc-portal 查询链路信息（失败则跳过，字段保持缺失）
  try {
    const link = await queryLinkInfo(RPC_HOST, RPC_PORT)
    if (link) {
      Object.assign(status, link)
    }
  } catch {
    // rpc-portal 查询失败不影响状态返回（进程可能在启动中）
  }

  return status
}

// ============================================================
// 链路质量派生（对齐 easytier-cli peer 的输出语义）
// ============================================================

/** rpc-portal 地址（与 joinNetwork 启动参数 --rpc-portal 一致） */
const RPC_HOST = '127.0.0.1'
const RPC_PORT = 15888

/** NAT 枚举（common.proto NatType）→ 显示名（对齐 CLI 的 Debug 格式） */
const NAT_TYPE_NAMES: Record<number, string> = {
  0: 'Unknown',
  1: 'OpenInternet',
  2: 'NoPAT',
  3: 'FullCone',
  4: 'Restricted',
  5: 'PortRestricted',
  6: 'Symmetric',
  7: 'SymUdpFirewall',
  8: 'SymmetricEasyInc',
  9: 'SymmetricEasyDec',
}

function natTypeName(n?: number): string | undefined {
  return n === undefined ? undefined : (NAT_TYPE_NAMES[n] ?? 'Unknown')
}

/**
 * cost → 直连/中转 判定（对齐 utils.rs cost_to_str + 设计稿 R5 文案"直连/中转"）。
 * cost==1 → 'p2p'（直连）；cost>1 → 'relay(n)'（n 跳中转）。
 */
function costToTunnelProto(cost?: number): string | undefined {
  if (cost === undefined) return undefined
  return cost === 1 ? 'p2p' : `relay(${cost})`
}

/** 速率采样缓存：peer 维度的 (rxBytes, txBytes, timestamp)，用于两次采样差值算速率 */
let lastSample: { at: number; perPeer: Map<number, { rx: number; tx: number }> } | null = null

/**
 * 从 rpc-portal 聚合链路质量信息。
 * 返回可直接合并进 EasyTierStatus 的字段；任何一步失败返回 null（字段保持缺失）。
 */
async function queryLinkInfo(host: string, port: number): Promise<Partial<EasyTierStatus> | null> {
  // 并行拉取三类数据（本机节点信息 + peer 列表 + 路由表）
  const [nodeInfo, peerList, routes] = await Promise.all([
    rpcShowNodeInfo(host, port),
    rpcListPeer(host, port),
    rpcListRoute(host, port),
  ])

  // 至少需要 nodeInfo（本机虚拟 IP / NAT）才算成功；否则视为 RPC 不可用
  if (!nodeInfo && !peerList && !routes) return null

  const out: Partial<EasyTierStatus> = {}

  // 本机虚拟 IP（剥离前缀，如 10.126.126.99/24 → 10.126.126.99）
  const selfCidr = nodeInfo?.ipv4Addr ?? peerList?.myInfo?.ipv4Addr
  if (selfCidr) {
    out.virtualIp = selfCidr.split('/')[0]
  }

  // 本机 NAT（udp + tcp）
  const selfStun = nodeInfo?.stun ?? peerList?.myInfo?.stun
  const selfNat = natTypeName(selfStun?.udpNatType)
  const selfTcpNat = natTypeName(selfStun?.tcpNatType)
  if (selfNat) out.natType = selfNat

  // 汇总速率（对所有直连 peer 求和），并构建 per-peer 链路
  const routeByPeerId = new Map<number, EtRoute>()
  for (const r of routes ?? []) {
    if (r.peerId !== undefined) routeByPeerId.set(r.peerId, r)
  }

  const now = Date.now()
  const curSample = new Map<number, { rx: number; tx: number }>()
  const prevSample = lastSample
  const dtSec = prevSample ? (now - prevSample.at) / 1000 : 0

  const peers: EasyTierPeerLink[] = []
  let hasRate = false

  for (const peer of peerList?.peers ?? []) {
    if (peer.peerId === undefined) continue
    const route = routeByPeerId.get(peer.peerId)
    const link = buildPeerLink(peer, route, prevSample?.perPeer, dtSec)
    peers.push(link)

    // 累计速率（仅当有两次采样）
    const rx = peer.conns.reduce((s, c) => s + (c.stats?.rxBytes ?? 0), 0)
    const tx = peer.conns.reduce((s, c) => s + (c.stats?.txBytes ?? 0), 0)
    curSample.set(peer.peerId, { rx, tx })
  }

  // 计算本机总速率（若有上次采样）
  if (prevSample && dtSec > 0.2) {
    let rxRate = 0
    let txRate = 0
    curSample.forEach((cur, pid) => {
      const prev = prevSample.perPeer.get(pid)
      if (!prev) return
      rxRate += Math.max(0, (cur.rx - prev.rx) / dtSec)
      txRate += Math.max(0, (cur.tx - prev.tx) / dtSec)
      hasRate = true
    })
    if (hasRate) {
      out.link = {
        natType: selfNat,
        tcpNatType: selfTcpNat,
        rxBps: Math.round(rxRate),
        txBps: Math.round(txRate),
        peerCount: peers.length,
      }
    }
  }
  if (!out.link && (selfNat || selfTcpNat || peers.length > 0)) {
    out.link = { natType: selfNat, tcpNatType: selfTcpNat, peerCount: peers.length }
  }

  lastSample = { at: now, perPeer: curSample }

  if (peers.length > 0) out.peers = peers

  return out
}

/**
 * 由 PeerInfo + Route 派生单个 peer 的链路质量（镜像 easytier-cli 的 PeerTableItem 逻辑）。
 */
function buildPeerLink(
  peer: EtPeerInfo,
  route: EtRoute | undefined,
  prevPerPeer: Map<number, { rx: number; tx: number }> | undefined,
  dtSec: number
): EasyTierPeerLink {
  const link: EasyTierPeerLink = {
    peerId: peer.peerId,
    hostname: route?.hostname,
    ip: route?.ipv4,
    cost: route?.cost,
    tunnelProto: costToTunnelProto(route?.cost),
    natType: natTypeName(route?.stun?.udpNatType),
  }

  // 延迟（对齐 CLI）：cost==1 用连接延迟（latency_us/1000），否则用路由 path_latency（latency_first 优先）
  const latMs = getLatencyMs(peer)
  if (route?.cost === 1) {
    if (latMs !== undefined) link.latMs = Math.round(latMs * 100) / 100
  } else {
    const pathLat = route?.pathLatencyLatencyFirst ?? route?.pathLatency
    if (pathLat !== undefined) link.latMs = pathLat
  }

  // 丢包率（对齐 CLI）：默认连接优先，否则取第一个
  const loss = getLossRate(peer)
  if (loss !== undefined) link.lossRate = Math.round(loss * 10000) / 10000

  // 累计字节 + 速率
  const rx = peer.conns.reduce((s, c) => s + (c.stats?.rxBytes ?? 0), 0)
  const tx = peer.conns.reduce((s, c) => s + (c.stats?.txBytes ?? 0), 0)
  if (rx > 0) link.rxBytes = rx
  if (tx > 0) link.txBytes = tx

  if (prevPerPeer && dtSec > 0.2 && peer.peerId !== undefined) {
    const prev = prevPerPeer.get(peer.peerId)
    if (prev) {
      const rxRate = Math.max(0, (rx - prev.rx) / dtSec)
      const txRate = Math.max(0, (tx - prev.tx) / dtSec)
      link.rxBps = Math.round(rxRate)
      link.txBps = Math.round(txRate)
    }
  }

  return link
}

/** 镜像 proto/api.rs PeerRoutePair::get_latency_ms —— 默认连接优先，否则取最小 latency_us */
function getLatencyMs(peer: EtPeerInfo): number | undefined {
  let min: number | undefined
  for (const conn of peer.conns) {
    const us = conn.stats?.latencyUs
    if (us === undefined) continue
    if (peer.defaultConnId !== undefined && conn.connId !== undefined && conn.connId === peer.defaultConnId) {
      return us / 1000
    }
    if (min === undefined || us < min) min = us
  }
  return min === undefined ? undefined : min / 1000
}

/** 镜像 get_loss_rate —— 默认连接优先，否则取第一个 */
function getLossRate(peer: EtPeerInfo): number | undefined {
  let first: number | undefined
  for (const conn of peer.conns) {
    if (conn.lossRate === undefined) continue
    if (peer.defaultConnId !== undefined && conn.connId !== undefined && conn.connId === peer.defaultConnId) {
      return conn.lossRate
    }
    if (first === undefined) first = conn.lossRate
  }
  return first
}

/**
 * 获取诊断信息（用于 UI 展示和调试）。
 *
 * 包含二进制/PID 状态，以及（若子进程存活）本机 NAT 与在线 peer 数。
 */
export async function getDiagnostics(): Promise<string> {
  const base = `EasyTier Diagnostics:
- Binary exists: ${fs.existsSync(EASYTIER_BIN)}
- Binary path: ${EASYTIER_BIN}
- PID file: ${PID_FILE}
- PID file exists: ${fs.existsSync(PID_FILE)}
- PID: ${loadPid() || 'none'}
- RPC portal: http://${RPC_HOST}:${RPC_PORT}
`
  // 若子进程存活，追加链路质量摘要（软呈现，失败则省略）
  try {
    const pid = loadPid()
    if (pid && (await isProcessAlive(pid))) {
      const link = await queryLinkInfo(RPC_HOST, RPC_PORT)
      if (link) {
        return (
          base +
          `- Virtual IP: ${link.virtualIp || 'unknown'}
- NAT type (UDP): ${link.natType || 'unknown'}
- Online peers: ${link.link?.peerCount ?? 0}
- RX rate: ${link.link?.rxBps !== undefined ? link.link.rxBps + ' B/s' : 'n/a'}
- TX rate: ${link.link?.txBps !== undefined ? link.link.txBps + ' B/s' : 'n/a'}
`
        )
      }
    }
  } catch {
    // 忽略，返回基础诊断
  }
  return base
}
