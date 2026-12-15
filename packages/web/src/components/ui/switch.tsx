import type { InputHTMLAttributes } from 'react'
import { cn } from './cn.js'

export type SwitchProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'role' | 'size'>

/** Checkbox-backed switch so forms, labels and assistive tech keep native semantics. */
export function Switch({ className, ...props }: SwitchProps) {
  return (
    <span className={cn('relative inline-flex h-5 w-9 shrink-0 items-center', className)}>
      {/* The input overflows the track so the touch target clears the 24px WCAG 2.5.8 minimum. */}
      <input
        type="checkbox"
        role="switch"
        {...props}
        className="peer absolute -inset-x-1 -inset-y-1.5 z-10 m-0 cursor-pointer appearance-none rounded-full opacity-0 disabled:cursor-default"
      />
      <span
        aria-hidden="true"
        className={cn(
          'pointer-events-none flex h-5 w-9 items-center rounded-full border border-[var(--damiao-border-strong)] bg-[var(--damiao-surface-chip)] px-0.5',
          'transition-colors duration-150 motion-reduce:transition-none',
          'peer-checked:border-[var(--damiao-choice-bg)] peer-checked:bg-[var(--damiao-choice-bg)]',
          'dark:peer-checked:border-[var(--damiao-text-primary)] dark:peer-checked:bg-[var(--damiao-text-primary)]',
          'peer-disabled:opacity-45',
          'peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--damiao-focus-color)]',
          'peer-checked:[&>span]:translate-x-4 peer-checked:[&>span]:bg-[var(--damiao-choice-text)]',
          'dark:peer-checked:[&>span]:bg-[var(--damiao-bg-panel)]',
        )}
      >
        <span className="size-3.5 rounded-full bg-[var(--damiao-text-muted)] transition-transform duration-150 motion-reduce:transition-none" />
      </span>
    </span>
  )
}
