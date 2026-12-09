import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import CloudFilesPanel from '@components/CloudFilesPanel'

// U20：原生 confirm/alert 已收敛——确认走 ConfirmDialog（mock Promise 化），错误走 toast 断言
vi.mock('@components/ui/ConfirmDialog', () => ({
  confirmDialog: vi.fn(),
}))
import { confirmDialog } from '@components/ui/ConfirmDialog'

// api-core 全部 mock：本文件只验证列表联动与各项操作走对了接口，不触网。
// 用 importOriginal 保留纯函数实现（如 verifyBlobChecksum / sha256Hex），
// 这样 checksum 校验用例跑的是真实摘要算法，而不是被 mock 掉的空壳。
vi.mock('@shared/api-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/api-core')>()
  return {
    ...actual,
    getCloudFSList: vi.fn(),
    getCloudFSUsage: vi.fn(),
    createCloudFSFolder: vi.fn(),
    uploadCloudFS: vi.fn(),
    deleteCloudFS: vi.fn(),
    downloadCloudFS: vi.fn(),
    downloadBlob: vi.fn(),
    previewCloudFS: vi.fn(),
    renameCloudFS: vi.fn(),
    moveCloudFS: vi.fn(),
    // 云文件第二批（T0-4）
    getCloudFSTrash: vi.fn(),
    restoreCloudFSTrash: vi.fn(),
    purgeCloudFSTrash: vi.fn(),
    emptyCloudFSTrash: vi.fn(),
    searchCloudFS: vi.fn(),
    downloadCloudFSWithChecksum: vi.fn(),
    previewCloudFSWithChecksum: vi.fn(),
    // 分享链接（DES-2026-0912-05）
    createCloudFileShare: vi.fn(),
    getCloudFileShares: vi.fn(),
    revokeCloudFileShare: vi.fn(),
  }
})
import {
  getCloudFSList, getCloudFSUsage, previewCloudFSWithChecksum, renameCloudFS, moveCloudFS,
  getCloudFSTrash, restoreCloudFSTrash, purgeCloudFSTrash, emptyCloudFSTrash, searchCloudFS,
  downloadCloudFSWithChecksum, sha256Hex,
  createCloudFileShare, getCloudFileShares, revokeCloudFileShare,
  setApiBase,
} from '@shared/api-core'
import { useUIStore } from '@stores/ui/uiStore'

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const MAPPINGS_KEY = 'folder_mappings'
const LOCAL_PATH = 'C:\\data\\proj'

const listData = () => ({
  code: 'OK',
  data: {
    path: '/',
    items: [
      { id: 'folder-1', name: '项目资料', type: 'folder', updatedAt: '2026-09-01 10:00' },
      { id: 'file-1', name: '说明.txt', type: 'file', size: '1KB', updatedAt: '2026-09-01 10:00' },
    ],
  },
})

const savedMapping = () => ({
  folderId: 'folder-1',
  folderName: '项目资料',
  localPath: LOCAL_PATH,
  lastSyncAt: null as string | null,
})

// U20：confirmDialog mock（默认「确认」= resolve(true)）
const confirmMock = confirmDialog as unknown as ReturnType<typeof vi.fn>
let selectDirectoryMock: ReturnType<typeof vi.fn>
let readDirectoryFilesMock: ReturnType<typeof vi.fn>

// 以文件名所在的单元格向上取行；限定在文件列表容器内查找，
// 避免与下方「已映射文件夹」区里的同名条目混淆。
// 注意这里不使用修复后才加上的 data 属性，这样修复前的失败原因就是「菜单永不挂载」本身
const fileList = () => screen.getByText('文件名').parentElement!.parentElement as HTMLElement

const folderRow = () => within(fileList()).getByText('项目资料').parentElement as HTMLElement

const waitForMenu = async () => {
  const el = await waitFor(() => {
    const found = document.querySelector('.ui-cmenu')
    if (!found) throw new Error('右键菜单尚未渲染')
    return found as HTMLElement
  })
  return el
}

const openFolderMenu = async () => {
  fireEvent.contextMenu(folderRow())
  return await waitForMenu()
}

