import { useState, useEffect, useRef } from 'react'
import {
  getCloudFSList, createCloudFSFolder, uploadCloudFS, deleteCloudFS,
  getCloudFSUsage, previewCloudFSWithChecksum, renameCloudFS, moveCloudFS,
  // 云文件第二批（T0-4）：回收站 / 搜索 / 下载完整性校验
  getCloudFSTrash, restoreCloudFSTrash, purgeCloudFSTrash, emptyCloudFSTrash, searchCloudFS,
  downloadCloudFSWithChecksum, verifyBlobChecksum,
  // 分享链接（DES-2026-0912-05 §9 客户端接线）
  createCloudFileShare, getCloudFileShares, revokeCloudFileShare,
  buildShareLink, validateShareForm, describeShareStatus, formatShareDownloads, mapShareError,
  getApiBase,
} from '../../shared/api-core'
import type { CloudFSTrashItem, CloudFSSearchItem, CloudFileShareItem, CloudFileShareCreated } from '../../shared/api-core'
import { formatRelativeTime } from '@lib/relativeTime'
import { useUIStore } from '@stores/ui/uiStore'
import { UiContextMenu, UiDialog, UiSelect } from '@components/ui'
import { confirmDialog } from '@components/ui/ConfirmDialog'
import type { UiContextMenuItemData, UiSelectOption } from '@components/ui'
import {
  Folder, FileText, Image, Film, Music, Upload, Download, Trash2, ChevronRight,
  Plus, X, Eye, FolderPlus, HardDrive, MapPin, RefreshCw, Unlink, ArrowLeft, MoreVertical,
  Pencil, FolderInput, Loader2, Search, RotateCcw, LocateFixed, Share2, Copy, Ban
} from 'lucide-react'

interface CloudFile {
  id: string
  name: string
  type: 'folder' | 'file'
  size?: string
  uploadBy?: string
  updatedAt: string
}

interface FolderMapping {
  folderId: string
  folderName: string
  localPath: string
  lastSyncAt: string | null
}

interface LocalFileInfo {
  name: string
  size: number
  mtime: string
}

const MAPPINGS_KEY = 'folder_mappings'

function loadMappings(): FolderMapping[] {
  try {
    return JSON.parse(localStorage.getItem(MAPPINGS_KEY) || '[]')
  } catch {
    return []
  }
}

function saveMappings(mappings: FolderMapping[]) {
  localStorage.setItem(MAPPINGS_KEY, JSON.stringify(mappings))
}


// 剩余天数：服务端 expiresAt / deletedAt 均为 "YYYY-MM-DD HH:mm"（非 ISO），
// 直接 new Date() 在部分引擎下解析失败，故先把空格换成 T。
function parseServerTime(value: string): number | null {
  const t = new Date(value.replace(' ', 'T')).getTime()
  return Number.isNaN(t) ? null : t
}

function daysUntil(expiresAt?: string): number | null {
  if (!expiresAt) return null
  const t = parseServerTime(expiresAt)
  if (t === null) return null
  return Math.max(0, Math.ceil((t - Date.now()) / 86400000))
}

// 拼接当前路径与文件/文件夹名，生成完整路径
function joinPath(currentPath: string, name: string): string {
  return currentPath === '/' ? '/' + name : currentPath + '/' + name
}

