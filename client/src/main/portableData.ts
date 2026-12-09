// 绿色版（便携版）数据目录解析 —— 纯 Node 实现，不依赖 Electron，便于单测。
//
// 目标（对标 PCL2 的便携化思路）：
//   1. 便携版把用户数据放在 **exe 同级 `data/`**，而不是 `%APPDATA%`；
//   2. 目标目录不可写（如放在 Program Files、只读 U 盘）时**不崩溃、不静默丢数据**，
//      回退默认 userData 并让调用方记录原因；
//   3. 两种覆盖方式：环境变量 `RRT_USER_DATA_DIR`（测试/高级用户）、
//      electron-builder portable 运行时提供的 `PORTABLE_EXECUTABLE_DIR`。

import fs from 'node:fs'
import path from 'node:path'

/** 便携数据子目录名（放在 exe 同级）。 */
export const PORTABLE_DATA_DIR_NAME = 'data'

/** electron-builder portable target 运行时注入：便携 exe 所在目录。 */
export const ENV_PORTABLE_EXE_DIR = 'PORTABLE_EXECUTABLE_DIR'

/** 显式覆盖数据目录（测试 / 高级用户 / 内网集中存放）。 */
export const ENV_USER_DATA_OVERRIDE = 'RRT_USER_DATA_DIR'

/** 便携模式日志文件名（写在“实际生效”的 userData 根目录，便于排障判断便携/回退）。 */
export const PORTABLE_MODE_LOG_NAME = 'portable-mode.log'

/** 写入探测用的临时文件名前缀。 */
const PROBE_PREFIX = '.rrt-write-probe-'

export type ResolveReason = 'override' | 'portable' | 'portable-unwritable' | 'none'

export interface ResolveResult {
  /** 最终要 setPath('userData') 的目录；null 表示沿用 Electron 默认值。 */
  dir: string | null
  /** 解析依据，用于日志与诊断。 */
  reason: ResolveReason
  /** 便携模式下探测的候选目录（reason=portable-unwritable 时用于提示）。 */
  portableCandidate?: string
  /** 不可写时的错误摘要（errno: message），用于回退日志定位原因（PKG-2）。 */
  probeError?: string
}

export interface ResolveInput {
  /** electron-builder portable 运行时目录（通常 process.env.PORTABLE_EXECUTABLE_DIR）。 */
  portableExeDir?: string | null
  /** 显式覆盖目录（通常 process.env.RRT_USER_DATA_DIR）。 */
  overrideDir?: string | null
}

export interface WriteProbeResult {
  /** 目录是否可写（mkdir + 写探针 + 删探针全部成功）。 */
  ok: boolean
  /** 不可写时的错误摘要（`CODE: message`），ok=true 时为空。 */
  error?: string
}

/**
 * 探测目录是否可写，并返回失败原因（PKG-2：回退时要把原因写进 portable-mode.log）。
 * 目录不存在则先尝试创建；任何异常都不抛出，转为 `{ ok: false, error }`。
 */
export function probeWritableDir(dir: string): WriteProbeResult {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const probe = path.join(dir, `${PROBE_PREFIX}${process.pid}-${Date.now()}`)
    fs.writeFileSync(probe, 'ok', 'utf-8')
    fs.unlinkSync(probe)
    return { ok: true }
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    const code = err && typeof err.code === 'string' ? err.code : ''
    const message = err && typeof err.message === 'string' ? err.message : String(e)
    return { ok: false, error: code ? `${code}: ${message}` : message }
  }
}

/**
 * 判断目录是否可写：目录不存在则尝试创建，然后在目录内写一个探针文件并删除。
 * 任何异常都返回 false（调用方据此回退），本函数不抛错。
 */
export function isWritableDir(dir: string): boolean {
  return probeWritableDir(dir).ok
}

/**
 * 解析应使用的数据目录。
 *
 * 优先级：显式覆盖 > 便携目录（exe 同级 data/）> 默认（返回 null）。
 * 便携目录存在但不可写时返回 reason='portable-unwritable' 且 dir=null，
 * 由调用方回退默认 userData 并记录告警，避免启动失败。
 */
