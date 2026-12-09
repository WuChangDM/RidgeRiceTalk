// task-81 批次 C：象棋键盘操作（方向键移动光标、Enter 落子、Esc 取消）。
export type XiangqiKeyAction = 'up' | 'down' | 'left' | 'right' | 'confirm' | 'cancel'

export interface XiangqiCursor {
  x: number
  y: number
}

export const XIANGQI_CURSOR_START: XiangqiCursor = { x: 4, y: 9 }

export function xiangqiKeyAction(key: string): XiangqiKeyAction | null {
  switch (key) {
    case 'ArrowUp': return 'up'
    case 'ArrowDown': return 'down'
    case 'ArrowLeft': return 'left'
    case 'ArrowRight': return 'right'
    case 'Enter': return 'confirm'
    case 'Escape': return 'cancel'
    default: return null
  }
}

/** 方向键移动光标：越界夹住，null 时从红帅初始位开始。 */
export function moveXiangqiCursor(
  cursor: XiangqiCursor | null,
  action: XiangqiKeyAction,
  cols = 9,
  rows = 10,
): XiangqiCursor {
  const base = cursor ?? XIANGQI_CURSOR_START
  const next = { ...base }
  if (action === 'left') next.x -= 1
  if (action === 'right') next.x += 1
  if (action === 'up') next.y -= 1
  if (action === 'down') next.y += 1
  next.x = Math.min(Math.max(0, next.x), cols - 1)
  next.y = Math.min(Math.max(0, next.y), rows - 1)
  return next
}
