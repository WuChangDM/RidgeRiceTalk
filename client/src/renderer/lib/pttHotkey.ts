// U11（DES-20261002-01 §5 C 档）PTT（按键说话）键位：录制归一化 / 展示格式化 / 冲突检测。
//
// 键位存储格式：`修饰键（Ctrl<Alt<Shift<Meta 固定序）+ 物理键 code`，如
//   'Ctrl+Alt+KeyV'、'F5'、'Backquote'。
// 用 KeyboardEvent.code（物理键位）而非 key（字符），避免输入法/大小写影响；
// 主进程 before-input-event 的 input.code 与该格式直接可比。
//
// 生效链路（一期范围：窗口聚焦时）：
//   渲染层 setPttHotkey(hotkey) → 主进程记录 → webContents 'before-input-event'
//   匹配 keyDown/keyUp → preventDefault + send('ptt-key', {phase, code})
//   → 渲染层 onPttKey → voiceStore.setPttPressed（开麦/闭麦）。
//   系统级全局 PTT（窗口失焦可用）受 Windows RegisterHotKey 无 keyup 事件限制，不做。

/** 与主进程 globalShortcut 注册的既有快捷键冲突的保留键位（见 main.ts registerShortcut）。 */
export const PTT_RESERVED_HOTKEYS: { hotkey: string; label: string }[] = [
  { hotkey: 'Ctrl+Shift+KeyM', label: '切换麦克风静音（Ctrl+Shift+M）' },
  { hotkey: 'Ctrl+Shift+KeyS', label: '切换扬声器静音（Ctrl+Shift+S）' },
]

interface HotkeyEventInput {
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
  code: string
  key: string
}

/** 纯修饰键的 code 集合：按下这些键不算完成录制。 */
const MODIFIER_CODES = new Set([
  'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight',
  'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight',
])

/**
 * 把一次 keydown 归一化为键位串；不构成有效键位（纯修饰键 / 无主键）返回 null。
 * 修饰键顺序固定 Ctrl+Alt+Shift+Meta，主键放末尾。
 */
export function normalizeHotkey(e: HotkeyEventInput): string | null {
  if (!e.code || MODIFIER_CODES.has(e.code)) return null
  const parts: string[] = []
  if (e.ctrlKey) parts.push('Ctrl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  if (e.metaKey) parts.push('Meta')
  parts.push(e.code)
  return parts.join('+')
}

/** 单个物理键 code → 人类可读名（KeyP→P、Digit1→1、F5→F5，其余原样）。 */
function codeToLabel(code: string): string {
  if (code.startsWith('Key')) return code.slice(3)
  if (code.startsWith('Digit')) return code.slice(5)
  return code
}

/** 键位串 → UI 展示文本（'Ctrl+Alt+KeyV' → 'Ctrl + Alt + V'）。 */
export function formatHotkey(hotkey: string): string {
  if (!hotkey) return ''
  return hotkey
    .split('+')
    .map((p) => codeToLabel(p))
    .join(' + ')
}

/** 与既有全局快捷键冲突检测：命中返回冲突项（含友好名），无冲突返回 null。 */
export function findReservedConflict(hotkey: string): { hotkey: string; label: string } | null {
  return PTT_RESERVED_HOTKEYS.find((r) => r.hotkey === hotkey) || null
}
