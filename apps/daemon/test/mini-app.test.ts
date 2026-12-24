import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  Bootstrap,
  ClientRequestId,
  MiniAppId,
  MiniAppRefreshResult,
  type AgentEvent,
  type Decision,
  type MessageResult,
  type MiniAppManifest,
} from '@damiao/contracts'
import { Effect, Layer, Schema } from 'effect'
import { BrainInference, type InferenceRequest } from '../src/contexts/brain/domain.js'
import { MiniAppHost, type MiniAppHostOptions } from '../src/contexts/mini-app/index.js'
import { startDaemon } from '../src/edge/server.js'
import { offlineHerdr } from './fixtures/offline-herdr.js'
import { DaemonConfig } from '../src/platform/config.js'
import { PluginHost } from '../src/platform/plugin-host.js'

function command(expectedVersion = 0) {
  return { clientRequestId: ClientRequestId.make(randomUUID()), expectedVersion }
}

async function fixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'damiao-miniapp-test-'))
  const directory = join(root, 'state')
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  context.after(async () => {
    try {
      await daemon?.stop()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  async function start(options: {
    infer?: BrainInference['Service']['infer']
    miniApp?: MiniAppHostOptions
  } = {}) {
    const previous = process.env.DAMIAO_DIR
    process.env.DAMIAO_DIR = directory
    try {
      daemon = await startDaemon({
        herdrGateway: offlineHerdr,
        port: 0,
        inference: options.infer ? Layer.succeed(BrainInference, { infer: options.infer }) : undefined,
        miniApp: options.miniApp,
      })
    } finally {
      if (previous === undefined) delete process.env.DAMIAO_DIR
      else process.env.DAMIAO_DIR = previous
    }

    const run = daemon.runtime.runPromise
    const { token } = await run(DaemonConfig)
    const plugins = await run(PluginHost)
    const miniAppHost = await run(MiniAppHost)
    const address = daemon.server.address()
    assert.ok(address && typeof address === 'object')
    const url = `http://127.0.0.1:${address.port}/v1`
    const headers = { Authorization: `Bearer ${token}` }

    async function request<Result>(
      route: string,
      expectedStatus: number,
      init?: { method?: string; body?: unknown },
    ): Promise<{ status: number; body: Result; response: Response }> {
      const response = await fetch(`${url}${route}`, {
        method: init?.method ?? (init?.body !== undefined ? 'POST' : 'GET'),
        headers: {
          ...headers,
          ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(5000),
      })
      const body = (await response.json()) as Result
      assert.equal(response.status, expectedStatus, JSON.stringify(body))
      return { status: response.status, body, response }
    }

    async function connectEvents(after = 0) {
      const controller = new AbortController()
      context.after(() => controller.abort())
      const response = await fetch(`${url}/events/stream?after=${after}`, {
        headers,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      })
      assert.equal(response.status, 200)
      assert.ok(response.body)
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      let buffer = ''

      async function nextEvent(): Promise<AgentEvent> {
        while (true) {
          const boundary = buffer.indexOf('\n\n')
          if (boundary === -1) {
            const chunk = await reader.read()
            assert.equal(chunk.done, false, 'SSE closed unexpectedly')
            buffer += chunk.value
            continue
          }
          const block = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          if (block.startsWith(':')) continue
          const lines = block.split('\n')
          const id = lines.find((line) => line.startsWith('id: '))?.slice(4)
          const data = lines.find((line) => line.startsWith('data: '))?.slice(6)
          if (id && data) return JSON.parse(data) as AgentEvent
        }
      }

      return {
        close: () => controller.abort(),
        async until(predicate: (event: AgentEvent) => boolean) {
          while (true) {
            const event = await nextEvent()
            if (predicate(event)) return event
          }
        },
      }
    }

    return { ...daemon, url, token, headers, run, plugins, miniAppHost, request, connectEvents }
  }

  return { root, directory, start }
}

const taskBoardManifest = (version: string): MiniAppManifest => ({
  id: MiniAppId.make('task-board'),
  name: 'Task Board',
  version,
  description: 'Shared watchlist mini-app for bidirectional tests',
  uiEntry: 'ui/index.html',
  serverEntry: 'server/index.mjs',
  permissions: ['demo.read'],
  endpoints: [
    { method: 'GET', path: '/items', description: 'List stored items' },
    { method: 'PUT', path: '/items', description: 'Add an item to storage' },
  ],
})

const taskBoardFiles = (versionLabel: string): Record<string, string> => ({
  'ui/index.html': `<!doctype html><html><head><link rel="stylesheet" href="./style.css"><script src="https://evil.example/steal.js"></script></head><body><main id="app">${versionLabel}</main><script src="./app.js"></script></body></html>`,
  'ui/style.css': 'body { font-family: sans-serif; }',
  'ui/app.js': `window.__APP_VERSION__ = ${JSON.stringify(versionLabel)};`,
  'server/index.mjs': `
export default async function handle(req, ctx) {
  const readItems = async () => (await ctx.files.readJson('items.json')) ?? []
  if (req.method === 'GET' && req.path === '/items') {
    return { status: 200, body: { version: ${JSON.stringify(versionLabel)}, items: await readItems() } }
  }
  if (req.method === 'PUT' && req.path === '/items') {
    const items = await readItems()
    const next = req.body && typeof req.body.item === 'string' ? req.body.item : null
    if (next && !items.includes(next)) items.push(next)
    await ctx.files.writeJson('items.json', items)
    return { status: 200, body: { version: ${JSON.stringify(versionLabel)}, items } }
  }
  return { status: 404, body: { error: 'Not found' } }
}
`,
})

test('an installed Mini-App serves only its preview until the enable decision is approved, then UI writes emit app.updated', async (context) => {
  const { directory, start } = await fixture(context)
  const daemon = await start()

  // 1. Install v1 with proposeEnable (NOT enabled yet).
  const installed = await daemon.request<{
    appId: string
    version: string
    enabledVersion: string | null
    decisionId: string | null
  }>('/apps/install', 201, {
    body: {
      appId: 'task-board',
      version: 'v1',
      manifest: taskBoardManifest('v1'),
      files: taskBoardFiles('v1'),
      proposeEnable: true,
    },
  })
  assert.equal(installed.body.enabledVersion, null)
  assert.ok(installed.body.decisionId)

  // Before approval: nothing is enabled, the API and the live UI are closed, only the preview works.
  const bootBefore = await daemon.request<Bootstrap>('/bootstrap', 200)
  assert.deepEqual(Schema.decodeUnknownSync(Bootstrap)(bootBefore.body).enabledMiniApps, [])
  assert.deepEqual(bootBefore.body.pendingDecisions.map(({ id, kind }) => [id, kind]), [[installed.body.decisionId, 'app_enable']])
  await daemon.request('/apps/task-board/api/items', 404)
  assert.equal((await daemon.request<{ code: string }>('/apps/task-board/ui', 404)).body.code, 'not_enabled')
  const listed = await daemon.request<{
    enabled: unknown[]
    installed: { id: string; enabledVersion: string | null; pendingVersion: string | null; versions: string[] }[]
  }>('/apps', 200)
  assert.deepEqual(listed.body.enabled, [])
  assert.deepEqual(
    listed.body.installed.map(({ id, enabledVersion, pendingVersion, versions }) => ({ id, enabledVersion, pendingVersion, versions })),
    [{ id: 'task-board', enabledVersion: null, pendingVersion: 'v1', versions: ['v1'] }],
  )

  // Preview inlines local assets and strips external scripts.
  const preview = await daemon.request<{ html: string; version: string; csp: string }>(
    '/apps/task-board/preview/v1',
    200,
  )
  assert.equal(preview.body.version, 'v1')
  assert.match(preview.body.csp, /connect-src 'none'/)
  assert.equal(preview.body.html.includes('evil.example'), false)
  assert.match(preview.body.html, /window\.__APP_VERSION__ = "v1"/)
  assert.match(preview.body.html, /font-family: sans-serif/)

  // 2. Approving the app_enable decision atomically switches the current symlink and broadcasts app.updated.
  const stream = await daemon.connectEvents(bootBefore.body.cursorSeq)
  const pendingDecision = await daemon.request<Decision>(`/decisions/${installed.body.decisionId}`, 200)
  assert.equal(pendingDecision.body.kind, 'app_enable')
  const { appId, version, currentVersion, permissions } = pendingDecision.body.proposal as Record<string, unknown>
  assert.deepEqual([appId, version, currentVersion, permissions], ['task-board', 'v1', null, ['demo.read']])
  const approved = await daemon.request<Decision>(`/decisions/${installed.body.decisionId}/answer`, 200, {
    body: { ...command(pendingDecision.body.version), status: 'approved', answer: { enabled: true } },
  })
  assert.equal(approved.body.status, 'approved')
  const enableEvent = await stream.until((event) => event.type === 'app.updated')
  assert.equal(enableEvent.entityId, 'task-board')

  const symlinkTarget = await readlink(join(directory, 'apps', 'task-board', 'current'))
  assert.equal(symlinkTarget, join('versions', 'v1'))

  const bootAfter = await daemon.request<Bootstrap>('/bootstrap', 200)
  assert.deepEqual(bootAfter.body.pendingDecisions, [])
  assert.equal(bootAfter.body.enabledMiniApps.length, 1)
  assert.equal(bootAfter.body.enabledMiniApps[0]?.id, 'task-board')
  assert.equal(bootAfter.body.enabledMiniApps[0]?.version, 'v1')
  assert.deepEqual(bootAfter.body.enabledMiniApps[0]?.permissions, ['demo.read'])

  // Raw UI route includes strict CSP header.
  const rawUi = await fetch(`${daemon.url}/apps/task-board/ui/raw`, { headers: daemon.headers })
  assert.equal(rawUi.status, 200)
  assert.match(rawUi.headers.get('content-security-policy') ?? '', /connect-src 'none'/)
  assert.match(await rawUi.text(), /window\.__APP_VERSION__ = "v1"/)

  // 3. UI writes via the HTTP proxy emit app.updated and are visible on the next read.
  const uiPut = await daemon.request<{ version: string; items: string[] }>('/apps/task-board/api/items', 200, {
    method: 'PUT',
    body: { item: 'web-repo' },
  })
  assert.deepEqual(uiPut.body, { version: 'v1', items: ['web-repo'] })
  const uiUpdateEvent = await stream.until((event) =>
    event.type === 'app.updated'
    && typeof event.summary === 'object' && event.summary !== null
    && 'source' in event.summary && event.summary.source === 'http',
  )
  assert.equal(uiUpdateEvent.entityId, 'task-board')
  stream.close()
  const uiGet = await daemon.request<{ version: string; items: string[] }>('/apps/task-board/api/items', 200)
  assert.deepEqual(uiGet.body, { version: 'v1', items: ['web-repo'] })
  await daemon.request('/apps/task-board/api/unknown', 404)

  // 4. A rejected enable proposal leaves the running version untouched.
  await daemon.request('/apps/install', 201, {
    body: { appId: 'task-board', version: 'v2', manifest: taskBoardManifest('v2'), files: taskBoardFiles('v2') },
  })
  const proposal = await daemon.request<Decision>('/apps/task-board/propose-enable', 201, { body: { version: 'v2' } })
  assert.equal(proposal.body.kind, 'app_enable')
  assert.equal((proposal.body.proposal as { currentVersion: string }).currentVersion, 'v1')
  await daemon.request<Decision>(`/decisions/${proposal.body.id}/answer`, 200, {
    body: { ...command(proposal.body.version), status: 'rejected' },
  })
  assert.equal((await daemon.request<Bootstrap>('/bootstrap', 200)).body.enabledMiniApps[0]?.version, 'v1')
})

test('GET and HEAD after ownership loss cannot recreate app data or start another worker', async (context) => {
  const { directory, start } = await fixture(context)
  const daemon = await start()
  await daemon.run(daemon.miniAppHost.installVersion({
    appId: MiniAppId.make('task-board'), version: 'v1', manifest: taskBoardManifest('v1'), files: taskBoardFiles('v1'),
  }))
  await daemon.run(daemon.miniAppHost.enableVersion(MiniAppId.make('task-board'), 'v1'))
  await daemon.request('/apps/task-board/api/items', 200)
  assert.equal(await daemon.run(daemon.miniAppHost.activeWorkerCount()), 1)

  const data = join(directory, 'apps', 'task-board', 'data')
  await rmdir(data)
  await rmdir(join(directory, 'daemon.lock'))
  for (const method of ['GET', 'HEAD']) {
    const res = await fetch(`${daemon.url}/apps/task-board/api/items`, { method, headers: daemon.headers })
    await res.text()
    assert.equal(res.status, 503)
  }
  await assert.rejects(stat(data), { code: 'ENOENT' })
  assert.equal(await daemon.run(daemon.miniAppHost.activeWorkerCount()), 0)
})

test('isolated worker strips host env, jails cwd, enforces IPC whitelist, isolates crash/timeout, and reclaims idle workers', async (context) => {
  const { directory, start } = await fixture(context)
  const prevSecret = process.env.DAMIAO_TEST_HOST_SECRET
  process.env.DAMIAO_TEST_HOST_SECRET = 'do-not-leak-me'
  context.after(() => {
    if (prevSecret === undefined) delete process.env.DAMIAO_TEST_HOST_SECRET
    else process.env.DAMIAO_TEST_HOST_SECRET = prevSecret
  })

  const daemon = await start({
    miniApp: { requestTimeoutMs: 1_000, idleTimeoutMs: 250 },
  })

  await daemon.run(daemon.plugins.register('fixture.read', async (params: unknown) => ({
    repoCount: 2,
    echo: params,
  })))

  const manifest: MiniAppManifest = {
    id: MiniAppId.make('sandbox-probe'),
    name: 'Sandbox Probe',
    version: 'v1',
    uiEntry: 'ui/index.html',
    serverEntry: 'server/index.mjs',
    permissions: ['fixture.read'],
    endpoints: [
      { method: 'GET', path: '/inspect', description: 'Inspect worker sandbox' },
      { method: 'POST', path: '/crash', description: 'Trigger uncaught crash' },
      { method: 'POST', path: '/hang', description: 'Trigger infinite loop timeout' },
    ],
  }

  await daemon.request('/apps/install', 201, {
    body: {
      appId: 'sandbox-probe',
      version: 'v1',
      manifest,
      files: {
        'ui/index.html': '<!doctype html><html><body>probe</body></html>',
        'server/index.mjs': `
export default async function handle(req, ctx) {
  if (req.path === '/inspect') {
    const allowed = await ctx.callHost('fixture.read', { org: 'acme' })
    let deniedError = null
    try {
      await ctx.callHost('jira.read', {})
    } catch (error) {
      deniedError = error.message
    }
    return {
      status: 200,
      body: {
        pid: process.pid,
        cwd: process.cwd(),
        hasToken: 'DAMIAO_TOKEN' in process.env,
        hasSecret: 'DAMIAO_TEST_HOST_SECRET' in process.env,
        hasDamiaoDir: 'DAMIAO_DIR' in process.env,
        allowed,
        deniedError,
      },
    }
  }
  if (req.path === '/crash') {
    setTimeout(() => { throw new Error('boom from mini-app worker') }, 5)
    return new Promise(() => {})
  }
  if (req.path === '/hang') {
    while (true) {}
  }
  return { status: 404, body: { error: 'unknown' } }
}
`,
      },
    },
  })
  await daemon.request('/apps/sandbox-probe/enable', 200, { body: { version: 'v1' } })

  // Lazily spawned on first request only.
  assert.equal(await daemon.run(daemon.miniAppHost.activeWorkerCount()), 0)

  const inspect1 = await daemon.request<{
    pid: number
    cwd: string
    hasToken: boolean
    hasSecret: boolean
    hasDamiaoDir: boolean
    allowed: { repoCount: number; echo: { org: string } }
    deniedError: string
  }>('/apps/sandbox-probe/api/inspect', 200)

  assert.notEqual(inspect1.body.pid, process.pid, 'Mini-App must run in a child process, never in Daemon')
  assert.equal(
    await realpath(inspect1.body.cwd),
    await realpath(join(directory, 'apps', 'sandbox-probe', 'data')),
  )
  assert.equal(inspect1.body.hasToken, false)
  assert.equal(inspect1.body.hasSecret, false)
  assert.equal(inspect1.body.hasDamiaoDir, false)
  assert.deepEqual(inspect1.body.allowed, { repoCount: 2, echo: { org: 'acme' } })
  assert.match(inspect1.body.deniedError, /Permission denied/)
  assert.equal(await daemon.run(daemon.miniAppHost.activeWorkerCount()), 1)

  // Uncaught crash returns structured 502 without harming Daemon or main chat.
  const crashed = await daemon.request<{ code: string; error: string }>('/apps/sandbox-probe/api/crash', 502, {
    method: 'POST',
    body: {},
  })
  assert.equal(crashed.body.code, 'crashed')
  const mainAfterCrash = await daemon.request<MessageResult>('/messages', 201, {
    body: { ...command(), content: 'Main chat stays healthy after mini-app crash' },
  })
  assert.equal(mainAfterCrash.body.message.content, 'Main chat stays healthy after mini-app crash')

  // Infinite loop hits timeout -> SIGKILL -> structured 504 -> Daemon still healthy & respawns fresh worker.
  const timedOut = await daemon.request<{ code: string; error: string }>('/apps/sandbox-probe/api/hang', 504, {
    method: 'POST',
    body: {},
  })
  assert.equal(timedOut.body.code, 'timeout')

  const inspect2 = await daemon.request<{ pid: number }>('/apps/sandbox-probe/api/inspect', 200)
  assert.notEqual(inspect2.body.pid, inspect1.body.pid)

  // Idle auto-reclaim terminates worker cleanly after idleTimeoutMs.
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(await daemon.run(daemon.miniAppHost.activeWorkerCount()), 0)
})

test('external write endpoints and non-read host calls always stop at a pending external_write decision', async (context) => {
  const { start } = await fixture(context)
  let sideEffectCount = 0
  const daemon = await start()

  await daemon.run(daemon.plugins.register('github.write', async () => {
    sideEffectCount += 1
    return { written: true }
  }))

  const manifest: MiniAppManifest = {
    id: MiniAppId.make('pr-gate-app'),
    name: 'PR Gate App',
    version: 'v1',
    uiEntry: 'ui/index.html',
    serverEntry: 'server/index.mjs',
    permissions: ['github.write'],
    endpoints: [
      {
        method: 'POST',
        path: '/comment',
        description: 'Post a comment to GitHub PR',
        writeExternal: true,
      },
      {
        method: 'POST',
        path: '/dynamic-external',
        description: 'Dynamically request external write via IPC',
      },
      {
        method: 'POST',
        path: '/sneak-capability',
        description: 'Attempt direct callHost on non-read capability',
      },
    ],
  }

  await daemon.request('/apps/install', 201, {
    body: {
      appId: 'pr-gate-app',
      version: 'v1',
      manifest,
      files: {
        'ui/index.html': '<!doctype html><html><body>gate</body></html>',
        'server/index.mjs': `
export default async function handle(req, ctx) {
  if (req.path === '/comment') {
    return { status: 200, body: { shouldNeverExecute: true } }
  }
  if (req.path === '/dynamic-external') {
    const pending = await ctx.requestExternalWrite({
      target: 'github:org/repo#99',
      draft: 'Release approved',
    })
    return { status: 200, body: pending }
  }
  if (req.path === '/sneak-capability') {
    const res = await ctx.callHost('github.write', { pr: 99 })
    return { status: 200, body: res }
  }
  return { status: 404, body: { error: 'unknown' } }
}
`,
      },
    },
  })
  await daemon.request('/apps/pr-gate-app/enable', 200, { body: { version: 'v1' } })
  type Gated = { status: string; decisionId: string; kind: string }
  const proposalOf = async (gated: Gated) => {
    assert.deepEqual([gated.status, gated.kind], ['pending_decision', 'external_write'])
    const decision = await daemon.request<Decision>(`/decisions/${gated.decisionId}`, 200)
    assert.deepEqual([decision.body.kind, decision.body.status], ['external_write', 'pending'])
    return decision.body.proposal as Record<string, unknown>
  }

  // 1. Static writeExternal endpoint via HTTP -> 202 pending_decision before the worker runs.
  const httpGate = await daemon.request<Gated>(
    '/apps/pr-gate-app/api/comment',
    202,
    { method: 'POST', body: { pr: 12, text: 'Ship it' } },
  )
  assert.equal((await proposalOf(httpGate.body)).target, 'pr-gate-app:/comment')
  assert.equal(await daemon.run(daemon.miniAppHost.activeWorkerCount()), 0)

  // 2. Dynamic IPC requestExternalWrite -> 202 pending_decision.
  const dynamicGate = await daemon.request<Gated>(
    '/apps/pr-gate-app/api/dynamic-external',
    202,
    { method: 'POST', body: {} },
  )
  const dynamicProposal = await proposalOf(dynamicGate.body)
  assert.deepEqual(
    [dynamicProposal.appId, dynamicProposal.target, dynamicProposal.draft],
    ['pr-gate-app', 'github:org/repo#99', 'Release approved'],
  )

  // 3. callHost on a non-read capability is intercepted into the decision gate and never executed.
  const sneakGate = await daemon.request<Gated>(
    '/apps/pr-gate-app/api/sneak-capability',
    202,
    { method: 'POST', body: {} },
  )
  assert.equal((await proposalOf(sneakGate.body)).capability, 'github.write')

  const allPending = await daemon.request<Decision[]>('/decisions', 200)
  assert.deepEqual(
    new Set(allPending.body.map(({ id }) => id)),
    new Set([httpGate.body.decisionId, dynamicGate.body.decisionId, sneakGate.body.decisionId]),
  )
  assert.equal(sideEffectCount, 0)
})

test('installing v2 keeps v1 serving until approved, then hot-swaps and supports one-click rollback', async (context) => {
  const { start } = await fixture(context)
  const daemon = await start()

  // Install and enable v1.
  await daemon.request('/apps/install', 201, {
    body: {
      appId: 'task-board',
      version: 'v1',
      manifest: taskBoardManifest('v1'),
      files: taskBoardFiles('v1'),
    },
  })
  await daemon.request('/apps/task-board/enable', 200, { body: { version: 'v1' } })

  // Seed data on v1.
  await daemon.request('/apps/task-board/api/items', 200, {
    method: 'PUT',
    body: { item: 'persisted-on-v1' },
  })
  const v1Before = await daemon.request<{ version: string; items: string[] }>('/apps/task-board/api/items', 200)
  assert.deepEqual(v1Before.body, { version: 'v1', items: ['persisted-on-v1'] })

  // Install v2 with proposeEnable (NOT approved yet).
  const installV2 = await daemon.request<{ enabledVersion: string | null; decisionId: string }>(
    '/apps/install',
    201,
    {
      body: {
        appId: 'task-board',
        version: 'v2',
        manifest: taskBoardManifest('v2'),
        files: taskBoardFiles('v2'),
        proposeEnable: true,
      },
    },
  )
  assert.equal(installV2.body.enabledVersion, 'v1')

  // v1 MUST keep serving uninterrupted while v2 awaits confirmation.
  const stillV1 = await daemon.request<{ version: string; items: string[] }>('/apps/task-board/api/items', 200)
  assert.deepEqual(stillV1.body, { version: 'v1', items: ['persisted-on-v1'] })
  const bootWhilePending = await daemon.request<Bootstrap>('/bootstrap', 200)
  assert.equal(bootWhilePending.body.enabledMiniApps[0]?.version, 'v1')

  // Preview v2 works independently of live v1.
  const previewV2 = await daemon.request<{ version: string; enabledVersion: string }>('/apps/task-board/preview/v2', 200)
  assert.equal(previewV2.body.version, 'v2')
  assert.equal(previewV2.body.enabledVersion, 'v1')

  // Approve v2 enable decision -> smooth hot-swap preserving data/.
  const decisionV2 = await daemon.request<Decision>(`/decisions/${installV2.body.decisionId}`, 200)
  await daemon.request<Decision>(`/decisions/${installV2.body.decisionId}/answer`, 200, {
    body: { ...command(decisionV2.body.version), status: 'approved', answer: { enabled: true } },
  })

  const activeV2 = await daemon.request<{ version: string; items: string[] }>('/apps/task-board/api/items', 200)
  assert.deepEqual(activeV2.body, { version: 'v2', items: ['persisted-on-v1'] })
  const bootV2 = await daemon.request<Bootstrap>('/bootstrap', 200)
  assert.equal(bootV2.body.enabledMiniApps[0]?.version, 'v2')
  assert.equal(bootV2.body.enabledMiniApps[0]?.previousVersion, 'v1')

  // One-click rollback switches back to v1 and emits app.updated.
  const stream = await daemon.connectEvents(bootV2.body.cursorSeq)
  const rolledBack = await daemon.request<{ version: string; previousVersion: string | null }>(
    '/apps/task-board/rollback',
    200,
    { method: 'POST' },
  )
  assert.equal(rolledBack.body.version, 'v1')
  assert.equal(rolledBack.body.previousVersion, null)

  const rollbackEvent = await stream.until((event) => event.type === 'app.updated')
  assert.equal(rollbackEvent.entityId, 'task-board')
  stream.close()

  const activeAfterRollback = await daemon.request<{ version: string; items: string[] }>(
    '/apps/task-board/api/items',
    200,
  )
  assert.deepEqual(activeAfterRollback.body, { version: 'v1', items: ['persisted-on-v1'] })

  // Second rollback with no remaining previous version fails cleanly with 409.
  const noPrev = await daemon.request<{ code: string }>('/apps/task-board/rollback', 409, { method: 'POST' })
  assert.equal(noPrev.body.code, 'no_previous_version')
})

test('install rejects path traversal escapes and manifests that do not match the app', async (context) => {
  const { directory, start } = await fixture(context)
  const daemon = await start()
  const install = (appId: string, manifest: object, files: Record<string, string>) =>
    daemon.request<{ code: string }>('/apps/install', 400, { body: { appId, version: 'v1', manifest, files } })
  const manifest = (id: string, uiEntry = 'ui/index.html') => ({
    id, name: 'Evil', uiEntry, serverEntry: 'server/index.mjs', permissions: [], endpoints: [],
  })
  const files = {
    'ui/index.html': '<html></html>',
    'server/index.mjs': 'export default async () => ({ status: 200, body: {} })',
  }

  const badFile = await install('evil-app', manifest('evil-app'), { '../outside.txt': 'nope', ...files })
  assert.equal(badFile.body.code, 'invalid_path')
  const badEntry = await install('evil-app-2', manifest('evil-app-2', '../outside.html'), files)
  assert.equal(badEntry.body.code, 'invalid_path')
  const mismatched = await install('evil-app-3', manifest('another-app'), files)
  assert.equal(mismatched.body.code, 'invalid_manifest')
  await install('Evil App', manifest('Evil App'), files)

  await assert.rejects(stat(join(directory, 'apps', 'evil-app', 'versions', 'outside.txt')), { code: 'ENOENT' })
  assert.deepEqual((await daemon.request<{ enabled: unknown[] }>('/apps', 200)).body.enabled, [])
})

test('declarative refresh triggers run on first open, manually and on events, merge by dedupe key and keep the old data on failure', async (context) => {
  const { directory, start } = await fixture(context)
  const daemon = await start({ miniApp: { autoRefresh: false } })
  const feedFile = join(directory, 'apps', 'pr-radar', 'data', 'external-feed.json')
  const writeFeed = async (feed: { fail: boolean; items: { id: string; title: string; state: string }[] }) => {
    await mkdir(join(directory, 'apps', 'pr-radar', 'data'), { recursive: true })
    await writeFile(feedFile, JSON.stringify(feed), 'utf8')
  }
  await writeFeed({
    fail: false,
    items: [
      { id: 'pr-101', title: 'feat: tax rounding guard', state: 'open' },
      { id: 'pr-102', title: 'fix: webhook retry', state: 'open' },
    ],
  })

  const manifest: MiniAppManifest = {
    id: MiniAppId.make('pr-radar'),
    name: 'PR Radar',
    version: '1.0.0',
    description: 'Declarative hybrid refresh PR space',
    uiEntry: 'ui/index.html',
    serverEntry: 'server/index.mjs',
    permissions: ['feed.read'],
    refreshTriggers: {
      endpoint: '/refresh',
      onFirstOpen: true,
      onEvents: ['connectors.synced'],
      dedupeKeyField: 'id',
      itemsField: 'items',
    },
    endpoints: [
      { method: 'GET', path: '/items', description: 'Read cached PR items' },
      { method: 'POST', path: '/refresh', description: 'Pull incremental PR feed' },
    ],
  }
  await daemon.request('/apps/pr-radar/refresh', 404, { method: 'POST' })
  await daemon.request('/apps/install', 201, {
    body: {
      appId: 'pr-radar',
      version: '1.0.0',
      manifest,
      files: {
        'ui/index.html': '<!doctype html><html><body><div id="root">PR Radar</div></body></html>',
        'server/index.mjs': `
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export default async function handle(req, ctx) {
  if (req.method === 'GET' && req.path === '/items') {
    const state = (await ctx.readState()) || { items: [] }
    return { status: 200, body: state }
  }
  if (req.method === 'POST' && req.path === '/refresh') {
    const feed = JSON.parse(await readFile(join(ctx.dataDir, 'external-feed.json'), 'utf8'))
    if (feed.fail) {
      await ctx.writeState({ items: [] })
      return { status: 502, body: { error: 'Upstream GitHub API rate limited' } }
    }
    const next = await ctx.upsertStateItems(feed.items, { dedupeKeyField: 'id', itemsField: 'items' })
    return { status: 200, body: next }
  }
  return { status: 404, body: { error: 'Not found' } }
}
`,
      },
    },
  })
  await daemon.request('/apps/pr-radar/enable', 200, { body: { version: '1.0.0' } })
  type Items = { items: { id: string; title: string; state: string }[] }
  const items = async () => (await daemon.request<Items>('/apps/pr-radar/api/items', 200)).body.items
  const refresh = async (body?: unknown) =>
    (await daemon.request<MiniAppRefreshResult>('/apps/pr-radar/refresh', 200, { method: 'POST', body })).body
  type Ui = { refreshStatus?: MiniAppRefreshResult['status'] }
  assert.deepEqual(await items(), [])

  // 1. The first UI open refreshes automatically; later opens do not.
  const firstUi = await daemon.request<Ui>('/apps/pr-radar/ui', 200)
  assert.ok(firstUi.body.refreshStatus?.lastRefreshedAt)
  assert.deepEqual(
    [firstUi.body.refreshStatus.lastTriggerReason, firstUi.body.refreshStatus.lastError],
    ['first_open', null],
  )
  assert.deepEqual((await items()).map(({ id }) => id), ['pr-101', 'pr-102'])
  await writeFeed({
    fail: false,
    items: [
      { id: 'pr-102', title: 'fix: webhook retry (approved)', state: 'approved' },
      { id: 'pr-103', title: 'chore: bump effect schema', state: 'open' },
    ],
  })
  const secondUi = await daemon.request<Ui>('/apps/pr-radar/ui', 200)
  assert.deepEqual(secondUi.body.refreshStatus, firstUi.body.refreshStatus)
  assert.equal((await items()).length, 2)

  // 2. A manual refresh merges overlapping items by the declared dedupe key.
  const bootBefore = await daemon.request<Bootstrap>('/bootstrap', 200)
  const stream = await daemon.connectEvents(bootBefore.body.cursorSeq)
  const manualRefresh = await refresh({ reason: 'manual' })
  assert.deepEqual(Schema.decodeUnknownSync(MiniAppRefreshResult)(manualRefresh), manualRefresh)
  assert.deepEqual(
    [manualRefresh.refreshed, manualRefresh.mutated, manualRefresh.preservedPreviousState, manualRefresh.status.lastTriggerReason],
    [true, true, false, 'manual'],
  )
  const refreshedEvent = await stream.until((event) => event.type === 'app.updated')
  assert.deepEqual(
    [refreshedEvent.entityId, (refreshedEvent.summary as { action: string }).action],
    ['pr-radar', 'refreshed'],
  )
  assert.deepEqual((await items()).map(({ id, state }) => [id, state]), [
    ['pr-101', 'open'], ['pr-102', 'approved'], ['pr-103', 'open'],
  ])

  // 3. A declared event refreshes the app in the background.
  await writeFeed({ fail: false, items: [{ id: 'pr-104', title: 'docs: runbook', state: 'open' }] })
  await daemon.run(daemon.plugins.broadcast({ type: 'connectors.synced', entityId: 'github', version: 1, summary: {} }))
  const eventRefresh = await stream.until((event) => event.type === 'app.updated')
  stream.close()
  assert.equal((eventRefresh.summary as { reason: string }).reason, 'event:connectors.synced')
  assert.deepEqual((await items()).map(({ id }) => id), ['pr-101', 'pr-102', 'pr-103', 'pr-104'])

  // 4. A failing refresh restores the previous state and records the error.
  await writeFeed({ fail: true, items: [] })
  const failedRefresh = await refresh({ reason: 'manual' })
  assert.equal(failedRefresh.refreshed, false)
  assert.equal(failedRefresh.preservedPreviousState, true)
  assert.match(failedRefresh.status.lastError ?? '', /Upstream GitHub API rate limited/)
  assert.equal(failedRefresh.status.consecutiveFailures, 1)
  assert.ok(failedRefresh.status.lastRefreshedAt, 'Previous lastRefreshedAt must be preserved')
  assert.equal((await items()).length, 4, 'Old valid data must not be wiped on refresh failure')
  const summary = (await daemon.request<Bootstrap>('/bootstrap', 200)).body.enabledMiniApps[0]
  assert.match(summary?.refreshStatus?.lastError ?? '', /rate limited/)
})

const todo = {
  appId: 'todo',
  version: 'v1',
  name: 'Todo',
  description: '宿主全局待办',
  permissions: [],
  endpoints: [
    { method: 'GET', path: '/items', description: 'List items' },
    { method: 'POST', path: '/items', description: 'Add an item' },
  ],
  smokeRequests: [
    { method: 'GET', path: '/items' },
    { method: 'POST', path: '/items', body: { title: 'isolated smoke item' } },
  ],
  uiHtml: `<main>Todo list</main><script>
    window.damiao.request({ method: 'GET', path: '/items' })
    window.damiao.onUpdate(() => {})
  </script>`,
  serverMjs: `
    export async function handle(req, ctx) {
      const items = (await ctx.files.readJson('items.json')) ?? []
      if (req.method === 'POST') {
        if (typeof req.body?.title !== 'string') return { status: 400, body: null }
        items.push(req.body.title)
        await ctx.files.writeJson('items.json', items)
      }
      return { status: 200, body: items }
    }`,
  content: '请确认启用 Todo 小应用。',
}

test('a Mini-App request mounts propose_mini_app, which validates the bundle and ends the turn with an enable card', { timeout: 30_000 }, async (context) => {
  const { directory, start } = await fixture(context)
  const toolNames = new Map<string, string[]>()
  const failures: unknown[] = []
  const daemon = await start({
    infer: (request: InferenceRequest) => Effect.promise(async () => {
      const { content } = request.context.message
      toolNames.set(content, request.tools.map(({ name }) => name))
      const proposeApp = request.tools.find(({ name }) => name === 'propose_mini_app')
      try {
        if (content === '做一个全局待办小应用') {
          assert.ok(proposeApp)
          await assert.rejects(proposeApp.execute({
            ...todo, smokeRequests: [{ method: 'GET', path: '/items' }],
          }), /every declared endpoint/)
          await assert.rejects(stat(join(directory, 'apps', 'todo')), { code: 'ENOENT' })
          await proposeApp.execute(todo)
          return 'The decision card replaces this reply.'
        }
        if (content === '再做一个同名的待办 mini-app') {
          assert.ok(proposeApp)
          await assert.rejects(proposeApp.execute(todo), /already installed/)
          return 'Todo 已经安装过了。'
        }
      } catch (error) {
        failures.push(error)
      }
      return '没有需要创建的应用。'
    }),
  })
  const boot = await daemon.request<Bootstrap>('/bootstrap', 200)
  const stream = await daemon.connectEvents(boot.body.cursorSeq)
  const ask = async (content: string) => {
    const { body } = await daemon.request<MessageResult>('/messages', 201, { body: { ...command(), content } })
    await stream.until((event) => event.type === 'message.created'
      && (event.summary as { replyToMessageId?: string }).replyToMessageId === body.message.id)
    assert.deepEqual(failures, [])
    return body.message
  }

  await ask('检查一下今天的进度')
  const ledgerTools = ['todo', 'focus', 'world_fact', 'proactive_preferences', 'create_side_chat']
  const onboardingTools = ['suggest_capability_setup', 'propose_profile_update', 'propose_orchestration_setup']
  assert.deepEqual(toolNames.get('检查一下今天的进度'), ['search_conversations', 'schedule', 'asset_path', 'asset', ...ledgerTools, ...onboardingTools])

  const create = await ask('做一个全局待办小应用')
  assert.deepEqual(toolNames.get('做一个全局待办小应用'), [
    'search_conversations', 'schedule', 'asset_path', 'asset', ...ledgerTools, 'propose_mini_app', ...onboardingTools,
  ])
  const [pending] = (await daemon.request<Decision[]>('/decisions', 200)).body
  assert.ok(pending)
  assert.deepEqual([pending.kind, pending.status, pending.threadId], ['app_enable', 'pending', null])
  assert.ok(pending.expiresAt)
  const proposal = pending.proposal as { previewPath: string; cardMessageId: string; sourceMessageId: string; content: string }
  assert.deepEqual(
    [proposal.previewPath, proposal.sourceMessageId, proposal.content],
    ['/v1/apps/todo/preview/v1', create.id, todo.content],
  )
  const card = (await daemon.request<Bootstrap>('/bootstrap', 200)).body.messages.at(-1)
  assert.deepEqual(
    [card?.id, card?.role, card?.content, card?.refs],
    [proposal.cardMessageId, 'assistant', todo.content, [
      { kind: 'app_enable', decisionId: pending.id }, { kind: 'reply_to', messageId: create.id },
    ]],
  )
  assert.deepEqual(await daemon.run(daemon.miniAppHost.listEnabled()), [])
  assert.equal((await daemon.run(daemon.miniAppHost.getApp(MiniAppId.make('todo')))).info.pendingVersion, 'v1')
  assert.match((await daemon.request<{ html: string }>(proposal.previewPath.replace('/v1', ''), 200)).body.html, /Todo list/)
  assert.match(await readFile(join(directory, 'apps', 'todo', 'versions', 'v1', 'manifest.json'), 'utf8'), /"name": "Todo"/)

  await daemon.request<Decision>(`/decisions/${pending.id}/answer`, 200, {
    body: { ...command(pending.version), status: 'approved' },
  })
  assert.deepEqual((await daemon.run(daemon.miniAppHost.listEnabled())).map(({ id, version }) => [id, version]), [['todo', 'v1']])
  assert.deepEqual((await daemon.request('/apps/todo/api/items', 200)).body, [])
  assert.deepEqual((await daemon.request('/apps/todo/api/items', 200, { body: { title: 'real item' } })).body, ['real item'])

  const again = await ask('再做一个同名的待办 mini-app')
  stream.close()
  const snapshot = (await daemon.request<Bootstrap>('/bootstrap', 200)).body
  assert.deepEqual(snapshot.pendingDecisions, [])
  assert.equal(snapshot.messages.at(-1)?.content, 'Todo 已经安装过了。')
  assert.deepEqual(snapshot.readReceipts?.slice(-2).map(({ messageId, mode }) => [messageId, mode]), [
    [create.id, 'proposed'], [again.id, 'replied'],
  ])
})
