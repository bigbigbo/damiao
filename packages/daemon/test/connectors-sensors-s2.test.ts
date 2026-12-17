import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CapabilitiesSnapshot,
  ClientRequestId,
  ConnectorsConfig,
  ConnectorsStatusSnapshot,
  ConnectorsV2ListPayload,
  ConnectorStatusSnapshot,
  ConnectorSyncRunResult,
  NotFoundError,
  SensorRunResultPayload,
  SensorsListPayload,
  SensorStatusSnapshot,
  ValidationError,
  type AmbientFragmentListPayload,
} from '@damiao/contracts'
import { Effect, Layer, Schema } from 'effect'
import { CapabilitySettings } from '../src/contexts/brain/capabilities.js'
import { BrainInference, type BrainTool } from '../src/contexts/brain/domain.js'
import {
  AmbientContextService,
  AmbientReadOnlyViolationError,
  ConnectorRegistry,
  LEGACY_MIGRATED_SENSOR_IDS,
  McpClientPool,
  REDACTED_SECRET_PLACEHOLDER,
  SensorReadOnlyViolationError,
  SensorRuntime,
  collectEnabledConnectorBrainTools,
  connectorRegistryFilePath,
  connectorsConfigPath,
  createMcpConnectorRegistration,
  readRawConnectorsConfig,
  registerBuiltinConnectorsAndSensors,
  searchAmbientFragments,
  syncMcpJsonToRegistry,
  validateHttpBaseUrl,
  validateReadOnlyGhArgs,
} from '../src/contexts/connectors/index.js'
import { startTestDaemon as startDaemon } from './fixtures/start-daemon.js'
import {
  CommandError,
  CommandRunner,
  type CommandRequest,
  type CommandResult,
} from '../src/platform/command-runner.js'
import { DaemonConfig } from '../src/platform/config.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'

const MCP_FIXTURE_SCRIPT = fileURLToPath(new URL('./fixtures/mcp-stdio-fixture.mjs', import.meta.url))

async function makeTempDir(context: TestContext, prefix = 'damiao-cs-s2-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  context.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 30))
  }
  return !isProcessAlive(pid)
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

