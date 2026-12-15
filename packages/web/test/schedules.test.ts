import assert from 'node:assert/strict'
import test from 'node:test'
import { ClientRequestId, EventSeq, MessageId, type Schedule, type ScheduleAction, type ScheduleRun } from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Effect } from 'effect'
import { createApiClient, type ApiClient } from '../src/services/api.js'
import { queryKeys } from '../src/queries/keys.js'
import { applySseEvent } from '../src/queries/sync.js'
import { mountDom } from './workspace-dom.js'

test('ScheduleSection runs open schedules, shows pending and server-side running states, and displays action errors', async (context) => {
  const { window, restore } = mountDom()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { ScheduleSection } = await import('../src/components/ScheduleSection.js')
  const { useSchedules } = await import('../src/queries/hooks.js')
  const { document } = window
  const root = createRoot(document.getElementById('root')!)
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  context.after(async () => {
    await act(() => root.unmount())
    queryClient.clear()
    restore()
  })
  const when = '2026-11-26T01:00:00.000Z'
  const item: Schedule = {
    id: 'report/1', title: '检查报告', kind: 'readonly_query', queryPrompt: '汇总报告', messageText: null, reportMode: 'on_change',
    originMessageId: MessageId.make('user'), threadId: null, focusId: null, timezone: 'UTC', rule: { kind: 'daily', time: '09:00' },
    nextFireAt: when, status: 'active', version: 3, consecutiveFailures: 0, lastFiredAt: null, lastError: null,
    createdAt: when, updatedAt: when, runs: [],
  }
  const states = ['paused', 'needs_attention', 'cancelled', 'completed'] as const
  let others = states.map((status) => ({ ...item, id: status, status, nextFireAt: null }))
  const requests: Array<{ path: string; method?: string; body: unknown }> = []
  const first = Promise.withResolvers<Response>()
  let active = item
  let reads = 0
  let errorStatus = 409
  const actionError = '时间约定已变更，请刷新后再试'
  const api = createApiClient({
    getToken: () => 'token',
    generateRequestId: () => ClientRequestId.make(`run-now-${requests.length + 1}`),
    async fetchImpl(path, init) {
      if (path === '/v1/schedules') {
        reads += 1
        return Response.json({ items: [active, ...others], legacy: [] })
      }
      requests.push({ path: String(path), method: init?.method, body: JSON.parse(String(init?.body)) })
      if (requests.length === 1) return first.promise
      if (path === '/v1/schedules/paused/resume') return Response.json({ error: actionError }, { status: 409 })
      return Response.json({ error: errorStatus === 409 ? '当前已有其他后台定时任务正在运行，请稍后再试' : '推理服务尚未就绪，暂无法立即运行' },
        { status: errorStatus })
    },
  })
  function Panel() {
    return createElement(ScheduleSection, { api, schedules: useSchedules(api) })
  }
  await act(() => root.render(createElement(QueryClientProvider, { client: queryClient, children: createElement(Panel) })))
  const row = (id: string) => document.querySelector(`[data-testid="focus-schedule-${id}"]`)
  const button = (id: string, label: string) => [...(row(id)?.querySelectorAll('button') ?? [])]
    .find((element) => element.textContent?.trim() === label)
  async function waitFor(check: () => unknown) {
    for (let attempt = 0; attempt < 30 && !check(); attempt++) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }
    assert.ok(check())
  }
  await waitFor(() => row(item.id))
  for (const id of [item.id, 'paused', 'needs_attention']) assert.equal(button(id, '立即运行')?.disabled, false)
  for (const id of ['cancelled', 'completed']) assert.equal(button(id, '立即运行'), undefined)
  assert.ok(button(item.id, '立即运行')?.querySelector('svg.lucide-play'))
  assert.match(button(item.id, '立即运行')!.className, /--damiao-text-primary/)
  await act(() => button(item.id, '立即运行')!.click())
  await waitFor(() => button(item.id, '运行中')?.disabled)
  assert.ok(button(item.id, '运行中')?.querySelector('svg.motion-safe\\:animate-spin'))
  await act(() => button(item.id, '运行中')!.click())
  assert.deepEqual(requests, [{
    path: '/v1/schedules/report%2F1/run-now', method: 'POST', body: { expectedVersion: 3, clientRequestId: 'run-now-1' },
  }])
  active = { ...item, version: 4, runs: [{
    id: 'run', scheduleId: item.id, scheduledAt: when, actualStartedAt: when, finishedAt: null, status: 'running',
    missedCount: 0, deliveredMessageId: null, deliveredThreadId: null, tokensUsed: 0, summary: null, error: null,
  }] }
  others = others.map((schedule) => schedule.id === 'paused' ? {
    ...schedule, runs: [{ ...active.runs[0]!, id: 'paused-run', scheduleId: schedule.id }],
  } : schedule)
  await act(() => first.resolve(Response.json(active)))
  await waitFor(() => reads >= 2 && button('paused', '运行中')?.disabled)
  assert.equal(button(item.id, '运行中')?.disabled, true)
  assert.equal(button(item.id, '暂停')?.disabled, true)
  assert.equal(button('paused', '恢复')?.disabled, true)
  assert.equal(button(item.id, '取消')?.disabled, false)
  assert.equal(button('paused', '取消')?.disabled, false)
  active = { ...active, version: 5, runs: [{ ...active.runs[0]!, status: 'delivered', finishedAt: when }] }
  others = others.map((schedule) => schedule.id === 'paused' ? { ...schedule, runs: [] } : schedule)
  await act(async () => applySseEvent(queryClient, api, { seq: EventSeq.make(5), entityId: item.id,
    type: 'schedule.updated', summary: {}, version: 5, createdAt: when }))
  await waitFor(() => button(item.id, '立即运行'))
  await act(() => button('paused', '立即运行')!.click())
  await waitFor(() => row('paused')?.querySelector('[role="alert"]')?.textContent === '当前已有其他后台定时任务正在运行，请稍后再试')
  assert.equal(button('paused', '立即运行')?.disabled, false)
  const alerts = () => [...row('paused')!.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent)
  await act(() => button('paused', '恢复')!.click())
  await waitFor(() => alerts().length === 1 && alerts()[0]?.includes(actionError))
  await act(() => button('paused', '立即运行')!.click())
  await waitFor(() => alerts().length === 1 && alerts()[0] === '当前已有其他后台定时任务正在运行，请稍后再试')
  errorStatus = 400
  await act(() => button('needs_attention', '立即运行')!.click())
  await waitFor(() => row('needs_attention')?.querySelector('[role="alert"]')?.textContent === '推理服务尚未就绪，暂无法立即运行')
})

