import type { Schedule, ScheduleRun } from '@damiao/contracts'
import { CalendarClock, ChevronDown, Loader2, Pause, Play, X } from 'lucide-react'
import { useId, useState } from 'react'
import { useChangeSchedule, useRunScheduleNow, type useSchedules } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError, HttpError, VersionConflictError } from '../services/errors.js'
import { Badge } from './ui/badge.js'
import { EmptyStateAction } from './EmptyStateAction.js'
import { Button } from './ui/button.js'
import { cn } from './ui/cn.js'

const scheduleStatus: Record<Schedule['status'], string> = {
  active: '进行中', paused: '已暂停', completed: '已完成', cancelled: '已取消', needs_attention: '待处理',
}
const runStatus: Record<ScheduleRun['status'], string> = {
  running: '运行中', delivered: '已送达', no_change: '未发送', failed: '失败', missed_skipped: '已跳过',
}

export function isOpenSchedule({ status }: Schedule) {
  return status !== 'cancelled' && status !== 'completed'
}

export function scheduleNeedsAttention(item: Schedule) {
  return isOpenSchedule(item) && (item.status === 'needs_attention' || Boolean(item.lastError) || item.runs[0]?.status === 'failed')
}

function compactRunTime(value: string, timeZone: string) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(value))
}

function localTime(value: string, timeZone: string) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(new Date(value))
}

function ruleText({ rule, timezone }: Schedule) {
  switch (rule.kind) {
    case 'once': return `单次 · ${localTime(rule.at, timezone)}`
    case 'daily': return `每天 ${rule.time}`
    case 'weekdays': return `周一至周五 ${rule.time}`
    case 'weekly': {
      const interval = rule.intervalWeeks ?? 1
      const weekday = `周${'一二三四五六日'[rule.weekday - 1]}`
      return `${interval === 1 ? `每${weekday}` : `每 ${interval} 周 ${weekday}`} ${rule.time}`
    }
  }
}

function RunDetails({ run, timezone }: { run: ScheduleRun; timezone: string }) {
  return (
    <div className="space-y-0.5 text-xs leading-5 text-[var(--damiao-text-secondary)]">
      <p>{runStatus[run.status]}{run.missedCount > 0 ? ` · 错过 ${run.missedCount} 次` : ''}</p>
      <p>应执行 {localTime(run.scheduledAt, timezone)} · 实际 {localTime(run.actualStartedAt, timezone)}</p>
      {run.summary || run.error ? <p className={cn('whitespace-pre-wrap wrap-anywhere', run.error && 'text-[var(--damiao-warning-text)]')}>
        {run.error ?? run.summary}
      </p> : null}
    </div>
  )
}

