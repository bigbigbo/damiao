import type { Bootstrap, MessageId, ProactiveFeed, ProactiveState, ThreadId } from '@damiao/contracts'
import { Activity, AppWindow, ChevronDown, ListTodo, Loader2, type LucideIcon } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useProactiveFeeds, useProactiveState, useReopenProactiveTodo, useUpdateProactiveTodo } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatShortTime, isWhitelistedBriefingEvent, presentBriefingItem } from '../services/payloads.js'
import { EmptyStateAction } from './EmptyStateAction.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { cn } from './ui/cn.js'

interface FocusViewProps {
  readonly api: ApiClient
  readonly queriesEnabled?: boolean
  readonly brief: Bootstrap['brief']
  readonly onOpenThread?: (threadId: ThreadId) => void
  readonly onOpenMiniApp?: (appId: string) => void
  readonly onJumpToMessage?: (messageId: MessageId) => void
  readonly onStartTodo?: () => void
  readonly onOpenSensorSettings?: () => void
}

const muted = 'text-xs text-[var(--damiao-text-muted)]'
const datedTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})
const clockTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const exactTime = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'medium', timeStyle: 'long', hourCycle: 'h23',
})
const avatarTones = [
  'bg-[var(--damiao-rich-sky-bg)] text-[var(--damiao-rich-sky)]',
  'bg-[var(--damiao-rich-emerald-bg)] text-[var(--damiao-rich-emerald)]',
  'bg-[var(--damiao-rich-iris-bg)] text-[var(--damiao-rich-iris)]',
  'bg-[var(--damiao-rich-amber-bg)] text-[var(--damiao-rich-amber)]',
  'bg-[var(--damiao-rich-rose-bg)] text-[var(--damiao-rich-rose)]',
]
const todoStates = { done: '已完成', faded: '已消融', dismissed: '已搁置' }

function RelativeTime({ value, now }: { value: string; now: number }) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return <span className={cn(muted, 'shrink-0 whitespace-nowrap tabular-nums')}>{value}</span>
  }
  const minutes = Math.floor((now - date.getTime()) / 60_000)
  const today = new Date(now)
  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)
  const label = minutes < 1 ? '刚刚'
    : minutes < 60 ? `${minutes} 分钟前`
    : date.toDateString() === today.toDateString() ? `${Math.floor(minutes / 60)} 小时前`
    : date.toDateString() === yesterday.toDateString() ? `昨天 ${clockTime.format(date)}`
    : `${date.getMonth() + 1}月${date.getDate()}日 ${clockTime.format(date)}`
  return <time dateTime={value} title={exactTime.format(date)} className={cn(muted, 'shrink-0 whitespace-nowrap tabular-nums')}>{label}</time>
}

function FeedCard({ item, now }: { item: ProactiveFeed; now: number }) {
  const sender = item.sender.trim() || item.source
  let hash = 0
  for (const character of sender) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) >>> 0
  const initial = String.fromCodePoint(sender.codePointAt(0)!).toLocaleUpperCase()
  const [expanded, setExpanded] = useState(false)
  const [canExpand, setCanExpand] = useState(false)
  const bodyRef = useRef<HTMLParagraphElement>(null)
  const bodyId = useId()

  useLayoutEffect(() => {
    const body = bodyRef.current
    if (!body || expanded) return
    const measure = () => {
      const { clientHeight, scrollHeight } = body
      if (clientHeight > 0) {
        setCanExpand(scrollHeight - clientHeight > 1)
      } else {
        const content = item.content.trimEnd()
        setCanExpand(content.length > 220 || content.split(/\r\n?|\n/, 5).length > 4)
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    return () => observer.disconnect()
  }, [expanded, item.content])

  return (
    <article className="min-w-0 rounded-2xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)] p-3.5 shadow-[var(--damiao-shadow-card)] sm:p-5">
      <header className="flex items-start gap-2.5">
        <span aria-hidden="true" className={cn('grid size-9 shrink-0 place-items-center rounded-full text-sm font-semibold', avatarTones[hash % avatarTones.length])}>{initial}</span>
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-1 py-0.5">
          <h3 title={sender} className="min-w-0 truncate text-sm font-semibold">{sender}</h3>
          <span title={item.source} className="max-w-full truncate rounded-full bg-[var(--damiao-surface-chip)] px-2 py-0.5 text-[11px] leading-4 text-[var(--damiao-text-secondary)]">
            {item.source}
          </span>
        </div>
        <RelativeTime value={item.occurredAt} now={now} />
      </header>
      <p ref={bodyRef} id={bodyId} className={cn('mt-2.5 whitespace-pre-wrap wrap-anywhere text-sm leading-6', !expanded && 'line-clamp-4')}>{item.content}</p>
      {canExpand || expanded ? (
        <Button size="xs" variant="ghost" className="-ml-2 mt-1" aria-expanded={expanded} aria-controls={bodyId} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : '展开全文'}
          <ChevronDown className={cn('size-3', expanded && 'rotate-180')} aria-hidden="true" />
        </Button>
      ) : null}
      {item.channelId ? (
        <footer className="mt-3 flex min-w-0">
          <span title={item.channelId} className={cn(muted, 'block max-w-full truncate rounded-md bg-[var(--damiao-surface-subtle)] px-2 py-0.5')}>渠道：{item.channelId}</span>
        </footer>
      ) : null}
    </article>
  )
}

