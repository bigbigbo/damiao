import { Square } from 'lucide-react'
import type { TurnBlock } from '@damiao/contracts'
import type { StreamingActivityStep, StreamingDraft } from '../queries/keys.js'
import { MarkdownContent } from './MarkdownContent.js'
import { StatusDot } from './ui/status-dot.js'
import { TurnTrace, type TraceDisclosure } from './TurnTrace.js'

export interface BrainStreamingCardProps {
  readonly assistantName: string
  readonly draft?: StreamingDraft
  readonly isStopping?: boolean
  readonly onStop?: () => void
  readonly compact?: boolean
  readonly disclosure?: TraceDisclosure | undefined
}

function legacyBlocks(draft: StreamingDraft): readonly TurnBlock[] {
  return [
    ...(draft.steps ?? []).map(({ kind: stepKind, ...step }) => ({ ...step, kind: 'tool' as const, stepKind })),
    ...(draft.thinking ? [{ id: 'legacy-thinking', kind: 'thinking' as const, text: draft.thinking, status: 'done' as const, startedAt: Date.parse(draft.updatedAt) || 0 }] : []),
    ...(draft.content ? [{ id: 'legacy-reply', kind: 'text' as const, text: draft.content, status: 'streaming' as const }] : []),
  ]
}

function summarizeHeaderStatus(
  draft: StreamingDraft | undefined,
  steps: ReadonlyArray<StreamingActivityStep>,
): string {
  const runningStep = [...steps].reverse().find((item) => item.status === 'running')
  if (runningStep) return runningStep.label
  if (draft?.phase === 'compacting') return '正在梳理长对话记忆...'
  if (draft?.content && draft.content.trim().length > 0) return '正在回复...'
  if (draft?.thinking && draft.thinking.trim().length > 0) return '正在推演方案...'
  if (steps.length > 0) return '正在汇总结论...'
  return '正在理清脉络...'
}

export function BrainStreamingCard({
  assistantName,
  draft,
  isStopping = false,
  onStop,
  compact = false,
  disclosure,
}: BrainStreamingCardProps) {
  const steps = draft?.steps ?? []
  const blocks = draft ? draft.blocks ?? legacyBlocks(draft) : []
  const confirmed = draft?.finalTextId ?? (draft?.settledBy ? blocks.findLast((block) => block.kind === 'text' && block.text.trim())?.id : undefined)
  const tail = blocks.findLast((block) => block.kind !== 'text' || block.text.trim())
  const plainReply = blocks.every((block) => block.kind === 'text') && blocks.filter((block) => block.kind === 'text' && block.text.trim()).length === 1
  const final = confirmed !== undefined ? blocks.find((block) => block.kind === 'text' && block.id === confirmed)
    : tail?.kind === 'text' && (plainReply || tail.id.startsWith('legacy-')) ? tail : undefined
  const headerStatus = draft?.settledBy ? '正在同步回复...' : summarizeHeaderStatus(draft, steps)

  return (
    <article
      data-testid={draft ? `streaming-draft-${draft.id}` : 'streaming-draft-pending'}
      className="flex w-full flex-col items-start"
    >
      <div className="mb-1 flex w-full max-w-[92%] items-center justify-between gap-2 px-0.5 sm:max-w-[88%]">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[12.5px] font-semibold text-[var(--damiao-text-primary)]">
            <span className="size-5 shrink-0 overflow-hidden rounded-full">
              <img src="/favicon-64x64.png" alt="" draggable={false} className="size-full rounded-full object-cover" />
            </span>
            <span>{assistantName}</span>
          </span>
          <span className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-indigo-200/60 bg-indigo-50/70 px-2.5 py-0.5 text-[11px] font-medium text-indigo-950/80 dark:border-indigo-400/30 dark:bg-indigo-400/12 dark:text-indigo-100">
            <StatusDot tone="active" className="damiao-status-pulse bg-indigo-400 dark:bg-indigo-400" />
            <span className="damiao-shimmer-text truncate">{headerStatus}</span>
          </span>
        </div>

        {onStop && !draft?.settledBy ? (
          <button
            type="button"
            data-testid="streaming-stop-button"
            disabled={isStopping}
            onClick={onStop}
            title="立即停止当前推理回合"
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-card)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--damiao-text-secondary)] transition-colors hover:border-[var(--damiao-danger-border)] hover:bg-[var(--damiao-danger-surface)] hover:text-[var(--damiao-danger-text)] disabled:opacity-50 cursor-pointer"
          >
            <Square className="h-2.5 w-2.5 fill-current" strokeWidth={1.75} />
            <span>{isStopping ? '停止中...' : '停止'}</span>
          </button>
        ) : null}
      </div>

      {blocks.length ? (
        <TurnTrace blocks={blocks} compact={compact} live disclosure={disclosure} finalTextId={final?.id}
          final={final?.kind === 'text' && final.text.trim() ? (
            <div className="damiao-assistant-bubble min-w-0 max-w-[92%] rounded-2xl rounded-tl-sm px-3.5 py-3.5 sm:max-w-[88%] sm:px-4.5">
              <MarkdownContent content={final.text} compact={compact} streaming={final.status === 'streaming'} />
            </div>
          ) : null}
        />
      ) : null}
    </article>
  )
}
