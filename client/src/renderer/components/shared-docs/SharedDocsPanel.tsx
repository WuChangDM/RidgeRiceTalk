import { useState, useEffect, useRef, useCallback } from 'react'
import {
  getSharedocs, getSharedoc, createSharedoc, updateSharedoc, deleteSharedoc,
  getSharedocEditors, getSharedocVersions, getSharedocVersion,
  restoreSharedocVersion, getSharedocVersionsCompare,
  getSharedocComments, createSharedocComment, updateSharedocComment,
  deleteSharedocComment, resolveSharedocComment, reopenSharedocComment,
  getApiBase,
} from '@shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { useUIStore } from '@stores/ui/uiStore'
import { confirmDialog } from '@components/ui/ConfirmDialog'
// B1-2：WS 断线重连后恢复文档协同订阅（App onopen 统一派发）
import { WS_RESUBSCRIBE_EVENT } from '@lib/wsResubscribe'
import type {
  SharedDoc, SharedDocComment, SharedDocEditorInfo,
  SharedDocVersion, DocOpPayload,
} from './sharedDocTypes'
import SharedDocToolbar from './SharedDocToolbar'
import SharedDocEditorsBar from './SharedDocEditorsBar'
import SharedDocCommentsPanel from './SharedDocCommentsPanel'
import SharedDocDiffPanel from './SharedDocDiffPanel'
import SharedDocVersionView from './SharedDocVersionView'
import {
  FileText, Plus, Clock, User, Save, ArrowLeft, RefreshCw,
  AlertTriangle, Bold, Italic, MessageSquare, Trash2, Lock,
} from 'lucide-react'

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error'

// Simple error boundary fallback rendered when the panel itself crashes.
function PanelErrorFallback({ onReset }: { onReset: () => void }) {
  return (
    <div className="feature-panel" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16 }}>
      <AlertTriangle size={40} color="var(--warning, #f59e0b)" />
      <h2 style={{ fontSize: 16 }}>文档面板出现错误</h2>
      <p style={{ color: 'var(--text-secondary)', fontSize: 13, textAlign: 'center' }}>
        请尝试返回列表或刷新页面。如果问题持续，请联系管理员。
      </p>
      <button className="track-btn" onClick={onReset}>返回文档列表</button>
    </div>
  )
}

