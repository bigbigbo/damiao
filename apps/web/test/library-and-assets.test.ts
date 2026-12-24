import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import {
  AssetRecord,
  EventSeq,
  maxLibraryUploadBytes,
  MessageId,
  ThreadId,
  type AgentEvent,
  type AssetContentResponse,
  type Bootstrap,
  type Message,
  type Thread,
} from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { Effect, Schema } from 'effect'
import { queryKeys } from '../src/queries/keys.js'
import { applySseEvent } from '../src/queries/sync.js'
import { mapAssetsToReplies } from '../src/services/assets.js'
import { createApiClient } from '../src/services/api.js'
import { HttpError } from '../src/services/errors.js'
import { createWorkspaceRouter } from '../src/router.js'
import { mountDom } from './workspace-dom.js'

const decodeAsset = Schema.decodeUnknownSync(AssetRecord)
const tokenKey = 'damiao.host-token'
const thread: Thread = {
  id: ThreadId.make('thr_active'), title: '搬家旁聊', summary: null, status: 'open', version: 1,
  updatedAt: '2026-12-07T01:00:00.000Z',
}

function asset(overrides: Partial<typeof AssetRecord.Encoded> & { readonly id: string }) {
  return {
    relativePath: overrides.id,
    absolutePath: `/agent-home/${overrides.id}`,
    zone: 'artifact',
    kind: 'document',
    title: '未命名',
    status: 'active',
    inLibrary: false,
    summary: null,
    mimeType: 'text/markdown',
    bytes: 2048,
    sha256: null,
    threadId: null,
    focusId: null,
    messageId: null,
    isDirectory: false,
    fileCount: 0,
    createdAt: '2026-12-07T02:00:00.000Z',
    updatedAt: '2026-12-07T02:00:00.000Z',
    ...overrides,
  }
}

const auditId = 'artifacts/2026-12/2026-12-07-audit.md'
const movingId = 'artifacts/2026-12/2026-12-06-moving.md'
const contractId = 'library/租房合同.pdf'
const shotId = 'artifacts/2026-12/2026-12-05-shot.png'
const bundleId = 'artifacts/2026-12/2026-12-04-review'
const retiredId = 'artifacts/2026-11/2026-11-20-retired.md'

const audit = asset({ id: auditId, title: '季度审计报告', messageId: 'msg-user-1', bytes: 4096 })
const moving = asset({
  id: movingId, title: '搬家计划', inLibrary: true, threadId: thread.id, messageId: 'msg-thread-user',
})
const contract = asset({
  id: contractId, title: '租房合同', zone: 'library', inLibrary: true, kind: 'other',
  mimeType: 'application/pdf', bytes: 1024 * 1024,
})
const shot = asset({ id: shotId, title: '盯盘截图', kind: 'image', mimeType: 'image/png', bytes: 51_200 })
const bundle = asset({ id: bundleId, title: '评审材料', isDirectory: true, fileCount: 3, mimeType: 'inode/directory' })
const retired = asset({ id: retiredId, title: '过期调研', status: 'archived' })

const everything = [audit, moving, contract, shot, bundle]

function markdownContent(record: typeof audit, truncated = false): AssetContentResponse {
  return {
    asset: decodeAsset(record),
    contentType: 'markdown',
    textContent: `# ${record.title}\n\n正文第一段。`,
    truncated,
  }
}

test('an artifact rides on the assistant reply that closed its turn, exactly once', () => {
  const messages = [
    { id: 'msg-user-1', role: 'user' as const },
    { id: 'msg-reply-1', role: 'assistant' as const },
    { id: 'msg-user-2', role: 'user' as const },
    { id: 'msg-reply-2', role: 'assistant' as const },
    { id: 'msg-reply-3', role: 'assistant' as const },
  ]
  const fromTurn = decodeAsset(audit)
  const bookmark = decodeAsset(asset({ id: 'library/bookmark.md', zone: 'library', messageId: 'msg-user-1' }))
  const onReply = decodeAsset(asset({ id: 'artifacts/2026-12/direct.md', title: '直挂回复', messageId: 'msg-reply-3' }))
  const orphan = decodeAsset(asset({ id: 'artifacts/2026-12/orphan.md', title: '窗口外', messageId: 'msg-user-99' }))

  const attached = mapAssetsToReplies(messages, [fromTurn, onReply, orphan, bookmark])
  assert.deepEqual([...attached.keys()], ['msg-reply-1', 'msg-reply-3'])
  assert.deepEqual(attached.get('msg-reply-1')?.map((item) => item.id), [auditId])
  assert.deepEqual(attached.get('msg-reply-3')?.map((item) => item.id), ['artifacts/2026-12/direct.md'])
  assert.equal(attached.get('msg-reply-2'), undefined)
  assert.equal(mapAssetsToReplies(messages, []).size, 0)
})

test('a steer folds both user messages into the single reply that answered them', () => {
  const messages = [
    { id: 'msg-user-1', role: 'user' as const },
    { id: 'msg-user-2', role: 'user' as const },
    { id: 'msg-reply-1', role: 'assistant' as const },
  ]
  const first = decodeAsset(asset({ id: 'artifacts/2026-12/a.md', messageId: 'msg-user-1', createdAt: '2026-12-07T02:00:00.000Z' }))
  const second = decodeAsset(asset({ id: 'artifacts/2026-12/b.md', messageId: 'msg-user-2', createdAt: '2026-12-07T02:05:00.000Z' }))

  const attached = mapAssetsToReplies(messages, [second, first])
  assert.deepEqual([...attached.keys()], ['msg-reply-1'])
  assert.deepEqual(attached.get('msg-reply-1')?.map((item) => item.id), ['artifacts/2026-12/a.md', 'artifacts/2026-12/b.md'])
})

