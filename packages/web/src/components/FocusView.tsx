import {
  type AttentionLedger,
  type Bootstrap,
  type ThreadId,
} from '@damiao/contracts'
import {
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Clock,
  Target,
} from 'lucide-react'
import { useRef, useState } from 'react'
import { useSchedules } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { activeAttentionLoops } from '../services/attention.js'
import { formatShortTime, isWhitelistedBriefingEvent, presentBriefingItem } from '../services/payloads.js'
import { AttentionDesk, AttentionPulse, type AttentionDeskProps } from './AttentionDesk.js'
import { PatrolJournalSection } from './PatrolJournalSection.js'
import { isOpenSchedule, scheduleNeedsAttention, ScheduleSection } from './ScheduleSection.js'
import { Badge } from './ui/badge.js'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs.js'

export interface FocusViewProps {
  readonly api?: ApiClient
  readonly goals?: AttentionLedger['goals']
  readonly isLoading?: boolean
  readonly queriesEnabled?: boolean
  readonly brief: Bootstrap['brief']
  readonly onOpenThread: (threadId: ThreadId) => void
  readonly onOpenMiniApp?: (appId: string) => void
  readonly attentionDesk?: AttentionDeskProps
}

type FocusTab = 'todo' | 'schedules' | 'records'

export function FocusView({
  api,
  goals = [],
  isLoading = false,
  queriesEnabled = true,
  brief,
  onOpenThread,
  onOpenMiniApp,
  attentionDesk,
}: FocusViewProps) {
  const schedules = api ? useSchedules(api, queriesEnabled) : undefined
  const ledger = attentionDesk?.ledger
  const [activeTab, setActiveTab] = useState<FocusTab>('todo')
  const scrollRef = useRef<HTMLDivElement>(null)

  function selectTab(tab: string) {
    if (tab === 'todo' || tab === 'schedules' || tab === 'records') {
      setActiveTab(tab)
      scrollRef.current?.scrollTo?.({ top: 0 })
    }
  }

  const [expandedAwayKeys, setExpandedAwayKeys] = useState<ReadonlySet<string>>(() => new Set())
  const visibleBrief = brief.filter((entry) => isWhitelistedBriefingEvent(entry.latest))
  const hasAwayUpdates = visibleBrief.length > 0

  function toggleAwayExpanded(key: string) {
    setExpandedAwayKeys((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const activeLoops = ledger ? activeAttentionLoops(ledger) : []
  const needsYouCount = activeLoops.filter((loop) => loop.court === 'you').length
  const confirmCount = ledger?.presumedDone.length ?? 0
  const scheduleItems = queriesEnabled ? schedules?.data?.items : undefined
  const scheduleCount = scheduleItems?.filter(isOpenSchedule).length
  const hasScheduleWarning = scheduleItems?.some(scheduleNeedsAttention)
  const metrics = [
    { label: '等你处理', count: needsYouCount, emphasize: true },
    { label: '待确认', count: confirmCount, emphasize: true },
    { label: '跟进中', count: activeLoops.length },
    { label: '时间约定', count: scheduleCount },
  ]

  const awayUpdates = hasAwayUpdates ? (
    <section
      data-testid="focus-away-updates-section"
      className="rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] px-3 py-2 sm:px-4"
    >
      <div className="flex items-center gap-2">
        <Clock className="h-4 w-4 text-[var(--damiao-text-secondary)]" strokeWidth={1.5} />
        <h2 className="text-sm font-semibold text-[var(--damiao-text-primary)]">离席与搁置进展</h2>
      </div>
      <div className="text-xs">
        <ul className="divide-y divide-[var(--damiao-border-hairline)]">
          {visibleBrief.map((entry) => {
            const presented = presentBriefingItem(entry)
            const rowKey = `brief:${entry.latest.type}:${entry.latest.seq}`
            const expanded = expandedAwayKeys.has(rowKey)
            return (
              <li
                key={`${entry.latest.type}-${entry.latest.seq}`}
                data-testid={`focus-away-brief-${entry.latest.seq}`}
                className="min-w-0 py-1.5"
              >
                <div className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1">
                  <button
                    type="button"
                    data-testid={`focus-away-toggle-${entry.latest.seq}`}
                    aria-expanded={expanded}
                    onClick={() => toggleAwayExpanded(rowKey)}
                    className="focus-summary group min-w-0 flex-[1_1_10rem] text-left"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      {presented.hasDistinctHeadline ? (
                        <span className="wrap-anywhere font-medium text-[var(--damiao-text-primary)]">
                          {presented.headline}
                        </span>
                      ) : (
                        <Badge variant="outline" className="text-[10px] font-medium">
                          {presented.focusId ? `[${presented.focusId}]` : presented.category === 'mini_app' ? '小应用' : '搁置进展'}
                        </Badge>
                      )}
                      {presented.hasDistinctHeadline && presented.focusId ? (
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {presented.focusId}
                        </Badge>
                      ) : null}
                    </div>
                    <p
                      className={
                        expanded
                          ? 'mt-1 whitespace-pre-wrap wrap-anywhere leading-5 text-[var(--damiao-text-primary)]'
                          : 'mt-0.5 line-clamp-1 wrap-anywhere leading-5 text-[var(--damiao-text-secondary)] group-hover:text-[var(--damiao-text-primary)]'
                      }
                    >
                      {presented.fullText}
                    </p>
                  </button>

                  <div className="ml-auto flex shrink-0 items-center gap-2 pt-0.5">
                    <span className="font-mono text-[11px] text-[var(--damiao-text-muted)] tabular-nums">
                      {formatShortTime(entry.latest.createdAt)}
                    </span>
                    {presented.category === 'mini_app' && presented.appId && onOpenMiniApp ? (
                      <button
                        type="button"
                        onClick={() => onOpenMiniApp(presented.appId!)}
                        className="inline-flex cursor-pointer items-center gap-0.5 font-medium text-[var(--damiao-text-secondary)] hover:text-[var(--damiao-text-primary)]"
                      >
                        <span>查看应用</span>
                        <ArrowUpRight className="h-3 w-3" strokeWidth={1.5} />
                      </button>
                    ) : null}
                    {presented.targetThreadId ? (
                      <button
                        type="button"
                        onClick={() => onOpenThread(presented.targetThreadId!)}
                        className="inline-flex cursor-pointer items-center gap-0.5 font-medium text-[var(--damiao-text-secondary)] hover:text-[var(--damiao-text-primary)]"
                      >
                        <span>查看话题</span>
                        <ArrowUpRight className="h-3 w-3" strokeWidth={1.5} />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      aria-label={expanded ? '收起进展详情' : '展开进展详情'}
                      aria-expanded={expanded}
                      onClick={() => toggleAwayExpanded(rowKey)}
                      className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[var(--damiao-text-muted)] hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-primary)]"
                    >
                      {expanded ? (
                        <ChevronUp className="h-3.5 w-3.5" strokeWidth={1.75} />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.75} />
                      )}
                    </button>
                  </div>
                </div>

                {expanded ? (
                  <div
                    data-testid={`focus-away-detail-${entry.latest.seq}`}
                    className="mt-2 rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-recessed)]/70 px-3 py-2 text-[11px] text-[var(--damiao-text-secondary)]"
                  >
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span>
                        类型：{presented.category === 'mini_app' ? '小应用巡检' : '主动搁置进展'}
                      </span>
                      {presented.focusId ? <span>关联项：{presented.focusId}</span> : null}
                      {presented.appId ? <span>应用：{presented.appId}</span> : null}
                      <span>合并次数：{entry.count} 次</span>
                      <span className="font-mono tabular-nums">
                        最新时间：{formatShortTime(entry.latest.createdAt)}
                      </span>
                    </div>
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      </div>
    </section>
  ) : null

  return (
    <div
      ref={scrollRef}
      data-testid="focus-view"
      className="damiao-canvas-glow damiao-safe-composer min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--damiao-bg-canvas)] px-3 pt-4 sm:px-5 sm:pt-6"
    >
      <div className="mx-auto w-full min-w-0 max-w-4xl space-y-3 wrap-anywhere">
        <div data-testid="focus-overview" className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2">
          <div className="flex flex-wrap gap-1.5">
            {metrics.map(({ label, count, emphasize }) => (
              <Badge key={label} className="focus-tone gap-1.5 rounded-full px-2.5 py-0.5 text-xs" data-tone={emphasize && (count ?? 0) > 0 ? 'warning' : undefined}>
                {label} <strong className="font-semibold tabular-nums">{count ?? '…'}</strong>
              </Badge>
            ))}
          </div>
          {ledger ? <div className="ml-auto"><AttentionPulse ledger={ledger} /></div> : null}
        </div>

        <Tabs value={activeTab} onValueChange={selectTab}>
          <TabsList aria-label="在跟的事分区" className="flex-wrap gap-2 bg-transparent px-0 py-1.5">
            <TabsTrigger value="todo" data-testid="focus-tab-todo" className="rounded-md px-2.5 text-sm">
              待办 <Badge className="focus-tone rounded-full px-1.5 py-0 tabular-nums" data-tone={needsYouCount + confirmCount > 0 ? 'warning' : undefined}>{needsYouCount + confirmCount}</Badge>
            </TabsTrigger>
            <TabsTrigger value="schedules" data-testid="focus-tab-schedules" className="rounded-md px-2.5 text-sm">
              时间约定
              {hasScheduleWarning ? <span className="inline-flex items-center text-[var(--damiao-warning-text)]">
                <span aria-hidden="true" className="size-2 rounded-full bg-current" />
                <span className="sr-only">有异常</span>
              </span> : null}
            </TabsTrigger>
            <TabsTrigger value="records" data-testid="focus-tab-records" className="rounded-md px-2.5 text-sm">记录与规则</TabsTrigger>
          </TabsList>

          <TabsContent value="todo" keepMounted className="space-y-4 px-0 pt-3 pb-1">
            {attentionDesk ? (
              <AttentionDesk {...attentionDesk} sectionFilter="todo">{awayUpdates}</AttentionDesk>
            ) : (
              <>
                {awayUpdates}
                {isLoading ? (
                  <p role="status" className="py-2 text-sm text-[var(--damiao-text-secondary)]">正在读取在跟的事…</p>
                ) : null}
              </>
            )}

            {goals.length > 0 ? (
              <section data-testid="focus-goals-section" className="space-y-2">
                <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--damiao-text-secondary)]">
                  <Target size={15} aria-hidden="true" />长期目标
                </h2>
                <ul className="grid gap-2 sm:grid-cols-2">
                  {goals.map((goal) => (
                    <li key={goal.title} className="min-w-0 rounded-md border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] px-3 py-2">
                      <h3 className="text-sm font-medium text-[var(--damiao-text-primary)]">{goal.title}</h3>
                      {goal.summary ? <p className="text-xs leading-5 text-[var(--damiao-text-secondary)]">{goal.summary}</p> : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </TabsContent>

          <TabsContent value="schedules" className="px-0 pt-3 pb-1">
            {api && schedules && queriesEnabled ? <ScheduleSection api={api} schedules={schedules} /> : <p className="text-sm text-[var(--damiao-text-secondary)]">时间约定暂不可用。</p>}
          </TabsContent>

          <TabsContent value="records" keepMounted className="space-y-3 px-0 pt-3 pb-1">
            {api && queriesEnabled ? (
              <PatrolJournalSection api={api} />
            ) : null}
            {attentionDesk ? <AttentionDesk {...attentionDesk} sectionFilter="records" /> : null}
          </TabsContent>
        </Tabs>
      </div>
    </div>
  )
}
