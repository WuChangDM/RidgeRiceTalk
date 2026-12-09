/**
 * 远程控制主进程封装（FIX-2026-0731-01 阶段二）
 *
 * 基于 @nut-tree-fork/nut-js 实现鼠标/键盘事件注入。
 * 通过 IPC 接收渲染进程的控制指令，归一化坐标转屏幕坐标。
 *
 * 安全边界：
 * - 仅在授权会话期间接受指令（startControl 后才生效）
 * - ESC 键监听终止控制
 * - 所有指令带有 timestamp，过期指令丢弃
 *
 * 关键修复（2026-07-31）：nut-js 改为动态 import。
 * 静态顶层 import 会在主进程模块加载阶段就执行 requireLibnutWin32() → bindings()("libnut")，
 * 加载原生 libnut.node；一旦该原生模块在某些机器上加载失败（缺 VC++ 运行时 / 便携版
 * 临时解压路径解析问题），会在任何错误处理就绪前抛出 Electron 默认英文报错框
 * "A JavaScript error occurred in the main process" 并退出。
 * 动态 import 把原生模块加载推迟到 startControl() 首次调用时，且失败可被捕获并
 * 优雅降级（远程控制不可用，但不影响应用启动）。
 */

import { screen, globalShortcut } from 'electron'
import { createRequire } from 'module'

// nut-js 模块的惰性句柄（运行时加载后填充）。
// 仅用结构化类型描述我们用到的方法，避免顶层 import nut-js（见下方说明）。
interface NutModule {
  mouse: {
    setPosition(p: any): Promise<any>
    pressButton(b: any): Promise<any>
    releaseButton(b: any): Promise<any>
    scrollDown(n: number): Promise<any>
    scrollUp(n: number): Promise<any>
  }
  Point: new (x: number, y: number) => any
  Button: { LEFT: any; RIGHT: any; MIDDLE: any }
  keyboard: {
    type(k: any): Promise<any>
    pressKey(k: any): Promise<any>
    releaseKey(k: any): Promise<any>
  }
  Key: Record<string, any>
}
let nut: NutModule | null = null
let nutLoadError: string | null = null

/**
 * 惰性加载 nut-js。
 *
 * 用 CJS createRequire 从真实 node_modules 加载，而非打包器静态/动态 import：
 * - 静态顶层 import 会在主进程模块加载阶段就执行 bindings()("libnut") 加载原生
 *   libnut.node，一旦失败（缺 VC++ 运行时 / 便携版临时解压路径），会在任何错误
 *   处理就绪前抛 Electron 默认英文报错框并退出。
 * - 打包器的动态 import 会把 nut-js 拆成异步 chunk，但 chunk 内 bindings() 在 asar
 *   虚拟文件系统里解析 .node 路径仍会失败。
 * - createRequire 走 Node 原生模块解析，electron-builder 的 asarUnpack 会把 .node
 *   自动定位到 app.asar.unpacked，且加载推迟到 startControl() 首次调用时，失败
 *   可被捕获并优雅降级（远程控制不可用，但不影响应用启动）。
 */
async function loadNut(): Promise<NutModule | null> {
  if (nut) return nut
  if (nutLoadError) return null
  try {
    const req = createRequire(__filename)
    const mod = req('@nut-tree-fork/nut-js')
    nut = {
      mouse: mod.mouse,
      Point: mod.Point,
      Button: mod.Button,
      keyboard: mod.keyboard,
      Key: mod.Key,
    }
    return nut
  } catch (err: any) {
    nutLoadError = err?.message || String(err)
    console.error('[remoteControl] nut-js 原生模块加载失败，远程控制不可用：', nutLoadError)
    return null
  }
}

/** 远程控制是否可用（nut-js 原生模块能否加载）。供 UI 探测。 */
export async function isRemoteControlAvailable(): Promise<{ available: boolean; reason: string | null }> {
  const m = await loadNut()
  return { available: m !== null, reason: nutLoadError }
}

// 控制会话状态
let controlActive = false
let escShortcutRegistered = false

/**
 * 开始接受远程控制指令。
 * 注册 ESC 键全局快捷键用于紧急终止。
 * 若 nut-js 原生模块不可用则抛出可读错误，由 IPC 调用方处理。
 */
