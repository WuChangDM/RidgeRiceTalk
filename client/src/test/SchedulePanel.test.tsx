import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, waitFor, fireEvent } from '@testing-library/react'
import SchedulePanel from '@components/SchedulePanel'

// api-core 部分替换（importOriginal 保留其余导出——A8-S3 后 SchedulePanel 依赖链
// scheduleStore/presenceStore/authStore 顶部具名导入其它 api 函数，全量工厂会缺键报错）；
// 本文件只验证 schedule:event 实时刷新联动，网络函数全部 mock 不触网
vi.mock('@shared/api-core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getScheduleEvents: vi.fn(),
  createScheduleEvent: vi.fn(),
  updateScheduleEvent: vi.fn(),
  deleteScheduleEvent: vi.fn(),
}))
import { getScheduleEvents } from '@shared/api-core'

const ev = (id: string, title: string, date: string) => ({
  id, title, date, time: '10:00', location: '', description: '', creator: 'tester', reminderMinutes: 15,
})

// N11: 服务端 schedule_event_created/updated/deleted 广播经 App.tsx 转发为 window 'schedule:event'，
// SchedulePanel 收到后应重新拉取列表，实现日历实时同步
describe('SchedulePanel 日程实时刷新', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(getScheduleEvents as any).mockResolvedValue({ code: 'OK', data: [ev('e1', '站会', '2026-09-30')] })
  })

  it('初始挂载拉取一次事件列表', async () => {
    render(<SchedulePanel />)
    await waitFor(() => expect(getScheduleEvents).toHaveBeenCalledTimes(1))
  })

  it('收到 schedule:event 广播后重新拉取列表', async () => {
    render(<SchedulePanel />)
    await waitFor(() => expect(getScheduleEvents).toHaveBeenCalledTimes(1))

    // 模拟他人创建/更新/删除日程后服务端推送（App.tsx 已转发为 CustomEvent）
    fireEvent(window, new Event('schedule:event'))

    await waitFor(() => expect(getScheduleEvents).toHaveBeenCalledTimes(2))
  })

  it('组件卸载后移除监听，不再触发刷新', async () => {
    const { unmount } = render(<SchedulePanel />)
    await waitFor(() => expect(getScheduleEvents).toHaveBeenCalledTimes(1))
    unmount()

    fireEvent(window, new Event('schedule:event'))
    // 给潜在异步刷新留出执行窗口
    await new Promise((r) => setTimeout(r, 20))
    expect(getScheduleEvents).toHaveBeenCalledTimes(1)
  })
})
