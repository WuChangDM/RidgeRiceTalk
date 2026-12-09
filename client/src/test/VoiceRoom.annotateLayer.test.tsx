import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import VoiceRoom from '@pages/MainLayout/VoiceRoom/VoiceRoom'

// A5-S2（DES-20261001-01 §6.3）—— VoiceRoom 屏幕共享标注叠加层组件测试。
// 接收：rrt:screenshare_annotation（App.tsx 转发的 S→C 广播）→ canvas 渲染 / clear 清空。
// 发送：共享端绘制（pointer 事件）→ screenshare_annotate（50ms 打包节流由纯模块测试覆盖）。
// 条件渲染：工具条仅共享端可见；观看端 canvas 不响应指针。

// ---------------------------------------------------------------------------
// store mock
// ---------------------------------------------------------------------------

const selfUser = { id: 'u_self', username: 'alice', displayName: '爱丽丝' }

const voiceState: Record<string, any> = {}
const resetVoice = (over: Record<string, any>) => {
  for (const k of Object.keys(voiceState)) delete voiceState[k]
  Object.assign(voiceState, over)
}

vi.mock('@stores/voice/voiceStore', () => ({
  useVoiceStore: Object.assign(
    vi.fn(() => voiceState),
    { getState: vi.fn(() => voiceState) }
  ),
  // T-P3A-06：顶栏切档组遍历真实 presets 的键集（最小口径：6 档）
  screenSharePresets: {
    '720p30': { name: '720p 30fps', width: 1280, height: 720, frameRate: 30, encoding: { maxBitrate: 2500000 }, contentHint: 'detail' },
    '720p60': { name: '720p 60fps', width: 1280, height: 720, frameRate: 60, encoding: { maxBitrate: 5000000 }, contentHint: 'motion' },
    '1080p30': { name: '1080p 30fps', width: 1920, height: 1080, frameRate: 30, encoding: { maxBitrate: 5000000 }, contentHint: 'detail' },
    '1080p60': { name: '1080p 60fps', width: 1920, height: 1080, frameRate: 60, encoding: { maxBitrate: 10000000 }, contentHint: 'motion' },
    '2K30': { name: '2K 30fps', width: 2560, height: 1440, frameRate: 30, encoding: { maxBitrate: 10000000 }, contentHint: 'detail' },
    '2K60': { name: '2K 60fps', width: 2560, height: 1440, frameRate: 60, encoding: { maxBitrate: 15000000 }, contentHint: 'motion' },
  },
}))
vi.mock('@stores/channel/channelStore', () => ({
  useChannelStore: vi.fn(() => ({
    channels: [{ id: 'ch1', name: '语音厅', type: 'voice' }],
    activeChannelId: 'ch1',
  })),
}))
vi.mock('@stores/auth/authStore', () => ({
  useAuthStore: vi.fn(() => ({ user: selfUser })),
}))
vi.mock('@stores/presence/presenceStore', () => ({
  usePresenceStore: vi.fn(() => ({ members: [] })),
}))
vi.mock('@components/ui', () => ({ VolumeKey: () => null }))
vi.mock('@components/UserVolumeControl', () => ({ default: () => null }))

// ---------------------------------------------------------------------------
// happy-dom 缺失能力桩
// ---------------------------------------------------------------------------

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

// canvas 2D 上下文桩：记录绘制调用序列（happy-dom 无 2D 实现）
const ctxCalls: string[] = []
const makeCtxStub = () =>
  ({
    save: () => ctxCalls.push('save'),
    restore: () => ctxCalls.push('restore'),
    beginPath: () => ctxCalls.push('beginPath'),
    closePath: () => ctxCalls.push('closePath'),
    moveTo: (x: number, y: number) => ctxCalls.push(`moveTo:${x},${y}`),
    lineTo: (x: number, y: number) => ctxCalls.push(`lineTo:${x},${y}`),
    arc: (x: number, y: number) => ctxCalls.push(`arc:${x},${y}`),
    stroke: () => ctxCalls.push('stroke'),
    fill: () => ctxCalls.push('fill'),
    strokeRect: (x: number, y: number, w: number, h: number) => ctxCalls.push(`strokeRect:${x},${y},${w},${h}`),
    clearRect: (x: number, y: number, w: number, h: number) => ctxCalls.push(`clearRect:${x},${y},${w},${h}`),
    setTransform: () => ctxCalls.push('setTransform'),
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    lineCap: '',
    lineJoin: '',
  }) as unknown as CanvasRenderingContext2D

