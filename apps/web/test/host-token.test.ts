import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { JSDOM } from 'jsdom'
import { queryKeys } from '../src/queries/keys.js'
import { readHostCredentials } from '../src/services/host-credentials.js'
import { emptyAuthRegistry } from '../src/tea/providerAuth.js'
import { brain, catalog, fixtureTime, models, provider } from './onboarding-fixtures.js'

test('host credential priority clears one-time input while preserving unrelated URL state', () => {
  const dom = new JSDOM('', { url: 'http://localhost:5174/focus?limit=1#pair=fragment&view=day' })
  const host = dom.window as Parameters<typeof readHostCredentials>[0]
  try {
    host.localStorage.setItem('damiao.host-token', 'saved')
    host.__DAMIAO_PAIR_CODE__ = 'injected'
    host.__DAMIAO_TOKEN__ = 'development'
    assert.deepEqual(readHostCredentials(host), { initialPairCode: 'fragment' })
    assert.equal(host.location.href, 'http://localhost:5174/focus?limit=1#view=day')
    assert.equal(host.__DAMIAO_PAIR_CODE__, undefined)
    host.__DAMIAO_PAIR_CODE__ = 'injected'
    assert.deepEqual(readHostCredentials(host), { initialToken: 'saved' })
    assert.equal(host.__DAMIAO_PAIR_CODE__, undefined)
    host.localStorage.clear()
    host.__DAMIAO_PAIR_CODE__ = 'injected'
    assert.deepEqual(readHostCredentials(host), { initialPairCode: 'injected' })
    assert.deepEqual(readHostCredentials(host), { initialToken: 'development' })
    delete host.__DAMIAO_TOKEN__
    assert.deepEqual(readHostCredentials(host), {})
  } finally { dom.window.close() }
})

