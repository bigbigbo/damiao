import type { Bootstrap, ProactiveState, ThreadId } from '@damiao/contracts'
import { useRef, useState, type ReactNode } from 'react'
import { useProactiveFeeds, useProactiveState, useSchedules, useUndoProactiveCompletion } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatShortTime, isWhitelistedBriefingEvent, presentBriefingItem } from '../services/payloads.js'
import { isOpenSchedule, ScheduleSection, scheduleNeedsAttention } from './ScheduleSection.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs.js'

interface FocusViewProps {
  readonly api: ApiClient
  readonly queriesEnabled?: boolean
  readonly brief: Bootstrap['brief']
  readonly onOpenThread?: (threadId: ThreadId) => void
  readonly onOpenMiniApp?: (appId: string) => void
}

const muted = 'text-sm text-[var(--damiao-text-secondary)]'
const datedTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})
const todoStates: Record<ProactiveState['todos'][number]['state'], string> = {
  open: '待办',
  done: '已完成',
  faded: '已消融',
  dismissed: '已搁置',
}

function StateSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="min-w-0 space-y-2 rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)] p-3">
      <h2 className="text-sm font-semibold">{title}</h2>
      {children}
    </section>
  )
}

function TodoList({ todos, onUndo, busy }: { todos: ProactiveState['todos'];
  onUndo?: (todo: ProactiveState['todos'][number]) => void; busy?: boolean }) {
  return (
    <ul className="divide-y divide-[var(--damiao-border-hairline)] text-sm">
      {todos.map((todo) => (
        <li key={todo.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 py-2">
          <span className="mr-auto wrap-anywhere">{todo.title}</span>
          <Badge variant="outline">{todo.origin === 'explicit' ? '明确交办' : '推断'}</Badge>
          {todo.needsReconfirmation ? <Badge variant="outline">旧续跑待重新确认</Badge> : null}
          {todo.state !== 'open' ? <Badge variant="outline">{todoStates[todo.state]}</Badge> : null}
          {onUndo && todo.state === 'done' && todo.closeReason === 'verified' && todo.undoUntil && Date.parse(todo.undoUntil) > Date.now() ? (
            <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => onUndo(todo)}>撤销自动结案</Button>
          ) : null}
          {todo.state === 'open' && todo.dueAt ? <time className={muted} dateTime={todo.dueAt}>截止 {datedTime.format(new Date(todo.dueAt))}</time> : null}
        </li>
      ))}
    </ul>
  )
}

export function MiniAppBrief({ brief, onOpenMiniApp, onOpenThread }: Pick<FocusViewProps, 'brief' | 'onOpenMiniApp' | 'onOpenThread'>) {
  const items = brief.filter((entry) => isWhitelistedBriefingEvent(entry.latest))
  if (!items.length) return null
  return (
    <StateSection title="小应用进展">
      <ul className="space-y-2 text-sm">
        {items.map((entry) => {
          const { appId, fullText, hasDistinctHeadline, headline, summaryText, targetThreadId } = presentBriefingItem(entry)
          return (
            <li key={entry.latest.seq} className="space-y-1 border-t border-[var(--damiao-border-hairline)] py-2">
              <details>
                <summary className="cursor-pointer wrap-anywhere">
                  {hasDistinctHeadline ? <span className="font-medium">{headline} · </span> : null}{summaryText}
                </summary>
                {fullText !== summaryText ? <p className="whitespace-pre-wrap wrap-anywhere">{fullText}</p> : null}
                <span className={muted}>合并次数：{entry.count} 次 · </span>
                <time dateTime={entry.latest.createdAt} className={muted}>{formatShortTime(entry.latest.createdAt)}</time>
              </details>
              {appId && onOpenMiniApp ? <Button size="xs" variant="ghost" onClick={() => onOpenMiniApp(appId)}>查看应用</Button> : null}
              {targetThreadId && onOpenThread ? <Button size="xs" variant="ghost" onClick={() => onOpenThread(targetThreadId)}>查看话题</Button> : null}
            </li>
          )
        })}
      </ul>
    </StateSection>
  )
}

