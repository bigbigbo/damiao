import type { HTMLAttributes } from 'react'
import { cn } from './cn.js'

export type BadgeVariant = 'default' | 'outline' | 'dark'

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  readonly variant?: BadgeVariant
}

const variantClasses: Record<BadgeVariant, string> = {
  default: 'border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-chip)] text-[var(--damiao-text-secondary)]',
  outline: 'border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-elevated)] text-[var(--damiao-text-secondary)]',
  dark: 'border border-[var(--damiao-choice-bg)] bg-[var(--damiao-choice-bg)] text-[var(--damiao-choice-text)]',
}

export function Badge({ variant = 'default', className, ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium leading-4',
        variantClasses[variant],
        className,
      )}
      {...props}
    />
  )
}
