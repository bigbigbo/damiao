import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { EventSeq, type AgentEvent, type Bootstrap } from '@damiao/contracts'
import { QueryClient } from '@tanstack/react-query'
import { Effect } from 'effect'
import { queryKeys, type MiniAppUpdateNotice } from '../src/queries/keys.js'
import { applyBootstrapSnapshot, applySseEvent } from '../src/queries/sync.js'
import { createApiClient } from '../src/services/api.js'
import {
  MINI_APP_BRIDGE_CHANNEL,
  MINI_APP_IFRAME_CSP,
  MINI_APP_SANDBOX_ATTR,
  TRUSTED_BUILTIN_POPUP_SANDBOX_ATTR,
  buildSandboxedSrcDoc,
  createSandboxNonce,
  getMiniAppSandboxAttr,
  isSafeGithubPrUrl,
  parseBridgeMessage,
} from '../src/services/mini-app-sandbox.js'

const SECRET_TOKEN = 'f'.repeat(64)

test('Mini-App iframe sandbox attribute forbids allow-same-origin and CSP blocks direct network requests without leaking Token', () => {
  assert.equal(MINI_APP_SANDBOX_ATTR, 'allow-scripts')
  assert.equal(MINI_APP_SANDBOX_ATTR.includes('allow-same-origin'), false)
  assert.match(MINI_APP_IFRAME_CSP, /default-src 'none'/)
  assert.match(MINI_APP_IFRAME_CSP, /connect-src 'none'/)
  // Only HTTP response headers support frame-ancestors, never a srcdoc meta tag.
  assert.doesNotMatch(MINI_APP_IFRAME_CSP, /frame-ancestors/)

  const nonce = createSandboxNonce()
  const untrustedHtml = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="connect-src *"><title>Test</title></head><body>Hi</body></html>`
  const srcDoc = buildSandboxedSrcDoc(untrustedHtml, nonce)

  // Host strict CSP replaces any untrusted CSP meta tag.
  assert.equal(srcDoc.includes('connect-src *'), false)
  assert.match(srcDoc, /connect-src 'none'/)
  assert.match(srcDoc, /window\.damiao/)
  assert.equal(srcDoc.includes(nonce), true)
  assert.equal(srcDoc.includes(SECRET_TOKEN), false)
  assert.equal(srcDoc.includes('Authorization'), false)
})

test('desktop srcdoc authorizes inline bridge and app scripts without granting external script access', (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'document', original)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { querySelector: (selector: string) => selector === 'script[data-damiao-desktop]' ? { nonce: 'page-nonce' } : null },
  })
  const html = '<script>init()</script><script src="https://example.org/app.js"></script>'
  for (const previewOnly of [true, false]) {
    const srcDoc = buildSandboxedSrcDoc(html, 'bridge-nonce', { previewOnly })
    assert.equal(srcDoc.match(/<script nonce="page-nonce">/g)?.length, 2)
    assert.match(srcDoc, /<script src=/)
    assert.match(srcDoc, /connect-src 'none'/)
  }
})

test('parseBridgeMessage enforces channel and per-instance nonce validation', () => {
  const nonce = 'nonce-123'

  // Wrong nonce is strictly ignored.
  assert.equal(
    parseBridgeMessage(
      {
        channel: MINI_APP_BRIDGE_CHANNEL,
        nonce: 'wrong-nonce',
        type: 'rpc:request',
        requestId: 'rpc-1',
        method: 'GET',
        path: '/items',
      },
      nonce,
    ),
    null,
  )

  // Valid RPC request parses cleanly.
  assert.deepEqual(
    parseBridgeMessage(
      {
        channel: MINI_APP_BRIDGE_CHANNEL,
        nonce,
        type: 'rpc:request',
        requestId: 'rpc-1',
        method: 'put',
        path: '/items',
        query: { filter: 'open' },
        body: { item: 'web' },
      },
      nonce,
    ),
    {
      kind: 'rpc:request',
      requestId: 'rpc-1',
      method: 'PUT',
      path: '/items',
      query: { filter: 'open' },
      body: { item: 'web' },
    },
  )

  // Valid runtime error parses cleanly.
  assert.deepEqual(
    parseBridgeMessage(
      {
        channel: MINI_APP_BRIDGE_CHANNEL,
        nonce,
        type: 'rpc:runtime_error',
        message: 'Script boom',
      },
      nonce,
    ),
    {
      kind: 'rpc:runtime_error',
      message: 'Script boom',
    },
  )
})

test('isSafeGithubPrUrl accepts only canonical GitHub PR and comment anchor URLs, and rpc:github_pr is removed', () => {
  const url = 'https://github.com/acme/repo/pull/42'
  assert.equal(isSafeGithubPrUrl(url), true)
  assert.equal(isSafeGithubPrUrl('https://github.com/acme/repo/pull/42#discussion_r987654'), true)
  assert.equal(isSafeGithubPrUrl('https://github.com/acme/repo/pull/42#issuecomment-12345'), true)
  assert.equal(isSafeGithubPrUrl('https://github.com/acme/repo/pull/42#pullrequestreview-99'), true)
  // Script-driven rpc:github_pr navigation channel is completely removed
  assert.equal(parseBridgeMessage({ channel: MINI_APP_BRIDGE_CHANNEL, nonce: 'one', type: 'rpc:github_pr', url }, 'one'), null)
  for (const unsafe of [
    'javascript:alert(1)',
    'https://github.com.evil.test/acme/repo/pull/42',
    'https://github.com@evil.test/acme/repo/pull/42',
    'https://github.com/acme/../pull/42',
    'https://github.com/acme/repo/issues/42',
    url + '?next=https://evil.test',
    url + '#bad/path',
    url + '#',
  ]) {
    assert.equal(isSafeGithubPrUrl(unsafe), false)
  }
})

test('getMiniAppSandboxAttr grants escaped popups strictly when Daemon verifies trustedBuiltinPopups and never in preview', () => {
  assert.equal(getMiniAppSandboxAttr({ trustedBuiltinPopups: true }), TRUSTED_BUILTIN_POPUP_SANDBOX_ATTR)
  assert.equal(TRUSTED_BUILTIN_POPUP_SANDBOX_ATTR.includes('allow-popups'), true)
  assert.equal(TRUSTED_BUILTIN_POPUP_SANDBOX_ATTR.includes('allow-popups-to-escape-sandbox'), true)
  assert.equal(TRUSTED_BUILTIN_POPUP_SANDBOX_ATTR.includes('allow-same-origin'), false)
  assert.equal(getMiniAppSandboxAttr({ trustedBuiltinPopups: true, previewOnly: true }), MINI_APP_SANDBOX_ATTR)
  assert.equal(getMiniAppSandboxAttr({ trustedBuiltinPopups: false }), MINI_APP_SANDBOX_ATTR)
  assert.equal(getMiniAppSandboxAttr(), MINI_APP_SANDBOX_ATTR)

  // Bridge script does not expose openGithubPullRequest and copies query keys safely without __proto__
  const srcDoc = buildSandboxedSrcDoc('<!doctype html><html><head></head><body></body></html>', 'nonce-safe-query')
  const scriptMatch = srcDoc.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(scriptMatch)
  const posted: unknown[] = []
  const fakeWindow: Record<string, unknown> = {
    parent: { postMessage(msg: unknown) { posted.push(msg) } },
    addEventListener() {},
  }
  runInNewContext(scriptMatch[1]!, { window: fakeWindow, URLSearchParams })
  const damiao = fakeWindow.damiao as Record<string, unknown>
  assert.equal('openGithubPullRequest' in damiao, false)
  void (damiao.request as (...args: unknown[]) => Promise<unknown>)({
    method: 'GET',
    path: '/items?__proto__=polluted&ok=1',
    query: JSON.parse('{"__proto__":{"polluted":true},"safe":"yes"}'),
  })
  const parsed = parseBridgeMessage(posted[0], 'nonce-safe-query')
  assert.deepEqual(parsed, {
    kind: 'rpc:request',
    requestId: 'rpc-1',
    method: 'GET',
    path: '/items',
    query: { safe: 'yes', ok: '1' },
    body: undefined,
  })
})

test('invokeMiniAppApi forwards Bearer header outside iframe and app.updated SSE updates Query cache', async () => {
  const observed: Array<{ url: string; method: string; auth: string | null }> = []
  const updatedBootstrap: Bootstrap = {
    messages: [],
    nextBefore: null,
    cursorSeq: EventSeq.make(9),
    lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
    brief: [],
    pendingDecisions: [],
    enabledMiniApps: [{ id: 'pr-radar', name: 'PR Radar', version: 'v2', previousVersion: 'v1' }],
  }

  const api = createApiClient({
    baseUrl: 'http://127.0.0.1:17471',
    getToken: () => SECRET_TOKEN,
    fetchImpl: async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const headers = new Headers(init?.headers)
      observed.push({ url, method, auth: headers.get('Authorization') })

      if (url.includes('/v1/bootstrap')) {
        return new Response(JSON.stringify(updatedBootstrap), { status: 200 })
      }
      if (url.includes('/v1/apps/pr-radar/api/comment')) {
        return new Response(
          JSON.stringify({ status: 'pending_decision', decisionId: 'dec-99', kind: 'external_write' }),
          { status: 202 },
        )
      }
      return new Response(JSON.stringify({ items: ['repo-a'] }), { status: 200 })
    },
  })

  const gated = await Effect.runPromise(
    api.invokeMiniAppApi('pr-radar', { method: 'POST', path: '/comment', body: { text: 'LGTM' } }),
  )
  assert.equal(gated.status, 202)
  assert.equal(observed[0]?.auth, `Bearer ${SECRET_TOKEN}`)
  assert.equal(observed[0]?.url.includes(SECRET_TOKEN), false)

  const queryClient = new QueryClient()
  applyBootstrapSnapshot(queryClient, {
    ...updatedBootstrap,
    cursorSeq: EventSeq.make(5),
    enabledMiniApps: [{ id: 'pr-radar', name: 'PR Radar', version: 'v1', previousVersion: null }],
  })

  const sseEvent: AgentEvent = {
    seq: EventSeq.make(9),
    type: 'app.updated',
    entityId: 'pr-radar',
    version: 1,
    summary: { appId: 'pr-radar', version: 'v2', action: 'enabled' },
    createdAt: '2026-11-21T12:00:00.000Z',
  }
  await applySseEvent(queryClient, api, sseEvent)

  const notices = queryClient.getQueryData<Record<string, MiniAppUpdateNotice>>(
    queryKeys.miniAppUpdates,
  )
  assert.equal(notices?.['pr-radar']?.seq, 9)
  assert.equal(notices?.['pr-radar']?.action, 'enabled')
  assert.equal(notices?.['pr-radar']?.version, 'v2')
})

test('window.damiao.request normalizes object, fetch-style, and positional call signatures without [OBJECT OBJECT]', async () => {
  const nonce = 'nonce-call-styles'
  const srcDoc = buildSandboxedSrcDoc('<!doctype html><html><head></head><body></body></html>', nonce)
  const scriptMatch = srcDoc.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(scriptMatch)

  const posted: unknown[] = []
  let messageListener: ((event: { data: unknown }) => void) | null = null
  const fakeWindow: Record<string, unknown> = {
    parent: {
      postMessage(msg: unknown) {
        posted.push(msg)
        const rec = msg as { requestId?: string }
        if (rec.requestId && messageListener) {
          messageListener({
            data: {
              channel: MINI_APP_BRIDGE_CHANNEL,
              nonce,
              type: 'rpc:response',
              requestId: rec.requestId,
              ok: true,
              status: 200,
              body: { ok: true },
            },
          })
        }
      },
    },
    addEventListener(type: string, fn: (event: { data: unknown }) => void) {
      if (type === 'message') messageListener = fn
    },
  }

  runInNewContext(scriptMatch[1]!, { window: fakeWindow, URLSearchParams })
  const damiao = fakeWindow.damiao as {
    request: (...args: unknown[]) => Promise<unknown>
  }

  // 1. Object signature: request({ method, path, body, query })
  await damiao.request({
    method: 'post',
    path: '/todos',
    body: { title: 'Buy milk' },
    query: { status: 'all' },
  })
  const first = parseBridgeMessage(posted[0], nonce)
  assert.deepEqual(first, {
    kind: 'rpc:request',
    requestId: 'rpc-1',
    method: 'POST',
    path: '/todos',
    body: { title: 'Buy milk' },
    query: { status: 'all' },
  })

  // 2. Fetch-like signature: request('/todos?status=active', { method, body })
  await damiao.request('/todos?status=active', {
    method: 'patch',
    body: JSON.stringify({ id: 'todo-1', completed: true }),
  })
  const second = parseBridgeMessage(JSON.parse(JSON.stringify(posted[1])), nonce)
  assert.deepEqual(second, {
    kind: 'rpc:request',
    requestId: 'rpc-2',
    method: 'PATCH',
    path: '/todos',
    body: { id: 'todo-1', completed: true },
    query: { status: 'active' },
  })

  // 3. Positional signature: request('GET', '/todos', undefined, { status: 'completed' })
  await damiao.request('GET', '/todos', undefined, { status: 'completed' })
  const third = parseBridgeMessage(posted[2], nonce)
  assert.deepEqual(third, {
    kind: 'rpc:request',
    requestId: 'rpc-3',
    method: 'GET',
    path: '/todos',
    body: undefined,
    query: { status: 'completed' },
  })
})
