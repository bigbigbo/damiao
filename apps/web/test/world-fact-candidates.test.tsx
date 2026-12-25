import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  ClientRequestId, EventSeq, MessageId, type AgentEvent, type Bootstrap, type Message, type ProactiveState,
  type WorldFact, type WorldFactCandidate, type WorldFactCandidateRef,
} from '@damiao/contracts'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Effect } from 'effect'
import { act, type ReactNode } from 'react'
import type { MainTimelineProps } from '../src/components/MainTimeline.js'
import { useProactiveFactCandidates, useTimelineMessages } from '../src/queries/hooks.js'
import { factCandidateBatchKey, queryKeys } from '../src/queries/keys.js'
import { applyBootstrapSnapshot, applySseEvent } from '../src/queries/sync.js'
import { createApiClient, type ApiClient } from '../src/services/api.js'
import { DecodeError, WorldFactCandidateError } from '../src/services/errors.js'
import { emptyOnboarding } from '../src/tea/onboarding.js'
import { mountDom } from './workspace-dom.js'

const createdAt = '2026-12-25T06:00:00.000Z'
const expiresAt = '2026-12-29T06:00:00.000Z'
const candidateExpiresAt = '2026-12-28T06:00:00.000Z'
const sourceLabel = '外部通知'
const summary = '同事林某明后两天请假'
const prefs: ProactiveState['preferences'] = {
  enabled: true, muted: false, engine: 'main', dailyUsdCap: 0, windowHours: 48, dailyMessages: 2, excludedSources: [], rules: [],
}
const timelineDefaults = {
  pendingDecisions: [], streamingDrafts: [], hasOlderMessages: false, isFetchingOlder: false, isLoading: false,
  onLoadOlder() {}, onOpenThreadById() {}, async onSendMessage() {}, async onAnswerDecision() {},
} satisfies Omit<MainTimelineProps, 'messages'>

function fixture(index: number, fields?: Partial<WorldFactCandidate>) {
  const candidate: WorldFactCandidate = {
    id: `candidate-${index}`, messageId: MessageId.make(`message-${index}`), factKey: `leave-${index}`, summary,
    impact: 'normal', scopeTags: [], deadlineAt: null, expiresAt, candidateExpiresAt, sourceLabel, evidenceFeedIds: [],
    observedAt: createdAt, existingSummary: null, status: 'pending', promotedFactId: null, version: 1,
    createdAt, updatedAt: createdAt, resolvedAt: null, ...fields,
  }
  const ref: WorldFactCandidateRef = {
    kind: 'world_fact_candidate', candidateId: candidate.id, factKey: candidate.factKey, summary: candidate.summary,
    expiresAt, deadlineAt: null, sourceLabel: candidate.sourceLabel,
  }
  const message: Message = {
    id: candidate.messageId, seq: EventSeq.make(index), role: 'assistant', threadId: null,
    content: '收到一条日程变更提醒。', refs: [ref], version: 1, createdAt,
  }
  return { candidate, message, ref }
}

function resolved(candidate: WorldFactCandidate, status: Exclude<WorldFactCandidate['status'], 'pending'>): WorldFactCandidate {
  return { ...candidate, status, version: candidate.version + 1, resolvedAt: createdAt,
    promotedFactId: status === 'confirmed' ? `fact-${candidate.id}` : null }
}

function promoted(candidate: WorldFactCandidate): WorldFact {
  const { factKey, summary, impact, scopeTags, observedAt, createdAt, updatedAt, deadlineAt, expiresAt } = candidate
  return { id: `fact-${candidate.id}`, factKey, summary, impact, scopeTags, observedAt, createdAt, updatedAt, deadlineAt, expiresAt,
    status: 'active', sourceRef: `desk:fact-candidate:${candidate.id}`, version: 1 }
}

function snapshot(messages: readonly Message[], nextBefore: EventSeq | null = null): Bootstrap {
  return { messages, nextBefore, cursorSeq: EventSeq.make(100), lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
    brief: [], pendingDecisions: [], enabledMiniApps: [] }
}

function event(type: AgentEvent['type'], entityId: string, eventSummary: AgentEvent['summary'] = null): AgentEvent {
  return { type, entityId, summary: eventSummary, seq: EventSeq.make(101), version: 1, createdAt }
}

