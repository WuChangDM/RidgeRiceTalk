import { DndContext, closestCenter, PointerSensor, KeyboardSensor, useSensor, useSensors } from '@dnd-kit/core'
import type { DragEndEvent } from '@dnd-kit/core'
import { SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy, useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { restrictToVerticalAxis } from '@dnd-kit/modifiers'
import type { ReactNode } from 'react'

/**
 * 竖向可排序列表（播放队列用）：dnd-kit 实现，拖拽 + 键盘可达。
 * items 为稳定 id 数组；onReorder 在拖拽结束时给出新的 id 顺序，由调用方落库/调 API。
 */

export interface UiSortableListProps<T extends { id: string }> {
  items: T[]
  onReorder: (ids: string[]) => void
  children: (item: T, index: number, handleProps: Record<string, any>) => ReactNode
  ariaLabel?: string
}

export function UiSortableList<T extends { id: string }>({ items, onReorder, children, ariaLabel }: UiSortableListProps<T>) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  const handleDragEnd = (e: DragEndEvent) => {
    const { active, over } = e
    if (!over || active.id === over.id) return
    const ids = items.map(i => i.id)
    const from = ids.indexOf(String(active.id))
    const to = ids.indexOf(String(over.id))
    if (from < 0 || to < 0) return
    const next = ids.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    onReorder(next)
  }

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[restrictToVerticalAxis]} onDragEnd={handleDragEnd}>
      <SortableContext items={items.map(i => i.id)} strategy={verticalListSortingStrategy}>
        <div role="list" aria-label={ariaLabel}>
          {items.map((item, index) => (
            <UiSortableRow key={item.id} id={item.id}>
              {(handleProps) => children(item, index, handleProps)}
            </UiSortableRow>
          ))}
        </div>
      </SortableContext>
    </DndContext>
  )
}

function UiSortableRow({ id, children }: { id: string; children: (handleProps: Record<string, any>) => ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id })
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : undefined,
    position: 'relative',
    zIndex: isDragging ? 10 : undefined,
  }
  return (
    <div ref={setNodeRef} style={style} role="listitem">
      {children({ ...attributes, ...listeners })}
    </div>
  )
}
