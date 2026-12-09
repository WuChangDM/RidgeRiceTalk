import { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, nativeImage, Notification, dialog, shell, safeStorage, session, desktopCapturer, screen, clipboard, MessageChannelMain, powerMonitor, net } from 'electron'
import { autoUpdater } from 'electron-updater'
import os from 'os'
import path from 'path'
import fs from 'fs'
import dns from 'dns'
import { promisify } from 'util'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'
import { isWireGuardAvailable, installTunnel, uninstallTunnel, getTunnelStatus, getWireGuardDiagnostics } from './wireguard'
import { isEasyTierAvailable, joinNetwork as easytierJoin, leaveNetwork as easytierLeave, getStatus as easytierGetStatus, getDiagnostics as easytierGetDiagnostics, getEasyTierBinPath, setUnexpectedExitListener } from './easytier'
import { normalizeUrl, hasExplicitPort } from './url-resolve'
import { createDeviceIdProvider, createFileDeviceIdStore } from './deviceId'
import {
  appendDiagnosticsLog,
  buildDiagnosticsBundle,
  writeDiagnosticsBundleTo,
  EASYTIER_LOG_FILE,
  type EasyTierDiagnostics,
  type PortableDiagnostics,
} from './diagnostics'
import { appendBenchLogLine, resolveBenchLogPath } from './benchLog'
import { rewriteDesktopOrigin } from './origin-rewrite'
import {
  startControl as remoteControlStart,
  stopControl as remoteControlStop,
  moveMouse as remoteControlMoveMouse,
  mouseButton as remoteControlMouseButton,
  scrollWheel as remoteControlScrollWheel,
  keyTap as remoteControlKeyTap,
  keyEvent as remoteControlKeyEvent,
  isControlActive as remoteControlIsControlActive,
} from './remoteControl'
import { createNativeVoiceOrchestrator, type NativeVoiceOrchestrator, type NativeVoiceStartOptions } from './nativeVoice'
import {
  createInitialVoiceGraphState,
  mergeVoiceGraphState,
  shouldAcceptVoiceGraphReport,
  type VoiceGraphReport,
} from './voiceGraphState'
import type { SwitchMode } from './nativeVoiceOwner'
import { decideVideoOwner, resolveVideoSwitchMode, effectiveVideoSwitchMode, isE2eeSessionKey } from './nativeVideoOwner'
import { diagnoseVoiceConnectivity } from './voiceDiagnose'
import { runNetworkProbe } from './networkProbe'
import { resolveUserDataDir, portableMarkerContent, migrateLegacyUserData, portableModeLogLine, PORTABLE_MODE_LOG_NAME, ENV_PORTABLE_EXE_DIR, ENV_USER_DATA_OVERRIDE } from './portableData'

// Re-export 以便外部模块（如测试）通过 main 模块路径仍可访问这些工具函数。
export { normalizeUrl, hasExplicitPort } from './url-resolve'

const __filename = fileURLToPath(import.meta.url)
const _dirname = path.dirname(__filename)
// ESM 打包后无全局 require，用 createRequire 供原生 .node 模块加载
const nodeRequire = createRequire(import.meta.url)

// ========== 绿色版（便携版）数据目录（必须早于任何 app.getPath 调用） ==========
// 便携版把数据放 exe 同级 data/（可随绿色目录/U 盘整体拷贝）；不可写时回退默认并记录原因。
// task-134：解析结果留档供「导出诊断包」使用（只含路径与原因，不含凭据）。
let portableDiagnostics: PortableDiagnostics = { mode: 'none', dir: '' }
try {
  const legacyUserDataDir = app.getPath('userData')
  const resolved = resolveUserDataDir({
    portableExeDir: process.env[ENV_PORTABLE_EXE_DIR],
    overrideDir: process.env[ENV_USER_DATA_OVERRIDE],
  })
  if (resolved.dir) {
    portableDiagnostics = { mode: resolved.reason, dir: resolved.dir }
    app.setPath('userData', resolved.dir)
    try { app.setPath('sessionData', resolved.dir) } catch { /* 旧版 Electron 无该 path */ }
    try {
      const marker = path.join(resolved.dir, '.portable')
      if (!fs.existsSync(marker)) fs.writeFileSync(marker, portableMarkerContent(app.getVersion()), 'utf-8')
    } catch { /* 标记文件失败不影响启动 */ }
    // PKG-2：每次启动留一行「生效模式」，便于支持从磁盘判断数据到底在哪
    try {
      fs.appendFileSync(
        path.join(resolved.dir, PORTABLE_MODE_LOG_NAME),
        portableModeLogLine('portable', { actualDir: resolved.dir }) + String.fromCharCode(10),
        'utf-8',
      )
    } catch { /* ignore */ }
    // 首次便携启动：从旧 %APPDATA% 迁移账号/服务器/窗口状态（保守，不覆盖新数据）
    if (resolved.reason === 'portable') {
      const m = migrateLegacyUserData(legacyUserDataDir, resolved.dir)
      if (!m.skipped) {
        try {
          fs.appendFileSync(
            path.join(resolved.dir, PORTABLE_MODE_LOG_NAME),
            '[' + new Date().toISOString() + '] 已从旧目录迁移：' + m.migrated.join(', ') + '（源：' + legacyUserDataDir + '）' + String.fromCharCode(10),
            'utf-8',
          )
        } catch { /* ignore */ }
      }
    }
  } else if (resolved.reason === 'portable-unwritable' && resolved.portableCandidate) {
    // task-134：便携目录不可写时也留档（用户绿色包「数据没落盘」的第一现场）
    portableDiagnostics = {
      mode: resolved.reason,
      dir: app.getPath('userData'),
      candidate: resolved.portableCandidate,
      probeError: resolved.probeError || null,
    }
    // PKG-2：回退也要留结构化痕迹（普通安装版无 .portable，单看目录无法区分「没走便携」还是「便携失败回退」）
    try {
      const actualDir = app.getPath('userData')
      const fallbackLog = path.join(actualDir, PORTABLE_MODE_LOG_NAME)
      const reason = resolved.probeError || 'unknown'
      const structured = portableModeLogLine('fallback', {
        candidate: resolved.portableCandidate,
        error: reason,
        actualDir,
      }) + String.fromCharCode(10)
      const human = '[' + new Date().toISOString() + '] 便携数据目录不可写：' + resolved.portableCandidate + '（原因：' + reason + '），已回退默认用户目录：' + actualDir + String.fromCharCode(10)
      fs.appendFileSync(fallbackLog, structured + human, 'utf-8')
    } catch { /* ignore */ }
  }
} catch { /* 解析失败绝不影响启动 */ }
if (!portableDiagnostics.dir) portableDiagnostics = { mode: 'none', dir: app.getPath('userData') }

// ========== 启动即生效的崩溃日志（诊断用，优先于一切代码） ==========
// 把 uncaughtException / unhandledRejection 完整堆栈写到 userData/crash.log，
// 覆盖 Electron 默认的 "A JavaScript error occurred in the main process" 黑盒对话框。
try {
  const crashLog = path.join(app.getPath('userData'), 'rrt-crash.log')
  const writeCrash = (kind: string, err: unknown) => {
    try {
      const stack = err instanceof Error ? (err.stack || err.message) : String(err)
      fs.appendFileSync(crashLog, `\n[${new Date().toISOString()}] ${kind}\n${stack}\n`, 'utf-8')
    } catch { /* 写日志失败不影响 */ }
  }
  process.on('uncaughtException', (e) => writeCrash('uncaughtException', e))
  process.on('unhandledRejection', (r) => writeCrash('unhandledRejection', r))
} catch { /* app 未就绪时静默 */ }

const isDev = !!process.env.VITE_DEV_SERVER_URL

// 测试/调试支持：通过环境变量 RRT_DEBUG_PORT 启用 CDP 远程调试端口
if (process.env.RRT_DEBUG_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.RRT_DEBUG_PORT)
  app.commandLine.appendSwitch('remote-allow-origins', '*')
}

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null

// L-05: 替代 app.quitting（Electron App 无此标准属性），使用模块级布尔变量保证类型安全
let isQuitting = false

// ========== 本地数据存储 ==========

const USER_DATA_DIR = app.getPath('userData')
const SERVERS_FILE = path.join(USER_DATA_DIR, 'servers.json')
const CREDS_FILE = path.join(USER_DATA_DIR, 'credentials.json')
const WINDOW_STATE_FILE = path.join(USER_DATA_DIR, 'window-state.json')

function loadJson<T>(filePath: string, defaultValue: T): T {
  try {
    if (fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
      if (data && typeof data === 'object') return data as T
    }
  } catch (e) {
    console.error(`Failed to load ${filePath}:`, e)
  }
  return defaultValue
}

function saveJson(filePath: string, data: unknown) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8')
  } catch (e) {
    console.error(`Failed to save ${filePath}:`, e)
  }
}

function loadServersFromDisk(): { id: string; name: string; url: string }[] {
  const data = loadJson<{ servers?: unknown[] }>(SERVERS_FILE, {})
  if (Array.isArray(data.servers)) return data.servers as { id: string; name: string; url: string }[]
  return []
}

function saveServersToDisk(servers: { id: string; name: string; url: string }[]) {
  saveJson(SERVERS_FILE, { servers })
}

// Credentials per-server: { [serverUrl]: { email, password?, token, refreshToken, rememberMe?, autoLogin? } }
// password 仅在用户勾选"记住密码"时存在，整体经 safeStorage 加密落盘（见 saveCredsToDisk）。
type CredsMap = Record<string, { email?: string; password?: string; token?: string; refreshToken?: string; rememberMe?: boolean; autoLogin?: boolean }>
function loadCredsFromDisk(): CredsMap {
  try {
    if (!fs.existsSync(CREDS_FILE)) return {}
    const raw = fs.readFileSync(CREDS_FILE, 'utf-8').trim()

    // 尝试 base64 解码 + safeStorage 解密
    if (safeStorage.isEncryptionAvailable()) {
      try {
        const buffer = Buffer.from(raw, 'base64')
        const decrypted = safeStorage.decryptString(buffer)
        const data = JSON.parse(decrypted)
        if (data && typeof data === 'object') return data as CredsMap
      } catch {
        // 解密失败，可能是旧格式明文，尝试明文解析
      }
    }

    // 兼容旧格式：明文 JSON 解析
    try {
      const data = JSON.parse(raw)
      if (data && typeof data === 'object') {
        // 旧格式明文读取成功，重新加密保存
        saveCredsToDisk(data)
        return data as CredsMap
      }
    } catch {
      // 明文解析也失败
    }
  } catch (e) {
    console.error(`Failed to load ${CREDS_FILE}:`, e)
  }
  return {}
}

function saveCredsToDisk(creds: Record<string, unknown>) {
  try {
    // 凭据（含密码，当用户勾选"记住密码"时）整体经 safeStorage(DPAPI/Keychain/libsecret)
    // 加密后落盘——密文仅在当前系统用户上下文可解密，绝不写明文。
    // （2026-07-27 起按产品决定保留密码以支持"记住密码+自动登录"，见 memory/credential-storage-policy）
    const json = JSON.stringify(creds)
    if (safeStorage.isEncryptionAvailable()) {
      const encrypted = safeStorage.encryptString(json)
      fs.writeFileSync(CREDS_FILE, encrypted.toString('base64'), 'utf-8')
    } else {
      // C-05: safeStorage 不可用时拒绝保存（而非回退明文），防止凭据明文落盘
      console.error('[safeStorage] Encryption not available, refusing to save credentials to disk')
      throw new Error('安全存储不可用，无法保存凭据。请确保系统支持 safeStorage（Windows DPAPI/macOS Keychain/Linux libsecret）')
    }
  } catch (e) {
    console.error(`Failed to save ${CREDS_FILE}:`, e)
    throw e
  }
}

function clearCredsForServer(serverUrl: string) {
  const creds = loadCredsFromDisk()
  delete creds[serverUrl]
  saveCredsToDisk(creds)
}

// Window state
interface WindowState {
  width: number
  height: number
  x?: number
  y?: number
  maximized?: boolean
}

function loadWindowState(): WindowState {
  return loadJson<WindowState>(WINDOW_STATE_FILE, { width: 1024, height: 768 })
}

// FIX-2026-0808-02: 校验保存的窗口位置是否落在任意显示器的可视工作区内。
// 若位置越界（如分辨率/显示器拓扑变化后遗留的屏幕外坐标），忽略 x/y 让窗口居中，
// 避免窗口恢复到屏幕外导致"看不到窗口、任务栏点击无反应"。
function sanitizeWindowState(state: WindowState): WindowState {
  if (state.x === undefined || state.y === undefined) return state
  try {
    const displays = screen.getAllDisplays()
    const onVisibleScreen = displays.some((d) => {
      const wa = d.workArea
      // 窗口主体（至少保留 100px）须落在某显示器工作区内，否则视为越界
      const inX = state.x! + 100 < wa.x + wa.width && state.x! + state.width - 100 > wa.x
      const inY = state.y! + 100 < wa.y + wa.height && state.y! + state.height - 100 > wa.y
      return inX && inY
    })
    if (!onVisibleScreen) {
      console.warn(`[window] saved position (${state.x}, ${state.y}) is off-screen; centering window`)
      return { width: state.width, height: state.height, maximized: state.maximized }
    }
  } catch (e) {
    console.warn('[window] screen bounds check failed; using saved position', e)
  }
  return state
}

function saveWindowState(state: WindowState) {
  saveJson(WINDOW_STATE_FILE, state)
}

// ========== 系统设置缓存（由 renderer localStorage 同步） ==========

const systemSettings = {
  minimizeToTray: true,
  exitConfirm: false,
}

async function refreshSystemSettings() {
  if (!mainWindow) return
  try {
    const raw = await mainWindow.webContents.executeJavaScript(`localStorage.getItem('rrt_settings_system')`)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (typeof parsed.minimizeToTray === 'boolean') systemSettings.minimizeToTray = parsed.minimizeToTray
      if (typeof parsed.exitConfirm === 'boolean') systemSettings.exitConfirm = parsed.exitConfirm
    }
  } catch {
    // renderer 未就绪或读取失败，保留缓存值
  }
  // U7 界面缩放启动恢复：读同一 localStorage 键（渲染层 appearanceSettings 维护），
  // did-finish-load 后立即应用，避免「先 100% 再跳档」的闪变。
  try {
    const rawAppearance = await mainWindow.webContents.executeJavaScript(`localStorage.getItem('rrt_settings_appearance')`)
    if (rawAppearance) {
      const parsed = JSON.parse(rawAppearance)
      if (typeof parsed.zoom === 'number' && parsed.zoom > 0.5 && parsed.zoom <= 2) {
        mainWindow.webContents.setZoomFactor(parsed.zoom)
      }
    }
  } catch {
    // 读不到即保持默认 100%
  }
}

// ========== 服务器地址发现（SRV + fallback） ==========

const resolveSrvAsync = promisify(dns.resolveSrv)

export type ResolveSource =
  | 'srv'
  | 'direct'
  | 'fallback-443'
  | 'fallback-80'
  | 'fallback-8443'
  | 'fallback-8080'
  | 'fallback-50100'