function StateSection({ title, icon: Icon, count, children }: { title: string; icon: LucideIcon; count?: number; children: ReactNode }) {
  return (
    <section className="min-w-0 space-y-2.5 rounded-2xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)] p-4 shadow-[var(--damiao-shadow-card)]">
      <h2 className="flex items-center gap-2 text-sm font-semibold">
        <Icon className="size-4 text-[var(--damiao-text-muted)]" strokeWidth={1.5} aria-hidden="true" />
        {title}
        {count !== undefined ? <Badge className="ml-auto rounded-full px-1.5 tabular-nums" aria-label={`${count} 项开放待办`}>{count}</Badge> : null}
      </h2>
      {children}
    </section>
  )
}

type Todo = ProactiveState['todos'][number]

function TodoList({ todos, now, onReopen, onUpdate, onJumpToMessage, busy }: {
  todos: ProactiveState['todos']; now: number
  onReopen?: (todo: Todo, undoVerified: boolean) => void
  onUpdate?: (todo: Todo, state: 'done' | 'faded') => void
  onJumpToMessage?: (messageId: MessageId) => void
  busy?: boolean
}) {
  return (
    <ul className="divide-y divide-[var(--damiao-border-hairline)]">
      {todos.map((todo) => (
        <li key={todo.id} className="space-y-1.5 py-2">
          <p className="wrap-anywhere text-sm leading-5">{todo.title}</p>
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
            <Badge variant={todo.origin === 'explicit' ? 'default' : 'outline'}>{todo.origin === 'explicit' ? '明确交办' : '推断'}</Badge>
            {todo.needsReconfirmation ? <Badge variant="outline" className="focus-tone" data-tone="warning">旧续跑待重新确认</Badge> : null}
            {todo.state !== 'open' ? <Badge variant="outline">{todoStates[todo.state]}</Badge> : null}
            {todo.state === 'open' && todo.dueAt ? <time className={muted} dateTime={todo.dueAt}>截止 {datedTime.format(new Date(todo.dueAt))}</time> : null}
            {todo.state === 'open' ? <RelativeTime value={todo.updatedAt} now={now} /> : null}
          </div>
          {todo.reviewNote ? <p className={cn(muted, 'wrap-anywhere')}>核查：{todo.reviewNote}</p> : null}
          {todo.state === 'open' && (onJumpToMessage || onUpdate) ? (
            <div className="flex flex-wrap items-center gap-1 empty:hidden">
              {onJumpToMessage && todo.originMessageId ? (
                <Button size="xs" variant="ghost" onClick={() => onJumpToMessage(todo.originMessageId!)}>回原消息</Button>
              ) : null}
              {onUpdate ? <>
                <Button size="xs" variant="outline" disabled={busy} onClick={() => onUpdate(todo, 'done')}>完成</Button>
                <Button size="xs" variant="ghost" disabled={busy} onClick={() => onUpdate(todo, 'faded')}>搁置</Button>
              </> : null}
            </div>
          ) : onReopen && (todo.state === 'faded' || todo.state === 'done' && todo.closeReason === 'reviewed') ? (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => onReopen(todo, false)}>重新打开</Button>
          ) : onReopen && todo.state === 'done' && todo.closeReason === 'verified' && todo.undoUntil && Date.parse(todo.undoUntil) > Date.now() ? (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => onReopen(todo, true)}>撤销自动结案</Button>
          ) : null}
        </li>
      ))}
    </ul>
  )
}

