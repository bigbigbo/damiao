import type { AttentionLogEntry } from '@damiao/contracts'
import { ChevronDown, Compass, RefreshCw } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useAttentionLogs } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatShortTime } from '../services/payloads.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { cn } from './ui/cn.js'

const labels: Record<AttentionLogEntry['kind'], string> = {
  reminded: '已提醒',
  later: '放进稍后清单',
  completed: '已静默办结',
  reviewed: '筛选外部动态',
  prepared: '已准备要点',
  held: '暂缓打扰',
}

export function formatPatrolEntry(entry: AttentionLogEntry) {
  return { label: labels[entry.kind], title: entry.title, reason: entry.reason, sourceLabel: entry.sourceLabel }
}

export function PatrolJournalSection({ api, expandSignal = 0, embedded = false }: { api: ApiClient; expandSignal?: number; embedded?: boolean }) {
  const [expanded, setExpanded] = useState(expandSignal > 0)
  const containerRef = useRef<HTMLElement | null>(null)
  const contentId = useId()
  const isExpanded = embedded || expanded
  const logs = useAttentionLogs(api, isExpanded)
  const items = logs.data?.items ?? []

  useEffect(() => {
    if (!embedded && expandSignal > 0) {
      setExpanded(true)
      containerRef.current?.scrollIntoView?.({ block: 'start' })
    }
  }, [embedded, expandSignal])

  return (
    <section
      ref={containerRef}
      data-testid="patrol-journal-section"
      className={embedded ? undefined : 'rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)]'}
    >
      <div className={cn('flex items-center gap-1 py-1.5', !embedded && 'px-3 sm:px-4')}>
        {embedded ? <p className="min-w-0 flex-1 text-xs text-[var(--damiao-text-muted)]">近 {items.length} 条</p> : <h2 className="min-w-0 flex-1">
          <button
            type="button"
            className="focus-summary flex min-h-8 w-full items-center gap-2 text-left text-sm font-semibold text-[var(--damiao-text-primary)]"
            aria-expanded={expanded}
            aria-controls={expanded ? contentId : undefined}
            data-testid="patrol-journal-toggle"
            onClick={() => setExpanded((open) => !open)}
          >
            <Compass className="size-4 shrink-0 text-[var(--damiao-text-secondary)]" strokeWidth={1.5} aria-hidden="true" />
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
              巡逻日志
              {expanded && logs.data ? <Badge className="tabular-nums">近 {items.length} 条</Badge> : null}
            </span>
            <ChevronDown size={15} className={cn('shrink-0 text-[var(--damiao-text-secondary)]', expanded && 'rotate-180')} aria-hidden="true" />
          </button>
        </h2>}
        {isExpanded ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="刷新巡逻日志"
            title="刷新巡逻日志"
            disabled={logs.isFetching}
            onClick={() => void logs.refetch()}
            className="size-7 text-[var(--damiao-text-secondary)]"
          >
            <RefreshCw className={cn('size-3.5', logs.isFetching && 'motion-safe:animate-spin')} strokeWidth={1.5} aria-hidden="true" />
          </Button>
        ) : null}
      </div>
      {isExpanded ? (
        <div id={contentId} className={cn('pb-1 text-xs', !embedded && 'border-t border-[var(--damiao-border-hairline)] px-3 sm:px-4')}>
          {logs.isLoading ? (
            <p role="status" className="py-3 text-[var(--damiao-text-muted)]">正在读取巡逻日志…</p>
          ) : logs.isError && !logs.data ? (
            <p role="alert" className="my-2.5 rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-recessed)]/70 px-3 py-2.5 text-[var(--damiao-danger-text)]">
              暂时读不到巡逻日志，可以刷新重试。
            </p>
          ) : !items.length ? (
            <p className="py-3 text-[var(--damiao-text-secondary)]">最近没有巡逻记录。</p>
          ) : (
            <ul className="divide-y divide-[var(--damiao-border-hairline)]">
              {items.map((entry) => {
                const { label, title, reason, sourceLabel } = formatPatrolEntry(entry)
                return (
                  <li key={entry.id} data-testid={`patrol-entry-${entry.id}`} className="min-w-0 space-y-1 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline" className="text-[10px] font-medium text-[var(--damiao-text-primary)]">{label}</Badge>
                        {sourceLabel ? <Badge variant="outline" className="text-[10px] text-[var(--damiao-text-secondary)]">{sourceLabel}</Badge> : null}
                      </div>
                      <time dateTime={entry.createdAt} className="font-mono text-[11px] tabular-nums text-[var(--damiao-text-muted)]">{formatShortTime(entry.createdAt)}</time>
                    </div>
                    {title ? <p className="wrap-anywhere font-medium text-[var(--damiao-text-primary)]">{title}</p> : null}
                    <p className="leading-5 text-[var(--damiao-text-secondary)]">{reason}</p>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  )
}
