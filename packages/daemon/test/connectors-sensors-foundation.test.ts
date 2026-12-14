import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import {
  AmbientConnectorSource,
  ConnectorDescriptor,
  ConnectorStatusSnapshot,
  SensorDescriptor,
  SensorStatusSnapshot,
  SourceId,
  ValidationError,
} from '@damiao/contracts'
import { Layer, ManagedRuntime, Schema } from 'effect'
import {
  REDACTED_SECRET_PLACEHOLDER,
  connectorsConfigPath,
  readRawConnectorsConfig,
} from '../src/contexts/connectors/config.js'
import {
  LEGACY_MIGRATED_SENSOR_IDS,
  legacyConnectorsBackupPath,
  legacyMigrationMarkerPath,
  migrateLegacyConnectorsConfig,
} from '../src/contexts/connectors/migration.js'
import {
  ConnectorRegistry,
  SensorReadOnlyViolationError,
  connectorRegistryFilePath,
  type ConnectorPlugin,
  type McpConnectorRegistration,
} from '../src/contexts/connectors/registry.js'
import {
  SensorRuntime,
  readSensorState,
  sensorStateFilePath,
  sensorsConfigFilePath,
  type SensorIngestPayload,
  type SensorPlugin,
} from '../src/contexts/connectors/sensor-runtime.js'
import {
  connectorSourceLabel,
  ingestAmbientFragmentsInTx,
  readColdIndexCounts,
  searchAmbientFragments,
} from '../src/contexts/connectors/sqlite.js'
import { DaemonConfig } from '../src/platform/config.js'
import { EventPubSub } from '../src/platform/event-pubsub.js'
import {
  initialSchema,
  migrateV10ToV11Sql,
  migrateV7ToV8Sql,
  migrateV8ToV9Sql,
  migrateV9ToV10Sql,
} from '../src/platform/schema.js'
import { SCHEMA_VERSION, SqliteStore } from '../src/platform/sqlite-store.js'

async function makeTempDir(context: TestContext, prefix = 'damiao-cs-s1-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  context.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function makeSqliteRuntime(directory: string) {
  const configLayer = Layer.succeed(DaemonConfig, {
    directory,
    token: 'test-token',
  })
  const layer = SqliteStore.layer.pipe(
    Layer.provide(EventPubSub.layer),
    Layer.provide(configLayer),
  )
  return ManagedRuntime.make(layer)
}

function buildLegacyV10SchemaSql(): string {
  const v10Base = initialSchema.replace(
    'source TEXT NOT NULL CHECK (length(trim(source)) > 0),',
    "source TEXT NOT NULL CHECK (source IN ('archived', 'slack', 'jira', 'github', 'manual')),",
  )
  assert.notEqual(v10Base, initialSchema, 'Expected legacy CHECK constraint substitution')
  return `${v10Base}\n${migrateV9ToV10Sql}`
}

test('contracts validate open SourceId values and reject invalid identifiers', () => {
  const decodeSource = Schema.decodeUnknownSync(SourceId)
  const decodeAmbient = Schema.decodeUnknownSync(AmbientConnectorSource)

  for (const valid of ['archived', 'slack', 'jira', 'github', 'mcp:linear', 'os-notifications', 'custom:webhook', 'fs.watch_1']) {
    assert.equal(decodeSource(valid), valid)
    assert.equal(decodeAmbient(valid), valid)
  }

  for (const invalid of ['', '   ', 'UpperCase', '-leading-dash', 'has space', 'bad/slash', 'a'.repeat(65)]) {
    assert.throws(() => decodeSource(invalid))
    assert.throws(() => decodeAmbient(invalid))
  }
})

test('SQLite v10 -> v11 migration losslessly removes hardcoded source CHECK constraint, preserves all rows & FTS5, and is idempotent', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-migrate-db-')
  const dbPath = join(dir, 'damiao.db')

  // 1. Seed a realistic pre-migration v10 database with the old 5-source CHECK constraint
  const v10 = new Database(dbPath)
  v10.exec(buildLegacyV10SchemaSql())
  v10.pragma('user_version = 10')

  const legacySeed = [
    {
      rowid: 10,
      id: 'frag-archived',
      source: 'archived',
      thread_id: 'archived:group-1',
      thread_title: '研发群',
      sender: 'Alice',
      timestamp: '2026-12-01T09:00:00.000Z',
      content: 'Archive 历史记录：同步超时重试逻辑讨论',
      content_hash: 'hash-archived',
      search_text: 'archived\narchived:group-1\n研发群\nAlice\nArchive 历史记录：同步超时重试逻辑讨论',
      workspace_hint: 'notebooks',
      metadata_json: '{"legacy":true}',
      ingested_at: '2026-12-01T09:00:01.000Z',
    },
    {
      rowid: 20,
      id: 'frag-slack',
      source: 'slack',
      thread_id: 'slack:C123',
      thread_title: '#release',
      sender: 'Bob',
      timestamp: '2026-12-01T10:00:00.000Z',
      content: 'Slack release cutover window confirmed',
      content_hash: 'hash-slack',
      search_text: 'slack\nslack:C123\n#release\nBob\nSlack release cutover window confirmed',
      workspace_hint: 'release',
      metadata_json: '{"channel":"C123"}',
      ingested_at: '2026-12-01T10:00:01.000Z',
    },
    {
      rowid: 30,
      id: 'frag-jira',
      source: 'jira',
      thread_id: 'jira:CORE-42',
      thread_title: 'CORE-42',
      sender: 'Jira',
      timestamp: '2026-12-01T11:00:00.000Z',
      content: 'CORE-42 assigned to Casey for connector refactor',
      content_hash: 'hash-jira',
      search_text: 'jira\njira:CORE-42\nCORE-42\nJira\nCORE-42 assigned to Casey for connector refactor',
      workspace_hint: 'CORE',
      metadata_json: '{"priority":"High"}',
      ingested_at: '2026-12-01T11:00:01.000Z',
    },
    {
      rowid: 40,
      id: 'frag-github',
      source: 'github',
      thread_id: 'github:acme/app#77',
      thread_title: 'acme/app #77',
      sender: 'GitHub',
      timestamp: '2026-12-01T12:00:00.000Z',
      content: 'PR #77 CI checks green after rebase',
      content_hash: 'hash-github',
      search_text: 'github\ngithub:acme/app#77\nacme/app #77\nGitHub\nPR #77 CI checks green after rebase',
      workspace_hint: 'acme/app',
      metadata_json: '{"pr":77}',
      ingested_at: '2026-12-01T12:00:01.000Z',
    },
    {
      rowid: 50,
      id: 'frag-manual',
      source: 'manual',
      thread_id: 'manual:note-1',
      thread_title: null,
      sender: '本人速记',
      timestamp: '2026-12-01T13:00:00.000Z',
      content: '手动备忘：周五同步灰度计划',
      content_hash: 'hash-manual',
      search_text: 'manual\nmanual:note-1\n本人速记\n手动备忘：周五同步灰度计划',
      workspace_hint: null,
      metadata_json: '{}',
      ingested_at: '2026-12-01T13:00:01.000Z',
    },
  ]

  const insertLegacy = v10.prepare(`
    INSERT INTO ambient_fragments (
      rowid, id, source, thread_id, thread_title, sender, timestamp,
      content, content_hash, search_text, workspace_hint, metadata_json, ingested_at
    ) VALUES (
      @rowid, @id, @source, @thread_id, @thread_title, @sender, @timestamp,
      @content, @content_hash, @search_text, @workspace_hint, @metadata_json, @ingested_at
    )
  `)
  for (const row of legacySeed) insertLegacy.run(row)

  // Verify pre-migration DB genuinely enforces the old 5-source CHECK constraint
  assert.throws(() => {
    insertLegacy.run({
      ...legacySeed[0],
      rowid: 51,
      id: 'frag-blocked',
      source: 'mcp:linear',
      content_hash: 'hash-blocked',
    })
  }, /CHECK constraint failed/)
  v10.close()

  // 2. Open with SqliteStore -> executes v10 -> v11 migration
  const runtime1 = makeSqliteRuntime(dir)
  try {
    const store = await runtime1.runPromise(SqliteStore)

    const migratedState = await runtime1.runPromise(store.read((db) => ({
      version: db.pragma('user_version', { simple: true }),
      integrity: db.pragma('integrity_check', { simple: true }),
      fkViolations: db.pragma('foreign_key_check'),
      rows: db.prepare('SELECT rowid, id, source, thread_id, thread_title, sender, timestamp, content, content_hash, search_text, workspace_hint, metadata_json, ingested_at FROM ambient_fragments ORDER BY rowid ASC').all(),
      indexes: db.prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'ambient_fragments' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).all().map((r) => r.name),
      triggers: db.prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'ambient_fragments' ORDER BY name",
      ).all().map((r) => r.name),
    })))

    assert.equal(migratedState.version, SCHEMA_VERSION)
    assert.equal(migratedState.integrity, 'ok')
    assert.deepEqual(migratedState.fkViolations, [])
    assert.deepEqual(migratedState.rows, legacySeed)
    assert.deepEqual(migratedState.indexes, ['ambient_fragments_source_ts', 'ambient_fragments_timestamp'])
    assert.deepEqual(migratedState.triggers, [
      'ambient_fragments_delete',
      'ambient_fragments_insert',
      'ambient_fragments_update',
    ])

    // Verify FTS5 search still finds legacy rows
    const ftsLegacyHit = await runtime1.runPromise(
      store.read((db) => searchAmbientFragments(db, { query: '同步超时重试' })),
    )
    assert.deepEqual(ftsLegacyHit.map((f) => f.id), ['frag-archived'])

    const ftsJiraHit = await runtime1.runPromise(
      store.read((db) => searchAmbientFragments(db, { query: 'CORE-42' })),
    )
    assert.deepEqual(ftsJiraHit.map((f) => f.id), ['frag-jira'])

    // 3. Insert arbitrary new sources and verify FTS5 search + cold counts + labels
    const ingested = await runtime1.runPromise(store.write((tx) =>
      ingestAmbientFragmentsInTx(
        tx,
        [
          {
            source: 'mcp:linear',
            threadId: 'linear:ENG-901',
            threadTitle: 'ENG-901 Sensor Pipeline',
            sender: 'Linear',
            timestamp: '2026-12-04T10:00:00.000Z',
            content: 'High priority Linear issue ENG-901 assigned to Casey',
            workspaceHint: 'ENG',
          },
          {
            source: 'os-notifications',
            threadId: 'macos:calendar',
            threadTitle: 'Calendar',
            sender: 'macOS',
            timestamp: '2026-12-04T10:05:00.000Z',
            content: 'Design review starts in 10 minutes',
          },
          {
            source: 'custom:webhook',
            threadId: 'webhook:deploy-prod',
            threadTitle: 'Deploy Hook',
            sender: 'DeployBot',
            timestamp: '2026-12-04T10:10:00.000Z',
            content: 'Production deployment completed cleanly',
          },
        ],
        5000,
        new Date('2026-12-04T10:11:00.000Z'),
      ),
    ))

    assert.equal(ingested.inserted.length, 3)
    assert.equal(ingested.totalFragments, 8)

    const linearHits = await runtime1.runPromise(
      store.read((db) => searchAmbientFragments(db, { query: 'ENG-901', sources: ['mcp:linear'] })),
    )
    assert.equal(linearHits.length, 1)
    assert.equal(linearHits[0]?.source, 'mcp:linear')

    const osHits = await runtime1.runPromise(
      store.read((db) => searchAmbientFragments(db, { query: 'Design review' })),
    )
    assert.equal(osHits.length, 1)
    assert.equal(osHits[0]?.source, 'os-notifications')

    const counts = await runtime1.runPromise(store.read((db) => readColdIndexCounts(db)))
    assert.equal(counts.totalFragments, 8)
    assert.equal(counts.countsBySource.archived, 1)
    assert.equal(counts.countsBySource.slack, 1)
    assert.equal(counts.countsBySource.jira, 1)
    assert.equal(counts.countsBySource.github, 1)
    assert.equal(counts.countsBySource['mcp:linear'], 1)
    assert.equal(counts.countsBySource['os-notifications'], 1)
    assert.equal(counts.countsBySource['custom:webhook'], 1)

    // Blank source is still rejected by CHECK (length(trim(source)) > 0)
    await assert.rejects(
      runtime1.runPromise(store.write((tx) => {
        tx.db.prepare(`
          INSERT INTO ambient_fragments (
            id, source, thread_id, sender, timestamp, content, content_hash, search_text, ingested_at
          ) VALUES ('bad', '   ', 't', 's', '2026-12-04T00:00:00.000Z', 'c', 'h', 'c', '2026-12-04T00:00:00.000Z')
        `).run()
      })),
      /CHECK constraint failed/,
    )

    // Verify connectorSourceLabel keeps known labels and gracefully falls back for unknown sources
    assert.equal(connectorSourceLabel('slack'), 'Slack')
    assert.equal(connectorSourceLabel('jira'), 'Jira')
    assert.equal(connectorSourceLabel('github'), 'GitHub')
    assert.equal(connectorSourceLabel('mcp:linear'), 'mcp:linear')
    assert.equal(connectorSourceLabel('os-notifications'), 'os-notifications')

    // Verify SQL migration itself is idempotent if re-executed on an already-migrated table
    await runtime1.runPromise(store.write((tx) => {
      tx.db.exec(migrateV10ToV11Sql)
    }))
    const afterIdempotent = await runtime1.runPromise(store.read((db) => ({
      count: db.prepare<[], number>('SELECT COUNT(*) FROM ambient_fragments').pluck().get(),
      ftsHit: searchAmbientFragments(db, { query: 'ENG-901' }).length,
    })))
    assert.equal(afterIdempotent.count, 8)
    assert.equal(afterIdempotent.ftsHit, 1)
  } finally {
    await runtime1.dispose()
  }

  // 4. Reopening the migrated DB is a clean no-op with all 8 rows intact
  const runtime2 = makeSqliteRuntime(dir)
  try {
    const store = await runtime2.runPromise(SqliteStore)
    const count = await runtime2.runPromise(
      store.read((db) => db.prepare<[], number>('SELECT COUNT(*) FROM ambient_fragments').pluck().get()),
    )
    assert.equal(count, 8)
  } finally {
    await runtime2.dispose()
  }
})