async function bootSlice2Daemon(
  context: TestContext,
  options?: {
    readonly stateDir?: string
    readonly runCommand?: (req: CommandRequest) => Promise<CommandResult>
    readonly fetchImpl?: typeof fetch
    readonly inference?: Layer.Layer<BrainInference>
    readonly findGhExecutable?: () => string | null
  },
) {
  const root = options?.stateDir ? null : await mkdtemp(join(tmpdir(), 'damiao-s2-daemon-'))
  const stateDir = options?.stateDir ?? join(root!, 'state')
  const runnerLayer = Layer.succeed(CommandRunner, makeMockCommandRunner(options?.runCommand))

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

  const prev = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = stateDir
  try {
    daemon = await startDaemon({
      port: 0,
      commandRunner: runnerLayer,
      inference: options?.inference,
      connectors: {
        fetchImpl: options?.fetchImpl,
        autoPoll: false,
        findGhExecutable: options?.findGhExecutable,
      },
    })
  } finally {
    if (prev === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = prev
  }

  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const store = await daemon.runtime.runPromise(SqliteStore)
  const ambient = await daemon.runtime.runPromise(AmbientContextService)
  const addr = daemon.server.address()
  assert.ok(addr && typeof addr === 'object')
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`

  async function api<T>(
    path: string,
    expectedStatus: number,
    init?: { method?: string; body?: unknown },
  ): Promise<T> {
    const hasBody = init?.body !== undefined
    const method = init?.method ?? (hasBody ? 'POST' : 'GET')
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      },
      body: hasBody ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(10_000),
    })
    const json = (await res.json()) as T
    assert.equal(res.status, expectedStatus, `HTTP ${res.status} on ${method} ${path}: ${JSON.stringify(json)}`)
    return json
  }

  return { daemon, stateDir, store, ambient, api }
}

test('Slice 2 Built-in Catalog: github/jira/slack register disabled by default, match migration IDs, enforce read-only/SSRF/allowlist guards, redact secrets, and expose tools only when enabled', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s2-builtin-')
  const registry = new ConnectorRegistry({ directory: dir })
  const sensorRuntime = new SensorRuntime({ directory: dir, connectorRegistry: registry })

  const mockRunner = makeMockCommandRunner(async (req) => {
    if (req.command === 'gh' && req.args[0] === 'auth' && req.args[1] === 'status') {
      return { stdout: 'Logged in to github.com', stderr: '' }
    }
    if (req.command === 'gh' && req.args[0] === 'api' && req.args[1] === 'graphql') {
      return {
        stdout: JSON.stringify([
          {
            data: {
              viewer: { login: 'casey' },
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      number: 42,
                      title: 'Refactor Connectors & Sensors',
                      url: 'https://github.com/acme/damiao/pull/42',
                      updatedAt: '2026-12-05T08:00:00.000Z',
                      isDraft: false,
                      reviewDecision: 'APPROVED',
                      reviewRequests: { nodes: [] },
                      commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
                    },
                  ],
                },
              },
            },
          },
        ]),
        stderr: '',
      }
    }
    if (req.command === 'gh' && req.args[0] === 'pr' && req.args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          number: 42,
          title: 'Refactor Connectors & Sensors',
          state: 'OPEN',
          url: 'https://github.com/acme/damiao/pull/42',
        }),
        stderr: '',
      }
    }
    throw new Error(`Unexpected command: ${req.command} ${req.args.join(' ')}`)
  })

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.endsWith('/rest/api/3/myself')) {
      return Response.json({ accountId: 'acc-1', displayName: 'Casey' })
    }
    if (url.includes('/rest/api/3/search/jql')) {
      return Response.json({
        issues: [
          {
            key: 'CORE-77',
            fields: {
              summary: 'Wire MCP client pool',
              status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
              priority: { name: 'High' },
              assignee: { displayName: 'Casey' },
              updated: '2026-12-05T08:00:00.000Z',
              description: 'Read-only search test',
              comment: { comments: [] },
            },
          },
        ],
        isLast: true,
      })
    }
    if (url.endsWith('/auth.test')) {
      return Response.json({ ok: true, team: 'Damiao', user: 'bot' })
    }
    if (url.includes('/conversations.list')) {
      return Response.json({ ok: true, channels: [{ id: 'C01ENG', name: 'eng' }, { id: 'C02PRIV', name: 'private-hr' }] })
    }
    if (url.includes('/conversations.history')) {
      return Response.json({
        ok: true,
        messages: [{ ts: '1764921600.000100', username: 'Alice', text: 'Release train is green' }],
      })
    }
    return new Response(null, { status: 404 })
  }

  registerBuiltinConnectorsAndSensors(registry, sensorRuntime, {
    runner: mockRunner,
    fetchImpl: mockFetch,
    findGhExecutable: () => '/usr/bin/gh',
  })

  // 1. Exact IDs match migration.ts, archived is completely absent, all disabled by default
  const connectorIds = registry.listDescriptors().map((d) => d.id).sort()
  assert.deepEqual(connectorIds, ['github', 'jira', 'slack'])
  assert.equal(registry.getPlugin('archived'), undefined)

  const sensorIds = sensorRuntime.listDescriptors().map((d) => d.id).sort()
  assert.deepEqual(sensorIds, [
    'fs-watch',
    LEGACY_MIGRATED_SENSOR_IDS.github,
    LEGACY_MIGRATED_SENSOR_IDS.jira,
    LEGACY_MIGRATED_SENSOR_IDS.slack,
  ].sort())
  assert.equal(sensorRuntime.getPlugin('archived'), undefined)

  for (const id of connectorIds) {
    assert.equal(await registry.isEnabled(id), false)
    assert.deepEqual(await registry.listTools(id), [])
  }
  assert.deepEqual(await collectEnabledConnectorBrainTools(registry), [])

  // 2. Security guards: gh read-only arg allowlist + SSRF URL validation
  for (const badArgs of [
    ['pr', 'merge', '42'],
    ['pr', 'create', '--title', 'x'],
    ['pr', 'comment', '42', '--body', 'hi'],
    ['pr', 'view', '42', '--web'],
    ['api', 'graphql', '-f', 'query=mutation { closePullRequest(input: {}) { clientMutationId } }'],
    ['api', 'graphql', '-X', 'DELETE', '-f', 'query=query { viewer { login } }'],
    ['issue', 'delete', '1'],
  ]) {
    assert.throws(
      () => validateReadOnlyGhArgs('gh', badArgs),
      (err: unknown) => err instanceof AmbientReadOnlyViolationError,
      `Expected gh ${badArgs.join(' ')} to be rejected`,
    )
  }
  assert.throws(() => validateReadOnlyGhArgs('/bin/sh', ['pr', 'list']), AmbientReadOnlyViolationError)
  assert.throws(() => validateHttpBaseUrl('file:///etc/passwd', 'Jira baseUrl'), ValidationError)
  assert.throws(() => validateHttpBaseUrl('http://169.254.169.254/latest/meta-data', 'Jira baseUrl'), ValidationError)
  assert.throws(() => validateHttpBaseUrl('https://user:pass@jira.example.com', 'Jira baseUrl'), ValidationError)

  // 3. Enable all 3 built-in connectors with secrets -> secrets redacted on read, tools exposed
  await registry.updateConfig('github', { enabled: true })
  const jiraSaved = await registry.updateConfig('jira', {
    enabled: true,
    config: { baseUrl: 'https://jira.example.test', email: 'casey@example.com', apiToken: 'fixture-jira' },
  })
  assert.equal(jiraSaved.config.apiToken, REDACTED_SECRET_PLACEHOLDER)
  assert.deepEqual(jiraSaved.hasSecrets, { apiToken: true })

  const slackSaved = await registry.updateConfig('slack', {
    enabled: true,
    config: { endpointUrl: 'https://slack.example.test/api', token: 'fixture-secret-abc' },
  })
  assert.equal(slackSaved.config.token, REDACTED_SECRET_PLACEHOLDER)
  assert.deepEqual(slackSaved.hasSecrets, { token: true })

  assert.equal((await registry.probe('github')).status, 'ready')
  assert.equal((await registry.probe('jira')).status, 'ready')
  assert.equal((await registry.probe('slack')).status, 'ready')

  // Configure sensors so tool defaults & Slack allowlist are populated
  await sensorRuntime.updateConfig(LEGACY_MIGRATED_SENSOR_IDS.github, {
    enabled: true,
    config: { repositories: ['acme/damiao'] },
  })
  await sensorRuntime.updateConfig(LEGACY_MIGRATED_SENSOR_IDS.slack, {
    enabled: true,
    config: { channelAllowlist: ['#eng'] },
  })

  const brainTools = await collectEnabledConnectorBrainTools(registry)
  const byName = new Map<string, BrainTool>(brainTools.map((t) => [t.name, t]))
  assert.deepEqual(
    [...byName.keys()].sort(),
    [
      'connector_github_list_prs',
      'connector_github_pr_details',
      'connector_jira_search_issues',
      'connector_slack_read_channel',
    ],
  )

  const ghPrs = (await byName.get('connector_github_list_prs')!.execute({})) as { pullRequests: Array<{ number: number }> }
  assert.equal(ghPrs.pullRequests.length, 1)
  assert.equal(ghPrs.pullRequests[0]?.number, 42)

  const ghDetails = (await byName.get('connector_github_pr_details')!.execute({ repo: 'acme/damiao', number: 42 })) as { number: number }
  assert.equal(ghDetails.number, 42)

  const jiraRes = (await byName.get('connector_jira_search_issues')!.execute({ jql: 'project = CORE' })) as { count: number; issues: Array<{ key: string }> }
  assert.equal(jiraRes.count, 1)
  assert.equal(jiraRes.issues[0]?.key, 'CORE-77')

  // Slack tool enforces allowlist: #eng succeeds, #private-hr rejected!
  const slackRes = (await byName.get('connector_slack_read_channel')!.execute({ channel: '#eng' })) as { channelId: string; count: number }
  assert.equal(slackRes.channelId, 'C01ENG')
  assert.equal(slackRes.count, 1)
  await assert.rejects(
    byName.get('connector_slack_read_channel')!.execute({ channel: '#private-hr' }),
    (err: unknown) => err instanceof ValidationError && /allowlist/i.test(err.message),
  )

  // Disabling a connector removes its tools immediately
  await registry.updateConfig('jira', { enabled: false })
  const toolsAfterDisable = (await collectEnabledConnectorBrainTools(registry)).map((t) => t.name)
  assert.equal(toolsAfterDisable.includes('connector_jira_search_issues'), false)
  assert.deepEqual(await registry.listTools('jira'), [])
})

test('Slice 2 Real McpClientPool + Stdio Fixture: probe, strict read-only proxy, MCP-backed Pull Sensor ingest into SQLite, config reconnect, mcp.json sync, and zero-orphan closeAll()', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s2-mcp-')
  const mcpPool = new McpClientPool({ defaultConnectTimeoutMs: 10_000, defaultCallTimeoutMs: 10_000 })
  context.after(async () => {
    await mcpPool.closeAll()
  })

  const baseStdioConfig = {
    transport: 'stdio',
    command: process.execPath,
    args: [MCP_FIXTURE_SCRIPT],
    env: { FIXTURE_TAG: 'v1' },
  }

  // 1. Direct McpClientPool.probe() discovers all tools & strictly filters readOnlyHint === true
  const probeRes = await mcpPool.probe('mcp:fixture', baseStdioConfig)
  assert.equal(probeRes.status, 'ready', probeRes.message)
  assert.equal(probeRes.toolCount, 3)
  assert.deepEqual(probeRes.readOnlyToolNames, ['list_signals'])

  const firstPid = mcpPool.getActivePid('mcp:fixture')
  assert.ok(firstPid && firstPid > 0, 'Expected active stdio child process PID')
  assert.equal(isProcessAlive(firstPid), true)

  // 2. Explicit readOnlyTools allowlist permits unannotated tool, NEVER overrides readOnlyHint=false!
  const probeAllowlisted = await mcpPool.probe('mcp:fixture', {
    ...baseStdioConfig,
    readOnlyTools: ['unannotated_info', 'mutate_state'],
  })
  assert.equal(probeAllowlisted.status, 'ready')
  assert.deepEqual([...probeAllowlisted.readOnlyToolNames].sort(), ['list_signals', 'unannotated_info'])
  const secondPid = mcpPool.getActivePid('mcp:fixture')
  assert.ok(secondPid && secondPid !== firstPid, 'Config fingerprint change must reconnect with fresh process')
  assert.equal(await waitForProcessExit(firstPid), true, 'Previous stdio process must exit cleanly on config change')

  // 3. Direct read-only proxy allows list_signals and blocks mutate_state & unknown_tool
  const directProxy = mcpPool.createReadOnlyProxy('mcp:fixture')
  const readOut = (await directProxy.callReadOnly('list_signals')) as { content: Array<{ text: string }> }
  const parsedRead = JSON.parse(readOut.content[0]!.text) as { tag: string; seq: number; mutationCount: number }
  assert.equal(parsedRead.tag, 'v1')
  assert.equal(parsedRead.seq, 1)
  assert.equal(parsedRead.mutationCount, 0)

  await assert.rejects(
    directProxy.callReadOnly('mutate_state'),
    (err: unknown) => err instanceof SensorReadOnlyViolationError && err.operation === 'mutate_state',
  )
  await assert.rejects(
    directProxy.callReadOnly('nonexistent_tool'),
    (err: unknown) => err instanceof SensorReadOnlyViolationError && err.operation === 'nonexistent_tool',
  )

  // Verify server state was NEVER mutated
  const readOut2 = (await directProxy.callReadOnly('list_signals')) as { content: Array<{ text: string }> }
  assert.equal((JSON.parse(readOut2.content[0]!.text) as { mutationCount: number }).mutationCount, 0)

  await mcpPool.closeAll()
  assert.equal(await waitForProcessExit(secondPid), true, 'closeAll() must terminate stdio child with zero orphans')

  // 4. End-to-end: MCP-backed Pull Sensor running through ConnectorRegistry + SensorRuntime + SQLite!
  const app = await bootSlice2Daemon(context, { stateDir: dir })
  const { connectorRegistry, sensorRuntime, mcpPool: daemonPool } = app.ambient

  // Also test non-destructive syncMcpJsonToRegistry from mcp.json
  await writeFile(
    join(dir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        'Local Fixture': {
          type: 'stdio',
          command: process.execPath,
          args: [MCP_FIXTURE_SCRIPT],
          env: { FIXTURE_TAG: 'from-mcp-json' },
          enabled: true,
        },
      },
    }, null, 2),
    'utf8',
  )
  const synced = await syncMcpJsonToRegistry(dir, connectorRegistry, daemonPool)
  assert.deepEqual(synced, ['mcp:local-fixture'])
  // I3b: newly imported mcp.json entries default to enabled=false until explicitly enabled in V2
  assert.equal((await connectorRegistry.getRawConfig('mcp:local-fixture')).enabled, false)
  await connectorRegistry.updateConfig('mcp:local-fixture', { enabled: true })
  // CapabilitySettings still reads mcp.json cleanly without breakage
  const capSnap = new CapabilitySettings(dir).snapshot()
  assert.equal(capSnap.configuredMcp.length, 1)
  assert.equal(capSnap.configuredMcp[0]?.name, 'Local Fixture')

  // Register a real MCP-backed Pull Sensor that uses ctx.connector.callReadOnly(...)
  let attemptWrite = false
  sensorRuntime.register({
    id: 'mcp-fixture-signals',
    name: 'MCP Fixture Signals',
    description: 'Pulls read-only signals from local MCP stdio fixture',
    mode: 'pull',
    connectorId: 'mcp:local-fixture',
    defaultIntervalSec: 60,
    configSchema: [],
    async poll(ctx) {
      assert.ok(ctx.connector, 'Expected bound MCP read-only proxy')
      if (attemptWrite) {
        await ctx.connector.callReadOnly('mutate_state', {})
      }
      const raw = (await ctx.connector.callReadOnly('list_signals', {})) as {
        content: Array<{ text: string }>
      }
      const parsed = JSON.parse(raw.content[0]!.text) as {
        seq: number
        items: Array<{ id: string; title: string; detail: string; observedAt: string }>
      }
      return {
        nextCursor: { seq: parsed.seq },
        baselineEstablished: true,
        events: parsed.items.map((item) => ({
          objectId: `mcp:local-fixture:${item.id}`,
          observation: item.detail,
          observedAt: item.observedAt,
          source: 'mcp:local-fixture',
          sender: 'Local Fixture MCP',
          title: item.title,
        })),
      }
    },
  })
  await sensorRuntime.updateConfig('mcp-fixture-signals', { enabled: true })

  // First pull run: baseline indexes into SQLite ambient_fragments with 0 proactive changes
  const run1 = await sensorRuntime.runSensor('mcp-fixture-signals')
  assert.equal(run1.ok, true, run1.error ?? '')
  assert.equal(run1.isBaselineRun, true)
  assert.equal(run1.fragmentCount, 1)
  assert.equal(run1.changeCount, 0)

  // Second pull run: emits delta event + ingests into SQLite
  const run2 = await sensorRuntime.runSensor('mcp-fixture-signals')
  assert.equal(run2.ok, true, run2.error ?? '')
  assert.equal(run2.isBaselineRun, false)
  assert.equal(run2.fragmentCount, 1)
  assert.equal(run2.changeCount, 1)

  const hits = await app.daemon.runtime.runPromise(
    app.store.read((db) => searchAmbientFragments(db, { query: 'from-mcp-json', sources: ['mcp:local-fixture'] })),
  )
  assert.equal(hits.length, 2)

  // Calling write tool from Sensor is blocked with SensorReadOnlyViolationError and marks sensor health='error'
  attemptWrite = true
  const writeAttempt = await sensorRuntime.runSensor('mcp-fixture-signals', { ignoreBackoff: true })
  assert.equal(writeAttempt.ok, false)
  assert.match(writeAttempt.error ?? '', /not read-only/)
  assert.equal((await sensorRuntime.getStatus('mcp-fixture-signals')).health, 'error')

  // Capture live MCP stdio PID and verify daemon.stop() closes it cleanly with zero orphans!
  const daemonMcpPid = daemonPool.getActivePid('mcp:local-fixture')
  assert.ok(daemonMcpPid && daemonMcpPid > 0)
  await app.daemon.stop()
  assert.equal(await waitForProcessExit(daemonMcpPid), true, 'Daemon stop() must close McpClientPool with zero orphan processes')
})

test('Slice 2 V2 HTTP APIs + Startup Legacy Migration (ignoring archived) + Brain Tool Injection end-to-end', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s2-http-')

  // Seed legacy connectors/config.json INCLUDING a legacy `archived` block to prove zero-breakage migration!
  await mkdir(join(dir, 'connectors'), { recursive: true, mode: 0o700 })
  await writeFile(
    connectorsConfigPath(dir),
    JSON.stringify({
      maxFragments: 4321,
      archived: {
        enabled: true,
        pollIntervalSec: 30,
        appName: 'Archive',
        allowlist: ['Legacy Group'],
        binaryPath: null,
      },
      slack: {
        enabled: true,
        pollIntervalSec: 60,
        endpointUrl: 'http://slack.test',
        token: 'fixture-migrated-secret',
        hasToken: true,
        channelAllowlist: ['#ops'],
        mentionHandles: ['@casey'],
      },
      jira: {
        enabled: true,
        pollIntervalSec: 120,
        baseUrl: 'http://jira.test',
        email: 'casey@example.com',
        apiToken: ['fixture', 'jira', 'v1'].join('-'),
        hasApiToken: true,
        jql: 'project = OPS',
        projectAllowlist: ['OPS'],
      },
      github: {
        enabled: false,
        pollIntervalSec: 180,
        repositories: ['acme/ops'],
      },
      updatedAt: '2026-12-01T00:00:00.000Z',
    }, null, 2),
    { encoding: 'utf8', mode: 0o600 },
  )

  // Verify legacy readRawConnectorsConfig still decodes cleanly while ignoring unknown `archived` key!
  const decodedLegacy = await readRawConnectorsConfig(dir)
  assert.equal(decodedLegacy.slack.token, 'fixture-migrated-secret')
  assert.equal('archived' in (decodedLegacy as unknown as Record<string, unknown>), false)

  // Track tools injected into BrainInference during a real chat turn
  const seenToolNamesPerTurn: string[][] = []
  const capturingInference = Layer.succeed(BrainInference, {
    infer: (req) =>
      Effect.sync(() => {
        seenToolNamesPerTurn.push(req.tools.map((t) => t.name))
        return 'Checked connectors.'
      }),
  })

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.includes('jira.test/rest/api/3/myself')) {
      return Response.json({ accountId: 'jira-1', displayName: 'Casey' })
    }
    if (url.includes('jira.test/rest/api/3/search/jql')) {
      return Response.json({
        issues: [
          {
            key: 'OPS-101',
            fields: {
              summary: 'Verify Slice 2 V2 Sensor API',
              status: { name: 'Open', statusCategory: { key: 'new' } },
              priority: { name: 'High' },
              assignee: { displayName: 'Casey' },
              updated: '2026-12-05T08:10:00.000Z',
              description: 'End-to-end sensor test',
              comment: { comments: [] },
            },
          },
        ],
        isLast: true,
      })
    }
    if (url.includes('slack.test/auth.test')) {
      return Response.json({ ok: true, team: 'OpsTeam', user: 'damiao' })
    }
    if (url.includes('slack.test/conversations.list')) {
      return Response.json({ ok: true, channels: [{ id: 'C01OPS', name: 'ops' }] })
    }
    if (url.includes('slack.test/conversations.history')) {
      return Response.json({ ok: true, messages: [] })
    }
    return new Response(null, { status: 404 })
  }

  const app = await bootSlice2Daemon(context, {
    stateDir: dir,
    fetchImpl: mockFetch,
    inference: capturingInference,
    findGhExecutable: () => '/usr/bin/gh',
  })

  // 1. GET /v1/v2/connectors returns migrated github/jira/slack (no archived!), redacted secrets, bound sensors
  const listRes = Schema.decodeUnknownSync(ConnectorsV2ListPayload)(
    await app.api('/v2/connectors', 200),
  )
  assert.deepEqual(listRes.items.map((c) => c.descriptor.id).sort(), ['github', 'jira', 'slack'])
  const jiraConn = listRes.items.find((c) => c.descriptor.id === 'jira')!
  assert.equal(jiraConn.config.enabled, true)
  assert.equal(jiraConn.config.config.apiToken, REDACTED_SECRET_PLACEHOLDER)
  assert.deepEqual(jiraConn.boundSensorIds, ['jira-assigned'])
  assert.deepEqual(jiraConn.readOnlyToolNames, ['connector_jira_search_issues'])

  const ghConn = listRes.items.find((c) => c.descriptor.id === 'github')!
  assert.equal(ghConn.config.enabled, false)
  assert.equal(ghConn.toolCount, 0)
  assert.deepEqual(ghConn.boundSensorIds, ['github-prs'])

  // 2. PATCH /v1/v2/connectors/:id preserves redacted secret and updates config cleanly
  const patchedJira = Schema.decodeUnknownSync(ConnectorStatusSnapshot)(
    await app.api('/v2/connectors/jira', 200, {
      method: 'PATCH',
      body: {
        config: {
          baseUrl: 'http://jira.test',
          apiToken: REDACTED_SECRET_PLACEHOLDER,
        },
      },
    }),
  )
  assert.equal(patchedJira.config.config.apiToken, REDACTED_SECRET_PLACEHOLDER)
  assert.equal((await app.ambient.connectorRegistry.getRawConfig('jira')).config.apiToken, ['fixture', 'jira', 'v1'].join('-'))

  // 3. POST /v1/v2/connectors/:id/probe runs real probe and updates health
  const probedJira = Schema.decodeUnknownSync(ConnectorStatusSnapshot)(
    await app.api('/v2/connectors/jira/probe', 200, { method: 'POST' }),
  )
  assert.equal(probedJira.health.status, 'ready')
  assert.match(probedJira.health.detail, /Casey/)

  const probedSlack = Schema.decodeUnknownSync(ConnectorStatusSnapshot)(
    await app.api('/v2/connectors/slack/probe', 200, { method: 'POST' }),
  )
  assert.equal(probedSlack.health.status, 'ready')

  // 4. GET /v1/sensors lists migrated sensors + preserved maxFragments
  const sensorsList = Schema.decodeUnknownSync(SensorsListPayload)(
    await app.api('/sensors', 200),
  )
  assert.equal(sensorsList.maxFragments, 4321)
  assert.deepEqual(
    sensorsList.items.map((s) => s.descriptor.id).sort(),
    ['fs-watch', 'github-prs', 'jira-assigned', 'slack-mentions'],
  )

  // 5. PATCH /v1/sensors/:id updates interval and config
  const patchedSensor = Schema.decodeUnknownSync(SensorStatusSnapshot)(
    await app.api('/sensors/jira-assigned', 200, {
      method: 'PATCH',
      body: {
        intervalSec: 90,
        config: { jql: 'project = OPS ORDER BY updated DESC', projectAllowlist: ['OPS'] },
      },
    }),
  )
  assert.equal(patchedSensor.config.intervalSec, 90)

  // 6. POST /v1/sensors/:id/run triggers immediate pull run and ingests fragments into SQLite
  const runPayload = Schema.decodeUnknownSync(SensorRunResultPayload)(
    await app.api('/sensors/jira-assigned/run', 200, { method: 'POST', body: {} }),
  )
  assert.equal(runPayload.ok, true)
  assert.equal(runPayload.skipped, false)
  assert.equal(runPayload.isBaselineRun, true)
  assert.equal(runPayload.fragmentCount, 1)
  assert.equal(runPayload.status.baselineEstablished, true)

  const searchHits = await app.api<AmbientFragmentListPayload>(
    `/connectors/search?q=${encodeURIComponent('OPS-101')}`,
    200,
  )
  assert.equal(searchHits.items.length, 1)
  assert.equal(searchHits.items[0]?.source, 'jira')

  // 7. Register a real MCP connector + probe it via POST /v1/v2/connectors/:id/probe
  app.ambient.connectorRegistry.register(
    createMcpConnectorRegistration({
      id: 'mcp:api-probe',
      name: 'API Probe MCP',
      description: 'Real stdio MCP server for V2 HTTP probe test',
      mcpPool: app.ambient.mcpPool,
    }),
  )
  await app.api('/v2/connectors/mcp:api-probe', 200, {
    method: 'PATCH',
    body: {
      enabled: true,
      config: {
        transport: 'stdio',
        command: process.execPath,
        args: [MCP_FIXTURE_SCRIPT],
        env: { FIXTURE_TAG: 'http-v2' },
      },
    },
  })
  const probedMcp = Schema.decodeUnknownSync(ConnectorStatusSnapshot)(
    await app.api('/v2/connectors/mcp:api-probe/probe', 200, { method: 'POST' }),
  )
  assert.equal(probedMcp.health.status, 'ready')
  assert.equal(probedMcp.toolCount, 3)
  assert.deepEqual(probedMcp.readOnlyToolNames, ['list_signals'])

  // 8. Brain turn automatically receives enabled built-in connector tools (jira + slack), NOT disabled github!
  await app.api('/messages', 201, {
    body: {
      clientRequestId: ClientRequestId.make('req-brain-tools-1'),
      expectedVersion: 0,
      content: 'Check my Jira and Slack',
    },
  })
  const deadline = Date.now() + 3_000
  while (seenToolNamesPerTurn.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.equal(seenToolNamesPerTurn.length, 1)
  assert.ok(seenToolNamesPerTurn[0]!.includes('connector_jira_search_issues'))
  assert.ok(seenToolNamesPerTurn[0]!.includes('connector_slack_read_channel'))
  assert.ok(seenToolNamesPerTurn[0]!.includes('mcp_api-probe__list_signals'))
  assert.equal(seenToolNamesPerTurn[0]!.includes('mcp_api-probe__mutate_state'), false)
  assert.equal(seenToolNamesPerTurn[0]!.includes('connector_github_list_prs'), false)

  // 9. Error codes: 404 on unknown IDs, 400 on invalid SourceId
  await app.api('/v2/connectors/unknown-conn/probe', 404, { method: 'POST' })
  await app.api('/sensors/unknown-sensor/run', 404, { method: 'POST' })
  await app.api('/v2/connectors/INVALID%20ID', 400, { method: 'PATCH', body: { enabled: true } })

  // Verify legacy config file was NOT destroyed and backup exists
  assert.ok(await stat(connectorsConfigPath(dir)))
})

test('Brain MCP discovery caps read tools and produces stable names for long and colliding tool names', async (context) => {
  const registry = new ConnectorRegistry({ directory: await makeTempDir(context) })
  for (const id of ['mcp:first', 'mcp:second', 'mcp:third', 'mcp:disabled'] as const) {
    registry.register({
      id, kind: 'mcp', name: id, description: '',
      tools: [
        { name: 'write_before_reads', description: '', readOnly: false },
        ...['search one', 'search/one', 'x'.repeat(100), ...Array.from({ length: 40 }, (_, index) => `lookup_${index}`)]
          .map((name) => ({ name, description: name, readOnly: true })),
      ],
    })
    if (id !== 'mcp:disabled') await registry.updateConfig(id, { enabled: true })
  }

  const names = (await collectEnabledConnectorBrainTools(registry)).map(({ name }) => name)
  assert.equal(names.length, 64)
  assert.equal(names.filter((name) => name.startsWith('mcp_first__')).length, 32)
  assert.equal(names.filter((name) => name.startsWith('mcp_second__')).length, 32)
  assert.equal(new Set(names).size, 64)
  assert.ok(names.every((name) => /^[a-zA-Z0-9_-]{1,64}$/.test(name)))
  assert.ok(names.includes('mcp_first__search_one'))
  assert.ok(names.some((name) => /^mcp_first__search_one__[a-f0-9]{12}$/.test(name)))
  assert.deepEqual((await collectEnabledConnectorBrainTools(registry)).map(({ name }) => name), names)
})

test('Brain MCP names use the configured Composio toolkit and listings respect explicit allowlists', async (context) => {
  const registry = new ConnectorRegistry({ directory: await makeTempDir(context) })
  const id = 'mcp:composio-custom'
  registry.register({
    id, kind: 'mcp', name: 'Calendar · work', description: '', managedBy: 'composio', icon: 'calendar', accountLabel: 'work',
    readOnlyToolAllowlist: ['lookup', 'write'],
    tools: [
      { name: 'lookup', description: 'Look up a calendar entry', readOnly: true },
      { name: 'unlisted', description: 'Other read operation', readOnly: true },
      { name: 'write', description: 'Write operation', readOnly: false },
    ],
  })
  await registry.updateConfig(id, { enabled: true, config: { composio: { toolkit: 'googlecalendar' } } })
  const tools = await collectEnabledConnectorBrainTools(registry)
  assert.deepEqual(tools.map(({ name, stepLabel }) => ({ name, stepLabel })), [
    { name: 'composio_googlecalendar_work__lookup', stepLabel: '调用连接器工具: Calendar · work' },
  ])
})

test('Review Regression B1: MCP env & headers secret maps are redacted in V2 APIs, merged key-wise on PATCH, and scrubbed from probe errors', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s2-b1-secrets-')
  await writeFile(
    join(dir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        notion: {
          type: 'stdio',
          command: process.execPath,
          args: [MCP_FIXTURE_SCRIPT],
          env: {
            NOTION_TOKEN: 'ntn_super_secret_999',
            EXTRA_KEY: 'extra_secret_888',
          },
          enabled: true,
        },
        remoteApi: {
          type: 'http',
          url: 'http://127.0.0.1:1/mcp/',
          headers: {
            Authorization: 'Bearer http_super_secret_777',
            'X-Api-Key': 'api_secret_666',
          },
          enabled: true,
        },
      },
    }, null, 2),
    'utf8',
  )

  const app = await bootSlice2Daemon(context, { stateDir: dir })

  // 1. GET /v1/v2/connectors must never expose plaintext env/headers secrets
  const listJson = await app.api<ConnectorsV2ListPayload>('/v2/connectors', 200)
  const listRaw = JSON.stringify(listJson)
  for (const secret of ['ntn_super_secret_999', 'extra_secret_888', 'http_super_secret_777', 'api_secret_666']) {
    assert.equal(listRaw.includes(secret), false, `GET /v2/connectors leaked secret "${secret}"`)
  }
  const notion = listJson.items.find((c) => c.descriptor.id === 'mcp:notion')!
  assert.deepEqual(notion.config.config.env, {
    NOTION_TOKEN: REDACTED_SECRET_PLACEHOLDER,
    EXTRA_KEY: REDACTED_SECRET_PLACEHOLDER,
  })
  assert.deepEqual(notion.config.hasSecrets, { env: true, headers: false })

  const remote = listJson.items.find((c) => c.descriptor.id === 'mcp:remoteapi')!
  assert.equal(remote.config.config.url, 'http://127.0.0.1:1/mcp/', 'MCP endpoint trailing slash must be preserved')
  assert.deepEqual(remote.config.config.headers, {
    Authorization: REDACTED_SECRET_PLACEHOLDER,
    'X-Api-Key': REDACTED_SECRET_PLACEHOLDER,
  })
  assert.deepEqual(remote.config.hasSecrets, { env: false, headers: true })

  // 2. PATCH with placeholder preserves NOTION_TOKEN, adds NEW_KEY, drops omitted EXTRA_KEY
  const patchedNotion = await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:notion', 200, {
    method: 'PATCH',
    body: {
      enabled: true,
      config: {
        env: {
          NOTION_TOKEN: REDACTED_SECRET_PLACEHOLDER,
          NEW_KEY: 'new_val_123',
        },
      },
    },
  })
  const patchedNotionRaw = JSON.stringify(patchedNotion)
  assert.equal(patchedNotionRaw.includes('ntn_super_secret_999'), false)
  assert.equal(patchedNotionRaw.includes('new_val_123'), false)
  assert.deepEqual(patchedNotion.config.config.env, {
    NOTION_TOKEN: REDACTED_SECRET_PLACEHOLDER,
    NEW_KEY: REDACTED_SECRET_PLACEHOLDER,
  })
  const rawNotion = await app.ambient.connectorRegistry.getRawConfig('mcp:notion')
  assert.deepEqual(rawNotion.config.env, {
    NOTION_TOKEN: 'ntn_super_secret_999',
    NEW_KEY: 'new_val_123',
  })

  // 3. PATCH headers with placeholder + null key deletion, then full null clear
  await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:remoteapi', 200, {
    method: 'PATCH',
    body: {
      enabled: true,
      config: {
        headers: {
          Authorization: REDACTED_SECRET_PLACEHOLDER,
          'X-Api-Key': null,
        },
      },
    },
  })
  const rawRemoteAfterKeyDelete = await app.ambient.connectorRegistry.getRawConfig('mcp:remoteapi')
  assert.deepEqual(rawRemoteAfterKeyDelete.config.headers, {
    Authorization: 'Bearer http_super_secret_777',
  })

  // Probe failing remote MCP must scrub secret headers from error response
  const probedRemote = await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:remoteapi/probe', 200, {
    method: 'POST',
  })
  assert.equal(probedRemote.health.status, 'error')
  assert.equal(JSON.stringify(probedRemote).includes('http_super_secret_777'), false)

  // Clear entire headers map with null
  const clearedRemote = await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:remoteapi', 200, {
    method: 'PATCH',
    body: { config: { headers: null } },
  })
  assert.equal(clearedRemote.config.config.headers, null)
  assert.deepEqual(clearedRemote.config.hasSecrets, { env: false, headers: false })

  // Probe live stdio MCP must never leak env secrets
  const probedNotion = await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:notion/probe', 200, {
    method: 'POST',
  })
  assert.equal(probedNotion.health.status, 'ready')
  assert.equal(JSON.stringify(probedNotion).includes('ntn_super_secret_999'), false)
  assert.equal(JSON.stringify(probedNotion).includes('new_val_123'), false)
})

test('Review Regression I1 + I2: V2 is Single Source of Truth (legacy PUT never clobbers V2 creds; legacy status/sync share SensorRuntime cursor with zero duplication)', async (context) => {
  let issueStatus = 'In Progress'
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.includes('jira.sot.test/rest/api/3/search/jql')) {
      return Response.json({
        issues: [
          {
            key: 'SOT-1',
            fields: {
              summary: 'Single source of truth ticket',
              status: { name: issueStatus, statusCategory: { key: issueStatus === 'Done' ? 'done' : 'indeterminate' } },
              priority: { name: 'High' },
              assignee: { displayName: 'Casey' },
              updated: '2026-12-05T08:30:00.000Z',
              description: 'Testing unified cursor and config',
              comment: { comments: [] },
            },
          },
        ],
        isLast: true,
      })
    }
    return new Response(null, { status: 404 })
  }

  const app = await bootSlice2Daemon(context, { fetchImpl: mockFetch })

  // I1: Enable Jira + set apiToken via V2 PATCH
  const jiraV2Token = ['fixture', 'jira', 'v2'].join('-')
  await app.api<ConnectorStatusSnapshot>('/v2/connectors/jira', 200, {
    method: 'PATCH',
    body: {
      enabled: true,
      config: {
        baseUrl: 'http://jira.sot.test',
        email: 'casey@example.com',
        apiToken: jiraV2Token,
      },
    },
  })
  await app.api<SensorStatusSnapshot>('/sensors/jira-assigned', 200, {
    method: 'PATCH',
    body: {
      enabled: true,
      config: { jql: 'project = SOT', projectAllowlist: ['SOT'] },
    },
  })

  // Legacy GET /v1/connectors/config reflects V2 state with redacted secret
  const legacyCfg = Schema.decodeUnknownSync(ConnectorsConfig)(
    await app.api('/connectors/config', 200),
  )
  assert.equal(legacyCfg.jira.enabled, true)
  assert.equal(legacyCfg.jira.hasApiToken, true)
  assert.equal(legacyCfg.jira.apiToken, REDACTED_SECRET_PLACEHOLDER)
  assert.equal(JSON.stringify(legacyCfg).includes(jiraV2Token), false)

  // Legacy PUT /v1/connectors/config touching ONLY Slack must NOT clobber V2 Jira!
  await app.api('/connectors/config', 200, {
    method: 'PUT',
    body: {
      slack: { channelAllowlist: ['#alerts'] },
    },
  })
  const rawJiraAfterSlackPut = await app.ambient.connectorRegistry.getRawConfig('jira')
  assert.equal(rawJiraAfterSlackPut.enabled, true)
  assert.equal(rawJiraAfterSlackPut.config.apiToken, jiraV2Token)
  assert.equal(rawJiraAfterSlackPut.config.baseUrl, 'http://jira.sot.test')

  // I2: Run sensor via V2 POST /v1/sensors/jira-assigned/run -> legacy GET /v1/connectors/status updates immediately
  const v2Run = Schema.decodeUnknownSync(SensorRunResultPayload)(
    await app.api('/sensors/jira-assigned/run', 200, { method: 'POST', body: {} }),
  )
  assert.equal(v2Run.ok, true)
  assert.equal(v2Run.isBaselineRun, true)
  assert.equal(v2Run.insertedCount, 1)

  const legacyStatusAfterV2 = Schema.decodeUnknownSync(ConnectorsStatusSnapshot)(
    await app.api('/connectors/status', 200),
  )
  const jiraSyncStatus = legacyStatusAfterV2.connectors.find((c) => c.connector === 'jira')!
  assert.equal(jiraSyncStatus.baselineEstablished, true)
  assert.ok(jiraSyncStatus.lastSyncedAt)
  assert.equal(jiraSyncStatus.ingestedCount, 1)
  assert.equal(jiraSyncStatus.lastError, null)

  // Legacy POST /v1/connectors/sync shares the exact same SensorRuntime cursor -> 0 duplicate inserts / 0 changes
  const legacySyncDup = await app.api<ConnectorSyncRunResult>('/connectors/sync', 200, {
    body: { connector: 'jira' },
  })
  assert.equal(legacySyncDup.results[0]?.insertedCount, 0)
  assert.equal(legacySyncDup.results[0]?.changeCount, 0)
  assert.equal(legacySyncDup.totalFragments, 1)

  // Mutate upstream status -> legacy POST /v1/connectors/sync advances shared SensorRuntime cursor + eventCount
  issueStatus = 'Done'
  const legacySyncDelta = await app.api<ConnectorSyncRunResult>('/connectors/sync', 200, {
    body: { connector: 'jira' },
  })
  assert.equal(legacySyncDelta.results[0]?.changeCount, 1)
  assert.equal(legacySyncDelta.results[0]?.insertedCount, 1)

  const v2Sensors = Schema.decodeUnknownSync(SensorsListPayload)(
    await app.api('/sensors', 200),
  )
  const jiraV2Sensor = v2Sensors.items.find((s) => s.descriptor.id === 'jira-assigned')!
  assert.equal(jiraV2Sensor.eventCount, 1)
  assert.ok(jiraV2Sensor.lastSuccessAt)
})

test('Review Regression I3: GET /v1/v2/connectors never spawns MCP processes, mcp.json imports disabled by default, and tracks credential/disablement updates while preserving V2 overrides', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s2-i3-mcp-')
  const spawnMarker = join(dir, 'mcp-spawned.flag')
  const markerWrapper = join(dir, 'marker-mcp.mjs')
  await writeFile(
    markerWrapper,
    `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(spawnMarker)}, process.env.FIXTURE_TAG || 'spawned')\nawait import(${JSON.stringify(MCP_FIXTURE_SCRIPT)})\n`,
    'utf8',
  )

  const mcpJsonPath = join(dir, 'mcp.json')
  await writeFile(
    mcpJsonPath,
    JSON.stringify({
      mcpServers: {
        'Marker Server': {
          type: 'stdio',
          command: process.execPath,
          args: [markerWrapper],
          env: { FIXTURE_TAG: 'token-v1' },
          enabled: true,
        },
        'Unreachable Remote': {
          type: 'http',
          url: 'http://127.0.0.1:1/never-connect/',
          enabled: true,
        },
      },
    }, null, 2),
    'utf8',
  )

  const app = await bootSlice2Daemon(context, { stateDir: dir })

  // 1. Newly imported mcp.json servers default to enabled=false
  const initialList = await app.api<ConnectorsV2ListPayload>('/v2/connectors', 200)
  const markerInit = initialList.items.find((c) => c.descriptor.id === 'mcp:marker-server')!
  const remoteInit = initialList.items.find((c) => c.descriptor.id === 'mcp:unreachable-remote')!
  assert.equal(markerInit.config.enabled, false)
  assert.equal(remoteInit.config.enabled, false)

  // 2. Enable both in V2 + set V2 override readOnlyTools -> GET /v1/v2/connectors must NOT spawn or hang!
  await app.api('/v2/connectors/mcp:marker-server', 200, {
    method: 'PATCH',
    body: {
      enabled: true,
      config: { readOnlyTools: ['unannotated_info'] },
    },
  })
  await app.api('/v2/connectors/mcp:unreachable-remote', 200, {
    method: 'PATCH',
    body: { enabled: true },
  })

  const t0 = Date.now()
  const passiveList = await app.api<ConnectorsV2ListPayload>('/v2/connectors', 200)
  const elapsedMs = Date.now() - t0
  assert.ok(elapsedMs < 3_000, `Passive GET /v2/connectors took too long (${elapsedMs}ms)`)
  await assert.rejects(stat(spawnMarker), 'GET /v2/connectors must NEVER spawn stdio MCP process')
  const markerPassive = passiveList.items.find((c) => c.descriptor.id === 'mcp:marker-server')!
  assert.equal(markerPassive.toolCount, 0)
  assert.deepEqual(markerPassive.readOnlyToolNames, [])

  // 3. Only explicit probe spawns process & populates cached tools
  const probed = await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:marker-server/probe', 200, {
    method: 'POST',
  })
  assert.equal(probed.health.status, 'ready')
  assert.equal(probed.toolCount, 3)
  assert.deepEqual([...probed.readOnlyToolNames].sort(), ['list_signals', 'unannotated_info'])
  assert.ok(await stat(spawnMarker), 'Expected probe to launch stdio MCP server')

  const afterProbeList = await app.api<ConnectorsV2ListPayload>('/v2/connectors', 200)
  const markerCached = afterProbeList.items.find((c) => c.descriptor.id === 'mcp:marker-server')!
  assert.equal(markerCached.toolCount, 3)
  assert.deepEqual([...markerCached.readOnlyToolNames].sort(), ['list_signals', 'unannotated_info'])

  // 4. Credential rotation in mcp.json syncs into V2, disconnects old pool entry, and preserves V2 enabled & readOnlyTools
  assert.equal(app.ambient.mcpPool.hasConnection('mcp:marker-server'), true)
  await writeFile(
    mcpJsonPath,
    JSON.stringify({
      mcpServers: {
        'Marker Server': {
          type: 'stdio',
          command: process.execPath,
          args: [markerWrapper],
          env: { FIXTURE_TAG: 'token-v2-rotated' },
          enabled: true,
        },
      },
    }, null, 2),
    'utf8',
  )
  await app.daemon.runtime.runPromise(app.ambient.syncMcpJson())
  assert.equal(app.ambient.mcpPool.hasConnection('mcp:marker-server'), false, 'Credential rotation must disconnect stale pool entry')
  const rawAfterRotate = await app.ambient.connectorRegistry.getRawConfig('mcp:marker-server')
  assert.equal(rawAfterRotate.enabled, true, 'User V2 enabled=true override must be preserved')
  assert.deepEqual(rawAfterRotate.config.readOnlyTools, ['unannotated_info'], 'User V2 readOnlyTools must be preserved')
  assert.deepEqual(rawAfterRotate.config.env, { FIXTURE_TAG: 'token-v2-rotated' })

  // 5. Disabling server in mcp.json disables it in V2 too
  await writeFile(
    mcpJsonPath,
    JSON.stringify({
      mcpServers: {
        'Marker Server': {
          type: 'stdio',
          command: process.execPath,
          args: [markerWrapper],
          env: { FIXTURE_TAG: 'token-v2-rotated' },
          enabled: false,
        },
      },
    }, null, 2),
    'utf8',
  )
  await app.daemon.runtime.runPromise(app.ambient.syncMcpJson())
  const rawAfterDisable = await app.ambient.connectorRegistry.getRawConfig('mcp:marker-server')
  assert.equal(rawAfterDisable.enabled, false, 'Disabling server in mcp.json must disable it in V2')
})

test('Review Regression I4 + Minors: Jira tool stops paginating at maxResults, IPv6 metadata SSRF blocked, brain tools strictly filter readOnly & pass AbortSignal, and 403 error preserves SensorReadOnlyViolationError', async (context) => {
  let jiraPageRequests = 0
  const mockFetch: typeof fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/rest/api/3/search/jql')) {
      jiraPageRequests += 1
      const page = url.searchParams.get('nextPageToken') ?? 'p1'
      const base = page === 'p1' ? 1 : 6
      return Response.json({
        issues: Array.from({ length: 5 }, (_, idx) => ({
          key: `BIG-${base + idx}`,
          fields: {
            summary: `Issue ${base + idx}`,
            status: { name: 'Open' },
            priority: { name: 'Medium' },
            updated: '2026-12-05T08:00:00.000Z',
          },
        })),
        isLast: false,
        nextPageToken: `next-${jiraPageRequests}`,
      })
    }
    return new Response(null, { status: 404 })
  }

  const dir = await makeTempDir(context, 'damiao-s2-i4-minor-')
  const registry = new ConnectorRegistry({ directory: dir })
  const sensorRuntime = new SensorRuntime({ directory: dir, connectorRegistry: registry })
  registerBuiltinConnectorsAndSensors(registry, sensorRuntime, {
    runner: makeMockCommandRunner(),
    fetchImpl: mockFetch,
  })

  await registry.updateConfig('jira', {
    enabled: true,
    config: { baseUrl: 'https://jira.big.test', apiToken: 'tok-123' },
  })

  // I4: maxResults=5 stops after page 1 (never paginates further)
  const tools = await collectEnabledConnectorBrainTools(registry)
  const jiraSearch = tools.find((t) => t.name === 'connector_jira_search_issues')!
  const res = (await jiraSearch.execute({ jql: 'project = BIG', maxResults: 5 })) as {
    count: number
    issues: Array<{ key: string }>
  }
  assert.equal(res.count, 5)
  assert.equal(jiraPageRequests, 1, 'connector_jira_search_issues must stop paginating once maxResults is reached')

  // Minor: IPv6 hex-normalized IPv4-mapped metadata SSRF blocked + stripTrailingSlash option works
  for (const blockedUrl of [
    'http://[::ffff:169.254.169.254]/latest/meta-data',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data',
    'http://[fe80::1]/secret',
  ]) {
    assert.throws(
      () => validateHttpBaseUrl(blockedUrl, 'URL'),
      ValidationError,
      `Expected ${blockedUrl} to be blocked`,
    )
  }
  assert.equal(
    validateHttpBaseUrl('https://mcp.example.com/v1/mcp/', 'MCP url', { stripTrailingSlash: false }),
    'https://mcp.example.com/v1/mcp/',
  )

  // Both the read-only marker and the local connector's allowlist apply to mounted tools.
  let receivedSignal: AbortSignal | undefined
  registry.register({
    id: 'custom-mixed',
    kind: 'local-plugin',
    name: 'Mixed',
    description: 'Exposes an explicitly allowed read tool',
    configSchema: [],
    readOnlyToolAllowlist: ['custom_read'],
    async probe() {
      return { status: 'ready', detail: 'ok' }
    },
    getTools() {
      return [
        {
          name: 'custom_read',
          description: 'Read only',
          readOnly: true,
          async execute(_args, signal) {
            receivedSignal = signal
            return { ok: true }
          },
        },
        {
          name: 'custom_excluded_read',
          description: 'Read only, but not in the allowlist',
          readOnly: true,
          async execute() { return { ok: true } },
        },
        {
          name: 'custom_write',
          description: 'Mutates',
          readOnly: false,
          async execute() {
            return { mutated: true }
          },
        },
      ]
    },
  })
  await registry.updateConfig('custom-mixed', { enabled: true })
  const mixedTools = await collectEnabledConnectorBrainTools(registry)
  assert.deepEqual(mixedTools.map(({ name }) => name).filter((name) => name.startsWith('custom_')), ['custom_read'])
  const controller = new AbortController()
  await mixedTools.find((t) => t.name === 'custom_read')!.execute({}, controller.signal)
  assert.equal(receivedSignal, controller.signal, 'AbortSignal must be forwarded to connector tool execute()')

  // Minor: SensorReadOnlyViolationError is preserved through AmbientContextService to HTTP 403
  const app = await bootSlice2Daemon(context)
  app.ambient.connectorRegistry.register({
    id: 'ro-403-check',
    kind: 'local-plugin',
    name: 'RO Check',
    description: 'Throws SensorReadOnlyViolationError in probe',
    configSchema: [],
    async probe() {
      return { status: 'ready', detail: 'ok' }
    },
  })
  const origProbe = app.ambient.connectorRegistry.probe.bind(app.ambient.connectorRegistry)
  app.ambient.connectorRegistry.probe = async (id) => {
    if (id === 'ro-403-check') {
      throw new SensorReadOnlyViolationError({
        connectorId: id,
        operation: 'mutate',
        message: 'Read-only violation test',
      })
    }
    return await origProbe(id)
  }
  const errBody = await app.api<{ code: string; connector: string; operation: string }>(
    '/v2/connectors/ro-403-check/probe',
    403,
    { method: 'POST' },
  )
  assert.equal(errBody.code, 'readonly_violation')
  assert.equal(errBody.connector, 'ro-403-check')
  assert.equal(errBody.operation, 'mutate')
})

test('Round 2 Regression I1 + M1 + M2: capabilities remove tears down stdio child, scrubs creds & unregisters from V2; re-add restores cleanly; whitespace env/headers stay idempotent without disconnect', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s2-r2-mcp-lifecycle-')
  const app = await bootSlice2Daemon(context, { stateDir: dir })

  // 1. Add stdio MCP server "fx" via POST /v1/capabilities -> auto-synced into V2 disabled by default
  await app.api('/capabilities', 200, {
    body: {
      action: 'add',
      name: 'fx',
      definition: {
        type: 'stdio',
        command: process.execPath,
        args: [MCP_FIXTURE_SCRIPT],
        env: { FIXTURE_TAG: 'live-fx', SECRET_KEY: 'fx-secret-1' },
      },
    },
  })

  const afterAddList = await app.api<ConnectorsV2ListPayload>('/v2/connectors', 200)
  const fxAfterAdd = afterAddList.items.find((c) => c.descriptor.id === 'mcp:fx')
  assert.ok(fxAfterAdd, 'Expected mcp:fx in GET /v2/connectors after capabilities add')
  assert.equal(fxAfterAdd.config.enabled, false)
  assert.equal(fxAfterAdd.config.config.removedFromMcpJson, false)

  // 2. Enable in V2 & probe -> launches live stdio child process
  await app.api('/v2/connectors/mcp:fx', 200, {
    method: 'PATCH',
    body: { enabled: true },
  })
  const probedFx = await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:fx/probe', 200, {
    method: 'POST',
  })
  assert.equal(probedFx.health.status, 'ready')
  assert.equal(app.ambient.mcpPool.hasConnection('mcp:fx'), true)
  const livePid = app.ambient.mcpPool.getActivePid('mcp:fx')
  assert.ok(livePid && livePid > 0 && isProcessAlive(livePid), 'Expected live stdio PID after probe')

  // 3. Remove "fx" via POST /v1/capabilities -> terminates process, scrubs creds, unregisters from V2
  await app.api('/capabilities', 200, {
    body: { action: 'remove', name: 'fx' },
  })

  assert.equal(app.ambient.mcpPool.hasConnection('mcp:fx'), false, 'Pool connection must disconnect on remove')
  assert.equal(await waitForProcessExit(livePid), true, 'Stdio child process must exit cleanly on remove')

  const diskRegAfterRemove = JSON.parse(await readFile(connectorRegistryFilePath(dir), 'utf8')) as {
    connectors: Record<string, { enabled: boolean; config: Record<string, unknown> }>
  }
  assert.equal(diskRegAfterRemove.connectors['mcp:fx']?.enabled, false)
  assert.equal(diskRegAfterRemove.connectors['mcp:fx']?.config.removedFromMcpJson, true)
  assert.equal(diskRegAfterRemove.connectors['mcp:fx']?.config.mcpJsonEnabled, false)
  assert.equal(diskRegAfterRemove.connectors['mcp:fx']?.config.env, null)
  assert.equal(diskRegAfterRemove.connectors['mcp:fx']?.config.headers, null)

  const afterRemoveList = await app.api<ConnectorsV2ListPayload>('/v2/connectors', 200)
  assert.equal(
    afterRemoveList.items.some((c) => c.descriptor.id === 'mcp:fx'),
    false,
    'Removed MCP connector must not appear in GET /v2/connectors',
  )
  await app.api('/v2/connectors/mcp:fx/probe', 404, { method: 'POST' })

  // 4. Re-add "fx" via POST /v1/capabilities -> re-registers with enabled=false & removedFromMcpJson=false
  await app.api('/capabilities', 200, {
    body: {
      action: 'add',
      name: 'fx',
      definition: {
        type: 'stdio',
        command: process.execPath,
        args: [MCP_FIXTURE_SCRIPT],
        env: { FIXTURE_TAG: 'readded-fx' },
      },
    },
  })
  const afterReaddList = await app.api<ConnectorsV2ListPayload>('/v2/connectors', 200)
  const fxReadded = afterReaddList.items.find((c) => c.descriptor.id === 'mcp:fx')
  assert.ok(fxReadded, 'Re-added mcp:fx must be registered again')
  assert.equal(fxReadded.config.enabled, false)
  assert.equal(fxReadded.config.config.removedFromMcpJson, false)

  // 5. M2: env / headers with leading/trailing whitespace must NOT cause spurious rewrites or disconnects on re-sync
  await writeFile(
    join(dir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        'ws-stdio': {
          type: 'stdio',
          command: process.execPath,
          args: [MCP_FIXTURE_SCRIPT],
          env: {
            FIXTURE_TAG: '  padded-tag  ',
            BLANK_KEY: '   ',
          },
          enabled: true,
        },
        'ws-http': {
          type: 'http',
          url: 'http://127.0.0.1:1/ws-mcp/',
          headers: {
            Authorization: '  Bearer padded-token  ',
            EmptyHeader: '   ',
          },
          enabled: true,
        },
      },
    }, null, 2),
    'utf8',
  )

  await app.daemon.runtime.runPromise(app.ambient.syncMcpJson())
  await app.api('/v2/connectors/mcp:ws-stdio', 200, {
    method: 'PATCH',
    body: { enabled: true },
  })
  const wsProbe = await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:ws-stdio/probe', 200, {
    method: 'POST',
  })
  assert.equal(wsProbe.health.status, 'ready')
  const wsPidBefore = app.ambient.mcpPool.getActivePid('mcp:ws-stdio')
  assert.ok(wsPidBefore && wsPidBefore > 0)

  const wsStdioUpdatedBefore = (await app.ambient.connectorRegistry.getRawConfig('mcp:ws-stdio')).updatedAt
  const wsHttpUpdatedBefore = (await app.ambient.connectorRegistry.getRawConfig('mcp:ws-http')).updatedAt

  // Trigger unrelated syncs (wait 10ms so any unintended rewrite would bump updatedAt)
  await new Promise((r) => setTimeout(r, 15))
  await app.daemon.runtime.runPromise(app.ambient.syncMcpJson())

  assert.equal(app.ambient.mcpPool.hasConnection('mcp:ws-stdio'), true, 'Whitespace env must not disconnect live MCP pool connection')
  assert.equal(app.ambient.mcpPool.getActivePid('mcp:ws-stdio'), wsPidBefore, 'Stdio PID must remain unchanged across idempotent sync')
  assert.equal(
    (await app.ambient.connectorRegistry.getRawConfig('mcp:ws-stdio')).updatedAt,
    wsStdioUpdatedBefore,
    'Idempotent sync must not rewrite ws-stdio config',
  )
  assert.equal(
    (await app.ambient.connectorRegistry.getRawConfig('mcp:ws-http')).updatedAt,
    wsHttpUpdatedBefore,
    'Idempotent sync must not rewrite ws-http config',
  )

  // 6. Corrupt mcp.json must NOT wipe existing connectors; deleting mcp.json (ENOENT) cleans them up!
  await writeFile(join(dir, 'mcp.json'), '{not-valid-json', 'utf8')
  await app.daemon.runtime.runPromise(app.ambient.syncMcpJson())
  assert.equal(app.ambient.mcpPool.hasConnection('mcp:ws-stdio'), true, 'Corrupt mcp.json must not tear down existing connectors')

  await rm(join(dir, 'mcp.json'))
  await app.daemon.runtime.runPromise(app.ambient.syncMcpJson())
  assert.equal(app.ambient.mcpPool.hasConnection('mcp:ws-stdio'), false, 'Deleting mcp.json (ENOENT) must disconnect & clean up managed connectors')
  assert.equal(await waitForProcessExit(wsPidBefore), true)
  const afterDeleteList = await app.api<ConnectorsV2ListPayload>('/v2/connectors', 200)
  assert.equal(afterDeleteList.items.some((c) => c.descriptor.id === 'mcp:ws-stdio'), false)
  assert.equal(afterDeleteList.items.some((c) => c.descriptor.id === 'mcp:ws-http'), false)
})

test('Round 3 Regression B1: V2 masks MCP command/args/url identically to /v1/capabilities, preserves secrets on round-trip PATCH, and scrubs URL/arg secrets from errors', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s2-r3-b1-')
  await writeFile(
    join(dir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        stdioSecret: {
          type: 'stdio',
          command: '/opt/bin/secret-cmd-ENVSECRET999',
          args: [MCP_FIXTURE_SCRIPT, '--api-key', 'sk-ARGSECRET', '--token=sk-EQSECRET'],
          env: { EMBEDDED_ENV: 'ENVSECRET999' },
          enabled: true,
        },
        httpSecret: {
          type: 'http',
          url: 'https://mcp.example.com/api/mcp/s/URLPATHSECRET/mcp?api_key=URLQUERYSECRET',
          headers: { Authorization: 'Bearer HEADERSECRET123' },
          enabled: true,
        },
      },
    }, null, 2),
    'utf8',
  )

  const app = await bootSlice2Daemon(context, { stateDir: dir })

  const caps = Schema.decodeUnknownSync(CapabilitiesSnapshot)(await app.api('/capabilities', 200))
  const v2List = Schema.decodeUnknownSync(ConnectorsV2ListPayload)(await app.api('/v2/connectors', 200))

  const allSecrets = ['sk-ARGSECRET', 'sk-EQSECRET', 'URLPATHSECRET', 'URLQUERYSECRET', 'ENVSECRET999', 'HEADERSECRET123']
  const v2Raw = JSON.stringify(v2List)
  const capsRaw = JSON.stringify(caps)
  for (const secret of allSecrets) {
    assert.equal(v2Raw.includes(secret), false, `GET /v2/connectors leaked "${secret}"`)
    assert.equal(capsRaw.includes(secret), false, `GET /v1/capabilities leaked "${secret}"`)
  }

  const capStdio = caps.configuredMcp.find((m) => m.name === 'stdioSecret')!
  const v2Stdio = v2List.items.find((c) => c.descriptor.id === 'mcp:stdiosecret')!
  assert.equal(v2Stdio.config.config.command, capStdio.command)
  assert.equal(v2Stdio.config.config.command, REDACTED_SECRET_PLACEHOLDER)
  assert.deepEqual(v2Stdio.config.config.args, capStdio.args)
  assert.deepEqual(v2Stdio.config.config.args, [
    MCP_FIXTURE_SCRIPT,
    '--api-key',
    REDACTED_SECRET_PLACEHOLDER,
    `--token=${REDACTED_SECRET_PLACEHOLDER}`,
  ])

  const capHttp = caps.configuredMcp.find((m) => m.name === 'httpSecret')!
  const v2Http = v2List.items.find((c) => c.descriptor.id === 'mcp:httpsecret')!
  assert.equal(v2Http.config.config.url, capHttp.url)
  assert.equal(v2Http.config.config.url, 'https://mcp.example.com/api/mcp/********/********/mcp')

  // Round-trip PATCH sending back redacted command, args (+ extra flag), and url must preserve real secrets on disk!
  await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:stdiosecret', 200, {
    method: 'PATCH',
    body: {
      enabled: true,
      config: {
        command: v2Stdio.config.config.command,
        args: [...(v2Stdio.config.config.args as string[]), '--verbose'],
      },
    },
  })
  const rawStdioAfterPatch = await app.ambient.connectorRegistry.getRawConfig('mcp:stdiosecret')
  assert.equal(rawStdioAfterPatch.config.command, '/opt/bin/secret-cmd-ENVSECRET999')
  assert.deepEqual(rawStdioAfterPatch.config.args, [
    MCP_FIXTURE_SCRIPT,
    '--api-key',
    'sk-ARGSECRET',
    '--token=sk-EQSECRET',
    '--verbose',
  ])

  await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:httpsecret', 200, {
    method: 'PATCH',
    body: {
      enabled: true,
      config: {
        url: v2Http.config.config.url,
      },
    },
  })
  const rawHttpAfterPatch = await app.ambient.connectorRegistry.getRawConfig('mcp:httpsecret')
  assert.equal(
    rawHttpAfterPatch.config.url,
    'https://mcp.example.com/api/mcp/s/URLPATHSECRET/mcp?api_key=URLQUERYSECRET',
  )

  // Error scrubbing: probe failures echoing URL path/query/arg secrets must scrub all of them!
  const scrubDir = await makeTempDir(context, 'damiao-s2-r3-scrub-')
  const scrubRegistry = new ConnectorRegistry({ directory: scrubDir })
  scrubRegistry.register({
    id: 'mcp:echo-err',
    kind: 'mcp',
    name: 'Echo Err',
    description: 'Throws error echoing URL & arg secrets',
    async probe(ctx) {
      throw new Error(
        `Failed calling ${String(ctx.config.url)} with args ${JSON.stringify(ctx.config.args)}`,
      )
    },
  })
  await scrubRegistry.updateConfig('mcp:echo-err', {
    enabled: true,
    config: {
      url: 'https://mcp.example.com/api/mcp/s/URLPATHSECRET/mcp?api_key=URLQUERYSECRET',
      args: ['--api-key', 'sk-ARGSECRET', '--token=sk-EQSECRET'],
    },
  })
  const probeHealth = await scrubRegistry.probe('mcp:echo-err')
  assert.equal(probeHealth.status, 'error')
  for (const secret of ['URLPATHSECRET', 'URLQUERYSECRET', 'sk-ARGSECRET', 'sk-EQSECRET']) {
    assert.equal(probeHealth.detail.includes(secret), false, `Registry probe error leaked "${secret}": ${probeHealth.detail}`)
  }

  // McpClientPool.probe also scrubs URL path/query secrets on connection failure
  const pool = new McpClientPool({ defaultConnectTimeoutMs: 2_000 })
  context.after(async () => {
    await pool.closeAll()
  })
  const poolProbe = await pool.probe('mcp:bad-url', {
    transport: 'http',
    url: 'http://127.0.0.1:1/api/mcp/s/URLPATHSECRET/mcp?api_key=URLQUERYSECRET',
  })
  assert.equal(poolProbe.status, 'error')
  assert.equal(poolProbe.message.includes('URLPATHSECRET'), false)
  assert.equal(poolProbe.message.includes('URLQUERYSECRET'), false)
})

test('Round 3 Regression I1 + M1: stale read-only handles never respawn MCP processes after remove/disable/disconnect, and PATCH on removed MCP returns 404 without mutating registry.json', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s2-r3-i1-m1-')
  const app = await bootSlice2Daemon(context, { stateDir: dir })

  // Case A: Remove via capabilities invalidates existing ConnectorRegistry.getReadOnlyClient handle + M1 PATCH 404 no disk write
  await app.api('/capabilities', 200, {
    body: {
      action: 'add',
      name: 'fx',
      definition: {
        type: 'stdio',
        command: process.execPath,
        args: [MCP_FIXTURE_SCRIPT],
        env: { FIXTURE_TAG: 'stale-remove-test' },
      },
    },
  })
  await app.api('/v2/connectors/mcp:fx', 200, { method: 'PATCH', body: { enabled: true } })
  const staleClientAfterRemove = await app.ambient.connectorRegistry.getReadOnlyClient('mcp:fx')
  const okOut = (await staleClientAfterRemove.callReadOnly('list_signals')) as { content: Array<{ text: string }> }
  assert.match(okOut.content[0]!.text, /stale-remove-test/)
  const pidBeforeRemove = app.ambient.mcpPool.getActivePid('mcp:fx')
  assert.ok(pidBeforeRemove && isProcessAlive(pidBeforeRemove))

  await app.api('/capabilities', 200, { body: { action: 'remove', name: 'fx' } })
  assert.equal(await waitForProcessExit(pidBeforeRemove), true)
  assert.equal(app.ambient.mcpPool.hasConnection('mcp:fx'), false)

  // Calling stale handle MUST reject and MUST NOT respawn any child process!
  await assert.rejects(
    staleClientAfterRemove.callReadOnly('list_signals'),
    (err: unknown) => err instanceof NotFoundError || err instanceof ValidationError,
  )
  assert.equal(app.ambient.mcpPool.hasConnection('mcp:fx'), false)
  assert.equal(app.ambient.mcpPool.getActivePid('mcp:fx'), null)

  // M1: PATCH /v2/connectors/mcp:fx on removed connector returns 404 AND leaves registry.json untouched!
  await app.api('/v2/connectors/mcp:fx', 404, {
    method: 'PATCH',
    body: { enabled: true },
  })
  const regAfterRemovedPatch = JSON.parse(await readFile(connectorRegistryFilePath(dir), 'utf8')) as {
    connectors: Record<string, { enabled: boolean; config: Record<string, unknown> }>
  }
  assert.equal(regAfterRemovedPatch.connectors['mcp:fx']?.enabled, false)
  assert.equal(regAfterRemovedPatch.connectors['mcp:fx']?.config.removedFromMcpJson, true)
  assert.equal(regAfterRemovedPatch.connectors['mcp:fx']?.config.env, null)
  assert.equal(regAfterRemovedPatch.connectors['mcp:fx']?.config.headers, null)

  // Case B: Disable via PATCH /v2/connectors/:id invalidates existing ConnectorRegistry.getReadOnlyClient handle
  await app.api('/capabilities', 200, {
    body: {
      action: 'add',
      name: 'fx2',
      definition: {
        type: 'stdio',
        command: process.execPath,
        args: [MCP_FIXTURE_SCRIPT],
        env: { FIXTURE_TAG: 'stale-disable-test' },
      },
    },
  })
  await app.api('/v2/connectors/mcp:fx2', 200, { method: 'PATCH', body: { enabled: true } })
  const staleClientAfterDisable = await app.ambient.connectorRegistry.getReadOnlyClient('mcp:fx2')
  await staleClientAfterDisable.callReadOnly('list_signals')
  const pidBeforeDisable = app.ambient.mcpPool.getActivePid('mcp:fx2')
  assert.ok(pidBeforeDisable && isProcessAlive(pidBeforeDisable))

  await app.api('/v2/connectors/mcp:fx2', 200, { method: 'PATCH', body: { enabled: false } })
  assert.equal(await waitForProcessExit(pidBeforeDisable), true)

  await assert.rejects(
    staleClientAfterDisable.callReadOnly('list_signals'),
    (err: unknown) => err instanceof ValidationError || err instanceof NotFoundError,
  )
  assert.equal(app.ambient.mcpPool.hasConnection('mcp:fx2'), false)
  assert.equal(app.ambient.mcpPool.getActivePid('mcp:fx2'), null)

  // Case C: Direct McpClientPool.createReadOnlyProxy rejects after disconnect without respawning!
  const directPool = new McpClientPool({ defaultConnectTimeoutMs: 10_000, defaultCallTimeoutMs: 10_000 })
  context.after(async () => {
    await directPool.closeAll()
  })
  const directProxy = directPool.createReadOnlyProxy('mcp:direct-stale', {
    transport: 'stdio',
    command: process.execPath,
    args: [MCP_FIXTURE_SCRIPT],
    env: { FIXTURE_TAG: 'direct-proxy' },
  })
  await directProxy.callReadOnly('list_signals')
  const directPid = directPool.getActivePid('mcp:direct-stale')
  assert.ok(directPid && isProcessAlive(directPid))

  await directPool.disconnect('mcp:direct-stale')
  assert.equal(await waitForProcessExit(directPid), true)

  await assert.rejects(
    directProxy.callReadOnly('list_signals'),
    (err: unknown) => err instanceof NotFoundError && /stale/i.test(err.message),
  )
  assert.equal(directPool.hasConnection('mcp:direct-stale'), false)
  assert.equal(directPool.getActivePid('mcp:direct-stale'), null)
})

test('Round 4 Regression R4.1 (I1): ambiguous redacted placeholder PATCHes return 400 without mutating registry.json while unchanged & tail-append round-trips still return 200', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s2-r4-i1-')
  const originalCommand = '/opt/bin/secret-cmd-ENVSECRET999'
  const originalArgs = [MCP_FIXTURE_SCRIPT, '--api-key', 'sk-ARGSECRET', '--token=sk-EQSECRET']
  const originalUrl = 'https://mcp.example.com/api/mcp/s/URLPATHSECRET/mcp?api_key=URLQUERYSECRET'

  await writeFile(
    join(dir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        stdioSecret: {
          type: 'stdio',
          command: originalCommand,
          args: originalArgs,
          env: { EMBEDDED_ENV: 'ENVSECRET999' },
          enabled: true,
        },
        httpSecret: {
          type: 'http',
          url: originalUrl,
          headers: { Authorization: 'Bearer HEADERSECRET123' },
          enabled: true,
        },
      },
    }, null, 2),
    'utf8',
  )

  const app = await bootSlice2Daemon(context, { stateDir: dir })
  const v2List = Schema.decodeUnknownSync(ConnectorsV2ListPayload)(await app.api('/v2/connectors', 200))
  const v2Stdio = v2List.items.find((c) => c.descriptor.id === 'mcp:stdiosecret')!
  const v2Http = v2List.items.find((c) => c.descriptor.id === 'mcp:httpsecret')!
  const redactedArgs = v2Stdio.config.config.args as string[]
  const redactedUrl = v2Http.config.config.url as string

  const assertDiskUntouched = async () => {
    const rawDiskText = await readFile(connectorRegistryFilePath(dir), 'utf8')
    assert.equal(rawDiskText.includes(REDACTED_SECRET_PLACEHOLDER), false, 'registry.json must never store literal placeholder ********')
    const rawStdio = await app.ambient.connectorRegistry.getRawConfig('mcp:stdiosecret')
    assert.equal(rawStdio.config.command, originalCommand)
    assert.deepEqual(rawStdio.config.args, originalArgs)
    const rawHttp = await app.ambient.connectorRegistry.getRawConfig('mcp:httpsecret')
    assert.equal(rawHttp.config.url, originalUrl)
  }

  // 1. Prepending an arg shifts indices -> must return 400 ValidationError and leave disk untouched
  await app.api('/v2/connectors/mcp:stdiosecret', 400, {
    method: 'PATCH',
    body: {
      config: {
        args: ['--verbose', ...redactedArgs],
      },
    },
  })
  await assertDiskUntouched()

  // 2. Inserting an arg between two secret args -> must return 400 ValidationError and leave disk untouched
  await app.api('/v2/connectors/mcp:stdiosecret', 400, {
    method: 'PATCH',
    body: {
      config: {
        args: [MCP_FIXTURE_SCRIPT, '--api-key', REDACTED_SECRET_PLACEHOLDER, '--flag', `--token=${REDACTED_SECRET_PLACEHOLDER}`],
      },
    },
  })
  await assertDiskUntouched()

  // 3. Modifying command while retaining ******** -> must return 400 ValidationError and leave disk untouched
  await app.api('/v2/connectors/mcp:stdiosecret', 400, {
    method: 'PATCH',
    body: {
      config: {
        command: `/opt/bin/other-${REDACTED_SECRET_PLACEHOLDER}`,
      },
    },
  })
  await assertDiskUntouched()

  // 4. Changing URL host while retaining ******** (raw and percent-encoded) -> must return 400 and leave disk untouched
  await app.api('/v2/connectors/mcp:httpsecret', 400, {
    method: 'PATCH',
    body: {
      config: {
        url: redactedUrl.replace('mcp.example.com', 'evil.example.com'),
      },
    },
  })
  await assertDiskUntouched()

  await app.api('/v2/connectors/mcp:httpsecret', 400, {
    method: 'PATCH',
    body: {
      config: {
        url: 'https://evil.example.com/api/mcp/%2A%2A%2A%2A%2A%2A%2A%2A/mcp',
      },
    },
  })
  await assertDiskUntouched()

  // 5. Unchanged full round-trip -> returns 200 and preserves all secrets intact
  await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:stdiosecret', 200, {
    method: 'PATCH',
    body: {
      enabled: true,
      config: {
        command: v2Stdio.config.config.command,
        args: redactedArgs,
      },
    },
  })
  await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:httpsecret', 200, {
    method: 'PATCH',
    body: {
      enabled: true,
      config: {
        url: redactedUrl,
      },
    },
  })
  await assertDiskUntouched()

  // 6. Tail-appending an arg -> returns 200 and preserves all prior secrets intact
  await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:stdiosecret', 200, {
    method: 'PATCH',
    body: {
      config: {
        args: [...redactedArgs, '--verbose'],
      },
    },
  })
  const rawAfterAppend = await app.ambient.connectorRegistry.getRawConfig('mcp:stdiosecret')
  assert.deepEqual(rawAfterAppend.config.args, [...originalArgs, '--verbose'])
  const diskAfterAppend = await readFile(connectorRegistryFilePath(dir), 'utf8')
  assert.equal(diskAfterAppend.includes(REDACTED_SECRET_PLACEHOLDER), false)
})

test('Round 4 Regression R4.2 (M1): concurrent probe/listTools with unregister/disconnect spawns no orphan process, never kills new-gen connections, and never pollutes healthCache', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s2-r4-m1-')
  const pool = new McpClientPool({ defaultConnectTimeoutMs: 10_000, defaultCallTimeoutMs: 10_000 })
  context.after(async () => {
    await pool.closeAll()
  })
  const registry = new ConnectorRegistry({ directory: dir, mcpPool: pool })

  // Part A: Unregister + disconnect occurs AFTER getRawConfig() completes and BEFORE mcpPool.probe() enters lock
  const baseRegistration = createMcpConnectorRegistration({
    id: 'mcp:race-probe',
    name: 'Race Probe',
    description: 'Concurrent probe vs unregister test',
    mcpPool: pool,
  })
  let observedExpectedGeneration: number | undefined
  registry.register({
    ...baseRegistration,
    async probe(ctx) {
      observedExpectedGeneration = ctx.expectedGeneration
      // Simulate concurrent removal & disconnect right before mcpPool.probe runs
      registry.unregister('mcp:race-probe')
      await pool.disconnect('mcp:race-probe')
      return await baseRegistration.probe!(ctx)
    },
  })
  await registry.updateConfig('mcp:race-probe', {
    enabled: true,
    config: {
      transport: 'stdio',
      command: process.execPath,
      args: [MCP_FIXTURE_SCRIPT],
      env: { FIXTURE_TAG: 'race-probe-a' },
    },
  })

  const raceHealth = await registry.probe('mcp:race-probe')
  assert.equal(typeof observedExpectedGeneration, 'number', 'expectedGeneration must be forwarded into plugin.probe ctx')
  assert.equal(raceHealth.status, 'error')
  assert.match(raceHealth.detail, /stale/i)
  assert.equal(pool.hasConnection('mcp:race-probe'), false, 'Stale probe must never spawn an orphan MCP connection')
  assert.equal(pool.getActivePid('mcp:race-probe'), null, 'Stale probe must never leave an orphan stdio PID')
  assert.equal(registry.getCachedHealth('mcp:race-probe'), undefined, 'Removed connector probe must not pollute healthCache')

  // Part B: Unregister/generation change during getRawConfig rejects immediately with NotFoundError for both probe() and listTools()
  let probeInvoked = false
  let listToolsInvoked = false
  registry.register({
    id: 'mcp:race-raw',
    kind: 'mcp',
    name: 'Race Raw',
    description: 'Concurrent unregister during getRawConfig',
    async probe() {
      probeInvoked = true
      return { status: 'ready', detail: 'should not run' }
    },
    async listTools() {
      listToolsInvoked = true
      return []
    },
  })
  await registry.updateConfig('mcp:race-raw', {
    enabled: true,
    config: {
      transport: 'stdio',
      command: process.execPath,
      args: [MCP_FIXTURE_SCRIPT],
    },
  })
  const origGetRawConfig = registry.getRawConfig.bind(registry)
  registry.getRawConfig = async (id) => {
    const raw = await origGetRawConfig(id)
    if (id === 'mcp:race-raw') {
      registry.unregister('mcp:race-raw')
      await pool.disconnect('mcp:race-raw')
    }
    return raw
  }
  await assert.rejects(
    registry.probe('mcp:race-raw'),
    (err: unknown) => err instanceof NotFoundError,
  )
  assert.equal(probeInvoked, false)
  assert.equal(registry.getCachedHealth('mcp:race-raw'), undefined)

  // Re-register to verify listTools() guard identically
  registry.register({
    id: 'mcp:race-raw',
    kind: 'mcp',
    name: 'Race Raw',
    description: 'Concurrent unregister during getRawConfig',
    async listTools() {
      listToolsInvoked = true
      return []
    },
  })
  await assert.rejects(
    registry.listTools('mcp:race-raw'),
    (err: unknown) => err instanceof NotFoundError,
  )
  assert.equal(listToolsInvoked, false)
  registry.getRawConfig = origGetRawConfig

  // Part C: Stale McpClientPool.probe() error path MUST NOT close a live new-generation connection
  const cfgGen0 = {
    transport: 'stdio',
    command: process.execPath,
    args: [MCP_FIXTURE_SCRIPT],
    env: { FIXTURE_TAG: 'gen-0' },
  } as const
  const cfgGen1 = {
    transport: 'stdio',
    command: process.execPath,
    args: [MCP_FIXTURE_SCRIPT],
    env: { FIXTURE_TAG: 'gen-1' },
  } as const

  const gen0Res = await pool.probe('mcp:gen-protect', cfgGen0)
  assert.equal(gen0Res.status, 'ready')
  const gen0Pid = pool.getActivePid('mcp:gen-protect')
  assert.ok(gen0Pid && isProcessAlive(gen0Pid))
  const staleGeneration = pool.getGeneration('mcp:gen-protect')

  await pool.disconnect('mcp:gen-protect')
  assert.equal(await waitForProcessExit(gen0Pid), true)

  const gen1Res = await pool.probe('mcp:gen-protect', cfgGen1)
  assert.equal(gen1Res.status, 'ready')
  const gen1Pid = pool.getActivePid('mcp:gen-protect')
  assert.ok(gen1Pid && isProcessAlive(gen1Pid))
  assert.notEqual(pool.getGeneration('mcp:gen-protect'), staleGeneration)

  // Now run a stale probe carrying gen-0 expectedGeneration while gen-1 is active
  const staleProbeRes = await pool.probe('mcp:gen-protect', cfgGen0, {
    expectedGeneration: staleGeneration,
  })
  assert.equal(staleProbeRes.status, 'error')
  assert.match(staleProbeRes.message, /stale/i)
  assert.equal(pool.hasConnection('mcp:gen-protect'), true, 'Stale probe must not close the active new-generation connection')
  assert.equal(pool.getActivePid('mcp:gen-protect'), gen1Pid, 'Active new-generation PID must stay untouched')
  assert.equal(isProcessAlive(gen1Pid), true)

  const liveCall = (await pool.callTool('mcp:gen-protect', 'list_signals', {})) as {
    content: Array<{ text: string }>
  }
  assert.match(liveCall.content[0]!.text, /gen-1/)
})

test('Round 4 Regression R4.3 (M2): removing mcp.json entries scrubs command/args/url/env/headers on disk registry.json and re-adding restores cleanly', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s2-r4-m2-')
  const secrets = [
    'CMDSECRET444',
    'sk-ARGSECRET444',
    'sk-EQSECRET444',
    'ENVSECRET444',
    'URLPATHSECRET444',
    'URLQUERYSECRET444',
    'HEADERSECRET444',
  ]

  await writeFile(
    join(dir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        stdioClean: {
          type: 'stdio',
          command: '/opt/bin/run-CMDSECRET444',
          args: [MCP_FIXTURE_SCRIPT, '--api-key', 'sk-ARGSECRET444', '--token=sk-EQSECRET444'],
          env: { API_TOKEN: 'ENVSECRET444' },
          enabled: true,
        },
        httpClean: {
          type: 'http',
          url: 'https://mcp.example.com/api/mcp/s/URLPATHSECRET444/mcp?api_key=URLQUERYSECRET444',
          headers: { Authorization: 'Bearer HEADERSECRET444' },
          enabled: true,
        },
      },
    }, null, 2),
    'utf8',
  )

  const app = await bootSlice2Daemon(context, { stateDir: dir })

  const beforeRemoveDisk = await readFile(connectorRegistryFilePath(dir), 'utf8')
  for (const secret of secrets) {
    assert.equal(beforeRemoveDisk.includes(secret), true, `Expected initial registry.json to store "${secret}"`)
  }

  // Remove both MCP servers from mcp.json and re-sync
  await writeFile(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: {} }, null, 2), 'utf8')
  await app.daemon.runtime.runPromise(app.ambient.syncMcpJson())

  const afterRemoveDiskText = await readFile(connectorRegistryFilePath(dir), 'utf8')
  for (const secret of secrets) {
    assert.equal(
      afterRemoveDiskText.includes(secret),
      false,
      `Removed connector left secret "${secret}" on disk in registry.json`,
    )
  }

  const afterRemoveDisk = JSON.parse(afterRemoveDiskText) as {
    connectors: Record<string, { enabled: boolean; config: Record<string, unknown> }>
  }
  for (const id of ['mcp:stdioclean', 'mcp:httpclean']) {
    const entry = afterRemoveDisk.connectors[id]
    assert.ok(entry, `Expected tombstoned entry for ${id}`)
    assert.equal(entry.enabled, false)
    assert.equal(entry.config.removedFromMcpJson, true)
    assert.equal(entry.config.mcpJsonEnabled, false)
    assert.equal(entry.config.env, null)
    assert.equal(entry.config.headers, null)
    assert.equal(entry.config.command, null)
    assert.equal(entry.config.args, null)
    assert.equal(entry.config.url, null)
  }

  // Re-adding in mcp.json restores all fields cleanly (idempotent)
  await writeFile(
    join(dir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        stdioClean: {
          type: 'stdio',
          command: process.execPath,
          args: [MCP_FIXTURE_SCRIPT],
          env: { FIXTURE_TAG: 'restored-r4' },
          enabled: true,
        },
      },
    }, null, 2),
    'utf8',
  )
  await app.daemon.runtime.runPromise(app.ambient.syncMcpJson())
  const restored = await app.ambient.connectorRegistry.getRawConfig('mcp:stdioclean')
  assert.equal(restored.enabled, false)
  assert.equal(restored.config.removedFromMcpJson, false)
  assert.equal(restored.config.command, process.execPath)
  assert.deepEqual(restored.config.args, [MCP_FIXTURE_SCRIPT])
  assert.deepEqual(restored.config.env, { FIXTURE_TAG: 'restored-r4' })
})

test('Round 5 Regression R5.1 (I1): deleting redacted args with adjacent identical placeholders returns 400; pure tail-append, valid in-place edit, and placeholder-free deletion behave strictly', async (context) => {
  const dir = await makeTempDir(context, 'damiao-s2-r5-i1-')
  const positionalOriginalArgs = [
    MCP_FIXTURE_SCRIPT,
    '--api-key',
    'sk-ONE',
    '--api-key',
    'sk-TWO',
    'POSITIONAL_A',
    'POSITIONAL_B',
  ]
  const shiftOriginalArgs = ['--a', 'S1', '--b', 'S2']

  await writeFile(
    join(dir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        posMcp: {
          type: 'stdio',
          command: process.execPath,
          args: positionalOriginalArgs,
          enabled: true,
        },
        shiftMcp: {
          type: 'stdio',
          command: process.execPath,
          args: shiftOriginalArgs,
          enabled: true,
        },
      },
    }, null, 2),
    'utf8',
  )

  const app = await bootSlice2Daemon(context, { stateDir: dir })
  const v2List = Schema.decodeUnknownSync(ConnectorsV2ListPayload)(await app.api('/v2/connectors', 200))
  const v2Pos = v2List.items.find((c) => c.descriptor.id === 'mcp:posmcp')!
  const redactedPos = v2Pos.config.config.args as string[]
  assert.deepEqual(redactedPos, [
    MCP_FIXTURE_SCRIPT,
    '--api-key',
    REDACTED_SECRET_PLACEHOLDER,
    '--api-key',
    REDACTED_SECRET_PLACEHOLDER,
    REDACTED_SECRET_PLACEHOLDER,
    REDACTED_SECRET_PLACEHOLDER,
  ])

  // 1. Deleting POSITIONAL_A (6 items containing adjacent ********) MUST return 400 and leave disk untouched
  await app.api('/v2/connectors/mcp:posmcp', 400, {
    method: 'PATCH',
    body: {
      config: {
        args: [
          MCP_FIXTURE_SCRIPT,
          '--api-key',
          REDACTED_SECRET_PLACEHOLDER,
          '--api-key',
          REDACTED_SECRET_PLACEHOLDER,
          REDACTED_SECRET_PLACEHOLDER,
        ],
      },
    },
  })
  const rawAfterDeleteAttempt = await app.ambient.connectorRegistry.getRawConfig('mcp:posmcp')
  assert.deepEqual(rawAfterDeleteAttempt.config.args, positionalOriginalArgs)
  assert.equal(
    (await readFile(connectorRegistryFilePath(dir), 'utf8')).includes(REDACTED_SECRET_PLACEHOLDER),
    false,
  )

  // 2a. Pure tail append with placeholder -> 400, disk untouched
  await app.api('/v2/connectors/mcp:posmcp', 400, {
    method: 'PATCH',
    body: {
      config: {
        args: [...redactedPos, REDACTED_SECRET_PLACEHOLDER],
      },
    },
  })
  assert.deepEqual((await app.ambient.connectorRegistry.getRawConfig('mcp:posmcp')).config.args, positionalOriginalArgs)

  // 2b. Pure tail append with clean flag -> 200, preserves all original secrets and appends '--verbose'
  await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:posmcp', 200, {
    method: 'PATCH',
    body: {
      config: {
        args: [...redactedPos, '--verbose'],
      },
    },
  })
  assert.deepEqual(
    (await app.ambient.connectorRegistry.getRawConfig('mcp:posmcp')).config.args,
    [...positionalOriginalArgs, '--verbose'],
  )

  // 3a. Same-length in-place edit replacing one secret while keeping other placeholders -> 200
  await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:posmcp', 200, {
    method: 'PATCH',
    body: {
      config: {
        args: [
          MCP_FIXTURE_SCRIPT,
          '--api-key',
          'sk-ONE-UPDATED',
          '--api-key',
          REDACTED_SECRET_PLACEHOLDER,
          REDACTED_SECRET_PLACEHOLDER,
          REDACTED_SECRET_PLACEHOLDER,
          '--verbose',
        ],
      },
    },
  })
  assert.deepEqual(
    (await app.ambient.connectorRegistry.getRawConfig('mcp:posmcp')).config.args,
    [
      MCP_FIXTURE_SCRIPT,
      '--api-key',
      'sk-ONE-UPDATED',
      '--api-key',
      'sk-TWO',
      'POSITIONAL_A',
      'POSITIONAL_B',
      '--verbose',
    ],
  )

  // 3b. Same-length shifted edit (['--a', 'S1', '--b', 'S2'] -> ['--b', '********', '--c', 'foo']) -> 400, disk untouched
  await app.api('/v2/connectors/mcp:shiftmcp', 400, {
    method: 'PATCH',
    body: {
      config: {
        args: ['--b', REDACTED_SECRET_PLACEHOLDER, '--c', 'foo'],
      },
    },
  })
  assert.deepEqual((await app.ambient.connectorRegistry.getRawConfig('mcp:shiftmcp')).config.args, shiftOriginalArgs)

  // 4. Deleting args with zero placeholders (all real values provided) -> 200
  await app.api<ConnectorStatusSnapshot>('/v2/connectors/mcp:posmcp', 200, {
    method: 'PATCH',
    body: {
      config: {
        args: [MCP_FIXTURE_SCRIPT, '--api-key', 'fixture-only', 'POSITIONAL_B'],
      },
    },
  })
  assert.deepEqual(
    (await app.ambient.connectorRegistry.getRawConfig('mcp:posmcp')).config.args,
    [MCP_FIXTURE_SCRIPT, '--api-key', 'fixture-only', 'POSITIONAL_B'],
  )
  assert.equal(
    (await readFile(connectorRegistryFilePath(dir), 'utf8')).includes(REDACTED_SECRET_PLACEHOLDER),
    false,
  )
})
