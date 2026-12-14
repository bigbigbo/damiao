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
import { applyClosedThread, applySseEvent } from '../src/queries/sync.js'
import { createApiClient } from '../src/services/api.js'
import { threadConversation } from '../src/services/conversationStorage.js'

const stamp = '2026-12-02T00:00:00.000Z'
const sideA = ThreadId.make('side-archive-a')
const sideB = ThreadId.make('side-archive-b')
const sideUntitled = ThreadId.make('side-archive-untitled')
const sideLong = ThreadId.make('side-archive-long')

const threadA: Thread = { id: sideA, title: '同步重试复盘', summary: null, status: 'open', version: 2, updatedAt: '2026-12-02T02:00:00.000Z' }
const threadB: Thread = { id: sideB, title: '缓存淘汰讨论', summary: null, status: 'open', version: 1, updatedAt: '2026-12-02T01:30:00.000Z' }
const threadUntitled: Thread = { id: sideUntitled, title: null, summary: null, status: 'open', version: 1, updatedAt: '2026-12-02T01:00:00.000Z' }
const longTitleText = '这是一个非常非常非常非常长的旁聊标题用来验证弹窗标题截断与安全换行不会撑爆容器边界测试字符串附加更多字符以超过四十八个字的长度上限'
const threadLong: Thread = { id: sideLong, title: longTitleText, summary: null, status: 'open', version: 1, updatedAt: '2026-12-02T00:30:00.000Z' }

const mainMessage: Message = {
  id: MessageId.make('msg-main-archive-1'), seq: EventSeq.make(1), threadId: null, role: 'assistant',
  content: '主对话消息', refs: [], version: 1, createdAt: stamp,
}
const olderSideAMsg: Message = {
  id: MessageId.make('msg-side-a-older'), seq: EventSeq.make(2), threadId: sideA, role: 'user',
  content: '较早的旁聊提问', refs: [], version: 1, createdAt: '2026-12-02T01:58:00.000Z',
}
const latestSideAMsg: Message = {
  id: MessageId.make('msg-side-a-latest'), seq: EventSeq.make(3), threadId: sideA, role: 'assistant',
  content: '这是归档旁聊里的历史回复',
  refs: [{ kind: 'quote', messageId: olderSideAMsg.id, role: 'user', excerpt: olderSideAMsg.content }],
  version: 1, createdAt: '2026-12-02T01:59:00.000Z',
}

function mountDom() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://archive.test', pretendToBeVisual: true })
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

test('applyClosedThread and SSE thread.closed synchronize open and archived thread caches', async () => {
  const queryClient = new QueryClient()
  const api = createApiClient({ getToken: () => 'test-token', fetchImpl: () => assert.fail('no fetch expected') })
  const pageA: ThreadPage = { thread: threadA, messages: [latestSideAMsg], nextBefore: null, readReceipts: [] }
  queryClient.setQueryData(queryKeys.threads, [threadA, threadB])
  queryClient.setQueryData(queryKeys.archivedThreads, [])
  queryClient.setQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(
    queryKeys.thread(sideA), { pages: [pageA], pageParams: [undefined] },
  )

  applyClosedThread(queryClient, sideA, 3, '2026-12-02T03:00:00.000Z')
  assert.deepEqual(queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.threads)?.map(({ id }) => id), [sideB])
  assert.deepEqual(
    queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.archivedThreads)?.map(({ id, status, version }) => [id, status, version]),
    [[sideA, 'closed', 3]],
  )
  assert.equal(
    queryClient.getQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(queryKeys.thread(sideA))?.pages[0]?.thread.status,
    'closed',
  )

  await applySseEvent(queryClient, api, {
    seq: EventSeq.make(10),
    type: 'thread.closed',
    entityId: sideB,
    version: 2,
    summary: {},
    createdAt: '2026-12-02T04:00:00.000Z',
  })
  assert.deepEqual(queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.threads), [])
  assert.deepEqual(
    queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.archivedThreads)?.map(({ id }) => id),
    [sideB, sideA],
  )
})

