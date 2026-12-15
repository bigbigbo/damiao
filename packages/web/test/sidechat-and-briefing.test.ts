import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ClientRequestId,
  EventSeq,
  MessageId,
  ThreadId,
  type Bootstrap,
  type BriefingItem,
  type Message,
  type Thread,
} from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Effect } from 'effect'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FocusView } from '../src/components/FocusView.js'
import { MainTimeline } from '../src/components/MainTimeline.js'
import { Sidebar } from '../src/components/Sidebar.js'
import { ThreadPanel } from '../src/components/ThreadPanel.js'
import { queryKeys } from '../src/queries/keys.js'
import { applyBootstrapSnapshot, applySseEvent, mergeLatestThreadPage } from '../src/queries/sync.js'
import { createApiClient } from '../src/services/api.js'
import { isWhitelistedBriefingEvent } from '../src/services/payloads.js'

const TOKEN = 'f'.repeat(64)

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('side chat creation, title sync, and close flow', async () => {
  const recordedRequests: Array<{ method: string; url: string; body: unknown }> = []
  const freeThread: Thread = {
    id: ThreadId.make('thr-free-601'),
    title: null,
    summary: null,
    status: 'open',
    version: 1,
    updatedAt: '2026-11-23T10:00:00.000Z',
  }
  const api = createApiClient({
    baseUrl: 'http://127.0.0.1:17471',
    getToken: () => TOKEN,
    generateRequestId: () => ClientRequestId.make('req-fixture'),
    fetchImpl: async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      recordedRequests.push({ method, url, body })

      if (url.endsWith('/v1/threads') && method === 'POST') {
        return jsonResponse(freeThread, 201)
      }
      if (url.endsWith('/v1/threads') && method === 'GET') {
        return jsonResponse([freeThread])
      }
      if (url.endsWith(`/v1/threads/${freeThread.id}/close`) && method === 'POST') {
        return jsonResponse({ ...freeThread, status: 'closed', version: 3 })
      }
      if (url.includes(`/v1/threads/${freeThread.id}`) && method === 'GET') {
        return jsonResponse({
          thread: freeThread,
          messages: [],
          nextBefore: null,
        })
      }
      return jsonResponse({ error: 'Not found' }, 404)
    },
  })

  // 1. openThread defaults expectedVersion to 0 and sends no title unless one is given.
  const createdFree = await Effect.runPromise(api.openThread({}))
  assert.equal(createdFree.id, freeThread.id)
  assert.deepEqual(recordedRequests[0]?.body, {
    clientRequestId: 'req-fixture',
    expectedVersion: 0,
  })

  const listed = await Effect.runPromise(api.listThreads())
  assert.equal(listed.length, 1)

  // 2. Bootstrap & SSE sync populate queryKeys.threads and auto-title on first message!
  const queryClient = new QueryClient()
  const qaUserMsg: Message = {
    id: MessageId.make('msg-qa-1'),
    seq: EventSeq.make(1),
    threadId: null,
    role: 'user',
    content: '帮我分析下 SQLite 单写者架构',
    refs: [],
    version: 1,
    createdAt: '2026-11-23T09:58:00.000Z',
  }
  const qaAssistantMsg: Message = {
    id: MessageId.make('msg-qa-2'),
    seq: EventSeq.make(2),
    threadId: null,
    role: 'assistant',
    content: '单写者短事务配合 WAL 读写并发，可彻底避免锁竞争。',
    refs: [{ kind: 'thread', threadId: freeThread.id }],
    version: 1,
    createdAt: '2026-11-23T09:59:00.000Z',
  }
  const snap: Bootstrap = {
    messages: [qaUserMsg, qaAssistantMsg],
    nextBefore: null,
    cursorSeq: EventSeq.make(4),
    lastSeen: { userLastSeenSeq: EventSeq.make(4), version: 1 },
    brief: [],
    threads: [freeThread],
    pendingDecisions: [],
    enabledMiniApps: [],
  }
  applyBootstrapSnapshot(queryClient, snap)
  assert.equal(queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.threads)?.length, 1)

  // SSE message.created with auto-derived threadTitle updates untitled standalone side-chat in sidebar!
  await applySseEvent(queryClient, api, {
    seq: EventSeq.make(6),
    type: 'message.created',
    entityId: 'msg-side-first',
    version: 1,
    summary: {
      threadId: freeThread.id,
      threadVersion: 2,
      threadTitle: '自由探讨新缓存淘汰策略',
      role: 'user',
      preview: '自由探讨新缓存淘汰策略',
    },
    createdAt: '2026-11-23T10:06:00.000Z',
  })
  const syncedThreads = queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.threads) ?? []
  assert.equal(syncedThreads.length, 1)
  assert.equal(syncedThreads[0]?.id, freeThread.id)
  assert.equal(syncedThreads[0]?.title, '自由探讨新缓存淘汰策略')

  // 3. Verify Sidebar renders side-chat list, new button, and active state with zero Emoji!
  const sidebarHtml = renderToStaticMarkup(
    createElement(Sidebar, {
      layoutState: 'focusedThread',
      activeThreadId: freeThread.id,
      activeMiniAppId: null,
      threads: syncedThreads,
      miniApps: [],
      connectionTone: 'active',
      connectionLabel: '已连接',
      onSelectMain: () => {},
      onSelectFocus: () => {},
      onSelectThread: () => {},
      onCreateSideChat: () => {},
      onCloseSideChat: () => {},
      onSelectMiniApp: () => {},
      onOpenSettings: () => {},
    }),
  )
  assert.match(sidebarHtml, /sidebar-sidechats-section/)
  assert.match(sidebarHtml, /sidebar-new-sidechat-button/)
  assert.match(sidebarHtml, /自由探讨新缓存淘汰策略/)
  assert.match(sidebarHtml, /关闭旁聊：自由探讨新缓存淘汰策略/)

  const timelineHtml = renderToStaticMarkup(
    createElement(MainTimeline, {
      messages: [qaUserMsg, qaAssistantMsg],
      pendingDecisions: [],
      streamingDrafts: [],
      hasOlderMessages: false,
      isFetchingOlder: false,
      isLoading: false,
      onLoadOlder: () => {},
      onOpenThreadById: () => {},
      onSendMessage: async () => {},
      onAnswerDecision: async () => {},
    }),
  )
  assert.match(timelineHtml, /message-reply-msg-qa-1/)
  assert.doesNotMatch(timelineHtml, /开启旁聊/)
  assert.match(timelineHtml, /message-open-thread-msg-qa-2/)
  assert.match(timelineHtml, /打开话题/)

  // 4. Verify ThreadPanel renders an empty side chat cleanly.
  queryClient.setQueryData(queryKeys.thread(freeThread.id), {
    pages: [{
      thread: freeThread,
      messages: [],
      nextBefore: null,
    }],
    pageParams: [undefined],
  })
  const standalonePanelHtml = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ThreadPanel, {
        api,
        threadId: freeThread.id,
        pendingDecisions: [],
        streamingDrafts: [],
        onOpenThread: () => {},
        onAnswerDecision: async () => {},
      }),
    ),
  )
  assert.match(standalonePanelHtml, /damiao-canvas-glow/)
  assert.equal((standalonePanelHtml.match(/max-w-3xl/g) ?? []).length, 2)
  assert.doesNotMatch(standalonePanelHtml, /<h[12]/)
  assert.match(standalonePanelHtml, /独立旁聊已就绪，此处的讨论与主对话严格隔离/)

  const closed = await Effect.runPromise(api.closeThread(freeThread.id, 2))
  assert.deepEqual(recordedRequests.at(-1)?.body, { clientRequestId: 'req-fixture', expectedVersion: 2 })
  await applySseEvent(queryClient, api, {
    seq: EventSeq.make(7), type: 'thread.closed', entityId: freeThread.id,
    version: closed.version, summary: {}, createdAt: closed.updatedAt,
  }, freeThread.id)
  assert.deepEqual(queryClient.getQueryData(queryKeys.threads), [])
  assert.equal(queryClient.getQueryData<{ pages: [{ thread: Thread }] }>(queryKeys.thread(freeThread.id))?.pages[0].thread.status, 'closed')
  await applySseEvent(queryClient, api, {
    seq: EventSeq.make(8), type: 'thread.created', entityId: 'damiao-sidechat', version: 1,
    summary: { title: 'Damiao 新建的旁聊' }, createdAt: closed.updatedAt,
  })
  assert.deepEqual(
    queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.threads)?.map(({ id, title }) => ({ id, title })),
    [{ id: 'damiao-sidechat', title: 'Damiao 新建的旁聊' }],
  )
})