test('queued turns hand one reply to each user message instead of dropping the first', () => {
  const messages = [
    { id: 'msg-user-1', role: 'user' as const },
    { id: 'msg-user-2', role: 'user' as const },
    { id: 'msg-reply-1', role: 'assistant' as const },
    { id: 'msg-reply-2', role: 'assistant' as const },
  ]
  const first = decodeAsset(asset({ id: 'artifacts/2026-12/a.md', messageId: 'msg-user-1' }))
  const second = decodeAsset(asset({ id: 'artifacts/2026-12/b.md', messageId: 'msg-user-2' }))

  const attached = mapAssetsToReplies(messages, [first, second])
  assert.deepEqual(attached.get('msg-reply-1')?.map((item) => item.id), ['artifacts/2026-12/a.md'])
  assert.deepEqual(attached.get('msg-reply-2')?.map((item) => item.id), ['artifacts/2026-12/b.md'])
})

test('a user message still waiting for its reply keeps its artifacts off the earlier reply', () => {
  const messages = [
    { id: 'msg-user-1', role: 'user' as const },
    { id: 'msg-reply-1', role: 'assistant' as const },
    { id: 'msg-user-2', role: 'user' as const },
  ]
  const pendingTurn = decodeAsset(asset({ id: 'artifacts/2026-12/b.md', messageId: 'msg-user-2' }))

  const attached = mapAssetsToReplies(messages, [decodeAsset(audit), pendingTurn])
  assert.deepEqual([...attached.keys()], ['msg-reply-1'])
  assert.deepEqual(attached.get('msg-reply-1')?.map((item) => item.id), [auditId])
})

test('the asset API client speaks the Slice 1 routes and never puts the token in a URL', async () => {
  const requests: Array<{ path: string; search: string; method: string; auth: string | null; body: unknown }> = []
  const api = createApiClient({
    getToken: () => 'secret-token',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input), 'https://workspace.test')
      requests.push({
        path: url.pathname,
        search: url.search,
        method: init?.method ?? 'GET',
        auth: new Headers(init?.headers).get('Authorization'),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      })
      if (url.pathname.endsWith('/raw')) return new Response('png-bytes', { headers: { 'Content-Type': 'image/png' } })
      if (url.pathname === '/v1/assets/reindex') return Response.json({ indexed: 12, rootDir: '/agent-home' })
      if (url.pathname.endsWith('/reveal')) return Response.json({ revealed: true, path: `/agent-home/${auditId}` })
      if (url.pathname.endsWith('/content')) return Response.json(markdownContent(audit))
      if (url.pathname === '/v1/assets/library') return Response.json(contract, { status: 201 })
      if (url.pathname === '/v1/assets') return Response.json({ items: everything, total: 5, rootDir: '/agent-home' })
      return Response.json(audit)
    },
  })

  const list = await Effect.runPromise(api.listAssets({
    q: '审计', scope: 'library', kind: 'document', threadId: thread.id, limit: 20,
  }))
  assert.equal(list.total, 5)
  assert.equal(list.rootDir, '/agent-home')
  assert.equal(requests[0]?.search, `?q=%E5%AE%A1%E8%AE%A1&scope=library&kind=document&threadId=${thread.id}&limit=20`)

  assert.equal((await Effect.runPromise(api.getAsset(auditId))).title, '季度审计报告')
  assert.equal((await Effect.runPromise(api.getAssetContent(auditId))).contentType, 'markdown')
  await Effect.runPromise(api.updateAsset(auditId, { inLibrary: true }))
  assert.equal((await Effect.runPromise(api.revealAsset(auditId))).revealed, true)
  assert.equal((await Effect.runPromise(api.reindexAssets())).indexed, 12)
  assert.equal(
    (await Effect.runPromise(api.addLibraryFile({ filename: '租房合同.pdf', contentBase64: 'AAAA' }))).zone,
    'library',
  )
  const blob = await Effect.runPromise(api.fetchAssetBlob(shotId))
  assert.equal(await blob.text(), 'png-bytes')

  const encoded = encodeURIComponent(auditId)
  assert.deepEqual(requests.map(({ path, method }) => `${method} ${path}`), [
    'GET /v1/assets',
    `GET /v1/assets/${encoded}`,
    `GET /v1/assets/${encoded}/content`,
    `PATCH /v1/assets/${encoded}`,
    `POST /v1/assets/${encoded}/reveal`,
    'POST /v1/assets/reindex',
    'POST /v1/assets/library',
    `GET /v1/assets/${encodeURIComponent(shotId)}/raw`,
  ])
  assert.ok(requests.every((request) => request.auth === 'Bearer secret-token'))
  assert.ok(requests.every((request) => !`${request.path}${request.search}`.includes('secret-token')))
  assert.deepEqual(requests[3]?.body, { inLibrary: true })
  assert.deepEqual(requests[6]?.body, { filename: '租房合同.pdf', contentBase64: 'AAAA' })
})

test('an oversize raw asset surfaces the daemon message instead of a blob', async () => {
  const api = createApiClient({
    getToken: () => 'secret-token',
    fetchImpl: async () => Response.json({ error: '这份文件超过 32 MB，请在 Finder 中显示后直接打开。' }, { status: 413 }),
  })
  await assert.rejects(
    Effect.runPromise(api.fetchAssetBlob(shotId)),
    (error) => error instanceof HttpError && error.status === 413 && error.message.includes('32 MB'),
  )
})

