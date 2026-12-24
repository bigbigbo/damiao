import assert from 'node:assert/strict'
import test from 'node:test'
import { EventSeq, MessageId, ThreadId, type AgentEvent, type Bootstrap, type Message, type Thread } from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Effect } from 'effect'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { MainTimeline } from '../src/components/MainTimeline.js'
import { ThreadPanel } from '../src/components/ThreadPanel.js'
import {
  findUnreadDividerMessageId,
  formatTimelineDividerLabel,
  shouldShowTimeDivider,
} from '../src/components/TimelineDivider.js'
import type { ApiClient } from '../src/services/api.js'
import { threadConversation } from '../src/services/conversationStorage.js'
import { createConversationUnread } from '../src/services/conversationUnread.js'
import { mountDom } from './workspace-dom.js'

function makeMessage(
  seq: number,
  createdAt: string,
  options: { role?: Message['role']; threadId?: ThreadId | null; silent?: boolean } = {},
): Message {
  const threadId = options.threadId ?? null
  return {
    id: MessageId.make(`msg-${threadId ?? 'main'}-${seq}`),
    seq: EventSeq.make(seq),
    threadId,
    role: options.role ?? 'assistant',
    content: `消息 ${seq}`,
    refs: [],
    version: 1,
    createdAt,
    ...(options.silent ? { silent: true } : {}),
  }
}

function makeCreatedEvent(seq: number, role: Message['role'], threadId: ThreadId | null = null, silent = false): AgentEvent {
  return {
    seq: EventSeq.make(seq),
    type: 'message.created',
    timestamp: '2026-12-24T02:00:00.000Z',
    summary: {
      role,
      threadId,
      silent,
      preview: `消息 ${seq}`,
    },
  } as unknown as AgentEvent
}

function makeBootstrap(cursorSeq: number, messages: ReadonlyArray<Message>, threads: ReadonlyArray<Thread> = []): Bootstrap {
  return {
    cursorSeq: EventSeq.make(cursorSeq),
    messages: [...messages],
    nextBefore: null,
    threads: [...threads],
  } as unknown as Bootstrap
}

function makeThread(id: string): Thread {
  return {
    id: ThreadId.make(id),
    title: '旁聊',
    status: 'open',
    version: 1,
    createdAt: '2026-12-24T01:00:00.000Z',
    updatedAt: '2026-12-24T01:00:00.000Z',
  } as unknown as Thread
}

test('time divider helper handles 10-minute gaps and calendar day boundaries', () => {
  const now = new Date(2026, 11, 24, 12, 0, 0)
  const base = new Date(2026, 11, 24, 10, 0, 0).toISOString()
  const plus9m = new Date(2026, 11, 24, 10, 9, 59).toISOString()
  const plus10m = new Date(2026, 11, 24, 10, 10, 0).toISOString()
  const lateYesterday = new Date(2026, 11, 23, 23, 59, 0).toISOString()
  const earlyToday = new Date(2026, 11, 24, 0, 1, 0).toISOString()
  const earlierThisYear = new Date(2026, 10, 5, 9, 5, 0).toISOString()
  const lastYear = new Date(2025, 11, 31, 21, 30, 0).toISOString()

  assert.equal(shouldShowTimeDivider(undefined, { createdAt: base }), false)
  assert.equal(shouldShowTimeDivider({ createdAt: base }, { createdAt: plus9m }), false)
  assert.equal(shouldShowTimeDivider({ createdAt: base }, { createdAt: plus10m }), true)
  assert.equal(shouldShowTimeDivider({ createdAt: lateYesterday }, { createdAt: earlyToday }), true)

  assert.equal(formatTimelineDividerLabel(base, now), '10:00')
  assert.equal(formatTimelineDividerLabel(lateYesterday, now), '昨天 23:59')
  assert.equal(formatTimelineDividerLabel(earlierThisYear, now), '11月5日 09:05')
  assert.equal(formatTimelineDividerLabel(lastYear, now), '2025年12月31日 21:30')
})

