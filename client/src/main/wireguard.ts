/**
 * WireGuard Tunnel Manager (Main Process)
 *
 * 内置 wireguard.exe + wintun.dll，通过 UAC 提权运行 /installtunnelservice。
 * 应用退出时自动卸载隧道，无需用户手动清理。
 * getTunnelStatus 使用 sc query 查询服务状态（不需要管理员权限）。
 * 架构：Headscale 控制面（后端）+ 原生 WireGuard 隧道（客户端）
 */

import { execFile, spawn } from 'child_process'
import { promisify } from 'util'
import path from 'path'
import fs from 'fs'
import os from 'os'
import { safeStorage } from 'electron'

const execFileAsync = promisify(execFile)

import { fileURLToPath } from 'url'
const __filename = fileURLToPath(import.meta.url)
const _dirname = path.dirname(__filename)

// 开发环境：从 node_modules 读取
// 生产环境：从 resources/wireguard 读取（electron-builder extraResources）
function resolveWgPath(filename: string): string {
  const devPath = path.join(_dirname, '../../node_modules/the-wireguard-effect/dist', filename)
  const prodPath = path.join(process.resourcesPath, 'wireguard', filename)
  // 优先使用开发路径（开发环境），不存在则用生产路径
  return fs.existsSync(devPath) ? devPath : prodPath
}

const WG_BINARY = resolveWgPath('win32-amd64-wireguard.exe')
const WG_GO_BINARY = resolveWgPath('win32-amd64-wireguard-go.exe')
const WINTUN_DLL = resolveWgPath('wintun.dll')

const TUNNEL_NAME = 'rrt-vnet'
// WireGuard 隧道服务名：wireguard.exe /installtunnelservice 会创建名为 WireGuardTunnel$<TUNNEL_NAME> 的服务
const SERVICE_NAME = `WireGuardTunnel$${TUNNEL_NAME}`
const CONFIG_DIR = path.join(os.homedir(), 'AppData', 'Local', 'RidgeRiceTalk', 'wireguard')

interface WireGuardConfig {
  privateKey: string
  address: string
  dns?: string
  peers: {
    publicKey: string
    allowedIPs: string
    endpoint: string
    persistentKeepalive?: number
  }[]
}

function ensureConfigDir(): void {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true })
  }
}

function generateConfigFile(config: WireGuardConfig, includePrivateKey: boolean = true): string {
  let conf = `[Interface]\n`
  // NL-02: 私钥加密存储，.conf 文件中使用占位符
  conf += `PrivateKey = ${includePrivateKey ? config.privateKey : '__ENCRYPTED_KEY__'}\n`
  conf += `Address = ${config.address}\n`
  if (config.dns) conf += `DNS = ${config.dns}\n`
  conf += `\n`

  for (const peer of config.peers) {
    conf += `[Peer]\n`
    conf += `PublicKey = ${peer.publicKey}\n`
    conf += `AllowedIPs = ${peer.allowedIPs}\n`
    conf += `Endpoint = ${peer.endpoint}\n`
    if (peer.persistentKeepalive) {
      conf += `PersistentKeepalive = ${peer.persistentKeepalive}\n`
    }
    conf += `\n`
  }

  return conf
}

// NL-02: 加密私钥并存储到 .key 文件
// C-8: safeStorage 不可用时由调用方（installTunnel）提前拒绝，此函数不会走到降级分支
function saveEncryptedPrivateKey(privateKey: string): void {
  if (!safeStorage.isEncryptionAvailable()) {
    // 理论上不会走到这里——installTunnel 已在入口处拦截
    throw new Error('safeStorage 不可用，无法加密私钥')
  }
  const keyPath = path.join(CONFIG_DIR, `${TUNNEL_NAME}.key`)
  const encrypted = safeStorage.encryptString(privateKey).toString('base64')
  fs.writeFileSync(keyPath, encrypted, { mode: 0o600, encoding: 'utf-8' })
}

/**
 * 通过 UAC 提权运行命令（Windows）。
 * 使用 PowerShell Start-Process -Verb RunAs 触发 UAC 弹窗。
 * -Wait 确保等待命令完成。
 * 返回 PowerShell 进程的退出码。
 */
function runElevated(filePath: string, args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    // 构造 PowerShell 命令字符串
    // Start-Process -FilePath "..." -ArgumentList "...","..." -Verb RunAs -Wait -PassThru
    const escapedFilePath = `"${filePath}"`
    const escapedArgs = args.map(a => `"${a}"`).join(',')
    const psCommand = `Start-Process -FilePath ${escapedFilePath} -ArgumentList ${escapedArgs} -Verb RunAs -Wait -PassThru | Select-Object -ExpandProperty ExitCode`

    const ps = spawn('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      psCommand
    ], {
      windowsHide: true,
    })

    let stderr = ''
    let stdout = ''
    ps.stdout.on('data', (d) => { stdout += d.toString() })
    ps.stderr.on('data', (d) => { stderr += d.toString() })
    ps.on('close', (code) => {
      // PowerShell 退出码：0 表示成功，其他表示失败
      // 但 Start-Process -PassThru 返回的是被提权进程的退出码
      const exitCodeStr = stdout.trim()
      const elevatedCode = parseInt(exitCodeStr, 10)
      if (!isNaN(elevatedCode)) {
        resolve({ code: elevatedCode, stderr })
      } else {
        resolve({ code: code ?? -1, stderr })
      }
    })
    ps.on('error', (err) => {
      resolve({ code: -1, stderr: err.message })
    })
  })
}

