import { apiPost } from '@shared/api-core'
import type { Message } from '@stores/types'

/**
 * 消息转发（一期）：把一条已有消息（文本 + 附件）复制发送到目标文字频道。
 *
 * 契约（服务端 POST /channels/:id/messages 一期扩展字段）：
 * - forwardFrom：转发来源作者显示名快照（服务端校验 ≤64 字符，仅展示、不联动、无引用）；
 *   再转发时以最近一次源消息的作者为准（一期不保留转发链）。
 * - attachmentIds：源消息附件 ID 列表。服务端按「附件引用复制」处理——为每条源附件
 *   新建 MessageAttachment 行并指向同一 CloudFileID，物理文件零拷贝，无需重新上传。
 *   （旧版服务端无此字段时会忽略未知字段 → 附件不会被复制；仅文本部分生效。）
 *
 * 注意：source 为本地 pending/failed 条目（无服务端附件 ID）时不应调用，调用方已拦截。
 */
export async function forwardMessageToChannel(targetChannelId: string, source: Message): Promise<void> {
  const attachmentIds = (source.attachments || []).map((a) => a.id).filter(Boolean)
  await apiPost<{ code: string; data: unknown }>(`/api/channels/${targetChannelId}/messages`, {
    content: source.content || '',
    // 生成 clientMessageId 让服务端幂等性检查生效（与普通发送口径一致）
    clientMessageId: `cm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    forwardFrom: source.displayName || source.username || '未知用户',
    attachmentIds,
  })
}