test('a streamed assistant reply refreshes the asset caches, a user message does not', async () => {
  const queryClient = new QueryClient()
  const listKey = queryKeys.assetList({ scope: 'all' })
  const api = createApiClient({
    getToken: () => 'test-token',
    fetchImpl: async () => Response.json({ messages: [], nextBefore: null }),
  })
  const seed = () => {
    queryClient.setQueryData(listKey, { items: [], total: 0, rootDir: '/agent-home' })
    queryClient.setQueryData(queryKeys.chatAssets(null), [])
  }
  const invalidated = () => [listKey, queryKeys.chatAssets(null)]
    .map((key) => queryClient.getQueryState(key)?.isInvalidated === true)
  const event = (role: string): AgentEvent => ({
    seq: EventSeq.make(9), type: 'message.created', entityId: `msg-${role}`, entityType: 'message',
    version: 1, createdAt: '2026-12-07T02:00:00.000Z', summary: { role, threadId: null },
  })

  seed()
  await applySseEvent(queryClient, api, event('user'))
  assert.deepEqual(invalidated(), [false, false])

  seed()
  await applySseEvent(queryClient, api, event('assistant'))
  assert.deepEqual(invalidated(), [true, true])
})

interface AssetServer {
  readonly listRequests: string[]
  readonly patches: Array<{ id: string; body: unknown }>
  readonly reveals: string[]
  readonly uploads: Array<{ filename: string; contentBase64: string }>
  reindexed: number
  items: ReadonlyArray<ReturnType<typeof asset>>
  content: (id: string) => AssetContentResponse | null
  raw: (entry?: string | null, id?: string) => Response | Promise<Response>
  rawEntries?: string[]
  beforeBookmark?: () => Promise<Response | void>
  bookmarkWrites: string[]
}

function createAssetServer(overrides: Partial<AssetServer> = {}): AssetServer {
  const server: AssetServer = {
    listRequests: [],
    patches: [],
    reveals: [],
    uploads: [],
    reindexed: 0,
    items: everything,
    rawEntries: [],
    bookmarkWrites: [],
    content: (id) => {
      const found = [...server.items, retired].find((item) => item.id === id)
      if (!found) return null
      if (found.isDirectory) {
        return {
          asset: decodeAsset(found),
          contentType: 'directory',
          entries: [
            { name: '01-desktop.png', relativePath: `${found.id}/01-desktop.png`, bytes: 12000, isDirectory: false },
            { name: '结论.md', relativePath: `${found.id}/结论.md`, bytes: 512, isDirectory: false },
            { name: '附件.csv', relativePath: `${found.id}/附件.csv`, bytes: 2048, isDirectory: false },
          ],
        }
      }
      if (found.kind === 'image') return { asset: decodeAsset(found), contentType: 'image' }
      if (found.mimeType === 'application/pdf') return { asset: decodeAsset(found), contentType: 'binary' }
      return markdownContent(found, found.id === auditId)
    },
    raw: (entry) => {
      if (entry) server.rawEntries?.push(entry)
      return new Response('png-bytes', { headers: { 'Content-Type': 'image/png' } })
    },
    ...overrides,
  }
  return server
}

const snapshot: Bootstrap = {
  cursorSeq: EventSeq.make(8), lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
  messages: [], nextBefore: null, threads: [thread], brief: [], pendingDecisions: [], enabledMiniApps: [],
}

