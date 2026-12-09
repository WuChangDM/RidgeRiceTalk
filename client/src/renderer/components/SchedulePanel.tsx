import { useState, useEffect, useCallback } from 'react'
import { getScheduleEvents, createScheduleEvent, updateScheduleEvent, deleteScheduleEvent } from '../../shared/api-core'
import { useScheduleStore } from '@stores/schedule/scheduleStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useAuthStore } from '@stores/auth/authStore'
import { useUIStore } from '@stores/ui/uiStore'
import { confirmDialog } from '@components/ui/ConfirmDialog'
import {
  ChevronLeft, ChevronRight, Plus, Clock, MapPin, User, X, Trash2,
  Calendar as CalendarIcon, LayoutGrid, List, Sun, Bell, Users
} from 'lucide-react'

type ViewMode = 'month' | 'week' | 'day'

interface ScheduleEvent {
  id: string
  title: string
  date: string
  time: string
  location?: string
  description?: string
  creator: string
  reminderMinutes?: number
  // A8-S3（DES-20261001-01 §9.2）：受邀人快照；旧服务端/无邀请事件缺省 undefined，行为不变
  inviteeIds?: string[]
}

// A8-S3：邀请状态 → 状态符号（✓接受 / ⏳待应答 / ✕拒绝）
function inviteStatusMark(status: string): string {
  if (status === 'accepted') return '✓'
  if (status === 'declined') return '✕'
  return '⏳'
}

const DAYS = ['日', '一', '二', '三', '四', '五', '六']

function getCalendarDays(year: number, month: number, events: ScheduleEvent[]) {
  const firstDay = new Date(year, month, 1).getDay()
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const days: { day: number; current: boolean; events: ScheduleEvent[] }[] = []
  for (let i = 0; i < firstDay; i++) days.push({ day: 0, current: false, events: [] })
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    days.push({ day: d, current: true, events: events.filter(e => e.date === dateStr) })
  }
  return days
}

function getWeekDays(year: number, month: number, day: number, events: ScheduleEvent[]) {
  const date = new Date(year, month, day)
  const dayOfWeek = date.getDay()
  const start = new Date(date)
  start.setDate(date.getDate() - dayOfWeek)
  const days: { date: Date; dateStr: string; events: ScheduleEvent[] }[] = []
  for (let i = 0; i < 7; i++) {
    const d = new Date(start)
    d.setDate(start.getDate() + i)
    const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    days.push({ date: d, dateStr: ds, events: events.filter(e => e.date === ds) })
  }
  return days
}

