import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import SchedulePanel from '@components/SchedulePanel'

// A8-S3（DES-20261001-01 §9.5）组件测试：表单邀请多选/chips、详情状态卡、
// pending 接受/拒绝按钮（本地即时更新）、待应答角标与置顶、旧事件（无 invites）零回归。
// api-core 用 importOriginal 部分替换：真实模块零副作用，仅 mock 网络函数。
vi.mock('@shared/api-core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getScheduleEvents: vi.fn(),
  createScheduleEvent: vi.fn(),
  updateScheduleEvent: vi.fn(),
  deleteScheduleEvent: vi.fn(),
  getEventInvites: vi.fn(),
  respondEventInvite: vi.fn(),
  getMembers: vi.fn(),
}))
import {
  getScheduleEvents, createScheduleEvent, getEventInvites, respondEventInvite, getMembers,
} from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useScheduleStore } from '@stores/schedule/scheduleStore'

const ev = (id: string, title: string, date: string, extra: Record<string, unknown> = {}) => ({
  id, title, date, time: '10:00', location: '', description: '', creator: 'tester', reminderMinutes: 0, ...extra,
})

const MEMBERS = [
  { userId: 'u1', username: '甲', status: 'online' },
  { userId: 'u2', username: '乙', status: 'online' },
]

const INVITES_E1 = [
  { userId: 'u1', displayName: '甲', status: 'accepted', respondedAt: '2026-10-01T00:00:00Z' },
  { userId: 'u2', displayName: '乙', status: 'declined', respondedAt: '2026-10-01T00:01:00Z' },
  { userId: 'me', displayName: '我', status: 'pending', respondedAt: null },
]