// 两个 describe 共用的环境准备（electronAPI / 网络 mock / confirmDialog）
const setupCommonMocks = () => {
  vi.clearAllMocks()
  localStorage.clear()
  useUIStore.setState({ toasts: [] })
  ;(globalThis as any).ResizeObserver = StubResizeObserver
  confirmMock.mockResolvedValue(true)
  selectDirectoryMock = vi.fn().mockResolvedValue(LOCAL_PATH)
  readDirectoryFilesMock = vi.fn().mockResolvedValue([])
  ;(window as any).electronAPI = {
    selectDirectory: selectDirectoryMock,
    readDirectoryFiles: readDirectoryFilesMock,
    readLocalFile: vi.fn().mockResolvedValue(null),
    writeFileToPath: vi.fn().mockResolvedValue(true),
  }
  ;(getCloudFSList as any).mockResolvedValue(listData())
  ;(getCloudFSUsage as any).mockResolvedValue({ code: 'OK', data: { used: 1024, quota: 10240, usedPercent: 10 } })
  // 云文件第二批（T0-4）默认桩：各用例按需覆盖
  ;(getCloudFSTrash as any).mockResolvedValue({ code: 'OK', data: { items: [], retainDays: 30 } })
  ;(restoreCloudFSTrash as any).mockResolvedValue({ code: 'OK', data: { message: 'restored' } })
  ;(purgeCloudFSTrash as any).mockResolvedValue({ code: 'OK', data: { message: 'purged' } })
  ;(emptyCloudFSTrash as any).mockResolvedValue({ code: 'OK', data: { message: 'trash emptied', purged: 0 } })
  ;(searchCloudFS as any).mockResolvedValue({ code: 'OK', data: { items: [], query: '' } })
  ;(downloadCloudFSWithChecksum as any).mockResolvedValue({ blob: new Blob(['stub']), checksum: null })
  ;(previewCloudFSWithChecksum as any).mockResolvedValue({ blob: new Blob(['stub']), checksum: null })
  // 分享链接（DES-2026-0912-05）默认桩：各用例按需覆盖
  setApiBase('')
  ;(createCloudFileShare as any).mockResolvedValue({ code: 'OK', data: {} })
  ;(getCloudFileShares as any).mockResolvedValue({ code: 'OK', data: { items: [] } })
  ;(revokeCloudFileShare as any).mockResolvedValue({ code: 'OK', data: { id: 'share_1', revoked: true } })
}

describe('CloudFilesPanel 文件夹操作菜单', () => {
  beforeEach(() => {
    setupCommonMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as any).electronAPI
  })

  it('右键文件夹条目弹出菜单，点「映射到本地目录」调用选择目录接口并落库映射', async () => {
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')

    // 修复前：ContextMenu 缺 Trigger，菜单永不挂载，这里会超时
    const menu = await openFolderMenu()
    fireEvent.click(within(menu).getByText('映射到本地目录'))

    await waitFor(() => expect(selectDirectoryMock).toHaveBeenCalled())
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem(MAPPINGS_KEY) || '[]')).toEqual([savedMapping()])
    })
  })

  it('「更多操作」按钮左键弹出同一菜单（无需右键）', async () => {
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')

    fireEvent.click(screen.getByRole('button', { name: '项目资料 更多操作' }))

    const menu = await waitForMenu()
    expect(within(menu).getByText('映射到本地目录')).toBeInTheDocument()
  })

  it('已映射文件夹右键菜单给出映射路径，「取消映射」移除映射', async () => {
    localStorage.setItem(MAPPINGS_KEY, JSON.stringify([savedMapping()]))
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')

    const menu = await openFolderMenu()
    expect(within(menu).getByText(`已映射: ${LOCAL_PATH}`)).toBeInTheDocument()

    // 「取消映射」在菜单与「已映射文件夹」列表里各有一份，这里限定在菜单内取
    fireEvent.click(within(menu).getByText('取消映射'))

    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem(MAPPINGS_KEY) || '[]')).toEqual([])
    })
  })

  it('已映射文件夹右键「立即同步」拉取远程与本地清单并更新时间戳', async () => {
    localStorage.setItem(MAPPINGS_KEY, JSON.stringify([savedMapping()]))
    readDirectoryFilesMock.mockResolvedValue([{ name: '说明.txt', size: 1024, mtime: '2026-09-01' }])
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')

    const menu = await openFolderMenu()
    fireEvent.click(within(menu).getByText('立即同步'))

    await waitFor(() => expect(getCloudFSList).toHaveBeenCalledWith('/项目资料'))
    await waitFor(() => expect(readDirectoryFilesMock).toHaveBeenCalledWith(LOCAL_PATH))
    await waitFor(() => {
      const saved = JSON.parse(localStorage.getItem(MAPPINGS_KEY) || '[]')
      expect(saved[0].lastSyncAt).toBeTruthy()
    })
  })

  it('菜单 Trigger 不引入额外包裹，行仍是列表容器的直接子节点（网格布局不被破坏）', async () => {
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')

    const list = fileList()
    const rows = Array.from(list.querySelectorAll('[data-cloudfs-row]'))
    expect(rows).toHaveLength(2)
    rows.forEach(row => expect(row.parentElement).toBe(list))
  })
})

