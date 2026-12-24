import { ArrowDown } from 'lucide-react'
import { GlassButton } from './liquid-glass/glass-button.js'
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
      <GlassButton
        asChild
        size="sm"
        surface="liquid"
        tint={0.72}
        pull={false}
        className="damiao-glass-scroll pointer-events-auto"
      >
        <button type="button" data-testid="scroll-to-latest-button" aria-label={ariaLabel} onClick={onClick}>
          {unreadCount > 0 ? (
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-amber-500" />
          ) : null}
          <span>{label}</span>
          <ArrowDown className="size-3.5 shrink-0 text-[var(--damiao-text-secondary)]" strokeWidth={1.75} aria-hidden="true" />
        </button>
      </GlassButton>
    </div>
  )
}
