import * as Checkbox from '@radix-ui/react-checkbox'
import { Check } from 'lucide-react'
import type { ReactNode } from 'react'

/** 统一 Checkbox（Radix：键盘可达 + aria，替代手写 <input type=checkbox>）。 */
export function UiCheckbox({ checked, onCheckedChange, label, id, disabled }: {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  label?: ReactNode
  id?: string
  disabled?: boolean
}) {
  return (
    <span className="ui-checkbox-wrap">
      <Checkbox.Root
        id={id}
        className="ui-checkbox"
        checked={checked}
        onCheckedChange={(v) => onCheckedChange(v === true)}
        disabled={disabled}
      >
        <Checkbox.Indicator className="ui-checkbox-indicator">
          <Check size={13} strokeWidth={3} />
        </Checkbox.Indicator>
      </Checkbox.Root>
      {label != null && (
        <label htmlFor={id} className="ui-checkbox-label">{label}</label>
      )}
    </span>
  )
}

export { Root as UiCheckboxRoot, Indicator as UiCheckboxIndicator } from '@radix-ui/react-checkbox'
