import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

/**
 * B7 emojiStore 单测（DES-20261002-01 §4.7）：
 * 列表拉取 / blob 鉴权通道缓存 / 上传刷新 / 删除 revoke / 广播刷新 / 切服登出 reset / 权限口径。
 * api-core 全 mock：验证调用契约与 store 状态流转，不打真实网络。
 */

const mocks = vi.hoisted(() => ({
  getEmojis: vi.fn(),
  createEmoji: vi.fn(),
  deleteEmoji: vi.fn(),
  fetchEmojiBlob: vi.fn(),
}))

vi.mock('@shared/api-core', () => ({
  getEmojis: mocks.getEmojis,
  createEmoji: mocks.createEmoji,
  deleteEmoji: mocks.deleteEmoji,
  fetchEmojiBlob: mocks.fetchEmojiBlob,
}))

// markdown 桥接注入是模块顶层副作用，mock 掉以免拖入 react-markdown 全家桶
vi.mock('@lib/markdown', () => ({ setEmojiRenderBridge: vi.fn() }))

import { useEmojiStore, canManageEmojis, canDeleteEmoji, validateEmojiUpload, mapEmojiError } from '@stores/emoji/emojiStore'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useUIStore } from '@stores/ui/uiStore'

const emoji = (over: Record<string, unknown> = {}) => ({
  id: 'e1',
  name: 'rice_face',
  spaceId: 's1',
  creatorId: 'u1',
  url: '/api/v1/emojis/e1/file',
  createdAt: '2026-10-02T08:00:00Z',
  ...over,
})

const createdUrls: string[] = []
const revokedUrls: string[] = []

beforeEach(() => {
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => {
      const u = `blob:mock-${createdUrls.length}`
      createdUrls.push(u)
      return u
    }),
    revokeObjectURL: vi.fn((u: string) => { revokedUrls.push(u) }),
  })
  useEmojiStore.getState().reset()
  createdUrls.length = 0
  revokedUrls.length = 0
  mocks.getEmojis.mockReset()
  mocks.createEmoji.mockReset()
  mocks.deleteEmoji.mockReset()
  mocks.fetchEmojiBlob.mockReset()
  useAuthStore.setState({ user: null })
  usePresenceStore.setState({ members: [] })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('loadEmojis 列表拉取', () => {
  it('成功：写入列表并复位 loading；spaceId 省略时 api 不带 query（JWT 当前空间口径）', async () => {
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji(), emoji({ id: 'e2', name: 'smol_rice' })] })
    await useEmojiStore.getState().loadEmojis()
    expect(mocks.getEmojis).toHaveBeenCalledWith(undefined)
    expect(useEmojiStore.getState().emojis).toHaveLength(2)
    expect(useEmojiStore.getState().loading).toBe(false)
  })

  it('成功后按新列表差集 revoke 孤儿 objectURL（审核 R-5①）', async () => {
    // 第一轮：e1/e2 各建一个 blob
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji(), emoji({ id: 'e2', name: 'b' })] })
    await useEmojiStore.getState().loadEmojis()
    mocks.fetchEmojiBlob.mockResolvedValue(new Blob(['x']))
    useEmojiStore.getState().getBlobUrl('e1')
    useEmojiStore.getState().getBlobUrl('e2')
    await vi.waitFor(() => expect(createdUrls).toHaveLength(2))

    // 第二轮：e1 已被他人删除（新列表只有 e2）→ e1 的 objectURL 成孤儿，就地 revoke
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji({ id: 'e2', name: 'b' })] })
    await useEmojiStore.getState().loadEmojis()
    expect(Object.keys(useEmojiStore.getState().blobUrls)).toEqual(['e2'])
    expect(revokedUrls).toEqual(['blob:mock-0'])
    // 列表无变化时（广播 created 全量刷新）不误伤既有缓存
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji({ id: 'e2', name: 'b' })] })
    await useEmojiStore.getState().loadEmojis()
    expect(revokedUrls).toEqual(['blob:mock-0'])
  })

  it('spaceId 透传给 api（多空间前瞻）', async () => {
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [] })
    await useEmojiStore.getState().loadEmojis('space_x')
    expect(mocks.getEmojis).toHaveBeenCalledWith('space_x')
  })

  it('失败：静默降级（不抛出、清 loading、列表不变）', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    mocks.getEmojis.mockRejectedValue(new Error('网络错误'))
    await expect(useEmojiStore.getState().loadEmojis()).resolves.toBeUndefined()
    expect(useEmojiStore.getState().loading).toBe(false)
    expect(useEmojiStore.getState().emojis).toEqual([])
    expect(debugSpy).toHaveBeenCalled()
    debugSpy.mockRestore()
  })

  it('hasName：按名字命中本空间表情；未加载时自然 false', async () => {
    expect(useEmojiStore.getState().hasName('rice_face')).toBe(false)
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji()] })
    await useEmojiStore.getState().loadEmojis()
    expect(useEmojiStore.getState().hasName('rice_face')).toBe(true)
    expect(useEmojiStore.getState().hasName('nope')).toBe(false)
  })
})

