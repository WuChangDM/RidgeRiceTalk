// S-4 单机小游戏断线落盘 —— 离线成绩待提交队列用例。
//
// task-139（P1）：损坏数据不再清空——非法内容隔离到 PENDING_SCORES_CORRUPT_KEY；
// 上报失败累计 retryCount 并指数退避（1s/2s/4s/8s/16s，≤5 次），超限保留数据不再自动重试。
//
// 运行环境：Z: 映射盘 vitest 不可用（见 notificationPolicy.test.ts 头注），在本地副本用 node 跑 vitest。
// 硬验收以 `npx tsc --noEmit` 为准。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isBetterScore,
  upsertPendingEntry,
  loadPendingScores,
  savePendingScores,
  enqueuePendingScore,
  takePendingScores,
  removePendingScores,
  countPendingScores,
  flushPendingScores,
  PENDING_SCORES_STORAGE_KEY,
  PENDING_SCORES_CORRUPT_KEY,
  PENDING_SCORES_MAX_RETRIES,
  loadQuarantinedPendingScores,
  isInRetryBackoff,
  type PendingScoreEntry,
} from '../renderer/lib/pendingScoreQueue'

beforeEach(() => {
  localStorage.clear()
})

describe('isBetterScore', () => {
  it('desc：更大更优', () => {
    expect(isBetterScore(200, 100, 'desc')).toBe(true)
    expect(isBetterScore(100, 200, 'desc')).toBe(false)
    expect(isBetterScore(100, 100, 'desc')).toBe(false)
  })

  it('asc：更小更优（象棋用时）', () => {
    expect(isBetterScore(30, 60, 'asc')).toBe(true)
    expect(isBetterScore(60, 30, 'asc')).toBe(false)
    expect(isBetterScore(60, 60, 'asc')).toBe(false)
  })

  it('current 无值（<=0）时任意正值为优', () => {
    expect(isBetterScore(1, 0, 'desc')).toBe(true)
    expect(isBetterScore(1, -1, 'asc')).toBe(true)
  })

  it('candidate 非正值永远不优', () => {
    expect(isBetterScore(0, 100, 'desc')).toBe(false)
    expect(isBetterScore(-5, 0, 'desc')).toBe(false)
  })
})

describe('upsertPendingEntry（纯函数）', () => {
  const entry = (over: Partial<PendingScoreEntry>): PendingScoreEntry => ({
    id: 'u1:2048', userId: 'u1', gameType: '2048', score: 100, scoreOrder: 'desc', createdAt: 1000,
    ...over,
  })

  it('新键入队，不改入参数组', () => {
    const prev: PendingScoreEntry[] = []
    const next = upsertPendingEntry(prev, { userId: 'u1', gameType: '2048', score: 100, scoreOrder: 'desc', createdAt: 1000 })
    expect(prev).toHaveLength(0)
    expect(next).toHaveLength(1)
    expect(next[0].id).toBe('u1:2048')
  })

  it('同键 desc：更优成绩替换', () => {
    const next = upsertPendingEntry([entry({})], { userId: 'u1', gameType: '2048', score: 500, scoreOrder: 'desc', createdAt: 2000 })
    expect(next).toHaveLength(1)
    expect(next[0].score).toBe(500)
    expect(next[0].createdAt).toBe(2000)
  })

  it('同键 desc：更差成绩保留原条目', () => {
    const next = upsertPendingEntry([entry({})], { userId: 'u1', gameType: '2048', score: 50, scoreOrder: 'desc', createdAt: 2000 })
    expect(next).toHaveLength(1)
    expect(next[0].score).toBe(100)
  })

  it('同键 asc：更短用时替换', () => {
    const prev = [entry({ id: 'u1:chess-local', gameType: 'chess-local', score: 120, scoreOrder: 'asc' })]
    const next = upsertPendingEntry(prev, { userId: 'u1', gameType: 'chess-local', score: 45, scoreOrder: 'asc' })
    expect(next).toHaveLength(1)
    expect(next[0].score).toBe(45)
  })

  it('同键 asc：更长用时不替换', () => {
    const prev = [entry({ id: 'u1:chess-local', gameType: 'chess-local', score: 120, scoreOrder: 'asc' })]
    const next = upsertPendingEntry(prev, { userId: 'u1', gameType: 'chess-local', score: 300, scoreOrder: 'asc' })
    expect(next[0].score).toBe(120)
  })

  it('score<=0 的成绩被忽略', () => {
    const next = upsertPendingEntry([], { userId: 'u1', gameType: '2048', score: 0, scoreOrder: 'desc' })
    expect(next).toHaveLength(0)
  })

  it('超过上限时按 createdAt 淘汰最旧条目', () => {
    let entries: PendingScoreEntry[] = []
    for (let i = 1; i <= 5; i++) {
      entries = upsertPendingEntry(
        entries,
        { userId: `u${i}`, gameType: '2048', score: i, scoreOrder: 'desc', createdAt: i * 100 },
        3,
      )
    }
    expect(entries.map((e) => e.userId).sort()).toEqual(['u3', 'u4', 'u5'])
  })
})

