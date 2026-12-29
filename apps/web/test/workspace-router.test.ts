import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import {
  EventSeq, MessageId, ThreadId, type Bootstrap, type CapabilitySuggestionRef, type ConversationSearchHit,
  type Message, type OnboardingBootstrapSummary, type Schedule, type Thread,
} from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { queryKeys } from '../src/queries/keys.js'
import { applyBrainDelta, applySseEvent } from '../src/queries/sync.js'
import { createWorkspaceRouter } from '../src/router.js'
import { createApiClient } from '../src/services/api.js'
import { mountDom } from './workspace-dom.js'
import { unconfigured } from './onboarding-fixtures.js'

const active: Thread = {
  id: ThreadId.make('thr_active'), title: '活跃旁聊', summary: null, status: 'open', version: 1,
  updatedAt: '2026-12-04T00:00:00.000Z',
}
const archived: Thread = { ...active, id: ThreadId.make('thr_archived'), title: '归档旁聊', status: 'closed' }
const activePath = `/threads/${active.id}`
const archivePath = `/threads/${archived.id}`
const main = 'main [data-conversation-lane="main"]'
const tokenKey = 'damiao.host-token'
const apps = [
  { id: 'radar', name: '盯盘', version: 'v1', permissions: [] },
  { id: 'notes', name: '笔记', version: 'v1', permissions: [] },
]
const snapshot: Bootstrap = {
  cursorSeq: EventSeq.make(8), lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
  messages: [], nextBefore: null, threads: [active], brief: [], pendingDecisions: [], enabledMiniApps: apps,
}

const emptyProactiveState = {
  todos: [], focus: null, facts: [], preferences: {
    enabled: true, muted: false, engine: 'auto', dailyUsdCap: 0.25, windowHours: 48, dailyMessages: 3, excludedSources: [], rules: [],
  },
}

function buttonWithText(host: ParentNode, label: string) {
  const button = [...host.querySelectorAll<HTMLButtonElement>('button')].find(({ textContent }) => textContent?.trim() === label)
  assert.ok(button, `Missing button ${label}`)
  return button
}

function focusTodoButton(host: ParentNode, title: string, label: string) {
  const item = [...host.querySelectorAll('li')].find((entry) => entry.querySelector('p')?.textContent === title)
  assert.ok(item, `Missing todo ${title}`)
  return buttonWithText(item, label)
}

function threadPage(thread: Thread) {
  const message: Message = {
    id: MessageId.make(`message-${thread.id}`), seq: EventSeq.make(7), threadId: thread.id,
    role: 'assistant', content: `${thread.title}里的历史回复`, refs: [], version: 1, createdAt: thread.updatedAt,
  }
  return Response.json({ thread, messages: [message], nextBefore: null })
}

async function mountWorkspace(
  context: TestContext,
  initialEntries: string[],
  respond?: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined,
  startWithToken = true,
  setupDom?: (dom: ReturnType<typeof mountDom>) => void,
) {
  const dom = mountDom()
  const { window, setFocused, setDesktop, restore } = dom
  if (startWithToken) window.localStorage.setItem(tokenKey, 'test-token')
  setupDom?.(dom)
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const parsed = new URL(url, window.location.href)
    const path = parsed.pathname
    const response = respond?.(parsed, init)
    if (response) return response
    if (path === '/v1/bootstrap') return Response.json(snapshot)
    if (path === '/v1/events/stream') {
      return new Response(new ReadableStream({
        start(controller) {
          init.signal?.addEventListener('abort', () => controller.close(), { once: true })
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (path === '/v1/messages') return Response.json({ messages: [], nextBefore: null })
    if (path === '/v1/threads') return Response.json(parsed.searchParams.get('status') === 'closed' ? [] : [active])
    if (path === `/v1/threads/${active.id}`) return threadPage(active)
    const app = apps.find(({ id }) => path === `/v1/apps/${id}/ui`)
    if (app) {
      return Response.json({
        appId: app.id, version: 'v1', enabledVersion: 'v1', previousVersion: null,
        manifest: { ...app, uiEntry: 'ui/index.html', serverEntry: 'server/index.js', endpoints: [] },
        html: `<p>${app.name}</p>`, csp: "default-src 'none'",
      })
    }
    return Response.json({ error: 'Not found' }, { status: 404 })
  })
  const { act, createElement, StrictMode } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { App } = await import('../src/App.js')
  const root = createRoot(window.document.getElementById('root')!)
  let client: QueryClient
  let history: ReturnType<typeof createMemoryHistory>
  const query = <T extends HTMLElement = HTMLElement>(selector: string) => window.document.querySelector<T>(selector)
  const click = (selector: string) => act(async () => {
    assert.ok(query(selector), selector)
    query(selector)!.click()
  })
  async function until(check: () => unknown) {
    for (let i = 0; i < 100 && !check(); i++) await act(() => delay(5))
    assert.ok(check(), `Condition failed at ${history.location.href}: ${query('main')?.textContent ?? ''}`)
  }
  let mountCount = 0
  async function render(entries: string[]) {
    client?.clear()
    client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false }, mutations: { gcTime: Infinity } } })
    history = createMemoryHistory({ initialEntries: entries })
    const router = createWorkspaceRouter(App, history)
    await act(() => root.render(createElement(StrictMode, null,
      createElement(QueryClientProvider, { client, key: ++mountCount }, createElement(RouterProvider, { router })),
    )))
  }
  context.after(async () => {
    await act(() => root.unmount())
    client.clear()
    restore()
  })
  await render(initialEntries)
  return {
    window, act, query, click, until, render, setFocused, setDesktop,
    get client() { return client }, get history() { return history },
  }
}

test('the workspace keeps one decorative aura driven by the visible composer and reply', async (context) => {
  const { query, until, act, click, client, window } = await mountWorkspace(context, ['/'])
  const field = '[data-testid="chat-ambient-field"]'
  const mode = () => query(field)?.dataset.auraMode
  const mainComposer = '[data-testid="main-composer"] textarea'
  const threadComposer = '[data-testid="thread-composer"] textarea:not(:disabled)'
  await until(() => query(mainComposer))
  assert.equal(mode(), 'idle')
  assert.equal(window.document.querySelectorAll(field).length, 1)
  const aura = query(`.damiao-workspace > ${field}`)!
  assert.equal(aura.getAttribute('aria-hidden'), 'true')
  assert.ok(aura.classList.contains('pointer-events-none'))
  assert.equal(aura.querySelector('canvas'), null)

  await act(() => query(mainComposer)!.focus())
  assert.equal(mode(), 'listening')
  await act(() => applyBrainDelta(client, {
    messageId: MessageId.make('thread-aura-source'), threadId: active.id, text: 'Side reply',
  }))
  assert.equal(mode(), 'listening', 'an offscreen side chat does not override main focus')
  await act(() => query(mainComposer)!.blur())
  await click(`[data-testid="sidebar-thread-${active.id}"]`)
  await until(() => query(threadComposer) && mode() === 'ambient')
  await act(() => query(threadComposer)!.focus())
  assert.ok(window.document.activeElement === query(threadComposer))
  assert.equal(mode(), 'ambient')
  await act(() => client.setQueryData(queryKeys.streaming, {}))
  await until(() => mode() !== 'ambient')
  assert.equal(mode(), 'listening')
  await act(() => query(threadComposer)!.blur())
  assert.equal(mode(), 'idle')
  assert.equal(query(field), aura)
  assert.equal(window.document.querySelectorAll(field).length, 1)
})