function MiniAppBriefItem({ entry, onOpenMiniApp, onOpenThread }: Pick<FocusViewProps, 'onOpenMiniApp' | 'onOpenThread'> & { entry: Bootstrap['brief'][number] }) {
  const { appId, fullText, hasDistinctHeadline, headline, summaryText, targetThreadId } = presentBriefingItem(entry)
  const [expanded, setExpanded] = useState(false)
  const contentId = useId()
  const hasFullText = fullText !== summaryText
  return (
    <li className="space-y-1.5 py-2">
      <p className="whitespace-pre-wrap wrap-anywhere text-sm leading-5">
        {hasDistinctHeadline ? <span className="font-medium">{headline} · </span> : null}{summaryText}
      </p>
      {hasFullText ? (
        <p className="whitespace-pre-wrap wrap-anywhere text-sm leading-5 text-[var(--damiao-text-secondary)]" id={contentId} hidden={!expanded}>{fullText}</p>
      ) : null}
      <p className={muted}>
        {entry.count > 1 ? `合并 ${entry.count} 次 · ` : null}
        <time dateTime={entry.latest.createdAt}>{formatShortTime(entry.latest.createdAt)}</time>
      </p>
      <div className="-ml-2 flex flex-wrap gap-1 empty:hidden">
        {hasFullText ? (
          <Button size="xs" variant="ghost" aria-expanded={expanded} aria-controls={contentId} onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起' : '展开详情'}
          </Button>
        ) : null}
        {appId && onOpenMiniApp ? <Button size="xs" variant="ghost" onClick={() => onOpenMiniApp(appId)}>查看应用</Button> : null}
        {targetThreadId && onOpenThread ? <Button size="xs" variant="ghost" onClick={() => onOpenThread(targetThreadId)}>查看话题</Button> : null}
      </div>
    </li>
  )
}

export function MiniAppBrief({ brief, onOpenMiniApp, onOpenThread }: Pick<FocusViewProps, 'brief' | 'onOpenMiniApp' | 'onOpenThread'>) {
  const items = brief.filter((entry) => isWhitelistedBriefingEvent(entry.latest))
  if (!items.length) return null
  return (
    <StateSection title="小应用进展" icon={AppWindow}>
      <ul className="divide-y divide-[var(--damiao-border-hairline)]">
        {items.map((entry) => <MiniAppBriefItem key={entry.latest.seq} entry={entry} onOpenMiniApp={onOpenMiniApp} onOpenThread={onOpenThread} />)}
      </ul>
    </StateSection>
  )
}