function SharedDocsPanelInner() {
  const { user } = useAuthStore()
  const { addToast } = useUIStore()

  const [docs, setDocs] = useState<SharedDoc[]>([])
  const [activeDoc, setActiveDoc] = useState<SharedDoc | null>(null)
  const [showNewDoc, setShowNewDoc] = useState(false)
  const [newDocTitle, setNewDocTitle] = useState('')
  const [content, setContent] = useState('')
  const [expectedVersion, setExpectedVersion] = useState<number | null>(null)
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle')
  const [saveError, setSaveError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<{ serverVersion?: number; serverContent?: string } | null>(null)
  const [remoteUpdated, setRemoteUpdated] = useState(false)
  // 决策②（C 档提级）自动保存：未保存变更标记 + 最近一次成功保存时间（「已保存 HH:mm」）
  const [dirty, setDirty] = useState(false)
  const [savedAt, setSavedAt] = useState<Date | null>(null)

  const [editors, setEditors] = useState<SharedDocEditorInfo[]>([])
  const [comments, setComments] = useState<SharedDocComment[]>([])
  const [versions, setVersions] = useState<SharedDocVersion[]>([])

  const [showComments, setShowComments] = useState(false)
  const [commentsTab, setCommentsTab] = useState<'comments' | 'versions'>('comments')
  const [selection, setSelection] = useState<{text: string; start: number; end: number} | null>(null)
  const [showFloatingToolbar, setShowFloatingToolbar] = useState(false)
  const [floatingPos, setFloatingPos] = useState<{top: number; left: number}>({ top: 0, left: 0 })

  const [viewVersion, setViewVersion] = useState<SharedDocVersion | null>(null)
  const [diffData, setDiffData] = useState<{a: number; b: number; diff: any[]} | null>(null)

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const abortControllerRef = useRef<AbortController | null>(null)
  const pendingOpRef = useRef<string>('')
  // 决策②：最近一次「服务端已确认」的内容。无变化跳过的判断依据必须是它，
  // 而不是 content state（后者随输入即时更新，用它判断会让失败后的重试与
  // 手动保存按钮被误判为「无变化」而静默跳过）
  const lastSavedContentRef = useRef<string>('')

  // 写权限与服务端 canEditDoc 对齐：文档所有者或空间管理员（rbac.go:158-161 IsAdmin = owner|admin）。
  // authStore 的 user.role 已是小写；非所有者进入文档即只读，不等 403。
  const isAdmin = user?.role === 'owner' || user?.role === 'admin'
  const canEditDoc = useCallback(
    (doc: SharedDoc | null) => !!doc && (doc.ownerId === user?.id || isAdmin),
    [user?.id, isAdmin],
  )
  const canEdit = canEditDoc(activeDoc)

  const sendWS = useCallback((msg: any) => {
    const fn = (window as any).rrtSendWS
    if (fn) fn(msg)
  }, [])

  const refreshDocs = useCallback(async () => {
    try {
      const res = await getSharedocs() as any
      if (res?.data) {
        setDocs(res.data.map((d: any) => ({
          id: d.id,
          title: d.title,
          content: d.content || '',
          creator: d.creator,
          ownerId: d.ownerId ?? d.owner_id,
          updatedAt: d.updatedAt,
          version: d.version ?? 1,
        })))
      }
    } catch (err: any) {
      console.error('refresh docs failed', err)
    }
  }, [])

  useEffect(() => {
    refreshDocs()
  }, [refreshDocs])

  // FIX-20261003-01 NJ-13：拉取单文档完整内容（content/version）。
  // 根因：GET /sharedoc/list 的响应不包含 content/version（列表轻量化），
  // 而本面板此前所有「取文档内容」的路径都错误地读列表缓存——他端打开文档
  // 恒为空白、「重新加载」后仍空白、WS 重连对齐拿到的也是空内容。
  // 修复：打开/重载/对齐一律走 GET /sharedoc/:id（服务端新增端点）；
  // 旧服务端无此路由（404）时返回 null，调用方回退列表数据（旧行为，不劣化）。
  const fetchDocDetail = useCallback(async (docId: string): Promise<SharedDoc | null> => {
    try {
      const res = await getSharedoc(docId) as any
      const d = res?.data
      if (!d || !d.id) return null
      return {
        id: d.id,
        title: d.title,
        content: d.content || '',
        creator: d.creator,
        ownerId: d.ownerId ?? d.owner_id,
        updatedAt: d.updatedAt,
        version: d.version ?? 1,
      }
    } catch {
      return null
    }
  }, [])

  // 409「重新加载」确认框防重入：快速双击/重复点击会向 confirm 队列连续排入
  // 两个相同请求，第一个确认后第二个立即弹出并模态遮挡全局（跨模块残留）。
  const reloadConfirmBusyRef = useRef(false)

  const fetchEditors = useCallback(async (docId: string) => {
    try {
      const res = await getSharedocEditors(docId) as any
      if (res?.data?.editors) setEditors(res.data.editors)
    } catch {}
  }, [])

  const fetchComments = useCallback(async (docId: string) => {
    try {
      const res = await getSharedocComments(docId) as any
      if (res?.data) setComments(res.data)
    } catch {}
  }, [])

  const fetchVersions = useCallback(async (docId: string) => {
    try {
      const res = await getSharedocVersions(docId) as any
      if (res?.data) setVersions(res.data)
    } catch {}
  }, [])

  // H16: 实时协同键规范——订阅键/事件路由键统一为文档原始 id（服务端
  // idgen 生成的完整 id，本身已带 "doc_" 前缀，如 "doc_7231..."）。
  // 此前拼成 `doc_${docId}` 产生 doc_doc_xxx 双前缀，服务端鉴权按
  // channels 表校验必然拒绝，实时层（doc_op / 编辑者进出）完全不通。
  const notifyJoined = useCallback((docId: string) => {
    sendWS({ type: 'doc_editor_joined', payload: { docId, channelId: docId } })
  }, [sendWS])

  const notifyLeft = useCallback((docId: string) => {
    sendWS({ type: 'doc_editor_left', payload: { docId, channelId: docId } })
  }, [sendWS])

  const openDoc = useCallback(async (doc: SharedDoc) => {
    if (activeDoc && activeDoc.id !== doc.id) {
      notifyLeft(activeDoc.id)
      sendWS({ type: 'unsubscribe', payload: { channelId: activeDoc.id } })
    }

    // 先用列表数据乐观渲染标题等元信息（列表不含 content，content 恒空），
    // 随后异步拉单文档详情回填真实内容与版本号（NJ-13）。
    setActiveDoc(doc)
    setContent('')
    setExpectedVersion(doc.version ?? null)
    setConflict(null)
    setRemoteUpdated(false)
    setDirty(false)
    setSavedAt(null)
    setEditors([])
    setComments([])
    setShowComments(false)
    pendingOpRef.current = ''
    lastSavedContentRef.current = ''

    requestAnimationFrame(() => {
      if (textareaRef.current) textareaRef.current.value = ''
    })

    sendWS({ type: 'subscribe', payload: { channelId: doc.id } })
    notifyJoined(doc.id)

    // NJ-13：详情接口回填真实内容/版本；旧服务端无该路由（null）时回退列表数据
    const detail = await fetchDocDetail(doc.id)
    if (detail) {
      setActiveDoc((prev) => (prev && prev.id === detail.id ? { ...detail } : prev))
      setContent(detail.content)
      setExpectedVersion(detail.version)
      pendingOpRef.current = detail.content
      lastSavedContentRef.current = detail.content
      requestAnimationFrame(() => {
        if (textareaRef.current) textareaRef.current.value = detail.content
      })
    } else if (doc.content) {
      setContent(doc.content)
      pendingOpRef.current = doc.content
      lastSavedContentRef.current = doc.content
      requestAnimationFrame(() => {
        if (textareaRef.current) textareaRef.current.value = doc.content
      })
    }

    await Promise.all([
      fetchEditors(doc.id),
      fetchComments(doc.id),
      fetchVersions(doc.id),
    ])
  }, [activeDoc, fetchDocDetail, fetchEditors, fetchComments, fetchVersions, notifyJoined, notifyLeft, sendWS])

  const closeDoc = useCallback(() => {
    if (activeDoc) {
      notifyLeft(activeDoc.id)
      sendWS({ type: 'unsubscribe', payload: { channelId: activeDoc.id } })
    }
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    if (abortControllerRef.current) abortControllerRef.current.abort()
    setActiveDoc(null)
    setContent('')
    setExpectedVersion(null)
    setEditors([])
    setComments([])
    setVersions([])
    setConflict(null)
    setRemoteUpdated(false)
    setDirty(false)
    setSavedAt(null)
    setShowComments(false)
    setSelection(null)
    setShowFloatingToolbar(false)
  }, [activeDoc, notifyLeft, sendWS])

  const getContent = useCallback(() => textareaRef.current?.value ?? content, [content])

  const applyRemoteOp = useCallback((payload: DocOpPayload) => {
    const el = textareaRef.current
    if (!el) return
    const current = el.value
    let next = current
    const pos = Math.max(0, Math.min(payload.position, current.length))

    if (payload.opType === 'insert' && payload.text) {
      next = current.slice(0, pos) + payload.text + current.slice(pos)
    } else if (payload.opType === 'delete') {
      const len = Math.max(0, payload.length)
      next = current.slice(0, pos) + current.slice(pos + len)
    }

    const localStart = el.selectionStart ?? next.length
    const localEnd = el.selectionEnd ?? next.length
    el.value = next
    setContent(next)
    pendingOpRef.current = next
    try {
      el.setSelectionRange(localStart, localEnd)
    } catch {}
  }, [])

  useEffect(() => {
    const handler = (e: Event) => {
      const data = (e as CustomEvent).detail
      if (!data || !activeDoc) return
      const { type, userId, payload } = data

      if (type === 'sharedoc_updated' || type === 'sharedoc_restored') {
        if (payload?.id === activeDoc.id && userId !== user?.id) {
          setRemoteUpdated(true)
          refreshDocs()
        }
        return
      }

      if (['doc_editor_joined', 'doc_editor_left'].includes(type)) {
        if (payload?.docId === activeDoc.id) {
          fetchEditors(activeDoc.id)
        }
        return
      }

      if (type?.startsWith('sharedoc_comment_')) {
        if (payload?.documentId === activeDoc.id) {
          fetchComments(activeDoc.id)
        }
        return
      }

      if (type === 'doc_op' && payload?.docId === activeDoc.id && userId !== user?.id) {
        applyRemoteOp(payload)
      }
    }
    window.addEventListener('sharedoc:event', handler)
    return () => window.removeEventListener('sharedoc:event', handler)
  }, [activeDoc, user?.id, refreshDocs, fetchEditors, fetchComments, applyRemoteOp])

  // B1-2（FIX-20261003-01）：WS 断线重连后恢复文档协同。doc_op / 光标 / 编辑者
  // 进出按 subscribe doc_<id> 订阅投递（hub.go case "subscribe" 的 H16 虚拟键），
  // 连接断开即订阅失效——打开文档期间重连必须重发订阅 + 编辑者进出通知，并重拉
  // 编辑者列表。断线期间他人保存的 sharedoc_updated 广播同样丢失：本地无未保存
  // 修改（!dirty 且无冲突）时按服务端版本号静默对齐内容，有本地修改则亮「远端已
  // 更新」提示交由用户决策（复用既有 remoteUpdated 语义）。
  useEffect(() => {
    const handler = () => {
      if (!activeDoc) return
      sendWS({ type: 'subscribe', payload: { channelId: activeDoc.id } })
      notifyJoined(activeDoc.id)
      fetchEditors(activeDoc.id)
      void (async () => {
        try {
          // NJ-13：列表接口不含 content/version，静默对齐必须走单文档详情。
          // 此前从列表取 latest.version（恒 undefined→1），对齐判定与内容回填均失效。
          const detail = await fetchDocDetail(activeDoc.id)
          if (!detail) return
          const serverVersion = detail.version ?? 1
          if (serverVersion <= (expectedVersion ?? 0)) return
          if (!dirty && !conflict && lastSavedContentRef.current === content) {
            // 本地无未落盘修改：静默对齐服务端最新内容与版本
            setContent(detail.content)
            setExpectedVersion(serverVersion)
            lastSavedContentRef.current = detail.content
            pendingOpRef.current = detail.content
            if (textareaRef.current) textareaRef.current.value = detail.content
          } else {
            setRemoteUpdated(true)
            refreshDocs()
          }
        } catch { /* 重拉失败不阻塞：下一轮 sharedoc_updated / 手动刷新兜底 */ }
      })()
    }
    window.addEventListener(WS_RESUBSCRIBE_EVENT, handler)
    return () => window.removeEventListener(WS_RESUBSCRIBE_EVENT, handler)
  }, [activeDoc, dirty, conflict, content, expectedVersion, sendWS, notifyJoined, fetchDocDetail, fetchEditors, refreshDocs])

  // 决策②：关闭窗口前尽力 flush 未保存变更。
  // sendBeacon 带不了 Authorization 头；api-core 属跨端同步产物不便临时加 keepalive，
  // 因此这里按 api() 的最小请求形态手工拼一次 keepalive fetch（PATCH /api/sharedoc/:id，
  // 带 expectedVersion；服务端 409 时自然拒绝，保守语义与运行时自动保存一致）。
  // keepalive body 上限 64KB：超限时无法尽力保存，改用 e.preventDefault() 触发
  // 浏览器「未保存」确认框兜底。
  useEffect(() => {
    if (!activeDoc) return
    const handler = (e: BeforeUnloadEvent) => {
      // 只读态无本地写请求可发（非所有者/非管理员），不参与卸载前尽力保存
      if (!dirty || conflict || !canEdit) return
      const text = textareaRef.current?.value ?? ''
      const payload = JSON.stringify({
        title: activeDoc.title,
        content: text,
        ...(expectedVersion !== null ? { expectedVersion } : {}),
      })
      const BYTES_LIMIT = 60 * 1024 // 留 4KB 余量的保守阈值（协议上限 64KB）
      let oversize = false
      try {
        oversize = new Blob([payload]).size > BYTES_LIMIT
      } catch {
        oversize = payload.length > BYTES_LIMIT
      }
      if (oversize) {
        e.preventDefault()
        try { e.returnValue = '' } catch { /* 非 BeforeUnloadEvent 环境（测试）忽略 */ }
        return
      }
      try {
        const csrf = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || ''
        const token = localStorage.getItem('rrt_token')
        void fetch(`${getApiBase()}/api/sharedoc/${activeDoc.id}`, {
          method: 'PATCH',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
          },
          body: payload,
          keepalive: true,
        }).catch(() => { /* 尽力保存：失败不阻塞关闭 */ })
      } catch { /* 同上 */ }
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [activeDoc, dirty, expectedVersion, conflict, canEdit])

  useEffect(() => {
    return () => {
      if (activeDoc) {
        notifyLeft(activeDoc.id)
        sendWS({ type: 'unsubscribe', payload: { channelId: activeDoc.id } })
      }
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
      if (abortControllerRef.current) abortControllerRef.current.abort()
    }
  }, [])

  const doSave = useCallback(async (force = false) => {
    if (!activeDoc || !textareaRef.current) return
    // 只读态（非所有者/非管理员）不发写请求；UI 已禁用保存按钮，这里做最后一道防御
    if (!canEdit) return
    // 版本冲突后进入保守模式：任何自动/手写覆盖都不再发出，只能「重新加载」
    if (conflict && !force) return
    const newContent = textareaRef.current.value
    if (newContent === lastSavedContentRef.current && !force) return

    if (saveStatus === 'saving') return
    setSaveStatus('saving')
    setSaveError(null)

    if (abortControllerRef.current) abortControllerRef.current.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller

    try {
      const payload: any = { title: activeDoc.title, content: newContent }
      if (!force && expectedVersion !== null) payload.expectedVersion = expectedVersion
      const res = await updateSharedoc(activeDoc.id, payload) as any
      if (res?.data?.version !== undefined) {
        setExpectedVersion(res.data.version)
      }
      setContent(newContent)
      pendingOpRef.current = newContent
      lastSavedContentRef.current = newContent
      setSaveStatus('saved')
      setSavedAt(new Date())
      setDirty(false)
      setConflict(null)
      setRemoteUpdated(false)
      refreshDocs()
      fetchVersions(activeDoc.id)
    } catch (err: any) {
      const code = err?.code || err?.response?.data?.code
      const message = String(err?.message || '')
      // 403 兜底：服务端 canEditDoc 拒绝（正常运行态不会走到，防御服务端口径变化/权限回收）
      if (code === 'SHAREDOC_PERMISSION_DENIED' || /permission|无权限|无权编辑/i.test(message)) {
        setSaveStatus('error')
        setSaveError('无权编辑')
        addToast({
          type: 'error',
          title: '无权编辑',
          content: `无权编辑（文档归 ${activeDoc.creator || '文档所有者'}）`,
          duration: 6000,
        })
      } else if (code === 'SHAREDOC_CONFLICT') {
        // 决策②保守策略：409 立即停止自动保存（清掉挂起的 debounce 定时器），
        // 横幅引导用户刷新后手动处理，绝不自动覆盖他人保存的内容
        if (saveTimerRef.current) {
          clearTimeout(saveTimerRef.current)
          saveTimerRef.current = null
        }
        setConflict({})
        setSaveStatus('error')
        setSaveError(null)
      } else {
        setSaveStatus('error')
        setSaveError(err?.message || '保存失败')
      }
      console.error('save failed', err)
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null
      }
    }
  }, [activeDoc, expectedVersion, saveStatus, conflict, refreshDocs, fetchVersions, canEdit, addToast])

  const scheduleAutoSave = useCallback(() => {
    // 正在保存或已进入冲突保守模式时不排程（冲突必须人工「重新加载」后才会恢复自动保存）
    if (saveStatus === 'saving' || conflict || !canEdit) return
    setSaveStatus('idle')
    setSaveError(null)
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = setTimeout(() => {
      doSave()
    }, 2000)
  }, [doSave, saveStatus, conflict, canEdit])

  // 409 冲突后的唯一出口：确认放弃本地未保存修改，重新载入服务器最新版本
  // （回填最新 version 作为后续 OCC baseVersion，避免空 expectedVersion 变成无校验覆盖）
  const handleReloadFromServer = useCallback(async () => {
    // 防重入（NJ-13 伴生）：双击/重复点击会向 confirm 队列排入两个请求，
    // 第一个确认后第二个立即弹出并模态遮挡其他模块（测试记录的「冲突弹窗
    // 跨模块残留遮挡日历」）。进行中直接忽略后续触发。
    if (reloadConfirmBusyRef.current) return
    reloadConfirmBusyRef.current = true
    try {
      const ok = await confirmDialog({
        title: '重新加载',
        message: '将放弃当前未保存的修改并载入服务器最新版本。如需保留本地内容，请先手动复制。确定继续吗？',
        confirmText: '重新加载',
      })
      if (!ok) return
      // NJ-13：从单文档详情拿真实最新内容/版本。此前走列表接口（不含 content/
      // version），重载后内容恒空、版本退化——「重新加载×2 仍空白」的根因。
      const docId = activeDoc?.id
      if (!docId) return
      const detail = await fetchDocDetail(docId)
      if (!detail) {
        addToast({ type: 'error', title: '重新加载失败', content: '无法获取文档最新内容', duration: 5000 })
        return
      }
      setActiveDoc((prev) => (prev && prev.id === detail.id ? { ...detail } : prev))
      setContent(detail.content)
      setExpectedVersion(detail.version)
      setConflict(null)
      setRemoteUpdated(false)
      setDirty(false)
      setSavedAt(null)
      setSaveStatus('idle')
      if (textareaRef.current) textareaRef.current.value = detail.content
      pendingOpRef.current = detail.content
      lastSavedContentRef.current = detail.content
      fetchVersions(detail.id)
    } finally {
      reloadConfirmBusyRef.current = false
    }
  }, [activeDoc?.id, fetchDocDetail, fetchVersions, addToast])

  const getDocOp = (prev: string, next: string): DocOpPayload | null => {
    if (prev === next) return null
    let start = 0
    while (start < prev.length && start < next.length && prev[start] === next[start]) start++
    let endPrev = prev.length
    let endNext = next.length
    while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) {
      endPrev--
      endNext--
    }
    if (endPrev === start) {
      return { opType: 'insert', position: start, text: next.slice(start, endNext), length: 0, version: expectedVersion || 0 }
    }
    if (endNext === start) {
      return { opType: 'delete', position: start, text: '', length: endPrev - start, version: expectedVersion || 0 }
    }
    return null
  }

  const handleInput = () => {
    const el = textareaRef.current
    if (!el || !activeDoc || !canEdit) return
    const prev = pendingOpRef.current
    const next = el.value
    const op = getDocOp(prev, next)
    if (op) {
      sendWS({ type: 'doc_op', payload: { ...op, docId: activeDoc.id, channelId: activeDoc.id } })
    }
    pendingOpRef.current = next
    setContent(next)
    setDirty(true)
    scheduleAutoSave()
  }

  const handleSelect = () => {
    const el = textareaRef.current
    if (!el) return
    const start = el.selectionStart
    const end = el.selectionEnd
    if (end > start) {
      const text = el.value.slice(start, end).slice(0, 120)
      setSelection({ text, start, end })
      const rect = el.getBoundingClientRect()
      const lineHeight = 22
      const rowsBefore = (el.value.slice(0, start).match(/\n/g) || []).length
      setFloatingPos({ top: rect.top + (rowsBefore * lineHeight) - 42, left: rect.left + 12 })
      setShowFloatingToolbar(true)
    } else {
      setSelection(null)
      setShowFloatingToolbar(false)
    }
  }

  const insertFormat = (prefix: string, suffix = '') => {
    const el = textareaRef.current
    // 只读态禁用格式化（工具栏已 disabled，此处防御直接调用）
    if (!el || !canEdit) return
    const start = el.selectionStart
    const end = el.selectionEnd
    const val = el.value
    const before = val.slice(0, start)
    const selected = val.slice(start, end)
    const after = val.slice(end)
    const insert = selected ? prefix + selected + suffix : prefix + suffix
    el.value = before + insert + after
    el.focus()
    const cursor = start + insert.length
    el.setSelectionRange(cursor, cursor)
    handleInput()
  }

  const createComment = async (contentText: string, parentId?: string) => {
    if (!activeDoc || !contentText.trim()) return
    await createSharedocComment(activeDoc.id, {
      parentId,
      anchorText: selection?.text || '',
      anchorOffset: selection?.start,
      anchorLength: selection ? selection.end - selection.start : 0,
      content: contentText.trim(),
    })
    setSelection(null)
    setShowFloatingToolbar(false)
    fetchComments(activeDoc.id)
  }

  const handleEditComment = async (commentId: string, contentText: string) => {
    if (!activeDoc) return
    await updateSharedocComment(activeDoc.id, commentId, contentText)
    fetchComments(activeDoc.id)
  }

  const handleDeleteComment = async (commentId: string) => {
    if (!activeDoc) return
    await deleteSharedocComment(activeDoc.id, commentId)
    fetchComments(activeDoc.id)
  }

  const handleResolveComment = async (commentId: string) => {
    if (!activeDoc) return
    await resolveSharedocComment(activeDoc.id, commentId)
    fetchComments(activeDoc.id)
  }

  const handleReopenComment = async (commentId: string) => {
    if (!activeDoc) return
    await reopenSharedocComment(activeDoc.id, commentId)
    fetchComments(activeDoc.id)
  }

  const scrollToAnchor = (anchorText: string) => {
    const el = textareaRef.current
    if (!el || !anchorText) return
    const idx = el.value.indexOf(anchorText)
    if (idx >= 0) {
      el.focus()
      el.setSelectionRange(idx, idx + anchorText.length)
      el.scrollTop = el.scrollHeight * (idx / el.value.length)
    }
  }

  const handleViewVersion = async (versionNo: number) => {
    if (!activeDoc) return
    const res = await getSharedocVersion(activeDoc.id, versionNo) as any
    if (res?.data) {
      setViewVersion({
        id: res.data.id,
        versionNo: res.data.versionNo,
        title: res.data.title,
        editedBy: res.data.editedBy,
        createdAt: res.data.createdAt,
      })
    }
  }

  const handleRestoreVersion = async (versionNo: number) => {
    if (!activeDoc || !canEdit) return
    // U20：原生 confirm → 应用内确认对话框
    const ok = await confirmDialog({
      title: '恢复版本',
      message: `恢复到版本 ${versionNo}？`,
      confirmText: '恢复',
    })
    if (!ok) return
    // 恢复即产生新版本：服务端响应带恢复后主表 version（与 doSave 成功路径同构）。
    // 必须回填为后续 OCC baseVersion——此前置空会让下次自动保存不带 expectedVersion，
    // 退化为无校验覆盖，与本批 409 保守语义相悖。
    const res = await restoreSharedocVersion(activeDoc.id, versionNo) as any
    const restoredVersion = res?.data?.version
    // NJ-13：恢复后的正文从单文档详情拿（列表接口不含 content，此前回填恒空）
    const detail = await fetchDocDetail(activeDoc.id)
    if (detail) {
      setActiveDoc((prev) => (prev && prev.id === detail.id ? { ...detail } : prev))
      setContent(detail.content)
      // 恢复响应的 version 优先；响应缺该字段时退回详情里的最新 version
      setExpectedVersion(typeof restoredVersion === 'number' ? restoredVersion : detail.version)
      if (textareaRef.current) textareaRef.current.value = detail.content
      pendingOpRef.current = detail.content
      lastSavedContentRef.current = detail.content
    }
    fetchVersions(activeDoc.id)
  }

  const handleCompareVersions = async (a: number, b: number) => {
    if (!activeDoc) return
    const res = await getSharedocVersionsCompare(activeDoc.id, a, b) as any
    if (res?.data?.diff) {
      setDiffData({ a: res.data.a, b: res.data.b, diff: res.data.diff })
    }
  }

  if (activeDoc) {
    // 决策②状态行四态：编辑中…（有未保存变更）/ 正在保存… / 已保存 HH:mm / 保存失败（重试）
    const hhmm = (d: Date | null) =>
      d ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : ''
    return (
      <div className="feature-panel" style={{ display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
          <button className="icon-btn" onClick={closeDoc}><ArrowLeft size={16} /></button>
          <h2 style={{ fontSize: 16, flex: 1 }}>{activeDoc.title}</h2>
          <span className="rrt-doc-save-status" data-status={saveStatus} aria-live="polite">
            {saveStatus === 'saving' && '正在保存…'}
            {saveStatus === 'error' && !conflict && (
              <>
                保存失败：{saveError || '未知错误'}
                <button className="track-btn rrt-retry-btn" onClick={() => doSave()}>重试</button>
              </>
            )}
            {saveStatus === 'saved' && !conflict && `已保存 ${hhmm(savedAt)}`}
            {saveStatus !== 'saving' && saveStatus !== 'error' && saveStatus !== 'saved' && dirty && conflict === null && '编辑中…'}
          </span>
          <SharedDocEditorsBar editors={editors} currentUserId={user?.id} readOnly={!canEdit} />
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            <User size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />{activeDoc.creator}
            <Clock size={12} style={{ verticalAlign: 'middle', marginLeft: 12, marginRight: 4 }} />{activeDoc.updatedAt}
          </div>
          <button
            className={`track-btn ${showComments ? 'active' : ''}`}
            onClick={() => setShowComments(!showComments)}
          >
            <MessageSquare size={14} /> 评论
          </button>
          <button className="track-btn" onClick={() => { setCommentsTab('versions'); setShowComments(true) }}>版本历史</button>
          <button
            className="track-btn"
            onClick={() => doSave()}
            disabled={saveStatus === 'saving' || !!conflict || !canEdit}
            title={!canEdit ? '仅文档所有者或管理员可编辑' : conflict ? '存在版本冲突，请先重新加载' : undefined}
          >
            <Save size={14} /> {saveStatus === 'saving' ? '保存中' : '保存'}
          </button>
        </div>

        {(remoteUpdated || conflict) && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px',
            background: 'var(--warning-soft, rgba(245,158,11,0.15))', border: '1px solid var(--warning, #f59e0b)',
            borderRadius: 'var(--radius)', marginBottom: 12, fontSize: 13,
          }}
          >
            <AlertTriangle size={16} color="var(--warning, #f59e0b)" />
            <span style={{ flex: 1 }}>
              {conflict
                ? '他人已保存了新版本，请刷新后手动处理（为避免覆盖他人，已暂停自动保存）。'
                : '文档已被其他用户更新，继续编辑将在下次自动保存时进入冲突处理。'}
            </span>
            <button className="track-btn" onClick={handleReloadFromServer} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <RefreshCw size={12} /> 重新加载
            </button>
          </div>
        )}

        {!canEdit && (
          <div
            role="note"
            aria-label="只读提示"
            style={{
              display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px',
              background: 'var(--bg-secondary)', border: '1px solid var(--border)',
              borderRadius: 'var(--radius)', marginBottom: 12,
              fontSize: 13, color: 'var(--text-secondary)',
            }}
          >
            <Lock size={14} />
            只读：仅文档所有者或管理员可编辑
          </div>
        )}

        <SharedDocToolbar
          onFormat={insertFormat}
          onToggleComments={() => setShowComments(!showComments)}
          commentsActive={showComments}
          readOnly={!canEdit}
        />

        <div style={{ display: 'flex', flex: 1, overflow: 'hidden', gap: 12 }}>
          <textarea
            ref={textareaRef}
            className="message-input"
            style={{ flex: 1, resize: 'none', fontFamily: 'monospace', lineHeight: 1.6, fontSize: 14 }}
            defaultValue={content}
            readOnly={!canEdit}
            aria-readonly={!canEdit}
            title={!canEdit ? '只读：仅文档所有者或管理员可编辑' : undefined}
            onInput={handleInput}
            onSelect={handleSelect}
            onBlur={() => setTimeout(() => setShowFloatingToolbar(false), 200)}
          />

          {showComments && (
            <SharedDocCommentsPanel
              activeTab={commentsTab}
              onTabChange={setCommentsTab}
              comments={comments}
              versions={versions}
              currentVersion={expectedVersion ?? activeDoc.version}
              currentUserId={user?.id}
              isAdmin={isAdmin}
              canEdit={canEdit}
              onCreateComment={(contentText) => createComment(contentText)}
              onReply={(parentId, contentText) => createComment(contentText, parentId)}
              onEditComment={handleEditComment}
              onDeleteComment={handleDeleteComment}
              onResolveComment={handleResolveComment}
              onReopenComment={handleReopenComment}
              onAnchorClick={scrollToAnchor}
              onRestoreVersion={handleRestoreVersion}
              onViewVersion={handleViewVersion}
              onCompareVersions={handleCompareVersions}
            />
          )}
        </div>

        {showFloatingToolbar && selection && canEdit && (
          <div style={{
            position: 'fixed', top: floatingPos.top, left: floatingPos.left,
            display: 'flex', gap: 4, padding: '4px 8px', background: 'var(--bg-primary)',
            border: '1px solid var(--border)', borderRadius: 'var(--radius)',
            boxShadow: '0 4px 12px rgba(0,0,0,0.15)', zIndex: 100,
          }}
          >
            <button className="icon-btn" title="加粗" onClick={() => insertFormat('**', '**')}><Bold size={14} /></button>
            <button className="icon-btn" title="斜体" onClick={() => insertFormat('*', '*')}><Italic size={14} /></button>
            <button className="track-btn" onClick={() => { setShowComments(true); setCommentsTab('comments'); setShowFloatingToolbar(false) }}>
              <MessageSquare size={14} /> 评论
            </button>
          </div>
        )}

        {viewVersion && (
          <SharedDocVersionView
            versionNo={viewVersion.versionNo}
            title={viewVersion.title}
            content={viewVersion.content || ''}
            createdAt={viewVersion.createdAt}
            onClose={() => setViewVersion(null)}
          />
        )}

        {diffData && (
          <SharedDocDiffPanel
            a={diffData.a}
            b={diffData.b}
            diff={diffData.diff}
            onClose={() => setDiffData(null)}
          />
        )}
      </div>
    )
  }

  return (
    <div className="feature-panel">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
        <h2 style={{ fontSize: 18 }}>共享文档</h2>
        <button className="track-btn" onClick={() => { setShowNewDoc(true); setNewDocTitle('') }}><Plus size={14} /> 新建文档</button>
      </div>

      {showNewDoc && (
        <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: 12, marginBottom: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
          <FileText size={18} color="var(--accent)" />
          <input
            className="auth-input"
            style={{ flex: 1, margin: 0 }}
            placeholder="文档标题"
            value={newDocTitle}
            onChange={e => setNewDocTitle(e.target.value)}
            autoFocus
          />
          <button className="track-btn" onClick={() => setShowNewDoc(false)}>取消</button>
          <button
            className="auth-btn"
            style={{ width: 'auto', padding: '8px 20px' }}
            onClick={async () => {
              if (!newDocTitle.trim()) return
              try {
                await createSharedoc({ title: newDocTitle.trim(), content: '' })
                setShowNewDoc(false)
                setNewDocTitle('')
                refreshDocs()
              } catch (err: any) {
                addToast({ type: 'error', title: '创建失败', content: err?.message || '未知错误', duration: 5000 })
              }
            }}
          >创建</button>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 12 }}>
        {docs.map(doc => (
          <div
            key={doc.id}
            onClick={() => openDoc(doc)}
            style={{
              background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)',
              padding: 20, cursor: 'pointer', transition: '0.2s',
            }}
            onMouseEnter={e => (e.currentTarget.style.borderColor = 'var(--accent)')}
            onMouseLeave={e => (e.currentTarget.style.borderColor = 'var(--border)')}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
              <div style={{
                width: 40, height: 40, borderRadius: 8, background: 'var(--accent-soft)',
                display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--accent)',
              }}
              >
                <FileText size={20} />
              </div>
              <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>{doc.title}</div>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 12 }}>
              <span><User size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />{doc.creator}</span>
              <span><Clock size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />{doc.updatedAt}</span>
              <button
                className="icon-btn"
                style={{ marginLeft: 'auto' }}
                disabled={!canEditDoc(doc)}
                title={!canEditDoc(doc) ? '仅文档所有者或管理员可删除' : undefined}
                onClick={async e => {
                  e.stopPropagation()
                  // U20：原生 confirm → 应用内确认对话框（danger 变体）
                  const ok = await confirmDialog({
                    title: '删除文档',
                    message: `确定要删除 "${doc.title}" 吗？`,
                    confirmText: '删除',
                    danger: true,
                  })
                  if (!ok) return
                  try {
                    await deleteSharedoc(doc.id)
                    refreshDocs()
                  } catch (err: any) {
                    addToast({ type: 'error', title: '删除失败', content: err?.message || '未知错误', duration: 5000 })
                  }
                }}
              >
                <Trash2 size={14} />
              </button>
            </div>
          </div>
        ))}
        {docs.length === 0 && (
          <div style={{ textAlign: 'center', padding: 40, color: 'var(--text-secondary)', fontSize: 14, gridColumn: '1 / -1' }}>
            暂无共享文档
          </div>
        )}
      </div>
    </div>
  )
}

// Minimal error boundary wrapper to prevent the whole app from freezing
// if the shared document editor encounters an unrecoverable error.
export default function SharedDocsPanel() {
  const [hasError, setHasError] = useState(false)

  useEffect(() => {
    const handler = (e: ErrorEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest?.('.feature-panel')) {
        console.error('SharedDocsPanel caught error:', e.error)
        setHasError(true)
      }
    }
    window.addEventListener('error', handler)
    return () => window.removeEventListener('error', handler)
  }, [])

  if (hasError) {
    return <PanelErrorFallback onReset={() => setHasError(false)} />
  }

  return <SharedDocsPanelInner />
}
