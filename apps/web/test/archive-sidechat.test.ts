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
import { applyBootstrapSnapshot, applyClosedThread, applyReopenedThread, applySseEvent, refreshWorkspaceMeta } from '../src/queries/sync.js'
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

test('close and reopen synchronize both lists and preserve cached detail pages across SSE and HTTP races', async () => {
  const queryClient = new QueryClient()
  const bootstrap: Bootstrap = {
    messages: [], nextBefore: null, cursorSeq: EventSeq.make(10),
    lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
    brief: [], pendingDecisions: [], enabledMiniApps: [], threads: [],
  }
  const api = createApiClient({ getToken: () => 'test-token', fetchImpl: async (url) => {
    assert.match(String(url), /\/bootstrap\?/)
    return Response.json(bootstrap)
  } })
  applyBootstrapSnapshot(queryClient, bootstrap)
  const pageA: ThreadPage = { thread: threadA, messages: [latestSideAMsg], nextBefore: null, readReceipts: [] }
  queryClient.setQueryData(queryKeys.threads, [threadA, threadB])
  queryClient.setQueryData(queryKeys.archivedThreads, [])
  const detail = () => queryClient.getQueryData<InfiniteData<ThreadPage>>(queryKeys.thread(sideA))!
  const olderPage = { ...pageA, messages: [olderSideAMsg] }
  queryClient.setQueryData(queryKeys.thread(sideA), { pages: [pageA, olderPage], pageParams: [undefined, latestSideAMsg.seq] })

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

  const reopened: Thread = { ...threadA, version: 4, updatedAt: '2026-12-02T05:00:00.000Z' }
  await applySseEvent(queryClient, api, {
    seq: EventSeq.make(11), type: 'thread.reopened', entityId: sideA,
    version: reopened.version, createdAt: reopened.updatedAt, summary: {},
  })
  applyClosedThread(queryClient, sideA, 3, '2026-12-02T03:00:00.000Z')
  assert.deepEqual(queryClient.getQueryData(queryKeys.threads), [reopened])
  assert.deepEqual(detail().pages, [{ ...pageA, thread: reopened }, { ...olderPage, thread: reopened }])
  assert.deepEqual(detail().pageParams, [undefined, latestSideAMsg.seq])
  assert.deepEqual(queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.archivedThreads)?.map(({ id }) => id), [sideB])
  await refreshWorkspaceMeta(queryClient, api)
  assert.deepEqual(queryClient.getQueryData(queryKeys.threads), [reopened])

  applyClosedThread(queryClient, sideA, 5, '2026-12-02T06:00:00.000Z')
  applyReopenedThread(queryClient, sideA, reopened.version, reopened.updatedAt, reopened)
  assert.deepEqual(queryClient.getQueryData(queryKeys.threads), [])
  assert.deepEqual(detail().pages.map(({ thread }) => [thread.status, thread.version]), [['closed', 5], ['closed', 5]])
})

test('bootstrap prunes obsolete archived entries immediately without removing newer closes', async () => {
  const queryClient = new QueryClient()
  const oldClose: Thread = { ...threadA, status: 'closed', version: 3 }
  const newClose: Thread = { ...threadB, status: 'closed', version: 3 }
  const reopened: Thread = { ...threadA, version: 4 }
  const boot: Bootstrap = {
    messages: [], nextBefore: null, cursorSeq: EventSeq.make(10),
    lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
    brief: [], pendingDecisions: [], enabledMiniApps: [], threads: [reopened, threadB],
  }
  queryClient.setQueryData(queryKeys.archivedThreads, [oldClose, newClose])
  applyBootstrapSnapshot(queryClient, boot)
  assert.deepEqual(queryClient.getQueryData(queryKeys.archivedThreads), [newClose])

  const latestB: Thread = { ...threadB, version: 4 }
  const api = createApiClient({ getToken: () => 'test-token', fetchImpl: async () =>
    Response.json({ ...boot, threads: [reopened, latestB], cursorSeq: 11 }),
  })
  await refreshWorkspaceMeta(queryClient, api)
  assert.deepEqual(queryClient.getQueryData(queryKeys.archivedThreads), [])
  assert.deepEqual(queryClient.getQueryData<Thread[]>(queryKeys.threads)?.find(({ id }) => id === sideB), latestB)
})

