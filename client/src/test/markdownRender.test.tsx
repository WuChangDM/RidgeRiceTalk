import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MessageBody, hasMarkdownFeatures, bridgeMentions, hasMentionToken } from '@lib/markdown'

/**
 * B2/M13 Markdown 渲染（DES-20261002-01 §4.1）：
 * 粗斜删/行内代码/代码块(复制钮)/引用/列表/链接协议白名单/提及桥接/伪造 mention:// 边界/
 * 纯文本快检路径。
 */

const resolver = (id: string) => (id === 'u1' ? '爱丽丝' : undefined)

describe('markdown 特征快检（纯文本零开销直出）', () => {
  it('无特征字符的普通消息不走 markdown（无 .md-body 包裹）', () => {
    const { container } = render(<MessageBody content="今天天气不错" />)
    expect(container.querySelector('.md-body')).toBeNull()
    expect(container.textContent).toBe('今天天气不错')
  })

  it('含任一特征字符（* ` > [ - http）即走 markdown 路径', () => {
    expect(hasMarkdownFeatures('**粗体**')).toBe(true)
    expect(hasMarkdownFeatures('代码 `x`')).toBe(true)
    expect(hasMarkdownFeatures('~~删除~~')).toBe(true)
    expect(hasMarkdownFeatures('看 https://a.com')).toBe(true)
    expect(hasMarkdownFeatures('[链接](https://a.com)')).toBe(true)
    // 行首锚定的块级语法
    expect(hasMarkdownFeatures('> 引用')).toBe(true)
    expect(hasMarkdownFeatures('- 列表项')).toBe(true)
    expect(hasMarkdownFeatures('1. 有序列表')).toBe(true)
    // 行中的 - / > / 1. 不构成 markdown 语法，不触发（保持纯文本零开销直出）
    expect(hasMarkdownFeatures('2026-01-01')).toBe(false)
    expect(hasMarkdownFeatures('e-mail 我')).toBe(false)
    expect(hasMarkdownFeatures('3.14 是圆周率')).toBe(false)
    expect(hasMarkdownFeatures('叫一下 <@u1>')).toBe(false)
    expect(hasMarkdownFeatures('普通中文消息')).toBe(false)
    // 裸 `:` 不触发（审核 R-6：「10:30」保持纯文本零开销直出）；
    // 表情模式 :name:（与 EMOJI_TOKEN_RE 同口径）仍触发。
    // 备注：「10:30:45」中 `:30:` 形似表情 token 会进 markdown 路径——
    // 输出与纯文本等价（未命中表情原名保留），只损失零开销优化，不改变渲染结果。
    expect(hasMarkdownFeatures('10:30 开会')).toBe(false)
    expect(hasMarkdownFeatures(':rrt_test:')).toBe(true)
    expect(hasMarkdownFeatures('看看这个 :rice_face:')).toBe(true)
  })

  it('快检不过但含提及 token → 走既有 renderMentions 纯文本路径', () => {
    const { container } = render(<MessageBody content="叫一下 <@u1>" mentionResolver={resolver} />)
    expect(container.querySelector('.md-body')).toBeNull()
    expect(container.querySelector('.mention-chip')!.textContent).toBe('@爱丽丝')
  })
})

