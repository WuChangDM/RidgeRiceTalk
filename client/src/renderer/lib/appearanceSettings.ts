// U7（DES-20261002-01 §5 C 档）界面外观设置：缩放 / 聊天字号 / 消息密度。
// 持久化沿用既有「按域建键 + localStorage + 变更即广播」惯例
// （对齐 notificationPolicy 的 rrt_settings_notify / T4 模式），键名 rrt_settings_appearance。
//
// 生效链路：
//   * 缩放：渲染层经 IPC set-zoom-factor → 主进程 webContents.setZoomFactor
//     （Electron 35 中 webFrame 属渲染进程模块，本项目渲染层零 electron 直连惯例，
//      统一走 preload 桥；启动恢复由主进程 did-finish-load 读同一 localStorage 键完成，
//      与 rrt_settings_system 的 refreshSystemSettings 同型）。
//   * 聊天字号：CSS 变量 --chat-font-size（styles.css .message-bubble 消费），即时生效。
//   * 消息密度：根元素 class density-compact（styles.css 定义紧凑档行距/内边距），即时生效。

export type ZoomLevel = 0.8 | 0.9 | 1 | 1.1 | 1.25
export type ChatFontSize = 12 | 14 | 16 | 18
export type MessageDensity = 'comfortable' | 'compact'

export interface AppearanceSettings {
  zoom: ZoomLevel
  chatFontSize: ChatFontSize
  density: MessageDensity
}

export const APPEARANCE_SETTINGS_KEY = 'rrt_settings_appearance'
export const APPEARANCE_SETTINGS_CHANGED_EVENT = 'rrt-appearance-settings-changed'

export const ZOOM_LEVELS: { value: ZoomLevel; label: string }[] = [
  { value: 0.8, label: '80%' },
  { value: 0.9, label: '90%' },
  { value: 1, label: '100%（默认）' },
  { value: 1.1, label: '110%' },
  { value: 1.25, label: '125%' },
]

export const CHAT_FONT_SIZES: { value: ChatFontSize; label: string }[] = [
  { value: 12, label: '12px（小）' },
  { value: 14, label: '14px（默认）' },
  { value: 16, label: '16px（大）' },
  { value: 18, label: '18px（特大）' },
]

export const MESSAGE_DENSITIES: { value: MessageDensity; label: string }[] = [
  { value: 'comfortable', label: '舒适（默认）' },
  { value: 'compact', label: '紧凑' },
]

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  zoom: 1,
  chatFontSize: 14,
  density: 'comfortable',
}

const ZOOM_SET = new Set([0.8, 0.9, 1, 1.1, 1.25])
const FONT_SET = new Set([12, 14, 16, 18])

/** 从 localStorage 读取并容错归一化（非法值回落默认，与 voiceStore 的恢复惯例一致）。 */
export function loadAppearanceSettings(): AppearanceSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(APPEARANCE_SETTINGS_KEY) || '{}')
    return {
      zoom: ZOOM_SET.has(raw.zoom) ? raw.zoom : DEFAULT_APPEARANCE.zoom,
      chatFontSize: FONT_SET.has(raw.chatFontSize) ? raw.chatFontSize : DEFAULT_APPEARANCE.chatFontSize,
      density: raw.density === 'compact' ? 'compact' : 'comfortable',
    }
  } catch {
    return { ...DEFAULT_APPEARANCE }
  }
}

/** 合并写回 localStorage 并广播（多订阅方即时同步，模式对齐 NOTIFY_SETTINGS_CHANGED_EVENT）。 */
export function saveAppearanceSettings(patch: Partial<AppearanceSettings>): AppearanceSettings {
  const next = { ...loadAppearanceSettings(), ...patch }
  try {
    localStorage.setItem(APPEARANCE_SETTINGS_KEY, JSON.stringify(next))
  } catch {}
  window.dispatchEvent(new CustomEvent(APPEARANCE_SETTINGS_CHANGED_EVENT, { detail: next }))
  return next
}

/**
 * 把外观设置应用到当前文档：
 *   * 字号 → html 根元素 --chat-font-size 变量；
 *   * 密度 → html 根元素 density-compact class（styles.css 消费）；
 *   * 缩放 → IPC set-zoom-factor（非 Electron 环境[测试台]静默跳过）。
 * App 启动与设置变更时都调它，保证单一应用路径。
 */
export function applyAppearanceSettings(settings: AppearanceSettings): void {
  const root = document.documentElement
  root.style.setProperty('--chat-font-size', `${settings.chatFontSize}px`)
  root.classList.toggle('density-compact', settings.density === 'compact')
  try {
    window.electronAPI?.setZoomFactor?.(settings.zoom)
  } catch {}
}