async function mountWorkspace(
  context: TestContext,
  entries: string[],
  server: AssetServer,
  messages: ReadonlyArray<Message> = [],
  createPreviewUrl = () => 'blob:asset-preview',
) {
  const dom = mountDom()
  const { window, restore } = dom
  window.localStorage.setItem(tokenKey, 'test-token')
  const urlStatics = globalThis.URL as unknown as Record<string, unknown>
  const revoked: string[] = []
  urlStatics.createObjectURL = createPreviewUrl
  urlStatics.revokeObjectURL = (value: string) => { revoked.push(value) }

  const rawRequests: Array<{ id: string; url: URL; authorization: string | null }> = []
  context.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input, window.location.href)
    const path = url.pathname
    const method = init?.method ?? 'GET'
    if (path === '/v1/bootstrap') {
      return Response.json({ ...snapshot, messages: messages.filter((item) => item.threadId === null) })
    }
    if (path === '/v1/events/stream') {
      return new Response(new ReadableStream({
        start(controller) {
          init.signal?.addEventListener('abort', () => controller.close(), { once: true })
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (path === '/v1/messages') {
      return Response.json({ messages: messages.filter((item) => item.threadId === null), nextBefore: null })
    }
    if (path === '/v1/threads') return Response.json(url.searchParams.get('status') === 'closed' ? [] : [thread])
    if (path === `/v1/threads/${thread.id}`) {
      return Response.json({ thread, messages: messages.filter((item) => item.threadId === thread.id), nextBefore: null })
    }
    if (path === '/v1/assets/message-bookmarks') {
      return Response.json(server.items.flatMap((item) =>
        item.zone === 'library' && item.inLibrary && item.status === 'active' && item.messageId ? [item.messageId] : []))
    }
    if (path.startsWith('/v1/assets/message-bookmarks/')) {
      const id = decodeURIComponent(path.slice('/v1/assets/message-bookmarks/'.length))
      const message = messages.find((item) => item.id === id)
      assert.ok(message)
      assert.equal(init.body, undefined)
      server.bookmarkWrites.push(`${method} ${id}`)
      const failure = await server.beforeBookmark?.()
      if (failure) return failure
      const existing = server.items.find((item) => item.zone === 'library' && item.messageId === id)
      server.items = server.items.filter((item) => item !== existing)
      if (method === 'DELETE') return Response.json(null)
      assert.equal(method, 'PUT')
      const saved = existing ? { ...existing, status: 'active' as const } : asset({
        id: `library/${id}.md`, title: message.content, messageId: message.id, threadId: message.threadId,
        zone: 'library', inLibrary: true,
      })
      server.items = [...server.items, saved]
      return Response.json(saved)
    }
    if (path === '/v1/assets' && method === 'GET') {
      server.listRequests.push(url.search)
      const scope = url.searchParams.get('scope') ?? 'all'
      const zone = url.searchParams.get('zone')
      const kind = url.searchParams.get('kind')
      const term = url.searchParams.get('q')
      const threadFilter = url.searchParams.get('threadId')
      const pool = scope === 'archived' ? [retired, ...server.items.filter((item) => item.status === 'archived')] : server.items
      const items = pool.filter((item) =>
        (scope !== 'library' || item.zone === 'library' || item.inLibrary)
        && (scope !== 'artifacts' || (item.zone === 'artifact' && !item.inLibrary))
        && (!zone || item.zone === zone)
        && (!kind || item.kind === kind)
        && (!term || item.title.includes(term))
        && (!threadFilter || item.threadId === threadFilter))
      return Response.json({ items, total: items.length, rootDir: '/agent-home' })
    }
    if (path === '/v1/assets/reindex') {
      server.reindexed += 1
      return Response.json({ indexed: server.items.length, rootDir: '/agent-home' })
    }
    if (path === '/v1/assets/library') {
      const body = JSON.parse(String(init.body)) as { filename: string; contentBase64: string }
      server.uploads.push(body)
      return Response.json(asset({ id: `library/${body.filename}`, title: '上传的资料', zone: 'library', inLibrary: true }), { status: 201 })
    }
    const detail = /^\/v1\/assets\/(.+?)(\/content|\/raw|\/reveal)?$/.exec(path)
    if (detail) {
      const id = decodeURIComponent(detail[1]!)
      if (detail[2] === '/content') {
        const content = server.content(id)
        return content ? Response.json(content) : Response.json({ error: '找不到这份资产' }, { status: 404 })
      }
      if (detail[2] === '/raw') {
        rawRequests.push({ id, url, authorization: new Headers(init.headers).get('Authorization') })
        return server.raw(url.searchParams.get('entry'), id)
      }
      if (detail[2] === '/reveal') {
        server.reveals.push(id)
        return Response.json({ revealed: true, path: `/agent-home/${id}` })
      }
      if (method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        server.patches.push({ id, body })
        const current = server.items.find((item) => item.id === id)!
        const next = { ...current, ...body }
        server.items = server.items.map((item) => (item.id === id ? next : item))
        return Response.json(next)
      }
      const found = [...server.items, retired].find((item) => item.id === id)
      return found ? Response.json(found) : Response.json({ error: '找不到这份资产' }, { status: 404 })
    }
    return Response.json({ error: 'Not found' }, { status: 404 })
  })

  const { act, createElement, StrictMode } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { App } = await import('../src/App.js')
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false }, mutations: { gcTime: Infinity } },
  })
  const history = createMemoryHistory({ initialEntries: entries })
  const query = <T extends HTMLElement = HTMLElement>(selector: string) => window.document.querySelector<T>(selector)
  const text = (selector: string) => query(selector)?.textContent ?? ''
  const click = (selector: string) => act(async () => {
    assert.ok(query(selector), `missing ${selector}`)
    query(selector)!.click()
  })
  async function until(check: () => unknown) {
    for (let index = 0; index < 160 && !check(); index += 1) await act(() => delay(5))
    assert.ok(check(), `condition failed at ${history.location.href}: ${query('main')?.textContent ?? ''}`)
  }
  context.after(async () => {
    await act(() => root.unmount())
    client.clear()
    delete urlStatics.createObjectURL
    delete urlStatics.revokeObjectURL
    restore()
  })
  const router = createWorkspaceRouter(App, history)
  await act(() => root.render(createElement(StrictMode, null,
    createElement(QueryClientProvider, { client }, createElement(RouterProvider, { router })),
  )))
  return { window, act, query, text, click, until, history, revoked, rawRequests, client }
}

test('the sidebar opens 资料库 and nothing is fetched before bootstrap finishes', async (context) => {
  const server = createAssetServer()
  const workspace = await mountWorkspace(context, ['/'], server)
  const { click, until, query, text, history } = workspace

  assert.deepEqual(server.listRequests.filter((search) => !search.includes('limit=60')), [])
  await click('[data-testid="sidebar-library-button"]')
  await until(() => query('[data-testid="library-view"]'))
  assert.equal(history.location.pathname, '/library')
  assert.equal(text('header h1'), '资料库')
  assert.ok(query('.damiao-library-scroll > .damiao-library-toolbar:first-child [data-testid="library-search-input"]'))
  assert.ok(query('.damiao-library-toolbar + .damiao-library-body'))
  await until(() => query(`[data-testid="library-card-${auditId}"]`))
  assert.match(text(`[data-testid="library-card-${auditId}"]`), /季度审计报告/)
  assert.match(text(`[data-testid="library-card-${auditId}"]`), /2026-12-07 \d\d:00/)
  assert.match(text(`[data-testid="library-card-${auditId}"]`), /4\.0 KB/)
  assert.equal(text(`[data-testid="library-card-${contractId}"] .shrink-0:last-child`), '资料库已保护')
  assert.match(text(`[data-testid="library-card-${bundleId}"]`), /3 个文件/)
  assert.match(text('[data-testid="library-finder-hint"]'), /重命名/)

  await click(`[data-testid="library-source-thread-${movingId}"]`)
  await until(() => query('[data-testid="thread-panel"]'))
  assert.equal(history.location.pathname, `/threads/${thread.id}`)
})

