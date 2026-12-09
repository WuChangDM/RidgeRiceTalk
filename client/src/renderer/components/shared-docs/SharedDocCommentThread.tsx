import { useState } from 'react'
import { Check, CheckCheck, RotateCcw, MessageCircle, Trash2, Pencil } from 'lucide-react'
import type { SharedDocComment } from './sharedDocTypes'
import CommentInput from './CommentInput'

interface SharedDocCommentThreadProps {
  comment: SharedDocComment
  currentUserId?: string
  isAdmin?: boolean
  onReply: (parentId: string, content: string) => void
  onEdit: (commentId: string, content: string) => void
  onDelete: (commentId: string) => void
  onResolve: (commentId: string) => void
  onReopen: (commentId: string) => void
  onAnchorClick: (anchorText: string) => void
}

export default function SharedDocCommentThread({
  comment,
  currentUserId,
  isAdmin,
  onReply,
  onEdit,
  onDelete,
  onResolve,
  onReopen,
  onAnchorClick,
}: SharedDocCommentThreadProps) {
  const [replying, setReplying] = useState(false)
  const [editing, setEditing] = useState(false)
  const isAuthor = comment.createdBy === currentUserId
  const canManage = isAuthor || isAdmin

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: 8,
      padding: 12, borderRadius: 'var(--radius)',
      background: comment.resolved ? 'var(--bg-secondary)' : 'rgba(245,158,11,0.08)',
      border: `1px solid ${comment.resolved ? 'var(--border)' : 'rgba(245,158,11,0.3)'}`,
      opacity: comment.resolved ? 0.85 : 1,
    }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ fontWeight: 600, fontSize: 13 }}>{comment.creator || comment.createdBy?.slice(0, 6)}</div>
        <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{comment.createdAt}</div>
      </div>

      {comment.anchorText && (
        <div
          onClick={() => onAnchorClick(comment.anchorText)}
          style={{
            fontSize: 12, padding: '6px 8px', borderRadius: 4,
            background: 'rgba(245,158,11,0.15)', color: 'var(--text-secondary)',
            cursor: 'pointer', borderLeft: '3px solid #f59e0b',
          }}
        >
          {comment.anchorText}
        </div>
      )}

      {editing ? (
        <CommentInput
          defaultValue={comment.content}
          onSubmit={(content) => { onEdit(comment.id, content); setEditing(false) }}
          onCancel={() => setEditing(false)}
          autoFocus
        />
      ) : (
        <div style={{ fontSize: 13, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{comment.content}</div>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {!comment.resolved && (
          <button className="text-btn" onClick={() => setReplying(!replying)}>
            <MessageCircle size={12} /> 回复
          </button>
        )}
        {canManage && !comment.resolved && (
          <button className="text-btn" onClick={() => onResolve(comment.id)}>
            <Check size={12} /> 解决
          </button>
        )}
        {canManage && comment.resolved && (
          <button className="text-btn" onClick={() => onReopen(comment.id)}>
            <RotateCcw size={12} /> 重新打开
          </button>
        )}
        {isAuthor && !editing && (
          <button className="text-btn" onClick={() => setEditing(true)}>
            <Pencil size={12} /> 编辑
          </button>
        )}
        {canManage && (
          <button className="text-btn danger" onClick={() => onDelete(comment.id)}>
            <Trash2 size={12} /> 删除
          </button>
        )}
        {comment.resolved && (
          <span style={{ fontSize: 11, color: '#22c55e', display: 'flex', alignItems: 'center', gap: 4 }}>
            <CheckCheck size={12} /> 已解决
          </span>
        )}
      </div>

      {replying && (
        <div style={{ marginTop: 8 }}>
          <CommentInput
            placeholder="回复评论..."
            onSubmit={(content) => { onReply(comment.id, content); setReplying(false) }}
            onCancel={() => setReplying(false)}
            autoFocus
          />
        </div>
      )}

      {comment.replies && comment.replies.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8, paddingLeft: 12, borderLeft: '2px solid var(--border)' }}>
          {comment.replies.map(reply => (
            <SharedDocCommentThread
              key={reply.id}
              comment={reply}
              currentUserId={currentUserId}
              isAdmin={isAdmin}
              onReply={onReply}
              onEdit={onEdit}
              onDelete={onDelete}
              onResolve={onResolve}
              onReopen={onReopen}
              onAnchorClick={onAnchorClick}
            />
          ))}
        </div>
      )}
    </div>
  )
}
