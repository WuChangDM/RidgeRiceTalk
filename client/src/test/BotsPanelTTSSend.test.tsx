import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'

/**
 * NJ-27 回放：音乐播放器 TTS 页签「发送」按钮点击无任何反应（无请求/无 toast/无弹窗）。
 *
 * 根因（真机 CDP 取证）：handleSendTTS 多个前置分支静默失败——
 *   a) hasTtsConsent === null 时 BotsPanel 与 botStore.sendTTS 双双静默 return；
 *   b) confirmDialog 用户点「同意」后 grantTTSConsent 落库失败被 store 静默吞掉
 *      （仅 console.error），hasTtsConsent 保持 false → sendTTS 必然再抛
 *      BOT_TTS_CONSENT_REQUIRED → 再次弹窗 → 用户多次点击后 confirmQueue 堆积，
 *      网络层零请求、console 零错误（登录过期场景实测 confirmQueue 挂起 2 条）。
 *
 * 修复后契约（本文件锁定）：点击「发送」必有结果——
 *   1) 已同意 → 发出 POST（botTTS 被调用）；
 *   2) consent 加载中 → 无请求但有 toast 提示；
 *   3) 未同意 → 无请求但弹同意询问（confirmQueue 入队）；
 *   4) 同意落库失败 → toast「同意记录失败」且不再二次弹窗（循环终止）；
 *   5) 发送失败（网络/服务端）→ toast「发送失败」。
 */
// 显式自动 mock：BotsPanel 与 botStore 各自 import 的一长串 api-core 函数全覆盖
vi.mock('@shared/api-core', () => {
  const fns = [
    'getBotStatus', 'getBotQueue', 'addToBotQueue', 'removeFromBotQueue',
    'botPause', 'botResume', 'botPlayNow', 'botSetMode', 'botSetVolume',
    'botSkip', 'botPrevious', 'botQueueClear', 'botSeek', 'reorderBotQueue',
    'botTTS', 'recordTTSConsent', 'getTTSConsent', 'revokeTTSConsent',
    'neteaseSearch', 'neteaseGetLyric', 'neteaseGetRecommend', 'neteaseGetPlaylists',
    'neteaseGetPlaylistDetail', 'neteaseGetQRKey', 'neteaseGetQRCreate', 'neteaseGetQRCheck',
    'neteaseGetLoginStatus', 'neteaseLogout', 'uploadAudio', 'getBotUploads',
    'deleteUpload', 'enqueueUpload', 'apiGet', 'apiPost', 'apiPatch', 'apiPut', 'apiDelete',
    'upload', 'getAccessToken', 'refreshAccessToken', 'ensureFreshTokenForWS',
  ]
  const mod: Record<string, any> = {}
  for (const name of fns) mod[name] = vi.fn()
  return mod
})
// UI 展示组件 mock 为空壳（Slider/Tabs/Popover 依赖 Radix，与本用例无关）
vi.mock('@components/ui', () => ({
  VolumeKey: () => null,
  SeekBar: () => null,
  UiSlider: () => null,
  UiTabs: () => null,
  UiPopover: () => null,
  UiSortableList: () => null,
  UiProgress: () => null,
}))

import BotsPanel from '@components/BotsPanel'
import { ConfirmHost } from '@components/ui/ConfirmDialog'
import * as apiCore from '@shared/api-core'
import { useBotStore } from '@stores/bot/botStore'
import { useUIStore } from '@stores/ui/uiStore'

const api = apiCore as any

