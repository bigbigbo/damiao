import { X } from 'lucide-react'
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ConversationNotifications, ConversationToast } from '../services/conversationNotifications.js'
import { Button } from './ui/button.js'

function ToastCard({ toast, notifications }: {
  readonly toast: ConversationToast
  readonly notifications: ConversationNotifications
}) {
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const paused = hovered || focused
  useEffect(() => notifications.setPaused(toast.key, paused), [notifications, paused, toast.key])

  return (
    <li
      data-testid="conversation-toast"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}
      className="pointer-events-auto relative flex items-start overflow-hidden rounded-xl border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-toast)] shadow-[var(--damiao-shadow-card)] backdrop-blur-md transition-colors before:pointer-events-none before:absolute before:inset-0 before:rounded-[inherit] before:transition-colors hover:border-[var(--damiao-border-strong)] hover:before:bg-[var(--damiao-surface-hover)]"
    >
      <button
        type="button"
        onClick={() => notifications.openToast(toast)}
        className="relative flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 rounded-l-xl px-3.5 py-3 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--damiao-focus-color)]"
      >
        <span aria-hidden="true" className="mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-600/80 dark:bg-amber-400/80" />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2 text-xs font-semibold text-[var(--damiao-text-primary)]">
            <span className="truncate">{toast.source}</span>
            {toast.count > 1 ? (
              <span className="shrink-0 font-medium text-[var(--damiao-warning-text)]">
                <span className="sr-only">，</span>
                {toast.count} 条新消息
              </span>
            ) : null}
          </span>
          <span className="sr-only">，</span>
          <span className="mt-0.5 line-clamp-2 wrap-anywhere text-xs leading-relaxed text-[var(--damiao-text-secondary)]">
            {toast.body}
          </span>
        </span>
      </button>
      <Button
        variant="ghost"
        size="icon"
        className="relative mt-1 mr-1 size-10 shrink-0 text-[var(--damiao-text-muted)] md:size-8"
        aria-label={`关闭${toast.source}通知`}
        onClick={() => notifications.dismissToast(toast.key)}
      >
        <X aria-hidden="true" className="size-3.5" strokeWidth={1.5} />
      </Button>
    </li>
  )
}

export function NotificationToastStack({ notifications }: { readonly notifications: ConversationNotifications }) {
  const toasts = useSyncExternalStore(notifications.subscribe, notifications.getToasts, notifications.getToasts)
  return (
    <ol
      aria-label="消息通知"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-3 top-[calc(3.75rem+env(safe-area-inset-top,0px))] z-[35] grid gap-2 md:inset-x-auto md:right-5 md:top-[calc(3.5rem+env(safe-area-inset-top,0px))] md:w-80"
    >
      {toasts.map((toast) => <ToastCard key={toast.key} toast={toast} notifications={notifications} />)}
    </ol>
  )
}
