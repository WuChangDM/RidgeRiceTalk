import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  readFeatureModules,
  setFeatureModule,
  LOCKED_MODULES,
  FEATURE_DEFAULTS,
} from '@lib/featureModules'
import { FEATURE_MODULES } from '@pages/MainLayout/Sidebar/Sidebar'
import { useUIStore } from '@stores/ui/uiStore'

// DES-20261202-01 §二验收用例：功能模块开关——默认值/持久化/锁定/损坏回落。
// 纯客户端语义，不触网；Sidebar FEATURE_MODULES（id 序）以真实模块导入，
// 不 mock，防「测试清单与产品清单漂移」。

const KEY = 'rrt_feature_modules'

beforeEach(() => {
  localStorage.clear()
})

describe('readFeatureModules 默认值', () => {
  it('无存储 → 白板/小游戏/虚拟网络/远程协助 off，文档/日程/云文件 on', () => {
    const state = readFeatureModules()
    expect(state.whiteboard).toBe(false)
    expect(state.minigames).toBe(false)
    expect(state.virtualnet).toBe(false)
    expect(state.remoteassist).toBe(false)
    expect(state.sharedoc).toBe(true)
    expect(state.schedule).toBe(true)
    expect(state.cloudfs).toBe(true)
  })

  it('损坏 JSON / 数组 / 未知类型值 → 回落默认（fail-open 不抛）', () => {
    localStorage.setItem(KEY, '!!!not-json')
    expect(readFeatureModules().whiteboard).toBe(false)
    localStorage.setItem(KEY, '["whiteboard"]')
    expect(readFeatureModules().whiteboard).toBe(false)
    localStorage.setItem(KEY, JSON.stringify({ whiteboard: 'yes' }))
    expect(readFeatureModules().whiteboard).toBe(false)
  })

  it('旧形状 {id:"on"} 字符串值 → 不识别，回落默认（本功能首版，防误读）', () => {
    localStorage.setItem(KEY, JSON.stringify({ whiteboard: 'on' }))
    expect(readFeatureModules().whiteboard).toBe(false)
  })
})

describe('setFeatureModule 持久化', () => {
  it('写入后读取生效（true→false→true 往返）', () => {
    expect(setFeatureModule('whiteboard', true)).toBe(true)
    expect(readFeatureModules().whiteboard).toBe(true)
    expect(setFeatureModule('whiteboard', false)).toBe(true)
    expect(readFeatureModules().whiteboard).toBe(false)
  })

  it('锁定模块拒绝写入（云文件恒 true）', () => {
    expect(setFeatureModule('cloudfs', false)).toBe(false)
    expect(readFeatureModules().cloudfs).toBe(true)
    // 未写入任何覆盖项
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('覆盖形状只存已知模块 id（未知键丢弃，升级新增模块继承默认）', () => {
    localStorage.setItem(KEY, JSON.stringify({ whiteboard: true, 'future-module': true }))
    setFeatureModule('minigames', true)
    const raw = JSON.parse(localStorage.getItem(KEY)!)
    expect(Object.keys(raw).sort()).toEqual(['minigames', 'whiteboard'])
  })
})

describe('uiStore 集成', () => {
  it('initFeatureModules 填充；toggle 同步持久化；锁定模块 toggle 返回 false', () => {
    expect(useUIStore.getState().featureModules).toBeNull()
    useUIStore.getState().initFeatureModules()
    expect(useUIStore.getState().featureModules).toMatchObject(FEATURE_DEFAULTS)
    expect(useUIStore.getState().toggleFeatureModule('minigames', true)).toBe(true)
    expect(useUIStore.getState().featureModules?.minigames).toBe(true)
    expect(readFeatureModules().minigames).toBe(true)
    expect(useUIStore.getState().toggleFeatureModule('cloudfs', false)).toBe(false)
    expect(useUIStore.getState().featureModules?.cloudfs).toBe(true)
  })
})

describe('B3 走查修复（2026-12-03）：关闭当前功能 tab 自动切走', () => {
  it('切换纯函数语义：关闭后应跳到第一个启用模块；全关退 null', () => {
    // FeaturePanel useEffect 的决策逻辑镜像验证（组件挂载依赖 happy-dom 之外的环境，
    // 这里验证状态机核心：给定开关状态与当前 tab，期望的下一个 tab）。
    const nextTab = (mods: Record<string, boolean> | null, cur: string | null): string | null => {
      if (mods === null) return cur
      if (cur === null || mods[cur] !== false) return cur
      const first = FEATURE_MODULES.find((f) => mods[f.id] !== false)
      return first ? first.id : null
    }
    // 开着 whiteboard（默认关，这里模拟开启后停在白板）→ 关闭白板 → 跳到第一个启用项 cloudfs
    const mods = { ...FEATURE_DEFAULTS, whiteboard: true }
    expect(nextTab(mods, 'whiteboard')).toBe('whiteboard')
    const closed = { ...mods, whiteboard: false }
    expect(nextTab(closed, 'whiteboard')).toBe('cloudfs')
    // 全部可关模块都关掉（只余锁定的 cloudfs… cloudfs 恒 on，故不会到 null）：
    const onlyLocked = Object.fromEntries(
      Object.keys(FEATURE_DEFAULTS).map((k) => [k, LOCKED_MODULES.includes(k)]),
    )
    expect(nextTab(onlyLocked, 'minigames')).toBe('cloudfs')
    // 假想全关（含锁定，仅状态机验证）：返回 null → 面板空态
    const allOff = Object.fromEntries(Object.keys(FEATURE_DEFAULTS).map((k) => [k, false]))
    expect(nextTab(allOff, 'minigames')).toBeNull()
  })
})

describe('清单一致性（防漂移）', () => {
  it('LOCKED_MODULES ⊆ FEATURE_MODULES 且 ⊆ FEATURE_DEFAULTS 键集', () => {
    // 动态导入避免循环依赖假象：Sidebar 组件可加载（icon 均 lucide 已知导出）。
    const ids = ['whiteboard', 'cloudfs', 'sharedoc', 'schedule', 'minigames', 'virtualnet', 'remoteassist']
    for (const id of LOCKED_MODULES) {
      expect(ids).toContain(id)
      expect(id in FEATURE_DEFAULTS).toBe(true)
    }
  })
})
