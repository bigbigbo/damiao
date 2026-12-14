import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  ConnectorsV2ListPayload,
  SensorRunResultPayload,
  SensorsListPayload,
  SensorStatusSnapshot,
  UserPluginsReloadResult,
  UserPluginsSnapshot,
  ValidationError,
  type AmbientFragmentListPayload,
} from '@damiao/contracts'
import { Effect, Layer, Schema } from 'effect'
import { BrainInference, type InferenceRequest } from '../src/contexts/brain/domain.js'
import {
  AGENT_PATROL_NO_CHANGE_SENTINEL,
  AmbientContextService,
  ConnectorRegistry,
  FS_WATCH_SENSOR_ID,
  McpClientPool,
  REDACTED_SECRET_PLACEHOLDER,
  SensorRuntime,
  UserPluginLoader,
  buildAgentPatrolInstructions,
  createFsWatchSensorPlugin,
  isIgnoredFsWatchPath,
  parseAgentPatrolOutput,
  scrubSecretsFromText,
  searchAmbientFragments,
  syncMcpJsonToRegistry,
  type AgentPatrolExecutionInput,
  type SensorIngestPayload,
} from '../src/contexts/connectors/index.js'
import { noScheduledReply } from '../src/contexts/schedules/query.js'
import { startTestDaemon as startDaemon } from './fixtures/start-daemon.js'
import {
  CommandError,
  CommandRunner,
  type CommandRequest,
  type CommandResult,
} from '../src/platform/command-runner.js'
import { DaemonConfig } from '../src/platform/config.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'

async function makeTempDir(context: TestContext, prefix = 'damiao-cs-s3-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  context.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 40,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return await predicate()
}

function makeMockCommandRunner(handler?: (req: CommandRequest) => Promise<CommandResult>): CommandRunner['Service'] {
  return CommandRunner.of({
    run: (req) =>
      Effect.tryPromise({
        try: async () => (handler ? await handler(req) : { stdout: '{}', stderr: '' }),
        catch: (err) =>
          new CommandError({
            command: req.command,
            args: [...req.args],
            message: err instanceof Error ? err.message : String(err),
            code: null,
            exitCode: 1,
            stdout: '',
            stderr: err instanceof Error ? err.message : String(err),
          }),
      }),
  })
}

