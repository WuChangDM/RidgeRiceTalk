// task-133：安装级 deviceId provider 单测。
// 覆盖：首次生成并落盘、已有合法值复用、损坏值重建、并发只生成一次、写盘失败仍可用。
import { describe, expect, it, vi } from 'vitest'
import {
  createDeviceIdProvider,
  isValidDeviceId,
  type DeviceIdStore,
} from '../main/deviceId'

const VALID = '11111111-2222-4333-8444-555555555555'

function memoryStore(initial: string | null = null, failWrite = false): DeviceIdStore & { value: string | null; writes: number } {
  const store = {
    value: initial,
    writes: 0,
    read: () => store.value,
    write: (id: string) => {
      if (failWrite) throw new Error('EACCES: 无法写入 device-id')
      store.writes += 1
      store.value = id
    },
  }
  return store
}

describe('deviceId provider（task-133）', () => {
  it('isValidDeviceId：只接受 UUID 形态', () => {
    expect(isValidDeviceId(VALID)).toBe(true)
    expect(isValidDeviceId(` ${VALID} `)).toBe(true)
    expect(isValidDeviceId('not-a-uuid')).toBe(false)
    expect(isValidDeviceId('')).toBe(false)
    expect(isValidDeviceId(null)).toBe(false)
    expect(isValidDeviceId(undefined)).toBe(false)
  })

  it('首次调用生成并落盘，后续调用复用同一值', async () => {
    const store = memoryStore(null)
    const gen = vi.fn(() => VALID)
    const provider = createDeviceIdProvider(store, gen)
    expect(await provider.get()).toBe(VALID)
    expect(await provider.get()).toBe(VALID)
    expect(gen).toHaveBeenCalledTimes(1)
    expect(store.value).toBe(VALID)
    expect(store.writes).toBe(1)
  })

  it('已有合法 device-id 时直接复用、不重新生成', async () => {
    const store = memoryStore(VALID)
    const gen = vi.fn(() => '99999999-9999-4999-8999-999999999999')
    const provider = createDeviceIdProvider(store, gen)
    expect(await provider.get()).toBe(VALID)
    expect(gen).not.toHaveBeenCalled()
    expect(store.writes).toBe(0)
  })

  it('文件损坏/非 UUID → 重新生成并覆盖', async () => {
    const store = memoryStore('{corrupted')
    const provider = createDeviceIdProvider(store, () => VALID)
    expect(await provider.get()).toBe(VALID)
    expect(store.value).toBe(VALID)
    expect(store.writes).toBe(1)
  })

  it('并发调用只生成一次（promise 共享）', async () => {
    const store = memoryStore(null)
    const gen = vi.fn(() => VALID)
    const provider = createDeviceIdProvider(store, gen)
    const [a, b, c] = await Promise.all([provider.get(), provider.get(), provider.get()])
    expect(a).toBe(VALID)
    expect(b).toBe(VALID)
    expect(c).toBe(VALID)
    expect(gen).toHaveBeenCalledTimes(1)
    expect(store.writes).toBe(1)
  })

  it('写盘失败不抛错：本次运行用内存态标识', async () => {
    const store = memoryStore(null, true)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const provider = createDeviceIdProvider(store, () => VALID)
    await expect(provider.get()).resolves.toBe(VALID)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
