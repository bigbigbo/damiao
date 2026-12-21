import { Dialog as BaseDialog } from '@base-ui/react/dialog'
import { X } from 'lucide-react'
import type { ReactNode, RefObject } from 'react'
import { cn } from './cn.js'

const backdrop = 'fixed inset-0 z-40 bg-[#1c1917]/20 backdrop-blur-[3px] dark:bg-black/60'
const popup = 'border-[var(--damiao-border-default)] bg-[var(--damiao-bg-panel)] text-[var(--damiao-text-primary)] shadow-2xl outline-none'
const modalLayout = 'damiao-modal fixed z-50 flex w-[min(720px,calc(100vw-32px))] min-w-0 flex-col rounded-2xl border'
const drawerLayout = 'damiao-safe-inline damiao-safe-top damiao-safe-bottom fixed inset-y-0 right-0 z-50 flex w-[min(440px,100vw)] min-w-0 flex-col sm:rounded-l-2xl sm:border-l'
const modalHeading = 'flex shrink-0 items-start justify-between gap-2 border-b border-[var(--damiao-border-hairline)] px-3 py-3.5 sm:gap-4 sm:px-5'
const closeButton = 'inline-flex size-10 shrink-0 items-center justify-center rounded-md text-[var(--damiao-text-muted)] transition-colors hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-primary)] disabled:pointer-events-none disabled:opacity-40 cursor-pointer md:size-7'

export interface ModalDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly title: string
  readonly description?: string
  readonly closeDisabled?: boolean
  readonly initialFocus?: RefObject<HTMLElement | null>
  readonly children: ReactNode
  readonly className?: string
}

export function ModalDialog({
  open,
  onOpenChange,
  title,
  description,
  closeDisabled = false,
  initialFocus,
  children,
  className,
}: ModalDialogProps) {
  if (typeof document === 'undefined') {
    if (!open) return null
    return (
      <div
        role="dialog"
        aria-modal="true"
        className={cn(
          modalLayout, popup,
          className,
        )}
      >
        <div className={modalHeading}>
          <div className="min-w-0">
            <h2 className="wrap-anywhere text-sm font-semibold text-[var(--damiao-text-primary)]">{title}</h2>
            {description ? (
              <p className="mt-0.5 text-xs text-[var(--damiao-text-secondary)]">{description}</p>
            ) : null}
          </div>
          <button
            type="button"
            aria-label="关闭"
            disabled={closeDisabled}
            onClick={() => { if (!closeDisabled) onOpenChange(false) }}
            className={closeButton}
          >
            <X className="h-4 w-4" strokeWidth={1.5} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </div>
    )
  }

  return (
    <BaseDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className={backdrop} />
        <BaseDialog.Popup
          initialFocus={initialFocus}
          className={cn(
            modalLayout, popup,
            className,
          )}
        >
          <div className={modalHeading}>
            <div className="min-w-0">
              <BaseDialog.Title className="wrap-anywhere text-sm font-semibold text-[var(--damiao-text-primary)]">
                {title}
              </BaseDialog.Title>
              {description ? (
                <BaseDialog.Description className="mt-0.5 text-xs text-[var(--damiao-text-secondary)]">
                  {description}
                </BaseDialog.Description>
              ) : null}
            </div>
            <BaseDialog.Close
              aria-label="关闭"
              disabled={closeDisabled}
              className={closeButton}
            >
              <X className="h-4 w-4" strokeWidth={1.5} />
            </BaseDialog.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  )
}

export interface SheetDrawerProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly title: string
  readonly description?: string
  readonly children: ReactNode
  readonly className?: string
}

export function SheetDrawer({
  open,
  onOpenChange,
  title,
  description,
  children,
  className,
}: SheetDrawerProps) {
  if (typeof document === 'undefined') {
    if (!open) return null
    return (
      <div
        role="dialog"
        aria-modal="true"
        className={cn(
          drawerLayout, popup,
          className,
        )}
      >
        <div className="flex items-start justify-between gap-4 border-b border-[var(--damiao-border-hairline)] px-4 py-3.5">
          <div className="min-w-0">
            <h2 className="wrap-anywhere text-sm font-semibold text-[var(--damiao-text-primary)]">{title}</h2>
            {description ? (
              <p className="mt-0.5 text-xs text-[var(--damiao-text-secondary)]">{description}</p>
            ) : null}
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={() => onOpenChange(false)}
            className={closeButton}
          >
            <X className="h-4 w-4" strokeWidth={1.5} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">{children}</div>
      </div>
    )
  }

  return (
    <BaseDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className={backdrop} />
        <BaseDialog.Popup
          className={cn(
            drawerLayout, popup,
            className,
          )}
        >
          <div className="flex items-start justify-between gap-4 border-b border-[var(--damiao-border-hairline)] px-4 py-3.5">
            <div className="min-w-0">
              <BaseDialog.Title className="wrap-anywhere text-sm font-semibold text-[var(--damiao-text-primary)]">
                {title}
              </BaseDialog.Title>
              {description ? (
                <BaseDialog.Description className="mt-0.5 text-xs text-[var(--damiao-text-secondary)]">
                  {description}
                </BaseDialog.Description>
              ) : null}
            </div>
            <BaseDialog.Close
              aria-label="关闭"
              className={closeButton}
            >
              <X className="h-4 w-4" strokeWidth={1.5} />
            </BaseDialog.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">{children}</div>
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  )
}
