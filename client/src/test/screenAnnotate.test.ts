import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  ANNOTATE_COLORS, DEFAULT_ANNOTATE_COLOR, ANNOTATE_SEND_INTERVAL_MS, ANNOTATE_MAX_POINTS_PER_MSG,
  sanitizeColor, newSegId, createAnnotateState, beginStroke, appendPoint, commitDraft,
  applyRemoteAnnotation, normalizePoints, hitTestSegment, eraseAt,
  getVideoContentRect, pointerToNormalized, renderSegments, createStrokeSender,
  type AnnotateSegment, type AnnotateState,
} from '@lib/screenAnnotate'

// A5-S2（DES-20261001-01 §6.3）—— 屏幕共享标注纯逻辑测试。
// 覆盖：颜色白名单、段状态机（begin/append/commit）、橡皮命中与单段删除、
// clearAll、远端事件应用（含 segId 回显去重与增量拼合）、归一化坐标换算与渲染、
// 打包发送控制器（8 点 / 50ms 触发、20Hz 上限）。

const seg = (over: Partial<AnnotateSegment> = {}): AnnotateSegment => ({
  segId: 's_1', tool: 'pen', points: [[0.1, 0.1], [0.5, 0.5]], color: '#f44336', ...over,
})

describe('颜色白名单（sanitizeColor）', () => {
  it('色板内的色值原样通过', () => {
    for (const c of ANNOTATE_COLORS) expect(sanitizeColor(c)).toBe(c)
  })

  it('非法色值（任意字符串/非字符串/undefined）回退默认色', () => {
    expect(sanitizeColor('red')).toBe(DEFAULT_ANNOTATE_COLOR)
    expect(sanitizeColor('#fff; drop table')).toBe(DEFAULT_ANNOTATE_COLOR)
    expect(sanitizeColor(42)).toBe(DEFAULT_ANNOTATE_COLOR)
    expect(sanitizeColor(undefined)).toBe(DEFAULT_ANNOTATE_COLOR)
  })
})

describe('段 ID（newSegId）', () => {
  it('s_ 前缀且连续生成不重复', () => {
    const a = newSegId()
    const b = newSegId()
    expect(a).toMatch(/^s_/)
    expect(a).not.toBe(b)
  })
})

describe('本端绘制状态机', () => {
  it('begin→append→commit：draft 并入 segments，draft 清空', () => {
    let s: AnnotateState = createAnnotateState()
    s = beginStroke(s, { tool: 'pen', point: [0.1, 0.1], color: '#f44336', segId: 's_a' })
    expect(s.draft).not.toBeNull()
    s = appendPoint(s, [0.2, 0.2])
    s = appendPoint(s, [0.3, 0.3])
    s = commitDraft(s)
    expect(s.draft).toBeNull()
    expect(s.segments).toHaveLength(1)
    expect(s.segments[0].points).toEqual([[0.1, 0.1], [0.2, 0.2], [0.3, 0.3]])
    expect(s.segments[0].segId).toBe('s_a')
  })

  it('无 draft 时 appendPoint 是 no-op；零点 draft commit 不产生段', () => {
    let s: AnnotateState = createAnnotateState()
    expect(appendPoint(s, [0.5, 0.5])).toBe(s)
    s = beginStroke(s, { tool: 'rect', point: [0.1, 0.1], color: '#ffb300', segId: 's_b' })
    s = commitDraft(s) // 只有 1 个点：矩形也应提交（起点=终点）
    expect(s.segments).toHaveLength(1)
    expect(commitDraft(createAnnotateState()).segments).toHaveLength(0)
  })
})

