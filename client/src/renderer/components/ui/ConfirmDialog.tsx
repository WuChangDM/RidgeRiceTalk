import { UiDialog } from './UiDialog'
import { useUIStore } from '@stores/ui/uiStore'
import type { ConfirmOptions } from '@stores/types'

/**
 * U20（DES-20261002-01 §5）：应用内确认对话框，替代原生 window.confirm。
 *
 * 用法（任意事件处理器内，Promise 化）：
 *   import { confirmDialog } from '@components/ui/ConfirmDialog'
 *   const ok = await confirmDialog({ title: '删除白板', message: '…', danger: true })
 *
 * 渲染：`<ConfirmHost />` 在 App 层挂载一次，订阅 uiStore.confirmQueue 队首请求；
 * 并发调用按序排队展示。Enter=确认、Esc/遮罩=取消（Radix Dialog 内建）。
 * store 只保存请求与结算（不操作 UI），本组件承担全部渲染——守「store 不操作 UI」纪律。
 */
export function ConfirmHost() {
  const head = useUIStore((s) => s.confirmQueue[0])
  const resolveConfirm = useUIStore((s) => s.resolveConfirm)

  const settle = (ok: boolean) => {
    if (head) resolveConfirm(head.id, ok)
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
        // Enter=确认：UiDialog.Content 阻止了初始 autofocus，这里在内容层捕获 Enter；
        // resolveConfirm 幂等，与确认按钮的原生 click 双触发安全。
        <div
          style={{ padding: 20 }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              settle(true)
            }
          }}
        >
          <strong style={{ display: 'block', fontSize: 15, marginBottom: 8 }}>{head.title}</strong>
          <p style={{ margin: 0, fontSize: 13, lineHeight: 1.8, color: 'var(--text-secondary)', whiteSpace: 'pre-line' }}>
            {head.message}
          </p>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
            <button type="button" className="track-btn" onClick={() => settle(false)}>
              {head.cancelText || '取消'}
            </button>
            <button
              type="button"
              data-testid="confirm-dialog-accept"
              className="track-btn"
              style={head.danger
                ? { background: 'var(--error)', borderColor: 'var(--error)', color: '#fff' }
                : { background: 'var(--accent)', borderColor: 'var(--accent)', color: '#fff' }}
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

/** Promise 化确认入口（模块级函数：非组件上下文亦可调用）。 */
export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  return useUIStore.getState().requestConfirm(opts)
}
