import * as Slider from '@radix-ui/react-slider'

/** 统一 Slider（横/竖两式，键盘可达，替代原生 <input type=range> 的浏览器兼容代码）。 */
export function UiSlider({ value, onChange, min = 0, max = 100, step = 1, orientation = 'horizontal', disabled, label }: {
  value: number
  onChange: (v: number) => void
  min?: number
  max?: number
  step?: number
  orientation?: 'horizontal' | 'vertical'
  disabled?: boolean
  label?: string
}) {
  return (
    <Slider.Root
      className="ui-slider-root"
      orientation={orientation}
      value={[value]}
      onValueChange={([v]) => onChange(v)}
      min={min}
      max={max}
      step={step}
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
