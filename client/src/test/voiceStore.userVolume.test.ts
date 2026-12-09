import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// A3 按人独立音量（DES-20261001-01 §四）单测。
//
// 覆盖：
// 1. setUserVolume 立即应用到该说话人的远端音频元素（且不波及他人）
// 2. 同一说话人多条音轨全部应用
// 3. 300ms 防抖持久化到 localStorage（rrt_user_volumes）
// 4. resetUserVolume 恢复 100 并清除持久化键
// 5. 新订阅轨道继承已存按人音量
// 6. 启动时从 rrt_user_volumes 恢复（模块重新初始化）
// 7. 与全局静音 toggleSpeaker 正交（el.muted / el.volume 互不覆盖）
// 8. 与全局音量 setSpkVolume 相乘合成（两者共用 el.volume）
// 9. 0-100 越界 clamp
//
// mock 策略：livekit-client 换假 Room（本文件不 join，
// 只直接调用 handleTrackSubscribed）；api-core / 侧 store 全 mock。
// 音频元素用 happy-dom 的 document.createElement('audio')（volume/muted 真实可读写）。

const h = vi.hoisted(() => ({
  addToast: vi.fn(),
  getVoiceToken: vi.fn(),
}))

vi.mock('livekit-client', () => ({
  Room: class MockRoom {
    on = vi.fn()
    connect = vi.fn(async () => {})
    disconnect = vi.fn(async () => {})
    startAudio = vi.fn(async () => {})
    localParticipant = { publishTrack: vi.fn(), setMicrophoneEnabled: vi.fn() }
    remoteParticipants = new Map()
  },
  RoomEvent: {
    Connected: 'connected',
    Disconnected: 'disconnected',
    Reconnecting: 'reconnecting',
    Reconnected: 'reconnected',
    TrackSubscribed: 'trackSubscribed',
    TrackUnsubscribed: 'trackUnsubscribed',
    TrackPublished: 'trackPublished',
    EncryptionError: 'encryptionError',
  },
  // Kind/Source 取值对齐 livekit-client 真实枚举（handleTrackSubscribed 按此分流）
  Track: {
    Kind: { Audio: 'audio', Video: 'video' },
    Source: { Microphone: 'microphone', ScreenShare: 'screen_share', ScreenShareAudio: 'screen_share_audio' },
  },
  DisconnectReason: { CLIENT_INITIATED: 'CLIENT_INITIATED', UNKNOWN_REASON: 'UNKNOWN_REASON' },
  ExternalE2EEKeyProvider: class MockKeyProvider {},
}))

// 2.2.0 删旧线：@lib/nativeAudioProcessor 模块已删除，无需 mock。
vi.mock('@stores/ui/uiStore', () => ({
  useUIStore: { getState: () => ({ addToast: h.addToast, removeToast: vi.fn() }) },
}))
vi.mock('@stores/auth/authStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'u1', displayName: '我', username: 'me' } }) },
}))
vi.mock('@stores/server/serverStore', () => ({
  useServerStore: { getState: () => ({ info: { initialized: false } }) },
}))
vi.mock('@shared/api-core', () => ({
  getApiBase: () => 'http://localhost:8080',
  getVoiceToken: h.getVoiceToken,
  joinVoiceChannel: vi.fn(async () => ({})),
  leaveVoiceChannel: vi.fn(async () => ({})),
  getVoiceParticipants: vi.fn(async () => ({ data: [] })),
  getScreenshareStatus: vi.fn(async () => ({ data: { active: false } })),
  getSoundSettings: vi.fn(async () => ({ data: { enabled: false } })),
  fetchSoundFile: vi.fn(async () => new Blob()),
  startScreenshare: vi.fn(async () => ({})),
  stopScreenshare: vi.fn(async () => ({})),
}))

import { useVoiceStore } from '@stores/voice/voiceStore'

// —— 测试台：假轨道 / 假订阅事件 ——

/** 假远端音轨：attach() 返回真实 happy-dom audio 元素（volume 可读写） */
function makeAudioTrack(sid: string) {
  return {
    kind: 'audio',
    sid,
    attach: () => document.createElement('audio'),
    detach: vi.fn(),
    mediaStreamTrack: { stop: vi.fn() },
  } as any
}

/** 触发普通音轨订阅（普通麦克风轨：无 trackName、source=microphone） */
function subscribeRemoteAudio(sid: string, identity: string) {
  useVoiceStore.getState().handleTrackSubscribed(
    makeAudioTrack(sid),
    { trackName: undefined, source: 'microphone' } as any,
    { identity } as any,
  )
}