function ScheduleRow({ item, api }: { item: Schedule; api: ApiClient }) {
  const mutation = useChangeSchedule(api)
  const runNow = useRunScheduleNow(api)
  const running = runNow.isPending || item.runs.some((run) => run.status === 'running')
  const runError = runNow.error instanceof VersionConflictError || runNow.error instanceof HttpError && runNow.error.status === 400
    ? runNow.error.message : runNow.error ? formatApiError(runNow.error) : null
  const [confirmCancel, setConfirmCancel] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const latest = item.runs[0]
  const failure = item.lastError || (latest?.status === 'failed' ? latest.error ?? latest.summary : null)
  const needsAttention = scheduleNeedsAttention(item)
  const canResume = item.status === 'paused' || item.status === 'needs_attention'
  const canManage = isOpenSchedule(item)
  const needsNewTime = canResume && item.rule.kind === 'once' && Date.parse(item.rule.at) <= Date.now()
  const act = (action: 'pause' | 'resume' | 'cancel') => {
    runNow.reset()
    mutation.mutate({ id: item.id, version: item.version, action }, { onSuccess: () => setConfirmCancel(false) })
  }

  return (
    <li data-testid={`focus-schedule-${item.id}`} className="min-w-0 space-y-1.5 px-3 py-3 sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <div className="flex min-w-0 flex-[1_1_12rem] flex-wrap items-center gap-1.5">
          <Badge className="shrink-0">{item.kind === 'reminder' ? '提醒' : '定时任务'}</Badge>
          <h3 className="min-w-0 wrap-anywhere text-sm font-medium">{item.title}</h3>
          <Badge variant="outline" className="focus-tone shrink-0" data-tone={needsAttention ? 'warning' : undefined}>
            <span aria-hidden="true" className={cn(
              'size-1.5 rounded-full',
              item.status === 'active' && !needsAttention ? 'bg-[var(--damiao-success-text)]' : 'bg-current',
            )} />
            {scheduleStatus[item.status]}
          </Badge>
        </div>
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-x-3 gap-y-1">
          {canManage ? <p className="text-xs tabular-nums text-[var(--damiao-text-secondary)]">
            下次触发 <span className="font-semibold text-[var(--damiao-text-primary)]">{item.nextFireAt ? localTime(item.nextFireAt, item.timezone) : '暂无'}</span>
          </p> : null}
          {canManage && !confirmCancel ? <div className="flex flex-wrap justify-end gap-1">
            <Button size="xs" variant="outline" disabled={running || mutation.isPending}
              onClick={() => {
                mutation.reset()
                runNow.mutate({ id: item.id, expectedVersion: item.version })
              }}>
              {running ? <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
              {running ? '运行中' : '立即运行'}
            </Button>
            {!needsNewTime ? <Button size="xs" variant="outline" disabled={mutation.isPending || running} onClick={() => act(canResume ? 'resume' : 'pause')}>
              {canResume ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}{canResume ? '恢复' : '暂停'}
            </Button> : null}
            <Button size="xs" variant="ghost" disabled={mutation.isPending || runNow.isPending} onClick={() => setConfirmCancel(true)}>
              <X size={13} aria-hidden="true" />取消
            </Button>
          </div> : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-xs leading-5 text-[var(--damiao-text-secondary)]">
        <p className="min-w-0 wrap-anywhere">{ruleText(item)} · {item.timezone}{item.reportMode === 'on_change' ? ' · 有变化才告知' : ''}</p>
        <p role={failure ? 'status' : undefined} className={cn(
          'min-w-0 flex-[1_1_8rem] truncate tabular-nums',
          needsAttention && 'text-[var(--damiao-warning-text)]',
        )} title={failure ?? undefined}>
          {latest ? `上次：${runStatus[latest.status]} ${compactRunTime(latest.finishedAt ?? latest.actualStartedAt, item.timezone)}` : '尚未运行'}
          {failure ? ` · ${failure}` : null}
        </p>
        <Button
          size="xs"
          variant="ghost"
          className="ml-auto"
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          data-testid={`focus-schedule-details-${item.id}`}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? '收起指令与记录' : '查看指令与记录'}
          <ChevronDown size={13} className={cn(expanded && 'rotate-180')} aria-hidden="true" />
        </Button>
      </div>
      {needsNewTime ? <p className="text-xs text-[var(--damiao-warning-text)]">原定时刻已过。要再次执行，请在对话中指定新的时间。</p> : null}
      {canManage && confirmCancel ? <div className="flex flex-wrap items-center justify-end gap-2 text-xs">
        <span>取消后将不再触发。</span>
        <Button variant="danger" size="xs" disabled={mutation.isPending} onClick={() => act('cancel')}>确认取消</Button>
        <Button variant="ghost" size="xs" disabled={mutation.isPending} onClick={() => setConfirmCancel(false)}>保留</Button>
      </div> : null}
      {mutation.error ? <p role="alert" className="wrap-anywhere text-xs text-[var(--damiao-danger-text)]">{formatApiError(mutation.error)}</p> : null}
      {runError ? <p role="alert" className="wrap-anywhere text-xs text-[var(--damiao-danger-text)]">{runError}</p> : null}
      {expanded ? (
        <div id={detailsId} className="mt-2 grid min-w-0 gap-3 rounded-md border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] px-3 py-2.5 text-xs leading-5">
          <div>
            <h4 className="font-semibold">{item.kind === 'reminder' ? '提醒内容' : '任务指令'}</h4>
            <p className="whitespace-pre-wrap wrap-anywhere text-[var(--damiao-text-secondary)]">{item.messageText ?? item.queryPrompt}</p>
          </div>
          <div>
            <h4 className="font-semibold">最近一次运行</h4>
            {item.lastError && item.lastError !== latest?.error ? <p className="whitespace-pre-wrap wrap-anywhere text-[var(--damiao-warning-text)]">{item.lastError}</p> : null}
            {latest ? <RunDetails run={latest} timezone={item.timezone} /> : <p className="text-[var(--damiao-text-secondary)]">尚未运行</p>}
          </div>
          {item.runs.length > 1 ? <details className="group">
            <summary className="focus-summary flex items-center gap-1.5 font-medium">
              <ChevronDown size={13} className="group-open:rotate-180" aria-hidden="true" />更早的运行记录
            </summary>
            <div className="mt-1 space-y-2">{item.runs.slice(1).map((run) => <RunDetails key={run.id} run={run} timezone={item.timezone} />)}</div>
          </details> : null}
        </div>
      ) : null}
    </li>
  )
}

export function ScheduleSection({ api, schedules, onStartReminder }: {
  api: ApiClient; schedules: ReturnType<typeof useSchedules>; onStartReminder?: (() => void) | undefined
}) {
  const { data, isLoading, error } = schedules
  const openItems = data?.items.filter(isOpenSchedule) ?? []
  const closedItems = data?.items.filter((item) => !isOpenSchedule(item)) ?? []
  return (
    <section aria-labelledby="schedules-title" className="space-y-2.5">
      <h2 id="schedules-title" className="flex items-center gap-2 text-sm font-semibold">
        <CalendarClock className="size-4 text-[var(--damiao-text-secondary)]" strokeWidth={1.5} aria-hidden="true" />定时任务
      </h2>
      {isLoading ? <p role="status" className="text-sm text-[var(--damiao-text-secondary)]">正在读取定时任务…</p> : null}
      {error ? <p role="alert" className="text-sm text-[var(--damiao-danger-text)]">{formatApiError(error)}</p> : null}
      {data && !data.items.length ? <div>
        <p className="text-sm text-[var(--damiao-text-secondary)]">还没有定时任务。可以在对话中请助手按时提醒或核实状态。</p>
        <EmptyStateAction onClick={onStartReminder}>回主对话设一个提醒</EmptyStateAction>
      </div> : null}
      {data && data.items.length > 0 && !openItems.length ? <p className="text-sm text-[var(--damiao-text-secondary)]">当前没有进行中的定时任务。</p> : null}
      {openItems.length ? <ul data-testid="open-schedules" className="divide-y divide-[var(--damiao-border-hairline)] rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)]">
        {openItems.map((item) => <ScheduleRow key={item.id} api={api} item={item} />)}
      </ul> : null}
      {closedItems.length ? <details data-testid="closed-schedules" className="group/closed rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] text-xs">
        <summary className="focus-summary flex cursor-pointer items-center gap-2 px-3 py-2.5 font-medium text-[var(--damiao-text-secondary)]">
          <ChevronDown size={14} className="group-open/closed:rotate-180" aria-hidden="true" />已结束 / 已取消 <Badge className="ml-auto tabular-nums">{closedItems.length}</Badge>
        </summary>
        <ul className="divide-y divide-[var(--damiao-border-hairline)] border-t border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)]">
          {closedItems.map((item) => <ScheduleRow key={item.id} api={api} item={item} />)}
        </ul>
      </details> : null}
      {data?.legacy.length ? <details className="group/legacy rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] text-xs">
        <summary className="focus-summary flex cursor-pointer items-center gap-2 px-3 py-2.5 font-medium text-[var(--damiao-text-secondary)]">
          <ChevronDown size={14} className="group-open/legacy:rotate-180" aria-hidden="true" />旧 FOCUS 提醒记录 · 只读 <Badge className="ml-auto tabular-nums">{data.legacy.length}</Badge>
        </summary>
        <ul className="divide-y divide-[var(--damiao-border-hairline)] border-t border-[var(--damiao-border-hairline)] px-3">{data.legacy.map((entry, index) => <li key={`${entry.focusKey}:${index}`} className="wrap-anywhere py-2 leading-5">
          <p>{entry.title} · {entry.remindAt}</p><p className="text-[var(--damiao-text-secondary)]">{entry.reason}</p>
        </li>)}</ul>
      </details> : null}
    </section>
  )
}