describe('远端事件应用（applyRemoteAnnotation）', () => {
  it('clear 清空全部段与 draft', () => {
    const s: AnnotateState = { segments: [seg(), seg({ segId: 's_2' })], draft: seg({ segId: 's_3' }) }
    expect(applyRemoteAnnotation(s, { tool: 'clear' })).toEqual(createAnnotateState())
  })

  it('eraser 按 segId 删单段，其余保留；未命中是 no-op', () => {
    const s: AnnotateState = { segments: [seg(), seg({ segId: 's_2' })], draft: null }
    const next = applyRemoteAnnotation(s, { tool: 'eraser', segId: 's_2' })
    expect(next.segments.map((x) => x.segId)).toEqual(['s_1'])
    expect(applyRemoteAnnotation(s, { tool: 'eraser', segId: 's_9' })).toBe(s)
  })

  it('新 segId 的 pen 段新增到 segments，颜色过白名单', () => {
    const s = createAnnotateState()
    const next = applyRemoteAnnotation(s, { tool: 'pen', segId: 's_r1', color: 'javascript:alert(1)', points: [[0.2, 0.2], [0.4, 0.4]] })
    expect(next.segments).toHaveLength(1)
    expect(next.segments[0].color).toBe(DEFAULT_ANNOTATE_COLOR)
  })

  it('同 segId 增量消息追加点（长笔迹分段拼合）', () => {
    let s = createAnnotateState()
    s = applyRemoteAnnotation(s, { tool: 'pen', segId: 's_r', color: '#f44336', points: [[0.1, 0.1]] })
    s = applyRemoteAnnotation(s, { tool: 'pen', segId: 's_r', points: [[0.2, 0.2], [0.3, 0.3]] })
    expect(s.segments).toHaveLength(1)
    expect(s.segments[0].points).toEqual([[0.1, 0.1], [0.2, 0.2], [0.3, 0.3]])
  })

  it('segId 去重：localSegIds 内的回显消息整体忽略（防共享者双绘）', () => {
    const local = new Set(['s_self'])
    let s = createAnnotateState()
    s = beginStroke(s, { tool: 'pen', point: [0.1, 0.1], color: '#f44336', segId: 's_self' })
    s = applyRemoteAnnotation(s, { tool: 'pen', segId: 's_self', points: [[0.9, 0.9]] }, local)
    // 回显被忽略：不新增段、不向 draft 追加点
    expect(s.segments).toHaveLength(0)
    expect(s.draft?.points).toEqual([[0.1, 0.1]])
    // 回显的 eraser/clear 同样忽略自己已删的段？clear 是全局指令不受去重影响（服务端代发）。
    // eraser 去重：自己刚删的段回显回来不重复处理（已不存在，no-op 天然成立）
    const withSeg: AnnotateState = { segments: [seg({ segId: 's_other' })], draft: null }
    expect(applyRemoteAnnotation(withSeg, { tool: 'eraser', segId: 's_self' }, local)).toBe(withSeg)
  })

  it('非法 payload（未知 tool / 无 segId / 空 points）原样返回', () => {
    const s: AnnotateState = { segments: [seg()], draft: null }
    expect(applyRemoteAnnotation(s, { tool: 'smear' as any })).toBe(s)
    expect(applyRemoteAnnotation(s, { tool: 'pen', points: [[0.1, 0.1]] })).toBe(s) // 无 segId
    expect(applyRemoteAnnotation(s, { tool: 'pen', segId: 's_x', points: [] })).toBe(s)
    expect(applyRemoteAnnotation(s, { tool: 'pen', segId: 's_x', points: 'bad' as any })).toBe(s)
  })
})

describe('normalizePoints', () => {
  it('过滤非法项并截断到 [0,1]', () => {
    expect(normalizePoints([[0.1, 0.2], [1.5, -0.5], ['a', 1], [0.3], null, [NaN, 0.5]]))
      .toEqual([[0.1, 0.2], [1, 0]])
    expect(normalizePoints('x')).toEqual([])
  })
})

describe('橡皮命中（hitTestSegment / eraseAt）', () => {
  const state: AnnotateState = {
    segments: [
      seg({ segId: 's_line', points: [[0.1, 0.1], [0.5, 0.1]] }),
      seg({ segId: 's_rect', tool: 'rect', points: [[0.6, 0.6], [0.9, 0.9]] }),
    ],
    draft: null,
  }

  it('点在线上命中段，后画的优先', () => {
    expect(hitTestSegment(state.segments, [0.3, 0.1])).toBe('s_line')
    expect(hitTestSegment(state.segments, [0.75, 0.6])).toBe('s_rect') // 矩形边
    expect(hitTestSegment(state.segments, [0.75, 0.75])).toBeNull() // 矩形内部不算（只有边框）
    expect(hitTestSegment(state.segments, [0.95, 0.05])).toBeNull()
  })

  it('eraseAt 删除命中段并返回 segId；未命中不动状态', () => {
    const r = eraseAt(state, [0.3, 0.1])
    expect(r.segId).toBe('s_line')
    expect(r.state.segments.map((s) => s.segId)).toEqual(['s_rect'])
    expect(eraseAt(state, [0.02, 0.02]).segId).toBeNull()
    expect(eraseAt(state, [0.02, 0.02]).state).toBe(state)
  })
})

