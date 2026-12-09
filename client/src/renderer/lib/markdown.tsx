import React, { useCallback, useMemo } from 'react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { renderMentions } from './mentions'
import { useInViewport } from './viewportMedia'

/**
 * 消息正文 Markdown 渲染统一入口（B2/M13，DES-20261002-01 §4.1）。
 *
 * 渲染管道：
 *   原文 content
 *     │ ① 快检 hasMarkdownFeatures：无任何 markdown/链接特征 → 纯文本零开销直出
 *     │    （纯文本路径下 @提及 走既有 renderMentions，与旧渲染行为一致）
 *     │ ② 提及桥接：`<@user_x>` → `[MENTION](mention://user_x)`（借 markdown 链接语法存活）
 *     │    表情桥接（B7）：`:name:` 命中本空间自定义表情 → `[E:name](emoji://name)`
 *     │    （同一桥接步骤；未命中/未加载原名保留，不误伤普通冒号文本）
 *     ▼
 *   ReactMarkdown（remarkPlugins=[remarkGfm]，**不启用 rehype-raw**：raw HTML 不会被
 *   解析成元素，天然转义，无需 DOMPurify）
 *     │ ③ components 覆盖 a/code/pre/img/table
 *     ▼
 *   a 组件：href 以 mention:// 开头 → @显示名 chip（resolver 查成员表，fallback @未知用户）；
 *           emoji:// 开头 → 本空间自定义表情 <img>（objectURL，行内 20px，title=:name:）；
 *           http/https → 可点链接，点击经主进程 shell.openExternal（协议白名单）；
 *           其余协议（javascript: 等）→ 按纯文本渲染（不产出 href，防 XSS）。
 *
 * 伪造边界（安全设计，勿删）：用户手打 `[x](mention://y)` 会经同一 a 组件渲染成 chip，
 * 但**不会**触发提及通知——服务端 mention 通知只认消息原文中的 `<@...>` token，
 * 桥接仅发生在渲染层、不回写 content，因此无权限升级。emoji:// 同理：伪造链接
 * 最多渲染一张表情图（只读资源，无副作用），消息原文仍是 `[x](emoji://y)`，
 * 搜索/通知/存储不受影响。
 *
 * 一期范围：粗/斜/删/行内代码/围栏代码块（语言标签+复制按钮）/引用块/有序无序列表/
 * 链接/GFM 自动链接/自定义表情（B7）。不支持 raw HTML（转义为文本）、图片语法（附件走
 * 既有链路，img 渲染为 alt 文本）；表格：remark-gfm 无法单独关闭表格解析，覆盖 table
 * 组件以受限样式渲染，精排样式留二期（禁不掉且硬禁会丢消息内容）。
 */

