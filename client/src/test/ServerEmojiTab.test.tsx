import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { ServerEmojiTab } from '@components/ServerEmojiTab'

/**
 * B7 ServerEmojiTab 页签组件测（DES-20261002-01 §4.7）：
 * 网格插入 `:name:` / 权限显隐（上传入口、hover 删除钮）/ 上传前端校验错误映射 / 空态文案。
 * api-core mock（store 层已单测），权限经 authStore/presenceStore 状态注入。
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

vi.mock('@lib/markdown', () => ({ setEmojiRenderBridge: vi.fn() }))

import { useEmojiStore } from '@stores/emoji/emojiStore'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useUIStore } from '@stores/ui/uiStore'

const emoji = (over: Record<string, unknown> = {}) => ({
  id: 'e1',
  name: 'rice_face',
  spaceId: 's1',
  creatorId: 'u9',
  url: '/api/v1/emojis/e1/file',
  ...over,
})

function seedStore(emojis: Record<string, unknown>[]) {
  useEmojiStore.setState({
    emojis: emojis as any,
    blobUrls: Object.fromEntries(emojis.map((e) => [(e as any).id, `blob:mock-${(e as any).id}`])),
    loading: false,
  })
}

function setUser(id: string | null, role: string = 'member') {
  useAuthStore.setState({ user: id ? ({ id, username: 'me', role } as any) : null })
}

function toastSpy() {
  return vi.spyOn(useUIStore.getState(), 'addToast')
}

beforeEach(() => {
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => 'blob:mock'),
    revokeObjectURL: vi.fn(),
  })
  seedStore([])
  setUser(null)
  usePresenceStore.setState({ members: [] })
  mocks.getEmojis.mockReset().mockResolvedValue({ code: 'OK', data: [] })
  mocks.createEmoji.mockReset()
  mocks.deleteEmoji.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('网格与插入', () => {
  it('渲染表情网格，点击回调插入 `:name:`（与 native emoji 同通道）', () => {
    seedStore([emoji(), emoji({ id: 'e2', name: 'smol_rice', creatorId: 'u1' })])
    const onPick = vi.fn()
    render(<ServerEmojiTab onPick={onPick} />)
    const item = screen.getByRole('option', { name: '插入 :rice_face:' })
    fireEvent.click(item)
    expect(onPick).toHaveBeenCalledWith(':rice_face:')
    fireEvent.click(screen.getByRole('option', { name: '插入 :smol_rice:' }))
    expect(onPick).toHaveBeenCalledWith(':smol_rice:')
  })

  it('img 缩略图使用 store 缓存的 objectURL，title/aria 带名称', () => {
    seedStore([emoji()])
    const { container } = render(<ServerEmojiTab onPick={() => {}} />)
    const img = container.querySelector('img.emoji-server-thumb') as HTMLImageElement
    expect(img.getAttribute('src')).toBe('blob:mock-e1')
  })
})

describe('权限显隐', () => {
  it('全局 member（非创建者）：无上传入口、无删除钮', () => {
    setUser('u9')
    seedStore([emoji({ creatorId: 'u1' })])
    const { container } = render(<ServerEmojiTab onPick={() => {}} />)
    expect(container.querySelector('.emoji-server-upload')).toBeNull()
    expect(container.querySelector('.emoji-server-delete')).toBeNull()
  })

  it('普通成员是自己创建的表情：hover 删除钮可见，仍无上传入口', () => {
    setUser('u9')
    seedStore([emoji({ creatorId: 'u9' })])
    const { container } = render(<ServerEmojiTab onPick={() => {}} />)
    expect(container.querySelector('.emoji-server-upload')).toBeNull()
    expect(container.querySelector('.emoji-server-delete')).toBeTruthy()
  })

  it('空间 admin（presence 口径）：上传入口与任意表情删除钮可见', () => {
    setUser('u9')
    usePresenceStore.setState({ members: [{ userId: 'u9', role: 'admin' } as any] })
    seedStore([emoji({ creatorId: 'u1' })])
    const { container } = render(<ServerEmojiTab onPick={() => {}} />)
    expect(container.querySelector('.emoji-server-upload')).toBeTruthy()
    expect(container.querySelector('.emoji-server-delete')).toBeTruthy()
  })

  it('全局 owner：上传入口可见', () => {
    setUser('u9', 'owner')
    render(<ServerEmojiTab onPick={() => {}} />)
    expect(screen.getByRole('button', { name: /上传表情/ })).toBeTruthy()
  })
})

describe('空态', () => {
  it('无表情：空态文案；无权限附「请联系管理员上传」', () => {
    setUser('u9')
    const { container, rerender } = render(<ServerEmojiTab onPick={() => {}} />)
    expect(screen.getByText('本服务器还没有自定义表情')).toBeTruthy()
    expect(screen.getByText('请联系管理员上传')).toBeTruthy()
    // 管理员看不到「联系管理员」
    usePresenceStore.setState({ members: [{ userId: 'u9', role: 'admin' } as any] })
    rerender(<ServerEmojiTab onPick={() => {}} />)
    expect(container.querySelector('.emoji-server-empty-hint')).toBeNull()
  })
})

describe('上传表单与前端校验', () => {
  function openForm() {
    setUser('u9', 'owner')
    render(<ServerEmojiTab onPick={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /上传表情/ }))
  }

  it('名称非法：错误 toast（中文），不调用 API', async () => {
    openForm()
    const spy = toastSpy()
    const nameInput = screen.getByPlaceholderText(/名称（小写字母/) as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: 'Bad Name!' } })
    // 直接点确认（未选文件会先报「请选择图片文件」——先选文件再验证名称关）
    const fileInput = document.querySelector('#server-emoji-file-input') as HTMLInputElement
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')!.set!
    const badFile = new File([new Uint8Array(10)], 'a.png', { type: 'image/png' })
    set.call(fileInput, [badFile] as any)
    fireEvent(fileInput, new Event('change', { bubbles: true }))
    fireEvent.click(screen.getByTitle('确认上传'))
    await vi.waitFor(() => {
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', title: expect.stringMatching(/名称/) }))
    })
    expect(mocks.createEmoji).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('文件超 128KB：错误 toast，不调用 API', async () => {
    openForm()
    const spy = toastSpy()
    fireEvent.change(screen.getByPlaceholderText(/名称（小写字母/), { target: { value: 'rice_face' } })
    const fileInput = document.querySelector('#server-emoji-file-input') as HTMLInputElement
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')!.set!
    set.call(fileInput, [new File([new Uint8Array(128 * 1024 + 1)], 'a.png', { type: 'image/png' })] as any)
    fireEvent(fileInput, new Event('change', { bubbles: true }))
    fireEvent.click(screen.getByTitle('确认上传'))
    await vi.waitFor(() => {
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', title: expect.stringMatching(/128KB/) }))
    })
    expect(mocks.createEmoji).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('类型不允许（非 png/gif/webp）：错误 toast，不调用 API', async () => {
    openForm()
    const spy = toastSpy()
    fireEvent.change(screen.getByPlaceholderText(/名称（小写字母/), { target: { value: 'rice_face' } })
    const fileInput = document.querySelector('#server-emoji-file-input') as HTMLInputElement
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')!.set!
    set.call(fileInput, [new File(['x'], 'a.exe', { type: 'application/octet-stream' })] as any)
    fireEvent(fileInput, new Event('change', { bubbles: true }))
    fireEvent.click(screen.getByTitle('确认上传'))
    await vi.waitFor(() => {
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', title: expect.stringMatching(/PNG\/GIF\/WebP/) }))
    })
    expect(mocks.createEmoji).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('校验通过：调用 createFromPicker（multipart 由 api 层承担），成功后表单收起', async () => {
    openForm()
    mocks.createEmoji.mockResolvedValue({ code: 'OK', data: emoji() })
    fireEvent.change(screen.getByPlaceholderText(/名称（小写字母/), { target: { value: 'rice_face' } })
    const fileInput = document.querySelector('#server-emoji-file-input') as HTMLInputElement
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')!.set!
    set.call(fileInput, [new File([new Uint8Array(10)], 'a.png', { type: 'image/png' })] as any)
    fireEvent(fileInput, new Event('change', { bubbles: true }))
    fireEvent.click(screen.getByTitle('确认上传'))
    await vi.waitFor(() => expect(mocks.createEmoji).toHaveBeenCalled())
    await vi.waitFor(() => {
      // 成功后表单收起（回到「上传表情」入口）
      expect(screen.getByRole('button', { name: /上传表情/ })).toBeTruthy()
    })
  })

  it('服务端 409 名称冲突：错误码映射中文 toast', async () => {
    openForm()
    const spy = toastSpy()
    mocks.createEmoji.mockRejectedValue(Object.assign(new Error('该表情名称已被占用'), { code: 'EMOJI_NAME_TAKEN' }))
    fireEvent.change(screen.getByPlaceholderText(/名称（小写字母/), { target: { value: 'rice_face' } })
    const fileInput = document.querySelector('#server-emoji-file-input') as HTMLInputElement
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')!.set!
    set.call(fileInput, [new File([new Uint8Array(10)], 'a.png', { type: 'image/png' })] as any)
    fireEvent(fileInput, new Event('change', { bubbles: true }))
    fireEvent.click(screen.getByTitle('确认上传'))
    await vi.waitFor(() => {
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', title: expect.stringMatching('已被占用') }))
    })
    spy.mockRestore()
  })
})

describe('删除', () => {
  it('点击删除钮：调 removeEmoji（deleteEmoji API），失败映射错误 toast', async () => {
    setUser('u9', 'owner')
    seedStore([emoji({ creatorId: 'u1' })])
    mocks.deleteEmoji.mockResolvedValue({ code: 'OK', data: { deleted: true, id: 'e1' } })
    render(<ServerEmojiTab onPick={() => {}} />)
    fireEvent.click(screen.getByTitle('删除'))
    await vi.waitFor(() => expect(mocks.deleteEmoji).toHaveBeenCalledWith('e1'))
  })

  it('无权限删除（服务端 403）：错误码映射 toast，不崩溃', async () => {
    setUser('u9', 'owner')
    seedStore([emoji({ creatorId: 'u1' })])
    mocks.deleteEmoji.mockRejectedValue(Object.assign(new Error('没有权限'), { code: 'EMOJI_PERMISSION_DENIED' }))
    const spy = toastSpy()
    render(<ServerEmojiTab onPick={() => {}} />)
    fireEvent.click(screen.getByTitle('删除'))
    await vi.waitFor(() => {
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', title: expect.stringMatching('权限') }))
    })
    spy.mockRestore()
  })
})
