import { describe, it, expect, vi } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import EmojiPicker from 'emoji-picker-react'

/**
 * emoji-picker-react × React 19 兼容性 spike（DES-20261002-01 §4.4 / 决策①）。
 *
 * 只做冒烟验证、不做正式集成（composer 集成是下一批 B5）：
 *   1. happy-dom 下 <EmojiPicker /> 挂载不抛错、无 React 渲染错误（兼容性核心信号）；
 *   2. 可交互部件（搜索框 / 肤色 / 分类按钮）正常渲染，点击分类不抛错。
 *
 * 已知测试环境限制：表情网格是虚拟滚动（依赖真实布局尺寸），happy-dom 无布局引擎
 * （offsetHeight 恒 0）导致视口内不渲染表情按钮，单测无法点击具体表情触发
 * onEmojiClick——属环境限制而非 React 19 不兼容。该路径由 B5 集成后的真机走查覆盖
 *（B 档验收 §4.6 双开脚本化走查的一部分）。
 */

describe('emoji-picker-react spike（React 19 兼容冒烟）', () => {
  it('挂载不抛错、无 React 渲染错误，根容器与搜索框正常渲染', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { container } = render(<EmojiPicker onEmojiClick={() => {}} />)
      expect(container.querySelector('.EmojiPickerReact')).toBeTruthy()
      // 搜索框（placeholder 文案随环境语言本地化，按结构断言）
      expect(container.querySelector('.epr-search-container input')).toBeTruthy()
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
    }
  })

  it('点击表情分类按钮不抛错（交互路径存活）', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { container } = render(<EmojiPicker onEmojiClick={() => {}} />)
      const catBtn = container.querySelector('button.epr-cat-btn') as HTMLButtonElement | null
      expect(catBtn).toBeTruthy()
      expect(() => fireEvent.click(catBtn!)).not.toThrow()
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
    }
  })
})