/** 取最近一次订阅生成的音频元素（happy-dom 挂到 body 的 lk-remote-audio） */
function lastRemoteEl(): HTMLAudioElement {
  const els = Array.from(document.body.querySelectorAll('audio.lk-remote-audio'))
  if (els.length === 0) throw new Error('没有已订阅的远端音频元素')
  return els[els.length - 1] as HTMLAudioElement
}

function remoteElsOf(identity: string): HTMLAudioElement[] {
  return Array.from(document.body.querySelectorAll('audio.lk-remote-audio'))
    .filter((el) => (el as HTMLElement).dataset.identity === identity) as HTMLAudioElement[]
}

// M7-2（task-56）：按人音量并入 rrt_voice_volumes_v2.users；旧键 rrt_user_volumes 仅用于迁移。
function readPersisted(): Record<string, number> {
  try {
    const v2 = JSON.parse(localStorage.getItem('rrt_voice_volumes_v2') || 'null')
    if (v2 && typeof v2 === 'object' && v2.users && typeof v2.users === 'object') return v2.users
    return {}
  } catch { return {} }
}

describe('voiceStore / 按人独立音量（A3）', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.useRealTimers()
  })

  afterEach(() => {
    // 清空闭包内 remoteAudioEls 并复位状态，避免跨用例串扰
    vi.useRealTimers()
    useVoiceStore.getState().leaveVoice()
    useVoiceStore.setState({ userVolumes: {}, spkVolume: 100, speakerMuted: false })
    localStorage.clear()
  })

  it('setUserVolume 立即应用到该说话人的元素，且不影响他人', () => {
    subscribeRemoteAudio('t-a', 'u2')
    subscribeRemoteAudio('t-b', 'u3')
    const elU2 = remoteElsOf('u2')[0]
    const elU3 = remoteElsOf('u3')[0]
    expect(elU2.volume).toBe(1)
    expect(elU3.volume).toBe(1)

    useVoiceStore.getState().setUserVolume('u2', 30)

    expect(useVoiceStore.getState().userVolumes['u2']).toBe(30)
    expect(elU2.volume).toBeCloseTo(0.3)
    expect(elU3.volume).toBe(1)
  })

  it('同一说话人多条音轨全部应用（remoteAudioEls 是数组，按 dataset.identity 过滤）', () => {
    subscribeRemoteAudio('t-a1', 'u2')
    subscribeRemoteAudio('t-a2', 'u2')
    subscribeRemoteAudio('t-b', 'u3')
    const elsU2 = remoteElsOf('u2')
    expect(elsU2.length).toBe(2)

    useVoiceStore.getState().setUserVolume('u2', 50)

    expect(elsU2[0].volume).toBeCloseTo(0.5)
    expect(elsU2[1].volume).toBeCloseTo(0.5)
    expect(remoteElsOf('u3')[0].volume).toBe(1)
  })

  it('持久化防抖：300ms 内不写 v2，到点写入最终值', () => {
    vi.useFakeTimers()
    subscribeRemoteAudio('t-a', 'u2')

    useVoiceStore.getState().setUserVolume('u2', 40)
    useVoiceStore.getState().setUserVolume('u2', 45)
    // 未到防抖期限：不落最终值
    expect(readPersisted()).toEqual({})
    expect(localStorage.getItem('rrt_voice_volumes_v2')).toBe(null)

    vi.advanceTimersByTime(299)
    expect(localStorage.getItem('rrt_voice_volumes_v2')).toBe(null)

    vi.advanceTimersByTime(1)
    expect(readPersisted()).toEqual({ u2: 45 })
    expect(JSON.parse(localStorage.getItem('rrt_voice_volumes_v2') || '{}').version).toBe(2)
  })

  it('resetUserVolume：元素音量恢复 100%，持久化键被清除', () => {
    vi.useFakeTimers()
    subscribeRemoteAudio('t-a', 'u2')
    const elU2 = remoteElsOf('u2')[0]

    useVoiceStore.getState().setUserVolume('u2', 25)
    expect(elU2.volume).toBeCloseTo(0.25)
    vi.advanceTimersByTime(300)
    expect(readPersisted()).toEqual({ u2: 25 })

    useVoiceStore.getState().resetUserVolume('u2')

    expect(useVoiceStore.getState().userVolumes['u2']).toBeUndefined()
    expect(elU2.volume).toBe(1)
    vi.advanceTimersByTime(300)
    expect(readPersisted()).toEqual({})
  })

  it('新订阅轨道继承已存按人音量', () => {
    useVoiceStore.getState().setUserVolume('u2', 40)

    subscribeRemoteAudio('t-new', 'u2')
    const el = lastRemoteEl()
    expect(el.dataset.identity).toBe('u2')
    expect(el.volume).toBeCloseTo(0.4)
  })

  it('toggleSpeaker 全局静音只改 el.muted，不覆盖按人音量（正交）', () => {
    subscribeRemoteAudio('t-a', 'u2')
    const el = remoteElsOf('u2')[0]
    useVoiceStore.getState().setUserVolume('u2', 30)
    expect(el.volume).toBeCloseTo(0.3)

    useVoiceStore.getState().toggleSpeaker()
    expect(el.muted).toBe(true)
    expect(el.volume).toBeCloseTo(0.3)

    useVoiceStore.getState().toggleSpeaker()
    expect(el.muted).toBe(false)
    expect(el.volume).toBeCloseTo(0.3)
  })

  it('setSpkVolume 与按人音量相乘合成（共用 el.volume，互不抹平）', () => {
    subscribeRemoteAudio('t-a', 'u2')
    subscribeRemoteAudio('t-b', 'u3')
    const elU2 = remoteElsOf('u2')[0]
    const elU3 = remoteElsOf('u3')[0]
    useVoiceStore.getState().setUserVolume('u2', 50)

    useVoiceStore.getState().setSpkVolume(50)
    expect(elU2.volume).toBeCloseTo(0.25) // 50% × 50%
    expect(elU3.volume).toBeCloseTo(0.5)  // 无自定义 → 只跟全局

    useVoiceStore.getState().setSpkVolume(100)
    expect(elU2.volume).toBeCloseTo(0.5)
    expect(elU3.volume).toBe(1)
  })

  it('越界值 clamp 到 0-100', () => {
    useVoiceStore.getState().setUserVolume('u2', 150)
    expect(useVoiceStore.getState().userVolumes['u2']).toBe(100)
    useVoiceStore.getState().setUserVolume('u2', -5)
    expect(useVoiceStore.getState().userVolumes['u2']).toBe(0)
  })

  it('全原生模式（rendererRoomSkipped）：setUserVolume 经 naeSetUserGain 下发且 identity 带 :voice-native 后缀', () => {
    // T-P42-03 台架实证：mixer 轨道 identity 是 {uid}:voice-native，裸 uid 精确匹配
    // affected=0（滑条不生效）。renderer 必须拼 VOICE_NATIVE_IDENTITY_SUFFIX 下发。
    // rendererRoomSkipped 是 store 模块级闭包标记，无法从测试面置位——用源码级断言
    // 钉住三处下发点（setUserVolume 经 nativeIdentity / toggleSpeaker / setSpkVolume）。
    // setUserVolume 走局部变量 nativeIdentity（= uid + SUFFIX），断言其赋值行；
    // toggleSpeaker/setSpkVolume 内联拼接，断言调用行。
    const { readFileSync } = require('node:fs') as typeof import('node:fs')
    const { join } = require('node:path') as typeof import('node:path')
    const src = readFileSync(
      join(process.cwd(), 'src/renderer/stores/voice/voiceStore.ts'),
      'utf8',
    )
    // nativeIdentity 赋值行存在且拼了后缀
    expect(src).toMatch(
      /const nativeIdentity = uid \+ VOICE_NATIVE_IDENTITY_SUFFIX/,
    )
    // 三处下发点全部带后缀（直接拼或经 nativeIdentity）
    const gainCalls = src.match(/naeSetUserGain\?\.\(([^)]*)\)/g) ?? []
    expect(gainCalls.length).toBe(2)
    const muteCalls = src.match(/naeSetUserMuted\?\.\(([^)]*)\)/g) ?? []
    expect(muteCalls.length).toBe(1)
    for (const call of [...gainCalls, ...muteCalls]) {
      // nativeIdentity 变量本身即 uid+SUFFIX——两种形态都视为带后缀
      expect(call.includes('VOICE_NATIVE_IDENTITY_SUFFIX') || call.includes('nativeIdentity')).toBe(true)
    }
  })

  it('启动时从 rrt_voice_volumes_v2.users 恢复（模块重新初始化）', async () => {
    localStorage.setItem('rrt_voice_volumes_v2', JSON.stringify({ version: 2, users: { u9: 25, bad: 'x', oob: 250 } }))
    vi.resetModules()
    const mod = await import('@stores/voice/voiceStore')
    const fresh = mod.useVoiceStore.getState()
    // 非法值被过滤，合法值恢复
    expect(fresh.userVolumes).toEqual({ u9: 25 })
    mod.useVoiceStore.getState().leaveVoice()
  })
})
