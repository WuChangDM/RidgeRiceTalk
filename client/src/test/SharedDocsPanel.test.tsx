import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react'
import SharedDocsPanel from '@components/shared-docs/SharedDocsPanel'
import { useAuthStore } from '@stores/auth/authStore'
import { useUIStore } from '@stores/ui/uiStore'

// H16：共享文档实时链路定键规范——订阅/退订/事件路由键统一为文档原始 id
// （服务端 idgen 生成，本身已带 "doc_" 前缀）。此前客户端拼 `doc_${doc.id}`
// 产生 doc_doc_xxx 双前缀，服务端鉴权按 channels 表校验必然拒绝，实时层不通。
// 本文件验证客户端侧的键正确性与事件消费语义。

vi.mock('@shared/api-core', () => ({
  getSharedocs: vi.fn(),
  // NJ-13：单文档详情（打开/重载/对齐一律从详情接口取真实内容）
  getSharedoc: vi.fn(),
  createSharedoc: vi.fn(),
  updateSharedoc: vi.fn(),
  deleteSharedoc: vi.fn(),
  getSharedocEditors: vi.fn(),
  getSharedocVersions: vi.fn(),
  getSharedocVersion: vi.fn(),
  restoreSharedocVersion: vi.fn(),
  getSharedocVersionsCompare: vi.fn(),
  getSharedocComments: vi.fn(),
  createSharedocComment: vi.fn(),
  updateSharedocComment: vi.fn(),
  deleteSharedocComment: vi.fn(),
  resolveSharedocComment: vi.fn(),
  reopenSharedocComment: vi.fn(),
  // 决策② beforeunload flush 会拼 keepalive 请求的 base url
  getApiBase: vi.fn(() => ''),
}))
// U21/决策②：确认框 mock 化（「重新加载」放弃本地修改前的确认）
vi.mock('@components/ui/ConfirmDialog', () => ({
  confirmDialog: vi.fn(),
}))
import {
  getSharedocs, getSharedoc, getSharedocEditors, getSharedocVersions, getSharedocComments, updateSharedoc,
  restoreSharedocVersion,
} from '@shared/api-core'
import { confirmDialog } from '@components/ui/ConfirmDialog'

const RAW_DOC_ID = 'doc_723169646487932928' // idgen 生成的完整 id，已带 doc_ 前缀

const doc = {
  id: RAW_DOC_ID,
  title: '季度规划',
  content: 'hello',
  creator: 'alice',
  ownerId: 'user-other',
  updatedAt: '2026-09-30T00:00:00Z',
  version: 3,
}

const doc2 = {
  id: 'doc_723169646487932999',
  title: '会议纪要',
  content: 'notes',
  creator: 'alice',
  ownerId: 'user-other',
  updatedAt: '2026-09-30T00:00:00Z',
  version: 1,
}

let wsSent: any[]

const resetStores = () => {
  // 本文件既有用例（H16 实时键 / 决策② 自动保存）验证的是「可编辑路径」，
  // 以空间管理员身份运行；只读态（task-56）在文件末尾单独用例覆盖。
  useAuthStore.setState({ user: { id: 'user-me', username: 'me', displayName: '我', role: 'admin' } as any })
}

beforeEach(() => {
  vi.clearAllMocks()
  resetStores()
  wsSent = []
  ;(window as any).rrtSendWS = (msg: any) => wsSent.push(msg)
  ;(getSharedocs as any).mockResolvedValue({ code: 'OK', data: [doc, doc2] })
  // NJ-13：详情接口默认与列表一致（doc v3）；各用例按需覆盖
  ;(getSharedoc as any).mockResolvedValue({ code: 'OK', data: doc })
  ;(getSharedocEditors as any).mockResolvedValue({ code: 'OK', data: { editors: [], count: 0 } })
  ;(getSharedocComments as any).mockResolvedValue({ code: 'OK', data: [] })
  ;(getSharedocVersions as any).mockResolvedValue({ code: 'OK', data: [] })
  ;(updateSharedoc as any).mockResolvedValue({ code: 'OK', data: { version: 4 } })
})

afterEach(() => {
  delete (window as any).rrtSendWS
  vi.restoreAllMocks()
})

const openDoc = async () => {
  render(<SharedDocsPanel />)
  const card = await screen.findByText('季度规划')
  fireEvent.click(card)
  await screen.findByRole('button', { name: '保存' })
  await waitFor(() => {
    expect(wsSent.some(m => m.type === 'subscribe')).toBe(true)
  })
}