test('archived threads stay out of the sidebar and can be viewed or reopened from settings and the read-only banner', async (context) => {
  const { window, restore } = mountDom()
  window.localStorage.setItem('damiao.host-token', 'test-token')
  let openThreads: Thread[] = [threadA, threadB, threadUntitled, threadLong]
  let archivedThreads: Thread[] = []
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  let failNextClose = false
  const closeRequests: Array<{ id: string; expectedVersion: number }> = []
  const reopenRequests: Array<{ id: string; expectedVersion: number }> = []
  let closeResult: Promise<Response> | undefined
  let reopenResult: Promise<Response> | undefined
  let head = 3

  function emitEvent(event: AgentEvent) {
    head = event.seq
    stream!.enqueue(new TextEncoder().encode(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`))
  }

  function reopen(id: ThreadId, updatedAt = '2026-12-02T07:00:00.000Z') {
    const target = archivedThreads.find((item) => item.id === id)!
    const reopened: Thread = { ...target, status: 'open', version: target.version + 1, updatedAt }
    archivedThreads = archivedThreads.filter((item) => item.id !== id)
    openThreads = [reopened, ...openThreads]
    return reopened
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
      return closeResult ?? Response.json(closed)
    }
    const reopenMatch = /^\/v1\/threads\/([^/]+)\/reopen$/.exec(path)
    if (reopenMatch && init.method === 'POST') {
      const id = ThreadId.make(reopenMatch[1]!)
      const body = JSON.parse(String(init.body)) as { clientRequestId: string; expectedVersion: number }
      assert.ok(body.clientRequestId)
      reopenRequests.push({ id, expectedVersion: body.expectedVersion })
      if (reopenResult) return reopenResult
      return Response.json(reopen(id))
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
  const deliver = (...events: AgentEvent[]) => act(async () => {
    for (const event of events) emitEvent(event)
    await delay(0)
  })
  const reply = (seq: number, threadId: ThreadId, preview: string): AgentEvent => ({
    seq: EventSeq.make(seq), type: 'message.created', entityId: `reply-${seq}`,
    version: 1, createdAt: stamp, summary: { threadId, role: 'assistant', preview },
  })

  await act(() => root.render(createElement(StrictMode, null,
    createElement(QueryClientProvider, { client: queryClient }, createElement(RouterProvider, { router })))))
  await until(() => stream && query(`[data-testid="sidebar-thread-${sideA}"]`))

  // 1. With 0 archived threads, the archived section is completely hidden.
  assert.equal(query('[data-testid="sidebar-archived-section"]'), null)

  // 2. Clicking close opens confirm dialog; cancel sends no request.
  await click('[aria-label="关闭旁聊：同步重试复盘"]')
  await until(() => query('[data-testid="archive-sidechat-dialog"]'))
  assert.match(window.document.body.textContent!, /归档旁聊「同步重试复盘」？/)
  assert.match(window.document.body.textContent!, /设置 › 数据和隐私.*搜索会话/)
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

  // Open the archive in settings, not the sidebar. Selecting a title closes settings.
  assert.equal(query('[data-testid^="sidebar-archived-"]'), null)
  const settings = '[data-testid="sidebar-settings-button"]'
  const titleA = '[role="tabpanel"] button[title="同步重试复盘"]'
  const titleB = '[role="tabpanel"] button[title="缓存淘汰讨论"]'
  const sidebarB = `[data-testid="sidebar-thread-${sideB}"]`
  const toast = '[data-testid="conversation-toast"]'
  const readB = () => JSON.parse(window.localStorage.getItem('damiao.conversation-read.v1')!).read[threadConversation(sideB)]
  const banner = '[data-testid="thread-readonly-banner"]'
  const row = (title: string) => query(title)?.closest('li')
  const rowAction = (title: string) => row(title)?.querySelector<HTMLButtonElement>('button:not([title])')
  await click(settings)
  await until(() => query('[data-testid="settings-tab-privacy"]'))
  await click('[data-testid="settings-tab-privacy"]')
  await until(() => query(titleA))
  assert.equal(row(titleA)?.querySelector('time')?.dateTime, archivedThreads[0]?.updatedAt)
  await click(titleA)
  await until(() => query('[data-testid="thread-readonly-banner"]'))
  await until(() => query('[role="dialog"]') === null)
  assert.equal(query('[data-testid^="sidebar-archived-"]'), null)
  assert.equal(query(`[data-testid="sidebar-thread-${sideA}"]`), null)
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

  // A remote archive appears in settings but never in the sidebar.
  openThreads = openThreads.filter((item) => item.id !== sideB)
  archivedThreads = [{ ...threadB, status: 'closed', version: 2, updatedAt: '2026-12-02T06:00:00.000Z' }, ...archivedThreads]
  await deliver({
    seq: EventSeq.make(head + 1),
    type: 'thread.closed',
    entityId: sideB,
    version: 2,
    summary: {},
    createdAt: '2026-12-02T06:00:00.000Z',
  })
  await until(() => !query(sidebarB))
  await deliver(reply(head + 1, sideB, '归档期间不通知'))
  assert.equal(query(toast), null)
  await click(settings)
  await until(() => query(titleB))
  assert.equal(query('[data-testid^="sidebar-archived-"]'), null)

  const pending = Promise.withResolvers<Response>()
  reopenResult = pending.promise
  await act(async () => {
    const button = rowAction(titleB)!
    button.click()
    button.click()
    await delay(0)
  })
  await until(() => rowAction(titleB)?.disabled)
  assert.deepEqual(reopenRequests, [{ id: sideB, expectedVersion: 2 }])
  assert.equal(rowAction(titleB)?.textContent, '取消归档中…')
  assert.equal(rowAction(titleA)?.disabled, false)
  archivedThreads = archivedThreads.map((thread) => thread.id === sideB ? { ...thread, version: 3 } : thread)
  const longError = `版本已变化 ${'version-conflict'.repeat(30)}`
  await act(async () => {
    pending.resolve(Response.json({ error: longError }, { status: 409 }))
    await delay(0)
  })
  await until(() => row(titleB)?.querySelector('[role="alert"]')?.textContent?.includes(longError))
  assert.equal(row(titleB)?.querySelector('[role="alert"]')?.parentElement, row(titleB))
  assert.ok(query(titleB))
  await until(() => queryClient.getQueryData<Thread[]>(queryKeys.archivedThreads)?.find(({ id }) => id === sideB)?.version === 3)
  reopenResult = undefined
  await act(() => rowAction(titleB)!.click())
  await until(() => !query(titleB) && query(sidebarB))
  assert.ok(query(titleA))
  assert.deepEqual(reopenRequests.slice(0, 2), [{ id: sideB, expectedVersion: 2 }, { id: sideB, expectedVersion: 3 }])
  await click('[role="dialog"] button[aria-label="关闭"]')
  await until(() => query('[role="dialog"]') === null)
  await deliver(reply(head + 1, sideB, 'HTTP 恢复后的消息'))
  await until(() => query(`${sidebarB} [data-unread="count"]`)?.textContent === '1')
  assert.match(query(toast)!.textContent!, /HTTP 恢复后的消息/)
  await click(sidebarB)
  await until(() => readB() === head && query(toast) === null)
  assert.equal(query(`${sidebarB} [data-unread="count"]`), null)

  // Opening from a search result uses a history anchor. Local reopen goes to latest with the composer enabled.
  await act(() => router.navigate({ to: '/threads/$threadId', params: { threadId: sideA }, search: { aroundSeq: latestSideAMsg.seq } }))
  assert.equal(router.state.location.search.aroundSeq, latestSideAMsg.seq)
  await click(`${banner} button`)
  await until(() => query('[data-testid="thread-composer"] textarea:not(:disabled)') && !query(banner))
  assert.equal(router.state.location.search.aroundSeq, undefined)
  assert.deepEqual(reopenRequests.at(-1), { id: sideA, expectedVersion: 5 })
  assert.ok(query(`[data-testid="sidebar-thread-${sideA}"]`))
  assert.ok(query('[data-testid="topbar-rename-button"]'))

  // SSE commits the archive first. A late HTTP response must not eject the read-only view.
  await click(sidebarB)
  const lateClose = Promise.withResolvers<Response>()
  closeResult = lateClose.promise
  await click('[aria-label="关闭旁聊：缓存淘汰讨论"]')
  await until(() => query('[data-testid="archive-sidechat-dialog"]'))
  await click('[data-testid="archive-sidechat-confirm"]')
  await until(() => archivedThreads.some(({ id }) => id === sideB))
  const closed = archivedThreads.find(({ id }) => id === sideB)!
  await deliver({
    seq: EventSeq.make(head + 1), type: 'thread.closed', entityId: sideB, version: closed.version,
    createdAt: closed.updatedAt, summary: {},
  })
  await until(() => router.state.location.pathname === '/' && !query('[role="dialog"]'))
  await click(settings)
  await until(() => query(titleB))
  await click(titleB)
  await until(() => query(banner))
  await act(async () => {
    lateClose.resolve(Response.json(closed))
    await delay(0)
  })
  await until(() => queryClient.isMutating() === 0)
  assert.equal(router.state.location.pathname, `/threads/${sideB}`)
  assert.ok(query(banner))

  await click('header [aria-label="返回主对话"]')
  const remoteOpen = reopen(sideB, '2026-12-02T09:00:00.000Z')
  await deliver({
    seq: EventSeq.make(head + 1), type: 'thread.reopened', entityId: sideB, version: remoteOpen.version,
    createdAt: remoteOpen.updatedAt, summary: {},
  }, reply(head + 2, sideB, 'SSE 恢复后的消息'))
  await until(() => query(`${sidebarB} [data-unread="count"]`)?.textContent === '1')
  assert.match(query(toast)!.textContent!, /SSE 恢复后的消息/)
  assert.deepEqual(queryClient.getQueryData(queryKeys.archivedThreads), [])

  // An obsolete list payload during reconnect must not win over the newer open entry or mute it again.
  await act(async () => {
    queryClient.setQueryData(queryKeys.archivedThreads, [closed])
    await delay(0)
  })
  assert.ok(query(`${sidebarB} [data-unread="count"]`))
  await click(sidebarB)
  await until(() => query('[data-testid="thread-composer"]') && readB() === head && query(toast) === null)
  assert.equal(router.state.location.pathname, `/threads/${sideB}`)
  assert.equal(query(banner), null)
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

test('data and privacy shows loading, retry, the archive limit hint, and the empty state', async (context) => {
  const { window, restore } = mountDom()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { DataPrivacySettingsPanel } = await import('../src/components/DataPrivacySettingsPanel.js')
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  context.after(async () => {
    await act(() => root.unmount())
    client.clear()
    restore()
  })

  const pending = Promise.withResolvers<Response>()
  let first = true
  let items: Thread[] = Array.from({ length: 100 }, (_, idx) => ({
    ...threadA, id: ThreadId.make(`archive-${idx}`), title: `历史旁聊 ${idx + 1}`, status: 'closed',
  }))
  const api = createApiClient({ getToken: () => 'test-token', fetchImpl: async (url) => {
    assert.match(String(url), /\/threads\?status=closed$/)
    if (first) {
      first = false
      return pending.promise
    }
    return Response.json(items)
  } })
  const body = () => window.document.body.textContent!
  async function until(check: () => boolean) {
    for (let i = 0; i < 80 && !check(); i++) await act(() => delay(10))
    assert.ok(check())
  }
  await act(() => root.render(createElement(QueryClientProvider, { client },
    createElement(DataPrivacySettingsPanel, { api, onOpenThread() {}, async onReopenThread() {} }))))
  assert.match(body(), /正在加载已归档旁聊/)
  await act(() => pending.resolve(Response.json({ error: '读取归档失败' }, { status: 500 })))
  await until(() => body().includes('读取归档失败'))
  await act(() => window.document.querySelector<HTMLButtonElement>('button')!.click())
  await until(() => body().includes('仅显示最近 100 条'))
  assert.equal(window.document.querySelectorAll('li').length, 100)
  items = []
  await act(() => client.invalidateQueries({ queryKey: queryKeys.archivedThreads }))
  await until(() => body().includes('暂无已归档旁聊'))
  assert.doesNotMatch(body(), /仅显示最近 100 条/)
})

test('archive confirmation describes where to find archived threads and cannot be dismissed while submitting', async (context) => {
  const { window, restore } = mountDom()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { ArchiveSideChatDialog } = await import('../src/components/ArchiveSideChatDialog.js')
  const root = createRoot(window.document.getElementById('root')!)
  context.after(async () => {
    await act(() => root.unmount())
    restore()
  })
  let cancelled = 0
  await act(() => root.render(createElement(ArchiveSideChatDialog, {
    thread: threadA,
    submitting: true,
    error: null,
    onCancel: () => { cancelled += 1 },
    onConfirm: () => {},
  })))
  const popup = window.document.querySelector('[role="dialog"]')!
  assert.ok(popup.getAttribute('aria-describedby'))
  const descEl = window.document.getElementById(popup.getAttribute('aria-describedby')!)
  assert.match(descEl?.textContent ?? '', /设置 › 数据和隐私.*搜索会话/)
  const closeX = popup.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!
  assert.equal(closeX.disabled, true)
  await act(async () => closeX.click())
  assert.equal(cancelled, 0)
})