function requestUrl(input: RequestInfo | URL) {
  return new URL(String(input), 'https://workspace.test')
}

function listed(url: URL, candidates: readonly WorldFactCandidate[]) {
  const ids = new Set(url.searchParams.get('ids')?.split(','))
  assert.ok(ids.size > 0 && ids.size <= 50)
  return Response.json({ candidates: candidates.filter(({ id }) => ids.has(id)) })
}

function fakeApi(fetchImpl: typeof fetch): ApiClient {
  return createApiClient({ getToken: () => 'fixture', fetchImpl })
}

async function mount(t: TestContext) {
  const { window, restore } = mountDom()
  const [{ createRoot }, { MainTimeline }, { FocusView }] = await Promise.all([
    import('react-dom/client'), import('../src/components/MainTimeline.js'), import('../src/components/FocusView.js'),
  ])
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const flush = () => act(() => new Promise<void>((resolve) => notifyManager.schedule(resolve)))
  t.after(async () => {
    await act(() => client.cancelQueries())
    await flush()
    await act(() => root.unmount())
    client.clear()
    restore()
  })
  const query = <E extends HTMLElement = HTMLElement>(selector: string) => window.document.querySelector<E>(selector)
  const card = (message: Message) => query(`[data-testid="message-item-${message.id}"] ul[aria-label="外部线索"] li`)!
  const buttons = (message: Message) => [...card(message).querySelectorAll('button')]
  const button = (message: Message, label: string) => buttons(message).find(({ textContent }) => textContent === label)!
  async function until(condition: () => boolean, label: string) {
    for (let i = 0; i < 100; i++) {
      if (condition()) return
      await flush()
    }
    assert.fail(label)
  }
  function Timeline({ api, messages, historyMessages, ...props }: {
    api: ApiClient; messages: readonly Message[]; historyMessages?: readonly Message[]
  } & Partial<MainTimelineProps>) {
    const candidates = useProactiveFactCandidates(api, true, messages, historyMessages)
    return <MainTimeline {...timelineDefaults} {...props} messages={historyMessages ?? messages} factCandidates={candidates} />
  }
  return {
    client, query, card, buttons, button, until, flush, Timeline, FocusView,
    render: (content: ReactNode) => act(() => root.render(<QueryClientProvider client={client}>{content}</QueryClientProvider>)),
    click: (target: HTMLElement) => act(async () => { target.click() }),
  }
}

