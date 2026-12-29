import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventSeq, MessageId, ThreadId, type ActionReceiptView, type BrainDelta, type BrainFailure, type BrainQueueSnapshot, type Message, type MessagePage, type MessageReadReceipt, type Thread, type TurnBlock, type TurnTraceRef } from '@damiao/contracts'
import { notifyManager, QueryClient, QueryClientProvider, QueryObserver, type InfiniteData } from '@tanstack/react-query'
import { Effect } from 'effect'
import { groupTurnBlocks, projectBrainDelta } from '../src/queries/activityProjection.js'
import { createWorkspaceQueryClient } from '../src/queries/client.js'
import { queryKeys, type StreamingDraft } from '../src/queries/keys.js'
import { applyBrainDelta, applySseEvent } from '../src/queries/sync.js'
import { createApiClient } from '../src/services/api.js'
import { decodeBrainDeltaFrame } from '../src/services/sse.js'
import { emptyOnboarding } from '../src/tea/onboarding.js'
import { mountDom } from './workspace-dom.js'

const updatedAt = '2026-01-02T03:04:05.000Z'
const source = MessageId.make('trace-source')
const replyId = MessageId.make('trace-reply')
const base: BrainDelta = { messageId: source, threadId: null, text: '' }
const thought = `完整开头 ${'思考细节 '.repeat(400)} 完整末尾`
const tool = (id: string, toolName: string, status: 'running' | 'done' = 'done') =>
  ({ id, kind: 'tool' as const, toolName, label: `Lookup ${id}`, status, durationMs: 42 })

test('block SSE decodes and projects full text, elapsed thinking, contiguous tools, and legacy frames', async () => {
  const send = async (delta: BrainDelta) => Effect.runPromise(decodeBrainDeltaFrame({
    event: 'brain.delta', data: JSON.stringify(delta),
  }))
  const frame = (part: Omit<NonNullable<BrainDelta['block']>, 'at'>, delta: Partial<BrainDelta> = {}): BrainDelta =>
    ({ ...base, ...delta, block: { ...part, at: delta.thinkingDelta ? 200 : part.action === 'end' ? 1_100 : 100 } })
  const start = { id: 'think', kind: 'thinking' as const, action: 'start' as const }
  const events = [
    frame(start), frame({ ...start, action: 'append' }, { thinkingDelta: thought.slice(0, 900) }),
    frame({ ...start, action: 'append' }, { thinkingDelta: thought.slice(900) }),
    frame({ ...start, action: 'end', content: thought }),
    frame({ id: 'report', kind: 'text', action: 'append' }, { text: 'Progress' }),
    { ...base, step: tool('read', 'read', 'running') },
    { ...base, step: tool('search', 'grep') },
    frame({ id: 'missing-start', kind: 'thinking', action: 'end', content: 'Recovered from end snapshot' }),
    { ...base, step: tool('read', 'read') },
    { ...base, step: tool('list', 'ls') },
    frame({ id: 'final', kind: 'text', action: 'append' }, { text: 'Final' }),
    frame({ id: 'final', kind: 'text', action: 'end', final: true }),
  ]
  let state: Record<string, StreamingDraft> = {}
  for (const [index, raw] of events.entries()) {
    state = projectBrainDelta(state, await send(raw), updatedAt)
    if (index === 2) {
      const live = state[source]!.blocks?.[0]
      assert.ok(live?.kind === 'thinking')
      assert.equal(live.text, thought)
    }
  }
  const draft = state[source]!
  const blocks = draft.blocks!
  assert.deepEqual(blocks.map(({ kind, id }) => [kind, id]), [
    ['thinking', 'think'], ['text', 'report'], ['tool', 'read'], ['tool', 'search'],
    ['thinking', 'missing-start'], ['tool', 'list'], ['text', 'final'],
  ])
  assert.deepEqual(blocks[0], { id: 'think', kind: 'thinking', text: thought, startedAt: 100, endedAt: 1_100, durationMs: 1_000, status: 'done' })
  assert.equal(draft.thinking, thought)
  assert.equal(draft.finalTextId, 'final')
  assert.deepEqual(groupTurnBlocks(blocks).flatMap((row) => row.kind === 'tools' ? [row.tools.map(({ id, status }) => [id, status])] : []),
    [[['read', 'done'], ['search', 'done']], [['list', 'done']]])

  const legacy: BrainDelta[] = [
    { ...base, thinkingDelta: thought, phase: 'thinking' },
    { ...base, step: tool('legacy', 'read'), phase: 'tool' },
    { ...base, text: 'A' }, { ...base, text: 'B' },
  ]
  state = {}
  for (const raw of legacy) state = projectBrainDelta(state, await send(raw), updatedAt)
  assert.equal(state[source]?.content, 'AB')
  assert.equal(state[source]?.thinking, thought)
  assert.deepEqual(state[source]?.blocks?.map(({ kind, status }) => [kind, status]),
    [['thinking', 'done'], ['tool', 'done'], ['text', 'streaming']])
})

