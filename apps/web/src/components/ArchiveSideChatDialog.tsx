import type { Thread } from '@damiao/contracts'
import { X } from 'lucide-react'
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogTitle,
} from './liquid-glass/glass-dialog.js'

const MAX_DISPLAY_TITLE_LENGTH = 48

function formatArchiveTitle(thread: Thread): string {
  const raw = thread.title?.trim() || '新旁聊'
  return raw.length > MAX_DISPLAY_TITLE_LENGTH
    ? `${raw.slice(0, MAX_DISPLAY_TITLE_LENGTH)}…`
    : raw
}

export interface ArchiveSideChatDialogProps {
  readonly thread: Thread | null
  readonly submitting: boolean
  readonly error: string | null
  readonly onCancel: () => void
  readonly onConfirm: () => void
}

export function ArchiveSideChatDialog({
  thread,
  submitting,
  error,
  onCancel,
  onConfirm,
}: ArchiveSideChatDialogProps) {
  if (!thread) return null

  return (
    <GlassDialog
      open
      dismissible={!submitting}
      onOpenChange={(open) => {
        if (!open && !submitting) onCancel()
      }}
    >
      <GlassDialogContent
        data-testid="archive-sidechat-dialog"
        tint={0.82}
        className="damiao-glass-archive w-[min(420px,calc(100vw-32px))]! rounded-[28px]!"
      >
        <div className="min-h-0 overflow-y-auto p-1">
          <GlassDialogTitle className="wrap-anywhere pr-9 md:pr-7">
            归档旁聊「{formatArchiveTitle(thread)}」？
          </GlassDialogTitle>
          <GlassDialogDescription className="damiao-glass-archive-description">
            归档后会从旁聊列表移出并转为只读，历史消息仍会保留。你可以在「设置 › 数据和隐私」查看或取消归档，也可以通过搜索会话找到这条旁聊。
          </GlassDialogDescription>
          <GlassDialogClose
            aria-label="关闭"
            disabled={submitting}
            className="absolute top-3 right-3 size-10! p-0! md:size-8!"
          >
            <X aria-hidden="true" strokeWidth={1.5} />
          </GlassDialogClose>
          {error ? (
            <div
              role="alert"
              data-testid="archive-sidechat-error"
              className="mt-3 rounded-md border border-[var(--damiao-danger-border)] bg-[var(--damiao-danger-surface)]/70 px-3 py-2 text-xs text-[var(--damiao-danger-text)]"
            >
              {error}
            </div>
          ) : null}
          <GlassDialogFooter className="mx-0! mt-4!">
            <GlassDialogClose
              data-testid="archive-sidechat-cancel"
              data-autofocus=""
              disabled={submitting}
            >
              取消
            </GlassDialogClose>
            <GlassDialogClose
              data-testid="archive-sidechat-confirm"
              variant="solid"
              disabled={submitting}
              className="damiao-glass-archive-confirm"
              onClick={(event) => {
                // Only a successful archive clears the parent-owned dialog target.
                event.preventDefault()
                onConfirm()
              }}
            >
              {submitting ? '归档中...' : '确认归档'}
            </GlassDialogClose>
          </GlassDialogFooter>
        </div>
      </GlassDialogContent>
    </GlassDialog>
  )
}