describe('getBlobUrl 鉴权 blob 通道缓存', () => {
  it('未命中：返回 undefined 并异步拉取 → 成功后入缓存（objectURL）', async () => {
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji()] })
    await useEmojiStore.getState().loadEmojis()
    mocks.fetchEmojiBlob.mockResolvedValue(new Blob(['png-bytes'], { type: 'image/png' }))

    expect(useEmojiStore.getState().getBlobUrl('e1')).toBeUndefined()
    await vi.waitFor(() => {
      expect(useEmojiStore.getState().getBlobUrl('e1')).toBe('blob:mock-0')
    })
    // 拉取走鉴权通道：fetchEmojiBlob 收到的是表情相对路径（服务端 immutable，客户端缓存）
    expect(mocks.fetchEmojiBlob).toHaveBeenCalledWith('/api/v1/emojis/e1/file')
    // 命中后不再重复拉取
    expect(mocks.fetchEmojiBlob).toHaveBeenCalledTimes(1)
  })

  it('url 字段缺失：按 /api/v1/emojis/:id/file 兜底拼接', async () => {
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji({ url: undefined })] })
    await useEmojiStore.getState().loadEmojis()
    mocks.fetchEmojiBlob.mockResolvedValue(new Blob(['x']))
    useEmojiStore.getState().getBlobUrl('e1')
    await vi.waitFor(() => expect(createdUrls).toHaveLength(1))
    expect(mocks.fetchEmojiBlob).toHaveBeenCalledWith('/api/v1/emojis/e1/file')
  })

  it('拉取失败：返回 undefined + debug 日志，不崩溃不缓存', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji()] })
    await useEmojiStore.getState().loadEmojis()
    mocks.fetchEmojiBlob.mockRejectedValue(new Error('403'))
    expect(useEmojiStore.getState().getBlobUrl('e1')).toBeUndefined()
    await vi.waitFor(() => expect(debugSpy).toHaveBeenCalled())
    expect(Object.keys(useEmojiStore.getState().blobUrls)).toHaveLength(0)
    debugSpy.mockRestore()
  })

  it('ensureBlobUrl 幂等：并发触发只拉一次（in-flight 去重）', async () => {
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji()] })
    await useEmojiStore.getState().loadEmojis()
    let resolveBlob: (b: Blob) => void = () => {}
    mocks.fetchEmojiBlob.mockReturnValue(new Promise<Blob>((r) => { resolveBlob = r }))
    void useEmojiStore.getState().ensureBlobUrl('e1')
    void useEmojiStore.getState().ensureBlobUrl('e1')
    void useEmojiStore.getState().ensureBlobUrl('e1')
    resolveBlob(new Blob(['x']))
    await vi.waitFor(() => expect(Object.keys(useEmojiStore.getState().blobUrls)).toHaveLength(1))
    expect(mocks.fetchEmojiBlob).toHaveBeenCalledTimes(1)
  })

  it('世代守卫（审核 R-5②）：拉取期间 reset 后旧回调不写缓存、不产生 objectURL', async () => {
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji()] })
    await useEmojiStore.getState().loadEmojis()
    let resolveBlob: (b: Blob) => void = () => {}
    mocks.fetchEmojiBlob.mockReturnValue(new Promise<Blob>((r) => { resolveBlob = r }))
    const p = useEmojiStore.getState().ensureBlobUrl('e1')
    // 拉取挂起期间切服/登出（reset 清空 emojis）
    useEmojiStore.getState().reset()
    resolveBlob(new Blob(['x']))
    await p
    // 旧服回调被守卫拦截：不写缓存、不创建 objectURL（防跨服务器泄漏）
    expect(Object.keys(useEmojiStore.getState().blobUrls)).toHaveLength(0)
    expect(createdUrls).toHaveLength(0)
  })
})