function todayStr(): string {
  const n = new Date()
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`
}

function seedStores() {
  useAuthStore.setState({ user: { id: 'me', username: 'me', displayName: '我', email: 'me@test.local' } as any })
  usePresenceStore.setState({ members: MEMBERS as any })
  useScheduleStore.setState({ invitesByEvent: {}, invitesLoadedAt: {}, invitesInflight: {} })
}

describe('SchedulePanel 日程邀请（A8-S3）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    seedStores()
    // fetchMembers 走真实实现：getMembers 返回成员数据（fetchMembers 会覆盖 seed 的 members）
    ;(getMembers as any).mockResolvedValue({
      code: 'OK',
      data: [
        { userId: 'u1', username: '甲', displayName: '甲', status: 'online' },
        { userId: 'u2', username: '乙', displayName: '乙', status: 'online' },
      ],
    })
    // 默认空 invites：个别用例未显式 mock getEventInvites 时预取/详情不炸
    ;(getEventInvites as any).mockResolvedValue({ code: 'OK', data: { invites: [] } })
  })

  it('创建弹窗：成员多选（排除自己）、搜索过滤、chips 可增删', async () => {
    ;(getScheduleEvents as any).mockResolvedValue({ code: 'OK', data: [] })
    render(<SchedulePanel />)

    fireEvent.click(screen.getByRole('button', { name: '新建事件' }))
    await waitFor(() => expect(screen.getByTestId('invite-option-u1')).toBeTruthy())
    // 自己不可被邀请（服务端要求不含创建者）
    expect(screen.queryByTestId('invite-option-me')).toBeNull()

    // 选中 → chips 出现；点 chip 删除 → chips 区消失
    fireEvent.click(screen.getByTestId('invite-option-u1'))
    expect(screen.getByTestId('invite-chips').textContent).toContain('甲')
    fireEvent.click(screen.getByTestId('invite-chip-remove-u1'))
    await waitFor(() => expect(screen.queryByTestId('invite-chips')).toBeNull())

    // 搜索过滤：只命中乙
    fireEvent.change(screen.getByTestId('invite-search'), { target: { value: '乙' } })
    expect(screen.queryByTestId('invite-option-u1')).toBeNull()
    expect(screen.getByTestId('invite-option-u2')).toBeTruthy()
  })

  it('创建保存：inviteeIds 随 createScheduleEvent 透传', async () => {
    ;(getScheduleEvents as any).mockResolvedValue({ code: 'OK', data: [] })
    ;(createScheduleEvent as any).mockResolvedValue({ code: 'OK', data: {} })
    render(<SchedulePanel />)

    fireEvent.click(screen.getByRole('button', { name: '新建事件' }))
    await waitFor(() => expect(screen.getByTestId('invite-option-u1')).toBeTruthy())
    fireEvent.click(screen.getByTestId('invite-option-u1'))
    fireEvent.click(screen.getByTestId('invite-option-u2'))

    fireEvent.change(screen.getByPlaceholderText('输入事件标题'), { target: { value: '周会' } })
    fireEvent.change(screen.getByPlaceholderText('输入地点'), { target: { value: '' } })
    // 日期 input（type=date）
    const dateInput = document.querySelector('input[type="date"]') as HTMLInputElement
    fireEvent.change(dateInput, { target: { value: '2026-10-05' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(createScheduleEvent).toHaveBeenCalledWith(expect.objectContaining({ inviteeIds: ['u1', 'u2'] })),
    )
  })

  it('编辑弹窗：隐藏邀请区（一期不支持增删受邀人）', async () => {
    ;(getScheduleEvents as any).mockResolvedValue({
      code: 'OK', data: [ev('e9', '旧事件', '2026-10-05', { inviteeIds: ['u1'] })],
    })
    render(<SchedulePanel />)
    await waitFor(() => expect(screen.getByText('旧事件')).toBeTruthy())

    fireEvent.click(screen.getAllByLabelText('编辑事件')[0])
    await waitFor(() => expect(screen.getByText('编辑事件')).toBeTruthy())
    expect(screen.queryByTestId('invite-picker')).toBeNull()
  })

  it('详情状态卡：✓/⏳/✕ 与显示名渲染；本人 pending 显示接受/拒绝按钮', async () => {
    ;(getScheduleEvents as any).mockResolvedValue({
      code: 'OK', data: [ev('e1', '站会', todayStr(), { inviteeIds: ['u1', 'u2', 'me'] })],
    })
    ;(getEventInvites as any).mockResolvedValue({ code: 'OK', data: { invites: INVITES_E1 } })
    render(<SchedulePanel />)
    await waitFor(() => expect(screen.getByText('站会')).toBeTruthy())

    // 打开详情（点击月视图事件条，文本 "10:00 站会"）
    fireEvent.click(screen.getByText('10:00 站会'))
    await waitFor(() => expect(screen.getByTestId('event-detail-modal')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('invite-status-list')).toBeTruthy())

    expect(screen.getByTestId('invite-status-u1').textContent).toContain('✓')
    expect(screen.getByTestId('invite-status-u1').textContent).toContain('甲')
    expect(screen.getByTestId('invite-status-u2').textContent).toContain('✕')
    expect(screen.getByTestId('invite-status-u2').textContent).toContain('乙')
    expect(screen.getByTestId('invite-status-me').textContent).toContain('⏳')
    // 详情打开时懒加载拉取 invites
    expect(getEventInvites).toHaveBeenCalledWith('e1')
    expect(screen.getByTestId('respond-actions')).toBeTruthy()
  })

  it('pending 应答：点击接受调 PUT 并本地即时更新（按钮消失、状态变 ✓）', async () => {
    ;(getScheduleEvents as any).mockResolvedValue({
      code: 'OK', data: [ev('e1', '站会', todayStr(), { inviteeIds: ['me'] })],
    })
    ;(getEventInvites as any).mockResolvedValue({
      code: 'OK', data: { invites: [{ userId: 'me', displayName: '我', status: 'pending', respondedAt: null }] },
    })
    ;(respondEventInvite as any).mockResolvedValue({ code: 'OK', data: {} })
    render(<SchedulePanel />)
    await waitFor(() => expect(screen.getByText('站会')).toBeTruthy())
    fireEvent.click(screen.getByText('10:00 站会'))
    await waitFor(() => expect(screen.getByTestId('respond-actions')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: '✓ 接受' }))
    await waitFor(() => expect(respondEventInvite).toHaveBeenCalledWith('e1', 'accepted'))
    // 本地即时更新：不等广播，按钮随状态消失，状态卡变 ✓
    await waitFor(() => expect(screen.queryByTestId('respond-actions')).toBeNull())
    expect(screen.getByTestId('invite-status-me').textContent).toContain('✓')
  })

  it('待应答角标：汇总计数 + pending 事件在「即将到来」置顶', async () => {
    ;(getScheduleEvents as any).mockResolvedValue({
      code: 'OK',
      data: [
        ev('e2', '事件乙', '2026-10-06', { inviteeIds: ['me'] }), // 已接受，不置顶
        ev('e1', '事件甲', '2026-10-05', { inviteeIds: ['me'] }), // 待应答 → 置顶
      ],
    })
    ;(getEventInvites as any).mockImplementation((id: string) => {
      if (id === 'e1') {
        return Promise.resolve({ code: 'OK', data: { invites: [{ userId: 'me', displayName: '我', status: 'pending', respondedAt: null }] } })
      }
      return Promise.resolve({ code: 'OK', data: { invites: [{ userId: 'me', displayName: '我', status: 'accepted', respondedAt: '2026-10-01T00:00:00Z' }] } })
    })
    render(<SchedulePanel />)
    await waitFor(() => expect(screen.getByTestId('pending-badge')).toBeTruthy())
    expect(screen.getByTestId('pending-badge').textContent).toContain('1 个待应答')
    expect(screen.getByTestId('upcoming-pending-e1')).toBeTruthy()

    // 置顶：pending 的 e1 徽章在 e2 标题之前（文档序）
    const badge = screen.getByTestId('upcoming-pending-e1')
    const e2Title = screen.getByText('事件乙')
    expect((badge.compareDocumentPosition(e2Title) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true)
  })

  it('月视图格子角标：今天格子显示待应答数', async () => {
    ;(getScheduleEvents as any).mockResolvedValue({
      code: 'OK', data: [ev('e1', '站会', todayStr(), { inviteeIds: ['me'] })],
    })
    ;(getEventInvites as any).mockResolvedValue({
      code: 'OK', data: { invites: [{ userId: 'me', displayName: '我', status: 'pending', respondedAt: null }] },
    })
    render(<SchedulePanel />)
    await waitFor(() => expect(screen.getByTestId(`cal-pending-${todayStr()}`)).toBeTruthy())
    expect(screen.getByTestId(`cal-pending-${todayStr()}`).textContent).toContain('1')
  })

  it('旧事件（无 inviteeIds）零回归：不发邀请请求、无角标、详情无状态卡', async () => {
    ;(getScheduleEvents as any).mockResolvedValue({
      code: 'OK', data: [ev('e3', '旧事件', todayStr())],
    })
    render(<SchedulePanel />)
    await waitFor(() => expect(screen.getByText('旧事件')).toBeTruthy())

    // 给潜在异步预取留出窗口后断言从未请求
    await new Promise((r) => setTimeout(r, 20))
    expect(getEventInvites).not.toHaveBeenCalled()
    expect(screen.queryByTestId('pending-badge')).toBeNull()
    expect(screen.queryByTestId(`cal-pending-${todayStr()}`)).toBeNull()

    // 详情：无状态卡、无应答按钮
    fireEvent.click(screen.getByText('10:00 旧事件'))
    await waitFor(() => expect(screen.getByTestId('event-detail-modal')).toBeTruthy())
    expect(screen.queryByTestId('invite-status-list')).toBeNull()
    expect(screen.queryByTestId('respond-actions')).toBeNull()
  })
})