let ctxSpy: any

// 播放器/画布统一按 200x100 CSS 像素布局（clientWidth 由原型 getter 提供，
// 供尺寸同步 effect 使用；getBoundingClientRect 供坐标换算使用）
const stubRect = (el: Element, w = 200, h = 100) => {
  ;(el as any).getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
}

const dispatchAnnotation = (payload: Record<string, unknown>) => {
  act(() => {
    window.dispatchEvent(new CustomEvent('rrt:screenshare_annotation', { detail: payload }))
  })
}

// 最后一次清屏之后的全部绘制调用（含折线/矩形细节）
const drawCallsAfterLastClear = () => {
  const idx = ctxCalls.map((c) => c.startsWith('clearRect')).lastIndexOf(true)
  return ctxCalls.slice(idx + 1)
}
// 起笔计数（moveTo/arc）：每段恰好一个起笔，用于断言「段已清空 / 不双绘」
const strokeStartsAfterLastClear = () =>
  drawCallsAfterLastClear().filter((c) => c.startsWith('moveTo') || c.startsWith('arc'))

// 播放器在观看态渲染后取标注 canvas
const getCanvas = (container: HTMLElement) =>
  container.querySelector('.ss-annotate-layer') as HTMLCanvasElement

const pointer = (
  canvas: HTMLCanvasElement,
  type: 'pointerDown' | 'pointerMove' | 'pointerUp',
  x: number,
  y: number
) => {
  const opts = { clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', button: 0 }
  if (type === 'pointerDown') fireEvent.pointerDown(canvas, opts)
  else if (type === 'pointerMove') fireEvent.pointerMove(canvas, opts)
  else fireEvent.pointerUp(canvas, opts)
}

// 公共基线字段（VoiceRoom 解构所需）
const baseVoice = {
  participants: {},
  isInVoiceRoom: true,
  muted: false,
  speakerMuted: false,
  screenShareQuality: null,
  screenshareFrameRate: null,
  screenShareAudio: false,
  screenShareSuppressVoice: false,
  screenshareViewerCount: null,
  screenshareMaxViewers: null,
  screenShareViewMode: 'quality',
  ssVolume: 100,
  ssMuted: false,
  setScreenShareViewMode: vi.fn(),
  setScreenshareVolume: vi.fn(),
  toggleScreenshareMute: vi.fn(),
  setScreenshareWatching: vi.fn(),
  setScreenshareVideoElement: vi.fn(),
  // T-P41-03：native 视频帧通道（VoiceRoom canvas ref 消费；mock 为 no-op）
  nativeVideoV2: 'off',
  nativeVideoActive: false,
  attachNativeVideo: vi.fn(),
  applyScreenshareViewportPolicy: vi.fn(),
  setScreensharePageHidden: vi.fn(),
  screenshareVideoPaused: false,
  setScreenshareVideoPaused: vi.fn(),
  // T-P3A-06：切档过渡态与 action（VoiceRoom 顶栏切档组消费）
  screenShareSwitching: false,
  switchScreenshareProfile: vi.fn(),
  fetchParticipants: vi.fn(),
}

// 共享端预设：自己在共享、进入观看态
const presetSharer = () =>
  resetVoice({
    ...baseVoice,
    voiceChannelId: 'ch1',
    status: 'connected',
    screenshareActive: true,
    screenshareWatching: true,
    screenshareSharing: true,
    screenshareOwnerInfo: { userId: 'u_self', username: '爱丽丝' },
  })

// 观看端预设：别人在共享
const presetViewer = () =>
  resetVoice({
    ...baseVoice,
    voiceChannelId: 'ch1',
    status: 'connected',
    screenshareActive: true,
    screenshareWatching: true,
    screenshareSharing: false,
    screenshareOwnerInfo: { userId: 'u_other', username: '鲍勃' },
  })

describe('VoiceRoom 标注叠加层 · 观看端', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ctxCalls.length = 0
    ;(globalThis as any).ResizeObserver = StubResizeObserver
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100)
    ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(makeCtxStub())
    ;(window as any).rrtSendWS = vi.fn()
    presetViewer()
  })

  afterEach(() => {
    ctxSpy.mockRestore()
    vi.restoreAllMocks()
    delete (window as any).rrtSendWS
  })

  it('渲染标注层 canvas（pointer-events 关闭）且不渲染工具条', () => {
    const { container } = render(<VoiceRoom />)
    const canvas = getCanvas(container)
    expect(canvas).toBeTruthy()
    expect(canvas.style.pointerEvents).toBe('none')
    expect(screen.queryByRole('toolbar', { name: '标注工具' })).toBeNull()
  })

  it('收到远端 pen 广播后按归一化坐标渲染折线（200x100 内容区）', () => {
    const { container } = render(<VoiceRoom />)
    stubRect(getCanvas(container))

    dispatchAnnotation({ channelId: 'ch1', tool: 'pen', segId: 's_r1', color: '#f44336', points: [[0.25, 0.5], [0.75, 0.5]] })

    expect(ctxCalls).toContain('moveTo:50,50')
    expect(ctxCalls).toContain('lineTo:150,50')
  })

  it('同 segId 增量广播拼合为同一段（不重复起笔）', () => {
    const { container } = render(<VoiceRoom />)
    stubRect(getCanvas(container))

    dispatchAnnotation({ tool: 'pen', segId: 's_r2', color: '#f44336', points: [[0.1, 0.1]] })
    dispatchAnnotation({ tool: 'pen', segId: 's_r2', points: [[0.2, 0.2], [0.3, 0.3]] })

    // 最终一次重绘：段只有一个 → 只有一个 moveTo 起笔，拼出完整折线
    const draws = drawCallsAfterLastClear()
    expect(draws).toContain('moveTo:20,10')
    expect(draws).toContain('lineTo:40,20')
    expect(draws).toContain('lineTo:60,30')
    expect(strokeStartsAfterLastClear()).toHaveLength(1)
  })

  it('clear 广播清空全部已渲染段', () => {
    const { container } = render(<VoiceRoom />)
    stubRect(getCanvas(container))

    dispatchAnnotation({ tool: 'pen', segId: 's_a', color: '#f44336', points: [[0.1, 0.1], [0.5, 0.5]] })
    expect(strokeStartsAfterLastClear()).toHaveLength(1)

    dispatchAnnotation({ tool: 'clear' })

    expect(strokeStartsAfterLastClear()).toHaveLength(0)
  })
})

