import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

/**
 * NJ-22 回放：切歌后播放队列列表内容/高亮错位。
 *
 * 根因：BotsPanel 队列渲染把 active 写死在「第 0 项」（`i === 0 ? 'active' : ''`）。
 * 切歌后服务端把已播曲目移出待播队列（bot_queue_update 只剩剩余项），旧逻辑把
 * active 高亮落在下一首待播条目上，而真正在播的曲目反而不在列表里。
 *
 * 修复后契约（本文件锁定）：
 *   1) 当前播放曲目独立成「正在播放」行（唯一带 active 的行），置于待播列表之上；
 *   2) 待播列表任何条目都不按序号猜高亮（首项也不例外）；
 *   3) 无播放时不渲染「正在播放」行，空队列维持空态文案。
 */
vi.mock('@shared/api-core', () => {
  const fns = [
    'getBotStatus', 'getBotQueue', 'addToBotQueue', 'removeFromBotQueue',
    'botPause', 'botResume', 'botPlayNow', 'botSetMode', 'botSetVolume',
    'botSkip', 'botPrevious', 'botQueueClear', 'botSeek', 'reorderBotQueue',
    'botTTS', 'recordTTSConsent', 'getTTSConsent', 'revokeTTSConsent',
    'neteaseSearch', 'neteaseGetLyric', 'neteaseGetRecommend', 'neteaseGetPlaylists',
    'neteaseGetPlaylistDetail', 'neteaseGetQRKey', 'neteaseGetQRCreate',
    'neteaseGetQRCheck', 'neteaseGetLoginStatus', 'neteaseLogout',
    'uploadAudio', 'getBotUploads', 'deleteUpload', 'enqueueUpload',
    'apiGet', 'apiPost', 'apiPatch', 'apiPut', 'apiDelete',
  ]
  const mod: Record<string, any> = {}
  for (const name of fns) mod[name] = vi.fn()
  return mod
})
// UI 展示组件 mock；UiSortableList 按真实契约 children(item, index, handleProps) 直通渲染
vi.mock('@components/ui', () => ({
  VolumeKey: () => null,
  SeekBar: () => null,
  UiSlider: () => null,
  UiTabs: () => null,
  UiPopover: () => null,
  UiProgress: () => null,
  UiSortableList: ({ items, children, ariaLabel }: any) => (
    <div role="list" aria-label={ariaLabel}>
      {items.map((it: any, i: number) => (
        <div key={it.id}>{children(it, i, {})}</div>
      ))}
    </div>
  ),
}))

import BotsPanel from '@components/BotsPanel'
import { useBotStore } from '@stores/bot/botStore'

const setQueueState = (currentTrack: any, botQueue: any[]) => {
  useBotStore.setState({ currentTrack, botQueue, queueExpanded: true, botChannelId: 'ch-1' } as any)
}

const pendingRows = (): HTMLElement[] =>
  Array.from(
    screen.getByRole('list', { name: '播放队列（拖拽排序）' }).querySelectorAll('.queue-item'),
  )

describe('BotsPanel 播放队列高亮（NJ-22 当前曲目与待播队列分离）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
    useBotStore.setState({ currentTrack: null, botQueue: [], queueExpanded: false } as any)
  })

  it('正在播放曲目独立成行并标 active；待播条目（含队列头的同曲）不再误标 active', () => {
    setQueueState(
      { id: 'q-1', title: '在播的歌', artist: '歌手甲', duration: 180 },
      [
        // Go 端播放模式：在播曲目尚未移出队列时仍会出现在待播列表头部
        { id: 'q-1', title: '在播的歌', artist: '歌手甲', duration: 180 },
        { id: 'q-2', title: '待播乙', artist: '歌手乙', duration: 120 },
      ],
    )
    render(<BotsPanel />)

    const playingRow = screen.getByLabelText('正在播放')
    expect(playingRow).toHaveClass('queue-item', 'active')
    expect(playingRow).toHaveTextContent('在播的歌')
    expect(playingRow).toHaveTextContent('正在播放')

    const rows = pendingRows()
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row).toHaveClass('queue-item')
      expect(row).not.toHaveClass('active')
    }
  })

  it('切歌后在播曲目已移出待播队列：active 不落到剩余待播项，在播曲目仍可见', () => {
    // Worker 模式切歌后的真实形态：队列只剩剩余项，在播曲目（q-9）不在其中
    setQueueState(
      { id: 'q-9', title: '切歌后的新曲', artist: '歌手丙', duration: 200 },
      [
        { id: 'q-2', title: '待播乙', artist: '歌手乙', duration: 120 },
        { id: 'q-3', title: '待播丙', artist: '歌手丁', duration: 90 },
      ],
    )
    render(<BotsPanel />)

    expect(screen.getByLabelText('正在播放')).toHaveTextContent('切歌后的新曲')
    for (const row of pendingRows()) {
      expect(row).not.toHaveClass('active')
    }
  })

  it('无播放时不渲染「正在播放」行，空队列维持空态文案', () => {
    setQueueState(null, [])
    render(<BotsPanel />)

    expect(screen.queryByLabelText('正在播放')).toBeNull()
    expect(screen.getByText('队列为空')).toBeInTheDocument()
  })
})