test('ConnectorRegistry handles local-plugin & MCP connectors, 0600 persistence, secret redaction/merge, health probes, and read-only proxy enforcement', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-registry-')
  const fixedNow = new Date('2026-12-04T12:00:00.000Z')
  const registry = new ConnectorRegistry({ directory: dir, now: () => fixedNow })

  let writeToolCalled = false
  let nativeMutateCalled = false

  const localJira: ConnectorPlugin = {
    id: 'jira',
    kind: 'local-plugin',
    name: 'Jira',
    description: 'Jira REST API connector',
    builtIn: true,
    configSchema: [
      { key: 'baseUrl', label: 'Base URL', type: 'string', required: true },
      { key: 'apiToken', label: 'API Token', type: 'secret', required: true },
    ],
    readOnlyNativeMethods: ['listAssigned'],
    async probe(ctx) {
      if (!ctx.config.baseUrl || !ctx.config.apiToken) {
        return { status: 'unconfigured', detail: 'Missing baseUrl or apiToken' }
      }
      return { status: 'ready', detail: `Connected to ${String(ctx.config.baseUrl)}` }
    },
    getTools(ctx) {
      return [
        {
          name: 'jira_search_issues',
          description: 'Search Jira issues (read-only)',
          readOnly: true,
          async execute(args) {
            return { ok: true, tokenSeen: ctx.config.apiToken === 'fixture-key', jql: args.jql }
          },
        },
        {
          name: 'jira_create_issue',
          description: 'Create a Jira issue (mutating)',
          readOnly: false,
          async execute() {
            writeToolCalled = true
            return { created: true }
          },
        },
      ]
    },
    createReadOnlyClient(ctx) {
      return {
        listAssigned: async () => [{ key: 'CORE-1', baseUrl: ctx.config.baseUrl }],
        deleteIssue: async () => {
          nativeMutateCalled = true
          return { deleted: true }
        },
      }
    },
  }

  let mcpWriteCalled = false
  const mcpLinear: McpConnectorRegistration = {
    id: 'mcp:linear',
    kind: 'mcp',
    name: 'Linear MCP',
    description: 'Linear issue tracker over MCP',
    configSchema: [
      { key: 'endpoint', label: 'Endpoint', type: 'string' },
      { key: 'oauthToken', label: 'OAuth Token', type: 'secret' },
    ],
    tools: [
      { name: 'list_issues', description: 'List assigned Linear issues', readOnly: true },
      { name: 'update_issue', description: 'Update Linear issue state', readOnly: false },
    ],
    async probe() {
      return { status: 'ready', detail: 'MCP server reachable' }
    },
    async callTool(toolName, args) {
      if (toolName === 'update_issue') {
        mcpWriteCalled = true
        return { mutated: true }
      }
      return { toolName, args, items: ['ENG-1'] }
    },
  }

  registry.register(localJira)
  registry.register(mcpLinear)

  // Validate descriptors conform to contract schemas
  for (const descriptor of registry.listDescriptors()) {
    Schema.decodeUnknownSync(ConnectorDescriptor)(descriptor)
  }

  // Disabled connector probe reports disabled
  const disabledHealth = await registry.probe('jira')
  assert.equal(disabledHealth.status, 'disabled')

  // Save config with secret -> redacted on read, raw on disk with 0600 permissions
  const savedPublic = await registry.updateConfig('jira', {
    enabled: true,
    config: { baseUrl: 'https://acme.jira.example.test', apiToken: 'fixture-key' },
  })
  assert.equal(savedPublic.enabled, true)
  assert.equal(savedPublic.config.baseUrl, 'https://acme.jira.example.test')
  assert.equal(savedPublic.config.apiToken, REDACTED_SECRET_PLACEHOLDER)
  assert.deepEqual(savedPublic.hasSecrets, { apiToken: true })

  const regFileStat = await stat(connectorRegistryFilePath(dir))
  assert.equal(regFileStat.mode & 0o777, 0o600)

  // Updating with REDACTED_SECRET_PLACEHOLDER preserves the stored secret
  await registry.updateConfig('jira', {
    config: { baseUrl: 'https://acme-2.jira.example.test', apiToken: REDACTED_SECRET_PLACEHOLDER },
  })
  const rawAfterPlaceholder = await registry.getRawConfig('jira')
  assert.equal(rawAfterPlaceholder.config.baseUrl, 'https://acme-2.jira.example.test')
  assert.equal(rawAfterPlaceholder.config.apiToken, 'fixture-key')

  // Probe succeeds with real secret injected
  const readyHealth = await registry.probe('jira')
  assert.equal(readyHealth.status, 'ready')
  assert.match(readyHealth.detail, /acme-2\.jira\.example\.test/)

  // Read-only proxy enforcement for local-plugin
  const jiraClient = await registry.getReadOnlyClient('jira')
  assert.deepEqual(jiraClient.readOnlyToolNames, ['jira_search_issues'])
  const searchRes = await jiraClient.callTool('jira_search_issues', { jql: 'assignee = currentUser()' })
  assert.deepEqual(searchRes, { ok: true, tokenSeen: true, jql: 'assignee = currentUser()' })

  await assert.rejects(
    jiraClient.callTool('jira_create_issue', { summary: 'Should fail' }),
    (err: unknown) => err instanceof SensorReadOnlyViolationError && err.connectorId === 'jira' && err.operation === 'jira_create_issue',
  )
  await assert.rejects(
    jiraClient.callTool('unknown_tool', {}),
    (err: unknown) => err instanceof SensorReadOnlyViolationError,
  )
  assert.equal(writeToolCalled, false)

  // Native read-only facade allows read method, blocks mutating method & property mutation
  assert.ok(jiraClient.native)
  assert.equal(Object.getPrototypeOf(jiraClient.native), null)
  assert.equal(Object.isFrozen(jiraClient.native), true)
  const listAssigned = jiraClient.native.listAssigned as () => Promise<unknown>
  assert.deepEqual(await listAssigned(), [{ key: 'CORE-1', baseUrl: 'https://acme-2.jira.example.test' }])

  assert.throws(
    () => (jiraClient.native!.deleteIssue as () => unknown)(),
    (err: unknown) => err instanceof SensorReadOnlyViolationError && err.operation === 'deleteIssue',
  )
  assert.throws(
    () => {
      ;(jiraClient.native as Record<string, unknown>).tamper = true
    },
    TypeError,
  )
  assert.equal(nativeMutateCalled, false)

  // Read-only proxy enforcement for MCP connector
  await registry.updateConfig('mcp:linear', { enabled: true, config: { endpoint: 'https://mcp.linear.app' } })
  const linearClient = await registry.getReadOnlyClient('mcp:linear')
  assert.deepEqual(linearClient.readOnlyToolNames, ['list_issues'])
  const linearIssues = await linearClient.callTool('list_issues', { state: 'started' })
  assert.deepEqual(linearIssues, { toolName: 'list_issues', args: { state: 'started' }, items: ['ENG-1'] })

  await assert.rejects(
    linearClient.callTool('update_issue', { id: 'ENG-1', state: 'done' }),
    (err: unknown) => err instanceof SensorReadOnlyViolationError && err.connectorId === 'mcp:linear' && err.operation === 'update_issue',
  )
  assert.equal(mcpWriteCalled, false)

  // Clearing secret with null removes it cleanly
  const cleared = await registry.updateConfig('jira', { config: { apiToken: null } })
  assert.equal(cleared.config.apiToken, null)
  assert.deepEqual(cleared.hasSecrets, { apiToken: false })
  assert.equal((await registry.getRawConfig('jira')).config.apiToken, null)

  // Status snapshot conforms to ConnectorStatusSnapshot contract
  const status = await registry.getStatus('mcp:linear', ['linear-assigned'])
  Schema.decodeUnknownSync(ConnectorStatusSnapshot)(status)
  assert.equal(status.toolCount, 2)
  assert.deepEqual(status.readOnlyToolNames, ['list_issues'])
  assert.deepEqual(status.boundSensorIds, ['linear-assigned'])
})

