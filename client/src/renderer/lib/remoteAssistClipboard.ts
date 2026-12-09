// A6-S2（DES-20261001-01 §7.3）：远程协助剪贴板同步 —— 纯逻辑层。
// 面板（RemoteAssistPanel）只做 DOM/IPC 接线，判定与校验收敛到这里便于测试。

/** 服务端 WS 读帧上限 64KB，剪贴板单条文本硬顶 32KB（DES §7.2，留 JSON/转义余量）。
 * 客户端按 UTF-8 字节数预校验，超限直接 toast 报错不发（服务端会静默丢弃）。 */
export const CLIPBOARD_TEXT_MAX_BYTES = 32 * 1024

export function clipboardTextByteLength(text: string): number {
  try {
    return new TextEncoder().encode(text).length
  } catch {
    // 极端环境无 TextEncoder：按每 rune 3 字节保守估算（UTF-8 中文上界）
    return (text || '').length * 3
  }
}

export function isClipboardTextTooLarge(text: string): boolean {
  return clipboardTextByteLength(text) > CLIPBOARD_TEXT_MAX_BYTES
}

/** A7-S2：会话内聊天单条上限（rune 数；中文场景 JS string length 即码元数，
 * 服务端按字符校验 ≤2000，此处用 length 足够保守）。 */
export const RC_CHAT_TEXT_MAX_LENGTH = 2000

export type ClipboardCopyIntent = 'local-with-push' | 'pull'

/**
 * Ctrl+C 分流判定（纯函数）：
 *  - 本地有文本选区，或焦点在可编辑元素（input/textarea/contentEditable）→
 *    「走浏览器默认复制 + 顺带 push 选区/剪贴板内容到远程」；
 *  - 否则（用户意图 = 复制远程机器上选中的内容）→ 发 pull 请求。
 */
export function resolveCopyIntent(input: {
  hasTextSelection: boolean
  focusInEditable: boolean
}): ClipboardCopyIntent {
  if (input.hasTextSelection || input.focusInEditable) return 'local-with-push'
  return 'pull'
}

/** 从 DOM 收集分流判定所需状态（组件在 keydown 时调用）。 */
export function collectLocalSelectionState(doc: Document): {
  hasTextSelection: boolean
  focusInEditable: boolean
} {
  let hasTextSelection = false
  try {
    const sel = doc.getSelection?.()
    hasTextSelection = !!sel && !sel.isCollapsed && (sel.toString() || '').length > 0
  } catch {
    hasTextSelection = false
  }
  let focusInEditable = false
  try {
    const el = doc.activeElement as HTMLElement | null
    if (el) {
      const tag = (el.tagName || '').toLowerCase()
      focusInEditable = tag === 'input' || tag === 'textarea' || el.isContentEditable === true
    }
  } catch {
    focusInEditable = false
  }
  return { hasTextSelection, focusInEditable }
}

/** pull 请求 id（客户端本地生成，回程 data 按此配对）。 */
export function makeClipboardReqId(): string {
  const rnd = Math.random().toString(36).slice(2, 10)
  return `rcclip-${Date.now().toString(36)}-${rnd}`
}