describe('CloudFilesPanel 预览 / 重命名 / 移动（T0-3 接线）', () => {
  let createObjectURLMock: ReturnType<typeof vi.fn>
  let revokeObjectURLMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    setupCommonMocks()
    createObjectURLMock = vi.fn(() => 'blob:mock-url')
    revokeObjectURLMock = vi.fn()
    ;(window.URL as any).createObjectURL = createObjectURLMock
    ;(window.URL as any).revokeObjectURL = revokeObjectURLMock
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as any).electronAPI
  })

  it('文件夹菜单「重命名」调用 renameCloudFS 并刷新列表', async () => {
    ;(renameCloudFS as any).mockResolvedValue({ code: 'OK', data: {} })
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')

    const menu = await openFolderMenu()
    fireEvent.click(within(menu).getByText('重命名'))

    // 弹窗输入框预填当前名称
    const input = await screen.findByDisplayValue('项目资料')
    fireEvent.change(input, { target: { value: '新名称' } })
    fireEvent.click(screen.getByText('确定'))

    await waitFor(() => expect(renameCloudFS).toHaveBeenCalledWith('/项目资料', '新名称'))
    await waitFor(() => expect(getCloudFSList).toHaveBeenCalledWith('/'))
  })

  it('重命名冲突时把服务端 chinese_message 提示给用户（不静默失败）', async () => {
    ;(renameCloudFS as any).mockRejectedValue(new Error('同名文件已存在'))
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')

    const menu = await openFolderMenu()
    fireEvent.click(within(menu).getByText('重命名'))
    const input = await screen.findByDisplayValue('项目资料')
    fireEvent.change(input, { target: { value: '新名称' } })
    fireEvent.click(screen.getByText('确定'))

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts
      expect(toasts.some(t => t.type === 'error' && t.content === '同名文件已存在')).toBe(true)
    })
    // 失败时弹窗保持打开，便于用户改名重试
    expect(screen.getByDisplayValue('新名称')).toBeInTheDocument()
  })

  it('文件行内「移动」调用 moveCloudFS 到所选目标文件夹', async () => {
    ;(moveCloudFS as any).mockResolvedValue({ code: 'OK', data: {} })
    render(<CloudFilesPanel />)
    await screen.findByText('说明.txt')

    fireEvent.click(screen.getByRole('button', { name: '移动' }))
    await screen.findByText(/移动到：/)

    // 默认选中当前目录下唯一的目标文件夹「项目资料」
    fireEvent.click(screen.getByText('确定'))

    await waitFor(() => expect(moveCloudFS).toHaveBeenCalledWith('/说明.txt', '/项目资料'))
    await waitFor(() => expect(getCloudFSList).toHaveBeenCalledWith('/'))
  })

  it('预览走 previewCloudFSWithChecksum 生成 ObjectURL，关闭预览时 revokeObjectURL', async () => {
    ;(previewCloudFSWithChecksum as any).mockResolvedValue({
      blob: new Blob(['hello preview'], { type: 'text/plain' }),
      checksum: null, // 历史文件不带校验头
    })
    render(<CloudFilesPanel />)
    await screen.findByText('说明.txt')

    fireEvent.click(screen.getByRole('button', { name: '预览' }))

    await waitFor(() => expect(previewCloudFSWithChecksum).toHaveBeenCalledWith('/说明.txt'))
    await waitFor(() => expect(createObjectURLMock).toHaveBeenCalled())
    // 文本内容内联渲染
    await screen.findByText('hello preview')

    fireEvent.click(screen.getByText('关闭'))

    await waitFor(() => expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:mock-url'))
  })

  it('白名单外类型（.html）不请求预览接口，直接退化为下载', async () => {
    ;(getCloudFSList as any).mockResolvedValue({
      code: 'OK',
      data: {
        path: '/',
        items: [{ id: 'file-html', name: 'index.html', type: 'file', size: '1KB', updatedAt: '2026-09-01 10:00' }],
      },
    })
    render(<CloudFilesPanel />)
    await screen.findByText('index.html')

    fireEvent.click(screen.getByRole('button', { name: '预览' }))

    await waitFor(() => expect(downloadCloudFSWithChecksum as any).toHaveBeenCalledWith('/index.html'))
    expect(previewCloudFSWithChecksum).not.toHaveBeenCalled()
  })
})

// ===== 云文件第二批（T0-4）：回收站 / 搜索 / 下载完整性校验 =====

const pad2 = (n: number) => String(n).padStart(2, '0')
// 服务端给的是 "YYYY-MM-DD HH:mm"（非 ISO），测试里按同样格式构造
const fmtServerTime = (d: Date) =>
  `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`

const trashData = (items: any[]) => ({ code: 'OK', data: { items, retainDays: 30 } })
const deletedAgo = (days: number) => fmtServerTime(new Date(Date.now() - days * 86400000))
const expiresIn = (days: number) => fmtServerTime(new Date(Date.now() + days * 86400000))

const trashFileItem = () => ({
  id: 'trash-1',
  name: '旧文件.txt',
  type: 'file',
  path: '/旧文件.txt',
  size: '1KB',
  deletedAt: deletedAgo(2),
  expiresAt: expiresIn(10),
})

const searchHit = () => ({
  id: 'hit-1',
  name: '说明.txt',
  type: 'file',
  path: '/项目资料/说明.txt',
  size: '2KB',
  uploadBy: '张三',
  updatedAt: '2026-09-02 10:00',
})

const enterTrashView = async () => {
  render(<CloudFilesPanel />)
  await screen.findByText('项目资料')
  fireEvent.click(screen.getByRole('button', { name: '回收站' }))
  await waitFor(() => expect(getCloudFSTrash).toHaveBeenCalled())
}

