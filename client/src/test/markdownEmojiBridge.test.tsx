import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MessageBody, hasMarkdownFeatures, bridgeEmojis, setEmojiRenderBridge, type EmojiRenderBridge } from '@lib/markdown'

/**
 * B7 自定义表情渲染桥接（DES-20261002-01 §4.7）：
 * `:name:` 命中本空间表情 → img（objectURL，title=:name:）；未命中/未加载原名保留；
 * 与提及桥接共存；bridge 未注入降级；伪造 emoji:// 链接不产出 <a href>。
 * markdown.tsx 为纯渲染层：测试经 setEmojiRenderBridge 注入 mock bridge。
 */

const staticBridge = (url: string | undefined, names: string[] = ['rice_face']): EmojiRenderBridge => ({
  hasName: (n) => names.includes(n),
  useEmojiUrl: () => url,
})

const dynamicBridge = (url: string | undefined): EmojiRenderBridge => ({
  hasName: (n) => n === 'rice_face',
  // 模拟真实 useEmojiUrl：未就绪返回 undefined，随后有值（此处用静态二态模拟两帧）
  useEmojiUrl: () => url,
})

beforeEach(() => {
  setEmojiRenderBridge(staticBridge('blob:mock-x'))
})

afterEach(() => {
  // 测试隔离：卸载注入，避免影响其他测试文件（vitest 文件级隔离，防御性兜底）
  setEmojiRenderBridge(null)
})

describe('快检与桥接函数', () => {
  it('hasMarkdownFeatures 补 `:`：含 :name: 的消息进 markdown 路径', () => {
    expect(hasMarkdownFeatures('看看这个 :rice_face:')).toBe(true)
    // 全角冒号（中文冒号）不触发
    expect(hasMarkdownFeatures('提醒：开会')).toBe(false)
  })

  it('bridgeEmojis：命中 → [E:name](emoji://name)；未命中原名保留', () => {
    expect(bridgeEmojis('hi :rice_face:!')).toBe('hi [E:rice_face](emoji://rice_face)!')
    expect(bridgeEmojis('时间 10:30 和 :nope_x: 不动')).toBe('时间 10:30 和 :nope_x: 不动')
  })

  it('bridge 未注入（null）：一律原名保留（emojiStore 未加载降级口径）', () => {
    setEmojiRenderBridge(null)
    expect(bridgeEmojis('hi :rice_face:')).toBe('hi :rice_face:')
  })
})

describe('渲染面（markdown 路径）', () => {
  it('命中表情渲染 <img class=md-server-emoji>（title=:name:，行内 20px 由 CSS 承担）', () => {
    const { container } = render(<MessageBody content="看这个 :rice_face:" />)
    const img = container.querySelector('img.md-server-emoji') as HTMLImageElement
    expect(img).toBeTruthy()
    expect(img.getAttribute('title')).toBe(':rice_face:')
    expect(img.getAttribute('alt')).toBe(':rice_face:')
    expect(img.getAttribute('src')).toBe('blob:mock-x')
    // emoji:// 不产出可点链接（表情不是链接）
    expect(container.querySelector('a')).toBeNull()
  })

  it('未命中表情（含 10:30 类冒号文本）原名保留，不误伤', () => {
    const { container } = render(<MessageBody content="时间 10:30，表情 :nope_x: 不存在" />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('10:30')
    expect(container.textContent).toContain(':nope_x:')
  })

  it('blob 未就绪：降级为 :name: 文本占位（不阻塞渲染，就绪后由响应式更新顶替）', () => {
    setEmojiRenderBridge(dynamicBridge(undefined))
    const { container } = render(<MessageBody content=":rice_face:" />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('.md-emoji-plain')!.textContent).toBe(':rice_face:')
  })

  it('与提及桥接共存：同一消息中 @提及 chip 与表情 img 并存', () => {
    const { container } = render(
      <MessageBody content="**加粗** <@u1> 送你 :rice_face:" mentionResolver={(id) => (id === 'u1' ? '爱丽丝' : undefined)} />,
    )
    expect(container.querySelector('strong')).toBeTruthy() // markdown 路径
    expect(container.querySelector('.mention-chip')!.textContent).toBe('@爱丽丝')
    expect(container.querySelector('img.md-server-emoji')).toBeTruthy()
  })

  it('伪造边界：手打 [x](emoji://y) 只渲染表情/占位文本，不产出 <a href>', () => {
    const { container } = render(<MessageBody content="[点我](emoji://rice_face)" />)
    expect(container.querySelector('a')).toBeNull()
    // 命中名字 → 渲染为只读 img（无副作用）；正文原文不回写
    expect(container.querySelector('img.md-server-emoji')).toBeTruthy()
  })

  it('崩溃回放（审核 R-1）：非法百分号序列不抛 URIError，降级为原名文本占位', () => {
    // 修复前：decodeURIComponent('%') 在 a 组件 emoji:// 分支抛 URIError →
    // React 渲染期异常掀翻整树（全仓无 ErrorBoundary，白屏波及所有查看者）。
    // 注入按名字判定的 bridge（对齐真实 emojiStore.useEmojiUrl 的查表语义）：
    // 降级保留的原名未命中表情 → 文本占位，而非误渲染任意 blob
    setEmojiRenderBridge({
      hasName: (n) => n === 'rice_face',
      useEmojiUrl: (n) => (n === 'rice_face' ? 'blob:mock-x' : undefined),
    })
    for (const payload of ['[x](emoji://%)', '[x](emoji://%zz)']) {
      const { container } = render(<MessageBody content={payload} />)
      // 降级路径：decode 失败保留原名 → 未命中表情 → .md-emoji-plain 文本占位
      expect(container.querySelector('img')).toBeNull()
      expect(container.querySelector('.md-emoji-plain')).toBeTruthy()
      expect(container.textContent).toContain('%')
    }
    // 对照：合法编码仍正常解码命中（不因容错分支受影响）
    const ok = render(<MessageBody content="[x](emoji://rice_face)" />)
    expect(ok.container.querySelector('img.md-server-emoji')).toBeTruthy()
  })

  it('安全回归：emoji:// 放行不影响 javascript: 拦截', () => {
    const { container } = render(<MessageBody content="[x](javascript:alert(1))" />)
    expect(container.querySelector('a')).toBeNull()
    expect(container.innerHTML).not.toContain('javascript:')
  })
})
