import { describe, it, expect, vi, beforeEach } from 'vitest'
import { getEventInvites, respondEventInvite } from '@shared/api-core'
import { useScheduleStore } from '@stores/schedule/scheduleStore'

// A8-S3（DES-20261001-01 §9.5）：scheduleStore 单元测试。
// 只验证 store 自身语义：懒加载缓存、WS 局部/全量更新、应答本地即时写。

vi.mock('@shared/api-core', () => ({
  getEventInvites: vi.fn(),
  respondEventInvite: vi.fn(),
}))

const invite = (userId: string, status: string, displayName = '') => ({
  userId, displayName, status: status as any, respondedAt: null as string | null,
})

function resetStore() {
  useScheduleStore.setState({
    invitesByEvent: {},
    invitesLoadedAt: {},
    invitesInflight: {},
  })
}

describe('scheduleStore：事件邀请懒加载与缓存', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStore()
  })

  it('首次拉取写入缓存，TTL 内重复调用不再发请求', async () => {
    ;(getEventInvites as any).mockResolvedValue({
      code: 'OK',
      data: { invites: [invite('u1', 'pending', '甲')] },
    })
    const first = await useScheduleStore.getState().fetchEventInvites('e1')
    expect(first).toHaveLength(1)
    expect(useScheduleStore.getState().invitesByEvent['e1']).toHaveLength(1)

    const second = await useScheduleStore.getState().fetchEventInvites('e1')
    expect(second).toHaveLength(1)
    expect(getEventInvites).toHaveBeenCalledTimes(1)
  })

  it('force=true 越过缓存重新拉取', async () => {
    ;(getEventInvites as any).mockResolvedValue({
      code: 'OK',
      data: { invites: [invite('u1', 'pending')] },
    })
    await useScheduleStore.getState().fetchEventInvites('e1')
    await useScheduleStore.getState().fetchEventInvites('e1', { force: true })
    expect(getEventInvites).toHaveBeenCalledTimes(2)
  })

  it('拉取失败静默返回空数组，不向上抛错', async () => {
    ;(getEventInvites as any).mockRejectedValue(new Error('HTTP 404'))
    const result = await useScheduleStore.getState().fetchEventInvites('e1')
    expect(result).toEqual([])
    expect(useScheduleStore.getState().invitesByEvent['e1']).toBeUndefined()
  })

  it('并发去重：同事件 in-flight 请求复用同一次网络调用', async () => {
    let resolveFn!: (v: any) => void
    ;(getEventInvites as any).mockImplementation(
      () => new Promise((res) => { resolveFn = res }),
    )
    const p1 = useScheduleStore.getState().fetchEventInvites('e1')
    const p2 = useScheduleStore.getState().fetchEventInvites('e1')
    expect(getEventInvites).toHaveBeenCalledTimes(1)
    resolveFn({ code: 'OK', data: { invites: [invite('u1', 'pending')] } })
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toHaveLength(1)
    expect(r2).toHaveLength(1)
  })
})

describe('scheduleStore：WS schedule_invite_updated（全量替换）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStore()
  })

  it('全量替换该事件 invites，并保留旧缓存中已知显示名', () => {
    // 预置旧缓存：u1 有 displayName
    useScheduleStore.setState({
      invitesByEvent: { e1: [invite('u1', 'pending', '甲'), invite('u0', 'accepted', '旧人')] },
      invitesLoadedAt: { e1: Date.now() },
    })
    // 广播只带 userId+status；u0 已不在名单（被移出邀请），u9 新增
    useScheduleStore.getState().applyInviteUpdated(
      { eventId: 'e1', title: '周会', invites: [{ userId: 'u1', status: 'accepted' }, { userId: 'u9', status: 'pending' }] },
      'u1',
    )
    const next = useScheduleStore.getState().invitesByEvent['e1']
    expect(next).toHaveLength(2)
    expect(next.find((i) => i.userId === 'u1')).toMatchObject({ status: 'accepted', displayName: '甲' })
    expect(next.find((i) => i.userId === 'u9')).toMatchObject({ status: 'pending', displayName: '' })
    expect(next.find((i) => i.userId === 'u0')).toBeUndefined()
  })

  it('未受邀人（selfUserId 不在名单内）忽略广播，缓存不变', () => {
    useScheduleStore.setState({
      invitesByEvent: { e1: [invite('u1', 'pending', '甲')] },
    })
    useScheduleStore.getState().applyInviteUpdated(
      { eventId: 'e1', invites: [{ userId: 'u1', status: 'declined' }] },
      'someone-else',
    )
    const kept = useScheduleStore.getState().invitesByEvent['e1']
    expect(kept).toHaveLength(1)
    expect(kept[0].status).toBe('pending')
  })

  it('非法 payload（缺 eventId / invites 非数组）直接忽略', () => {
    useScheduleStore.getState().applyInviteUpdated({ invites: [] } as any, 'u1')
    useScheduleStore.getState().applyInviteUpdated({ eventId: 'e2', invites: 'x' } as any, 'u1')
    expect(useScheduleStore.getState().invitesByEvent['e2']).toBeUndefined()
  })
})

describe('scheduleStore：WS schedule_invite_responded（局部更新）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStore()
  })

  it('只更新该事件中该用户的 status 与 respondedAt，其他人不变', () => {
    useScheduleStore.setState({
      invitesByEvent: { e1: [invite('u1', 'pending', '甲'), invite('u2', 'pending', '乙')] },
    })
    useScheduleStore.getState().applyInviteResponded({ eventId: 'e1', userId: 'u2', status: 'accepted' })
    const next = useScheduleStore.getState().invitesByEvent['e1']
    expect(next.find((i) => i.userId === 'u1')!.status).toBe('pending')
    const u2 = next.find((i) => i.userId === 'u2')!
    expect(u2.status).toBe('accepted')
    expect(u2.respondedAt).toBeTruthy()
  })

  it('无缓存的事件忽略（不凭空造出条目）', () => {
    useScheduleStore.getState().applyInviteResponded({ eventId: 'e404', userId: 'u1', status: 'accepted' })
    expect(useScheduleStore.getState().invitesByEvent['e404']).toBeUndefined()
  })
})

describe('scheduleStore：respondInvite 应答', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStore()
  })

  it('调 PUT 并本地即时更新自己那条（不等广播）', async () => {
    ;(respondEventInvite as any).mockResolvedValue({ code: 'OK', data: {} })
    useScheduleStore.setState({
      invitesByEvent: { e1: [invite('me', 'pending', '我'), invite('u2', 'pending', '乙')] },
    })
    await useScheduleStore.getState().respondInvite('e1', 'accepted', 'me')
    expect(respondEventInvite).toHaveBeenCalledWith('e1', 'accepted')
    const next = useScheduleStore.getState().invitesByEvent['e1']
    const me = next.find((i) => i.userId === 'me')!
    expect(me.status).toBe('accepted')
    expect(me.respondedAt).toBeTruthy()
    expect(next.find((i) => i.userId === 'u2')!.status).toBe('pending')
  })

  it('PUT 失败时抛错且不修改本地状态', async () => {
    ;(respondEventInvite as any).mockRejectedValue(new Error('HTTP 403'))
    useScheduleStore.setState({ invitesByEvent: { e1: [invite('me', 'pending')] } })
    await expect(useScheduleStore.getState().respondInvite('e1', 'declined', 'me')).rejects.toThrow('HTTP 403')
    expect(useScheduleStore.getState().invitesByEvent['e1'][0].status).toBe('pending')
  })
})
