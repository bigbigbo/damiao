import { cn } from './cn.js'

export type StatusDotTone = 'neutral' | 'active' | 'warning' | 'danger'

const toneClasses: Record<StatusDotTone, string> = {
  neutral: 'bg-zinc-400 dark:bg-zinc-500',
  active: 'bg-emerald-600 dark:bg-emerald-400',
  warning: 'bg-amber-500 dark:bg-amber-400',
  danger: 'bg-rose-600 dark:bg-rose-400',
}

export function StatusDot({
  tone = 'neutral',
  className,
}: {
  readonly tone?: StatusDotTone
  readonly className?: string
}) {
  return (
    <span
      aria-hidden="true"
      className={cn('inline-block h-1.5 w-1.5 shrink-0 rounded-full', toneClasses[tone], className)}
    />
  )
}