test('search debounce, scopes and keyboard activation open archived history from real focus', async (context) => {
  const message = (seq: number, threadId: ThreadId | null): Message => ({
    id: MessageId.make(`search-${seq}`), seq: EventSeq.make(seq), threadId,
    role: threadId ? 'system' : 'assistant', content: `第 ${seq} 条压测记录`, refs: [], version: 1, createdAt: active.updatedAt,
  })
  const hit = (seq: number, thread: Thread | null): ConversationSearchHit => ({
    kind: 'message', isMain: !thread, threadId: thread?.id ?? null, title: thread?.title ?? null,
    status: thread?.status ?? 'open', messageId: message(seq, thread?.id ?? null).id,
    seq: EventSeq.make(seq), role: thread ? 'system' : 'assistant', timestamp: active.updatedAt,
    snippet: [{ text: '这条', match: false }, { text: '压测', match: true }, { text: '记录', match: false }],
  })
  const mainHit = hit(11, null)
  const archivedHit = hit(31, archived)
  const localCalls: object[] = []
  const aiCalls: object[] = []
  const aiResult = Promise.withResolvers<Response>()
  const historyCalls: string[] = []
  const centered: string[] = []
  const pulsed: string[] = []
  const workspace = await mountWorkspace(context, ['/'], (url, init) => {
    if (url.pathname === '/v1/conversations/search') {
      const body = JSON.parse(String(init.body))
      localCalls.push(body)
      return Response.json({ hits: 'threadId' in body ? [mainHit] : [mainHit, archivedHit] })
    }
    if (url.pathname === '/v1/conversations/search/ai') {
      aiCalls.push(JSON.parse(String(init.body)))
      return aiResult.promise
    }
    if (url.pathname === '/v1/threads' && url.searchParams.get('status') === 'closed') return Response.json([archived])
    if (url.pathname === `/v1${archivePath}`) {
      historyCalls.push(url.search)
      const page = (seqs: number[], nextBefore: number | null, nextAfter?: number | null) => Response.json({
        thread: archived, messages: seqs.map((seq) => message(seq, archived.id)), nextBefore, nextAfter,
      })
      if (url.searchParams.has('aroundSeq')) return page([30, 31, 32], 30, 32)
      if (url.searchParams.has('before')) return page([28, 29], null)
      if (url.searchParams.has('after')) return page([33, 34], null, null)
      return page([90], null)
    }
    if (url.pathname === '/v1/messages' && url.searchParams.has('aroundSeq')) {
      historyCalls.push(url.search)
      return Response.json({ messages: [message(11, null)], nextBefore: 11, nextAfter: null })
    }
    if (url.pathname === '/v1/messages' && url.searchParams.get('before') === '11') {
      const readMessage = { ...message(10, null), role: 'user' }
      return Response.json({
        messages: [readMessage], nextBefore: null, readReceipts: [{
          messageId: readMessage.id, threadId: null, mode: 'acknowledged', readAt: active.updatedAt, note: '历史回执',
        }],
      })
    }
  }, true, ({ window, setDesktop }) => {
    setDesktop(true)
    window.HTMLElement.prototype.scrollIntoView = function (options) {
      if (typeof options === 'object' && options.block === 'center') centered.push(this.id)
    }
    window.HTMLElement.prototype.animate = function () {
      pulsed.push(this.id)
      return { cancel() {} } as Animation
    }
  })
  const { act, until, query, click, window, history } = workspace
  const button = (text: string) => [...window.document.querySelectorAll('button')].find((element) => element.textContent?.trim() === text)
  const keyboard = (target: EventTarget, name: string, args?: KeyboardEventInit) => act(() => {
    const defaultAllowed = target.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...args }))
    // jsdom does not synthesize the native button click for Enter.
    if (defaultAllowed && name === 'Enter' && target instanceof window.HTMLButtonElement) target.click()
  })
  const focusedKey = (name: string, args?: KeyboardEventInit) => keyboard(window.document.activeElement!, name, args)
  const setSearch = (value: string) => act(() => {
    const input = query<HTMLInputElement>('[role="combobox"][aria-label="搜索关键词"]')!
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const searchInput = () => query<HTMLInputElement>('input[aria-label="搜索关键词"]')!
  await until(() => query('header button[aria-keyshortcuts="Meta+K Control+K"]'))
  assert.equal(query('aside nav button')?.getAttribute('data-testid'), 'sidebar-main-button')
  assert.equal(query('aside button[aria-keyshortcuts="Meta+K Control+K"]'), null)
  await click('header button[aria-keyshortcuts="Meta+K Control+K"]')
  await until(() => window.document.activeElement === searchInput())
  await focusedKey('Escape')
  await until(() => !searchInput())

  await keyboard(window, 'k', { ctrlKey: true })
  await until(searchInput)
  await setSearch('压')
  await setSearch('压测')
  assert.deepEqual(localCalls, [])
  await until(() => query('[role="option"] mark')?.textContent === '压测')
  assert.deepEqual(localCalls, [{ query: '压测' }])
  assert.deepEqual(aiCalls, [])

  await act(() => button('当前会话')!.click())
  await until(() => localCalls.length === 2)
  assert.deepEqual(localCalls[1], { query: '压测', threadId: null })
  await until(() => window.document.querySelectorAll('[role="option"]').length === 1)
  await act(() => button('全部会话')!.click())
  await until(() => window.document.querySelectorAll('[role="option"]').length === 2)
  await act(() => button('AI 帮找')!.focus())
  assert.equal(window.document.activeElement, button('AI 帮找'))
  await focusedKey('Enter')
  await until(() => button('AI 查找中…')?.disabled)
  assert.equal(window.document.activeElement, searchInput())
  assert.deepEqual(aiCalls, [{ query: '压测' }])
  await act(() => aiResult.resolve(Response.json({
    hits: [{ hit: mainHit, explanation: null }, { hit: archivedHit, explanation: '相关片段提到「压测」。' }],
    notice: null,
  })))
  await until(() => query('[role="listbox"]')?.textContent?.includes('相关片段提到'))
  await focusedKey('ArrowDown')
  assert.match(query('[role="option"][aria-selected="true"]')?.textContent ?? '', /已归档/)
  await focusedKey('Enter', { isComposing: true })
  assert.equal(history.location.href, '/')
  await focusedKey('ArrowUp')
  assert.match(query('[role="option"][aria-selected="true"]')?.textContent ?? '', /主对话/)
  await focusedKey('ArrowDown')
  await focusedKey('Enter')
  await until(() => query('#message-search-31'))
  assert.equal(history.location.href, `${archivePath}?aroundSeq=31`)
  assert.ok(query('.damiao-timeline-dock .damiao-chrome-glass[data-testid="thread-readonly-banner"]'))
  assert.ok(button('回到最新')?.closest('.damiao-timeline-dock .damiao-chrome-glass'))
  assert.equal(query('[data-testid="thread-composer"]'), null)
  assert.equal(query('#message-search-90'), null)
  assert.deepEqual(centered, ['message-search-31'])
  assert.deepEqual(pulsed, centered)
  await act(() => button('加载更早回复')!.click())
  await until(() => query('#message-search-28'))
  await act(() => button('加载更新消息')!.click())
  await until(() => query('#message-search-34'))
  assert.ok(query('#message-search-31'))
  assert.equal(centered.length, 1, 'pagination must leave the selected scroll position alone')
  assert.ok(historyCalls.some((params) => new URLSearchParams(params).get('before') === '30'))
  assert.ok(historyCalls.some((params) => new URLSearchParams(params).get('after') === '32'))
  await act(() => button('回到最新')!.click())
  await until(() => query('#message-search-90'))
  assert.equal(history.location.href, archivePath)
  assert.equal(query('#message-search-31'), null)
  assert.ok(query('[data-testid="thread-readonly-banner"]'))

  await keyboard(window, 'k', { metaKey: true })
  await until(searchInput)
  await setSearch('压测')
  await until(() => query('[role="option"][aria-selected="true"]'))
  await focusedKey('Enter')
  await until(() => query('#message-search-11'))
  assert.equal(history.location.href, '/?aroundSeq=11')
  assert.ok(button('回到最新')?.closest('.damiao-timeline-dock .damiao-chrome-glass'))
  assert.deepEqual(centered, ['message-search-31', 'message-search-11'])
  await act(() => button('加载更早消息')!.click())
  await until(() => query('[data-testid="message-read-receipt-search-10"]')?.textContent?.includes('历史回执'))
  assert.equal(query('[data-testid="message-sent-status-search-10"]'), null)
  await act(() => button('回到最新')!.click())
  await until(() => query('[data-testid="main-composer"]'))
  assert.equal(history.location.href, '/')
})

test('pending AI searches abort on browser back, query edits, scope changes and dialog close', async (context) => {
  const requests: { body: unknown; signal: AbortSignal; result: ReturnType<typeof Promise.withResolvers<Response>> }[] = []
  const hit = {
    kind: 'thread', field: 'title', isMain: false, threadId: active.id, title: active.title,
    status: 'open', timestamp: active.updatedAt, snippet: [{ text: 'local result', match: true }],
  } satisfies ConversationSearchHit
  const { act, click, query, until, window, history } = await mountWorkspace(context, ['/', activePath], (url, init) => {
    if (url.pathname === '/v1/conversations/search') return Response.json({ hits: [hit] })
    if (url.pathname === '/v1/conversations/search/ai') {
      const result = Promise.withResolvers<Response>()
      requests.push({ body: JSON.parse(String(init.body)), signal: init.signal!, result })
      return result.promise
    }
  }, true, ({ setDesktop }) => setDesktop(true))
  const button = (text: string) => [...window.document.querySelectorAll('button')].find((item) => item.textContent?.trim() === text)
  const press = (text: string) => act(() => {
    assert.ok(button(text), text)
    button(text)!.click()
  })
  const setSearch = (value: string) => act(() => {
    const input = query<HTMLInputElement>('[role="combobox"]')!
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const ai = async (count: number, body: unknown) => {
    await press('AI 帮找')
    await until(() => requests.length === count)
    assert.deepEqual(requests[count - 1]!.body, body)
  }
  const reply = (index: number, notice: string | null) => act(() => requests[index]!.result.resolve(Response.json({ hits: [], notice })))

  await until(() => query('[data-testid="thread-panel"]'))
  await click('button[aria-keyshortcuts="Meta+K Control+K"]')
  await until(() => query('[role="combobox"]'))
  await setSearch('first')
  await press('当前会话')
  await ai(1, { query: 'first', threadId: active.id })
  await act(() => history.back())
  await until(() => requests[0]!.signal.aborted && history.location.href === '/')
  await ai(2, { query: 'first', threadId: null })
  await reply(0, 'old route')
  assert.ok(button('AI 查找中…')?.disabled)

  await setSearch('second')
  assert.ok(requests[1]!.signal.aborted)
  await ai(3, { query: 'second', threadId: null })
  await press('全部会话')
  assert.ok(requests[2]!.signal.aborted)
  await ai(4, { query: 'second' })
  await reply(1, 'old query')
  await reply(2, 'old scope')
  assert.doesNotMatch(query('[role="dialog"]')?.textContent ?? '', /old route|old query|old scope/)
  assert.ok(button('AI 查找中…')?.disabled)
  await reply(3, null)
  await until(() => query('[role="option"]')?.textContent?.includes('local result') && button('AI 帮找'))
  assert.match(query('[role="dialog"]')?.textContent ?? '', /已保留本地搜索结果/)

  await ai(5, { query: 'second' })
  await click('[role="dialog"] button[aria-label="关闭"]')
  await until(() => requests[4]!.signal.aborted && !query('[role="combobox"]'))
  await reply(4, 'closed dialog')
})

test('sidebar labels the search shortcut by platform, and title and summary hits open side-chat routes', async (context) => {
  const metadata = (thread: Thread, field: 'title' | 'summary'): ConversationSearchHit => ({
    kind: 'thread', field, isMain: false, threadId: thread.id, title: thread.title,
    status: thread.status, timestamp: thread.updatedAt, snippet: [{ text: `${field} match`, match: true }],
  })
  const workspace = await mountWorkspace(context, ['/'], (url) => {
    if (url.pathname === '/v1/conversations/search') return Response.json({ hits: [metadata(active, 'title'), metadata(archived, 'summary')] })
    if (url.pathname === `/v1${archivePath}`) return threadPage(archived)
    if (url.pathname === '/v1/threads' && url.searchParams.get('status') === 'closed') return Response.json([archived])
  }, true, ({ window, setDesktop }) => {
    setDesktop(true)
    Object.defineProperty(window.navigator, 'platform', { value: 'MacIntel', configurable: true })
  })
  const { act, click, query, until, window } = workspace
  const shortcut = 'button[aria-keyshortcuts="Meta+K Control+K"]'
  assert.equal(query(`${shortcut} kbd`)?.textContent, '⌘K')
  const pick = async (index: number) => {
    await click(shortcut)
    await until(() => query('[role="combobox"]'))
    await act(() => {
      const input = query<HTMLInputElement>('[role="combobox"]')!
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'match')
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await until(() => window.document.querySelectorAll('[role="option"]').length === 2)
    await click(`[role="option"]:nth-child(${index})`)
  }
  await pick(1)
  await until(() => workspace.history.location.href === activePath && query('[data-testid="thread-composer"]'))
  await pick(2)
  await until(() => workspace.history.location.href === archivePath && query('[data-testid="thread-readonly-banner"]'))

  Object.defineProperty(window.navigator, 'platform', { value: 'Win32' })
  await workspace.render(['/'])
  await until(() => query(`${shortcut} kbd`)?.textContent === 'Ctrl+K')
})

test('thread.closed during historical pagination keeps the side-chat anchor, scroll and read-only state', async (context) => {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  let isClosed = false
  let olderRequested = false
  const older = Promise.withResolvers<Response>()
  const archiveList = Promise.withResolvers<Response>()
  const closed = { ...active, status: 'closed', version: 2 } satisfies Thread
  const centered: string[] = []
  const historicalPage = (seq: number, nextBefore: number | null) => Response.json({
    thread: active, nextBefore, nextAfter: null, messages: [{
      id: `history-${seq}`, seq, threadId: active.id, role: 'assistant', content: `history ${seq}`,
      refs: [], version: 1, createdAt: active.updatedAt,
    }],
  })
  const anchoredPath = `${activePath}?aroundSeq=6`
  const { act, click, query, until, history, window } = await mountWorkspace(context, [anchoredPath], (url, init) => {
    if (url.pathname === '/v1/events/stream') return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller
        init.signal?.addEventListener('abort', () => controller.close(), { once: true })
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } })
    if (url.pathname === '/v1/threads' && isClosed) return url.searchParams.get('status') === 'closed'
      ? archiveList.promise : Response.json([])
    if (url.pathname === `/v1${activePath}`) {
      if (url.searchParams.has('aroundSeq')) return historicalPage(6, 6)
      if (url.searchParams.has('before')) {
        olderRequested = true
        return older.promise
      }
      if (isClosed) return threadPage(closed)
    }
  }, true, ({ window, setDesktop }) => {
    setDesktop(true)
    window.HTMLElement.prototype.scrollIntoView = function (options) {
      if (typeof options === 'object' && options.block === 'center') centered.push(this.id)
    }
  })
  const scrollSelector = '[data-testid="thread-timeline-scroll"]'
  await until(() => stream && query('#message-history-6'))
  const scroller = query(scrollSelector)!
  await act(() => { scroller.scrollTop = 137 })
  const earlier = [...window.document.querySelectorAll('button')].find((button) => button.textContent?.includes('加载更早回复'))!
  await act(() => earlier.click())
  await until(() => olderRequested)
  await act(async () => {
    isClosed = true
    const event = { seq: 9, type: 'thread.closed', entityId: active.id, version: 2, summary: {}, createdAt: active.updatedAt }
    stream!.enqueue(new TextEncoder().encode(`id: 9\ndata: ${JSON.stringify(event)}\n\n`))
    await delay(0)
  })
  await until(() => query('[data-testid="thread-readonly-banner"]'))
  assert.equal(history.location.href, anchoredPath)
  assert.equal(query(scrollSelector), scroller)
  assert.equal(scroller.scrollTop, 137)
  await act(async () => {
    archiveList.resolve(Response.json([closed]))
    older.resolve(historicalPage(5, null))
    await delay(0)
  })
  await until(() => query('#message-history-5'))
  assert.equal(history.location.href, anchoredPath)
  assert.ok(query('#message-history-6'))
  assert.equal(query('[data-testid="thread-composer"]'), null)
  assert.equal(scroller.scrollTop, 137)
  assert.deepEqual(centered, ['message-history-6'])
})