test('内联展示外部线索与更新提示，分享图只导出正文，确认后 FocusView 刷新普通态势', async (t) => {
  const ui = await mount(t)
  const { Timeline, FocusView } = ui
  const ordinary = fixture(1)
  const html = '<script>示例</script>'
  const markdown = '**原样保留** [文字](https://example.test)'
  const update = fixture(2, { id: '<b>线索</b>', summary: html, sourceLabel: '<img src=x>', existingSummary: markdown })
  const message = { ...ordinary.message, refs: [...ordinary.message.refs,
    { kind: 'world_fact_candidate', candidateId: 'invalid,ref' },
    { kind: 'capability_suggestion', category: 'sensors', targetTab: 'sensors', reasonSummary: '检查动态来源' },
  ] }
  let facts: WorldFact[] = []
  let stateReads = 0
  const api = fakeApi(async (input) => {
    const url = requestUrl(input)
    if (url.pathname.endsWith('/fact-candidates')) {
      assert.deepEqual(url.searchParams.get('ids')?.split(','), [ordinary.candidate.id, update.candidate.id])
      return listed(url, [ordinary.candidate, update.candidate])
    }
    if (url.pathname.endsWith('/confirm')) {
      assert.equal(url.pathname, `/v1/proactive/fact-candidates/${ordinary.candidate.id}/confirm`)
      const fact = promoted(ordinary.candidate)
      facts = [fact]
      return Response.json({ candidate: resolved(ordinary.candidate, 'confirmed'), fact })
    }
    if (url.pathname.endsWith('/state')) {
      stateReads++
      return Response.json({ facts, preferences: prefs, focus: null, todos: [] })
    }
    assert.match(url.pathname, /\/feeds$/)
    return Response.json({ feeds: [], nextBefore: null })
  })
  const onboarding = { ...emptyOnboarding(), summary: {
    status: 'completed' as const, stateVersion: 1, claimId: null, messageId: null, messageSeq: null, error: null,
    mainTurnCount: 1, declinedCapabilities: [], capabilitySuggestionsEnabled: true,
    railSteps: { brainConnected: true, personaConfigured: true, orchestrationConfigured: true, railDismissed: true },
  } }
  await ui.render(<>
    <Timeline api={api} messages={[message, update.message]} onboarding={onboarding} capabilitySuggestions={{
      available: true, hidden: new Set(), onSkip() {}, onSettings() {}, async onDecline() {},
    }} />
    <FocusView api={api} brief={[]} />
  </>)
  await ui.until(() => ui.buttons(message).length === 2 && stateReads === 1, '候选和初始态势已加载')
  assert.match(ui.card(message).textContent!, /外部线索 · 待你确认外部通知同事林某明后两天请假有效至/)
  assert.ok(ui.card(message).querySelector(`time[datetime="${candidateExpiresAt}"]`))
  assert.ok(ui.query(`[data-testid="message-item-${message.id}"] [data-testid="capability-suggestion"]`))
  assert.equal(ui.buttons(message).map(({ textContent }) => textContent).join('/'), '加入态势/忽略')
  assert.ok(ui.card(update.message).textContent?.includes(`将更新已有态势：${markdown}`))
  assert.ok(ui.card(update.message).textContent?.includes(html))
  assert.ok(ui.card(update.message).textContent?.includes('<img src=x>'))
  assert.equal(ui.card(update.message).querySelector('script,img,strong,a,b'), null)
  assert.equal(ui.query('[data-testid="focus-view"]')?.textContent?.includes(summary), false)

  await ui.click(ui.query(`[data-testid="message-share-${message.id}"]`)!)
  await ui.until(() => Boolean(ui.query('[data-testid="share-card"]')), '分享预览已打开')
  const share = ui.query('[data-testid="share-card"]')!
  assert.ok(share.textContent?.includes(message.content))
  assert.doesNotMatch(share.textContent!, /外部线索|加入态势|忽略|同事林某/)
  await ui.click(ui.query('[aria-label="关闭分享"]')!)

  await ui.click(ui.button(message, '加入态势'))
  await ui.until(() => ui.card(message).textContent!.includes('已加入态势')
    && ui.query('[data-testid="focus-view"]')?.textContent?.includes(summary) === true, '确认回执和态势已刷新')
  assert.equal(stateReads, 2)
  assert.equal(ui.buttons(message).length, 0)
  assert.equal(ui.query('[data-testid="focus-view"]')?.textContent?.includes('全局'), false)
})

test('旧消息分页和 SSE 新消息重新水合只读的已忽略、已过期和已替代线索', async (t) => {
  const ui = await mount(t)
  const { Timeline } = ui
  const old = fixture(1, { status: 'dismissed' })
  const replaced = fixture(2, { status: 'superseded' })
  const expired = fixture(4, { status: 'expired' })
  const latest: Message = { ...fixture(3).message, refs: [] }
  const initial = snapshot([latest], latest.seq)
  const api = fakeApi(async (input) => {
    const url = requestUrl(input)
    if (url.pathname.endsWith('/fact-candidates')) return listed(url, [old.candidate, replaced.candidate, expired.candidate])
    assert.match(url.pathname, /\/messages$/)
    return Response.json(url.searchParams.has('before')
      ? { messages: [old.message, replaced.message], nextBefore: null }
      : { messages: [latest, expired.message], nextBefore: latest.seq })
  })
  function PagedTimeline() {
    const timeline = useTimelineMessages(api, true)
    return <Timeline api={api} messages={timeline.messages} hasOlderMessages={timeline.hasNextPage}
      onLoadOlder={() => void timeline.fetchNextPage()} />
  }
  applyBootstrapSnapshot(ui.client, initial)
  await ui.render(<PagedTimeline />)
  const loadOlder = [...ui.query('#root')!.querySelectorAll('button')].find(({ textContent }) => textContent?.includes('加载更早消息'))
  assert.ok(loadOlder)
  await ui.click(loadOlder)
  await ui.until(() => ui.card(old.message)?.textContent?.includes('已忽略') === true
    && ui.card(replaced.message)?.textContent?.includes('已被新线索替代') === true, '分页终态已水合')
  await act(() => applySseEvent(ui.client, api, event('message.created', expired.message.id, { role: 'assistant', threadId: null })))
  await ui.until(() => ui.card(expired.message)?.textContent?.includes('已过期') === true, 'SSE 消息终态已水合')
  for (const { message } of [old, replaced, expired]) assert.equal(ui.buttons(message).length, 0)

  // A reload has no browser-side candidate snapshots or command state to lean on.
  await ui.render(null)
  ui.client.clear()
  applyBootstrapSnapshot(ui.client, snapshot([old.message, replaced.message, expired.message]))
  await ui.render(<PagedTimeline />)
  await ui.until(() => [old, replaced, expired].every(({ message }) => Boolean(ui.card(message)?.querySelector('[role="status"]'))
    && ui.card(message).getAttribute('aria-busy') === 'false'), '刷新后的候选只来自服务端快照')
  for (const { message } of [old, replaced, expired]) assert.equal(ui.buttons(message).length, 0)
})