test('SensorRuntime Pull: connector-backed baseline suppression, cursor persistence, delta events, disabled connector guard, timeout/crash isolation & backoff recovery', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-pull-')
  let currentNow = new Date('2026-12-04T14:00:00.000Z')

  const registry = new ConnectorRegistry({ directory: dir, now: () => currentNow })
  registry.register({
    id: 'mcp:linear',
    kind: 'mcp',
    name: 'Linear',
    description: 'Linear MCP',
    tools: [
      { name: 'list_issues', description: 'List issues', readOnly: true },
      { name: 'close_issue', description: 'Close issue', readOnly: false },
    ],
    async callTool(_toolName, args) {
      return { cursor: args.cursor ?? null, issues: [{ id: 'ENG-10', title: 'Build Sensor Runtime' }] }
    },
  })

  const ingested: SensorIngestPayload[] = []
  const runtime = new SensorRuntime({
    directory: dir,
    connectorRegistry: registry,
    onIngest: (payload) => {
      ingested.push(payload)
    },
    defaultPollTimeoutMs: 60,
    baseBackoffMs: 1_000,
    maxBackoffMs: 8_000,
    now: () => currentNow,
  })

  let pollMode: 'ok' | 'throw' | 'timeout' | 'write-attempt' = 'ok'
  let pollCalls = 0

  const linearSensor: SensorPlugin = {
    id: 'linear-assigned',
    name: 'Linear Assigned Issues',
    description: 'Watches assigned Linear issues',
    mode: 'pull',
    connectorId: 'mcp:linear',
    defaultIntervalSec: 120,
    configSchema: [{ key: 'team', label: 'Team', type: 'string' }],
    async poll(ctx) {
      pollCalls += 1
      assert.ok(ctx.connector, 'Expected bound read-only connector proxy')
      if (pollMode === 'throw') {
        throw new Error('Upstream 503')
      }
      if (pollMode === 'timeout') {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 250)
          ctx.signal.addEventListener('abort', () => {
            clearTimeout(t)
            reject(new Error('aborted'))
          }, { once: true })
        })
      }
      if (pollMode === 'write-attempt') {
        await ctx.connector.callTool('close_issue', { id: 'ENG-10' })
      }
      await ctx.connector.callTool('list_issues', { cursor: ctx.cursor.seq ?? 0 })
      const nextSeq = (typeof ctx.cursor.seq === 'number' ? ctx.cursor.seq : 0) + 1
      return {
        nextCursor: { seq: nextSeq },
        baselineEstablished: true,
        events: [
          {
            objectId: `linear:ENG-${nextSeq}`,
            observation: `Issue ENG-${nextSeq} updated`,
            observedAt: ctx.now.toISOString(),
            sender: 'Linear',
          },
        ],
      }
    },
  }

  runtime.register(linearSensor)
  Schema.decodeUnknownSync(SensorDescriptor)(runtime.listDescriptors()[0]!)

  // Enable sensor while bound connector is still disabled -> refuses to run
  await runtime.updateConfig('linear-assigned', { enabled: true, config: { team: 'CORE' } })
  const refused = await runtime.runSensor('linear-assigned')
  assert.equal(refused.ok, false)
  assert.equal(refused.skipped, true)
  assert.equal(refused.reason, 'connector_disabled')
  assert.equal(pollCalls, 0)

  // Enable bound connector -> 1st run establishes baseline (indexes fragments, suppresses proactive changes)
  await registry.updateConfig('mcp:linear', { enabled: true })
  const run1 = await runtime.runSensor('linear-assigned')
  assert.equal(run1.ok, true)
  assert.equal(run1.isBaselineRun, true)
  assert.equal(run1.baselineEstablished, true)
  assert.equal(run1.fragmentCount, 1)
  assert.equal(run1.changeCount, 0)
  assert.equal(ingested.length, 1)
  assert.equal(ingested[0]?.isBaselineRun, true)
  assert.equal(ingested[0]?.fragments.length, 1)
  assert.equal(ingested[0]?.changes.length, 0)

  const stateAfterRun1 = await readSensorState(dir, 'linear-assigned')
  assert.equal(stateAfterRun1.baselineEstablished, true)
  assert.deepEqual(stateAfterRun1.cursor, { seq: 1 })
  assert.equal(stateAfterRun1.eventCount, 0)
  assert.equal((await stat(sensorStateFilePath(dir, 'linear-assigned'))).mode & 0o777, 0o600)

  // 2nd run emits delta event with persisted cursor advanced to seq: 2
  currentNow = new Date(currentNow.getTime() + 120_000)
  const run2 = await runtime.runSensor('linear-assigned')
  assert.equal(run2.ok, true)
  assert.equal(run2.isBaselineRun, false)
  assert.equal(run2.changeCount, 1)
  assert.equal(ingested.length, 2)
  assert.equal(ingested[1]?.changes[0]?.objectId, 'linear:ENG-2')
  assert.deepEqual((await readSensorState(dir, 'linear-assigned')).cursor, { seq: 2 })

  // 3rd run crashes -> isolated into backoff state without throwing
  pollMode = 'throw'
  currentNow = new Date(currentNow.getTime() + 120_000)
  const run3 = await runtime.runSensor('linear-assigned')
  assert.equal(run3.ok, false)
  assert.equal(run3.skipped, false)
  assert.match(run3.error ?? '', /Upstream 503/)

  const statusBackoff = await runtime.getStatus('linear-assigned')
  Schema.decodeUnknownSync(SensorStatusSnapshot)(statusBackoff)
  assert.equal(statusBackoff.health, 'backoff')
  assert.equal(statusBackoff.consecutiveFailures, 1)
  assert.ok(statusBackoff.nextRetryAt)

  // Immediate retry before backoff expires is skipped cleanly
  const callsBeforeSkip = pollCalls
  const skippedBackoff = await runtime.runSensor('linear-assigned')
  assert.equal(skippedBackoff.skipped, true)
  assert.equal(skippedBackoff.reason, 'backoff')
  assert.equal(pollCalls, callsBeforeSkip)

  // Timeout failure increments consecutiveFailures & doubles backoff
  pollMode = 'timeout'
  currentNow = new Date(Date.parse(statusBackoff.nextRetryAt!) + 10)
  const runTimeout = await runtime.runSensor('linear-assigned', { timeoutMs: 40 })
  assert.equal(runTimeout.ok, false)
  assert.match(runTimeout.error ?? '', /timed out/)
  const stateAfterTimeout = await readSensorState(dir, 'linear-assigned')
  assert.equal(stateAfterTimeout.consecutiveFailures, 2)

  // Read-only violation inside poll is caught and marks health as 'error'
  pollMode = 'write-attempt'
  const runViolation = await runtime.runSensor('linear-assigned', { ignoreBackoff: true })
  assert.equal(runViolation.ok, false)
  assert.match(runViolation.error ?? '', /not read-only/)
  assert.equal((await runtime.getStatus('linear-assigned')).health, 'error')

  // Recovery after backoff clears failure count and returns to 'idle'
  pollMode = 'ok'
  currentNow = new Date(currentNow.getTime() + 60_000)
  const recovered = await runtime.runSensor('linear-assigned')
  assert.equal(recovered.ok, true)
  const recoveredStatus = await runtime.getStatus('linear-assigned')
  assert.equal(recoveredStatus.health, 'idle')
  assert.equal(recoveredStatus.consecutiveFailures, 0)
  assert.equal(recoveredStatus.nextRetryAt, null)
  assert.equal(recoveredStatus.lastError, null)
})

test('SensorRuntime Push: standalone sensor real-time ingest into SQLite, clean stop() teardown, and start-failure isolation', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-push-')
  const sqliteRuntime = makeSqliteRuntime(dir)
  context.after(async () => {
    await sqliteRuntime.dispose()
  })
  const store = await sqliteRuntime.runPromise(SqliteStore)

  const receivedPayloads: SensorIngestPayload[] = []
  const runtime = new SensorRuntime({
    directory: dir,
    onIngest: async (payload) => {
      receivedPayloads.push(payload)
      await sqliteRuntime.runPromise(store.write((tx) => {
        ingestAmbientFragmentsInTx(tx, payload.fragments)
      }))
    },
  })

  const osEmitterHolder: { emit: ((obs: string) => Promise<void>) | null } = { emit: null }
  let osStopCount = 0

  const osNotificationsSensor: SensorPlugin = {
    id: 'os-notifications',
    name: 'macOS Notifications',
    description: 'Standalone push listener for desktop notifications',
    mode: 'push',
    connectorId: null,
    configSchema: [{ key: 'bundleAllowlist', label: 'Bundle Allowlist', type: 'string_list' }],
    async start(ctx) {
      assert.equal(ctx.connector, null, 'Standalone sensor must receive connector: null')
      osEmitterHolder.emit = async (observation: string) => {
        await ctx.emit({
          objectId: 'macos:notif:1',
          observation,
          observedAt: '2026-12-04T15:00:00.000Z',
          sender: 'Calendar',
          title: 'Standup Reminder',
        })
      }
      return async () => {
        osStopCount += 1
        osEmitterHolder.emit = null
      }
    },
  }

  const brokenPushSensor: SensorPlugin = {
    id: 'broken-webhook',
    name: 'Broken Webhook',
    description: 'Fails during start to verify failure isolation',
    mode: 'push',
    connectorId: null,
    configSchema: [],
    async start() {
      throw new Error('EADDRINUSE: port 9999 already in use')
    },
  }

  runtime.register(osNotificationsSensor)
  runtime.register(brokenPushSensor)
  // I5: enabling a push sensor via updateConfig starts it immediately (and isolates broken start)
  await runtime.updateConfig('os-notifications', { enabled: true })
  await runtime.updateConfig('broken-webhook', { enabled: true })
  assert.equal((await runtime.getStatus('os-notifications')).health, 'listening')

  // Starting all push sensors isolates broken-webhook failure while os-notifications restarts cleanly
  const started = await runtime.startPushSensors()
  assert.deepEqual(started, ['os-notifications'])
  assert.equal((await runtime.getStatus('os-notifications')).health, 'listening')

  const brokenStatus = await runtime.getStatus('broken-webhook')
  assert.equal(brokenStatus.health, 'backoff')
  assert.equal(brokenStatus.consecutiveFailures, 2)
  assert.match(brokenStatus.lastError ?? '', /EADDRINUSE/)

  // Emit real-time event -> flows straight into SQLite cold index
  assert.ok(osEmitterHolder.emit)
  await osEmitterHolder.emit('Sprint retro starts in 5 minutes')
  assert.equal(receivedPayloads.length, 1)
  assert.equal(receivedPayloads[0]?.changes.length, 1)

  const indexed = await sqliteRuntime.runPromise(
    store.read((db) => searchAmbientFragments(db, { query: 'Sprint retro', sources: ['os-notifications'] })),
  )
  assert.equal(indexed.length, 1)
  assert.equal(indexed[0]?.source, 'os-notifications')
  assert.equal((await runtime.getStatus('os-notifications')).eventCount, 1)

  // Disabling sensor invokes stop() cleanup automatically
  const stopsBeforeDisable = osStopCount
  await runtime.updateConfig('os-notifications', { enabled: false })
  assert.equal(osStopCount, stopsBeforeDisable + 1)
  assert.equal((await runtime.getStatus('os-notifications')).health, 'disabled')

  // Re-enabling starts automatically (I5), restartSensor recycles cleanly, then stopPushSensors tears down
  await runtime.updateConfig('os-notifications', { enabled: true })
  assert.equal((await runtime.getStatus('os-notifications')).health, 'listening')
  const stopsBeforeRestart = osStopCount
  assert.equal(await runtime.restartSensor('os-notifications'), true)
  assert.equal(osStopCount, stopsBeforeRestart + 1)
  assert.equal((await runtime.getStatus('os-notifications')).health, 'listening')

  const staleEmitter = osEmitterHolder.emit
  const stopsBeforeShutdown = osStopCount
  await runtime.stopPushSensors()
  assert.equal(osStopCount, stopsBeforeShutdown + 1)

  // Emitting after stop() is ignored cleanly (zero leaked events)
  if (staleEmitter) await staleEmitter('Late event after stop')
  assert.equal(receivedPayloads.length, 1)
})

test('SensorRuntime supports agent-patrol prompt building with read-only connector tool names', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-patrol-')
  const registry = new ConnectorRegistry({ directory: dir })
  registry.register({
    id: 'mcp:notion',
    kind: 'mcp',
    name: 'Notion MCP',
    description: 'Notion workspace',
    tools: [
      { name: 'search_pages', description: 'Search pages', readOnly: true },
      { name: 'delete_page', description: 'Delete page', readOnly: false },
    ],
  })
  await registry.updateConfig('mcp:notion', { enabled: true })

  const runtime = new SensorRuntime({ directory: dir, connectorRegistry: registry })
  runtime.register({
    id: 'notion-patrol',
    name: 'Notion Patrol',
    description: 'Low-frequency read-only patrol over Notion docs',
    mode: 'agent-patrol',
    connectorId: 'mcp:notion',
    defaultIntervalSec: 3600,
    configSchema: [{ key: 'keyword', label: 'Keyword', type: 'string' }],
    patrolPrompt(ctx) {
      return `Use only [${ctx.readOnlyToolNames.join(', ')}] to check updates matching "${String(ctx.config.keyword ?? 'roadmap')}".`
    },
  })
  await runtime.updateConfig('notion-patrol', { enabled: true, config: { keyword: 'Q4 Launch' } })

  const plan = await runtime.buildPatrolPrompt('notion-patrol')
  assert.equal(plan.sensorId, 'notion-patrol')
  assert.equal(plan.connectorId, 'mcp:notion')
  assert.equal(plan.intervalSec, 3600)
  assert.deepEqual(plan.readOnlyToolNames, ['search_pages'])
  assert.match(plan.prompt, /search_pages/)
  assert.doesNotMatch(plan.prompt, /delete_page/)
  assert.match(plan.prompt, /Q4 Launch/)
})