test('a direct sidechat URL survives TokenGate, bootstrap and reload with its draft and read cursor', async (context) => {
  const boot = Promise.withResolvers<void>()
  const bootstrapTokens: (string | null)[] = []
  const workspace = await mountWorkspace(context, [activePath], (url, init) => {
    if (url.pathname !== '/v1/bootstrap') return
    bootstrapTokens.push(new Headers(init.headers).get('Authorization'))
    return boot.promise.then(() => Response.json(snapshot))
  }, false)
  const { window, act, query, until, render } = workspace
  await until(() => query('#daemon-token-input'))
  assert.equal(workspace.history.location.pathname, activePath)
  assert.deepEqual(bootstrapTokens, [])
  assert.equal(query(main), null)

  const draftKey = `damiao.composer-draft.v1:thread:${active.id}`
  const readKey = 'damiao.conversation-read.v1'
  const input = query<HTMLInputElement>('#daemon-token-input')!
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'test-token')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await workspace.click('form button[type="submit"]')
  await until(() => bootstrapTokens.length > 0 && query('main')?.textContent?.includes('正在加载旁聊'))
  assert.ok(bootstrapTokens.every((value) => value === 'Bearer test-token'))
  assert.equal(workspace.history.location.pathname, activePath)
  assert.equal(query(main), null)

  await act(() => boot.resolve())
  const thread = () => query('[data-testid="thread-panel"]')
  await until(() => thread()?.textContent?.includes('活跃旁聊里的历史回复'))
  assert.equal(query(main), null)
  assert.equal(workspace.history.location.pathname, activePath)

  window.localStorage.setItem(draftKey, '只属于这个旁聊的草稿')
  window.localStorage.setItem(readKey, JSON.stringify({ baseline: 1, read: { [`thread:${active.id}`]: 2 } }))
  await render([workspace.history.location.href])
  await until(() => query<HTMLTextAreaElement>('main textarea')?.value === '只属于这个旁聊的草稿')
  await until(() => JSON.parse(window.localStorage.getItem(readKey)!).read[`thread:${active.id}`] === 8)
  assert.equal(workspace.history.location.pathname, activePath)
  assert.equal(query(main), null)
})

test('an archived permalink waits for discovery and restores a read-only canvas', async (context) => {
  const archives = Promise.withResolvers<void>()
  const detail = Promise.withResolvers<void>()
  let archiveRequested = false
  const { query, act, until, history } = await mountWorkspace(context, [archivePath], (url) => {
    if (url.pathname === '/v1/threads' && url.searchParams.get('status') === 'closed') {
      archiveRequested = true
      return archives.promise.then(() => Response.json([archived]))
    }
    if (url.pathname === `/v1/threads/${archived.id}`) return detail.promise.then(() => threadPage(archived))
  })
  await until(() => archiveRequested && query('main')?.textContent?.includes('正在加载旁聊'))
  assert.equal(history.location.pathname, archivePath)
  assert.equal(query(main), null)
  assert.equal(query('main textarea'), null)
  assert.doesNotMatch(query('header')?.textContent ?? '', /独立旁聊|已归档/)

  await act(() => archives.resolve())
  await until(() => query('[data-testid="thread-readonly-banner"]'))
  await act(() => detail.resolve())
  await until(() => query('main')?.textContent?.includes('归档旁聊里的历史回复'))
  assert.equal(history.location.pathname, archivePath)
  assert.equal(query('main textarea'), null)
  assert.equal(query('[data-testid="topbar-archived-badge"]')?.textContent, '已归档')
})

test('an older archived thread outside the sidebar list resolves by ID', async (context) => {
  const { until, query, history } = await mountWorkspace(context, [archivePath], (url) => {
    if (url.pathname === `/v1/threads/${archived.id}`) return threadPage(archived)
  })
  await until(() => query('[data-testid="thread-readonly-banner"]'))
  assert.match(query('main')!.textContent!, /归档旁聊里的历史回复/)
  assert.equal(history.location.pathname, archivePath)
})

test('404 replaces a missing thread only after both lists finish', async (context) => {
  const open = Promise.withResolvers<void>()
  const archives = Promise.withResolvers<void>()
  const path = '/threads/thr_missing'
  const missingId = ThreadId.make('thr_missing')
  const { act, client, query, until, history } = await mountWorkspace(context, ['/focus', path], (url) => {
    if (url.pathname === '/v1/bootstrap') return Response.json({ ...snapshot, threads: undefined })
    if (url.pathname !== '/v1/threads') return
    const gate = url.searchParams.get('status') === 'closed' ? archives : open
    return gate.promise.then(() => Response.json([]))
  })
  await until(() => client.getQueryState(queryKeys.thread(missingId))?.status === 'error')
  assert.equal(history.location.pathname, path)
  assert.equal(query(main), null)
  await act(() => open.resolve())
  await until(() => client.getQueryState(queryKeys.threads)?.status === 'success')
  assert.equal(history.location.pathname, path)
  assert.equal(query(main), null)
  assert.match(query('main')!.textContent!, /正在加载旁聊/)

  await act(() => archives.resolve())
  await until(() => query(main))
  assert.match(query('[aria-label="关闭提示"]')!.parentElement!.textContent!, /找不到这条旁聊/)
  assert.equal(history.location.pathname, '/')
  assert.equal(history.length, 2)
  await act(() => history.back())
  await until(() => query('[data-testid="focus-view"]'))
  await act(() => history.forward())
  await until(() => query(main))
  assert.equal(history.location.pathname, '/')
})

test('a thread lookup failure keeps the route and supports in-place retry', async (context) => {
  const path = '/threads/thr_unavailable'
  const recovered: Thread = { ...active, id: ThreadId.make('thr_unavailable'), title: '恢复的旁聊' }
  let failLookup = true
  const { query, click, until, history } = await mountWorkspace(context, [path], (url) => {
    if (url.pathname === '/v1/threads/thr_unavailable') {
      return failLookup ? Response.json({ error: 'Unavailable' }, { status: 503 }) : threadPage(recovered)
    }
  })
  await until(() => query('main [role="alert"]')?.textContent?.includes('503'))
  assert.equal(history.location.pathname, path)
  assert.equal(query(main), null)
  assert.equal(query('main button')?.textContent?.trim(), '重试')

  failLookup = false
  await click('main button')
  await until(() => query('[data-testid="thread-panel"]')?.textContent?.includes('恢复的旁聊里的历史回复'))
  assert.equal(history.location.pathname, path)
  assert.match(query('header')?.textContent ?? '', /独立旁聊/)
})

test('focus and schedules gate their queries until bootstrap completes', async (context) => {
  const boot = Promise.withResolvers<void>()
  const preBootstrapCalls: string[] = []
  let booted = false
  const { act, click, query, until, history } = await mountWorkspace(context, ['/focus'], (url) => {
    if (url.pathname === '/v1/bootstrap') return boot.promise.then(() => Response.json(snapshot))
    if (url.pathname === '/v1/proactive/state' || url.pathname === '/v1/proactive/feeds') {
      if (!booted) preBootstrapCalls.push(url.pathname)
      return Response.json(url.pathname.endsWith('/state') ? emptyProactiveState : { feeds: [], nextBefore: null })
    }
    if (url.pathname === '/v1/schedules') {
      if (!booted) preBootstrapCalls.push(url.pathname)
      return Response.json({ items: [], legacy: [] })
    }
  })
  await until(() => query('[data-testid="focus-view"]')?.textContent?.includes('正在读取在跟的事'))
  assert.equal(history.location.pathname, '/focus')
  assert.equal(query('header h1')?.textContent, '在跟的事')
  assert.equal(query('main h1'), null)
  assert.equal(query('main [role="tablist"]'), null)
  await click('[data-testid="sidebar-schedules-button"]')
  await until(() => query('[data-testid="schedules-view"]')?.textContent?.includes('正在读取定时任务'))
  assert.equal(history.location.pathname, '/schedules')
  assert.equal(query('header h1')?.textContent, '定时任务')

  booted = true
  await act(() => boot.resolve())
  await until(() => query('main')?.textContent?.includes('还没有定时任务'))
  assert.equal(query('[data-testid="sidebar-schedules-button"] span.tabular-nums')?.textContent, '0')
  await act(() => history.back())
  await until(() => query('main')?.textContent?.includes('暂无动态'))
  assert.equal(query('[data-testid="schedules-view"]'), null)
  assert.deepEqual(preBootstrapCalls, [])
})