test('findUnreadDividerMessageId picks first visible non-user message after cursor', () => {
  const messages = [
    makeMessage(1, '2026-12-24T01:00:00.000Z', { role: 'assistant' }),
    makeMessage(2, '2026-12-24T01:01:00.000Z', { role: 'user' }),
    makeMessage(3, '2026-12-24T01:02:00.000Z', { role: 'assistant', silent: true }),
    makeMessage(4, '2026-12-24T01:03:00.000Z', { role: 'assistant' }),
    makeMessage(5, '2026-12-24T01:04:00.000Z', { role: 'assistant' }),
  ]

  assert.equal(findUnreadDividerMessageId(messages, undefined), undefined)
  assert.equal(findUnreadDividerMessageId(messages, 1), 'msg-main-4')
  assert.equal(findUnreadDividerMessageId(messages, 5), undefined)
})

test('conversationUnread captures divider on return from away, reload, and clears on send or switch', async (context) => {
  const { restore, window } = mountDom()
  context.after(() => restore())
  window.localStorage.clear()

  const api = {
    getMessages: () => Effect.succeed({ messages: [], nextBefore: null }),
    getThread: () => Effect.succeed({ messages: [], nextBefore: null, thread: makeThread('t1') }),
  } as unknown as ApiClient

  const unread = createConversationUnread()
  const threadId = ThreadId.make('t1')
  const threadKey = threadConversation(threadId)

  await unread.bootstrap(makeBootstrap(5, [], [makeThread('t1')]), api)
  assert.deepEqual(unread.getDividersSnapshot(), {})

  // Leave window, receive assistant message, return -> divider anchored at seq 5
  unread.select(null)
  unread.receive(makeCreatedEvent(6, 'assistant'))
  assert.equal(unread.getSnapshot().main, 1)
  unread.select('main')
  assert.equal(unread.getSnapshot().main, undefined)
  assert.equal(unread.getDividersSnapshot().main, 5)

  // Brief blur/refocus without new messages preserves divider
  unread.select(null)
  unread.select('main')
  assert.equal(unread.getDividersSnapshot().main, 5)

  // User sends a message while active -> divider clears
  unread.receive(makeCreatedEvent(7, 'user'))
  assert.equal(unread.getDividersSnapshot().main, undefined)

  // Switch to thread, leave, receive message, return -> switching to main clears thread divider
  unread.select(threadKey)
  unread.select(null)
  unread.receive(makeCreatedEvent(8, 'assistant', threadId))
  unread.select(threadKey)
  assert.equal(unread.getDividersSnapshot()[threadKey], 7)
  unread.select('main')
  assert.equal(unread.getDividersSnapshot()[threadKey], undefined)

  // Reload with missed assistant messages on main -> divider anchored at prior cursor (8)
  const reloaded = createConversationUnread()
  await reloaded.bootstrap(
    makeBootstrap(
      10,
      [
        makeMessage(9, '2026-12-24T02:00:00.000Z', { role: 'user' }),
        makeMessage(10, '2026-12-24T02:01:00.000Z', { role: 'assistant' }),
      ],
      [makeThread('t1')],
    ),
    api,
  )
  assert.equal(reloaded.getSnapshot().main, undefined)
  assert.equal(reloaded.getDividersSnapshot().main, 8)
  reloaded.dispose()

  // Reload with only a user message -> no divider
  const reloadedUserOnly = createConversationUnread()
  await reloadedUserOnly.bootstrap(
    makeBootstrap(11, [makeMessage(11, '2026-12-24T02:02:00.000Z', { role: 'user' })], [makeThread('t1')]),
    api,
  )
  assert.equal(reloadedUserOnly.getDividersSnapshot().main, undefined)
  reloadedUserOnly.dispose()

  // Active side chat reload fetches thread page and places divider before marking read
  const reloadedThread = createConversationUnread()
  reloadedThread.select(threadKey)
  const threadApi = {
    getMessages: () => Effect.succeed({ messages: [], nextBefore: null }),
    getThread: () => Effect.succeed({
      messages: [makeMessage(12, '2026-12-24T02:10:00.000Z', { role: 'assistant', threadId })],
      nextBefore: null,
      thread: makeThread('t1'),
    }),
  } as unknown as ApiClient
  await reloadedThread.bootstrap(makeBootstrap(12, [], [makeThread('t1')]), threadApi)
  assert.equal(reloadedThread.getSnapshot()[threadKey], undefined)
  assert.equal(reloadedThread.getDividersSnapshot()[threadKey], 8)
  reloadedThread.dispose()

  unread.dispose()
})