test('remote App saves, replaces and clears the stored token across reloads, including on 401', async (context) => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://remote.example.test', pretendToBeVisual: true })
  const { window } = dom
  const globals = {
    window, self: window, document: window.document, scrollTo() {}, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement,
    MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    ResizeObserver: class { observe() {} disconnect() {} }, IS_REACT_ACT_ENVIRONMENT: true,
  }
  const oldGlobals = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.assign(globalThis, globals)
  window.matchMedia = (media) => Object.assign(new window.EventTarget(), { media, matches: false })
  window.HTMLElement.prototype.scrollIntoView = () => {}

  const tokenKey = 'damiao.host-token'
  const initialToken = 'a'.repeat(64)
  const updatedToken = 'b'.repeat(64)
  const rejectedToken = 'c'.repeat(64)
  const bootstrapTokens: (string | null)[] = []
  let releaseUpdate: (() => void) | undefined
  const updatedBootstrap = new Promise<void>((resolve) => { releaseUpdate = resolve })
  const fetchMock = context.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const bearer = new Headers(init?.headers).get('Authorization')
    if (url.startsWith('/v1/bootstrap')) {
      bootstrapTokens.push(bearer)
      if (bearer === `Bearer ${rejectedToken}`) return Response.json({ error: 'Unauthorized' }, { status: 401 })
      if (bearer === `Bearer ${updatedToken}`) await updatedBootstrap
      return Response.json({
        messages: [], nextBefore: null, cursorSeq: 0, lastSeen: { userLastSeenSeq: 0, version: 0 },
        brief: [], pendingDecisions: [], enabledMiniApps: [],
      })
    }
    if (url.startsWith('/v1/events/stream')) {
      return new Response(new ReadableStream({
        start(controller) { init?.signal?.addEventListener('abort', () => controller.close(), { once: true }) },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (url === '/v1/system/soul') return Response.json({ name: 'Nova', personality: '简短回复。' })
    return Response.json({}, { status: 404 })
  })

  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { App } = await import('../src/App.js')
  const { createWorkspaceRouter } = await import('../src/router.js')
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const scopedCache = [
    [queryKeys.providers, catalog([provider('fixture')])],
    [queryKeys.providerModels('fixture'), { providerId: 'fixture', models }],
    [queryKeys.providerAuthSessions, emptyAuthRegistry],
    [[...queryKeys.providerAuthSessions, 'poll'], true],
    [queryKeys.localRuntimes, { checkedAt: fixtureTime, candidates: [] }],
    [queryKeys.brainModelSettings, { ...brain, models: [] }],
  ] as const
  const seedPriorHost = () => { for (const [key, data] of scopedCache) client.setQueryData<unknown>(key, data) }
  const assertPriorHostCleared = () => {
    for (const [key] of scopedCache) assert.equal(client.getQueryData(key), undefined, `Stale host cache: ${key.join('/')}`)
  }
  context.after(async () => {
    await act(() => root.unmount())
    client.clear()
    fetchMock.mock.restore()
    window.close()
    for (const [key, descriptor] of oldGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const query = <ElementType extends HTMLElement = HTMLElement>(selector: string) => window.document.querySelector<ElementType>(selector)
  const mount = (key: string) => {
    const router = createWorkspaceRouter(App, createMemoryHistory())
    return act(() => root.render(createElement(QueryClientProvider, { client }, createElement(RouterProvider, { key, router }))))
  }
  const openSettings = () => act(() => query('[data-testid="sidebar-settings-button"]')!.click())
  async function submitToken(selector: string, token: string) {
    const input = query<HTMLInputElement>(selector)!
    await act(() => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, token)
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    const submit = input.form!.querySelector('button[type="submit"]')!
    assert.equal(submit.disabled, false)
    await act(() => submit.click())
  }

  assert.equal(Reflect.has(window, '__DAMIAO_TOKEN__'), false)
  await mount('initial')
  await submitToken('#daemon-token-input', initialToken)
  assert.equal(window.localStorage.getItem(tokenKey), initialToken)
  assert.deepEqual(bootstrapTokens, [`Bearer ${initialToken}`])
  for (let attempt = 0; attempt < 20 && window.document.title !== 'Nova'; attempt++) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)))
  }
  assert.equal(window.document.title, 'Nova')

  await openSettings()
  seedPriorHost()
  await submitToken('#settings-daemon-token', updatedToken)
  assert.equal(window.localStorage.getItem(tokenKey), updatedToken, 'replacement persists before bootstrap completes')
  assertPriorHostCleared()
  assert.equal(query<HTMLButtonElement>('[aria-label="发送消息"]')?.disabled, true)
  assert.doesNotMatch(window.document.body.textContent ?? '', /桌边待命/)
  await act(() => releaseUpdate?.())
  await mount('reload-with-updated-token')
  assert.equal(bootstrapTokens.at(-1), `Bearer ${updatedToken}`)
  assert.equal(query('#daemon-token-input'), null)

  await openSettings()
  const clear = [...window.document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    .find((button) => button.textContent === '清除凭证')
  assert.ok(clear && !clear.disabled)
  seedPriorHost()
  await act(() => clear.click())
  assert.equal(window.localStorage.getItem(tokenKey), null)
  assertPriorHostCleared()
  const callsAfterClear = bootstrapTokens.length
  await mount('reload-after-clear')
  assert.ok(query('#daemon-token-input'))
  assert.equal(bootstrapTokens.length, callsAfterClear)

  window.localStorage.setItem(tokenKey, rejectedToken)
  seedPriorHost()
  await mount('reload-with-rejected-token')
  assert.equal(bootstrapTokens.at(-1), `Bearer ${rejectedToken}`)
  assert.ok(query('#daemon-token-input'))
  assert.equal(window.localStorage.getItem(tokenKey), null)
  assertPriorHostCleared()
  const callsAfter401 = bootstrapTokens.length
  await mount('reload-after-401')
  assert.ok(query('#daemon-token-input'))
  assert.equal(bootstrapTokens.length, callsAfter401)
})