function message(role: Message['role'], fields: Partial<Message> = {}): Message {
  return {
    id: role === 'assistant' ? replyId : source,
    role, content: role === 'assistant' ? '**Final answer**' : 'Find the answer',
    seq: EventSeq.make(role === 'assistant' ? 2 : 1),
    threadId: null, refs: [], version: 1, createdAt: updatedAt, ...fields,
  }
}

test('durable reply fetch keeps the draft visible and fences delayed live frames in both lanes', async (context) => {
  for (const threadId of [null, ThreadId.make('trace-thread')]) {
    await context.test(threadId ?? 'main', async () => {
      const client = new QueryClient()
      try {
        const reply = message('assistant', { threadId, refs: [{ kind: 'reply_to', messageId: source }] })
        const waiting = Promise.withResolvers<Response>()
        const requested = Promise.withResolvers<void>()
        const api = createApiClient({ getToken: () => 'fixture', fetchImpl: async () => {
          requested.resolve()
          return waiting.promise
        } })
        const drafts = () => client.getQueryData<Record<string, StreamingDraft>>(queryKeys.streaming)
        const live = { ...base, threadId, text: 'Visible before the reply fetch' }
        applyBrainDelta(client, live)
        const sync = applySseEvent(client, api, {
          seq: reply.seq, type: 'message.created', entityId: reply.id, createdAt: updatedAt, version: 1,
          summary: { threadId, threadVersion: threadId ? 2 : null, role: 'assistant', replyToMessageId: source },
        }, threadId)
        await requested.promise
        assert.equal(drafts()?.[source]?.content, live.text)
        assert.equal(drafts()?.[source]?.settledBy, replyId)
        applyBrainDelta(client, { ...live, text: 'late delta' })
        assert.equal(drafts()?.[source]?.content, live.text)

        const page = { messages: [reply], nextBefore: null }
        waiting.resolve(Response.json(threadId ? { ...page, thread: {
          id: threadId, title: null, summary: null, status: 'open', version: 2, updatedAt,
        } } : page))
        await sync
        const cached = client.getQueryData<InfiniteData<typeof page>>(threadId ? queryKeys.thread(threadId) : queryKeys.timeline)
        assert.deepEqual(cached?.pages[0]?.messages, [reply])
        assert.equal(drafts()?.[source], undefined)
        applyBrainDelta(client, { ...live, text: 'even later delta' })
        assert.equal(drafts()?.[source], undefined)
      } finally {
        client.clear()
      }
    })
  }
})

test('a failed reply read retains the draft until the invalidated timeline query publishes its retry', async () => {
  const client = new QueryClient()
  const page = Promise.withResolvers<InfiniteData<{ messages: Message[]; nextBefore: null }>>()
  const retried = Promise.withResolvers<void>()
  const observer = new QueryObserver(client, {
    queryKey: queryKeys.timeline, staleTime: Infinity,
    initialData: { pages: [{ messages: [], nextBefore: null }], pageParams: [undefined] },
    queryFn: () => { retried.resolve(); return page.promise },
  })
  const unsubscribe = observer.subscribe(() => {})
  try {
    const api = createApiClient({ getToken: () => 'fixture', fetchImpl: async () => new Response(null, { status: 503 }) })
    const reply = message('assistant')
    applyBrainDelta(client, { ...base, text: 'Keep until retry' })
    const sync = applySseEvent(client, api, {
      seq: reply.seq, type: 'message.created', entityId: reply.id, createdAt: updatedAt, version: 1,
      summary: { threadId: null, role: 'assistant', replyToMessageId: source },
    })
    await retried.promise
    const drafts = () => client.getQueryData<Record<string, StreamingDraft>>(queryKeys.streaming)
    assert.equal(drafts()?.[source]?.content, 'Keep until retry')
    page.resolve({ pages: [{ messages: [reply], nextBefore: null }], pageParams: [undefined] })
    await sync
    assert.equal(drafts()?.[source], undefined)
  } finally {
    unsubscribe()
    client.clear()
  }
})

