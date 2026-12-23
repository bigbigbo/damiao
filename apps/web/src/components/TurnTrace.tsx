import { Brain, Check, ChevronRight, CircleX, Wrench } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { TurnBlock } from '@damiao/contracts'
import { groupTurnBlocks } from '../queries/activityProjection.js'
import { MarkdownContent } from './MarkdownContent.js'
import { cn } from './ui/cn.js'
import { StatusDot } from './ui/status-dot.js'

export function useTraceDisclosure(defaultOpen = false) {
  const [initialOpen] = useState(defaultOpen)
  const [overrides, setOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const isOpen = (id: string) => overrides.get(id) ?? initialOpen
  return {
    isOpen,
    toggle(id: string) {
      setOverrides((prev) => {
        const next = new Map(prev)
        next.set(id, !(prev.get(id) ?? initialOpen))
        return next
      })
    },
  }
}

export type TraceDisclosure = ReturnType<typeof useTraceDisclosure>
type ToolBlock = Extract<TurnBlock, { kind: 'tool' }>
const rowWidth = 'w-full min-w-0 max-w-[92%] sm:max-w-[88%]'

function toolSummary(tools: readonly ToolBlock[]) {
  const read = tools.filter((tool) => tool.status === 'done' && tool.toolName === 'read').length
  const search = tools.filter((tool) => tool.status === 'done' && (tool.toolName === 'grep' || tool.toolName === 'find')).length
  const done = tools.filter((tool) => tool.status === 'done').length - read - search
  const failed = tools.filter((tool) => tool.status === 'error').length
  return [
    read ? `已读取 ${read} 项` : '',
    search ? `已搜索 ${search} 项` : '',
    done ? `已完成 ${done} 步` : '',
    failed ? `未成功 ${failed} 步` : '',
  ].filter(Boolean).join('，')
}

function toolDuration(ms: number | undefined) {
  if (ms === undefined) return null
  return ms < 1_000 ? `${Math.round(ms)}ms` : `${(ms / 1_000).toFixed(1)}s`
}

export function TurnTrace({ blocks, finalTextId, final, disclosure, compact, live, truncated }: {
  readonly blocks: readonly TurnBlock[]
  readonly finalTextId?: string | undefined
  readonly final?: ReactNode
  readonly disclosure?: TraceDisclosure | undefined
  readonly compact?: boolean | undefined
  readonly live?: boolean
  readonly truncated?: boolean | undefined
}) {
  const local = useTraceDisclosure(Boolean(live))
  const { isOpen, toggle } = disclosure ?? local
  const rows = groupTurnBlocks(blocks.filter((block) =>
    block.kind !== 'text' || block.id === finalTextId || block.text.trim()))
  const firstDisclosure = rows.find((row) => row.kind !== 'text')
  const finalInTrace = finalTextId !== undefined && rows.some((row) => row.kind === 'text' && row.id === finalTextId)
  return (
    <div data-testid="turn-trace" className="flex w-full min-w-0 flex-col items-start gap-1.5">
      {truncated ? <p className="px-1 text-[11px] text-[var(--damiao-text-muted)]">较长的执行轨迹已缩减。</p> : null}
      {rows.map((row) => {
        if (row.kind === 'text') {
          if (row.id === finalTextId) return <div key={`text:${row.id}`} className="w-full min-w-0 [&>*]:w-fit">{final}</div>
          return row.text.trim() ? (
            <MarkdownContent key={`text:${row.id}`} content={row.text} compact={compact}
              streaming={live && row.status === 'streaming'} className={`${rowWidth} px-1.5`} />
          ) : null
        }
        const id = `${row.kind}:${row.id}`
        const open = isOpen(id)
        const running = row.kind === 'tools' ? row.tools.findLast((tool) => tool.status === 'running') : undefined
        const thinking = row.kind === 'thinking' && row.status === 'streaming'
        const label = row.kind === 'tools' ? running?.label ?? toolSummary(row.tools)
          : thinking ? '思考中…'
          : row.durationMs === undefined ? '思考过程'
          : row.durationMs < 1_000 ? '思考用时 <1 秒' : `思考用时 ${(row.durationMs / 1_000).toFixed(1)} 秒`
        return (
          <div key={id} data-testid={row.kind === 'tools' ? 'turn-tool-group' : 'turn-thinking-block'} className={rowWidth}>
            <button type="button" aria-expanded={open} onClick={() => toggle(id)}
              data-testid={live && row === firstDisclosure ? 'streaming-trace-toggle' : undefined}
              className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-xs text-[var(--damiao-text-secondary)] hover:bg-[var(--damiao-surface-hover)]">
              <ChevronRight className={cn('size-3 shrink-0', open && 'rotate-90')} aria-hidden />
              {running || thinking ? <StatusDot tone="active" className="damiao-status-pulse" />
                : row.kind === 'tools' ? <Wrench className="size-3 shrink-0" aria-hidden />
                : <Brain className="size-3 shrink-0" aria-hidden />}
              <span className={cn('truncate tabular-nums', running && 'damiao-shimmer-text')}>{label}</span>
            </button>
            {open && (row.kind === 'thinking' ? (
              <div className="ml-4 max-h-64 overflow-y-auto border-l border-[var(--damiao-border-hairline)] px-2.5 py-1 text-xs leading-5 whitespace-pre-wrap wrap-anywhere text-[var(--damiao-text-secondary)]">
                {row.text}
              </div>
            ) : (
              <ol className="ml-4 space-y-0.5 border-l border-[var(--damiao-border-hairline)] px-2.5 pb-1 text-xs text-[var(--damiao-text-secondary)]">
                {row.tools.map((tool) => (
                  <li key={`${tool.stepKind}:${tool.id}`} className="flex items-start gap-2 py-0.5">
                    {tool.status === 'running' ? (
                      <span role="img" aria-label="运行中" className="mt-1 shrink-0"><StatusDot tone="active" className="damiao-status-pulse" /></span>
                    )
                      : tool.status === 'error' ? <CircleX role="img" aria-label="失败" className="size-3.5 shrink-0 text-[var(--damiao-danger-text)]" />
                      : <Check role="img" aria-label="已完成" className="size-3.5 shrink-0 text-[var(--damiao-success-text)]" />}
                    <span className="min-w-0 flex-1 wrap-anywhere">{tool.label}</span>
                    <span className="shrink-0 tabular-nums">{toolDuration(tool.durationMs)}</span>
                  </li>
                ))}
              </ol>
            ))}
          </div>
        )
      })}
      {!finalInTrace ? final : null}
    </div>
  )
}
