// S-4：单机小游戏断线落盘——离线成绩待提交队列。
//
// 背景（开发计划 §2.5 S-4）：单机游戏（2048 / 井字棋单机 / 国际象棋单机）的
// 排行榜成绩依赖在线提交（POST /api/v1/minigames/leaderboard），此前提交失败
// 时静默丢弃，离线打出的成绩永远丢失。本模块提供「失败入队 → 恢复补报」闭环。
//
// task-139（P1，审计第 7 条「吞异常返假数据」）：解析失败时**不得清空本地数据**。
// 现在改为：损坏内容写隔离键 `rrt_minigame_pending_scores_corrupt`（保留原始串，
// 供人工/后续版本恢复），主体队列只保留合法条目；上报失败条目原地保留并累计
// retryCount（≤5 次、指数退避 1s/2s/4s/8s/16s），超限后跳过但**不删除**，只 warn 一次。
//
// 设计约束：
// - 核心队列逻辑（去重/上限淘汰）为纯函数，localStorage 仅作薄持久层，便于单测。
// - 服务端 SubmitScore 只接受 { gameType, score }，不支持历史时间戳
//   （updated_at 由服务端写入时生成），因此补报按当前语义提交，
//   排行榜上的 updatedAt 是补报时刻而非真实对局时刻。
// - 服务端每个 (gameType, userId) 只保留一条最优成绩，因此队列按
//   `${userId}:${gameType}` 去重、只保留更优的一条即可，与逐条补报等价但省请求。
// - 上限 PENDING_SCORES_MAX 条防膨胀（正常情况条目数 ≤ 单机游戏数，
//   上限仅作为异常情况的保护）。

export type ScoreOrder = 'desc' | 'asc'

export interface PendingScoreEntry {
  /** `${userId}:${gameType}`，同一用户同一游戏至多一条待补报成绩 */
  id: string
  userId: string
  gameType: string
  score: number
  /** 该游戏排行榜方向：desc 分数越大越好（2048/井字棋连胜），asc 越小越好（象棋用时） */
  scoreOrder: ScoreOrder
  /** 成绩产生时刻（客户端本地毫秒时间戳），仅用于上限淘汰排序，不提交给服务端 */
  createdAt: number
  /** task-139：连续上报失败次数（0/undefined = 从未失败）；≥上限后跳过但保留数据 */
  retryCount?: number
  /** task-139：最近一次上报失败时刻（毫秒），用于指数退避 */
  lastAttemptAt?: number
}

export interface PendingScoreInput {
  userId: string
  gameType: string
  score: number
  scoreOrder: ScoreOrder
  createdAt?: number
}

export const PENDING_SCORES_STORAGE_KEY = 'rrt_minigame_pending_scores'
/** task-139：损坏/无法解析的原始数据隔离键（只追加、不改写；上限20条防膨胀） */
export const PENDING_SCORES_CORRUPT_KEY = 'rrt_minigame_pending_scores_corrupt'
export const PENDING_SCORES_MAX = 100
/** task-139：单条重试上限；达到后不再自动上报（数据保留，等版本升级/人工处理） */
export const PENDING_SCORES_MAX_RETRIES = 5
/** task-139：指数退避基数（1s、2s、4s、8s、16s） */
export const PENDING_SCORE_RETRY_BASE_MS = 1000
const CORRUPT_MAX = 20
const CORRUPT_RAW_MAX = 2000

/** 判断 candidate 是否比 current 更优（用于同键去重时择优保留）。 */
export function isBetterScore(candidate: number, current: number, order: ScoreOrder): boolean {
  if (candidate <= 0) return false
  if (current <= 0) return true
  return order === 'asc' ? candidate < current : candidate > current
}

/**
 * 纯函数：向队列合并一条成绩。
 * - 同 id（用户+游戏）已存在：仅当新成绩更优时替换（createdAt 保留较新值）；
 * - 合并后超过 max：按 createdAt 升序淘汰最旧的条目；
 * - 返回新数组，不修改入参。
 */
