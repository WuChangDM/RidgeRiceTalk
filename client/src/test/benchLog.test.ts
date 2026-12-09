import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BENCH_LOG_ENV, appendBenchLogLine, resolveBenchLogPath } from '../main/benchLog'

/**
 * task-151 单测：主进程基准日志默认不落盘。
 * 原实现把路径硬编码到 `F:\RICETALK\开发\share-bench.log`，打包版每次启动都会尝试写盘；
 * 现在必须「未设 RRT_DEV_BENCH_LOG → 完全 no-op；设了 → 只写该路径」。
 */
describe('主进程基准日志去硬编码（task-151）', () => {
  it('未设置 / 空白环境变量时解析为 null（不落盘）', () => {
    expect(resolveBenchLogPath({} as NodeJS.ProcessEnv)).toBeNull()
    expect(resolveBenchLogPath({ [BENCH_LOG_ENV]: '' } as unknown as NodeJS.ProcessEnv)).toBeNull()
    expect(resolveBenchLogPath({ [BENCH_LOG_ENV]: '   ' } as unknown as NodeJS.ProcessEnv)).toBeNull()
    expect(resolveBenchLogPath({ [BENCH_LOG_ENV]: 123 } as unknown as NodeJS.ProcessEnv)).toBeNull()
  })

  it('路径完全由环境变量决定（去首尾空白，不拼接默认目录）', () => {
    expect(resolveBenchLogPath({ [BENCH_LOG_ENV]: ' D:/tmp/bench.log ' } as unknown as NodeJS.ProcessEnv))
      .toBe('D:/tmp/bench.log')
  })

  it('file 为 null 时主动跳过，且不创建任何文件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rrt-bench-'))
    try {
      const res = appendBenchLogLine(null, 'should be ignored')
      expect(res).toMatchObject({ ok: false, skipped: true, file: null })
      expect(res.error).toBeUndefined()
      expect(fs.readdirSync(dir)).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('配置路径时按 ISO 时间戳追加，并自动创建目录', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rrt-bench-'))
    try {
      const target = path.join(dir, 'nested', 'bench.log')
      const res = appendBenchLogLine(target, 'hello', new Date('2026-11-01T06:00:00.000Z'))
      expect(res).toMatchObject({ ok: true, file: target })
      expect(fs.readFileSync(target, 'utf-8')).toContain('[2026-11-01T06:00:00.000Z] hello')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('写失败返回 error 而不抛异常（调试日志不影响功能）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rrt-bench-'))
    try {
      const blocker = path.join(dir, 'blocker')
      fs.writeFileSync(blocker, 'x')
      const res = appendBenchLogLine(path.join(blocker, 'bench.log'), 'boom')
      expect(res.ok).toBe(false)
      expect(typeof res.error).toBe('string')
      expect(res.error && res.error.length > 0).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