describe('CloudFilesPanel 回收站（T0-4 接线）', () => {
  beforeEach(() => {
    setupCommonMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as any).electronAPI
  })

  it('切到回收站列出顶层已删条目：删除时间 + 剩余天数', async () => {
    const file = trashFileItem()
    ;(getCloudFSTrash as any).mockResolvedValue(trashData([
      file,
      {
        id: 'trash-2', name: '旧资料', type: 'folder', path: '/旧资料',
        deletedAt: deletedAgo(1), expiresAt: expiresIn(29),
      },
    ]))
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')
    // 未进入回收站视图前不应请求回收站接口
    expect(getCloudFSTrash).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '回收站' }))

    await screen.findByText('旧文件.txt')
    expect(screen.getByText('旧资料')).toBeInTheDocument()
    expect(screen.getByText(file.deletedAt)).toBeInTheDocument()
    expect(screen.getByText('10 天')).toBeInTheDocument()
    expect(screen.getByText('29 天')).toBeInTheDocument()
  })

  it('回收站为空时给出明确空态与保留天数说明', async () => {
    await enterTrashView()

    await screen.findByText('回收站是空的')
    expect(screen.getByText(/保留 30 天/)).toBeInTheDocument()
  })

  it('「还原」调用还原接口并刷新回收站与当前目录', async () => {
    ;(getCloudFSTrash as any).mockResolvedValue(trashData([trashFileItem()]))
    await enterTrashView()
    await screen.findByText('旧文件.txt')

    fireEvent.click(screen.getByRole('button', { name: '旧文件.txt 还原' }))

    await waitFor(() => expect(restoreCloudFSTrash).toHaveBeenCalledWith({ id: 'trash-1', path: '/旧文件.txt' }))
    await waitFor(() => expect(getCloudFSTrash).toHaveBeenCalledTimes(2))
    expect(useUIStore.getState().toasts.some(t => t.type === 'success')).toBe(true)
  })

  it('「还原」失败时展示服务端 chinese_message（不静默失败）', async () => {
    ;(getCloudFSTrash as any).mockResolvedValue(trashData([trashFileItem()]))
    ;(restoreCloudFSTrash as any).mockRejectedValue(new Error('同名文件已存在'))
    await enterTrashView()
    await screen.findByText('旧文件.txt')

    fireEvent.click(screen.getByRole('button', { name: '旧文件.txt 还原' }))

    await waitFor(() => {
      expect(useUIStore.getState().toasts.some(t => t.type === 'error' && t.content === '同名文件已存在')).toBe(true)
    })
  })

  it('「彻底删除」经确认后调用清除接口并刷新回收站', async () => {
    ;(getCloudFSTrash as any).mockResolvedValue(trashData([trashFileItem()]))
    await enterTrashView()
    await screen.findByText('旧文件.txt')

    fireEvent.click(screen.getByRole('button', { name: '旧文件.txt 彻底删除' }))

    // U20：确认改为 await confirmDialog(...)，异步时序用 waitFor 断言
    await waitFor(() => expect(confirmMock).toHaveBeenCalled())
    await waitFor(() => expect(purgeCloudFSTrash).toHaveBeenCalledWith({ id: 'trash-1', path: '/旧文件.txt' }))
    await waitFor(() => expect(getCloudFSTrash).toHaveBeenCalledTimes(2))
  })

  it('「清空回收站」必须二次确认：确认前不发请求，确认后调用清空接口', async () => {
    ;(getCloudFSTrash as any).mockResolvedValue(trashData([trashFileItem()]))
    await enterTrashView()
    await screen.findByText('旧文件.txt')

    fireEvent.click(screen.getByRole('button', { name: '清空回收站' }))

    // 弹窗出现，但未确认前不得调用不可逆接口
    await screen.findByText('确认清空')
    expect(emptyCloudFSTrash).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '确认清空' }))

    await waitFor(() => expect(emptyCloudFSTrash).toHaveBeenCalled())
    await waitFor(() => expect(getCloudFSTrash).toHaveBeenCalledTimes(2))
  })
})

describe('CloudFilesPanel 搜索（T0-4 接线）', () => {
  beforeEach(() => {
    setupCommonMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as any).electronAPI
  })

  it('输入关键词调用搜索接口，结果展示命中文件与所在路径', async () => {
    ;(searchCloudFS as any).mockResolvedValue({ code: 'OK', data: { items: [searchHit()], query: '说明' } })
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')

    fireEvent.change(screen.getByLabelText('搜索云文件'), { target: { value: '说明' } })

    await waitFor(() => expect(searchCloudFS).toHaveBeenCalledWith('说明'))
    // 跨目录命中：完整路径必须展示出来，否则用户不知道该文件在哪
    await screen.findByText('/项目资料/说明.txt')
    expect(screen.getByText('2KB')).toBeInTheDocument()
    expect(screen.getByText('张三')).toBeInTheDocument()
  })

  it('搜索中显示加载态，无命中时显示无结果', async () => {
    let resolveSearch: (v: any) => void = () => {}
    ;(searchCloudFS as any).mockReturnValue(new Promise(r => { resolveSearch = r }))
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')

    fireEvent.change(screen.getByLabelText('搜索云文件'), { target: { value: 'zzz' } })

    await screen.findByText('搜索中…')
    resolveSearch({ code: 'OK', data: { items: [], query: 'zzz' } })
    await screen.findByText(/未找到匹配/)
  })

  it('搜索失败时展示服务端 chinese_message', async () => {
    ;(searchCloudFS as any).mockRejectedValue(new Error('搜索关键词不能为空'))
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')

    fireEvent.change(screen.getByLabelText('搜索云文件'), { target: { value: 'x' } })

    await screen.findByText('搜索关键词不能为空')
  })

  it('清空搜索恢复原目录列表', async () => {
    ;(searchCloudFS as any).mockResolvedValue({ code: 'OK', data: { items: [searchHit()], query: '说明' } })
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')

    fireEvent.change(screen.getByLabelText('搜索云文件'), { target: { value: '说明' } })
    await screen.findByText('/项目资料/说明.txt')

    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }))

    await waitFor(() => expect(screen.queryByText('/项目资料/说明.txt')).toBeNull())
    // 原目录列表回来了
    expect(screen.getByText('文件名')).toBeInTheDocument()
    expect(screen.getByText('项目资料')).toBeInTheDocument()
  })

  it('点击「定位」跳到命中文件所在目录', async () => {
    ;(searchCloudFS as any).mockResolvedValue({ code: 'OK', data: { items: [searchHit()], query: '说明' } })
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')

    fireEvent.change(screen.getByLabelText('搜索云文件'), { target: { value: '说明' } })
    await screen.findByText('/项目资料/说明.txt')

    fireEvent.click(screen.getByRole('button', { name: '说明.txt 定位' }))

    await waitFor(() => expect(getCloudFSList).toHaveBeenCalledWith('/项目资料'))
    await waitFor(() => expect(screen.queryByText('/项目资料/说明.txt')).toBeNull())
  })
})

