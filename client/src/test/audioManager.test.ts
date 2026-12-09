import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import {
  AUDIO_EVENTS_STORAGE_KEY,
  AUDIO_SETTINGS_STORAGE_KEY,
  getActiveGameAudioVoices,
  getGameAudioBufferCount,
  getGameAudioEvent,
  getGameAudioSettings,
  isGameAudioEventEnabled,
  listGameAudioEvents,
  playGameAudio,
  preloadGameAudioEvent,
  resetGameAudioForTest,
  setGameAudioEventEnabled,
  setGameAudioGroupVolume,
  setGameAudioMasterVolume,
  setGameAudioMuted,
  subscribeGameAudioSettings,
} from '@lib/audioManager'

/** 最小 WebAudio 假实现：只覆盖内核用到的 API，记录创建次数供断言。 */
class FakeAudioContext {
  state: AudioContextState = 'running'
  destination = { connect: () => undefined } as unknown as AudioDestinationNode
  createdSources = 0
  createdGains: Array<{ gain: { value: number }; connect: () => void }> = []
  resume = vi.fn(async () => undefined)
  createGain() {
    const node = { gain: { value: 1 }, connect: () => undefined }
    this.createdGains.push(node)
    return node as unknown as GainNode
  }
  createBufferSource() {
    this.createdSources += 1
    return {
      buffer: null as AudioBuffer | null,
      playbackRate: { value: 1 },
      connect: () => undefined,
      start: vi.fn(),
      stop: vi.fn(),
      onended: null as (() => void) | null,
    } as unknown as AudioBufferSourceNode
  }
  decodeAudioData = vi.fn(async () => ({ duration: 0.1 }) as AudioBuffer)
}

let lastContext: FakeAudioContext | null = null

function installContext(): FakeAudioContext {
  const context = new FakeAudioContext()
  lastContext = context
  ;(window as unknown as { AudioContext: unknown }).AudioContext = function () {
    return context
  }
  return context
}

function removeContext(): void {
  delete (window as unknown as { AudioContext?: unknown }).AudioContext
}

describe('audioManager（task-78 音效内核）', () => {
  beforeEach(() => {
    localStorage.clear()
    resetGameAudioForTest()
    vi.restoreAllMocks()
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(16) })))
  })

  afterEach(() => {
    removeContext()
    resetGameAudioForTest()
    vi.unstubAllGlobals()
  })

  it('预加载：解码成功后缓存 AudioBuffer，重复预加载不重复请求', async () => {
    installContext()
    const buffer = await preloadGameAudioEvent('ui.click')
    expect(buffer).not.toBeNull()
    expect(getGameAudioBufferCount()).toBe(1)
    const fetchCalls = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length
    await preloadGameAudioEvent('ui.click')
    expect((globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(fetchCalls)
  })

  it('播放：创建 source 并按 master × group × 事件基准音量计算增益', async () => {
    const context = installContext()
    const event = getGameAudioEvent('ui.click')
    expect(event).toBeTruthy()
    setGameAudioMasterVolume(50)
    setGameAudioGroupVolume('ui', 40)
    const played = await playGameAudio('ui.click')
    expect(played).toBe(true)
    expect(context.createdSources).toBe(1)
    expect(getActiveGameAudioVoices()).toBe(1)
    const expected = (50 / 100) * (40 / 100) * ((event?.volume ?? 100) / 100)
    const perVoiceGain = context.createdGains[context.createdGains.length - 1].gain.value
    expect(perVoiceGain).toBeCloseTo(expected, 5)
  })

  it('静音：不发声且不创建 source', async () => {
    const context = installContext()
    setGameAudioMuted(true)
    const played = await playGameAudio('xq.move')
    expect(played).toBe(false)
    expect(context.createdSources).toBe(0)
  })

  it('去重：同一事件 200ms 内只播一次', async () => {
    const context = installContext()
    const first = await playGameAudio('riichi.discard')
    const second = await playGameAudio('riichi.discard')
    expect(first).toBe(true)
    expect(second).toBe(false)
    expect(context.createdSources).toBe(1)
  })

  it('未知事件与缺失文件不抛错（静默降级）', async () => {
    installContext()
    await expect(playGameAudio('nope.nope')).resolves.toBe(false)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    setGameAudioEventEnabled('ui.click', false)
    await expect(playGameAudio('ui.click')).resolves.toBe(false)
    removeContext()
    await expect(playGameAudio('xq.move')).resolves.toBe(false)
    expect(warn).toBeDefined()
  })

  it('无 AudioContext 环境：play 静默返回 false，不抛异常', async () => {
    removeContext()
    await expect(playGameAudio('xq.check')).resolves.toBe(false)
  })

  it('设置：音量/分组/静音持久化到 localStorage 并通知订阅方', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeGameAudioSettings(listener)
    setGameAudioMasterVolume(35)
    setGameAudioGroupVolume('table', 25)
    setGameAudioMuted(true)
    expect(getGameAudioSettings()).toMatchObject({ master: 35, muted: true, groups: { table: 25 } })
    const stored = JSON.parse(localStorage.getItem(AUDIO_SETTINGS_STORAGE_KEY) ?? '{}')
    expect(stored.master).toBe(35)
    expect(stored.groups.table).toBe(25)
    expect(listener).toHaveBeenCalled()
    unsubscribe()
  })

  it('逐事件开关：默认值来自 manifest.defaultOn，可覆盖并持久化', () => {
    const events = listGameAudioEvents()
    expect(events.length).toBeGreaterThan(30)
    const scoreEvent = events.find((event) => event.key === 'riichi.score')
    expect(scoreEvent?.defaultOn).toBe(false)
    expect(isGameAudioEventEnabled('riichi.score')).toBe(false)
    setGameAudioEventEnabled('riichi.score', true)
    expect(isGameAudioEventEnabled('riichi.score')).toBe(true)
    expect(JSON.parse(localStorage.getItem(AUDIO_EVENTS_STORAGE_KEY) ?? '{}')).toMatchObject({ 'riichi.score': true })
  })
})