export interface ResolveResult {
  url: string
  source: ResolveSource
  error?: string
}

function extractHost(input: string): string {
  const withoutProtocol = input.replace(/^https?:\/\//i, '')
  // Strip path
  return withoutProtocol.split('/')[0]
}

export async function resolveServerAddress(input: string): Promise<ResolveResult> {
  const raw = input.trim()
  if (!raw) {
    throw new Error('请输入服务器地址')
  }

  // If user explicitly provided a protocol or port, normalize and return directly.
  if (/^https?:\/\//i.test(raw) || hasExplicitPort(raw)) {
    return { url: normalizeUrl(raw), source: 'direct' }
  }

  const domain = raw

  // Try SRV record first: _rrt._tcp.<domain>
  try {
    const records = await resolveSrvAsync(`_rrt._tcp.${domain}`)
    if (records && records.length > 0) {
      // Sort by priority asc, then by weighted random among same priority
      records.sort((a, b) => a.priority - b.priority)
      const best = records[0]
      return {
        url: `https://${best.name.replace(/\.$/, '')}:${best.port}`,
        source: 'srv',
      }
    }
  } catch (err: any) {
    // SRV not found or DNS error: fall through to fallback chain
  }

  // Fallback chain: https:443 -> http:80 -> https:8443 -> http:8080 -> http:50100
  const fallbackCandidates: Array<{ proto: 'https' | 'http', port: number }> = [
    { proto: 'https', port: 443 },
    { proto: 'http', port: 80 },
    { proto: 'https', port: 8443 },
    { proto: 'http', port: 8080 },
    { proto: 'http', port: 50100 },
  ]
  for (const { proto, port } of fallbackCandidates) {
    try {
      const url = `${proto}://${domain}:${port}`
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 3000)
      const res = await fetch(`${url}/api/v1/server/info`, {
        method: 'HEAD',
        signal: controller.signal,
      })
      clearTimeout(timeout)
      if (res.status < 500) {
        return { url, source: `fallback-${port}` as ResolveSource }
      }
    } catch {
      // continue to next fallback
    }
  }

  // If nothing responded, return the test-server default port over http.
  // The renderer will show a connection error after it tries to reach it.
  return { url: `http://${domain}:50100`, source: 'fallback-50100' }
}

process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error)
  try {
    dialog.showErrorBox(
      'RidgeRiceTalk 启动失败',
      `应用程序遇到未处理的错误：\n\n${error.stack || error.message}\n\n完整堆栈已写入：%APPDATA%\\RidgeRiceTalk\\rrt-crash.log`
    )
  } catch {
    // dialog 也失败时，至少把错误写到控制台
  }
  app.quit()
})

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason)
})

// ========== 运行环境检测 ==========

function checkRuntime(): boolean {
  if (isDev) {
    return true
  }

  const appPath = app.getAppPath()
  const distPath = path.join(appPath, 'dist', 'index.html')
  const preloadPath = path.join(appPath, 'dist-electron', 'preload', 'preload.js')

  if (!fs.existsSync(distPath)) {
    safeShowError(
      'RidgeRiceTalk 文件缺失',
      `找不到前端资源文件：\n${distPath}\n\n建议：重新下载安装包并解压。`
    )
    return false
  }

  if (!fs.existsSync(preloadPath)) {
    safeShowError(
      'RidgeRiceTalk 文件缺失',
      `找不到预加载脚本：\n${preloadPath}\n\n建议：重新下载安装包并解压。`
    )
    return false
  }

  return true
}

function safeShowError(title: string, content: string): void {
  try {
    dialog.showErrorBox(title, content)
  } catch (e) {
    console.error(`[safeShowError] ${title}: ${content}`)
    console.error('dialog.showErrorBox failed:', e)
  }
}

// ========== WireGuard 检测（系统 PATH + 捆绑二进制） ==========

interface WireGuardDetectResult {
  available: boolean
  path?: string
  bundled?: boolean
}

function detectWireGuard(): WireGuardDetectResult {
  // 1. 开发环境：检查 node_modules/the-wireguard-effect/dist
  //    app.getAppPath() 在开发模式下返回项目根目录（package.json 所在目录）
  if (!app.isPackaged) {
    try {
      const projectRoot = app.getAppPath()
      const devWgPath = path.join(projectRoot, 'node_modules', 'the-wireguard-effect', 'dist', 'win32-amd64-wireguard.exe')
      const devWintunPath = path.join(projectRoot, 'node_modules', 'the-wireguard-effect', 'dist', 'wintun.dll')
      if (fs.existsSync(devWgPath) && fs.existsSync(devWintunPath)) {
        return { available: true, path: devWgPath, bundled: true }
      }
    } catch {
      // dev path check failed, fall through
    }
  }

  // 2. 生产环境：检查 resources/wireguard（electron-builder extraResources 打包）
  try {
    const bundledPath = path.join(process.resourcesPath, 'wireguard', 'win32-amd64-wireguard.exe')
    const bundledWintunPath = path.join(process.resourcesPath, 'wireguard', 'wintun.dll')
    if (fs.existsSync(bundledPath) && fs.existsSync(bundledWintunPath)) {
      return { available: true, path: bundledPath, bundled: true }
    }
  } catch {
    // process.resourcesPath may be undefined in dev, ignore
  }

  return { available: false }
}

// ========== 窗口与托盘 ==========

