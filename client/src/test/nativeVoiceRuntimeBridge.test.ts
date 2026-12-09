import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useVoiceStore, resetNativeVoiceRuntimeForTest } from '@stores/voice/voiceStore'
import { useUIStore } from '@stores/ui/uiStore'

// V-01（P0）：原生音频「运行期」故障的渲染层接线单测。
//
// 背景：main `nativeVoice.ts:195-211` healthCheck 在采集线程停止 / 发布断连时 dispatch
// runtimeFailure，经 `native-voice:state`（main.ts:1389）与 `native-voice:stats`
// （main.ts:1383）推给渲染层，preload.ts:162-171 已桥接。此前 renderer 零订阅，结果
// 通话中麦克风静默中断、设置页仍显示「已生效」。
//
// 这里只 mock 外部桥（electronAPI.nativeVoice 回调），被测逻辑（voiceStore 的订阅 /
// 状态归约 / 停麦 / toast）保持真实执行；toast 断言读真实 uiStore。

type Callback = (payload: unknown) => void

interface FakeBridge {
  nativeVoice: Record<string, unknown>
  stateCbs: Callback[]
  statsCbs: Callback[]
  unsubState: ReturnType<typeof vi.fn>
  unsubStats: ReturnType<typeof vi.fn>
}

function makeBridge(): FakeBridge {
  const stateCbs: Callback[] = []
  const statsCbs: Callback[] = []
  const unsubState = vi.fn()
  const unsubStats = vi.fn()
  const nativeVoice = {
    getStatus: vi.fn(async () => ({
      ok: true,
      capability: { moduleLoadOk: true, captureSelfTestOk: true, reason: null, devices: [] },
      state: { status: 'active', reason: null, switchOn: true },
      stats: {},
    })),
    start: vi.fn(async () => ({ ok: true })),
    stop: vi.fn(async () => ({ ok: true })),
    setPaused: vi.fn(async () => ({ ok: true, paused: false })),
    setGain: vi.fn(async () => ({ ok: true })),
    onStats: vi.fn((cb: Callback) => { statsCbs.push(cb); return unsubStats }),
    onState: vi.fn((cb: Callback) => { stateCbs.push(cb); return unsubState }),
  }
  return { nativeVoice, stateCbs, statsCbs, unsubState, unsubStats }
}

function installBridge(bridge: FakeBridge): void {
  ;(window as any).electronAPI = { nativeVoice: bridge.nativeVoice }
}

function uninstallBridge(): void {
  delete (window as any).electronAPI
}

/** 通话中 + 原生发布生效的基础状态（只改单测需要的字段） */
function setInCallState(room: unknown, overrides: Record<string, unknown> = {}): void {
  useVoiceStore.setState({
    isInVoiceRoom: true,
    muted: false,
    room: room as never,
    nativeVoiceActive: true,
    nativeVoiceStatus: 'active',
    nativeVoiceReason: null,
    ...overrides,
  } as never)
}

const TOAST_TITLE = '原生音频异常，已停止发麦'

function toastTitles(): string[] {
  return useUIStore.getState().toasts.map((t) => t.title)
}

function clearToasts(): void {
  useUIStore.setState({ toasts: [] } as never)
}