describe('坐标换算（getVideoContentRect / pointerToNormalized）', () => {
  it('contain letterbox：16:9 视频放进 4:3 容器左右留黑边', () => {
    // 容器 400x300，视频 1600x900 → scale=min(0.25, 1/3)=0.25 → 内容 400x225，上下各留 37.5
    const r = getVideoContentRect({ videoWidth: 1600, videoHeight: 900 }, 400, 300)
    expect(r).toEqual({ x: 0, y: 37.5, w: 400, h: 225 })
  })

  it('video 无元数据时回退容器矩形；容器无尺寸返回零矩形', () => {
    expect(getVideoContentRect(null, 400, 300)).toEqual({ x: 0, y: 0, w: 400, h: 300 })
    expect(getVideoContentRect({ videoWidth: 0, videoHeight: 0 }, 400, 300)).toEqual({ x: 0, y: 0, w: 400, h: 300 })
    expect(getVideoContentRect({ videoWidth: 1600, videoHeight: 900 }, 0, 0)).toEqual({ x: 0, y: 0, w: 0, h: 0 })
  })

  it('pointerToNormalized：指针坐标按内容区归一化并截断', () => {
    // 内容区在容器中 x∈[100,300] y∈[0,300]（左右 letterbox）
    const content = { x: 100, y: 0, w: 200, h: 300 }
    expect(pointerToNormalized(200, 150, 400, 300, content)).toEqual([0.5, 0.5])
    expect(pointerToNormalized(50, 150, 400, 300, content)).toEqual([0, 0.5]) // 黑边区域截断到 0
    expect(pointerToNormalized(350, 400, 400, 300, content)).toEqual([1, 1])
  })
})

describe('渲染（renderSegments）', () => {
  const makeCtx = () => {
    const calls: string[] = []
    return {
      calls,
      save: () => calls.push('save'),
      restore: () => calls.push('restore'),
      beginPath: () => calls.push('beginPath'),
      moveTo: (x: number, y: number) => calls.push(`moveTo:${x},${y}`),
      lineTo: (x: number, y: number) => calls.push(`lineTo:${x},${y}`),
      stroke: () => calls.push('stroke'),
      fill: () => calls.push('fill'),
      arc: (x: number, y: number) => calls.push(`arc:${x},${y}`),
      closePath: () => calls.push('closePath'),
      strokeRect: (x: number, y: number, w: number, h: number) => calls.push(`strokeRect:${x},${y},${w},${h}`),
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      lineCap: '',
      lineJoin: '',
    } as unknown as CanvasRenderingContext2D & { calls: string[] }
  }

  it('归一化坐标按内容区换算成像素（pen 折线）', () => {
    const ctx = makeCtx()
    renderSegments(ctx, [seg({ points: [[0.25, 0.5], [0.75, 1]] })], { x: 0, y: 0, w: 200, h: 100 })
    expect(ctx.calls).toContain('moveTo:50,50')
    expect(ctx.calls).toContain('lineTo:150,100')
    expect(ctx.calls).toContain('stroke')
  })

  it('内容区偏移（letterbox）参与换算；null ctx 跳过', () => {
    const ctx = makeCtx()
    renderSegments(ctx, [seg({ points: [[1, 0]] })], { x: 10, y: 20, w: 100, h: 50 })
    expect(ctx.calls).toContain('moveTo:110,20')
    expect(renderSegments(null, [seg()], { x: 0, y: 0, w: 100, h: 100 })).toBeUndefined()
  })

  it('arrow 渲染箭头头（fill），rect 渲染 strokeRect 且负宽高归正', () => {
    const ctx = makeCtx()
    renderSegments(ctx, [seg({ segId: 'a', tool: 'arrow', points: [[0, 0], [0.5, 0.5]] })], { x: 0, y: 0, w: 100, h: 100 })
    expect(ctx.calls).toContain('fill')
    const ctx2 = makeCtx()
    // [0.9,0.9] → [0.1,0.1] 反向矩形：strokeRect 应为 (10,10,80,80)
    renderSegments(ctx2, [seg({ segId: 'r', tool: 'rect', points: [[0.9, 0.9], [0.1, 0.1]] })], { x: 0, y: 0, w: 100, h: 100 })
    expect(ctx2.calls).toContain('strokeRect:10,10,80,80')
  })
})

