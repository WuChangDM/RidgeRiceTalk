import * as Tooltip from '@radix-ui/react-tooltip'
import type { ReactNode } from 'react'

/** 统一 Tooltip（暗色富内容，替代裸 title= 属性）。需在根部挂 <TooltipProvider>。 */
export function UiTooltip({ label, desc, children, side = 'top', sideOffset = 6 }: {
  label: ReactNode
  desc?: ReactNode
  children: ReactNode
  side?: 'top' | 'bottom' | 'left' | 'right'
  sideOffset?: number
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="ui-tooltip" side={side} sideOffset={sideOffset}>
          <div>{label}</div>
          {desc && <div className="ui-tt-desc">{desc}</div>}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}

export { TooltipProvider } from '@radix-ui/react-tooltip'
