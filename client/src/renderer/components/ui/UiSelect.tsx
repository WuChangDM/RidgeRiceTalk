import * as Select from '@radix-ui/react-select'
import { Check, ChevronDown } from 'lucide-react'
import type { ReactNode } from 'react'

export interface UiSelectOption {
  value: string
  label: ReactNode
  disabled?: boolean
}

/** 统一 Select（暗色可 themed 弹层、键盘可达，替代原生 <select>）。 */
export function UiSelect({ value, onValueChange, options, placeholder = '请选择', ariaLabel, minWidth }: {
  value: string
  onValueChange: (v: string) => void
  options: UiSelectOption[]
  placeholder?: string
  ariaLabel?: string
  minWidth?: number
}) {
  return (
    <Select.Root value={value} onValueChange={onValueChange}>
      <Select.Trigger className="ui-select-trigger" aria-label={ariaLabel} style={minWidth ? { minWidth } : undefined}>
        <Select.Value placeholder={placeholder} />
        <Select.Icon><ChevronDown size={14} /></Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content className="ui-select-content" position="popper" sideOffset={4}>
          <Select.Viewport>
            {options.map(o => (
              <Select.Item key={o.value} value={o.value} disabled={o.disabled} className="ui-select-item">
                <Select.ItemText>{o.label}</Select.ItemText>
                <Select.ItemIndicator className="ui-select-check"><Check size={14} /></Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  )
}
