// A6-S2（DES-20261001-01 §7.3）：剪贴板同步纯逻辑测试。
// 变异基线：若 resolveCopyIntent 去掉「无选区 → pull」分支（恒返回 local-with-push），
// 「无选区发 pull」用例必红。

import { describe, it, expect } from 'vitest'
import {
  resolveCopyIntent,
  collectLocalSelectionState,
  isClipboardTextTooLarge,
  clipboardTextByteLength,
  CLIPBOARD_TEXT_MAX_BYTES,
  makeClipboardReqId,
} from '@lib/remoteAssistClipboard'

describe('resolveCopyIntent（Ctrl+C 分流判定）', () => {
  it('本地有文本选区 → 走默认复制并顺带 push（local-with-push）', () => {
    expect(resolveCopyIntent({ hasTextSelection: true, focusInEditable: false })).toBe('local-with-push')
  })

  it('焦点在可编辑元素（input/textarea/contentEditable）→ local-with-push', () => {
    expect(resolveCopyIntent({ hasTextSelection: false, focusInEditable: true })).toBe('local-with-push')
  })

  it('无选区且焦点不在可编辑元素 → 发 pull', () => {
    expect(resolveCopyIntent({ hasTextSelection: false, focusInEditable: false })).toBe('pull')
  })

  it('变异验证：去掉无选区分支（恒 local-with-push）时本用例必红', () => {
    expect(resolveCopyIntent({ hasTextSelection: false, focusInEditable: false })).not.toBe('local-with-push')
  })
})

describe('collectLocalSelectionState（DOM 状态收集）', () => {
  it('happy-dom 默认无选区、焦点不在可编辑元素 → pull 前提', () => {
    const state = collectLocalSelectionState(document)
    expect(state.hasTextSelection).toBe(false)
    expect(state.focusInEditable).toBe(false)
  })

  it('焦点落在 input 上 → focusInEditable=true', () => {
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    const state = collectLocalSelectionState(document)
    expect(state.focusInEditable).toBe(true)
    input.remove()
  })

  it('焦点落在 contentEditable 上 → focusInEditable=true', () => {
    const div = document.createElement('div')
    div.setAttribute('contenteditable', 'true')
    document.body.appendChild(div)
    div.focus()
    expect(collectLocalSelectionState(document).focusInEditable).toBe(true)
    div.remove()
  })
})

describe('剪贴板文本 32KB 预校验', () => {
  it('上限以内不超限', () => {
    expect(isClipboardTextTooLarge('a'.repeat(1024))).toBe(false)
    expect(isClipboardTextTooLarge('')).toBe(false)
  })

  it('按 UTF-8 字节数判定：中文 3 字节/字', () => {
    // 12000 个汉字 ≈ 36000 字节 > 32768
    expect(clipboardTextByteLength('中'.repeat(12000))).toBe(36000)
    expect(isClipboardTextTooLarge('中'.repeat(12000))).toBe(true)
    // 10000 个汉字 = 30000 字节 ≤ 32768
    expect(isClipboardTextTooLarge('中'.repeat(10000))).toBe(false)
    expect(CLIPBOARD_TEXT_MAX_BYTES).toBe(32 * 1024)
  })
})

describe('makeClipboardReqId', () => {
  it('生成非空前缀 id 且互不相同', () => {
    const a = makeClipboardReqId()
    const b = makeClipboardReqId()
    expect(a).toBeTruthy()
    expect(a).toMatch(/^rcclip-/)
    expect(a).not.toBe(b)
  })
})
