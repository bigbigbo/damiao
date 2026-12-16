import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { EventSeq, MessageId, ThreadId, type Bootstrap, type ConversationSearchHit, type Message, type Thread } from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { queryKeys } from '../src/queries/keys.js'
import { createWorkspaceRouter } from '../src/router.js'
import { mountDom } from './workspace-dom.js'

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

function emptyLedger() {
  return {
    desk: { worldFacts: [], candidates: [], filtered: [], activity: [], dayStart: active.updatedAt },
    inbound: [], filteredLowNoise: [], items: [], active: [], tray: [], presumedDone: [], goals: [], receipts: [], cards: [],
    budget: { spentTokens: 0, tokenCap: 20000, cardsToday: 0, dailyQuota: 3, prepTokens: 0, prepCap: 0 },
    today: { captured: 0, closed: 0, nextUp: null }, whisper: [], habits: [], onboarding: { status: 'confirmed', candidates: [], hint: null },
    wrap: { active: false, captured: 0, autoClosed: 0, tomorrowFirst: null, fridayPromise: null, line: '暂无新事项' }, preps: [], silentClose: [],
  }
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
  await until(() => query('button[aria-keyshortcuts="Meta+K Control+K"]'))
  await click('button[aria-keyshortcuts="Meta+K Control+K"]')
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
  assert.ok(query('[data-testid="thread-readonly-banner"]'))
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
  await act(() => {
    isClosed = true
    const event = { seq: 9, type: 'thread.closed', entityId: active.id, version: 2, summary: {}, createdAt: active.updatedAt }
    stream!.enqueue(new TextEncoder().encode(`id: 9\ndata: ${JSON.stringify(event)}\n\n`))
  })
  await until(() => query('[data-testid="thread-readonly-banner"]'))
  assert.equal(history.location.href, anchoredPath)
  assert.equal(query(scrollSelector), scroller)
  assert.equal(scroller.scrollTop, 137)
  await act(() => {
    archiveList.resolve(Response.json([closed]))
    older.resolve(historicalPage(5, null))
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

test('/focus gates focus, schedule, and patrol queries until bootstrap completes', async (context) => {
  const boot = Promise.withResolvers<void>()
  const preBootstrapCalls: string[] = []
  let booted = false
  let patrolCalls = 0
  const { act, click, query, until, history } = await mountWorkspace(context, ['/focus'], (url) => {
    if (url.pathname === '/v1/bootstrap') return boot.promise.then(() => Response.json(snapshot))
    if (url.pathname === '/v1/attention/ledger') {
      if (!booted) preBootstrapCalls.push(url.pathname)
      return Response.json({}, { status: 503 })
    }
    if (url.pathname === '/v1/schedules') {
      if (!booted) preBootstrapCalls.push(url.pathname)
      return Response.json({ items: [], legacy: [] })
    }
    if (url.pathname === '/v1/attention/logs') {
      patrolCalls++
      if (!booted) preBootstrapCalls.push(url.pathname)
      return Response.json({ items: [] })
    }
  })
  await until(() => query('[data-testid="focus-view"]')?.textContent?.includes('正在读取在跟的事'))
  assert.equal(history.location.pathname, '/focus')
  assert.equal(query('header h1')?.textContent, '在跟的事')
  assert.equal(query('main h1'), null)
  assert.match(query('main')?.textContent ?? '', /时间约定 …/)
  assert.deepEqual(preBootstrapCalls, [])
  assert.equal(query('#focus-schedules-title'), null)
  assert.equal(query('[data-testid="patrol-journal-section"]'), null)

  booted = true
  await act(() => boot.resolve())
  await until(() => query('[data-testid="patrol-journal-section"]')?.closest('[hidden]'))
  assert.equal(patrolCalls, 0)
  await click('[data-testid="focus-tab-schedules"]')
  await until(() => query('#focus-schedules-title'))
  await until(() => /时间约定 0/.test(query('main')?.textContent ?? ''))
  assert.deepEqual(preBootstrapCalls, [])
  assert.equal(patrolCalls, 0)
  await click('[data-testid="focus-tab-records"]')
  await act(() => query<HTMLButtonElement>('[data-testid="patrol-journal-toggle"]')!.click())
  await until(() => patrolCalls === 1)
})

test('cat opens the ledger without navigating; patrol remains in Focus records', async (context) => {
  let patrolCalls = 0
  const { click, query, until, history } = await mountWorkspace(context, ['/focus'], (url) => {
    if (url.pathname === '/v1/attention/logs') { patrolCalls++; return Response.json({ items: [] }) }
  })
  await until(() => query('[data-testid="focus-view"]'))
  await click('[data-testid="damiao-canvas-trigger"]')
  await until(() => query('[data-testid="desk-tab-facts"]')?.getAttribute('aria-selected') === 'true')
  await click('[data-testid="desk-tab-flow"]')
  assert.equal(patrolCalls, 0)
  assert.equal(history.location.pathname, '/focus')
  await click('[aria-label="关闭值班底账"]')
  await until(() => !query('[data-testid="desk-ledger"]'))
  await click('[data-testid="focus-tab-records"]')
  await click('[data-testid="patrol-journal-toggle"]')
  await until(() => patrolCalls > 0)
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

test('the ledger waits for bootstrap and pauses queries throughout a cursor-expired resync', async (context) => {
  const boot1 = Promise.withResolvers<void>()
  const boot2 = Promise.withResolvers<void>()
  const expired = Promise.withResolvers<void>()
  let resync = false
  let resyncBootRequested = false
  let ledgerCalls = 0
  const { act, query, click, until, client } = await mountWorkspace(context, ['/'], (url) => {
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
    if (url.pathname === '/v1/attention/ledger') {
      ledgerCalls++
      return Response.json(emptyLedger())
    }
  })
  await until(() => query('[data-testid="damiao-canvas-trigger"]'))
  await click('[data-testid="damiao-canvas-trigger"]')
  await until(() => query('[data-testid="desk-tab-flow"]'))
  await click('[data-testid="desk-tab-flow"]')
  assert.match(query('[data-testid="desk-ledger"] [role="status"]')!.textContent!, /正在读取值班底账/)
  assert.ok(!query('[role="tabpanel"]')?.textContent?.includes('今天还没有感知流水'))
  await act(() => client.invalidateQueries({ queryKey: queryKeys.attentionLedger }))
  assert.equal(ledgerCalls, 0)
  await act(() => boot1.resolve())
  await until(() => ledgerCalls > 0 && query('[role="tabpanel"]')?.textContent?.includes('今天还没有感知流水'))
  const beforeResync = ledgerCalls
  await act(() => expired.resolve())
  await until(() => resyncBootRequested)
  assert.equal(client.getQueryData(queryKeys.meta), undefined)
  assert.ok(!query('[role="tabpanel"]')?.textContent?.includes('今天还没有感知流水'))
  assert.match(query('[data-testid="desk-ledger"] [role="status"]')!.textContent!, /正在读取值班底账/)
  await act(() => client.invalidateQueries({ queryKey: queryKeys.attentionLedger }))
  assert.equal(ledgerCalls, beforeResync)
  await act(() => boot2.resolve())
  await until(() => ledgerCalls > beforeResync && query('[role="tabpanel"]')?.textContent?.includes('今天还没有感知流水'))
})

test('a stream 401 clears the open ledger so it stays closed after reauthentication', async (context) => {
  const unauthorized = Promise.withResolvers<void>()
  let expired = false
  let ledgerCalls = 0
  const { act, query, click, until, window } = await mountWorkspace(context, ['/'], (url) => {
    if (url.pathname === '/v1/events/stream' && !expired) {
      return unauthorized.promise.then(() => {
        expired = true
        return Response.json({ error: 'Unauthorized' }, { status: 401 })
      })
    }
    if (url.pathname === '/v1/attention/ledger') {
      ledgerCalls++
      return Response.json(emptyLedger())
    }
  })
  await until(() => query(main))
  await click('[data-testid="damiao-canvas-trigger"]')
  await until(() => query('[data-testid="desk-tab-flow"]'))
  await click('[data-testid="desk-tab-flow"]')
  await until(() => ledgerCalls > 0)
  const beforeReset = ledgerCalls
  await act(() => unauthorized.resolve())
  await until(() => query('#daemon-token-input'))
  assert.equal(query('[data-testid="desk-ledger"]'), null)
  assert.equal(window.localStorage.getItem(tokenKey), null)
  assert.equal(ledgerCalls, beforeReset)
  await act(() => {
    const input = query<HTMLInputElement>('#daemon-token-input')!
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'replacement-token')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await click('form button[type="submit"]')
  await until(() => query(main))
  assert.equal(query('[data-testid="desk-ledger"]'), null)
  await until(() => ledgerCalls > beforeReset)
  await click('[data-testid="damiao-canvas-trigger"]')
  assert.equal(query('[data-testid="desk-tab-facts"]')!.getAttribute('aria-selected'), 'true')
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

test('App ledger wires fact correction, dismissal, candidate actions, rescue and chat without sending', async (context) => {
  const stamp = new Date().toISOString()
  const inboundItem = (loopId: string) => ({ loopId, source: 'generic-plugin', sourceLabel: '任意来源',
    sender: 'Jakob', title: `安排 ${loopId}`, summary: '  ', askLine: '现在回复吗？', urgent: false, updatedAt: stamp, touchId: null })
  let candidates = [inboundItem('claim'), inboundItem('drop')]
  let worldFacts = [{ id: 'window', factKey: 'window', summary: '服务维护', impact: 'global' as const, scopeTags: [], deadlineAt: null,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(), sourceRef: null, status: 'active' as const,
    observedAt: stamp, createdAt: stamp, updatedAt: stamp }]
  let filtered = [{ touchId: 'filtered-touch', id: 'ignored', source: 'generic-plugin', threadId: 'thread',
    threadTitle: '订阅消息', sender: 'Pat', summary: '普通动态', timestamp: stamp }]
  const calls: unknown[] = []
  let autoSent = 0
  let ledgerFails = true
  const loop = (id: string, state = 'open') => ({ id, sourceKey: `sensor:generic-plugin:${id}`, title: `安排 ${id}`, court: 'you', closeBy: 'you',
    probeKind: null, probeStatus: 'none', lane: 'any', projectKey: null, trust: 'explicit', fulfillment: false,
    blocking: false, state, dueAt: null, lastTouchedAt: null, waitedWorkUnits: 0, deferCount: 0,
    surfaceAfter: null, nextVerifyAt: null, closedBy: null, closedAt: null, closeNote: null, objectKeys: [] })
  const activeLoops: ReturnType<typeof loop>[] = []
  const workspace = await mountWorkspace(context, [activePath], (url, init) => {
    if (url.pathname === '/v1/attention/ledger' && ledgerFails) return Response.json({ error: 'Ledger unavailable' }, { status: 503 })
    if (url.pathname === '/v1/attention/ledger') return Response.json({ ...emptyLedger(),
      desk: { worldFacts, candidates, filtered, activity: [], dayStart: stamp },
      active: activeLoops, items: activeLoops,
    })
    if (url.pathname === '/v1/attention/facts/window' && init.method === 'PATCH') {
      const input = JSON.parse(String(init.body))
      calls.push(['fact', input])
      worldFacts = [{ ...worldFacts[0]!, ...input }]
      return Response.json(worldFacts[0])
    }
    if (url.pathname === '/v1/attention/facts/window/dismiss' && init.method === 'POST') {
      calls.push('dismiss')
      worldFacts = []
      return Response.json({ dismissed: true })
    }
    if (url.pathname.startsWith('/v1/attention/loops/') && init.method === 'PATCH') {
      const id = url.pathname.split('/').at(-1)!
      const input = JSON.parse(String(init.body))
      calls.push([id, input])
      candidates = candidates.filter((item) => item.loopId !== id)
      if (input.action === 'claim') activeLoops.push(loop(id))
      return Response.json(loop(id, input.action === 'drop' ? 'dropped' : 'open'))
    }
    if (url.pathname === '/v1/attention/inbound/rescue') {
      assert.equal(init.method, 'POST')
      calls.push(JSON.parse(String(init.body)))
      filtered = []
      activeLoops.push(loop('rescued'))
      return Response.json(loop('rescued'))
    }
    if (url.pathname === '/v1/messages' && init.method === 'POST') { autoSent++; return Response.json({}) }
  })
  const { query, click, until, window, history, act } = workspace
  const button = async (container: string, text: string) => {
    const target = [...query(container)!.querySelectorAll('button')].find((node) => node.textContent === text)
    assert.ok(target, text)
    await act(() => target.click())
  }
  const dialog = '[data-testid="desk-ledger"]'
  await until(() => query('[data-testid="thread-panel"]'))
  await click('[data-testid="damiao-canvas-trigger"]')
  await until(() => query(`${dialog} [role="alert"]`))
  assert.equal(query(`${dialog} [role="status"]`), null)
  ledgerFails = false
  await button(dialog, '重试')
  const factRow = '[data-testid="desk-fact-window"]'
  await until(() => query(factRow))
  await button(factRow, '更正')
  await act(() => {
    const input = query<HTMLInputElement>(`${factRow} input`)!
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, '维护时间已确认')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await button(factRow, '保存更正')
  await until(() => query(factRow)?.textContent?.includes('维护时间已确认') && !query(`${factRow} form`))
  await button(factRow, '作废')
  await until(() => !query(factRow))
  assert.doesNotMatch(query('[data-testid="damiao-scene-subtitle"]')!.textContent!, /桌上有|待看|清空/)
  await click('[data-testid="desk-tab-candidates"]')
  await button('[data-testid="desk-candidate-claim"]', '聊这条')
  await until(() => query<HTMLTextAreaElement>('#main-composer-input')?.value === '关于「安排 claim」：')
  assert.equal(history.location.pathname, '/')
  assert.equal(window.document.activeElement, query('#main-composer-input'))
  assert.equal(query(dialog), null)
  await click('[data-testid="damiao-canvas-trigger"]')
  await click('[data-testid="desk-tab-candidates"]')
  await button('[data-testid="desk-candidate-claim"]', '提进 Focus')
  await until(() => !query('[data-testid="desk-candidate-claim"]'))
  await button('[data-testid="desk-candidate-drop"]', '忽略')
  await until(() => !query('[data-testid="desk-candidate-drop"]'))
  await click('[data-testid="desk-tab-flow"]')
  await button(dialog, '捞回')
  await until(() => query(dialog)?.textContent?.includes('今天还没有感知流水'))
  assert.deepEqual(calls, [['fact', { summary: '维护时间已确认' }], 'dismiss',
    ['claim', { action: 'claim', from: 'candidate' }], ['drop', { action: 'drop', from: 'candidate' }],
    { touchId: 'filtered-touch', itemId: 'ignored' }])
  await click('[aria-label="关闭值班底账"]')
  await click('[data-testid="sidebar-focus-button"]')
  await until(() => query('[data-testid="attention-active-section"]')?.textContent?.includes('安排 claim'))
  const focus = query('[data-testid="attention-active-section"]')!.textContent!
  assert.match(focus, /安排 rescued/)
  assert.doesNotMatch(focus, /安排 drop/)
  assert.equal(autoSent, 0)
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
