import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Effect, Layer, ManagedRuntime, Stream } from 'effect'
import {
  HERDR_PIXEL_OFFICE_APP_ID, HerdrReadPluginLayer, herdrPixelOfficeBundle, herdrPixelOfficeBundleChecks,
  validateMiniAppBundle,
} from '../src/contexts/mini-app/index.js'
import { startDaemon } from '../src/edge/server.js'
import { CommandError, CommandRunner, type CommandRequest } from '../src/platform/command-runner.js'
import { DaemonConfig } from '../src/platform/config.js'
import { HerdrGateway, makeHerdrGateway } from '../src/platform/herdr-gateway.js'
import { EventPubSub } from '../src/platform/event-pubsub.js'
import { makeHerdrSocketClient } from '../src/platform/herdr-socket-client.js'
import { startFakeHerdrServer, wireLine } from './fixtures/fake-herdr-server.js'
import { PluginHost } from '../src/platform/plugin-host.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'

const statusOutput = (running: boolean) => JSON.stringify({
  client: { version: '0.9.5' }, server: { running, endpoint_compatible: running ? true : null },
})
const running = statusOutput(true)
const stopped = statusOutput(false)
const workspaces = [
  { workspace_id: 'w1M', label: 'Studio branch', worktree: { checkout_path: '/repos/feature-studio', repo_name: 'example-notes-web', repo_key: 'private' }, agent_status: 'working' },
  { workspace_id: 'w3', label: 'Back room', worktree: null },
  { workspace_id: 'w4', label: 'Remote branch', worktree: { checkout_path: '/repos/example-notes-mobile/' } },
  { workspace_id: 'w5', label: 'demo-studio' },
]
const makeAgent = (pane: string, agent: string, status: string) => ({
  pane_id: pane, workspace_id: 'w1M', tab_id: 'w1M:t1', agent, agent_status: status,
})
const agents = [
  { ...makeAgent('w1M:pB', 'codex', 'working'), name: 'studio-dev', cwd: join(homedir(), 'feature-studio', 'apps', 'web'),
    terminal_title_stripped: 'pnpm test --token terminal-secret', interactive_ready: true, focused: true },
  makeAgent('w1M:p2', 'agy', 'blocked'),
  makeAgent('w1M:p3', 'claude', 'done'),
  makeAgent('w1M:p4', 'cursor', 'idle'),
  { ...makeAgent('w9:p1', 'pi', 'new-status'), workspace_id: 'w9', cwd: '/repos/demo-notes/' },
  { ...makeAgent('w4:p1', 'codex', 'idle'), workspace_id: 'w4' },
  { ...makeAgent('w5:p1', 'codex', 'idle'), workspace_id: 'w5' },
  { ...makeAgent('w5:p2', 'codex', 'idle'), workspace_id: 'w5', cwd: '/repos/demo-studio-next' },
]

function fixtureRunner() {
  const calls: CommandRequest[] = []
  let status = running
  let mode = 'normal'
  let now = Date.now()
  const commands: CommandRunner['Service'] = {
    run(request) {
      calls.push(request)
      assert.equal(request.command, '/fixture/herdr')
      assert.ok(request.timeoutMs && request.timeoutMs <= 3000)
      const { args } = request
      const succeed = (stdout: string) => Effect.succeed({ stdout, stderr: '' })
      const fail = (code: string | null) => Effect.fail(new CommandError({
        ...request, message: 'do not leak backend-secret', code, exitCode: 1, stdout: '', stderr: 'backend-secret',
      }))
      if (args.join(' ') === 'status --json') return succeed(status)
      if (args.join(' ') === 'integration status') return succeed('')
      if (args.join(' ') === 'workspace list') return mode === 'broken' ? fail(null) : succeed(JSON.stringify({ result: { workspaces } }))
      if (args.join(' ') === 'agent list') return succeed(mode === 'invalid' ? '{broken' : JSON.stringify({ result: { agents } }))
      if (args[0] === 'agent' && args[1] === 'read') {
        assert.deepEqual(args.slice(3, 6), ['--source', 'recent-unwrapped', '--lines'])
        if (mode === 'gone') return fail(null)
        return succeed([
          '\x1b[32mChecks passed\x1b[0m', 'Authorization: Bearer bearer-secret', 'Authorization: Basic basic-secret',
          `{"api_key":"two word secret","password":"with\\"quote"}`, 'pnpm run --auth-token flag-secret',
          'https://guest:url-secret@example.test', 'Cookie: sid=cookie-value;', 'git 0123456789012345678901234567890123456789',
          '-----BEGIN ' + 'PRIVATE KEY-----', 'private-key-material', '-----END ' + 'PRIVATE KEY-----',
        ].join('\n'))
      }
      assert.fail(`Unexpected command: ${args.join(' ')}`)
    },
  }
  const gateway = makeHerdrGateway(commands, async () => mode === 'missing' ? null : '/fixture/herdr', () => now)
  return {
    layer: Layer.succeed(CommandRunner, commands),
    gateway,
    gatewayLayer: Layer.succeed(HerdrGateway, gateway),
    calls,
    setStatus(value: string) { status = value; now += 31_000 },
    setMode(value: string) { mode = value },
  }
}

