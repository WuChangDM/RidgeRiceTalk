import { describe, it, expect, beforeEach, vi } from 'vitest'
import { act, render, screen, fireEvent } from '@testing-library/react'
import ConnectionBanner from '@components/ConnectionBanner'
import { useUIStore } from '@stores/ui/uiStore'

// 直接操作真实 uiStore（zustand setState 为浅合并），不 mock —— 本文件验证
// ConnectionBanner 对连接状态机四态的渲染契约与「立即重连」请求的派发。
function resetConn(over: Record<string, unknown> = {}) {
  useUIStore.setState({
    wsStatus: 'connecting',
    wsConnected: false,
    wsReconnecting: false,
    reconnectAttempt: 0,
    everConnected: false,
    reconnectNonce: 0,
    ...over,
  } as any)
}

describe('ConnectionBanner 连接状态横幅（A1）', () => {
  beforeEach(() => resetConn())

  it('启动连接中（everConnected=false）不渲染横幅，避免首连闪横幅', () => {
    render(<ConnectionBanner />)
    expect(screen.queryByTestId('connection-banner')).toBeNull()
  })

  it('在线（online）时不渲染横幅', () => {
    resetConn({ wsStatus: 'online', wsConnected: true, everConnected: true })
    render(<ConnectionBanner />)
    expect(screen.queryByTestId('connection-banner')).toBeNull()
  })

  it('reconnecting：黄色横幅，文案含「第 N 次」与「立即重连」按钮（持续 3s 后显示，NJ-25 防闪烁）', () => {
    vi.useFakeTimers()
    resetConn({ wsStatus: 'reconnecting', wsReconnecting: true, everConnected: true, reconnectAttempt: 3 })
    render(<ConnectionBanner />)
    expect(screen.queryByTestId('connection-banner')).toBeNull()
    act(() => { vi.advanceTimersByTime(3000) })
    const banner = screen.getByTestId('connection-banner')
    expect(banner.getAttribute('class')).toContain('conn-banner-reconnecting')
    expect(banner.textContent).toContain('连接已断开')
    expect(banner.textContent).toContain('第 3 次')
    expect(screen.getByRole('button', { name: '立即重连' })).toBeTruthy()
  })

  it('offline：红色横幅，提示可能无法送达与「重试」按钮', () => {
    resetConn({ wsStatus: 'offline', wsReconnecting: true, everConnected: true, reconnectAttempt: 6 })
    render(<ConnectionBanner />)
    const banner = screen.getByTestId('connection-banner')
    expect(banner.getAttribute('class')).toContain('conn-banner-offline')
    expect(banner.textContent).toContain('无法连接到服务器')
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy()
  })

  it('点击「立即重连」→ reconnectNonce 自增（App 层监听后重置退避立即拨号）', async () => {
    vi.useFakeTimers()
    resetConn({ wsStatus: 'reconnecting', everConnected: true, reconnectAttempt: 2 })
    render(<ConnectionBanner />)
    act(() => { vi.advanceTimersByTime(3000) })
    fireEvent.click(screen.getByRole('button', { name: '立即重连' }))
    expect(useUIStore.getState().reconnectNonce).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: '立即重连' }))
    expect(useUIStore.getState().reconnectNonce).toBe(2)
  })

  it('点击「重试」（offline 态）同样派发立即重连请求', () => {
    resetConn({ wsStatus: 'offline', everConnected: true, reconnectAttempt: 6 })
    render(<ConnectionBanner />)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(useUIStore.getState().reconnectNonce).toBe(1)
  })
})