describe('localStorage 落盘薄层', () => {
  it('enqueue → load 往返', () => {
    enqueuePendingScore({ userId: 'u1', gameType: '2048', score: 1024, scoreOrder: 'desc' })
    expect(countPendingScores()).toBe(1)
    expect(loadPendingScores()[0]).toMatchObject({ userId: 'u1', gameType: '2048', score: 1024, scoreOrder: 'desc' })
  })

  it('enqueue 同键去重择优', () => {
    enqueuePendingScore({ userId: 'u1', gameType: '2048', score: 100, scoreOrder: 'desc' })
    enqueuePendingScore({ userId: 'u1', gameType: '2048', score: 900, scoreOrder: 'desc' })
    expect(countPendingScores()).toBe(1)
    expect(loadPendingScores()[0].score).toBe(900)
  })

  it('缺 userId/gameType 的入队被拒绝', () => {
    enqueuePendingScore({ userId: '', gameType: '2048', score: 10, scoreOrder: 'desc' })
    expect(countPendingScores()).toBe(0)
  })

  it('损坏的存储内容按空队列处理并清除', () => {
    localStorage.setItem(PENDING_SCORES_STORAGE_KEY, '{not json')
    expect(loadPendingScores()).toEqual([])
    expect(localStorage.getItem(PENDING_SCORES_STORAGE_KEY)).toBeNull()
  })

  it('字段缺失/非法的条目被过滤', () => {
    localStorage.setItem(PENDING_SCORES_STORAGE_KEY, JSON.stringify([
      { id: 'a:b', userId: 'a', gameType: 'b', score: 1, scoreOrder: 'desc' },
      { id: 'c:d', userId: 'c', gameType: 'd', score: 'x', scoreOrder: 'desc' },
      { id: 'e:f', userId: 'e', gameType: 'f', score: 3, scoreOrder: 'weird' },
    ]))
    expect(loadPendingScores()).toHaveLength(1)
    expect(loadPendingScores()[0].userId).toBe('a')
  })

  it('takePendingScores 按 createdAt 升序取批且不移除', () => {
    savePendingScores([
      { id: 'u1:g1', userId: 'u1', gameType: 'g1', score: 1, scoreOrder: 'desc', createdAt: 300 },
      { id: 'u1:g2', userId: 'u1', gameType: 'g2', score: 2, scoreOrder: 'desc', createdAt: 100 },
      { id: 'u1:g3', userId: 'u1', gameType: 'g3', score: 3, scoreOrder: 'desc', createdAt: 200 },
    ])
    const batch = takePendingScores(2)
    expect(batch.map((e) => e.gameType)).toEqual(['g2', 'g3'])
    expect(countPendingScores()).toBe(3)
    batch[0].score = 999
    expect(loadPendingScores().find((e) => e.gameType === 'g2')?.score).toBe(2)
  })

  it('takePendingScores limit<=0 返回空', () => {
    enqueuePendingScore({ userId: 'u1', gameType: '2048', score: 1, scoreOrder: 'desc' })
    expect(takePendingScores(0)).toEqual([])
  })

  it('removePendingScores 只清除指定条目', () => {
    savePendingScores([
      { id: 'u1:a', userId: 'u1', gameType: 'a', score: 1, scoreOrder: 'desc', createdAt: 1 },
      { id: 'u1:b', userId: 'u1', gameType: 'b', score: 2, scoreOrder: 'desc', createdAt: 2 },
    ])
    removePendingScores(['u1:a'])
    expect(loadPendingScores().map((e) => e.id)).toEqual(['u1:b'])
  })
})

