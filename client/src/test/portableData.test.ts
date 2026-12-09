import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  resolveUserDataDir,
  isWritableDir,
  probeWritableDir,
  portableMarkerContent,
  portableModeLogLine,
  migrateLegacyUserData,
  PORTABLE_DATA_DIR_NAME,
  PORTABLE_MODE_LOG_NAME,
} from '../main/portableData'

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rrt-portable-'))
})

afterEach(() => {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
})

describe('resolveUserDataDir', () => {
  it('无任何覆盖时返回 none，不改变默认数据目录', () => {
    const r = resolveUserDataDir({})
    expect(r).toEqual({ dir: null, reason: 'none' })
  })

  it('便携版：在 exe 同级创建 data/ 并返回它', () => {
    const exeDir = path.join(root, 'RiceTalk')
    fs.mkdirSync(exeDir, { recursive: true })
    const r = resolveUserDataDir({ portableExeDir: exeDir })
    expect(r.reason).toBe('portable')
    expect(r.dir).toBe(path.join(exeDir, PORTABLE_DATA_DIR_NAME))
    expect(fs.existsSync(r.dir as string)).toBe(true)
    // 探针文件不应残留
    expect(fs.readdirSync(r.dir as string)).toEqual([])
  })

  it('显式覆盖优先于便携目录', () => {
    const exeDir = path.join(root, 'exe')
    const custom = path.join(root, 'custom-data')
    fs.mkdirSync(exeDir, { recursive: true })
    const r = resolveUserDataDir({ portableExeDir: exeDir, overrideDir: custom })
    expect(r.reason).toBe('override')
    expect(r.dir).toBe(custom)
  })

  it('便携目录不可写时回退默认并声明原因（不抛错）', () => {
    // 用一个文件冒充目录，使 mkdir 失败
    const blocker = path.join(root, 'blocked')
    fs.writeFileSync(blocker, 'x', 'utf-8')
    const r = resolveUserDataDir({ portableExeDir: blocker })
    expect(r.dir).toBeNull()
    expect(r.reason).toBe('portable-unwritable')
    expect(r.portableCandidate).toBe(path.join(blocker, PORTABLE_DATA_DIR_NAME))
  })

  it('显式覆盖目录不可写时不静默改道', () => {
    const blocker = path.join(root, 'blocked-override')
    fs.writeFileSync(blocker, 'x', 'utf-8')
    const r = resolveUserDataDir({ overrideDir: path.join(blocker, 'sub') })
    expect(r.dir).toBeNull()
    expect(r.reason).toBe('portable-unwritable')
  })
})

describe('isWritableDir', () => {
  it('不存在时会创建并返回 true', () => {
    const dir = path.join(root, 'a', 'b')
    expect(isWritableDir(dir)).toBe(true)
    expect(fs.existsSync(dir)).toBe(true)
  })

  it('路径被文件占用时返回 false', () => {
    const f = path.join(root, 'file')
    fs.writeFileSync(f, 'x', 'utf-8')
    expect(isWritableDir(f)).toBe(false)
  })
})

describe('portableMarkerContent', () => {
  it('写明版本与目录用途', () => {
    const text = portableMarkerContent('1.9.4')
    expect(text).toContain('version=1.9.4')
    expect(text).toContain('portable data directory')
  })
})

describe('migrateLegacyUserData', () => {
  it('目标为空时复制三件本地状态文件', () => {
    const legacy = path.join(root, 'legacy')
    const target = path.join(root, 'target')
    fs.mkdirSync(legacy, { recursive: true })
    fs.mkdirSync(target, { recursive: true })
    fs.writeFileSync(path.join(legacy, 'servers.json'), '{"servers":[]}', 'utf-8')
    fs.writeFileSync(path.join(legacy, 'credentials.json'), '{}', 'utf-8')
    fs.writeFileSync(path.join(legacy, 'window-state.json'), '{}', 'utf-8')

    const r = migrateLegacyUserData(legacy, target)
    expect(r.skipped).toBe(false)
    expect(r.migrated.sort()).toEqual(['credentials.json', 'servers.json', 'window-state.json'])
    expect(fs.existsSync(path.join(target, 'servers.json'))).toBe(true)
  })

  it('目标已有账号数据时绝不覆盖', () => {
    const legacy = path.join(root, 'legacy2')
    const target = path.join(root, 'target2')
    fs.mkdirSync(legacy, { recursive: true })
    fs.mkdirSync(target, { recursive: true })
    fs.writeFileSync(path.join(legacy, 'servers.json'), '{"servers":[{"id":"old"}]}', 'utf-8')
    fs.writeFileSync(path.join(target, 'servers.json'), '{"servers":[{"id":"new"}]}', 'utf-8')

    const r = migrateLegacyUserData(legacy, target)
    expect(r.skipped).toBe(true)
    expect(r.reason).toBe('target-not-empty')
    expect(fs.readFileSync(path.join(target, 'servers.json'), 'utf-8')).toContain('new')
  })

  it('旧目录不存在时跳过且不抛错', () => {
    const target = path.join(root, 'target3')
    fs.mkdirSync(target, { recursive: true })
    const r = migrateLegacyUserData(path.join(root, 'nope'), target)
    expect(r.skipped).toBe(true)
    expect(r.reason).toBe('legacy-missing')
  })
})