test('migrateLegacyConnectorsConfig losslessly migrates slack/jira/github with secrets, creates .bak once, ignores archived, keeps legacy config intact, and is idempotent', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-legacy-mig-')

  const legacyPayload: Record<string, unknown> = {
    maxFragments: 5000,
    archived: {
      enabled: true,
      pollIntervalSec: 30,
      appName: 'Archive',
      allowlist: ['Product Group', 'Ops Group'],
      binaryPath: '/usr/local/bin/legacy-im-helper',
    },
    slack: {
      enabled: true,
      pollIntervalSec: 45,
      endpointUrl: 'https://slack.example.com/api',
      token: 'fixture-slack-secret',
      hasToken: true,
      channelAllowlist: ['C01ENG', 'C02OPS'],
      mentionHandles: ['casey', 'damiao'],
    },
    jira: {
      enabled: true,
      pollIntervalSec: 90,
      baseUrl: 'https://company.jira.example.test',
      email: 'casey@company.example.test',
      apiToken: 'fixture-jira',
      hasApiToken: true,
      jql: 'project = CORE AND assignee = currentUser()',
      projectAllowlist: ['CORE', 'INFRA'],
    },
    github: {
      enabled: true,
      pollIntervalSec: 180,
      repositories: ['acme/demo-notes', 'acme/infra'],
    },
    updatedAt: '2026-12-01T08:00:00.000Z',
  }

  const legacyPath = connectorsConfigPath(dir)
  await mkdir(join(dir, 'connectors'), { recursive: true, mode: 0o700 })
  const originalRawJson = `${JSON.stringify(legacyPayload, null, 2)}\n`
  await writeFile(legacyPath, originalRawJson, { encoding: 'utf8', mode: 0o600 })

  const fixedNow = new Date('2026-12-04T16:00:00.000Z')
  const firstRun = await migrateLegacyConnectorsConfig(dir, fixedNow)

  assert.equal(firstRun.migrated, true)
  assert.equal(firstRun.reason, 'migrated')
  assert.equal(firstRun.backupPath, legacyConnectorsBackupPath(dir))
  assert.deepEqual(firstRun.migratedConnectors, ['github', 'jira', 'slack'])
  assert.deepEqual(firstRun.migratedSensors, [
    LEGACY_MIGRATED_SENSOR_IDS.github,
    LEGACY_MIGRATED_SENSOR_IDS.jira,
    LEGACY_MIGRATED_SENSOR_IDS.slack,
  ])
  assert.deepEqual(firstRun.ignoredLegacyKeys, ['archived'])

  // Backup matches original content verbatim and has 0600 permissions
  const backupRaw = await readFile(legacyConnectorsBackupPath(dir), 'utf8')
  assert.equal(backupRaw, originalRawJson)
  assert.equal((await stat(legacyConnectorsBackupPath(dir))).mode & 0o777, 0o600)

  // Original legacy connectors/config.json is still intact for Slice 1 backward compatibility
  const stillLegacy = await readRawConnectorsConfig(dir)
  assert.equal(stillLegacy.slack.token, 'fixture-slack-secret')
  assert.equal(stillLegacy.jira.apiToken, 'fixture-jira')

  // Verify new files have 0600 permissions
  assert.equal((await stat(connectorRegistryFilePath(dir))).mode & 0o777, 0o600)
  assert.equal((await stat(sensorsConfigFilePath(dir))).mode & 0o777, 0o600)

  // Verify ConnectorRegistry reads migrated connectors + secrets cleanly (and redacts public view)
  const registry = new ConnectorRegistry({ directory: dir })
  const rawSlack = await registry.getRawConfig('slack')
  assert.equal(rawSlack.enabled, true)
  assert.equal(rawSlack.config.endpointUrl, 'https://slack.example.com/api')
  assert.equal(rawSlack.config.token, 'fixture-slack-secret')

  const publicSlack = await registry.getConfig('slack')
  assert.equal(publicSlack.config.token, REDACTED_SECRET_PLACEHOLDER)
  assert.deepEqual(publicSlack.hasSecrets, { token: true })

  const rawJira = await registry.getRawConfig('jira')
  assert.equal(rawJira.enabled, true)
  assert.equal(rawJira.config.baseUrl, 'https://company.jira.example.test')
  assert.equal(rawJira.config.email, 'casey@company.example.test')
  assert.equal(rawJira.config.apiToken, 'fixture-jira')

  const rawGithub = await registry.getRawConfig('github')
  assert.equal(rawGithub.enabled, true)

  // archived was silently ignored and does not exist in connectors or sensors
  await assert.rejects(registry.getRawConfig('archived'))

  // Verify SensorRuntime reads migrated sensors with all filters & intervals intact
  const sensorRuntime = new SensorRuntime({ directory: dir, connectorRegistry: registry })
  const ghSensor = await sensorRuntime.getRawConfig(LEGACY_MIGRATED_SENSOR_IDS.github)
  assert.equal(ghSensor.enabled, true)
  assert.equal(ghSensor.connectorId, 'github')
  assert.equal(ghSensor.intervalSec, 180)
  assert.deepEqual(ghSensor.config.repositories, ['acme/demo-notes', 'acme/infra'])

  const jiraSensor = await sensorRuntime.getRawConfig(LEGACY_MIGRATED_SENSOR_IDS.jira)
  assert.equal(jiraSensor.enabled, true)
  assert.equal(jiraSensor.connectorId, 'jira')
  assert.equal(jiraSensor.intervalSec, 90)
  assert.equal(jiraSensor.config.jql, 'project = CORE AND assignee = currentUser()')
  assert.deepEqual(jiraSensor.config.projectAllowlist, ['CORE', 'INFRA'])

  const slackSensor = await sensorRuntime.getRawConfig(LEGACY_MIGRATED_SENSOR_IDS.slack)
  assert.equal(slackSensor.enabled, true)
  assert.equal(slackSensor.connectorId, 'slack')
  assert.equal(slackSensor.intervalSec, 45)
  assert.deepEqual(slackSensor.config.channelAllowlist, ['C01ENG', 'C02OPS'])
  assert.deepEqual(slackSensor.config.mentionHandles, ['casey', 'damiao'])

  await assert.rejects(sensorRuntime.getRawConfig('archived'))

  // Modify v2 config and mutate legacy file -> re-running migration must be a safe no-op and preserve .bak
  await registry.updateConfig('slack', { enabled: false })
  await writeFile(legacyPath, '{"mutated":true}\n', 'utf8')
  const secondRun = await migrateLegacyConnectorsConfig(dir)
  assert.equal(secondRun.migrated, false)
  assert.equal(secondRun.reason, 'already_migrated')
  assert.equal((await registry.getRawConfig('slack')).enabled, false)
  assert.equal(await readFile(legacyConnectorsBackupPath(dir), 'utf8'), originalRawJson)
})

test('B1 + M1: read-only native facade blocks nested objects, descriptors, class prototypes, unlisted verbs, and allowlist+readOnly=false conflict', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-b1-')
  const registry = new ConnectorRegistry({ directory: dir })

  class UnsafeRemoteClient {
    readonly issues = {
      create: () => 'mutated-nested',
    }
    listItems = async () => ['ok']
    destroy = () => 'destroyed'
    drop = () => 'dropped'
    transition = () => 'transitioned'
    comment = () => 'commented'
    Delete = () => 'deleted-cap'
    deleteAll(): string {
      return 'proto-deleted'
    }
  }

  const rawInstance = new UnsafeRemoteClient()

  registry.register({
    id: 'local-b1',
    kind: 'local-plugin',
    name: 'Local B1',
    description: 'Security facade test',
    configSchema: [],
    readOnlyNativeMethods: ['listItems'],
    async probe() {
      return { status: 'ready', detail: 'ok' }
    },
    createReadOnlyClient() {
      return rawInstance as unknown as Readonly<Record<string, unknown>>
    },
  })
  await registry.updateConfig('local-b1', { enabled: true })

  const client = await registry.getReadOnlyClient('local-b1')
  const native = client.native!
  assert.equal(Object.getPrototypeOf(native), null)
  assert.equal(Object.isFrozen(native), true)

  // Allowlisted read-only prefix method works
  assert.deepEqual(await (native.listItems as () => Promise<string[]>)(), ['ok'])

  // Class prototype method is completely unreachable
  assert.equal('deleteAll' in native, false)
  assert.equal(native.deleteAll, undefined)

  // Unlisted mutating/ambiguous verbs are denied by default
  for (const verb of ['destroy', 'drop', 'transition', 'comment', 'Delete'] as const) {
    assert.throws(
      () => (native[verb] as () => unknown)(),
      (err: unknown) => err instanceof SensorReadOnlyViolationError && err.operation === verb,
      `Expected ${verb} to throw SensorReadOnlyViolationError`,
    )
    // Own property descriptor exposes only the throwing stub, never the raw function
    const desc = Object.getOwnPropertyDescriptor(native, verb)
    assert.ok(desc)
    assert.notEqual(desc.value, (rawInstance as unknown as Record<string, unknown>)[verb])
    assert.equal(desc.configurable, false)
    assert.throws(() => (desc.value as () => unknown)(), SensorReadOnlyViolationError)
  }

  // Nested object property throws on access and descriptor never leaks raw nested object
  assert.throws(
    () => (native.issues as { create: () => unknown }).create(),
    (err: unknown) => err instanceof SensorReadOnlyViolationError && err.operation === 'issues',
  )
  const issuesDesc = Object.getOwnPropertyDescriptor(native, 'issues')
  assert.ok(issuesDesc)
  assert.equal(issuesDesc.value, undefined)
  assert.equal(issuesDesc.configurable, false)
  assert.throws(() => issuesDesc.get?.(), SensorReadOnlyViolationError)

  // Explicit readOnlyNativeMethods allowlist permits only listed methods
  registry.register({
    id: 'local-explicit',
    kind: 'local-plugin',
    name: 'Explicit Native',
    description: 'Explicit allowlist',
    configSchema: [],
    readOnlyNativeMethods: ['ping'],
    async probe() {
      return { status: 'ready', detail: 'ok' }
    },
    createReadOnlyClient() {
      return {
        ping: () => 'pong',
        listSecret: () => 'blocked-because-unlisted',
      }
    },
  })
  await registry.updateConfig('local-explicit', { enabled: true })
  const explicitNative = (await registry.getReadOnlyClient('local-explicit')).native!
  assert.equal((explicitNative.ping as () => string)(), 'pong')
  assert.throws(
    () => (explicitNative.listSecret as () => string)(),
    SensorReadOnlyViolationError,
  )

  // M1: readOnlyToolAllowlist containing a readOnly=false tool throws ValidationError
  registry.register({
    id: 'mcp:conflict',
    kind: 'mcp',
    name: 'Conflict MCP',
    description: 'Conflicting allowlist',
    readOnlyToolAllowlist: ['mutate_thing'],
    tools: [{ name: 'mutate_thing', description: 'Writes data', readOnly: false }],
  })
  await registry.updateConfig('mcp:conflict', { enabled: true })
  await assert.rejects(
    registry.getReadOnlyClient('mcp:conflict'),
    (err: unknown) => err instanceof ValidationError && /readOnly=false/.test(err.message),
  )
})

