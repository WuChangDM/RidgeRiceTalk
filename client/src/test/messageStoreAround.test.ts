import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useMessageStore } from '@stores/message/messageStore'
import { useAuthStore } from '@stores/auth/authStore'

// B4/U18：fetchMessagesAround 邻域页合并纪律——
//   1) around 页与已加载列表**并集**按 createdAt 升序去重（窗口外历史不丢）；
//   2) 本地 pending/failed 条目保留在尾部（fetchMessages 同款纪律）；
//   3) pending 的 clientMessageId 命中 around 页服务端条目 → 以服务端版本转正，不重复显示；
//   4) 请求失败（目标不存在/跨频道 404）静默，不破坏现有列表。
// api 全 mock，不触网。

vi.mock('@shared/api-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/api-core')>()
  return {
    ...actual,
    getMessages: vi.fn(),
  }
})
import { getMessages } from '@shared/api-core'

const msg = (id: string, createdAt: string, over: Record<string, unknown> = {}) => ({
  id, channelId: 'c1', content: `内容-${id}`, type: 'text', createdAt, ...over,
})

describe('messageStore fetchMessagesAround（B4/U18 搜索跳转）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAuthStore.setState({ user: { id: 'u1', username: 'alice', displayName: '爱丽丝' } } as any)
    useMessageStore.setState({
      messages: {}, threads: {}, threadLoading: {}, threadNewCount: {}, openThreadParentId: null,
      pendingJumpTarget: null,
    } as any)
  })
  afterEach(() => vi.restoreAllMocks())

  it('around 页与已加载页并集按 createdAt 升序去重，本地 pending/failed 保留在尾部', async () => {
    // 已加载：最新一页（m8/m9）+ 一条 failed 本地条目
    useMessageStore.setState({
      messages: {
        c1: [
          msg('m8', '2026-10-01T09:00:00Z'),
          msg('m9', '2026-10-01T10:00:00Z'),
          msg('pending-cm-1', '2026-10-01T11:00:00Z', { status: 'failed', clientMessageId: 'cm-1' }),
        ],
      },
    } as any)
    // around 页（服务端升序返回）：m5~m7（窗口外更早历史）
    ;(getMessages as any).mockResolvedValue({
      code: 'OK',
      data: {
        items: [
          msg('m5', '2026-10-01T06:00:00Z'),
          msg('m7', '2026-10-01T07:00:00Z'),
        ],
        hasMore: false,
      },
    })
    await useMessageStore.getState().fetchMessagesAround('c1', 'm6')
    const list = useMessageStore.getState().messages.c1
    // 并集 {m5,m7} ∪ {m8,m9} 升序 + 尾部 failed
    expect(list.map((m) => m.id)).toEqual(['m5', 'm7', 'm8', 'm9', 'pending-cm-1'])
    // around 请求确实带了 around 参数
    expect((getMessages as any).mock.calls[0]).toEqual(['c1', { around: 'm6' }])
  })

  it('pending 的 clientMessageId 命中 around 页条目 → 服务端版本转正，不重复', async () => {
    useMessageStore.setState({
      messages: {
        c1: [
          msg('pending-cm-9', '2026-10-01T11:00:00Z', { status: 'sending', clientMessageId: 'cm-9', content: '本地草稿' }),
        ],
      },
    } as any)
    ;(getMessages as any).mockResolvedValue({
      code: 'OK',
      data: { items: [msg('m-real', '2026-10-01T11:00:00Z', { clientMessageId: 'cm-9', content: '服务端版本' })], hasMore: false },
    })
    await useMessageStore.getState().fetchMessagesAround('c1', 'm-real')
    const list = useMessageStore.getState().messages.c1
    expect(list).toHaveLength(1)
    expect(list[0].id).toBe('m-real')
    expect(list[0].content).toBe('服务端版本')
  })

  it('同 id 既有条目优先保留（不因 around 页重复而回退）', async () => {
    useMessageStore.setState({
      messages: {
        c1: [msg('m8', '2026-10-01T09:00:00Z', { content: '已合并过的快照' })],
      },
    } as any)
    ;(getMessages as any).mockResolvedValue({
      code: 'OK',
      data: { items: [msg('m8', '2026-10-01T09:00:00Z', { content: 'around 页原文' })], hasMore: false },
    })
    await useMessageStore.getState().fetchMessagesAround('c1', 'm8')
    const list = useMessageStore.getState().messages.c1
    expect(list).toHaveLength(1)
    expect(list[0].content).toBe('已合并过的快照')
  })

  it('请求失败（404 MESSAGE_NOT_FOUND）：静默，现有列表原样保留，debug 留痕含频道与消息 id', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const existing = [msg('m9', '2026-10-01T10:00:00Z')]
    useMessageStore.setState({ messages: { c1: existing } } as any)
    ;(getMessages as any).mockRejectedValue(new Error('MESSAGE_NOT_FOUND'))
    // A9 二期：失败返回 null（成功时返回 {threadParentId, focusMessageId} 重定向信息）
    await expect(useMessageStore.getState().fetchMessagesAround('c1', 'gone')).resolves.toBeNull()
    expect(useMessageStore.getState().messages.c1).toEqual(existing)
    // 审核 R-7：空 catch 完全静默 → 行为仍不重试不提示，但 debug 日志携带定位信息
    expect(debugSpy).toHaveBeenCalledTimes(1)
    const logLine = String(debugSpy.mock.calls[0]?.[0] ?? '')
    expect(logLine).toContain('fetchMessagesAround')
    expect(logLine).toContain('channel=c1')
    expect(logLine).toContain('message=gone')
    debugSpy.mockRestore()
  })

  it('setPendingJumpTarget / clearPendingJumpTarget（带 target 仅清除同一条）', () => {
    const s = useMessageStore.getState()
    s.setPendingJumpTarget('c1', 'm5')
    expect(useMessageStore.getState().pendingJumpTarget).toEqual({ channelId: 'c1', messageId: 'm5' })
    // 不同 target 不清除
    useMessageStore.getState().clearPendingJumpTarget({ channelId: 'c1', messageId: 'm6' })
    expect(useMessageStore.getState().pendingJumpTarget).toEqual({ channelId: 'c1', messageId: 'm5' })
    // 相同 target 清除
    useMessageStore.getState().clearPendingJumpTarget({ channelId: 'c1', messageId: 'm5' })
    expect(useMessageStore.getState().pendingJumpTarget).toBeNull()
  })
})
