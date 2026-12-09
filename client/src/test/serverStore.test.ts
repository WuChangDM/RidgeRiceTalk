import { describe, it, expect } from 'vitest'
import { useServerStore } from '@stores/server/serverStore'

describe('serverStore', () => {
  it('sets and resets server info', () => {
    const store = useServerStore.getState()
    expect(store.info).toBeNull()

    const info = {
      state: 'CLIENT_ACCESS_READY',
      initialized: true,
      name: 'Test',
      version: '1.0.0',
      serverUrl: 'https://localhost:8080',
      livekitUrl: 'wss://localhost:7880',
      webVoiceEnabled: true,
      clientAccessEnabled: true,
    } as any

    store.setInfo(info)
    expect(useServerStore.getState().info).toEqual(info)

    store.reset()
    expect(useServerStore.getState().info).toBeNull()
  })
})