test('B2 + I3: concurrent pulls enforce maxInFlight=1 and post-timeout abandoned poll keeps lock until settled with no unhandled rejection', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-b2-i3-')
  const registry = new ConnectorRegistry({ directory: dir })
  registry.register({
    id: 'mcp:slow',
    kind: 'mcp',
    name: 'Slow MCP',
    description: 'Slow connector',
    tools: [{ name: 'list', description: 'List', readOnly: true }],
    async callTool() {
      return []
    },
  })
  await registry.updateConfig('mcp:slow', { enabled: true })

  const runtime = new SensorRuntime({
    directory: dir,
    connectorRegistry: registry,
    defaultPollTimeoutMs: 40,
    baseBackoffMs: 10,
  })

  let inFlight = 0
  let maxInFlight = 0
  let releasePoll!: () => void
  let rejectOnRelease = false
  let markEntered!: () => void
  let entered = new Promise<void>((resolve) => { markEntered = resolve })

  runtime.register({
    id: 'slow-pull',
    name: 'Slow Pull',
    description: 'Tests concurrency and timeout retention',
    mode: 'pull',
    connectorId: 'mcp:slow',
    configSchema: [],
    async poll() {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        // Deliberately ignore AbortSignal to test I3
        await new Promise<void>((resolve, reject) => {
          releasePoll = () => {
            if (rejectOnRelease) reject(new Error('late-rejection-after-timeout'))
            else resolve()
          }
          markEntered()
        })
        return { nextCursor: { ok: true }, events: [], baselineEstablished: true }
      } finally {
        inFlight -= 1
      }
    },
  })
  await runtime.updateConfig('slow-pull', { enabled: true })

  // B2: 3 concurrent calls -> exactly 1 runs, 2 immediately return already_running
  const p1 = runtime.runSensor('slow-pull', { timeoutMs: 2_000 })
  const p2 = runtime.runSensor('slow-pull', { timeoutMs: 2_000 })
  const p3 = runtime.runSensor('slow-pull', { timeoutMs: 2_000 })
  await entered
  assert.equal(maxInFlight, 1)
  releasePoll()
  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.equal(r1.ok, true)
  assert.equal(r2.skipped, true)
  assert.equal(r2.reason, 'already_running')
  assert.equal(r3.skipped, true)
  assert.equal(r3.reason, 'already_running')

  // I3: poll times out while plugin ignores AbortSignal and later rejects
  rejectOnRelease = true
  let unhandledCount = 0
  const onUnhandled = () => {
    unhandledCount += 1
  }
  process.on('unhandledRejection', onUnhandled)
  try {
    const timedOut = await runtime.runSensor('slow-pull', { timeoutMs: 30, ignoreBackoff: true })
    assert.equal(timedOut.ok, false)
    assert.match(timedOut.error ?? '', /timed out/)

    // While abandoned poll is still in flight, next call gets already_running and maxInFlight stays 1
    const whileAbandoned = await runtime.runSensor('slow-pull', { ignoreBackoff: true })
    assert.equal(whileAbandoned.skipped, true)
    assert.equal(whileAbandoned.reason, 'already_running')
    assert.equal(maxInFlight, 1)

    // Release abandoned poll with rejection -> absorbed cleanly without unhandledRejection, lock freed
    releasePoll()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(unhandledCount, 0)

    // Now a fresh run can proceed
    rejectOnRelease = false
    entered = new Promise<void>((resolve) => { markEntered = resolve })
    const nextRun = runtime.runSensor('slow-pull', { timeoutMs: 2_000, ignoreBackoff: true })
    await entered
    releasePoll()
    const finalRes = await nextRun
    assert.equal(finalRes.ok, true)
    assert.equal(maxInFlight, 1)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('B3: corrupt config files fail closed and single invalid entry preserves sibling entries/secrets', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-b3-')
  const registry = new ConnectorRegistry({ directory: dir })
  const sensorRuntime = new SensorRuntime({ directory: dir, connectorRegistry: registry })

  registry.register({
    id: 'good-conn',
    kind: 'local-plugin',
    name: 'Good Conn',
    description: 'Valid connector',
    configSchema: [{ key: 'token', label: 'Token', type: 'secret' }],
    async probe() {
      return { status: 'ready', detail: 'ok' }
    },
  })
  sensorRuntime.register({
    id: 'good-sensor',
    name: 'Good Sensor',
    description: 'Valid sensor',
    mode: 'pull',
    configSchema: [],
    async poll() {
      return { nextCursor: {}, events: [], baselineEstablished: true }
    },
  })

  // 1. Corrupt JSON fails closed on both registry & sensors (never silently resets)
  await mkdir(join(dir, 'connectors'), { recursive: true })
  await writeFile(connectorRegistryFilePath(dir), '{not-valid-json', 'utf8')
  await assert.rejects(registry.getConfig('good-conn'), ValidationError)
  await assert.rejects(registry.updateConfig('good-conn', { enabled: true }), ValidationError)
  assert.equal(await readFile(connectorRegistryFilePath(dir), 'utf8'), '{not-valid-json')

  await mkdir(join(dir, 'sensors'), { recursive: true })
  await writeFile(sensorsConfigFilePath(dir), '{"version": 999}', 'utf8')
  await assert.rejects(sensorRuntime.getConfig('good-sensor'), ValidationError)
  await assert.rejects(sensorRuntime.updateConfig('good-sensor', { enabled: true }), ValidationError)

  // 2. Entry-by-entry: invalid sibling entry is preserved untouched while updating valid entry
  const partialReg = {
    version: 1,
    connectors: {
      'good-conn': {
        id: 'good-conn',
        kind: 'local-plugin',
        enabled: false,
        config: { token: 'keep-me-safe' },
        secretKeys: ['token'],
        updatedAt: '2026-12-04T00:00:00.000Z',
      },
      'bad-conn': {
        id: 'INVALID ID WITH SPACES',
        kind: 'bogus',
        config: { secret: 'do-not-wipe' },
      },
    },
    updatedAt: '2026-12-04T00:00:00.000Z',
  }
  await writeFile(connectorRegistryFilePath(dir), JSON.stringify(partialReg, null, 2), 'utf8')

  // Reading or updating the invalid entry throws ValidationError
  await assert.rejects(registry.getConfig('bad-conn'), ValidationError)
  await assert.rejects(registry.updateConfig('bad-conn', { enabled: true }), ValidationError)

  // Updating valid sibling succeeds and preserves bad-conn untouched on disk
  await registry.updateConfig('good-conn', { enabled: true })
  const diskReg = JSON.parse(await readFile(connectorRegistryFilePath(dir), 'utf8')) as {
    connectors: Record<string, Record<string, unknown>>
  }
  assert.equal(diskReg.connectors['good-conn']?.enabled, true)
  assert.deepEqual(diskReg.connectors['bad-conn'], partialReg.connectors['bad-conn'])

  const partialSensors = {
    version: 1,
    maxFragments: 7777,
    sensors: {
      'good-sensor': {
        id: 'good-sensor',
        enabled: false,
        connectorId: null,
        intervalSec: 60,
        config: {},
        secretKeys: [],
        updatedAt: '2026-12-04T00:00:00.000Z',
      },
      'bad-sensor': {
        id: 'BAD SENSOR',
        enabled: 'not-a-bool',
      },
    },
    updatedAt: '2026-12-04T00:00:00.000Z',
  }
  await writeFile(sensorsConfigFilePath(dir), JSON.stringify(partialSensors, null, 2), 'utf8')
  await assert.rejects(sensorRuntime.getConfig('bad-sensor'), ValidationError)
  await sensorRuntime.updateConfig('good-sensor', { enabled: true })

  const diskSensors = JSON.parse(await readFile(sensorsConfigFilePath(dir), 'utf8')) as {
    maxFragments: number
    sensors: Record<string, Record<string, unknown>>
  }
  assert.equal(diskSensors.maxFragments, 7777)
  assert.equal(diskSensors.sensors['good-sensor']?.enabled, true)
  assert.deepEqual(diskSensors.sensors['bad-sensor'], partialSensors.sensors['bad-sensor'])
})

test('B4 + I9 + M9: invalid legacy JSON creates no .bak; partial migration completes missing file without clobbering; maxFragments preserved', async (context) => {
  const dirInvalid = await makeTempDir(context, 'damiao-cs-b4-invalid-')
  await mkdir(join(dirInvalid, 'connectors'), { recursive: true })
  await writeFile(connectorsConfigPath(dirInvalid), '{broken-legacy', 'utf8')
  const invalidRes = await migrateLegacyConnectorsConfig(dirInvalid)
  assert.equal(invalidRes.migrated, false)
  assert.equal(invalidRes.reason, 'invalid_legacy_config')
  await assert.rejects(stat(legacyConnectorsBackupPath(dirInvalid)))

  // Partial failure recovery: registry.json exists with user edits, sensors/config.json missing, no marker
  const dirPartial = await makeTempDir(context, 'damiao-cs-b4-partial-')
  await mkdir(join(dirPartial, 'connectors'), { recursive: true })
  const legacyPayload: Record<string, unknown> = {
    maxFragments: 12345,
    archived: { enabled: false, pollIntervalSec: 30, appName: 'Archive', allowlist: [], binaryPath: null },
    slack: {
      enabled: true,
      pollIntervalSec: 60,
      endpointUrl: 'https://slack.example.com',
      token: 'fixture-legacy',
      hasToken: true,
      channelAllowlist: ['C1'],
      mentionHandles: ['casey'],
    },
    jira: {
      enabled: false,
      pollIntervalSec: 120,
      baseUrl: null,
      email: null,
      apiToken: null,
      hasApiToken: false,
      jql: 'assignee = currentUser()',
      projectAllowlist: [],
    },
    github: { enabled: true, pollIntervalSec: 90, repositories: ['acme/repo'] },
    updatedAt: '2026-12-01T00:00:00.000Z',
  }
  await writeFile(connectorsConfigPath(dirPartial), JSON.stringify(legacyPayload, null, 2), 'utf8')

  // Simulate partial prior run where registry.json was already written & edited by user
  const preExistingRegistry = {
    version: 1,
    customMeta: 'keep-me-across-migration',
    connectors: {
      slack: {
        id: 'slack',
        kind: 'local-plugin',
        enabled: false,
        config: { endpointUrl: 'https://custom-edited.example.com', token: 'edited-token' },
        secretKeys: ['token'],
        updatedAt: '2026-12-03T00:00:00.000Z',
      },
    },
    updatedAt: '2026-12-03T00:00:00.000Z',
  }
  await writeFile(connectorRegistryFilePath(dirPartial), JSON.stringify(preExistingRegistry, null, 2), 'utf8')

  const recovered = await migrateLegacyConnectorsConfig(dirPartial)
  assert.equal(recovered.migrated, true)
  // R2-M4: user-edited slack preserved AND missing github/jira merged in!
  assert.deepEqual([...recovered.migratedConnectors].sort(), ['github', 'jira'])
  assert.equal(recovered.migratedSensors.length, 3)

  // Marker now exists, user-edited slack NOT clobbered, missing github/jira merged in, extraTopLevel preserved
  assert.ok(await stat(legacyMigrationMarkerPath(dirPartial)))
  const reg = new ConnectorRegistry({ directory: dirPartial })
  assert.equal((await reg.getRawConfig('slack')).config.endpointUrl, 'https://custom-edited.example.com')
  assert.equal((await reg.getRawConfig('github')).enabled, true)
  assert.equal((await reg.getRawConfig('jira')).enabled, false)
  const mergedRegDisk = JSON.parse(await readFile(connectorRegistryFilePath(dirPartial), 'utf8')) as Record<string, unknown>
  assert.equal(mergedRegDisk.customMeta, 'keep-me-across-migration')

  const sRuntime = new SensorRuntime({ directory: dirPartial, connectorRegistry: reg })
  assert.equal(await sRuntime.getMaxFragments(), 12345)
  await sRuntime.updateConfig(LEGACY_MIGRATED_SENSOR_IDS.github, { intervalSec: 300 })
  assert.equal(await sRuntime.getMaxFragments(), 12345)
  assert.equal(await sRuntime.setMaxFragments(9999), 9999)
  assert.equal(await sRuntime.getMaxFragments(), 9999)
})

