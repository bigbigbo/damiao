import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { EventSeq, MessageId, ThreadId, type AgentEvent, type Bootstrap, type Message, type Thread } from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { Effect } from 'effect'
import { JSDOM } from 'jsdom'
import { createComposerSessions } from '../src/machines/composerSessions.js'
import { queryKeys, type WorkspaceMetaSnapshot } from '../src/queries/keys.js'
import { threadConversation } from '../src/services/conversationStorage.js'
import { createConversationUnread } from '../src/services/conversationUnread.js'
import { mountDom } from './workspace-dom.js'

const stamp = '2026-11-27T00:00:00.000Z'
const sideA = ThreadId.make('side-a')
const sideB = ThreadId.make('side-b')
const laneA = threadConversation(sideA)
const laneB = threadConversation(sideB)
const makeThread = (id: ThreadId, title: string): Thread => ({ id, title, summary: null, status: 'open', version: 1, updatedAt: stamp })
const makeMessage = (seq: number, threadId: ThreadId | null, role: Message['role'] = 'assistant'): Message => ({
  id: MessageId.make(`msg-${seq}`), seq: EventSeq.make(seq), threadId, role,
  content: `原始消息 ${seq}`, refs: [], version: 1, createdAt: stamp,
})
const makeEvent = (message: Message): AgentEvent => ({
  seq: message.seq, type: 'message.created', entityId: message.id, version: 1,
  summary: { threadId: message.threadId, role: message.role, ...(message.silent ? { silent: true } : {}) }, createdAt: stamp,
})
const threadA = makeThread(sideA, '旁聊 A')
const threadB = makeThread(sideB, '旁聊 B')
const snapshot = (seq: number, messages: Message[] = [], threads = [threadA, threadB]): Bootstrap => ({
  cursorSeq: EventSeq.make(seq), lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
  nextBefore: null, messages, threads, brief: [], pendingDecisions: [], enabledMiniApps: [], activeBrainMessages: [],
})

test('unread cursors baseline historical messages, deduplicate live and paged recovery, and persist selection', async (context) => {
  const dom = new JSDOM('', { url: 'https://sidechat.test' })
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  globalThis.window = dom.window
  context.after(() => {
    dom.window.close()
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  })
  const calls: Array<number | undefined> = []
  const api = {
    getMessages: () => Effect.succeed({ messages: [], nextBefore: null }),
    getThread: (_id: ThreadId, query?: { before?: EventSeq }) => {
      const before = query?.before
      calls.push(before)
      return Effect.succeed({
        thread: threadA,
        messages: before === 15 ? [makeMessage(14, sideA, 'user')] : [makeMessage(12, sideA)],
        nextBefore: before === 15 ? EventSeq.make(14) : null,
      })
    },
  }
  const unread = createConversationUnread()
  await unread.bootstrap(snapshot(5, [makeMessage(5, null)]), api)
  assert.deepEqual(calls, [])
  unread.select(laneA)
  unread.receive(makeEvent(makeMessage(6, null, 'user')))
  unread.receive(makeEvent(makeMessage(7, null, 'system')))
  unread.receive(makeEvent(makeMessage(8, null)))
  unread.receive(makeEvent(makeMessage(8, null)))
  unread.receive(makeEvent(makeMessage(9, sideA)))
  unread.receive(makeEvent(makeMessage(10, sideB)))
  assert.deepEqual(unread.getSnapshot(), { main: 2, [laneB]: 1 })
  unread.select('main')
  unread.select(laneB)
  assert.deepEqual(unread.getSnapshot(), {})
  unread.dismiss(laneB)
  unread.receive(makeEvent(makeMessage(11, sideB)))
  assert.deepEqual(unread.getSnapshot(), {})

  const restored = createConversationUnread()
  const recovery = restored.bootstrap(snapshot(14, [], [threadA]), api)
  restored.receive(makeEvent(makeMessage(12, sideA)))
  restored.receive(makeEvent(makeMessage(15, sideA)))
  await recovery
  assert.deepEqual(calls, [15, 14])
  assert.deepEqual(restored.getSnapshot(), { [laneA]: 2 })
  restored.select(laneA)
  assert.deepEqual(restored.getSnapshot(), {})
  const saved = JSON.parse(dom.window.localStorage.getItem('damiao.conversation-read.v1')!)
  assert.deepEqual(saved, { baseline: 5, read: { main: 14, [laneA]: 15 } })

  restored.select(laneB)
  restored.select(null)
  restored.receive(makeEvent(makeMessage(16, sideB)))
  restored.receive(makeEvent(makeMessage(17, null)))
  assert.deepEqual(restored.getSnapshot(), { main: 1, [laneB]: 1 })

  let recoverySignal: AbortSignal | undefined
  const recoveryAfterClose = restored.bootstrap(snapshot(18, [], [threadA, { ...threadB, status: 'closed' }]), {
    ...api,
    getThread(id, _query, signal) {
      assert.equal(id, sideA)
      recoverySignal = signal
      return Effect.never
    },
  })
  assert.deepEqual(restored.getSnapshot(), { main: 1 })
  assert.deepEqual(JSON.parse(dom.window.localStorage.getItem('damiao.conversation-read.v1')!), saved)
  assert.equal(recoverySignal?.aborted, false)
  restored.dispose()
  assert.equal(recoverySignal?.aborted, true)
  await recoveryAfterClose
})