const createWindow = () => {
  const state = sanitizeWindowState(loadWindowState())

  // M-06: 注入 Content-Security-Policy 头，防止 XSS 攻击
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          "default-src 'self'; " +
          (process.env.RRT_NO_DEVTOOLS ? "script-src 'self' 'unsafe-inline' 'unsafe-eval'; " : "script-src 'self'; ") +
          "style-src 'self' 'unsafe-inline'; " +
          "img-src 'self' data: http: https:; " +
          "connect-src 'self' ws: wss: http: https:; " +
          "font-src 'self' data:; " +
          "media-src 'self' blob: http: https:; " +
          "object-src 'none'; " +
          "base-uri 'self'"
        ]
      }
    })
  })

  // 桌面渲染进程来源（file:// / null / dev localhost）对服务器而言是跨域，
  // 服务器 CORS 白名单不含这些源。把 Origin 改写为目标服务器自身的 Origin，
  // 使其命中白名单（服务器自己的 Web 地址），从而通过 CORS。
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = { ...details.requestHeaders }
    const currentOrigin = headers['Origin'] || ''
    const newOrigin = rewriteDesktopOrigin(details.url, currentOrigin)
    if (newOrigin) {
      headers['Origin'] = newOrigin
    }
    callback({ requestHeaders: headers })
  })

  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 800,
    minHeight: 600,
    frame: false,
    titleBarStyle: 'hidden',
    // 图标统一（2026-12-03 重设计：黑底 + 灰色山脊线）：窗口/任务栏图标用 256px 主图。
    // dev 取仓库根 build/；打包后 electron-builder 的 extraResources 已把该文件复制到
    // resources/icons/icon-256.png（见 electron-builder.json）。托盘仍是 32px 的 tray-icon.png。
    icon: isDev
      ? path.join(_dirname, '../../build/icon-256.png')
      : path.join(process.resourcesPath, 'icons', 'icon-256.png'),
    webPreferences: {
      preload: path.join(_dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // WIN-001: 启用 Chromium 渲染进程沙箱，限制渲染进程对 Node.js API 与 OS 资源的访问。
      // preload 已改为 CommonJS 输出（见 vite.config.ts），原生模块加载由主进程 IPC 承担。
      sandbox: true,
      webSecurity: isDev ? false : true,
    },
    show: false,
  })

  if (state.maximized) {
    mainWindow.maximize()
  }

  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL)
    if (!process.env.RRT_NO_DEVTOOLS) {
      mainWindow.webContents.openDevTools()
    }
  } else {
    mainWindow.loadFile(path.join(_dirname, '../../dist/index.html'))
    // FIX-2026-0808-02: 打包版不再自动打开 DevTools。
    // 原逻辑在打包版 loadFile 后也调用 openDevTools()，导致发布版（portable/安装版）
    // 启动即被调试面板占据界面：窗口错乱（"跳动"）、看不到应用界面、双页面渲染卡顿。
    // DevTools 仅在开发模式（VITE_DEV_SERVER_URL）自动打开；打包版如需审查 UI，
    // 可临时通过环境变量 RRT_DEVTOOLS=1 手动开启（见下方判断）。
    if (process.env.RRT_DEVTOOLS === '1') {
      mainWindow.webContents.openDevTools()
    }
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
  })

  mainWindow.webContents.on('did-finish-load', () => {
    refreshSystemSettings()
  })

  // ========== U11 PTT（按键说话）键位拦截（窗口聚焦时生效） ==========
  // 渲染层经 set-ptt-hotkey 下发当前键位（'Ctrl+Alt+KeyV' 形如，null=未设置/暂停拦截），
  // 这里在 webContents before-input-event 匹配 keyDown/keyUp：
  //   * preventDefault：避免 PTT 键向页面分发（输入框打字/触发按钮）；
  //   * send('ptt-key', {phase})：渲染层 onPttKey → voiceStore.setPttPressed 开麦/闭麦。
  // 一期边界：before-input-event 只覆盖窗口聚焦时的输入，系统级全局 PTT（失焦可用）
  // 受 Windows RegisterHotKey 无 keyup 事件限制，不做。Ctrl+Shift+M/S 全局快捷键不受影响。
  let pttHotkey: string | null = null
  let pttKeyDownActive = false
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (!pttHotkey) return
    if (input.type !== 'keyDown' && input.type !== 'keyUp') return
    const parts: string[] = []
    if (input.control) parts.push('Ctrl')
    if (input.alt) parts.push('Alt')
    if (input.shift) parts.push('Shift')
    if (input.meta) parts.push('Meta')
    parts.push(input.code)
    if (parts.join('+') !== pttHotkey) return
    event.preventDefault()
    if (input.type === 'keyDown') {
      // 长按自动重复只算一次按下
      if (input.isAutoRepeat) return
      pttKeyDownActive = true
      mainWindow?.webContents.send('ptt-key', { phase: 'down', code: input.code })
    } else {
      if (!pttKeyDownActive) return
      pttKeyDownActive = false
      mainWindow?.webContents.send('ptt-key', { phase: 'up', code: input.code })
    }
  })
  ipcMain.on('set-ptt-hotkey', (_event, hotkey: unknown) => {
    // null/'' = 清除（含录制期间暂停拦截）；其余按非空字符串接受，格式由渲染层归一化保证
    pttHotkey = typeof hotkey === 'string' && hotkey !== '' ? hotkey : null
    pttKeyDownActive = false
  })

  // B2/M13 外链安全出口（DES-20261002-01 §4.1）：消息里的 http/https 链接一律交给
  // 系统默认浏览器打开（shell.openExternal），窗口内绝不导航到外部站点。
  // setWindowOpenHandler：拦截一切 window.open / target=_blank（含既有 link-preview 卡片），
  // 协议白名单 http/https → 系统浏览器，其余（javascript:/file:/自定义协议）静默拒绝。
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(url)
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        shell.openExternal(url)
      }
    } catch {
      // 非法 URL 直接拒绝
    }
    return { action: 'deny' }
  })
  // 主 frame 导航兜底：阻止渲染层因任何原因把主窗口导航去外部地址（网页式攻击面收敛）。
  // 仅放行与当前页面同 origin 的导航（开发期 Vite 同源跳转），跨源一律拦截并转交系统浏览器。
  mainWindow.webContents.on('will-navigate', (event, url) => {
    let allowed = false
    try {
      const current = mainWindow?.webContents.getURL()
      if (current) allowed = new URL(current).origin === new URL(url).origin
    } catch { /* 非法 URL 视为不允许 */ }
    if (allowed) return
    event.preventDefault()
    try {
      const u = new URL(url)
      if (u.protocol === 'http:' || u.protocol === 'https:') shell.openExternal(url)
    } catch { /* ignore */ }
  })

  // Save window state on resize/move
  const saveState = () => {
    if (!mainWindow) return
    const bounds = mainWindow.getNormalBounds()
    saveWindowState({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      maximized: mainWindow.isMaximized(),
    })
  }

  mainWindow.on('resize', saveState)
  mainWindow.on('move', saveState)
  mainWindow.on('maximize', () => {
    saveState()
    mainWindow?.webContents.send('window-state-changed', 'maximized')
  })
  mainWindow.on('unmaximize', () => {
    saveState()
    mainWindow?.webContents.send('window-state-changed', 'normal')
  })
  // T4/N6：mention 触发任务栏闪烁后，用户一聚焦窗口即停止（对齐系统通知惯例）
  mainWindow.on('focus', () => {
    try { mainWindow?.flashFrame(false) } catch { /* 平台不支持时静默 */ }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  let isCloseDialogOpen = false
  mainWindow.on('close', (event) => {
    if (isQuitting) return
    event.preventDefault()
    if (isCloseDialogOpen) return
    isCloseDialogOpen = true
    refreshSystemSettings().then(async () => {
      try {
        // 先保存窗口状态，避免直接 hide() 或 quit() 时丢失尺寸/位置
        saveState()
        if (systemSettings.exitConfirm) {
          const result = await dialog.showMessageBox(mainWindow!, {
            type: 'question',
            title: '退出 RidgeRiceTalk',
            message: '确定要退出 RidgeRiceTalk 吗？',
            buttons: ['退出', '最小化到托盘'],
            defaultId: 1,
            cancelId: 1,
          })
          if (result.response === 0) {
            isQuitting = true
            app.quit()
            return
          }
          // 选择“最小化到托盘”或按 Esc 继续隐藏到托盘
        } else if (!systemSettings.minimizeToTray) {
          // 未开启退出确认，且未开启最小化到托盘：关闭即退出
          isQuitting = true
          app.quit()
          return
        }
        mainWindow?.hide()
      } finally {
        isCloseDialogOpen = false
      }
    })
  })
}

// ========== 托盘（单一状态：黑底 + 灰色山脊线，2026-12-03 重设计）==========
// 只使用一个固定图标：tray-icon-32.png（deep: 黑底灰线；light: 浅灰底深灰线）。
// 兼容旧 IPC：tray:set-state / tray:set-unread / tray-diag 均保留但不再换图标。

// 加载单一托盘图标：开发模式从 build/，生产从 resources/icons/tray/。
// 用 32px 档加载（Windows 任务栏按 DPI 自选最接近档）。
// 加载失败回退 tray-icon.png，再回退空图（托盘仍可创建）。
const loadTrayIcon = (): { icon: Electron.NativeImage; loadedPath: string; error?: string } => {
  // 优先尝试多尺寸集合里的 32px（新设计：tray-icon-32.png）
  const iconPath = isDev
    ? path.join(_dirname, '../../build/icons/tray', 'tray-icon-32.png')
    : path.join(process.resourcesPath, 'icons', 'tray', 'tray-icon-32.png')
  try {
    if (fs.existsSync(iconPath)) {
      const img = nativeImage.createFromPath(iconPath)
      if (!img.isEmpty()) return { icon: img, loadedPath: iconPath }
    }
  } catch (e) {
    console.warn('[tray] load tray-icon-32.png failed:', e)
  }
  // 回退：build/tray-icon.png（历史单文件）
  const fallbackPath = isDev
    ? path.join(_dirname, '../../build/tray-icon.png')
    : path.join(process.resourcesPath, 'icons', 'tray-icon.png')
  try {
    if (fs.existsSync(fallbackPath)) {
      const img = nativeImage.createFromPath(fallbackPath)
      if (!img.isEmpty()) return { icon: img, loadedPath: fallbackPath, error: 'state icon missing, using fallback' }
    }
  } catch (e) {
    console.warn('[tray] load fallback tray-icon.png failed:', e)
  }
  return { icon: nativeImage.createEmpty(), loadedPath: iconPath, error: 'icon missing (fallback also unavailable)' }
}

const createTray = () => {
  const first = loadTrayIcon()
  // 诊断信息：记录当前生效图标的加载情况
  let trayDiag: { path: string; exists: boolean; size?: number; empty?: boolean; error?: string } = {
    path: first.loadedPath,
    exists: !first.icon.isEmpty(),
    size: first.icon.isEmpty() ? undefined : first.icon.getSize().width,
    empty: first.icon.isEmpty(),
    error: first.error,
  }
  if (first.error) {
    console.warn('[tray] initial icon fallback:', first.error)
  } else {
    console.log('[tray] icon loaded:', first.loadedPath, 'size=' + first.icon.getSize().width + 'x' + first.icon.getSize().height, 'empty=' + first.icon.isEmpty())
  }
  tray = new Tray(first.icon)

  // 兼容旧 IPC：不再换图标，只更新诊断信息
  ipcMain.on('tray:set-state', (_event, _state: string) => {
    // no-op: 单一图标设计，忽略状态切换
  })
  ipcMain.on('tray:set-unread', (_event, _unread: boolean) => {
    // no-op: 单一图标设计，忽略未读角标
  })

  // 暴露诊断信息给渲染进程
  ipcMain.handle('tray-diag', () => trayDiag)

  const updateMenu = () => {
    const loginItem = app.getLoginItemSettings()
    const contextMenu = Menu.buildFromTemplate([
      {
        label: '显示主窗口',
        click: () => {
          if (mainWindow) {
            mainWindow.show()
            if (mainWindow.isMinimized()) mainWindow.restore()
            mainWindow.focus()
          }
        },
      },
      {
        label: '开机自启动',
        type: 'checkbox',
        checked: loginItem.openAtLogin,
        click: (menuItem) => {
          app.setLoginItemSettings({ openAtLogin: menuItem.checked })
        },
      },
      { type: 'separator' },
      {
        label: '静音麦克风',
        click: () => mainWindow?.webContents.send('tray-toggle-mic'),
      },
      {
        label: '静音扬声器',
        click: () => mainWindow?.webContents.send('tray-toggle-speaker'),
      },
      { type: 'separator' },
      {
        label: '设置',
        click: () => {
          if (mainWindow) {
            mainWindow.show()
            if (mainWindow.isMinimized()) mainWindow.restore()
            mainWindow.focus()
          }
          mainWindow?.webContents.send('open-settings')
        },
      },
      { type: 'separator' },
      {
        label: '退出应用',
        click: () => {
          isQuitting = true
          app.quit()
        },
      },
    ])
    tray?.setContextMenu(contextMenu)
  }

  tray.setToolTip('RidgeRiceTalk')
  updateMenu()
  // 左键点击：KOOK 式切换——窗口可见且聚焦时隐藏到托盘，否则显示并聚焦。
  // （ isVisible 已包含「未最小化」语义；最小化窗口 isVisible=false 走显示分支并被 restore ）
  tray.on('click', () => {
    if (!mainWindow) return
    if (mainWindow.isVisible() && mainWindow.isFocused()) {
      mainWindow.hide()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })

  // Rebuild menu when login item settings might change externally
  app.on('login-item-settings-changed' as any, updateMenu)
}

// ========== 应用生命周期 ==========

// 单实例锁：第二个实例启动时聚焦主窗口并退出
//
// 调试开关：显式传入 --allow-multi-instance 或设置 RRT_ALLOW_MULTI_INSTANCE=1
// 时跳过单实例锁，允许同机多开（用于「双真实客户端」联机对局 E2E）。
// 日常运行不带该开关，行为与原来完全一致（保持单实例）。
const allowMultiInstance =
  process.argv.includes('--allow-multi-instance') ||
  process.env.RRT_ALLOW_MULTI_INSTANCE === '1'

const gotTheLock = allowMultiInstance ? true : app.requestSingleInstanceLock()
if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    // 用户尝试启动第二个实例，聚焦主窗口
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
    // 屏幕共享双模式：IPC 必须在所有分支（含 --share-bench 基准早退）之前注册，
    // 否则 bench 的 invoke 会拿到 "No handler registered"。
    const shareLog = (m: string) => {
      // task-151：默认不落盘；仅在 RRT_DEV_BENCH_LOG 指定路径时写基准日志
      appendBenchLogLine(resolveBenchLogPath(), m)
      console.log('[share-bench-main]', m)
    }
    shareLog('whenReady fired, argv=' + process.argv.join(' '))
    ipcMain.handle('native-screenshare:status', () => loadNativeShareModuleMain())

    // 屏幕共享源列表（--share-bench 基准与正常模式共用，必须在早退分支前注册）
    ipcMain.handle('get-screen-share-sources', async () => {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 160, height: 90 },
        fetchWindowIcons: true,
      })
      return sources.map((source) => {
        const item: {
          id: string
          name: string
          type: 'screen' | 'window'
          thumbnailDataUrl?: string
        } = {
          id: source.id,
          name: source.name,
          type: source.id.startsWith('screen:') ? 'screen' : 'window',
        }
        const dataUrl = source.thumbnail?.toDataURL()
        if (dataUrl && dataUrl.length > 0) {
          item.thumbnailDataUrl = dataUrl
        }
        return item
      })
    })

    ipcMain.handle('native-screenshare:push-frame', (_event, payload: { data: ArrayBuffer; width: number; height: number; format: string; timestampUs: number }) => {
      const status = loadNativeShareModuleMain()
      if (!status.available || !_nativeShareModule) {
        return { ok: false, reason: status.reason }
      }
      try {
        const buf = Buffer.from(payload.data)
        const n: number = _nativeShareModule.pushScreenFrame(buf, payload.width, payload.height, payload.format, payload.timestampUs)
        return { ok: true, frames: n }
      } catch (e: any) {
        return { ok: false, reason: e?.message || String(e) }
      }
    })

    ipcMain.handle('native-screenshare:frame-stats', () => {
      const status = loadNativeShareModuleMain()
      if (!status.available || !_nativeShareModule) return { ok: false, reason: status.reason }
      return { ok: true, stats: _nativeShareModule.frameIngressStats() }
    })

    ipcMain.handle('native-screenshare:frame-reset', () => {
      if (_nativeShareModule) _nativeShareModule.resetFrameIngress()
      return { ok: true }
    })

    // B2 优化：postMessage transfer 通道（零拷贝，替代 invoke 的 JSON/结构化克隆开销）。
    // 渲染进程先 send('native-screenshare:open-frame-channel') 请求，主进程创建
    // MessageChannel，把 port2 经 event.ports 送回渲染进程，主进程在 port1 收帧。
    ipcMain.once('native-screenshare:open-frame-channel', (event) => {
      const status = loadNativeShareModuleMain()
      if (!status.available || !_nativeShareModule) {
        event.sender.send('native-screenshare:frame-channel-error', status.reason || 'unavailable')
        return
      }
      const { port1, port2 } = new MessageChannelMain()
      port1.on('message', (msg: any) => {
        const p = msg?.data
        if (!p || !p.data) return
        try {
          const buf = Buffer.from(p.data)
          _nativeShareModule.pushScreenFrame(buf, p.width, p.height, p.format, p.timestampUs)
        } catch { /* 单帧失败不影响流 */ }
      })
      port1.start()
      // 经 event.reply + ports 把 port2 转交渲染进程（transfer，零拷贝）
      event.reply('native-screenshare:frame-channel', null, [port2])
    })

    // ===== P4-1 T-P41-03：NAE 视频帧下行通道（设计增量 §B）=====
    // renderer send 请求 → main 返回 MessageChannelMain port2；main 侧泵
    // naeVideoReadLatest() 读共享内存环形缓冲，帧数据经 postMessage
    // transferable（ArrayBuffer 所有权转移，零拷贝）推给 renderer。
    // 机制裁决（记档，见 video.rs 同名注释）：renderer 为 sandbox:true 沙箱
    // 进程无法直读 Windows 命名共享内存，「帧数据走共享内存」的语义由
    // 「main 读共享内存 → transferable 零拷贝」等价承载；通道名与轻通知元
    // 数据 {seq,...} 按设计增量 §B 不变。
    // 生命周期：port1 close 即停泵不退订——订阅生命周期归
    // SessionOptions.video_downlink 管（nativeVoice 会话），二者解耦。
    // 多次 attach 语义：renderer 端观看态进出/换 canvas 会重复 open（.once 只能应答
    // 一次，后续 attach 全部 5s 超时——T-P41-03 台架实测），改 .on；旧泵靠 port1 close
    // 事件自停（renderer 侧 detach 时 port.close()），不会叠加。
    ipcMain.on('native-screenshare:open-video-frame-channel', (event, reqId?: string) => {
      const share = loadNativeShareModuleMain().available ? _nativeShareModule : null
      if (!share || typeof share.naeVideoReadLatest !== 'function') {
        shareLog('video-frame channel rejected: naeVideoReadLatest 不可用（旧 .node 或模块未加载）')
        event.sender.send('native-screenshare:video-frame-channel-error', 'naeVideoReadLatest 不可用（旧 .node 或模块未加载）')
        return
      }
      const { port1, port2 } = new MessageChannelMain()
      // K-P43-A C-1（DES-20261202-01 §三）：33→8ms 泵。原 33ms 对齐「流 ~30fps」
      // 省空转，但 pump 半窗等待 16.5ms + rAF 合并 16-33ms + renderer 队列逐帧
      // 是 168ms 管道差的主要构成（Chromium 184.3 vs NAE 351.9）。8ms 泵把等待半窗
      // 压到 4ms 量级：readLatest 空转即返（~µs），CPU 代价可忽略；帧到泵到，
      // 剩余合并延迟由 renderer rAF 侧承载（16.7ms 帧预算内）。
      const VIDEO_PUMP_INTERVAL_MS = 8
      let pumpTimer: NodeJS.Timeout | null = null
      let lastSeq = 0
      let pumped = 0
      let skipped = 0
      // （C-1 打点说明见上 pumpWallMs 行——无本地计数器，观测聚合在 renderer 侧。）
      const stopPump = () => {
        if (pumpTimer) {
          clearInterval(pumpTimer)
          pumpTimer = null
          shareLog(`video-frame pump stopped (pumped=${pumped} skipped=${skipped} lastSeq=${lastSeq})`)
        }
      }
      pumpTimer = setInterval(() => {
        let out: any = null
        try {
          out = share.naeVideoReadLatest()
        } catch (e: any) {
          // 会话收尾竞态（环已撤）：停泵等 renderer 重开（下次会话再拉起）
          stopPump()
          shareLog('video-frame pump stop: ' + (e?.message || String(e)))
          return
        }
        if (!out || !out.pending) {
          // 环空/被覆盖：跳过本轮（不重置 lastSeq——seq 单调全局递增）
          return
        }
        const seq = typeof out.seq === 'number' ? out.seq : 0
        if (seq <= lastSeq) {
          skipped++
          return // 旧帧/重复：跳过（防 canvas 回画撕裂）
        }
        lastSeq = seq
        const planes = out.planes as Buffer | undefined
        if (!planes || planes.length === 0) {
          skipped++
          return
        }
        // Buffer → ArrayBuffer 独立拷贝（napi Buffer 的 backing 不能直接转移；
        // ~3.1MB memcpy p95≈1ms，与 NAE 写侧同量级预算）
        const ab = planes.buffer.slice(planes.byteOffset, planes.byteOffset + planes.byteLength)
        pumped++
        // C-1 打点（K-P43-A 归因链第一段锚）：帧经 postMessage 携带泵时刻墙钟。
        // 注意不能用 timestampUs 对表——webrtc VideoFrame::timestamp_us 是发送端
        // 单调时钟（include/api/video/video_frame.h「System monotonic clock」），
        // 与本进程墙钟跨域。跨进程段（main→renderer IPC、rAF 合并）全部用
        // Date.now() 墙钟，renderer 侧（voiceStore attachNativeVideo）对照打点。
        const pumpWallMs = Date.now()
        try {
          // T-P41-03 台架实测：MessagePortMain.postMessage 的 transfer list 只接受
          // MessagePort（传 ArrayBuffer 抛 "Port at index 0 is not a valid port"），
          // 与 renderer window.postMessage 语义不同——数据走结构化克隆（克隆一次
          // ~3MB，p95≈1ms 量级；T-P41-05 性能验收若不达标再优化）。
          port1.postMessage(
            { seq, width: out.width, height: out.height, timestampUs: out.timestampUs, pumpWallMs, data: ab },
          )
        } catch (e: any) {
          stopPump()
          shareLog('video-frame pump stop (postMessage failed): ' + (e?.message || String(e)))
        }
      }, VIDEO_PUMP_INTERVAL_MS)
      port1.on('close', () => {
        stopPump()
        shareLog('video-frame port closed (停泵不退订，订阅归 videoDownlink 管)')
      })
      port1.start()
      // T-P41-03 台架实测：event.reply 内部走 sender.send 语义，不能转移
      // MessagePortMain（port2 被静默丢弃→renderer 5s 超时）；必须用
      // sender.postMessage 三参形式（Electron 官方 MessageChannelMain 示例同款）。
      // 回显 reqId 供 preload 关联响应与陈旧请求判别。
      event.sender.postMessage('native-screenshare:video-frame-channel', { id: typeof reqId === 'string' ? reqId : '' }, [port2])
    })

    ipcMain.handle('native-screenshare:frame-bench', (_event, opts: { width: number; height: number; frames: number; bytesPerPixel?: number }) => {
      const status = loadNativeShareModuleMain()
      if (!status.available || !_nativeShareModule) return { ok: false, reason: status.reason }
      const { width, height, frames, bytesPerPixel } = opts
      const bpp = bytesPerPixel && bytesPerPixel > 0 ? bytesPerPixel : 1.5
      const nv12 = Buffer.alloc(Math.floor(width * height * bpp), 0x80)
      const t0 = process.hrtime.bigint()
      for (let i = 0; i < frames; i++) {
        _nativeShareModule.pushScreenFrame(nv12, width, height, 'NV12', i * 16666)
      }
      const t1 = process.hrtime.bigint()
      const totalMs = Number(t1 - t0) / 1e6
      return { ok: true, width, height, frames, totalMs, perFrameMs: totalMs / frames }
    })

    // ===== renderer 联动：原生模块采集/编码/发布控制 =====
    // renderer 调用这些 IPC 让原生模块以 {uid}:share 虚身份独立连接 LiveKit 发布双轨。
    // 原生模块走自己的 LiveKit 连接（与 renderer 主身份共存），不走 renderer 的 room。
    ipcMain.handle('native-screenshare:capability', () => {
      const status = loadNativeShareModuleMain()
      if (!status.available || !_nativeShareModule) return { ok: false, reason: status.reason }
      try {
        const probe = _nativeShareModule.probeEncoders()
        // P3-4：chosen 必须反映「真实正在用的后端」，而不是探测顺序里的第一个。
        // 编码器运行中时以 encodeStats().backend 为准（NVENC 回落 QSV 时 chosen 不能还报 nvenc）。
        const enc = _nativeShareModule.encodeStats()
        const runningBackend = enc?.backend ?? null
        return {
          ok: true,
          capability: _nativeShareModule.detectEncodeCapability(),
          probe: {
            ...probe,
            chosen: runningBackend ?? probe?.chosen ?? null,
            probeChosen: probe?.chosen ?? null,
            running: !!runningBackend,
            fallbackReason: enc?.fallbackReason ?? null,
          },
        }
      } catch (e: any) {
        return { ok: false, reason: e?.message || String(e) }
      }
    })

    ipcMain.handle('native-screenshare:start', async (_event, opts: {
      srcWidth: number; srcHeight: number; url: string; token: string; room: string; identity: string; backend?: string | null
      /** P3-4：显式档位（width/height/fps 为编码输出；maxBitrate 单位 bit/s）。缺省走旧行为。
       *  T-P3A-06：contentKind（"text"|"motion"）透传 T-P3A-05 编码参数表。 */
      params?: { width: number; height: number; fps: number; maxBitrate?: number; contentKind?: string } | null
      shareAudio?: boolean; excludeAppAudio?: boolean
      /** T-P3B-10：内容自适应总开关（默认 true）——内容态联动 motion 启停与 quality
       *  满帧提档；false 时编码策略维持用户手动语义（setMotionTrackEnabled 不被覆盖）。 */
      contentAdaptive?: boolean
    }) => {
      const status = loadNativeShareModuleMain()
      // 持久诊断：记录原生路径每一步，默认不落盘（RRT_DEV_BENCH_LOG 指定路径时才写）定位黑屏/回退
      const benchFile = resolveBenchLogPath()
      const dbg = (m: string) => { appendBenchLogLine(benchFile, '[native-start] ' + m) }
      if (!status.available || !_nativeShareModule) {
        dbg('load FAILED reason=' + status.reason + ' opts=' + JSON.stringify({ w: opts.srcWidth, h: opts.srcHeight, room: opts.room, identity: opts.identity }))
        return { ok: false, reason: status.reason }
      }
      try {
        dbg('capability=' + JSON.stringify(status) + ' url=' + String(opts.url) + ' identity=' + String(opts.identity) + ' tokenLen=' + (opts.token ? opts.token.length : 0))
        const encParams = opts.params
          ? {
              width: Math.round(opts.params.width),
              height: Math.round(opts.params.height),
              fps: Math.round(opts.params.fps),
              targetKbps: opts.params.maxBitrate ? Math.round(opts.params.maxBitrate / 1000) : undefined,
              maxKbps: opts.params.maxBitrate ? Math.round((opts.params.maxBitrate * 1.2) / 1000) : undefined,
              // T-P3A-06：内容档透传（缺省 text，Rust 侧 from_opt_str 容错）
              contentKind: opts.params.contentKind,
            }
          : null
        dbg('encode params=' + JSON.stringify(encParams) + ' src=' + opts.srcWidth + 'x' + opts.srcHeight)
        // P3-4：档位随调用下发（startEncodeWithParams）；旧 .node 无此导出时回退旧入口。
        const backend = typeof _nativeShareModule.startEncodeWithParams === 'function'
          ? _nativeShareModule.startEncodeWithParams(opts.srcWidth, opts.srcHeight, opts.backend ?? null, encParams)
          : _nativeShareModule.startEncode(opts.srcWidth, opts.srcHeight, opts.backend ?? null)
        if (!backend) {
          dbg('encode FAILED stats=' + JSON.stringify(_nativeShareModule.encodeStats()))
          return { ok: false, reason: 'encode start failed: ' + JSON.stringify(_nativeShareModule.encodeStats()) }
        }
        dbg('encode ok backend=' + String(backend))
        // T-P3A-05：码控标识（含内容档后缀与 soft 参数拒绝清单）落 bench 日志，
        // 与 EncodeStats.rateControl 同源，供「stats 与日志一致」核对。
        try {
          const encSt = _nativeShareModule.encodeStats()
          if (encSt && encSt.rateControl) dbg('encode rateControl=' + String(encSt.rateControl))
        } catch { /* stats 读取失败不阻塞启动 */ }
        // T-P3B-10：内容自适应总开关透传（默认开；旧 .node 无此导出时跳过不阻塞）
        try {
          const contentAdaptive = opts.contentAdaptive !== false
          if (typeof _nativeShareModule.setContentAdaptive === 'function') {
            _nativeShareModule.setContentAdaptive(contentAdaptive)
            dbg('contentAdaptive=' + String(contentAdaptive))
          } else {
            dbg('contentAdaptive skipped (old .node without setContentAdaptive)')
          }
        } catch (ce: any) {
          dbg('contentAdaptive EXCEPTION ' + (ce?.message || String(ce)))
        }
        const capOk = _nativeShareModule.startCapture()
        if (!capOk) {
          dbg('capture FAILED stats=' + JSON.stringify(_nativeShareModule.captureStats()))
          _nativeShareModule.stopEncode()
          return { ok: false, reason: 'capture start failed: ' + JSON.stringify(_nativeShareModule.captureStats()) }
        }
        dbg('capture ok')
        const pubOk = await _nativeShareModule.startPublish(opts.url, opts.token, opts.room, opts.identity)
        if (!pubOk) {
          const st = JSON.stringify(_nativeShareModule.publishStats())
          dbg('publish FAILED stats=' + st)
          _nativeShareModule.stopCapture(); _nativeShareModule.stopEncode()
          return { ok: false, reason: 'publish start failed: ' + st }
        }
        dbg('publish ok')
        // 去除本应用声音（DES-2026-0816）：共享系统声音时，用 WASAPI Process Loopback
        // 采集（EXCLUDE 本进程），音频不含频道语音。采集/发布失败不阻断视频，降级为无音频。
        if (opts.shareAudio) {
          try {
            const audioOk = _nativeShareModule.startShareAudio?.(opts.excludeAppAudio !== false)
            dbg('shareAudio start excludeApp=' + String(opts.excludeAppAudio !== false) + ' ok=' + String(audioOk))
          } catch (ae: any) {
            dbg('shareAudio EXCEPTION ' + (ae?.message || String(ae)))
          }
        }
        // T-P3A-04：缓存成功连接上下文，供运行中切档（switch-profile）复用
        _nativeShareLastStart = {
          srcWidth: opts.srcWidth, srcHeight: opts.srcHeight,
          url: opts.url, token: opts.token, room: opts.room, identity: opts.identity,
          backend: opts.backend ?? null,
          shareAudio: opts.shareAudio === true, excludeAppAudio: opts.excludeAppAudio !== false,
        }
        return { ok: true, backend }
      } catch (e: any) {
        dbg('EXCEPTION ' + (e?.stack || e?.message || String(e)))
        return { ok: false, reason: e?.message || String(e) }
      }
    })

    ipcMain.handle('native-screenshare:stop', () => {
      if (!_nativeShareModule) return { ok: false, reason: 'module not loaded' }
      try {
        try { _nativeShareModule.stopShareAudio?.() } catch {}
        _nativeShareModule.stopPublish()
        _nativeShareModule.stopCapture()
        _nativeShareModule.stopEncode()
        _nativeShareLastStart = null // T-P3A-04：连接上下文随停止失效
        return { ok: true }
      } catch (e: any) {
        return { ok: false, reason: e?.message || String(e) }
      }
    })

    // T-P3A-04：运行中切档编排（不打断采集）。参数口径与 startNativeShare.params 一致。
    // 编排 = stopPublish（内部连带 stop_share_audio）→ stopEncode → startEncodeWithParams
    //（新档位）→ startPublish（缓存 url/token/room/identity）→ 按缓存重发 shareAudio。
    // startCapture 不动：WGC 采集源与档位无关。任一步失败尽力回滚到停止态并返回
    // { ok:false, reason }——调用方（renderer）可选择重走完整 stop/start 兜底。
    ipcMain.handle('native-screenshare:switch-profile', async (_event, params: {
      width: number; height: number; fps: number; maxBitrate?: number; contentKind?: string; token?: string
    }) => {
      const benchFile = resolveBenchLogPath()
      const dbg = (m: string) => { appendBenchLogLine(benchFile, '[switch-profile] ' + m) }
      if (!_nativeShareModule) return { ok: false, reason: 'module not loaded' }
      const last = _nativeShareLastStart
      if (!last) {
        dbg('DENIED no cached start context (share not running via native-screenshare:start)')
        return { ok: false, reason: 'no active native share session' }
      }
      try {
        const encParams = {
          width: Math.round(params.width),
          height: Math.round(params.height),
          fps: Math.round(params.fps),
          targetKbps: params.maxBitrate ? Math.round(params.maxBitrate / 1000) : undefined,
          maxKbps: params.maxBitrate ? Math.round((params.maxBitrate * 1.2) / 1000) : undefined,
          // T-P3A-06：内容档透传（缺省 text，Rust 侧 from_opt_str 容错）
          contentKind: params.contentKind,
        }
        dbg('begin params=' + JSON.stringify(encParams) + ' src=' + last.srcWidth + 'x' + last.srcHeight + ' backend=' + String(last.backend))
        // 1. 停发布（连带停共享音频）
        _nativeShareModule.stopPublish()
        dbg('publish stopped')
        // 2. 重建编码器（新档位）
        _nativeShareModule.stopEncode()
        const backend = typeof _nativeShareModule.startEncodeWithParams === 'function'
          ? _nativeShareModule.startEncodeWithParams(last.srcWidth, last.srcHeight, last.backend ?? null, encParams)
          : null
        if (!backend) {
          dbg('encode FAILED stats=' + JSON.stringify(_nativeShareModule.encodeStats()))
          _nativeShareModule.stopCapture()
          _nativeShareLastStart = null
          return { ok: false, reason: 'switch-profile encode failed: ' + JSON.stringify(_nativeShareModule.encodeStats()) }
        }
        dbg('encode ok backend=' + String(backend))
        // T-P3A-05：码控标识（含内容档后缀与 soft 参数拒绝清单）落 bench 日志，
        // 与 EncodeStats.rateControl 同源，供「stats 与日志一致」核对。
        try {
          const encSt = _nativeShareModule.encodeStats()
          if (encSt && encSt.rateControl) dbg('encode rateControl=' + String(encSt.rateControl))
        } catch { /* stats 读取失败不阻塞启动 */ }
        // 3. 重新发布（采集未动，分辨率随新档位生效）
        // T-P3A-06：token 随切档下发——服务端 LiveKit token TTL 仅 8 分钟，
        // 复用 start 时缓存的 token 在长会话切档必 401。renderer 切档前重取
        // {uid}:share token 传入；成功后刷新缓存，后续切档/兜底继续用新值。
        const pubToken = params.token || last.token
        const pubOk = await _nativeShareModule.startPublish(last.url, pubToken, last.room, last.identity)
        if (!pubOk) {
          const st = JSON.stringify(_nativeShareModule.publishStats())
          dbg('publish FAILED stats=' + st)
          _nativeShareModule.stopCapture(); _nativeShareModule.stopEncode()
          _nativeShareLastStart = null
          return { ok: false, reason: 'switch-profile publish failed: ' + st }
        }
        dbg('publish ok (re-published with new profile)')
        // T-P3A-06：发布成功后刷新缓存 token（本次切档下发的新值），后续切档沿用
        if (params.token && params.token !== last.token) {
          last.token = params.token
          dbg('cached token refreshed')
        }
        // T-P3A-06：协商完成后显式补一次关键帧请求。重建编码器的首帧 IDR 通常在
        // 轨道协商完成前产生而被拒收（dropped），不补则观看端要等 key_iv 周期 IDR
        //（动态 2s/静态 5s）或 PLI 往返，实测黑屏 3-4.8s（超 ≤2s 门槛）。
        // napi 导出名自动 camelCase（requestKeyframeNow）。
        try {
          const reqKey = (_nativeShareModule as any).requestKeyframeNow
          if (typeof reqKey === 'function') {
            reqKey.call(_nativeShareModule)
            dbg('post-publish keyframe requested')
          }
        } catch { /* 旧 .node 无此导出不阻塞 */ }
        // 4. 重发共享音频（stop_publish 已连带停掉）
        if (last.shareAudio) {
          try {
            const audioOk = _nativeShareModule.startShareAudio?.(last.excludeAppAudio)
            dbg('shareAudio restart excludeApp=' + String(last.excludeAppAudio) + ' ok=' + String(audioOk))
          } catch (ae: any) {
            dbg('shareAudio EXCEPTION ' + (ae?.message || String(ae)))
          }
        }
        return { ok: true, backend }
      } catch (e: any) {
        dbg('EXCEPTION ' + (e?.stack || e?.message || String(e)))
        return { ok: false, reason: e?.message || String(e) }
      }
    })

    // renderer 侧观看/共享链路诊断日志（与 native-start 同写 share-bench.log）
    ipcMain.on('native-screenshare:renderer-log', (_event, msg: string) => {
      // task-151：默认不落盘；仅在 RRT_DEV_BENCH_LOG 指定路径时写基准日志
      appendBenchLogLine(resolveBenchLogPath(), '[renderer] ' + msg)
    })

    // ===== T-P42-02：NAE 会话内共享发布命令（native-voice:* 通道，旧 .node 无 naeShare*
    // 导出时返回 not-supported，调用方回退 legacy native-screenshare:start 路径）=====
    // 共享视频/音频并入 NAE 语音会话同一条 LiveKit 连接（{uid}:share 虚身份退役），
    // 信令由 NAE 会话线程执行（napi 命令通道投递，非阻塞）。
    // 完整编排：WGC 采集 + FFmpeg 编码（与 legacy start 同一链路）→ naeShareStart 发轨。
    // 采集/编码与发布解耦（NAE 会话泵只消费编码队列）；任一步失败逐级回滚。
    ipcMain.handle('native-voice:shareStartWithProfile', async (_event, opts: {
      srcWidth: number; srcHeight: number
      params: { width: number; height: number; fps: number; maxBitrate?: number; contentKind?: string }
      shareAudio: boolean; excludeAppAudio?: boolean
      contentAdaptive?: boolean
    }) => {
      const benchFile = resolveBenchLogPath()
      const dbg = (m: string) => { appendBenchLogLine(benchFile, '[nae-share-start] ' + m) }
      if (!_nativeShareModule) loadNativeShareModuleMain()
      const share = _nativeShareModule
      if (!share || typeof share.naeShareStart !== 'function') {
        return { ok: false, reason: 'not-supported' }
      }
      try {
        const encParams = {
          width: Math.round(opts.params.width),
          height: Math.round(opts.params.height),
          fps: Math.round(opts.params.fps),
          targetKbps: opts.params.maxBitrate ? Math.round(opts.params.maxBitrate / 1000) : undefined,
          maxKbps: opts.params.maxBitrate ? Math.round((opts.params.maxBitrate * 1.2) / 1000) : undefined,
          contentKind: opts.params.contentKind,
        }
        dbg('encode params=' + JSON.stringify(encParams) + ' src=' + opts.srcWidth + 'x' + opts.srcHeight)
        const backend = typeof share.startEncodeWithParams === 'function'
          ? share.startEncodeWithParams(opts.srcWidth, opts.srcHeight, null, encParams)
          : null
        if (!backend) {
          dbg('encode FAILED stats=' + JSON.stringify(share.encodeStats()))
          return { ok: false, reason: 'encode start failed: ' + JSON.stringify(share.encodeStats()) }
        }
        dbg('encode ok backend=' + String(backend))
        // T-P3B-10：内容自适应总开关（默认开；与 legacy start 同语义）
        try {
          if (typeof share.setContentAdaptive === 'function') {
            share.setContentAdaptive(opts.contentAdaptive !== false)
          }
        } catch { /* 旧 .node 无此导出不阻塞 */ }
        const capOk = share.startCapture()
        if (!capOk) {
          dbg('capture FAILED stats=' + JSON.stringify(share.captureStats()))
          share.stopEncode()
          return { ok: false, reason: 'capture start failed: ' + JSON.stringify(share.captureStats()) }
        }
        dbg('capture ok')
        // 发轨（NAE 会话命令通道；会话线程执行 publish，立即返回）
        const pubOk = share.naeShareStart({
          width: Math.round(opts.params.width),
          height: Math.round(opts.params.height),
          shareAudio: opts.shareAudio === true,
          excludeAppAudio: opts.excludeAppAudio !== false,
        })
        if (!pubOk) {
          const st = JSON.stringify(share.naeStats?.() ?? {})
          dbg('naeShareStart FAILED stats=' + st)
          share.stopCapture(); share.stopEncode()
          return { ok: false, reason: 'nae share start failed (NAE 会话未运行?): ' + st }
        }
        dbg('naeShareStart ok (session-side publish dispatched)')
        return { ok: true, backend }
      } catch (e: any) {
        dbg('EXCEPTION ' + (e?.stack || e?.message || String(e)))
        return { ok: false, reason: e?.message || String(e) }
      }
    })
    ipcMain.handle('native-voice:shareStart', (_event, opts: { width: number; height: number; shareAudio: boolean; excludeAppAudio?: boolean }) => {
      if (!_nativeShareModule) loadNativeShareModuleMain() // 顺带赋值 _nativeShareModule
      const share = _nativeShareModule
      if (!share || typeof share.naeShareStart !== 'function') {
        return { ok: false, reason: 'not-supported' }
      }
      try {
        const ok = !!share.naeShareStart({
          width: Math.round(opts.width),
          height: Math.round(opts.height),
          shareAudio: opts.shareAudio === true,
          excludeAppAudio: opts.excludeAppAudio !== false,
        })
        return { ok }
      } catch (e: any) {
        return { ok: false, reason: e?.message || String(e) }
      }
    })
    ipcMain.handle('native-voice:shareStop', () => {
      const share = _nativeShareModule
      if (!share || typeof share.naeShareStop !== 'function') return { ok: false, reason: 'not-supported' }
      try {
        const ok = !!share.naeShareStop()
        // T-P42-02：停止共享 = 全停（轨退订在会话线程完成；WGC 采集/FFmpeg 编码
        // 与会话解耦，须在此显式停，否则编码泵空转耗 CPU）。幂等。
        try { share.stopCapture() } catch {}
        try { share.stopEncode() } catch {}
        return { ok }
      } catch (e: any) {
        return { ok: false, reason: e?.message || String(e) }
      }
    })
    ipcMain.handle('native-voice:shareSetSmooth', (_event, enabled: boolean) => {
      const share = _nativeShareModule
      if (!share || typeof share.naeShareSetSmooth !== 'function') return { ok: false, reason: 'not-supported' }
      try {
        return { ok: !!share.naeShareSetSmooth(!!enabled) }
      } catch (e: any) {
        return { ok: false, reason: e?.message || String(e) }
      }
    })
    // T-P42-02：NAE 路径运行中切档编排（不打断采集与语音会话）。与 legacy
    // native-screenshare:switch-profile 同构，但发布走 naeShareStart 命令通道、
    // 无 token（复用会话主身份连接）。编排 = naeShareStop（退订三轨+停音频泵）
    // → stopEncode → startEncodeWithParams（新档位）→ naeShareStart（重发轨）。
    // startCapture 不动：WGC 采集源与档位无关。任一步失败尽力回滚并返回
    // { ok:false, reason }——调用方（renderer）按 naeStats.shareVideoPublished
    // 判定「已停流 → 全重启兜底」。
    ipcMain.handle('native-voice:shareSwitchProfile', async (_event, opts: {
      srcWidth: number; srcHeight: number
      params: { width: number; height: number; fps: number; maxBitrate?: number; contentKind?: string }
      shareAudio: boolean; excludeAppAudio?: boolean
      contentAdaptive?: boolean
    }) => {
      const benchFile = resolveBenchLogPath()
      const dbg = (m: string) => { appendBenchLogLine(benchFile, '[nae-switch-profile] ' + m) }
      if (!_nativeShareModule) loadNativeShareModuleMain()
      const share = _nativeShareModule
      if (!share || typeof share.naeShareStart !== 'function') {
        return { ok: false, reason: 'not-supported' }
      }
      try {
        dbg('begin params=' + JSON.stringify(opts.params) + ' src=' + opts.srcWidth + 'x' + opts.srcHeight)
        // 1. 停发布（会话线程退订 video/audio/smooth 三轨 + 停共享音频泵；幂等）
        try { share.naeShareStop() } catch {}
        dbg('nae share stopped')
        // 2. 重建编码器（新档位）
        share.stopEncode()
        const encParams = {
          width: Math.round(opts.params.width),
          height: Math.round(opts.params.height),
          fps: Math.round(opts.params.fps),
          targetKbps: opts.params.maxBitrate ? Math.round(opts.params.maxBitrate / 1000) : undefined,
          maxKbps: opts.params.maxBitrate ? Math.round((opts.params.maxBitrate * 1.2) / 1000) : undefined,
          contentKind: opts.params.contentKind,
        }
        const backend = typeof share.startEncodeWithParams === 'function'
          ? share.startEncodeWithParams(opts.srcWidth, opts.srcHeight, null, encParams)
          : null
        if (!backend) {
          dbg('encode FAILED stats=' + JSON.stringify(share.encodeStats()))
          share.stopCapture()
          return { ok: false, reason: 'switch-profile encode failed: ' + JSON.stringify(share.encodeStats()) }
        }
        dbg('encode ok backend=' + String(backend))
        try {
          if (typeof share.setContentAdaptive === 'function') {
            share.setContentAdaptive(opts.contentAdaptive !== false)
          }
        } catch { /* 旧 .node 无此导出不阻塞 */ }
        // 3. 重新发布（NAE 会话命令通道；shareAudio/excludeAppAudio 随切档重发）
        const pubOk = share.naeShareStart({
          width: Math.round(opts.params.width),
          height: Math.round(opts.params.height),
          shareAudio: opts.shareAudio === true,
          excludeAppAudio: opts.excludeAppAudio !== false,
        })
        if (!pubOk) {
          const st = JSON.stringify(share.naeStats?.() ?? {})
          dbg('naeShareStart FAILED stats=' + st)
          share.stopCapture(); share.stopEncode()
          return { ok: false, reason: 'switch-profile nae share start failed: ' + st }
        }
        dbg('naeShareStart ok (re-published with new profile)')
        return { ok: true, backend }
      } catch (e: any) {
        dbg('EXCEPTION ' + (e?.stack || e?.message || String(e)))
        return { ok: false, reason: e?.message || String(e) }
      }
    })
    // T-P42-02：NAE 共享统计（对齐器数据源）。naeStats 原始快照（含 share_* 14 字段，
    // napi 自动 camelCase）合并 encodeStats 的 motionEnabled/backend（对齐器判据
    // encodeMotionEnabled、切档兜底判据 encodeBackend 所需——两计数不在 nae_stats 内）。
    // 旧 .node 无 naeStats 导出返回 not-supported。
    ipcMain.handle('native-voice:naeShareStats', () => {
      const share = _nativeShareModule
      if (!share || typeof share.naeStats !== 'function') return { ok: false, reason: 'not-supported' }
      try {
        const st = (share.naeStats() ?? {}) as Record<string, unknown>
        let motionEnabled: unknown = false
        let backend: unknown = null
        try {
          const enc = share.encodeStats?.()
          motionEnabled = enc?.motionEnabled
          backend = enc?.backend
        } catch { /* encode 侧读取失败不阻塞 */ }
        return { ok: !!st, stats: { ...st, encodeMotionEnabled: !!motionEnabled, encodeBackend: backend } }
      } catch (e: any) {
        return { ok: false, reason: e?.message || String(e) }
      }
    })
    // T-P42-03（K-P42-2 销账）：NAE 电平窗口（五总线+每用户，读取即重置窗口）。
    // 说话高亮数据源（renderer 30Hz 轮询），旧 .node 无 naeLevels 时 not-supported。
    ipcMain.handle('native-voice:naeLevels', () => {
      const share = _nativeShareModule
      if (!share || typeof share.naeLevels !== 'function') return { ok: false, reason: 'not-supported' }
      try {
        const lv = share.naeLevels()
        return { ok: true, levels: lv }
      } catch (e: any) {
        return { ok: false, reason: e?.message || String(e) }
      }
    })
    // T-P42-03（K-P42-1 销账）：按人增益（0–2.0，返回受影响轨道数）。
    ipcMain.handle('native-voice:naeSetUserGain', (_event, identity: string, gain: number) => {
      const share = _nativeShareModule
      if (!share || typeof share.naeSetUserGain !== 'function') return { ok: false, affected: 0, reason: 'not-supported' }
      try {
        const affected = share.naeSetUserGain(String(identity ?? ''), Number(gain ?? 1))
        return { ok: true, affected }
      } catch (e: any) {
        return { ok: false, affected: 0, reason: e?.message || String(e) }
      }
    })
    // T-P42-03（K-P42-1 销账）：按人静音（返回受影响轨道数）。
    ipcMain.handle('native-voice:naeSetUserMuted', (_event, identity: string, muted: boolean) => {
      const share = _nativeShareModule
      if (!share || typeof share.naeSetUserMuted !== 'function') return { ok: false, affected: 0, reason: 'not-supported' }
      try {
        const affected = share.naeSetUserMuted(String(identity ?? ''), !!muted)
        return { ok: true, affected }
      } catch (e: any) {
        return { ok: false, affected: 0, reason: e?.message || String(e) }
      }
    })

    // T-P42-04：总线增益/静音（五总线 voice|music|tts|ss|sfx；ok=false=会话未在跑或旧 .node）。
    ipcMain.handle('native-voice:naeSetBusGain', (_event, bus: string, gain: number) => {
      const share = _nativeShareModule
      if (!share || typeof share.naeSetBusGain !== 'function') return { ok: false, reason: 'not-supported' }
      try {
        const applied = share.naeSetBusGain(String(bus ?? ''), Number(gain ?? 1))
        return { ok: true, applied }
      } catch (e: any) {
        return { ok: false, reason: e?.message || String(e) }
      }
    })
    ipcMain.handle('native-voice:naeSetBusMuted', (_event, bus: string, muted: boolean) => {
      const share = _nativeShareModule
      if (!share || typeof share.naeSetBusMuted !== 'function') return { ok: false, reason: 'not-supported' }
      try {
        const applied = share.naeSetBusMuted(String(bus ?? ''), !!muted)
        return { ok: true, applied }
      } catch (e: any) {
        return { ok: false, reason: e?.message || String(e) }
      }
    })

    // T-P3B-07：motion 轨编码侧启停（应用层 simulcast 编码半部）。
    // 档固定 720p60 2.0M/2.5M；返回 true=生效。发布侧 screen-smooth 轨 T-P3B-08 接线。
    ipcMain.handle('native-screenshare:motion-track', (_event, enabled: boolean) => {
      if (!_nativeShareModule) return false
      if (typeof _nativeShareModule.setMotionTrackEnabled !== 'function') {
        shareLog('setMotionTrackEnabled missing on native module (old .node?)')
        return false
      }
      const ok = !!_nativeShareModule.setMotionTrackEnabled(!!enabled)
      shareLog(`motion-track ${enabled ? 'on' : 'off'} -> ${ok}`)
      return ok
    })

    // T-P3B-08：screen-smooth 轨发布侧启停（双轨发布半部）。
    // 前置：startPublish 已建房间 + setMotionTrackEnabled(true) 编码在跑；
    // 返回 true=smooth 轨已发布/已退订。UI 联动（内容自适应自动开关）T-P3B-10 接线。
    ipcMain.handle('native-screenshare:smooth-track', async (_event, enabled: boolean) => {
      if (!_nativeShareModule) return false
      if (typeof _nativeShareModule.setSmoothTrackEnabled !== 'function') {
        shareLog('setSmoothTrackEnabled missing on native module (old .node?)')
        return false
      }
      try {
        const ok = !!(await _nativeShareModule.setSmoothTrackEnabled(!!enabled))
        shareLog(`smooth-track ${enabled ? 'on' : 'off'} -> ${ok}`)
        return ok
      } catch (e) {
        shareLog(`smooth-track error: ${(e as Error)?.message || String(e)}`)
        return false
      }
    })

    // T-P3B-10：内容自适应总开关（编码策略联动的运行中切换；启动时经
    // native-screenshare:start 的 opts.contentAdaptive 已透传一次）。
    // false：编码侧 tick 停止联动（fps_cap 撤销）；已开 motion 不自动关（手动语义）。
    ipcMain.handle('native-screenshare:content-adaptive', (_event, enabled: boolean) => {
      if (!_nativeShareModule) return false
      if (typeof _nativeShareModule.setContentAdaptive !== 'function') {
        shareLog('setContentAdaptive missing on native module (old .node?)')
        return false
      }
      try {
        _nativeShareModule.setContentAdaptive(!!enabled)
        shareLog(`content-adaptive ${enabled ? 'on' : 'off'}`)
        return true
      } catch (e) {
        shareLog(`content-adaptive error: ${(e as Error)?.message || String(e)}`)
        return false
      }
    })

    ipcMain.handle('native-screenshare:stats', () => {
      if (!_nativeShareModule) return { ok: false, reason: 'module not loaded' }
      try {
        const enc = _nativeShareModule.encodeStats()
        return {
          ok: true,
          capture: _nativeShareModule.captureStats(),
          // P3-4：验收要看「编码器真参数」，宽高/帧率/码率/实际后端/chosen/回落原因都给别名。
          encode: {
            ...enc,
            encWidth: enc?.width ?? 0,
            encHeight: enc?.height ?? 0,
            encFps: enc?.fps ?? 0,
            encTargetKbps: enc?.targetKbps ?? 0,
            chosen: enc?.backend ?? null,
            fallbackReason: enc?.fallbackReason ?? null,
          },
          publish: _nativeShareModule.publishStats(),
          shareAudio: _nativeShareModule.shareAudioStats?.(),
          // T-P3B-10：内容分类器快照（current/since_ms/transitions/switches），
          // 供验收「ENC_CONTENT_SWITCHES 与联动日志一一对应」取数；旧 .node 无此导出时缺省。
          content: _nativeShareModule.contentStats?.() ?? null,
        }
      } catch (e: any) {
        return { ok: false, reason: e?.message || String(e) }
      }
    })

    if (process.argv.includes('--share-bench')) {
      // B2 采集层传输基准：跳过正常窗口/托盘，跑完自动退出
      shareLog('share-bench branch matched')
      runShareBench().then(() => {
        shareLog('runShareBench resolved')
      }).catch((e) => {
        shareLog('FATAL ' + (e?.message || e))
        console.error('SHARE_BENCH_FATAL', e)
        app.exit(3)
      })
      return
    }

    if (!checkRuntime()) {
      app.quit()
      return
    }

    createWindow()
    createTray()

    // 自动更新（task-37 · 终局禁用）：客户端对外只发 portable 绿色版，electron-updater
    // 对绿色版不适用（无安装器、无 app-update.yml、无法自安装）；原 publish 段指向的
    // releases 子域已 NXDOMAIN（用户 2026-10-29 拍板「先移除配置」）。
    // 因此启动不注册更新监听、不发起任何更新网络请求；IPC check-for-updates 返回
    // enabled:false，渲染层不显示「更新失败」，设置页「关于」提示手动下载新版本覆盖。
    // 恢复条件：改为 NSIS 安装版渠道时另立任务（加回 publish 段 + 重新接线 autoUpdater）。
    const AUTO_UPDATE_ENABLED = false
    if (AUTO_UPDATE_ENABLED) {
      autoUpdater.autoDownload = true
      autoUpdater.autoInstallOnAppQuit = true

      autoUpdater.on('update-available', (info) => {
        mainWindow?.webContents.send('update-available', info)
      })
      autoUpdater.on('update-not-available', () => {
        mainWindow?.webContents.send('update-not-available')
      })
      autoUpdater.on('download-progress', (progress) => {
        mainWindow?.webContents.send('update-progress', progress)
      })
      autoUpdater.on('update-downloaded', () => {
        mainWindow?.webContents.send('update-downloaded')
      })
      autoUpdater.on('error', (err) => {
        // 仅记日志，不转发渲染层——不存在「更新失败」卡片路径
        console.error('autoUpdater error:', err)
      })

      autoUpdater.checkForUpdatesAndNotify().catch(err => {
        console.error('Update check failed (silent on startup):', err)
      })
    } else {
      console.info('[update] 自动更新通道已禁用（portable 绿色版仅支持手动更新）')
    }

    // GitHub Release 更新检查（portable 手动更新通道，2026-12-09 用户裁决）。
    // 只检查「有没有新版本」并给下载页，不做自动下载/自安装（绿色版无安装器）。
    const UPDATE_REPO = 'WuChangDM/RidgeRiceTalk'
    const UPDATE_API_URL = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`
    const parseSemver = (v: string): number[] =>
      String(v || '').replace(/^v/i, '').split(/[.+-]/).map((x) => parseInt(x, 10) || 0)
    const isVersionNewer = (remote: string, local: string): boolean => {
      const a = parseSemver(remote)
      const b = parseSemver(local)
      const n = Math.max(a.length, b.length)
      for (let i = 0; i < n; i += 1) {
        const x = a[i] || 0
        const y = b[i] || 0
        if (x !== y) return x > y
      }
      return false
    }
    const checkGitHubUpdate = async (): Promise<Record<string, unknown>> => {
      try {
        const res = await net.fetch(UPDATE_API_URL, {
          headers: { 'User-Agent': 'RidgeRiceTalk', Accept: 'application/vnd.github+json' },
        })
        if (!res.ok) {
          return { enabled: true, error: `HTTP ${res.status}`, currentVersion: app.getVersion() }
        }
        const rel = (await res.json()) as Record<string, any>
        const latestVersion = String(rel.tag_name || '').replace(/^v/i, '')
        const available = !!latestVersion && isVersionNewer(latestVersion, app.getVersion())
        return {
          enabled: true,
          currentVersion: app.getVersion(),
          latestVersion,
          available,
          url: rel.html_url || `https://github.com/${UPDATE_REPO}/releases`,
          releaseNotes: String(rel.body || '').slice(0, 2000),
        }
      } catch (e: any) {
        return { enabled: true, error: e?.message || String(e), currentVersion: app.getVersion() }
      }
    }
    if (process.env.RRT_DISABLE_UPDATE_CHECK !== '1') {
      void (async () => {
        const r = await checkGitHubUpdate()
        if (r.available) {
          mainWindow?.webContents.send('update-available', {
            version: r.latestVersion,
            releaseNotes: r.releaseNotes,
            url: r.url,
          })
        } else if (r.error) {
          console.info('[update] GitHub release check failed:', r.error)
        } else {
          console.info(`[update] up to date (${r.currentVersion})`)
        }
      })()
    }

    // L-06: 全局快捷键注册时检查返回值，失败时通过 Notification 提示用户
    const registerShortcut = (accelerator: string, cb: () => void, label: string) => {
      const ok = globalShortcut.register(accelerator, cb)
      if (!ok) {
        new Notification({
          title: '快捷键注册失败',
          body: `${accelerator}（${label}）已被其他应用占用，请关闭冲突应用或更换快捷键。`,
        }).show()
        console.warn(`[shortcut] ${accelerator} (${label}) registration failed`)
      }
    }
    registerShortcut('Ctrl+Shift+M', () => {
      mainWindow?.webContents.send('global-shortcut', 'toggle-mic')
    }, '切换麦克风')
    registerShortcut('Ctrl+Shift+S', () => {
      mainWindow?.webContents.send('global-shortcut', 'toggle-speaker')
    }, '切换扬声器')

    ipcMain.on('window-minimize', () => mainWindow?.minimize())
    ipcMain.on('window-maximize', () => {
      if (mainWindow?.isMaximized()) {
        mainWindow.unmaximize()
      } else {
        mainWindow?.maximize()
      }
    })
    ipcMain.on('window-close', () => mainWindow?.close())
    // B2/M13：渲染层请求打开外链——主进程再校验协议白名单（http/https）后才 openExternal，
    // 双重校验（渲染层 components.a 已过滤一次）防渲染层被注入后绕过。
    ipcMain.handle('open-external', (_event, url: unknown) => {
      if (typeof url !== 'string' || url.length > 2048) return { ok: false }
      try {
        const u = new URL(url)
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false }
        shell.openExternal(url)
        return { ok: true }
      } catch {
        return { ok: false }
      }
    })
    ipcMain.handle('app-quit', () => {
      isQuitting = true
      app.quit()
    })
    ipcMain.on('show-notification', (_event, payload: { title: string; body: string }) => {
      new Notification({ title: payload.title, body: payload.body }).show()
    })
    // 未读提醒（2026-12-08 图标统一）：任务栏图标保持单一状态（黑底 + 灰色山脊线），
    // 不再用 setOverlayIcon 叠加红点——用户要求「任务栏中软件只有现在一个状态」。
    // 未读数仅通过托盘 tooltip 呈现；任务栏提醒保留 flashFrame 闪烁（非图标形态）。
    ipcMain.on('set-badge-count', (_event, count: number) => {
      const n = Math.max(0, Math.floor(Number(count) || 0))
      try { app.setBadgeCount(n) } catch { /* 平台不支持时静默 */ }
      if (tray) {
        try { tray.setToolTip(n > 0 ? `RidgeRiceTalk（${n} 条未读）` : 'RidgeRiceTalk') } catch { /* 托盘可能已销毁 */ }
      }
    })
    // T4/N6 mention 提醒：闪烁任务栏图标（窗口重新聚焦时由 'focus' 事件自动停止）
    ipcMain.on('flash-frame', (_event, flash: boolean) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.flashFrame(!!flash) } catch { /* 平台不支持时静默 */ }
      }
    })
    ipcMain.handle('set-login-item', (_event, openAtLogin: boolean) => {
      app.setLoginItemSettings({ openAtLogin })
    })
    ipcMain.handle('load-servers', () => {
      if (process.env.RRT_PREVIEW_SERVERS) {
        try { return JSON.parse(process.env.RRT_PREVIEW_SERVERS) } catch { return [] }
      }
      return loadServersFromDisk()
    })
    ipcMain.handle('save-servers', (_event, servers) => saveServersToDisk(servers))
    ipcMain.handle('resolve-server-address', (_event, input: string) => resolveServerAddress(input))
    ipcMain.handle('load-creds', (_e, serverUrl?: string) => {
      const all = loadCredsFromDisk()
      if (serverUrl && all[serverUrl]) return { [serverUrl]: all[serverUrl] }
      if (serverUrl) return {}
      return all
    })
    ipcMain.handle('save-creds', (_event, creds) => saveCredsToDisk(creds))
    ipcMain.handle('clear-creds', (_event, serverUrl: string) => clearCredsForServer(serverUrl))
    ipcMain.handle('get-login-item-settings', () => app.getLoginItemSettings())
    // S-2 多设备标识：渲染进程取本机设备名（os.hostname()），登录/refresh 时上报
    ipcMain.handle('get-device-info', () => ({
      hostname: os.hostname(),
      platform: process.platform,
    }))
    // task-133：安装级稳定设备标识（<userData>/device-id；绿色版由 portableData 指到便携 data/ 目录）。
    // 随 login/refresh 上报给服务端（body.deviceId）做 (user, device_id) 会话去重。
    {
      const deviceIdProvider = createDeviceIdProvider(createFileDeviceIdStore(app.getPath('userData')))
      ipcMain.handle('get-device-id', () => deviceIdProvider.get())
    }

    // WireGuard Virtual Network IPC
    ipcMain.handle('wg-available', () => isWireGuardAvailable())
    ipcMain.handle('wg-status', () => getTunnelStatus())
    ipcMain.handle('wg-connect', (_event, config) => installTunnel(config))
    ipcMain.handle('wg-disconnect', () => uninstallTunnel())
    ipcMain.handle('wg-diagnostics', () => getWireGuardDiagnostics())
    // WireGuard 检测：系统 PATH (where wireguard) + 捆绑二进制
    ipcMain.handle('wireguard:detect', () => detectWireGuard())

    // EasyTier Virtual Network IPC（DES-2026-0731-02）
    // 替代 WireGuard，使用 EasyTier 实现去中心化组网。
    // 凭证（network_name + network_secret）由服务端 API 下发，客户端本地启动子进程。
    // 子进程以管理员权限运行（创建 TUN 网卡需要），应用退出时自动清理。
    ipcMain.handle('et-available', () => isEasyTierAvailable())
    ipcMain.handle('et-status', () => easytierGetStatus())
    ipcMain.handle('et-connect', (_event, config) => easytierJoin(config))
    ipcMain.handle('et-disconnect', () => easytierLeave())
    ipcMain.handle('et-diagnostics', () => easytierGetDiagnostics())

    // A4/N28 语音连接诊断（DES-20261002-01 §3.4 (3)）：主进程 net/dgram 探测
    // API / LiveKit 信令 TCP / 语音媒体 UDP(STUN)，渲染层 VoiceDiagnoseDialog 消费。
    ipcMain.handle('voice-diagnose', (_event, opts: { apiBase: string; livekitUrl?: string }) =>
      diagnoseVoiceConnectivity(opts || { apiBase: '' }))

    // §4.2.1 UDP 媒体端口可达性主动探针（2.2.0，m02243）：TCP 对照 + STUN 正向
    // 判定（7882 媒体口 + TURN 3478 补充），渲染层 transportStore 消费。
    ipcMain.handle('network-probe', (_event, opts: { livekitUrl?: string; udpPort?: number; tcpPort?: number }) =>
      runNetworkProbe(opts || {}))

    // easytier-core 意外退出 → 广播所有窗口（FIX-2026-0830-01，App 层弹模态提醒）
    setUnexpectedExitListener((info) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('et-unexpected-exit', info)
      }
    })

    // 应用版本号（About 页展示，DES §8 检查清单第 7 项）
    ipcMain.handle('get-app-version', () => app.getVersion())
    // NJ-15：About 页运行时信息（Electron/Chromium/Node 版本），与「服务器状态」页差异化
    ipcMain.handle('get-runtime-info', () => ({
      electron: process.versions.electron || '',
      chrome: process.versions.chrome || '',
      node: process.versions.node || '',
      platform: process.platform,
    }))
    // U7 界面缩放：渲染层外观设置变更即调；启动恢复走 refreshSystemSettings 读 localStorage
    ipcMain.handle('set-zoom-factor', (_event, factor: unknown) => {
      if (typeof factor === 'number' && Number.isFinite(factor) && factor > 0.5 && factor <= 2) {
        mainWindow?.webContents.setZoomFactor(factor)
        return { ok: true }
      }
      return { ok: false }
    })

    // 远程协助控制 IPC（FIX-2026-0731-01 阶段二）
    // 渲染进程通过 IPC 调用主进程的 nut.js 注入鼠标/键盘事件。
    // 所有指令仅在 startControl() 后生效，ESC 键由主进程全局快捷键拦截并终止控制。
    ipcMain.handle('remote-control:start', async () => {
      await remoteControlStart()
      return { active: true }
    })
    ipcMain.handle('remote-control:stop', () => {
      remoteControlStop()
      return { active: false }
    })
    ipcMain.handle('remote-control:status', () => ({ active: remoteControlIsControlActive() }))
    ipcMain.handle('remote-control:move', async (_event, x: number, y: number) => {
      await remoteControlMoveMouse(x, y)
    })
    ipcMain.handle('remote-control:button', async (_event, button: 'left' | 'right' | 'middle', isDown: boolean) => {
      await remoteControlMouseButton(button, isDown)
    })
    ipcMain.handle('remote-control:scroll', async (_event, deltaY: number) => {
      await remoteControlScrollWheel(deltaY)
    })
    ipcMain.handle('remote-control:key-tap', async (_event, keyCode: number) => {
      await remoteControlKeyTap(keyCode)
    })
    ipcMain.handle('remote-control:key-event', async (_event, keyCode: number, isDown: boolean) => {
      await remoteControlKeyEvent(keyCode, isDown)
    })

    // A6-S2 剪贴板同步（DES-20261001-01 §7.3）：Electron 内置 clipboard 必须在主进程执行
    //（渲染进程无直接剪贴板权限）。读/写文本两个最小原语，供远程协助 push/pull 使用。
    ipcMain.handle('clipboard:read-text', () => clipboard.readText())
    ipcMain.handle('clipboard:write-text', (_event, text: unknown) => {
      clipboard.writeText(typeof text === 'string' ? text : '')
      return { ok: true }
    })

    // 云文件夹本地目录映射 IPC
    ipcMain.handle('select-directory', async () => {
      const result = await dialog.showOpenDialog(mainWindow!, {
        properties: ['openDirectory'],
        title: '选择本地映射目录',
      })
      if (result.canceled || result.filePaths.length === 0) return null
      return result.filePaths[0]
    })

    ipcMain.handle('read-directory-files', (_event, dirPath: string) => {
      try {
        const entries = fs.readdirSync(dirPath, { withFileTypes: true })
        const items: { name: string; size: number; mtime: string }[] = []
        for (const e of entries) {
          if (!e.isFile()) continue
          const fullPath = path.join(dirPath, e.name)
          const stat = fs.statSync(fullPath)
          items.push({ name: e.name, size: stat.size, mtime: stat.mtime.toISOString() })
        }
        return items
      } catch {
        return []
      }
    })

    ipcMain.handle('read-local-file', async (_event, dirPath: string, fileName: string) => {
      try {
        const buffer = await fs.promises.readFile(path.join(dirPath, fileName))
        return new Uint8Array(buffer)
      } catch {
        return null
      }
    })

    ipcMain.handle('write-file-to-path', async (_event, dirPath: string, fileName: string, data: ArrayBuffer) => {
      try {
        await fs.promises.writeFile(path.join(dirPath, fileName), Buffer.from(data))
        return true
      } catch {
        return false
      }
    })

    // 自动更新 IPC（task-37）：无更新通道时返回降级结构，不发起网络请求、
    // 不把 electron-updater 的 rejection 抛给渲染进程（渲染层不显示「更新失败」）。
    ipcMain.handle('check-for-updates', () => {
      if (!AUTO_UPDATE_ENABLED) {
        // 绿色版：GitHub Release 手动更新检查（不下载、不安装）
        return checkGitHubUpdate()
      }
      return autoUpdater.checkForUpdates()
    })
    ipcMain.handle('quit-and-install', () => {
      isQuitting = true
      autoUpdater.quitAndInstall()
    })

    // T51 C1: 原生音频处理 IPC 已随 2.2.0 删旧线移除（audio-processor 下线，
    // 原生音频唯一来源是 native-screenshare 的 NAE 入口，诊断走 native-voice:* 通道）。

    // ===== task-134 诊断可观测性（绿色包「组件不可用」自查） =====
    // 2.2.0 删旧线：diagnostics:native（原生音频旧线）与 native-audio:process 已移除；
    // 保留 EasyTier 诊断与诊断包导出（native 字段标记旧线下线，供旧导出文件兼容）。
    ipcMain.handle('diagnostics:easytier', () => collectEasyTierDiagnostics())
    ipcMain.handle('diagnostics:export', async () => {
      try {
        const easytier = await collectEasyTierDiagnostics()
        const content = buildDiagnosticsBundle({
          userDataDir: app.getPath('userData'),
          appVersion: app.getVersion(),
          electronVersion: process.versions.electron || '',
          platform: process.platform,
          arch: process.arch,
          portable: portableDiagnostics,
          native: null,
          easytier,
        })
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
        const options = {
          title: '导出诊断包',
          defaultPath: path.join(app.getPath('desktop'), `diagnostics-${stamp}.jsonl`),
          filters: [{ name: '诊断包 (JSONL)', extensions: ['jsonl'] }],
        }
        const save = mainWindow && !mainWindow.isDestroyed()
          ? await dialog.showSaveDialog(mainWindow, options)
          : await dialog.showSaveDialog(options)
        if (save.canceled || !save.filePath) return { ok: false, canceled: true, error: '已取消导出' }
        const written = writeDiagnosticsBundleTo(save.filePath, content)
        if (!written.ok) return { ok: false, error: written.error || '写入诊断包失败' }
        return { ok: true, file: written.file }
      } catch (e) {
        // 失败必须带原因回渲染层（不允许返回空包掩盖问题）
        const msg = e instanceof Error ? e.message : String(e)
        return { ok: false, error: msg }
      }
    })

    // ===== T28 原生语音发布（DES-20261001-01 §13.4） =====
    // 编排器（2.2.0 起 legacy 采集线已删，NAE 全在 native-screenshare Rust 内）：
    // {uid}:voice-native 独立连接发布。状态机核心在 nativeVoiceState.ts。
    let _nativeVoice: NativeVoiceOrchestrator | null = null
    // M5-2 / 2.2.0 W2：nativeAudioMode 用户设置（renderer 通过 native-voice:setSwitchMode 同步；持久化在 renderer voiceStore）。
    // 取值优先级：env RRT_NAE_SWITCH（紧急总开关）> 用户设置 > 默认 on（2.2.0 W3：自研引擎是唯一发麦与播放路径）。
    let _userNativeAudioV2: SwitchMode = 'on'
    // P4-1 T-P41-04：nativeVideoV2 三态用户设置（renderer 通过 native-video:setVideoSwitchMode
    // 同步；持久化在 renderer voiceStore）。生效值统一经 resolveVideoSwitchMode：
    // env RRT_NATIVE_VIDEO_V2 > 用户设置 > 默认 off（设计增量 §D）。
    let _userNativeVideoV2: 'off' | 'shadow' | 'on' = 'off'
    /**
     * T-P41-04：native-screenshare:start 前置检查——按三态开关 + 原生能力探测裁决
     * SessionOptions.video_downlink（设计增量 §D：videoDownlink = mode !== 'off'；
     * shadow/on 都订阅，区别仅在 renderer 呈现路径）。
     * T-P42-05（DES-20261124-01 §2-3）：旧「E2EE 房 optsVideoDownlink=false 反推
     * e2ee 位」链路删除——加密房视频由 NAE 全轨加密承载，视频判定只看开关与能力。
     * KV-RELEASE-01（DES-20261129-01）：加密房（opts.e2eeKey 非空白）把用户三态 off
     * 顶替为 shadow 订阅（effectiveVideoSwitchMode）——加密房强制全原生无 Chromium
     * 回退（s.room=null），off=观看黑屏。env RRT_NATIVE_VIDEO_V2=off 在加密房同样被
     * 顶替（关=黑屏，订阅优先；紧急止损用 RRT_NAE_SWITCH 总开关）。probe 检查保留
     * （旧 .node 加密房如实 nae-unavailable 不谎报）。opts.videoDownlink 仍是 renderer
     * 意图信号仅记日志，裁决真源在 main。
     * 返回裁决后的 videoDownlink 与可解释 reason（落 bench 日志供判读）。
     */
    const decideVideoDownlink = (opts: Pick<NativeVoiceStartOptions, 'videoDownlink' | 'e2eeKey'>): { videoDownlink: boolean; reason: string } => {
      const e2ee = isE2eeSessionKey(opts.e2eeKey)
      const mode = resolveVideoSwitchMode(process.env, _userNativeVideoV2)
      const effectiveMode = effectiveVideoSwitchMode(mode, e2ee)
      const share = loadNativeShareModuleMain().available ? _nativeShareModule : null
      const videoReadOk = typeof share?.naeVideoReadLatest === 'function'
      const d = decideVideoOwner({
        switchMode: effectiveMode,
        probe: { moduleLoadOk: !!share, videoReadOk },
      })
      const videoDownlink = d.owner === 'native'
      const forcedByE2ee = e2ee && mode === 'off' && d.owner === 'native'
      return {
        videoDownlink,
        reason: (d.reason || `mode=${effectiveMode}`) + (forcedByE2ee ? ';forced=e2ee' : ''),
      }
    }
    const getNativeVoice = (): NativeVoiceOrchestrator => {
      if (!_nativeVoice) {
        _nativeVoice = createNativeVoiceOrchestrator({
          resolveModules: () => ({
            // 2.2.0 删旧线：audio-processor 已移除，audio 恒 null（编排器 legacy 路径退役）。
            audio: null,
            share: loadNativeShareModuleMain().available ? _nativeShareModule : null,
          }),
          // M5-1/M5-2 / 2.2.0 W3：nativeAudioMode 二态取值来源（env > 用户设置 > 默认 on）。
          // RRT_NAE_SWITCH 保留为**紧急总开关**：off 强制只收听（不走 NAE、不发麦），
          // 无三态灰度语义（'shadow' 已删除；旧值按 off 处理）。未设置时用 renderer 同步的用户设置。
          getSwitchMode: () => {
            const raw = (process.env.RRT_NAE_SWITCH ?? '').trim().toLowerCase()
            if (raw === 'off' || raw === 'on') return raw
            return _userNativeAudioV2
          },
          onStats: (stats) => {
            // 推给所有窗口（当前单窗口；双开会话各自独立实例）
            for (const win of BrowserWindow.getAllWindows()) {
              try { win.webContents.send('native-voice:stats', stats) } catch { /* ignore */ }
            }
          },
          onStateChange: (st, prev) => {
            console.log(`[native-voice] state ${prev.status} -> ${st.status}` + (st.reason ? ` (${st.reason})` : ''))
            for (const win of BrowserWindow.getAllWindows()) {
              try { win.webContents.send('native-voice:state', st) } catch { /* ignore */ }
            }
          },
          log: (m) => console.log('[native-voice]', m),
        })
      }
      return _nativeVoice
    }
    ipcMain.handle('native-voice:getStatus', () => {
      const nv = getNativeVoice()
      // M5-2：读取快照不得派发 capability 事件。apply=true 会把 failed 状态
      // 按「本次探测通过」重推为 available（C6 capture/publish 注入曾据此误显示）。
      const cap = nv.probeCapability(false)
      return { ok: true, capability: cap, state: nv.getState(), stats: nv.getStats() }
    })
    ipcMain.handle('native-voice:start', async (_event, opts: NativeVoiceStartOptions) => {
      const nv = getNativeVoice()
      // start 前刷新能力（模块可能刚就绪/失效）
      nv.probeCapability()
      // P4-1 T-P41-04：video_downlink 前置检查（设计增量 §D）——裁决值覆盖 renderer
      // 传来的 opts.videoDownlink（main 是开关真源：env 紧急覆盖 > 用户设置 > off；
      // KV-RELEASE-01：加密房 off 被会话加密事实顶替为 shadow 订阅）。
      const vd = decideVideoDownlink(opts)
      opts.videoDownlink = vd.videoDownlink
      console.log(`[native-voice] videoDownlink=${vd.videoDownlink} (${vd.reason})`)
      return nv.startSession(opts)
    })
    ipcMain.handle('native-voice:stop', () => {
      getNativeVoice().stopSession()
      return { ok: true }
    })
    ipcMain.handle('native-voice:setPaused', (_event, paused: boolean) => {
      getNativeVoice().setPaused(!!paused)
      return { ok: true, paused: !!paused }
    })
    ipcMain.handle('native-voice:setGain', (_event, gain: number) => {
      getNativeVoice().setGain(gain)
      return { ok: true }
    })
    // T-AUD-02：运行中热切换 AEC 参考源（诊断/高级能力经 IPC 可达；本期无 UI 入口）
    ipcMain.handle('native-voice:setAecRef', (_event, ref: string) => {
      return getNativeVoice().setAecRef(String(ref ?? ''))
    })
    // M5-1：引擎状态/稳定会话接口（M5-2 复用；旧 renderer 未调用时无副作用）
    ipcMain.handle('native-voice:getEngineState', () => {
      const nv = getNativeVoice()
      return { ok: true, state: nv.getEngineState() }
    })
    ipcMain.handle('native-voice:startNativeSession', async (_event, opts: NativeVoiceStartOptions) => {
      const nv = getNativeVoice()
      // start 前刷新能力（模块可能刚就绪/失效），语义与 native-voice:start 一致
      nv.probeCapability()
      // P4-1 T-P41-04：与 native-voice:start 同口径的 video_downlink 前置检查
      const vd = decideVideoDownlink(opts)
      opts.videoDownlink = vd.videoDownlink
      return nv.startNativeSession(opts)
    })
    ipcMain.handle('native-voice:stopNativeSession', () => {
      getNativeVoice().stopNativeSession()
      return { ok: true }
    })
    // M5-2 / 2.2.0 W2：失败清理（不派发 switch/stopped，避免覆盖 failed 状态）
    ipcMain.handle('native-voice:abortSession', () => {
      getNativeVoice().abortSession()
      return { ok: true }
    })
    // M5-2 / 2.2.0 W2：nativeAudioMode 二态（off/on）用户设置与迁移执行。
    // 旧 renderer 传来的 'shadow' 按 'off' 处理（迁移规则与 renderer 持久化一致）。
    ipcMain.handle('native-voice:setSwitchMode', (_event, mode: string) => {
      const raw = (mode ?? '').trim().toLowerCase()
      if (raw !== 'off' && raw !== 'on') {
        if (raw === 'shadow') {
          _userNativeAudioV2 = 'off'
          return { ok: true, mode: _userNativeAudioV2 }
        }
        return { ok: false, error: `invalid switchMode: ${mode}` }
      }
      _userNativeAudioV2 = raw
      return { ok: true, mode: _userNativeAudioV2 }
    })
    ipcMain.handle('native-voice:applySwitchPlan', async (_event, mode?: string) => {
      const nv = getNativeVoice()
      const raw = (mode ?? '').trim().toLowerCase()
      const target: SwitchMode | undefined = raw === 'off' || raw === 'on' ? raw : undefined
      const plan = await nv.applySwitchPlan(target)
      return { ok: true, plan, state: nv.getEngineState() }
    })
    // P4-1 T-P41-04：nativeVideoV2 三态用户设置同步（照 setSwitchMode 模式；
    // 持久化在 renderer voiceStore，main 只存内存供 decideVideoDownlink 裁决）。
    // 非法值按 off 落地（与 renderer 持久化迁移口径一致，不报错打断旧调用方）。
    ipcMain.handle('native-video:setSwitchMode', (_event, mode: string) => {
      const raw = (mode ?? '').trim().toLowerCase()
      _userNativeVideoV2 = raw === 'shadow' || raw === 'on' ? raw : 'off'
      return { ok: true, mode: _userNativeVideoV2 }
    })
    ipcMain.handle('native-video:getSwitchMode', () => {
      return { ok: true, mode: resolveVideoSwitchMode(process.env, _userNativeVideoV2) }
    })

    // ===== M7-3（task-57）：播放图状态广播 + 电源事件（M7 设计 §6.1/§7） =====
    // main 只做「合并 + 广播」：renderer 上报图状态，main 合并 native-voice 引擎信息后广播；
    // 不向 renderer 下发命令（命令方向 renderer → main 单向）。
    let voiceGraphState = createInitialVoiceGraphState()
    const broadcastVoiceGraphState = (): void => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed() || win.webContents.isDestroyed()) continue
        try {
          win.webContents.send('voice-graph:state', voiceGraphState)
        } catch {
          /* 窗口关闭竞态：忽略 */
        }
      }
    }
    const broadcastVoiceGraphPower = (type: 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen'): void => {
      const event = { type, at: Date.now() }
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed() || win.webContents.isDestroyed()) continue
        try {
          win.webContents.send('voice-graph:power', event)
        } catch {
          /* 窗口关闭竞态：忽略 */
        }
      }
    }
    // 上报入口（invoke）：限频 ≤1 次/秒（渲染侧同样节流，这里做权威兜底）。
    ipcMain.handle('voice-graph:report', (_event, report: VoiceGraphReport) => {
      const now = Date.now()
      if (!shouldAcceptVoiceGraphReport(voiceGraphState.lastReportAt, now)) return voiceGraphState
      const engine = getNativeVoice().getEngineState()
      voiceGraphState = mergeVoiceGraphState(
        voiceGraphState,
        report ?? {},
        {
          activeEngine: engine.activeEngine,
          activeSource: typeof engine.activeSource === 'string' ? engine.activeSource : '',
          refSource: typeof engine.activeSource === 'string' ? engine.activeSource : '',
        },
        now,
      )
      broadcastVoiceGraphState()
      return voiceGraphState
    })
    ipcMain.handle('voice-graph:getState', () => voiceGraphState)
    // 电源事件：单向 main → renderer（图 suspend/resume 由渲染侧决定）。
    powerMonitor.on('suspend', () => broadcastVoiceGraphPower('suspend'))
    powerMonitor.on('resume', () => broadcastVoiceGraphPower('resume'))
    powerMonitor.on('lock-screen', () => broadcastVoiceGraphPower('lock-screen'))
    powerMonitor.on('unlock-screen', () => broadcastVoiceGraphPower('unlock-screen'))
  })
}