describe('SharedDocsPanel H16 实时订阅键', () => {
  it('打开文档按原始 doc id 订阅，不产生 doc_doc_ 双前缀', async () => {
    await openDoc()

    const subs = wsSent.filter(m => m.type === 'subscribe')
    expect(subs).toHaveLength(1)
    expect(subs[0].payload.channelId).toBe(RAW_DOC_ID)
    expect(subs[0].payload.channelId).not.toBe(`doc_${RAW_DOC_ID}`)

    // 编辑者进出不再依赖当前频道（此前 activeChannelId 为空时静默不发）
    const joins = wsSent.filter(m => m.type === 'doc_editor_joined')
    expect(joins).toHaveLength(1)
    expect(joins[0].payload.docId).toBe(RAW_DOC_ID)
    expect(joins[0].payload.channelId).toBe(RAW_DOC_ID)

    // 全部 WS 消息中不允许出现双前缀键
    for (const m of wsSent) {
      const keys = [m.payload?.channelId, m.payload?.docId].filter(Boolean)
      for (const k of keys) expect(k.startsWith('doc_doc_')).toBe(false)
    }
  })

  it('关闭与切换文档均按原始 doc id 退订', async () => {
    await openDoc()
    // 返回列表 = closeDoc：notifyLeft + unsubscribe
    const backBtn = document.querySelector('.feature-panel .icon-btn') as HTMLElement
    expect(backBtn).toBeTruthy()
    fireEvent.click(backBtn)
    await waitFor(() => {
      expect(wsSent.some(m => m.type === 'unsubscribe')).toBe(true)
    })
    const unsubs = wsSent.filter(m => m.type === 'unsubscribe')
    expect(unsubs).toHaveLength(1)
    expect(unsubs[0].payload.channelId).toBe(RAW_DOC_ID)
    const lefts = wsSent.filter(m => m.type === 'doc_editor_left')
    expect(lefts).toHaveLength(1)
    expect(lefts[0].payload.docId).toBe(RAW_DOC_ID)

    // 打开第二个文档 → 订阅键同样是原始 id，全程无 doc_doc_ 双前缀
    fireEvent.click(await screen.findByText('会议纪要'))
    await waitFor(() => {
      expect(wsSent.filter(m => m.type === 'subscribe')).toHaveLength(2)
    })
    const subs = wsSent.filter(m => m.type === 'subscribe')
    expect(subs.map(m => m.payload.channelId)).toEqual([RAW_DOC_ID, doc2.id])
    for (const m of wsSent) {
      const keys = [m.payload?.channelId, m.payload?.docId].filter(Boolean)
      for (const k of keys) expect(k.startsWith('doc_doc_')).toBe(false)
    }
  })

  it('收到他人 doc_op 应用到正文，自己的 doc_op 忽略', async () => {
    await openDoc()
    const textarea = await waitFor(() => {
      const el = document.querySelector('textarea')
      expect(el).toBeTruthy()
      return el as HTMLTextAreaElement
    })
    await waitFor(() => expect(textarea.value).toBe('hello'))

    // 他人插入
    window.dispatchEvent(new CustomEvent('sharedoc:event', {
      detail: {
        type: 'doc_op', userId: 'user-other',
        payload: { docId: RAW_DOC_ID, opType: 'insert', position: 5, text: ' world', length: 0, version: 3 },
      },
    }))
    await waitFor(() => expect(textarea.value).toBe('hello world'))

    // 自己发的 doc_op 不应再应用（服务端会广播回来，客户端按 userId 过滤）
    window.dispatchEvent(new CustomEvent('sharedoc:event', {
      detail: {
        type: 'doc_op', userId: 'user-me',
        payload: { docId: RAW_DOC_ID, opType: 'insert', position: 0, text: 'SELF', length: 0, version: 3 },
      },
    }))
    await new Promise(r => setTimeout(r, 20))
    expect(textarea.value).toBe('hello world')
  })

  it('sharedoc_updated：他人更新触发列表刷新，自己保存不触发', async () => {
    await openDoc()
    const callsBefore = (getSharedocs as any).mock.calls.length

    // 自己触发的更新（服务端顶层 userId=user-me）不应当作远端更新
    window.dispatchEvent(new CustomEvent('sharedoc:event', {
      detail: { type: 'sharedoc_updated', userId: 'user-me', payload: { id: RAW_DOC_ID, version: 4 } },
    }))
    await new Promise(r => setTimeout(r, 20))
    expect((getSharedocs as any).mock.calls.length).toBe(callsBefore)

    // 他人触发 → 刷新列表
    window.dispatchEvent(new CustomEvent('sharedoc:event', {
      detail: { type: 'sharedoc_updated', userId: 'user-other', payload: { id: RAW_DOC_ID, version: 4 } },
    }))
    await waitFor(() => expect((getSharedocs as any).mock.calls.length).toBeGreaterThan(callsBefore))
  })
})