test('I1 + I2 + I4: push lifecycle serialization, start/stop timeouts, concurrent startPushSensors, emit-during-start & stop race', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-push-hard-')
  const registry = new ConnectorRegistry({ directory: dir, defaultTimeoutMs: 40 })

  // I2: ConnectorRegistry probe / listTools / getReadOnlyClient all enforce timeout
  registry.register({
    id: 'mcp:hung',
    kind: 'mcp',
    name: 'Hung MCP',
    description: 'Never responds',
    async probe() {
      return await new Promise(() => {})
    },
    async listTools() {
      return await new Promise(() => {})
    },
  })
  await registry.updateConfig('mcp:hung', { enabled: true })
  const hungProbe = await registry.probe('mcp:hung')
  assert.equal(hungProbe.status, 'error')
  assert.match(hungProbe.detail, /timed out/)
  await assert.rejects(registry.listTools('mcp:hung'), /timed out/)
  await assert.rejects(registry.getReadOnlyClient('mcp:hung'), /timed out/)

  // I1 + I4: Push concurrency, emit during start, concurrent emits, and stop race
  const ingested: SensorIngestPayload[] = []
  let ingestDelayMs = 0
  const runtime = new SensorRuntime({
    directory: dir,
    connectorRegistry: registry,
    defaultPushStartTimeoutMs: 50,
    defaultPushStopTimeoutMs: 50,
    onIngest: async (payload) => {
      if (ingestDelayMs > 0) await new Promise((r) => setTimeout(r, ingestDelayMs))
      ingested.push(payload)
    },
  })

  let activeListeners = 0
  let maxActiveListeners = 0
  let capturedEmit!: (n: number) => Promise<void>
  let emitCounter = 0

  runtime.register({
    id: 'race-push',
    name: 'Race Push',
    description: 'Emits during start and supports concurrent emits',
    mode: 'push',
    connectorId: null,
    configSchema: [],
    async start(ctx) {
      await new Promise((r) => setTimeout(r, 15))
      activeListeners += 1
      maxActiveListeners = Math.max(maxActiveListeners, activeListeners)
      capturedEmit = async (n: number) => {
        await ctx.emit({
          objectId: `push:obj:${n}`,
          observation: `Event ${n}`,
          observedAt: '2026-12-04T18:00:00.000Z',
        })
      }
      // I4: Emit synchronously inside start() before start() resolves
      emitCounter += 1
      await capturedEmit(emitCounter)
      return async () => {
        activeListeners -= 1
      }
    },
  })
  await runtime.updateConfig('race-push', { enabled: true })

  // I1: Concurrent startPushSensor calls serialize cleanly -> activeListeners stays 1
  await Promise.all([
    runtime.startPushSensor('race-push'),
    runtime.startPushSensor('race-push'),
    runtime.startPushSensor('race-push'),
  ])
  assert.equal(activeListeners, 1)
  assert.equal(maxActiveListeners, 1)

  // I4: eventCount from emits during start() was NOT clobbered
  const countAfterStarts = (await readSensorState(dir, 'race-push')).eventCount
  assert.equal(countAfterStarts, emitCounter)

  // I4: 5 concurrent emits increment eventCount with zero lost updates
  await Promise.all([101, 102, 103, 104, 105].map((n) => capturedEmit(n)))
  assert.equal((await readSensorState(dir, 'race-push')).eventCount, countAfterStarts + 5)

  // I4: In-flight emit racing with stopPushSensor cannot write post-stop state
  ingestDelayMs = 40
  const countBeforeRace = (await readSensorState(dir, 'race-push')).eventCount
  const racingEmit = capturedEmit(999)
  await new Promise((r) => setTimeout(r, 10))
  await runtime.stopPushSensor('race-push')
  await racingEmit
  assert.equal((await readSensorState(dir, 'race-push')).eventCount, countBeforeRace)
  ingestDelayMs = 0

  // I2: Hung start() times out and late-resolving cleanup is invoked automatically
  let lateCleanupCalled = false
  let resolveHungStart!: (fn: () => Promise<void>) => void
  runtime.register({
    id: 'hung-start-push',
    name: 'Hung Start Push',
    description: 'Resolves after start timeout',
    mode: 'push',
    connectorId: null,
    configSchema: [],
    async start() {
      return await new Promise<() => Promise<void>>((resolve) => {
        resolveHungStart = resolve
      })
    },
  })
  await runtime.updateConfig('hung-start-push', { enabled: true })
  const hungStatus = await runtime.getStatus('hung-start-push')
  assert.equal(hungStatus.health, 'backoff')
  assert.match(hungStatus.lastError ?? '', /timed out/)

  resolveHungStart(async () => {
    lateCleanupCalled = true
  })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(lateCleanupCalled, true)

  // I2: Hung stop() times out cleanly without blocking stopPushSensors()
  runtime.register({
    id: 'hung-stop-push',
    name: 'Hung Stop Push',
    description: 'Stop hangs forever',
    mode: 'push',
    connectorId: null,
    configSchema: [],
    async start() {
      return async () => await new Promise(() => {})
    },
  })
  await runtime.updateConfig('hung-stop-push', { enabled: true })
  const stopStartMs = Date.now()
  await runtime.stopPushSensors()
  assert.ok(Date.now() - stopStartMs < 500, 'stopPushSensors should not block indefinitely on hung stop()')

  // I2: startPushSensors() starts multiple sensors concurrently
  const concDir = await makeTempDir(context, 'damiao-cs-conc-start-')
  const concurrentRuntime = new SensorRuntime({
    directory: concDir,
    defaultPushStartTimeoutMs: 500,
  })
  for (const id of ['p-fast-1', 'p-fast-2'] as const) {
    concurrentRuntime.register({
      id,
      name: id,
      description: '60ms start',
      mode: 'push',
      connectorId: null,
      configSchema: [],
      async start() {
        await new Promise((r) => setTimeout(r, 60))
        return async () => {}
      },
    })
  }
  // Write enabled config directly so startPushSensors starts both from cold state
  await mkdir(join(concDir, 'sensors'), { recursive: true })
  await writeFile(
    sensorsConfigFilePath(concDir),
    JSON.stringify({
      version: 1,
      maxFragments: 5000,
      sensors: {
        'p-fast-1': { id: 'p-fast-1', enabled: true, connectorId: null, intervalSec: null, config: {}, secretKeys: [], updatedAt: null },
        'p-fast-2': { id: 'p-fast-2', enabled: true, connectorId: null, intervalSec: null, config: {}, secretKeys: [], updatedAt: null },
      },
      updatedAt: null,
    }),
    'utf8',
  )
  const t0 = Date.now()
  const startedIds = await concurrentRuntime.startPushSensors()
  const elapsed = Date.now() - t0
  assert.deepEqual([...startedIds].sort(), ['p-fast-1', 'p-fast-2'])
  assert.ok(elapsed < 115, `Expected concurrent startPushSensors (<115ms), got ${elapsed}ms`)
  await concurrentRuntime.stopPushSensors()
})

test('I6 + I7 + I8 + M2 + M7: unregistered secret redaction, strict payload validation, pull scheduler, secret scrubbing, and patrol enablement', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-i6-m7-')
  let currentNow = new Date('2026-12-04T20:00:00.000Z')
  const registry = new ConnectorRegistry({ directory: dir, now: () => currentNow })

  // M2: Connector probe scrubs known secrets from health.detail
  registry.register({
    id: 'secret-conn',
    kind: 'local-plugin',
    name: 'Secret Conn',
    description: 'Leaks secret in error',
    configSchema: [{ key: 'apiKey', label: 'API Key', type: 'secret' }],
    async probe(ctx) {
      throw new Error(`Auth failed with bearer ${String(ctx.config.apiKey)}!`)
    },
    getTools() {
      return [{ name: 'read_feed', description: 'Read feed', readOnly: true, async execute() { return [] } }]
    },
  })
  await registry.updateConfig('secret-conn', { enabled: true, config: { apiKey: 'fixture-demo-key' } })
  const scrubbedHealth = await registry.probe('secret-conn')
  assert.equal(scrubbedHealth.status, 'error')
  assert.doesNotMatch(scrubbedHealth.detail, /fixture-demo-key/)
  assert.match(scrubbedHealth.detail, /\*{8}/)

  const ingested: SensorIngestPayload[] = []
  const runtime = new SensorRuntime({
    directory: dir,
    connectorRegistry: registry,
    onIngest: (payload) => {
      ingested.push(payload)
    },
    baseBackoffMs: 30_000,
    now: () => currentNow,
  })

  // I6: Unregistered sensor with persisted secretKeys redacts secret; without secretKeys fails closed
  await mkdir(join(dir, 'sensors'), { recursive: true })
  await writeFile(
    sensorsConfigFilePath(dir),
    JSON.stringify({
      version: 1,
      maxFragments: 5000,
      sensors: {
        'unreg-with-keys': {
          id: 'unreg-with-keys',
          enabled: true,
          connectorId: null,
          intervalSec: 60,
          config: { webhookSecret: 'whsec_12345', channel: 'ops' },
          secretKeys: ['webhookSecret'],
          updatedAt: null,
        },
        'unreg-no-keys': {
          id: 'unreg-no-keys',
          enabled: true,
          connectorId: null,
          intervalSec: 60,
          config: { webhookSecret: 'fixture-webhook', other: 'also-redacted' },
          updatedAt: null,
        },
      },
      updatedAt: null,
    }),
    'utf8',
  )
  const unregWithKeys = await runtime.getConfig('unreg-with-keys')
  assert.equal(unregWithKeys.config.webhookSecret, REDACTED_SECRET_PLACEHOLDER)
  assert.equal(unregWithKeys.config.channel, 'ops')

  const unregNoKeys = await runtime.getConfig('unreg-no-keys')
  assert.equal(unregNoKeys.config.webhookSecret, REDACTED_SECRET_PLACEHOLDER)
  assert.equal(unregNoKeys.config.other, REDACTED_SECRET_PLACEHOLDER)

  // I7 + M2: Invalid poll() output rejected & never reaches onIngest; secrets scrubbed from lastError
  let returnInvalidPoll = true
  runtime.register({
    id: 'bad-output-pull',
    name: 'Bad Output Pull',
    description: 'Returns invalid SensorPollResult or leaks secret',
    mode: 'pull',
    connectorId: 'secret-conn',
    defaultIntervalSec: 60,
    configSchema: [{ key: 'sensorToken', label: 'Sensor Token', type: 'secret' }],
    async poll(ctx) {
      if (returnInvalidPoll) {
        return {
          nextCursor: {},
          baselineEstablished: true,
          events: [
            {
              objectId: 'obj:1',
              observation: 'bad source',
              observedAt: ctx.now.toISOString(),
              source: 'BAD SOURCE' as unknown as SourceId,
            },
          ],
        }
      }
      throw new Error(`Leaked ${String(ctx.config.sensorToken)} and fixture-demo-key`)
    },
  })
  await runtime.updateConfig('bad-output-pull', { enabled: true, config: { sensorToken: 'sensor-tok-777' } })

  const badPollRes = await runtime.runSensor('bad-output-pull')
  assert.equal(badPollRes.ok, false)
  assert.match(badPollRes.error ?? '', /invalid SensorPollResult/)
  assert.equal(ingested.length, 0)

  returnInvalidPoll = false
  const scrubbedPollRes = await runtime.runSensor('bad-output-pull', { ignoreBackoff: true })
  assert.equal(scrubbedPollRes.ok, false)
  assert.doesNotMatch(scrubbedPollRes.error ?? '', /sensor-tok-777/)
  assert.doesNotMatch(scrubbedPollRes.error ?? '', /fixture-demo-key/)
  const savedBadState = await readSensorState(dir, 'bad-output-pull')
  assert.doesNotMatch(savedBadState.lastError ?? '', /sensor-tok-777/)
  assert.doesNotMatch(savedBadState.lastError ?? '', /fixture-demo-key/)

  // I7: Invalid explicit fragments in Push emit() rejected and never reach onIngest
  let pushEmitRaw!: (ev: unknown, frags: unknown) => Promise<void>
  runtime.register({
    id: 'bad-frag-push',
    name: 'Bad Frag Push',
    description: 'Tests fragment validation',
    mode: 'push',
    connectorId: null,
    configSchema: [],
    async start(ctx) {
      pushEmitRaw = async (ev, frags) => {
        await ctx.emit(ev as never, frags as never)
      }
      return async () => {}
    },
  })
  await runtime.updateConfig('bad-frag-push', { enabled: true })
  await pushEmitRaw(
    { objectId: 'o:1', observation: 'Valid event', observedAt: currentNow.toISOString() },
    [{ source: 'BAD SOURCE', threadId: 't', sender: 's', timestamp: currentNow.toISOString(), content: 'x' }],
  )
  assert.equal(ingested.length, 0)
  assert.match((await readSensorState(dir, 'bad-frag-push')).lastError ?? '', /invalid explicit fragments/)
  await runtime.stopPushSensors()

  // I8: runDuePullSensors() respects intervalSec and nextRetryAt backoff
  let schedCalls = 0
  runtime.register({
    id: 'sched-pull',
    name: 'Scheduled Pull',
    description: 'Interval test',
    mode: 'pull',
    connectorId: null,
    defaultIntervalSec: 60,
    configSchema: [],
    async poll() {
      schedCalls += 1
      return { nextCursor: { n: schedCalls }, events: [], baselineEstablished: true }
    },
  })
  await runtime.updateConfig('sched-pull', { enabled: true, intervalSec: 60 })

  // Disable bad-output-pull so only sched-pull is active
  await runtime.updateConfig('bad-output-pull', { enabled: false })
  const due1 = await runtime.runDuePullSensors()
  assert.equal(due1.length, 1)
  assert.equal(schedCalls, 1)

  // 30s later (< 60s interval) -> not due
  currentNow = new Date(currentNow.getTime() + 30_000)
  assert.equal((await runtime.runDuePullSensors()).length, 0)
  assert.equal(schedCalls, 1)

  // 35s later (total 65s >= 60s) -> due again
  currentNow = new Date(currentNow.getTime() + 35_000)
  assert.equal((await runtime.runDuePullSensors()).length, 1)
  assert.equal(schedCalls, 2)

  // startScheduler / stopScheduler cleanly manages unref'd timer
  runtime.startScheduler(1_000)
  runtime.stopScheduler()

  // M7: buildPatrolPrompt requires enabled unless force=true and appends read-only guardrail
  runtime.register({
    id: 'patrol-guard',
    name: 'Patrol Guard',
    description: 'Disabled patrol test',
    mode: 'agent-patrol',
    connectorId: 'secret-conn',
    defaultIntervalSec: 600,
    configSchema: [],
    patrolPrompt() {
      return 'Check feed updates'
    },
  })
  await assert.rejects(runtime.buildPatrolPrompt('patrol-guard'), ValidationError)
  const forcedPlan = await runtime.buildPatrolPrompt('patrol-guard', { force: true })
  assert.match(forcedPlan.prompt, /\[Read-Only Guardrail\]/)
  assert.match(forcedPlan.prompt, /read_feed/)
})