describe('markdown 基础语法', () => {
  it('粗体/斜体/删除线', () => {
    const { container } = render(<MessageBody content="**粗** *斜* ~~删~~" />)
    expect(container.querySelector('strong')!.textContent).toBe('粗')
    expect(container.querySelector('em')!.textContent).toBe('斜')
    expect(container.querySelector('del')!.textContent).toBe('删')
  })

  it('行内代码：带 .md-body 作用域样式路径渲染', () => {
    const { container } = render(<MessageBody content="行内 `code()` 文本" />)
    const code = container.querySelector('.md-body code')
    expect(code).toBeTruthy()
    expect(code!.textContent).toBe('code()')
  })

  it('围栏代码块：语言标签 + 复制按钮，点击复制代码原文', async () => {
    const writeText = vi.fn(() => Promise.resolve())
    // happy-dom 的 navigator.clipboard 是只读 getter，用 defineProperty 注入 mock
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    try {
      const { container } = render(<MessageBody content={'```ts\nconst a = 1\n```'} />)
      expect(container.querySelector('.md-codeblock')!.textContent).toContain('const a = 1')
      const lang = container.querySelector('.md-codeblock-lang')
      expect(lang!.textContent).toBe('ts')
      const btn = container.querySelector('.md-codeblock-copy') as HTMLButtonElement
      expect(btn).toBeTruthy()
      fireEvent.click(btn)
      // fence 原文含块尾换行（复制语义 = 代码块原始内容）
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('const a = 1\n'))
    } finally {
      delete (navigator as any).clipboard
    }
  })

  it('引用块渲染 blockquote', () => {
    const { container } = render(<MessageBody content="> 引用一句" />)
    expect(container.querySelector('blockquote')!.textContent).toContain('引用一句')
  })

  it('有序/无序列表', () => {
    const { container } = render(<MessageBody content={'- 甲\n- 乙'} />)
    expect(container.querySelectorAll('li')).toHaveLength(2)
    const { container: c2 } = render(<MessageBody content={'1. 一\n2. 二'} />)
    expect(c2.querySelector('ol')).toBeTruthy()
    expect(c2.querySelectorAll('li')).toHaveLength(2)
  })
})

describe('链接协议白名单（安全红线）', () => {
  it('http/https 链接可渲染且点击经 electronAPI.openExternal', () => {
    const openExternal = vi.fn(() => Promise.resolve({ ok: true }))
    ;(window as any).electronAPI = { openExternal }
    const { container } = render(<MessageBody content="去 https://example.com 看看" />)
    const a = container.querySelector('a.md-link') as HTMLAnchorElement
    expect(a).toBeTruthy()
    fireEvent.click(a)
    expect(openExternal).toHaveBeenCalledWith('https://example.com')
    delete (window as any).electronAPI
  })

  it('javascript: 协议不成链：不产出 <a href>，按纯文本渲染', () => {
    const { container } = render(<MessageBody content="[点我](javascript:alert(1))" />)
    expect(container.querySelector('a')).toBeNull()
    expect(container.querySelector('.md-plain-link')!.textContent).toBe('点我')
    // 全文档无任何 javascript: href（防 XSS 红线）
    expect(container.innerHTML).not.toContain('javascript:')
  })

  it('raw HTML 不被解析成元素（rehype-raw 未启用）', () => {
    const { container } = render(<MessageBody content='<img src=x onerror="alert(1)">你好' />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('你好')
  })

  it('图片语法不渲染 <img>（附件走既有链路），以占位文本呈现', () => {
    const { container } = render(<MessageBody content="![截图](https://a.com/x.png)" />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('截图')
  })
})

describe('提及桥接（markdown 路径）', () => {
  it('<@user_x> 桥接为 mention:// 链接后渲染 @显示名 chip', () => {
    const { container } = render(<MessageBody content="**hi** <@u1>" mentionResolver={resolver} />)
    expect(container.querySelector('strong')).toBeTruthy() // 走的是 markdown 路径
    const chip = container.querySelector('.mention-chip')!
    expect(chip.textContent).toBe('@爱丽丝')
  })

  it('桥接正则兼容 <@!user_x> 昵称前缀形式，与 mentions.tsx 同口径', () => {
    expect(bridgeMentions('a <@!u1> b')).toBe('a [MENTION](mention://u1) b')
    expect(bridgeMentions('<@u2>')).toBe('[MENTION](mention://u2)')
    expect(hasMentionToken('x <@u1>')).toBe(true)
    expect(hasMentionToken('x @u1')).toBe(false)
  })

  it('伪造边界：手打 [x](mention://y) 只渲染 chip（查不到显示名 → @未知用户），不产出 href', () => {
    // 服务端 mention 通知只认原文 <@...> token；桥接仅发生在渲染层、不回写 content，
    // 因此伪造 mention:// 链接无权限升级——此处验证渲染面行为。
    const { container } = render(<MessageBody content="[伪造](mention://whoami)" mentionResolver={resolver} />)
    const chip = container.querySelector('.mention-chip')!
    expect(chip.textContent).toBe('@未知用户')
    expect(container.querySelector('a')).toBeNull()
  })
})
