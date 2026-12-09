import { describe, it, expect } from 'vitest'

/**
 * NJ-34：虚拟网连接验证状态机（超时回滚 + 真实失败原因）纯函数直测。
 *
 * runJoinVerify 的时钟/睡眠/存活检测/RPC 查询/日志读取全部可注入，
 * 用假时钟（sleep 即瞬时推进虚拟时间）确定性回放，不碰真实进程与真实 UAC：
 *   - 超时回滚：UAC 未决（launch 永不落定）/ 进程活着但未入网 → 60s 到期回滚
 *   - 失败原因透传：UAC 拒绝（pid=0）/ 进程秒退 → 携带日志尾部真实原因
 *   - 窗口内成功：RPC 报出虚拟 IP 即照常成功（不等待满窗）
 */

import {
  runJoinVerify,
  extractJoinFailureReason,
  JOIN_VERIFY_TIMEOUT_MS,
  JOIN_VERIFY_POLL_MS,
  type JoinVerifyDeps,
  type JoinLaunchResult,
} from '../main/easytier-join-verify'

/** 假时钟：now() 返回虚拟时间，sleep(ms) 瞬时推进（无真实定时器） */
function makeClock() {
  let t = 0
  return {
    now: () => t,
    sleep: async (ms: number) => { t += ms },
    elapsed: () => t,
  }
}

function makeDeps(overrides: Partial<JoinVerifyDeps> = {}) {
  const clock = makeClock()
  const deps: JoinVerifyDeps = {
    now: clock.now,
    sleep: clock.sleep,
    isAlive: async () => true,
    queryVirtualIp: async () => null,
    readLogTail: () => '',
    ...overrides,
  }
  return { deps, clock }
}

describe('常量基线（回归保护）', () => {
  it('超时窗口 60s、轮询间隔 3s：无人值守回滚窗口不得回退', () => {
    expect(JOIN_VERIFY_TIMEOUT_MS).toBe(60_000)
    expect(JOIN_VERIFY_POLL_MS).toBe(3_000)
  })
})

describe('extractJoinFailureReason（日志尾部提炼）', () => {
  it('优先取含 error|tun|adapter|fail 的行', () => {
    const tail = [
      '[INFO] config loaded',
      '[ERROR] tun device create failed',
      '[INFO] exiting',
      '[WARN] retry ignored',
      '[error] adapter init: wintun missing',
    ].join('\n')
    const r = extractJoinFailureReason(tail)
    expect(r).toContain('tun device create failed')
    expect(r).toContain('adapter init: wintun missing')
    expect(r).not.toContain('config loaded')
  })

  it('无命中行时退回末 2 行', () => {
    expect(extractJoinFailureReason(['line-a', 'line-b', 'line-c'].join('\n'))).toBe('line-b；line-c')
  })

  it('空日志返回空串', () => {
    expect(extractJoinFailureReason('')).toBe('')
  })
})

describe('runJoinVerify · 超时回滚', () => {
  it('UAC 未决（launch 永不落定）→ 窗口 60s 到期回滚，原因含超时与 UAC 指引', async () => {
    const { deps, clock } = makeDeps()
    const outcome = await runJoinVerify(
      // 模拟 PowerShell 阻塞等待 UAC：promise 永不落定
      () => new Promise<JoinLaunchResult>(() => {}),
      deps
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.phase).toBe('launch-timeout')
      expect(outcome.reason).toContain('连接超时')
      expect(outcome.reason).toContain('60')
      expect(outcome.reason).toContain('UAC')
    }
    // 回滚恰好在 deadline 发生：不提前放弃、也不超窗
    expect(clock.elapsed()).toBe(60_000)
  })

  it('自定义窗口参数生效（可测试性护栏）', async () => {
    const { deps, clock } = makeDeps()
    const outcome = await runJoinVerify(
      () => new Promise<JoinLaunchResult>(() => {}),
      deps,
      1_000,
      250
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.phase).toBe('launch-timeout')
    expect(clock.elapsed()).toBe(1_000)
  })

  it('进程活着但 RPC 始终无虚拟 IP → verify-timeout 回滚，原因含「未完成入网」与日志线索', async () => {
    const { deps, clock } = makeDeps({
      isAlive: async () => true,
      queryVirtualIp: async () => null,
      readLogTail: () => '[WARN] peer connect timeout',
    })
    const outcome = await runJoinVerify(async () => ({ pid: 77 }), deps)
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.phase).toBe('verify-timeout')
      expect(outcome.pid).toBe(77)
      expect(outcome.reason).toContain('连接超时')
      expect(outcome.reason).toContain('未完成入网')
      expect(outcome.reason).toContain('peer connect timeout')
    }
    expect(clock.elapsed()).toBe(60_000)
  })

  it('超时且无日志 → verify-timeout 原因给出连通性指引', async () => {
    const { deps } = makeDeps()
    const outcome = await runJoinVerify(async () => ({ pid: 1 }), deps)
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.phase).toBe('verify-timeout')
      expect(outcome.reason).toContain('请检查服务器地址与网络连通性')
    }
  })
})

