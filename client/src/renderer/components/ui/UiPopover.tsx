import * as Popover from '@radix-ui/react-popover'
import type { ReactNode } from 'react'

/** 统一 Popover（定位/碰撞/Esc/点外关闭/焦点管理全内建，替代手写弹层）。 */
export function UiPopover({ trigger, children, open, onOpenChange, side = 'top', sideOffset = 8, contentClassName = '', persistOnFocusOutside = false }: {
  trigger: ReactNode
  children: ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  side?: 'top' | 'bottom' | 'left' | 'right'
  sideOffset?: number
  contentClassName?: string
  /**
   * U17（M1 顺手批）：焦点移出弹层时不自动关闭（Radix DismissableLayer 默认
   * focus-outside 即 dismiss）。用于「连续插入」型弹层（如表情面板）：插入后焦点
   * 回流 composer，但面板要保持打开，仅在 Esc / 点外（含点按钮）/ 触发钮切换时关闭。
   * 默认 false 保持既有一次性选择弹层语义不变。
   */
  persistOnFocusOutside?: boolean
}) {
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className={`ui-popover ${contentClassName}`}
          side={side}
          sideOffset={sideOffset}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onFocusOutside={(e) => { if (persistOnFocusOutside) e.preventDefault() }}
        >
          {children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

export { Anchor as PopoverAnchor, Close as PopoverClose } from '@radix-ui/react-popover'
