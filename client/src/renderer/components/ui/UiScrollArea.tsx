import * as ScrollArea from '@radix-ui/react-scroll-area'
import type { ReactNode } from 'react'

/** 统一滚动区域（自定义滚动条，替代原生 overflow:auto）。 */
export function UiScrollArea({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <ScrollArea.Root className={`ui-scroll-area${className ? ` ${className}` : ''}`}>
      <ScrollArea.Viewport className="ui-scroll-area-viewport">
        {children}
      </ScrollArea.Viewport>
      <ScrollArea.Scrollbar className="ui-scroll-area-scrollbar" orientation="vertical">
        <ScrollArea.Thumb className="ui-scroll-area-thumb" />
      </ScrollArea.Scrollbar>
      <ScrollArea.Corner className="ui-scroll-area-corner" />
    </ScrollArea.Root>
  )
}

export {
  Root as UiScrollAreaRoot,
  Viewport as UiScrollAreaViewport,
  Scrollbar as UiScrollAreaScrollbar,
  Thumb as UiScrollAreaThumb,
  Corner as UiScrollAreaCorner,
} from '@radix-ui/react-scroll-area'
