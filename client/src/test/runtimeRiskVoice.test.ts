/**
 * task-33 运行时风险单测拦截 —— 原生音频组（V-03/V-11/G-01 存活；V-09/V-10/V-13 随 2.2.0 删旧线移除）
 *
 * 清单来源：`tests/2026-10-29-ux-quality-research/运行时风险静态审查.md`
 * - V-03：换输入设备后原生会话不重启（仍用旧 deviceId 采集）
 * - ~~V-09：pumpTick 连续异常被吞~~ → 2.2.0 删旧线：JS 泵已移除（采集在 NAE Rust 内，故障面由 naeStats 健康检查覆盖）
 * - ~~V-10：setPaused 只排空一次 readOutput~~ → 2.2.0 删旧线：NAE 静音=停引擎，无积压面
 * - ~~V-13：refreshNativeAudioStatus 在房内直接 return~~ → 2.2.0 删旧线：旧链路状态刷新已移除（状态经 onState 推送）
 * - G-01：设备切换失败被静默 catch，用户无任何反馈（M7-3 已修：toast+错误码，用例已转正）
 *
 * 约定：
 * - 已正确行为 → 普通 `it`（回归守卫，修复后必须保持）。
 * - 已知未修缺陷 → `it.fails`（钉住现状；修复后该用例转红，强制更新断言并转正）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useVoiceStore, resetNativeVoiceRuntimeForTest } from '@stores/voice/voiceStore'
import { useUIStore } from '@stores/ui/uiStore'

// ===== voiceStore 测试工具（V-03/V-11/G-01） =====

type Callback = (payload: unknown) => void

interface FakeBridge {
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  getStatus: ReturnType<typeof vi.fn>
  setPaused: ReturnType<typeof vi.fn>
  setGain: ReturnType<typeof vi.fn>
  applySwitchPlan?: ReturnType<typeof vi.fn>
  setSwitchMode?: ReturnType<typeof vi.fn>
  onStateCbs: Callback[]
  onStatsCbs: Callback[]
}

function makeBridge(overrides: Partial<FakeBridge> = {}): FakeBridge {
  const onStateCbs: Callback[] = []
  const onStatsCbs: Callback[] = []
  const bridge: FakeBridge = {
    start: vi.fn(async () => ({ ok: true })),
    stop: vi.fn(async () => ({ ok: true })),
    getStatus: vi.fn(async () => ({
      ok: true,
      capability: { moduleLoadOk: true, captureSelfTestOk: true, reason: null, devices: [] },
      state: { status: 'active', reason: null, switchOn: true },
      stats: {},
    })),
    setPaused: vi.fn(async () => ({ ok: true, paused: false })),
    setGain: vi.fn(async () => ({ ok: true })),
    onStateCbs,
    onStatsCbs,
    ...overrides,
  }
  bridge.onStateCbs = onStateCbs
  bridge.onStatsCbs = onStatsCbs
  return bridge
}

function installBridge(bridge: FakeBridge): void {
  ;(window as any).electronAPI = {
    nativeVoice: {
      start: bridge.start,
      stop: bridge.stop,
      getStatus: bridge.getStatus,
      setPaused: bridge.setPaused,
      setGain: bridge.setGain,
      ...(bridge.applySwitchPlan ? { applySwitchPlan: bridge.applySwitchPlan } : {}),
      ...(bridge.setSwitchMode ? { setSwitchMode: bridge.setSwitchMode } : {}),
      onState: (cb: Callback) => {
        bridge.onStateCbs.push(cb)
        return () => {}
      },
      onStats: (cb: Callback) => {
        bridge.onStatsCbs.push(cb)
        return () => {}
      },
    },
  }
}

function uninstallBridge(): void {
  delete (window as any).electronAPI
}

function toastTitles(): string[] {
  return useUIStore.getState().toasts.map((t) => t.title)
}

const baseInCallState = {
  isInVoiceRoom: true,
  muted: false,
  nativeVoiceActive: true,
  nativeVoiceStatus: 'active' as const,
  nativeVoiceReason: null,
  inputDeviceId: 'mic-old',
  outputDeviceId: null,
  micVolume: 100,
  room: {
    switchActiveDevice: vi.fn(async () => true),
    localParticipant: { setMicrophoneEnabled: vi.fn(async () => {}) },
  },
}

beforeEach(() => {
  resetNativeVoiceRuntimeForTest()
  useUIStore.setState({ toasts: [] } as never)
})

afterEach(() => {
  resetNativeVoiceRuntimeForTest()
  uninstallBridge()
  useVoiceStore.setState({ isInVoiceRoom: false, room: null } as never)
})

// V-11（E2EE 房间内程序化开启）已随 2.2.0 E2EE 代码路径下线移除。
// V-13（房内旧链路状态刷新）已随 2.2.0 删旧线移除：状态经 onState 推送，无刷新入口。

// ===== V-03：换输入设备后原生会话应重启 =====

describe('V-03 换输入设备后原生会话应使用新设备重启', () => {
  it.fails('V-03 现状：setInputDevice 不重启原生会话，仍用旧 deviceId（修复后转正）', async () => {
    const bridge = makeBridge()
    installBridge(bridge)
    useVoiceStore.setState({ ...baseInCallState } as never)

    await useVoiceStore.getState().setInputDevice('mic-new')

    // 期望行为：原生路径必须重启（stop→start 或等价），且 start 传新 deviceId
    expect(bridge.start).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'mic-new' }),
    )
  })
})

// ===== G-01：设备切换失败应有反馈 =====

describe('G-01 设备切换失败应有用户可见反馈', () => {
  it('G-01 设备切换失败给出用户可见反馈（M7-3 已修复，转正）', async () => {
    const bridge = makeBridge()
    installBridge(bridge)
    const failingRoom = {
      switchActiveDevice: vi.fn(async () => {
        throw new Error('NotFoundError: device not found')
      }),
      localParticipant: { setMicrophoneEnabled: vi.fn(async () => {}) },
    }
    useVoiceStore.setState({ ...baseInCallState, room: failingRoom } as never)

    await useVoiceStore.getState().setOutputDevice('spk-missing')

    const titles = toastTitles()
    expect(titles.some((t) => t.includes('设备') || t.includes('音频'))).toBe(true)
  })
})
