import { useState } from 'react'
import { MessageSquare, History } from 'lucide-react'
import type { SharedDocComment, SharedDocVersion } from './sharedDocTypes'
import SharedDocCommentThread from './SharedDocCommentThread'
import CommentInput from './CommentInput'
import SharedDocVersionsPanel from './SharedDocVersionsPanel'

interface SharedDocCommentsPanelProps {
  activeTab: 'comments' | 'versions'
  onTabChange: (tab: 'comments' | 'versions') => void
  comments: SharedDocComment[]
  versions: SharedDocVersion[]
  currentVersion: number
  currentUserId?: string
  isAdmin?: boolean
  /** 是否可编辑（所有者/管理员）；只读时禁用「恢复版本」等写操作 */
  canEdit?: boolean
  onCreateComment: (content: string) => void
  onReply: (parentId: string, content: string) => void
  onEditComment: (commentId: string, content: string) => void
  onDeleteComment: (commentId: string) => void
  onResolveComment: (commentId: string) => void
  onReopenComment: (commentId: string) => void
  onAnchorClick: (anchorText: string) => void
  onRestoreVersion: (versionNo: number) => void
  onViewVersion: (versionNo: number) => void
  onCompareVersions: (a: number, b: number) => void
}

export default function SharedDocCommentsPanel(props: SharedDocCommentsPanelProps) {
  const {
    activeTab, onTabChange,
    comments, versions, currentVersion,
    currentUserId, isAdmin, canEdit = true,
    onCreateComment, onReply, onEditComment, onDeleteComment, onResolveComment, onReopenComment, onAnchorClick,
    onRestoreVersion, onViewVersion, onCompareVersions,
  } = props

  const [showVersions, setShowVersions] = useState(false)

  const sortedComments = [...comments].sort((a, b) => {
    if (a.resolved !== b.resolved) return a.resolved ? 1 : -1
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  })

  return (
    <>
      <div style={{
        width: 320, minWidth: 280, maxWidth: '40vw',
        borderLeft: '1px solid var(--border)', background: 'var(--bg-primary)',
        display: 'flex', flexDirection: 'column', overflow: 'hidden',
      }}
      >
        <div style={{
          display: 'flex', borderBottom: '1px solid var(--border)',
        }}
        >
          <button
            onClick={() => onTabChange('comments')}
            style={{
              flex: 1, padding: '12px 8px', fontSize: 13, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              background: activeTab === 'comments' ? 'var(--bg-secondary)' : 'transparent',
              border: 'none', borderBottom: activeTab === 'comments' ? '2px solid var(--accent)' : '2px solid transparent',
              color: 'var(--text-primary)', cursor: 'pointer',
            }}
          >
            <MessageSquare size={14} /> 评论 {comments.length > 0 && `(${comments.length})`}
          </button>
          <button
            onClick={() => { onTabChange('versions'); setShowVersions(true) }}
            style={{
              flex: 1, padding: '12px 8px', fontSize: 13, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              background: activeTab === 'versions' ? 'var(--bg-secondary)' : 'transparent',
              border: 'none', borderBottom: activeTab === 'versions' ? '2px solid var(--accent)' : '2px solid transparent',
              color: 'var(--text-primary)', cursor: 'pointer',
            }}
          >
            <History size={14} /> 版本历史
          </button>
        </div>

        {activeTab === 'comments' && (
          <div style={{ flex: 1, overflow: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <CommentInput placeholder="添加文档评论..." onSubmit={onCreateComment} />
            {sortedComments.map(c => (
              <SharedDocCommentThread
                key={c.id}
                comment={c}
                currentUserId={currentUserId}
                isAdmin={isAdmin}
                onReply={onReply}
                onEdit={onEditComment}
                onDelete={onDeleteComment}
                onResolve={onResolveComment}
                onReopen={onReopenComment}
                onAnchorClick={onAnchorClick}
              />
            ))}
            {sortedComments.length === 0 && (
              <div style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13, padding: 20 }}>暂无评论，选中文字即可添加</div>
            )}
          </div>
        )}

        {activeTab === 'versions' && !showVersions && (
          <div style={{ flex: 1, overflow: 'auto', padding: 12 }}>
            <button className="track-btn" style={{ width: '100%', marginBottom: 12 }} onClick={() => setShowVersions(true)}>打开版本历史</button>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {versions.slice(0, 5).map(v => (
                <div
                  key={v.id}
                  style={{
                    padding: 10, background: 'var(--bg-secondary)', borderRadius: 'var(--radius)', fontSize: 13,
                    display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 500 }}>版本 {v.versionNo} {v.versionNo === currentVersion && <span style={{ color: 'var(--accent)', fontSize: 11 }}>当前</span>}</div>
                    <div style={{ color: 'var(--text-secondary)', fontSize: 12 }}>{v.editedBy} · {v.createdAt}</div>
                  </div>
                  <button className="track-btn" onClick={() => onViewVersion(v.versionNo)}>查看</button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {showVersions && (
        <SharedDocVersionsPanel
          versions={versions}
          currentVersion={currentVersion}
          onClose={() => setShowVersions(false)}
          onRestore={onRestoreVersion}
          onView={onViewVersion}
          onCompare={onCompareVersions}
          readOnly={!canEdit}
        />
      )}
    </>
  )
}