test('a silent side chat opening renders as an assistant bubble after SSE and after a fresh thread fetch', async () => {
  const stamp = '2026-12-02T00:00:00.000Z'
  const id = ThreadId.make('forked-side-chat')
  const thread: Thread = { id, title: '缓存回滚', summary: '对比缓存失效策略', status: 'open', version: 2, updatedAt: stamp }
  const opening: Message = {
    id: MessageId.make('sidechat-opening'), seq: EventSeq.make(3), threadId: id,
    role: 'assistant', content: '我们在这里接着聊缓存回滚。你想先看哪种策略？',
    silent: true, refs: [], version: 1, createdAt: stamp,
  }
  const api = createApiClient({
    baseUrl: 'http://127.0.0.1:17471',
    getToken: () => TOKEN,
    fetchImpl: async (input) => {
      assert.equal(new URL(String(input)).pathname, `/v1/threads/${id}`)
      return jsonResponse({ thread, messages: [opening], nextBefore: null })
    },
  })
  const renderThread = (client: QueryClient) => renderToStaticMarkup(createElement(
    QueryClientProvider,
    { client },
    createElement(ThreadPanel, { api, threadId: id, pendingDecisions: [], streamingDrafts: [], onOpenThread() {}, async onAnswerDecision() {} }),
  ))

  const live = new QueryClient()
  await applySseEvent(live, api, {
    seq: EventSeq.make(2), type: 'thread.created', entityId: id, version: thread.version,
    createdAt: stamp, summary: { title: thread.title },
  })
  await applySseEvent(live, api, {
    seq: opening.seq, type: 'message.created', entityId: opening.id, version: opening.version, createdAt: stamp,
    summary: { threadId: id, threadVersion: thread.version, role: opening.role, preview: opening.content, silent: true },
  }, id)
  assert.equal(live.getQueryData<Thread[]>(queryKeys.threads)?.[0]?.version, thread.version)
  const liveHtml = renderThread(live)
  assert.match(liveHtml, /data-testid="message-item-sidechat-opening" data-role="assistant"/)
  assert.ok(liveHtml.includes(opening.content))

  const fresh = new QueryClient()
  const page = await Effect.runPromise(api.getThread(id, { limit: 50 }))
  assert.deepEqual(page.messages, [opening])
  mergeLatestThreadPage(fresh, id, page)
  const html = renderThread(fresh)
  assert.match(html, /data-testid="message-item-sidechat-opening" data-role="assistant"/)
  assert.ok(html.includes(opening.content))
  assert.doesNotMatch(html, /独立旁聊已就绪/)
})

