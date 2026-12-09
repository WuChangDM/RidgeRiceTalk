import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * A3/N29（DES-20261002-01 §3.3）：serverStore.refreshServerInfo 热刷新
 * 与 server_config_updated 事件辅助（防抖合并 / 事件识别）。
 */

vi.mock('@shared/api-core', () => ({
  getServerInfo: vi.fn(),
}))

import { useServerStore } from '@stores/server/serverStore'
import { getServerInfo } from '@shared/api-core'
import {
  createDebouncedRefresher,
  isServerConfigUpdated,
  WEB_VOICE_LOCKED_TEXT,
  SERVER_CONFIG_UPDATED_EVENT,
} from '../renderer/lib/configRefresh'

const mockGetServerInfo = vi.mocked(getServerInfo)

describe('serverStore.refreshServerInfo（A3/N29）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useServerStore.setState({ info: null, refreshing: false } as any)
  })

  it('成功（标准 { data } 包裹）→ 覆盖 info 并返回 true', async () => {
    useServerStore.setState({ info: { name: 'old', webVoiceEnabled: false } as any })
    mockGetServerInfo.mockResolvedValue({ data: { name: 'new', webVoiceEnabled: true } } as any)
    const ok = await useServerStore.getState().refreshServerInfo()
    expect(ok).toBe(true)
    expect(useServerStore.getState().info?.name).toBe('new')
    expect(useServerStore.getState().info?.webVoiceEnabled).toBe(true)
    expect(useServerStore.getState().refreshing).toBe(false)
  })

  it('成功（扁平结构）→ 同样覆盖 info', async () => {
    mockGetServerInfo.mockResolvedValue({ name: 'flat', webVoiceEnabled: true } as any)
    const ok = await useServerStore.getState().refreshServerInfo()
    expect(ok).toBe(true)
    expect(useServerStore.getState().info?.name).toBe('flat')
  })

  it('失败 → 静默保留旧值并返回 false（横幅/锁图标不闪烁）', async () => {
    useServerStore.setState({ info: { name: 'stale', webVoiceEnabled: false } as any })
    mockGetServerInfo.mockRejectedValue(new Error('network down'))
    const ok = await useServerStore.getState().refreshServerInfo()
    expect(ok).toBe(false)
    expect(useServerStore.getState().info?.name).toBe('stale')
    expect(useServerStore.getState().refreshing).toBe(false)
  })

  it('响应形状异常（非对象）→ 保留旧值', async () => {
    useServerStore.setState({ info: { name: 'keep' } as any })
    mockGetServerInfo.mockResolvedValue(null as any)
    const ok = await useServerStore.getState().refreshServerInfo()
    expect(ok).toBe(false)
    expect(useServerStore.getState().info?.name).toBe('keep')
  })

  it('并发去重：上一轮未结束时再次调用直接返回 false', async () => {
    let release!: (v: any) => void
    mockGetServerInfo.mockImplementation(() => new Promise((resolve) => { release = resolve as any }))
    const first = useServerStore.getState().refreshServerInfo()
    const second = await useServerStore.getState().refreshServerInfo()
    expect(second).toBe(false)
    release({ data: { name: 'late' } })
    expect(await first).toBe(true)
    expect(useServerStore.getState().info?.name).toBe('late')
    expect(useServerStore.getState().refreshing).toBe(false)
  })
})

describe('createDebouncedRefresher（A3/N29 防抖合并）', () => {
  it('500ms 窗口内多次触发只执行一次', async () => {
    vi.useFakeTimers()
    let calls = 0
    const r = createDebouncedRefresher(() => { calls++ }, 500)
    r.trigger()
    r.trigger()
    await vi.advanceTimersByTimeAsync(300)
    r.trigger() // 窗口内再次触发 → 重新计时
    await vi.advanceTimersByTimeAsync(200)
    expect(calls).toBe(0) // 重置后 500ms 未满
    await vi.advanceTimersByTimeAsync(300)
    expect(calls).toBe(1)
    r.cancel()
  })

  it('cancel 后不再执行', async () => {
    vi.useFakeTimers()
    let calls = 0
    const r = createDebouncedRefresher(() => { calls++ }, 500)
    r.trigger()
    r.cancel()
    await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toBe(0)
  })

  it('窗口过后再次触发可再次执行', async () => {
    vi.useFakeTimers()
    let calls = 0
    const r = createDebouncedRefresher(() => { calls++ }, 500)
    r.trigger()
    await vi.advanceTimersByTimeAsync(500)
    r.trigger()
    await vi.advanceTimersByTimeAsync(500)
    expect(calls).toBe(2)
  })
})

describe('isServerConfigUpdated（A3/N29 事件识别）', () => {
  it('识别服务端广播形状 { type: server_config_updated, payload: { keys } }', () => {
    expect(isServerConfigUpdated({ type: SERVER_CONFIG_UPDATED_EVENT, payload: { keys: ['webVoiceEnabled'] } })).toBe(true)
  })

  it('非该事件返回 false（白名单分发兜底）', () => {
    expect(isServerConfigUpdated({ type: 'message', payload: {} })).toBe(false)
    expect(isServerConfigUpdated(null)).toBe(false)
    expect(isServerConfigUpdated('server_config_updated')).toBe(false)
    expect(isServerConfigUpdated(undefined)).toBe(false)
  })
})

describe('WEB_VOICE_LOCKED_TEXT（N29 文案契约）', () => {
  it('不再含「Web」误导词，且指引管理后台路径', () => {
    expect(WEB_VOICE_LOCKED_TEXT).not.toContain('Web')
    expect(WEB_VOICE_LOCKED_TEXT).toContain('管理员')
    expect(WEB_VOICE_LOCKED_TEXT).toContain('网络配置')
  })
})
