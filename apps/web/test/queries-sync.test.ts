import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DecisionId,
  EventSeq,
  MessageId,
  ThreadId,
  type AgentEvent,
  type Bootstrap,
  type Decision,
  type Message,
  type MessagePage,
  type Thread,
  type ThreadPage,
} from '@damiao/contracts'
import { notifyManager, QueryClient, QueryClientProvider, type InfiniteData } from '@tanstack/react-query'
import { queryKeys, type WorkspaceMetaSnapshot } from '../src/queries/keys.js'
import {
  appendMainMessage,
  appendThreadMessage,
  applyBootstrapSnapshot,
  applyBrainDelta,
  applyLastSeen,
  applySseEvent,
  flattenTimelinePages,
  markPendingBrainMessage,
  refreshWorkspaceMeta,
} from '../src/queries/sync.js'
import { createApiClient } from '../src/services/api.js'
import { brain } from './onboarding-fixtures.js'
import { mountDom } from './workspace-dom.js'

test('a brain model event invalidates settings, the provider catalog and cached provider models', async () => {
  const client = new QueryClient()
  const keys = [queryKeys.brainModelSettings, queryKeys.providers, queryKeys.providerModels('fixture')]
  for (const key of keys) client.setQueryData(key, { models: [] })
  const api = createApiClient({ getToken: () => 'fixture', fetchImpl: async () => assert.fail('No refetch without observers') })
  await applySseEvent(client, api, {
    seq: EventSeq.make(1), type: 'brain.model_updated', entityId: 'brain', createdAt: '2026-01-01T00:00:00.000Z',
    version: 1, summary: brain,
  }, null)
  for (const key of keys) assert.equal(client.getQueryState(key)?.isInvalidated, true, key.join('/'))
  client.clear()
})

test('a late HTTP refetch or bootstrap cannot overwrite the thread version projected by SSE', { timeout: 5000 }, async (t) => {
  const { window, restore } = mountDom()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { useThreadMessages, useThreads } = await import('../src/queries/hooks.js')
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient()
  t.after(async () => {
    await client.cancelQueries()
    // Flush query notifications before removing the jsdom window.
    await act(() => new Promise<void>((resolve) => notifyManager.schedule(resolve)))
    await act(() => root.unmount())
    client.clear()
    restore()
  })

  const id = ThreadId.make('thread-race')
  const message = makeMessage(2, id)
  const stale: Thread = { id, title: null, summary: null, status: 'open', version: 1, updatedAt: message.createdAt }
  const fresh = { ...stale, title: 'New title', version: 2 }
  const stalePage = { thread: stale, messages: [], nextBefore: null }
  const staleList = Promise.withResolvers<Response>()
  const staleDetail = Promise.withResolvers<Response>()
  const requestsStarted = Promise.withResolvers<void>()
  let requests = 0
  const api = createApiClient({
    getToken: () => 'fixture',
    async fetchImpl(input) {
      requests += 1
      if (requests === 2) requestsStarted.resolve()
      if (String(input).startsWith(`/v1/threads/${id}`)) {
        return requests <= 2 ? staleDetail.promise : Response.json({ ...stalePage, thread: fresh, messages: [message] })
      }
      return staleList.promise
    },
  })
  const detail = () => client.getQueryData<InfiniteData<ThreadPage>>(queryKeys.thread(id))?.pages[0]
  const sidebar = () => client.getQueryData<Thread[]>(queryKeys.threads)?.[0]
  client.setQueryData(queryKeys.threads, [stale])
  client.setQueryData(queryKeys.thread(id), { pages: [stalePage], pageParams: [undefined] })
  function Harness() {
    useThreadMessages(api, id)
    useThreads(api, true)
    return null
  }
  await act(() => root.render(createElement(QueryClientProvider, { client }, createElement(Harness))))
  await act(async () => {
    const refetch = client.refetchQueries({ type: 'active' })
    await requestsStarted.promise
    await applySseEvent(client, api, {
      seq: message.seq, type: 'message.created', entityId: message.id, createdAt: message.createdAt, version: message.version,
      summary: { threadId: id, threadVersion: fresh.version, threadTitle: fresh.title, role: message.role },
    }, id)
    assert.equal(detail()?.thread.version, 2)
    staleDetail.resolve(Response.json(stalePage))
    staleList.resolve(Response.json([stale]))
    await refetch
  })
  assert.deepEqual(detail()?.thread, fresh)
  assert.deepEqual(detail()?.messages, [message])
  assert.deepEqual(sidebar(), fresh)
  applyBootstrapSnapshot(client, {
    cursorSeq: EventSeq.make(1), messages: [], nextBefore: null, threads: [stale],
    brief: [], pendingDecisions: [], enabledMiniApps: [], lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
  })
  assert.deepEqual(sidebar(), fresh)
})