test('FocusView merges away updates cleanly, strictly filters out machine pipeline events, and renders Chinese business results with jump links', () => {
  const machineNoise: BriefingItem[] = [
    {
      count: 4,
      latest: {
        seq: EventSeq.make(10),
        type: 'message.created',
        entityId: 'msg-noise-1',
        version: 1,
        summary: { role: 'assistant', preview: 'internal progress' },
        createdAt: '2026-11-23T08:00:00.000Z',
      },
    },
    {
      count: 2,
      latest: {
        seq: EventSeq.make(11),
        type: 'connectors.synced',
        entityId: 'jira',
        version: 1,
        summary: { connector: 'jira', insertedCount: 3 },
        createdAt: '2026-11-23T08:01:00.000Z',
      },
    },
    {
      count: 1,
      latest: {
        seq: EventSeq.make(12),
        type: 'decision.created',
        entityId: 'dec-noise-1',
        version: 1,
        summary: { kind: 'app_enable', status: 'pending' },
        createdAt: '2026-11-23T08:02:00.000Z',
      },
    },
    {
      count: 1,
      latest: {
        seq: EventSeq.make(13),
        type: 'proactive.candidate_downgraded',
        entityId: 'legacy-cand-1',
        version: 1,
        summary: { title: 'legacy downgraded candidate' },
        createdAt: '2026-11-23T08:03:00.000Z',
      },
    },
  ]

  for (const item of machineNoise) {
    assert.equal(isWhitelistedBriefingEvent(item.latest), false, `Expected ${item.latest.type} to be rejected`)
  }

  // Noise-only briefing renders no away-updates card in FocusView!
  const emptyNoiseHtml = renderToStaticMarkup(
    createElement(FocusView, {
      focus: null,
      brief: machineNoise,
      pendingCount: 0,
      onUpdateItem: async () => {},
      onCloseItem: async () => {},
      onSaveRawMarkdown: async () => {},
      onOpenThread: () => {},
      onOpenPending: () => {},
    }),
  )
  assert.doesNotMatch(emptyNoiseHtml, /focus-away-updates-section/)

  const businessItems: BriefingItem[] = [
    {
      count: 1,
      category: 'proactive_shelved',
      headline: '夜间发版窗口搁置进展',
      summaryText: '发版流水线已完成预检，已归入在跟的事备查',
      threadId: ThreadId.make('thr-release-1'),
      latest: {
        seq: EventSeq.make(20),
        type: 'proactive.shelved',
        entityId: 'release-cutoff',
        version: 1,
        summary: { focusId: 'release-cutoff', threadId: 'thr-release-1' },
        createdAt: '2026-11-23T09:00:00.000Z',
      },
    },
    {
      count: 1,
      category: 'mini_app',
      headline: '小应用巡检异常',
      summaryText: 'PR 盯盘新增 CI 失败 1 个：acme/web#42',
      appId: 'pr-radar',
      latest: {
        seq: EventSeq.make(22),
        type: 'app.briefing',
        entityId: 'pr-radar',
        version: 1,
        summary: { preview: 'PR 盯盘新增 CI 失败 1 个：acme/web#42' },
        createdAt: '2026-11-23T09:10:00.000Z',
      },
    },
  ]

  const mergedFocusHtml = renderToStaticMarkup(
    createElement(FocusView, {
      focus: null,
      brief: [...machineNoise, ...businessItems],
      onUpdateItem: async () => {},
      onCloseItem: async () => {},
      onSaveRawMarkdown: async () => {},
      onOpenThread: () => {},
      onOpenMiniApp: () => {},
    }),
  )

  assert.doesNotMatch(mergedFocusHtml, /message\.created|connectors\.synced|decision\.created|internal progress|legacy downgraded/)
  assert.doesNotMatch(mergedFocusHtml, /2 项记录|标记已读|focus-acknowledge-brief-button/)
  assert.match(mergedFocusHtml, /夜间发版窗口搁置进展/)
  assert.match(mergedFocusHtml, /已归入在跟的事备查/)
  assert.match(mergedFocusHtml, /小应用巡检异常/)
  assert.match(mergedFocusHtml, /acme\/web#42/)
  assert.match(mergedFocusHtml, /查看应用/)
  assert.match(mergedFocusHtml, /查看话题/)
})