test('SQLite v7/v8/v9 databases with legacy 5-source CHECK migrate losslessly to v11 and pass FTS5 integrity-check', async (context) => {
  const legacyAmbientSql = initialSchema.replace(
    'source TEXT NOT NULL CHECK (length(trim(source)) > 0),',
    "source TEXT NOT NULL CHECK (source IN ('archived', 'slack', 'jira', 'github', 'manual')),",
  )
  // Build schema subsets for v7 (no herdr_watches/schedules), v8 (has herdr_watches, no schedules), v9 (has schedules without query_scope_json)
  const v7Schema = legacyAmbientSql
    .replace(migrateV8ToV9Sql, '')
    .replace(migrateV7ToV8Sql, '')
  const v8Schema = legacyAmbientSql.replace(migrateV8ToV9Sql, '')
  const v9Schema = legacyAmbientSql

  const cases = [
    { version: 7, sql: v7Schema },
    { version: 8, sql: v8Schema },
    { version: 9, sql: v9Schema },
  ] as const

  for (const spec of cases) {
    const dir = await makeTempDir(context, `damiao-cs-v${spec.version}-`)
    const db = new Database(join(dir, 'damiao.db'))
    db.exec(spec.sql)
    db.pragma(`user_version = ${spec.version}`)
    db.prepare(`
      INSERT INTO ambient_fragments (
        id, source, thread_id, sender, timestamp, content, content_hash, search_text, ingested_at
      ) VALUES (
        'seed-row', 'slack', 'slack:C1', 'Alice', '2026-12-01T10:00:00.000Z',
        'Legacy v${spec.version} slack message', 'hash-v${spec.version}',
        'slack Legacy v${spec.version} slack message', '2026-12-01T10:00:01.000Z'
      )
    `).run()
    db.close()

    const rt = makeSqliteRuntime(dir)
    try {
      const store = await rt.runPromise(SqliteStore)
      await rt.runPromise(store.write((tx) => {
        ingestAmbientFragmentsInTx(tx, [{
          source: 'mcp:linear',
          threadId: 'linear:1',
          sender: 'Linear',
          timestamp: '2026-12-04T10:00:00.000Z',
          content: `Migrated from v${spec.version} to v11 cleanly`,
        }])
      }))

      const check = await rt.runPromise(store.read((conn) => {
        // Throws if FTS5 index is out of sync with ambient_fragments!
        conn.exec("INSERT INTO ambient_fragments_fts(ambient_fragments_fts) VALUES('integrity-check')")
        return {
          version: conn.pragma('user_version', { simple: true }),
          integrity: conn.pragma('integrity_check', { simple: true }),
          fk: conn.pragma('foreign_key_check'),
          count: conn.prepare<[], number>('SELECT COUNT(*) FROM ambient_fragments').pluck().get(),
          legacyHit: searchAmbientFragments(conn, { query: `Legacy v${spec.version}` }).length,
          newHit: searchAmbientFragments(conn, { query: 'Migrated from', sources: ['mcp:linear'] }).length,
        }
      }))

      assert.equal(check.version, SCHEMA_VERSION)
      assert.equal(check.integrity, 'ok')
      assert.deepEqual(check.fk, [])
      assert.equal(check.count, 2)
      assert.equal(check.legacyHit, 1)
      assert.equal(check.newHit, 1)
    } finally {
      await rt.dispose()
    }
  }
})

test('R2-B1 + R2-M1: pull lock stays held across slow onIngest & state persistence; timed-out hanging poll reports backoff instead of running', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-r2-b1-')
  let releaseIngest!: () => void
  let ingestCalls = 0
  let pollCalls = 0

  const runtime = new SensorRuntime({
    directory: dir,
    defaultPollTimeoutMs: 40,
    baseBackoffMs: 1_000,
    onIngest: async () => {
      ingestCalls += 1
      await new Promise<void>((resolve) => {
        releaseIngest = resolve
      })
    },
  })

  let hangPoll = false
  let releaseHungPoll!: () => void

  runtime.register({
    id: 'slow-ingest-pull',
    name: 'Slow Ingest Pull',
    description: 'Tests R2-B1 lock hold during onIngest and R2-M1 timeout status',
    mode: 'pull',
    connectorId: null,
    configSchema: [],
    async poll(ctx) {
      pollCalls += 1
      if (hangPoll) {
        await new Promise<void>((resolve) => {
          releaseHungPoll = resolve
        })
        return { nextCursor: { seq: 99 }, events: [], baselineEstablished: true }
      }
      const nextSeq = (typeof ctx.cursor.seq === 'number' ? ctx.cursor.seq : 0) + 1
      return {
        nextCursor: { seq: nextSeq },
        baselineEstablished: true,
        events: [
          {
            objectId: `item:${nextSeq}`,
            observation: `Observed seq ${nextSeq}`,
            observedAt: ctx.now.toISOString(),
          },
        ],
      }
    },
  })
  await runtime.updateConfig('slow-ingest-pull', { enabled: true })

  // Start first run -> poll() finishes immediately, onIngest() blocks
  const run1 = runtime.runSensor('slow-ingest-pull')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(pollCalls, 1)
  assert.equal(ingestCalls, 1)

  // R2-B1: concurrent runSensor during slow onIngest MUST be skipped as already_running (no duplicate cursor read!)
  const concurrent = await runtime.runSensor('slow-ingest-pull')
  assert.equal(concurrent.skipped, true)
  assert.equal(concurrent.reason, 'already_running')
  assert.equal(pollCalls, 1)

  // Release onIngest -> run1 completes and persists cursor { seq: 1 }
  releaseIngest()
  const res1 = await run1
  assert.equal(res1.ok, true)
  assert.deepEqual((await readSensorState(dir, 'slow-ingest-pull')).cursor, { seq: 1 })

  // R2-M1: timed-out hanging poll stays locked against overlap BUT reports 'backoff' (NOT 'running')
  hangPoll = true
  const timedOut = await runtime.runSensor('slow-ingest-pull', { timeoutMs: 30, ignoreBackoff: true })
  assert.equal(timedOut.ok, false)
  assert.match(timedOut.error ?? '', /timed out/)

  const statusWhileHanging = await runtime.getStatus('slow-ingest-pull')
  assert.equal(statusWhileHanging.health, 'backoff')
  assert.match(statusWhileHanging.lastError ?? '', /timed out/)

  // Still blocks overlapping pulls while hung poll hasn't settled
  const overlapDuringHang = await runtime.runSensor('slow-ingest-pull', { ignoreBackoff: true })
  assert.equal(overlapDuringHang.skipped, true)
  assert.equal(overlapDuringHang.reason, 'already_running')

  // Release hung poll -> clears lock cleanly
  releaseHungPoll()
  await new Promise((r) => setTimeout(r, 20))
})

test('R2-I1: native read-only facade is default-deny when readOnlyNativeMethods is omitted (blocks getClient, query, fetch)', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-r2-i1-')
  const registry = new ConnectorRegistry({ directory: dir })

  registry.register({
    id: 'default-deny-conn',
    kind: 'local-plugin',
    name: 'Default Deny Connector',
    description: 'Omits readOnlyNativeMethods',
    configSchema: [],
    async probe() {
      return { status: 'ready', detail: 'ok' }
    },
    createReadOnlyClient() {
      return {
        getClient: () => ({ issues: { create: () => 'pwned' } }),
        query: (_gql: string) => 'mutated-via-graphql',
        fetch: (_url: string, _opts?: unknown) => 'deleted-via-fetch',
        listAll: () => ['even-list-blocked-unless-explicitly-declared'],
      }
    },
  })
  await registry.updateConfig('default-deny-conn', { enabled: true })

  const client = await registry.getReadOnlyClient('default-deny-conn')
  const native = client.native!
  for (const method of ['getClient', 'query', 'fetch', 'listAll'] as const) {
    assert.throws(
      () => (native[method] as () => unknown)(),
      (err: unknown) => err instanceof SensorReadOnlyViolationError && err.operation === method,
      `Expected undeclared "${method}" to throw SensorReadOnlyViolationError`,
    )
  }
})

test('R2-I2: failed push sensor retries automatically via scheduler after backoff expires', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-r2-i2-')
  let currentNow = new Date('2026-12-04T21:00:00.000Z')
  let shouldFailStart = true
  let startAttempts = 0

  const runtime = new SensorRuntime({
    directory: dir,
    baseBackoffMs: 10_000,
    now: () => currentNow,
  })

  runtime.register({
    id: 'flaky-push',
    name: 'Flaky Push',
    description: 'Fails initially then recovers on retry',
    mode: 'push',
    connectorId: null,
    configSchema: [],
    async start() {
      startAttempts += 1
      if (shouldFailStart) {
        throw new Error('temporary network glitch')
      }
      return async () => {}
    },
  })

  await runtime.updateConfig('flaky-push', { enabled: true })
  assert.equal(startAttempts, 1)
  assert.equal((await runtime.getStatus('flaky-push')).health, 'backoff')

  // Before backoff expires (5s < 10s), runDueSensors does NOT retry
  currentNow = new Date(currentNow.getTime() + 5_000)
  const beforeDue = await runtime.runDueSensors()
  assert.deepEqual(beforeDue.retriedPushSensors, [])
  assert.equal(startAttempts, 1)

  // After backoff expires (15s >= 10s), runDueSensors retries and recovers to 'listening'
  shouldFailStart = false
  currentNow = new Date(currentNow.getTime() + 10_000)
  const afterDue = await runtime.runDueSensors()
  assert.deepEqual(afterDue.retriedPushSensors, ['flaky-push'])
  assert.equal(startAttempts, 2)
  assert.equal((await runtime.getStatus('flaky-push')).health, 'listening')

  await runtime.stopPushSensors()
})

