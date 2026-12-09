import * as ContextMenu from '@radix-ui/react-context-menu'
import type { ReactNode } from 'react'

export interface UiContextMenuItem {
  key: string
  label: ReactNode
  icon?: ReactNode
  danger?: boolean
  disabled?: boolean
  onSelect?: () => void
  type?: 'item' | 'separator' | 'label'
}

/** 统一 ContextMenu（键盘可达、统一定位，替代手写右键菜单）。 */
export function UiContextMenu({ children, items }: {
  children: ReactNode
  items: UiContextMenuItem[]
}) {
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className="ui-cmenu">
          {items.map(it => {
            if (it.type === 'separator') return <ContextMenu.Separator key={it.key} className="ui-cmenu-sep" />
            if (it.type === 'label') return <ContextMenu.Label key={it.key} className="ui-cmenu-label">{it.label}</ContextMenu.Label>
            return (
              <ContextMenu.Item
                key={it.key}
                className={`ui-cmenu-item${it.danger ? ' danger' : ''}`}
                disabled={it.disabled}
                onSelect={it.onSelect}
              >
                {it.icon}{it.label}
              </ContextMenu.Item>
            )
          })}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  )
}

export {
  Root as UiContextMenuRoot,
  Trigger as UiContextMenuTrigger,
  Content as UiContextMenuContent,
  Item as UiContextMenuItem,
  Separator as UiContextMenuSeparator,
  Label as UiContextMenuLabel,
} from '@radix-ui/react-context-menu'
