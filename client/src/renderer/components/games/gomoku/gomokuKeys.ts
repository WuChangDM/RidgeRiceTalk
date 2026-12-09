// task-81 批次 C：五子棋键盘操作（方向键移动光标、Enter 落子、Esc 取消）。
export type GomokuKeyAction = 'up' | 'down' | 'left' | 'right' | 'confirm' | 'cancel'

export interface GomokuCursor {
  r: number
  c: number
}

export const GOMOKU_CURSOR_START: GomokuCursor = { r: 7, c: 7 }

export function gomokuKeyAction(key: string): GomokuKeyAction | null {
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

/** 方向键移动光标：越界夹住，null 时从天元开始。 */
export function moveGomokuCursor(
  cursor: GomokuCursor | null,
  action: GomokuKeyAction,
  size = 15,
): GomokuCursor {
  const base = cursor ?? GOMOKU_CURSOR_START
  const next = { ...base }
  if (action === 'left') next.c -= 1
  if (action === 'right') next.c += 1
  if (action === 'up') next.r -= 1
  if (action === 'down') next.r += 1
  next.r = Math.min(Math.max(0, next.r), size - 1)
  next.c = Math.min(Math.max(0, next.c), size - 1)
  return next
}
