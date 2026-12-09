import { describe, it, expect } from 'vitest'
import { normalizeHotkey, formatHotkey, findReservedConflict, PTT_RESERVED_HOTKEYS } from '@lib/pttHotkey'

// U11 PTT 键位：归一化 / 展示格式化 / 保留键冲突检测（@lib/pttHotkey 纯逻辑）。

const ev = (over: Partial<KeyboardEvent>) =>
  ({ ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, code: '', key: '', ...over }) as KeyboardEvent

describe('pttHotkey / normalizeHotkey', () => {
  it('组合键按 Ctrl+Alt+Shift+Meta 固定序归一化，主键用物理 code', () => {
    expect(normalizeHotkey(ev({ ctrlKey: true, altKey: true, code: 'KeyV', key: 'v' }))).toBe('Ctrl+Alt+KeyV')
    expect(normalizeHotkey(ev({ ctrlKey: true, shiftKey: true, code: 'KeyM', key: 'M' }))).toBe('Ctrl+Shift+KeyM')
    expect(normalizeHotkey(ev({ shiftKey: true, altKey: true, code: 'Digit1', key: '!' }))).toBe('Alt+Shift+Digit1')
    expect(normalizeHotkey(ev({ metaKey: true, code: 'F5', key: 'F5' }))).toBe('Meta+F5')
  })

  it('单键（无修饰键）也合法', () => {
    expect(normalizeHotkey(ev({ code: 'Backquote', key: '`' }))).toBe('Backquote')
  })

  it('纯修饰键不结算（返回 null）', () => {
    expect(normalizeHotkey(ev({ ctrlKey: true, code: 'ControlLeft', key: 'Control' }))).toBeNull()
    expect(normalizeHotkey(ev({ shiftKey: true, code: 'ShiftLeft', key: 'Shift' }))).toBeNull()
    expect(normalizeHotkey(ev({ altKey: true, code: 'AltLeft', key: 'Alt' }))).toBeNull()
    expect(normalizeHotkey(ev({ metaKey: true, code: 'MetaLeft', key: 'Meta' }))).toBeNull()
  })

  it('无 code（异常事件）返回 null', () => {
    expect(normalizeHotkey(ev({}))).toBeNull()
  })
})

describe('pttHotkey / formatHotkey', () => {
  it('KeyX/DigitX 还原为可读名，修饰键用 " + " 连接', () => {
    expect(formatHotkey('Ctrl+Alt+KeyV')).toBe('Ctrl + Alt + V')
    expect(formatHotkey('Ctrl+Shift+KeyM')).toBe('Ctrl + Shift + M')
    expect(formatHotkey('Digit1')).toBe('1')
    expect(formatHotkey('F5')).toBe('F5')
  })

  it('空键位返回空串', () => {
    expect(formatHotkey('')).toBe('')
  })
})

describe('pttHotkey / findReservedConflict', () => {
  it('与全局快捷键 Ctrl+Shift+M/S 冲突时返回冲突项', () => {
    expect(findReservedConflict('Ctrl+Shift+KeyM')?.label).toContain('切换麦克风')
    expect(findReservedConflict('Ctrl+Shift+KeyS')?.label).toContain('切换扬声器')
  })

  it('无冲突返回 null；保留清单恰为两条', () => {
    expect(findReservedConflict('Ctrl+Alt+KeyV')).toBeNull()
    expect(findReservedConflict('Ctrl+Shift+KeyN')).toBeNull()
    expect(PTT_RESERVED_HOTKEYS).toHaveLength(2)
  })
})
