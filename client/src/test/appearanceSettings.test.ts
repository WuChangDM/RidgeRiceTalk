import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  loadAppearanceSettings, saveAppearanceSettings, applyAppearanceSettings,
  DEFAULT_APPEARANCE, APPEARANCE_SETTINGS_KEY,
  type AppearanceSettings,
} from '@lib/appearanceSettings'

// U7 界面外观设置：持久化容错、变更广播、应用副作用
// （CSS 变量 --chat-font-size / 根元素 density-compact class / IPC set-zoom-factor）。

function setElectronApi(api: Record<string, unknown> | undefined) {
  ;(window as any).electronAPI = api
}

describe('appearanceSettings / loadAppearanceSettings', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('无存档时返回默认（100% / 14px / 舒适）', () => {
    expect(loadAppearanceSettings()).toEqual(DEFAULT_APPEARANCE)
  })

  it('合法存档原样恢复', () => {
    const saved: AppearanceSettings = { zoom: 1.25, chatFontSize: 18, density: 'compact' }
    localStorage.setItem(APPEARANCE_SETTINGS_KEY, JSON.stringify(saved))
    expect(loadAppearanceSettings()).toEqual(saved)
  })

  it('脏数据逐字段容错回落默认', () => {
    localStorage.setItem(APPEARANCE_SETTINGS_KEY, JSON.stringify({ zoom: 99, chatFontSize: 'big', density: 'cozy' }))
    expect(loadAppearanceSettings()).toEqual(DEFAULT_APPEARANCE)
  })

  it('JSON 损坏时回落默认不抛错', () => {
    localStorage.setItem(APPEARANCE_SETTINGS_KEY, '{oops')
    expect(loadAppearanceSettings()).toEqual(DEFAULT_APPEARANCE)
  })
})

describe('appearanceSettings / saveAppearanceSettings', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('合并写回 localStorage 并广播变更事件', () => {
    const listener = vi.fn()
    window.addEventListener('rrt-appearance-settings-changed', listener)
    const next = saveAppearanceSettings({ chatFontSize: 16 })
    expect(next.chatFontSize).toBe(16)
    expect(next.zoom).toBe(1) // 未指定的字段保持默认
    expect(JSON.parse(localStorage.getItem(APPEARANCE_SETTINGS_KEY)!)).toEqual(next)
    expect(listener).toHaveBeenCalledTimes(1)
    expect((listener.mock.calls[0][0] as CustomEvent).detail).toEqual(next)
    window.removeEventListener('rrt-appearance-settings-changed', listener)
  })
})

describe('appearanceSettings / applyAppearanceSettings', () => {
  afterEach(() => {
    setElectronApi(undefined)
    document.documentElement.className = ''
    document.documentElement.style.removeProperty('--chat-font-size')
  })

  it('字号写 CSS 变量、密度挂根 class、缩放走 IPC', () => {
    const setZoomFactor = vi.fn(async () => ({ ok: true }))
    setElectronApi({ setZoomFactor })

    applyAppearanceSettings({ zoom: 0.9, chatFontSize: 12, density: 'compact' })

    expect(document.documentElement.style.getPropertyValue('--chat-font-size')).toBe('12px')
    expect(document.documentElement.classList.contains('density-compact')).toBe(true)
    expect(setZoomFactor).toHaveBeenCalledWith(0.9)
  })

  it('舒适密度移除 compact class；非 Electron 环境不抛错', () => {
    document.documentElement.classList.add('density-compact')
    setElectronApi(undefined)

    applyAppearanceSettings({ zoom: 1, chatFontSize: 14, density: 'comfortable' })

    expect(document.documentElement.classList.contains('density-compact')).toBe(false)
    expect(document.documentElement.style.getPropertyValue('--chat-font-size')).toBe('14px')
  })
})