// M-09: 动态格式化字节数（B/KB/MB/GB/TB）
function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return '0B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let n = bytes
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${n.toFixed(i === 0 ? 0 : 2)}${units[i]}`
}

// ===== 分享链接（DES-2026-0912-05）=====
// 分享接口的 expiresAt 是 RFC3339（UTC），new Date 可直接解析（与回收站的
// "YYYY-MM-DD HH:mm" 不同，后者才需要空格换 T 的兼容处理）。
function formatShareExpiry(iso: string): string {
  const t = new Date(iso).getTime()
  return Number.isNaN(t) ? iso : new Date(t).toLocaleString()
}

// 状态徽标配色：有效中绿、撤销/过期红、次数用尽橙、文件已删除灰
function shareStatusColor(status: string): string {
  switch (status) {
    case '有效中': return 'var(--accent)'
    case '已撤销':
    case '已过期': return '#e74c3c'
    case '次数用尽': return '#f39c12'
    default: return 'var(--text-secondary)'
  }
}

function getFileIcon(name: string) {
  if (name.endsWith('.png') || name.endsWith('.jpg') || name.endsWith('.gif')) return <Image size={18} />
  if (name.endsWith('.mp4') || name.endsWith('.mov')) return <Film size={18} />
  if (name.endsWith('.mp3') || name.endsWith('.wav')) return <Music size={18} />
  if (name.endsWith('.md') || name.endsWith('.txt') || name.endsWith('.pdf')) return <FileText size={18} />
  return <FileText size={18} />
}

// DES-2026-0912-02：内联预览类型。
// 与服务端 GET /cloudfs/preview 的白名单严格对齐（server/features/cloudfs/handler.go）：
//   inlinePreviewExactTypes = application/json、application/xml、application/pdf、
//     image/png|jpeg|gif|webp|avif|bmp、video/mp4|webm|quicktime、audio/mpeg|wav|ogg|aac
//   另加 `text/*` 前缀（text/plain、text/markdown、text/csv…）
//   inlinePreviewDeniedTypes = image/svg+xml、text/html、application/xhtml+xml（强制下载）
// 因此 svg/html 不列入本表 —— 它们只能走下载。服务端按文件名后缀判 MIME，
// 前端此处用后缀做同样的归类；若推断有偏差，预览响应会回落
// application/octet-stream，前端据此再退化为下载（见 isAttachmentBlob）。
type PreviewKind = 'image' | 'video' | 'audio' | 'pdf' | 'text'

// text/* 白名单后缀（不含被服务端显式拒绝的 html/htm/xhtml）
const TEXT_PREVIEW_EXTS = new Set([
  '.txt', '.md', '.markdown', '.log', '.csv', '.tsv', '.json', '.xml',
  '.yaml', '.yml', '.ini', '.conf', '.cfg',
])

function getPreviewKind(name: string): PreviewKind | null {
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const ext = dot >= 0 ? lower.slice(dot) : ''
  switch (ext) {
    case '.png': case '.jpg': case '.jpeg': case '.gif': case '.webp':
    case '.avif': case '.bmp':
      return 'image'
    case '.mp4': case '.webm': case '.mov':
      return 'video'
    case '.mp3': case '.wav': case '.ogg': case '.aac':
      return 'audio'
    case '.pdf':
      return 'pdf'
    default:
      return TEXT_PREVIEW_EXTS.has(ext) ? 'text' : null
  }
}

// 服务端对白名单外类型回落 Content-Disposition: attachment（Content-Type: application/octet-stream），
// 此时前端应退化为下载。
function isAttachmentBlob(blob: Blob): boolean {
  const t = (blob.type || '').toLowerCase()
  return t === '' || t === 'application/octet-stream'
}

// 保存已取回的 Blob 到本地（预览白名单外退化下载时复用同一个 Blob，避免二次请求）
function saveBlobAsFile(blob: Blob, filename: string) {
  const url = window.URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.URL.revokeObjectURL(url)
}

export default function CloudFilesPanel() {
  const [files, setFiles] = useState<CloudFile[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [previewFile, setPreviewFile] = useState<CloudFile | null>(null)
  const [showNewFolder, setShowNewFolder] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  // M-09: 真实存储配额（nullable，加载前显示占位）
  const [usage, setUsage] = useState<{ used: number; quota: number; usedPercent: number } | null>(null)
  // 云文件夹本地映射
  const [mappings, setMappings] = useState<FolderMapping[]>([])
  const [syncProgress, setSyncProgress] = useState<{ folderName: string; processed: number; total: number } | null>(null)
  // 上传进度（null 表示未在上传）
  const [uploadProgress, setUploadProgress] = useState<number | null>(null)
  // 当前所在目录路径
  const [currentPath, setCurrentPath] = useState('/')
  // 云文件 / 回收站 / 我的分享 视图切换（回收站：DES-2026-0912-02 §4.3；分享：DES-2026-0912-05 §9）
  const [view, setView] = useState<'files' | 'trash' | 'shares'>('files')
  const [trashItems, setTrashItems] = useState<CloudFSTrashItem[]>([])
  const [trashLoading, setTrashLoading] = useState(false)
  const [trashRetainDays, setTrashRetainDays] = useState(30)
  const [trashBusyId, setTrashBusyId] = useState<string | null>(null)
  // 清空回收站不可逆，走二次确认弹窗
  const [emptyTrashOpen, setEmptyTrashOpen] = useState(false)
  const [emptyTrashBusy, setEmptyTrashBusy] = useState(false)
  // 搜索（DES-2026-0912-02 §4.4）：null = 未搜索，展示原目录列表
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<CloudFSSearchItem[] | null>(null)
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const addToast = useUIStore(s => s.addToast)

  // 预览：对象地址由 URL.createObjectURL 生成，关闭/卸载时必须 revoke，避免内存泄漏
  const previewURLRef = useRef<string | null>(null)
  const [previewURL, setPreviewURL] = useState<string | null>(null)
  // 被预览文件的完整路径（搜索结果可能不在当前目录，故单独存绝对路径）
  const [previewPath, setPreviewPath] = useState<string | null>(null)
  const [previewKind, setPreviewKind] = useState<PreviewKind | null>(null)
  const [previewText, setPreviewText] = useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  // 重命名 / 移动弹窗
  const [renameTarget, setRenameTarget] = useState<CloudFile | null>(null)
  const [renameName, setRenameName] = useState('')
  const [renameBusy, setRenameBusy] = useState(false)
  const [moveTarget, setMoveTarget] = useState<CloudFile | null>(null)
  const [moveTargetPath, setMoveTargetPath] = useState('')
  const [moveOptions, setMoveOptions] = useState<UiSelectOption[]>([])
  const [moveBusy, setMoveBusy] = useState(false)
  // ===== 分享链接（DES-2026-0912-05）=====
  // 创建对话框（shareTarget 非空时打开）
  const [shareTarget, setShareTarget] = useState<CloudFile | null>(null)
  const [shareTtlDays, setShareTtlDays] = useState('7')
  const [sharePassword, setSharePassword] = useState('')
  const [shareMaxDownloads, setShareMaxDownloads] = useState('0')
  const [shareFormError, setShareFormError] = useState<string | null>(null)
  const [shareBusy, setShareBusy] = useState(false)
  // 创建成功结果（明文链接只在这里展示一次；服务端只存 token 哈希，关闭后无法再取回）
  const [shareCreated, setShareCreated] = useState<CloudFileShareCreated | null>(null)
  const [shareLink, setShareLink] = useState('')
  // 「我的分享」列表（Space 维度）
  const [shareItems, setShareItems] = useState<CloudFileShareItem[]>([])
  const [sharesLoading, setSharesLoading] = useState(false)
  const [shareBusyId, setShareBusyId] = useState<string | null>(null)

  const usagePercent = usage ? usage.usedPercent : 0
  // 搜索态：关键词非空即进入搜索结果视图（加载中也要立即切换，否则看不到加载态）
  const searchActive = searchQuery.trim() !== ''

  useEffect(() => {
    setMappings(loadMappings())
    getCloudFSList('/').then(res => {
      if (res.data?.items) setFiles(res.data.items)
      if (res.data?.path) setCurrentPath(res.data.path)
    })
    // M-09: 加载真实配额
    getCloudFSUsage().then(res => {
      if (res.data) setUsage(res.data)
    }).catch(() => {})
  }, [])

  // 进入子文件夹（双击触发）
  const enterFolder = async (folderName: string) => {
    const newPath = joinPath(currentPath, folderName)
    const res = await getCloudFSList(newPath)
    if (res.data?.items) setFiles(res.data.items)
    if (res.data?.path) setCurrentPath(res.data.path)
    setSelectedId(null)
  }

  // 跳转到指定路径（面包屑点击）
  const navigateToPath = async (targetPath: string) => {
    const res = await getCloudFSList(targetPath)
    if (res.data?.items) setFiles(res.data.items)
    if (res.data?.path) setCurrentPath(res.data.path)
    setSelectedId(null)
  }

  // 刷新当前目录列表
  const refreshList = async () => {
    const res = await getCloudFSList(currentPath)
    if (res.data?.items) setFiles(res.data.items)
  }

  // 关闭预览并释放对象地址（不 revoke 会一直持有 Blob，造成内存泄漏）
  const closePreview = () => {
    if (previewURLRef.current) {
      window.URL.revokeObjectURL(previewURLRef.current)
      previewURLRef.current = null
    }
    setPreviewURL(null)
    setPreviewFile(null)
    setPreviewPath(null)
    setPreviewKind(null)
    setPreviewText(null)
    setPreviewError(null)
    setPreviewLoading(false)
  }

  // 组件卸载兜底释放
  useEffect(() => () => {
    if (previewURLRef.current) {
      window.URL.revokeObjectURL(previewURLRef.current)
      previewURLRef.current = null
    }
  }, [])

  // 下载 + 完整性校验（DES-2026-0912-02 §4.6）。
  // 服务端在「有值时」返回 X-File-Checksum: sha256=<hex>，历史文件不带该头；
  // 带值时在本地对拿到的 Blob 重算 sha256 比对，不一致直接报错、不落盘。
  const handleDownload = async (path: string, filename: string) => {
    try {
      const { blob, checksum } = await downloadCloudFSWithChecksum(path)
      const { verified } = await verifyBlobChecksum(blob, checksum)
      saveBlobAsFile(blob, filename)
      addToast({
        type: verified ? 'success' : 'info',
        title: verified ? '下载完成（完整性校验通过）' : '下载完成',
        content: filename,
        duration: 3000,
      })
    } catch (err: any) {
      // 校验不一致 / 服务端 chinese_message 都在 err.message 里，不能静默失败
      addToast({ type: 'error', title: '下载失败', content: err?.message || '未知错误', duration: 6000 })
    }
  }

  // 预览：白名单类型内联打开；白名单外退化为下载。
  // 预览需要鉴权头，故用 previewCloudFSWithChecksum 取 Blob 再 createObjectURL，而非直接用 URL。
  // path 显式传入：搜索结果可能落在其它目录，不能用 currentPath 拼。
  const openPreviewAt = async (path: string, file: CloudFile) => {
    const kind = getPreviewKind(file.name)
    if (!kind) {
      addToast({ type: 'info', title: '该类型不支持在线预览，已开始下载', duration: 4000 })
      await handleDownload(path, file.name)
      return
    }
    setPreviewFile(file)
    setPreviewPath(path)
    setPreviewKind(kind)
    setPreviewLoading(true)
    setPreviewError(null)
    setPreviewText(null)
    try {
      const { blob, checksum } = await previewCloudFSWithChecksum(path)
      // preview 同样下发校验头：带值时先校验，避免把损坏内容渲染或落盘
      await verifyBlobChecksum(blob, checksum)
      if (isAttachmentBlob(blob)) {
        // 服务端按真实 MIME 判定后回落了 attachment：退化为下载（复用已取回的 Blob）
        closePreview()
        saveBlobAsFile(blob, file.name)
        addToast({ type: 'info', title: '该类型不支持在线预览，已开始下载', duration: 4000 })
        return
      }
      const url = window.URL.createObjectURL(blob)
      previewURLRef.current = url
      setPreviewURL(url)
      if (kind === 'text') setPreviewText(await blob.text())
    } catch (err: any) {
      setPreviewError(err?.message || '预览失败')
    } finally {
      setPreviewLoading(false)
    }
  }

  const openPreview = (file: CloudFile) => openPreviewAt(joinPath(currentPath, file.name), file)

  const openRename = (item: CloudFile) => {
    setRenameTarget(item)
    setRenameName(item.name)
  }

  const submitRename = async () => {
    if (!renameTarget) return
    const newName = renameName.trim()
    if (!newName || newName === renameTarget.name) {
      setRenameTarget(null)
      return
    }
    setRenameBusy(true)
    try {
      await renameCloudFS(joinPath(currentPath, renameTarget.name), newName)
      setRenameTarget(null)
      await refreshList()
    } catch (err: any) {
      // apiPatch 已把服务端 chinese_message 放入 err.message（如 409 同名冲突）
      addToast({ type: 'error', title: '重命名失败', content: err?.message || '未知错误', duration: 5000 })
    } finally {
      setRenameBusy(false)
    }
  }

  // 目标候选：根目录 + 当前目录下的文件夹 + 根目录下的文件夹（排除自身）
  const openMove = async (item: CloudFile) => {
    setMoveTarget(item)
    setMoveBusy(false)
    const candidates: { path: string; label: string }[] = []
    if (currentPath !== '/') candidates.push({ path: '/', label: '根目录 /' })
    for (const f of files) {
      if (f.type === 'folder' && f.id !== item.id) {
        candidates.push({
          path: joinPath(currentPath, f.name),
          label: currentPath === '/' ? f.name : `${f.name}（当前目录）`,
        })
      }
    }
    if (currentPath !== '/') {
      const res = await getCloudFSList('/')
      for (const f of ((res.data?.items || []) as CloudFile[])) {
        if (f.type === 'folder' && f.id !== item.id) {
          candidates.push({ path: '/' + f.name, label: `${f.name}（根目录）` })
        }
      }
    }
    setMoveOptions(candidates.map(c => ({ value: c.path, label: c.label })))
    setMoveTargetPath(candidates[0]?.path || '')
  }

  const submitMove = async () => {
    if (!moveTarget || !moveTargetPath) return
    setMoveBusy(true)
    try {
      await moveCloudFS(joinPath(currentPath, moveTarget.name), moveTargetPath)
      setMoveTarget(null)
      await refreshList()
    } catch (err: any) {
      // apiPatch/apiPost 已把服务端 chinese_message 放入 err.message（如 409 冲突、移入自身/子孙）
      addToast({ type: 'error', title: '移动失败', content: err?.message || '未知错误', duration: 5000 })
    } finally {
      setMoveBusy(false)
    }
  }

  // ===== 回收站（DES-2026-0912-02 §4.3）=====
  // 服务端只列出「顶层」已删条目：父目录也在回收站里的子项不单独出现，
  // 也无法单独还原/清除（还原父目录时整棵子树一起回来）。UI 文案说明了这一点。
  const loadTrash = async () => {
    setTrashLoading(true)
    try {
      const res = await getCloudFSTrash()
      setTrashItems(res.data?.items || [])
      if (res.data?.retainDays) setTrashRetainDays(res.data.retainDays)
    } catch (err: any) {
      // 服务端 chinese_message 已在 err.message（如无权限），不能静默失败
      addToast({ type: 'error', title: '回收站加载失败', content: err?.message || '未知错误', duration: 5000 })
      setTrashItems([])
    } finally {
      setTrashLoading(false)
    }
  }

  const switchView = async (next: 'files' | 'trash' | 'shares') => {
    setView(next)
    setSelectedId(null)
    if (next === 'trash') {
      clearSearch()
      await loadTrash()
    } else if (next === 'shares') {
      clearSearch()
      await loadShares()
    } else {
      await refreshList()
    }
  }

  const handleRestore = async (item: CloudFSTrashItem) => {
    setTrashBusyId(item.id)
    try {
      await restoreCloudFSTrash({ id: item.id, path: item.path })
      addToast({ type: 'success', title: `已还原「${item.name}」`, duration: 3000 })
      await loadTrash()
      // 还原可能落回当前目录（或当前目录下的子项），列表一并刷新
      await refreshList()
    } catch (err: any) {
      // 原路径被占用时服务端返回 CLOUDFS_ALREADY_EXISTS，chinese_message 在 err.message
      addToast({ type: 'error', title: '还原失败', content: err?.message || '未知错误', duration: 5000 })
    } finally {
      setTrashBusyId(null)
    }
  }

  const handlePurge = async (item: CloudFSTrashItem) => {
    // U20：原生 confirm → 应用内确认对话框（danger 变体）
    const ok = await confirmDialog({
      title: '彻底删除',
      message: `确定要彻底删除「${item.name}」吗？此操作不可恢复。`,
      confirmText: '彻底删除',
      danger: true,
    })
    if (!ok) return
    setTrashBusyId(item.id)
    try {
      await purgeCloudFSTrash({ id: item.id, path: item.path })
      addToast({ type: 'success', title: `已彻底删除「${item.name}」`, duration: 3000 })
      await loadTrash()
    } catch (err: any) {
      addToast({ type: 'error', title: '彻底删除失败', content: err?.message || '未知错误', duration: 5000 })
    } finally {
      setTrashBusyId(null)
    }
  }

  const submitEmptyTrash = async () => {
    setEmptyTrashBusy(true)
    try {
      const res = await emptyCloudFSTrash()
      addToast({ type: 'success', title: `回收站已清空（${res.data?.purged ?? 0} 项）`, duration: 3000 })
      setEmptyTrashOpen(false)
      await loadTrash()
    } catch (err: any) {
      addToast({ type: 'error', title: '清空回收站失败', content: err?.message || '未知错误', duration: 5000 })
    } finally {
      setEmptyTrashBusy(false)
    }
  }

  // ===== 搜索（DES-2026-0912-02 §4.4）=====
  // 搜整个 Space（不传 path），因此结果可能跨目录 —— 列表里展示服务端给的完整 path。
  // 服务端只返回文件，不含文件夹。
  const searchSeqRef = useRef(0)
  const runSearch = async (query: string) => {
    // 逐字触发，用序号丢弃过期响应，避免慢请求覆盖新结果
    const seq = ++searchSeqRef.current
    setSearchLoading(true)
    setSearchError(null)
    try {
      const res = await searchCloudFS(query)
      if (seq !== searchSeqRef.current) return
      setSearchResults(res.data?.items || [])
    } catch (err: any) {
      if (seq !== searchSeqRef.current) return
      setSearchResults([])
      setSearchError(err?.message || '搜索失败')
    } finally {
      if (seq === searchSeqRef.current) setSearchLoading(false)
    }
  }

  const handleSearchChange = (value: string) => {
    setSearchQuery(value)
    const q = value.trim()
    if (!q) {
      searchSeqRef.current++ // 作废在途请求，回到原目录列表
      setSearchResults(null)
      setSearchError(null)
      setSearchLoading(false)
      return
    }
    runSearch(q)
  }

  // 清空搜索框并恢复原目录列表
  const clearSearch = () => {
    searchSeqRef.current++
    setSearchQuery('')
    setSearchResults(null)
    setSearchError(null)
    setSearchLoading(false)
  }

  // 定位到命中文件所在目录（文件本身可能是服务端给的文件路径，取其父目录）
  const locateSearchHit = async (item: CloudFSSearchItem) => {
    const full = item.path || ''
    const parent = full.lastIndexOf('/') > 0 ? full.slice(0, full.lastIndexOf('/')) : '/'
    clearSearch()
    try {
      await navigateToPath(parent)
    } catch (err: any) {
      addToast({ type: 'error', title: '定位失败', content: err?.message || '未知错误', duration: 5000 })
    }
  }

  // 搜索结果 -> 复用当前目录条目渲染所需的字段（只有文件）
  const searchHitAsFile = (item: CloudFSSearchItem): CloudFile => ({
    id: item.id,
    name: item.name,
    type: 'file',
    size: item.size,
    uploadBy: item.uploadBy,
    updatedAt: item.updatedAt,
  })

  // ===== 分享链接（DES-2026-0912-05 §9）=====
  // 只对文件可分享（服务端仅支持单文件分享，文件夹在设计边界外）。
  const openShare = (file: CloudFile) => {
    setShareTarget(file)
    setShareTtlDays('7') // 与服务端 ShareDefaultTTLDays 一致
    setSharePassword('')
    setShareMaxDownloads('0')
    setShareFormError(null)
  }

  const submitShare = async () => {
    if (!shareTarget) return
    const opts = {
      fileId: shareTarget.id,
      expiresInDays: Number(shareTtlDays),
      password: sharePassword,
      maxDownloads: Number(shareMaxDownloads),
    }
    // 本地先按服务端约束校验（有效期 1..30、密码 ≤128、次数 ≥0），不合法不发请求
    const errs = validateShareForm(opts)
    if (errs.length > 0) {
      setShareFormError(errs[0])
      return
    }
    setShareBusy(true)
    try {
      const res = await createCloudFileShare(opts)
      if (res.data) {
        setShareCreated(res.data)
        // 链接优先用服务端下发的 url（PublicAddress 口径），否则用当前 API base 拼 sharePath
        setShareLink(buildShareLink(res.data, getApiBase()))
      }
      setShareTarget(null)
    } catch (err: any) {
      // 服务端 chinese_message 已在 err.message；mapShareError 只对技术性文案做中文兜底。
      // 失败时保持对话框打开，便于用户调整参数重试。
      setShareFormError(mapShareError(err, '创建分享失败'))
    } finally {
      setShareBusy(false)
    }
  }

  const copyShareLink = async () => {
    try {
      await navigator.clipboard.writeText(shareLink)
      addToast({ type: 'success', title: '链接已复制', content: '请立即发送给接收者，关闭后无法再次查看完整链接', duration: 5000 })
    } catch {
      addToast({ type: 'error', title: '复制失败', content: '请手动选中链接后复制', duration: 5000 })
    }
  }

  const closeShareCreated = () => {
    setShareCreated(null)
    setShareLink('')
  }

  // 「我的分享」：Space 维度全量列表（服务端 GET /cloudfs/shares，最多 200 条）
  const loadShares = async () => {
    setSharesLoading(true)
    try {
      const res = await getCloudFileShares()
      setShareItems(res.data?.items || [])
    } catch (err: any) {
      addToast({ type: 'error', title: '分享列表加载失败', content: mapShareError(err, '未知错误'), duration: 5000 })
      setShareItems([])
    } finally {
      setSharesLoading(false)
    }
  }

  const handleRevokeShare = async (item: CloudFileShareItem) => {
    // U20：原生 confirm → 应用内确认对话框（danger 变体）
    const ok = await confirmDialog({
      title: '撤销分享',
      message: '确定要撤销该分享链接吗？撤销后立即失效，且不可恢复。',
      confirmText: '撤销',
      danger: true,
    })
    if (!ok) return
    setShareBusyId(item.id)
    try {
      await revokeCloudFileShare(item.id)
      addToast({ type: 'success', title: '分享已撤销', duration: 3000 })
      await loadShares()
    } catch (err: any) {
      // 403（非创建者且非管理员）/ 404（已不存在）等，服务端中文文案优先
      addToast({ type: 'error', title: '撤销失败', content: mapShareError(err, '未知错误'), duration: 5000 })
    } finally {
      setShareBusyId(null)
    }
  }

  const handleMapFolder = async (folder: CloudFile) => {
    const localPath = await window.electronAPI?.selectDirectory?.()
    if (!localPath) return
    const newMapping: FolderMapping = {
      folderId: folder.id,
      folderName: folder.name,
      localPath,
      lastSyncAt: null,
    }
    const updated = [...mappings.filter(m => m.folderId !== folder.id), newMapping]
    setMappings(updated)
    saveMappings(updated)
  }

  const handleUnmapFolder = (folderId: string) => {
    const updated = mappings.filter(m => m.folderId !== folderId)
    setMappings(updated)
    saveMappings(updated)
  }

  const handleSyncFolder = async (mapping: FolderMapping) => {
    const remotePath = '/' + mapping.folderName
    try {
      // 列出远程文件
      const remoteRes = await getCloudFSList(remotePath)
      const remoteFiles: CloudFile[] = remoteRes.data?.items || []
      const remoteFileNames = new Set(remoteFiles.filter(f => f.type === 'file').map(f => f.name))

      // 列出本地文件
      const localFiles: LocalFileInfo[] = await window.electronAPI?.readDirectoryFiles?.(mapping.localPath) || []
      const localFileNames = new Set(localFiles.map(f => f.name))

      const toDownload = remoteFiles.filter(f => f.type === 'file' && !localFileNames.has(f.name))
      const toUpload = localFiles.filter(f => !remoteFileNames.has(f.name))

      const total = toDownload.length + toUpload.length
      let processed = 0
      setSyncProgress({ folderName: mapping.folderName, processed: 0, total })

      // 下载远程有但本地无的文件。
      // 审计 N12：与主下载路径（handleDownload）同一段校验 —— downloadCloudFSWithChecksum
      // 取回 Blob 与 X-File-Checksum 声明值，verifyBlobChecksum 对内容重算 sha256 比对，
      // 不一致直接抛错；catch 里跳过该文件并提示，绝不把校验不过的内容写入映射目录。
      // 历史文件服务端未下发校验头（checksum=null）时 verifyBlobChecksum 不报错，正常落盘。
      for (const file of toDownload) {
        try {
          const { blob, checksum } = await downloadCloudFSWithChecksum(remotePath + '/' + file.name)
          await verifyBlobChecksum(blob, checksum)
          const arrayBuffer = await blob.arrayBuffer()
          await window.electronAPI?.writeFileToPath?.(mapping.localPath, file.name, arrayBuffer)
        } catch (err: any) {
          addToast({ type: 'error', title: '同步跳过该文件', content: `${file.name}: ${err?.message || '未知错误'}`, duration: 6000 })
        }
        processed++
        setSyncProgress({ folderName: mapping.folderName, processed, total })
      }

      // 上传本地有但远程无的文件
      for (const file of toUpload) {
        try {
          const buffer = await window.electronAPI?.readLocalFile?.(mapping.localPath, file.name)
          if (buffer) {
            const arrayBuffer = new ArrayBuffer(buffer.byteLength)
            new Uint8Array(arrayBuffer).set(buffer)
            const fileObj = new File([arrayBuffer], file.name)
            await uploadCloudFS(remotePath, fileObj)
          }
        } catch { /* 跳过单个文件失败 */ }
        processed++
        setSyncProgress({ folderName: mapping.folderName, processed, total })
      }

      // 更新上次同步时间
      const updated = mappings.map(m => m.folderId === mapping.folderId ? { ...m, lastSyncAt: new Date().toISOString() } : m)
      setMappings(updated)
      saveMappings(updated)

      // 刷新文件列表
      await refreshList()
    } catch (err: any) {
      addToast({ type: 'error', title: '同步失败', content: err?.message || '未知错误', duration: 5000 })
    } finally {
      setSyncProgress(null)
    }
  }

  // 文件夹菜单项：重命名/移动对所有文件夹可用；映射/同步相关项按是否已映射区分
  const folderMenuItems = (folder: CloudFile): UiContextMenuItemData[] => {
    const mapping = mappings.find(m => m.folderId === folder.id)
    const relocateItems: UiContextMenuItemData[] = [
      { key: 'rename', label: '重命名', icon: <Pencil size={14} />, onSelect: () => openRename(folder) },
      { key: 'move', label: '移动到…', icon: <FolderInput size={14} />, onSelect: () => openMove(folder) },
      { key: 'sep-relocate', type: 'separator', label: '' },
    ]
    if (!mapping) {
      return [
        ...relocateItems,
        { key: 'map', label: '映射到本地目录', icon: <MapPin size={14} />, onSelect: () => handleMapFolder(folder) },
      ]
    }
    return [
      ...relocateItems,
      { key: 'mapped-label', type: 'label', label: `已映射: ${mapping.localPath}` },
      { key: 'sep', type: 'separator', label: '' },
      { key: 'sync', label: '立即同步', icon: <RefreshCw size={14} />, onSelect: () => handleSyncFolder(mapping) },
      { key: 'unmap', label: '取消映射', icon: <Unlink size={14} />, danger: true, onSelect: () => handleUnmapFolder(folder.id) },
    ]
  }

  // 文件删除：行内按钮与右键菜单共用（二次确认 + 软删进回收站）
  const handleDeleteFile = async (file: CloudFile) => {
    // U20：原生 confirm → 应用内确认对话框（danger 变体）
    const ok = await confirmDialog({
      title: '删除文件',
      message: `确定要删除 "${file.name}" 吗？`,
      confirmText: '删除',
      danger: true,
    })
    if (!ok) return
    try {
      await deleteCloudFS(joinPath(currentPath, file.name))
      await refreshList()
    } catch (err: any) { addToast({ type: 'error', title: '删除失败', content: err?.message || '未知错误', duration: 5000 }) }
  }

  // 文件菜单项：分享（服务端仅支持单文件）/ 预览 / 下载 / 重命名 / 移动 / 删除，
  // 与行内按钮一一对应，只是补上了「没有按钮也能右键到达」的入口
  const fileMenuItems = (file: CloudFile): UiContextMenuItemData[] => ([
    { key: 'share', label: '分享…', icon: <Share2 size={14} />, onSelect: () => openShare(file) },
    { key: 'sep-share', type: 'separator', label: '' },
    { key: 'preview', label: '预览', icon: <Eye size={14} />, onSelect: () => openPreview(file) },
    { key: 'download', label: '下载', icon: <Download size={14} />, onSelect: () => handleDownload(joinPath(currentPath, file.name), file.name) },
    { key: 'sep-actions', type: 'separator', label: '' },
    { key: 'rename', label: '重命名', icon: <Pencil size={14} />, onSelect: () => openRename(file) },
    { key: 'move', label: '移动到…', icon: <FolderInput size={14} />, onSelect: () => openMove(file) },
    { key: 'sep-relocate', type: 'separator', label: '' },
    { key: 'delete', label: '删除', icon: <Trash2 size={14} />, danger: true, onSelect: () => handleDeleteFile(file) },
  ])

  // 右键与「⋯」按钮共用同一菜单：按钮派发 contextmenu 事件复用 Radix Trigger，
  // 避免维护第二套菜单实现（只提供右键入口时用户常以为没有这些操作）
  const openRowMenuFromButton = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault()
    e.stopPropagation()
    const row = (e.currentTarget as HTMLElement).closest('[data-cloudfs-row]')
    if (!row) return
    const rect = e.currentTarget.getBoundingClientRect()
    row.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: rect.left,
      clientY: rect.bottom,
    }))
  }

  return (
    <div className="feature-panel cloudfs-panel">
      {/* Header + Actions */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16, flexWrap: 'wrap', gap: 12 }}>
        <h2 style={{ fontSize: 18 }}>共享云文件</h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {view === 'files' && (
            <>
              <button className="track-btn" onClick={() => setShowNewFolder(true)}><FolderPlus size={14} /> 新建文件夹</button>
              <button className="track-btn" onClick={() => document.getElementById('cloudfs-upload')?.click()}><Upload size={14} /> 上传文件</button>
            </>
          )}
          <input id="cloudfs-upload" type="file" style={{ display: 'none' }} onChange={async e => {
            const file = e.target.files?.[0]
            if (!file) return
            setUploadProgress(0)
            try {
              await uploadCloudFS(currentPath, file, (loaded, total) => setUploadProgress(Math.round(loaded / total * 100)))
              await refreshList()
            } catch (err: any) { addToast({ type: 'error', title: '上传失败', content: err?.message || '未知错误', duration: 5000 }) }
            finally { setUploadProgress(null) }
            e.target.value = ''
          }} />
          {uploadProgress !== null && (
            <div className="upload-progress" style={{ height: 4, background: 'var(--bg-tertiary, var(--border))', borderRadius: 2, marginTop: 4, overflow: 'hidden', width: '100%' }}>
              <div style={{ width: `${uploadProgress}%`, height: '100%', background: 'var(--accent)', transition: 'width 0.2s' }} />
            </div>
          )}
        </div>
      </div>

      {/* 视图切换 + 搜索（DES-2026-0912-02 §4.3/§4.4） */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
        <button
          className="track-btn"
          aria-pressed={view === 'files'}
          style={view === 'files' ? { background: 'var(--accent-soft)', color: 'var(--text-primary)' } : undefined}
          onClick={() => switchView('files')}
        >云文件</button>
        <button
          className="track-btn"
          aria-pressed={view === 'trash'}
          style={view === 'trash' ? { background: 'var(--accent-soft)', color: 'var(--text-primary)' } : undefined}
          onClick={() => switchView('trash')}
        ><Trash2 size={14} /> 回收站</button>
        <button
          className="track-btn"
          aria-pressed={view === 'shares'}
          style={view === 'shares' ? { background: 'var(--accent-soft)', color: 'var(--text-primary)' } : undefined}
          onClick={() => switchView('shares')}
        ><Share2 size={14} /> 我的分享</button>
        {view === 'files' && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' }}>
            <Search size={14} color="var(--text-secondary)" />
            <input
              className="auth-input"
              aria-label="搜索云文件"
              placeholder="搜索云文件（按文件名，整个云空间）"
              style={{ margin: 0, width: 240 }}
              value={searchQuery}
              onChange={e => handleSearchChange(e.target.value)}
            />
            {searchQuery && (
              <button className="icon-btn" title="清空搜索" aria-label="清空搜索" onClick={clearSearch}><X size={14} /></button>
            )}
          </div>
        )}
      </div>

      {/* Storage Quota */}
      {view === 'files' && (
      <div style={{
        background: 'var(--bg-secondary)',
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius)',
        padding: '12px 16px',
        marginBottom: 16,
        display: 'flex',
        alignItems: 'center',
        gap: 12,
      }}>
        <HardDrive size={18} color="var(--text-secondary)" />
        <div style={{ flex: 1 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>
            <span>存储空间</span>
            <span>{usage ? `${formatBytes(usage.used)} / ${formatBytes(usage.quota)} (${usagePercent.toFixed(1)}%)` : '加载中...'}</span>
          </div>
          <div style={{ width: '100%', height: 6, background: 'var(--border)', borderRadius: 3, overflow: 'hidden' }}>
            <div style={{
              width: `${usagePercent}%`,
              height: '100%',
              background: usagePercent > 80 ? '#e74c3c' : 'var(--accent)',
              borderRadius: 3,
              transition: 'width 0.3s',
            }} />
          </div>
        </div>
      </div>
      )}

      {/* New Folder Input */}
      {showNewFolder && (
        <div style={{
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius)',
          padding: 12,
          marginBottom: 16,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
        }}>
          <Folder size={18} color="var(--accent)" />
          <input
            className="auth-input"
            style={{ flex: 1, margin: 0 }}
            value={newFolderName}
            onChange={e => setNewFolderName(e.target.value)}
            autoFocus
          />
          <button className="track-btn" onClick={() => { setShowNewFolder(false); setNewFolderName('') }}>取消</button>
          <button className="auth-btn" style={{ width: 'auto', padding: '8px 20px' }} onClick={async () => {
            if (!newFolderName.trim()) return
            try {
              await createCloudFSFolder(currentPath, newFolderName.trim())
              setShowNewFolder(false)
              setNewFolderName('')
              await refreshList()
            } catch (err: any) { addToast({ type: 'error', title: '创建失败', content: err?.message || '未知错误', duration: 5000 }) }
          }}>创建</button>
        </div>
      )}

      {/* Breadcrumb（仅云文件列表视图；搜索态由结果区自带路径） */}
      {view === 'files' && !searchActive && (
      <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, fontSize: 13, color: 'var(--text-secondary)' }}>
        {currentPath !== '/' && (
          <button className="icon-btn" title="返回上级" onClick={() => navigateToPath(currentPath.split('/').slice(0, -1).join('/') || '/')} style={{ marginRight: 4 }}>
            <ArrowLeft size={14} />
          </button>
        )}
        {['共享云文件', ...(currentPath === '/' ? [] : currentPath.split('/').filter(Boolean))].map((crumb, i, arr) => {
          const targetPath = i === 0 ? '/' : '/' + arr.slice(1, i + 1).join('/')
          return (
            <span key={i} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {i > 0 && <ChevronRight size={12} />}
              <span
                style={{ color: i === arr.length - 1 ? 'var(--text-primary)' : 'var(--text-secondary)', cursor: i === arr.length - 1 ? 'default' : 'pointer' }}
                onClick={() => i < arr.length - 1 && navigateToPath(targetPath)}
              >
                {crumb}
              </span>
            </span>
          )
        })}
      </div>

      {/* File List */}
      <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
        <div style={{ display: 'grid', gridTemplateColumns: '40px 1fr 100px 120px 140px 200px', gap: 8, padding: '10px 16px', fontSize: 12, color: 'var(--text-secondary)', fontWeight: 500, borderBottom: '1px solid var(--border)' }}>
          <span></span>
          <span>文件名</span>
          <span>大小</span>
          <span>上传者</span>
          <span>更新时间</span>
          <span>操作</span>
        </div>
        {files.map(f => {
          const isMapped = mappings.some(m => m.folderId === f.id)
          const row = (
            <div
              data-cloudfs-row={f.id}
              onClick={() => setSelectedId(f.id)}
              onDoubleClick={f.type === 'folder' ? () => enterFolder(f.name) : undefined}
              style={{
                display: 'grid', gridTemplateColumns: '40px 1fr 100px 120px 140px 200px', gap: 8,
                padding: '10px 16px', fontSize: 13, alignItems: 'center', cursor: 'pointer',
                background: selectedId === f.id ? 'var(--accent-soft)' : 'transparent',
                borderBottom: '1px solid var(--border)', transition: '0.15s',
              }}
            >
              <span style={{ color: f.type === 'folder' ? 'var(--accent)' : 'var(--text-secondary)' }}>
                {f.type === 'folder' ? <Folder size={18} /> : getFileIcon(f.name)}
              </span>
              <span style={{ color: 'var(--text-primary)', fontWeight: 500, display: 'flex', alignItems: 'center', gap: 6 }}>
                {f.name}
                {f.type === 'folder' && isMapped && <MapPin size={12} color="var(--accent)" />}
              </span>
              <span style={{ color: 'var(--text-secondary)' }}>{f.size || '-'}</span>
              <span style={{ color: 'var(--text-secondary)' }}>{f.uploadBy || '-'}</span>
              <span style={{ color: 'var(--text-secondary)' }}>{f.updatedAt}</span>
              <div style={{ display: 'flex', gap: 6 }}>
                {f.type === 'file' && (
                  <>
                    {/* U21：主操作（预览/下载）常驻 */}
                    <button className="icon-btn" title="预览" onClick={e => { e.stopPropagation(); openPreview(f) }}><Eye size={14} /></button>
                    <button className="icon-btn" title="下载" onClick={e => { e.stopPropagation(); handleDownload(joinPath(currentPath, f.name), f.name) }}><Download size={14} /></button>
                    {/* U21：次要操作（分享/重命名/移动/删除）hover/focus-within 才显示，
                        全量入口收进行尾「⋯」菜单（与右键菜单同源），不丢可达性 */}
                    <button className="icon-btn cloudfs-action-secondary" title="分享" aria-label={`${f.name} 分享`} onClick={e => { e.stopPropagation(); openShare(f) }}><Share2 size={14} /></button>
                    <button className="icon-btn cloudfs-action-secondary" title="重命名" onClick={e => { e.stopPropagation(); openRename(f) }}><Pencil size={14} /></button>
                    <button className="icon-btn cloudfs-action-secondary" title="移动" onClick={e => { e.stopPropagation(); openMove(f) }}><FolderInput size={14} /></button>
                    <button className="icon-btn cloudfs-action-secondary" title="删除" onClick={e => {
                      e.stopPropagation()
                      handleDeleteFile(f)
                    }}><Trash2 size={14} /></button>
                  </>
                )}
                {f.type === 'folder' && (
                  <button
                    className="icon-btn"
                    title="更多操作"
                    aria-label={`${f.name} 更多操作`}
                    onClick={openRowMenuFromButton}
                  ><MoreVertical size={14} /></button>
                )}
                {f.type === 'folder' && (
                  <button className="icon-btn" title="删除" onClick={e => {
                    e.stopPropagation()
                    handleDeleteFile(f)
                  }}><Trash2 size={14} /></button>
                )}
                {f.type === 'file' && (
                  <button
                    className="icon-btn"
                    title="更多操作"
                    aria-label={`${f.name} 更多操作`}
                    onClick={openRowMenuFromButton}
                  ><MoreVertical size={14} /></button>
                )}
              </div>
            </div>
          )
          // 文件夹有操作菜单（映射/同步），文件也有右键菜单（分享/预览/下载等，
          // 与行内按钮对应）；UiContextMenu 的 Trigger asChild 不引入包裹节点，
          // 行仍保持为列表容器的直接子节点
          return f.type === 'folder' ? (
            <UiContextMenu key={f.id} items={folderMenuItems(f)}>{row}</UiContextMenu>
          ) : (
            <UiContextMenu key={f.id} items={fileMenuItems(f)}>{row}</UiContextMenu>
          )
        })}
        {files.length === 0 && (
          <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-secondary)', fontSize: 14 }}>
            暂无文件
          </div>
        )}
      </div>
      </>
      )}

      {/* 搜索结果（DES-2026-0912-02 §4.4）：只含文件，展示服务端给的完整 path 以便跨目录定位 */}
      {view === 'files' && searchActive && (
        <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '40px 1fr 1fr 80px 110px 150px', gap: 8, padding: '10px 16px', fontSize: 12, color: 'var(--text-secondary)', fontWeight: 500, borderBottom: '1px solid var(--border)' }}>
            <span></span>
            <span>名称</span>
            <span>所在路径</span>
            <span>大小</span>
            <span>上传者</span>
            <span>操作</span>
          </div>
          {searchLoading && (
            <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-secondary)', fontSize: 14, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
              <Loader2 size={18} className="spin" /> 搜索中…
            </div>
          )}
          {!searchLoading && searchError && (
            <div style={{ padding: 40, textAlign: 'center', color: '#e74c3c', fontSize: 14 }}>{searchError}</div>
          )}
          {!searchLoading && !searchError && (searchResults || []).map(item => {
            const fullPath = item.path || joinPath('/', item.name)
            return (
              <div
                key={item.id}
                data-cloudfs-search-row={item.id}
                style={{
                  display: 'grid', gridTemplateColumns: '40px 1fr 1fr 80px 110px 150px', gap: 8,
                  padding: '10px 16px', fontSize: 13, alignItems: 'center',
                  borderBottom: '1px solid var(--border)',
                }}
              >
                <span style={{ color: 'var(--text-secondary)' }}>{getFileIcon(item.name)}</span>
                <span
                  style={{ color: 'var(--text-primary)', fontWeight: 500, cursor: 'pointer' }}
                  title="点击定位到所在目录"
                  onClick={() => locateSearchHit(item)}
                >{item.name}</span>
                <span
                  style={{ color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  title={fullPath}
                >{item.path || '-'}</span>
                <span style={{ color: 'var(--text-secondary)' }}>{item.size || '-'}</span>
                <span style={{ color: 'var(--text-secondary)' }}>{item.uploadBy || '-'}</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button className="icon-btn" title="定位" aria-label={`${item.name} 定位`} onClick={() => locateSearchHit(item)}><LocateFixed size={14} /></button>
                  <button className="icon-btn" title="预览" aria-label={`${item.name} 预览`} onClick={() => openPreviewAt(fullPath, searchHitAsFile(item))}><Eye size={14} /></button>
                  <button className="icon-btn" title="下载" aria-label={`${item.name} 下载`} onClick={() => handleDownload(fullPath, item.name)}><Download size={14} /></button>
                </div>
              </div>
            )
          })}
          {!searchLoading && !searchError && (searchResults || []).length === 0 && (
            <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-secondary)', fontSize: 14 }}>
              未找到匹配「{searchQuery.trim()}」的文件
            </div>
          )}
        </div>
      )}

      {/* 回收站（DES-2026-0912-02 §4.3） */}
      {view === 'trash' && (
        <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', padding: '10px 16px', borderBottom: '1px solid var(--border)' }}>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              回收站只管理顶层条目：文件夹被删除时，其内容随文件夹一起还原或清除，不单独列出；超过 {trashRetainDays} 天自动清除。
            </span>
            <button
              className="track-btn"
              disabled={trashLoading || trashItems.length === 0}
              onClick={() => setEmptyTrashOpen(true)}
            ><Trash2 size={14} /> 清空回收站</button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '40px 1fr 100px 150px 100px 160px', gap: 8, padding: '10px 16px', fontSize: 12, color: 'var(--text-secondary)', fontWeight: 500, borderBottom: '1px solid var(--border)' }}>
            <span></span>
            <span>名称</span>
            <span>大小</span>
            <span>删除时间</span>
            <span>剩余天数</span>
            <span>操作</span>
          </div>
          {trashLoading && (
            <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-secondary)', fontSize: 14, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
              <Loader2 size={18} className="spin" /> 加载中…
            </div>
          )}
          {!trashLoading && trashItems.map(item => {
            const left = daysUntil(item.expiresAt)
            return (
              <div
                key={item.id}
                data-cloudfs-trash-row={item.id}
                style={{
                  display: 'grid', gridTemplateColumns: '40px 1fr 100px 150px 100px 160px', gap: 8,
                  padding: '10px 16px', fontSize: 13, alignItems: 'center',
                  borderBottom: '1px solid var(--border)',
                }}
              >
                <span style={{ color: item.type === 'folder' ? 'var(--accent)' : 'var(--text-secondary)' }}>
                  {item.type === 'folder' ? <Folder size={18} /> : getFileIcon(item.name)}
                </span>
                <span style={{ color: 'var(--text-primary)', fontWeight: 500 }} title={item.path}>{item.name}</span>
                <span style={{ color: 'var(--text-secondary)' }}>{item.size || '-'}</span>
                <span style={{ color: 'var(--text-secondary)' }}>{item.deletedAt}</span>
                <span style={{ color: 'var(--text-secondary)' }}>
                  {left === null ? '-' : left <= 0 ? '即将清除' : `${left} 天`}
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    className="icon-btn"
                    title="还原"
                    aria-label={`${item.name} 还原`}
                    disabled={trashBusyId === item.id}
                    onClick={() => handleRestore(item)}
                  ><RotateCcw size={14} /></button>
                  <button
                    className="icon-btn"
                    title="彻底删除"
                    aria-label={`${item.name} 彻底删除`}
                    disabled={trashBusyId === item.id}
                    onClick={() => handlePurge(item)}
                  ><Trash2 size={14} /></button>
                </div>
              </div>
            )
          })}
          {!trashLoading && trashItems.length === 0 && (
            <div style={{ padding: 40, textAlign: 'center' }}>
              <div style={{ color: 'var(--text-secondary)', fontSize: 14 }}>回收站是空的</div>
              <div style={{ color: 'var(--text-secondary)', fontSize: 12, marginTop: 6 }}>
                从云文件里删除的文件与文件夹会在这里保留 {trashRetainDays} 天，期间可以还原。
              </div>
            </div>
          )}
        </div>
      )}

      {/* 我的分享（DES-2026-0912-05 §9）：Space 维度列表。
          明文链接只在创建时展示一次（服务端只存 token 哈希），列表里无法再次复制，
          因此这里只提供状态查看与撤销，不提供「复制链接」。 */}
      {view === 'shares' && (
        <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
          <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--border)', fontSize: 12, color: 'var(--text-secondary)' }}>
            这里是当前云空间内的全部分享链接。完整链接只在创建时展示一次，请在创建时立即复制保存；撤销后链接立即失效且不可恢复。
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '40px 1fr 90px 70px 150px 160px 160px 90px', gap: 8, padding: '10px 16px', fontSize: 12, color: 'var(--text-secondary)', fontWeight: 500, borderBottom: '1px solid var(--border)' }}>
            <span></span>
            <span>文件名</span>
            <span>状态</span>
            <span>密码</span>
            <span>下载 / 最后访问</span>
            <span>过期时间</span>
            <span>创建时间</span>
            <span>操作</span>
          </div>
          {sharesLoading && (
            <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-secondary)', fontSize: 14, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
              <Loader2 size={18} className="spin" /> 加载中…
            </div>
          )}
          {!sharesLoading && shareItems.map(item => {
            const status = describeShareStatus(item)
            return (
              <div
                key={item.id}
                data-cloudfs-share-row={item.id}
                style={{
                  display: 'grid', gridTemplateColumns: '40px 1fr 90px 70px 150px 160px 160px 90px', gap: 8,
                  padding: '10px 16px', fontSize: 13, alignItems: 'center',
                  borderBottom: '1px solid var(--border)',
                }}
              >
                <span style={{ color: 'var(--text-secondary)' }}>{getFileIcon(item.fileName || '')}</span>
                <span style={{ color: 'var(--text-primary)', fontWeight: 500 }} title={item.fileName ? undefined : '文件已删除或已进回收站'}>
                  {item.fileName || '（文件已删除）'}
                </span>
                <span style={{ color: shareStatusColor(status), fontSize: 12 }}>{status}</span>
                <span style={{ color: 'var(--text-secondary)' }}>{item.requiresPassword ? '有' : '无'}</span>
                <span style={{ color: 'var(--text-secondary)' }}>
                  {formatShareDownloads(item)} · {formatRelativeTime(item.lastAccessAt) ?? '—'}
                </span>
                <span style={{ color: 'var(--text-secondary)' }}>{formatShareExpiry(item.expiresAt)}</span>
                <span style={{ color: 'var(--text-secondary)' }}>{formatShareExpiry(item.createdAt)}</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    className="icon-btn"
                    title="撤销"
                    aria-label={`${item.fileName || item.tokenPrefix} 撤销分享`}
                    disabled={item.revoked || shareBusyId === item.id}
                    onClick={() => handleRevokeShare(item)}
                  ><Ban size={14} /></button>
                </div>
              </div>
            )
          })}
          {!sharesLoading && shareItems.length === 0 && (
            <div style={{ padding: 40, textAlign: 'center' }}>
              <div style={{ color: 'var(--text-secondary)', fontSize: 14 }}>还没有创建过分享链接</div>
              <div style={{ color: 'var(--text-secondary)', fontSize: 12, marginTop: 6 }}>
                在「云文件」中对文件右键或点行内「分享」按钮即可创建。
              </div>
            </div>
          )}
        </div>
      )}

      {/* 已映射文件夹 */}
      {view === 'files' && mappings.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
            <MapPin size={14} /> 已映射文件夹
          </div>
          {mappings.map(m => (
            <div key={m.folderId} style={{
              background: 'var(--bg-secondary)', border: '1px solid var(--border)',
              borderRadius: 'var(--radius)', padding: '12px 16px', marginBottom: 8,
              display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
            }}>
              <Folder size={16} color="var(--accent)" />
              <div style={{ flex: 1, minWidth: 200 }}>
                <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>{m.folderName}</div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                  {m.localPath}
                  {m.lastSyncAt && <span style={{ marginLeft: 8 }}>· 上次同步: {new Date(m.lastSyncAt).toLocaleString()}</span>}
                </div>
              </div>
              <button
                className="track-btn"
                disabled={!!syncProgress}
                onClick={() => handleSyncFolder(m)}
                style={{ display: 'flex', alignItems: 'center', gap: 4 }}
              >
                <RefreshCw size={12} /> 立即同步
              </button>
              <button
                className="track-btn"
                disabled={!!syncProgress}
                onClick={async () => {
                  // U20：原生 confirm → 应用内确认对话框
                  const ok = await confirmDialog({
                    title: '取消映射',
                    message: `确定取消 "${m.folderName}" 的映射吗？本地文件不会被删除。`,
                  })
                  if (ok) handleUnmapFolder(m.folderId)
                }}
                style={{ display: 'flex', alignItems: 'center', gap: 4 }}
              >
                <Unlink size={12} /> 取消映射
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 同步进度 */}
      {syncProgress && (
        <div style={{
          position: 'fixed', bottom: 20, right: 20, zIndex: 300,
          background: 'var(--bg-primary)', border: '1px solid var(--border)',
          borderRadius: 'var(--radius)', padding: '14px 18px', minWidth: 280,
          boxShadow: '0 8px 24px rgba(0,0,0,0.2)',
        }}>
          <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
            <RefreshCw size={14} className="spin" /> 同步中: {syncProgress.folderName}
          </div>
          <div style={{ width: '100%', height: 6, background: 'var(--border)', borderRadius: 3, overflow: 'hidden' }}>
            <div style={{
              width: `${syncProgress.total === 0 ? 100 : (syncProgress.processed / syncProgress.total) * 100}%`,
              height: '100%', background: 'var(--accent)', borderRadius: 3, transition: 'width 0.3s',
            }} />
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 6 }}>
            {syncProgress.processed} / {syncProgress.total}
          </div>
        </div>
      )}

      {/* Preview Modal */}
      {previewFile && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200,
        }} onClick={closePreview}>
          <div style={{
            background: 'var(--bg-primary)', borderRadius: 'var(--radius)',
            width: '80%', maxWidth: 700, maxHeight: '80vh',
            display: 'flex', flexDirection: 'column',
            boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
          }} onClick={e => e.stopPropagation()}>
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '14px 20px', borderBottom: '1px solid var(--border)',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                {getFileIcon(previewFile.name)}
                <span style={{ fontSize: 15, fontWeight: 500 }}>{previewFile.name}</span>
              </div>
              <button className="icon-btn" onClick={closePreview}><X size={18} /></button>
            </div>
            <div style={{
              flex: 1, padding: 20, display: 'flex', alignItems: 'center', justifyContent: 'center',
              minHeight: 300, color: 'var(--text-secondary)', fontSize: 14, overflow: 'auto',
            }}>
              {previewLoading ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Loader2 size={20} className="spin" /> 加载中…
                </div>
              ) : previewError ? (
                <div style={{ color: '#e74c3c' }}>{previewError}</div>
              ) : previewKind === 'image' && previewURL ? (
                <img src={previewURL} alt={previewFile.name} style={{ maxWidth: '100%', maxHeight: '70vh', borderRadius: 'var(--radius)' }} />
              ) : previewKind === 'video' && previewURL ? (
                <video src={previewURL} controls style={{ maxWidth: '100%', maxHeight: '70vh' }} />
              ) : previewKind === 'audio' && previewURL ? (
                <audio src={previewURL} controls style={{ width: '100%' }} />
              ) : previewKind === 'pdf' && previewURL ? (
                <iframe src={previewURL} title={previewFile.name} style={{ width: '100%', height: '65vh', border: 0 }} />
              ) : previewKind === 'text' ? (
                <div style={{
                  width: '100%', maxHeight: '65vh', overflow: 'auto',
                  background: 'var(--bg-secondary)', borderRadius: 'var(--radius)',
                  padding: 16, fontFamily: 'monospace', fontSize: 13, lineHeight: 1.6,
                  color: 'var(--text-primary)', whiteSpace: 'pre-wrap',
                }}>
                  {previewText}
                </div>
              ) : (
                <div style={{
                  width: '100%', maxHeight: 400, overflow: 'auto',
                  background: 'var(--bg-secondary)', borderRadius: 'var(--radius)',
                  padding: 16, fontFamily: 'monospace', fontSize: 13, lineHeight: 1.6,
                  color: 'var(--text-secondary)',
                }}>
                  文件名: {previewFile.name}<br />
                  大小: {previewFile.size}<br />
                  上传者: {previewFile.uploadBy}<br />
                  更新时间: {previewFile.updatedAt}
                </div>
              )}
            </div>
            <div style={{
              display: 'flex', justifyContent: 'flex-end', gap: 8,
              padding: '12px 20px', borderTop: '1px solid var(--border)',
            }}>
              <button className="track-btn" onClick={closePreview}>关闭</button>
              <button className="auth-btn" style={{ width: 'auto', padding: '8px 20px' }} onClick={() => { if (previewFile) handleDownload(previewPath || joinPath(currentPath, previewFile.name), previewFile.name) }}><Download size={14} /> 下载</button>
            </div>
          </div>
        </div>
      )}

      {/* 重命名弹窗：文件与文件夹共用 */}
      {renameTarget && (
        <UiDialog
          open
          onOpenChange={open => { if (!open) setRenameTarget(null) }}
          title="重命名"
          width={420}
          footer={
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button className="track-btn" onClick={() => setRenameTarget(null)}>取消</button>
              <button
                className="auth-btn"
                style={{ width: 'auto', padding: '8px 20px' }}
                disabled={renameBusy || !renameName.trim()}
                onClick={submitRename}
              >确定</button>
            </div>
          }
        >
          <div style={{ fontSize: 13, marginBottom: 8 }}>将 “{renameTarget.name}” 重命名为：</div>
          <input
            className="auth-input"
            style={{ margin: 0 }}
            value={renameName}
            onChange={e => setRenameName(e.target.value)}
            autoFocus
          />
        </UiDialog>
      )}

      {/* 移动弹窗：选目标文件夹（服务端禁止移入自身/子孙，冲突返回 409） */}
      {moveTarget && (
        <UiDialog
          open
          onOpenChange={open => { if (!open) setMoveTarget(null) }}
          title="移动到"
          width={420}
          footer={
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button className="track-btn" onClick={() => setMoveTarget(null)}>取消</button>
              <button
                className="auth-btn"
                style={{ width: 'auto', padding: '8px 20px' }}
                disabled={moveBusy || !moveTargetPath}
                onClick={submitMove}
              >确定</button>
            </div>
          }
        >
          <div style={{ fontSize: 13, marginBottom: 8 }}>将 “{moveTarget.name}” 移动到：</div>
          {moveOptions.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>当前没有可用的目标文件夹</div>
          ) : (
            <UiSelect
              value={moveTargetPath}
              onValueChange={setMoveTargetPath}
              options={moveOptions}
              ariaLabel="目标文件夹"
              minWidth={240}
            />
          )}
        </UiDialog>
      )}

      {/* 清空回收站二次确认：不可逆操作，必须显式确认 */}
      {emptyTrashOpen && (
        <UiDialog
          open
          onOpenChange={open => { if (!open) setEmptyTrashOpen(false) }}
          title="清空回收站"
          width={440}
          footer={
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button className="track-btn" onClick={() => setEmptyTrashOpen(false)}>取消</button>
              <button
                className="auth-btn"
                style={{ width: 'auto', padding: '8px 20px', background: '#e74c3c' }}
                disabled={emptyTrashBusy}
                onClick={submitEmptyTrash}
              >确认清空</button>
            </div>
          }
        >
          <div style={{ fontSize: 13, color: 'var(--text-primary)' }}>
            将彻底删除回收站中的 <b>{trashItems.length}</b> 项内容，<b>此操作不可恢复</b>。
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 8 }}>
            文件夹会连同其内部条目一起删除。
          </div>
        </UiDialog>
      )}

      {/* 分享创建对话框（DES-2026-0912-05）：有效期必填（默认 7 天，上限 30）、
          可选密码、可选下载次数上限。失败时保持打开便于重试。 */}
      {shareTarget && (
        <UiDialog
          open
          onOpenChange={open => { if (!open) setShareTarget(null) }}
          title="分享文件"
          width={440}
          footer={
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button className="track-btn" onClick={() => setShareTarget(null)}>取消</button>
              <button
                className="auth-btn"
                style={{ width: 'auto', padding: '8px 20px' }}
                disabled={shareBusy}
                onClick={submitShare}
              >{shareBusy ? '创建中…' : '创建分享链接'}</button>
            </div>
          }
        >
          <div style={{ fontSize: 13, marginBottom: 12 }}>
            为 “{shareTarget.name}” 创建分享链接，任何人凭链接即可下载该文件。
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>有效期（到期后链接自动失效）</div>
              <UiSelect
                value={shareTtlDays}
                onValueChange={setShareTtlDays}
                options={[
                  { value: '1', label: '1 天' },
                  { value: '7', label: '7 天' },
                  { value: '14', label: '14 天' },
                  { value: '30', label: '30 天' },
                ]}
                ariaLabel="有效期"
                minWidth={200}
              />
            </div>
            <div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>密码（可选，留空则无需密码）</div>
              <input
                className="auth-input"
                style={{ margin: 0 }}
                type="password"
                autoComplete="new-password"
                placeholder="设置访问密码"
                aria-label="分享密码"
                value={sharePassword}
                onChange={e => setSharePassword(e.target.value)}
              />
            </div>
            <div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>下载次数上限</div>
              <UiSelect
                value={shareMaxDownloads}
                onValueChange={setShareMaxDownloads}
                options={[
                  { value: '0', label: '不限' },
                  { value: '1', label: '1 次' },
                  { value: '5', label: '5 次' },
                  { value: '10', label: '10 次' },
                  { value: '50', label: '50 次' },
                ]}
                ariaLabel="下载次数上限"
                minWidth={200}
              />
            </div>
            {shareFormError && (
              <div role="alert" style={{ fontSize: 12, color: '#e74c3c' }}>{shareFormError}</div>
            )}
          </div>
        </UiDialog>
      )}

      {/* 创建成功：明文链接仅此一次（服务端只存 token 哈希），必须提示用户立即复制 */}
      {shareCreated && (
        <UiDialog
          open
          onOpenChange={open => { if (!open) closeShareCreated() }}
          title="分享链接已创建"
          width={520}
          footer={
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button className="track-btn" onClick={closeShareCreated}>关闭</button>
              <button
                className="auth-btn"
                style={{ width: 'auto', padding: '8px 20px' }}
                onClick={copyShareLink}
              ><Copy size={14} /> 复制链接</button>
            </div>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <input
              className="auth-input"
              style={{ margin: 0, fontFamily: 'monospace', fontSize: 12 }}
              readOnly
              value={shareLink}
              aria-label="分享链接"
              onFocus={e => e.currentTarget.select()}
            />
            <div style={{ fontSize: 12, color: '#f39c12' }}>
              完整链接只展示这一次，请立即复制保存；关闭后将无法再次查看（服务端不保存明文链接）。
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              有效期至 {formatShareExpiry(shareCreated.expiresAt)}
              {shareCreated.maxDownloads > 0 ? ` · 最多下载 ${shareCreated.maxDownloads} 次` : ' · 下载次数不限'}
              {shareCreated.requiresPassword ? ' · 已设置密码' : ' · 无密码'}
            </div>
          </div>
        </UiDialog>
      )}
    </div>
  )
}
