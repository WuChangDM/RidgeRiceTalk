import { beforeEach, describe, expect, it } from 'vitest'
import { useBotStore } from '../renderer/stores/bot/botStore'

const track = {
  id: 'queue-1',
  title: '测试歌曲',
  artist: '测试歌手',
  duration: 180,
  cover: 'https://example.test/cover.jpg',
}

describe('Windows botStore.applyBotStatus', () => {
  beforeEach(() => {
    useBotStore.setState({
      currentTrack: null,
      botPlaying: false,
      botPaused: false,
      currentTime: 0,
    })
  })

  it('合并播放、暂停、曲目和权威进度', () => {
    useBotStore.getState().applyBotStatus({
      playing: true,
      paused: true,
      currentTrack: track,
      currentTime: 42,
    })

    const state = useBotStore.getState()
    expect(state.botPlaying).toBe(true)
    expect(state.botPaused).toBe(true)
    expect(state.currentTrack).toEqual(track)
    expect(state.currentTime).toBe(42)
  })

  it('相同曲目快照不替换对象引用', () => {
    useBotStore.setState({ currentTrack: track, currentTime: 12 })
    useBotStore.getState().applyBotStatus({
      currentTrack: { ...track },
      currentTime: 13,
    })

    const state = useBotStore.getState()
    expect(state.currentTrack).toBe(track)
    expect(state.currentTime).toBe(13)
  })
})