describe('CloudFilesPanel 下载完整性校验（T0-4 接线）', () => {
  let createObjectURLMock: ReturnType<typeof vi.fn>
  let revokeObjectURLMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    setupCommonMocks()
    createObjectURLMock = vi.fn(() => 'blob:mock-url')
    revokeObjectURLMock = vi.fn()
    ;(window.URL as any).createObjectURL = createObjectURLMock
    ;(window.URL as any).revokeObjectURL = revokeObjectURLMock
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as any).electronAPI
  })

  const clickRowDownload = async () => {
    render(<CloudFilesPanel />)
    await screen.findByText('说明.txt')
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
  }

  it('响应头校验值与实际内容不符时报错，且不生成下载文件', async () => {
    // 服务端声明的摘要与 Blob 真实 sha256 不一致（内容被篡改/截断）
    ;(downloadCloudFSWithChecksum as any).mockResolvedValue({
      blob: new Blob(['tampered content']),
      checksum: 'f'.repeat(64),
    })
    await clickRowDownload()

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts
      expect(toasts.some(t => t.type === 'error' && /完整性校验失败/.test(t.content || ''))).toBe(true)
    })
    expect(downloadCloudFSWithChecksum).toHaveBeenCalledWith('/说明.txt')
    // 校验不过就不能落盘
    expect(createObjectURLMock).not.toHaveBeenCalled()
  })

  it('校验值一致时正常落盘并提示校验通过', async () => {
    const blob = new Blob(['verified content'])
    const digest = await sha256Hex(await blob.arrayBuffer())
    ;(downloadCloudFSWithChecksum as any).mockResolvedValue({ blob, checksum: digest })
    await clickRowDownload()

    await waitFor(() => expect(createObjectURLMock).toHaveBeenCalled())
    expect(useUIStore.getState().toasts.some(t => t.type === 'error')).toBe(false)
    expect(useUIStore.getState().toasts.some(t => /完整性校验通过/.test(t.title))).toBe(true)
  })

  it('响应未带 X-File-Checksum（历史文件）时不报错，正常落盘', async () => {
    ;(downloadCloudFSWithChecksum as any).mockResolvedValue({ blob: new Blob(['legacy file']), checksum: null })
    await clickRowDownload()

    await waitFor(() => expect(createObjectURLMock).toHaveBeenCalled())
    expect(useUIStore.getState().toasts.some(t => t.type === 'error')).toBe(false)
  })

  it('下载接口报错时展示错误信息（不静默失败）', async () => {
    ;(downloadCloudFSWithChecksum as any).mockRejectedValue(new Error('下载失败: 未授权'))
    await clickRowDownload()

    await waitFor(() => {
      expect(useUIStore.getState().toasts.some(t => t.type === 'error' && t.content === '下载失败: 未授权')).toBe(true)
    })
    expect(createObjectURLMock).not.toHaveBeenCalled()
  })
})

