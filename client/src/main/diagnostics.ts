import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * task-134：绿色包「组件不可用」原因可观测性。
 *
 * 背景：用户绿色版出现「原生音频处理暂时不可用」「EasyTier 组件缺失」，但包内文件齐全，
 * 产品只给出笼统失败文案、且加载失败原因仅存在主进程内存里，用户/支持人员无法自查。
 *
 * 本模块只做「记录 + 可导出」，不猜根因、不改功能行为：
 * 1. 原生音频加载失败 → 追加 `<userData>/diagnostics-native.log`（候选路径/resourcesPath/dirname/错误原文/时间/版本）；
 * 2. EasyTier 组件缺失 → 追加 `<userData>/diagnostics-easytier.log`（二进制路径/exists/resourcesPath）；
 * 3. 设置页「导出诊断包」→ 生成单个 `.jsonl` 文件（不引入 zip 依赖），含上述日志尾部 + 版本/平台/便携目录解析结果；
 * 4. 所有日志内容做脱敏（token/密码/secret/Authorization/JWT 一律打码），不采集凭据。
 *
 * 约束：任何 IO 失败都不抛异常（调用方据此提示用户，而不是吞掉错误返回空包）。
 */

export const NATIVE_AUDIO_LOG_FILE = 'diagnostics-native.log'
export const EASYTIER_LOG_FILE = 'diagnostics-easytier.log'
export const DIAGNOSTICS_BUNDLE_PREFIX = 'diagnostics-'
/** 导出时每个日志文件最多带多少行（尾部优先，避免诊断包过大）。 */
export const MAX_LOG_TAIL_LINES = 120

const JWT_RE = /eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const QUERY_SECRET_RE = /([?&](?:token|access_token|refresh_token|secret|password|network-secret)=)[^&\s"']+/gi
const JSON_SECRET_RE = /("(?:token|access_token|refresh_token|password|secret|csrf_token|networkSecret|network_secret)"\s*:\s*)"[^"]*"/gi

/**
 * 脱敏：遮掉常见凭据形态，并截断超长内容（日志原文可能极大）。
 * 纯函数，便于单测。
 */
export function redactDiagnosticText(text: string, maxLen = 4000): string {
  if (typeof text !== 'string') return ''
  let out = text
    .replace(BEARER_RE, 'Bearer <redacted>')
    .replace(JWT_RE, '<redacted-jwt>')
    .replace(QUERY_SECRET_RE, (_m, prefix: string) => `${prefix}<redacted>`)
    .replace(JSON_SECRET_RE, (_m, prefix: string) => `${prefix}"<redacted>"`)
  if (out.length > maxLen) out = out.slice(0, maxLen) + '…(truncated)'
  return out
}

export interface DiagnosticsLogResult {
  ok: boolean
  /** 目标文件绝对路径（即使写入失败也返回，用于 UI 展示「诊断文件：<路径>」）。 */
  file: string
  error?: string
}

/**
 * 追加一条 JSONL 诊断日志。目录不存在会自动创建；写失败返回 { ok:false, error }，不抛异常。
 */
export function appendDiagnosticsLog(
  dir: string,
  fileName: string,
  entry: Record<string, unknown>,
): DiagnosticsLogResult {
  const file = path.join(dir, fileName)
  try {
    fs.mkdirSync(dir, { recursive: true })
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry })
    fs.appendFileSync(file, redactDiagnosticText(line, 8_000) + '\n', 'utf-8')
    return { ok: true, file }
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    return { ok: false, file, error: err?.message ? `${err.code || 'ERROR'}: ${err.message}` : String(e) }
  }
}

/** 读取日志文件尾部若干行；文件不存在或读取失败返回空数组（附 error 供调用方判断）。 */
export function readDiagnosticsLogTail(
  dir: string,
  fileName: string,
  maxLines = MAX_LOG_TAIL_LINES,
): { lines: string[]; error?: string } {
  const file = path.join(dir, fileName)
  try {
    if (!fs.existsSync(file)) return { lines: [] }
    const raw = fs.readFileSync(file, 'utf-8')
    const all = raw.split(/\r?\n/).filter((l) => l.trim().length > 0)
    return { lines: all.slice(Math.max(0, all.length - maxLines)) }
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    return { lines: [], error: err?.message ? `${err.code || 'ERROR'}: ${err.message}` : String(e) }
  }
}