export async function isWireGuardAvailable(): Promise<boolean> {
  return fs.existsSync(WG_BINARY) && fs.existsSync(WG_GO_BINARY) && fs.existsSync(WINTUN_DLL)
}

export async function installTunnel(config: WireGuardConfig): Promise<{ success: boolean; error?: string }> {
  if (!(await isWireGuardAvailable())) {
    return { success: false, error: 'WireGuard 组件未找到' }
  }

  // Input validation: ensure required config fields are present
  if (!config || typeof config !== 'object') {
    return { success: false, error: '无效的配置对象' }
  }
  if (!config.privateKey || typeof config.privateKey !== 'string' || config.privateKey.length === 0) {
    return { success: false, error: '缺少 privateKey' }
  }
  if (!config.address || typeof config.address !== 'string') {
    return { success: false, error: '缺少 address' }
  }
  if (!Array.isArray(config.peers) || config.peers.length === 0) {
    return { success: false, error: '缺少 peers' }
  }
  for (const peer of config.peers) {
    if (!peer.publicKey || !peer.allowedIPs || !peer.endpoint) {
      return { success: false, error: 'peer 配置不完整（需要 publicKey/allowedIPs/endpoint）' }
    }
  }

  // C-8: safeStorage 可用性检查——不可用时拒绝安装，避免私钥以明文落盘
  if (!safeStorage.isEncryptionAvailable()) {
    return { success: false, error: 'safeStorage 不可用，拒绝保存私钥。请确保系统支持安全存储。' }
  }

  try {
    ensureConfigDir()

    // Copy wintun.dll to a location where wireguard-go can find it
    const wintunDest = path.join(CONFIG_DIR, 'wintun.dll')
    if (!fs.existsSync(wintunDest)) {
      fs.copyFileSync(WINTUN_DLL, wintunDest)
    }

    // NL-02: 加密私钥并存储到 .key 文件
    saveEncryptedPrivateKey(config.privateKey)

    // 持久化 .conf 文件（PrivateKey 使用占位符，防止明文私钥落盘）
    const configPath = path.join(CONFIG_DIR, `${TUNNEL_NAME}.conf`)
    const persistedConfig = generateConfigFile(config, false)
    fs.writeFileSync(configPath, persistedConfig, { mode: 0o600, encoding: 'utf-8' })

    // 生成临时 .conf 文件（包含解密后的私钥）用于安装隧道
    const tempConfigPath = path.join(CONFIG_DIR, `${TUNNEL_NAME}.tmp.conf`)
    const tempConfigContent = generateConfigFile(config, true)
    fs.writeFileSync(tempConfigPath, tempConfigContent, { mode: 0o600, encoding: 'utf-8' })

    try {
      // 通过 UAC 提权运行 wireguard.exe /installtunnelservice
      // wireguard.exe /installtunnelservice 会安装并启动 WireGuardTunnel$rrt-vnet 服务
      const result = await runElevated(WG_BINARY, ['/installtunnelservice', tempConfigPath])
      if (result.code !== 0) {
        // 退出码 0 表示成功；非 0 可能是已存在或失败
        // wireguard.exe /installtunnelservice 成功时通常返回 0
        // 如果隧道已存在，尝试先卸载再重装
        if (result.code !== 0) {
          // 尝试查询服务是否已存在（可能已经安装成功）
          const status = await getTunnelStatus()
          if (status.installed) {
            // 已安装，视为成功
            return { success: true }
          }
          return { success: false, error: `wireguard.exe 退出码 ${result.code}。可能需要管理员权限，或隧道已存在。${result.stderr}` }
        }
      }
    } finally {
      // NL-02: 安装完成后立即删除临时配置文件，防止明文私钥残留磁盘
      try {
        fs.unlinkSync(tempConfigPath)
      } catch (cleanupErr: any) {
        console.warn(`[wireguard] 清理临时配置文件失败: ${cleanupErr?.message || cleanupErr}`)
      }
    }

    return { success: true }
  } catch (err: any) {
    const msg = err.stderr || err.message || String(err)
    if (msg.includes('already exists') || msg.includes('already registered')) {
      return { success: true } // already installed
    }
    return { success: false, error: msg }
  }
}