test('bootstrap restores unread recovery and read cursors for a previously archived side chat', async (context) => {
  const { window, restore } = mountDom()
  context.after(restore)
  const unread = createConversationUnread()
  const archived = { ...threadB, status: 'closed', version: 2 } satisfies Thread
  const reopened = { ...threadB, version: 3 }
  const missed = makeMessage(4, sideB)
  const api = {
    getMessages: () => Effect.succeed({ messages: [], nextBefore: null }),
    getThread: () => Effect.succeed({ thread: reopened, messages: [missed], nextBefore: null }),
  }
  await unread.bootstrap(snapshot(1, [], [threadB]), api)
  unread.dismiss(laneB)
  await unread.bootstrap(snapshot(2, [], [archived]), api)
  unread.receive(makeEvent(makeMessage(3, sideB)))
  assert.deepEqual(unread.getSnapshot(), {})

  await unread.bootstrap(snapshot(4, [], [reopened]), api)
  assert.deepEqual(unread.getSnapshot(), { [laneB]: 1 })
  unread.select(laneB)
  unread.receive(makeEvent(makeMessage(5, sideB)))
  assert.deepEqual(unread.getSnapshot(), {})
  assert.equal(JSON.parse(window.localStorage.getItem('damiao.conversation-read.v1')!).read[laneB], 5)
})

test('silent openings stay unread-free across live delivery and persisted-cursor recovery', async (context) => {
  const { restore } = mountDom()
  context.after(restore)
  const opening = { ...makeMessage(3, sideA), silent: true } as const
  const reply = makeMessage(4, sideA)
  let messages: Message[] = [opening]
  const api = {
    getMessages: () => Effect.succeed({ messages: [], nextBefore: null }),
    getThread: () => Effect.succeed({ thread: threadA, messages, nextBefore: null }),
  }
  const unread = createConversationUnread()
  await unread.bootstrap(snapshot(1, [], []), api)
  unread.receive(makeEvent(opening))
  assert.equal(unread.getSnapshot()[laneA] ?? 0, 0)

  // A returning browser has a baseline from before the fork and has never opened it.
  const restored = createConversationUnread()
  await restored.bootstrap(snapshot(3, [], [threadA]), api)
  assert.equal(restored.getSnapshot()[laneA] ?? 0, 0)
  restored.receive(makeEvent(reply))
  assert.equal(restored.getSnapshot()[laneA], 1)

  messages = [opening, reply]
  const recoveredAgain = createConversationUnread()
  await recoveredAgain.bootstrap(snapshot(4, [], [threadA]), api)
  assert.equal(recoveredAgain.getSnapshot()[laneA], 1)
})