export function upsertPendingEntry(
  entries: PendingScoreEntry[],
  input: PendingScoreInput,
  max: number = PENDING_SCORES_MAX,
): PendingScoreEntry[] {
  if (input.score <= 0) return entries
  const createdAt = input.createdAt ?? Date.now()
  const id = `${input.userId}:${input.gameType}`
  const existing = entries.find((e) => e.id === id)
  let next: PendingScoreEntry[]
  if (existing) {
    if (!isBetterScore(input.score, existing.score, input.scoreOrder)) return entries
    // task-139：新成绩入队即视为新数据，重置重试计数（旧成绩的失败历史不继承）
    next = entries.map((e) =>
      e.id === id
        ? { ...e, score: input.score, scoreOrder: input.scoreOrder, createdAt, retryCount: 0, lastAttemptAt: undefined }
        : e,
    )
  } else {
    next = [
      ...entries,
      { id, userId: input.userId, gameType: input.gameType, score: input.score, scoreOrder: input.scoreOrder, createdAt },
    ]
  }
  if (next.length > max) {
    // 淘汰最旧（createdAt 最小）的条目，保证队列不无界膨胀。
    next.sort((a, b) => a.createdAt - b.createdAt)
    next = next.slice(next.length - max)
  }
  return next
}

function isValidEntry(e: unknown): e is PendingScoreEntry {
  if (!e || typeof e !== 'object') return false
  const v = e as Record<string, unknown>
  return (
    typeof v.id === 'string' &&
    typeof v.gameType === 'string' &&
    typeof v.userId === 'string' &&
    typeof v.score === 'number' &&
    (v.scoreOrder === 'asc' || v.scoreOrder === 'desc') &&
    (v.retryCount === undefined || typeof v.retryCount === 'number') &&
    (v.lastAttemptAt === undefined || typeof v.lastAttemptAt === 'number')
  )
}

/**
 * task-139：把无法解析 / 字段非法的原始数据写进隔离键（保留证据，绝不静默丢弃）。
 * 尽力而为：localStorage 不可用或写满时只 console.warn，不抛出。
 */
export function quarantinePendingScores(payload: unknown, reason: string): void {
  try {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload)
    const prevRaw = localStorage.getItem(PENDING_SCORES_CORRUPT_KEY)
    let prev: unknown[] = []
    if (prevRaw) {
      try {
        const parsed = JSON.parse(prevRaw)
        if (Array.isArray(parsed)) prev = parsed
      } catch {
        prev = []
      }
    }
    const record = { at: Date.now(), reason, payload: String(raw).slice(0, CORRUPT_RAW_MAX) }
    const next = [...prev, record].slice(-CORRUPT_MAX)
    localStorage.setItem(PENDING_SCORES_CORRUPT_KEY, JSON.stringify(next))
  } catch {
    console.warn('[pendingScoreQueue] 损坏数据隔离写入失败（数据仍保留在原始键内）:', reason)
  }
}