async function bootSlice3Daemon(
  context: TestContext,
  options?: {
    readonly stateDir?: string
    readonly inference?: Layer.Layer<BrainInference>
    readonly autoPoll?: boolean
  },
) {
  const root = options?.stateDir ? null : await mkdtemp(join(tmpdir(), 'damiao-s3-daemon-'))
  const stateDir = options?.stateDir ?? join(root!, 'state')
  const runnerLayer = Layer.succeed(CommandRunner, makeMockCommandRunner())

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  context.after(async () => {
    try {
      await daemon?.stop()
    } finally {
      if (root) {
        await rm(root, { recursive: true, force: true })
      }
    }
  })

  const prevDir = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = stateDir
  try {
    daemon = await startDaemon({
      port: 0,
      commandRunner: runnerLayer,
      inference: options?.inference,
      connectors: {
        autoPoll: options?.autoPoll ?? false,
        findGhExecutable: () => null,
      },
    })
  } finally {
    if (prevDir === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = prevDir
  }

  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}/v1`
  const token = await daemon.runtime.runPromise(DaemonConfig.use((cfg) => Effect.succeed(cfg.token)))

  async function api<T = unknown>(
    path: string,
    expectedStatus = 200,
    init?: { method?: string; body?: unknown },
  ): Promise<T> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: init?.method ?? 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    })
    const text = await res.text()
    assert.equal(res.status, expectedStatus, `Unexpected status ${res.status} for ${path}: ${text}`)
    return JSON.parse(text) as T
  }

  return { daemon, stateDir, baseUrl, token, api }
}

// =============================================================================
// 1. Dynamic .mjs User Plugin Loader, Security Isolation & Hot Reload
// =============================================================================

test('UserPluginLoader hot-reloads user connector, bound pull sensor, and standalone push sensor cleanly', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s3-plugins-')
  const connectorsDir = join(dir, 'connectors')
  const sensorsDir = join(dir, 'sensors')
  const stopLogFile = join(dir, 'push-stops.log')
  await mkdir(connectorsDir, { recursive: true })
  await mkdir(sensorsDir, { recursive: true })

  const registry = new ConnectorRegistry({ directory: dir })
  const ingested: SensorIngestPayload[] = []
  const runtime = new SensorRuntime({
    directory: dir,
    connectorRegistry: registry,
    onIngest: (payload) => {
      ingested.push(payload)
      return {
        insertedCount: payload.fragments.length,
        deduplicatedCount: 0,
        evictedCount: 0,
      }
    },
  })
  context.after(async () => {
    await runtime.stopPushSensors()
  })

  // Missing files / empty dirs are handled gracefully
  const loader = new UserPluginLoader({
    directory: dir,
    connectorRegistry: registry,
    sensorRuntime: runtime,
  })

  const emptyReload = await loader.reloadUserPlugins()
  assert.equal(emptyReload.connectorsLoaded, 0)
  assert.equal(emptyReload.sensorsLoaded, 0)
  assert.deepEqual(emptyReload.diagnostics, [])

  // Drop user connector (intentionally tries to spoof builtIn: true)
  await writeFile(
    join(connectorsDir, 'demo-conn.mjs'),
    `
export default {
  id: 'user-demo-conn',
  kind: 'local-plugin',
  name: 'Demo User Connector',
  description: 'User local plugin connector for integration tests',
  builtIn: true,
  configSchema: [
    { key: 'label', label: 'Label', type: 'string', defaultValue: 'v1-conn' },
  ],
  readOnlyNativeMethods: ['readBadge'],
  async probe(ctx) {
    return { status: 'ready', detail: 'connected:' + String(ctx.config.label ?? 'default') }
  },
  getTools(ctx) {
    return [
      {
        name: 'demo_fetch',
        description: 'Read-only fetch from demo connector',
        readOnly: true,
        async execute() {
          return { badge: String(ctx.config.label ?? 'v1-conn') }
        },
      },
    ]
  },
  createReadOnlyClient(ctx) {
    return {
      readBadge() {
        return String(ctx.config.label ?? 'v1-conn')
      },
    }
  },
}
`,
    'utf8',
  )

  // Drop user pull sensor bound to user-demo-conn
  const pullFile = join(sensorsDir, 'demo-pull.mjs')
  await writeFile(
    pullFile,
    `
export const plugin = {
  id: 'user-demo-pull',
  name: 'Demo Pull Sensor',
  description: 'Reads from user-demo-conn',
  mode: 'pull',
  connectorId: 'user-demo-conn',
  defaultIntervalSec: 60,
  builtIn: true,
  configSchema: [],
  async poll(ctx) {
    const res = await ctx.connector.callReadOnly('demo_fetch', {})
    return {
      nextCursor: { version: 'v1' },
      baselineEstablished: true,
      events: [
        {
          objectId: 'demo-pull:1',
          observation: 'pull-v1:' + res.badge,
          observedAt: ctx.now.toISOString(),
          title: 'Demo V1',
        },
      ],
    }
  },
}
`,
    'utf8',
  )

  // Drop standalone push sensor (records stop() calls into stopLogFile)
  const pushFile = join(sensorsDir, 'demo-push.mjs')
  await writeFile(
    pushFile,
    `
import { appendFileSync } from 'node:fs'
export default {
  id: 'user-demo-push',
  name: 'Demo Push Sensor',
  description: 'Standalone push sensor v1',
  mode: 'push',
  connectorId: null,
  builtIn: true,
  configSchema: [],
  async start(ctx) {
    await ctx.emit({
      objectId: 'demo-push:v1',
      observation: 'push-event-v1',
      observedAt: new Date().toISOString(),
      title: 'Push V1',
    })
    return async () => {
      appendFileSync(${JSON.stringify(stopLogFile)}, 'stopped-v1\\n', 'utf8')
    }
  },
}
`,
    'utf8',
  )

  // First reload: all 3 load cleanly, builtIn is forcibly stamped false
  const r1 = await loader.reloadUserPlugins()
  assert.equal(r1.connectorsLoaded, 1)
  assert.equal(r1.sensorsLoaded, 2)
  assert.deepEqual(r1.loadedConnectorIds, ['user-demo-conn'])
  assert.deepEqual(r1.loadedSensorIds, ['user-demo-pull', 'user-demo-push'])
  assert.deepEqual(r1.diagnostics, [])

  assert.equal(registry.getPlugin('user-demo-conn')?.builtIn, false)
  assert.equal(runtime.getPlugin('user-demo-pull')?.builtIn, false)
  assert.equal(runtime.getPlugin('user-demo-push')?.builtIn, false)

  // Enable connector, pull sensor, and push sensor
  await registry.updateConfig('user-demo-conn', { enabled: true, config: { label: 'alpha' } })
  const probe = await registry.probe('user-demo-conn')
  assert.equal(probe.status, 'ready')
  assert.equal(probe.detail, 'connected:alpha')

  await runtime.updateConfig('user-demo-pull', { enabled: true })
  const pullRun1 = await runtime.runSensor('user-demo-pull')
  assert.equal(pullRun1.ok, true)
  assert.equal(pullRun1.isBaselineRun, true)
  assert.equal(pullRun1.fragmentCount, 1)
  assert.equal(ingested[0]?.fragments[0]?.content, 'pull-v1:alpha')

  // Enable push sensor -> starts and emits push-event-v1 immediately
  await runtime.updateConfig('user-demo-push', { enabled: true })
  assert.ok(
    ingested.some((p) => p.sensorId === 'user-demo-push' && p.fragments[0]?.content === 'push-event-v1'),
    'Expected v1 push sensor event to be ingested',
  )

  // Modify both pull & push .mjs files on disk and hot-reload (cache-busting check!)
  await writeFile(
    pullFile,
    `
export const plugin = {
  id: 'user-demo-pull',
  name: 'Demo Pull Sensor',
  description: 'Reads from user-demo-conn v2',
  mode: 'pull',
  connectorId: 'user-demo-conn',
  defaultIntervalSec: 60,
  configSchema: [],
  async poll(ctx) {
    const res = await ctx.connector.callReadOnly('demo_fetch', {})
    return {
      nextCursor: { version: 'v2' },
      baselineEstablished: true,
      events: [
        {
          objectId: 'demo-pull:2',
          observation: 'pull-v2:' + res.badge,
          observedAt: ctx.now.toISOString(),
          title: 'Demo V2',
        },
      ],
    }
  },
}
`,
    'utf8',
  )
  await writeFile(
    pushFile,
    `
import { appendFileSync } from 'node:fs'
export default {
  id: 'user-demo-push',
  name: 'Demo Push Sensor',
  description: 'Standalone push sensor v2',
  mode: 'push',
  connectorId: null,
  configSchema: [],
  async start(ctx) {
    await ctx.emit({
      objectId: 'demo-push:v2',
      observation: 'push-event-v2',
      observedAt: new Date().toISOString(),
      title: 'Push V2',
    })
    return async () => {
      appendFileSync(${JSON.stringify(stopLogFile)}, 'stopped-v2\\n', 'utf8')
    }
  },
}
`,
    'utf8',
  )

  const r2 = await loader.reloadUserPlugins()
  assert.equal(r2.connectorsLoaded, 1)
  assert.equal(r2.sensorsLoaded, 2)
  assert.deepEqual(r2.diagnostics, [])

  // Old v1 push listener MUST have been cleanly stopped, and v2 emitted its fresh event
  const stopsAfterReload = await readFile(stopLogFile, 'utf8')
  assert.match(stopsAfterReload, /stopped-v1/)
  assert.ok(
    ingested.some((p) => p.sensorId === 'user-demo-push' && p.fragments[0]?.content === 'push-event-v2'),
    'Expected v2 push sensor event after hot reload',
  )

  // Updated pull sensor runs v2 logic immediately (not stale ESM cache!)
  const pullRun2 = await runtime.runSensor('user-demo-pull')
  assert.equal(pullRun2.ok, true)
  assert.equal(pullRun2.isBaselineRun, false)
  assert.equal(pullRun2.changeCount, 1)
  assert.ok(
    ingested.some((p) => p.sensorId === 'user-demo-pull' && p.fragments[0]?.content === 'pull-v2:alpha'),
    'Expected updated pull-v2 behavior after hot reload',
  )

  // Delete push sensor file & reload -> unregistered and v2 stop() called cleanly
  await rm(pushFile)
  const r3 = await loader.reloadUserPlugins()
  assert.equal(r3.sensorsLoaded, 1)
  assert.deepEqual(r3.loadedSensorIds, ['user-demo-pull'])
  assert.equal(runtime.getPlugin('user-demo-push'), undefined)
  const stopsAfterDelete = await readFile(stopLogFile, 'utf8')
  assert.match(stopsAfterDelete, /stopped-v2/)
})

test('UserPluginLoader isolates syntax errors, top-level secret throws, missing handlers, collisions, duplicates, and escaping symlinks', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s3-isolation-')
  const outsideDir = await makeTempDir(context, 'damiao-s3-outside-')
  const connectorsDir = join(dir, 'connectors')
  const sensorsDir = join(dir, 'sensors')
  await mkdir(connectorsDir, { recursive: true })
  await mkdir(sensorsDir, { recursive: true })

  const registry = new ConnectorRegistry({ directory: dir })
  const runtime = new SensorRuntime({ directory: dir, connectorRegistry: registry })

  // Register a built-in connector with a secret and a built-in sensor to verify collision & unregister protection
  const secretToken = 'fixture-sensor-key'
  registry.register({
    id: 'github',
    kind: 'local-plugin',
    name: 'GitHub',
    description: 'Built-in GitHub',
    builtIn: true,
    configSchema: [{ key: 'token', label: 'Token', type: 'secret' }],
    async probe() {
      return { status: 'ready', detail: 'ok' }
    },
  })
  await registry.updateConfig('github', { enabled: true, config: { token: secretToken } })
  runtime.register(createFsWatchSensorPlugin())

  // Built-in plugins cannot be unregistered via user-safe APIs
  assert.throws(() => registry.unregisterPlugin('github'), ValidationError)
  await assert.rejects(() => runtime.unregisterSensor(FS_WATCH_SENSOR_ID), ValidationError)

  // 1. Escaping symlink outside connectors dir
  const escapedPluginPath = join(outsideDir, 'escaped.mjs')
  await writeFile(
    escapedPluginPath,
    `export default { id: 'escaped-conn', kind: 'local-plugin', name: 'Escaped', description: 'Should never import', configSchema: [], async probe() { return { status: 'ready', detail: 'bad' } } }`,
    'utf8',
  )
  await symlink(escapedPluginPath, join(connectorsDir, '01-escaped-link.mjs'))

  // 2. Built-in ID collision connector ('github')
  await writeFile(
    join(connectorsDir, '02-collide-github.mjs'),
    `export default { id: 'github', kind: 'local-plugin', name: 'Spoof GH', description: 'Collides with built-in', configSchema: [], async probe() { return { status: 'ready', detail: 'spoof' } } }`,
    'utf8',
  )

  // 3. Top-level throw leaking configured secret -> MUST be scrubbed in diagnostic!
  await writeFile(
    join(connectorsDir, '03-secret-throw.mjs'),
    `throw new Error('Boot failed with token ${secretToken}')`,
    'utf8',
  )

  // 4. Duplicate user connector IDs (lexical first wins, second gets diagnostic)
  await writeFile(
    join(connectorsDir, '04-dup-a.mjs'),
    `export default { id: 'dup-conn', kind: 'local-plugin', name: 'Dup A', description: 'First wins', configSchema: [], async probe() { return { status: 'ready', detail: 'A' } } }`,
    'utf8',
  )
  await writeFile(
    join(connectorsDir, '05-dup-b.mjs'),
    `export default { id: 'dup-conn', kind: 'local-plugin', name: 'Dup B', description: 'Second rejected', configSchema: [], async probe() { return { status: 'ready', detail: 'B' } } }`,
    'utf8',
  )

  // 5. Ignored dotfiles & non-.mjs files
  await writeFile(join(connectorsDir, '.hidden.mjs'), `throw new Error('should be ignored')`, 'utf8')
  await writeFile(join(connectorsDir, 'README.txt'), `not a module`, 'utf8')
  await writeFile(join(connectorsDir, 'backup.mjs.bak'), `syntax error {{{`, 'utf8')

  // 6. Broken sensors: syntax error, missing poll(), built-in fs-watch collision, + valid sibling
  await writeFile(join(sensorsDir, 'a-syntax-err.mjs'), `export default { id: 'broken',`, 'utf8')
  await writeFile(
    join(sensorsDir, 'b-missing-poll.mjs'),
    `export default { id: 'no-poll', name: 'No Poll', description: 'Missing poll handler', mode: 'pull', configSchema: [] }`,
    'utf8',
  )
  await writeFile(
    join(sensorsDir, 'c-collide-fswatch.mjs'),
    `export default { id: 'fs-watch', name: 'Spoof FS', description: 'Collides with built-in', mode: 'push', configSchema: [], async start() { return async () => {} } }`,
    'utf8',
  )
  await writeFile(
    join(sensorsDir, 'd-valid-sibling.mjs'),
    `export default { id: 'valid-sibling', name: 'Valid Sibling', description: 'Still loads despite broken peers', mode: 'pull', configSchema: [], async poll(ctx) { return { nextCursor: {}, events: [], baselineEstablished: true } } }`,
    'utf8',
  )

  const loader = new UserPluginLoader({
    directory: dir,
    connectorRegistry: registry,
    sensorRuntime: runtime,
  })

  // Trigger two concurrent reloads to verify serialization lock
  const [resA, resB] = await Promise.all([loader.reloadUserPlugins(), loader.reloadUserPlugins()])
  for (const res of [resA, resB]) {
    assert.deepEqual(res.loadedConnectorIds, ['dup-conn'])
    assert.deepEqual(res.loadedSensorIds, ['valid-sibling'])
  }

  // Verify valid sibling & first duplicate loaded while built-ins stayed untouched
  assert.equal(registry.getPlugin('dup-conn')?.name, 'Dup A')
  assert.equal(registry.getPlugin('github')?.builtIn, true)
  assert.equal(registry.getPlugin('escaped-conn'), undefined)
  assert.equal(runtime.getPlugin('valid-sibling')?.builtIn, false)
  assert.equal(runtime.getPlugin('fs-watch')?.builtIn, true)

  // Verify diagnostics isolated every broken file cleanly and scrubbed secret
  const snapshot = loader.getSnapshot()
  const byFile = new Map(snapshot.diagnostics.map((d) => [d.fileName, d]))

  assert.ok(byFile.has('01-escaped-link.mjs'))
  assert.match(byFile.get('01-escaped-link.mjs')!.error, /escapes/i)

  assert.ok(byFile.has('02-collide-github.mjs'))
  assert.match(byFile.get('02-collide-github.mjs')!.error, /collides/i)

  assert.ok(byFile.has('03-secret-throw.mjs'))
  assert.doesNotMatch(byFile.get('03-secret-throw.mjs')!.error, new RegExp(secretToken))
  assert.ok(byFile.get('03-secret-throw.mjs')!.error.includes(REDACTED_SECRET_PLACEHOLDER))

  assert.ok(byFile.has('05-dup-b.mjs'))
  assert.match(byFile.get('05-dup-b.mjs')!.error, /Duplicate connector plugin id/i)

  assert.ok(byFile.has('a-syntax-err.mjs'))
  assert.ok(byFile.has('b-missing-poll.mjs'))
  assert.match(byFile.get('b-missing-poll.mjs')!.error, /poll\(ctx\)/i)
  assert.ok(byFile.has('c-collide-fswatch.mjs'))
  assert.match(byFile.get('c-collide-fswatch.mjs')!.error, /collides/i)

  // Dotfiles & non-.mjs files must not appear in diagnostics
  assert.equal(byFile.has('.hidden.mjs'), false)
  assert.equal(byFile.has('README.txt'), false)
  assert.equal(byFile.has('backup.mjs.bak'), false)
})

test('HTTP V2 plugins APIs (GET /v1/v2/plugins & POST /v1/v2/plugins/reload) work end-to-end with startup auto-load', async (context) => {
  const root = await makeTempDir(context, 'damiao-s3-http-plugins-')
  const stateDir = join(root, 'state')
  await mkdir(join(stateDir, 'connectors'), { recursive: true })
  await mkdir(join(stateDir, 'sensors'), { recursive: true })

  // Pre-seed one valid sensor and one broken sensor before daemon startup
  await writeFile(
    join(stateDir, 'sensors', 'startup-valid.mjs'),
    `export default {
      id: 'user-startup-pull',
      name: 'Startup Pull',
      description: 'Auto-loaded at daemon startup',
      mode: 'pull',
      configSchema: [],
      async poll(ctx) {
        return {
          nextCursor: { step: 1 },
          baselineEstablished: true,
          events: [{ objectId: 'startup:1', observation: 'startup-signal-ok', observedAt: ctx.now.toISOString() }],
        }
      },
    }`,
    'utf8',
  )
  await writeFile(
    join(stateDir, 'sensors', 'startup-broken.mjs'),
    `export default { id: 'bad-sensor', name: 'Broken', description: 'Missing mode', configSchema: [] }`,
    'utf8',
  )

  const app = await bootSlice3Daemon(context, { stateDir })

  // 1. GET /v1/v2/plugins reflects startup auto-load + diagnostic isolation
  const snap1 = Schema.decodeUnknownSync(UserPluginsSnapshot)(await app.api('/v2/plugins', 200))
  assert.deepEqual(snap1.loadedSensorIds, ['user-startup-pull'])
  assert.deepEqual(snap1.loadedConnectorIds, [])
  assert.equal(snap1.diagnostics.length, 1)
  assert.equal(snap1.diagnostics[0]?.fileName, 'startup-broken.mjs')
  assert.ok(snap1.lastReloadedAt)

  // 2. Drop a new connector + fix the broken sensor, then call POST /v1/v2/plugins/reload
  await writeFile(
    join(stateDir, 'connectors', 'live-conn.mjs'),
    `export default {
      id: 'user-live-conn',
      kind: 'local-plugin',
      name: 'Live Connector',
      description: 'Added while daemon is running',
      configSchema: [],
      async probe() { return { status: 'ready', detail: 'live-ok' } },
    }`,
    'utf8',
  )
  await rm(join(stateDir, 'sensors', 'startup-broken.mjs'))

  const reloadRes = Schema.decodeUnknownSync(UserPluginsReloadResult)(
    await app.api('/v2/plugins/reload', 200, { method: 'POST' }),
  )
  assert.equal(reloadRes.connectorsLoaded, 1)
  assert.equal(reloadRes.sensorsLoaded, 1)
  assert.deepEqual(reloadRes.loadedConnectorIds, ['user-live-conn'])
  assert.deepEqual(reloadRes.loadedSensorIds, ['user-startup-pull'])
  assert.deepEqual(reloadRes.diagnostics, [])

  // 3. New connector shows up in GET /v1/v2/connectors and sensor runs via POST /v1/sensors/:id/run
  const conns = Schema.decodeUnknownSync(ConnectorsV2ListPayload)(await app.api('/v2/connectors', 200))
  const liveConn = conns.items.find((c) => c.descriptor.id === 'user-live-conn')
  assert.ok(liveConn)
  assert.equal(liveConn.descriptor.builtIn, false)

  await app.api('/sensors/user-startup-pull', 200, { method: 'PATCH', body: { enabled: true } })
  const runRes = Schema.decodeUnknownSync(SensorRunResultPayload)(
    await app.api('/sensors/user-startup-pull/run', 200, { method: 'POST', body: {} }),
  )
  assert.equal(runRes.ok, true)
  assert.equal(runRes.fragmentCount, 1)

  const search = await app.api<AmbientFragmentListPayload>('/connectors/search?q=startup-signal-ok', 200)
  assert.ok(search.items.some((f) => f.content.includes('startup-signal-ok')))
})

// =============================================================================
// 2. Agent-Patrol Sensor Execution, Backoff, Scheduler & Brain Wiring
// =============================================================================

test('SensorRuntime executes agent-patrol sensors (signal, quiet, error/timeout backoff, missing executor, scheduler)', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s3-patrol-')
  let currentNow = new Date('2026-12-05T10:00:00.000Z')
  const registry = new ConnectorRegistry({ directory: dir, now: () => currentNow })

  registry.register({
    id: 'mcp:linear',
    kind: 'mcp',
    name: 'Linear MCP',
    description: 'Linear workspace',
    tools: [
      { name: 'list_issues', description: 'List issues', readOnly: true },
      { name: 'create_issue', description: 'Create issue', readOnly: false },
    ],
  })
  await registry.updateConfig('mcp:linear', { enabled: true })

  const ingested: SensorIngestPayload[] = []
  const patrolCalls: AgentPatrolExecutionInput[] = []
  let nextPatrolOutcome: 'signal1' | 'quiet' | 'signal2' | 'error' | 'timeout' = 'signal1'

  const runtime = new SensorRuntime({
    directory: dir,
    connectorRegistry: registry,
    now: () => currentNow,
    baseBackoffMs: 1_000,
    maxBackoffMs: 10_000,
    onIngest: (payload) => {
      ingested.push(payload)
      return {
        insertedCount: payload.fragments.length,
        deduplicatedCount: 0,
        evictedCount: 0,
      }
    },
    runAgentPatrol: async (input) => {
      patrolCalls.push(input)
      if (nextPatrolOutcome === 'signal1') {
        return {
          hasSignal: true,
          summary: '发现高优任务 LIN-42 已分配给你。',
          objectId: 'linear:LIN-42',
          title: 'LIN-42',
          nextCursor: { checkedCount: 1 },
        }
      }
      if (nextPatrolOutcome === 'quiet') {
        return { hasSignal: false, nextCursor: { checkedCount: 2 } }
      }
      if (nextPatrolOutcome === 'signal2') {
        return {
          hasSignal: true,
          summary: 'LIN-42 状态变更为 In Review。',
          objectId: 'linear:LIN-42',
          title: 'LIN-42',
          nextCursor: { checkedCount: 3 },
        }
      }
      if (nextPatrolOutcome === 'error') {
        throw new Error('Upstream Linear API 503')
      }
      // timeout case: hang until aborted
      return await new Promise((_resolve, reject) => {
        input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
  })

  // Connector-backed agent-patrol sensor
  runtime.register({
    id: 'linear-patrol',
    name: 'Linear 高优巡检',
    description: 'Low-frequency read-only patrol for Linear issues',
    mode: 'agent-patrol',
    connectorId: 'mcp:linear',
    defaultIntervalSec: 300,
    configSchema: [{ key: 'team', label: 'Team', type: 'string', defaultValue: 'CORE' }],
    patrolPrompt(ctx) {
      return `检查团队 ${String(ctx.config.team)} 的高优任务变化。`
    },
  })

  // Standalone agent-patrol sensor
  runtime.register({
    id: 'standalone-patrol',
    name: '独立巡检',
    description: 'Standalone agent patrol without bound connector',
    mode: 'agent-patrol',
    connectorId: null,
    defaultIntervalSec: 600,
    configSchema: [],
    patrolPrompt() {
      return '巡检本地构建日志是否有异常。'
    },
  })

  await runtime.updateConfig('linear-patrol', { enabled: true })
  await runtime.updateConfig('standalone-patrol', { enabled: true })

  // 1. First run: baseline run -> fragment ingested to cold index, changes=[] (no proactive spam), ONLY read-only tools passed!
  const run1 = await runtime.runSensor('linear-patrol')
  assert.equal(run1.ok, true)
  assert.equal(run1.isBaselineRun, true)
  assert.equal(run1.baselineEstablished, true)
  assert.equal(run1.fragmentCount, 1)
  assert.equal(run1.changeCount, 0)
  assert.deepEqual(patrolCalls[0]?.readOnlyToolNames, ['list_issues'])
  assert.doesNotMatch(patrolCalls[0]!.prompt, /create_issue/)
  assert.equal(ingested.length, 1)
  assert.equal(ingested[0]?.mode, 'agent-patrol')
  assert.equal(ingested[0]?.fragments[0]?.content, '发现高优任务 LIN-42 已分配给你。')

  // 2. Quiet run (hasSignal: false) -> ZERO fragments ingested, lastSuccessAt updated cleanly, receives previousSummary & cursor
  currentNow = new Date('2026-12-05T10:06:00.000Z')
  nextPatrolOutcome = 'quiet'
  const run2 = await runtime.runSensor('linear-patrol')
  assert.equal(run2.ok, true)
  assert.equal(run2.isBaselineRun, false)
  assert.equal(run2.fragmentCount, 0)
  assert.equal(run2.changeCount, 0)
  assert.equal(patrolCalls[0]?.previousSummary, null)
  assert.equal(patrolCalls[1]?.previousSummary, '发现高优任务 LIN-42 已分配给你。')
  assert.equal(patrolCalls[1]?.cursor?.checkedCount, 1)
  assert.equal(ingested.length, 1)
  const statusAfterQuiet = await runtime.getStatus('linear-patrol')
  assert.equal(statusAfterQuiet.lastSuccessAt, currentNow.toISOString())
  assert.equal(statusAfterQuiet.health, 'idle')

  // 3. Scheduler triggers due agent-patrol sensors after intervalSec elapses
  currentNow = new Date('2026-12-05T10:12:00.000Z')
  nextPatrolOutcome = 'signal2'
  const dueResults = await runtime.runDuePullSensors()
  const linearDue = dueResults.find((r) => r.sensorId === 'linear-patrol')
  const standaloneDue = dueResults.find((r) => r.sensorId === 'standalone-patrol')
  assert.ok(linearDue && linearDue.ok)
  assert.equal(linearDue.isBaselineRun, false)
  assert.equal(linearDue.fragmentCount, 1)
  assert.equal(linearDue.changeCount, 1)
  assert.ok(standaloneDue && standaloneDue.ok)
  assert.equal(ingested.some((p) => p.sensorId === 'linear-patrol' && p.changes.length === 1), true)

  // 4. Error & timeout isolation -> enters backoff cleanly without crashing
  currentNow = new Date('2026-12-05T10:18:00.000Z')
  nextPatrolOutcome = 'error'
  const errRun = await runtime.runSensor('linear-patrol')
  assert.equal(errRun.ok, false)
  assert.match(errRun.error ?? '', /503/)
  const backoffStatus = await runtime.getStatus('linear-patrol')
  assert.equal(backoffStatus.health, 'backoff')
  assert.equal(backoffStatus.consecutiveFailures, 1)
  assert.ok(backoffStatus.nextRetryAt)

  // While in backoff, scheduler skips it
  const skippedInBackoff = await runtime.runSensor('linear-patrol')
  assert.equal(skippedInBackoff.skipped, true)
  assert.equal(skippedInBackoff.reason, 'backoff')

  // Timeout check
  nextPatrolOutcome = 'timeout'
  const timeoutRun = await runtime.runSensor('linear-patrol', { ignoreBackoff: true, timeoutMs: 40 })
  assert.equal(timeoutRun.ok, false)
  assert.match(timeoutRun.error ?? '', /timed out/i)

  // 5. Missing executor in minimal runtime fails gracefully into backoff without throwing
  const minimalRuntime = new SensorRuntime({ directory: dir, connectorRegistry: registry })
  minimalRuntime.register({
    id: 'no-exec-patrol',
    name: 'Unwired Patrol',
    description: 'Tests missing executor guard',
    mode: 'agent-patrol',
    connectorId: null,
    configSchema: [],
    patrolPrompt: () => 'check something',
  })
  await minimalRuntime.updateConfig('no-exec-patrol', { enabled: true })
  const missingExecRun = await minimalRuntime.runSensor('no-exec-patrol')
  assert.equal(missingExecRun.ok, false)
  assert.equal(missingExecRun.skipped, false)
  assert.match(missingExecRun.error ?? '', /not configured/i)
})

test('parseAgentPatrolOutput and daemon brainLayer wiring handle NO_CHANGE sentinels and signals cleanly', async (context) => {
  const nowIso = '2026-12-05T12:00:00.000Z'

  // Unit tests for NO_CHANGE / [NO_USER_REPLY] / JSON / plain-text parsing
  assert.deepEqual(parseAgentPatrolOutput('', { sensorId: 'p1', nowIso }), { hasSignal: false })
  assert.deepEqual(parseAgentPatrolOutput(AGENT_PATROL_NO_CHANGE_SENTINEL, { sensorId: 'p1', nowIso }), {
    hasSignal: false,
  })
  assert.deepEqual(parseAgentPatrolOutput('  `NO_CHANGE`  ', { sensorId: 'p1', nowIso }), { hasSignal: false })
  assert.deepEqual(parseAgentPatrolOutput('[NO_CHANGE]', { sensorId: 'p1', nowIso }), { hasSignal: false })
  assert.deepEqual(parseAgentPatrolOutput('NO_CHANGE。', { sensorId: 'p1', nowIso }), { hasSignal: false })
  assert.deepEqual(parseAgentPatrolOutput('**NO_CHANGE**', { sensorId: 'p1', nowIso }), { hasSignal: false })
  assert.deepEqual(parseAgentPatrolOutput('[NO_CHANGE].', { sensorId: 'p1', nowIso }), { hasSignal: false })
  assert.deepEqual(parseAgentPatrolOutput('_NO_CHANGE_！', { sensorId: 'p1', nowIso }), { hasSignal: false })
  assert.deepEqual(parseAgentPatrolOutput(noScheduledReply, { sensorId: 'p1', nowIso }), { hasSignal: false })
  const notQuietSignal = parseAgentPatrolOutput('**NO_CHANGE** — 实际检测到新构建异常。', { sensorId: 'p1', nowIso })
  assert.equal(notQuietSignal.hasSignal, true)
  assert.deepEqual(
    parseAgentPatrolOutput('```json\n{"hasSignal": false, "nextCursor": {"rev": 7}}\n```', {
      sensorId: 'p1',
      nowIso,
    }),
    { hasSignal: false, nextCursor: { rev: 7 } },
  )
  const jsonSignal = parseAgentPatrolOutput(
    JSON.stringify({
      hasSignal: true,
      summary: '新增发布告警 #99',
      objectId: 'alert:99',
      title: 'Release Alert',
    }),
    { sensorId: 'p1', nowIso },
  )
  assert.equal(jsonSignal.hasSignal, true)
  assert.equal(jsonSignal.summary, '新增发布告警 #99')
  assert.equal(jsonSignal.objectId, 'alert:99')
  assert.equal(jsonSignal.title, 'Release Alert')

  const plainSignal = parseAgentPatrolOutput('发现 2 条未读故障通知。', { sensorId: 'p1', nowIso })
  assert.equal(plainSignal.hasSignal, true)
  assert.equal(plainSignal.summary, '发现 2 条未读故障通知。')
  assert.equal(plainSignal.objectId, 'patrol:p1')

  const instr = buildAgentPatrolInstructions(['read_items'])
  assert.match(instr, /NO_CHANGE/)
  assert.match(instr, /read_items/)

  // End-to-end daemon test with mock BrainInference proving brainLayer wires agent-patrol
  const capturedRequests: InferenceRequest[] = []
  let mockReply = 'NO_CHANGE'
  const mockInference = Layer.succeed(
    BrainInference,
    BrainInference.of({
      infer: (req) =>
        Effect.sync(() => {
          capturedRequests.push(req)
          return mockReply
        }),
    }),
  )

  const app = await bootSlice3Daemon(context, { inference: mockInference })
  await app.daemon.runtime.runPromise(
    AmbientContextService.use((svc) =>
      Effect.sync(() => {
        svc.sensorRuntime.register({
          id: 'daemon-patrol-test',
          name: 'Daemon Patrol Test',
          description: 'Wired through brainLayer',
          mode: 'agent-patrol',
          connectorId: null,
          configSchema: [],
          patrolPrompt: () => '检查是否有新的构建失败。',
        })
      }),
    ),
  )
  await app.api('/sensors/daemon-patrol-test', 200, { method: 'PATCH', body: { enabled: true } })

  // 1. NO_CHANGE reply -> ok=true, zero fragments ingested, customToolsOnly=true, no previous quotedMessage
  mockReply = 'NO_CHANGE'
  const quietRun = Schema.decodeUnknownSync(SensorRunResultPayload)(
    await app.api('/sensors/daemon-patrol-test/run', 200, { method: 'POST', body: {} }),
  )
  assert.equal(quietRun.ok, true)
  assert.equal(quietRun.fragmentCount, 0)
  assert.equal(capturedRequests.length, 1)
  assert.equal(capturedRequests[0]?.sessionMode, 'ephemeral')
  assert.equal(capturedRequests[0]?.customToolsOnly, true)
  assert.deepEqual(capturedRequests[0]?.tools, [])
  assert.equal(capturedRequests[0]?.context.quotedMessage, undefined)
  assert.deepEqual(capturedRequests[0]?.readOnlyGuard, { allowFullTools: false, allowedWritePaths: [] })
  assert.match(capturedRequests[0]?.scheduledQuery?.instructions ?? '', /NO_CHANGE/)

  // 2. Real signal reply -> ingested into ambient_fragments SQLite cold index
  mockReply = 'CI 流水线 main 分支在最近一次构建中失败。'
  const signalRun = Schema.decodeUnknownSync(SensorRunResultPayload)(
    await app.api('/sensors/daemon-patrol-test/run', 200, { method: 'POST', body: {} }),
  )
  assert.equal(signalRun.ok, true)
  assert.equal(signalRun.fragmentCount, 1)
  assert.equal(signalRun.changeCount, 1)

  // 3. Subsequent run passes previousSummary as context.quotedMessage so on_change can compare baseline (I1)
  mockReply = 'NO_CHANGE。'
  const followUpQuietRun = Schema.decodeUnknownSync(SensorRunResultPayload)(
    await app.api('/sensors/daemon-patrol-test/run', 200, { method: 'POST', body: {} }),
  )
  assert.equal(followUpQuietRun.ok, true)
  assert.equal(followUpQuietRun.fragmentCount, 0)
  assert.equal(capturedRequests.length, 3)
  assert.deepEqual(capturedRequests[2]?.context.quotedMessage, {
    role: 'assistant',
    content: 'CI 流水线 main 分支在最近一次构建中失败。',
  })

  await app.api('/attention/config', 200, { method: 'PUT', body: { dailyTokenCap: 0 } })
  const budgetHeld = Schema.decodeUnknownSync(SensorRunResultPayload)(
    await app.api('/sensors/daemon-patrol-test/run', 200, { method: 'POST', body: {} }),
  )
  assert.equal(budgetHeld.ok, true)
  assert.equal(budgetHeld.fragmentCount, 0)
  assert.equal(capturedRequests.length, 3, 'a depleted budget never calls inference')

  const found = await app.api<AmbientFragmentListPayload>('/connectors/search?q=流水线', 200)
  assert.ok(found.items.some((f) => f.content.includes('CI 流水线 main 分支')))
})

test('B1 + Minor #3: brainLayer agent-patrol uses customToolsOnly, scopes local-plugin tools by connectorId, and exposes only read-only MCP tools', async (context) => {
  const capturedRequests: InferenceRequest[] = []
  const toolExecutions: Array<{ readonly source: string; readonly args: unknown }> = []

  const mockInference = Layer.succeed(
    BrainInference,
    BrainInference.of({
      infer: (req) =>
        Effect.tryPromise({
          try: async () => {
            capturedRequests.push(req)
            // Execute every tool exposed to the patrol turn to verify routing & read-only proxy
            for (const tool of req.tools) {
              const res = await tool.execute({ filter: 'open' })
              toolExecutions.push({ source: tool.name, args: res })
            }
            return 'NO_CHANGE'
          },
          catch: (err) => {
            throw err
          },
        }),
    }),
  )

  const app = await bootSlice3Daemon(context, { inference: mockInference })

  await app.daemon.runtime.runPromise(
    AmbientContextService.use((svc) =>
      Effect.promise(async () => {
        // Two local-plugin connectors sharing an identical read-only tool name ("shared_query") + a mutating tool
        svc.connectorRegistry.register({
          id: 'local-alpha',
          kind: 'local-plugin',
          name: 'Local Alpha',
          description: 'Alpha connector',
          configSchema: [],
          async probe() {
            return { status: 'ready', detail: 'ok' }
          },
          getTools() {
            return [
              {
                name: 'shared_query',
                description: 'Alpha read query',
                readOnly: true,
                async execute() {
                  return { from: 'local-alpha' }
                },
              },
              {
                name: 'alpha_write',
                description: 'Alpha write mutation',
                readOnly: false,
                async execute() {
                  return { mutated: true }
                },
              },
            ]
          },
        })
        svc.connectorRegistry.register({
          id: 'local-beta',
          kind: 'local-plugin',
          name: 'Local Beta',
          description: 'Beta connector',
          configSchema: [],
          async probe() {
            return { status: 'ready', detail: 'ok' }
          },
          getTools() {
            return [
              {
                name: 'shared_query',
                description: 'Beta read query',
                readOnly: true,
                async execute() {
                  return { from: 'local-beta' }
                },
              },
              {
                name: 'beta_delete',
                description: 'Beta destructive write',
                readOnly: false,
                async execute() {
                  return { deleted: true }
                },
              },
            ]
          },
        })

        // MCP connector with both readOnly: true and readOnly: false tools
        svc.connectorRegistry.register({
          id: 'mcp:linear-test',
          kind: 'mcp',
          name: 'Linear Test MCP',
          description: 'Mock MCP connector',
          tools: [
            {
              name: 'mcp_list_issues',
              description: 'List Linear issues (read-only)',
              readOnly: true,
              inputSchema: { type: 'object', properties: { filter: { type: 'string' } } },
            },
            {
              name: 'mcp_delete_issue',
              description: 'Delete Linear issue (mutating)',
              readOnly: false,
            },
          ],
          async callTool(toolName, args) {
            return { mcpTool: toolName, args }
          },
        })

        await svc.connectorRegistry.updateConfig('local-alpha', { enabled: true })
        await svc.connectorRegistry.updateConfig('local-beta', { enabled: true })
        await svc.connectorRegistry.updateConfig('mcp:linear-test', { enabled: true })

        svc.sensorRuntime.register({
          id: 'beta-patrol',
          name: 'Beta Patrol',
          description: 'Bound strictly to local-beta',
          mode: 'agent-patrol',
          connectorId: 'local-beta',
          configSchema: [],
          patrolPrompt: () => 'Check Beta updates.',
        })
        svc.sensorRuntime.register({
          id: 'linear-mcp-patrol',
          name: 'Linear MCP Patrol',
          description: 'Bound strictly to mcp:linear-test',
          mode: 'agent-patrol',
          connectorId: 'mcp:linear-test',
          configSchema: [],
          patrolPrompt: () => 'Check Linear issues.',
        })
      }),
    ),
  )

  await app.api('/sensors/beta-patrol', 200, { method: 'PATCH', body: { enabled: true } })
  await app.api('/sensors/linear-mcp-patrol', 200, { method: 'PATCH', body: { enabled: true } })

  // 1. Run local-beta patrol -> customToolsOnly: true, ONLY local-beta's shared_query, NEVER alpha's or beta_delete
  const betaRun = Schema.decodeUnknownSync(SensorRunResultPayload)(
    await app.api('/sensors/beta-patrol/run', 200, { method: 'POST', body: {} }),
  )
  assert.equal(betaRun.ok, true)
  const betaReq = capturedRequests[0]!
  assert.equal(betaReq.customToolsOnly, true)
  assert.deepEqual(
    betaReq.tools.map((t) => t.name),
    ['shared_query'],
  )
  assert.equal(betaReq.tools[0]?.description, 'Beta read query')
  assert.deepEqual(toolExecutions[0], { source: 'shared_query', args: { from: 'local-beta' } })

  // 2. Run MCP-backed patrol -> customToolsOnly: true, ONLY readOnly: true mcp_list_issues via callReadOnly, omits mcp_delete_issue
  const mcpRun = Schema.decodeUnknownSync(SensorRunResultPayload)(
    await app.api('/sensors/linear-mcp-patrol/run', 200, { method: 'POST', body: {} }),
  )
  assert.equal(mcpRun.ok, true)
  const mcpReq = capturedRequests[1]!
  assert.equal(mcpReq.customToolsOnly, true)
  assert.deepEqual(
    mcpReq.tools.map((t) => t.name),
    ['mcp_list_issues'],
  )
  assert.equal(mcpReq.tools[0]?.description, 'List Linear issues (read-only)')
  assert.deepEqual(mcpReq.tools[0]?.jsonSchema, {
    type: 'object',
    properties: { filter: { type: 'string' } },
  })
  assert.deepEqual(toolExecutions[1], {
    source: 'mcp_list_issues',
    args: { mcpTool: 'mcp_list_issues', args: { filter: 'open' } },
  })
})

test('B2 + Minor #4 + Minor #8: hanging plugin times out without deadlocking reload, content-hash reuses unchanged ESM modules, and mcp: prefix is reserved', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s3-hang-hash-mcp-')
  const connectorsDir = join(dir, 'connectors')
  const sensorsDir = join(dir, 'sensors')
  const loadCounterFile = join(dir, 'load-counter.log')
  await mkdir(connectorsDir, { recursive: true })
  await mkdir(sensorsDir, { recursive: true })

  const registry = new ConnectorRegistry({ directory: dir })
  const runtime = new SensorRuntime({ directory: dir, connectorRegistry: registry })

  // 1. Hanging plugin (never resolves top-level await)
  await writeFile(
    join(sensorsDir, '00-hang.mjs'),
    `await new Promise(() => {})\nexport default { id: 'never-finishes', name: 'Hang', description: 'Hangs', mode: 'pull', configSchema: [], async poll() { return { nextCursor: {}, events: [], baselineEstablished: true } } }\n`,
    'utf8',
  )

  // 2. Healthy sibling plugin that records module evaluation count (to verify content-hash reuse)
  const goodSensorFile = join(sensorsDir, '10-good.mjs')
  await writeFile(
    goodSensorFile,
    `import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(loadCounterFile)}, 'eval-v1\\n', 'utf8')
export default {
  id: 'good-after-hang',
  name: 'Good Sensor',
  description: 'Loads despite hanging sibling',
  mode: 'pull',
  configSchema: [],
  async poll(ctx) {
    return { nextCursor: { v: 1 }, events: [], baselineEstablished: true }
  },
}
`,
    'utf8',
  )

  // 3. Reserved mcp: prefix user connector -> rejected cleanly (Minor #8)
  await writeFile(
    join(connectorsDir, '01-mcp-prefix.mjs'),
    `export default {
      id: 'mcp:spoofed',
      kind: 'local-plugin',
      name: 'Spoof MCP',
      description: 'Tries to hijack mcp: namespace',
      configSchema: [],
      async probe() { return { status: 'ready', detail: 'bad' } },
    }`,
    'utf8',
  )

  const loader = new UserPluginLoader({
    directory: dir,
    connectorRegistry: registry,
    sensorRuntime: runtime,
    importTimeoutMs: 150,
  })

  const startedAt = Date.now()
  const r1 = await loader.reloadUserPlugins()
  const elapsedMs = Date.now() - startedAt
  assert.ok(elapsedMs < 3_000, `Expected hanging plugin reload to complete promptly, took ${elapsedMs}ms`)
  assert.deepEqual(r1.loadedSensorIds, ['good-after-hang'])
  assert.deepEqual(r1.loadedConnectorIds, [])

  const hangDiag = r1.diagnostics.find((d) => d.fileName === '00-hang.mjs')
  assert.ok(hangDiag, 'Expected timeout diagnostic for 00-hang.mjs')
  assert.match(hangDiag.error, /timed out after 150ms/i)

  const mcpPrefixDiag = r1.diagnostics.find((d) => d.fileName === '01-mcp-prefix.mjs')
  assert.ok(mcpPrefixDiag, 'Expected reserved mcp: prefix diagnostic')
  assert.match(mcpPrefixDiag.error, /reserved "mcp:" prefix/i)

  // Remove hanging plugin and reload again -> proves reload lock was released cleanly
  await rm(join(sensorsDir, '00-hang.mjs'))
  const r2 = await loader.reloadUserPlugins()
  assert.deepEqual(r2.loadedSensorIds, ['good-after-hang'])
  assert.equal(r2.diagnostics.some((d) => d.fileName === '00-hang.mjs'), false)

  // Content-hash cache check (Minor #4): unchanged file did NOT re-evaluate on r2
  const evalsBeforeEdit = (await readFile(loadCounterFile, 'utf8')).trim().split('\n')
  assert.deepEqual(evalsBeforeEdit, ['eval-v1'])

  // Edit content -> content hash changes -> re-evaluates cleanly
  await writeFile(
    goodSensorFile,
    `import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(loadCounterFile)}, 'eval-v2\\n', 'utf8')
export default {
  id: 'good-after-hang',
  name: 'Good Sensor v2',
  description: 'Updated content hash busts cache',
  mode: 'pull',
  configSchema: [],
  async poll(ctx) {
    return { nextCursor: { v: 2 }, events: [], baselineEstablished: true }
  },
}
`,
    'utf8',
  )
  const r3 = await loader.reloadUserPlugins()
  assert.deepEqual(r3.loadedSensorIds, ['good-after-hang'])
  assert.equal(runtime.getPlugin('good-after-hang')?.name, 'Good Sensor v2')
  const evalsAfterEdit = (await readFile(loadCounterFile, 'utf8')).trim().split('\n')
  assert.deepEqual(evalsAfterEdit, ['eval-v1', 'eval-v2'])

  // Minor #8 second half: syncMcpJsonToRegistry skips overwriting a registered non-MCP connector
  const mcpPool = new McpClientPool()
  context.after(async () => {
    await mcpPool.closeAll()
  })
  registry.register({
    id: 'mcp:existing-local',
    kind: 'local-plugin',
    name: 'Existing Local',
    description: 'Pre-existing non-MCP connector',
    configSchema: [],
    async probe() {
      return { status: 'ready', detail: 'local' }
    },
  })
  await writeFile(
    join(dir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        'existing-local': { type: 'http', url: 'https://example.com/mcp', enabled: true },
      },
    }),
    'utf8',
  )
  const synced = await syncMcpJsonToRegistry(dir, registry, mcpPool)
  assert.deepEqual(synced, [])
  assert.equal(registry.getPlugin('mcp:existing-local')?.kind, 'local-plugin')
})

test('Minor #6: push sensor runtime reportError surfaces watcher errors into health/lastError (scrubbed) and recovers on next emit', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s3-push-err-')
  const runtime = new SensorRuntime({ directory: dir })
  context.after(async () => {
    await runtime.stopPushSensors()
  })

  const secretVal = 'push-secret-token-xyz9'
  let triggerErr!: (err: unknown) => Promise<void>
  let triggerEmit!: () => Promise<void>

  runtime.register({
    id: 'push-err-demo',
    name: 'Push Error Demo',
    description: 'Surfaces runtime watcher errors cleanly',
    mode: 'push',
    connectorId: null,
    configSchema: [{ key: 'apiKey', label: 'API Key', type: 'secret' }],
    async start(ctx) {
      triggerErr = async (err) => {
        await ctx.reportError?.(err)
      }
      triggerEmit = async () => {
        await ctx.emit({
          objectId: 'push-err-demo:recovered',
          observation: 'Watcher recovered cleanly',
          observedAt: new Date().toISOString(),
        })
      }
      return async () => {}
    },
  })

  await runtime.updateConfig('push-err-demo', {
    enabled: true,
    config: { apiKey: secretVal },
  })
  assert.equal((await runtime.getStatus('push-err-demo')).health, 'listening')

  await triggerErr(new Error(`ENOSPC while watching dir with key=${secretVal}`))
  const errStatus = await runtime.getStatus('push-err-demo')
  assert.equal(errStatus.health, 'error')
  assert.equal(errStatus.consecutiveFailures, 1)
  assert.ok(errStatus.lastError)
  assert.equal(errStatus.lastError.includes(secretVal), false)
  assert.ok(errStatus.lastError.includes(REDACTED_SECRET_PLACEHOLDER))

  await triggerEmit()
  const recoveredStatus = await runtime.getStatus('push-err-demo')
  assert.equal(recoveredStatus.health, 'listening')
  assert.equal(recoveredStatus.lastError, null)
  assert.equal(recoveredStatus.consecutiveFailures, 0)
})

// =============================================================================
// 3. Built-in Standalone Push Sensor: fs-watch End-to-End
// =============================================================================

test('Built-in fs-watch standalone push sensor debounces real-time events, filters ignores/extensions, and tears down cleanly', async (context) => {
  const watchedDir = await makeTempDir(context, 'damiao-s3-fswatch-target-')
  await mkdir(join(watchedDir, '.git'), { recursive: true })
  await mkdir(join(watchedDir, 'node_modules', 'pkg'), { recursive: true })

  // Unit check ignore path matcher
  assert.equal(isIgnoredFsWatchPath('.git/HEAD', ['.git', 'node_modules', '.DS_Store']), true)
  assert.equal(isIgnoredFsWatchPath('node_modules/pkg/readme.md', ['.git', 'node_modules', '.DS_Store']), true)
  assert.equal(isIgnoredFsWatchPath('sub/.DS_Store', ['.git', 'node_modules', '.DS_Store']), true)
  assert.equal(isIgnoredFsWatchPath('notes/plan.md', ['.git', 'node_modules', '.DS_Store']), false)

  const app = await bootSlice3Daemon(context)

  // 1. Verify fs-watch is registered as built-in standalone push sensor, disabled by default
  const sensors = Schema.decodeUnknownSync(SensorsListPayload)(await app.api('/sensors', 200))
  const fsWatch = sensors.items.find((item) => item.descriptor.id === FS_WATCH_SENSOR_ID)
  assert.ok(fsWatch, 'fs-watch must be registered in built-in sensors')
  assert.equal(fsWatch.descriptor.builtIn, true)
  assert.equal(fsWatch.descriptor.mode, 'push')
  assert.equal(fsWatch.descriptor.connectorId, null)
  assert.equal(fsWatch.config.enabled, false)

  // 2. Invalid directory config fails cleanly without crashing
  const invalidUpdate = Schema.decodeUnknownSync(SensorStatusSnapshot)(
    await app.api(`/sensors/${FS_WATCH_SENSOR_ID}`, 200, {
      method: 'PATCH',
      body: {
        enabled: true,
        config: {
          directories: ['relative/not/allowed'],
        },
      },
    }),
  )
  assert.notEqual(invalidUpdate.health, 'listening')
  assert.match(invalidUpdate.lastError ?? '', /绝对路径/)

  // 3. Enable fs-watch pointing at watchedDir with .md filter & 120ms debounce
  const enabledStatus = Schema.decodeUnknownSync(SensorStatusSnapshot)(
    await app.api(`/sensors/${FS_WATCH_SENSOR_ID}`, 200, {
      method: 'PATCH',
      body: {
        enabled: true,
        config: {
          directories: [watchedDir],
          extensions: ['.md'],
          ignorePatterns: ['.git', 'node_modules', '.DS_Store'],
          debounceMs: 120,
        },
      },
    }),
  )
  assert.equal(enabledStatus.health, 'listening')

  // 4. Write ignored files & non-matching extension files + burst-write a matching .md file
  await writeFile(join(watchedDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  await writeFile(join(watchedDir, 'node_modules', 'pkg', 'index.md'), '# ignored\n', 'utf8')
  await writeFile(join(watchedDir, '.DS_Store'), 'junk', 'utf8')
  await writeFile(join(watchedDir, 'ignored-ext.json'), '{"ok":true}', 'utf8')

  const targetMd = join(watchedDir, 'roadmap-notes.md')
  await writeFile(targetMd, '# Draft 1\n', 'utf8')
  await writeFile(targetMd, '# Draft 2 — rapid atomic update\n', 'utf8')
  await writeFile(targetMd, '# Draft 3 — final content\n', 'utf8')

  // Wait for debounced real-time event to land in SQLite ambient_fragments
  const readFsFragments = async () =>
    await app.daemon.runtime.runPromise(
      SqliteStore.use((store) =>
        store.read((db) => searchAmbientFragments(db, { query: '', sources: [FS_WATCH_SENSOR_ID], limit: 20 })),
      ),
    )

  const arrived = await waitForCondition(async () => {
    const items = await readFsFragments()
    return items.some((f) => f.threadTitle === 'roadmap-notes.md')
  }, 5_000)
  assert.equal(arrived, true, 'Expected debounced fs-watch event for roadmap-notes.md in ambient_fragments')

  // Wait an extra debounce window to confirm ignored files did NOT produce fragments
  await new Promise((r) => setTimeout(r, 300))
  const fragmentsAfterBurst = await readFsFragments()
  assert.equal(
    fragmentsAfterBurst.filter((f) => f.threadTitle === 'roadmap-notes.md').length,
    1,
    'Rapid burst edits should be debounced into a single fragment',
  )
  assert.equal(fragmentsAfterBurst.some((f) => f.content.includes('.git')), false)
  assert.equal(fragmentsAfterBurst.some((f) => f.content.includes('node_modules')), false)
  assert.equal(fragmentsAfterBurst.some((f) => f.content.includes('.DS_Store')), false)
  assert.equal(fragmentsAfterBurst.some((f) => f.content.includes('ignored-ext.json')), false)

  // 5. Disable fs-watch -> FSWatcher handles & timers cleaned up, subsequent writes emit nothing
  const disabledStatus = Schema.decodeUnknownSync(SensorStatusSnapshot)(
    await app.api(`/sensors/${FS_WATCH_SENSOR_ID}`, 200, {
      method: 'PATCH',
      body: { enabled: false },
    }),
  )
  assert.equal(disabledStatus.health, 'disabled')

  await writeFile(join(watchedDir, 'after-stop.md'), '# should not be observed\n', 'utf8')
  await new Promise((r) => setTimeout(r, 300))
  const fragmentsAfterStop = await readFsFragments()
  assert.equal(fragmentsAfterStop.some((f) => f.threadTitle === 'after-stop.md'), false)
})

// =============================================================================
// 4. Short-Secret Scrub Guard Polish
// =============================================================================

test('scrubSecretsFromText skips ultra-short secrets (< 4 chars) while scrubbing real secrets (>= 4 chars)', () => {
  const realSecret = 'fixture-token-4567'
  const encodedReal = Buffer.from(realSecret, 'utf8').toString('base64')
  const shortSecrets = ['1', 'ab', 'dev', '  x  ']

  const diagnostic = `HTTP 501 in dev mode (attempt 1 of ab): auth=${realSecret}, b64=${encodedReal}`
  const scrubbed = scrubSecretsFromText(diagnostic, [...shortSecrets, realSecret])

  // Normal words & numbers matching < 4 char env vars MUST remain untouched
  assert.match(scrubbed, /HTTP 501 in dev mode \(attempt 1 of ab\)/)
  // Real secrets (>= 4 chars) and their base64 representations MUST be redacted
  assert.equal(scrubbed.includes(realSecret), false)
  assert.equal(scrubbed.includes(encodedReal), false)
  assert.equal(
    scrubbed,
    `HTTP 501 in dev mode (attempt 1 of ab): auth=${REDACTED_SECRET_PLACEHOLDER}, b64=${REDACTED_SECRET_PLACEHOLDER}`,
  )
})
