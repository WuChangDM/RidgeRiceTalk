import { beforeEach, describe, expect, it } from 'vitest'
import { useMessageStore, resetThreadReplyBumpForTest } from '../renderer/stores/message/messageStore'
import type { Message } from '../renderer/stores/types'

/**
 * task-129（回复发不出体感）回归：
 * A9 后主列表只渲染顶层消息，回复本体不显示；父消息「N 条回复」胶囊必须在回复
 * 入站时立即 +1，否则用户点「回复」发送后整屏毫无变化。
 * 这里覆盖 store 层的乐观加计与去重（服务端权威值到达后由 fetchMessages 整条覆盖）。
 */

const CHANNEL_ID = 'ch1'

function parentMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'p1',
    channelId: CHANNEL_ID,
    userId: 'u1',
    username: '五常大米',
    content: '父消息',
    type: 'text',
    parentId: null,
    threadReplyCount: 1,
    createdAt: '2026-10-31T10:00:00.000Z',
    ...overrides,
  }
}

function replyMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'r1',
    channelId: CHANNEL_ID,
    userId: 'u2',
    username: 'testb',
    content: '回复内容',
    type: 'text',
    parentId: 'p1',
    createdAt: '2026-10-31T10:01:00.000Z',
    ...overrides,
  }
}

function seed(list: Message[]) {
  useMessageStore.setState({ messages: { [CHANNEL_ID]: list } } as any)
}

function counts(): number | undefined {
  const list = useMessageStore.getState().messages[CHANNEL_ID] || []
  return list.find((m) => m.id === 'p1')?.threadReplyCount
}

beforeEach(() => {
  resetThreadReplyBumpForTest()
  useMessageStore.setState({ messages: {}, threads: {}, threadNewCount: {}, threadUnreads: {}, threadSeenIds: {}, threadAuthority: {} } as any)
})

describe('task-129 回复可见性：父消息回复数乐观加计', () => {
  it('新回复入站 → 父消息 threadReplyCount +1', () => {
    seed([parentMessage()])
    useMessageStore.getState().addMessage(replyMessage())
    expect(counts()).toBe(2)
  })

  it('WS 回声 + REST 响应同一条回复 → 只 +1（按 replyId 去重）', () => {
    seed([parentMessage()])
    useMessageStore.getState().addMessage(replyMessage())
    useMessageStore.getState().addMessage(replyMessage())
    expect(counts()).toBe(2)
  })

  it('两条不同回复 → 各自 +1', () => {
    seed([parentMessage()])
    useMessageStore.getState().addMessage(replyMessage({ id: 'r1' }))
    useMessageStore.getState().addMessage(replyMessage({ id: 'r2' }))
    expect(counts()).toBe(3)
  })

  it('顶层消息（无 parentId）不影响任何计数', () => {
    seed([parentMessage()])
    useMessageStore.getState().addMessage(parentMessage({ id: 'p2', parentId: null, threadReplyCount: undefined }))
    expect(counts()).toBe(1)
  })

  it('父消息未加载 / 老服务端无 threadReplyCount 时静默跳过，不造出数字', () => {
    seed([parentMessage({ threadReplyCount: undefined })])
    useMessageStore.getState().addMessage(replyMessage({ parentId: 'not-loaded' }))
    expect(counts()).toBeUndefined()
    useMessageStore.getState().addMessage(replyMessage({ id: 'r9', parentId: 'p1' }))
    // 老服务端未下发 threadReplyCount：保持 undefined，交给 ChannelPanel 本地统计兜底
    expect(counts()).toBeUndefined()
  })
})