export default function SchedulePanel() {
  const now = new Date()
  const [year, setYear] = useState(now.getFullYear())
  const [month, setMonth] = useState(now.getMonth())
  const [day, setDay] = useState(now.getDate())
  const [view, setView] = useState<ViewMode>('month')
  const [showAdd, setShowAdd] = useState(false)
  const [events, setEvents] = useState<ScheduleEvent[]>([])
  const [editingEvent, setEditingEvent] = useState<ScheduleEvent | null>(null)
  const [eventTitle, setEventTitle] = useState('')
  const [eventDate, setEventDate] = useState('')
  const [eventTime, setEventTime] = useState('')
  const [eventLocation, setEventLocation] = useState('')
  const [eventDescription, setEventDescription] = useState('')
  const [eventReminder, setEventReminder] = useState<number>(15)

  // ── A8-S3 日程邀请 RSVP ──────────────────────────────────────
  const myId = useAuthStore((s) => s.user?.id)
  const members = usePresenceStore((s) => s.members)
  const fetchMembers = usePresenceStore((s) => s.fetchMembers)
  const invitesByEvent = useScheduleStore((s) => s.invitesByEvent)
  const fetchEventInvites = useScheduleStore((s) => s.fetchEventInvites)
  const respondInvite = useScheduleStore((s) => s.respondInvite)
  const [detailEvent, setDetailEvent] = useState<ScheduleEvent | null>(null)
  const [inviteSearch, setInviteSearch] = useState('')
  const [selectedInvitees, setSelectedInvitees] = useState<string[]>([])
  const [responding, setResponding] = useState(false)
  const { addToast } = useUIStore()

  // 今天日期字符串（YYYY-MM-DD），用于日历今天高亮判定
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`

  const refreshEvents = () => {
    getScheduleEvents().then(res => {
      if (res.data) setEvents(res.data)
    })
  }

  useEffect(() => {
    refreshEvents()
    // N11: 订阅服务端 schedule_event_created/updated/deleted 广播（App.tsx 转发为 schedule:event），
    // 其他人增删改日程时本面板实时刷新（拉一次列表覆盖增量与跨视图两种情况）
    const onScheduleEvent = () => { refreshEvents() }
    window.addEventListener('schedule:event', onScheduleEvent)
    return () => window.removeEventListener('schedule:event', onScheduleEvent)
  }, [])

  // A8-S3：列表中带邀请的事件懒拉取 invites（store 内按 eventId 缓存 + 去重），
  // 用于「待应答」角标；旧服务端无该接口时静默失败，无角标、行为同旧版。
  useEffect(() => {
    events.forEach((e) => {
      if (Array.isArray(e.inviteeIds) && e.inviteeIds.length > 0) {
        fetchEventInvites(e.id)
      }
    })
  }, [events, fetchEventInvites])

  // 本人是否为该事件的待应答受邀人（创建者视角不产生行动项，角标按受邀人口径计算）
  const isMyPending = useCallback((eventId: string): boolean => {
    if (!myId) return false
    const invites = invitesByEvent[eventId]
    return !!invites?.some((i) => i.userId === myId && i.status === 'pending')
  }, [myId, invitesByEvent])

  const totalPending = events.filter((e) => isMyPending(e.id)).length
  // 「即将到来」：本人待应答的事件置顶（稳定排序，其余保持原顺序）
  const upcomingEvents = [...events].sort(
    (a, b) => (isMyPending(b.id) ? 1 : 0) - (isMyPending(a.id) ? 1 : 0),
  )

  // 打开事件详情：懒加载该事件 invites（force 越过 TTL 缓存，拿最新应答状态）。
  // 无邀请的旧事件不发起请求（旧事件行为完全不变）。
  const openDetail = useCallback((e: ScheduleEvent) => {
    setDetailEvent(e)
    if (Array.isArray(e.inviteeIds) && e.inviteeIds.length > 0) {
      fetchEventInvites(e.id, { force: true })
    }
  }, [fetchEventInvites])

  // 删除事件：日视图与「即将到来」列表共用（U20：原生 confirm → 应用内确认对话框）
  const handleDeleteEvent = async (e: ScheduleEvent) => {
    const ok = await confirmDialog({
      title: '删除事件',
      message: `确定删除 "${e.title}"?`,
      confirmText: '删除',
      danger: true,
    })
    if (!ok) return
    try {
      await deleteScheduleEvent(e.id)
      refreshEvents()
    } catch (err: any) {
      addToast({ type: 'error', title: '删除失败', content: err?.message || '未知错误', duration: 5000 })
    }
  }

  // 应答：PUT 成功后 scheduleStore 已本地即时更新（他端靠广播同步）
  const handleRespond = async (status: 'accepted' | 'declined') => {
    if (!detailEvent || !myId) return
    setResponding(true)
    try {
      await respondInvite(detailEvent.id, status, myId)
    } catch (err: any) {
      addToast({ type: 'error', title: '操作失败', content: err?.message || '未知错误', duration: 5000 })
    } finally {
      setResponding(false)
    }
  }

  // 邀请成员多选（仅创建模式；上限 50 与服务端一致；成员列表复用 presenceStore.members）
  const memberOptions = members
    .filter((m: any) => m.userId && m.userId !== myId)
    .filter((m: any) => {
      const q = inviteSearch.trim().toLowerCase()
      // U-new-1：搜索域同时含 displayName 与 username（displayName 才是用户可见名）
      return !q || (m.username || '').toLowerCase().includes(q) || (m.displayName || '').toLowerCase().includes(q)
    })
  const toggleInvitee = (userId: string) => {
    // 上限提示放在 setState 之前：updater 必须是纯函数，toast 副作用不能进 updater
    if (!selectedInvitees.includes(userId) && selectedInvitees.length >= 50) {
      addToast({ type: 'warning', title: '最多邀请 50 人', duration: 4000 })
      return
    }
    setSelectedInvitees((prev) => {
      if (prev.includes(userId)) return prev.filter((u) => u !== userId)
      return [...prev, userId]
    })
  }
  const openCreateModal = () => {
    setEditingEvent(null)
    setEventTitle(''); setEventDate(''); setEventTime(''); setEventLocation(''); setEventDescription(''); setEventReminder(15)
    setSelectedInvitees([]); setInviteSearch('')
    fetchMembers?.()
    setShowAdd(true)
  }

  const calendar = getCalendarDays(year, month, events)
  const weekDays = getWeekDays(year, month, day, events)
  const monthLabel = `${year}年 ${month + 1}月`
  const weekLabel = `${weekDays[0].dateStr.slice(5)} ~ ${weekDays[6].dateStr.slice(5)}`
  const dayLabel = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`

  const prev = () => {
    if (view === 'month') {
      if (month === 0) { setMonth(11); setYear(y => y - 1) } else setMonth(m => m - 1)
    } else if (view === 'week') {
      const d = new Date(year, month, day - 7)
      setYear(d.getFullYear()); setMonth(d.getMonth()); setDay(d.getDate())
    } else {
      const d = new Date(year, month, day - 1)
      setYear(d.getFullYear()); setMonth(d.getMonth()); setDay(d.getDate())
    }
  }
  const next = () => {
    if (view === 'month') {
      if (month === 11) { setMonth(0); setYear(y => y + 1) } else setMonth(m => m + 1)
    } else if (view === 'week') {
      const d = new Date(year, month, day + 7)
      setYear(d.getFullYear()); setMonth(d.getMonth()); setDay(d.getDate())
    } else {
      const d = new Date(year, month, day + 1)
      setYear(d.getFullYear()); setMonth(d.getMonth()); setDay(d.getDate())
    }
  }

  const label = view === 'month' ? monthLabel : view === 'week' ? weekLabel : dayLabel

  return (
    <div className="feature-panel">
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16, flexWrap: 'wrap', gap: 12 }}>
        <h2 style={{ fontSize: 18 }}>共享日程</h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {/* View Switcher */}
          <div style={{
            display: 'flex', background: 'var(--bg-secondary)', border: '1px solid var(--border)',
            borderRadius: 'var(--radius)', overflow: 'hidden',
          }}>
            {[
              { id: 'month' as ViewMode, icon: <LayoutGrid size={14} />, label: '月' },
              { id: 'week' as ViewMode, icon: <CalendarIcon size={14} />, label: '周' },
              { id: 'day' as ViewMode, icon: <Sun size={14} />, label: '日' },
            ].map(v => (
              <button
                key={v.id}
                onClick={() => setView(v.id)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 4,
                  padding: '6px 14px', fontSize: 13, border: 'none',
                  background: view === v.id ? 'var(--accent)' : 'transparent',
                  color: view === v.id ? '#fff' : 'var(--text-secondary)',
                  cursor: 'pointer', transition: '0.2s',
                }}
              >
                {v.icon}{v.label}
              </button>
            ))}
          </div>
          <button className="track-btn" onClick={openCreateModal}><Plus size={14} /> 新建事件</button>
        </div>
      </div>

      {/* Date Navigation */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button className="icon-btn" onClick={prev}><ChevronLeft size={16} /></button>
          <span style={{ fontSize: 16, fontWeight: 600, minWidth: 160, textAlign: 'center' }}>{label}</span>
          <button className="icon-btn" onClick={next}><ChevronRight size={16} /></button>
        </div>
      </div>

      {/* Month View */}
      {view === 'month' && (
        <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)' }}>
            {DAYS.map(d => (
              <div key={d} style={{ padding: '10px', textAlign: 'center', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', borderBottom: '1px solid var(--border)' }}>{d}</div>
            ))}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)' }}>
            {calendar.map((cell, i) => {
              const cellDateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(cell.day).padStart(2, '0')}`
              const cellPending = cell.events.filter((e) => isMyPending(e.id)).length
              return (
                <div key={i} style={{
                  minHeight: 90, padding: 6, borderRight: '1px solid var(--border)', borderBottom: '1px solid var(--border)',
                  background: cell.current ? 'transparent' : 'rgba(0,0,0,0.03)',
                }}>
                  {cell.day > 0 && (
                    <>
                      <div style={{
                        fontSize: 13, fontWeight: 500,
                        color: cellDateStr === todayStr ? 'var(--accent)' : 'var(--text-primary)',
                        marginBottom: 4,
                        display: 'flex', alignItems: 'center', gap: 4,
                      }}>
                        {cell.day}
                        {cellPending > 0 && (
                          <span
                            data-testid={`cal-pending-${cellDateStr}`}
                            style={{
                              fontSize: 10, lineHeight: '14px', padding: '0 5px', borderRadius: 7,
                              background: 'var(--accent)', color: '#fff', fontWeight: 600,
                            }}
                          >⏳{cellPending}</span>
                        )}
                      </div>
                      {cell.events.map(e => (
                        <div key={e.id} onClick={() => openDetail(e)} style={{
                          fontSize: 11, padding: '2px 6px', borderRadius: 4, background: 'var(--accent-soft)', color: 'var(--accent)',
                          marginBottom: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', cursor: 'pointer',
                        }} title={e.title}>
                          {e.reminderMinutes ? <Bell size={10} style={{ verticalAlign: 'middle', marginRight: 3 }} /> : null}{e.time} {e.title}
                        </div>
                      ))}
                    </>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Week View */}
      {view === 'week' && (
        <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)' }}>
            {weekDays.map((wd, i) => (
              <div key={i} style={{
                padding: '12px 8px', textAlign: 'center', fontSize: 13, fontWeight: 600,
                color: wd.dateStr === todayStr ? 'var(--accent)' : 'var(--text-secondary)',
                borderBottom: '1px solid var(--border)', borderRight: i < 6 ? '1px solid var(--border)' : 'none',
                background: wd.dateStr === todayStr ? 'var(--accent-soft)' : 'transparent',
                cursor: 'pointer',
              }} onClick={() => { setDay(wd.date.getDate()); setMonth(wd.date.getMonth()); setYear(wd.date.getFullYear()) }}>
                <div>{DAYS[i]}</div>
                <div style={{ fontSize: 18, marginTop: 4 }}>{wd.date.getDate()}</div>
              </div>
            ))}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', minHeight: 300 }}>
            {weekDays.map((wd, i) => (
              <div key={i} style={{
                padding: 8, borderRight: i < 6 ? '1px solid var(--border)' : 'none',
                minHeight: 300,
              }}>
                {wd.events.map(e => (
                  <div key={e.id} onClick={() => openDetail(e)} style={{
                    fontSize: 12, padding: '6px 8px', borderRadius: 6,
                    background: 'var(--accent-soft)', color: 'var(--accent)',
                    marginBottom: 6, cursor: 'pointer',
                  }}>
                    <div style={{ fontWeight: 500 }}>{e.reminderMinutes ? <Bell size={10} style={{ verticalAlign: 'middle', marginRight: 3 }} /> : null}{e.time}</div>
                    <div style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{e.title}</div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Day View */}
      {view === 'day' && (
        <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
          <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border)', fontSize: 18, fontWeight: 600, color: 'var(--text-primary)' }}>
            {dayLabel} {DAYS[new Date(year, month, day).getDay()]}
          </div>
          <div style={{ padding: 16 }}>
            {events.filter(e => e.date === dayLabel).length === 0 && (
              <div style={{ textAlign: 'center', padding: 40, color: 'var(--text-secondary)' }}>今日无日程</div>
            )}
            {events.filter(e => e.date === dayLabel).map(e => (
              <div key={e.id} style={{
                display: 'flex', alignItems: 'flex-start', gap: 16, padding: '14px 16px',
                background: 'var(--bg-primary)', borderRadius: 'var(--radius)',
                border: '1px solid var(--border)', marginBottom: 10,
              }}>
                <div style={{
                  width: 56, height: 56, borderRadius: 'var(--radius)',
                  background: 'var(--accent-soft)', display: 'flex', flexDirection: 'column',
                  alignItems: 'center', justifyContent: 'center', color: 'var(--accent)',
                  fontSize: 12, fontWeight: 600, flexShrink: 0,
                }}>
                  <div>{e.time}</div>
                </div>
                <div style={{ flex: 1, cursor: 'pointer' }} onClick={() => openDetail(e)}>
                  <div style={{ fontSize: 15, fontWeight: 500, color: 'var(--text-primary)', marginBottom: 6 }}>{e.reminderMinutes ? <Bell size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} /> : null}{e.title}</div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                    {e.location && <span><MapPin size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />{e.location}</span>}
                    <span><User size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />{e.creator}</span>
                    {e.description && <span><List size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />{e.description}</span>}
                  </div>
                </div>
                <button className="icon-btn" aria-label="编辑事件" onClick={() => {
                  setEditingEvent(e)
                  setEventTitle(e.title)
                  setEventDate(e.date)
                  setEventTime(e.time)
                  setEventLocation(e.location || '')
                  setEventDescription(e.description || '')
                  setEventReminder((e as any).reminderMinutes ?? 15)
                  setShowAdd(true)
                }}><Plus size={14} /></button>
                <button className="icon-btn" aria-label="删除事件" onClick={() => handleDeleteEvent(e)}><Trash2 size={14} /></button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Upcoming Events */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '20px 0 12px' }}>
        <h3 style={{ fontSize: 14, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: 0.5 }}>即将到来</h3>
        {totalPending > 0 && (
          <span
            data-testid="pending-badge"
            style={{
              fontSize: 11, padding: '2px 8px', borderRadius: 10,
              background: 'var(--accent)', color: '#fff', fontWeight: 600,
            }}
          >⏳ {totalPending} 个待应答</span>
        )}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {upcomingEvents.map(e => (
          <div key={e.id} style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: 12, display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{ width: 48, height: 48, borderRadius: 'var(--radius)', background: 'var(--accent-soft)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: 'var(--accent)', fontSize: 12, fontWeight: 600 }}>
              <div>{e.date.slice(5)}</div>
            </div>
            <div style={{ flex: 1, cursor: 'pointer' }} onClick={() => openDetail(e)}>
              <div style={{ fontSize: 14, fontWeight: 500, color: 'var(--text-primary)' }}>
                {e.reminderMinutes ? <Bell size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} /> : null}{e.title}
                {isMyPending(e.id) && (
                  <span
                    data-testid={`upcoming-pending-${e.id}`}
                    style={{
                      fontSize: 10, padding: '1px 6px', borderRadius: 8, marginLeft: 6,
                      background: 'var(--accent)', color: '#fff', fontWeight: 600, verticalAlign: 'middle',
                    }}
                  >待应答</span>
                )}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', gap: 12, marginTop: 4, flexWrap: 'wrap' }}>
                <span><Clock size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />{e.time}</span>
                {e.location && <span><MapPin size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />{e.location}</span>}
                <span><User size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />{e.creator}</span>
              </div>
            </div>
            <button className="icon-btn" aria-label="编辑事件" onClick={() => {
              setEditingEvent(e)
              setEventTitle(e.title)
              setEventDate(e.date)
              setEventTime(e.time)
              setEventLocation(e.location || '')
              setEventDescription(e.description || '')
              setEventReminder((e as any).reminderMinutes ?? 15)
              setShowAdd(true)
            }}><Plus size={14} /></button>
            <button className="icon-btn" aria-label="删除事件" onClick={() => handleDeleteEvent(e)}><Trash2 size={14} /></button>
          </div>
        ))}
      </div>

      {/* Add Event Modal */}
      {showAdd && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200,
        }} onClick={() => setShowAdd(false)}>
          <div style={{
            background: 'var(--bg-primary)', borderRadius: 'var(--radius)',
            width: 480, maxWidth: '90vw', maxHeight: '90vh', overflow: 'auto',
            boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
          }} onClick={e => e.stopPropagation()}>
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '16px 20px', borderBottom: '1px solid var(--border)',
            }}>
              <h3 style={{ fontSize: 16, fontWeight: 600 }}>{editingEvent ? '编辑事件' : '新建事件'}</h3>
              <button className="icon-btn" onClick={() => { setShowAdd(false); setEditingEvent(null) }}><X size={18} /></button>
            </div>
            <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div>
                <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>事件标题</label>
                <input className="auth-input" placeholder="输入事件标题" style={{ margin: 0 }} value={eventTitle} onChange={e => setEventTitle(e.target.value)} />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div>
                  <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>日期</label>
                  <input className="auth-input" type="date" style={{ margin: 0 }} value={eventDate} onChange={e => setEventDate(e.target.value)} />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>时间</label>
                  <input className="auth-input" type="time" style={{ margin: 0 }} value={eventTime} onChange={e => setEventTime(e.target.value)} />
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div>
                  <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>提醒</label>
                  <select
                    className="auth-input"
                    style={{ margin: 0, width: '100%' }}
                    value={eventReminder === -1 ? -1 : [0, 1, 5, 15, 30, 60].includes(eventReminder) ? eventReminder : -1}
                    onChange={(e) => {
                      const v = Number(e.target.value)
                      if (v === -1) setEventReminder(eventReminder > 60 || ![0, 1, 5, 15, 30, 60].includes(eventReminder) ? eventReminder : 120)
                      else setEventReminder(v)
                    }}
                  >
                    <option value={0}>不提醒</option>
                    <option value={1}>开始时</option>
                    <option value={5}>5 分钟前</option>
                    <option value={15}>15 分钟前</option>
                    <option value={30}>30 分钟前</option>
                    <option value={60}>1 小时前</option>
                    <option value={-1}>自定义</option>
                  </select>
                </div>
                {([0, 1, 5, 15, 30, 60].includes(eventReminder) === false || eventReminder === -1) && (
                  <div>
                    <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>提前分钟数</label>
                    <input className="auth-input" type="number" min={1} max={1440} style={{ margin: 0 }} value={eventReminder <= 0 ? 15 : eventReminder} onChange={(e) => setEventReminder(Math.max(1, Math.min(1440, Number(e.target.value))))} />
                  </div>
                )}
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>地点（可选）</label>
                <input className="auth-input" placeholder="输入地点" style={{ margin: 0 }} value={eventLocation} onChange={e => setEventLocation(e.target.value)} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>说明（可选）</label>
                <textarea className="auth-input" placeholder="输入说明" style={{ margin: 0, minHeight: 80, resize: 'vertical' }} value={eventDescription} onChange={e => setEventDescription(e.target.value)} />
              </div>
              {/* A8-S3：邀请成员多选（仅创建模式；一期编辑不支持增删受邀人，服务端明确不做 → 编辑弹窗隐藏该区） */}
              {!editingEvent && (
                <div data-testid="invite-picker">
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
                    <Users size={12} />邀请成员（可选，最多 50 人）
                  </label>
                  {selectedInvitees.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }} data-testid="invite-chips">
                      {selectedInvitees.map((uid) => {
                        const m = members.find((mm: any) => mm.userId === uid)
                        return (
                          <span key={uid} style={{
                            display: 'inline-flex', alignItems: 'center', gap: 4,
                            fontSize: 12, padding: '2px 8px', borderRadius: 10,
                            background: 'var(--accent-soft)', color: 'var(--accent)',
                          }}>
                            {m?.username || uid}
                            <button
                              data-testid={`invite-chip-remove-${uid}`}
                              onClick={() => toggleInvitee(uid)}
                              style={{ border: 'none', background: 'transparent', color: 'var(--accent)', cursor: 'pointer', padding: 0, display: 'flex', alignItems: 'center' }}
                              aria-label={`移除 ${m?.username || uid}`}
                            ><X size={12} /></button>
                          </span>
                        )
                      })}
                    </div>
                  )}
                  <input
                    className="auth-input"
                    placeholder="搜索成员"
                    data-testid="invite-search"
                    style={{ margin: '0 0 8px' }}
                    value={inviteSearch}
                    onChange={(e) => setInviteSearch(e.target.value)}
                  />
                  <div style={{
                    maxHeight: 160, overflowY: 'auto', border: '1px solid var(--border)',
                    borderRadius: 'var(--radius)',
                  }}>
                    {memberOptions.length === 0 && (
                      <div style={{ padding: 10, fontSize: 12, color: 'var(--text-secondary)', textAlign: 'center' }}>无可邀请的成员</div>
                    )}
                    {memberOptions.map((m: any) => {
                      const picked = selectedInvitees.includes(m.userId)
                      return (
                        <div
                          key={m.userId}
                          data-testid={`invite-option-${m.userId}`}
                          onClick={() => toggleInvitee(m.userId)}
                          style={{
                            display: 'flex', alignItems: 'center', gap: 8,
                            padding: '8px 12px', fontSize: 13, cursor: 'pointer',
                            background: picked ? 'var(--accent-soft)' : 'transparent',
                            color: picked ? 'var(--accent)' : 'var(--text-primary)',
                            borderBottom: '1px solid var(--border)',
                          }}
                        >
                          {picked ? '✓' : '+'} {m.username}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
            <div style={{
              display: 'flex', justifyContent: 'flex-end', gap: 8,
              padding: '12px 20px', borderTop: '1px solid var(--border)',
            }}>
              <button className="track-btn" onClick={() => { setShowAdd(false); setEditingEvent(null) }}>取消</button>
              <button className="auth-btn" style={{ width: 'auto', padding: '8px 24px' }} onClick={async () => {
                // U1/U20：必填校验提示改 toast（warning），不再用原生 alert
                if (!eventTitle.trim() || !eventDate) { addToast({ type: 'warning', title: '请输入标题和日期', duration: 4000 }); return }
                const startTimeStr = eventDate + (eventTime ? 'T' + eventTime + ':00Z' : 'T00:00:00Z')
                // N5: location 显式传空串（而非 undefined），保证后端能区分「清空地点」与「未传」；
                // A8-S3: inviteeIds 仅创建模式透传（编辑不支持修改邀请）
                const payload = {
                  title: eventTitle.trim(), description: eventDescription, location: eventLocation,
                  startTime: startTimeStr, endTime: undefined as string | undefined, allDay: !eventTime, reminderMinutes: eventReminder,
                  ...(editingEvent ? {} : (selectedInvitees.length > 0 ? { inviteeIds: selectedInvitees } : {})),
                }
                try {
                  if (editingEvent) {
                    await updateScheduleEvent(editingEvent.id, payload)
                  } else {
                    await createScheduleEvent(payload)
                  }
                  setShowAdd(false)
                  setEditingEvent(null)
                  setEventTitle(''); setEventDate(''); setEventTime(''); setEventLocation(''); setEventDescription(''); setEventReminder(15)
                  setSelectedInvitees([])
                  refreshEvents()
                } catch (err: any) { addToast({ type: 'error', title: '保存失败', content: err?.message || '未知错误', duration: 5000 }) }
              }}>保存</button>
            </div>
          </div>
        </div>
      )}

      {/* Event Detail Modal（A8-S3：受邀人状态卡 + 本人待应答时的接受/拒绝操作） */}
      {detailEvent && (() => {
        const invites = invitesByEvent[detailEvent.id]
        const myInvite = myId ? (invites || []).find((i) => i.userId === myId) : undefined
        return (
          <div style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200,
          }} onClick={() => setDetailEvent(null)}>
            <div data-testid="event-detail-modal" style={{
              background: 'var(--bg-primary)', borderRadius: 'var(--radius)',
              width: 420, maxWidth: '90vw', maxHeight: '90vh', overflow: 'auto',
              boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
            }} onClick={(e) => e.stopPropagation()}>
              <div style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                padding: '16px 20px', borderBottom: '1px solid var(--border)',
              }}>
                <h3 style={{ fontSize: 16, fontWeight: 600 }}>事件详情</h3>
                <button className="icon-btn" onClick={() => setDetailEvent(null)}><X size={18} /></button>
              </div>
              <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ fontSize: 17, fontWeight: 600, color: 'var(--text-primary)' }}>
                  {detailEvent.reminderMinutes ? <Bell size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} /> : null}{detailEvent.title}
                </div>
                <div style={{ fontSize: 13, color: 'var(--text-secondary)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span><Clock size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />{detailEvent.date} {detailEvent.time}</span>
                  {detailEvent.location && <span><MapPin size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />{detailEvent.location}</span>}
                  <span><User size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />创建者：{detailEvent.creator}</span>
                  {detailEvent.description && <span><List size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />{detailEvent.description}</span>}
                </div>
                {/* 受邀人状态卡（✓接受 / ⏳待应答 / ✕拒绝 + 显示名） */}
                {invites && invites.length > 0 && (
                  <div data-testid="invite-status-list" style={{
                    border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: 12,
                    display: 'flex', flexDirection: 'column', gap: 8,
                  }}>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>受邀成员</div>
                    {invites.map((inv) => (
                      <div key={inv.userId} data-testid={`invite-status-${inv.userId}`} style={{
                        display: 'flex', alignItems: 'center', gap: 8, fontSize: 13,
                      }}>
                        <span style={{ width: 16, textAlign: 'center' }}>{inviteStatusMark(inv.status)}</span>
                        <span style={{ color: 'var(--text-primary)' }}>{inv.displayName || inv.userId}</span>
                      </div>
                    ))}
                  </div>
                )}
                {/* 本人待应答时显示接受/拒绝（respondInvite 成功后本地即时更新，按钮随状态消失） */}
                {myInvite && myInvite.status === 'pending' && (
                  <div data-testid="respond-actions" style={{ display: 'flex', gap: 8 }}>
                    <button className="auth-btn" style={{ width: 'auto', flex: 1, padding: '8px 0' }} disabled={responding} onClick={() => handleRespond('accepted')}>✓ 接受</button>
                    <button className="track-btn" style={{ flex: 1 }} disabled={responding} onClick={() => handleRespond('declined')}>✕ 拒绝</button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )
      })()}
    </div>
  )
}
