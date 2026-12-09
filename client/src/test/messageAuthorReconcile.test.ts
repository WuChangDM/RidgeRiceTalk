import { describe, it, expect, beforeEach } from 'vitest'
import { useMessageStore } from '@stores/message/messageStore'
import { useAuthStore } from '@stores/auth/authStore'

// M12「未知用户」根因回归：WS 回声与 REST 响应竞速时的作者快照对账。
// 修复前行为：addMessage 按 id 去重——回声先到（author 不全 → normalizeMessage
// 兜底「未知用户」）后，REST 响应被 id 去重跳过，缺失字段永不回填。
// 修复后契约：同 id / 同 clientMessageId 字段级合并——author 展示字段
//（displayName/avatar/username）以已有条目或本地登录用户快照补齐，其余以新消息为准。
const SELF = {
  id: 'u1', username: 'alice', displayName: '爱丽丝', email: 'a@b.c',
  avatarUrl: 'http://s/a.png', role: 'member' as const, status: 'online' as const,
}

const resetMessages = () => {
  useMessageStore.setState({
    messages: {}, threads: {}, threadLoading: {}, threadNewCount: {}, openThreadParentId: null,
  } as any)
}

// 模拟服务端广播「author 快照不全」的原始 payload（无 author 嵌套、无 displayName/avatar）
const echoWithoutAuthor = (over: Record<string, unknown> = {}) => ({
  id: 'm1', channelId: 'c1', userId: 'u1', content: '自言自语', type: 'text',
  createdAt: '2026-10-02T00:00:00.000Z',
  ...over,
})

describe('messageStore.addMessage 作者快照字段级合并（M12 根因修复）', () => {
  beforeEach(() => {
    resetMessages()
    useAuthStore.setState({ user: SELF } as any)
  })

  it('WS 回声先到且 author 缺失（自己发的）→ 以本地登录用户快照补齐，不出现「未知用户」', () => {
    useMessageStore.getState().addMessage(echoWithoutAuthor() as any)
    const list = useMessageStore.getState().messages['c1']
    expect(list).toHaveLength(1)
    expect(list[0].username).toBe('爱丽丝')
    expect(list[0].displayName).toBe('爱丽丝')
    expect(list[0].avatar).toBe('http://s/a.png')
  })

  it('REST 完整快照先到、WS 回声（缺失）后到同 id → 不产生重复条目且字段不倒退', () => {
    useMessageStore.getState().addMessage({
      id: 'm2', channelId: 'c1', userId: 'u2', content: '别人的消息', type: 'text',
      createdAt: '2026-10-02T00:00:01.000Z',
      author: { id: 'u2', username: 'bob', displayName: '鲍勃', avatar: 'http://s/b.png' },
    } as any)
    // 同 id 回声（author 缺失）后到：合并不应把已有完整快照打回「未知用户」
    useMessageStore.getState().addMessage({
      id: 'm2', channelId: 'c1', userId: 'u2', content: '别人的消息', type: 'text',
      createdAt: '2026-10-02T00:00:01.000Z',
    } as any)
    const list = useMessageStore.getState().messages['c1']
    expect(list).toHaveLength(1)
    expect(list[0].displayName).toBe('鲍勃')
    expect(list[0].avatar).toBe('http://s/b.png')
    expect(list[0].username).toBe('鲍勃')
  })

  it('WS 回声先到（缺失）、REST 后到（完整）同 id → 合并回填 author（修复前永不回填）', () => {
    // 回声 userId 同为 u2（他人消息，本地快照兜底不适用）→ 先落「未知用户」，
    // REST 完整快照后到时必须回填，而不是被 id 去重跳过。
    useMessageStore.getState().addMessage(echoWithoutAuthor({ id: 'm3', userId: 'u2' }) as any)
    expect(useMessageStore.getState().messages['c1'][0].username).toBe('未知用户')
    useMessageStore.getState().addMessage({
      id: 'm3', channelId: 'c1', userId: 'u2', content: '自言自语', type: 'text',
      createdAt: '2026-10-02T00:00:02.000Z',
      author: { id: 'u2', username: 'bob', displayName: '鲍勃', avatar: 'http://s/b.png' },
    } as any)
    const list = useMessageStore.getState().messages['c1']
    expect(list).toHaveLength(1)
    expect(list[0].displayName).toBe('鲍勃')
    expect(list[0].avatar).toBe('http://s/b.png')
    expect(list[0].username).toBe('鲍勃')
  })

  it('回声携带真实 id 且与 pending 同 clientMessageId → pending 原位替换，不产生重复', async () => {
    // REST 挂起期间 pending 已插入
    const sending = useMessageStore.getState().sendMessage('c1', '等回声').catch(() => {})
    await new Promise((r) => setTimeout(r, 0))
    let list = useMessageStore.getState().messages['c1']
    expect(list).toHaveLength(1)
    const cmid = list[0].clientMessageId!
    expect(list[0].id).toBe(`pending-${cmid}`)
    // 回声先到（真实 id + 同 cmid + author 缺失）：替换 pending，作者快照补齐
    useMessageStore.getState().addMessage(
      echoWithoutAuthor({ id: 'm-real', content: '等回声', clientMessageId: cmid }) as any,
    )
    list = useMessageStore.getState().messages['c1']
    expect(list).toHaveLength(1)
    expect(list[0].id).toBe('m-real')
    expect(list[0].username).toBe('爱丽丝')
    expect(list[0].status).toBeUndefined()
    await sending
  })

  it('他人消息回声缺失 author 且无法从本地快照补齐 → 维持「未知用户」兜底（不误伤）', () => {
    useMessageStore.getState().addMessage(echoWithoutAuthor({ id: 'm9', userId: 'u-stranger' }) as any)
    const list = useMessageStore.getState().messages['c1']
    expect(list).toHaveLength(1)
    expect(list[0].username).toBe('未知用户')
  })
})
