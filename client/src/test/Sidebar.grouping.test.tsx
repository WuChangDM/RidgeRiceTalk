import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import Sidebar from '@pages/MainLayout/Sidebar/Sidebar'
import { useChannelStore } from '@stores/channel/channelStore'
import { useUIStore } from '@stores/ui/uiStore'
import { useMessageStore } from '@stores/message/messageStore'
import * as voiceStore from '@stores/voice/voiceStore'
import {
  sortChannelsForDisplay,
  groupTextChannels,
  CHANNEL_GROUP_COLLAPSED_KEY,
} from '@lib/channelSort'
import * as apiCore from '@shared/api-core'

/**
 * A1-S3 频道分组/排序（含 N21 上移下移）测试：
 *   - 排序纯逻辑（未分组在前 / 组名码点序 / 组内 position）与 fetch 本地排序兜底
 *   - Sidebar 分组渲染（未分组直属 + 具名分组头 + 计数）
 *   - 折叠持久化（localStorage rrt_channel_group_collapsed 写入与恢复）
 *   - 折叠态分组头未读汇总徽标（mention 优先）
 *   - 右键菜单「移动到分组…/上移/下移」（N21：相邻交换 position）
 */
vi.mock('@shared/api-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/api-core')>()
  return {
    ...actual,
    getChannels: vi.fn(() => Promise.resolve({ code: 'OK', data: [] })),
    createChannel: vi.fn(),
    updateChannel: vi.fn(() => Promise.resolve({ code: 'OK', data: {} })),
  }
})

// 仅 mock 语音 store（避免 joinVoice 分支与真实 API 调用），其余 store 用真实实例
vi.mock('@stores/voice/voiceStore', () => ({
  useVoiceStore: vi.fn(() => ({
    isInVoiceRoom: false,
    voiceChannelId: null,
    participants: {},
    status: 'idle',
    muted: false,
    speakerMuted: false,
    joinVoice: vi.fn(),
    fetchParticipants: vi.fn().mockResolvedValue(undefined),
    userVolumes: {},
    setUserVolume: vi.fn(),
    resetUserVolume: vi.fn(),
  })),
}))

beforeAll(() => {
  ;(Element.prototype as any).scrollIntoView = vi.fn()
})

const ch = (id: string, name: string, position: number, sortGroup?: string, type = 'text') => ({
  id, name, type, position, isPrivate: false, ...(sortGroup ? { sortGroup } : {}),
})

const GROUPED_CHANNELS = [
  ch('g2', '频道B', 1, '项目'),
  ch('hall', '大厅', 5),
  // 开黑 position=3：与频道A(0)不同值，保证「N21 上移」真正走交换分支
  ch('y1', '开黑', 3, '游戏'),
  ch('g1', '频道A', 0, '项目'),
]

function setChannelsState(channels: any[]) {
  act(() => {
    useChannelStore.setState({
      channels: channels as any,
      // 固定激活「大厅」（未分组），避免激活频道吞掉分组汇总里的未读计数
      activeChannelId: 'hall',
      activeArea: 'voice',
      featurePanelTab: null,
      isLoading: false,
      pinnedMessages: {},
    })
    useUIStore.setState({ createChannelOpen: false, toasts: [] })
    useMessageStore.setState({ unreadMap: {} })
  })
}