test('an independent successful refetch clears only delivered drafts, after committing their replies', async (context) => {
  for (const threadId of [null, ThreadId.make('trace-thread')]) {
    await context.test(threadId ?? 'main', async (t) => {
      const { window, restore } = mountDom()
      const { act, createElement } = await import('react')
      const { createRoot } = await import('react-dom/client')
      const { useTimelineMessages, useThreadMessages } = await import('../src/queries/hooks.js')
      const root = createRoot(window.document.getElementById('root')!)
      const client = createWorkspaceQueryClient()
      t.after(async () => {
        await client.cancelQueries()
        await act(() => new Promise<void>((resolve) => notifyManager.schedule(resolve)))
        await act(() => root.unmount())
        client.clear()
        restore()
      })

      const key = threadId ? queryKeys.thread(threadId) : queryKeys.timeline
      const sender = message('user', { threadId })
      const reply = message('assistant', { threadId, refs: [{ kind: 'reply_to', messageId: source }] })
      const thread = threadId ? { id: threadId, title: null, summary: null, status: 'open', version: 1, updatedAt } : null
      const page = { messages: [sender], nextBefore: null, ...(thread ? { thread } : {}) }
      let requests = 0
      let response = () => new Response(null, { status: 503 })
      const api = createApiClient({ getToken: () => 'fixture', fetchImpl: async () => {
        requests += 1
        return response()
      } })
      const drafts = () => client.getQueryData<Record<string, StreamingDraft>>(queryKeys.streaming)
      const cachedReply = () => client.getQueryData<InfiniteData<MessagePage>>(key)?.pages.some(
        ({ messages }) => messages.some(({ id }) => id === replyId),
      )
      const ongoing = MessageId.make('ongoing-source')
      const undelivered = MessageId.make('undelivered-source')
      client.setQueryData(queryKeys.streaming, {
        [undelivered]: { id: undelivered, threadId, content: 'Keep until its reply arrives', updatedAt, settledBy: 'undelivered-reply' },
      })
      client.setQueryData(key, { pages: [page], pageParams: [undefined] })
      applyBrainDelta(client, { ...base, threadId, text: 'Keep until refetch publishes a reply' })
      applyBrainDelta(client, { messageId: ongoing, threadId, text: 'Still running' })
      function Harness() {
        useTimelineMessages(api, !threadId)
        useThreadMessages(api, threadId)
        return null
      }
      await act(() => root.render(createElement(QueryClientProvider, { client }, createElement(Harness))))
      await act(async () => {
        await applySseEvent(client, api, {
          seq: reply.seq, type: 'message.created', entityId: replyId, createdAt: updatedAt, version: 1,
          summary: { threadId, role: 'assistant', replyToMessageId: source },
        }, threadId)
      })
      assert.equal(requests, 2, 'The direct SSE read and the invalidated query both failed')
      assert.equal(drafts()?.[source]?.settledBy, replyId)

      response = () => Response.json(page)
      await act(() => client.refetchQueries({ queryKey: key }))
      assert.equal(drafts()?.[source]?.settledBy, replyId, 'A successful page without the reply cannot clear the draft')

      const handoff: boolean[] = []
      const unsubscribe = client.getQueryCache().subscribe(({ type, query }) => {
        if (type === 'updated' && query.queryKey[0] === queryKeys.streaming[0] && !drafts()?.[source]) {
          handoff.push(cachedReply() === true)
        }
      })
      try {
        response = () => Response.json({ ...page, messages: [sender, reply] })
        await act(() => client.refetchQueries({ queryKey: key }))
        assert.deepEqual(handoff, [true])
        assert.deepEqual(Object.keys(drafts() ?? {}).sort(), [ongoing, undelivered])
      } finally {
        unsubscribe()
      }
    })
  }
})

