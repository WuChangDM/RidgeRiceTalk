import React from 'react'

/**
 * 消息正文 @提及 渲染。
 *
 * 存储格式为 Discord 风格 `<@user_xxx>`（服务端解析并落库），渲染时解析成
 * 高亮的 `@显示名`。显示名通过 resolver 回调解析（userID → 当前显示名），
 * 因此用户改名后历史提及实时显示新名字。无法解析的 ID 显示 `@未知用户`。
 *
 * 用法：
 *   renderMentions(message.content, (id) => memberDisplayNameMap[id])
 * 返回 React 节点数组（inline）。
 */
export function renderMentions(
  content: string,
  resolver?: (userId: string) => string | undefined
): React.ReactNode[] {
  // 匹配 `<@user_xxx>`，支持前缀（`<@!` 曾用于 nickname，宽松兼容）。
  const re = /<@!?([a-zA-Z0-9_]+)>/g
  const nodes: React.ReactNode[] = []
  let lastIndex = 0
  let m: RegExpExecArray | null
  let key = 0

  while ((m = re.exec(content)) !== null) {
    const tokenStart = m.index
    if (tokenStart > lastIndex) {
      nodes.push(content.slice(lastIndex, tokenStart))
    }
    const userId = m[1]
    const name = resolver?.(userId)
    nodes.push(
      <span className="mention-chip" key={key++}>
        @{name || '未知用户'}
      </span>
    )
    lastIndex = re.lastIndex
  }
  if (lastIndex < content.length) {
    nodes.push(content.slice(lastIndex))
  }
  return nodes
}