export function resolveUserDataDir(input: ResolveInput = {}): ResolveResult {
  const override = (input.overrideDir || '').trim()
  if (override) {
    const probe = probeWritableDir(override)
    if (probe.ok) return { dir: override, reason: 'override' }
    // 显式指定却不可写属于配置错误：不静默改道，交给调用方记录并回退。
    return { dir: null, reason: 'portable-unwritable', portableCandidate: override, probeError: probe.error }
  }

  const portableBase = (input.portableExeDir || '').trim()
  if (!portableBase) return { dir: null, reason: 'none' }

  const candidate = path.join(portableBase, PORTABLE_DATA_DIR_NAME)
  const probe = probeWritableDir(candidate)
  if (probe.ok) return { dir: candidate, reason: 'portable' }
  return { dir: null, reason: 'portable-unwritable', portableCandidate: candidate, probeError: probe.error }
}

/** 便携模式标记文件内容：便于支持排障时确认「数据为什么在这儿」。 */
export function portableMarkerContent(version: string): string {
  return [
    'RidgeRiceTalk portable data directory',
    `version=${version}`,
    `createdAt=${new Date().toISOString()}`,
    '',
    '删除本文件不会迁移数据；本目录存在即代表客户端以绿色版模式运行。',
  ].join('\n')
}

/** 便携模式从旧 `%APPDATA%` 目录一次迁移的本地状态文件（不含 Chromium 缓存）。 */
export const LEGACY_MIGRATE_FILES = ['servers.json', 'credentials.json', 'window-state.json', 'device-id'] as const

/** 便携模式日志行口径（PKG-2）：便于支持从磁盘判断当前是便携还是回退，以及回退原因。 */
export interface PortableModeLogOptions {
  /** 实际生效的目录（便携 data/ 或回退后的默认 userData）。 */
  actualDir?: string
  /** 便携候选目录（fallback 时必填）。 */
  candidate?: string
  /** 不可写原因（`CODE: message`，fallback 时尽量给出）。 */
  error?: string
  /** 测试用：固定时间戳。 */
  time?: Date
}

/**
 * 生成一行 `portable-mode.log` 记录（PKG-2）。
 * - 便携模式：`[ts] mode=portable dir=<data 目录>`
 * - 回退模式：`[ts] mode=fallback candidate=<候选> error=<原因> actual=<默认目录>`
 */
export function portableModeLogLine(kind: 'portable' | 'fallback', opts: PortableModeLogOptions = {}): string {
  const ts = (opts.time || new Date()).toISOString()
  if (kind === 'portable') {
    return `[${ts}] mode=portable dir=${opts.actualDir || ''}`
  }
  return `[${ts}] mode=fallback candidate=${opts.candidate || ''} error=${opts.error || 'unknown'} actual=${opts.actualDir || ''}`
}

export interface MigrateResult {
  migrated: string[]
  skipped: boolean
  /** 跳过原因：目标已有数据 / 旧目录不存在 / 无可迁移文件。 */
  reason?: 'target-not-empty' | 'legacy-missing' | 'nothing-to-migrate'
}

/**
 * 首次以便携模式启动时，把旧安装（`%APPDATA%\ridgericetalk-win`）的账号/服务器/窗口状态
 * 迁到便携数据目录，避免升级后「账号全没了」。
 *
 * 规则（保守）：
 *   - 目标目录里已经有 servers.json / credentials.json 就整体跳过，绝不覆盖用户新数据；
 *   - 只复制三个 JSON 文件，不复制 Chromium 缓存目录（避免锁与体积问题）；
 *   - 任何异常都吞掉并返回 skipped，不能影响启动。
 */
export function migrateLegacyUserData(legacyDir: string, targetDir: string): MigrateResult {
  try {
    if (!legacyDir || !targetDir) return { migrated: [], skipped: true, reason: 'legacy-missing' }
    const hasNewState = fs.existsSync(path.join(targetDir, 'servers.json')) || fs.existsSync(path.join(targetDir, 'credentials.json'))
    if (hasNewState) return { migrated: [], skipped: true, reason: 'target-not-empty' }
    if (!fs.existsSync(legacyDir)) return { migrated: [], skipped: true, reason: 'legacy-missing' }

    const migrated: string[] = []
    for (const name of LEGACY_MIGRATE_FILES) {
      const from = path.join(legacyDir, name)
      if (!fs.existsSync(from)) continue
      try {
        fs.copyFileSync(from, path.join(targetDir, name))
        migrated.push(name)
      } catch { /* 单个文件失败不影响其余 */ }
    }
    if (migrated.length === 0) return { migrated, skipped: true, reason: 'nothing-to-migrate' }
    return { migrated, skipped: false }
  } catch {
    return { migrated: [], skipped: true, reason: 'legacy-missing' }
  }
}
