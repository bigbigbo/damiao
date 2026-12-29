import type { BrainQueueSnapshot, Message } from '@damiao/contracts'
import { canSteerMessage, runningTurnForThread } from '../queries/activityProjection.js'
import { useSteerBrain } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { Button } from './ui/button.js'

interface QueuedMessagesTrayProps {
  readonly queuedMessages: readonly Message[]
  readonly brainQueue?: BrainQueueSnapshot
  readonly steerBrain?: ApiClient['steerBrain']
}

export function QueuedMessagesTray({ queuedMessages, brainQueue, steerBrain }: QueuedMessagesTrayProps) {
  if (!queuedMessages.length) return null

  const hasActiveTurn = runningTurnForThread(brainQueue, queuedMessages[0]!.threadId) !== null

  return (
    <section aria-label="排队消息" data-testid="queued-messages-tray"
      className="border-b border-[var(--damiao-chrome-edge)] px-3 pt-2 pb-1.5">
      <p className="px-1 text-[11px] font-medium text-[var(--damiao-text-secondary)]">
        {hasActiveTurn ? `排队中 · ${queuedMessages.length}` : `待开始 · ${queuedMessages.length}`}
      </p>
      <ul className="max-h-36 overflow-y-auto overscroll-contain px-1 py-0.5">
        {queuedMessages.map((message) => (
          <QueuedMessageRow key={message.id} message={message} steerBrain={steerBrain}
            hasActiveTurn={runningTurnForThread(brainQueue, message.threadId) !== null}
            canSteer={Boolean(steerBrain) && canSteerMessage(brainQueue, message)} />
        ))}
      </ul>
    </section>
  )
}

function QueuedMessageRow({ message, hasActiveTurn, canSteer, steerBrain }: {
  readonly message: Message
  readonly hasActiveTurn: boolean
  readonly canSteer: boolean
  readonly steerBrain: QueuedMessagesTrayProps['steerBrain']
}) {
  const { pending, accepted, notice, steer } = useSteerBrain(steerBrain)
  return (
    <li className="py-0.5">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-xs text-[var(--damiao-text-primary)]" title={message.content}>
          {message.content}
        </span>
        {hasActiveTurn || pending || accepted ? (
          <span className="inline-flex shrink-0" title={!canSteer && !pending && !accepted ? '当前暂不可插队' : undefined}>
            <Button
              variant="outline"
              size="xs"
              className="h-6 rounded-full px-2 text-[11px]"
              data-testid={`message-steer-${message.id}`}
              disabled={!canSteer || pending || accepted}
              onClick={() => steer({ messageId: message.id, threadId: message.threadId })}
            >
              {pending ? '插队中...' : accepted ? '已插队' : '插队'}
            </Button>
          </span>
        ) : (
          <span
            data-testid={`message-pending-${message.id}`}
            className="inline-flex shrink-0 rounded-full px-2 py-0.5 text-[11px] text-[var(--damiao-text-muted)]"
          >
            即将开始
          </span>
        )}
      </div>
      {notice ? <p role="status" className="text-[11px] text-[var(--damiao-text-secondary)]">{notice}</p> : null}
    </li>
  )
}