describe('createFromPicker 上传', () => {
  it('成功：刷新列表 + success toast', async () => {
    mocks.createEmoji.mockResolvedValue({ code: 'OK', data: emoji() })
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji()] })
    const toastSpy = vi.spyOn(useUIStore.getState(), 'addToast')
    await useEmojiStore.getState().createFromPicker('rice_face', new File(['x'], 'a.png', { type: 'image/png' }))
    expect(mocks.createEmoji).toHaveBeenCalledWith(undefined, 'rice_face', expect.any(File))
    expect(useEmojiStore.getState().emojis).toHaveLength(1)
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }))
    toastSpy.mockRestore()
  })

  it('失败：原样抛出（由组件层映射错误码提示），不误报成功', async () => {
    mocks.createEmoji.mockRejectedValue(Object.assign(new Error('该表情名称已被占用'), { code: 'EMOJI_NAME_TAKEN' }))
    const toastSpy = vi.spyOn(useUIStore.getState(), 'addToast')
    await expect(useEmojiStore.getState().createFromPicker('rice_face', new File(['x'], 'a.png', { type: 'image/png' })))
      .rejects.toMatchObject({ code: 'EMOJI_NAME_TAKEN' })
    expect(toastSpy).not.toHaveBeenCalled()
    toastSpy.mockRestore()
  })
})

describe('removeEmoji 删除', () => {
  it('成功：局部移除 + revoke 该 objectURL + toast', async () => {
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji(), emoji({ id: 'e2', name: 'b' })] })
    await useEmojiStore.getState().loadEmojis()
    mocks.fetchEmojiBlob.mockResolvedValue(new Blob(['x']))
    useEmojiStore.getState().getBlobUrl('e1')
    await vi.waitFor(() => expect(createdUrls).toHaveLength(1))

    mocks.deleteEmoji.mockResolvedValue({ code: 'OK', data: { deleted: true, id: 'e1' } })
    const toastSpy = vi.spyOn(useUIStore.getState(), 'addToast')
    await useEmojiStore.getState().removeEmoji('e1')
    expect(mocks.deleteEmoji).toHaveBeenCalledWith('e1')
    expect(useEmojiStore.getState().emojis.map((e) => e.id)).toEqual(['e2'])
    expect(revokedUrls).toEqual(['blob:mock-0'])
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }))
    toastSpy.mockRestore()
  })

  it('失败：原样抛出，列表不动', async () => {
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji()] })
    await useEmojiStore.getState().loadEmojis()
    mocks.deleteEmoji.mockRejectedValue(Object.assign(new Error('没有权限'), { code: 'EMOJI_PERMISSION_DENIED' }))
    await expect(useEmojiStore.getState().removeEmoji('e1')).rejects.toMatchObject({ code: 'EMOJI_PERMISSION_DENIED' })
    expect(useEmojiStore.getState().emojis).toHaveLength(1)
  })
})

describe('applyEmojiBroadcast 广播消费', () => {
  it('emoji_created → 全量刷新', async () => {
    mocks.getEmojis.mockResolvedValueOnce({ code: 'OK', data: [] })
    await useEmojiStore.getState().loadEmojis()
    mocks.getEmojis.mockResolvedValueOnce({ code: 'OK', data: [emoji()] })
    useEmojiStore.getState().applyEmojiBroadcast('emoji_created', { id: 'e1', name: 'rice_face' } as { id?: string })
    await vi.waitFor(() => expect(useEmojiStore.getState().emojis).toHaveLength(1))
  })

  it('emoji_deleted → 局部移除 + revoke（幂等：未知 id 不动作）', async () => {
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji()] })
    await useEmojiStore.getState().loadEmojis()
    mocks.fetchEmojiBlob.mockResolvedValue(new Blob(['x']))
    useEmojiStore.getState().getBlobUrl('e1')
    await vi.waitFor(() => expect(createdUrls).toHaveLength(1))

    useEmojiStore.getState().applyEmojiBroadcast('emoji_deleted', { id: 'e1' })
    expect(useEmojiStore.getState().emojis).toEqual([])
    expect(revokedUrls).toEqual(['blob:mock-0'])
    // 幂等：重复广播同一 id 不再 revoke
    useEmojiStore.getState().applyEmojiBroadcast('emoji_deleted', { id: 'e1' })
    expect(revokedUrls).toEqual(['blob:mock-0'])
  })
})