test('side chat archive requires confirmation, handles failures/retry with freshest version, collapses archived list subtly, and opens archived threads read-only', async (context) => {
  const { window, restore } = mountDom()
  window.localStorage.setItem('damiao.host-token', 'test-token')
  let openThreads: Thread[] = [threadA, threadB, threadUntitled, threadLong]
  let archivedThreads: Thread[] = []
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  let failNextClose = false
  const closeRequests: Array<{ id: string; expectedVersion: number }> = []
  let head = 3

  function emitEvent(event: AgentEvent) {
    head = event.seq
    stream!.enqueue(new TextEncoder().encode(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`))
  }

  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const parsed = new URL(url, window.location.href)
    const path = parsed.pathname
    if (path === '/v1/events/stream') {
      return new Response(new ReadableStream({
        start(controller) {
          stream = controller
          init.signal?.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (path === '/v1/bootstrap') {
      const snap: Bootstrap = {
        messages: [mainMessage], nextBefore: null, cursorSeq: EventSeq.make(head),
        lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
        brief: [], pendingDecisions: [], enabledMiniApps: [], threads: openThreads, activeBrainMessages: [],
      }
      return Response.json(snap)
    }
    if (path === '/v1/messages') return Response.json({ messages: [mainMessage], nextBefore: null })
    if (path === '/v1/threads') {
      return Response.json(parsed.searchParams.get('status') === 'closed' ? archivedThreads : openThreads)
    }
    const closeMatch = /^\/v1\/threads\/([^/]+)\/close$/.exec(path)
    if (closeMatch && init.method === 'POST') {
      const id = ThreadId.make(closeMatch[1]!)
      const body = JSON.parse(String(init.body)) as { expectedVersion: number }
      closeRequests.push({ id, expectedVersion: body.expectedVersion })
      if (failNextClose) {
        failNextClose = false
        return Response.json({ error: '归档服务暂时繁忙' }, { status: 500 })
      }
      const target = openThreads.find((item) => item.id === id)!
      openThreads = openThreads.filter((item) => item.id !== id)
      const closed: Thread = {
        ...target,
        status: 'closed',
        version: Math.max(target.version, body.expectedVersion) + 1,
        updatedAt: '2026-12-02T05:00:00.000Z',
      }
      archivedThreads = [closed, ...archivedThreads.filter((item) => item.id !== id)]
      return Response.json(closed)
    }
    const threadMatch = /^\/v1\/threads\/([^/]+)$/.exec(path)
    if (threadMatch) {
      const id = ThreadId.make(threadMatch[1]!)
      const thread = openThreads.find((item) => item.id === id) ?? archivedThreads.find((item) => item.id === id)
      if (!thread) return Response.json({ error: 'Thread not found' }, { status: 404 })
      if (id === sideA) {
        const before = parsed.searchParams.get('before')
        if (before) {
          return Response.json({ thread, messages: [olderSideAMsg], nextBefore: null })
        }
        return Response.json({ thread, messages: [latestSideAMsg], nextBefore: latestSideAMsg.seq })
      }
      return Response.json({ thread, messages: [], nextBefore: null })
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
    const el = query(selector)
    assert.ok(el, `Expected element: ${selector}`)
    el.click()
  })
  async function until(check: () => unknown) {
    for (let i = 0; i < 80 && !check(); i++) await act(() => delay(10))
    assert.ok(check())
  }

  await act(() => root.render(createElement(StrictMode, null,
    createElement(QueryClientProvider, { client: queryClient }, createElement(RouterProvider, { router })))))
  await until(() => stream && query(`[data-testid="sidebar-thread-${sideA}"]`))

  // 1. With 0 archived threads, the archived section is completely hidden.
  assert.equal(query('[data-testid="sidebar-archived-section"]'), null)

  // 2. Clicking close opens confirm dialog; cancel sends no request.
  await click('[aria-label="关闭旁聊：同步重试复盘"]')
  await until(() => query('[data-testid="archive-sidechat-dialog"]'))
  assert.match(window.document.body.textContent!, /归档旁聊「同步重试复盘」？/)
  assert.match(window.document.body.textContent!, /归档后会从旁聊列表移出并转为只读，历史消息仍保留在已归档旁聊中。/)
  await click('[data-testid="archive-sidechat-cancel"]')
  await until(() => query('[data-testid="archive-sidechat-dialog"]') === null)
  assert.deepEqual(closeRequests, [])
  assert.ok(query(`[data-testid="sidebar-thread-${sideA}"]`))

  // 3. Untitled fallback ("新旁聊") and long title truncation in dialog.
  await click('[aria-label="关闭旁聊：新旁聊"]')
  await until(() => query('[data-testid="archive-sidechat-dialog"]'))
  assert.match(window.document.body.textContent!, /归档旁聊「新旁聊」？/)
  await click('[data-testid="archive-sidechat-cancel"]')
  await until(() => query('[data-testid="archive-sidechat-dialog"]') === null)

  await click(`[aria-label="关闭旁聊：${longTitleText}"]`)
  await until(() => query('[data-testid="archive-sidechat-dialog"]'))
  assert.match(window.document.body.textContent!, new RegExp(`归档旁聊「${longTitleText.slice(0, 48)}…`))
  await click('[data-testid="archive-sidechat-cancel"]')
  await until(() => query('[data-testid="archive-sidechat-dialog"]') === null)

  // 4. Open sideA, click close, bump version via SSE while dialog is open, fail once then retry and succeed!
  await click(`[data-testid="sidebar-thread-${sideA}"]`)
  await until(() => query(`[data-testid="message-item-${latestSideAMsg.id}"]`))
  await click('[aria-label="关闭旁聊：同步重试复盘"]')
  await until(() => query('[data-testid="archive-sidechat-dialog"]'))

  // Simulate a reply arriving while the confirmation dialog is open, bumping sideA version to 4.
  openThreads = openThreads.map((item) => item.id === sideA ? { ...item, version: 4 } : item)
  await act(async () => {
    emitEvent({
      seq: EventSeq.make(head + 1),
      type: 'message.created',
      entityId: 'msg-side-a-mid-modal',
      version: 1,
      summary: { threadId: sideA, threadVersion: 4, role: 'assistant', preview: '弹窗期间的新回复' },
      createdAt: '2026-12-02T02:05:00.000Z',
    })
    await delay(0)
  })

  failNextClose = true
  await click('[data-testid="archive-sidechat-confirm"]')
  await until(() => query('[data-testid="archive-sidechat-error"]'))
  assert.match(query('[data-testid="archive-sidechat-error"]')!.textContent!, /归档服务暂时繁忙/)
  assert.equal(closeRequests.at(-1)?.expectedVersion, 4)
  assert.ok(query(`[data-testid="sidebar-thread-${sideA}"]`))

  // Retry confirm succeeds: returns to main chat, removes from open list, adds to archived list.
  await click('[data-testid="archive-sidechat-confirm"]')
  await until(() => query('[data-testid="archive-sidechat-dialog"]') === null)
  await until(() => query(`[data-testid="sidebar-thread-${sideA}"]`) === null)
  assert.equal(query('h1')?.textContent, '主对话')
  assert.equal(closeRequests.length, 2)
  assert.equal(closeRequests[1]?.expectedVersion, 4)

  // 5. Archived section appears collapsed by default, hides completely when sidebar collapses, expands on click.
  await until(() => query('[data-testid="sidebar-archived-toggle"]'))
  const toggle = () => query<HTMLButtonElement>('[data-testid="sidebar-archived-toggle"]')!
  assert.equal(toggle().textContent, '已归档 (1)')
  assert.equal(toggle().getAttribute('aria-expanded'), 'false')
  assert.equal(query('[data-testid="sidebar-archived-list"]'), null)

  await click('[aria-label="收起侧栏"]')
  assert.equal(query('[data-testid="sidebar-archived-section"]'), null)
  await click('[aria-label="展开侧栏"]')
  await until(() => query('[data-testid="sidebar-archived-toggle"]'))
  assert.equal(query('[data-testid="sidebar-archived-list"]'), null)

  await click('[data-testid="sidebar-archived-toggle"]')
  await until(() => query('[data-testid="sidebar-archived-list"]'))
  assert.equal(toggle().getAttribute('aria-expanded'), 'true')
  const archivedBtn = query<HTMLButtonElement>(`[data-testid="sidebar-archived-thread-${sideA}"]`)!
  assert.equal(archivedBtn.textContent, '同步重试复盘')
  // Archived list items have no rename or close buttons inside archived section.
  assert.equal(query('[data-testid="sidebar-archived-list"] [aria-label^="重命名旁聊"]'), null)
  assert.equal(query('[data-testid="sidebar-archived-list"] [aria-label^="关闭旁聊"]'), null)

  // 6. Clicking an archived thread opens it in read-only mode with archived badge, no rename, no composer, pagination works.
  await click(`[data-testid="sidebar-archived-thread-${sideA}"]`)
  await until(() => query('[data-testid="thread-readonly-banner"]'))
  assert.equal(query(`[data-testid="sidebar-archived-thread-${sideA}"]`)?.getAttribute('data-selected'), 'true')
  assert.equal(query('h1')?.textContent, '同步重试复盘')
  assert.equal(query('[data-testid="topbar-archived-badge"]')?.textContent, '已归档')
  assert.doesNotMatch(query('header')!.textContent!, /独立旁聊/)
  assert.ok(query('header [aria-label="返回主对话"]'))
  assert.equal(query('[data-testid="topbar-rename-button"]'), null)
  // Double-clicking title does not enter rename mode.
  await act(async () => {
    query('h1')!.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }))
  })
  assert.equal(query('[data-testid="topbar-title-input"]'), null)

  // Read-only banner replaces composer; no reply button; copy & quote & load earlier messages work!
  assert.match(query('[data-testid="thread-readonly-banner"]')!.textContent!, /该旁聊已归档，仅支持只读查看/)
  assert.equal(query('main textarea'), null)
  assert.equal(query(`[data-testid="message-reply-${latestSideAMsg.id}"]`), null)
  assert.ok(query(`[data-testid="message-copy-${latestSideAMsg.id}"]`))
  assert.ok(query(`[data-testid="message-quote-${latestSideAMsg.id}"]`))
  const loadOlder = Array.from(window.document.querySelectorAll('main button')).find((b) => b.textContent?.includes('加载更早回复'))
  assert.ok(loadOlder)
  await act(async () => loadOlder.click())
  await until(() => query(`[data-testid="message-item-${olderSideAMsg.id}"]`))

  // No draft created and no unread/toast triggered for archived thread.
  assert.equal(window.localStorage.getItem(`damiao.composer-draft.v1:${threadConversation(sideA)}`), null)
  assert.equal(query('[data-testid="conversation-toast"]'), null)
  assert.equal(query('[data-unread="count"]'), null)
  assert.equal(query('[data-unread="dot"]'), null)

  // 7. Remote SSE thread.closed moves sideB into archived list in real time.
  openThreads = openThreads.filter((item) => item.id !== sideB)
  archivedThreads = [{ ...threadB, status: 'closed', version: 2, updatedAt: '2026-12-02T06:00:00.000Z' }, ...archivedThreads]
  await act(async () => {
    emitEvent({
      seq: EventSeq.make(head + 1),
      type: 'thread.closed',
      entityId: sideB,
      version: 2,
      summary: {},
      createdAt: '2026-12-02T06:00:00.000Z',
    })
    await delay(0)
  })
  await until(() => query('[data-testid="sidebar-archived-toggle"]')?.textContent === '已归档 (2)')
  assert.equal(query(`[data-testid="sidebar-thread-${sideB}"]`), null)
  assert.ok(query(`[data-testid="sidebar-archived-thread-${sideB}"]`))
  assert.equal(query('[data-testid="thread-readonly-banner"]')?.getAttribute('role'), null)
})

test('automatic 401 clears an open archive confirm dialog so it never reappears after re-authentication', async (context) => {
  const { window, restore } = mountDom()
  window.localStorage.setItem('damiao.host-token', 'expired-token')
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  let rejectWith401 = false

  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const parsed = new URL(url, window.location.href)
    const path = parsed.pathname
    if (rejectWith401) {
      return Response.json({ error: 'token expired' }, { status: 401 })
    }
    if (path === '/v1/events/stream') {
      return new Response(new ReadableStream({
        start(controller) {
          stream = controller
          init.signal?.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (path === '/v1/bootstrap') {
      const snap: Bootstrap = {
        messages: [mainMessage], nextBefore: null, cursorSeq: EventSeq.make(1),
        lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
        brief: [], pendingDecisions: [], enabledMiniApps: [], threads: [threadA], activeBrainMessages: [],
      }
      return Response.json(snap)
    }
    if (path === '/v1/messages') return Response.json({ messages: [mainMessage], nextBefore: null })
    if (path === '/v1/threads') {
      return Response.json(parsed.searchParams.get('status') === 'closed' ? [] : [threadA])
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
  async function until(check: () => unknown) {
    for (let i = 0; i < 120 && !check(); i++) await act(() => delay(20))
    assert.ok(check())
  }

  await act(() => root.render(createElement(StrictMode, null,
    createElement(QueryClientProvider, { client: queryClient }, createElement(RouterProvider, { router })))))
  await until(() => stream && query(`[data-testid="sidebar-thread-${sideA}"]`))

  await act(async () => query('[aria-label="关闭旁聊：同步重试复盘"]')!.click())
  await until(() => query('[data-testid="archive-sidechat-dialog"]'))

  // Automatic 401 returns to TokenGate and must clear archiveConfirm.
  rejectWith401 = true
  await act(async () => {
    stream!.close()
    await delay(0)
  })
  await until(() => query('#daemon-token-input'))
  assert.equal(query('[data-testid="archive-sidechat-dialog"]'), null)

  // Re-authenticating must NOT resurrect the stale confirmation dialog.
  rejectWith401 = false
  stream = undefined
  await act(async () => {
    const tokenInput = query<HTMLInputElement>('#daemon-token-input')!
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(tokenInput, 'fresh-token')
    tokenInput.dispatchEvent(new window.Event('input', { bubbles: true }))
    tokenInput.form!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  await until(() => stream && query(`[data-testid="sidebar-thread-${sideA}"]`))
  assert.equal(query('[data-testid="archive-sidechat-dialog"]'), null)
})

test('desktop sidebar auto-expands archived list when active archived thread arrives asynchronously, still allows manual collapse, shows 100-item cap hint, and archive dialog disables close X while submitting', async (context) => {
  const { window, restore } = mountDom()
  const { act, createElement, StrictMode } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { Sidebar } = await import('../src/components/Sidebar.js')
  const { ArchiveSideChatDialog } = await import('../src/components/ArchiveSideChatDialog.js')

  const container = window.document.getElementById('root')!
  const root = createRoot(container)
  context.after(async () => {
    await act(() => root.unmount())
    restore()
  })

  const query = <T extends HTMLElement = HTMLElement>(selector: string) => window.document.querySelector<T>(selector)
  const archivedA: Thread = { ...threadA, status: 'closed', version: 3 }
  const renderSidebar = (archivedThreads: ReadonlyArray<Thread>, activeThreadId: ThreadId | null = sideA) =>
    root.render(createElement(StrictMode, null, createElement(Sidebar, {
      layoutState: 'focusedThread',
      activeThreadId,
      activeMiniAppId: null,
      threads: [],
      archivedThreads,
      miniApps: [],
      connectionTone: 'active',
      connectionLabel: '已连接',
      onSelectMain: () => {},
      onSelectMiniApp: () => {},
      onOpenSettings: () => {},
    })))

  // Initially archivedThreads is still empty on desktop mount while activeThreadId points to an archived thread.
  await act(() => renderSidebar([]))
  assert.equal(query('[data-testid="sidebar-archived-section"]'), null)

  // Async archivedThreads arrival auto-expands archived list and highlights selected thread, with aria-controls wired.
  await act(() => renderSidebar([archivedA]))
  const toggle = () => query<HTMLButtonElement>('[data-testid="sidebar-archived-toggle"]')!
  assert.equal(toggle().getAttribute('aria-expanded'), 'true')
  assert.equal(toggle().getAttribute('aria-controls'), 'sidebar-archived-list')
  assert.ok(query('#sidebar-archived-list'))
  assert.equal(query(`[data-testid="sidebar-archived-thread-${sideA}"]`)?.getAttribute('data-selected'), 'true')
  assert.equal(query('[data-testid="sidebar-archived-cap-hint"]'), null)

  // Clicking the toggle manually still collapses it cleanly.
  await act(async () => toggle().click())
  assert.equal(toggle().getAttribute('aria-expanded'), 'false')
  assert.equal(toggle().getAttribute('aria-controls'), null)
  assert.equal(query('#sidebar-archived-list'), null)

  // Clicking again re-expands it.
  await act(async () => toggle().click())
  assert.equal(toggle().getAttribute('aria-expanded'), 'true')
  assert.ok(query('#sidebar-archived-list'))

  // 100 archived items shows subtle cap hint.
  const hundredArchived: Thread[] = Array.from({ length: 100 }, (_, idx) => ({
    id: idx === 0 ? sideA : ThreadId.make(`archived-${idx}`),
    title: `已归档 ${idx + 1}`,
    summary: null,
    status: 'closed',
    version: 2,
    updatedAt: stamp,
  }))
  await act(() => renderSidebar(hundredArchived))
  assert.equal(query('[data-testid="sidebar-archived-cap-hint"]')?.textContent?.trim(), '仅显示最近 100 条')

  // ArchiveSideChatDialog wires description via aria-describedby and disables header close X while submitting.
  let cancelled = 0
  await act(() => root.render(createElement(StrictMode, null, createElement(ArchiveSideChatDialog, {
    thread: threadA,
    submitting: true,
    error: null,
    onCancel: () => { cancelled += 1 },
    onConfirm: () => {},
  }))))
  const popup = window.document.querySelector('[role="dialog"]')!
  assert.ok(popup.getAttribute('aria-describedby'))
  const descEl = window.document.getElementById(popup.getAttribute('aria-describedby')!)
  assert.match(descEl?.textContent ?? '', /归档后会从旁聊列表移出并转为只读/)
  const closeX = popup.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!
  assert.equal(closeX.disabled, true)
  await act(async () => closeX.click())
  assert.equal(cancelled, 0)
})
