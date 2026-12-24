import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { mountDom } from './workspace-dom.js'

test('remote App saves, replaces and clears the stored token across reloads, including on 401', async (context) => {
  const { window, restore } = mountDom('https://remote.example.test')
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
  context.after(async () => {
    await act(() => root.unmount())
    client.clear()
    fetchMock.mock.restore()
    restore()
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
  await submitToken('#settings-daemon-token', updatedToken)
  assert.equal(window.localStorage.getItem(tokenKey), updatedToken, 'replacement persists before bootstrap completes')
  await act(() => releaseUpdate?.())
  await mount('reload-with-updated-token')
  assert.equal(bootstrapTokens.at(-1), `Bearer ${updatedToken}`)
  assert.equal(query('#daemon-token-input'), null)

  await openSettings()
  const clear = [...window.document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    .find((button) => button.textContent === '清除凭证')
  assert.ok(clear && !clear.disabled)
  await act(() => clear.click())
  assert.equal(window.localStorage.getItem(tokenKey), null)
  const callsAfterClear = bootstrapTokens.length
  await mount('reload-after-clear')
  assert.ok(query('#daemon-token-input'))
  assert.equal(bootstrapTokens.length, callsAfterClear)

  window.localStorage.setItem(tokenKey, rejectedToken)
  await mount('reload-with-rejected-token')
  assert.equal(bootstrapTokens.at(-1), `Bearer ${rejectedToken}`)
  assert.ok(query('#daemon-token-input'))
  assert.equal(window.localStorage.getItem(tokenKey), null)
  const callsAfter401 = bootstrapTokens.length
  await mount('reload-after-401')
  assert.ok(query('#daemon-token-input'))
  assert.equal(bootstrapTokens.length, callsAfter401)
})
