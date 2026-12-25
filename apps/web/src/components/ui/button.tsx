import type { ButtonHTMLAttributes } from 'react'
import { cn } from './cn.js'

export type ButtonVariant = 'default' | 'outline' | 'ghost' | 'subtle' | 'danger'
export type ButtonSize = 'xs' | 'sm' | 'md' | 'icon'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: ButtonVariant
  readonly size?: ButtonSize
}

const variantClasses: Record<ButtonVariant, string> = {
  default: 'border border-stone-900 bg-linear-to-b from-[#2c2a33] to-[#18181b] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.16),0_1px_2px_rgba(28,25,23,0.12)] hover:from-[#3c3947] dark:border-[#e6dfd3]/25 dark:from-[#eadbc5] dark:to-[#ccb18c] dark:text-[#181615] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.45),0_1px_3px_rgba(0,0,0,0.35)] dark:hover:from-[#f3e7d4] dark:hover:to-[#ddc3a1]',
  outline: 'border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-elevated)] text-[var(--damiao-text-primary)] hover:bg-[var(--damiao-surface-subtle-hover)]',
  ghost: 'border border-transparent bg-transparent text-[var(--damiao-text-secondary)] hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-primary)]',
  subtle: 'border border-transparent bg-[var(--damiao-surface-subtle)] text-[var(--damiao-text-primary)] hover:bg-[var(--damiao-surface-subtle-hover)]',
  danger: 'border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-elevated)] text-[var(--damiao-danger-text)] hover:bg-[var(--damiao-danger-surface)]',
}

const sizeClasses: Record<ButtonSize, string> = {
  xs: 'h-7 px-2 text-xs gap-1',
  sm: 'h-8 px-2.5 text-xs gap-1.5',
  md: 'h-9 px-3.5 text-sm gap-2',
  icon: 'h-8 w-8 p-0',
}

export function Button({
  variant = 'outline',
  size = 'sm',
  type = 'button',
  className,
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        'damiao-button inline-flex shrink-0 items-center justify-center rounded-lg font-medium transition-[background-color,border-color,color,scale] duration-150 active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--damiao-focus-color)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--damiao-bg-panel)]',
        'disabled:pointer-events-none disabled:opacity-45 cursor-pointer',
        variantClasses[variant],
        sizeClasses[size],
        className,
      )}
      {...props}
    />
  )
}
