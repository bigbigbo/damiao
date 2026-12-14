import type { HTMLAttributes } from 'react'
import { cn } from './cn.js'

export type BadgeVariant = 'default' | 'outline' | 'dark'

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  readonly variant?: BadgeVariant
}

const variantClasses: Record<BadgeVariant, string> = {
  default: 'border border-[var(--milo-border-default)] bg-[var(--milo-surface-chip)] text-[var(--milo-text-secondary)]',
  outline: 'border border-[var(--milo-border-default)] bg-[var(--milo-surface-elevated)] text-[var(--milo-text-secondary)]',
  dark: 'border border-[var(--milo-choice-bg)] bg-[var(--milo-choice-bg)] text-[var(--milo-choice-text)]',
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
