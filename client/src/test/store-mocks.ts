import { vi } from 'vitest'

// Mock all Zustand stores for testing
export function createMockAuthStore(overrides: Record<string, unknown> = {}) {
  return {
    user: null,
    isAuthenticated: false,
    isLoading: false,
    theme: 'dark' as const,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    autoLogin: vi.fn(),
    updateProfile: vi.fn(),
    updateAvatar: vi.fn(),
    updateTheme: vi.fn(),
    updateGameStatus: vi.fn(),
    setUser: vi.fn(),
    setLoading: vi.fn(),
    ...overrides,
  }
}

export function createMockChannelStore(overrides: Record<string, unknown> = {}) {
  return {
    channels: [],
    activeChannelId: null,
    activeArea: 'voice' as const,
    featurePanelTab: null,
    isLoading: false,
    pinnedMessages: {},
    fetchChannels: vi.fn(),
    setActiveChannel: vi.fn(),
    setActiveArea: vi.fn(),
    setFeaturePanelTab: vi.fn(),
    createChannel: vi.fn(),
    updateChannel: vi.fn(),
    deleteChannel: vi.fn(),
    pinMessage: vi.fn(),
    unpinMessage: vi.fn(),
    setChannels: vi.fn(),
    ...overrides,
  }
}

export function createMockVoiceStore(overrides: Record<string, unknown> = {}) {
  return {
    room: null,
    voiceChannelId: null,
    isInVoiceRoom: false,
    status: 'idle' as const,
    muted: false,
    speakerMuted: false,
    participants: {},
    screenshareActive: false,
    screenshareWatching: false,
    connectionLatency: -1,
    reconnectAttempt: 0,
    joinVoice: vi.fn(),
    leaveVoice: vi.fn(),
    cancelJoin: vi.fn(),
    toggleMic: vi.fn(),
    toggleSpeaker: vi.fn(),
    toggleScreenshare: vi.fn(),
    setScreenshareWatching: vi.fn(),
    fetchParticipants: vi.fn(),
    setConnectionLatency: vi.fn(),
    handleTrackSubscribed: vi.fn(),
    handleTrackUnsubscribed: vi.fn(),
    ...overrides,
  }
}

export function createMockUIStore(overrides: Record<string, unknown> = {}) {
  return {
    settingsOpen: false,
    settingsTab: 'profile' as const,
    createChannelOpen: false,
    createChannelType: 'text' as const,
    createChannelName: '',
    toasts: [],
    micSliderOpen: false,
    spkSliderOpen: false,
    // A1 连接状态机（ConnectionBanner/App/ChannelPanel 消费）
    wsStatus: 'online' as const,
    reconnectAttempt: 0,
    everConnected: true,
    reconnectNonce: 0,
    wsConnected: false,
    wsReconnecting: false,
    globalLoading: false,
    openSettings: vi.fn(),
    closeSettings: vi.fn(),
    setSettingsTab: vi.fn(),
    openCreateChannel: vi.fn(),
    closeCreateChannel: vi.fn(),
    setCreateChannelName: vi.fn(),
    addToast: vi.fn(),
    removeToast: vi.fn(),
    toggleMicSlider: vi.fn(),
    toggleSpkSlider: vi.fn(),
    closeSliders: vi.fn(),
    setWsStatus: vi.fn(),
    setReconnectAttempt: vi.fn(),
    requestReconnectNow: vi.fn(),
    resetConnectionState: vi.fn(),
    setWsConnected: vi.fn(),
    setWsReconnecting: vi.fn(),
    setGlobalLoading: vi.fn(),
    ...overrides,
  }
}

export function createMockPresenceStore(overrides: Record<string, unknown> = {}) {
  return {
    members: [],
    isLoading: false,
    memberSearch: '',
    offlineExpanded: false,
    fetchMembers: vi.fn(),
    updateMemberStatus: vi.fn(),
    updateMemberGameStatus: vi.fn(),
    setMemberSearch: vi.fn(),
    setOfflineExpanded: vi.fn(),
    getOnlineMembers: vi.fn(() => []),
    getOfflineMembers: vi.fn(() => []),
    ...overrides,
  }
}

export function createMockMessageStore(overrides: Record<string, unknown> = {}) {
  return {
    messages: {},
    isLoading: false,
    unreadMap: {},
    firstUnreadId: null,
    linkPreviews: {},
    replyingTo: null,
    fetchMessages: vi.fn(),
    sendMessage: vi.fn(),
    addMessage: vi.fn(),
    addReaction: vi.fn(),
    removeReaction: vi.fn(),
    setUnread: vi.fn(),
    setFirstUnreadId: vi.fn(),
    setLinkPreview: vi.fn(),
    setReplyingTo: vi.fn(),
    clearChannelMessages: vi.fn(),
    ...overrides,
  }
}

export function createMockServerStore(overrides: Record<string, unknown> = {}) {
  return {
    info: null,
    setInfo: vi.fn(),
    reset: vi.fn(),
    ...overrides,
  }
}
