import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { ConfirmHost, confirmDialog } from '@components/ui/ConfirmDialog'
import { useUIStore } from '@stores/ui/uiStore'

/**
 * U20：应用内确认对话框（ConfirmHost + confirmDialog Promise 化）。
 * 覆盖：渲染 / Promise resolve（确认）/ reject 路径（取消、Esc）/ danger 变体 /
 * Enter 确认 / 并发排队。
 */
describe('ConfirmDialog / ConfirmHost', () => {
  beforeEach(() => {
    useUIStore.setState({ confirmQueue: [] })
  })

  afterEach(() => {
    cleanup()
    useUIStore.setState({ confirmQueue: [] })
  })

  it('confirmDialog 入队后 ConfirmHost 渲染标题与正文', async () => {
    render(<ConfirmHost />)
    await act(async () => {
      confirmDialog({ title: '删除白板', message: '确定删除吗？' })
    })

    // 标题出现两处（UiDialog 的 aria 隐藏 title + 可见 strong），用 findAllByText 断言
    expect((await screen.findAllByText('删除白板')).length).toBeGreaterThan(0)
    expect(screen.getByText('确定删除吗？')).toBeInTheDocument()
  })

  it('点击确认按钮 → Promise resolve(true) 且队列出队', async () => {
    render(<ConfirmHost />)
    let promise!: Promise<boolean>
    await act(async () => {
      promise = confirmDialog({ title: '确认操作', message: '继续吗？' })
    })

    fireEvent.click(await screen.findByTestId('confirm-dialog-accept'))

    await waitFor(() => expect(useUIStore.getState().confirmQueue).toHaveLength(0))
    await expect(promise).resolves.toBe(true)
  })

  it('点击取消按钮 → Promise resolve(false)', async () => {
    render(<ConfirmHost />)
    let promise!: Promise<boolean>
    await act(async () => {
      promise = confirmDialog({ title: '确认操作', message: '继续吗？' })
    })

    fireEvent.click(await screen.findByRole('button', { name: '取消' }))

    await expect(promise).resolves.toBe(false)
  })

  it('Esc 关闭（Radix onOpenChange false）→ 视为取消 resolve(false)', async () => {
    render(<ConfirmHost />)
    let promise!: Promise<boolean>
    await act(async () => {
      promise = confirmDialog({ title: '确认操作', message: '继续吗？' })
    })

    fireEvent.keyDown(await screen.findByText('继续吗？'), { key: 'Escape' })

    await expect(promise).resolves.toBe(false)
  })

  it('Enter 键确认 → resolve(true)', async () => {
    render(<ConfirmHost />)
    let promise!: Promise<boolean>
    await act(async () => {
      promise = confirmDialog({ title: '确认操作', message: '继续吗？' })
    })

    fireEvent.keyDown(await screen.findByText('继续吗？'), { key: 'Enter' })

    await expect(promise).resolves.toBe(true)
  })

  it('danger 变体：确认按钮应用红色（--error）底色与自定义文案', async () => {
    render(<ConfirmHost />)
    await act(async () => {
      confirmDialog({ title: '删除文件', message: '不可恢复', danger: true, confirmText: '删除' })
    })

    // happy-dom 不解析 CSS 变量值，直接断言内联 style 属性串
    const btn = await screen.findByTestId('confirm-dialog-accept')
    expect(btn.getAttribute('style')).toContain('var(--error)')
    expect(btn.getAttribute('style')).toContain('#fff')
    expect(btn).toHaveTextContent('删除')
  })

  it('非 danger 变体：确认按钮应用主题色（--accent）底色与自定义文案', async () => {
    render(<ConfirmHost />)
    await act(async () => {
      confirmDialog({ title: '恢复版本', message: '恢复到版本 3？', confirmText: '恢复' })
    })

    const btn = await screen.findByTestId('confirm-dialog-accept')
    expect(btn.getAttribute('style')).toContain('var(--accent)')
    expect(btn.getAttribute('style')).not.toContain('var(--error)')
    expect(btn).toHaveTextContent('恢复')
  })

  it('并发调用排队：第二个请求在第一个结算后展示', async () => {
    render(<ConfirmHost />)
    let p1!: Promise<boolean>
    let p2!: Promise<boolean>
    await act(async () => {
      p1 = confirmDialog({ title: '第一个', message: 'm1' })
      p2 = confirmDialog({ title: '第二个', message: 'm2' })
    })

    // 队首是第一个请求
    expect(useUIStore.getState().confirmQueue.map((r) => r.title)).toEqual(['第一个', '第二个'])
    expect(await screen.findByText('m1')).toBeInTheDocument()
    expect(screen.queryByText('m2')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('confirm-dialog-accept'))
    await expect(p1).resolves.toBe(true)

    // 第一个结算后第二个顶上
    expect(await screen.findByText('m2')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await expect(p2).resolves.toBe(false)
  })

  it('resolveConfirm 幂等：已结算的请求重复结算被忽略（Enter 双触发安全）', async () => {
    render(<ConfirmHost />)
    let promise!: Promise<boolean>
    await act(async () => {
      promise = confirmDialog({ title: '确认操作', message: '继续吗？' })
    })

    const head = useUIStore.getState().confirmQueue[0]
    useUIStore.getState().resolveConfirm(head.id, true)
    useUIStore.getState().resolveConfirm(head.id, false) // 重复结算忽略

    await expect(promise).resolves.toBe(true)
  })
})
