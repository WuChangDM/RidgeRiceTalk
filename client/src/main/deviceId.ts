// task-133：安装级稳定设备标识（deviceId）。
//
// 用途：随 login / refresh 请求上报，服务端（task-131）按 (user, deviceId) upsert 会话行，
// 同一台机器重复登录 / token 轮换不会在「登录设备」列表里多出一行。
//
// 存储：`<userData>/device-id` 纯文本（绿色版 portableData.ts 已把 userData 指到 exe 同级
// data/ 目录，因此自然落在便携数据目录）。**不放 localStorage**：清理缓存/换渲染进程
// 存储都不应改变「设备身份」。
//
// 语义边界（写进注释避免误用）：
// - 同一台机器重装客户端、手工删除 data/device-id、或换便携目录 → 视为新设备（可接受）；
// - 文件损坏/不合法 → 重新生成并覆盖（旧值无法归属任何会话，无保留价值）；
// - 生成失败（极端：crypto 不可用）→ 回退内存态随机串，本次运行可用但不持久化。

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const DEVICE_ID_FILE = 'device-id'
/** 与服务端 auth 侧 maxDeviceIDLen 对齐（server/internal/auth/service.go:345） */
export const DEVICE_ID_MAX_LEN = 64

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** UUIDv4 形态校验（服务端只 trim/截断，不校验格式；客户端自行保证可读性）。 */
export function isValidDeviceId(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim())
}

export interface DeviceIdStore {
  read(): string | null
  write(id: string): void
}

/** 基于目录的文件存储（同步 IO：只在启动/首次请求时各一次，量极小）。 */
export function createFileDeviceIdStore(dir: string): DeviceIdStore {
  const file = path.join(dir, DEVICE_ID_FILE)
  return {
    read() {
      try {
        return fs.readFileSync(file, 'utf8')
      } catch {
        return null
      }
    },
    write(id: string) {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(file, id, 'utf8')
    },
  }
}

export interface DeviceIdProvider {
  /** 取安装级 deviceId；并发调用共享同一次读取/生成（promise 只建一次）。 */
  get(): Promise<string>
}

/**
 * 创建 provider：首次 `get()` 读文件 → 合法则复用，否则生成 UUIDv4 并落盘。
 * 读取/写入异常均不抛出（设备标识是锦上添花，不能阻断登录）。
 */
export function createDeviceIdProvider(
  store: DeviceIdStore,
  generate: () => string = () => randomUUID(),
): DeviceIdProvider {
  let pending: Promise<string> | null = null
  const load = async (): Promise<string> => {
    let raw: string | null = null
    try {
      raw = store.read()
    } catch {
      raw = null
    }
    if (isValidDeviceId(raw)) return raw.trim()
    const id = generate()
    try {
      store.write(id)
    } catch (err) {
      console.warn('[deviceId] 写入 device-id 失败，本次运行使用内存态标识:', err)
    }
    return id
  }
  return {
    get() {
      if (!pending) {
        pending = load().catch(() => generate())
      }
      return pending
    },
  }
}
