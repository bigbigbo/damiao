import { ArrowDown } from 'lucide-react'
import { cn } from './ui/cn.js'

export interface ScrollToLatestButtonProps {
  readonly visible: boolean
  readonly unreadCount?: number
  readonly onClick: () => void
  readonly className?: string
}

export function ScrollToLatestButton({
  visible,
  unreadCount = 0,
  onClick,
  className,
}: ScrollToLatestButtonProps) {
  if (!visible) return null

  const label = unreadCount > 0 ? `${unreadCount} 条新消息` : '回到最新'
  const ariaLabel = unreadCount > 0
    ? `滚动到最新消息，有 ${unreadCount} 条新消息`
    : '滚动到最新消息'

  return (
    <div
      className={cn(
        'pointer-events-none absolute inset-x-0 bottom-full z-20 mb-2.5 flex justify-center px-3',
        className,
      )}
    >
      <button
        type="button"
        data-testid="scroll-to-latest-button"
        aria-label={ariaLabel}
        onClick={onClick}
        className={cn(
          'pointer-events-auto inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-elevated)]/95 px-3.5 py-1.5 text-xs font-medium text-[var(--damiao-text-primary)] shadow-[var(--damiao-shadow-card)] backdrop-blur-md transition-[background-color,border-color,color,scale] duration-150',
          'hover:border-[var(--damiao-border-strong)] hover:bg-[var(--damiao-surface-subtle-hover)] active:scale-[0.97]',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--damiao-focus-color)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--damiao-bg-canvas)]',
          'motion-reduce:transition-none motion-reduce:active:scale-100',
        )}
      >
        {unreadCount > 0 ? (
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-amber-500"
          />
        ) : null}
        <span>{label}</span>
        <ArrowDown className="size-3.5 shrink-0 text-[var(--damiao-text-secondary)]" strokeWidth={1.75} aria-hidden="true" />
      </button>
    </div>
  )
}