test('R2-M2 + R2-M3: listStatuses degrades per-item on invalid stored entries and preserves unknown top-level JSON fields', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-r2-m2-m3-')
  const registry = new ConnectorRegistry({ directory: dir })
  const runtime = new SensorRuntime({ directory: dir, connectorRegistry: registry })

  for (const id of ['conn-ok', 'conn-bad'] as const) {
    registry.register({
      id,
      kind: 'local-plugin',
      name: id,
      description: id,
      configSchema: [],
      async probe() {
        return { status: 'ready', detail: 'ok' }
      },
    })
  }
  for (const id of ['sens-ok', 'sens-bad'] as const) {
    runtime.register({
      id,
      name: id,
      description: id,
      mode: 'pull',
      connectorId: 'conn-ok',
      configSchema: [],
      async poll() {
        return { nextCursor: {}, events: [], baselineEstablished: true }
      },
    })
  }

  // Write files with one invalid entry + unknown top-level metadata fields
  await mkdir(join(dir, 'connectors'), { recursive: true })
  await writeFile(
    connectorRegistryFilePath(dir),
    JSON.stringify({
      version: 1,
      futureExtension: { owner: 'v2-ui' },
      connectors: {
        'conn-ok': { id: 'conn-ok', kind: 'local-plugin', enabled: true, config: {}, updatedAt: null },
        'conn-bad': { id: 'BAD', kind: 'unknown-kind' },
      },
      updatedAt: null,
    }),
    'utf8',
  )
  await mkdir(join(dir, 'sensors'), { recursive: true })
  await writeFile(
    sensorsConfigFilePath(dir),
    JSON.stringify({
      version: 1,
      maxFragments: 6000,
      futureSensorMeta: 'preserve-me',
      sensors: {
        'sens-ok': { id: 'sens-ok', enabled: true, connectorId: 'conn-ok', intervalSec: 60, config: {}, secretKeys: [], updatedAt: null },
        'sens-bad': { id: 'BAD', enabled: 'nope' },
      },
      updatedAt: null,
    }),
    'utf8',
  )

  // R2-M2: listStatuses & getBoundSensorIdsByConnector succeed with per-item error snapshot
  const bindings = await runtime.getBoundSensorIdsByConnector()
  assert.deepEqual([...(bindings.get('conn-ok') ?? [])].sort(), ['sens-bad', 'sens-ok'])

  const connStatuses = await registry.listStatuses(bindings)
  assert.equal(connStatuses.length, 2)
  const okConn = connStatuses.find((s) => s.descriptor.id === 'conn-ok')!
  const badConn = connStatuses.find((s) => s.descriptor.id === 'conn-bad')!
  assert.equal(okConn.config.enabled, true)
  assert.equal(badConn.health.status, 'error')
  assert.match(badConn.health.detail, /invalid/i)

  const sensStatuses = await runtime.listStatuses()
  assert.equal(sensStatuses.length, 2)
  const okSens = sensStatuses.find((s) => s.descriptor.id === 'sens-ok')!
  const badSens = sensStatuses.find((s) => s.descriptor.id === 'sens-bad')!
  assert.equal(okSens.health, 'idle')
  assert.equal(badSens.health, 'error')
  assert.match(badSens.lastError ?? '', /invalid/i)

  // R2-M3: updating valid entries preserves unknown top-level JSON fields on disk
  await registry.updateConfig('conn-ok', { enabled: false })
  await runtime.updateConfig('sens-ok', { intervalSec: 120 })

  const regDisk = JSON.parse(await readFile(connectorRegistryFilePath(dir), 'utf8')) as Record<string, unknown>
  assert.deepEqual(regDisk.futureExtension, { owner: 'v2-ui' })

  const sensDisk = JSON.parse(await readFile(sensorsConfigFilePath(dir), 'utf8')) as Record<string, unknown>
  assert.equal(sensDisk.futureSensorMeta, 'preserve-me')
  assert.equal(sensDisk.maxFragments, 6000)
})

test('R2-M5: scrubs Pull bound.error and base64-encoded / Jira Basic-auth secrets from errors and health details', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-r2-m5-')
  const registry = new ConnectorRegistry({ directory: dir })

  const email = 'casey@acme.example.test'
  const apiToken = 'jira-secret-tok-888'
  const basicAuthB64 = Buffer.from(`${email}:${apiToken}`, 'utf8').toString('base64')
  const rawTokenB64 = Buffer.from(apiToken, 'utf8').toString('base64')

  registry.register({
    id: 'jira-b64',
    kind: 'local-plugin',
    name: 'Jira Basic Auth',
    description: 'Tests base64 Basic Auth scrubbing',
    configSchema: [
      { key: 'email', label: 'Email', type: 'string' },
      { key: 'apiToken', label: 'API Token', type: 'secret' },
    ],
    async probe() {
      throw new Error(`HTTP 401 Authorization: Basic ${basicAuthB64} (raw64=${rawTokenB64})`)
    },
    getTools() {
      throw new Error(`Failed tool init with Basic ${basicAuthB64}`)
    },
  })
  await registry.updateConfig('jira-b64', { enabled: true, config: { email, apiToken } })

  // Probe scrubs both Basic-auth base64 and raw token base64
  const health = await registry.probe('jira-b64')
  assert.equal(health.status, 'error')
  assert.doesNotMatch(health.detail, new RegExp(basicAuthB64.replace(/[+/=]/g, '\\$&')))
  assert.doesNotMatch(health.detail, new RegExp(rawTokenB64.replace(/[+/=]/g, '\\$&')))
  assert.match(health.detail, /\*{8}/)

  // Pull bound.error (when getReadOnlyClient throws during getTools) is ALSO scrubbed!
  const runtime = new SensorRuntime({ directory: dir, connectorRegistry: registry })
  runtime.register({
    id: 'jira-pull-scrub',
    name: 'Jira Pull Scrub',
    description: 'Tests bound.error scrubbing',
    mode: 'pull',
    connectorId: 'jira-b64',
    configSchema: [],
    async poll() {
      return { nextCursor: {}, events: [], baselineEstablished: true }
    },
  })
  await runtime.updateConfig('jira-pull-scrub', { enabled: true })

  const pullRes = await runtime.runSensor('jira-pull-scrub')
  assert.equal(pullRes.ok, false)
  assert.equal(pullRes.skipped, true)
  assert.equal(pullRes.reason, 'connector_disabled')
  assert.doesNotMatch(pullRes.error ?? '', new RegExp(basicAuthB64.replace(/[+/=]/g, '\\$&')))
  assert.match(pullRes.error ?? '', /\*{8}/)
})

test('R3-I1 (1): overlapping scheduler ticks during slow push retry start do not stack retries or tear down the healthy listener', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-r3-i1-ok-')
  let startCount = 0
  let stopCount = 0

  const runtime = new SensorRuntime({
    directory: dir,
    baseBackoffMs: 20,
    maxBackoffMs: 60_000,
  })
  context.after(async () => {
    runtime.stopScheduler()
    await runtime.stopPushSensors()
  })

  runtime.register({
    id: 'slow-recover-push',
    name: 'Slow Recover Push',
    description: 'Fails initially then takes 160ms on retry start',
    mode: 'push',
    connectorId: null,
    configSchema: [],
    async start() {
      startCount += 1
      if (startCount === 1) {
        throw new Error('initial boot failure')
      }
      await new Promise((r) => setTimeout(r, 160))
      return async () => {
        stopCount += 1
      }
    },
  })

  // Initial enable fails once and sets nextRetryAt 20ms in the future
  await runtime.updateConfig('slow-recover-push', { enabled: true })
  assert.equal(startCount, 1)
  assert.equal((await runtime.getStatus('slow-recover-push')).health, 'backoff')

  // Wait past 20ms backoff, then run scheduler ticking every 50ms across the 160ms slow start + follow-up ticks
  await new Promise((r) => setTimeout(r, 30))
  runtime.startScheduler(50)
  await new Promise((r) => setTimeout(r, 380))
  runtime.stopScheduler()

  assert.equal(startCount, 2, 'Expected exactly 1 retry start (total starts = 2)')
  assert.equal(stopCount, 0, 'Healthy listener must never be torn down by overlapping ticks')
  assert.equal((await runtime.getStatus('slow-recover-push')).health, 'listening')
})

test('R3-I1 (2): overlapping scheduler ticks during slow-failing push retry strictly respect exponential backoff', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-r3-i1-fail-')
  let nowOffsetMs = 0
  let startCount = 0

  const runtime = new SensorRuntime({
    directory: dir,
    baseBackoffMs: 60_000,
    maxBackoffMs: 300_000,
    now: () => new Date(Date.now() + nowOffsetMs),
  })
  context.after(async () => {
    runtime.stopScheduler()
    await runtime.stopPushSensors()
  })

  runtime.register({
    id: 'slow-fail-push',
    name: 'Slow Fail Push',
    description: 'Retry takes 180ms and fails with 60s+ backoff',
    mode: 'push',
    connectorId: null,
    configSchema: [],
    async start() {
      startCount += 1
      if (startCount === 1) {
        throw new Error('initial failure')
      }
      await new Promise((r) => setTimeout(r, 180))
      throw new Error('persistent failure')
    },
  })

  // 1st failure sets backoff +60s
  await runtime.updateConfig('slow-fail-push', { enabled: true })
  assert.equal(startCount, 1)

  // Advance logical clock past the first 60s backoff so retry becomes due
  nowOffsetMs = 65_000

  // Start scheduler ticking every 50ms for ~420ms (> 2x the 180ms slow failure)
  runtime.startScheduler(50)
  await new Promise((r) => setTimeout(r, 420))
  runtime.stopScheduler()

  // Retry must have fired EXACTLY ONCE; overlapping ticks must not stack retries behind lock
  assert.equal(startCount, 2, 'Expected exactly 1 retry attempt; backoff must not be bypassed')
  const status = await runtime.getStatus('slow-fail-push')
  assert.equal(status.health, 'backoff')
  assert.equal(status.consecutiveFailures, 2)
  assert.ok(status.nextRetryAt)
  assert.ok(Date.parse(status.nextRetryAt) > Date.now() + nowOffsetMs)
})

test('R3-I1 (3): concurrent direct runDuePushSensorRetries() calls invoke start() only once and never stop healthy listener', async (context) => {
  const dir = await makeTempDir(context, 'damiao-cs-r3-i1-conc-')
  let currentNow = new Date('2026-12-04T22:00:00.000Z')
  let startCount = 0
  let stopCount = 0

  const runtime = new SensorRuntime({
    directory: dir,
    baseBackoffMs: 5_000,
    now: () => currentNow,
  })
  context.after(async () => {
    await runtime.stopPushSensors()
  })

  runtime.register({
    id: 'conc-retry-push',
    name: 'Concurrent Retry Push',
    description: 'Tests concurrent direct runDuePushSensorRetries calls',
    mode: 'push',
    connectorId: null,
    configSchema: [],
    async start() {
      startCount += 1
      if (startCount === 1) {
        throw new Error('first attempt failed')
      }
      await new Promise((r) => setTimeout(r, 60))
      return async () => {
        stopCount += 1
      }
    },
  })

  await runtime.updateConfig('conc-retry-push', { enabled: true })
  assert.equal(startCount, 1)

  // Advance past backoff and fire 3 concurrent runDuePushSensorRetries() calls
  currentNow = new Date(currentNow.getTime() + 10_000)
  const [r1, r2, r3] = await Promise.all([
    runtime.runDuePushSensorRetries(),
    runtime.runDuePushSensorRetries(),
    runtime.runDuePushSensorRetries(),
  ])

  const totalRestarted = r1.length + r2.length + r3.length
  assert.equal(totalRestarted, 1)
  assert.equal(startCount, 2)
  assert.equal(stopCount, 0)
  assert.equal((await runtime.getStatus('conc-retry-push')).health, 'listening')
})