describe('runJoinVerify · 失败原因透传', () => {
  it('UAC 被拒绝（pid=0）→ launch-failed，透传 PowerShell 错误', async () => {
    const outcome = await runJoinVerify(
      async () => ({ pid: 0, error: 'PowerShell 退出码 1，stderr: 操作已被用户取消' }),
      makeDeps().deps
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.phase).toBe('launch-failed')
      expect(outcome.reason).toContain('PowerShell 退出码 1')
      expect(outcome.reason).toContain('操作已被用户取消')
    }
  })

  it('pid=0 且无 error → 默认 UAC 提权失败文案', async () => {
    const outcome = await runJoinVerify(async () => ({ pid: 0 }), makeDeps().deps)
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.phase).toBe('launch-failed')
      expect(outcome.reason).toContain('UAC 提权失败')
    }
  })

  it('launch reject → 归一为 launch-failed 并透传错误消息', async () => {
    const outcome = await runJoinVerify(
      () => Promise.reject(new Error('spawn ENOENT')),
      makeDeps().deps
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.phase).toBe('launch-failed')
      expect(outcome.reason).toBe('spawn ENOENT')
    }
  })

  it('进程秒退 → process-exited，原因含日志真实错误行与 pid', async () => {
    const outcome = await runJoinVerify(
      async () => ({ pid: 123 }),
      makeDeps({
        isAlive: async () => false,
        readLogTail: () => '[INFO] starting\n[ERROR] tun: Failed to create adapter\n[INFO] exit',
      }).deps
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.phase).toBe('process-exited')
      expect(outcome.pid).toBe(123)
      expect(outcome.reason).toContain('EasyTier 启动失败')
      expect(outcome.reason).toContain('Failed to create adapter')
    }
  })

  it('进程秒退且无日志 → 原因为「无输出日志」', async () => {
    const outcome = await runJoinVerify(
      async () => ({ pid: 9 }),
      makeDeps({ isAlive: async () => false }).deps
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.phase).toBe('process-exited')
      expect(outcome.reason).toContain('无输出日志')
    }
  })
})

describe('runJoinVerify · 窗口内成功与轮询韧性', () => {
  it('RPC 第 3 次轮询报出虚拟 IP → 立即成功，不等满窗', async () => {
    let calls = 0
    const { deps, clock } = makeDeps({
      queryVirtualIp: async () => {
        calls++
        return calls >= 3 ? '10.126.126.2' : null
      },
    })
    const outcome = await runJoinVerify(async () => ({ pid: 5 }), deps)
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.pid).toBe(5)
      expect(outcome.virtualIp).toBe('10.126.126.2')
    }
    expect(calls).toBe(3)
    expect(clock.elapsed()).toBeLessThan(60_000)
  })

  it('RPC 抛错不误判失败，继续轮询直至恢复', async () => {
    let calls = 0
    const outcome = await runJoinVerify(
      async () => ({ pid: 6 }),
      makeDeps({
        queryVirtualIp: async () => {
          calls++
          if (calls <= 2) throw new Error('ECONNREFUSED')
          return '10.126.126.9'
        },
      }).deps
    )
    expect(outcome.ok).toBe(true)
    if (outcome.ok) expect(outcome.virtualIp).toBe('10.126.126.9')
    expect(calls).toBe(3)
  })

  it('launch 在窗口中途落定（UAC 30s 后才确认）→ 正常进入验证阶段', async () => {
    const { deps, clock } = makeDeps()
    const outcome = await runJoinVerify(
      async () => {
        await deps.sleep(30_000)
        return { pid: 88 }
      },
      deps
    )
    // 阶段 2 只剩 30s 预算，无人为成功信号 → verify-timeout（而非 launch-timeout）
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.phase).toBe('verify-timeout')
      expect(outcome.pid).toBe(88)
    }
    expect(clock.elapsed()).toBe(60_000)
  })
})
