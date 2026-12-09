// 1.9.5 task-128（用户反馈「右下角 toast 不自动消失」）：toast 统一 5s 自动消失 + 退场标记。
// 直接测真实 uiStore（不 mock），用假定时器推进。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useUIStore } from '../renderer/stores/ui/uiStore'

describe('toast 自动消失（task-128）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useUIStore.setState({ toasts: [] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('显式 duration:0 的 toast 也会在 5s 后消失（此前会常驻）', () => {
    useUIStore.getState().addToast({ type: 'error', title: '错误', duration: 0 })
    expect(useUIStore.getState().toasts).toHaveLength(1)

    vi.advanceTimersByTime(4999)
    expect(useUIStore.getState().toasts).toHaveLength(1)

    vi.advanceTimersByTime(1)
    // 到时先标记 leaving（触发右移动画），数组还留着
    expect(useUIStore.getState().toasts[0]?.leaving).toBe(true)

    vi.advanceTimersByTime(220)
    expect(useUIStore.getState().toasts).toHaveLength(0)
  })

  it('缺省 duration 默认 5s 消失', () => {
    useUIStore.getState().addToast({ type: 'info', title: '提示' })
    vi.advanceTimersByTime(4999)
    expect(useUIStore.getState().toasts).toHaveLength(1)
    vi.advanceTimersByTime(221)
    expect(useUIStore.getState().toasts).toHaveLength(0)
  })

  it('显式短 duration 仍生效（误报骚扰不出现在屏幕上过久）', () => {
    useUIStore.getState().addToast({ type: 'success', title: '已保存', duration: 3000 })
    vi.advanceTimersByTime(3000 + 220)
    expect(useUIStore.getState().toasts).toHaveLength(0)
  })

  it('removeToast 幂等：重复调用不会产生重复定时器/报错', () => {
    useUIStore.getState().addToast({ type: 'info', title: 'x', duration: 5000 })
    const id = useUIStore.getState().toasts[0].id
    useUIStore.getState().removeToast(id)
    useUIStore.getState().removeToast(id)
    vi.advanceTimersByTime(220)
    expect(useUIStore.getState().toasts).toHaveLength(0)
    vi.advanceTimersByTime(5000)
    expect(useUIStore.getState().toasts).toHaveLength(0)
  })
})