describe('reset 生命周期（登出/切服）', () => {
  it('revoke 全部 objectURL 并清空列表', async () => {
    mocks.getEmojis.mockResolvedValue({ code: 'OK', data: [emoji(), emoji({ id: 'e2', name: 'b' })] })
    await useEmojiStore.getState().loadEmojis()
    mocks.fetchEmojiBlob.mockResolvedValue(new Blob(['x']))
    useEmojiStore.getState().getBlobUrl('e1')
    useEmojiStore.getState().getBlobUrl('e2')
    await vi.waitFor(() => expect(createdUrls).toHaveLength(2))

    useEmojiStore.getState().reset()
    expect(useEmojiStore.getState().emojis).toEqual([])
    expect(Object.keys(useEmojiStore.getState().blobUrls)).toHaveLength(0)
    expect(revokedUrls.sort()).toEqual(['blob:mock-0', 'blob:mock-1'])
    // 组件卸载不撤销的缓存策略下，reset 是唯一 revoke 批量入口（除删除单个）
  })
})

describe('权限口径（canManageEmojis / canDeleteEmoji）', () => {
  it('全局 owner/admin → 可管理', () => {
    useAuthStore.setState({ user: { id: 'u1', username: 'a', role: 'owner' } as any })
    expect(canManageEmojis()).toBe(true)
    useAuthStore.setState({ user: { id: 'u1', username: 'a', role: 'admin' } as any })
    expect(canManageEmojis()).toBe(true)
  })

  it('全局 member + 空间 Owner/Admin（presence members 口径）→ 可管理', () => {
    useAuthStore.setState({ user: { id: 'u1', username: 'a', role: 'member' } as any })
    expect(canManageEmojis()).toBe(false)
    usePresenceStore.setState({ members: [{ userId: 'u1', role: 'owner' } as any] })
    expect(canManageEmojis()).toBe(true)
    usePresenceStore.setState({ members: [{ userId: 'u1', role: 'admin' } as any] })
    expect(canManageEmojis()).toBe(true)
    // moderator 不算管理员（与服务端 Owner/Admin 口径一致）
    usePresenceStore.setState({ members: [{ userId: 'u1', role: 'moderator' } as any] })
    expect(canManageEmojis()).toBe(false)
  })

  it('删除：管理员可删任何人的；普通成员仅可删自己创建的', () => {
    useAuthStore.setState({ user: { id: 'u9', username: 'c', role: 'member' } as any })
    usePresenceStore.setState({ members: [] })
    expect(canDeleteEmoji('u9')).toBe(true)
    expect(canDeleteEmoji('u1')).toBe(false)
    usePresenceStore.setState({ members: [{ userId: 'u9', role: 'admin' } as any] })
    expect(canDeleteEmoji('u1')).toBe(true)
  })
})

describe('前端上传校验与服务端错误码映射', () => {
  const png = (size: number) => new File([new Uint8Array(size)], 'a.png', { type: 'image/png' })

  it('validateEmojiUpload：名称/大小/类型三关', () => {
    expect(validateEmojiUpload('rice_face', png(10))).toBeNull()
    expect(validateEmojiUpload('Rice!', png(10))).toMatch(/名称/)
    expect(validateEmojiUpload('a', png(10))).toMatch(/名称/)
    expect(validateEmojiUpload('rice_face', png(128 * 1024 + 1))).toMatch(/128KB/)
    expect(validateEmojiUpload('rice_face', new File(['x'], 'a.exe', { type: 'application/octet-stream' }))).toMatch(/PNG\/GIF\/WebP/)
  })

  it('mapEmojiError：错误码 → 中文；未知码回退 err.message', () => {
    expect(mapEmojiError(Object.assign(new Error('x'), { code: 'EMOJI_NAME_TAKEN' }))).toMatch('已被占用')
    expect(mapEmojiError(Object.assign(new Error('x'), { code: 'EMOJI_LIMIT_REACHED' }))).toMatch('上限')
    expect(mapEmojiError(Object.assign(new Error('自定义消息'), {}))).toBe('自定义消息')
  })
})