// ========== B2 采集层传输基准（--share-bench） ==========
// 用真实链路（desktopCapturer → getUserMedia → MediaStreamTrackProcessor → VideoFrame.copyTo
// → ArrayBuffer → IPC → 主进程 → napi pushScreenFrame）测 1080p60 帧的端到端开销。
// 隐藏窗口 + 完整 preload（contextIsolation/sandbox 与生产一致）。结果以 console.log 输出，
// 外层脚本捕获 stdout。完成后自动退出。
async function runShareBench() {
  shareLog('runShareBench entered')
  const benchPreload = path.join(_dirname, '../preload/preload.js')
  shareLog('preload=' + benchPreload + ' exists=' + fs.existsSync(benchPreload))
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    webPreferences: {
      preload: benchPreload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  // about:blank 是不透明 origin，navigator.mediaDevices 不存在；用 data: URL 获得可用媒体设备
  shareLog('loading data URL')
  await win.loadURL('data:text/html,<html><body>share-bench</body></html>')
  shareLog('data URL loaded')

  // 探测 mediaDevices 是否可用（某些环境 data: URL 仍无媒体设备）
  const hasMedia = await win.webContents.executeJavaScript('!!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)')
  shareLog('hasMedia=' + hasMedia)
  if (!hasMedia) {
    // 退而求其次：加载本地 dist/index.html（file:// origin 在 Electron 中通常有完整 mediaDevices）
    const indexPath = path.join(_dirname, '../../dist/index.html')
    if (fs.existsSync(indexPath)) {
      await win.loadFile(indexPath)
    }
  }

  // 等渲染进程 preload 就绪（window.electronAPI 由 contextBridge 注入，异步）
  const bridgeReady = await win.webContents.executeJavaScript(`(async () => {
    for (let i = 0; i < 100; i++) {
      if (window.electronAPI && window.electronAPI.nativeScreenshare) return true
      await new Promise(r => setTimeout(r, 100))
    }
    return false
  })()`)
  shareLog('bridgeReady=' + bridgeReady)

  // 渲染进程的 console.log 经此事件转发到主进程 stdout（否则打包版看不到步骤日志）
  win.webContents.on('console-message', (_e, _level, message) => {
    console.log(message)
  })

  shareLog('executing bench work script')
  const result = await win.webContents.executeJavaScript(`(async () => {
    // 硬超时：任何环节挂起都必须在 30s 内返回，避免基准进程僵死
    const BENCH_TIMEOUT_MS = 30000
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('bench timeout after ' + BENCH_TIMEOUT_MS + 'ms')), BENCH_TIMEOUT_MS))
    const work = (async () => {
    const W = 1920, H = 1080, FPS = 60, SECONDS = 5
    const out = { steps: [] }
    const log = (s) => { out.steps.push(s); console.log('[share-bench]', s) }
    log('bench work started')
    try {
      if (!window.electronAPI || !window.electronAPI.nativeScreenshare) {
        return { error: 'nativeScreenshare bridge missing' }
      }
      log('bridge present')
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return { error: 'mediaDevices unavailable in bench window (origin/securityContext)' }
      }
      const bridge = window.electronAPI.nativeScreenshare
      const status = await bridge.getStatus()
      log('native status: ' + JSON.stringify(status))
      if (!status.available) return { error: 'native module unavailable: ' + status.reason }

      const sources = await window.electronAPI.getScreenShareSources()
      const screen = sources.find(s => s.type === 'screen') || sources[0]
      if (!screen) return { error: 'no screen source' }
      log('source: ' + screen.id + ' ' + screen.name)

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: screen.id, maxWidth: W, maxHeight: H, maxFrameRate: FPS } }
      })
      const track = stream.getVideoTracks()[0]
      const settings = track.getSettings()
      log('track settings: ' + settings.width + 'x' + settings.height + '@' + settings.frameRate)

      const proc = new MediaStreamTrackProcessor({ track })
      const reader = proc.readable.getReader()

      // 主进程侧基准（Buffer 包装 + napi 调用，不含渲染进程开销）。
      // 与渲染进程实际推送的 BGRA 帧尺寸一致（1920*1080*4）。
      await bridge.resetFrameStats()
      const mainBench = await bridge.benchFrameIngress({ width: W, height: H, frames: FPS * SECONDS, bytesPerPixel: 4 })
      log('main-side bench: ' + JSON.stringify(mainBench))

      // 打开零拷贝帧通道（postMessage transfer）
      let port = null
      try {
        port = await Promise.race([
          bridge.openFrameChannel(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('openFrameChannel 6s timeout')), 6000))
        ])
        log('zero-copy channel opened')
      } catch (e) {
        log('zero-copy channel failed, fallback to invoke: ' + (e && e.message || e))
      }

      // 端到端基准：copyTo + postMessage(transfer) + 主进程 napi
      await bridge.resetFrameStats()
      let frames = 0, copyMs = 0, ipcMs = 0, dropped = 0
      const t0 = performance.now()
      const deadline = t0 + SECONDS * 1000
      while (performance.now() < deadline) {
        const r = await Promise.race([
          reader.read(),
          new Promise(res => setTimeout(() => res(null), 100))
        ])
        if (!r || !r.value) { dropped++; continue }
        const frame = r.value
        const c0 = performance.now()
        // 屏幕帧在 Windows 是 BGRA 纹理，Chromium 不支持直接 copyTo NV12；
        // 用 BGRA/RGBA 原始格式拷贝，色彩转换在原生模块（libyuv）完成
        const fmt = frame.format && frame.format.startsWith('BGR') ? 'BGRA' : 'RGBA'
        const buf = new ArrayBuffer(frame.allocationSize({ format: fmt }))
        await frame.copyTo(buf, { format: fmt })
        const fw = frame.displayWidth, fh = frame.displayHeight, ts = frame.timestamp
        frame.close()
        const c1 = performance.now()
        copyMs += c1 - c0
        const i0 = performance.now()
        if (port) {
          // 零拷贝：transfer 转移 ArrayBuffer 所有权，不复制
          port.postMessage({ data: buf, width: fw, height: fh, format: fmt, timestampUs: ts }, [buf])
        } else {
          await bridge.pushFrame({ data: buf, width: fw, height: fh, format: fmt, timestampUs: ts })
        }
        ipcMs += performance.now() - i0
        frames++
      }
      const wallMs = performance.now() - t0
      // postMessage 是异步的，等主进程消费完再读统计
      await new Promise(r => setTimeout(r, 800))
      const stats = await bridge.getFrameStats()
      track.stop()
      if (port) port.close()
      return {
        ok: true,
        frames,
        dropped,
        wallMs,
        achievedFps: frames / (wallMs / 1000),
        avgCopyMs: frames ? copyMs / frames : 0,
        avgIpcMs: frames ? ipcMs / frames : 0,
        avgTotalMs: frames ? (copyMs + ipcMs) / frames : 0,
        zeroCopy: !!port,
        mainBench,
        nativeStats: stats,
      }
    } catch (e) {
      return { error: String(e && e.message || e) }
    }
    })()
    return Promise.race([work, timeout])
  })()`)

  shareLog('bench work returned: ' + JSON.stringify(result && result.ok !== undefined ? { ok: result.ok, frames: result.frames, error: result.error } : result))
  try { fs.writeFileSync(path.join(app.getPath('userData'), 'share-bench-result.json'), JSON.stringify(result, null, 2), 'utf-8') } catch {}
  console.log('SHARE_BENCH_RESULT ' + JSON.stringify(result))
  await new Promise(r => setTimeout(r, 300))
  app.exit(result && result.ok ? 0 : 2)
}


// 2.2.0 删旧线：audio-processor（RNNoise 旧链路）已整体移除，原生音频唯一来源是
// native-screenshare 内的 NAE（nae* 入口）。以下仅保留 EasyTier 诊断缓存。
let _easytierDiagnostics: EasyTierDiagnostics | null = null

/** EasyTier 组件诊断：探测二进制是否存在，缺失时落盘一次（供「导出诊断包」与渲染层提示）。 */
async function collectEasyTierDiagnostics(): Promise<EasyTierDiagnostics> {
  let exists = false
  try { exists = await isEasyTierAvailable() } catch { exists = false }
  const diag: EasyTierDiagnostics = {
    binPath: getEasyTierBinPath(),
    exists,
    resourcesPath: process.resourcesPath || '',
    at: new Date().toISOString(),
    appVersion: app.getVersion(),
  }
  _easytierDiagnostics = diag
  if (!exists) {
    appendDiagnosticsLog(app.getPath('userData'), EASYTIER_LOG_FILE, { kind: 'easytier-missing', ...diag })
  }
  return diag
}

// 屏幕共享双模式：原生模块（FFmpeg 双轨硬编 + LiveKit PreEncoded）加载器。
// B1 仅暴露状态/版本/编码后端探针，采集（B2）、编码（B3）、双轨发布（B4）的 IPC 在后续任务接入。
// 诊断：task-151 起默认不落盘，仅在 RRT_DEV_BENCH_LOG 指定路径时写（不再硬编码开发机绝对路径）。
function shareLog(m: string) {
  appendBenchLogLine(resolveBenchLogPath(), m)
  try { process.stdout.write('[share-bench] ' + m + '\n') } catch {}
}
let _nativeShareModule: any = null
let _nativeShareLoadAttempted = false
let _nativeShareLoadError: string | null = null
/**
 * T-P3A-04：最近一次成功 startNativeShare 的连接上下文缓存。
 * 运行中切档须 stop/start 一次发布（NativeVideoSource::new_encoded 分辨率
 * start_publish 时固定，publish.rs），采集源与档位无关不重启；共享音频因
 * stop_publish 内部连带 stop_share_audio 必须重发。token 可能过期由调用方
 * （renderer）在切档前重取——本缓存只保存 start 时刻的值。
 */
let _nativeShareLastStart: {
  srcWidth: number; srcHeight: number; url: string; token: string; room: string; identity: string
  backend?: string | null; shareAudio: boolean; excludeAppAudio: boolean
} | null = null

function loadNativeShareModuleMain(): { available: boolean; reason: string | null; version: string | null; encoders: string[] } {
  if (!_nativeShareLoadAttempted) {
    _nativeShareLoadAttempted = true
    try {
      const candidates = [
        path.join(_dirname, '../../native-screenshare/native_screenshare.win32-x64-msvc.node'),
        path.join(_dirname, '../native-screenshare/native_screenshare.win32-x64-msvc.node'),
        path.join(_dirname, '../../native-screenshare/index.node'),
      ]
      if (process.resourcesPath) {
        candidates.push(path.join(process.resourcesPath, 'native-screenshare', 'native_screenshare.win32-x64-msvc.node'))
      }
      let resolved: string | null = null
      for (const p of candidates) {
        try {
          if (fs.existsSync(p)) { resolved = p; break }
        } catch { /* ignore */ }
      }
      if (!resolved) {
        _nativeShareLoadError = '屏幕共享原生模块未编译（.node 文件不存在），回退 Chromium 内置共享'
        return { available: false, reason: _nativeShareLoadError, version: null, encoders: [] }
      }
      _nativeShareModule = nodeRequire(resolved)
      if (!_nativeShareModule || typeof _nativeShareModule.selfCheck !== 'function') {
        _nativeShareLoadError = '屏幕共享原生模块导出无效'
        _nativeShareModule = null
        return { available: false, reason: _nativeShareLoadError, version: null, encoders: [] }
      }
      if (!_nativeShareModule.selfCheck()) {
        _nativeShareLoadError = '屏幕共享原生模块自检失败'
        _nativeShareModule = null
        return { available: false, reason: _nativeShareLoadError, version: null, encoders: [] }
      }
    } catch (e: any) {
      _nativeShareLoadError = e?.message || String(e)
      return { available: false, reason: _nativeShareLoadError, version: null, encoders: [] }
    }
  }
  if (!_nativeShareModule) {
    return { available: false, reason: _nativeShareLoadError, version: null, encoders: [] }
  }
  let version: string | null = null
  let encoders: string[] = []
  try { version = _nativeShareModule.moduleVersion() } catch { /* ignore */ }
  try { encoders = _nativeShareModule.probeEncoderBackends() } catch { /* ignore */ }
  return { available: true, reason: null, version, encoders }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    // Windows 下不退出，保留托盘
  }
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow()
})