describe('BotsPanel TTS 发送（NJ-27 点击必有请求或反馈）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useBotStore.setState({
      ttsText: '测试播报文本',
      ttsVoice: '',
      ttsVoices: [],
      ttsVoicesAvailable: null,
      ttsSpeed: 0,
      ttsPitch: 0,
      ttsVolume: 0,
      hasTtsConsent: null,
      botChannelId: 'default',
      botSourceTab: 'tts',
      botQueue: [],
      currentTrack: null,
      neteaseUser: null,
    } as any)
    useUIStore.setState({ toasts: [], confirmQueue: [] } as any)
  })

  afterEach(() => {
    cleanup()
    useBotStore.setState({ ttsText: '', hasTtsConsent: null } as any)
    useUIStore.setState({ toasts: [], confirmQueue: [] } as any)
  })

  const clickSend = async () => {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
    })
  }

  it('1) 已同意 → 点击发送发出 botTTS 请求，不弹 toast', async () => {
    api.getTTSConsent.mockResolvedValue({ data: { consented: true } })
    api.botTTS.mockResolvedValue({ code: 'OK' })
    render(<BotsPanel />)
    await waitFor(() => expect(useBotStore.getState().hasTtsConsent).toBe(true))

    await clickSend()

    await waitFor(() => expect(api.botTTS).toHaveBeenCalledTimes(1))
    expect(api.botTTS).toHaveBeenCalledWith('测试播报文本', 'default', undefined, 0, 0, 0)
    // 成功路径无错误反馈
    const errs = useUIStore.getState().toasts.filter((t) => t.type === 'error')
    expect(errs).toHaveLength(0)
  })

  it('2) consent 加载中 → 无请求但有「加载中」toast（旧实现静默吞点击）', async () => {
    // consent GET 挂起 → hasTtsConsent 停留在 null
    api.getTTSConsent.mockReturnValue(new Promise(() => {}))
    render(<BotsPanel />)
    expect(useBotStore.getState().hasTtsConsent).toBeNull()

    await clickSend()

    expect(api.botTTS).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(useUIStore.getState().toasts.some((t) => t.title.includes('TTS 授权状态加载中'))).toBe(true),
    )
    // 文本保留供重试
    expect(useBotStore.getState().ttsText).toBe('测试播报文本')
  })

  it('3) 未同意 → 无请求但弹同意询问（confirmQueue 入队，可见反馈）', async () => {
    api.getTTSConsent.mockResolvedValue({ data: { consented: false } })
    render(
      <>
        <BotsPanel />
        <ConfirmHost />
      </>,
    )
    await waitFor(() => expect(useBotStore.getState().hasTtsConsent).toBe(false))

    await clickSend()

    expect(api.botTTS).not.toHaveBeenCalled()
    await waitFor(() => expect(useUIStore.getState().confirmQueue).toHaveLength(1))
    // 标题出现两处（UiDialog 的 aria title + 可见 strong），用 findAllByText 断言
    expect((await screen.findAllByText('TTS 声纹数据使用条款')).length).toBeGreaterThan(0)
  })

  it('4) 同意落库失败 → toast「同意记录失败」且不再二次弹窗（终止旧版死循环）', async () => {
    api.getTTSConsent.mockResolvedValue({ data: { consented: false } })
    api.recordTTSConsent.mockRejectedValue(new Error('登录已过期，请重新登录'))
    render(
      <>
        <BotsPanel />
        <ConfirmHost />
      </>,
    )
    await waitFor(() => expect(useBotStore.getState().hasTtsConsent).toBe(false))

    await clickSend()
    // 弹窗出现后点「同意」
    fireEvent.click(await screen.findByTestId('confirm-dialog-accept'))

    // 修复前：grant 静默失败 → sendTTS 抛 BOT_TTS_CONSENT_REQUIRED → 二次弹窗挂起
    // 修复后：toast 反馈、队列出队后不再入队、不发请求
    await waitFor(() =>
      expect(useUIStore.getState().toasts.some((t) => t.title.includes('同意记录失败'))).toBe(true),
    )
    await waitFor(() => expect(useUIStore.getState().confirmQueue).toHaveLength(0))
    expect(api.botTTS).not.toHaveBeenCalled()
    expect(useBotStore.getState().hasTtsConsent).toBe(false)
    // 反馈落地后不再有新询问入队
    await new Promise((r) => setTimeout(r, 50))
    expect(useUIStore.getState().confirmQueue).toHaveLength(0)
  })

  it('5) 已同意但服务端拒绝 → toast「发送失败」（失败必有反馈）', async () => {
    api.getTTSConsent.mockResolvedValue({ data: { consented: true } })
    api.botTTS.mockRejectedValue(new Error('服务不可达'))
    render(<BotsPanel />)
    await waitFor(() => expect(useBotStore.getState().hasTtsConsent).toBe(true))

    await clickSend()

    await waitFor(() =>
      expect(useUIStore.getState().toasts.some((t) => t.title.includes('发送失败') && t.title.includes('服务不可达'))).toBe(true),
    )
    // 失败保留文本供重试
    expect(useBotStore.getState().ttsText).toBe('测试播报文本')
  })
})