test('Damiao presence settles the matching reply, receipt or failure without clearing another turn', async () => {
  const queryClient = new QueryClient()
  const first = makeMessage(1)
  const second = makeMessage(3)
  const third = makeMessage(5)
  const complete = makeMessage(6)
  const snapshot: Bootstrap = {
    messages: [first, second, third, complete],
    nextBefore: null,
    cursorSeq: EventSeq.make(0),
    lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
    brief: [], pendingDecisions: [], enabledMiniApps: [],
    activeBrainMessages: [first.id],
  }
  const api = createApiClient({
    getToken: () => 'test-token',
    fetchImpl: async () => Response.json({ ...snapshot, cursorSeq: 7, activeBrainMessages: [] }),
  })
  applyBootstrapSnapshot(queryClient, snapshot)
  const active = () => queryClient.getQueryData<WorkspaceMetaSnapshot>(queryKeys.meta)?.activeBrainMessages
  const send = (seq: number, type: string, entityId: string, summary: AgentEvent['summary']) =>
    applySseEvent(queryClient, api, { seq: EventSeq.make(seq), type, entityId, summary, version: 1, createdAt: first.createdAt })

  await send(1, 'message.created', second.id, { role: 'user' })
  await send(2, 'message.created', third.id, { role: 'user' })
  assert.deepEqual(active(), [first.id, second.id, third.id])
  applyBrainDelta(queryClient, { messageId: first.id, threadId: null, text: 'first' })
  applyBrainDelta(queryClient, { messageId: second.id, threadId: null, text: 'second' })
  await send(3, 'message.created', complete.id, { role: 'assistant', replyToMessageId: first.id })
  assert.deepEqual(active(), [second.id, third.id])
  assert.deepEqual(Object.keys(queryClient.getQueryData(queryKeys.streaming) ?? {}), [second.id])
  await send(4, 'message.created', complete.id, { role: 'assistant' })
  assert.deepEqual(Object.keys(queryClient.getQueryData(queryKeys.streaming) ?? {}), [second.id])
  await send(5, 'brain.failed', second.id, { messageId: second.id })
  await send(6, 'message.read', third.id, { messageId: third.id, threadId: null, mode: 'acknowledged', note: null, readAt: first.createdAt })
  assert.deepEqual(active(), [])
  assert.deepEqual(queryClient.getQueryData(queryKeys.streaming), {})

  await send(7, 'message.created', first.id, { role: 'user' })
  applyBrainDelta(queryClient, { messageId: first.id, threadId: null, text: 'interrupted' })
  await refreshWorkspaceMeta(queryClient, api)
  await send(7, 'message.created', first.id, { role: 'user' })
  assert.deepEqual(active(), [])
  assert.deepEqual(queryClient.getQueryData(queryKeys.streaming), {})

  // markPendingBrainMessage prevents thinking->idle flicker before SSE arrives without re-adding old messages.
  const optimistic = makeMessage(9)
  const stale = makeMessage(5)
  markPendingBrainMessage(queryClient, stale)
  markPendingBrainMessage(queryClient, makeMessage(8))
  assert.deepEqual(active(), [])
  markPendingBrainMessage(queryClient, optimistic)
  assert.deepEqual(active(), [optimistic.id])
  await send(9, 'message.created', optimistic.id, { role: 'user' })
  assert.deepEqual(active(), [optimistic.id])
  await send(10, 'message.created', complete.id, { role: 'assistant', replyToMessageId: optimistic.id })
  assert.deepEqual(active(), [])
})

function makeMessage(seq: number, threadId: ThreadId | null = null): Message {
  return {
    id: MessageId.make(`msg-${seq}`),
    seq: EventSeq.make(seq),
    threadId,
    role: seq % 2 === 1 ? 'user' : 'assistant',
    content: `content-${seq}`,
    refs: [],
    version: 1,
    createdAt: `2026-11-20T12:00:0${seq % 10}.000Z`,
  }
}

function makeDecision(id: string, status: Decision['status'] = 'pending'): Decision {
  return {
    id: DecisionId.make(id),
    threadId: null,
    kind: 'app_enable',
    proposal: { appId: 'pr-radar', name: 'PR Radar' },
    answer: null,
    status,
    expiresAt: null,
    version: 1,
    createdAt: '2026-11-20T12:00:00.000Z',
  }
}

