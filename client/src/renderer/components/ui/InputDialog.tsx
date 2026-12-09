import { useEffect, useRef, useState } from 'react'
import { UiDialog } from './UiDialog'
import { useUIStore } from '@stores/ui/uiStore'
import type { InputOptions } from '@stores/types'

/**
 * U20 遗留（M1 顺手批）：应用内输入对话框，替代原生 window.prompt。
 * 原生 prompt 在 Electron 下样式割裂，且弹窗标题会泄漏开发进程名。
 *
 * 用法（任意事件处理器内，Promise 化）：
 *   import { inputDialog } from '@components/ui/InputDialog'
 *   const text = await inputDialog({ title: '输入文字', placeholder: '要添加的文字…' })
 *   if (text === null) return // 取消（Esc / 取消按钮 / 点击遮罩）
 *
 * 渲染：`<InputHost />` 在 App 层挂载一次，订阅 uiStore.inputQueue 队首请求；
 * 并发调用按序排队展示。Enter=提交、Esc/遮罩=取消（Radix Dialog 内建）。
 * store 只保存请求与结算（不操作 UI），本组件承担全部渲染——守「store 不操作 UI」纪律。
 */
export function InputHost() {
  const head = useUIStore((s) => s.inputQueue[0])
  const resolveInput = useUIStore((s) => s.resolveInput)
  const [value, setValue] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  // 每个新请求独立一份输入态：初始值来自 initialValue；Radix 初始 autofocus 已被
  // UiDialog 统一阻止（onOpenAutoFocus preventDefault），这里手动聚焦输入框并全选，
  // 便于打开后直接输入或整体替换。
  useEffect(() => {
    if (!head) return
    setValue(head.initialValue ?? '')
    const t = setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [head?.id])

  const settle = (ok: boolean) => {
    if (!head) return
    resolveInput(head.id, ok ? value : null)
  }

  return (
    <UiDialog
      open={!!head}
      onOpenChange={(o) => { if (!o) settle(false) }}
      title={head?.title ?? ''}
      width={400}
      closeLabel={head?.cancelText || '取消'}
    >
      {head && (
        <div
          style={{ padding: 20 }}
          onKeyDown={(e) => {
            // Enter=提交：UiDialog.Content 阻止了初始 autofocus，与 ConfirmHost 同理
            // 在内容层捕获；resolveInput 幂等，与确认按钮的原生 click 双触发安全。
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              settle(true)
            }
          }}
        >
          <strong style={{ display: 'block', fontSize: 15, marginBottom: 8 }}>{head.title}</strong>
          {head.message && (
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.8, color: 'var(--text-secondary)', whiteSpace: 'pre-line' }}>
              {head.message}
            </p>
          )}
          <input
            ref={inputRef}
            type="text"
            data-testid="input-dialog-field"
            aria-label={head.title}
            placeholder={head.placeholder}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            style={{
              width: '100%', padding: 8, marginTop: 12, boxSizing: 'border-box',
              borderRadius: 'var(--radius)', border: '1px solid var(--border)',
              background: 'var(--bg-primary)', color: 'var(--text)', fontSize: 13,
            }}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
            <button type="button" className="track-btn" onClick={() => settle(false)}>
              {head.cancelText || '取消'}
            </button>
            <button
              type="button"
              data-testid="input-dialog-accept"
              className="track-btn"
              style={{ background: 'var(--accent)', borderColor: 'var(--accent)', color: '#fff' }}
              onClick={() => settle(true)}
            >
              {head.confirmText || '确定'}
            </button>
          </div>
        </div>
      )}
    </UiDialog>
  )
}

/** Promise 化输入入口（模块级函数：非组件上下文亦可调用）。null=取消。 */
export function inputDialog(opts: InputOptions): Promise<string | null> {
  return useUIStore.getState().requestInput(opts)
}
