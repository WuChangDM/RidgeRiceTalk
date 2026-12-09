import { useState } from 'react'
import * as Slider from '@radix-ui/react-slider'

/**
 * 播放进度条：基于 Radix Slider 的 seek 控件。
 * 拖动/键盘时本地即时预览（onPreview），松手才提交真实 seek（onSeek），
 * 避免手写 mousemove/mouseup 拖拽丢失、无键盘微调、无 ARIA 的问题。
 */
export function SeekBar({ value, max, onSeek, onPreview, disabled, label = '播放进度' }: {
  /** 当前播放秒数 */
  value: number
  /** 总时长秒数 */
  max: number
  /** 拖动结束提交（调真实 seek API） */
  onSeek: (sec: number) => void
  /** 拖动中即时预览（只更新本地显示，不发 API） */
  onPreview?: (sec: number) => void
  disabled?: boolean
  label?: string
}) {
  const [dragging, setDragging] = useState(false)
  const [preview, setPreview] = useState(0)
  const shown = dragging ? preview : value

  return (
    <Slider.Root
      className="ui-slider-root ui-seekbar"
      orientation="horizontal"
      value={[shown]}
      onValueChange={([v]) => { setDragging(true); setPreview(v); onPreview?.(v) }}
      onValueCommit={([v]) => { setDragging(false); onSeek(v) }}
      min={0}
      max={Math.max(1, max)}
      step={1}
      disabled={disabled}
      aria-label={label}
    >
      <Slider.Track className="ui-slider-track">
        <Slider.Range className="ui-slider-range" />
      </Slider.Track>
      <Slider.Thumb className="ui-slider-thumb" />
    </Slider.Root>
  )
}
