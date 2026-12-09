import * as Tabs from '@radix-ui/react-tabs'
import type { ReactNode } from 'react'

export interface UiTabItem {
  value: string
  label: ReactNode
  icon?: ReactNode
}

/** 统一 Tabs（方向键导航 + aria 自动关联，替代手写按钮组）。 */
export function UiTabs({ value, onValueChange, items, children, listAriaLabel }: {
  value: string
  onValueChange: (v: string) => void
  items: UiTabItem[]
  children?: ReactNode
  listAriaLabel?: string
}) {
  return (
    <Tabs.Root value={value} onValueChange={onValueChange}>
      <Tabs.List className="ui-tabs-list" aria-label={listAriaLabel}>
        {items.map(it => (
          <Tabs.Trigger key={it.value} value={it.value} className="ui-tab">
            {it.icon}{it.label}
          </Tabs.Trigger>
        ))}
      </Tabs.List>
      {children}
    </Tabs.Root>
  )
}

export {
  Root as UiTabsRoot,
  List as UiTabsList,
  Trigger as UiTabsTrigger,
  Content as UiTabsContent,
} from '@radix-ui/react-tabs'