describe('flushPendingScores', () => {
  const mk = (over: Partial<PendingScoreEntry>): PendingScoreEntry => ({
    id: 'u1:2048', userId: 'u1', gameType: '2048', score: 100, scoreOrder: 'desc', createdAt: 1,
    ...over,
  })

  it('逐条提交成功即清除，返回 synced', async () => {
    savePendingScores([
      mk({ id: 'u1:2048', gameType: '2048', score: 100, createdAt: 1 }),
      mk({ id: 'u1:tictactoe-local', gameType: 'tictactoe-local', score: 3, createdAt: 2 }),
    ])
    const submit = vi.fn().mockResolvedValue({})
    const res = await flushPendingScores({ currentUserId: 'u1', submit })
    expect(res).toMatchObject({ synced: 2, remaining: 0 })
    expect(submit).toHaveBeenCalledTimes(2)
    expect(submit.mock.calls.map((c) => (c[0] as PendingScoreEntry).gameType))
      .toEqual(['2048', 'tictactoe-local'])
    expect(countPendingScores()).toBe(0)
  })

  it('提交失败 fail-fast：失败条目与后续条目保留', async () => {
    savePendingScores([
      mk({ id: 'u1:2048', gameType: '2048', score: 100, createdAt: 1 }),
      mk({ id: 'u1:tictactoe-local', gameType: 'tictactoe-local', score: 3, createdAt: 2 }),
    ])
    const submit = vi.fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValue({})
    const res = await flushPendingScores({ currentUserId: 'u1', submit })
    expect(res.synced).toBe(0)
    expect(submit).toHaveBeenCalledTimes(1)
    expect(countPendingScores()).toBe(2)
  })

  it('中途失败：已成功的清除，剩余保留', async () => {
    savePendingScores([
      mk({ id: 'u1:2048', gameType: '2048', score: 100, createdAt: 1 }),
      mk({ id: 'u1:tictactoe-local', gameType: 'tictactoe-local', score: 3, createdAt: 2 }),
    ])
    const submit = vi.fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('network down'))
    const res = await flushPendingScores({ currentUserId: 'u1', submit })
    expect(res).toMatchObject({ synced: 1, remaining: 1 })
    expect(loadPendingScores()[0].gameType).toBe('tictactoe-local')
  })

  it('只补报当前用户条目，他人条目保留', async () => {
    savePendingScores([
      mk({ id: 'u1:2048', userId: 'u1', createdAt: 1 }),
      mk({ id: 'u2:2048', userId: 'u2', score: 7, createdAt: 2 }),
    ])
    const submit = vi.fn().mockResolvedValue({})
    const res = await flushPendingScores({ currentUserId: 'u1', submit })
    expect(res).toMatchObject({ synced: 1, remaining: 1 })
    expect(submit).toHaveBeenCalledTimes(1)
    expect(loadPendingScores()[0].userId).toBe('u2')
  })

  it('未登录（无 userId）不提交', async () => {
    savePendingScores([mk({})])
    const submit = vi.fn().mockResolvedValue({})
    const res = await flushPendingScores({ currentUserId: null, submit })
    expect(res).toMatchObject({ synced: 0, remaining: 1 })
    expect(submit).not.toHaveBeenCalled()
  })

  it('batchSize 限制单轮补报量', async () => {
    savePendingScores([
      mk({ id: 'u1:a', gameType: 'a', createdAt: 1 }),
      mk({ id: 'u1:b', gameType: 'b', createdAt: 2 }),
      mk({ id: 'u1:c', gameType: 'c', createdAt: 3 }),
    ])
    const submit = vi.fn().mockResolvedValue({})
    const res = await flushPendingScores({ currentUserId: 'u1', submit, batchSize: 2 })
    expect(submit).toHaveBeenCalledTimes(2)
    expect(res).toMatchObject({ synced: 2, remaining: 1 })
  })
})


describe('task-139 损坏数据隔离与重试上限', () => {
  const mk = (over: Partial<PendingScoreEntry> = {}): PendingScoreEntry => ({
    id: 'u1:2048', userId: 'u1', gameType: '2048', score: 100, scoreOrder: 'desc', createdAt: 1, ...over,
  })

  it('单条损坏 → 其余条目保留可上报、损坏条隔离、不整体清空', async () => {
    localStorage.setItem(PENDING_SCORES_STORAGE_KEY, JSON.stringify([mk(), { id: 'bad' }]))
    const valid = loadPendingScores()
    expect(valid).toHaveLength(1)
    expect(loadQuarantinedPendingScores().length).toBe(1)
    const submit = vi.fn().mockResolvedValue({})
    const res = await flushPendingScores({ currentUserId: 'u1', submit })
    expect(res.synced).toBe(1)
    expect(countPendingScores()).toBe(0)
  })

  it('JSON 根不是数组 → 原始串隔离进 quarantine，不静默丢弃', () => {
    localStorage.setItem(PENDING_SCORES_STORAGE_KEY, JSON.stringify({ foo: 'bar' }))
    expect(loadPendingScores()).toEqual([])
    const q = loadQuarantinedPendingScores()
    expect(q.length).toBe(1)
    expect(JSON.stringify(q[0])).toContain('root-not-array')
  })

  it('上报 500 连续失败 → 条目保留、retryCount 递增、退避窗口内不再发请求', async () => {
    savePendingScores([mk()])
    const submit = vi.fn().mockRejectedValue(new Error('HTTP 500'))
    const r1 = await flushPendingScores({ currentUserId: 'u1', submit })
    expect(r1.synced).toBe(0)
    expect(r1.remaining).toBe(1)
    const e1 = loadPendingScores()[0]
    expect(e1.retryCount).toBe(1)
    expect(isInRetryBackoff(e1)).toBe(true)
    const r2 = await flushPendingScores({ currentUserId: 'u1', submit })
    expect(submit).toHaveBeenCalledTimes(1)
    expect(r2.skipped).toBe(1)
    expect(countPendingScores()).toBe(1)
  })

  it('达到重试上限 → 不再自动上报但数据仍保留', async () => {
    savePendingScores([mk({ retryCount: PENDING_SCORES_MAX_RETRIES, lastAttemptAt: 0 })])
    const submit = vi.fn().mockResolvedValue({})
    const r = await flushPendingScores({ currentUserId: 'u1', submit })
    expect(submit).not.toHaveBeenCalled()
    expect(r.exhausted).toBe(1)
    expect(countPendingScores()).toBe(1)
  })
})
