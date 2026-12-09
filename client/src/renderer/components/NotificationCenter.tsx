import { useCallback, useEffect, useRef, useState } from 'react'
import { Bell, Check, CheckCheck, ChevronDown, X } from 'lucide-react'
import {
  getNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '@shared/api-core'
import type { NotificationItem } from '@shared/api-core'
import { useUIStore } from '@stores/ui/uiStore'
import {
  isNotificationUnread,
  mergeNotifications,
  notificationTimeLabel,
  notificationTypeLabel,
  notificationTypeTone,
} from '@lib/notifications'

/**
 * 通知中心抽屉（1.9.4 task-118）：列表 + nextCursor 分页 + 单条/全部已读。
 *
 * 服务端契约（`ridgericetalk/server/internal/notifications/handler.go`）：
 * - `GET /api/v1/notifications?unreadOnly=&limit=&cursor=` → `data {notifications, unreadCount, nextCursor}`
 * - `POST /api/v1/notifications/:id/read`（幂等）、`POST /api/v1/notifications/read-all`（幂等）
 * - 跨用户标记已读 → 403，错误 message 直接展示
 *
 * 注意：这里的未读数是**通知中心自己的**未读数，与频道未读红点（messageStore.unreadMap
 * + App.tsx 托盘/侧栏逻辑）完全独立，不改动后者。
 */
export default function NotificationCenter({
  open,
  onClose,
  onUnreadCountChange,
}: {
  open: boolean
  onClose: () => void
  onUnreadCountChange?: (unreadCount: number) => void
}) {
  const addToast = useUIStore((s) => s.addToast)

  const [items, setItems] = useState<NotificationItem[]>([])
  const [unreadCount, setUnreadCount] = useState(0)
  const [nextCursor, setNextCursor] = useState('')
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [markingAll, setMarkingAll] = useState(false)
  const loadSeqRef = useRef(0)

  const notifyCount = useCallback(
    (n: number) => {
      setUnreadCount(n)
      onUnreadCountChange?.(n)
    },
    [onUnreadCountChange],
  )

  const loadFirstPage = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError('')
    try {
      const res = await getNotifications({ limit: 20 })
      if (seq !== loadSeqRef.current) return
      setItems(res.data.notifications)
      setNextCursor(res.data.nextCursor)
      notifyCount(res.data.unreadCount)
    } catch (err: any) {
      if (seq !== loadSeqRef.current) return
      setError(err?.message || '通知加载失败')
      setItems([])
      setNextCursor('')
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [notifyCount])

  // 每次打开都重新拉第一页（保证跨设备/跨会话读到最新通知与未读数）
  useEffect(() => {
    if (!open) return
    void loadFirstPage()
  }, [open, loadFirstPage])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const handleLoadMore = async () => {
    if (!nextCursor || loadingMore || loading) return
    setLoadingMore(true)
    try {
      const res = await getNotifications({ limit: 20, cursor: nextCursor })
      setItems((prev) => mergeNotifications(prev, res.data.notifications))
      setNextCursor(res.data.nextCursor)
      notifyCount(res.data.unreadCount)
    } catch (err: any) {
      addToast({
        type: 'error',
        title: '加载更多通知失败',
        content: err?.message || '请稍后重试',
        duration: 4000,
      })
    } finally {
      setLoadingMore(false)
    }
  }

  const handleMarkRead = async (n: NotificationItem) => {
    if (!isNotificationUnread(n) || busyId || markingAll) return
    setBusyId(n.id)
    try {
      const res = await markNotificationRead(n.id)
      const readAt = res.data?.readAt || new Date().toISOString()
      setItems((prev) => prev.map((it) => (it.id === n.id ? { ...it, readAt } : it)))
      notifyCount(Math.max(0, unreadCount - 1))
    } catch (err: any) {
      addToast({
        type: 'error',
        title: '标记已读失败',
        content: err?.message || '请稍后重试',
        duration: 4000,
      })
    } finally {
      setBusyId(null)
    }
  }

  const handleMarkAll = async () => {
    if (markingAll || busyId) return
    setMarkingAll(true)
    try {
      const res = await markAllNotificationsRead()
      const now = new Date().toISOString()
      setItems((prev) => prev.map((it) => (it.readAt ? it : { ...it, readAt: now })))
      notifyCount(0)
      const updated = res.data?.updated ?? 0
      addToast({
        type: 'success',
        title: updated > 0 ? `已把 ${updated} 条通知标为已读` : '没有未读通知',
        duration: 2500,
      })
    } catch (err: any) {
      addToast({
        type: 'error',
        title: '全部已读失败',
        content: err?.message || '请稍后重试',
        duration: 4000,
      })
    } finally {
      setMarkingAll(false)
    }
  }

  if (!open) return null

  return (
    <div className="notification-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="notification-panel" role="dialog" aria-label="通知中心" data-testid="notification-center">
        <div className="notification-header">
          <span className="notification-title">
            <Bell size={14} /> 通知中心
            {unreadCount > 0 && (
              <span className="notification-unread-badge" data-testid="notification-unread-count">
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            )}
          </span>
          <span className="notification-header-actions">
            <button
              type="button"
              className="notification-action-btn"
              data-testid="notification-read-all"
              onClick={() => void handleMarkAll()}
              disabled={markingAll || unreadCount === 0 || loading}
              title="全部标记已读"
            >
              <CheckCheck size={13} /> {markingAll ? '处理中' : '全部已读'}
            </button>
            <button
              type="button"
              className="notification-close-btn"
              data-testid="notification-close"
              aria-label="关闭通知中心"
              title="关闭"
              onClick={onClose}
            >
              <X size={14} />
            </button>
          </span>
        </div>

        <div className="notification-list" data-testid="notification-list">
          {loading && <div className="notification-hint" data-testid="notification-loading">加载中…</div>}
          {!loading && error && (
            <div className="notification-hint notification-hint-error" data-testid="notification-error">
              {error}
            </div>
          )}
          {!loading && !error && items.length === 0 && (
            <div className="notification-empty" data-testid="notification-empty">
              <Bell size={22} />
              <div>暂无通知，有人 @你 或给你发私信时会出现在这里</div>
            </div>
          )}
          {items.map((n) => {
            const unread = isNotificationUnread(n)
            const tone = notificationTypeTone(n.type)
            return (
              <div
                key={n.id}
                className={`notification-item${unread ? ' unread' : ''}`}
                data-testid={`notification-item-${n.id}`}
                data-unread={unread ? 'true' : 'false'}
              >
                <span className={`notification-type notification-type-${tone}`}>
                  {notificationTypeLabel(n.type)}
                </span>
                <div className="notification-main">
                  <div className="notification-item-title">
                    {unread && <span className="notification-dot" aria-hidden="true" />}
                    {n.title}
                  </div>
                  {n.body && <div className="notification-body">{n.body}</div>}
                  <div className="notification-meta">
                    <span className="notification-time">{notificationTimeLabel(n.createdAt)}</span>
                    {!unread && (
                      <span className="notification-read-flag">
                        <Check size={11} /> 已读
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="notification-item-btn"
                  data-testid={`notification-mark-read-${n.id}`}
                  disabled={!unread || busyId === n.id || markingAll}
                  title={unread ? '标记这条已读' : '已读'}
                  aria-label={unread ? '标记这条已读' : '已读'}
                  onClick={() => void handleMarkRead(n)}
                >
                  {busyId === n.id ? '…' : unread ? '标记已读' : '已读'}
                </button>
              </div>
            )
          })}
        </div>

        <div className="notification-footer">
          {nextCursor ? (
            <button
              type="button"
              className="notification-more-btn"
              data-testid="notification-load-more"
              onClick={() => void handleLoadMore()}
              disabled={loadingMore}
            >
              <ChevronDown size={13} /> {loadingMore ? '加载中…' : '加载更多'}
            </button>
          ) : (
            !loading && items.length > 0 && (
              <span className="notification-hint" data-testid="notification-no-more">
                没有更多通知
              </span>
            )
          )}
        </div>
      </div>
    </div>
  )
}