test('sidebar schedules show shared live counts and attention, and the route reloads independently', async (context) => {
  const at = active.updatedAt
  const schedule: Schedule = {
    id: 'check-1', title: '定期检查状态', kind: 'reminder', messageText: '检查状态', queryPrompt: null,
    reportMode: 'always', originMessageId: MessageId.make('user'), threadId: null, focusId: null,
    timezone: 'UTC', rule: { kind: 'daily', time: '09:00' }, nextFireAt: at,
    status: 'active', version: 1, consecutiveFailures: 0, lastFiredAt: null, lastError: null,
    createdAt: at, updatedAt: at, runs: [],
  }
  const paused: Schedule = { ...schedule, id: 'check-2', title: '暂停的任务', status: 'paused', nextFireAt: null }
  const completed: Schedule = { ...schedule, id: 'check-3', title: '已完成的任务', status: 'completed', nextFireAt: null }
  const failed: Schedule = {
    ...schedule, version: 2, runs: [{
      id: 'run-1', scheduleId: schedule.id, status: 'failed', scheduledAt: at, actualStartedAt: at,
      finishedAt: at, missedCount: 0, deliveredMessageId: null, deliveredThreadId: null,
      tokensUsed: 0, summary: null, error: '读取失败',
    }],
  }
  let items = [schedule, paused, completed]
  let reads = 0
  const workspace = await mountWorkspace(context, ['/'], (url) => {
    if (url.pathname === '/v1/schedules') {
      reads++
      return Response.json({ items, legacy: [] })
    }
  })
  const { act, query, click, until, render, history, client } = workspace
  const routeButton = '[data-testid="sidebar-schedules-button"]'
  const view = '[data-testid="schedules-view"]'
  const badge = () => query(`${routeButton} .tabular-nums`)?.textContent
  const dot = () => query(`${routeButton} [data-schedule-indicator]`)?.dataset.scheduleIndicator
  await until(() => badge() === '2')
  assert.ok(query(`${routeButton} svg.lucide-calendar-clock`))
  assert.equal(query(routeButton)?.previousElementSibling?.getAttribute('data-testid'), 'sidebar-focus-button')
  assert.equal(query(routeButton)?.nextElementSibling?.getAttribute('data-testid'), 'sidebar-library-button')
  assert.equal(dot(), undefined)
  await click('[aria-label="收起侧栏"]')
  assert.equal(badge(), undefined)
  assert.equal(dot(), 'active')

  const api = createApiClient({ getToken: () => 'test-token' })
  async function updateSchedules(next: Schedule[], seq: number) {
    items = next
    await act(() => applySseEvent(client, api, {
      type: 'schedule.updated', entityId: schedule.id, seq: EventSeq.make(seq), version: seq, summary: {}, createdAt: at,
    }))
  }
  await updateSchedules([failed, paused, completed], 9)
  await until(() => dot() === 'warning')
  assert.match(query(routeButton)?.getAttribute('aria-label') ?? '', /2 项未结束，有异常/)
  await click('[aria-label="展开侧栏"]')
  assert.equal(badge(), '2')
  assert.equal(dot(), 'warning')
  const readsBeforeNavigation = reads
  await click(routeButton)
  await until(() => query(view)?.textContent?.includes('定期检查状态'))
  assert.equal(reads, readsBeforeNavigation)
  assert.equal(history.location.pathname, '/schedules')
  assert.equal(query(routeButton)?.getAttribute('aria-current'), 'page')
  assert.equal(query('[data-testid="focus-view"]'), null)
  await act(() => history.back())
  await until(() => query(main))
  assert.equal(query(routeButton)?.getAttribute('aria-current'), null)
  await act(() => history.forward())
  await until(() => query(view))

  await updateSchedules([{ ...failed, status: 'cancelled', nextFireAt: null }, completed], 10)
  await until(() => badge() === '0')
  assert.equal(dot(), undefined)
  await render(['/schedules'])
  await until(() => query(view)?.textContent?.includes('已完成的任务'))
  assert.equal(workspace.history.location.pathname, '/schedules')
  assert.equal(query('header h1')?.textContent, '定时任务')
})

test('cat opens the Focus route without a separate desk modal', async (context) => {
  const { click, query, until, history } = await mountWorkspace(context, ['/'])
  await until(() => query('[data-testid="damiao-canvas-trigger"]'))
  await click('[data-testid="damiao-canvas-trigger"]')
  await until(() => query('[data-testid="focus-view"]'))
  assert.equal(history.location.pathname, '/focus')
  assert.equal(query('[role="dialog"]'), null)
})