describe('V-01 原生音频运行期故障：渲染层可见 + 停麦只收听（2.2.0 W2）', () => {
  let bridge: FakeBridge

  beforeEach(() => {
    resetNativeVoiceRuntimeForTest()
    clearToasts()
    bridge = makeBridge()
    installBridge(bridge)
  })

  afterEach(() => {
    resetNativeVoiceRuntimeForTest()
    uninstallBridge()
  })

  it('通话中收到 runtimeFailure → 置 failed、停麦只收听、toast 提示已停止发麦', () => {
    const setMic = vi.fn(async () => {})
    setInCallState({ localParticipant: { setMicrophoneEnabled: setMic } })
    useVoiceStore.getState().initNativeVoiceBridge()
    expect(bridge.stateCbs).toHaveLength(1)

    bridge.stateCbs[0]({ status: 'failed', reason: '采集线程已停止' })

    const s = useVoiceStore.getState()
    expect(s.nativeVoiceStatus).toBe('failed')
    expect(s.nativeVoiceActive).toBe(false)
    expect(s.nativeVoiceReason).toBe('采集线程已停止')
    // 2.2.0 W2：失败只撤麦（false），绝不恢复 WebRTC 发麦（true）
    expect(setMic).toHaveBeenCalledTimes(1)
    expect(setMic).toHaveBeenCalledWith(false)
    expect(toastTitles()).toContain(TOAST_TITLE)
  })

  it('未通话时收到 failed → 只同步状态展示，不 toast、不碰轨道', () => {
    const setMic = vi.fn(async () => {})
    useVoiceStore.setState({ isInVoiceRoom: false, room: { localParticipant: { setMicrophoneEnabled: setMic } } as never } as never)
    useVoiceStore.getState().initNativeVoiceBridge()

    bridge.stateCbs[0]({ status: 'failed', reason: '原生发布连接已断开' })

    const s = useVoiceStore.getState()
    expect(s.nativeVoiceStatus).toBe('failed')
    expect(s.nativeVoiceActive).toBe(false)
    expect(setMic).not.toHaveBeenCalled()
    expect(toastTitles()).not.toContain(TOAST_TITLE)
  })

  it('静音中失败 → 仍显式撤麦（幂等），置 failed + toast', () => {
    const setMic = vi.fn(async () => {})
    setInCallState({ localParticipant: { setMicrophoneEnabled: setMic } }, { muted: true })
    useVoiceStore.getState().initNativeVoiceBridge()

    bridge.stateCbs[0]({ status: 'failed', reason: '发布线程异常退出' })

    // 2.2.0 W2：失败路径无条件撤麦（静音时本就无麦，false 幂等）
    expect(setMic).toHaveBeenCalledWith(false)
    expect(setMic).not.toHaveBeenCalledWith(true)
    expect(useVoiceStore.getState().nativeVoiceStatus).toBe('failed')
    expect(toastTitles()).toContain(TOAST_TITLE)
  })

  it('订阅幂等：重复 init 不叠加监听，退订后不再处理事件', () => {
    const setMic = vi.fn(async () => {})
    setInCallState({ localParticipant: { setMicrophoneEnabled: setMic } })
    const off1 = useVoiceStore.getState().initNativeVoiceBridge()
    const off2 = useVoiceStore.getState().initNativeVoiceBridge()
    expect(bridge.nativeVoice.onState).toHaveBeenCalledTimes(1)
    expect(off2).toBe(off1)

    off2()
    expect(bridge.unsubState).toHaveBeenCalledTimes(1)
    expect(bridge.unsubStats).toHaveBeenCalledTimes(1)
  })

  it('stats 兜底：running=true 且 connected=false → 按 failed 处理并停麦只收听', () => {
    const setMic = vi.fn(async () => {})
    setInCallState({ localParticipant: { setMicrophoneEnabled: setMic } })
    useVoiceStore.getState().initNativeVoiceBridge()
    expect(bridge.statsCbs).toHaveLength(1)

    bridge.statsCbs[0]({ running: true, connected: false, droppedChunks: 0, lastError: 'publish disconnected' })

    const s = useVoiceStore.getState()
    expect(s.nativeVoiceStatus).toBe('failed')
    expect(s.nativeVoiceActive).toBe(false)
    expect(setMic).toHaveBeenCalledWith(false)
    expect(setMic).not.toHaveBeenCalledWith(true)
    expect(toastTitles()).toContain(TOAST_TITLE)
  })

  it('stats 正常（running+connected）→ 不产生任何状态变化', () => {
    setInCallState({ localParticipant: { setMicrophoneEnabled: vi.fn(async () => {}) } })
    useVoiceStore.getState().initNativeVoiceBridge()
    const before = useVoiceStore.getState().nativeVoiceStatus

    bridge.statsCbs[0]({ running: true, connected: true, droppedChunks: 3, lastError: null })

    expect(useVoiceStore.getState().nativeVoiceStatus).toBe(before)
    expect(toastTitles()).not.toContain(TOAST_TITLE)
  })

  it('节流：10s 内重复 failed 事件只提示一次（状态仍持续为 failed）', () => {
    const setMic = vi.fn(async () => {})
    setInCallState({ localParticipant: { setMicrophoneEnabled: setMic } })
    useVoiceStore.getState().initNativeVoiceBridge()

    bridge.stateCbs[0]({ status: 'failed', reason: '第一次' })
    bridge.stateCbs[0]({ status: 'failed', reason: '第二次' })

    expect(toastTitles().filter((t) => t === TOAST_TITLE)).toHaveLength(1)
    expect(useVoiceStore.getState().nativeVoiceReason).toBe('第二次')
  })
})