export function FocusView({ api, queriesEnabled = true, brief, onOpenThread, onOpenMiniApp }: FocusViewProps) {
  const [activeTab, setActiveTab] = useState('overview')
  const scrollRef = useRef<HTMLDivElement>(null)
  const state = useProactiveState(api, queriesEnabled)
  const undo = useUndoProactiveCompletion(api)
  const feeds = useProactiveFeeds(api, queriesEnabled && activeTab === 'overview')
  const schedules = useSchedules(api, queriesEnabled)
  const scheduleItems = queriesEnabled ? schedules.data?.items : undefined
  const openTodos = state.data?.todos.filter((todo) => todo.state === 'open') ?? []
  const historicalTodos = state.data?.todos.filter((todo) => todo.state !== 'open') ?? []
  const feedItems = feeds.data?.pages.flatMap((page) => page.feeds) ?? []

  return (
    <div ref={scrollRef} data-testid="focus-view" className="damiao-canvas-glow damiao-safe-composer min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--damiao-bg-canvas)] px-3 pt-4 sm:px-5 sm:pt-6">
      <Tabs value={activeTab} onValueChange={(tab) => {
        setActiveTab(tab)
        scrollRef.current?.scrollTo?.({ top: 0 })
      }} className="mx-auto w-full max-w-4xl">
        <TabsList aria-label="在跟的事分区" className="gap-2 bg-transparent px-0 py-1.5">
          <TabsTrigger value="overview" data-testid="focus-tab-overview">状态</TabsTrigger>
          <TabsTrigger value="schedules" data-testid="focus-tab-schedules">
            时间约定 <Badge className="tabular-nums">{scheduleItems?.filter(isOpenSchedule).length ?? '…'}</Badge>
            {scheduleItems?.some(scheduleNeedsAttention) ? (
              <span className="text-[var(--damiao-warning-text)]"><span aria-hidden="true">●</span><span className="sr-only">有异常</span></span>
            ) : null}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="overview" className="space-y-3 px-0 pt-3 pb-1">
          {!queriesEnabled || state.isPending ? (
            <p role="status" className={muted}>正在读取在跟的事…</p>
          ) : state.isError && !state.data ? (
            <p role="alert" className={muted}>暂时读不到在跟的事。 <Button size="xs" onClick={() => void state.refetch()}>重试</Button></p>
          ) : state.data ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <StateSection title="正在办">
                <p className="wrap-anywhere text-sm">{state.data.focus?.label ?? '当前没有正在办的事。'}</p>
              </StateSection>
              <StateSection title="态势">
                {state.data.facts.length ? (
                  <ul className="space-y-2 text-sm">
                    {state.data.facts.map((fact) => <li className="wrap-anywhere" key={fact.id}>{fact.summary}</li>)}
                  </ul>
                ) : <p className={muted}>当前没有态势记录。</p>}
              </StateSection>
              <StateSection title="待办">
                {openTodos.length ? <TodoList todos={openTodos} /> : <p className={muted}>当前没有待办。</p>}
                {historicalTodos.length ? (
                  <details>
                    <summary className={`cursor-pointer ${muted}`}>待办历史（{historicalTodos.length}）</summary>
                    <TodoList todos={historicalTodos} onUndo={(todo) => undo.mutate(todo)} busy={undo.isPending} />
                    {undo.isError ? <p role="alert" className={muted}>未能撤销自动结案，请刷新后重试。</p> : null}
                  </details>
                ) : null}
              </StateSection>
              <StateSection title="来源消息">
                <p className={muted}>最近 {state.data.preferences.windowHours} 小时的感知消息</p>
                {feeds.isPending ? <p role="status" className={muted}>正在读取来源消息…</p> : null}
                {feedItems.length ? (
                  <ul className="divide-y divide-[var(--damiao-border-hairline)]">
                    {feedItems.map((item) => (
                      <li key={item.id} className="py-2">
                        <details>
                          <summary className="cursor-pointer wrap-anywhere text-sm">
                            {item.source}{item.sender ? ` · ${item.sender}` : ''}{' '}
                            <time className="text-xs text-[var(--damiao-text-muted)]" dateTime={item.occurredAt}>{datedTime.format(new Date(item.occurredAt))}</time>
                          </summary>
                          {item.channelId ? <p className={muted}>渠道：{item.channelId}</p> : null}
                          <p className="mt-1 whitespace-pre-wrap wrap-anywhere text-sm">{item.content}</p>
                        </details>
                      </li>
                    ))}
                  </ul>
                ) : feeds.isSuccess ? <p className={muted}>暂无来源消息。</p> : null}
                {feeds.isError ? <p role="alert" className={muted}>暂时读不到来源消息。 {!feeds.hasNextPage ? <Button size="xs" onClick={() => void feeds.refetch()}>重试</Button> : null}</p> : null}
                {feeds.hasNextPage ? <Button size="xs" disabled={feeds.isFetching} onClick={() => void feeds.fetchNextPage()}>更多来源消息</Button> : null}
              </StateSection>
            </div>
          ) : null}
          <MiniAppBrief brief={brief} onOpenMiniApp={onOpenMiniApp} onOpenThread={onOpenThread} />
        </TabsContent>
        <TabsContent value="schedules" className="px-0 pt-3 pb-1">
          {queriesEnabled ? <ScheduleSection api={api} schedules={schedules} /> : <p className={muted}>时间约定暂不可用。</p>}
        </TabsContent>
      </Tabs>
    </div>
  )
}
