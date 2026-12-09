import * as Switch from '@radix-ui/react-switch'

/** 统一 Switch（替代手写 .toggle div，键盘可达 + role=switch）。 */
export function UiSwitch({ checked, onCheckedChange, disabled, label }: {
  checked: boolean
  onCheckedChange: (v: boolean) => void
  disabled?: boolean
  label?: string
}) {
  return (
    <Switch.Root
      className="ui-switch"
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={label}
    >
      <Switch.Thumb className="ui-switch-thumb" />
    </Switch.Root>
  )
}