test('FocusView schedules disclose instructions and runs, update via SSE, and can pause, resume and cancel', async (context) => {
  const { window, restore } = mountDom()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { FocusView } = await import('../src/components/FocusView.js')
  const { document } = window
  const root = createRoot(document.getElementById('root')!)
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  context.after(async () => {
    await act(() => root.unmount())
    queryClient.clear()
    restore()
  })
  const when = '2026-11-26T01:00:00.000Z'
  let schedule: Schedule = {
    id: 's-1', title: '交周报', kind: 'reminder', messageText: '提交周报', queryPrompt: null, reportMode: 'always', originMessageId: MessageId.make('user'),
    threadId: null, focusId: null, timezone: 'Asia/Shanghai', rule: { kind: 'weekdays', time: '09:00' }, nextFireAt: when,
    status: 'active', version: 1, consecutiveFailures: 0, lastFiredAt: null, lastError: null, createdAt: when, updatedAt: when, runs: [],
  }
  let reads = 0
  const actions: ScheduleAction[] = []
  const run: ScheduleRun = { id: 'run', scheduleId: schedule.id, scheduledAt: when, actualStartedAt: when, finishedAt: when,
    status: 'delivered', missedCount: 1, deliveredMessageId: MessageId.make('assistant'), deliveredThreadId: null, tokensUsed: 0,
    summary: '已经送达', error: null }
  const task: Schedule = { ...schedule, id: 's-2', title: '隔周 Handoff', kind: 'readonly_query', messageText: null,
    queryPrompt: '汇总下个迭代', rule: { kind: 'weekly', weekday: 4, time: '10:00', intervalWeeks: 2, anchorDate: '2026-11-26' },
    status: 'needs_attention', reportMode: 'on_change', nextFireAt: null }
  const failed: Schedule = { ...task, id: 's-3', title: '午间检查', queryPrompt: '核对更新', status: 'active', lastError: '连接超时',
    runs: [{ ...run, id: 'failed-run', scheduleId: 's-3', status: 'failed', summary: null, error: '连接超时' }] }
  const history: Schedule[] = [
    { ...schedule, id: 's-4', title: '已结束的约定', status: 'completed', nextFireAt: null },
    { ...schedule, id: 's-5', title: '已取消的约定', status: 'cancelled', nextFireAt: null },
  ]
  const legacy = [{ focusKey: 'F-15', title: '旧提醒', remindAt: when, status: 'needs_review', reason: '需要核实' }]
  let patrolReads = 0
  const api = {
    listSchedules: () => Effect.sync(() => { reads++; return { items: [schedule, task, failed, ...history], legacy } }),
    getAttentionLogs: () => Effect.sync(() => { patrolReads++; return { items: [] } }),
    changeSchedule: (id: string, action: ScheduleAction, version: number) => Effect.sync(() => {
      assert.equal(id, schedule.id)
      assert.equal(version, schedule.version)
      actions.push(action)
      schedule = { ...schedule, version: version + 1, status: action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'cancelled' }
      return schedule
    }),
  } as unknown as ApiClient
  const render = () => act(() => root.render(createElement(QueryClientProvider, { client: queryClient, children: createElement(FocusView, {
    api, brief: [],
    onOpenThread() {},
  }) })))
  await render()
  async function waitFor(text: RegExp) {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (text.test(document.body.textContent ?? '')) return
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    }
    assert.match(document.body.textContent ?? '', text)
  }
  const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!
  const detailsToggle = (id: string) => byId(`focus-schedule-details-${id}`)
  const scheduleTab = byId('focus-tab-schedules')
  await waitFor(/时间约定 3/)
  assert.equal(scheduleTab.getAttribute('aria-selected'), 'false')
  assert.match(scheduleTab.textContent ?? '', /有异常/)
  assert.equal(document.querySelector('#focus-schedules-title'), null)
  await act(() => scheduleTab.click())
  assert.equal(scheduleTab.getAttribute('aria-selected'), 'true')
  await waitFor(/提醒.*交周报.*下次触发.*周一至周五 09:00.*Asia\/Shanghai/s)
  await waitFor(/定时任务.*隔周 Handoff.*每 2 周 周四 10:00.*有变化才告知/s)
  assert.equal(byId('focus-schedule-s-2').querySelector('[data-tone="warning"]')?.textContent?.trim(), '待处理')
  assert.ok(byId('focus-schedule-s-1').querySelector('[class*="--damiao-success-text"]'))
  assert.match(byId('focus-schedule-s-3').textContent ?? '', /上次：失败 11\/26 09:00 · 连接超时/)
  for (const item of history) assert.doesNotMatch(byId(`focus-schedule-${item.id}`).textContent ?? '', /下次触发/)
  await act(() => detailsToggle('s-3').click())
  const failureDetails = document.getElementById(detailsToggle('s-3').getAttribute('aria-controls')!)!
  const warning = [...failureDetails.querySelectorAll('p')].find((line) => line.textContent?.trim() === '连接超时')
  assert.ok(warning?.classList.contains('text-[var(--damiao-warning-text)]'))
  await act(() => detailsToggle('s-3').click())
  assert.doesNotMatch(document.body.textContent ?? '', /提交周报|汇总下个迭代|最近一次运行/)
  assert.equal(detailsToggle('s-2').getAttribute('aria-expanded'), 'false')
  await act(() => detailsToggle('s-2').click())
  assert.equal(detailsToggle('s-2').getAttribute('aria-expanded'), 'true')
  await waitFor(/任务指令.*汇总下个迭代.*最近一次运行/s)
  await act(() => detailsToggle('s-2').click())
  assert.doesNotMatch(document.body.textContent ?? '', /汇总下个迭代/)
  assert.equal(document.querySelector('section[aria-labelledby="focus-schedules-title"] > details')?.hasAttribute('open'), false)
  const before = reads
  schedule = { ...schedule, version: 2, rule: { kind: 'weekly', weekday: 4, time: '10:00', intervalWeeks: 2, anchorDate: '2026-11-26' },
    runs: [run, { ...run, id: 'older', summary: '更早的送达回执' }] }
  await act(async () => applySseEvent(queryClient, api, { seq: EventSeq.make(2), entityId: schedule.id,
    type: 'schedule.updated', summary: {}, version: 2, createdAt: when }))
  await waitFor(/上次：已送达 11\/26 09:00/)
  assert.doesNotMatch(document.body.textContent ?? '', /错过 1 次|更早的送达回执/)
  await act(() => detailsToggle('s-1').click())
  await waitFor(/最近一次运行.*已送达.*错过 1 次.*应执行.*实际.*已经送达/s)
  const older = byId('focus-schedule-s-1').querySelector('details')!
  assert.equal(older.open, false)
  await act(() => older.querySelector('summary')!.click())
  assert.equal(older.open, true)
  assert.ok(reads > before)
  async function click(label: string) {
    const target = [...byId('focus-schedule-s-1').querySelectorAll('button')].find((button) => button.textContent?.trim() === label)
    assert.ok(target, label)
    await act(() => target.click())
  }
  await click('暂停')
  await waitFor(/已暂停.*恢复/s)
  assert.match(document.body.textContent ?? '', /时间约定 3/)
  await click('恢复')
  await waitFor(/进行中.*暂停/s)
  await click('取消')
  assert.deepEqual(actions, ['pause', 'resume'])
  await click('确认取消')
  await waitFor(/已取消/)
  await waitFor(/时间约定 2/)
  assert.doesNotMatch(byId('focus-schedule-s-1').textContent ?? '', /下次触发/)
  assert.deepEqual(actions, ['pause', 'resume', 'cancel'])

  assert.equal(patrolReads, 0)
  await act(() => byId('focus-tab-records').click())
  const journalToggle = byId('patrol-journal-toggle')
  assert.equal(byId('focus-tab-records').getAttribute('aria-selected'), 'true')
  assert.equal(journalToggle.closest('[hidden]'), null)
  assert.equal(journalToggle.getAttribute('aria-expanded'), 'false')
  await act(() => journalToggle.click())
  await waitFor(/最近没有巡逻记录/)
  assert.equal(patrolReads, 1)
  await act(() => journalToggle.click())
  await act(() => byId('focus-tab-todo').click())
  await render()
  assert.equal(byId('focus-tab-todo').getAttribute('aria-selected'), 'true')

  async function setSchedules(items: Schedule[]) {
    await act(async () => {
      queryClient.setQueryData(queryKeys.schedules, { items, legacy })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  await setSchedules(history)
  assert.doesNotMatch(scheduleTab.textContent ?? '', /有异常/)
  await setSchedules([task])
  assert.match(scheduleTab.textContent ?? '', /有异常/)
  await setSchedules([{ ...failed, lastError: null }])
  assert.match(scheduleTab.textContent ?? '', /有异常/)
  await setSchedules([{ ...failed, status: 'cancelled', lastError: null, nextFireAt: null }])
  assert.doesNotMatch(scheduleTab.textContent ?? '', /有异常/)
})