test('已加载主时间线和历史窗口统一去重，查询永远不超过每批 50 个', async (t) => {
  const ui = await mount(t)
  const { Timeline } = ui
  const fixtures = Array.from({ length: 63 }, (_, index) => fixture(index + 1))
  const requests: string[][] = []
  const api = fakeApi(async (input) => {
    const url = requestUrl(input)
    requests.push(url.searchParams.get('ids')!.split(','))
    return listed(url, fixtures.map(({ candidate }) => candidate))
  })
  const live = fixtures.slice(0, 53).map(({ message }) => message)
  const history = fixtures.slice(50).map(({ message }) => message)
  const duplicate = { ...history[0], id: MessageId.make('unrelated-message'), seq: EventSeq.make(70) }
  await ui.render(<Timeline api={api} messages={live} historyMessages={[...history, duplicate]} />)
  await ui.until(() => ui.buttons(history.at(-1)!).length === 2, '最后一批线索已加载')
  assert.deepEqual(requests.map(({ length }) => length).sort((a, b) => a - b), [13, 50])
  assert.equal(new Set(requests.flat()).size, 63)
  assert.equal(ui.buttons(duplicate).length, 0, '不允许其他消息借用线索引用')
})

test('双击不重复提交，弱网重试保留请求 ID，忽略后延迟 GET 不复活按钮', async (t) => {
  const ui = await mount(t)
  const { Timeline } = ui
  const { candidate, message } = fixture(1)
  const first = Promise.withResolvers<Response>()
  const staleGet = Promise.withResolvers<Response>()
  const began = Promise.withResolvers<void>()
  const posts: { action: string; clientRequestId: string; expectedVersion: number }[] = []
  let holdGet = false
  let failGet = false
  let confirmations = 0
  const api = fakeApi(async (input, init) => {
    const url = requestUrl(input)
    if (init?.method !== 'POST') {
      if (holdGet) { began.resolve(); return staleGet.promise }
      if (failGet) throw new TypeError('offline')
      return listed(url, [candidate])
    }
    const action = url.pathname.split('/').at(-1)!
    posts.push({ action, ...JSON.parse(String(init.body)) })
    if (action === 'confirm') {
      if (++confirmations === 1) return first.promise
      return Response.json({ code: 'fact_board_full', candidate, message: '请先作废一条已有态势。' }, { status: 422 })
    }
    return Response.json({ candidate: resolved(candidate, 'dismissed') })
  })
  await ui.render(<Timeline api={api} messages={[message]} />)
  await ui.until(() => ui.buttons(message).length === 2, '候选已加载')
  const confirm = ui.button(message, '加入态势')
  await act(async () => { confirm.click(); confirm.click(); ui.button(message, '忽略').click() })
  await ui.until(() => ui.card(message).getAttribute('aria-busy') === 'true', '操作期间卡片处于忙碌状态')
  assert.equal(posts.length, 1)
  assert.ok(ui.buttons(message).every(({ disabled }) => disabled))
  failGet = true
  await act(async () => { first.reject(new TypeError('offline')) })
  await ui.until(() => ui.client.getQueryState(factCandidateBatchKey([candidate.id]))?.status === 'error'
    && ui.card(message).textContent!.includes('未收到操作结果') && !confirm.disabled, '操作和重新读取均失败后仍允许幂等重试')
  await ui.click(confirm)
  await ui.until(() => ui.card(message).textContent!.includes('请先作废一条已有态势。'), '重试收到白板满提示')
  assert.deepEqual(posts[1], posts[0])

  holdGet = true
  await act(async () => {
    await applySseEvent(ui.client, api, event('proactive.changed', 'fact_candidates'))
    await began.promise
  })
  await ui.click(ui.button(message, '忽略'))
  await ui.until(() => ui.card(message).textContent!.includes('已忽略'), '忽略已结算')
  assert.notEqual(posts[2].clientRequestId, posts[0].clientRequestId)
  assert.equal(posts[2].expectedVersion, posts[0].expectedVersion)
  await act(async () => {
    staleGet.resolve(Response.json({ candidates: [candidate] }))
    await ui.client.getQueryCache().find({ queryKey: factCandidateBatchKey([candidate.id]) })?.promise
  })
  await ui.flush()
  assert.match(ui.card(message).textContent!, /已忽略/)
  assert.equal(ui.buttons(message).length, 0)
})