test('Focus renders social feed cards, filters loaded sources, expands messages and refreshes affected data', async (context) => {
  const at = active.updatedAt
  const newer = '2026-12-05T00:00:00.000Z'
  let title = '核对发布'
  let latest = '最近的来源消息'
  let stateReads = 0
  const cursors: (string | null)[] = []
  const fresh = new Date(Date.now() - 7 * 60_000).toISOString()
  const longMessage = '一段用于验证折叠的动态内容。'.repeat(22)
  const multiline = '第一行\n第二行\n第三行\n第四行\n第五行'
  const todo = {
    id: 'todo-1', legacyRef: null, title: '明确交办发布', subject: 'release',
    intentKey: 'review', materialKey: 'v1', origin: 'explicit', state: 'open', owner: 'user',
    completion: 'manual', reportRequired: false, dueAt: at, snoozedUntil: null, fadeAt: null,
    closedAt: null, closeReason: null, version: 1, createdAt: at, updatedAt: at,
  }
  const feed = { source: 'source-a', sensorId: 'sensor-a', connectorId: 'connector-a', channelId: null,
    sender: 'Pat', occurredAt: at, expiresAt: newer, baseline: false }
  const firstMore = Promise.withResolvers<Response>()
  const { act, query, until, client } = await mountWorkspace(context, ['/focus'], (url, init) => {
    if (url.pathname === '/v1/proactive/state') {
      assert.equal(init.method, 'GET')
      stateReads++
      return Response.json({
        ...emptyProactiveState,
        todos: [{ ...todo, needsReconfirmation: true }, { ...todo, id: 'todo-2', title: '旧的推断事项', origin: 'inferred', state: 'faded', closedAt: at }],
        focus: { id: 'focus-1', todoId: 'todo-1', subject: 'release', label: title, startedAt: fresh, endedAt: null, version: 1 },
        facts: [{ id: 'fact-1', factKey: 'freeze', summary: '周五封版', impact: 'global', scopeTags: [], deadlineAt: null,
          expiresAt: newer, sourceRef: null, observedAt: at, status: 'active', createdAt: at, updatedAt: at, version: 1 }],
      })
    }
    if (url.pathname === '/v1/proactive/feeds') {
      assert.equal(init.method, 'GET')
      const before = url.searchParams.get('before')
      const firstOlderRequest = before !== null && !cursors.includes(before)
      cursors.push(before)
      if (firstOlderRequest) return firstMore.promise
      return Response.json(before
        ? { feeds: [{ ...feed, seq: 1, id: 'feed-1', content: multiline, source: 'source-c' }], nextBefore: null }
        : { feeds: [
          { ...feed, seq: 3, id: 'feed-3', content: latest, occurredAt: fresh, channelId: 'room-a' },
          { ...feed, seq: 2, id: 'feed-2', content: longMessage, source: 'source-b', sender: '' },
        ], nextBefore: 2 })
    }
  })
  const text = () => query('main')?.textContent ?? ''
  const button = (label: string) => [...query('main')!.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
  const article = (index: number) => query('main')!.querySelectorAll('article')[index]
  const pill = (source: string) => query<HTMLButtonElement>(`[aria-label="按来源筛选"] button[title="${source}"]`)!
  await until(() => text().includes(latest))
  assert.match(query('[aria-label="正在办"]')?.textContent ?? '', /核对发布.*7 分钟前/)
  assert.match(query('main aside')?.textContent ?? '', /待办.*明确交办发布.*明确交办.*旧续跑待重新确认.*截止/)
  const factsCard = [...query('main aside')!.querySelectorAll('section')].find((section) => section.querySelector('h2')?.textContent === '态势')
  assert.equal(factsCard?.querySelector('li')?.textContent, '周五封版全局')
  assert.match(text(), /动态近 48 小时/)
  assert.equal(query('main details'), null)
  assert.equal(article(0)?.querySelector('h3')?.textContent, 'Pat')
  assert.equal(article(0)?.querySelector('header [aria-hidden]')?.textContent, 'P')
  assert.equal(article(0)?.querySelector('time')?.dateTime, fresh)
  assert.match(article(0)?.querySelector('time')?.title ?? '', /\d{2}:\d{2}:\d{2}/)
  assert.equal(article(0)?.querySelector('footer span')?.title, 'room-a')
  assert.equal(article(0)?.querySelector('button'), null)
  assert.equal(article(1)?.querySelector('h3')?.textContent, 'source-b')
  assert.match(article(1)?.querySelector('time')?.textContent ?? '', /\d{1,2}月\d{1,2}日 \d{2}:\d{2}/)
  assert.equal(pill('全部').getAttribute('aria-pressed'), 'true')
  assert.equal(pill('全部').textContent, '全部2')
  assert.equal(pill('source-a').textContent, 'source-a1')
  assert.equal(pill('source-b').textContent, 'source-b1')
  await act(() => pill('source-b').click())
  assert.equal(pill('source-b').getAttribute('aria-pressed'), 'true')
  assert.doesNotMatch(text(), /最近的来源消息/)
  assert.equal(article(1), undefined)
  const toggle = button('展开全文')!
  const body = query('main')!.ownerDocument.getElementById(toggle.getAttribute('aria-controls')!)!
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.ok(body.classList.contains('line-clamp-4'))
  await act(() => toggle.click())
  assert.equal(toggle.textContent, '收起')
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(body.classList.contains('line-clamp-4'), false)
  assert.equal(body.textContent, longMessage)
  await act(() => toggle.click())
  assert.ok(body.classList.contains('line-clamp-4'))
  assert.equal(toggle.textContent, '展开全文')
  await act(() => button('加载更多动态')!.click())
  await until(() => button('正在加载更多动态…')?.disabled)
  await act(() => firstMore.resolve(Response.json({ error: 'Unavailable' }, { status: 503 })))
  await until(() => button('重试加载更多动态'))
  assert.match(query('main [role="alert"]')?.textContent ?? '', /暂时加载不了更多动态/)
  await act(() => button('重试加载更多动态')!.click())
  await until(() => pill('source-c'))
  assert.equal(cursors.filter((cursor) => cursor === '2').length, 2)
  assert.equal(pill('全部').textContent, '全部3')
  assert.doesNotMatch(text(), /第五行/)
  await act(() => pill('source-c').click())
  assert.equal(article(0)?.querySelector('p')?.textContent, multiline)
  assert.ok(button('展开全文'))
  await act(() => pill('全部').click())

  assert.doesNotMatch(text(), /旧的推断事项/)
  await act(() => button('待办历史（1）')!.click())
  assert.match(text(), /旧的推断事项.*推断.*已消融/)

  const api = createApiClient({ getToken: () => 'test-token' })
  const event = { seq: EventSeq.make(12), version: 2, summary: {}, createdAt: at }
  const beforeFocus = cursors.length
  title = '重新核对发布'
  await act(() => applySseEvent(client, api, { ...event, type: 'proactive.changed', entityId: 'focus', summary: { scope: 'focus' } }))
  await until(() => text().includes(title))
  assert.equal(cursors.length, beforeFocus)
  const beforeFeed = stateReads
  latest = '同步后的来源消息'
  await act(() => applySseEvent(client, api, { ...event, type: 'connectors.synced', entityId: 'source-a' }))
  await until(() => text().includes(latest))
  assert.equal(stateReads, beforeFeed)
})

test('Focus expands only visibly clipped feed cards after layout, with a fallback before layout', async (context) => {
  const ascii = 'A sample message that fits at desktop widths. '.repeat(6).trimEnd()
  const fourLines = 'one\ntwo\nthree\nfour\n'
  const at = active.updatedAt
  const feed = { source: 'source-a', sensorId: null, connectorId: null, channelId: null,
    occurredAt: at, expiresAt: at, baseline: false }
  const observers = new Map<Element, () => void>()
  let overflow = 0
  const { act, query, until } = await mountWorkspace(context, ['/focus'], (url) => {
    if (url.pathname === '/v1/proactive/state') return Response.json(emptyProactiveState)
    if (url.pathname === '/v1/proactive/feeds') return Response.json({
      feeds: [
        { ...feed, seq: 2, id: 'measured', sender: 'Measured', content: ascii },
        { ...feed, seq: 1, id: 'unlaid', sender: 'Unlaid', content: fourLines },
      ],
      nextBefore: null,
    })
  }, true, ({ window }) => {
    Object.defineProperties(window.HTMLParagraphElement.prototype, {
      clientHeight: { get(this: HTMLParagraphElement) { return this.textContent === ascii ? 96 : 0 } },
      scrollHeight: { get(this: HTMLParagraphElement) { return this.textContent === ascii ? 96 + overflow : 0 } },
    })
    globalThis.ResizeObserver = class {
      private readonly callback: () => void
      private target?: Element
      constructor(callback: () => void) { this.callback = callback }
      observe(target: Element) { this.target = target; observers.set(target, this.callback) }
      unobserve(target: Element) { observers.delete(target) }
      disconnect() { if (this.target) this.unobserve(this.target) }
    } as typeof ResizeObserver
  })

  await until(() => query('main article:nth-child(2) p'))
  const measured = query('main article:first-child')!
  const body = measured.querySelector('p')!
  assert.equal(measured.querySelector('button'), null)
  assert.equal(query('main article:nth-child(2) button'), null)

  for (const [pixels, toggleLabel] of [[1, undefined], [2, '展开全文'], [0, undefined]] as const) {
    await act(() => {
      overflow = pixels
      observers.get(body)!()
    })
    assert.equal(measured.querySelector('button')?.textContent, toggleLabel)
  }
})

test('Focus todo history keeps verified completion undo retryable', async (context) => {
  const at = active.updatedAt
  let todo = {
    id: 'todo-verified', legacyRef: null, title: '已核实的待办', subject: 'release',
    intentKey: 'review', materialKey: 'v1', origin: 'inferred', state: 'done', owner: 'assistant',
    completion: 'verified', reportRequired: false, dueAt: null, snoozedUntil: null, fadeAt: null,
    closedAt: at as string | null, closeReason: 'verified' as string | null, version: 1, createdAt: at, updatedAt: at,
    undoUntil: new Date(Date.now() + 60_000).toISOString(),
  }
  const updates: unknown[] = []
  const { act, query, until } = await mountWorkspace(context, ['/focus'], (url, init) => {
    if (url.pathname === '/v1/proactive/state') return Response.json({ ...emptyProactiveState, todos: [todo] })
    if (url.pathname === '/v1/proactive/feeds') return Response.json({ feeds: [], nextBefore: null })
    if (url.pathname === '/v1/proactive/todos/todo-verified' && init.method === 'PATCH') {
      updates.push(JSON.parse(String(init.body)))
      if (updates.length === 1) return Response.json({ error: 'Conflict' }, { status: 409 })
      todo = { ...todo, state: 'open', closedAt: null, closeReason: null, version: 2 }
      return Response.json(todo)
    }
  })
  const button = (label: string) => [...query('main aside')!.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
  await until(() => query('main [aria-label="0 项开放待办"]'))
  assert.equal(query('main aside')?.querySelectorAll('section').length, 1)
  assert.doesNotMatch(query('main aside')?.textContent ?? '', /态势/)
  assert.equal(button('撤销自动结案'), undefined)
  await act(() => button('待办历史（1）')!.click())
  await act(() => button('撤销自动结案')!.click())
  await until(() => button('撤销自动结案')?.disabled === false && query('main aside [role="alert"]'))
  assert.match(query('main aside [role="alert"]')?.textContent ?? '', /未能撤销自动结案/)
  await act(() => button('撤销自动结案')!.click())
  await until(() => query('main [aria-label="1 项开放待办"]'))
  assert.equal(button('撤销自动结案'), undefined)
  assert.deepEqual(updates, [{ version: 1, undoVerified: true }, { version: 1, undoVerified: true }])
})

test('Focus todo history displays review notes and restores a faded manual todo', async (context) => {
  const at = active.updatedAt
  let todo = {
    id: 'todo-faded', legacyRef: null, title: '淡出的待办', subject: 'review',
    intentKey: 'todo', materialKey: 'initial', origin: 'explicit', state: 'faded', owner: 'user',
    completion: 'manual', reportRequired: false, dueAt: null, snoozedUntil: null, fadeAt: null,
    closedAt: at as string | null, closeReason: 'reviewed' as string | null, version: 3, createdAt: at, updatedAt: at,
    reviewNote: '旧计划已替换。',
  }
  const updates: unknown[] = []
  const { act, query, until } = await mountWorkspace(context, ['/focus'], (url, init) => {
    if (url.pathname === '/v1/proactive/state') return Response.json({ ...emptyProactiveState, todos: [todo] })
    if (url.pathname === '/v1/proactive/feeds') return Response.json({ feeds: [], nextBefore: null })
    if (url.pathname === '/v1/proactive/todos/todo-faded' && init.method === 'PATCH') {
      updates.push(JSON.parse(String(init.body)))
      todo = { ...todo, state: 'open', closedAt: null, closeReason: null, version: 4 }
      return Response.json(todo)
    }
  })
  const button = (label: string) => [...query('main aside')!.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
  await until(() => button('待办历史（1）'))
  await act(() => button('待办历史（1）')!.click())
  assert.match(query('main aside')?.textContent ?? '', /核查：旧计划已替换。/)
  await act(() => button('重新打开')!.click())
  await until(() => query('main [aria-label="1 项开放待办"]'))
  assert.deepEqual(updates, [{ version: 3, state: 'open' }])
})

test('Focus todo 回原消息 resolves the message id and reuses the main timeline anchor', async (context) => {
  const at = active.updatedAt
  const originId = MessageId.make('origin-anchor')
  const origin: Message = {
    id: originId, seq: EventSeq.make(90), threadId: null, role: 'assistant',
    content: '当初交代这件事的消息', refs: [], version: 1, createdAt: at,
  }
  const todo = {
    id: 'todo-origin', legacyRef: null, title: '回看最初交代', subject: 'origin',
    intentKey: 'todo', materialKey: 'initial', origin: 'explicit', state: 'open', owner: 'assistant',
    completion: 'manual', reportRequired: false, dueAt: null, snoozedUntil: null, fadeAt: null,
    closedAt: null, closeReason: null, version: 1, createdAt: at, updatedAt: at, originMessageId: originId,
  }
  const messageCalls: string[] = []
  const centered: string[] = []
  const pulsed: string[] = []
  const page = () => Response.json({ messages: [origin], nextBefore: null, nextAfter: null })
  const { act, query, until, history } = await mountWorkspace(context, ['/focus'], (url) => {
    if (url.pathname === '/v1/proactive/state') return Response.json({ ...emptyProactiveState, todos: [todo] })
    if (url.pathname === '/v1/proactive/feeds') return Response.json({ feeds: [], nextBefore: null })
    if (url.pathname === '/v1/messages' && (url.searchParams.has('aroundMessageId') || url.searchParams.has('aroundSeq'))) {
      messageCalls.push(url.search)
      return page()
    }
  }, true, ({ window, setDesktop }) => {
    setDesktop(true)
    window.HTMLElement.prototype.scrollIntoView = function (options) {
      if (typeof options === 'object' && options.block === 'center') centered.push(this.id)
    }
    window.HTMLElement.prototype.animate = function () {
      pulsed.push(this.id)
      return { cancel() {} } as Animation
    }
  })
  await until(() => query('main aside')?.textContent?.includes('回看最初交代'))
  await act(async () => {
    focusTodoButton(query('main aside')!, '回看最初交代', '回原消息').click()
  })
  await until(() => history.location.href === '/?aroundSeq=90' && query(`#message-${originId}`))
  const lookup = messageCalls.find((search) => new URLSearchParams(search).get('aroundMessageId') === originId)
  assert.ok(lookup)
  assert.equal(new URLSearchParams(lookup).get('limit'), '1')
  assert.ok(messageCalls.some((search) => new URLSearchParams(search).get('aroundSeq') === '90'))
  assert.deepEqual(centered, [`message-${originId}`])
  assert.deepEqual(pulsed, [`message-${originId}`])
  assert.ok(query('[data-testid="message-item-origin-anchor"]'))
  assert.equal(query('[data-testid="focus-view"]'), null)
})

test('Focus todo 回原消息 shows the API notice when the origin message is missing', async (context) => {
  const at = active.updatedAt
  const originId = MessageId.make('missing-origin')
  const todo = {
    id: 'todo-missing-origin', legacyRef: null, title: '原消息已不存在', subject: 'missing',
    intentKey: 'todo', materialKey: 'initial', origin: 'explicit', state: 'open', owner: 'assistant',
    completion: 'manual', reportRequired: false, dueAt: null, snoozedUntil: null, fadeAt: null,
    closedAt: null, closeReason: null, version: 1, createdAt: at, updatedAt: at, originMessageId: originId,
  }
  const calls: string[] = []
  const { act, query, until, history } = await mountWorkspace(context, ['/focus'], (url) => {
    if (url.pathname === '/v1/proactive/state') return Response.json({ ...emptyProactiveState, todos: [todo] })
    if (url.pathname === '/v1/proactive/feeds') return Response.json({ feeds: [], nextBefore: null })
    if (url.pathname === '/v1/messages' && url.searchParams.has('aroundMessageId')) {
      calls.push(url.search)
      return Response.json({ error: '未找到原消息' }, { status: 404 })
    }
  })
  await until(() => query('main aside')?.textContent?.includes('原消息已不存在'))
  await act(async () => { focusTodoButton(query('main aside')!, '原消息已不存在', '回原消息').click() })
  await until(() => query('.damiao-workspace-notice')?.textContent?.includes('未找到原消息') === true)
  assert.equal(history.location.href, '/focus')
  assert.equal(new URLSearchParams(calls[0]!).get('limit'), '1')
  assert.equal(query(`#message-${originId}`), null)
})

test('Focus todo 回原消息 ignores a slow response after a newer jump starts', async (context) => {
  const at = active.updatedAt
  const originA = MessageId.make('origin-a')
  const originB = MessageId.make('origin-b')
  const messageA: Message = {
    id: originA, seq: EventSeq.make(10), threadId: null, role: 'assistant',
    content: '第一条原消息', refs: [], version: 1, createdAt: at,
  }
  const messageB: Message = {
    id: originB, seq: EventSeq.make(20), threadId: null, role: 'assistant',
    content: '第二条原消息', refs: [], version: 1, createdAt: at,
  }
  const todo = (id: string, title: string, originMessageId: MessageId) => ({
    id, legacyRef: null, title, subject: id, intentKey: 'todo', materialKey: 'initial',
    origin: 'explicit', state: 'open', owner: 'assistant', completion: 'manual', reportRequired: false,
    dueAt: null, snoozedUntil: null, fadeAt: null, closedAt: null, closeReason: null, version: 1,
    createdAt: at, updatedAt: at, originMessageId,
  })
  const slowA = Promise.withResolvers<Response>()
  let firstSignal: AbortSignal | undefined
  const aborted: string[] = []
  const { act, query, until, history } = await mountWorkspace(context, ['/focus'], (url, init) => {
    if (url.pathname === '/v1/proactive/state') {
      return Response.json({
        ...emptyProactiveState,
        todos: [todo('todo-a', '先看第一条', originA), todo('todo-b', '再看第二条', originB)],
      })
    }
    if (url.pathname === '/v1/proactive/feeds') return Response.json({ feeds: [], nextBefore: null })
    if (url.pathname === '/v1/messages') {
      if (url.searchParams.get('aroundMessageId') === originA) {
        firstSignal = init.signal ?? undefined
        firstSignal?.addEventListener('abort', () => aborted.push('first'), { once: true })
        return slowA.promise
      }
      if (url.searchParams.get('aroundMessageId') === originB || url.searchParams.get('aroundSeq') === '20') {
        return Response.json({ messages: [messageB], nextBefore: null, nextAfter: null })
      }
    }
  })
  await until(() => query('main aside')?.textContent?.includes('先看第一条'))
  await act(async () => { focusTodoButton(query('main aside')!, '先看第一条', '回原消息').click() })
  await until(() => firstSignal !== undefined)
  await act(async () => { focusTodoButton(query('main aside')!, '再看第二条', '回原消息').click() })
  await until(() => aborted.includes('first') && history.location.href === '/?aroundSeq=20'
    && Boolean(query(`#message-${originB}`)))
  await act(async () => {
    slowA.resolve(Response.json({ messages: [messageA], nextBefore: null, nextAfter: null }))
    await delay(20)
  })
  assert.equal(history.location.href, '/?aroundSeq=20')
  assert.ok(query(`#message-${originB}`))
  assert.equal(query(`#message-${originA}`), null)
})

test('Focus todo 回原消息 cancels an in-flight jump after leaving the page', async (context) => {
  const at = active.updatedAt
  const originId = MessageId.make('origin-leave')
  const todo = {
    id: 'todo-leave', legacyRef: null, title: '切页前的待办', subject: 'leave',
    intentKey: 'todo', materialKey: 'initial', origin: 'explicit', state: 'open', owner: 'assistant',
    completion: 'manual', reportRequired: false, dueAt: null, snoozedUntil: null, fadeAt: null,
    closedAt: null, closeReason: null, version: 1, createdAt: at, updatedAt: at, originMessageId: originId,
  }
  const slow = Promise.withResolvers<Response>()
  let signal: AbortSignal | undefined
  const aborted: string[] = []
  const { act, click, query, until, history } = await mountWorkspace(context, ['/focus'], (url, init) => {
    if (url.pathname === '/v1/proactive/state') return Response.json({ ...emptyProactiveState, todos: [todo] })
    if (url.pathname === '/v1/proactive/feeds') return Response.json({ feeds: [], nextBefore: null })
    if (url.pathname === '/v1/messages' && url.searchParams.has('aroundMessageId')) {
      signal = init.signal ?? undefined
      signal?.addEventListener('abort', () => aborted.push('jump'), { once: true })
      return slow.promise
    }
  })
  await until(() => query('main aside')?.textContent?.includes('切页前的待办'))
  await act(async () => { focusTodoButton(query('main aside')!, '切页前的待办', '回原消息').click() })
  await until(() => signal !== undefined)
  await click('[data-testid="sidebar-schedules-button"]')
  await until(() => history.location.href === '/schedules' && aborted.includes('jump'))
  await act(async () => {
    slow.resolve(Response.json({ error: '过时错误' }, { status: 404 }))
    await delay(20)
  })
  assert.equal(history.location.href, '/schedules')
  assert.equal(query('.damiao-workspace-notice')?.textContent?.includes('过时错误') ?? false, false)
})

test('unfocused sidechat reload preserves read cursor until focus and keeps main unread intact', async (context) => {
  const readKey = 'damiao.conversation-read.v1'
  const mainMessage: Message = {
    id: MessageId.make('message-main-unread'), seq: EventSeq.make(5), threadId: null,
    role: 'assistant', content: '主对话新回复', refs: [], version: 1, createdAt: active.updatedAt,
  }
  const bootSnapshot: Bootstrap = { ...snapshot, messages: [mainMessage] }
  const workspace = await mountWorkspace(context, [activePath], (url) => {
    if (url.pathname === '/v1/bootstrap') return Response.json(bootSnapshot)
  }, true, ({ window, setFocused }) => {
    setFocused(false)
    window.localStorage.setItem(
      readKey,
      JSON.stringify({ baseline: 1, read: { main: 2, [`thread:${active.id}`]: 2 } }),
    )
  })

  const { window, act, query, until, setFocused, render } = workspace
  await until(() => query('[data-testid="thread-panel"]')?.textContent?.includes('活跃旁聊里的历史回复'))
  await until(() => query('[data-unread="dot"]'))
  assert.deepEqual(JSON.parse(window.localStorage.getItem(readKey)!).read, { main: 2, [`thread:${active.id}`]: 2 })

  await act(() => setFocused(true))
  await until(() => JSON.parse(window.localStorage.getItem(readKey)!).read[`thread:${active.id}`] === 8)
  assert.equal(JSON.parse(window.localStorage.getItem(readKey)!).read.main, 2)

  window.localStorage.setItem(readKey, JSON.stringify({ baseline: 1, read: { main: 2, [`thread:${active.id}`]: 2 } }))
  await render([activePath])
  await until(() => JSON.parse(window.localStorage.getItem(readKey)!).read[`thread:${active.id}`] === 8)
  assert.equal(JSON.parse(window.localStorage.getItem(readKey)!).read.main, 2)
})

test('/apps/$appId waits for bootstrap and clears meta during cursor-expired resync', async (context) => {
  const boot1 = Promise.withResolvers<void>()
  const boot2 = Promise.withResolvers<void>()
  const triggerExpired = Promise.withResolvers<void>()
  let phase: 'initial' | 'resync' = 'initial'
  let initialBootRequested = false
  let resyncBootRequested = false
  let expiredOnce = false
  let uiCallsBeforeBoot1 = 0
  const { act, client, query, until, history } = await mountWorkspace(context, ['/apps/radar'], (url) => {
    if (url.pathname === '/v1/bootstrap') {
      if (phase === 'initial') {
        initialBootRequested = true
        return boot1.promise.then(() => Response.json(snapshot))
      }
      resyncBootRequested = true
      return boot2.promise.then(() => Response.json(snapshot))
    }
    if (url.pathname === '/v1/apps/radar/ui' && phase === 'initial' && !client.getQueryData(queryKeys.meta)) {
      uiCallsBeforeBoot1 += 1
    }
    if (url.pathname === '/v1/events/stream' && !expiredOnce) {
      return triggerExpired.promise.then(() => {
        expiredOnce = true
        phase = 'resync'
        return Response.json({ error: 'Cursor expired' }, { status: 409 })
      })
    }
  })

  await until(() => initialBootRequested && query('main')?.textContent?.includes('正在加载小应用'))
  assert.equal(history.location.pathname, '/apps/radar')
  assert.equal(query('[data-testid="mini-app-host"]'), null)
  assert.equal(uiCallsBeforeBoot1, 0)

  await act(() => boot1.resolve())
  await until(() => query('[data-testid="mini-app-host"] iframe'))
  assert.ok(client.getQueryData(queryKeys.meta))

  await act(() => triggerExpired.resolve())
  await until(() => resyncBootRequested)
  assert.equal(client.getQueryData(queryKeys.meta), undefined)
  await until(() => query('main')?.textContent?.includes('正在加载小应用'))
  assert.equal(query('[data-testid="mini-app-host"]'), null)

  await act(() => boot2.resolve())
  await until(() => query('[data-testid="mini-app-host"] iframe'))
  assert.equal(history.location.pathname, '/apps/radar')
})

test('the Focus route pauses proactive queries throughout a cursor-expired resync', async (context) => {
  const boot1 = Promise.withResolvers<void>()
  const boot2 = Promise.withResolvers<void>()
  const expired = Promise.withResolvers<void>()
  let resync = false
  let resyncBootRequested = false
  let stateCalls = 0
  const { act, query, until, client } = await mountWorkspace(context, ['/focus'], (url) => {
    if (url.pathname === '/v1/bootstrap') {
      if (!resync) return boot1.promise.then(() => Response.json(snapshot))
      resyncBootRequested = true
      return boot2.promise.then(() => Response.json(snapshot))
    }
    if (url.pathname === '/v1/events/stream' && !resync) {
      return expired.promise.then(() => {
        resync = true
        return Response.json({ error: 'Cursor expired' }, { status: 409 })
      })
    }
    if (url.pathname === '/v1/proactive/state') {
      stateCalls++
      return Response.json(emptyProactiveState)
    }
    if (url.pathname === '/v1/proactive/feeds') return Response.json({ feeds: [], nextBefore: null })
  })
  const text = () => query('[data-testid="focus-view"]')?.textContent
  await until(() => text()?.includes('正在读取在跟的事'))
  await act(() => client.invalidateQueries({ queryKey: queryKeys.proactive }))
  assert.equal(stateCalls, 0)
  await act(() => boot1.resolve())
  await until(() => stateCalls > 0 && text()?.includes('当前没有待办'))
  const beforeResync = stateCalls
  await act(() => expired.resolve())
  await until(() => resyncBootRequested)
  assert.equal(client.getQueryData(queryKeys.meta), undefined)
  assert.doesNotMatch(text() ?? '', /当前没有待办/)
  assert.match(text() ?? '', /正在读取在跟的事/)
  await act(() => client.invalidateQueries({ queryKey: queryKeys.proactive }))
  assert.equal(stateCalls, beforeResync)
  await act(() => boot2.resolve())
  await until(() => stateCalls > beforeResync && text()?.includes('当前没有待办'))
})

test('a stream 401 disables proactive queries until reauthentication', async (context) => {
  const unauthorized = Promise.withResolvers<void>()
  let expired = false
  let stateCalls = 0
  const { act, query, click, until, window, client } = await mountWorkspace(context, ['/focus'], (url) => {
    if (url.pathname === '/v1/events/stream' && !expired) {
      return unauthorized.promise.then(() => {
        expired = true
        return Response.json({ error: 'Unauthorized' }, { status: 401 })
      })
    }
    if (url.pathname === '/v1/proactive/state') {
      stateCalls++
      return Response.json(emptyProactiveState)
    }
    if (url.pathname === '/v1/proactive/feeds') return Response.json({ feeds: [], nextBefore: null })
  })
  await until(() => stateCalls > 0)
  const beforeReset = stateCalls
  await act(() => unauthorized.resolve())
  await until(() => query('#daemon-token-input'))
  assert.equal(window.localStorage.getItem(tokenKey), null)
  assert.equal(client.getQueryData(queryKeys.proactiveState), undefined)
  assert.equal(stateCalls, beforeReset)
  await act(() => {
    const input = query<HTMLInputElement>('#daemon-token-input')!
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'replacement-token')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await click('form button[type="submit"]')
  await until(() => stateCalls > beforeReset)
  await until(() => query('#focus-feeds-title')?.textContent === '动态')
})

function capabilityWorkspace(categories: readonly CapabilitySuggestionRef['category'][]) {
  const replies = categories.map((category, index): Message => {
    const ref: CapabilitySuggestionRef = {
      kind: 'capability_suggestion', category, targetTab: category, reasonSummary: 'Example task needs setup.',
    }
    return {
      id: MessageId.make(`suggestion-${index}`), seq: EventSeq.make(index + 1), threadId: null, role: 'assistant',
      content: `Example reply ${index}`, createdAt: active.updatedAt, version: 1, refs: [ref],
    }
  })
  const onboarding: OnboardingBootstrapSummary = {
    status: 'skipped', stateVersion: 1, claimId: null, messageId: null, messageSeq: null, error: null, mainTurnCount: 1,
    railSteps: { brainConnected: true, personaConfigured: false, orchestrationConfigured: false, railDismissed: false },
    declinedCapabilities: [], capabilitySuggestionsEnabled: true,
  }
  const effectiveBrainModel = {
    ...unconfigured, provider: 'example', modelId: 'example-model', source: 'configured' as const,
    modelReady: true, authStatus: 'ready' as const, hasAnyConfiguredProvider: true,
  }
  return { replies, onboarding, effectiveBrainModel }
}

test('inline capability cards yield the rail, route to settings, and hide only on confirmed declines', async (context) => {
  const { replies, effectiveBrainModel, onboarding: initial } = capabilityWorkspace(['connectors', 'herdr', 'skills', 'sensors', 'sensors'])
  let onboarding = initial
  const declinedRequests: unknown[] = []
  const workspace = await mountWorkspace(context, ['/'], (url, init) => {
    if (url.pathname === '/v1/bootstrap') return Response.json({ ...snapshot, onboarding, effectiveBrainModel, messages: replies })
    if (url.pathname === '/v1/messages') return Response.json({ messages: replies, nextBefore: null })
    if (url.pathname === '/v1/onboarding/decline') {
      declinedRequests.push(JSON.parse(String(init.body)))
      if (declinedRequests.length === 1) return Response.json({ error: 'Example save failure.' }, { status: 503 })
      const { capabilitySuggestionsEnabled: _enabled, ...summary } = onboarding
      const next = { ...summary, stateVersion: 2, declinedCapabilities: ['sensors'] as const }
      onboarding = { ...onboarding, ...next }
      return Response.json(next)
    }
  })
  const { query, until, act, click, render, window } = workspace
  const rail = '[data-testid="onboarding-rail"]'
  const cardSelector = '[data-testid="capability-suggestion"]'
  const card = (i: number) => query(`#message-${replies[i]!.id} ${cardSelector}`)
  const actOnCard = (i: number, label: string) => act(() => buttonWithText(card(i)!, label).click())
  await until(() => card(4))
  assert.equal(card(4)?.previousElementSibling?.getAttribute('data-testid'), `assistant-reply-body-${replies[4]!.id}`)
  assert.ok(!query(rail), 'The visible card should make the rail yield')
  await actOnCard(4, '本次略过')
  assert.ok(!card(4), 'Skipping should hide only the selected card')
  assert.ok(card(3))
  assert.ok(query(rail))
  assert.deepEqual(declinedRequests, [])

  for (const [index, tab] of [[0, 'connectors'], [1, 'herdr'], [2, 'skills'], [3, 'sensors']] as const) {
    await actOnCard(index, '去设置')
    await until(() => query(`[data-testid="settings-tab-${tab}"]`)?.getAttribute('aria-selected') === 'true')
    await click('[role="dialog"] button[aria-label="关闭"]')
    await until(() => !query('[role="dialog"]'))
    assert.ok(!card(index), `The ${tab} card should close on navigation`)
  }
  assert.deepEqual(declinedRequests, [])

  await render(['/'])
  await until(() => card(4))
  await actOnCard(4, '不再建议此类')
  await until(() => card(4)?.querySelector('[role="alert"]')?.textContent?.includes('Example save failure'))
  assert.ok(!query(rail), 'A rejected request should not release the rail')
  await actOnCard(4, '不再建议此类')
  await until(() => !card(4) && !card(3) && query(rail))
  assert.deepEqual(declinedRequests, [{ capability: 'sensors' }, { capability: 'sensors' }])

  const api = createApiClient({ getToken: () => 'test-token' })
  const { capabilitySuggestionsEnabled: _enabled, ...summary } = onboarding
  const updated = { ...summary, stateVersion: 3, declinedCapabilities: ['connectors', 'sensors'] as const }
  await act(() => applySseEvent(workspace.client, api, {
    type: 'onboarding.updated', entityId: 'onboarding', seq: EventSeq.make(9), version: 3, summary: updated, createdAt: active.updatedAt,
  }))
  await until(() => !card(0))
  onboarding = { ...onboarding, ...updated }
  await render(['/'])
  await until(() => card(2))
  assert.ok(!card(0) && !card(4), 'Declined cards should stay hidden after loading persisted replies')

  onboarding = { ...onboarding, capabilitySuggestionsEnabled: false }
  await render(['/'])
  await until(() => query(`#message-${replies[4]!.id}`))
  assert.equal(window.document.querySelectorAll(cardSelector).length, 0)
})

for (const enabledAfterReconnect of [true, false]) {
  test(`the cached suggestion keeps the rail hidden until reconnect confirms enabled=${enabledAfterReconnect}`, async (context) => {
    const { replies, onboarding, effectiveBrainModel } = capabilityWorkspace(['sensors'])
    const allowReconnect = Promise.withResolvers<void>()
    const allowRefresh = Promise.withResolvers<void>()
    let streamAttempts = 0
    let disconnect!: () => void
    let refreshing = false
    const { act, query, until, window } = await mountWorkspace(context, ['/'], (url, init) => {
      if (url.pathname === '/v1/bootstrap') {
        const initial = { ...snapshot, onboarding, effectiveBrainModel, messages: replies }
        if (url.searchParams.get('limit') !== '1') return Response.json(initial)
        refreshing = true
        return allowRefresh.promise.then(() => Response.json({
          ...initial, onboarding: { ...onboarding, capabilitySuggestionsEnabled: enabledAfterReconnect },
        }))
      }
      if (url.pathname === '/v1/messages') return Response.json({ messages: replies, nextBefore: null })
      if (url.pathname === '/v1/events/stream') {
        if (++streamAttempts > 1) return allowReconnect.promise.then(() => new Response(new ReadableStream({
          start(controller) { init.signal?.addEventListener('abort', () => controller.close(), { once: true }) },
        }), { headers: { 'Content-Type': 'text/event-stream' } }))
        return new Response(new ReadableStream({
          start(controller) { disconnect = () => controller.close() },
        }), { headers: { 'Content-Type': 'text/event-stream' } })
      }
    })
    const card = () => query('[data-testid="capability-suggestion"]')
    const rail = () => query('[data-testid="onboarding-rail"]')
    await until(card)
    assert.equal(rail(), null)
    await act(() => disconnect())
    await until(() => window.document.body.textContent?.includes('连接中断，自动重连中') && !card())
    assert.equal(rail(), null, 'The disconnected state must not show the rail')
    await act(() => buttonWithText(query('header')!, '重试').click())
    await until(() => streamAttempts === 2)
    assert.equal(rail(), null, 'The pending SSE connection must not show the rail')
    await act(() => allowReconnect.resolve())
    await until(() => refreshing && !window.document.body.textContent?.includes('连接中断，自动重连中'))
    assert.equal(card(), null, 'The suggestion stays suspended until the flag is refreshed')
    assert.equal(rail(), null, 'Reopening the stream must not release the rail before the snapshot')
    await act(() => allowRefresh.resolve())
    if (enabledAfterReconnect) {
      await until(card)
      assert.equal(rail(), null)
    } else {
      await until(rail)
      assert.equal(card(), null)
    }
  })
}

test('replacing the token clears hidden, failed and pending capability suggestions from the prior workspace', async (context) => {
  const { replies, onboarding, effectiveBrainModel } = capabilityWorkspace(['connectors', 'skills', 'sensors'])
  const lateDecline = Promise.withResolvers<Response>()
  let replacementBootstraps = 0
  let declineRequests = 0
  const { act, query, until, window, click, client } = await mountWorkspace(context, ['/'], (url, init) => {
    if (url.pathname === '/v1/bootstrap') {
      if (new Headers(init.headers).get('Authorization') === 'Bearer replacement-token') replacementBootstraps++
      return Response.json({ ...snapshot, onboarding, effectiveBrainModel, messages: replies })
    }
    if (url.pathname === '/v1/messages') return Response.json({ messages: replies, nextBefore: null })
    if (url.pathname === '/v1/onboarding/decline') {
      if (++declineRequests === 1) return Response.json({ error: 'Example save failure.' }, { status: 503 })
      return lateDecline.promise
    }
  })
  const card = (i: number) => query(`#message-${replies[i]!.id} [data-testid="capability-suggestion"]`)
  const actOnCard = (i: number, label: string) => act(() => buttonWithText(card(i)!, label).click())
  await until(() => card(2))
  await actOnCard(0, '本次略过')
  assert.equal(card(0), null)
  await actOnCard(1, '不再建议此类')
  await until(() => card(1)?.querySelector('[role="alert"]'))
  await actOnCard(2, '不再建议此类')
  await until(() => declineRequests === 2 && card(2)?.textContent?.includes('正在记录…'))
  const pending = client.getMutationCache().getAll().find(({ state }) => state.status === 'pending')
  assert.ok(pending)

  await click('[data-testid="sidebar-settings-button"]')
  await until(() => query('#settings-daemon-token'))
  await act(() => {
    const input = query<HTMLInputElement>('#settings-daemon-token')!
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'replacement-token')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await click('#settings-daemon-token ~ button[type="submit"]')
  await until(() => replacementBootstraps > 0 && card(2))
  assert.ok(card(0), 'The new workspace may reuse a previously hidden message ID')
  assert.equal(card(1)?.querySelector('[role="alert"]'), null)
  assert.equal(buttonWithText(card(2)!, '不再建议此类').disabled, false)

  const { capabilitySuggestionsEnabled: _enabled, ...summary } = onboarding
  await act(() => lateDecline.resolve(Response.json({ ...summary, stateVersion: 2, declinedCapabilities: ['sensors'] })))
  await until(() => pending.state.status === 'success')
  assert.ok(card(2), 'The previous workspace must not hide a card in the replacement workspace')
})

test('secondary empty states link back without sending or replacing an existing main draft', async (context) => {
  let sent = 0
  const workspace = await mountWorkspace(context, ['/focus'], (url, init) => {
    if (url.pathname === '/v1/proactive/state') return Response.json(emptyProactiveState)
    if (url.pathname === '/v1/proactive/feeds') return Response.json({ feeds: [], nextBefore: null })
    if (url.pathname === '/v1/schedules') return Response.json({ items: [], legacy: [] })
    if (url.pathname === '/v1/assets') return Response.json({ items: [], total: 0, rootDir: '/tmp/example' })
    if (url.pathname === '/v1/threads' && url.searchParams.get('status') === 'closed') return Response.json([archived])
    if (url.pathname === `/v1${activePath}` || url.pathname === `/v1${archivePath}`) {
      return Response.json({ thread: url.pathname.endsWith(active.id) ? active : archived, messages: [], nextBefore: null })
    }
    if (url.pathname === '/v1/messages' && init.method === 'POST') sent++
  })
  const { act, query, click, until, render, window } = workspace
  const action = async (label: string) => {
    await until(() => [...query('main')!.querySelectorAll('button')].some(({ textContent }) => textContent?.trim() === label))
    await act(() => buttonWithText(query('main')!, label).click())
  }
  const draft = () => query<HTMLTextAreaElement>('#main-composer-input')?.value
  const edit = (selector: string, value: string, prototype: object) => act(() => {
    const element = query(selector)!
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value)
    element.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await action('去设置开启感知')
  await until(() => query('[data-testid="settings-tab-sensors"]')?.getAttribute('aria-selected') === 'true')
  await click('[role="dialog"] button[aria-label="关闭"]')
  await action('去主对话记一件正在跟的事')
  await until(() => workspace.history.location.pathname === '/' && draft() === '帮我记下一件正在跟的事：')

  await click('[data-testid="sidebar-schedules-button"]')
  await action('回主对话设一个提醒')
  await until(() => draft() === '帮我记下一件正在跟的事：')
  await edit('#main-composer-input', '', window.HTMLTextAreaElement.prototype)
  await click('[data-testid="sidebar-schedules-button"]')
  await action('回主对话设一个提醒')
  await until(() => draft() === '请提醒我：')

  await edit('#main-composer-input', '', window.HTMLTextAreaElement.prototype)
  await click('[data-testid="sidebar-library-button"]')
  const search = '[data-testid="library-search-input"]'
  await until(() => query('[data-testid="library-empty"]'))
  await edit(search, 'unmatched', window.HTMLInputElement.prototype)
  await until(() => query('[data-testid="library-empty"]')?.textContent?.includes('没有匹配'))
  assert.doesNotMatch(query('[data-testid="library-empty"]')!.textContent!, /回主对话生成/u)
  await edit(search, '', window.HTMLInputElement.prototype)
  await action('回主对话生成第一份产出')
  await until(() => draft() === '请帮我生成一份可保存到资料库的产出，主题是：')

  await render([activePath])
  const returnLink = '[data-testid="thread-panel"] a[href="/"]'
  await until(() => query(returnLink)?.textContent === '返回主对话')
  await click(returnLink)
  await until(() => workspace.history.location.pathname === '/' && draft()?.startsWith('请帮我生成'))
  await render([archivePath])
  await until(() => query('[data-testid="thread-panel"]')?.textContent?.includes('该归档旁聊暂无历史消息'))
  assert.ok(!query(returnLink), 'The archived empty state should not show the return link')
  assert.equal(sent, 0)
})

test('sidechat, focus, and mini-app navigation use history and reload the split view', async (context) => {
  const workspace = await mountWorkspace(context, [activePath])
  const { query, click, act, until, render, history } = workspace
  const focus = '[data-testid="focus-view"]'
  const app = '[data-testid="mini-app-host"]'
  const thread = '[data-testid="thread-panel"]'
  await until(() => query(thread))
  await click('[data-testid="sidebar-focus-button"]')
  await until(() => query(focus))
  assert.equal(history.location.pathname, '/focus')
  await click('button[title="盯盘"]')
  await until(() => query(`${app} iframe`))
  assert.equal(history.location.href, '/apps/radar')
  assert.equal(query(main), null)
  await click('[aria-label="分屏对话"]')
  await until(() => query(main))
  assert.equal(history.location.href, '/apps/radar?split=1')
  await click('button[title="笔记"]')
  await until(() => query('header h1')?.textContent === '笔记')
  assert.equal(history.location.href, '/apps/notes?split=1')

  await act(() => history.back())
  await until(() => query('header h1')?.textContent === '盯盘')
  assert.equal(history.location.href, '/apps/radar?split=1')
  await act(() => history.back())
  await until(() => query(app) && !query(main))
  await act(() => history.back())
  await until(() => query(focus))
  await act(() => history.back())
  await until(() => query(thread))
  assert.equal(history.location.pathname, activePath)
  await act(() => history.forward())
  await until(() => query(focus))
  await act(() => history.forward())
  await until(() => query(app) && !query(main))
  await act(() => history.forward())
  await until(() => query(app) && query(main))

  await render([history.location.href])
  await until(() => query(`${app} iframe`) && query(main))
  assert.equal(workspace.history.location.href, '/apps/radar?split=1')
})

test('creating and archiving the current sidechat updates the URL', async (context) => {
  const created: Thread = { ...active, id: ThreadId.make('thr_new'), title: '新话题' }
  const closed: Thread = { ...created, status: 'closed', version: 2 }
  let didArchive = false
  const { query, click, until, act, history } = await mountWorkspace(context, ['/focus'], (url, init) => {
    if (url.pathname === '/v1/threads' && init.method === 'POST') return Response.json(created)
    if (url.pathname === `/v1/threads/${created.id}`) return threadPage(didArchive ? closed : created)
    if (url.pathname === `/v1/threads/${created.id}/close`) {
      didArchive = true
      return Response.json(closed)
    }
    if (url.pathname === '/v1/threads' && url.searchParams.get('status') === 'closed' && didArchive) {
      return Response.json([closed])
    }
  })
  await until(() => query('[data-testid="focus-view"]'))
  await click('[data-testid="sidebar-new-sidechat-button"]')
  await click('[data-testid="sidebar-create-sidechat-submit"]')
  await until(() => query('main')?.textContent?.includes('新话题里的历史回复'))
  assert.equal(history.location.pathname, `/threads/${created.id}`)
  await click('[aria-label="关闭旁聊：新话题"]')
  await until(() => query('[data-testid="archive-sidechat-confirm"]'))
  await click('[data-testid="archive-sidechat-confirm"]')
  await until(() => query(main))
  assert.equal(history.location.pathname, '/')
  assert.equal(history.length, 2)
  await act(() => history.back())
  await until(() => query('[data-testid="focus-view"]'))
  assert.equal(history.location.pathname, '/focus')
})

test('unknown paths replace the current history entry with main', async (context) => {
  const { history, query, until, act } = await mountWorkspace(context, ['/focus', '/threads/thr_active/unrecognized'])
  await until(() => query(main))
  assert.equal(history.location.pathname, '/')
  assert.equal(history.length, 2)
  await act(() => history.back())
  await until(() => query('[data-testid="focus-view"]'))
  assert.equal(history.location.pathname, '/focus')
})
