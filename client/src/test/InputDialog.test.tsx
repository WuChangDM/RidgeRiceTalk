import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { InputHost, inputDialog } from '@components/ui/InputDialog'
import { useUIStore } from '@stores/ui/uiStore'

/**
 * U20 遗留（M1 顺手批）：应用内输入对话框（InputHost + inputDialog Promise 化），
 * 替代 renderer 内最后两处 window.prompt（白板文字工具 / 新建白板命名）。
 * 覆盖：渲染 / 确认回传输入值 / 取消回传 null / Esc=取消 / Enter=提交 /
 * initialValue 预填 / 空文本提交回传空串（由调用方自行校验）/ 并发排队。
 */
describe('InputDialog / InputHost', () => {
  beforeEach(() => {
    useUIStore.setState({ inputQueue: [] })
  })

  afterEach(() => {
    cleanup()
    useUIStore.setState({ inputQueue: [] })
  })

  it('inputDialog 入队后 InputHost 渲染标题、说明与输入框', async () => {
    render(<InputHost />)
    await act(async () => {
      inputDialog({ title: '新白板名称', message: '给白板起个名字', placeholder: '输入白板名称' })
    })

    expect((await screen.findAllByText('新白板名称')).length).toBeGreaterThan(0)
    expect(screen.getByText('给白板起个名字')).toBeInTheDocument()
    const field = screen.getByTestId('input-dialog-field') as HTMLInputElement
    expect(field).toBeInTheDocument()
    expect(field.placeholder).toBe('输入白板名称')
  })

  it('输入文本后点击确定 → Promise resolve 输入值且队列出队', async () => {
    render(<InputHost />)
    let promise!: Promise<string | null>
    await act(async () => {
      promise = inputDialog({ title: '输入文字' })
    })

    const field = await screen.findByTestId('input-dialog-field')
    fireEvent.change(field, { target: { value: '你好白板' } })
    fireEvent.click(screen.getByTestId('input-dialog-accept'))

    await waitFor(() => expect(useUIStore.getState().inputQueue).toHaveLength(0))
    await expect(promise).resolves.toBe('你好白板')
  })

  it('点击取消 → Promise resolve(null)', async () => {
    render(<InputHost />)
    let promise!: Promise<string | null>
    await act(async () => {
      promise = inputDialog({ title: '输入文字' })
    })

    fireEvent.change(await screen.findByTestId('input-dialog-field'), { target: { value: '不会被提交' } })
    fireEvent.click(await screen.findByRole('button', { name: '取消' }))

    await expect(promise).resolves.toBeNull()
  })

  it('Esc 关闭（Radix onOpenChange false）→ resolve(null)', async () => {
    render(<InputHost />)
    let promise!: Promise<string | null>
    await act(async () => {
      promise = inputDialog({ title: '输入文字' })
    })

    fireEvent.keyDown(await screen.findByTestId('input-dialog-field'), { key: 'Escape' })

    await expect(promise).resolves.toBeNull()
  })

  it('Enter 键提交 → resolve(当前输入值)', async () => {
    render(<InputHost />)
    let promise!: Promise<string | null>
    await act(async () => {
      promise = inputDialog({ title: '新白板名称' })
    })

    const field = await screen.findByTestId('input-dialog-field')
    fireEvent.change(field, { target: { value: '周会白板' } })
    fireEvent.keyDown(field, { key: 'Enter' })

    await expect(promise).resolves.toBe('周会白板')
  })

  it('initialValue 预填输入框（直接确定 → 原值回传）', async () => {
    render(<InputHost />)
    let promise!: Promise<string | null>
    await act(async () => {
      promise = inputDialog({ title: '重命名', initialValue: '旧名称' })
    })

    const field = (await screen.findByTestId('input-dialog-field')) as HTMLInputElement
    expect(field.value).toBe('旧名称')
    fireEvent.click(screen.getByTestId('input-dialog-accept'))

    await expect(promise).resolves.toBe('旧名称')
  })

  it('空文本直接确定 → resolve 空串（trim/校验留给调用方，与 window.prompt 空串语义一致）', async () => {
    render(<InputHost />)
    let promise!: Promise<string | null>
    await act(async () => {
      promise = inputDialog({ title: '输入文字' })
    })

    fireEvent.click(await screen.findByTestId('input-dialog-accept'))

    await expect(promise).resolves.toBe('')
  })

  it('自定义按钮文案与并发排队：第二个请求在第一个结算后展示', async () => {
    render(<InputHost />)
    let p1!: Promise<string | null>
    let p2!: Promise<string | null>
    await act(async () => {
      p1 = inputDialog({ title: '第一个', confirmText: '创建', cancelText: '算了' })
      p2 = inputDialog({ title: '第二个' })
    })

    expect(useUIStore.getState().inputQueue.map((r) => r.title)).toEqual(['第一个', '第二个'])
    // 标题在隐藏 Dialog.Title 与可见 strong 各渲染一份，用 findAllByText 断言
    expect((await screen.findAllByText('第一个')).length).toBeGreaterThan(0)
    expect(screen.queryByText('第二个', { selector: 'strong' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '创建' }))
    await expect(p1).resolves.toBe('')

    expect((await screen.findAllByText('第二个')).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await expect(p2).resolves.toBeNull()
  })

  it('resolveInput 幂等：已结算的请求重复结算被忽略（Enter 双触发安全）', async () => {
    render(<InputHost />)
    let promise!: Promise<string | null>
    await act(async () => {
      promise = inputDialog({ title: '输入文字' })
    })

    const head = useUIStore.getState().inputQueue[0]
    useUIStore.getState().resolveInput(head.id, 'first')
    useUIStore.getState().resolveInput(head.id, null) // 重复结算忽略

    await expect(promise).resolves.toBe('first')
  })
})