// ===== 决策②（C 档提级）：共享文档自动保存 =====
// 覆盖：2s debounce 合并 / 状态行四态 / 409 保守停止 / 失败重试 / beforeunload keepalive flush

const openTextarea = async (expectedContent = 'hello') => {
  await openDoc()
  const textarea = await waitFor(() => {
    const el = document.querySelector('textarea')
    expect(el).toBeTruthy()
    return el as HTMLTextAreaElement
  })
  await waitFor(() => expect(textarea.value).toBe(expectedContent))
  return textarea
}

// 假定时器下，debounce 触发的异步保存续体产生的 React 状态更新必须经 act 刷入 DOM
const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe('SharedDocsPanel 决策② 自动保存', () => {
  it('2s debounce 合并连续输入为一次 PUT，成功后静默更新版本号并显示「已保存 HH:mm」', async () => {
    const textarea = await openTextarea()
    vi.useFakeTimers()
    try {
      fireEvent.input(textarea, { target: { value: 'hello v1' } })
      await advance(1200)
      // 有未保存变更 → 状态行「编辑中…」
      expect(screen.getByText('编辑中…')).toBeTruthy()
      fireEvent.input(textarea, { target: { value: 'hello v2' } })
      await advance(700)
      // 距最后一次输入不足 2s：debounce 重置，尚未保存
      expect(updateSharedoc).not.toHaveBeenCalled()
      await advance(1400)
      expect(updateSharedoc).toHaveBeenCalledTimes(1)
      expect(updateSharedoc).toHaveBeenCalledWith(RAW_DOC_ID, {
        title: '季度规划', content: 'hello v2', expectedVersion: 3,
      })
      // 成功 → 状态行「已保存 HH:mm」（服务端返回 version 4 成为新 baseVersion）
      expect(screen.getByText(/已保存 \d{2}:\d{2}/)).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('保存进行中状态行显示「正在保存…」，完成后切换为「已保存」', async () => {
    let resolveSave: (v: any) => void = () => {}
    ;(updateSharedoc as any).mockImplementation(() => new Promise(r => { resolveSave = r }))
    const textarea = await openTextarea()
    vi.useFakeTimers()
    try {
      fireEvent.input(textarea, { target: { value: 'saving state' } })
      await advance(2000)
      expect(updateSharedoc).toHaveBeenCalledTimes(1)
      expect(screen.getByText('正在保存…')).toBeTruthy()
      await act(async () => {
        resolveSave({ code: 'OK', data: { version: 4 } })
      })
      expect(screen.getByText(/已保存 \d{2}:\d{2}/)).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('409 冲突：立即停止自动保存，横幅引导「重新加载」，保存按钮禁用且继续输入不再发 PUT', async () => {
    ;(updateSharedoc as any).mockRejectedValueOnce(
      Object.assign(new Error('conflict'), { code: 'SHAREDOC_CONFLICT' }),
    )
    const textarea = await openTextarea()
    vi.useFakeTimers()
    try {
      fireEvent.input(textarea, { target: { value: 'conflict edit' } })
      await advance(2000)
      expect(updateSharedoc).toHaveBeenCalledTimes(1)
      // 顶部横幅 + 唯一出口「重新加载」
      expect(screen.getByText(/他人已保存了新版本/)).toBeTruthy()
      expect(screen.getByRole('button', { name: '重新加载' })).toBeTruthy()
      // 保守策略：冲突期间手动保存也不可发（避免无校验覆盖）
      expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
      // 冲突后继续输入：自动保存保持停止
      fireEvent.input(textarea, { target: { value: 'more edits' } })
      await advance(5000)
      expect(updateSharedoc).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('「重新加载」确认后放弃本地修改、载入服务器最新版本并回填 baseVersion 恢复自动保存', async () => {
    ;(updateSharedoc as any).mockRejectedValueOnce(
      Object.assign(new Error('conflict'), { code: 'SHAREDOC_CONFLICT' }),
    )
    // NJ-13：重载从详情接口取服务端最新版（content/version 5）；列表不含 content
    ;(getSharedocs as any).mockResolvedValue({
      code: 'OK',
      data: [{ ...doc, content: '', version: 5 }],
    })
    ;(getSharedoc as any).mockResolvedValue({
      code: 'OK',
      data: { ...doc, content: 'server latest', version: 5 },
    })
    ;(confirmDialog as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(true)
    const textarea = await openTextarea('server latest')
    vi.useFakeTimers()
    try {
      fireEvent.input(textarea, { target: { value: 'local edits' } })
      await advance(2000)
      expect(updateSharedoc).toHaveBeenCalledTimes(1)

      fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
      await advance(0)
      // 确认框出现过；本地内容被服务器最新版替换
      expect(confirmDialog).toHaveBeenCalled()
      expect(textarea.value).toBe('server latest')

      // 重新加载后自动保存恢复，且携带最新版本号（绝不空版本覆盖）
      fireEvent.input(textarea, { target: { value: 'server latest v2' } })
      await advance(2000)
      expect(updateSharedoc).toHaveBeenLastCalledWith(RAW_DOC_ID, expect.objectContaining({
        content: 'server latest v2', expectedVersion: 5,
      }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('恢复版本成功后回填恢复产生的新版本号，后续自动保存携带非空 expectedVersion', async () => {
    ;(confirmDialog as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(true)
    // 恢复即产生新版本：服务端响应带恢复后主表 version 4
    ;(restoreSharedocVersion as any).mockResolvedValue({
      code: 'OK', data: { message: 'restored', version: 4 },
    })
    // NJ-13：恢复后的正文/版本从详情接口回填（列表不含 content）
    ;(getSharedoc as any).mockResolvedValue({
      code: 'OK',
      data: { ...doc, content: 'restored body', version: 4 },
    })
    ;(getSharedocVersions as any).mockResolvedValue({
      code: 'OK',
      data: [{ id: 'v1', versionNo: 1, title: '季度规划', editedBy: 'alice', createdAt: '2026-09-30 10:00' }],
    })
    await openDoc()

    // header「版本历史」→ 面板 tab「版本历史」→ 弹层「恢复」
    fireEvent.click(screen.getByRole('button', { name: '版本历史' }))
    const versionTabs = await screen.findAllByRole('button', { name: '版本历史' })
    fireEvent.click(versionTabs[versionTabs.length - 1])
    fireEvent.click(await screen.findByRole('button', { name: '恢复' }))
    await waitFor(() => expect(restoreSharedocVersion).toHaveBeenCalledWith(RAW_DOC_ID, 1))
    // 恢复流程收尾（fetchVersions 重取历史）完成后再进入假时器
    await waitFor(() => expect((getSharedocVersions as any).mock.calls.length).toBeGreaterThanOrEqual(2))

    const textarea = document.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea).toBeTruthy()
    vi.useFakeTimers()
    try {
      // 恢复后继续编辑：自动保存必须带恢复产生的新版本 4（此前置空 → 无校验覆盖）
      fireEvent.input(textarea, { target: { value: 'edited after restore' } })
      await advance(2000)
      expect(updateSharedoc).toHaveBeenCalledTimes(1)
      expect(updateSharedoc).toHaveBeenLastCalledWith(RAW_DOC_ID, expect.objectContaining({
        content: 'edited after restore', expectedVersion: 4,
      }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('保存失败：状态行给出「重试」，重试成功后回到「已保存」', async () => {
    ;(updateSharedoc as any).mockRejectedValueOnce(new Error('网络中断'))
    const textarea = await openTextarea()
    vi.useFakeTimers()
    try {
      fireEvent.input(textarea, { target: { value: 'will fail' } })
      await advance(2000)
      expect(screen.getByText(/保存失败/)).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: '重试' }))
      await advance(0)
      expect(updateSharedoc).toHaveBeenCalledTimes(2)
      expect(screen.getByText(/已保存 \d{2}:\d{2}/)).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('beforeunload：有未保存变更时以 keepalive PATCH flush（带 expectedVersion），无变更与超限时不发', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)
    const textarea = await openTextarea()
    try {
      // 无未保存变更：不触发 flush
      window.dispatchEvent(new Event('beforeunload'))
      expect(fetchMock).not.toHaveBeenCalled()

      // 有未保存变更：keepalive flush，载荷带当前 baseVersion
      fireEvent.input(textarea, { target: { value: 'unsaved work' } })
      window.dispatchEvent(new Event('beforeunload'))
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
      expect(url).toBe(`/api/sharedoc/${RAW_DOC_ID}`)
      expect(init.method).toBe('PATCH')
      expect(init.keepalive).toBe(true)
      expect(JSON.parse(String(init.body))).toEqual({
        title: '季度规划', content: 'unsaved work', expectedVersion: 3,
      })

      // 超过 keepalive 64KB 上限：跳过 flush，改用 preventDefault 触发浏览器确认
      fireEvent.input(textarea, { target: { value: 'x'.repeat(70 * 1024) } })
      const ev = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(ev)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(ev.defaultPrevented).toBe(true)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})

// ===== task-56：协作文档只读态 =====
// 服务端写权限 = 文档所有者或空间管理员（server/features/sharedoc/handler.go:725-729 canEditDoc
// → middleware/rbac.go:158-161 IsAdmin = RoleOwner|RoleAdmin）。客户端不得再「能编辑、保存才 403」。
describe('SharedDocsPanel 只读态（task-56）', () => {
  const setUserRole = (role: 'owner' | 'admin' | 'member') => {
    useAuthStore.setState({ user: { id: 'user-me', username: 'me', displayName: '我', role } as any })
  }

  const openEditor = async () => {
    render(<SharedDocsPanel />)
    fireEvent.click(await screen.findByText('季度规划'))
    const save = await screen.findByRole('button', { name: '保存' })
    const textarea = document.querySelector('textarea.message-input') as HTMLTextAreaElement
    return { save, textarea }
  }

  it('所有者打开自己的文档：可编辑、保存可用、无只读提示', async () => {
    setUserRole('member')
    const owned = { ...doc, ownerId: 'user-me' }
    ;(getSharedocs as any).mockResolvedValue({ code: 'OK', data: [owned] })
    ;(getSharedoc as any).mockResolvedValue({ code: 'OK', data: owned })
    const { save, textarea } = await openEditor()
    expect(textarea.readOnly).toBe(false)
    expect(save).not.toBeDisabled()
    expect(screen.queryByText('只读：仅文档所有者或管理员可编辑')).toBeNull()
  })

  it('普通成员打开他人文档：进入即只读（readonly + 保存/格式化禁用 + 提示条）', async () => {
    setUserRole('member')
    const { save, textarea } = await openEditor()
    expect(textarea.readOnly).toBe(true)
    expect(textarea).toHaveAttribute('aria-readonly', 'true')
    expect(save).toBeDisabled()
    expect(screen.getByText('只读：仅文档所有者或管理员可编辑')).toBeTruthy()
    // 工具栏 5 个格式化按钮全部禁用（标题统一改为只读原因）
    const formatBtns = screen.getAllByTitle('仅文档所有者或管理员可编辑')
    expect(formatBtns.length).toBeGreaterThanOrEqual(5)
    expect(formatBtns.every(b => (b as HTMLButtonElement).disabled)).toBe(true)
    // 评论按钮仍可用（读操作）
    expect(screen.getByTitle('评论')).not.toBeDisabled()
  })

  // task-58：只读态头部不得再出现「仅你一人正在编辑」（与只读提示条自相矛盾）
  it('只读态头部显示「只读查看中」，不出现「仅你一人正在编辑」', async () => {
    setUserRole('member')
    ;(getSharedocEditors as any).mockResolvedValue({
      code: 'OK',
      data: { editors: [{ userId: 'user-me', username: 'me' }], count: 1 },
    })
    await openEditor()
    expect(await screen.findByText('只读查看中')).toBeTruthy()
    expect(screen.queryByText('仅你一人正在编辑')).toBeNull()
  })

  it('可编辑态头部保持「仅你一人正在编辑」', async () => {
    setUserRole('admin')
    ;(getSharedocEditors as any).mockResolvedValue({
      code: 'OK',
      data: { editors: [{ userId: 'user-me', username: 'me' }], count: 1 },
    })
    await openEditor()
    expect(await screen.findByText('仅你一人正在编辑')).toBeTruthy()
    expect(screen.queryByText('只读查看中')).toBeNull()
  })

  it('空间管理员打开他人文档：仍可编辑（与服务端 IsAdmin 对齐）', async () => {
    setUserRole('admin')
    const { save, textarea } = await openEditor()
    expect(textarea.readOnly).toBe(false)
    expect(save).not.toBeDisabled()
    expect(screen.queryByText('只读：仅文档所有者或管理员可编辑')).toBeNull()
  })

  it('服务端仍返回 403：toast「无权编辑（文档归 …）」兜底，而非通用保存失败', async () => {
    setUserRole('admin')
    ;(updateSharedoc as any).mockRejectedValue({ code: 'SHAREDOC_PERMISSION_DENIED', message: 'permission denied' })
    const { save, textarea } = await openEditor()
    fireEvent.input(textarea, { target: { value: 'unauthorized edit' } })
    fireEvent.click(save)
    await waitFor(() => {
      const toasts = useUIStore.getState().toasts
      expect(toasts.some(t => t.title === '无权编辑' && String(t.content).includes('文档归'))).toBe(true)
    })
  })
})