// PKG-2：回退/便携都要在 portable-mode.log 留可判断的痕迹
describe('probeWritableDir（PKG-2 失败原因）', () => {
  it('可写目录返回 ok=true 且不留探针', () => {
    const dir = path.join(root, 'ok-dir')
    const r = probeWritableDir(dir)
    expect(r.ok).toBe(true)
    expect(r.error).toBeUndefined()
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('路径被文件占用时 ok=false 且给出 errno 摘要', () => {
    const f = path.join(root, 'occupied')
    fs.writeFileSync(f, 'x', 'utf-8')
    const r = probeWritableDir(f)
    expect(r.ok).toBe(false)
    expect(r.error).toBeTruthy()
    // 期望形如 "ENOTDIR: ..." / "EEXIST: ..."，至少含大写 errno
    expect(r.error as string).toMatch(/^[A-Z]+: /)
  })
})

describe('portableModeLogLine（PKG-2 日志口径）', () => {
  it('便携模式写 mode=portable + 实际目录', () => {
    const line = portableModeLogLine('portable', {
      actualDir: 'C:/Green/data',
      time: new Date('2026-10-31T00:00:00.000Z'),
    })
    expect(line).toBe('[2026-10-31T00:00:00.000Z] mode=portable dir=C:/Green/data')
    expect(line).toContain('mode=portable')
  })

  it('回退模式写 mode=fallback + 候选 + 原因 + 实际目录', () => {
    const line = portableModeLogLine('fallback', {
      candidate: 'D:\\Apps\\Rice\\data',
      error: 'EPERM: operation not permitted, mkdir',
      actualDir: 'C:\\Users\\u\\AppData\\Roaming\\ridgericetalk-win',
      time: new Date('2026-10-31T00:00:00.000Z'),
    })
    expect(line).toContain('mode=fallback')
    expect(line).toContain('candidate=D:\\Apps\\Rice\\data')
    expect(line).toContain('error=EPERM: operation not permitted, mkdir')
    expect(line).toContain('actual=C:\\Users\\u\\AppData\\Roaming\\ridgericetalk-win')
  })

  it('错误原因缺省时写 unknown，便于 grep 兜底', () => {
    const line = portableModeLogLine('fallback', { candidate: 'X', actualDir: 'Y' })
    expect(line).toContain('error=unknown')
  })

  it('日志文件名常量固定为 portable-mode.log', () => {
    expect(PORTABLE_MODE_LOG_NAME).toBe('portable-mode.log')
  })
})

describe('resolveUserDataDir 回退原因（PKG-2 联动）', () => {
  it('不可写时带 probeError，供回退日志记录', () => {
    const blocker = path.join(root, 'blocked-pkg2')
    fs.writeFileSync(blocker, 'x', 'utf-8')
    const r = resolveUserDataDir({ portableExeDir: blocker })
    expect(r.reason).toBe('portable-unwritable')
    expect(r.probeError).toBeTruthy()
    expect(r.probeError as string).toMatch(/^[A-Z]+: /)
  })

  it('显式覆盖不可写时同样带 probeError', () => {
    const blocker = path.join(root, 'blocked-override-pkg2')
    fs.writeFileSync(blocker, 'x', 'utf-8')
    const r = resolveUserDataDir({ overrideDir: path.join(blocker, 'sub') })
    expect(r.reason).toBe('portable-unwritable')
    expect(r.probeError).toBeTruthy()
  })
})