test('reopening an archived side chat persists read cursor without recounting pre-archive history or clearing open unreads', async () => {
  const { restore } = mountDom()
  try {
    const oldReply = makeMessage(3, sideA)
    const freshReply = makeMessage(6, sideA)
    let messages: Message[] = [oldReply]
    const api = {
      getMessages: () => Effect.succeed({ messages: [], nextBefore: null }),
      getThread: () => Effect.succeed({ thread: threadA, messages, nextBefore: null }),
    }

    const unread = createConversationUnread()
    await unread.bootstrap(snapshot(1, [], []), api)
    unread.receive(makeEvent(oldReply))
    assert.equal(unread.getSnapshot()[laneA], 1)

    // Archive and reopen while staying on main (never selecting laneA).
    unread.dismiss(laneA)
    assert.equal(unread.getSnapshot()[laneA] ?? 0, 0)
    unread.reopen(laneA)
    assert.equal(unread.getSnapshot()[laneA] ?? 0, 0)

    // Reloading before visiting laneA must not recount pre-archive history.
    const reloaded = createConversationUnread()
    await reloaded.bootstrap(snapshot(5, [], [threadA]), api)
    assert.equal(reloaded.getSnapshot()[laneA] ?? 0, 0)

    // A new reply after reopen is counted as unread, and redundant reopen() calls on an open thread keep it.
    reloaded.receive(makeEvent(freshReply))
    assert.equal(reloaded.getSnapshot()[laneA], 1)
    reloaded.reopen(laneA)
    assert.equal(reloaded.getSnapshot()[laneA], 1)

    messages = [oldReply, freshReply]
    const reloadedAfterReply = createConversationUnread()
    await reloadedAfterReply.bootstrap(snapshot(6, [], [threadA]), api)
    assert.equal(reloadedAfterReply.getSnapshot()[laneA], 1)
  } finally {
    restore()
  }
})