// ===== 审计 N12：映射同步下载接入 sha256 校验 =====
// 修复前同步循环用裸 downloadBlob 落盘，绕过了主下载路径的校验；
// 修复后与 handleDownload 走同一段 downloadCloudFSWithChecksum + verifyBlobChecksum。
describe('CloudFilesPanel 映射同步下载校验（N12）', () => {
  let writeFileToPathMock: ReturnType<typeof vi.fn>

  const triggerSync = async () => {
    localStorage.setItem(MAPPINGS_KEY, JSON.stringify([savedMapping()]))
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')
    const menu = await openFolderMenu()
    fireEvent.click(within(menu).getByText('立即同步'))
    // 同步收尾：lastSyncAt 写回 localStorage
    await waitFor(() => {
      const saved = JSON.parse(localStorage.getItem(MAPPINGS_KEY) || '[]')
      expect(saved[0].lastSyncAt).toBeTruthy()
    })
  }

  beforeEach(() => {
    setupCommonMocks()
    writeFileToPathMock = vi.fn().mockResolvedValue(true)
    ;(window as any).electronAPI = {
      selectDirectory: selectDirectoryMock,
      readDirectoryFiles: vi.fn().mockResolvedValue([]),
      readLocalFile: vi.fn().mockResolvedValue(null),
      writeFileToPath: writeFileToPathMock,
    }
    // 根目录与同步目录共用 listData()：远程 file 仅「说明.txt」，本地为空 → toDownload=[说明.txt]
    ;(getCloudFSList as any).mockResolvedValue(listData())
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as any).electronAPI
  })

  it('校验值与内容不一致时跳过该文件并提示，不写入映射目录', async () => {
    ;(downloadCloudFSWithChecksum as any).mockResolvedValue({
      blob: new Blob(['tampered content']),
      checksum: 'f'.repeat(64),
    })

    await triggerSync()

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts
      expect(toasts.some(t => t.type === 'error' && /完整性校验失败/.test(t.content || ''))).toBe(true)
    })
    // 校验不过绝不能落盘
    expect(writeFileToPathMock).not.toHaveBeenCalled()
    // 单文件跳过不中断整个同步
    expect(downloadCloudFSWithChecksum).toHaveBeenCalledWith('/项目资料/说明.txt')
  })

  it('校验一致时正常写入映射目录', async () => {
    const blob = new Blob(['sync content'])
    const digest = await sha256Hex(await blob.arrayBuffer())
    ;(downloadCloudFSWithChecksum as any).mockResolvedValue({ blob, checksum: digest })

    await triggerSync()

    await waitFor(() => expect(writeFileToPathMock).toHaveBeenCalledTimes(1))
    expect(writeFileToPathMock).toHaveBeenCalledWith(LOCAL_PATH, '说明.txt', expect.any(ArrayBuffer))
    expect(useUIStore.getState().toasts.some(t => t.type === 'error')).toBe(false)
  })

  it('历史文件未带校验头（checksum=null）时不报错，正常写入', async () => {
    ;(downloadCloudFSWithChecksum as any).mockResolvedValue({ blob: new Blob(['legacy file']), checksum: null })

    await triggerSync()

    await waitFor(() => expect(writeFileToPathMock).toHaveBeenCalledWith(LOCAL_PATH, '说明.txt', expect.any(ArrayBuffer)))
    expect(useUIStore.getState().toasts.some(t => t.type === 'error')).toBe(false)
  })

  it('下载接口报错时跳过该文件并提示文件名，不写入映射目录', async () => {
    ;(downloadCloudFSWithChecksum as any).mockRejectedValue(new Error('下载失败: HTTP 500'))

    await triggerSync()

    await waitFor(() => {
      const toasts = useUIStore.getState().toasts
      expect(toasts.some(t => t.type === 'error' && t.content === '说明.txt: 下载失败: HTTP 500')).toBe(true)
    })
    expect(writeFileToPathMock).not.toHaveBeenCalled()
  })
})

// ===== 分享链接（DES-2026-0912-05 §9 客户端接线）=====

const shareCreatedData = (over: Record<string, unknown> = {}) => ({
  code: 'OK',
  data: {
    id: 'share_1',
    fileId: 'file-1',
    token: 'tok-plain-value',
    tokenPrefix: 'tok-plain',
    sharePath: '/api/v1/share/tok-plain-value',
    expiresAt: '2026-10-07T00:00:00Z',
    maxDownloads: 0,
    requiresPassword: false,
    ...over,
  },
})

const shareRow = (over: Record<string, unknown> = {}) => ({
  id: 'share_1',
  fileId: 'file-1',
  fileName: '说明.txt',
  tokenPrefix: 'abcdefgh',
  requiresPassword: false,
  expiresAt: '2026-10-07T00:00:00Z',
  maxDownloads: 5,
  downloadCount: 2,
  createdAt: '2026-09-30T00:00:00Z',
  revoked: false,
  expired: false,
  ...over,
})

const openShareDialog = async () => {
  render(<CloudFilesPanel />)
  await screen.findByText('说明.txt')
  fireEvent.click(screen.getByRole('button', { name: '说明.txt 分享' }))
  await screen.findByText('创建分享链接')
}

