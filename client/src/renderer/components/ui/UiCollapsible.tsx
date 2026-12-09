import * as Collapsible from '@radix-ui/react-collapsible'
import type { ReactNode } from 'react'

/** 统一折叠面板（用于设置左侧分组树形导航）。 */
export function UiCollapsible({ open, onOpenChange, trigger, children }: {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  trigger: ReactNode
  children: ReactNode
}) {
  return (
    <Collapsible.Root open={open} onOpenChange={onOpenChange} className="ui-collapsible">
      <Collapsible.Trigger asChild>{trigger}</Collapsible.Trigger>
      <Collapsible.Content className="ui-collapsible-content">
        {children}
      </Collapsible.Content>
    </Collapsible.Root>
  )
}

export {
  Root as UiCollapsibleRoot,
  Trigger as UiCollapsibleTrigger,
  Content as UiCollapsibleContent,
} from '@radix-ui/react-collapsible'
