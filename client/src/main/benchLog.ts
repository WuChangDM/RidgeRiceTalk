import fs from 'node:fs'
import path from 'node:path'

/**
 * task-151：主进程开发期基准日志（原先硬编码 `F:\RICETALK\开发\share-bench.log`）。
 *
 * 背景：屏幕共享基准/原生链路排查日志被写死到开发机绝对路径，打包版每次启动都会尝试写盘
 * （路径不存在时静默失败，但属于硬编码调试残留，且把所有调试信息泄漏到固定位置）。
 *
 * 规则：
 * 1. **默认不写盘**：未设置环境变量时完全 no-op（仅保留 stdout 打印给开发者）。
 * 2. 仅当 `RRT_DEV_BENCH_LOG` 存在且非空时写入，**路径完全由该变量决定**（不再拼接任何默认目录）。
 * 3. 写失败不抛异常（调试日志不能影响功能），返回 { ok:false, error } 供调用方记录。
 */

export const BENCH_LOG_ENV = 'RRT_DEV_BENCH_LOG'

/** 解析基准日志目标路径：未设置/空白 → null（即「不落盘」）。纯函数，便于单测。 */
export function resolveBenchLogPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env?.[BENCH_LOG_ENV]
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

export interface BenchLogResult {
  ok: boolean
  /** 实际目标文件（未配置时为 null）。 */
  file: string | null
  /** 未配置路径 → 主动跳过（不是错误）。 */
  skipped?: boolean
  error?: string
}

/**
 * 追加一行基准日志。`file` 为 null 时直接跳过，不创建任何文件/目录。
 */
export function appendBenchLogLine(
  file: string | null,
  line: string,
  now: Date = new Date(),
): BenchLogResult {
  if (!file) return { ok: false, file: null, skipped: true }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `[${now.toISOString()}] ${line}\n`, 'utf-8')
    return { ok: true, file }
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    return {
      ok: false,
      file,
      error: err?.message ? `${err.code || 'ERROR'}: ${err.message}` : String(e),
    }
  }
}