test('409 和 422 保留原地提示，按最新版本与终态控制可用操作', async (t) => {
  const ui = await mount(t)
  const { Timeline } = ui
  const cases = [
    { code: 'fact_board_full', status: 422, detail: '态势白板已满。请在对话中让助手先作废一条。', hint: /请在对话中让助手先作废一条/ },
    { code: 'fact_expired', status: 422, detail: '这条态势的有效期已过。', hint: /有效期已过/ },
    { code: 'global_fact_protected', status: 409, hint: /已有全局态势，外部线索不会自动覆盖/ },
    { code: 'candidate_expired', status: 409, hint: /已过确认期限/ },
    { code: 'version_conflict', status: 409, hint: /请核对最新内容/ },
    { code: 'candidate_not_pending', status: 409, hint: /已同步最新状态/ },
  ].map((row, index) => ({ ...row, ...fixture(index + 1) }))
  const [full, factExpired, global, expired, version, settled] = cases
  const nextVersion = { ...version.candidate, version: 2, summary: '同事林某假期变更为一天' }
  const attempts: { clientRequestId: string; expectedVersion: number }[] = []
  const api = fakeApi(async (input, init) => {
    const url = requestUrl(input)
    if (url.pathname.endsWith('/fact-candidates')) return listed(url, cases.map(({ candidate }) => candidate))
    const id = url.pathname.split('/').at(-2)
    const row = cases.find(({ candidate }) => candidate.id === id)!
    const command = JSON.parse(String(init?.body))
    if (row === version) {
      attempts.push(command)
      if (command.expectedVersion === nextVersion.version) {
        return Response.json({ candidate: resolved(nextVersion, 'confirmed'), fact: promoted(nextVersion) })
      }
    }
    const candidate = row === expired ? resolved(row.candidate, 'expired') : row === settled ? resolved(row.candidate, 'superseded')
      : row === version ? nextVersion : row.candidate
    return Response.json({ code: row.code, candidate, message: row.detail }, { status: row.status })
  })
  await ui.render(<Timeline api={api} messages={cases.map(({ message }) => message)} />)
  await ui.until(() => ui.buttons(settled.message).length === 2, '所有候选加载完成')
  for (const row of cases) {
    await ui.click(ui.button(row.message, '加入态势'))
    const alert = () => ui.card(row.message).querySelector('[role="alert"]')
    await ui.until(() => Boolean(alert()), `显示 ${row.code} 提示`)
    assert.match(alert()!.textContent!, row.hint)
  }
  assert.ok(ui.buttons(full.message).every(({ disabled }) => !disabled))
  assert.match(ui.card(full.message).textContent!, /待你确认/)
  assert.equal(ui.button(global.message, '加入态势').disabled, true)
  assert.equal(ui.button(global.message, '忽略').disabled, false)
  for (const row of [factExpired, expired, settled]) {
    assert.equal(ui.buttons(row.message).length, 0)
    assert.match(ui.card(row.message).textContent!, row === settled ? /已被新线索替代/ : /已过期/)
  }
  assert.ok(ui.card(version.message).textContent?.includes(nextVersion.summary))
  await act(async () => {
    await applySseEvent(ui.client, api, event('proactive.changed', 'fact_candidates'))
    await ui.client.getQueryCache().find({ queryKey: factCandidateBatchKey(cases.map(({ candidate }) => candidate.id)) })?.promise
  })
  await ui.flush()
  assert.equal(ui.buttons(factExpired.message).length, 0, '同版本的 pending GET 不能覆盖 fact_expired')
  assert.equal(ui.button(global.message, '加入态势').disabled, true)
  await ui.click(ui.button(version.message, '加入态势'))
  await ui.until(() => ui.card(version.message).textContent!.includes('已加入态势'), '新版本确认成功')
  assert.deepEqual(attempts.map(({ expectedVersion }) => expectedVersion), [1, 2])
  assert.notEqual(attempts[0].clientRequestId, attempts[1].clientRequestId)
})