test('search, scope tabs and the kind filter drive the list query', async (context) => {
  const server = createAssetServer()
  const { act, window, click, until, query } = await mountWorkspace(context, ['/library'], server)
  await until(() => query(`[data-testid="library-card-${auditId}"]`))

  const scopes = query('[role="radiogroup"][aria-label="资料库范围"]')!
  const all = scopes.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')!
  await act(() => {
    all.focus()
    all.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  })
  await until(() => !query(`[data-testid="library-card-${auditId}"]`) && query(`[data-testid="library-card-${contractId}"]`))
  assert.equal(scopes.querySelector('[role="radio"][aria-checked="true"]')?.textContent, '资料库')
  assert.ok(server.listRequests.some((search) => search.includes('scope=library')))

  await click('[data-testid="library-scope-archived"]')
  await until(() => query(`[data-testid="library-card-${retiredId}"]`))
  assert.match(query(`[data-testid="library-card-${retiredId}"]`)!.textContent!, /已归档/)

  await click('[data-testid="library-scope-all"]')
  await until(() => query(`[data-testid="library-card-${shotId}"]`))

  const kindFilter = query<HTMLSelectElement>('[data-testid="library-kind-filter"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!.call(kindFilter, 'image')
    kindFilter.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await until(() => query(`[data-testid="library-card-${shotId}"]`) && !query(`[data-testid="library-card-${auditId}"]`))
  assert.ok(server.listRequests.some((search) => search.includes('kind=image')))

  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!.call(kindFilter, 'all')
    kindFilter.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  const search = query<HTMLInputElement>('[data-testid="library-search-input"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(search, '搬家')
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await until(() => query(`[data-testid="library-card-${movingId}"]`) && !query(`[data-testid="library-card-${auditId}"]`))
  assert.ok(server.listRequests.some((entry) => entry.includes(`q=${encodeURIComponent('搬家')}`)))

  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(search, '查无此物')
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await until(() => query('[data-testid="library-empty"]'))
})

test('a card opens a full-page detail route with back button, Finder, library and archive actions', async (context) => {
  const server = createAssetServer()
  const { click, until, query, text, history } = await mountWorkspace(context, ['/library'], server)
  await until(() => query(`[data-testid="library-open-${auditId}"]`))
  await click(`[data-testid="library-open-${auditId}"]`)
  await until(() => query('[data-testid="library-truncation-notice"]'))
  assert.equal(history.location.search, `?assetId=${encodeURIComponent(auditId)}`)
  assert.equal(query('[role="dialog"]'), null, 'detail view renders as a full route page rather than a modal drawer')
  assert.match(text('[data-testid="library-detail-view"]'), /季度审计报告/)
  assert.match(text('[data-testid="library-detail-view"]'), /正文第一段/)
  assert.equal(query('[data-testid="library-zone-note"]'), null)
  assert.equal(query('[data-testid="library-demote-button"]'), null)

  await click('[data-testid="library-reveal-button"]')
  await until(() => server.reveals.includes(auditId))
  await until(() => text('[data-testid="library-notice"]').includes('已在 Finder 中显示'))

  await click('[data-testid="library-promote-button"]')
  await until(() => server.patches.length === 1)
  assert.deepEqual(server.patches[0], { id: auditId, body: { inLibrary: true } })
  await until(() => query('[data-testid="library-demote-button"]'))

  await click('[data-testid="library-archive-button"]')
  await until(() => server.patches.length === 2)
  assert.deepEqual(server.patches[1], { id: auditId, body: { status: 'archived' } })
  await until(() => query('[data-testid="library-restore-button"]'))

  await click('[data-testid="library-back-button"]')
  await until(() => query(`[data-testid="library-card-${auditId}"]`))
  assert.equal(history.location.search, '')
})

test('library/ files stay in the library while a promoted artifact can leave it', async (context) => {
  const server = createAssetServer()
  const { click, until, query, text } = await mountWorkspace(context, ['/library'], server)
  await until(() => query(`[data-testid="library-open-${contractId}"]`))

  await click(`[data-testid="library-open-${contractId}"]`)
  await until(() => query('[data-testid="library-binary-preview"]'))
  assert.match(text('[data-testid="library-zone-note"]'), /一直留在资料库/)
  assert.equal(query('[data-testid="library-demote-button"]'), null)
  assert.equal(query('[data-testid="library-promote-button"]'), null)
  assert.ok(query('[data-testid="library-archive-button"]'))

  await click('[data-testid="library-back-button"]')
  await until(() => query(`[data-testid="library-open-${movingId}"]`))
  await click(`[data-testid="library-open-${movingId}"]`)
  await until(() => query('[data-testid="library-demote-button"]'))
  assert.equal(query('[data-testid="library-zone-note"]'), null)
  await click('[data-testid="library-demote-button"]')
  await until(() => server.patches.length === 1)
  assert.deepEqual(server.patches[0], { id: movingId, body: { inLibrary: false } })
})

test('a deep link previews a bundle with image gallery lightbox, a single image lightbox, and a 413 fallback', async (context) => {
  const server = createAssetServer()
  const workspace = await mountWorkspace(context, [`/library?assetId=${encodeURIComponent(bundleId)}`], server)
  const { click, until, query, text } = workspace
  await until(() => query('[data-testid="library-directory-entries"]') && query('[data-testid="library-bundle-image-01-desktop.png"]'))
  assert.match(text('[data-testid="library-directory-entries"]'), /结论\.md/)
  assert.match(text('[data-testid="library-directory-entries"]'), /附件\.csv/)
  assert.ok(server.rawEntries?.includes('01-desktop.png'))

  // Clicking a bundle image thumbnail opens the community lightbox
  await click('[data-testid="library-bundle-image-01-desktop.png"]')
  await until(() => query('.yarl__portal'))
  await click('.yarl__portal [aria-label="Close"]')
  await until(() => !query('.yarl__portal'))

  await click('[data-testid="library-back-button"]')
  await until(() => query(`[data-testid="library-open-${shotId}"]`))
  await click(`[data-testid="library-open-${shotId}"]`)
  await until(() => query('[data-testid="library-image-preview"]'))
  assert.equal(query<HTMLImageElement>('[data-testid="library-image-preview"]')!.getAttribute('src'), 'blob:asset-preview')

  // Clicking the single image preview opens the lightbox
  await click('[data-testid="library-image-lightbox-trigger"]')
  await until(() => query('.yarl__portal'))
  await click('.yarl__portal [aria-label="Close"]')
  await until(() => !query('.yarl__portal'))

  await click('[data-testid="library-back-button"]')
  await until(() => workspace.revoked.includes('blob:asset-preview'))

  server.raw = () => Response.json({ error: '这份文件超过 32 MB，请在 Finder 中显示后直接打开。' }, { status: 413 })
  await click('[data-testid="library-reindex-button"]')
  await until(() => server.reindexed === 1)
  await until(() => text('[data-testid="library-notice"]').includes('已重建索引'))
  await click(`[data-testid="library-open-${shotId}"]`)
  await until(() => query('[data-testid="library-image-error"]'))
  assert.match(text('[data-testid="library-image-error"]'), /32 MB/)
})

test('an oversize upload is refused locally and a valid file is posted as base64', async (context) => {
  const server = createAssetServer()
  const { window, act, click, until, query, text } = await mountWorkspace(context, ['/library'], server)
  await until(() => query(`[data-testid="library-card-${auditId}"]`))
  const input = query<HTMLInputElement>('[data-testid="library-upload-input"]')!

  const huge = new window.File(['x'], '巨无霸.pdf')
  Object.defineProperty(huge, 'size', { value: maxLibraryUploadBytes + 1 })
  Object.defineProperty(input, 'files', { configurable: true, value: [huge] })
  await act(async () => { input.dispatchEvent(new window.Event('change', { bubbles: true })) })
  await until(() => text('[data-testid="library-notice"]').includes('超过单个资料 20 MB 的上限'))
  assert.deepEqual(server.uploads, [])

  const small = new window.File(['hi'], '笔记.md')
  Object.defineProperty(input, 'files', { configurable: true, value: [small] })
  await act(async () => { input.dispatchEvent(new window.Event('change', { bubbles: true })) })
  await until(() => server.uploads.length === 1)
  assert.deepEqual(server.uploads[0], { filename: '笔记.md', contentBase64: 'aGk=' })
  await until(() => text('[data-testid="library-notice"]').includes('已把「上传的资料」收进资料库'))
  await click('[data-testid="library-back-button"]')
})

const mainUser: Message = {
  id: MessageId.make('msg-user-1'), seq: EventSeq.make(4), threadId: null, role: 'user',
  content: '帮我出一份季度审计', refs: [], version: 1, createdAt: '2026-12-07T01:58:00.000Z',
}
const mainReply: Message = {
  id: MessageId.make('msg-reply-1'), seq: EventSeq.make(5), threadId: null, role: 'assistant',
  content: '审计报告写好了。', refs: [], version: 1, createdAt: '2026-12-07T02:00:00.000Z',
}
const threadUser: Message = {
  id: MessageId.make('msg-thread-user'), seq: EventSeq.make(6), threadId: thread.id, role: 'user',
  content: '整理一下搬家清单', refs: [], version: 1, createdAt: '2026-12-07T02:01:00.000Z',
}
const threadReply: Message = {
  id: MessageId.make('msg-thread-reply'), seq: EventSeq.make(7), threadId: thread.id, role: 'assistant',
  content: '搬家计划在这里。', refs: [], version: 1, createdAt: '2026-12-07T02:02:00.000Z',
}

test('chat replies carry clickable asset capsules that open the library preview', async (context) => {
  const server = createAssetServer()
  const { click, until, query, text, history } = await mountWorkspace(
    context, ['/'], server, [mainUser, mainReply, threadUser, threadReply],
  )
  await until(() => query(`[data-testid="asset-capsule-${auditId}"]`))
  const capsule = query(`[data-testid="asset-capsule-${auditId}"]`)!
  assert.match(capsule.textContent!, /季度审计报告/)
  assert.match(capsule.textContent!, /4\.0 KB/)
  assert.equal(capsule.closest('[data-testid="message-item-msg-reply-1"]')?.getAttribute('data-role'), 'assistant')
  assert.equal(query('[data-testid="message-item-msg-user-1"] [data-testid="asset-capsules"]'), null)

  await click(`[data-testid="asset-capsule-${auditId}"]`)
  await until(() => query('[data-testid="library-detail-view"]'))
  assert.equal(history.location.href, `/library?assetId=${encodeURIComponent(auditId)}`)
  assert.ok(query('.damiao-library-scroll > .damiao-library-toolbar:first-child[data-testid="library-detail-header"]'))
  assert.ok(query('.damiao-library-body > [data-testid="library-detail-view"]'))
  await until(() => text('[data-testid="library-detail-view"]').includes('正文第一段'))

  await click('[data-testid="sidebar-thread-thr_active"]')
  await until(() => query('[data-testid="thread-panel"]'))
  await until(() => query(`[data-testid="asset-capsule-${movingId}"]`))
  assert.ok(server.listRequests.some((search) => search.includes(`threadId=${thread.id}`)))
  assert.equal(
    query(`[data-testid="asset-capsule-${movingId}"]`)!.closest('[data-testid="message-item-msg-thread-reply"]')
      ?.getAttribute('data-role'),
    'assistant',
  )

  await click(`[data-testid="asset-capsule-${movingId}"]`)
  await until(() => query('[data-testid="library-view"]'))
  assert.equal(history.location.href, `/library?assetId=${encodeURIComponent(movingId)}`)
})

test('chat galleries load authenticated blobs, share the lightbox across images, and keep semantic file cards and Library actions', async (context) => {
  const image = (suffix: string, title: string, messageId = mainReply.id, lane: ThreadId | null = null) =>
    asset({ id: `artifacts/${suffix}.png`, title, kind: 'image', mimeType: 'image/png', messageId, threadId: lane, bytes: 4096 })
  const first = image('a-inline', '第一张图片')
  const second = image('b-inline', '第二张图片')
  const unavailable = image('c-inline', '无法预览的图片')
  const threadImage = image('thread-inline', '旁聊图片', threadReply.id, thread.id)
  const code = asset({ id: 'artifacts/source.ts', title: '示例代码', messageId: mainReply.id, kind: 'code' })
  const other = { ...contract, id: 'artifacts/contract.pdf', zone: 'artifact' as const, messageId: mainReply.id }
  const server = createAssetServer({
    items: [audit, first, second, unavailable, threadImage, code, other, { ...bundle, messageId: mainReply.id }],
    raw: (_entry, id) => id === unavailable.id
      ? Response.json({ error: '这份图片过大。' }, { status: 413 })
      : new Response('png-bytes', { headers: { 'Content-Type': 'image/png' } }),
  })
  let urlIndex = 0
  const { act, window, client, query, text, click, until, history, revoked, rawRequests } = await mountWorkspace(
    context, ['/'], server, [mainUser, mainReply, threadUser, threadReply], () => `blob:inline-${++urlIndex}`,
  )
  const tile = (id: string) => `[data-testid="asset-capsule-${id}"]`
  await until(() => query(`${tile(first.id)} img`) && query(`${tile(second.id)} img`))
  assert.equal(query('[data-testid="asset-image-gallery"]')?.getAttribute('data-single'), 'false')
  assert.equal(query(`${tile(first.id)} img`)?.getAttribute('alt'), first.title)
  assert.match(query(tile(first.id))!.parentElement!.textContent!, /第一张图片.*4\.0 KB/)
  const sources = [first, second].map((item) => query(`${tile(item.id)} img`)!.getAttribute('src'))
  assert.ok(sources.every((src) => src?.startsWith('blob:inline-')))
  assert.deepEqual(new Set(rawRequests.map(({ id }) => id)), new Set([first.id, second.id, unavailable.id]))
  assert.ok(rawRequests.every(({ url, authorization }) => url.search === '' && authorization === 'Bearer test-token'))
  await until(() => text(tile(unavailable.id)).includes('在资料库查看'))
  assert.equal(query(`${tile(unavailable.id)} img`), null)
  assert.deepEqual([audit, code, bundle, other].map((item) => query(tile(item.id))?.getAttribute('data-rich-tone')), [
    'important', 'tip', 'warning', 'caution',
  ])
  assert.match(text(tile(code.id)), /代码.*2\.0 KB/)
  assert.match(text(tile(bundle.id)), /成组产出.*3 个文件/)

  await click(tile(second.id))
  await until(() => query('.yarl__portal .yarl__counter'))
  assert.match(text('.yarl__counter'), /2\s*\/\s*2/)
  await click('.yarl__portal [aria-label="Next"]')
  await until(() => /1\s*\/\s*2/.test(text('.yarl__counter')))
  await click('.yarl__portal [aria-label="Close"]')
  await until(() => !query('.yarl__portal'))

  await act(async () => { query(`${tile(second.id)} img`)!.dispatchEvent(new window.Event('error')) })
  assert.match(text(tile(second.id)), /在资料库查看/)
  const refreshed = Promise.withResolvers<Response>()
  const previousRaw = server.raw
  const previousRequests = rawRequests.filter(({ id }) => id === second.id).length
  server.raw = (entry, id) => id === second.id ? refreshed.promise : previousRaw(entry, id)
  await act(async () => {
    client.setQueryData<ReadonlyArray<AssetRecord>>(queryKeys.chatAssets(null), (items) =>
      items?.map((item) => item.id === second.id ? { ...item, updatedAt: '2026-12-07T04:00:00.000Z' } : item),
    )
  })
  await until(() => text(tile(second.id)).includes('正在读取图片'))
  await until(() => rawRequests.filter(({ id }) => id === second.id).length > previousRequests)
  await act(async () => { refreshed.resolve(new Response('refreshed-png', { headers: { 'Content-Type': 'image/png' } })) })
  await until(() => query(`${tile(second.id)} img`))
  assert.notEqual(query(`${tile(second.id)} img`)?.getAttribute('src'), sources[1])

  await click(`[data-testid="asset-image-library-${first.id}"]`)
  await until(() => query('[data-testid="library-image-preview"]'))
  assert.equal(history.location.search, `?assetId=${encodeURIComponent(first.id)}`)
  assert.ok(sources.every((src) => src && revoked.includes(src)))

  await click('[data-testid="sidebar-thread-thr_active"]')
  await until(() => query(`${tile(threadImage.id)} img`))
  assert.equal(query('[data-testid="asset-image-gallery"]')?.getAttribute('data-single'), 'true')
  assert.ok(rawRequests.some(({ id, authorization }) => id === threadImage.id && authorization === 'Bearer test-token'))
})

test('persisted messages can be bookmarked from both chat lanes and stay in sync with the Library', async (context) => {
  const server = createAssetServer()
  let finishSave!: () => void
  const waitForSave = new Promise<void>((resolve) => { finishSave = resolve })
  server.beforeBookmark = () => waitForSave
  const { act, click, query, until, client } = await mountWorkspace(context, ['/library'], server, [
    mainUser, mainReply, threadUser, { ...threadReply, content: '' },
    { ...mainReply, id: MessageId.make('msg-system'), seq: EventSeq.make(3), role: 'system' },
  ])
  const selector = (id: string) => `[data-testid="message-bookmark-${id}"]`
  const button = (id: string) => query<HTMLButtonElement>(selector(id))
  const pressed = (id: string, value: boolean) => {
    const bookmark = button(id)
    return bookmark?.getAttribute('aria-pressed') === String(value) && !bookmark.disabled
  }
  const card = `[data-testid="library-card-library/${mainUser.id}.md"]`
  const library = '[data-testid="sidebar-library-button"]'
  const main = '[data-testid="sidebar-main-button"]'

  await until(() => query(`[data-testid="library-card-${auditId}"]`))
  await click(main)
  await until(() => pressed(mainUser.id, false) && pressed(mainReply.id, false))
  assert.equal(button('msg-system'), null)
  await act(() => client.setQueryData(queryKeys.streaming, {
    'pending-draft': { id: 'pending-draft', threadId: null, content: '正在生成', updatedAt: mainReply.createdAt },
  }))
  await until(() => query('[data-testid="streaming-draft-pending-draft"]'))
  assert.equal(query('[data-testid="streaming-draft-pending-draft"] button[aria-pressed]'), null)

  await act(async () => {
    button(mainUser.id)!.click()
    button(mainUser.id)!.click()
  })
  await until(() => button(mainUser.id)?.disabled && server.bookmarkWrites.length === 1)
  assert.equal(button(mainUser.id)?.getAttribute('aria-busy'), 'true')
  finishSave()
  await until(() => pressed(mainUser.id, true))
  assert.equal(button(mainUser.id)?.querySelector('svg')?.getAttribute('fill'), 'currentColor')
  assert.match(button(mainUser.id)?.getAttribute('aria-label') ?? '', /取消收藏/)
  assert.equal(query(`[data-testid="asset-capsule-library/${mainUser.id}.md"]`), null)

  await click(library)
  await until(() => query(card))
  await click(`[data-testid="library-open-library/${mainUser.id}.md"]`)
  await until(() => query('[data-testid="library-archive-button"]'))
  await click('[data-testid="library-archive-button"]')
  await until(() => query('[data-testid="library-restore-button"]'))
  await click(main)
  await until(() => pressed(mainUser.id, false))
  await click(library)
  await click('[data-testid="library-scope-archived"]')
  const openMainBookmark = `[data-testid="library-open-library/${mainUser.id}.md"]`
  await until(() => query(openMainBookmark))
  await click(openMainBookmark)
  await until(() => query('[data-testid="library-restore-button"]'))
  await click('[data-testid="library-restore-button"]')
  await until(() => query('[data-testid="library-archive-button"]'))
  await click(main)
  await until(() => pressed(mainUser.id, true))

  await click(`[data-testid="sidebar-thread-${thread.id}"]`)
  await until(() => pressed(threadUser.id, false) && pressed(threadReply.id, false))
  await click(selector(threadReply.id))
  await until(() => pressed(threadReply.id, true))
  await click(main)
  await until(() => pressed(mainUser.id, true))
  await click(selector(mainUser.id))
  await until(() => pressed(mainUser.id, false))
  await click(library)
  await until(() => query(`[data-testid="library-card-library/${threadReply.id}.md"]`) && !query(card))
  assert.deepEqual(server.bookmarkWrites, [
    `PUT ${mainUser.id}`, `PUT ${threadReply.id}`, `DELETE ${mainUser.id}`,
  ])
  assert.deepEqual(server.patches, [
    { id: `library/${mainUser.id}.md`, body: { status: 'archived' } },
    { id: `library/${mainUser.id}.md`, body: { status: 'active' } },
  ])
})

test('a failed bookmark shows the top notice and can be retried from the message', async (context) => {
  const server = createAssetServer({
    beforeBookmark: async () => Response.json({ error: '消息收藏路径不可用' }, { status: 409 }),
  })
  const { click, query, text, until } = await mountWorkspace(context, ['/'], server, [mainUser])
  const selector = `[data-testid="message-bookmark-${mainUser.id}"]`
  const button = () => query<HTMLButtonElement>(selector)
  await until(() => button() && !button()?.disabled)
  await click(selector)
  await until(() => text('div:has(> button[aria-label="关闭提示"]) > [role="status"]').includes('消息收藏路径不可用'))
  await until(() => button()?.getAttribute('aria-pressed') === 'false' && !button()?.disabled)
  assert.deepEqual(server.bookmarkWrites, [`PUT ${mainUser.id}`])
  assert.ok(!server.items.some((item) => item.zone === 'library' && item.messageId === mainUser.id))

  delete server.beforeBookmark
  await click(selector)
  await until(() => button()?.getAttribute('aria-pressed') === 'true')
})