export async function startControl(): Promise<void> {
  if (controlActive) return
  const m = await loadNut()
  if (!m) {
    throw new Error(`远程控制不可用：${nutLoadError || 'nut-js 原生模块加载失败'}`)
  }
  controlActive = true

  // 注册 ESC 键终止控制（被控方紧急退出）
  if (!escShortcutRegistered) {
    try {
      escShortcutRegistered = globalShortcut.register('Escape', () => {
        stopControl()
        // 通知渲染进程控制已终止
        try {
          const { BrowserWindow } = require('electron')
          const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
          if (win) win.webContents.send('remote-control:ended', { reason: 'esc_pressed' })
        } catch {
          // 忽略通知失败
        }
      })
    } catch {
      // 快捷键注册失败不阻塞控制启动
    }
  }
}

/**
 * 停止接受远程控制指令，注销 ESC 键监听。
 */
export function stopControl(): void {
  controlActive = false
  if (escShortcutRegistered) {
    globalShortcut.unregister('Escape')
    escShortcutRegistered = false
  }
}

/**
 * 移动鼠标。x/y 为归一化坐标（0-1），转换为屏幕像素坐标。
 */
export async function moveMouse(x: number, y: number): Promise<void> {
  if (!controlActive) return
  const m = await loadNut()
  if (!m) return
  const display = screen.getPrimaryDisplay()
  const { width, height } = display.bounds
  const px = Math.round(x * width)
  const py = Math.round(y * height)
  await m.mouse.setPosition(new m.Point(px, py))
}

/**
 * 鼠标按键按下/释放。
 */
export async function mouseButton(button: 'left' | 'right' | 'middle', isDown: boolean): Promise<void> {
  if (!controlActive) return
  const m = await loadNut()
  if (!m) return
  const btn = button === 'left' ? m.Button.LEFT : button === 'right' ? m.Button.RIGHT : m.Button.MIDDLE
  if (isDown) {
    await m.mouse.pressButton(btn)
  } else {
    await m.mouse.releaseButton(btn)
  }
}

/**
 * 鼠标滚轮滚动。deltaY > 0 向下滚，< 0 向上滚。
 */
export async function scrollWheel(deltaY: number): Promise<void> {
  if (!controlActive) return
  const m = await loadNut()
  if (!m) return
  await m.mouse.scrollDown(Math.max(0, deltaY))
  if (deltaY < 0) {
    await m.mouse.scrollUp(Math.abs(deltaY))
  }
}

/**
 * 键盘按键。使用 keyCode 映射到 nut.js Key。
 */
export async function keyTap(keyCode: number): Promise<void> {
  if (!controlActive) return
  const m = await loadNut()
  if (!m) return
  const key = mapKeyCode(m.Key, keyCode)
  if (key) {
    await m.keyboard.type(key)
  }
}

/**
 * 键盘按键按下/释放（用于持续按键场景）。
 */
export async function keyEvent(keyCode: number, isDown: boolean): Promise<void> {
  if (!controlActive) return
  const m = await loadNut()
  if (!m) return
  const key = mapKeyCode(m.Key, keyCode)
  if (key) {
    if (isDown) {
      await m.keyboard.pressKey(key)
    } else {
      await m.keyboard.releaseKey(key)
    }
  }
}

// keyCode 到 nut.js Key 的映射（覆盖常用按键）
function mapKeyCode(Key: Record<string, any>, code: number): any {
  // 字母键 A-Z (65-90)
  if (code >= 65 && code <= 90) {
    const letters = [
      Key.A, Key.B, Key.C, Key.D, Key.E, Key.F, Key.G, Key.H, Key.I, Key.J,
      Key.K, Key.L, Key.M, Key.N, Key.O, Key.P, Key.Q, Key.R, Key.S, Key.T,
      Key.U, Key.V, Key.W, Key.X, Key.Y, Key.Z,
    ]
    return letters[code - 65]
  }
  // 数字键 0-9 (48-57)
  if (code >= 48 && code <= 57) {
    const digits = [Key.Num0, Key.Num1, Key.Num2, Key.Num3, Key.Num4, Key.Num5, Key.Num6, Key.Num7, Key.Num8, Key.Num9]
    return digits[code - 48]
  }
  // 常用控制键
  const specialKeys: Record<number, any> = {
    13: Key.Enter,      // Enter
    32: Key.Space,      // Space
    9: Key.Tab,         // Tab
    27: Key.Escape,     // Escape（不会触发，因为 ESC 已被全局快捷键拦截）
    8: Key.Backspace,   // Backspace
    16: Key.LeftShift,  // Shift
    17: Key.LeftControl, // Ctrl
    18: Key.LeftAlt,    // Alt
    37: Key.Left,       // 左方向键
    38: Key.Up,         // 上方向键
    39: Key.Right,      // 右方向键
    40: Key.Down,       // 下方向键
  }
  return specialKeys[code] || null
}

export function isControlActive(): boolean {
  return controlActive
}