test('HTTP 错误保留结构，越界查询在发送前由共享契约拒绝', async () => {
  const { candidate } = fixture(1)
  let calls = 0
  const api = fakeApi(async (input) => {
    calls++
    const dismiss = requestUrl(input).pathname.endsWith('/dismiss')
    return Response.json(dismiss ? { code: 'candidate_expired', candidate: resolved(candidate, 'expired') }
      : { code: 'fact_board_full', candidate, message: '态势白板已满。' }, { status: dismiss ? 409 : 422 })
  })
  await assert.rejects(Effect.runPromise(api.listFactCandidates({ ids: Array.from({ length: 51 }, (_, i) => `${i}`) })), DecodeError)
  assert.equal(calls, 0)
  const command = { expectedVersion: 1, clientRequestId: ClientRequestId.make('fixture-request') }
  await assert.rejects(Effect.runPromise(api.confirmFactCandidate(candidate.id, command)), (error) =>
    error instanceof WorldFactCandidateError && error.status === 422 && error.body.code === 'fact_board_full'
    && error.body.message === '态势白板已满。' && error.body.candidate.status === 'pending')
  await assert.rejects(Effect.runPromise(api.dismissFactCandidate(candidate.id, command)), (error) =>
    error instanceof WorldFactCandidateError && error.status === 409 && error.body.code === 'candidate_expired'
    && error.body.candidate.status === 'expired')
})

test('SSE 只失效对应查询，重连与初始 GET 交错时重新读取权威状态', async (t) => {
  const ui = await mount(t)
  const { Timeline } = ui
  const { candidate, message } = fixture(1)
  const first = Promise.withResolvers<Response>()
  let reads = 0
  let authoritative = resolved(candidate, 'dismissed')
  const api = fakeApi(async (input) => ++reads === 1 ? first.promise : listed(requestUrl(input), [authoritative]))
  const otherQueries = [queryKeys.proactiveState, queryKeys.proactiveFeeds, queryKeys.proactiveRuns, queryKeys.liveActivity]
  for (const key of otherQueries) ui.client.setQueryData(key, {})
  await ui.render(<Timeline api={api} messages={[message]} />)
  await ui.until(() => reads === 1, '初次 GET 已在途')
  assert.match(ui.card(message).textContent!, /正在读取线索状态/)
  assert.equal(ui.buttons(message).length, 0)

  await act(() => applySseEvent(ui.client, api, event('proactive.changed', 'fact_candidates')))
  await ui.until(() => ui.card(message).textContent!.includes('已忽略'), 'SSE 不复用事件之前的首个请求')
  assert.equal(reads, 2)
  assert.ok(otherQueries.every((key) => ui.client.getQueryState(key)?.isInvalidated === false))
  await act(async () => { first.resolve(Response.json({ candidates: [candidate] })) })
  assert.equal(ui.buttons(message).length, 0)
  await act(() => applySseEvent(ui.client, api, event('proactive.changed', 'facts')))
  assert.equal(ui.client.getQueryState(queryKeys.proactiveState)?.isInvalidated, true)
  assert.equal(reads, 2)

  authoritative = { ...authoritative, version: 3 }
  await act(async () => { applyBootstrapSnapshot(ui.client, snapshot([message])) })
  await ui.until(() => reads === 3, '重连快照触发重新拉取')
  assert.match(ui.card(message).textContent!, /已忽略/)
})
