import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildDiagnosticsBundle, type NativeAudioDiagnostics } from '../main/diagnostics'

/**
 * task-151：导出的诊断包必须包含「候选路径 + 是否 exists」，否则支持人员拿到包也无法判断
 * 是路径算错（不存在）还是文件真缺（都写成不存在的同一串路径时无法区分）。
 */
let dir = ''

const NATIVE: NativeAudioDiagnostics = {
  available: false,
  reason: '原生降噪模块未编译（.node 文件不存在），使用浏览器内置处理',
  candidates: ['C:/app/resources/audio-processor/index.node', 'C:/app/dist-electron/main/audio-processor/index.node'],
  candidateChecks: [
    { path: 'C:/app/resources/audio-processor/index.node', exists: false },
    { path: 'C:/app/dist-electron/main/audio-processor/index.node', exists: true },
  ],
  resolvedPath: null,
  resourcesPath: 'C:/app/resources',
  dirname: 'C:/app/dist-electron/main',
  at: '2026-11-01T00:00:00.000Z',
  appVersion: '1.10.0',
}

function parseBundle(content: string): Array<Record<string, any>> {
  return content.split('\n').filter((l) => l.trim().length > 0).map((l) => JSON.parse(l))
}

describe('诊断包包含候选路径 exists（task-151）', () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rrt-diag-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('native-audio 行带 candidateChecks，能区分「路径错」与「文件真缺」', () => {
    const content = buildDiagnosticsBundle({
      userDataDir: dir,
      appVersion: '1.10.0',
      electronVersion: '35.0.0',
      platform: 'win32',
      arch: 'x64',
      portable: { mode: 'portable', dir },
      native: NATIVE,
      easytier: null,
    })
    const native = parseBundle(content).find((line) => line.kind === 'native-audio')
    expect(native).toBeTruthy()
    expect(native?.reason).toContain('原生降噪模块未编译')
    expect(native?.resourcesPath).toBe('C:/app/resources')
    expect(native?.candidateChecks).toEqual([
      { path: 'C:/app/resources/audio-processor/index.node', exists: false },
      { path: 'C:/app/dist-electron/main/audio-processor/index.node', exists: true },
    ])
    // 候选路径字符串列表仍保留（旧字段不破坏）
    expect(native?.candidates).toHaveLength(2)
  })

  it('未初始化时也写一行说明，不让诊断包缺块', () => {
    const content = buildDiagnosticsBundle({
      userDataDir: dir,
      appVersion: '1.10.0',
      electronVersion: '35.0.0',
      platform: 'win32',
      arch: 'x64',
      portable: { mode: 'none', dir },
      native: null,
      easytier: null,
    })
    const lines = parseBundle(content)
    expect(lines.find((l) => l.kind === 'native-audio')?.reason).toContain('未初始化')
    expect(lines.find((l) => l.kind === 'easytier')?.reason).toContain('未初始化')
  })
})
