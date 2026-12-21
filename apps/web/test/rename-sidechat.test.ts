import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import {
  EventSeq, MessageId, ThreadId,
  type AgentEvent, type Bootstrap, type Message, type Thread, type ThreadPage,
} from '@damiao/contracts'
import { QueryClient, QueryClientProvider, type InfiniteData } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { JSDOM } from 'jsdom'
import { queryKeys } from '../src/queries/keys.js'
import { applySseEvent } from '../src/queries/sync.js'
import { createApiClient } from '../src/services/api.js'
import { threadConversation } from '../src/services/conversationStorage.js'
import { createConversationUnread } from '../src/services/conversationUnread.js'

const stamp = '2026-12-02T00:00:00.000Z'
const sideA = ThreadId.make('side-a')
const sideB = ThreadId.make('side-b')
const threadA: Thread = { id: sideA, title: '旁聊 A', summary: '旁聊 A 的背景摘要', status: 'open', version: 3, updatedAt: stamp }
const threadB: Thread = { id: sideB, title: null, summary: null, status: 'open', version: 1, updatedAt: '2026-12-01T00:00:00.000Z' }
const message: Message = {
  id: MessageId.make('msg-1'), seq: EventSeq.make(2), threadId: sideA, role: 'assistant',
  content: '旁聊里的既有消息', refs: [], version: 1, createdAt: stamp,
}
const mainAnchorMessage: Message = {
  id: MessageId.make('msg-main-1'), seq: EventSeq.make(1), threadId: null, role: 'assistant',
  content: '已为你开启旁聊。', refs: [{ kind: 'thread', threadId: sideA, title: '旁聊 A' }], version: 1, createdAt: stamp,
}
const snapshot: Bootstrap = {
  messages: [mainAnchorMessage], nextBefore: null, cursorSeq: EventSeq.make(2),
  lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
  brief: [], pendingDecisions: [], enabledMiniApps: [], threads: [threadA, threadB], activeBrainMessages: [],
}
const renameEvent = (seq: number, id: ThreadId, version: number, title: unknown): AgentEvent => ({
  seq: EventSeq.make(seq), type: 'thread.updated', entityId: id, version,
  summary: { threadId: id, title }, createdAt: '2026-12-02T09:00:00.000Z',
})

function mountDom() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://rename.test', pretendToBeVisual: true })
  const { window } = dom
  window.document.hasFocus = () => true
  const media = Object.assign(new window.EventTarget(), { matches: false })
  window.matchMedia = () => media as unknown as MediaQueryList
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const globals = {
    window, self: window, document: window.document, scrollTo() {}, IS_REACT_ACT_ENVIRONMENT: true,
    Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: window.MutationObserver,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    getComputedStyle: window.getComputedStyle.bind(window),
    CSS: { escape: (value: string) => value },
  }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.assign(globalThis, globals)
  return {
    window,
    restore() {
      window.close()
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else Reflect.deleteProperty(globalThis, key)
      }
    },
  }
}

