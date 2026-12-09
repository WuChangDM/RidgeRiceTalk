import { useState, useRef, useEffect } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { UiSlider } from './UiSlider'
import type { ReactNode } from 'react'

/**
 * 音量键（语音控制条核心控件）：单击切静音，hover 即弹竖向音量条（移出 300ms 收回，Esc/点外关闭）。
 * 复用成熟原语：Radix Popover（定位/关闭/焦点）+ UiSlider（竖向/键盘/ARIA）。
 * 唯一自写逻辑：hover 触发 + 300ms 延迟收回 + 弹层参与 hover 区。
 */
export function VolumeKey({
  icon, mutedIcon, muted, volume, onMuteToggle, onVolumeChange, label, speaking, disabled,
}: {
  icon: ReactNode
  mutedIcon: ReactNode
  muted: boolean
  volume: number
  onMuteToggle: () => void
  onVolumeChange: (v: number) => void
  label: string
  speaking?: boolean
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTimer = () => { if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null } }
  const handleEnter = () => { if (disabled) return; clearTimer(); setOpen(true) }
  const handleLeave = () => { clearTimer(); closeTimer.current = setTimeout(() => setOpen(false), 300) }
  useEffect(() => () => clearTimer(), [])

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Anchor asChild>
        <span className="ui-volkey" onMouseEnter={handleEnter} onMouseLeave={handleLeave}>
          <Popover.Trigger asChild>
            <button
              type="button"
              className={`ui-volkey-btn${muted ? ' muted' : ''}${speaking && !muted ? ' speaking' : ''}`}
              aria-label={muted ? `取消${label}静音` : `${label}静音`}
              title={`${label}（单击切静音，悬停调音量）`}
              onClick={onMuteToggle}
              disabled={disabled}
            >
              {muted ? mutedIcon : icon}
            </button>
          </Popover.Trigger>
        </span>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          className={`ui-volpop${muted ? ' muted' : ''}`}
          side="top"
          sideOffset={8}
          onMouseEnter={handleEnter}
          onMouseLeave={handleLeave}
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          <span className="ui-volpop-percent">{muted ? '静音' : `${volume}%`}</span>
          <UiSlider
            orientation="vertical"
            value={volume}
            onChange={onVolumeChange}
            min={0}
            max={100}
            step={1}
            label={`${label}音量`}
          />
          <span className="ui-volpop-arrow" />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