/** 外链打开：Electron 下经主进程 IPC（主进程再校验协议白名单），浏览器环境兜底 window.open */
function openExternal(url: string) {
  const api = (window as any).electronAPI
  if (api?.openExternal) {
    api.openExternal(url)
    return
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

/**
 * markdown 特征快检：不含任何 markdown 触发特征的消息（绝大多数日常短消息）
 * 直接走纯文本渲染，跳过 ReactMarkdown 解析（纯文本零开销直出，§4.1 性能要求）。
 *
 * 特征集（设计 §4.1 字符集 + 必要的精度修正）：
 *   - 行内触发：`*` `` ` `` `~`（强调/代码/删除线）、`[`/`]`（链接）；
 *   - 表情模式：`:name:`（B7 桥接探测，与 EMOJI_TOKEN_RE 同口径 [a-z0-9_] 2-32；
 *     裸 `:` 不触发——「10:30」这类普通冒号文本保持纯文本零开销直出）；
 *   - 行首锚定的块级语法：`> `（引用）、`- `/`+ `（无序列表）、`1. `/`1)`（有序列表）——
 *     不锚定行首会让 "e-mail"、"2026-01-01"、`<@u1>` 提及 token（含 `>`）这类普通内容
 *     误入 markdown 路径；
 *   - `http(s)://`（GFM 自动链接）。
 * 判定口径宁可多进 markdown（输出等价）不可漏（漏了会把语法字符当纯文本直出）。
 */
export function hasMarkdownFeatures(content: string): boolean {
  return /[*`~[\]]|:[a-z0-9_]{2,32}:|(^|\n)> ?|(^|\n)[-+] |\d+[.)] |https?:\/\//.test(content)
}

/** 是否含 @提及 token（`<@user_x>`，与 mentions.tsx 的正则保持同一口径） */
export function hasMentionToken(content: string): boolean {
  return /<@!?[a-zA-Z0-9_]+>/.test(content)
}

/**
 * 提及桥接：`<@user_x>`（含曾用的 `<@!user_x>` 昵称前缀）→ `[MENTION](mention://user_x)`。
 * 桥接产物只进入 markdown 解析器，不回写消息原文（content 存储不变，搜索/通知不受影响）。
 */
export function bridgeMentions(content: string): string {
  return content.replace(/<@!?([a-zA-Z0-9_]+)>/g, '[MENTION](mention://$1)')
}

// ── B7 自定义表情桥接（DES-20261002-01 §4.7） ─────────────────────────
// 渲染依赖（名字集合 + objectURL）由应用层（emojiStore 模块顶层）注入，
// 本文件不直接依赖任何 store——保持纯渲染层可移植性（§7.1）。
export interface EmojiRenderBridge {
  /** name 是否命中本空间自定义表情（store 未加载/未命中 → false，原文保留） */
  hasName: (name: string) => boolean
  /**
   * React hook：name → objectURL（blob 未就绪返回 undefined，就绪后响应式更新；
   * 实现内部负责触发鉴权拉取）。
   */
  useEmojiUrl: (name: string) => string | undefined
}

let emojiBridge: EmojiRenderBridge | null = null

/** 应用启动时由 emojiStore 模块注入；传 null 可解除（测试隔离用） */
export function setEmojiRenderBridge(bridge: EmojiRenderBridge | null): void {
  emojiBridge = bridge
}

/** 表情名候选：`:name:`，name 与服务端同口径 [a-z0-9_] 2-32（是否真实命中由 bridge.hasName 把关） */
const EMOJI_TOKEN_RE = /:([a-z0-9_]{2,32}):/g

/**
 * 表情桥接：`:name:` 命中本空间自定义表情 → `[E:name](emoji://name)`。
 * 未命中（含 store 未加载完成）原名保留——不误伤「10:30」等普通冒号文本；
 * 与 bridgeMentions 在同一步骤先后执行（同借 markdown 链接语法存活）。
 */
export function bridgeEmojis(content: string): string {
  if (!emojiBridge) return content
  const { hasName } = emojiBridge
  return content.replace(EMOJI_TOKEN_RE, (raw, name: string) =>
    hasName(name) ? `[E:${name}](emoji://${name})` : raw,
  )
}

/** 递归提取 React 子节点的纯文本（用于代码块复制按钮取代码原文） */
function extractText(node: React.ReactNode): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (React.isValidElement(node)) {
    const props = (node.props as { children?: React.ReactNode }) || {}
    return extractText(props.children)
  }
  return ''
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

/** 代码块复制按钮：点击复制 + 短暂「已复制」反馈（无外部状态，组件内自闭环） */
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = React.useState(false)
  const onCopy = useCallback(() => {
    copyText(text).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    })
  }, [text])
  return (
    <button
      type="button"
      className="md-codeblock-copy"
      onClick={onCopy}
      aria-label={copied ? '已复制' : '复制代码'}
    >
      {copied ? '已复制' : '复制'}
    </button>
  )
}

/**
 * URL 白名单变换：react-markdown 的 defaultUrlTransform 只放行 http/https/mailto 等安全协议
 * （javascript: 等会被清空 href），但也会把我们桥接产出的 mention:// 一并清掉——
 * 这里对 mention:// 与 emoji://（B7 自定义表情，渲染为只读 <img>）显式放行，
 * 其余维持默认安全白名单。
 */
function mentionAwareUrlTransform(url: string): string {
  if (url.startsWith('mention://')) return url
  if (url.startsWith('emoji://')) return url
  return defaultUrlTransform(url)
}

/**
 * B7 自定义表情 chip：`:name:` 桥接产物（a 组件 emoji:// 分支）渲染为行内小图。
 * objectURL 未就绪（blob 鉴权拉取中/失败）时降级为 `:name:` 文本占位，不阻塞渲染；
 * 就绪后注入的 useEmojiUrl 响应式更新，img 顶替占位。
 *
 * B7 二期候选提前（M1 顺手批）：GIF 表情在消息列表视口外持续解码播放白耗 CPU——
 * 外层常驻 wrapper（观察目标不能随门控卸载）+ useInViewport 门控：视口外回退为
 * `:name:` 文本占位（与未就绪降级同一 UI），回到视口（rootMargin 120px 提前量）
 * 恢复 img。objectURL 的鉴权 blob 通道与缓存完全不动。
 */
function ServerEmojiImg({ name }: { name: string }) {
  const url = emojiBridge?.useEmojiUrl?.(name)
  const { ref, inView } = useInViewport<HTMLSpanElement>()
  const showImg = !!url && inView
  return (
    <span ref={ref} style={{ display: 'inline-block', lineHeight: 0 }}>
      {showImg ? (
        <img
          className="md-server-emoji"
          src={url}
          alt={`:${name}:`}
          title={`:${name}:`}
          loading="lazy"
        />
      ) : (
        <span className="md-emoji-plain">{`:${name}:`}</span>
      )}
    </span>
  )
}

export interface MessageBodyProps {
  content: string
  /** userID → 当前显示名（presence members 映射），查不到时 chip 显示「未知用户」 */
  mentionResolver?: (userId: string) => string | undefined
}

/**
 * 消息正文渲染组件：快检分流 + 提及桥接 + ReactMarkdown。
 * MessageBubble 侧不再自行判分支，统一走本组件。
 */
export function MessageBody({ content, mentionResolver }: MessageBodyProps) {
  const md = useMemo(() => hasMarkdownFeatures(content), [content])

  const components = useMemo(() => {
    return {
      a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
        const h = href || ''
        // mention:// → @显示名 chip（真提及与手打伪造共用同一渲染，通知边界见文件头注释）
        if (h.startsWith('mention://')) {
          const userId = h.slice('mention://'.length)
          const name = mentionResolver?.(userId)
          return <span className="mention-chip">@{name || '未知用户'}</span>
        }
        // emoji:// → 本空间自定义表情（B7 桥接产物；手打伪造只多渲染一张只读图，无副作用）。
        // 解码必须容错：`[x](emoji://%)` 这类非法百分号序列会让 decodeURIComponent 抛
        // URIError，React 渲染期异常会掀翻整树（白屏）——失败按「未命中表情」降级，
        // 走 ServerEmojiImg 的 `:原名:` 文本占位路径（审核 R-1 崩溃回放）。
        if (h.startsWith('emoji://')) {
          let name = h.slice('emoji://'.length)
          try {
            name = decodeURIComponent(name)
          } catch {
            /* 非法编码序列：保留原名 → 未命中表情 → 文本占位 */
          }
          return <ServerEmojiImg name={name} />
        }
        // 协议白名单：http/https 才渲染为可点链接
        if (/^https?:\/\//i.test(h)) {
          return (
            <a
              className="md-link"
              href={h}
              onClick={(e) => {
                e.preventDefault()
                openExternal(h)
              }}
            >
              {children}
            </a>
          )
        }
        // 非白名单协议（javascript:/data:/file:/mention 外的自定义协议）→ 纯文本，不产出 href
        return <span className="md-plain-link">{children}</span>
      },
      // 围栏代码块：语言标签 + 复制按钮。children 是 <code> 元素，从其 props 取语言与原文
      pre: ({ children }: { children?: React.ReactNode }) => {
        const child = Array.isArray(children) ? children[0] : children
        const props = (React.isValidElement(child) ? child.props : {}) as {
          className?: string
          children?: React.ReactNode
        }
        const lang = /language-(\S+)/.exec(props.className || '')?.[1] || ''
        const text = extractText(props.children)
        return (
          <div className="md-codeblock">
            <div className="md-codeblock-head">
              <span className="md-codeblock-lang">{lang || 'text'}</span>
              <CopyButton text={text} />
            </div>
            <pre>{children}</pre>
          </div>
        )
      },
      // 一期不支持图片语法：渲染为 alt 文本（附件图片走既有 AttachmentRenderer 链路）
      img: ({ alt }: { alt?: string }) => <span className="md-plain-link">🖼 {alt || '图片'}</span>,
      // 表格：受限样式渲染（gfm 无法单独关闭表格解析，硬禁会丢内容；精排二期）
      table: ({ children }: { children?: React.ReactNode }) => (
        <div className="md-table-wrap">
          <table>{children}</table>
        </div>
      ),
    }
  }, [mentionResolver])

  if (!md) {
    // 纯文本直出：有 @提及 走既有 renderMentions（inline 节点数组），否则原文直出
    if (hasMentionToken(content)) {
      return <>{renderMentions(content, mentionResolver)}</>
    }
    return <>{content}</>
  }

  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={components}
        urlTransform={mentionAwareUrlTransform}
      >
        {bridgeEmojis(bridgeMentions(content))}
      </ReactMarkdown>
    </div>
  )
}