test('a thread.updated event retitles both caches in place and never counts as something new to read', async () => {
  const dom = new JSDOM('', { url: 'https://rename.test' })
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  globalThis.window = dom.window
  try {
    const queryClient = new QueryClient()
    const api = createApiClient({ getToken: () => 'test-token', fetchImpl: () => assert.fail('no request expected') })
    const page: ThreadPage = { thread: threadA, messages: [message], nextBefore: null, readReceipts: [] }
    queryClient.setQueryData(queryKeys.threads, [threadA, threadB])
    queryClient.setQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(
      queryKeys.thread(sideA), { pages: [page], pageParams: [undefined] },
    )
    const unread = createConversationUnread()
    await unread.bootstrap(snapshot, api)
    unread.select(null)

    const event = renameEvent(9, sideB, 2, '  较早旁聊的新名字  ')
    unread.receive(event)
    await applySseEvent(queryClient, api, event, sideA)

    // Renaming an older side chat updates its title in place without changing updatedAt or jumping it to the top.
    const threadsAfterB = queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.threads)!
    assert.deepEqual(threadsAfterB.map(({ id, title, version, updatedAt }) => [id, title, version, updatedAt]), [
      [sideA, '旁聊 A', 3, threadA.updatedAt],
      [sideB, '较早旁聊的新名字', 2, threadB.updatedAt],
    ])

    const eventA = renameEvent(10, sideA, 5, '  会议纪要旁聊  ')
    unread.receive(eventA)
    await applySseEvent(queryClient, api, eventA, sideA)

    const threads = queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.threads)!
    assert.deepEqual(threads.map(({ id, title, version, updatedAt }) => [id, title, version, updatedAt]), [
      [sideA, '会议纪要旁聊', 5, threadA.updatedAt],
      [sideB, '较早旁聊的新名字', 2, threadB.updatedAt],
    ])
    const detail = queryClient.getQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(queryKeys.thread(sideA))!
    assert.equal(detail.pages[0]!.thread.title, '会议纪要旁聊')
    assert.equal(detail.pages[0]!.thread.updatedAt, threadA.updatedAt)
    assert.equal(detail.pages[0]!.thread.summary, threadA.summary)
    assert.deepEqual(detail.pages[0]!.messages, [message])
    assert.deepEqual(unread.getSnapshot(), {})
    assert.equal(queryClient.getQueryData(queryKeys.readReceipts), undefined)

    // A stale replay and a blank title both leave the fresher cached title alone.
    await applySseEvent(queryClient, api, renameEvent(11, sideA, 4, '更旧的标题'), sideA)
    await applySseEvent(queryClient, api, renameEvent(12, sideA, 6, '   '), sideA)
    assert.equal(queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.threads)![0]!.title, '会议纪要旁聊')
    assert.deepEqual(unread.getSnapshot(), {})
    assert.equal(unread.getSnapshot()[threadConversation(sideA)], undefined)
  } finally {
    dom.window.close()
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('the top bar and the sidebar rename a side chat inline, guarding IME input, no-op edits and failures', async (context) => {
  const { window, restore } = mountDom()
  window.localStorage.setItem('damiao.host-token', 'test-token')
  let threads = [threadA, threadB]
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  const patches: Array<{ id: string; body: Record<string, unknown> }> = []
  let failNextPatch = false

  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url, window.location.href).pathname
    if (path === '/v1/events/stream') {
      return new Response(new ReadableStream({
        start(controller) {
          stream = controller
          init.signal?.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (path === '/v1/bootstrap') return Response.json({ ...snapshot, threads })
    if (path === '/v1/messages') return Response.json({ messages: [mainAnchorMessage], nextBefore: null })
    if (path === '/v1/threads') return Response.json(threads)
    const match = /^\/v1\/threads\/([^/]+)$/.exec(path)
    if (match && init.method === 'PATCH') {
      const id = ThreadId.make(match[1]!)
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      patches.push({ id, body })
      if (failNextPatch) {
        failNextPatch = false
        return Response.json({ error: 'Thread is closed' }, { status: 409 })
      }
      const current = threads.find((thread) => thread.id === id)!
      const renamed: Thread = { ...current, title: String(body.title), version: current.version + 1 }
      threads = threads.map((thread) => thread.id === id ? renamed : thread)
      return Response.json(renamed)
    }
    if (match) {
      const thread = threads.find((item) => item.id === ThreadId.make(match[1]!))!
      return Response.json({ thread, messages: thread.id === sideA ? [message] : [], nextBefore: null })
    }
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
  const click = (selector: string) => act(async () => {
    assert.ok(query(selector), selector)
    query(selector)!.click()
  })
  async function until(check: () => unknown) {
    for (let index = 0; index < 60 && !check(); index++) await act(() => delay(10))
    assert.ok(check())
  }
  const typeInto = (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const pressEnter = (input: HTMLInputElement, isComposing = false) => act(async () => {
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing }))
  })
  const pressEscape = (input: HTMLInputElement) => act(async () => {
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })

  await act(() => root.render(createElement(StrictMode, null,
    createElement(QueryClientProvider, { client: queryClient }, createElement(RouterProvider, { router })))))
  await until(() => stream && query(`[data-testid="sidebar-thread-${sideA}"]`))

  // --- Top bar: the rename affordance only shows up inside an open side chat. ---
  assert.equal(query('[data-testid="topbar-rename-button"]'), null)
  await click(`[data-testid="sidebar-thread-${sideA}"]`)
  await until(() => query('h1')?.textContent === '旁聊 A')
  const topBarRename = query<HTMLButtonElement>('[data-testid="topbar-rename-button"]')!
  assert.match(topBarRename.className, /var\(--damiao-text-muted\)/)
  assert.match(topBarRename.className, /var\(--damiao-surface-hover\)/)

  await act(async () => topBarRename.click())
  const topBarInput = () => query<HTMLInputElement>('[data-testid="topbar-title-input"]')!
  assert.equal(topBarInput().value, '旁聊 A')
  assert.match(topBarInput().className, /damiao-field/)

  await pressEscape(topBarInput())
  assert.equal(query('[data-testid="topbar-title-input"]'), null)
  assert.equal(query('h1')?.textContent, '旁聊 A')
  assert.deepEqual(patches, [])

  // Unchanged and blank drafts close the editor without ever reaching the daemon.
  await click('[data-testid="topbar-rename-button"]')
  await pressEnter(topBarInput())
  assert.equal(query('[data-testid="topbar-title-input"]'), null)
  await click('[data-testid="topbar-rename-button"]')
  await typeInto(topBarInput(), '   ')
  await pressEnter(topBarInput())
  assert.equal(query('[data-testid="topbar-title-input"]'), null)
  assert.deepEqual(patches, [])

  // Pinyin candidate selection presses Enter mid-composition (Chromium order) or immediately after compositionend (Safari/WebKit order) and must not submit.
  await click('[data-testid="topbar-rename-button"]')
  await typeInto(topBarInput(), '同步网关复盘')
  await act(async () => topBarInput().dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true })))
  await pressEnter(topBarInput())
  assert.ok(query('[data-testid="topbar-title-input"]'))
  assert.deepEqual(patches, [])
  await act(async () => {
    topBarInput().dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true }))
    topBarInput().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: false }))
  })
  assert.ok(query('[data-testid="topbar-title-input"]'))
  assert.deepEqual(patches, [])
  await act(() => delay(0))
  await pressEnter(topBarInput(), true)
  assert.ok(query('[data-testid="topbar-title-input"]'))
  assert.deepEqual(patches, [])

  await pressEnter(topBarInput())
  await until(() => query('h1')?.textContent === '同步网关复盘')
  assert.equal(query('[data-testid="topbar-title-input"]'), null)
  assert.deepEqual(patches.map(({ id, body }) => [id, body.title]), [[sideA, '同步网关复盘']])
  assert.equal(query(`[data-testid="sidebar-thread-${sideA}"]`)?.textContent, '同步网关复盘')
  assert.ok(patches.every(({ body }) => typeof body.clientRequestId === 'string'))

  // --- Sidebar: blur saves, and a rejected rename keeps the draft retryable, clears error on edit, and preserves order. ---
  const sidebarInput = () => query<HTMLInputElement>(`[data-testid="sidebar-thread-rename-input-${sideB}"]`)
  await click(`[data-testid="sidebar-thread-rename-${sideB}"]`)
  assert.equal(sidebarInput()!.value, '')
  failNextPatch = true
  await typeInto(sidebarInput()!, '周报草稿')
  await act(async () => sidebarInput()!.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })))
  await until(() => query('[role="alert"]'))
  assert.equal(query('[role="alert"]')!.textContent, '旁聊已关闭，无法重命名。')
  assert.ok(sidebarInput())
  assert.equal(sidebarInput()!.value, '周报草稿')
  await typeInto(sidebarInput()!, '周报草稿 v2')
  assert.equal(query('[role="alert"]'), null)

  await pressEnter(sidebarInput()!)
  await until(() => query(`[data-testid="sidebar-thread-${sideB}"]`)?.textContent === '周报草稿 v2')
  assert.equal(sidebarInput(), null)
  assert.deepEqual(patches.map(({ id, body }) => [id, body.title]), [
    [sideA, '同步网关复盘'], [sideB, '周报草稿'], [sideB, '周报草稿 v2'],
  ])
  const sidebarOrder = Array.from(window.document.querySelectorAll('[data-testid^="sidebar-thread-side-"]'))
    .map((el) => el.getAttribute('data-testid'))
  assert.deepEqual(sidebarOrder, [`sidebar-thread-${sideA}`, `sidebar-thread-${sideB}`])

  // --- Top bar: switching threads resets an open/errored inline editor so a draft can never leak onto another side chat. ---
  await click('[data-testid="topbar-rename-button"]')
  failNextPatch = true
  await typeInto(topBarInput(), '仅属于 A 的草稿')
  await pressEnter(topBarInput())
  await until(() => query('[role="alert"]'))
  assert.match(query('[role="alert"]')!.className, /\btruncate\b/)
  assert.doesNotMatch(query('[role="alert"]')!.className, /\bshrink-0\b/)
  const patchCountBeforeSwitch = patches.length
  await click(`[data-testid="sidebar-thread-${sideB}"]`)
  await until(() => query('h1')?.textContent === '周报草稿 v2')
  assert.equal(query('[data-testid="topbar-title-input"]'), null)
  assert.equal(query('[role="alert"]'), null)
  assert.equal(patches.length, patchCountBeforeSwitch)

  // --- Top bar: remote SSE thread.closed while editing unmounts the editor immediately. ---
  await click('[data-testid="topbar-rename-button"]')
  await typeInto(topBarInput(), '关闭前未提交的草稿')
  await act(async () => {
    const closedEvent: AgentEvent = {
      seq: EventSeq.make(11), type: 'thread.closed', entityId: sideB, version: 9,
      summary: { threadId: sideB }, createdAt: '2026-12-02T08:30:00.000Z',
    }
    stream!.enqueue(new TextEncoder().encode(`id: ${closedEvent.seq}\ndata: ${JSON.stringify(closedEvent)}\n\n`))
    await delay(0)
  })
  await until(() => query('[data-testid="topbar-title-input"]') === null)
  assert.equal(query('[data-testid="topbar-rename-button"]'), null)
  assert.equal(patches.length, patchCountBeforeSwitch)

  // --- A rename arriving over SSE syncs side chat topbar, sidebar AND main timeline link card without unread or toast. ---
  await click(`[data-testid="sidebar-thread-${sideA}"]`)
  await until(() => query('h1')?.textContent === '同步网关复盘')
  await act(async () => {
    const event = renameEvent(12, sideA, 20, '另一端改的标题')
    stream!.enqueue(new TextEncoder().encode(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`))
    await delay(0)
  })
  await until(() => query(`[data-testid="sidebar-thread-${sideA}"]`)?.textContent === '另一端改的标题')
  assert.equal(query('h1')?.textContent, '另一端改的标题')
  assert.equal(query('[data-unread="count"]'), null)
  assert.equal(query('[data-unread="dot"]'), null)
  assert.equal(query('[data-testid="conversation-toast"]'), null)

  // Returning to main chat confirms the anchor card reflects the live renamed title rather than the creation snapshot.
  await click('button[aria-label="返回主对话"]')
  await until(() => query(`[data-testid="message-open-thread-${mainAnchorMessage.id}"]`))
  assert.equal(query(`[data-testid="message-open-thread-${mainAnchorMessage.id}"]`)?.textContent, '进入旁聊：另一端改的标题')
})
