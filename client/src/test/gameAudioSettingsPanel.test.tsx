import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import GameAudioSettingsPanel from '@components/games/GameAudioSettingsPanel'
import { getGameAudioSettings, resetGameAudioForTest } from '@lib/audioManager'

describe('游戏音效设置面板（task-78）', () => {
  beforeEach(() => {
    localStorage.clear()
    resetGameAudioForTest()
  })

  it('默认展开按钮存在，展开后显示主音量默认 70 与静音开关', () => {
    render(<GameAudioSettingsPanel />)
    fireEvent.click(screen.getByTestId('game-audio-settings-toggle'))
    const master = screen.getByTestId('game-audio-master') as HTMLInputElement
    expect(master.value).toBe('70')
    expect(screen.getByTestId('game-audio-muted')).toBeTruthy()
  })

  it('拖动主音量滑块写入设置并持久化（不调用 play，仅状态）', () => {
    render(<GameAudioSettingsPanel />)
    fireEvent.click(screen.getByTestId('game-audio-settings-toggle'))
    const master = screen.getByTestId('game-audio-master') as HTMLInputElement
    fireEvent.change(master, { target: { value: '45' } })
    expect(getGameAudioSettings().master).toBe(45)
    expect(JSON.parse(localStorage.getItem('rrt.gameAudio.settings') ?? '{}').master).toBe(45)
  })

  it('勾选静音后 muted=true，取消后恢复', () => {
    render(<GameAudioSettingsPanel />)
    fireEvent.click(screen.getByTestId('game-audio-settings-toggle'))
    const muted = screen.getByTestId('game-audio-muted') as HTMLInputElement
    fireEvent.click(muted)
    expect(getGameAudioSettings().muted).toBe(true)
    fireEvent.click(muted)
    expect(getGameAudioSettings().muted).toBe(false)
  })
})
