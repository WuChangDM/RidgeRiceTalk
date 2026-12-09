/**
 * EasyTier 连接验证状态机（NJ-34：超时回滚 + 真实失败原因）
 *
 * 纯函数模块——不 import 任何 Node/Electron 专属 API，可被 vitest 直接加载
 * （避免把 easytier.ts 的 process.resourcesPath 等 Electron 专属全局拉进
 * 渲染层 tsconfig 程序）。集成侧见 easytier.ts joinNetwork。
 *
 * 背景（2026-10-05 drill 实证）：无人值守场景 UAC 确认框未确认时，
 * runElevatedAsync 的 PowerShell 长期阻塞不落定 → joinNetwork 永不 resolve →
 * 渲染层永久停留「连接中…」。本状态机把「提权启动 + 入网验证」整体关进
 * 一个超时窗口：窗口内达成「进程存活且 RPC 报告虚拟 IP 已分配」才判成功；
 * 否则携带日志尾部真实原因回滚失败。
 */

/** 连接验证超时窗口（ms）：覆盖 UAC 等待 + 进程拉起 + 入网验证全程 */
export const JOIN_VERIFY_TIMEOUT_MS = 60_000
/** 验证轮询间隔（ms） */
export const JOIN_VERIFY_POLL_MS = 3_000

/** 提权启动结果（runElevatedAsync 的返回形态，抽出便于测试） */
export interface JoinLaunchResult {
  pid: number
  error?: string
}

/** runJoinVerify 的可注入依赖（真实实现见 easytier.ts joinNetwork，测试用假时钟回放） */
export interface JoinVerifyDeps {
  /** 当前时间（ms），用于 deadline 计算 */
  now(): number
  /** 睡眠指定 ms（注入后测试可瞬时推进虚拟时钟） */
  sleep(ms: number): Promise<void>
  /** 进程存活检测 */
  isAlive(pid: number): Promise<boolean>
  /** RPC 查询本机虚拟 IP；未就绪 / 未分配 / 出错返回 null/undefined（继续轮询） */
  queryVirtualIp(): Promise<string | null | undefined>
  /** 读取 easytier 文件日志尾部（失败时提炼真实原因） */
  readLogTail(): string
}

export type JoinVerifyOutcome =
  | { ok: true; pid: number; virtualIp?: string }
  | {
      ok: false
      /** launch-timeout=UAC 未决超时；launch-failed=提权失败；process-exited=进程秒退；verify-timeout=存活但未入网超时 */
      phase: 'launch-timeout' | 'launch-failed' | 'process-exited' | 'verify-timeout'
      pid?: number
      /** 面向用户的真实失败原因（含可行动指引） */
      reason: string
    }

/**
 * 从 easytier 日志尾部提炼失败原因（镜像原 joinNetwork 的启发式：
 * 优先取含 error|tun|adapter|fail 的行（末 3 行），否则退回末 2 行）。
 */
export function extractJoinFailureReason(logTail: string): string {
  if (!logTail) return ''
  const lines = logTail.split('\n').filter(l => l.trim())
  if (lines.length === 0) return ''
  const hits = lines.filter(l => /error|tun|adapter|fail/i.test(l)).slice(-3).join('；')
  return hits || lines.slice(-2).join('；')
}

/**
 * 连接验证状态机（纯函数，可注入时钟/回调直测）。
 *
 * 阶段 1：等待提权启动结果。UAC 未确认时 launch 的 promise 长期不落定，
 *         用与阶段 2 共享的 deadline 兜底——窗口到期仍无结果即回滚
 *        （launch-timeout），不再永久挂起。
 * 阶段 2：窗口内轮询「进程存活 且 RPC 报告虚拟 IP 已分配」；任一时刻达成
 *         即成功返回；进程消失（process-exited）或窗口到期（verify-timeout）
 *         均携带日志尾部真实原因返回失败。
 */
export async function runJoinVerify(
  launch: () => Promise<JoinLaunchResult>,
  deps: JoinVerifyDeps,
  timeoutMs: number = JOIN_VERIFY_TIMEOUT_MS,
  pollMs: number = JOIN_VERIFY_POLL_MS
): Promise<JoinVerifyOutcome> {
  const deadline = deps.now() + timeoutMs
  const seconds = Math.round(timeoutMs / 1000)

  // 阶段 1：提权启动（reject 包装成 pid=0，与 runElevatedAsync 的 resolve 形态归一）
  const launchPromise = launch().catch((err: any): JoinLaunchResult => ({
    pid: 0,
    error: err?.message || String(err),
  }))
  let launchResult: JoinLaunchResult | null = null
  while (deps.now() < deadline && !launchResult) {
    const remaining = Math.max(0, deadline - deps.now())
    const raced = await Promise.race([
      launchPromise.then((v): [true, JoinLaunchResult] => [true, v]),
      deps.sleep(Math.min(pollMs, remaining)).then((): [false, null] => [false, null]),
    ])
    if (raced[0]) launchResult = raced[1]
  }

  if (!launchResult) {
    return {
      ok: false,
      phase: 'launch-timeout',
      reason: `连接超时（${seconds} 秒）：UAC 授权确认框可能未被确认，请重试并在 Windows 弹出的确认框中选择"是"`,
    }
  }
  if (launchResult.pid <= 0) {
    return {
      ok: false,
      phase: 'launch-failed',
      reason: launchResult.error || 'UAC 提权失败（用户可能拒绝了管理员权限）',
    }
  }

  // 阶段 2：验证窗口内轮询「进程存活 且 已分配虚拟 IP」
  const pid = launchResult.pid
  while (deps.now() < deadline) {
    if (!(await deps.isAlive(pid))) {
      const reason = extractJoinFailureReason(deps.readLogTail()) || '无输出日志'
      return { ok: false, phase: 'process-exited', pid, reason: `EasyTier 启动失败：${reason}` }
    }
    let virtualIp: string | null | undefined = null
    try {
      virtualIp = await deps.queryVirtualIp()
    } catch {
      virtualIp = null
    }
    if (virtualIp) {
      return { ok: true, pid, virtualIp }
    }
    const remaining = deadline - deps.now()
    if (remaining > 0) await deps.sleep(Math.min(pollMs, remaining))
  }

  const logReason = extractJoinFailureReason(deps.readLogTail())
  const hint = logReason ? `日志线索：${logReason}` : '请检查服务器地址与网络连通性'
  return {
    ok: false,
    phase: 'verify-timeout',
    pid,
    reason: `连接超时（${seconds} 秒）：进程已启动但未完成入网。${hint}`,
  }
}