app.on('before-quit', async (event) => {
  isQuitting = true
  // C-VPN: 应用退出时自动卸载 WireGuard 隧道（用户选择"随应用退出自动清理"）
  // 检查是否有已安装的隧道，有则尝试卸载（UAC 弹窗），5 秒超时不阻塞退出
  try {
    const status = await getTunnelStatus()
    if (status.installed) {
      event.preventDefault()
      // 竞速：5 秒内卸载完成就清理，否则直接退出（用户拒绝 UAC 或超时）
      await Promise.race([
        uninstallTunnel().catch((err) => {
          console.warn(`[wireguard] 退出时卸载隧道失败: ${err?.message || err}`)
        }),
        new Promise(resolve => setTimeout(resolve, 5000))
      ])
      app.quit()
    }
  } catch {
    // 查询状态失败，不阻塞退出
  }

  // DES-2026-0731-02: 应用退出时清理 EasyTier 子进程
  // EasyTier 子进程以管理员权限运行，普通 kill 可能失败，但不阻塞退出
  try {
    await Promise.race([
      easytierLeave().catch((err) => {
        console.warn(`[easytier] 退出时清理子进程失败: ${err?.message || err}`)
      }),
      new Promise(resolve => setTimeout(resolve, 3000))
    ])
  } catch {
    // 清理失败不阻塞退出
  }
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
})
