import * as Progress from '@radix-ui/react-progress'

/** 线性进度条：用于文件上传等场景的进度反馈。indeterminate 用于未知进度的等待状态。 */
export function UiProgress({ value, max = 100, className = '', indeterminate = false }: {
  value: number
  max?: number
  className?: string
  indeterminate?: boolean
}) {
  const percent = Math.min(100, Math.max(0, (value / max) * 100))
  return (
    <Progress.Root
      className={`ui-progress-root ${className}`}
      value={indeterminate ? undefined : percent}
    >
      <Progress.Indicator
        className={`ui-progress-indicator ${indeterminate ? 'indeterminate' : ''}`}
        style={{ width: indeterminate ? '100%' : `${percent}%` }}
      />
    </Progress.Root>
  )
}
