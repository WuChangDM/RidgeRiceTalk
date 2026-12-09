import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  appendDiagnosticsLog,
  buildDiagnosticsBundle,
  readDiagnosticsLogTail,
  redactDiagnosticText,
  writeDiagnosticsBundleTo,
  EASYTIER_LOG_FILE,
  NATIVE_AUDIO_LOG_FILE,
  type EasyTierDiagnostics,
  type NativeAudioDiagnostics,
  type PortableDiagnostics,
} from '../main/diagnostics'

/**
 * task-134 单测：诊断包（绿色包「组件不可用」自查）。
 * 覆盖三情形：全部就绪 / 原生音频不可用 / EasyTier 组件缺失（含无日志文件）。
 * 另外钉死脱敏与「写失败不得静默」。
 */

let dir = ''

const PORTABLE_OK: PortableDiagnostics = { mode: 'portable', dir: '' }

const NATIVE_OK: NativeAudioDiagnostics = {
  available: true,
  reason: null,
  candidates: ['C:/app/resources/audio-processor/index.node'],
  resolvedPath: 'C:/app/resources/audio-processor/index.node',
  resourcesPath: 'C:/app/resources',
  dirname: 'C:/app/resources/app.asar/dist-electron/main',
  at: '2026-11-01T00:00:00.000Z',
  appVersion: '1.9.5',
}

const EASYTIER_OK: EasyTierDiagnostics = {
  binPath: 'C:/app/resources/easytier/easytier-core.exe',
  exists: true,
  resourcesPath: 'C:/app/resources',
  at: '2026-11-01T00:00:00.000Z',
  appVersion: '1.9.5',
}

function buildInput(over: Partial<Parameters<typeof buildDiagnosticsBundle>[0]> = {}) {
  return buildDiagnosticsBundle({
    userDataDir: dir,
    appVersion: '1.9.5',
    electronVersion: '35.0.0',
    platform: 'win32',
    arch: 'x64',
    portable: { ...PORTABLE_OK, dir },
    native: NATIVE_OK,
    easytier: EASYTIER_OK,
    now: new Date('2026-11-01T00:00:00.000Z'),
    ...over,
  })
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rrt-diag-'))
})

afterEach(() => {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
})

describe('task-134 诊断包：正常情形', () => {
  it('全部组件就绪：jsonl 含 meta/portable/native-audio/easytier/logs 五类条目', () => {
    appendDiagnosticsLog(dir, NATIVE_AUDIO_LOG_FILE, { kind: 'native-audio-load', available: true, reason: null })
    appendDiagnosticsLog(dir, EASYTIER_LOG_FILE, { kind: 'easytier-missing', exists: false })

    const out = buildInput()
    const entries = out.trim().split('\n').map((l) => JSON.parse(l))
    const kinds = entries.map((e) => e.kind)
    expect(kinds).toEqual(['meta', 'portable', 'native-audio', 'easytier', 'logs'])
    const logs = entries[4]
    expect(logs.nativeTail).toHaveLength(1)
    expect(logs.easytierTail).toHaveLength(1)
    expect(logs.nativeLogError).toBeNull()
    // meta 带版本/平台，便于支持人员一眼看到环境
    expect(entries[0]).toMatchObject({ appVersion: '1.9.5', platform: 'win32', arch: 'x64', electronVersion: '35.0.0' })
  })

  it('无任何日志文件时不抛错，logs 条目为空数组', () => {
    const out = buildInput()
    const logs = out.trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.kind === 'logs')
    expect(logs.nativeTail).toEqual([])
    expect(logs.easytierTail).toEqual([])
    expect(readDiagnosticsLogTail(dir, 'not-exists.log').lines).toEqual([])
  })
})

describe('task-134 诊断包：组件不可用', () => {
  it('原生音频不可用：保留失败原因 + 候选路径 + 日志尾部（写日志失败也不吞）', () => {
    appendDiagnosticsLog(dir, NATIVE_AUDIO_LOG_FILE, {
      kind: 'native-audio-load',
      available: false,
      reason: '原生降噪模块未编译（.node 文件不存在），使用浏览器内置处理',
      candidates: ['C:/app/resources/audio-processor/index.node'],
    })
    const native: NativeAudioDiagnostics = {
      ...NATIVE_OK,
      available: false,
      reason: '原生降噪模块未编译（.node 文件不存在），使用浏览器内置处理',
      resolvedPath: null,
    }
    const entries = buildInput({ native }).trim().split('\n').map((l) => JSON.parse(l))
    const nativeEntry = entries.find((e) => e.kind === 'native-audio')
    expect(nativeEntry.available).toBe(false)
    expect(nativeEntry.reason).toContain('.node 文件不存在')
    expect(nativeEntry.candidates).toHaveLength(1)
    const logs = entries.find((e) => e.kind === 'logs')
    expect(JSON.stringify(logs.nativeTail)).toContain('native-audio-load')
  })

  it('EasyTier 组件缺失：exists=false 且导出的错误原因可读（不返回空包）', () => {
    appendDiagnosticsLog(dir, EASYTIER_LOG_FILE, {
      kind: 'easytier-missing',
      binPath: 'C:/app/resources/easytier/easytier-core.exe',
      exists: false,
    })
    const easytier: EasyTierDiagnostics = { ...EASYTIER_OK, exists: false }
    const entries = buildInput({ easytier }).trim().split('\n').map((l) => JSON.parse(l))
    const et = entries.find((e) => e.kind === 'easytier')
    expect(et.exists).toBe(false)
    expect(et.binPath).toContain('easytier-core.exe')
    const logs = entries.find((e) => e.kind === 'logs')
    expect(JSON.stringify(logs.easytierTail)).toContain('easytier-missing')
  })
})

describe('task-134 脱敏与落盘失败', () => {
  it('脱敏：Bearer/JWT/query secret/JSON 凭据一律打码且截断超长内容', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.abcdefghijklmnop'
    const raw = `Authorization: Bearer sk-live-123456\nurl=/api/x?token=abc123&password=p%40ss\n{"token":"xyz","password":"p1"}\n${jwt}`
    const out = redactDiagnosticText(raw)
    expect(out).not.toContain('sk-live-123456')
    expect(out).not.toContain('abc123')
    expect(out).not.toContain('p%40ss')
    expect(out).not.toContain('"token":"xyz"')
    expect(out).not.toContain(jwt)
    expect(out).toContain('<redacted>')
    expect(redactDiagnosticText('x'.repeat(50), 10)).toHaveLength(10 + '…(truncated)'.length)
  })

  it('日志写入失败（目录非法）返回 ok:false + error，不抛异常', () => {
    const res = appendDiagnosticsLog('\u0000bad\u0000dir', 'x.log', { kind: 't' })
    expect(res.ok).toBe(false)
    expect(typeof res.error).toBe('string')
    expect(res.file).toContain('x.log')
  })

  it('导出到非法路径返回 ok:false + error（主进程据此提示用户，不吞异常）', () => {
    const res = writeDiagnosticsBundleTo(path.join(dir, 'sub\u0000dir', 'diag.jsonl'), 'body')
    expect(res.ok).toBe(false)
    expect(res.error).toBeTruthy()
  })
})