test('live disclosures survive final text and the saved handoff; reload folds thought and copies only the answer', async (context) => {
  const { window, restore } = mountDom()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  const { MessageItem } = await import('../src/components/MessageItem.js')
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient()
  context.after(async () => { await act(() => root.unmount()); client.clear(); restore() })

  const written: string[] = []
  window.document.execCommand = (command) => {
    assert.equal(command, 'copy')
    written.push(window.document.querySelector<HTMLTextAreaElement>('body > textarea')!.value)
    return true
  }
  const blocks: TurnBlock[] = [
    { ...tool('a', 'read'), stepKind: 'tool' },
    { ...tool('b', 'read'), stepKind: 'tool' },
    { ...tool('c', 'grep'), stepKind: 'tool' },
    { id: 'thought-1', kind: 'thinking', text: thought, startedAt: 1_000, endedAt: 1_600, durationMs: 600, status: 'done' },
  ]
  const more: TurnBlock[] = [
    { id: 'report', kind: 'text', text: '**Progress report**', status: 'done' },
    { ...tool('d', 'check'), stepKind: 'tool' },
    { id: 'thought-2', kind: 'thinking', text: 'Second thought', startedAt: 2_000, endedAt: 3_600, durationMs: 1_600, status: 'done' },
    { id: 'answer', kind: 'text', text: '**Final answer**', status: 'done' },
  ]
  const sender = message('user')
  const draft: StreamingDraft = { id: source, threadId: null, content: '', updatedAt, blocks }
  const receipt: ActionReceiptView = {
    id: 'receipt-schedule', originMessageId: source, threadId: null, actionKind: 'schedule_created',
    entityId: 'fixture-schedule', title: 'Fixture reminder', nextFireAt: null, seq: EventSeq.make(3), createdAt: updatedAt,
  }
  const onboarding = {
    ...emptyOnboarding(),
    summary: {
      status: 'skipped' as const, stateVersion: 1, claimId: null, messageId: null, messageSeq: null, error: null,
      mainTurnCount: 1, declinedCapabilities: [], capabilitySuggestionsEnabled: true,
      railSteps: { brainConnected: true, personaConfigured: false, orchestrationConfigured: false, railDismissed: false },
    },
  }
  const capabilitySuggestions = { available: true, hidden: new Set<MessageId>(), onSkip() {}, onSettings() {}, async onDecline() {} }
  let stops = 0
  const render = async (messages: Message[], streamingDrafts: StreamingDraft[], isBrainRunning = false) => act(() =>
    root.render(createElement(QueryClientProvider, { client }, createElement(MainTimeline, {
      messages, streamingDrafts, isBrainRunning, pendingDecisions: [], isLoading: false, isFetchingOlder: false, hasOlderMessages: false,
      onboarding, capabilitySuggestions, actionReceipts: [receipt, receipt],
      onLoadOlder() {}, onOpenThreadById() {}, async onSendMessage() {}, async onAnswerDecision() {},
      onStopBrain() { stops += 1 },
    }))))
  const query = (selector: string) => window.document.querySelector<HTMLElement>(selector)
  const toggle = (kind: 'thinking-block' | 'tool-group') => query(`[data-testid="turn-${kind}"] button`)!
  const click = async (node: HTMLElement) => act(async () => { node.click() })

  await render([sender], [draft], true)
  assert.equal(query('[data-testid="streaming-stop-button"]'), null)
  const stopButton = query('[data-testid="main-composer-stop"]')!
  assert.ok(stopButton)
  assert.equal(query('[data-testid="main-composer"] button[aria-label="发送消息"]'), null)
  await click(stopButton)
  assert.equal(stops, 1)

  const input = query('#main-composer-input') as HTMLTextAreaElement
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(input, '排队消息')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  assert.equal(query('[data-testid="main-composer-stop"]'), null)
  assert.ok(query('[data-testid="main-composer"] button[aria-label="发送消息"]'))
  await act(async () => {
    setValue.call(input, '')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  assert.ok(query('[data-testid="main-composer-stop"]'))
  assert.equal(toggle('thinking-block').textContent, '思考用时 <1 秒')
  assert.equal(toggle('thinking-block').getAttribute('aria-expanded'), 'true')
  assert.equal(toggle('tool-group').textContent, '已读取 2 项，已搜索 1 项')
  assert.equal(toggle('tool-group').getAttribute('aria-expanded'), 'true')
  assert.ok(window.document.body.textContent?.includes(thought))
  await click(toggle('tool-group'))
  assert.equal(toggle('tool-group').getAttribute('aria-expanded'), 'false')

  await render([sender], [{ ...draft, blocks: [...blocks, ...more], content: 'Progress reportFinal answer' }])
  assert.equal(query('[data-testid="streaming-final-reply"]'), null, 'Unconfirmed progress is rendered inline')
  await render([sender], [{ ...draft, blocks: [...blocks, ...more], content: 'Progress reportFinal answer', finalTextId: 'answer' }])
  const liveTrace = query('[data-testid="turn-trace"]')!
  assert.match(liveTrace.textContent!, /已读取.*思考用时 <1 秒.*完整末尾.*Progress report.*已完成 1 步.*思考用时 1.6 秒.*Final answer/s)
  assert.equal(liveTrace.querySelector('[data-testid="streaming-final-reply"]')?.textContent, 'Final answer')
  assert.equal(liveTrace.querySelector('.damiao-assistant-bubble'), null)
  assert.equal(liveTrace.querySelectorAll('strong').length, 2)

  const trace: TurnTraceRef = { kind: 'turn_trace', finalTextId: 'answer', blocks: [
    ...blocks, ...more.map((block) => block.id === 'answer' && block.kind === 'text' ? { ...block, text: '' } : block),
  ] }
  const reply = message('assistant', { refs: [
    trace, { kind: 'reply_to', messageId: source }, { kind: 'schedule', title: 'Fixture title' },
    { kind: 'capability_suggestion', category: 'skills', targetTab: 'skills', reasonSummary: 'Fixture suggestion' },
  ] })
  await render([sender, reply], [{ ...draft, settledBy: replyId }])
  assert.equal(query(`[data-testid="streaming-draft-${source}"]`), null)
  assert.equal(window.document.querySelectorAll('[data-testid="turn-trace"]').length, 1)
  assert.equal(toggle('thinking-block').getAttribute('aria-expanded'), 'true')
  assert.equal(toggle('tool-group').getAttribute('aria-expanded'), 'false')
  assert.ok(window.document.body.textContent?.includes(thought))
  assert.equal(query(`[data-testid="message-schedule-meta-${replyId}"]`)?.textContent, 'Fixture title')
  const scroll = query('[data-testid="main-timeline-scroll"]')!
  assert.ok(scroll.contains(query('[data-testid="action-receipt-bar"]')))
  assert.equal(scroll.querySelectorAll('[data-testid="action-receipt-bar"] li').length, 1)
  assert.equal(query('[data-testid="turn-trace"]')?.nextElementSibling?.getAttribute('data-testid'), 'capability-suggestion')
  assert.ok(!scroll.contains(query('.damiao-timeline-dock')))

  await render([sender, reply], [{ ...draft, settledBy: replyId }], true)
  assert.ok(query('[data-testid="streaming-draft-pending"]'), 'A delivered draft does not hide another turn starting')

  const old = message('assistant', { id: MessageId.make('legacy-reply'), refs: [] })
  await act(() => root.render(createElement('div', null, createElement(MessageItem, { message: reply }), createElement(MessageItem, { message: old }))))
  assert.equal(toggle('thinking-block').getAttribute('aria-expanded'), 'false')
  assert.ok(!window.document.body.textContent?.includes('完整开头'))
  await click(toggle('thinking-block'))
  assert.ok(window.document.body.textContent?.includes(thought))
  await click(query(`[data-testid="message-copy-${replyId}"]`)!)
  assert.deepEqual(written, [reply.content])
  assert.equal(query(`[data-testid="assistant-reply-body-${old.id}"]`)?.textContent, 'Final answer')
  assert.equal(query(`[data-testid="message-item-${old.id}"] .damiao-assistant-bubble`), null)
  assert.equal(query(`[data-testid="message-item-${old.id}"] [data-testid="turn-trace"]`), null)
})

test('a settling side-chat draft stays visible without keeping the composer in running mode', async (context) => {
  const { window, restore } = mountDom()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { ThreadPanel } = await import('../src/components/ThreadPanel.js')
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient()
  context.after(async () => { await act(() => root.unmount()); client.clear(); restore() })

  const threadId = ThreadId.make('trace-thread')
  const thread: Thread = { id: threadId, title: null, summary: null, status: 'open', version: 1, updatedAt }
  const sender = message('user', { threadId })
  const reply = message('assistant', { threadId, refs: [{ kind: 'reply_to', messageId: source }] })
  const next = message('user', { id: MessageId.make('next-source'), seq: EventSeq.make(3), threadId })
  const cache = (messages: Message[]) =>
    client.setQueryData(queryKeys.thread(threadId), { pages: [{ thread, messages, nextBefore: null }], pageParams: [undefined] })
  const api = createApiClient({ getToken: () => 'fixture', fetchImpl: async () => { throw new Error('Unexpected fetch') } })
  const draft: StreamingDraft = { id: source, threadId, content: 'Live reply', updatedAt }
  const render = (streamingDraft: StreamingDraft, activeBrainMessages: readonly string[] = []) =>
    root.render(createElement(QueryClientProvider, { client }, createElement(ThreadPanel, {
      api, threadId, streamingDrafts: [streamingDraft], activeBrainMessages, pendingDecisions: [],
      onOpenThread() {}, async onAnswerDecision() {}, onStopBrain() {},
    })))
  const query = (testId: string) => window.document.querySelector(`[data-testid="${testId}"]`)
  cache([sender])
  await act(() => render(draft))
  assert.equal(query('thread-composer')?.getAttribute('data-running'), 'true')

  const settling = { ...draft, settledBy: replyId }
  await act(() => render(settling))
  assert.equal(query('thread-composer')?.getAttribute('data-running'), 'false')
  assert.equal(query('thread-composer-stop'), null)
  assert.ok(query(`streaming-draft-${source}`))
  assert.equal(query('streaming-draft-pending'), null)

  await act(async () => {
    cache([sender, reply, next])
    render(settling, [next.id])
    await new Promise<void>((resolve) => notifyManager.schedule(resolve))
  })
  assert.equal(query(`streaming-draft-${source}`), null)
  assert.equal(query('thread-composer')?.getAttribute('data-running'), 'true')
  assert.ok(query('streaming-draft-pending'))
})

test('both conversations dock queued messages in FIFO order and steer without moving them until server state changes', async (context) => {
  for (const threadId of [null, ThreadId.make('queue-thread')]) {
    await context.test(threadId ?? 'main', async (t) => {
      const { window, restore } = mountDom()
      const { act, createElement } = await import('react')
      const { createRoot } = await import('react-dom/client')
      const { MainTimeline } = await import('../src/components/MainTimeline.js')
      const { ThreadPanel } = await import('../src/components/ThreadPanel.js')
      const { useConversationHistory } = await import('../src/queries/hooks.js')
      const root = createRoot(window.document.getElementById('root')!)
      const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
      t.after(async () => { await act(() => root.unmount()); client.clear(); restore() })

      const running = message('user', { threadId, seq: EventSeq.make(2), content: 'Question in progress' })
      const row = (id: string, seq: number) => message('user', { id: MessageId.make(id), seq: EventSeq.make(seq), threadId })
      const queued = { ...row('queued-one', 3), createdAt: '2026-01-02T03:13:00.000Z', content: 'Queued follow-up' }
      const reply = message('assistant', { threadId, seq: EventSeq.make(4), createdAt: '2026-01-02T03:20:00.000Z' })
      const next = { ...row('queued-two', 5), createdAt: '2026-01-02T03:40:00.000Z' }
      const old = row('already-read', 1)
      const messages = [old, running, queued, reply, next]
      const runningTurn = { messageId: running.id, threadId, canSteer: true }
      const snapshot: BrainQueueSnapshot = {
        queuedMessageIds: [next.id, MessageId.make('outside-lane'), queued.id, next.id, reply.id, queued.id],
        running: [runningTurn],
      }
      const thread: Thread | undefined = threadId
        ? { id: threadId, title: null, summary: null, status: 'open', version: 1, updatedAt }
        : undefined
      const page = { thread, messages, nextBefore: null }
      client.setQueryData(['conversationHistory', threadId, queued.seq], { pages: [page], pageParams: [{ aroundSeq: queued.seq }] })
      const requests: unknown[] = []
      const response = Promise.withResolvers<Response>()
      const api = createApiClient({ getToken: () => 'fixture', fetchImpl: async (input, init) => {
        assert.ok(String(input).endsWith('/v1/brain/steer'))
        assert.equal(init?.method, 'POST')
        requests.push(JSON.parse(String(init?.body)))
        return requests.length === 1 ? response.promise
          : requests.length === 2 ? Response.json({ error: 'Unavailable' }, { status: 503 })
            : Response.json({ steered: true, messageId: queued.id, targetMessageId: running.id })
      } })
      const receiptFor = (id: MessageId): MessageReadReceipt =>
        ({ messageId: id, threadId, mode: 'acknowledged', note: null, readAt: updatedAt })
      const drafts: StreamingDraft[] = [{ id: running.id, threadId, content: 'First chunk', updatedAt }]
      const query = <T extends HTMLElement = HTMLElement>(id: string) =>
        window.document.querySelector<T>(`[data-testid="${id}"]`)
      const button = (id: string) => query<HTMLButtonElement>(`message-steer-${id}`)
      const item = (id: string) => query(`message-item-${id}`)
      const tray = () => query('queued-messages-tray')
      const composer = () => query(threadId ? 'thread-composer' : 'main-composer')
      const stack = () => {
        const stacks = window.document.querySelectorAll('.damiao-timeline-dock .damiao-composer-stack')
        assert.ok(stacks.length <= 1)
        return stacks.item(0)
      }
      const timelineIds = () => [...window.document.querySelectorAll('[data-testid^="message-item-"]')]
        .map((node) => node.id)
      const status = () => button(queued.id)?.closest('li')?.querySelector('[role="status"]')?.textContent
      type LaneProps = {
        liveMessages: readonly Message[]
        brainQueue?: BrainQueueSnapshot
        streamingDrafts?: readonly StreamingDraft[]
        readReceipts?: Readonly<Record<string, MessageReadReceipt>>
        brainFailures?: Readonly<Record<string, BrainFailure>>
        aroundSeq?: EventSeq
        listedThread?: Thread
      }
      function Lane({ liveMessages, aroundSeq, listedThread, streamingDrafts = [],
        readReceipts = { [old.id]: receiptFor(old.id) }, ...activity }: LaneProps) {
        const history = useConversationHistory(api, null, threadId ? undefined : aroundSeq)
        const props = { ...activity, streamingDrafts, readReceipts, unreadDividerAfterSeq: running.seq,
          pendingDecisions: [], onExitHistory() {}, async onAnswerDecision() {} }
        return threadId
          ? createElement(ThreadPanel, { ...props, api, threadId, aroundSeq, listedThread, onOpenThread() {} })
          : createElement(MainTimeline, { ...props, messages: aroundSeq === undefined ? liveMessages : history.messages,
              history: aroundSeq === undefined ? undefined : history, steerBrain: api.steerBrain,
              isLoading: false, isFetchingOlder: false, hasOlderMessages: false,
              onLoadOlder() {}, onOpenThreadById() {}, async onSendMessage() {} })
      }
      const render = (props: Omit<LaneProps, 'liveMessages'>, liveMessages: readonly Message[] = messages) =>
        act(async () => {
          if (threadId) {
            client.setQueryData(queryKeys.thread(threadId), { pages: [{ ...page, messages: liveMessages }], pageParams: [undefined] })
          }
          root.render(createElement(QueryClientProvider, { client }, createElement(Lane, { ...props, liveMessages })))
          await new Promise<void>((resolve) => notifyManager.schedule(resolve))
        })
      const press = (element: HTMLElement) => act(async () => {
        element.click()
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      })
      const flush = async (when: () => boolean) => {
        for (let i = 0; i < 10 && !when(); i += 1) {
          await act(() => new Promise<void>((resolve) => notifyManager.schedule(resolve)))
        }
        assert.ok(when())
      }

      const beforeQueuedMessages = [old, running, reply]
      await render({ brainQueue: { ...snapshot, queuedMessageIds: [] } }, beforeQueuedMessages)
      assert.equal(tray(), null)
      const initialStack = stack()
      assert.ok(initialStack)
      const initialComposer = composer()
      assert.equal(initialComposer?.parentElement, initialStack)

      await render({ brainQueue: snapshot }, beforeQueuedMessages)
      assert.equal(tray(), null)
      assert.equal(item(queued.id), null)
      assert.equal(item(next.id), null)
      await render({ brainQueue: snapshot })
      assert.equal(item(queued.id), null)
      assert.equal(item(next.id), null)
      assert.ok(item(reply.id))
      assert.equal(stack(), initialStack)
      assert.equal(composer(), initialComposer)
      assert.equal(tray()?.parentElement, initialStack)
      assert.equal(tray()?.nextElementSibling, initialComposer)
      assert.match(tray()?.textContent ?? '', /排队中 · 2/)
      assert.deepEqual([...tray()!.querySelectorAll('button')].map((node) => node.dataset.testid),
        [`message-steer-${next.id}`, `message-steer-${queued.id}`])
      assert.equal(button(next.id)?.closest('li')?.querySelector('[title]')?.getAttribute('title'), next.content)
      const unreadDivider = query('unread-divider')
      assert.ok(unreadDivider)
      assert.equal(unreadDivider.previousElementSibling, query('timeline-time-divider'))
      assert.ok(unreadDivider.nextElementSibling?.contains(item(reply.id)))
      assert.equal(window.document.querySelectorAll('[data-testid="timeline-time-divider"]').length, 1)
      assert.equal(window.document.querySelectorAll('[data-testid="unread-divider"]').length, 1)
      assert.equal(button(running.id), null)
      assert.equal(button(old.id), null)

      await press(query(`message-share-${reply.id}`)!)
      const dialog = query('share-card-dialog')
      assert.ok(dialog)
      const includeQuestion = [...dialog.querySelectorAll<HTMLButtonElement>('[role="switch"]')]
        .find((element) => element.textContent?.trim() === '附带提问')
      assert.ok(includeQuestion)
      await press(includeQuestion)
      assert.equal(query('share-card')?.querySelector('.share-card-question')?.textContent, running.content)
      await press(dialog.querySelector<HTMLButtonElement>('[aria-label="关闭分享"]')!)
      assert.equal(query('share-card-dialog'), null)

      // Same-scope running turn that temporarily cannot steer still shows disabled 插队.
      await render({ brainQueue: { ...snapshot, running: [{ ...runningTurn, canSteer: false }] } })
      assert.equal(item(queued.id), null)
      assert.match(tray()?.textContent ?? '', /排队中 · 2/)
      assert.equal(button(queued.id)?.textContent, '插队')
      assert.equal(button(queued.id)?.disabled, true)
      assert.equal(button(queued.id)?.parentElement?.title, '当前暂不可插队')

      // When THIS conversation has no active turn (either empty or only another conversation is running),
      // show 待开始 / 即将开始 instead of a disabled 插队 button and never show a bogus 正在理清脉络 card.
      for (const runningList of [[], [{ ...runningTurn, threadId: threadId ? null : ThreadId.make('other') }]]) {
        await render({ brainQueue: { ...snapshot, running: runningList } })
        assert.equal(item(queued.id), null)
        assert.match(tray()?.textContent ?? '', /待开始 · 2/)
        assert.equal(button(queued.id), null)
        assert.equal(query(`message-pending-${queued.id}`)?.textContent, '即将开始')
        assert.equal(query('streaming-draft-pending'), null)
      }
      await render({ brainQueue: snapshot })
      assert.equal(button(next.id)?.textContent, '插队')
      assert.equal(button(next.id)?.parentElement?.hasAttribute('title'), false)
      await act(() => {
        button(queued.id)?.click()
        button(queued.id)?.click()
      })
      await flush(() => button(queued.id)?.disabled === true)
      await render({ brainQueue: snapshot, streamingDrafts: drafts })
      assert.equal(button(queued.id)?.textContent, '插队中...')
      assert.equal(button(queued.id)?.disabled, true)
      assert.equal(button(next.id)?.disabled, false)
      await act(() => { button(queued.id)?.click() })
      assert.deepEqual(requests, [{ messageId: queued.id, threadId }])
      response.resolve(Response.json({ steered: false, messageId: queued.id, targetMessageId: null }))
      await flush(() => status() === '未能插队，消息会继续处理。')
      await render({ brainQueue: snapshot, streamingDrafts: [{ ...drafts[0]!, content: 'First chunk, more text' }] })
      assert.equal(status(), '未能插队，消息会继续处理。')
      assert.equal(item(queued.id), null)
      assert.equal(button(queued.id)?.disabled, false)
      await act(() => button(queued.id)?.click())
      await flush(() => status() === '插队请求失败，请重试。')
      assert.equal(item(queued.id), null)
      await act(() => button(queued.id)?.click())
      await flush(() => button(queued.id)?.textContent === '已插队')
      assert.equal(button(queued.id)?.disabled, true)
      assert.equal(item(queued.id), null)

      await render({ brainQueue: { ...snapshot, queuedMessageIds: [next.id] } })
      assert.equal(button(queued.id), null)
      assert.deepEqual(timelineIds(), [old, running, queued, reply].map(({ id }) => `message-${id}`))

      await render({ brainQueue: { ...snapshot, running: [{ ...runningTurn, messageId: next.id }] } })
      assert.equal(button(next.id), null)
      assert.ok(item(next.id))
      assert.equal(item(queued.id), null)

      await render({ brainQueue: snapshot, readReceipts: { [queued.id]: receiptFor(queued.id) },
        brainFailures: { [next.id]: { reason: 'Fixture failure' } } })
      assert.ok(item(queued.id)?.contains(query(`message-read-receipt-${queued.id}`)))
      assert.ok(item(next.id)?.contains(query(`message-brain-failure-${next.id}`)))
      assert.equal(tray(), null)
      assert.equal(stack(), initialStack)
      assert.equal(composer(), initialComposer)

      await render({ brainQueue: snapshot, aroundSeq: queued.seq })
      assert.ok(item(queued.id))
      assert.ok(item(next.id))
      assert.equal(tray(), null)
      assert.equal(stack(), null)
      assert.equal(query('unread-divider'), null)

      if (thread) {
        await render({ brainQueue: snapshot, listedThread: { ...thread, status: 'closed', version: 2 } })
        assert.ok(item(queued.id))
        assert.ok(item(next.id))
        assert.equal(tray(), null)
        assert.equal(stack(), null)
        assert.ok(query('thread-readonly-banner'))
      }
    })
  }
})