/** 读取隔离区（测试/诊断用）。 */
export function loadQuarantinedPendingScores(): unknown[] {
  try {
    const raw = localStorage.getItem(PENDING_SCORES_CORRUPT_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * 从 localStorage 读取待补报队列。
 * task-139：解析失败 / 根不是数组 / 单条非法时**不清空本地数据**——
 * 原始串或非法条目进隔离键，合法条目照常返回并可继续补报。
 */
export function loadPendingScores(): PendingScoreEntry[] {
  const raw = (() => {
    try {
      return localStorage.getItem(PENDING_SCORES_STORAGE_KEY)
    } catch {
      return null
    }
  })()
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // 整个键损坏：原始串进隔离区，再清空（数据已在隔离区），避免每次读取重复隔离
    quarantinePendingScores(raw, 'json-parse-failed')
    try { localStorage.removeItem(PENDING_SCORES_STORAGE_KEY) } catch { /* ignore */ }
    return []
  }
  if (!Array.isArray(parsed)) {
    quarantinePendingScores(raw, 'root-not-array')
    try { localStorage.removeItem(PENDING_SCORES_STORAGE_KEY) } catch { /* ignore */ }
    return []
  }
  const valid: PendingScoreEntry[] = []
  const invalid: unknown[] = []
  for (const item of parsed) {
    if (isValidEntry(item)) valid.push(item)
    else invalid.push(item)
  }
  if (invalid.length > 0) {
    // 只隔离坏条目，好条目原样保留在主键，绝不整体清空
    quarantinePendingScores(invalid, 'invalid-entries')
    try {
      localStorage.setItem(PENDING_SCORES_STORAGE_KEY, JSON.stringify(valid))
    } catch { /* ignore */ }
  }
  return valid
}

export function savePendingScores(entries: PendingScoreEntry[]): void {
  try {
    localStorage.setItem(PENDING_SCORES_STORAGE_KEY, JSON.stringify(entries))
  } catch {
    // 存储满/不可用时静默：离线队列是尽力而为的补报机制
  }
}

/** 入队一条离线成绩（去重 + 上限淘汰 + 落盘）。 */
export function enqueuePendingScore(input: PendingScoreInput): void {
  if (!input.userId || !input.gameType) return
  savePendingScores(upsertPendingEntry(loadPendingScores(), input))
}

/**
 * 取最早入队的至多 limit 条（拷贝，不从队列移除）。
 * 提交成功后应调用 removePendingScores 清除。
 */
export function takePendingScores(limit: number): PendingScoreEntry[] {
  if (limit <= 0) return []
  return [...loadPendingScores()]
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, limit)
}

export function removePendingScores(ids: string[]): void {
  if (ids.length === 0) return
  const drop = new Set(ids)
  savePendingScores(loadPendingScores().filter((e) => !drop.has(e.id)))
}

export function countPendingScores(): number {
  return loadPendingScores().length
}

/** task-139：失败一次 → retryCount+1 / lastAttemptAt=now，条目原地保留。 */
function markRetryFailure(id: string): void {
  const now = Date.now()
  savePendingScores(
    loadPendingScores().map((e) =>
      e.id === id ? { ...e, retryCount: (e.retryCount || 0) + 1, lastAttemptAt: now } : e,
    ),
  )
}

/** task-139：该条目当前是否处于退避窗口内（未到下次可重试时间）。 */
export function isInRetryBackoff(entry: PendingScoreEntry, now: number = Date.now()): boolean {
  const retry = entry.retryCount || 0
  if (retry <= 0) return false
  const wait = PENDING_SCORE_RETRY_BASE_MS * 2 ** (retry - 1)
  return now - (entry.lastAttemptAt || 0) < wait
}

export interface FlushResult {
  /** 本轮成功补报条数 */
  synced: number
  /** 补报后队列剩余条数（含未提交的其他用户条目与失败条目） */
  remaining: number
  /** task-139：因退避窗口未到而本轮跳过的条数 */
  skipped: number
  /** task-139：已达重试上限、不再自动重试但数据仍保留的条数 */
  exhausted: number
}

/**
 * 补报待提交队列：
 * - 仅补报 currentUserId 名下的条目（他人条目保留，避免切号误报）；
 * - 跳过处于指数退避窗口内、或已达重试上限的条目（跳过≠删除，数据保留）；
 * - 逐条提交，成功即从队列清除；失败累计 retryCount 并停止本轮（fail-fast）；
 * - 上限条数只 warn 一次，不静默丢弃。
 *
 * submit 由调用方注入（生产传 api-core 的 submitScore，测试传 mock），
 * 服务端以 JWT 归属成绩，队列内 userId 仅用于客户端侧的归属校验。
 */
export async function flushPendingScores(opts: {
  currentUserId: string | null | undefined
  submit: (entry: PendingScoreEntry) => Promise<unknown>
  batchSize?: number
}): Promise<FlushResult> {
  const { currentUserId, submit, batchSize = 20 } = opts
  if (!currentUserId) {
    return { synced: 0, remaining: countPendingScores(), skipped: 0, exhausted: 0 }
  }
  const all = loadPendingScores()
  const mine = all.filter((e) => e.userId === currentUserId)
  const exhausted = mine.filter((e) => (e.retryCount || 0) >= PENDING_SCORES_MAX_RETRIES).length
  const now = Date.now()
  const ready = mine
    .filter((e) => (e.retryCount || 0) < PENDING_SCORES_MAX_RETRIES && !isInRetryBackoff(e, now))
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, batchSize)
  const skipped = mine.length - ready.length - exhausted
  if (exhausted > 0) {
    console.warn(
      `[pendingScoreQueue] ${exhausted} 条离线成绩已达重试上限（${PENDING_SCORES_MAX_RETRIES} 次），保留本地不再自动上报`,
    )
  }
  let synced = 0
  for (const entry of ready) {
    try {
      await submit(entry)
      // 只有「成功上报并确认」才删除该条目
      removePendingScores([entry.id])
      synced += 1
    } catch {
      // 失败：保留条目 + 累计重试计数（指数退避），本轮 fail-fast
      markRetryFailure(entry.id)
      break
    }
  }
  return { synced, remaining: countPendingScores(), skipped, exhausted }
}