export interface NativeAudioDiagnostics {
  available: boolean
  reason: string | null
  /** 加载时尝试过的候选路径（定位「文件到底在不在、找的路径对不对」）。 */
  candidates: string[]
  /**
   * task-151：候选路径 + 各自是否存在。绿色包里 .node 缺失时，光看路径列表无法区分
   * 「路径算错」与「文件真缺」，这里补一次 exists 探测并随诊断包导出。
   */
  candidateChecks?: DiagnosticCandidateCheck[]
  /** 命中的 .node 绝对路径（未命中为 null）。 */
  resolvedPath: string | null
  resourcesPath: string
  /** 打包后主进程 __dirname（asar 内路径）。 */
  dirname: string
  at: string
  appVersion: string
}

/** 单条候选路径探测结果（task-151）。 */
export interface DiagnosticCandidateCheck {
  path: string
  exists: boolean
}

export interface EasyTierDiagnostics {
  binPath: string
  exists: boolean
  resourcesPath: string
  at: string
  appVersion: string
}

export interface PortableDiagnostics {
  /** portableData.resolveUserDataDir 的 reason：override/portable/portable-unwritable/none。 */
  mode: string
  /** 实际生效的 userData 目录。 */
  dir: string
  /** 便携目录不可写时探测到的候选路径。 */
  candidate?: string | null
  /** 不可写时的探测错误摘要。 */
  probeError?: string | null
}

export interface DiagnosticsBundleInput {
  userDataDir: string
  appVersion: string
  electronVersion: string
  platform: string
  arch: string
  portable: PortableDiagnostics
  native: NativeAudioDiagnostics | null
  easytier: EasyTierDiagnostics | null
  now?: Date
}

/**
 * 组装诊断包内容（JSONL）：首行 meta，其后每行一个条目，便于用户直接发文件过来。
 * 纯函数：不读写磁盘，单测可断言内容而不 touch FS。
 */
export function buildDiagnosticsBundle(input: DiagnosticsBundleInput): string {
  const now = input.now ?? new Date()
  const at = now.toISOString()
  const nativeLog = readDiagnosticsLogTail(input.userDataDir, NATIVE_AUDIO_LOG_FILE)
  const easytierLog = readDiagnosticsLogTail(input.userDataDir, EASYTIER_LOG_FILE)
  const lines: string[] = []
  const push = (obj: Record<string, unknown>) => {
    lines.push(redactDiagnosticText(JSON.stringify(obj), 20_000))
  }

  push({
    kind: 'meta',
    at,
    appVersion: input.appVersion,
    electronVersion: input.electronVersion,
    platform: input.platform,
    arch: input.arch,
    userDataDir: input.userDataDir,
    os: { type: os.type(), release: os.release(), totalmem: os.totalmem() },
  })
  push({ kind: 'portable', at, ...input.portable })
  if (input.native) push({ kind: 'native-audio', ...input.native })
  else push({ kind: 'native-audio', at, available: null, reason: '未初始化（本次启动未加载原生音频模块）' })
  if (input.easytier) push({ kind: 'easytier', ...input.easytier })
  else push({ kind: 'easytier', at, exists: null, reason: '未初始化（本次启动未探测 EasyTier 组件）' })
  push({
    kind: 'logs',
    at,
    nativeLogFile: path.join(input.userDataDir, NATIVE_AUDIO_LOG_FILE),
    easytierLogFile: path.join(input.userDataDir, EASYTIER_LOG_FILE),
    nativeLogError: nativeLog.error ?? null,
    easytierLogError: easytierLog.error ?? null,
    nativeTail: nativeLog.lines,
    easytierTail: easytierLog.lines,
  })
  return lines.join('\n') + '\n'
}

/** 导出诊断包到用户指定文件（设置页「导出诊断包」选路径后调用）。写失败返回 error 供 UI 明确提示。 */
export function writeDiagnosticsBundleTo(file: string, content: string): { ok: boolean; file?: string; error?: string } {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content, 'utf-8')
    return { ok: true, file }
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    return { ok: false, error: err?.message ? `${err.code || 'ERROR'}: ${err.message}` : String(e) }
  }
}

/** 导出诊断包到目录（文件名为 diagnostics-<ISO时间>.jsonl）。写失败返回 error 供 UI 明确提示。 */
export function writeDiagnosticsBundle(
  dir: string,
  content: string,
  now: Date = new Date(),
): { ok: boolean; file?: string; error?: string } {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const stamp = now.toISOString().replace(/[:.]/g, '-')
    const file = path.join(dir, `${DIAGNOSTICS_BUNDLE_PREFIX}${stamp}.jsonl`)
    fs.writeFileSync(file, content, 'utf-8')
    return { ok: true, file }
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    return { ok: false, error: err?.message ? `${err.code || 'ERROR'}: ${err.message}` : String(e) }
  }
}
