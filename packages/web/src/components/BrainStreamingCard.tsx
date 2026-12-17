import { Activity, Check, ChevronDown, ChevronRight, CircleX, Square } from 'lucide-react'
import { useState } from 'react'
import type { StreamingActivityStep, StreamingDraft } from '../queries/keys.js'
import { MarkdownContent } from './MarkdownContent.js'
import { cn } from './ui/cn.js'
import { StatusDot } from './ui/status-dot.js'

export interface BrainStreamingCardProps {
  readonly assistantName: string
  readonly draft?: StreamingDraft
  readonly isStopping?: boolean
  readonly onStop?: () => void
  readonly compact?: boolean
}

function formatDuration(durationMs?: number): string | null {
  if (durationMs === undefined || !Number.isFinite(durationMs)) return null
  if (durationMs < 1_000) return `${Math.max(1, Math.round(durationMs))}ms`
  return `${(durationMs / 1_000).toFixed(1)}s`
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
}: BrainStreamingCardProps) {
  const steps = draft?.steps ?? []
  const hasContent = Boolean(draft?.content && draft.content.length > 0)
  const hasThinking = Boolean(draft?.thinking && draft.thinking.trim().length > 0)
  const hasTrace = steps.length > 0 || hasThinking
  const [manualOpen, setManualOpen] = useState<boolean | null>(null)

  const isExpanded = manualOpen ?? (!hasContent && hasTrace)
  const headerStatus = summarizeHeaderStatus(draft, steps)
  const thinkingPreview = draft?.thinking?.trim().slice(-600) ?? ''

  return (
    <article
      data-testid={draft ? `streaming-draft-${draft.id}` : 'streaming-draft-pending'}
      className="flex w-full max-w-[88%] flex-col items-start"
    >
      <div className="mb-1.5 flex w-full items-center justify-between gap-2 px-0.5">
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

        {onStop ? (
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

      {hasTrace ? (
        <div className="damiao-msg-enter mb-1.5 w-full overflow-hidden rounded-2xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-trace)] shadow-[var(--damiao-shadow-card)]">
          <button
            type="button"
            data-testid="streaming-trace-toggle"
            onClick={() => setManualOpen(!isExpanded)}
            aria-expanded={isExpanded}
            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[11.5px] text-[var(--damiao-text-secondary)] hover:bg-[var(--damiao-surface-hover)] cursor-pointer"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Activity className="damiao-status-pulse size-3.5 shrink-0 text-[var(--damiao-warning-text)]" strokeWidth={1.75} />
              <span className="truncate font-medium text-[var(--damiao-text-primary)] tabular-nums">
                {steps.length > 0 ? `实时执行轨迹 · ${steps.length} 步` : '思考过程'}
              </span>
            </span>
            <span className="inline-flex shrink-0 items-center gap-1 text-[11px]">
              {isExpanded ? '收起' : '展开详情'}
              {isExpanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            </span>
          </button>

          {isExpanded ? (
            <div className="max-h-48 space-y-2 overflow-y-auto border-t border-[var(--damiao-border-hairline)] px-3 py-2">
              {steps.length > 0 ? (
                <ol className="relative space-y-1.5 before:absolute before:inset-y-2 before:left-[13px] before:w-px before:bg-[var(--damiao-border-default)]">
                  {steps.map((step) => {
                    const duration = formatDuration(step.durationMs)
                    return (
                      <li
                        key={step.id}
                        className={cn(
                          'relative flex items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-[11.5px] leading-4 text-[var(--damiao-text-secondary)]',
                          step.status === 'running' && 'bg-linear-to-r from-amber-100/60 to-indigo-100/65 font-semibold text-[var(--damiao-text-primary)] dark:from-amber-400/12 dark:to-indigo-400/15',
                        )}
                      >
                        <span className="inline-flex min-w-0 items-center gap-2">
                          {step.status === 'running' ? (
                            <span role="img" aria-label="运行中" className="damiao-status-pulse size-4 shrink-0 rounded-full border-2 border-indigo-400 bg-[var(--damiao-surface-card)] shadow-[0_0_0_2px_#f5af3247]" />
                          ) : step.status === 'error' ? (
                            <CircleX role="img" aria-label="失败" className="size-4 shrink-0 rounded-full bg-[var(--damiao-danger-surface)] p-0.5 text-[var(--damiao-danger-text)]" strokeWidth={2} />
                          ) : (
                            <Check role="img" aria-label="已完成" className="size-4 shrink-0 rounded-full bg-[var(--damiao-success-surface)] p-0.5 text-[var(--damiao-success-text)]" strokeWidth={2} />
                          )}
                          <span className="truncate" title={step.label}>{step.label}</span>
                        </span>
                        {duration ? (
                          <span className="shrink-0 rounded-full bg-[var(--damiao-surface-card)]/80 px-1.5 font-mono text-[10.5px] text-[var(--damiao-text-secondary)] tabular-nums">{duration}</span>
                        ) : null}
                      </li>
                    )
                  })}
                </ol>
              ) : null}

              {hasThinking ? (
                <div className="rounded-xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)]/75 px-3 py-2 text-[11.5px] leading-5 text-[var(--damiao-text-secondary)] italic whitespace-pre-wrap break-words">
                  {thinkingPreview}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {hasContent ? (
        <div className="damiao-assistant-bubble max-w-full rounded-[20px] rounded-tl-sm px-4.5 py-3.5">
          <MarkdownContent content={draft!.content} compact={compact} streaming />
        </div>
      ) : null}
    </article>
  )
}