test('workspace keeps drafts and asynchronous operations scoped to their conversations under StrictMode', async (context) => {
  const { window, setDesktop, setFocused, restore } = mountDom()
  window.localStorage.setItem('damiao.host-token', 'test-token')
  const main = { ...makeMessage(1, null), refs: [{ kind: 'thread', threadId: sideB, title: threadB.title }] }
  const originalA = makeMessage(2, sideA)
  const originalB = makeMessage(3, sideB)
  const threadMessages = new Map([[sideA, [originalA]], [sideB, [originalB]]])
  let threads = [threadA, threadB]
  const closedThreads = new Map<ThreadId, Thread>()
  let head = 3
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  let releaseSend: ((succeeded: boolean) => void) | undefined
  const uploads = new Map<string, { finish: () => void; signal: AbortSignal }>()
  const sent: unknown[] = []
  function emitEvent(event: AgentEvent) {
    head = event.seq
    stream!.enqueue(new TextEncoder().encode(`id: ${head}\ndata: ${JSON.stringify(event)}\n\n`))
  }
  function emit(message: Message) {
    emitEvent(makeEvent(message))
  }
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const parsedUrl = new URL(url, window.location.href)
    const path = parsedUrl.pathname
    if (path === '/v1/events/stream') {
      return new Response(new ReadableStream({
        start(controller) {
          stream = controller
          init.signal?.addEventListener('abort', () => controller.close(), { once: true })
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (path === '/v1/bootstrap') {
      return Response.json({
        ...snapshot(head, [main], threads),
        effectiveBrainModel: {
          provider: 'openai', modelId: 'fixture-model', thinkingLevel: null, source: 'configured',
          authStatus: 'ready', modelReady: true, hasAnyConfiguredProvider: true,
        },
        enabledMiniApps: [{ id: 'test-app', name: '测试应用', version: 'v1', permissions: [] }],
      })
    }
    if (path === '/v1/messages') return Response.json({ messages: [main], nextBefore: null })
    if (path === '/v1/apps/test-app/ui') {
      return Response.json({
        appId: 'test-app', version: 'v1', enabledVersion: 'v1', previousVersion: null,
        manifest: { id: 'test-app', name: '测试应用', version: 'v1', uiEntry: 'ui/index.html', serverEntry: 'server/index.js', permissions: [], endpoints: [] },
        html: '<p>测试应用</p>', csp: "default-src 'none'",
      })
    }
    if (path === '/v1/threads') {
      return Response.json(parsedUrl.searchParams.get('status') === 'closed' ? [...closedThreads.values()] : threads)
    }
    if (path === '/v1/attachments/images') {
      const file = (init.body as FormData).get('file') as File
      if (file.name.startsWith('pending-')) {
        const signal = init.signal!
        await new Promise<void>((finish, reject) => {
          uploads.set(file.name, { finish, signal })
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      return Response.json({ path: `/tmp/${file.name}`, filename: file.name, mimeType: file.type, size: file.size })
    }

    const match = /^\/v1\/threads\/([^/]+)(?:\/(messages|close))?$/.exec(path)
    if (!match) return Response.json({}, { status: 404 })
    const id = ThreadId.make(match[1]!)
    const thread = (threads.find((thread) => thread.id === id) ?? closedThreads.get(id))!
    if (match[2] === 'close') {
      threads = threads.filter((thread) => thread.id !== id)
      const closed = { ...thread, status: 'closed', version: 2 } as const
      closedThreads.set(id, closed)
      return Response.json(closed)
    }
    if (match[2] === 'messages') {
      const { content, refs } = JSON.parse(String(init.body))
      sent.push({ id, content, refs })
      const succeeded = await new Promise<boolean>((resolve) => { releaseSend = resolve })
      releaseSend = undefined
      if (!succeeded) return Response.json({ error: '模拟发送失败' }, { status: 500 })
      return Response.json({
        threadVersion: 2,
        message: { ...makeMessage(++head, id, 'user'), content, refs },
      })
    }
    return Response.json({ thread, messages: threadMessages.get(id) ?? [], nextBefore: null })
  })
  const { act, createElement, StrictMode } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { App } = await import('../src/App.js')
  const { createWorkspaceRouter } = await import('../src/router.js')
  let router = createWorkspaceRouter(App, createMemoryHistory())
  const container = window.document.getElementById('root')!
  let root = createRoot(container)
  let queryClient = makeQueryClient()
  function makeQueryClient() {
    return new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false }, mutations: { gcTime: Infinity } } })
  }
  function render() {
    root.render(createElement(StrictMode, null, createElement(QueryClientProvider, { client: queryClient }, createElement(RouterProvider, { router }))))
  }
  context.after(async () => {
    await act(() => root.unmount())
    queryClient.clear()
    restore()
  })
  const query = <T extends HTMLElement = HTMLElement>(selector: string) => window.document.querySelector<T>(selector)
  const mainEntry = '[data-testid="sidebar-main-button"]'
  const threadEntry = (id: ThreadId) => `[data-testid="sidebar-thread-${id}"]`
  const input = () => query<HTMLTextAreaElement>('main textarea')!
  const quote = () => query('[data-testid="composer-quote"]')?.textContent
  const attachment = () => query('[aria-label="待发送图片"]')?.textContent
  const click = (selector: string) => act(async () => {
    assert.ok(query(selector), selector)
    query(selector)!.click()
  })
  async function until(check: () => unknown) {
    for (let i = 0; i < 50 && !check(); i++) await act(() => delay(5))
    assert.ok(check())
  }
  function addFile(filename: string) {
    const fileInput = query<HTMLInputElement>('main input[type=file]')!
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [new File(['image'], filename, { type: 'image/png' })] })
    fileInput.dispatchEvent(new window.Event('change', { bubbles: true }))
  }
  async function draft(message: Message, text: string, filename: string) {
    await click(`[data-testid="message-reply-${message.id}"]`)
    await act(async () => {
      const element = input()
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(element, text)
      element.dispatchEvent(new window.Event('input', { bubbles: true }))
      addFile(filename)
    })
    await until(() => attachment() === filename)
  }
  function assertDraft(message: Message, text: string, filename: string) {
    assert.equal(input().value, text)
    assert.equal(input().disabled, false)
    assert.match(quote() ?? '', new RegExp(message.content))
    assert.equal(attachment(), filename)
  }
  function count(selector: string) {
    return query(`${selector} [data-unread="count"]`)?.textContent
  }

  await act(render)
  await until(() => stream && query(`[data-testid="message-reply-${main.id}"]`))
  assert.equal(query('[data-testid="conversation-toast"]'), null)
  await draft(main, '主对话草稿', 'main.png')

  await click(threadEntry(sideA))
  await until(() => query(`[data-testid="message-reply-${originalA.id}"]`))
  assert.equal(query('main [data-conversation-lane="main"]'), null)
  assert.equal(query('h1')?.textContent, '旁聊 A')
  assert.match(query('header')!.textContent!, /独立旁聊/)
  assert.equal(container.querySelectorAll('header').length, 1)
  assert.equal(query('[data-testid="thread-panel"]')!.querySelectorAll('.max-w-3xl').length, 2)
  await draft(originalA, '旁聊 A 草稿', 'a.png')
  await act(async () => addFile('pending-switch.png'))
  await until(() => uploads.has('pending-switch.png'))
  const switchingUpload = uploads.get('pending-switch.png')!
  await act(async () => {
    emit(makeMessage(4, null))
    emit(makeMessage(5, null))
    emit(makeMessage(6, sideB))
    emit(makeMessage(7, sideB, 'user'))
    await delay(0)
  })
  await until(() => count(mainEntry) === '2' && count(threadEntry(sideB)) === '1')
  assert.equal(container.querySelectorAll('[data-testid="conversation-toast"]').length, 2)
  assert.match(query('[data-testid="conversation-toast"] [type="button"]')?.textContent ?? '', /旁聊 B/)
  assert.ok(query('header [data-unread="dot"]'))
  await click('[aria-label="收起侧栏"]')
  assert.ok(query(`${mainEntry} [data-unread="dot"]`))
  assert.ok(query(`${threadEntry(sideB)} [data-unread="dot"]`))
  await click('[aria-label="展开侧栏"]')

  await click('[data-testid="conversation-toast"] button')
  assert.equal(router.history.location.pathname, `/threads/${sideB}`)
  await until(() => query(`[data-testid="message-reply-${originalB.id}"]`))
  assert.equal(count(threadEntry(sideB)), undefined)
  assert.equal(container.querySelectorAll('[data-testid="conversation-toast"]').length, 1)
  assert.equal(input().value, '')
  assert.equal(quote(), undefined)
  assert.equal(attachment(), undefined)
  assert.equal(switchingUpload.signal.aborted, false)
  await act(async () => switchingUpload.finish())
  assert.equal(attachment(), undefined)
  await draft(originalB, '旁聊 B 草稿', 'b.png')
  await act(async () => {
    setFocused(false)
    emit(makeMessage(head + 1, sideB))
    await delay(0)
  })
  await until(() => count(threadEntry(sideB)) === '1')
  assert.equal(container.querySelectorAll('[data-testid="conversation-toast"]').length, 1)
  await act(() => setFocused(true))
  assert.equal(count(threadEntry(sideB)), undefined)
  assert.equal(container.querySelectorAll('[data-testid="conversation-toast"]').length, 1)
  const toasts = () => [...container.querySelectorAll<HTMLElement>('[data-testid="conversation-toast"]')]
  await click('[aria-label="关闭主对话通知"]')
  assert.equal(toasts().length, 0)

  async function emitMain() {
    await act(async () => {
      emit(makeMessage(head + 1, null))
      await delay(0)
    })
    await until(() => queryClient.getQueryData<WorkspaceMetaSnapshot>(queryKeys.meta)?.cursorSeq === head)
  }

  await click('[data-testid="sidebar-focus-button"]')
  assert.equal(query('main textarea'), null)
  await emitMain()
  assert.equal(toasts().length, 1)
  assert.match(toasts()[0]!.textContent!, /主对话/)
  await click('[aria-label="关闭主对话通知"]')
  assert.equal(toasts().length, 0)

  await click('button[title="测试应用"]')
  await until(() => query('main iframe'))
  assert.equal(query('main textarea'), null)
  await emitMain()
  assert.equal(toasts().length, 1)
  assert.match(toasts()[0]!.textContent!, /主对话/)

  await act(() => setDesktop(true))
  await click('[aria-label="分屏对话"]')
  assert.equal(count(mainEntry), undefined)
  assert.equal(toasts().length, 0)
  await emitMain()
  assert.equal(count(mainEntry), undefined)
  assert.equal(toasts().length, 0)
  await act(() => setDesktop(false))
  await emitMain()
  assert.equal(count(mainEntry), '1')
  assert.equal(toasts().length, 1)
  assert.match(toasts()[0]!.textContent!, /主对话/)
  await act(() => setDesktop(true))
  assert.equal(count(mainEntry), undefined)
  assert.equal(toasts().length, 0)
  await act(() => setDesktop(false))

  await click(threadEntry(sideA))
  assert.ok(query('[aria-label="移除图片 pending-switch.png"]'))
  await click('[aria-label="移除图片 pending-switch.png"]')
  assertDraft(originalA, '旁聊 A 草稿', 'a.png')
  await click('[aria-label="返回主对话"]')
  assert.equal(query('[data-testid="thread-panel"]'), null)
  assert.equal(count(mainEntry), undefined)
  assertDraft(main, '主对话草稿', 'main.png')

  await click(threadEntry(sideA))
  await click('[aria-label="发送消息"]')
  await until(() => releaseSend)
  assert.equal(input().disabled, false)
  assert.equal(input().readOnly, true)
  assert.equal(input().value, '')
  await click(threadEntry(sideB))
  await act(async () => releaseSend!(false))
  assertDraft(originalB, '旁聊 B 草稿', 'b.png')
  assert.doesNotMatch(query('main')!.textContent!, /模拟发送失败/)
  await click(threadEntry(sideA))
  assertDraft(originalA, '旁聊 A 草稿', 'a.png')
  assert.match(query('main')!.textContent!, /模拟发送失败/)
  await click('[aria-label="发送消息"]')
  await until(() => releaseSend)
  await click(threadEntry(sideB))
  await act(async () => releaseSend!(true))
  assertDraft(originalB, '旁聊 B 草稿', 'b.png')
  await act(async () => addFile('pending-close.png'))
  await until(() => uploads.has('pending-close.png'))

  await click(threadEntry(sideA))
  assert.equal(input().value, '')
  assert.equal(input().disabled, false)
  assert.equal(quote(), undefined)
  assert.equal(attachment(), undefined)
  assert.equal(window.localStorage.getItem(`damiao.composer-draft.v1:${laneA}`), null)

  await act(async () => {
    emit(makeMessage(head + 1, sideB))
    await delay(0)
  })
  await until(() => count(threadEntry(sideB)) === '1')
  assert.equal(toasts().length, 1)
  assert.match(toasts()[0]!.textContent!, /旁聊 B/)
  await click('[aria-label="关闭旁聊：旁聊 B"]')
  await until(() => query('[data-testid="archive-sidechat-confirm"]'))
  await click('[data-testid="archive-sidechat-confirm"]')
  await until(() => !query(threadEntry(sideB)))
  assert.equal(toasts().length, 0)
  assert.equal(window.localStorage.getItem(`damiao.composer-draft.v1:${laneB}`), null)
  assert.equal(count(mainEntry), undefined)
  assert.equal(uploads.get('pending-close.png')!.signal.aborted, true)
  const submission = {
    id: sideA, content: '旁聊 A 草稿\n/tmp/a.png',
    refs: [{ kind: 'quote', messageId: originalA.id, role: 'assistant', excerpt: originalA.content }],
  }
  assert.deepEqual(sent, [submission, submission])

  await click(mainEntry)
  await click(`[data-testid="message-open-thread-${main.id}"]`)
  await until(() => query('[data-testid="thread-readonly-banner"]'))
  assert.match(query('[data-testid="thread-readonly-banner"]')!.textContent!, /该旁聊已归档，仅支持只读查看/)
  assert.equal(query('main textarea'), null)
  const readStorage = () => JSON.parse(window.localStorage.getItem('damiao.conversation-read.v1')!).read
  assert.equal(readStorage()[laneB], undefined)
  await click(mainEntry)
  await act(async () => {
    emit(makeMessage(head + 1, sideA))
    await delay(0)
  })
  await until(() => toasts().length === 1)
  assert.match(toasts()[0]!.textContent!, /旁聊 A/)
  threads = []
  await act(async () => {
    emitEvent({ seq: EventSeq.make(head + 1), entityId: sideA, type: 'thread.closed', version: 2, createdAt: stamp, summary: {} })
    await delay(0)
  })
  await until(() => toasts().length === 0)
  await act(async () => addFile('pending-unmount.png'))
  await until(() => uploads.has('pending-unmount.png'))

  await act(() => root.unmount())
  assert.equal(uploads.get('pending-unmount.png')!.signal.aborted, true)
  queryClient.clear()
  queryClient = makeQueryClient()
  root = createRoot(container)
  router = createWorkspaceRouter(App, createMemoryHistory())
  await act(render)
  await until(() => input()?.value === '主对话草稿')
  assert.equal(quote(), undefined)
  assert.equal(attachment(), undefined)

  await act(async () => addFile('pending-clear-token.png'))
  await until(() => uploads.has('pending-clear-token.png'))
  await click('[data-testid="sidebar-settings-button"]')
  const clearToken = () => Array.from(window.document.querySelectorAll('button')).find((button) => button.textContent?.trim() === '清除凭证')
  await until(clearToken)
  await act(async () => clearToken()!.click())
  await until(() => query('#daemon-token-input'))
  assert.equal(uploads.get('pending-clear-token.png')!.signal.aborted, true)
  assert.equal(window.localStorage.getItem('damiao.composer-draft.v1:main'), '主对话草稿')
})

