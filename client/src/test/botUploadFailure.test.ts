import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * NJ-20 回放：本地上传失败后任务残条滞留列表。
 *
 * 根因：botStore.startUpload 失败分支把占位条目置为 error 态并驻留列表
 * （早期永久驻留，后改为 8 秒自动清除，仍有窗口期），失败条与后续成功条目
 * 并存且用户无任何失败反馈。
 *
 * 修复后契约（本文件锁定）：
 *   1) 上传失败：占位条目立即移除（不残留 error 条），onError 收到错误消息；
 *   2) 错误无 message 时 onError 收到兜底文案；
 *   3) 上传成功：任务条移除、曲库刷新，不回调 onError；
 *   4) 取消上传：条目立即移除，事后以「上传已取消」失败不触发 onError。
 */
vi.mock('@shared/api-core', () => {
  const fns = [
    'getBotStatus', 'getBotQueue', 'addToBotQueue', 'removeFromBotQueue',
    'botPause', 'botResume', 'botPlayNow', 'botSetMode', 'botSetVolume',
    'botSkip', 'botPrevious', 'botQueueClear', 'botTTS', 'recordTTSConsent',
    'getTTSConsent', 'revokeTTSConsent',
    'neteaseSearch', 'neteaseGetLyric', 'neteaseGetRecommend', 'neteaseGetPlaylists',
    'neteaseGetPlaylistDetail', 'neteaseGetQRKey', 'neteaseGetQRCreate',
    'neteaseGetQRCheck', 'neteaseGetLoginStatus',
    'uploadAudio', 'getBotUploads', 'deleteUpload', 'apiGet', 'apiPost',
  ]
  const mod: Record<string, any> = {}
  for (const name of fns) mod[name] = vi.fn()
  return mod
})

import { useBotStore } from '@stores/bot/botStore'
import * as apiCore from '@shared/api-core'

const api = apiCore as any

const makeFile = (name = 'test.mp3') => new File(['fake-audio'], name, { type: 'audio/mpeg' })

describe('botStore.startUpload 失败立即移除残条并回调报错（NJ-20）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useBotStore.setState({ uploadTasks: [], uploadedAudios: [] } as any)
  })

  it('失败：占位条目先入列，失败后立即移除，onError 收到错误消息', async () => {
    api.uploadAudio.mockImplementation(() => Promise.reject(new Error('文件超过大小限制')))
    const onError = vi.fn()

    useBotStore.getState().startUpload(makeFile(), onError)

    // 上传期间有占位条目（进度行）
    expect(useBotStore.getState().uploadTasks).toHaveLength(1)

    // 失败后立即移除，不残留 error 条
    await vi.waitFor(() => expect(useBotStore.getState().uploadTasks).toHaveLength(0))
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith('文件超过大小限制')
  })

  it('失败且错误无 message：onError 收到兜底文案', async () => {
    api.uploadAudio.mockImplementation(() => Promise.reject({}))
    const onError = vi.fn()

    useBotStore.getState().startUpload(makeFile(), onError)

    await vi.waitFor(() => expect(onError).toHaveBeenCalled())
    expect(onError).toHaveBeenCalledWith('上传失败，请稍后重试')
    expect(useBotStore.getState().uploadTasks).toHaveLength(0)
  })

  it('成功：任务条移除、曲库刷新，不回调 onError', async () => {
    api.uploadAudio.mockResolvedValue({ code: 'OK' })
    api.getBotUploads.mockResolvedValue({ data: { items: [{ id: 'u-1', name: 'test.mp3' }] } })
    const onError = vi.fn()

    useBotStore.getState().startUpload(makeFile(), onError)

    await vi.waitFor(() => expect(useBotStore.getState().uploadTasks).toHaveLength(0))
    expect(useBotStore.getState().uploadedAudios).toHaveLength(1)
    expect(onError).not.toHaveBeenCalled()
  })

  it('取消：条目立即移除；事后以「上传已取消」失败不触发 onError', async () => {
    let rejectUpload!: (e: any) => void
    api.uploadAudio.mockImplementation(
      () => new Promise((_resolve, reject) => { rejectUpload = reject }),
    )
    const onError = vi.fn()

    const taskId = useBotStore.getState().startUpload(makeFile(), onError)
    expect(useBotStore.getState().uploadTasks).toHaveLength(1)

    useBotStore.getState().cancelUpload(taskId)
    expect(useBotStore.getState().uploadTasks).toHaveLength(0)

    // 模拟被中止的 XHR 事后 reject
    rejectUpload(new Error('上传已取消'))
    await new Promise((r) => setTimeout(r, 0))
    expect(onError).not.toHaveBeenCalled()
  })
})
