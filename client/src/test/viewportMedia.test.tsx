import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, act, cleanup } from '@testing-library/react'
import { ViewportGifImage, isAnimatedImageName } from '@lib/viewportMedia'
import { MessageBody, setEmojiRenderBridge, type EmojiRenderBridge } from '@lib/markdown'

/**
 * B7 二期候选提前（M1 顺手批）：GIF 视口外暂停。
 *
 * 消息列表滚出视口的动画图（.gif 附件 / 自定义 GIF 表情）持续解码动画帧白耗 CPU。
 * 实现：IntersectionObserver 门控 img 挂载——视口外卸载 img（浏览器即停帧），
 * 等尺寸占位保布局；回视口恢复。blob 鉴权通道（fetchEmojiBlob→objectURL）不动。
 *
 * 测试环境：happy-dom 无真实交叉观察，mock IntersectionObserver 捕获实例后手动
 * 派发 entries 驱动视口进出；img 渲染尺寸以 defineProperty 桩 offsetWidth/Height。
 */

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = []
  callback: IntersectionObserverCallback
  observe = vi.fn()
  disconnect = vi.fn()
  unobserve = vi.fn()
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback
    MockIntersectionObserver.instances.push(this)
  }
  /** 手动派发一次视口变化（取最后一个实例：单组件渲染只有一个观察者） */
  simulate(isIntersecting: boolean) {
    act(() => {
      this.callback([{ isIntersecting } as unknown as IntersectionObserverEntry], this as unknown as IntersectionObserver)
    })
  }
}

const lastObserver = () => MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!

describe('isAnimatedImageName（GIF 文件名判定）', () => {
  it('识别 .gif（大小写不敏感），其余扩展名不门控', () => {
    expect(isAnimatedImageName('cat.gif')).toBe(true)
    expect(isAnimatedImageName('CAT.GIF')).toBe(true)
    expect(isAnimatedImageName('photo.png')).toBe(false)
    expect(isAnimatedImageName('clip.mp4')).toBe(false)
    expect(isAnimatedImageName('')).toBe(false)
    // gifish.png 这类「名字含 gif」不算
    expect(isAnimatedImageName('gifish.png')).toBe(false)
  })
})

describe('ViewportGifImage（视口外暂停）', () => {
  beforeEach(() => {
    MockIntersectionObserver.instances = []
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver as unknown as typeof IntersectionObserver)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('视口内正常渲染 img（src 直通，鉴权 blob 通道不受影响）', () => {
    const { container } = render(
      <ViewportGifImage src="blob:mock-cat" alt="cat.gif" style={{ maxWidth: '100%' }} />,
    )
    const img = container.querySelector('img') as HTMLImageElement
    expect(img).toBeTruthy()
    expect(img.getAttribute('src')).toBe('blob:mock-cat')
    expect(container.querySelector('[data-testid="viewport-gif-placeholder"]')).toBeNull()
    // 观察者已挂载
    expect(MockIntersectionObserver.instances).toHaveLength(1)
    expect(lastObserver().observe).toHaveBeenCalled()
  })

  it('滚出视口：img 卸载（停止动画帧解码），渲染等尺寸占位；回视口恢复 img', () => {
    const { container } = render(
      <ViewportGifImage src="blob:mock-cat" alt="cat.gif" style={{ maxWidth: '100%' }} />,
    )
    // 记录渲染尺寸（真实浏览器由布局给出；测试环境以桩模拟 onLoad 时刻的实测框）
    const img = container.querySelector('img') as HTMLImageElement
    Object.defineProperty(img, 'offsetWidth', { value: 320, configurable: true })
    Object.defineProperty(img, 'offsetHeight', { value: 180, configurable: true })
    fireEvent.load(img)

    lastObserver().simulate(false)
    expect(container.querySelector('img')).toBeNull()
    const ph = container.querySelector('[data-testid="viewport-gif-placeholder"]') as HTMLElement
    expect(ph).toBeTruthy()
    expect(ph.getAttribute('style')).toContain('width: 320px')
    expect(ph.getAttribute('style')).toContain('height: 180px')

    lastObserver().simulate(true)
    expect((container.querySelector('img') as HTMLImageElement).getAttribute('src')).toBe('blob:mock-cat')
    expect(container.querySelector('[data-testid="viewport-gif-placeholder"]')).toBeNull()
  })

  it('尺寸未知（未加载完就滚出视口）：保持挂载不暂停（宁可播放也不跳布局）', () => {
    const { container } = render(
      <ViewportGifImage src="blob:mock-cat" alt="cat.gif" />,
    )
    lastObserver().simulate(false)
    // 未 onLoad 记录尺寸 → 不卸载，img 仍在（无占位）
    expect((container.querySelector('img') as HTMLImageElement).getAttribute('src')).toBe('blob:mock-cat')
    expect(container.querySelector('[data-testid="viewport-gif-placeholder"]')).toBeNull()
  })

  it('环境无 IntersectionObserver：降级为常挂载（行为同旧版，不报错）', () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const { container } = render(
      <ViewportGifImage src="blob:mock-cat" alt="cat.gif" />,
    )
    expect(container.querySelector('img')).toBeTruthy()
  })
})

describe('自定义表情行内图视口门控（ServerEmojiImg × MessageBody）', () => {
  const bridge: EmojiRenderBridge = {
    hasName: (n) => n === 'rice_face',
    useEmojiUrl: () => 'blob:mock-emoji',
  }

  beforeEach(() => {
    MockIntersectionObserver.instances = []
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver as unknown as typeof IntersectionObserver)
    setEmojiRenderBridge(bridge)
  })

  afterEach(() => {
    cleanup()
    setEmojiRenderBridge(null)
    vi.unstubAllGlobals()
  })

  it('视口内渲染 img.md-server-emoji；滚出视口回退 :name: 文本占位；回视口恢复', () => {
    const { container } = render(<MessageBody content="看这个 :rice_face:" />)

    expect(container.querySelector('img.md-server-emoji')).toBeTruthy()
    lastObserver().simulate(false)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('.md-emoji-plain')!.textContent).toBe(':rice_face:')

    lastObserver().simulate(true)
    expect((container.querySelector('img.md-server-emoji') as HTMLImageElement).getAttribute('src')).toBe('blob:mock-emoji')
  })
})