test('MainTimeline and ThreadPanel use gap-6 and render time and unread dividers', async (context) => {
  const { restore, window } = mountDom()
  const container = window.document.getElementById('root')!
  const root = createRoot(container)
  context.after(() => {
    act(() => root.unmount())
    restore()
  })

  const messages = [
    makeMessage(1, '2026-12-24T01:00:00.000Z', { role: 'user' }),
    makeMessage(2, '2026-12-24T01:02:00.000Z', { role: 'assistant' }),
    makeMessage(3, '2026-12-24T01:20:00.000Z', { role: 'assistant' }),
  ]

  act(() => {
    root.render(createElement(MainTimeline, {
      messages,
      unreadDividerAfterSeq: 2,
      pendingDecisions: [],
      streamingDrafts: [],
      hasOlderMessages: false,
      isFetchingOlder: false,
      isLoading: false,
      onLoadOlder: () => {},
      onOpenThreadById: () => {},
      onSendMessage: async () => undefined,
      onAnswerDecision: async () => {},
    }))
  })

  const mainScroll = container.querySelector('[data-testid="main-timeline-scroll"]')!
  const mainDock = container.querySelector('.damiao-timeline-dock')
  assert.ok(mainScroll.querySelector('.damiao-timeline-content')?.classList.contains('gap-6'))
  assert.ok(mainDock && !mainScroll.contains(mainDock))
  assert.equal(mainDock.parentElement, mainScroll.parentElement)
  assert.ok(mainDock.querySelector('[data-testid="main-composer"]'))
  assert.equal(container.querySelectorAll('[data-testid="timeline-time-divider"]').length, 1)
  const mainUnread = container.querySelector('[data-testid="unread-divider"]')
  assert.ok(mainUnread)
  assert.match(mainUnread.textContent ?? '', /以下是新消息/)
  assert.equal(mainUnread.nextElementSibling?.textContent?.includes('消息 3'), true)

  const threadId = ThreadId.make('t-div')
  const thread = makeThread('t-div')
  const threadMessages = [
    makeMessage(10, '2026-12-24T01:00:00.000Z', { role: 'user', threadId }),
    makeMessage(11, '2026-12-24T01:30:00.000Z', { role: 'assistant', threadId }),
  ]
  const api = {
    getThread: () => Effect.succeed({ thread, messages: threadMessages, nextBefore: null }),
    getAssets: () => Effect.succeed({ items: [] }),
    getBookmarks: () => Effect.succeed({ items: [] }),
    replyThread: () => Effect.succeed({ message: threadMessages[0]! }),
    uploadImage: () => Effect.succeed({ assetId: 'a1' }),
    steerBrain: () => Effect.succeed({ accepted: true }),
  } as unknown as ApiClient
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

  await act(async () => {
    root.render(createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ThreadPanel, {
        api,
        threadId,
        listedThread: thread,
        unreadDividerAfterSeq: 10,
        pendingDecisions: [],
        streamingDrafts: [],
        onOpenThread: () => {},
        onAnswerDecision: async () => {},
      }),
    ))
    await Promise.resolve()
    await Promise.resolve()
  })

  const threadScroll = container.querySelector('[data-testid="thread-timeline-scroll"]')!
  const threadDock = container.querySelector('.damiao-timeline-dock')
  assert.ok(threadScroll.querySelector('.damiao-timeline-content')?.classList.contains('gap-6'))
  assert.ok(threadDock && !threadScroll.contains(threadDock))
  assert.equal(threadDock.parentElement, threadScroll.parentElement)
  assert.ok(threadDock.querySelector('[data-testid="thread-composer"]'))
  assert.equal(container.querySelectorAll('[data-testid="timeline-time-divider"]').length, 1)
  assert.equal(container.querySelectorAll('[data-testid="unread-divider"]').length, 1)
})