test('workspace disposes active notifications and resets cursor on 401 return to TokenGate', async (context) => {
  const { window, setFocused, restore } = mountDom()
  window.localStorage.setItem('damiao.host-token', 'expired-token')
  const shown: { closed: boolean }[] = []
  class FakeNotification {
    static permission: NotificationPermission = 'granted'
    onclick: (() => void) | null = null
    onclose: (() => void) | null = null
    onerror: (() => void) | null = null
    closed = false
    constructor() { shown.push(this) }
    close() { this.closed = true; this.onclose?.() }
  }
  Object.defineProperty(window, 'Notification', { value: FakeNotification, configurable: true })

  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  let rejectWith401 = false
  let bootstrapSeq = 10
  const main = makeMessage(1, null)
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const parsedUrl = new URL(url, window.location.href)
    const path = parsedUrl.pathname
    if (rejectWith401) {
      return Response.json({ error: { code: 'UNAUTHORIZED', message: 'token expired' } }, { status: 401 })
    }
    if (path === '/v1/events/stream') {
      return new Response(new ReadableStream({
        start(controller) {
          stream = controller
          init.signal?.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (path === '/v1/bootstrap') return Response.json(snapshot(bootstrapSeq, [main], [threadA]))
    if (path === '/v1/messages') return Response.json({ messages: [main], nextBefore: null })
    if (path === '/v1/threads') return Response.json([threadA])
    return Response.json({}, { status: 404 })
  })

  const { act, createElement, StrictMode } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { App } = await import('../src/App.js')
  const { createWorkspaceRouter } = await import('../src/router.js')
  const router = createWorkspaceRouter(App, createMemoryHistory())
  const container = window.document.getElementById('root')!
  const root = createRoot(container)
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false }, mutations: { gcTime: Infinity } } })
  context.after(async () => {
    await act(() => root.unmount())
    queryClient.clear()
    restore()
  })
  const query = <T extends HTMLElement = HTMLElement>(selector: string) => window.document.querySelector<T>(selector)
  async function until(check: () => unknown) {
    for (let i = 0; i < 120 && !check(); i++) await act(() => delay(20))
    assert.ok(check())
  }
  function emit(message: Message) {
    stream!.enqueue(new TextEncoder().encode(`id: ${message.seq}\ndata: ${JSON.stringify(makeEvent(message))}\n\n`))
  }

  await act(() => root.render(createElement(StrictMode, null, createElement(QueryClientProvider, { client: queryClient }, createElement(RouterProvider, { router })))))
  await until(() => stream && query(`[data-testid="message-reply-${main.id}"]`))

  // Trigger a desktop notification while unfocused at high seq 11.
  await act(async () => {
    setFocused(false)
    emit(makeMessage(11, sideA))
    await delay(0)
  })
  await until(() => shown.length === 1)
  assert.equal(shown[0]!.closed, false)

  // Force 401 on stream reconnect -> App returns to TokenGate and must dispose active desktop notification & cursor.
  rejectWith401 = true
  await act(async () => {
    stream!.close()
    await delay(0)
  })
  await until(() => query('#daemon-token-input'))
  assert.equal(shown[0]!.closed, true)

  // Re-authenticating against a reset daemon with lower cursorSeq (0) must still notify on seq 1.
  rejectWith401 = false
  bootstrapSeq = 0
  stream = undefined
  await act(() => setFocused(true))
  await act(async () => {
    const tokenInput = query<HTMLInputElement>('#daemon-token-input')!
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(tokenInput, 'fresh-token')
    tokenInput.dispatchEvent(new window.Event('input', { bubbles: true }))
    tokenInput.form!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  await until(() => stream && query(`[data-testid="message-reply-${main.id}"]`))
  await act(async () => {
    emit(makeMessage(1, sideA))
    await delay(0)
  })
  await until(() => query('[data-testid="conversation-toast"]'))
  assert.match(query('[data-testid="conversation-toast"]')!.textContent!, /旁聊 A/)
})

test('standalone composer survives StrictMode replay, respects disabled actions, and aborts upload on unmount', async (context) => {
  const { window, restore } = mountDom()
  const { act, createElement, StrictMode } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { Composer } = await import('../src/components/Composer.js')
  const container = window.document.getElementById('root')!
  const root = createRoot(container)
  let closedQuote = 0
  let pendingUpload: AbortSignal | undefined
  let rejectSubmission: ((reason: Error) => void) | undefined
  let mounted = true
  context.after(async () => {
    if (mounted) await act(() => root.unmount())
    restore()
  })

  const quote = { kind: 'quote', messageId: MessageId.make('original'), role: 'assistant', excerpt: '引用' } as const
  function render(disabled: boolean) {
    root.render(createElement(StrictMode, null, createElement(Composer, {
      placeholder: '草稿',
      disabled,
      quote,
      onClearQuote: () => { closedQuote++ },
      uploadImage: (file: File, signal?: AbortSignal) => {
        if (file.name === 'pending.png') {
          pendingUpload = signal
          return Effect.never
        }
        return Effect.succeed({ path: '/tmp/image.png', filename: file.name, mimeType: file.type, size: file.size })
      },
      onSubmit: () => new Promise((_resolve, reject) => { rejectSubmission = reject }),
    })))
  }
  function addFile(name: string) {
    const fileInput = container.querySelector<HTMLInputElement>('input[type=file]')!
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [new File(['image'], name, { type: 'image/png' })] })
    fileInput.dispatchEvent(new window.Event('change', { bubbles: true }))
  }
  async function assertActionsDisabled() {
    const cancel = container.querySelector<HTMLButtonElement>('[aria-label="取消引用"]')!
    const remove = container.querySelector<HTMLButtonElement>('[aria-label="移除图片 image.png"]')!
    assert.equal(cancel.disabled, true)
    assert.equal(remove.disabled, true)
    await act(async () => {
      cancel.click()
      remove.click()
      const escape = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      container.querySelector('.damiao-composer-shell')!.dispatchEvent(escape)
      assert.equal(escape.defaultPrevented, false)
    })
    assert.equal(closedQuote, 0)
    assert.ok(container.contains(remove))
  }

  await act(() => render(false))
  const input = container.querySelector<HTMLTextAreaElement>('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'StrictMode 草稿')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
    addFile('image.png')
  })
  assert.equal(input.value, 'StrictMode 草稿')
  assert.equal(input.scrollHeight, 0)
  assert.equal(input.style.height, 'auto')

  await act(() => render(true))
  await assertActionsDisabled()
  await act(() => render(false))
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="发送消息"]')!.click())
  assert.ok(rejectSubmission)
  await assertActionsDisabled()
  await act(async () => rejectSubmission!(new Error('提交失败')))
  await act(async () => addFile('pending.png'))
  assert.equal(pendingUpload?.aborted, false)
  await act(() => root.unmount())
  mounted = false
  assert.equal(pendingUpload?.aborted, true)
})


test('attachment-only submission uses actor state and disposal stops every session', () => {
  const sessions = createComposerSessions()
  const main = sessions.get('main')
  const side = sessions.get(laneA)
  main.actor.start()
  side.actor.start()
  const file = new File(['image'], 'image.png', { type: 'image/png' })
  main.actor.send({ type: 'UPLOAD_SUCCEEDED', attachment: { file, name: file.name, path: '/tmp/image.png' } })
  assert.equal(main.actor.getSnapshot().context.uploading, 0)
  main.actor.send({ type: 'UPLOAD_FAILED', message: '模拟上传失败' })
  assert.equal(main.actor.getSnapshot().context.uploading, 0)
  main.actor.send({ type: 'SUBMIT' })
  assert.equal(main.actor.getSnapshot().matches('submitting'), true)
  sessions.dispose()
  for (const session of [main, side]) {
    assert.equal(session.uploadSignal.aborted, true)
    assert.equal(session.actor.getSnapshot().status, 'stopped')
  }
  const next = sessions.get('main')
  assert.notEqual(next, main)
  assert.equal(next.uploadSignal.aborted, false)
  sessions.dispose()
})
