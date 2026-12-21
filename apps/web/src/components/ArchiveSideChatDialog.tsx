import type { Thread } from '@damiao/contracts'
import { Button } from './ui/button.js'
import { ModalDialog } from './ui/dialog.js'

const MAX_DISPLAY_TITLE_LENGTH = 48

function formatArchiveTitle(thread: Thread | null): string {
  const raw = thread?.title?.trim() || '新旁聊'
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
  const displayTitle = formatArchiveTitle(thread)

  return (
    <ModalDialog
      open={thread !== null}
      onOpenChange={(open) => {
        if (!open && !submitting) onCancel()
      }}
      title={`归档旁聊「${displayTitle}」？`}
      description="归档后会从旁聊列表移出并转为只读，历史消息仍会保留。你可以在「设置 › 数据和隐私」查看或取消归档，也可以通过搜索会话找到这条旁聊。"
      closeDisabled={submitting}
      className="w-[min(420px,calc(100vw-32px))]"
    >
      <div data-testid="archive-sidechat-dialog" className="space-y-3 p-4 sm:px-5 sm:py-4">
        {error ? (
          <div
            role="alert"
            data-testid="archive-sidechat-error"
            className="rounded-md border border-[var(--damiao-danger-border)] bg-[var(--damiao-danger-surface)]/70 px-3 py-2 text-xs text-[var(--damiao-danger-text)]"
          >
            {error}
          </div>
        ) : null}

        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="archive-sidechat-cancel"
            disabled={submitting}
            onClick={onCancel}
            className="min-h-10 px-4 md:min-h-8 md:px-3"
          >
            取消
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            data-testid="archive-sidechat-confirm"
            disabled={submitting}
            onClick={onConfirm}
            className="min-h-10 px-4 md:min-h-8 md:px-3"
          >
            {submitting ? '归档中...' : '确认归档'}
          </Button>
        </div>
      </div>
    </ModalDialog>
  )
}