async function temporaryDirectory(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-herdr-office-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

type OfficeSnapshot = {
  available: boolean
  reason: string | null
  counts: Record<string, number>
  refreshedAt: string
  workspaces: { id: string; seats: { pane_id: string; projectName: string; workspaceLabel: string; cwd: string | null }[] }[]
}

test('herdr.read exposes a sanitized snapshot and degrades when Herdr cannot be read', async (context) => {
  const runner = fixtureRunner()
  const directory = await temporaryDirectory(context)
  const store = SqliteStore.withConfigLock.pipe(Layer.provide(Layer.merge(
    Layer.succeed(DaemonConfig, { directory, token: '' }), EventPubSub.layer,
  )))
  const pluginHost = PluginHost.layer.pipe(Layer.provide(store))
  const runtime = ManagedRuntime.make(HerdrReadPluginLayer.pipe(
    Layer.provide(runner.gatewayLayer), Layer.provideMerge(pluginHost),
  ))
  try {
    const host = await runtime.runPromise(PluginHost)
    const capability = await runtime.runPromise(host.get('herdr.read')) as (input: unknown) => Promise<unknown>
    const snapshot = () => capability({ action: 'snapshot' })
    const online = await snapshot() as { available: boolean; workspaces: unknown[]; agents: unknown[] }
    assert.equal(online.available, true)
    assert.deepEqual(online.workspaces[0], { id: 'w1M', label: 'Studio branch', projectName: 'example-notes-web', checkout_path: '/repos/feature-studio', agent_status: 'working' })
    assert.deepEqual(online.agents[0], {
      ...agents[0], cwd: '~/feature-studio/apps/web', projectName: 'web', terminal_title_stripped: 'pnpm test --token [REDACTED]',
    })
    assert.deepEqual(online.agents[1], {
      ...agents[1], name: null, cwd: null, projectName: null, terminal_title_stripped: null, interactive_ready: false, focused: false,
    })
    assert.deepEqual(runner.calls.slice(0, 4).map((call) => call.args.join(' ')).sort(), ['agent list', 'integration status', 'status --json', 'workspace list'])

    const excerpt = await capability({ action: 'read_agent', target: 'w1M:pB', lines: 999 }) as { lines: number; output: string }
    assert.equal(excerpt.lines, 80)
    assert.deepEqual(runner.calls.at(-1)?.args, ['agent', 'read', 'w1M:pB', '--source', 'recent-unwrapped', '--lines', '80'])
    assert.match(excerpt.output, /Checks passed[\s\S]*0123456789012345678901234567890123456789/)
    assert.doesNotMatch(excerpt.output, /\x1b|bearer-secret|basic-secret|two word secret|with\\"quote|flag-secret|url-secret|cookie-value|private-key-material/)
    await capability({ action: 'read_agent', target: 'studio-dev', lines: -5 })
    assert.equal(runner.calls.at(-1)?.args.at(-1), '20')
    const count = runner.calls.length
    for (const target of ['--help', 'w1:p1;close', 'w1:t1', 'agent\n', 'x'.repeat(33), 'worker name']) {
      await assert.rejects(capability({ action: 'read_agent', target }), /合法/)
    }
    for (const action of ['prompt', 'send-keys', 'start', 'close', 'remove']) {
      await assert.rejects(capability({ action, target: 'w1:p1' }))
    }
    assert.equal(runner.calls.length, count)

    for (const [mode, reason] of [['normal', '未运行'], ['missing', '找不到'], ['broken', '无法连接'], ['invalid', '格式有误']] as const) {
      runner.setMode(mode)
      runner.setStatus(mode === 'normal' ? stopped : running)
      await runner.gateway.probeStatus()
      await runner.gateway.probeStatus()
      const result = await snapshot() as { reason: string }
      assert.match(result.reason, new RegExp(reason))
      assert.deepEqual(result, { available: false, reason: result.reason, workspaces: [], agents: [] })
    }
    runner.setMode('gone')
    await assert.rejects(capability({ action: 'read_agent', target: 'studio-dev' }), /确认工位仍在线/)
  } finally {
    await runtime.dispose()
  }
})

test('office bundle enforces inline UI, zero emoji and a sandbox smoke check for every endpoint', async () => {
  const validate = (bundle = herdrPixelOfficeBundle, checks = herdrPixelOfficeBundleChecks) => Effect.runPromise(validateMiniAppBundle(bundle, checks))
  const validated = await validate()
  assert.equal(validated.appId, HERDR_PIXEL_OFFICE_APP_ID)
  assert.equal(validated.version, 'v3')
  assert.deepEqual(validated.manifest.permissions, ['herdr.read'])
  assert.deepEqual(validated.manifest.endpoints.map(({ method, path }) => `${method} ${path}`), [
    'GET /snapshot', 'POST /refresh', 'GET /agent-output', 'GET /summary',
  ])
  const html = validated.files['ui/index.html']!
  assert.match(html, /<canvas id="canvas" width="960" height="600"/)
  assert.match(html, /grid-template-columns:repeat\(auto-fill,minmax\(min\(210px,100%\),1fr\)\)/)
  assert.match(html, /room-name[\s\S]*room-project[\s\S]*room-count/)
  assert.doesNotMatch(html, /<h1>/)
  assert.doesNotMatch(html, /innerHTML|outerHTML|insertAdjacentHTML/)
  for (const [fragment, error] of [
    ['&#x1F600;', /zero emoji/], ['<script src="https://example.test/office.js"></script>', /external scripts/],
  ] as const) {
    await assert.rejects(validate({ ...herdrPixelOfficeBundle, files: { ...herdrPixelOfficeBundle.files, 'ui/index.html': html + fragment } }), error)
  }
  await assert.rejects(validate(herdrPixelOfficeBundle, { ...herdrPixelOfficeBundleChecks, requests: [{ method: 'GET', path: '/snapshot' }] }), /every declared endpoint/)
})

test('live daemon hot-upgrades the office, serves all endpoints and publishes the refresh', { timeout: 15_000 }, async (context) => {
  const directory = await temporaryDirectory(context)
  const runner = fixtureRunner()
  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  const daemon = await startDaemon({ port: 0, commandRunner: runner.layer, herdrGateway: runner.gatewayLayer, connectors: { autoPoll: false } }).finally(() => {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  })
  try {
    const address = daemon.server.address()
    assert.ok(address && typeof address === 'object')
    const url = `http://127.0.0.1:${address.port}/v1`
    const config = await daemon.runtime.runPromise(DaemonConfig)
    const app = `/apps/${HERDR_PIXEL_OFFICE_APP_ID}`
    async function request<Result = unknown>(route: string, expected = 200, method = 'GET', data?: unknown) {
      const response = await fetch(`${url}${route}`, {
        method, headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(data), signal: AbortSignal.timeout(6000),
      })
      const body = await response.json() as Result
      assert.equal(response.status, expected, JSON.stringify(body))
      return body
    }

    const bundle = await Effect.runPromise(validateMiniAppBundle(herdrPixelOfficeBundle, herdrPixelOfficeBundleChecks))
    await request('/apps/install', 201, 'POST', {
      ...bundle,
      version: 'v2',
      manifest: { ...bundle.manifest, version: 'v2' },
      files: { ...bundle.files, 'ui/index.html': '<p>Legacy office v2</p>' },
    })
    await request(`${app}/api/snapshot`, 404)
    await request(`${app}/enable`, 200, 'POST', { version: 'v2' })
    assert.match((await request<{ html: string }>(`${app}/ui`)).html, /Legacy office v2/)
    await request(`${app}/api/snapshot`)
    const installed = await request<{ enabledVersion: string }>(`/apps/install`, 201, 'POST', bundle)
    assert.equal(installed.enabledVersion, 'v2')
    assert.match((await request<{ html: string }>(`${app}/ui`)).html, /Legacy office v2/)
    await request(`${app}/enable`, 200, 'POST', { version: bundle.version })
    const document = await request<{ html: string; csp: string; version: string; previousVersion: string }>(`${app}/ui`)
    assert.equal(document.version, 'v3')
    assert.equal(document.previousVersion, 'v2')
    assert.match(document.html, /<canvas id="canvas"/)
    assert.match(document.csp, /connect-src 'none'/)

    const store = await daemon.runtime.runPromise(SqliteStore)
    const plugins = await daemon.runtime.runPromise(PluginHost)
    const cursor = (await daemon.runtime.runPromise(store.eventBounds)).maxSeq
    const office = await request<OfficeSnapshot>(`${app}/api/snapshot`)
    assert.deepEqual(office.counts, { total: 8, working: 1, blocked: 1, idle: 4, done: 1, unknown: 1 })
    assert.equal(office.available, true)
    assert.ok(Number.isFinite(Date.parse(office.refreshedAt)))
    assert.deepEqual(office.workspaces.map((room) => [room.id, room.seats.length]), [['w1M', 4], ['w3', 0], ['w4', 1], ['w5', 2], ['w9', 1]])
    assert.deepEqual(office.workspaces.flatMap((room) => room.seats).map(({ pane_id, projectName, workspaceLabel }) => [pane_id, projectName, workspaceLabel]), [
      ['w1M:pB', 'example-notes-web', 'Studio branch'], ['w1M:p2', 'example-notes-web', 'Studio branch'],
      ['w1M:p3', 'example-notes-web', 'Studio branch'], ['w1M:p4', 'example-notes-web', 'Studio branch'],
      ['w4:p1', 'example-notes-mobile', 'Remote branch'], ['w5:p1', 'demo-studio', 'demo-studio'],
      ['w5:p2', 'demo-studio-next', 'demo-studio'], ['w9:p1', 'demo-notes', 'w9'],
    ])
    assert.equal(office.workspaces[0]?.seats[0]?.cwd, '~/feature-studio/apps/web')
    assert.equal((await daemon.runtime.runPromise(store.eventBounds)).maxSeq, cursor)

    const previousCallCount = runner.calls.length
    const refreshed = await request<OfficeSnapshot>(`${app}/api/refresh`, 200, 'POST')
    assert.deepEqual(refreshed.counts, office.counts)
    assert.equal(runner.calls.length, previousCallCount + 2)
    const [event] = await daemon.runtime.runPromise(plugins.subscribe(cursor).pipe(Stream.take(1), Stream.runCollect, Effect.timeout(2000)))
    assert.equal(event?.type, 'app.updated')
    assert.equal(event?.entityId, HERDR_PIXEL_OFFICE_APP_ID)
    assert.match(JSON.stringify(event?.summary), /"action":"mutated".*"path":"\/refresh"/)

    const output = await request<{ target: string; lines: number; output: string }>(`${app}/api/agent-output?target=w1M%3ApB`)
    assert.equal(output.target, 'w1M:pB')
    assert.equal(output.lines, 40)
    assert.match(output.output, /Checks passed/)
    assert.doesNotMatch(output.output, /bearer-secret/)
    await request(`${app}/api/agent-output?target=--help`, 400)
    await request(`${app}/api/agent-output`, 400)
    const summary = await request<{ active: { pane_id: string; status: string }[] }>(`${app}/api/summary`)
    assert.deepEqual(summary.active.map((seat) => [seat.pane_id, seat.status]), [['w1M:pB', 'working'], ['w1M:p2', 'blocked']])
    assert.match(JSON.stringify(summary), /"projectName":"example-notes-web"/)
    assert.doesNotMatch(JSON.stringify(summary), /\/repos\/|~\//)

    runner.setMode('gone')
    await request(`${app}/api/agent-output?target=studio-dev`, 404)
    runner.setStatus(stopped)
    await runner.gateway.probeStatus()
    await runner.gateway.probeStatus()
    const offline = await request<OfficeSnapshot>(`${app}/api/snapshot`)
    assert.equal(offline.available, false)
    assert.match(offline.reason ?? '', /未运行/)
    assert.equal(offline.counts.total, 0)
    assert.deepEqual(offline.workspaces, [])
  } finally {
    await daemon.stop()
  }
})

test('herdr.read uses one online socket snapshot and probes precise failure reasons only on the cold path', async (context) => {
  let status = running
  let installed = true
  let snapshotError: string | undefined
  let statusCalls = 0
  const fake = await startFakeHerdrServer({ handle({ id, method }, socket) {
    if (method !== 'session.snapshot') return false
    socket.end(wireLine(snapshotError ? { id, error: { code: snapshotError } }
      : { id, result: { type: 'session_snapshot', snapshot: { workspaces, agents } } }))
    return true
  } })
  context.after(() => fake.close())
  const gateway = makeHerdrGateway({ run: ({ args }) => {
    assert.deepEqual(args, ['status', '--json'])
    statusCalls++
    return Effect.succeed({ stdout: status, stderr: '' })
  } }, async () => installed ? '/fixture/herdr' : null, Date.now, makeHerdrSocketClient(() => fake.path))
  const directory = await temporaryDirectory(context)
  const store = SqliteStore.withConfigLock.pipe(Layer.provide(Layer.merge(
    Layer.succeed(DaemonConfig, { directory, token: '' }), EventPubSub.layer,
  )))
  const runtime = ManagedRuntime.make(HerdrReadPluginLayer.pipe(
    Layer.provide(Layer.succeed(HerdrGateway, gateway)), Layer.provideMerge(PluginHost.layer.pipe(Layer.provide(store))),
  ))
  try {
    const host = await runtime.runPromise(PluginHost)
    const capability = await runtime.runPromise(host.get('herdr.read')) as (input: unknown) => Promise<{
      available: boolean; workspaces: unknown[]; agents: unknown[]
    }>
    const snapshot = await capability({ action: 'snapshot' })
    assert.equal(snapshot.available, true)
    assert.deepEqual(snapshot.workspaces[0], { id: 'w1M', label: 'Studio branch', projectName: 'example-notes-web', checkout_path: '/repos/feature-studio', agent_status: 'working' })
    assert.deepEqual(snapshot.agents[0], {
      ...agents[0], cwd: '~/feature-studio/apps/web', projectName: 'web', terminal_title_stripped: 'pnpm test --token [REDACTED]',
    })
    assert.deepEqual(fake.requests.map(({ method }) => method), ['session.snapshot'])
    assert.equal(fake.activeSubscriptions, 0)
    assert.equal(statusCalls, 0)
    assert.equal((await gateway.probeStatus()).state, 'ready')
    assert.equal(statusCalls, 1)

    snapshotError = 'unknown_method'
    status = JSON.stringify({ client: { version: '0.9.5' }, server: { running: true, compatible: false } })
    const unavailable = (reason: string) => ({ available: false, reason, workspaces: [], agents: [] })
    assert.deepEqual(await capability({ action: 'snapshot' }), unavailable('Herdr 客户端与服务端版本不兼容。'))
    assert.equal(statusCalls, 2, 'unknown_method forces a probe despite a cached ready status')

    snapshotError = 'pane_not_found'
    assert.deepEqual(await capability({ action: 'snapshot' }), unavailable('无法连接 Herdr，或读取已超时。'))
    assert.equal(statusCalls, 2, 'other socket failures do not fork')

    await fake.close()
    status = stopped
    assert.deepEqual(await capability({ action: 'snapshot' }), unavailable('Herdr 未运行。请先打开 Herdr。'))
    assert.equal(statusCalls, 3)
    installed = false
    assert.deepEqual(await capability({ action: 'snapshot' }), unavailable('找不到 Herdr 命令。'))
    assert.equal(statusCalls, 3, 'a missing executable never forks')
  } finally { await runtime.dispose() }
})
