/**
 * 小游戏音效设置面板（task-78）。
 *
 * 与 `lib/audioManager.ts` 配套：主音量 / 全局静音 / 分组音量 / 逐事件开关。
 * 全部写 localStorage（`rrt.gameAudio.*`），与 `eventSounds.ts` 的提示音设置互不影响。
 * 面板本身不创建 AudioContext；点击滑块时调一次 `resumeGameAudio()` 以满足自动播放策略。
 */
import { useEffect, useMemo, useState } from 'react'
import { Volume2, VolumeX, ChevronDown, ChevronRight } from 'lucide-react'
import {
  DEFAULT_SETTINGS,
  getGameAudioSettings,
  isGameAudioEventEnabled,
  listGameAudioEvents,
  resumeGameAudio,
  setGameAudioEventEnabled,
  setGameAudioGroupVolume,
  setGameAudioMasterVolume,
  setGameAudioMuted,
  subscribeGameAudioSettings,
  type GameAudioGroup,
  type GameAudioSettings,
} from '@lib/audioManager'

const GROUP_LABELS: Record<GameAudioGroup, string> = {
  ui: '界面',
  table: '牌桌',
  voice: '人声提示',
  result: '结算',
}

const EVENT_LABELS: Record<string, string> = {
  'riichi.deal': '配牌',
  'riichi.draw': '摸牌',
  'riichi.discard': '打牌',
  'riichi.call': '吃/碰/杠',
  'riichi.riichi': '立直',
  'riichi.riichi-stick': '立直棒',
  'riichi.win': '和牌',
  'riichi.ron': '放铳',
  'riichi.draw-game': '流局',
  'riichi.score': '分数变动',
  'riichi.warn': '倒计时警告',
  'riichi.turn': '轮到你',
  'ddz.deal': '发牌',
  'ddz.bid': '叫地主',
  'ddz.landlord': '地主确定',
  'ddz.play-single': '出单张',
  'ddz.play-pair': '出对子',
  'ddz.play-straight': '出顺子',
  'ddz.play-bomb': '炸弹',
  'ddz.pass': '不出',
  'ddz.hint': '提示',
  'ddz.report': '报单',
  'ddz.multiplier': '倍数',
  'ddz.win': '胜利',
  'ddz.lose': '失败',
  'ddz.tick': '倒计时',
  'xq.move': '落子',
  'xq.capture': '吃子',
  'xq.check': '将军',
  'xq.checkmate': '将死',
  'xq.draw': '和棋',
  'xq.illegal': '非法落点',
  'xq.undo': '悔棋',
  'xq.resign': '认输',
  'xq.select': '选中',
  'xq.hover': '悬停',
  'ui.click': '点击',
  'ui.panel-open': '打开面板',
  'ui.panel-close': '关闭面板',
  'ui.error': '错误提示',
}

function eventLabel(key: string): string {
  return EVENT_LABELS[key] ?? key
}

export default function GameAudioSettingsPanel() {
  const [settings, setSettings] = useState<GameAudioSettings>(() => getGameAudioSettings())
  const [open, setOpen] = useState(false)
  const [eventsOpen, setEventsOpen] = useState(false)
  const [eventState, setEventState] = useState<Record<string, boolean>>({})

  useEffect(() => subscribeGameAudioSettings(setSettings), [])

  const events = useMemo(() => listGameAudioEvents(), [])

  const refreshEvents = () => {
    const next: Record<string, boolean> = {}
    for (const event of events) next[event.key] = isGameAudioEventEnabled(event.key)
    setEventState(next)
  }

  useEffect(() => {
    if (open) refreshEvents()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // 展开必须同步完成：音频上下文解锁是异步的，不能让它挡住 UI 交互。
  const toggle = () => {
    setOpen((prev) => !prev)
    void resumeGameAudio()
  }

  return (
    <div data-testid="game-audio-settings" style={{ display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-end' }}>
      <button
        type="button"
        className="track-btn"
        data-testid="game-audio-settings-toggle"
        aria-expanded={open}
        aria-label={settings.muted ? '游戏音效（已静音）' : '游戏音效'}
        onClick={() => void toggle()}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
      >
        {settings.muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
        音效
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>

      {open && (
        <div
          style={{
            width: '100%',
            maxWidth: 420,
            background: 'var(--bg-secondary)',
            border: '1px solid var(--border)',
            borderRadius: 'var(--radius)',
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            fontSize: 12,
          }}
        >
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ minWidth: 56, color: 'var(--text-secondary)' }}>主音量</span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={settings.master}
              data-testid="game-audio-master"
              aria-label="主音量"
              onChange={(e) => {
                setGameAudioMasterVolume(Number(e.target.value))
                void resumeGameAudio()
              }}
              style={{ flex: 1 }}
            />
            <span style={{ minWidth: 30, textAlign: 'right' }}>{settings.master}</span>
          </label>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="checkbox"
              checked={settings.muted}
              data-testid="game-audio-muted"
              onChange={(e) => setGameAudioMuted(e.target.checked)}
            />
            <span>全局静音</span>
          </label>

          {(['ui', 'table', 'voice', 'result'] as GameAudioGroup[]).map((group) => (
            <label key={group} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ minWidth: 56, color: 'var(--text-secondary)' }}>{GROUP_LABELS[group]}</span>
              <input
                type="range"
                min={0}
                max={100}
                step={5}
                value={settings.groups[group]}
                data-testid={`game-audio-group-${group}`}
                aria-label={`${GROUP_LABELS[group]}音量`}
                onChange={(e) => setGameAudioGroupVolume(group, Number(e.target.value))}
                style={{ flex: 1 }}
              />
              <span style={{ minWidth: 30, textAlign: 'right' }}>{settings.groups[group]}</span>
            </label>
          ))}

          <button
            type="button"
            className="track-btn"
            onClick={() => setEventsOpen((prev) => !prev)}
            style={{ alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: 4 }}
          >
            {eventsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            逐事件开关（{events.length}）
          </button>

          {eventsOpen && (
            <div style={{ maxHeight: 200, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
              {events.map((event) => (
                <label key={event.key} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={eventState[event.key] ?? event.defaultOn !== false}
                    onChange={(e) => {
                      setGameAudioEventEnabled(event.key, e.target.checked)
                      setEventState((prev) => ({ ...prev, [event.key]: e.target.checked }))
                    }}
                  />
                  <span>{eventLabel(event.key)}</span>
                  <span style={{ color: 'var(--text-secondary)' }}>{event.key}</span>
                </label>
              ))}
            </div>
          )}

          <div style={{ color: 'var(--text-secondary)' }}>
            默认主音量 {DEFAULT_SETTINGS.master}；静音与音量会自动保存。
          </div>
        </div>
      )}
    </div>
  )
}