test('TanStack Query sync preserves older pages, advances thread version, and keeps pending decisions when briefing is acknowledged', async () => {
  const queryClient = new QueryClient()
  const pending = makeDecision('dec-1')

  const bootstrap: Bootstrap = {
    messages: [makeMessage(3), makeMessage(4)],
    nextBefore: EventSeq.make(3),
    cursorSeq: EventSeq.make(5),
    lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
    brief: [
      {
        count: 1,
        latest: {
          seq: EventSeq.make(5),
          type: 'decision.created',
          entityId: pending.id,
          version: 1,
          summary: { kind: 'app_enable', status: 'pending', threadId: null },
          createdAt: '2026-11-20T12:00:05.000Z',
        },
      },
    ],
    pendingDecisions: [pending],
    enabledMiniApps: [],
  }

  applyBootstrapSnapshot(queryClient, bootstrap)

  // Simulate user having loaded an older page via infinite query.
  queryClient.setQueryData<InfiniteData<MessagePage, EventSeq | undefined>>(
    queryKeys.timeline,
    (prev) => ({
      pages: [...prev!.pages, { messages: [makeMessage(1), makeMessage(2)], nextBefore: null }],
      pageParams: [undefined, EventSeq.make(3)],
    }),
  )

  appendMainMessage(queryClient, makeMessage(6))
  const timeline = queryClient.getQueryData<InfiniteData<MessagePage, EventSeq | undefined>>(
    queryKeys.timeline,
  )!
  assert.deepEqual(
    flattenTimelinePages(timeline.pages).map((m) => m.seq),
    [1, 2, 3, 4, 6],
  )

  // Advancing lastSeen clears acknowledged brief items without removing pending decisions.
  applyLastSeen(queryClient, { userLastSeenSeq: EventSeq.make(5), version: 1 })
  const meta = queryClient.getQueryData<WorkspaceMetaSnapshot>(queryKeys.meta)!
  assert.equal(meta.lastSeen.userLastSeenSeq, 5)
  assert.deepEqual(meta.brief, [])
  assert.deepEqual(queryClient.getQueryData<ReadonlyArray<Decision>>(queryKeys.decisions), [pending])

  // Thread cache receives replies and bumps thread version independently of main timeline.
  const threadId = ThreadId.make('thread-1')
  queryClient.setQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(
    queryKeys.thread(threadId),
    {
      pages: [{
        thread: {
          id: threadId,
          title: 'Thread 1',
          summary: null,
          status: 'open',
          version: 1,
          updatedAt: '2026-11-20T12:00:00.000Z',
        },
        messages: [],
        nextBefore: null,
      }],
      pageParams: [undefined],
    },
  )

  appendThreadMessage(queryClient, threadId, makeMessage(7, threadId), 2)
  const threadData = queryClient.getQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(
    queryKeys.thread(threadId),
  )!
  assert.equal(threadData.pages[0]?.thread.version, 2)
  assert.equal(threadData.pages[0]?.messages.length, 1)

  // SSE decision.answered removes decision immediately from pending queue.
  const api = createApiClient({
    getToken: () => 'c'.repeat(64),
    fetchImpl: async () => new Response(JSON.stringify([]), { status: 200 }),
  })
  const answeredEvent: AgentEvent = {
    seq: EventSeq.make(8),
    type: 'decision.answered',
    entityId: pending.id,
    version: 2,
    summary: { kind: 'app_enable', status: 'rejected', threadId: null },
    createdAt: '2026-11-20T12:00:08.000Z',
  }
  await applySseEvent(queryClient, api, answeredEvent, threadId)
  assert.deepEqual(queryClient.getQueryData<ReadonlyArray<Decision>>(queryKeys.decisions), [])
  assert.equal(queryClient.getQueryData<WorkspaceMetaSnapshot>(queryKeys.meta)?.cursorSeq, 8)
})

test('applyBrainDelta tracks live thinkingDelta, phase, and upserted tool execution steps before text arrives', () => {
  const queryClient = new QueryClient()
  const msgId = MessageId.make('msg-live-trace')

  applyBrainDelta(queryClient, {
    messageId: msgId,
    threadId: null,
    text: '',
    phase: 'thinking',
    thinkingDelta: '先查看连接器配置面板...',
  })
  applyBrainDelta(queryClient, {
    messageId: msgId,
    threadId: null,
    text: '',
    phase: 'tool',
    step: {
      id: 'call-1',
      kind: 'tool',
      toolName: 'read',
      label: '读取 components/SettingsDialog.tsx',
      status: 'running',
    },
  })

  let drafts = queryClient.getQueryData<Record<string, { content: string; thinking?: string; steps?: Array<{ id: string; status: string; durationMs?: number }> }>>(queryKeys.streaming)
  assert.equal(drafts?.[msgId]?.content, '')
  assert.equal(drafts?.[msgId]?.thinking, '先查看连接器配置面板...')
  assert.equal(drafts?.[msgId]?.steps?.length, 1)
  assert.equal(drafts?.[msgId]?.steps?.[0]?.status, 'running')

  applyBrainDelta(queryClient, {
    messageId: msgId,
    threadId: null,
    text: '',
    phase: 'thinking',
    step: {
      id: 'call-1',
      kind: 'tool',
      toolName: 'read',
      label: '读取 components/SettingsDialog.tsx',
      status: 'done',
      durationMs: 38,
    },
  })
  applyBrainDelta(queryClient, {
    messageId: msgId,
    threadId: null,
    text: '已梳理完毕。',
    phase: 'replying',
  })

  drafts = queryClient.getQueryData(queryKeys.streaming)
  assert.equal(drafts?.[msgId]?.steps?.length, 1)
  assert.equal(drafts?.[msgId]?.steps?.[0]?.status, 'done')
  assert.equal(drafts?.[msgId]?.steps?.[0]?.durationMs, 38)
  assert.equal(drafts?.[msgId]?.content, '已梳理完毕。')
})
