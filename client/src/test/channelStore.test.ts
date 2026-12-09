import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useChannelStore } from '@stores/channel/channelStore'
import type { Channel } from '@stores/types'

// Mock api-core module
vi.mock('@shared/api-core', () => ({
  getChannels: vi.fn(),
  createChannel: vi.fn(),
  updateChannel: vi.fn(),
  deleteChannel: vi.fn(),
}))

describe('channelStore', () => {
  beforeEach(() => {
    // Reset store state
    useChannelStore.setState({
      channels: [],
      activeChannelId: null,
      activeArea: 'voice',
      featurePanelTab: null,
      isLoading: false,
      pinnedMessages: {},
    })
    vi.clearAllMocks()
  })

  describe('initial state', () => {
    it('should have correct default values', () => {
      const state = useChannelStore.getState()
      expect(state.channels).toEqual([])
      expect(state.activeChannelId).toBeNull()
      expect(state.activeArea).toBe('voice')
      expect(state.featurePanelTab).toBeNull()
      expect(state.isLoading).toBe(false)
      expect(state.pinnedMessages).toEqual({})
    })
  })

  describe('setActiveChannel', () => {
    it('should set active channel id', () => {
      useChannelStore.getState().setActiveChannel('ch-1')
      expect(useChannelStore.getState().activeChannelId).toBe('ch-1')
    })

    it('should allow setting null', () => {
      useChannelStore.getState().setActiveChannel('ch-1')
      useChannelStore.getState().setActiveChannel(null)
      expect(useChannelStore.getState().activeChannelId).toBeNull()
    })
  })

  describe('setActiveArea', () => {
    it('should set active area', () => {
      useChannelStore.getState().setActiveArea('feature')
      expect(useChannelStore.getState().activeArea).toBe('feature')
    })

    it('should set feature area', () => {
      useChannelStore.getState().setActiveArea('feature')
      expect(useChannelStore.getState().activeArea).toBe('feature')
    })
  })

  describe('setFeaturePanelTab', () => {
    it('should set feature panel tab', () => {
      useChannelStore.getState().setFeaturePanelTab('cloudFiles')
      expect(useChannelStore.getState().featurePanelTab).toBe('cloudFiles')
    })

    it('should allow clearing tab', () => {
      useChannelStore.getState().setFeaturePanelTab('cloudFiles')
      useChannelStore.getState().setFeaturePanelTab(null)
      expect(useChannelStore.getState().featurePanelTab).toBeNull()
    })
  })

  describe('setChannels', () => {
    it('should replace channels', () => {
      const channels: Channel[] = [
        { id: 'ch-1', name: 'General', type: 'text', position: 0, isPrivate: false },
        { id: 'ch-2', name: 'Voice Room', type: 'voice', position: 1, isPrivate: false },
      ]
      useChannelStore.getState().setChannels(channels)
      expect(useChannelStore.getState().channels).toEqual(channels)
    })
  })

  describe('pinMessage / unpinMessage', () => {
    it('should pin a message to a channel', () => {
      useChannelStore.getState().pinMessage('ch-1', 'msg-1')
      expect(useChannelStore.getState().pinnedMessages['ch-1']).toContain('msg-1')
    })

    it('should not duplicate pinned messages', () => {
      useChannelStore.getState().pinMessage('ch-1', 'msg-1')
      useChannelStore.getState().pinMessage('ch-1', 'msg-1')
      expect(useChannelStore.getState().pinnedMessages['ch-1']).toHaveLength(1)
    })

    it('should unpin a message from a channel', () => {
      useChannelStore.getState().pinMessage('ch-1', 'msg-1')
      useChannelStore.getState().pinMessage('ch-1', 'msg-2')
      useChannelStore.getState().unpinMessage('ch-1', 'msg-1')
      expect(useChannelStore.getState().pinnedMessages['ch-1']).not.toContain('msg-1')
      expect(useChannelStore.getState().pinnedMessages['ch-1']).toContain('msg-2')
    })

    it('should handle unpin of non-existent message', () => {
      useChannelStore.getState().unpinMessage('ch-1', 'msg-999')
      // Should not throw
    })

    it('should handle unpin on channel with no pins', () => {
      useChannelStore.getState().unpinMessage('ch-2', 'msg-1')
      // Should not throw
    })

    it('should support multiple channels independently', () => {
      useChannelStore.getState().pinMessage('ch-1', 'msg-1')
      useChannelStore.getState().pinMessage('ch-2', 'msg-2')
      expect(useChannelStore.getState().pinnedMessages['ch-1']).toContain('msg-1')
      expect(useChannelStore.getState().pinnedMessages['ch-2']).toContain('msg-2')
      expect(useChannelStore.getState().pinnedMessages['ch-1']).not.toContain('msg-2')
    })
  })

  describe('fetchChannels', () => {
    it('should set channels from API response and auto-select first', async () => {
      const { getChannels } = await import('@shared/api-core')
      const mockedGetChannels = vi.mocked(getChannels)
      mockedGetChannels.mockResolvedValueOnce({
        code: 'OK',
        data: [
          { id: 'ch-1', name: 'General', type: 'text', position: 0 },
          { id: 'ch-2', name: 'Voice', type: 'voice', position: 1 },
        ],
      })

      await useChannelStore.getState().fetchChannels()

      const state = useChannelStore.getState()
      expect(state.channels).toHaveLength(2)
      expect(state.channels[0].id).toBe('ch-1')
      expect(state.channels[0].type).toBe('text')
      expect(state.channels[1].type).toBe('voice')
      expect(state.activeChannelId).toBe('ch-1')
      expect(state.isLoading).toBe(false)
    })

    it('should normalize channel types to lowercase', async () => {
      const { getChannels } = await import('@shared/api-core')
      const mockedGetChannels = vi.mocked(getChannels)
      mockedGetChannels.mockResolvedValueOnce({
        code: 'OK',
        data: [
          { id: 'ch-1', name: 'Text', type: 'TEXT', position: 0 },
          { id: 'ch-2', name: 'Voice', type: 'VOICE', position: 1 },
          { id: 'ch-3', name: 'Feature', type: 'FEATURE', position: 2, featureType: 'cloudFiles' },
        ],
      })

      await useChannelStore.getState().fetchChannels()

      const state = useChannelStore.getState()
      expect(state.channels[0].type).toBe('text')
      expect(state.channels[1].type).toBe('voice')
      expect(state.channels[2].type).toBe('feature')
      expect(state.channels[2].featureType).toBe('cloudFiles')
    })

    it('should not override activeChannelId if already set', async () => {
      useChannelStore.getState().setActiveChannel('ch-2')

      const { getChannels } = await import('@shared/api-core')
      const mockedGetChannels = vi.mocked(getChannels)
      mockedGetChannels.mockResolvedValueOnce({
        code: 'OK',
        data: [
          { id: 'ch-1', name: 'General', type: 'text', position: 0 },
          { id: 'ch-2', name: 'Voice', type: 'voice', position: 1 },
        ],
      })

      await useChannelStore.getState().fetchChannels()
      expect(useChannelStore.getState().activeChannelId).toBe('ch-2')
    })

    it('should handle API error gracefully', async () => {
      const { getChannels } = await import('@shared/api-core')
      const mockedGetChannels = vi.mocked(getChannels)
      mockedGetChannels.mockRejectedValueOnce(new Error('Network error'))

      await useChannelStore.getState().fetchChannels()

      const state = useChannelStore.getState()
      expect(state.channels).toEqual([])
      expect(state.isLoading).toBe(false)
    })

    it('should handle empty channel list', async () => {
      const { getChannels } = await import('@shared/api-core')
      const mockedGetChannels = vi.mocked(getChannels)
      mockedGetChannels.mockResolvedValueOnce({ code: 'OK', data: [] })

      await useChannelStore.getState().fetchChannels()

      const state = useChannelStore.getState()
      expect(state.channels).toEqual([])
      expect(state.activeChannelId).toBeNull()
      expect(state.isLoading).toBe(false)
    })
  })

  describe('createChannel / updateChannel / deleteChannel', () => {
    it('createChannel should call API then refresh', async () => {
      const { createChannel, getChannels } = await import('@shared/api-core')
      const mockedCreate = vi.mocked(createChannel)
      const mockedGet = vi.mocked(getChannels)
      mockedCreate.mockResolvedValueOnce({ code: 'OK', data: { id: 'ch-new' } })
      mockedGet.mockResolvedValueOnce({
        code: 'OK',
        data: [
          { id: 'ch-1', name: 'General', type: 'text', position: 0 },
          { id: 'ch-new', name: 'New', type: 'voice', position: 1 },
        ],
      })

      await useChannelStore.getState().createChannel({
        name: 'New Channel',
        type: 'voice',
      })

      expect(mockedCreate).toHaveBeenCalled()
      expect(mockedGet).toHaveBeenCalled()
    })

    it('deleteChannel should call API then refresh', async () => {
      const { deleteChannel, getChannels } = await import('@shared/api-core')
      const mockedDelete = vi.mocked(deleteChannel)
      const mockedGet = vi.mocked(getChannels)
      mockedDelete.mockResolvedValueOnce({})
      mockedGet.mockResolvedValueOnce({ code: 'OK', data: [] })

      await useChannelStore.getState().deleteChannel('ch-1')

      expect(mockedDelete).toHaveBeenCalledWith('ch-1')
      expect(mockedGet).toHaveBeenCalled()
    })
  })
})