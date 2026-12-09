import * as Dialog from '@radix-ui/react-dialog'
import type { ReactNode } from 'react'

/** 统一 Dialog（焦点圈禁/滚动锁定/Esc/aria-modal 全内建，替代手写 modal-overlay）。 */
export function UiDialog({ open, onOpenChange, title, children, footer, width = 480, closeLabel = '关闭' }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title?: ReactNode
  children: ReactNode
  footer?: ReactNode
  width?: number
  closeLabel?: string
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="ui-dialog-overlay" />
        <Dialog.Content
          className="ui-dialog"
          style={{ width }}
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          {title !== undefined && (
            <Dialog.Title asChild><span style={{ display: 'none' }}>{title}</span></Dialog.Title>
          )}
          {children}
          {footer}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

export {
  Root as UiDialogRoot,
  Trigger as UiDialogTrigger,
  Close as UiDialogClose,
  Title as UiDialogTitle,
  Description as UiDialogDescription,
  Content as UiDialogContent,
  Overlay as UiDialogOverlay,
  Portal as UiDialogPortal,
} from '@radix-ui/react-dialog'