export function FocusView({ api, queriesEnabled = true, brief, onOpenThread, onOpenMiniApp, onJumpToMessage, onStartTodo, onOpenSensorSettings }: FocusViewProps) {
  const [selectedSource, setSelectedSource] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [now, setNow] = useState(Date.now)
  const historyId = useId()
  const state = useProactiveState(api, queriesEnabled)
  const reopen = useReopenProactiveTodo(api)
  const update = useUpdateProactiveTodo(api)
  const feeds = useProactiveFeeds(api, queriesEnabled)
  const data = queriesEnabled ? state.data : undefined
  const focus = data?.focus
  const openTodos = data?.todos.filter((todo) => todo.state === 'open') ?? []
  const historicalTodos = data?.todos.filter((todo) => todo.state !== 'open') ?? []
  const feedItems = queriesEnabled ? feeds.data?.pages.flatMap((page) => page.feeds) ?? [] : []
  const sources = new Map<string, number>()
  for (const { source } of feedItems) sources.set(source, (sources.get(source) ?? 0) + 1)
  const activeSource = selectedSource !== null && sources.has(selectedSource) ? selectedSource : null
  const visibleFeeds = activeSource === null ? feedItems : feedItems.filter(({ source }) => source === activeSource)

  useEffect(() => {
    if (selectedSource !== null && feeds.isSuccess && !sources.has(selectedSource)) {
      setSelectedSource(null)
    }
  }, [selectedSource, feeds.isSuccess, feedItems])

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])

  function sourcePill(source: string | null, label: string, count: number) {
    return (
      <button key={source === null ? 'all' : `source:${source}`} type="button" aria-pressed={activeSource === source} title={label}
        className={cn(
          'inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-[var(--damiao-focus-color)]',
          activeSource === source
            ? 'border-[var(--damiao-border-strong)] bg-[var(--damiao-surface-active-pill)] font-medium shadow-[var(--damiao-shadow-pill)]'
            : 'border-transparent bg-[var(--damiao-surface-subtle)] text-[var(--damiao-text-secondary)] hover:bg-[var(--damiao-surface-subtle-hover)]',
        )}
        onClick={() => setSelectedSource(source)}
      >
        <span className="min-w-0 truncate">{label}</span>
        <span className={cn(muted, 'shrink-0 tabular-nums')}>{count}</span>
      </button>
    )
  }

  return (
    <div data-testid="focus-view" className="damiao-canvas-glow damiao-page-scroll min-h-0 min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-6xl">
        <section aria-label="正在办" className={cn(
          'mb-5 flex min-w-0 items-center gap-3 rounded-2xl border border-[var(--damiao-border-default)] px-3.5 sm:px-5',
          focus ? 'bg-[var(--damiao-surface-card)] py-3.5 shadow-[var(--damiao-shadow-card)]' : 'bg-[var(--damiao-surface-subtle)] py-2.5',
        )}>
          <span aria-hidden="true" className={cn('relative grid size-6 shrink-0 place-items-center rounded-full',
            focus ? 'bg-[var(--damiao-success-surface)] text-[var(--damiao-success-text)]' : 'bg-[var(--damiao-surface-chip)] text-[var(--damiao-text-muted)]')}>
            <span className={cn('size-2 rounded-full bg-current', focus && 'motion-safe:animate-pulse')} />
          </span>
          {focus ? (
            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <div className="min-w-0">
                <p className="text-xs font-medium text-[var(--damiao-success-text)]">正在办</p>
                <h2 className="mt-0.5 wrap-anywhere text-base leading-snug font-semibold tracking-tight">{focus.label}</h2>
              </div>
              <RelativeTime value={focus.startedAt} now={now} />
            </div>
          ) : !queriesEnabled || state.isPending ? (
            <p role="status" className={muted}>正在读取在跟的事…</p>
          ) : state.isError && !data ? (
            <div className="flex flex-wrap items-center gap-1">
              <p role="alert" className={muted}>暂时读不到在跟的事。</p>
              <Button size="xs" variant="ghost" disabled={state.isFetching} onClick={() => void state.refetch()}>重试</Button>
            </div>
          ) : <p className={muted}>当前没有正在办的事。</p>}
        </section>

        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_340px] lg:gap-6">
          <section aria-labelledby="focus-feeds-title" className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <h2 id="focus-feeds-title" className="text-base font-semibold tracking-tight">动态</h2>
              {data ? <p className={muted}>近 {data.preferences.windowHours} 小时</p> : null}
            </div>
            {feedItems.length ? (
              <div role="group" aria-label="按来源筛选" className="flex flex-wrap gap-1.5">
                {sourcePill(null, '全部', feedItems.length)}
                {[...sources].map(([source, count]) => sourcePill(source, source, count))}
              </div>
            ) : null}
            {visibleFeeds.length ? (
              <div className="space-y-3">
                {visibleFeeds.map((item) => <FeedCard key={item.id} item={item} now={now} />)}
              </div>
            ) : null}
            {!queriesEnabled || feeds.isPending || (feeds.isSuccess && !feedItems.length) ? (
              <div className="rounded-2xl border border-dashed border-[var(--damiao-border-default)] bg-[var(--damiao-surface-subtle)] px-4 py-6 text-center">
                {!queriesEnabled || feeds.isPending ? <p role="status" className={muted}>正在读取动态…</p> : <>
                  <p className={muted}>这段时间暂无动态。</p>
                  <EmptyStateAction onClick={onOpenSensorSettings}>去设置开启感知</EmptyStateAction>
                </>}
              </div>
            ) : null}
            {queriesEnabled && feeds.isError ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-subtle)] px-3 py-2">
                <p role="alert" className={muted}>{feeds.isFetchNextPageError ? '暂时加载不了更多动态。' : '暂时读不到动态。'}</p>
                {!feeds.isFetchNextPageError ? (
                  <Button size="xs" variant="ghost" disabled={feeds.isFetching} onClick={() => void feeds.refetch()}>重试</Button>
                ) : null}
              </div>
            ) : null}
            {queriesEnabled && feeds.hasNextPage ? (
              <Button className="w-full rounded-xl" disabled={feeds.isFetching} onClick={() => void feeds.fetchNextPage()}>
                {feeds.isFetchingNextPage ? <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" /> : null}
                {feeds.isFetchingNextPage ? '正在加载更多动态…' : feeds.isFetchNextPageError ? '重试加载更多动态' : '加载更多动态'}
              </Button>
            ) : null}
          </section>

          <aside aria-label="工作概览" className="damiao-focus-overview min-w-0 space-y-3 lg:sticky lg:self-start lg:overflow-y-auto">
            {data ? (
              <>
                <StateSection title="待办" icon={ListTodo} count={openTodos.length}>
                  {openTodos.length ? <>
                    <TodoList todos={openTodos} now={now} onJumpToMessage={onJumpToMessage}
                      onUpdate={(todo, nextState) => update.mutate({ todo, state: nextState })} busy={update.isPending} />
                    {update.isError ? <p role="alert" className={muted}>
                      {update.variables?.state === 'faded' ? '未能搁置待办' : '未能完成待办'}，请刷新后重试。
                    </p> : null}
                  </> : <>
                    <p className={muted}>当前没有待办。</p>
                    <EmptyStateAction onClick={onStartTodo}>去主对话记一件正在跟的事</EmptyStateAction>
                  </>}
                  {historicalTodos.length ? (
                    <div className="border-t border-[var(--damiao-border-hairline)] pt-1.5">
                      <Button size="xs" variant="ghost" className="w-full justify-between px-0" aria-expanded={historyOpen} aria-controls={historyId} onClick={() => setHistoryOpen(!historyOpen)}>
                        待办历史（{historicalTodos.length}）
                        <ChevronDown className={cn('size-3.5', historyOpen && 'rotate-180')} aria-hidden="true" />
                      </Button>
                      <div id={historyId} hidden={!historyOpen}>
                        {historyOpen ? <TodoList todos={historicalTodos} now={now} onReopen={(todo, undoVerified) => reopen.mutate({ todo, undoVerified })} busy={reopen.isPending} /> : null}
                        {reopen.isError ? <p role="alert" className={muted}>{reopen.variables?.undoVerified ? '未能撤销自动结案' : '未能重新打开待办'}，请刷新后重试。</p> : null}
                      </div>
                    </div>
                  ) : null}
                </StateSection>
                {data.facts.length ? (
                  <StateSection title="态势" icon={Activity}>
                    <ul className="divide-y divide-[var(--damiao-border-hairline)] text-sm">
                      {data.facts.map((fact) => (
                        <li key={fact.id} className="flex items-start gap-2 py-1.5">
                          <span className="min-w-0 wrap-anywhere">{fact.summary}</span>
                          {fact.impact === 'global' ? <Badge className="ml-auto shrink-0 rounded-full">全局</Badge> : null}
                        </li>
                      ))}
                    </ul>
                  </StateSection>
                ) : null}
              </>
            ) : null}
            <MiniAppBrief brief={brief} onOpenMiniApp={onOpenMiniApp} onOpenThread={onOpenThread} />
          </aside>
        </div>
      </div>
    </div>
  )
}