describe('打包发送控制器（createStrokeSender）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const setup = () => {
    const sent: { tool: string; points: [number, number][]; color: string; segId: string }[] = []
    const sender = createStrokeSender((m) => sent.push(m))
    return { sent, sender }
  }

  it('begin 立即发出首点（leading），抬笔 end 补发缓冲', () => {
    const { sent, sender } = setup()
    sender.begin('s_1', 'pen', '#f44336', [0.1, 0.1])
    expect(sent).toEqual([{ tool: 'pen', points: [[0.1, 0.1]], color: '#f44336', segId: 's_1' }])
    sender.addPoint([0.2, 0.2])
    sender.addPoint([0.3, 0.3])
    sender.end()
    expect(sent).toHaveLength(2)
    expect(sent[1].points).toEqual([[0.2, 0.2], [0.3, 0.3]])
  })

  it('满 8 点触发打包：距上次发送超过一窗时立即发出，不足一窗则顺延到窗口尾', () => {
    const { sent, sender } = setup()
    sender.begin('s_1', 'pen', '#f44336', [0, 0])
    // begin 后同一时刻（距上次发送 0ms < 50ms 窗）灌满 8 点：限速优先，顺延到窗口尾
    for (let i = 1; i <= ANNOTATE_MAX_POINTS_PER_MSG; i++) sender.addPoint([i / 10, i / 10])
    expect(sent).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(1) // 已挂窗口补发定时器
    vi.advanceTimersByTime(ANNOTATE_SEND_INTERVAL_MS)
    expect(sent).toHaveLength(2)
    expect(sent[1].points).toHaveLength(ANNOTATE_MAX_POINTS_PER_MSG)
    // 再越过一个窗口后灌满 8 点：距上次发送 > 50ms → 立即发出
    vi.advanceTimersByTime(60)
    for (let i = 1; i <= ANNOTATE_MAX_POINTS_PER_MSG; i++) sender.addPoint([i / 20, i / 20])
    expect(sent).toHaveLength(3)
    expect(sent[2].points).toHaveLength(ANNOTATE_MAX_POINTS_PER_MSG)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('不足 8 点时按 50ms 窗口尾发出（20Hz）', () => {
    const { sent, sender } = setup()
    sender.begin('s_1', 'pen', '#f44336', [0, 0])
    sender.addPoint([0.1, 0.1])
    sender.addPoint([0.2, 0.2])
    expect(sent).toHaveLength(1)
    vi.advanceTimersByTime(ANNOTATE_SEND_INTERVAL_MS - 1)
    expect(sent).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(sent).toHaveLength(2)
    expect(sent[1].points).toEqual([[0.1, 0.1], [0.2, 0.2]])
  })

  it('高频绘制时限速：距上次发送不足一窗时顺延合并，总频率 ≤20Hz', () => {
    const { sent, sender } = setup()
    sender.begin('s_1', 'pen', '#f44336', [0, 0])
    // 0ms 起，每 10ms 灌 2 点（模拟 200Hz 指针，每 50ms 积 10 点 > 8 点触发多次 flush 请求）
    for (let t = 1; t <= 10; t++) {
      vi.advanceTimersByTime(10)
      sender.addPoint([t / 20, 0])
      sender.addPoint([(t + 0.5) / 20, 0])
    }
    // 从 begin（t=0）到 t=100ms：完整窗口为 50ms → 额外消息数 ≤ ceil(100/50) = 2
    expect(sent.length - 1).toBeLessThanOrEqual(2)
    sender.end()
    expect(sent[sent.length - 1].points.length).toBeGreaterThan(0)
    // 所有点都发出（含首点共 21 个）
    const total = sent.reduce((n, m) => n + m.points.length, 0)
    expect(total).toBe(21)
  })

  it('dispose 丢弃缓冲不再发送（共享结束清理）', () => {
    const { sent, sender } = setup()
    sender.begin('s_1', 'pen', '#f44336', [0, 0])
    sender.addPoint([0.1, 0.1])
    sender.dispose()
    vi.advanceTimersByTime(200)
    sender.addPoint([0.2, 0.2]) // dispose 后 addPoint 无效
    expect(sent).toHaveLength(1)
  })
})