describe('CloudFilesPanel 分享创建（DES-2026-0912-05）', () => {
  beforeEach(() => {
    setupCommonMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as any).electronAPI
  })

  it('行内「分享」按钮打开对话框，默认档位（7 天/不限/无密码）创建，展示 API base 拼接的链接', async () => {
    setApiBase('http://10.0.0.2:8080')
    ;(createCloudFileShare as any).mockResolvedValue(shareCreatedData())
    await openShareDialog()

    fireEvent.click(screen.getByText('创建分享链接'))

    await waitFor(() => expect(createCloudFileShare).toHaveBeenCalledWith({
      fileId: 'file-1', expiresInDays: 7, password: '', maxDownloads: 0,
    }))
    // 明文链接只在此展示一次；api base 拼接 sharePath（服务端未下发 url）
    const linkInput = await screen.findByLabelText('分享链接')
    expect((linkInput as HTMLInputElement).value).toBe('http://10.0.0.2:8080/api/v1/share/tok-plain-value')
    // 服务端不存明文 token，必须警示用户立即复制
    expect(screen.getByText(/只展示这一次/)).toBeInTheDocument()
  })

  it('服务端下发 url（PublicAddress 口径）时优先展示服务端链接', async () => {
    setApiBase('http://10.0.0.2:8080')
    ;(createCloudFileShare as any).mockResolvedValue(shareCreatedData({
      url: 'https://files.example.com/api/v1/share/tok-plain-value',
    }))
    await openShareDialog()

    fireEvent.click(screen.getByText('创建分享链接'))

    const linkInput = await screen.findByLabelText('分享链接')
    expect((linkInput as HTMLInputElement).value).toBe('https://files.example.com/api/v1/share/tok-plain-value')
  })

  it('输入密码后创建，密码透传给创建接口', async () => {
    ;(createCloudFileShare as any).mockResolvedValue(shareCreatedData({ requiresPassword: true }))
    await openShareDialog()

    fireEvent.change(screen.getByLabelText('分享密码'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByText('创建分享链接'))

    await waitFor(() => expect(createCloudFileShare).toHaveBeenCalledWith({
      fileId: 'file-1', expiresInDays: 7, password: 'secret', maxDownloads: 0,
    }))
  })

  it('复制按钮把链接写入剪贴板并提示仅此一次', async () => {
    setApiBase('http://10.0.0.2:8080')
    ;(createCloudFileShare as any).mockResolvedValue(shareCreatedData())
    const writeTextMock = vi.fn().mockResolvedValue(undefined)
    // happy-dom 的 navigator.clipboard 仅有 getter，必须用 defineProperty 覆盖
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: writeTextMock }, configurable: true })
    await openShareDialog()

    fireEvent.click(screen.getByText('创建分享链接'))
    await screen.findByLabelText('分享链接')
    fireEvent.click(screen.getByText('复制链接'))

    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith('http://10.0.0.2:8080/api/v1/share/tok-plain-value'))
    expect(useUIStore.getState().toasts.some(t => t.type === 'success' && t.title === '链接已复制')).toBe(true)
  })

  it('创建失败：服务端文案显示在对话框内（role=alert），对话框保持打开', async () => {
    ;(createCloudFileShare as any).mockRejectedValue(new Error('操作过于频繁，请稍后再试'))
    await openShareDialog()

    fireEvent.click(screen.getByText('创建分享链接'))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('操作过于频繁，请稍后再试'))
    // 对话框保持打开，便于调整参数重试
    expect(screen.getByText('创建分享链接')).toBeInTheDocument()
  })

  it('创建失败且为技术性文案（HTTP 429 限流）时按错误码映射中文', async () => {
    ;(createCloudFileShare as any).mockRejectedValue(Object.assign(new Error('HTTP 429'), { code: 'SYSTEM_RATE_LIMITED' }))
    await openShareDialog()

    fireEvent.click(screen.getByText('创建分享链接'))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('操作过于频繁，请稍后再试'))
  })

  it('文件右键菜单含「分享…」入口并打开同一对话框', async () => {
    render(<CloudFilesPanel />)
    await screen.findByText('说明.txt')

    fireEvent.contextMenu(screen.getByText('说明.txt').parentElement as HTMLElement)
    const menu = await waitForMenu()
    fireEvent.click(within(menu).getByText('分享…'))

    await screen.findByText('创建分享链接')
  })
})

