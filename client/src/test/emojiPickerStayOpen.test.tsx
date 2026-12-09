import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { EmojiPickerButton } from '@components/EmojiPickerButton'

/**
 * U17 边界收口（M1 顺手批）：表情面板插入后保持打开。
 *
 * 原行为：点击 emoji/最近使用/服务器表情后 setOpen(false) 关闭面板，连续插入
 * 需反复开面板。现行为：插入后面板保持打开、焦点回流 composer（父级 insertEmoji
 * 的 pendingSelectionRef 机制，本组件不感知），仅 Esc / 再点表情按钮 / 点面板外关闭。
 *
 * 测试环境限制（同 emojiPickerSpike）：emoji-picker-react 表情网格是虚拟滚动，
 * happy-dom 无布局引擎，网格内具体表情按钮不渲染——插入路径用「最近使用」按钮
 * （普通 button，真实可点）验证；服务器表情路径 mock ServerEmojiTab 后用自定义按钮触发。
 */

vi.mock('@stores/emoji/emojiStore', () => ({
  useEmojiStore: { getState: () => ({ ensureFreshEmojis: vi.fn() }) },
}))

vi.mock('@components/ServerEmojiTab', () => ({
  ServerEmojiTab: ({ onPick }: { onPick: (text: string) => void }) => (
    <button type="button" data-testid="mock-server-emoji" onClick={() => onPick(':party_parrot:')}>
      服务器表情
    </button>
  ),
}))

const openPanel = () => {
  fireEvent.click(screen.getByRole('button', { name: '表情' }))
}

describe('EmojiPickerButton 插入后面板保持打开（U17）', () => {
  beforeEach(() => {
    localStorage.setItem('rrt.recentEmoji', JSON.stringify(['😀', '🎉']))
  })

  afterEach(() => {
    cleanup()
    localStorage.removeItem('rrt.recentEmoji')
    localStorage.removeItem('rrt.emojiSkin')
  })

  it('点击最近使用表情：onPick 触发且面板保持打开（aria-expanded 仍为 true，页签仍在文档）', () => {
    const onPick = vi.fn()
    render(<EmojiPickerButton onPick={onPick} />)
    openPanel()

    expect(screen.getByRole('tablist', { name: '表情类型' })).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('插入 😀'))

    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onPick).toHaveBeenCalledWith('😀')
    // 面板保持打开：触发钮 aria-expanded 未翻转，弹层内容（页签）仍在文档中
    expect(screen.getByRole('button', { name: '表情' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('tablist', { name: '表情类型' })).toBeInTheDocument()
  })

  it('连续插入两个表情：面板始终打开，onPick 依次收到两个表情', () => {
    const onPick = vi.fn()
    render(<EmojiPickerButton onPick={onPick} />)
    openPanel()

    fireEvent.click(screen.getByLabelText('插入 😀'))
    fireEvent.click(screen.getByLabelText('插入 🎉'))

    expect(onPick).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: '表情' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText('插入 😀')).toBeInTheDocument()
  })

  it('服务器表情插入后面板同样保持打开', () => {
    const onPick = vi.fn()
    render(<EmojiPickerButton onPick={onPick} />)
    openPanel()

    fireEvent.click(screen.getByRole('tab', { name: '本服务器' }))
    fireEvent.click(screen.getByTestId('mock-server-emoji'))

    expect(onPick).toHaveBeenCalledWith(':party_parrot:')
    expect(screen.getByRole('button', { name: '表情' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('mock-server-emoji')).toBeInTheDocument()
  })

  it('再点表情按钮（触发钮）→ 面板关闭（关闭路径保留）', () => {
    const onPick = vi.fn()
    render(<EmojiPickerButton onPick={onPick} />)
    openPanel()
    expect(screen.getByRole('tablist', { name: '表情类型' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '表情' }))

    expect(screen.getByRole('button', { name: '表情' })).toHaveAttribute('aria-expanded', 'false')
  })
})