describe('A1-S3 频道分组/排序', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    setChannelsState([])
  })

  // ─── 纯逻辑：排序 ───
  describe('sortChannelsForDisplay 排序纯逻辑', () => {
    it('未分组段排最前（组内按 position），具名分组按码点字典序', () => {
      // 码点序：'游'(U+6E38) < '项'(U+9879)，故「游戏」组排在「项目」组前
      const sorted = sortChannelsForDisplay(GROUPED_CHANNELS as any)
      expect(sorted.map((c) => c.id)).toEqual(['hall', 'y1', 'g1', 'g2'])
    })

    it('组名按 UTF-16 码点序（对齐服务端字节序），不受 locale 影响', () => {
      const sorted = sortChannelsForDisplay([
        ch('b', 'b频道', 0, 'B组'),
        ch('a', 'a频道', 0, 'A组'),
        ch('z', 'z频道', 0, '中文组'),
      ] as any)
      expect(sorted.map((c) => (c as any).sortGroup)).toEqual(['A组', 'B组', '中文组'])
    })

    it('position 相同时按 createdAt 兜底，保证全序稳定', () => {
      const sorted = sortChannelsForDisplay([
        { id: 'late', name: '晚', type: 'text', position: 3, isPrivate: false, createdAt: '2026-01-02' },
        { id: 'early', name: '早', type: 'text', position: 3, isPrivate: false, createdAt: '2026-01-01' },
      ] as any)
      expect(sorted.map((c) => c.id)).toEqual(['early', 'late'])
    })

    it('groupTextChannels 聚合：未分组 + 保持出现顺序的分组列表', () => {
      const { ungrouped, groups } = groupTextChannels(sortChannelsForDisplay(GROUPED_CHANNELS as any))
      expect(ungrouped.map((c) => c.id)).toEqual(['hall'])
      expect(groups.map((g) => g.name)).toEqual(['游戏', '项目'])
      expect(groups[0].items.map((c) => c.id)).toEqual(['y1'])
      expect(groups[1].items.map((c) => c.id)).toEqual(['g1', 'g2'])
      expect(groups[1].items).toHaveLength(2)
    })
  })

  // ─── store：fetch 本地排序兜底 ───
  describe('channelStore.fetchChannels 排序兜底', () => {
    it('服务端返回乱序时，fetch 后按「未分组/组名/position」本地重排（变异点：去掉排序兜底本用例红）', async () => {
      ;(apiCore.getChannels as any).mockResolvedValueOnce({
        code: 'OK',
        data: [
          { id: 'g2', name: '频道B', type: 'text', position: 1, sortGroup: '项目' },
          { id: 'u1', name: '大厅', type: 'text', position: 5 },
          { id: 'g1', name: '游戏A', type: 'text', position: 0, sortGroup: '游戏' },
          { id: 'x1', name: '项目Z', type: 'text', position: 0, sortGroup: '项目' },
        ],
      })
      await act(async () => { await useChannelStore.getState().fetchChannels() })
      // 期望顺序：未分组 u1 → 组名 '游戏'(g1) → 组名 '项目'(x1 position0 → g2 position1)
      expect(useChannelStore.getState().channels.map((c) => c.id)).toEqual(['u1', 'g1', 'x1', 'g2'])
    })

    it('fetch 读入 sortGroup（snake/camel 兼容，空串归一为 undefined）', async () => {
      ;(apiCore.getChannels as any).mockResolvedValueOnce({
        code: 'OK',
        data: [
          { id: 'c1', name: '带组', type: 'TEXT', position: 0, sort_group: '项目' },
          { id: 'c2', name: '空组', type: 'TEXT', position: 1, sortGroup: '  ' },
        ],
      })
      await act(async () => { await useChannelStore.getState().fetchChannels() })
      const map = Object.fromEntries(useChannelStore.getState().channels.map((c) => [c.id, c.sortGroup]))
      expect(map.c1).toBe('项目')
      expect(map.c2).toBeUndefined()
    })
  })

  // ─── Sidebar 渲染：分组段 ───
  describe('Sidebar 分组渲染', () => {
    it('未分组频道保持直属列表，具名分组渲染分组头（名称 + 计数）', () => {
      setChannelsState(GROUPED_CHANNELS)
      const { container } = render(<Sidebar />)

      // 分组头：名称与计数（码点序「游戏」在前）
      expect(screen.getByRole('button', { name: '分组 游戏' })).toBeInTheDocument()
      expect(screen.getByText('(1)')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '分组 项目' })).toBeInTheDocument()
      expect(screen.getByText('(2)')).toBeInTheDocument()

      // DOM 顺序：大厅 → 开黑(游戏) → 频道A → 频道B(项目)（未分组在前、组名码点序、组内 position）
      const names = Array.from(container.querySelectorAll('.channel-item .channel-name')).map((el) => el.textContent)
      expect(names).toEqual(['大厅', '开黑', '频道A', '频道B'])
    })

    it('点击分组头折叠：子频道隐藏、localStorage 写入 {"分组名":true}', () => {
      setChannelsState(GROUPED_CHANNELS)
      render(<Sidebar />)

      fireEvent.click(screen.getByRole('button', { name: '分组 项目' }))

      expect(screen.queryByRole('listitem', { name: /频道A/ })).not.toBeInTheDocument()
      expect(screen.queryByRole('listitem', { name: /频道B/ })).not.toBeInTheDocument()
      expect(screen.getByRole('listitem', { name: /大厅/ })).toBeInTheDocument()
      expect(JSON.parse(localStorage.getItem(CHANNEL_GROUP_COLLAPSED_KEY)!)).toEqual({ '项目': true })
    })

    it('折叠态持久化：重挂载后从 localStorage 恢复折叠（变异点：去掉持久化本用例红）', () => {
      setChannelsState(GROUPED_CHANNELS)
      const { unmount } = render(<Sidebar />)
      fireEvent.click(screen.getByRole('button', { name: '分组 项目' }))
      unmount()

      // 重挂载：折叠态从 localStorage 恢复
      render(<Sidebar />)
      expect(screen.queryByRole('listitem', { name: /频道A/ })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: '分组 项目' })).toHaveAttribute('aria-expanded', 'false')

      // 再点展开并落盘 false
      fireEvent.click(screen.getByRole('button', { name: '分组 项目' }))
      expect(screen.getByRole('listitem', { name: /频道A/ })).toBeInTheDocument()
      expect(JSON.parse(localStorage.getItem(CHANNEL_GROUP_COLLAPSED_KEY)!)).toEqual({ '项目': false })
    })

    it('折叠时任一子频道有未读：分组头显示汇总徽标（mention 数字优先）', () => {
      setChannelsState(GROUPED_CHANNELS)
      act(() => {
        useMessageStore.setState({
          unreadMap: {
            g1: { channelId: 'g1', unread: 3, mentions: 1 },
            g2: { channelId: 'g2', unread: 2, mentions: 0 },
          } as any,
        })
      })
      render(<Sidebar />)
      fireEvent.click(screen.getByRole('button', { name: '分组 项目' }))

      // mention 优先：显示数字徽标 1（=g1 mentions 汇总），不是普通圆点
      const header = screen.getByRole('button', { name: '分组 项目' })
      const badge = header.querySelector('.unread-badge')
      expect(badge).not.toBeNull()
      expect(badge).toHaveTextContent('1')
      expect(header.querySelector('.unread-dot')).toBeNull()
    })

    it('折叠且无 mention 但有普通未读：分组头显示未读圆点', () => {
      setChannelsState(GROUPED_CHANNELS)
      act(() => {
        useMessageStore.setState({
          unreadMap: { g2: { channelId: 'g2', unread: 4, mentions: 0 } } as any,
        })
      })
      render(<Sidebar />)
      fireEvent.click(screen.getByRole('button', { name: '分组 项目' }))

      const header = screen.getByRole('button', { name: '分组 项目' })
      expect(header.querySelector('.unread-dot')).not.toBeNull()
      expect(header.querySelector('.unread-badge')).toBeNull()
    })
  })

  // ─── 右键菜单：移动到分组 / 上移 / 下移（N21） ───
  describe('频道右键菜单整理项', () => {
    it('文字频道菜单含「移动到分组…/上移/下移」；首位上移禁用、末位下移禁用', async () => {
      setChannelsState(GROUPED_CHANNELS)
      render(<Sidebar />)

      // 大厅是当前排序序列首位：上移禁用
      fireEvent.contextMenu(screen.getByRole('listitem', { name: /大厅/ }))
      expect(await screen.findByText('移动到分组…')).toBeInTheDocument()
      expect(screen.getByText('上移')).toHaveAttribute('data-disabled')
      expect(screen.getByText('下移')).not.toHaveAttribute('data-disabled')
    })

    it('语音频道菜单含上移/下移（无移动到分组）；单频道时两者均禁用', async () => {
      setChannelsState([...GROUPED_CHANNELS, ch('v1', '语音厅', 0, undefined, 'voice')])
      render(<Sidebar />)

      fireEvent.contextMenu(screen.getByRole('listitem', { name: /语音厅 语音频道/ }))
      expect(await screen.findByText('上移')).toBeInTheDocument()
      expect(screen.queryByText('移动到分组…')).not.toBeInTheDocument()
      expect(screen.getByText('上移')).toHaveAttribute('data-disabled')
      expect(screen.getByText('下移')).toHaveAttribute('data-disabled')
    })

    it('N21 上移：与排序序列相邻频道交换 position（两次 PATCH）', async () => {
      setChannelsState(GROUPED_CHANNELS)
      render(<Sidebar />)

      // 排序序列 [hall(5), 开黑(3), 频道A(0), 频道B(1)]，对频道A上移 → 与开黑交换 position
      fireEvent.contextMenu(screen.getByRole('listitem', { name: /频道A/ }))
      fireEvent.click(await screen.findByText('上移'))

      await waitFor(() => expect(apiCore.updateChannel).toHaveBeenCalledTimes(2))
      expect(apiCore.updateChannel).toHaveBeenCalledWith('g1', { position: 3 })
      expect(apiCore.updateChannel).toHaveBeenCalledWith('y1', { position: 0 })
      // 操作后 refetch
      await waitFor(() => expect(apiCore.getChannels).toHaveBeenCalled())
    })

    it('「移动到分组…」打开弹窗，选「移出分组」确认后 PATCH sortGroup=""', async () => {
      setChannelsState(GROUPED_CHANNELS)
      render(<Sidebar />)

      fireEvent.contextMenu(screen.getByRole('listitem', { name: /频道A/ }))
      fireEvent.click(await screen.findByText('移动到分组…'))

      const dialog = await screen.findByRole('radiogroup', { name: '目标分组' })
      expect(dialog).toBeInTheDocument()
      expect(screen.getByText('「频道A」当前在「项目」')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('radio', { name: '移出分组' }))
      fireEvent.click(screen.getByRole('button', { name: '确认移动' }))

      await waitFor(() => expect(apiCore.updateChannel).toHaveBeenCalledWith('g1', { sortGroup: '' }))
      // 成功后弹窗关闭 + toast
      await waitFor(() => {
        expect(useUIStore.getState().toasts.some((t) => t.type === 'success' && t.title === '分组已更新')).toBe(true)
      })
    })

    it('「移动到分组…」选现有分组确认后 PATCH sortGroup=组名', async () => {
      setChannelsState(GROUPED_CHANNELS)
      render(<Sidebar />)

      fireEvent.contextMenu(screen.getByRole('listitem', { name: /大厅/ }))
      fireEvent.click(await screen.findByText('移动到分组…'))

      fireEvent.click(await screen.findByRole('radio', { name: '游戏' }))
      fireEvent.click(screen.getByRole('button', { name: '确认移动' }))

      await waitFor(() => expect(apiCore.updateChannel).toHaveBeenCalledWith('hall', { sortGroup: '游戏' }))
    })

    it('「新建分组…」输入名称确认后 PATCH sortGroup=新组名（trim）', async () => {
      setChannelsState(GROUPED_CHANNELS)
      render(<Sidebar />)

      fireEvent.contextMenu(screen.getByRole('listitem', { name: /大厅/ }))
      fireEvent.click(await screen.findByText('移动到分组…'))

      fireEvent.click(await screen.findByRole('radio', { name: '新建分组…' }))
      fireEvent.change(screen.getByLabelText('新分组名称'), { target: { value: ' 常驻区 ' } })
      fireEvent.click(screen.getByRole('button', { name: '确认移动' }))

      await waitFor(() => expect(apiCore.updateChannel).toHaveBeenCalledWith('hall', { sortGroup: '常驻区' }))
    })

    it('分组更新失败：toast 服务端 message，弹窗保持打开', async () => {
      ;(apiCore.updateChannel as any).mockRejectedValueOnce(new Error('没有权限'))
      setChannelsState(GROUPED_CHANNELS)
      render(<Sidebar />)

      fireEvent.contextMenu(screen.getByRole('listitem', { name: /大厅/ }))
      fireEvent.click(await screen.findByText('移动到分组…'))
      fireEvent.click(await screen.findByRole('radio', { name: '游戏' }))
      fireEvent.click(screen.getByRole('button', { name: '确认移动' }))

      await waitFor(() => {
        const err = useUIStore.getState().toasts.find((t) => t.type === 'error')
        expect(err?.content).toContain('没有权限')
      })
      expect(screen.getByRole('radiogroup', { name: '目标分组' })).toBeInTheDocument()
    })
  })
})