export async function uninstallTunnel(): Promise<{ success: boolean; error?: string }> {
  if (!(await isWireGuardAvailable())) {
    return { success: false, error: 'WireGuard 组件未找到' }
  }

  try {
    // 通过 UAC 提权运行 wireguard.exe /uninstalltunnelservice
    const result = await runElevated(WG_BINARY, ['/uninstalltunnelservice', TUNNEL_NAME])
    // 退出码 0 表示成功；如果隧道不存在，也视为成功
    if (result.code !== 0) {
      // 检查服务是否还存在
      const status = await getTunnelStatus()
      if (!status.installed) {
        // 服务已不存在，视为成功
      } else {
        // 不阻塞退出流程，仅记录警告
        console.warn(`[wireguard] 卸载隧道返回非零退出码 ${result.code}: ${result.stderr}`)
      }
    }

    // C-05: 卸载隧道后清理配置文件，防止私钥残留磁盘
    const configPath = path.join(CONFIG_DIR, `${TUNNEL_NAME}.conf`)
    if (fs.existsSync(configPath)) {
      try {
        fs.unlinkSync(configPath)
      } catch (cleanupErr: any) {
        console.warn(`[wireguard] 清理配置文件失败: ${cleanupErr.message}`)
      }
    }

    // NL-02: 清理加密私钥文件
    const keyPath = path.join(CONFIG_DIR, `${TUNNEL_NAME}.key`)
    if (fs.existsSync(keyPath)) {
      try {
        fs.unlinkSync(keyPath)
      } catch (cleanupErr: any) {
        console.warn(`[wireguard] 清理私钥文件失败: ${cleanupErr.message}`)
      }
    }

    return { success: true }
  } catch (err: any) {
    const msg = err.stderr || err.message || String(err)
    if (msg.includes('not found') || msg.includes('does not exist')) {
      // 隧道已不存在，清理残留配置文件
      const configPath = path.join(CONFIG_DIR, `${TUNNEL_NAME}.conf`)
      if (fs.existsSync(configPath)) {
        try { fs.unlinkSync(configPath) } catch { /* ignore */ }
      }
      const keyPath = path.join(CONFIG_DIR, `${TUNNEL_NAME}.key`)
      if (fs.existsSync(keyPath)) {
        try { fs.unlinkSync(keyPath) } catch { /* ignore */ }
      }
      return { success: true }
    }
    return { success: false, error: msg }
  }
}

/**
 * 查询隧道状态。
 * 使用 sc query 查询 WireGuardTunnel$rrt-vnet 服务状态（不需要管理员权限）。
 */
export async function getTunnelStatus(): Promise<{
  installed: boolean
  running: boolean
  localIp?: string
  error?: string
}> {
  if (!(await isWireGuardAvailable())) {
    return { installed: false, running: false, error: 'WireGuard 组件未找到' }
  }

  try {
    // 使用 sc query 查询服务状态（不需要管理员权限）
    const { stdout } = await execFileAsync('sc', ['query', SERVICE_NAME])
    // sc query 输出格式：
    // SERVICE_NAME: WireGuardTunnel$rrt-vnet
    //         TYPE               : 10  WIN32_OWN_STATE
    //         STATE              : 4  RUNNING (STOPPABLE)
    // ...
    const stateMatch = stdout.match(/STATE\s*:\s*\d+\s*(\w+)/i)
    const isRunning = stateMatch ? stateMatch[1].toUpperCase() === 'RUNNING' : false
    const isInstalled = !!stateMatch || stdout.includes(SERVICE_NAME)

    if (!isInstalled) {
      return { installed: false, running: false }
    }

    // L-08: 从配置文件读取 Address 字段作为 localIp 返回
    let localIp: string | undefined
    try {
      const configPath = path.join(CONFIG_DIR, `${TUNNEL_NAME}.conf`)
      if (fs.existsSync(configPath)) {
        const content = fs.readFileSync(configPath, 'utf-8')
        const match = content.match(/^Address\s*=\s*(.+)$/m)
        if (match) {
          // Address 可能是 CIDR 格式（如 10.0.0.2/24），取 IP 部分
          localIp = match[1].trim().split('/')[0]
        }
      }
    } catch (readErr: any) {
      console.warn(`[wireguard] 读取配置文件失败: ${readErr?.message || readErr}`)
    }

    return { installed: true, running: isRunning, localIp }
  } catch (err: any) {
    // sc query 在服务不存在时返回非零退出码，stderr 包含 "FAILED 1060"
    const msg = err.message || String(err)
    if (msg.includes('1060') || msg.includes('does not exist') || msg.includes('FAILED')) {
      // 服务不存在
      return { installed: false, running: false }
    }
    return { installed: false, running: false, error: msg }
  }
}

export function getWireGuardDiagnostics(): string {
  return `WireGuard Diagnostics:
- WG_BINARY exists: ${fs.existsSync(WG_BINARY)}
- WG_BINARY path: ${WG_BINARY}
- WG_GO_BINARY exists: ${fs.existsSync(WG_GO_BINARY)}
- WINTUN_DLL exists: ${fs.existsSync(WINTUN_DLL)}
- CONFIG_DIR: ${CONFIG_DIR}
- Tunnel name: ${TUNNEL_NAME}
- Service name: ${SERVICE_NAME}
`
}