describe('CloudFilesPanel 我的分享（DES-2026-0912-05）', () => {
  beforeEach(() => {
    setupCommonMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as any).electronAPI
  })

  const enterSharesView = async () => {
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')
    // 未进入分享视图前不应请求列表接口
    expect(getCloudFileShares).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '我的分享' }))
    await waitFor(() => expect(getCloudFileShares).toHaveBeenCalled())
  }

  it('列表展示文件名/状态/密码/下载次数，服务端未再返回链接（无复制入口）', async () => {
    ;(getCloudFileShares as any).mockResolvedValue({
      code: 'OK',
      data: {
        items: [
          // lastAccessAt 动态取「2 小时前」：相对时间断言不随日期漂移（A10-S1）
          shareRow({ lastAccessAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString() }),
          // 第二行用不同次数与状态，避免「2 / 5」多元素匹配歧义
          shareRow({ id: 'share_2', revoked: true, fileName: undefined, fileDeleted: true, downloadCount: 3, maxDownloads: 0 }),
        ],
      },
    })
    await enterSharesView()

    await screen.findByText('说明.txt')
    expect(screen.getByText('有效中')).toBeInTheDocument()
    expect(screen.getByText('已撤销')).toBeInTheDocument()
    // A10-S1：「下载 / 最后访问」双值列——「N / M · 相对时间」，从未访问显示「—」
    expect(screen.getByText('2 / 5 · 2 小时前')).toBeInTheDocument()
    expect(screen.getByText('3 / 不限 · —')).toBeInTheDocument()
    expect(screen.getByText('（文件已删除）')).toBeInTheDocument()
    // 列表接口永不返回明文 token：不存在「复制链接」入口
    expect(screen.queryByText('复制链接')).toBeNull()
  })

  it('撤销经确认后调用撤销接口并刷新列表', async () => {
    ;(getCloudFileShares as any).mockResolvedValue({ code: 'OK', data: { items: [shareRow()] } })
    await enterSharesView()
    await screen.findByText('说明.txt')

    fireEvent.click(screen.getByRole('button', { name: '说明.txt 撤销分享' }))

    // U20：确认改为 await confirmDialog(...)，异步时序用 waitFor 断言
    await waitFor(() => expect(confirmMock).toHaveBeenCalled())
    await waitFor(() => expect(revokeCloudFileShare).toHaveBeenCalledWith('share_1'))
    await waitFor(() => expect(getCloudFileShares).toHaveBeenCalledTimes(2))
    expect(useUIStore.getState().toasts.some(t => t.type === 'success' && t.title === '分享已撤销')).toBe(true)
  })

  it('已撤销的行禁用撤销按钮', async () => {
    ;(getCloudFileShares as any).mockResolvedValue({ code: 'OK', data: { items: [shareRow({ revoked: true })] } })
    await enterSharesView()

    await screen.findByText('已撤销')
    expect(screen.getByRole('button', { name: '说明.txt 撤销分享' })).toBeDisabled()
  })

  it('撤销失败展示中文兜底（403 非创建者/管理员）', async () => {
    ;(getCloudFileShares as any).mockResolvedValue({ code: 'OK', data: { items: [shareRow()] } })
    ;(revokeCloudFileShare as any).mockRejectedValue(new Error('没有操作权限'))
    await enterSharesView()
    await screen.findByText('说明.txt')

    fireEvent.click(screen.getByRole('button', { name: '说明.txt 撤销分享' }))

    await waitFor(() => {
      expect(useUIStore.getState().toasts.some(t => t.type === 'error' && t.content === '没有操作权限')).toBe(true)
    })
  })

  it('撤销遇限流（HTTP 429 无中文文案）时按错误码映射中文提示', async () => {
    ;(getCloudFileShares as any).mockResolvedValue({ code: 'OK', data: { items: [shareRow()] } })
    ;(revokeCloudFileShare as any).mockRejectedValue(Object.assign(new Error('HTTP 429'), { code: 'SYSTEM_RATE_LIMITED' }))
    await enterSharesView()
    await screen.findByText('说明.txt')

    fireEvent.click(screen.getByRole('button', { name: '说明.txt 撤销分享' }))

    await waitFor(() => {
      expect(useUIStore.getState().toasts.some(t => t.type === 'error' && t.content === '操作过于频繁，请稍后再试')).toBe(true)
    })
  })

  it('分享列表为空时给出空态指引', async () => {
    await enterSharesView()

    await screen.findByText('还没有创建过分享链接')
  })
})

// ===== U21 云文件操作收纳（DES-20261002-01 §5）=====
// 文件行：主操作（预览/下载）常驻，次要操作（分享/重命名/移动/删除）
// 收纳为 hover/focus-within 显隐 + 行尾「⋯」全量菜单；文件夹行维持原状。
describe('CloudFilesPanel U21 文件行操作收纳', () => {
  beforeEach(() => {
    setupCommonMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as any).electronAPI
  })

  const fileRow = () => within(fileList()).getByText('说明.txt').parentElement as HTMLElement

  it('文件行常驻主操作（预览/下载）与行尾「⋯」，次要操作按钮带收纳 class（hover 显隐由 CSS 驱动）', async () => {
    render(<CloudFilesPanel />)
    await screen.findByText('说明.txt')

    const row = fileRow()
    expect(within(row).getByTitle('预览')).toBeInTheDocument()
    expect(within(row).getByTitle('下载')).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: '说明.txt 更多操作' })).toBeInTheDocument()
    // 次要操作仍挂载（键盘 focus-within 可达），但归入收纳 class，视觉上按行悬停显隐
    for (const t of ['分享', '重命名', '移动', '删除']) {
      expect(within(row).getByTitle(t)).toHaveClass('cloudfs-action-secondary')
    }
    // 常驻按钮不得被误收纳
    expect(within(row).getByTitle('预览')).not.toHaveClass('cloudfs-action-secondary')
    expect(within(row).getByTitle('下载')).not.toHaveClass('cloudfs-action-secondary')
  })

  it('文件行「⋯」左键弹出与右键同源的菜单：分享/预览/下载/重命名/移动/删除全量可达', async () => {
    render(<CloudFilesPanel />)
    await screen.findByText('说明.txt')

    fireEvent.click(within(fileRow()).getByRole('button', { name: '说明.txt 更多操作' }))
    const menu = await waitForMenu()
    for (const label of ['分享…', '预览', '下载', '重命名', '移动到…', '删除']) {
      expect(within(menu).getByText(label)).toBeInTheDocument()
    }
  })

  it('文件夹行维持原状：删除按钮常驻（不收纳）且「⋯」菜单仍可达', async () => {
    render(<CloudFilesPanel />)
    await screen.findByText('项目资料')

    const fRow = folderRow()
    expect(within(fRow).getByTitle('删除')).not.toHaveClass('cloudfs-action-secondary')
    fireEvent.click(within(fRow).getByRole('button', { name: '项目资料 更多操作' }))
    const menu = await waitForMenu()
    expect(within(menu).getByText('映射到本地目录')).toBeInTheDocument()
  })
})
