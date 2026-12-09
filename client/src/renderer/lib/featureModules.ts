/**
 * 功能模块开关（DES-20261202-01 §二）：用户可自选启用的功能面。
 *
 * - 持久化：localStorage `rrt_feature_modules`（{id:'on'|'off'}），与
 *   `rrt_settings_voice`/`rrt.gameAudio.settings` 同前缀惯例；
 * - 默认值：白板/小游戏/虚拟局域网/远程协助 **默认 off**（用户 2026-12-02 指令），
 *   文档/日程默认 on（可选功能），云文件**锁定 on**（基础能力，不可关闭）；
 * - 生效语义：纯客户端 UI 开关——侧栏隐藏未启用模块入口、FeaturePanel 对未启用
 *   tab 渲染提示页（防状态直入）。不做服务端模块禁用联动，主进程行为不变。
 * - 键序稳定：FEATURE_MODULES 数组序即设置页展示序（写入与读取都按此遍历，
 *   localStorage 只存显式覆盖项——升级新增模块自动继承默认值，不残留旧形状）。
 */
import { FEATURE_MODULES } from '@pages/MainLayout/Sidebar/Sidebar'

export type FeatureModuleId = string

const STORAGE_KEY = 'rrt_feature_modules'

/** 不可关闭的基础模块（用户指令：云文件除外）。 */
export const LOCKED_MODULES: FeatureModuleId[] = ['cloudfs']

/** 各模块默认开关（未持久化覆盖项时的取值）。 */
export const FEATURE_DEFAULTS: Record<FeatureModuleId, boolean> = {
  whiteboard: false,
  cloudfs: true,
  sharedoc: true,
  schedule: true,
  minigames: false,
  virtualnet: false,
  remoteassist: false,
}

function readOverrides(): Partial<Record<FeatureModuleId, boolean>> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Partial<Record<FeatureModuleId, boolean>> = {}
    for (const id of FEATURE_MODULES.map((m) => m.id)) {
      const v = (parsed as Record<string, unknown>)[id]
      if (typeof v === 'boolean') out[id] = v
    }
    return out
  } catch {
    return {} // 损坏即回落默认（fail-open，不阻塞 UI）
  }
}

/** 读当前全量开关状态（默认 ∪ 覆盖项；锁定模块恒 true）。 */
export function readFeatureModules(): Record<FeatureModuleId, boolean> {
  const overrides = readOverrides()
  const state: Record<FeatureModuleId, boolean> = {}
  for (const id of FEATURE_MODULES.map((m) => m.id)) {
    state[id] = LOCKED_MODULES.includes(id)
      ? true
      : overrides[id] ?? FEATURE_DEFAULTS[id] ?? true
  }
  return state
}

/** 单模块切换（锁定模块拒绝）。写入时带出全量覆盖项，保证形状稳定。 */
export function setFeatureModule(id: FeatureModuleId, enabled: boolean): boolean {
  if (LOCKED_MODULES.includes(id)) return false
  const overrides = readOverrides()
  overrides[id] = enabled
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides))
    return true
  } catch {
    return false // 存储满/禁用：不生效但不上抛（UI 层按返回值提示）
  }
}