describe('VoiceRoom 标注叠加层 · 共享端', () => {
  let wsSent: any[]

  beforeEach(() => {
    vi.clearAllMocks()
    ctxCalls.length = 0
    wsSent = []
    ;(globalThis as any).ResizeObserver = StubResizeObserver
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100)
    ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(makeCtxStub())
    ;(window as any).rrtSendWS = vi.fn((msg: any) => wsSent.push(msg))
    presetSharer()
  })

  afterEach(() => {
    ctxSpy.mockRestore()
    vi.restoreAllMocks()
    delete (window as any).rrtSendWS
  })

  it('渲染工具条且 canvas 响应指针（crosshair）', () => {
    const { container } = render(<VoiceRoom />)
    expect(screen.getByRole('toolbar', { name: '标注工具' })).toBeTruthy()
    const canvas = getCanvas(container)
    expect(canvas.style.pointerEvents).toBe('auto')
    expect(canvas.style.cursor).toBe('crosshair')
  })

  it('绘制一条笔迹：发送 screenshare_annotate（首点 + 抬笔补发，同 segId，带 channelId）', () => {
    const { container } = render(<VoiceRoom />)
    stubRect(getCanvas(container))

    pointer(getCanvas(container), 'pointerDown', 20, 50) // 归一化 [0.1, 0.5]
    pointer(getCanvas(container), 'pointerMove', 60, 50)
    pointer(getCanvas(container), 'pointerMove', 100, 50)
    pointer(getCanvas(container), 'pointerUp', 100, 50)

    const msgs = wsSent.filter((m) => m.type === 'screenshare_annotate')
    expect(msgs.length).toBeGreaterThanOrEqual(2)
    expect(msgs[0].payload).toMatchObject({ channelId: 'ch1', tool: 'pen', color: '#f44336', points: [[0.1, 0.5]] })
    const segId = msgs[0].payload.segId
    for (const m of msgs) expect(m.payload.segId).toBe(segId)
    // 抬笔补发包含剩余点
    const last = msgs[msgs.length - 1].payload
    expect(last.points).toEqual([[0.3, 0.5], [0.5, 0.5]])
  })

  it('共享者自己消息的回显按 segId 去重，不双绘（本地已渲染）', () => {
    const { container } = render(<VoiceRoom />)
    stubRect(getCanvas(container))

    pointer(getCanvas(container), 'pointerDown', 20, 50)
    pointer(getCanvas(container), 'pointerUp', 20, 50)

    const segId = wsSent.find((m) => m.type === 'screenshare_annotate').payload.segId
    const before = ctxCalls.length
    // 服务端回显共享者自己的消息（同 segId）——必须被忽略
    dispatchAnnotation({ channelId: 'ch1', tool: 'pen', segId, color: '#f44336', points: [[0.9, 0.9]] })
    expect(ctxCalls.length).toBe(before) // 无任何重绘发生（状态未变）
  })

  it('切到橡皮后点击命中段：发送 eraser 单段删除', () => {
    const { container } = render(<VoiceRoom />)
    stubRect(getCanvas(container))

    // 先画一条水平线 y=50（归一化）
    pointer(getCanvas(container), 'pointerDown', 20, 50)
    pointer(getCanvas(container), 'pointerMove', 150, 50)
    pointer(getCanvas(container), 'pointerUp', 150, 50)

    fireEvent.click(screen.getByRole('button', { name: '橡皮' }))
    // 点击线段中点 (100,50) → 命中
    pointer(getCanvas(container), 'pointerDown', 100, 50)
    pointer(getCanvas(container), 'pointerUp', 100, 50)

    const eraserMsgs = wsSent.filter((m) => m.type === 'screenshare_annotate' && m.payload.tool === 'eraser')
    expect(eraserMsgs).toHaveLength(1)
    expect(eraserMsgs[0].payload).toMatchObject({ channelId: 'ch1', tool: 'eraser' })
    expect(eraserMsgs[0].payload.segId).toBeTruthy()
  })

  it('点击清空按钮：发送 tool=clear 且本地段清空', () => {
    const { container } = render(<VoiceRoom />)
    stubRect(getCanvas(container))

    pointer(getCanvas(container), 'pointerDown', 20, 50)
    pointer(getCanvas(container), 'pointerMove', 150, 50)
    pointer(getCanvas(container), 'pointerUp', 150, 50)
    expect(strokeStartsAfterLastClear().length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: '清空标注' }))

    expect(wsSent.filter((m) => m.type === 'screenshare_annotate' && m.payload.tool === 'clear')).toHaveLength(1)
    expect(strokeStartsAfterLastClear()).toHaveLength(0) // 清空后重绘不再画段
  })

  it('共享结束（screenshareActive→false）：叠加层自动清空，再次进入观看态无残留', () => {
    const { container, rerender } = render(<VoiceRoom />)
    stubRect(getCanvas(container))

    pointer(getCanvas(container), 'pointerDown', 20, 50)
    pointer(getCanvas(container), 'pointerMove', 150, 50)
    pointer(getCanvas(container), 'pointerUp', 150, 50)
    expect(strokeStartsAfterLastClear().length).toBeGreaterThan(0)

    // 共享停止：voiceStore 状态复位 → 重渲染，播放器整体退出
    resetVoice({ ...baseVoice, voiceChannelId: 'ch1', status: 'connected', screenshareActive: false, screenshareWatching: false, screenshareSharing: false, screenshareOwnerInfo: null })
    rerender(<VoiceRoom />)
    expect(getCanvas(container)).toBeNull()

    // 房间内再次出现共享（他人）：旧段不得残留
    resetVoice({ ...baseVoice, voiceChannelId: 'ch1', status: 'connected', screenshareActive: true, screenshareWatching: true, screenshareSharing: false, screenshareOwnerInfo: { userId: 'u_other', username: '鲍勃' } })
    rerender(<VoiceRoom />)
    const canvas2 = getCanvas(container)
    expect(canvas2).toBeTruthy()
    stubRect(canvas2)
    act(() => {}) // 冲刷尺寸同步与重绘
    expect(strokeStartsAfterLastClear()).toHaveLength(0)
  })
})
