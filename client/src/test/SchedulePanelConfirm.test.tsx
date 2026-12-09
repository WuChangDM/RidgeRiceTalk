import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import SchedulePanel from '@components/SchedulePanel'
import { useUIStore } from '@stores/ui/uiStore'
import { useScheduleStore } from '@stores/schedule/scheduleStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useAuthStore } from '@stores/auth/authStore'

// U20（DES-20261002-01 §5）代表性替换点：
//   1. U1 日程新建必填校验：alert → warning toast；
//   2. 删除事件确认：原生 confirm → confirmDialog（Promise 化）。
vi.mock('@shared/api-core', () => ({
  getScheduleEvents: vi.fn().mockResolvedValue({ code: 'OK', data: [] }),
  createScheduleEvent: vi.fn(),
  updateScheduleEvent: vi.fn(),
  deleteScheduleEvent: vi.fn(),
}))
vi.mock('@components/ui/ConfirmDialog', () => ({
  confirmDialog: vi.fn(),
}))
import { confirmDialog } from '@components/ui/ConfirmDialog'
import { createScheduleEvent, deleteScheduleEvent, getScheduleEvents } from '@shared/api-core'

const confirmMock = confirmDialog as unknown as ReturnType<typeof vi.fn>

const resetStores = () => {
  useUIStore.setState({ toasts: [], confirmQueue: [] })
  useScheduleStore.setState({ invitesByEvent: {} } as any)
  usePresenceStore.setState({ members: [] } as any)
  useAuthStore.setState({ user: null } as any)
}

describe('SchedulePanel U20 替换点（U1 校验 toast + 删除确认对话框）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStores()
    confirmMock.mockResolvedValue(true)
    ;(getScheduleEvents as any).mockResolvedValue({ code: 'OK', data: [] })
  })

  it('U1：新建事件缺标题/日期时点保存 → warning toast「请输入标题和日期」，不调创建接口', async () => {
    render(<SchedulePanel />)

    fireEvent.click(await screen.findByText('新建事件'))
    fireEvent.click(screen.getByText('保存'))

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts
      expect(toasts.some((t) => t.type === 'warning' && t.title === '请输入标题和日期')).toBe(true)
    })
    expect(createScheduleEvent).not.toHaveBeenCalled()
  })

  it('删除事件：confirmDialog resolve(true) 后调用删除接口', async () => {
    const ev = {
      id: 'e1', title: '周会', date: '2026-10-02', time: '10:00', creator: 'u1',
    }
    ;(getScheduleEvents as any).mockResolvedValue({ code: 'OK', data: [ev] })
    ;(deleteScheduleEvent as any).mockResolvedValue({ code: 'OK' })
    render(<SchedulePanel />)

    // 该事件同时出现在日视图与「即将到来」列表 → 两个删除按钮，点第一个即可
    const delBtns = await screen.findAllByRole('button', { name: '删除事件' })
    fireEvent.click(delBtns[0])

    await waitFor(() => expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
      title: '删除事件',
      message: '确定删除 "周会"?',
      danger: true,
    })))
    await waitFor(() => expect(deleteScheduleEvent).toHaveBeenCalledWith('e1'))
  })

  it('删除事件：confirmDialog resolve(false) 时不调删除接口', async () => {
    const ev = {
      id: 'e1', title: '周会', date: '2026-10-02', time: '10:00', creator: 'u1',
    }
    ;(getScheduleEvents as any).mockResolvedValue({ code: 'OK', data: [ev] })
    confirmMock.mockResolvedValue(false)
    render(<SchedulePanel />)

    const delBtns = await screen.findAllByRole('button', { name: '删除事件' })
    fireEvent.click(delBtns[0])

    await waitFor(() => expect(confirmMock).toHaveBeenCalled())
    expect(deleteScheduleEvent).not.toHaveBeenCalled()
  })
})
