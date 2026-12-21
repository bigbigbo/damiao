import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  ColdIndexSnapshot,
  type AmbientFragmentListPayload,
  type ConnectorStatusSnapshot,
  type SensorRunResultPayload,
  type SensorsListPayload,
  type SourceId,
} from '@damiao/contracts'
import { Effect, Layer, Schema } from 'effect'
import {
  connectorRegistryFilePath,
  AmbientContextService,
  LEGACY_MIGRATED_SENSOR_IDS,
  REDACTED_SECRET_PLACEHOLDER,
  sensorStateFilePath,
} from '../src/contexts/connectors/index.js'
import { ingestAmbientFragmentsInTx } from '../src/contexts/connectors/sqlite.js'
import { decodeObservation, type VerifyRequest } from '../src/contexts/connectors/verification.js'
import { startTestDaemon as startDaemon } from './fixtures/start-daemon.js'
import {
  CommandError,
  CommandRunner,
  type CommandRequest,
  type CommandResult,
} from '../src/platform/command-runner.js'
import { DaemonConfig } from '../src/platform/config.js'
import { PluginHost } from '../src/platform/plugin-host.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'

async function createSa604Harness(
  context: TestContext,
  options?: {
    readonly runCommand?: (req: CommandRequest) => Promise<CommandResult>
    readonly fetchImpl?: typeof fetch
  },
) {
  const root = await mkdtemp(join(tmpdir(), 'fixture-daemon-'))
  const stateDir = join(root, 'state')

  const commandCalls: CommandRequest[] = []
  const runnerLayer = Layer.succeed(CommandRunner, {
    run: (req) =>
      Effect.tryPromise({
        try: async () => {
          commandCalls.push(req)
          if (options?.runCommand) {
            return await options.runCommand(req)
          }
          return { stdout: '{}', stderr: '' }
        },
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

  let activeDaemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  context.after(async () => {
    try {
      await activeDaemon?.stop()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  async function boot() {
    await activeDaemon?.stop()
    const prev = process.env.DAMIAO_DIR
    process.env.DAMIAO_DIR = stateDir
    try {
      activeDaemon = await startDaemon({
        port: 0,
        commandRunner: runnerLayer,
        connectors: {
          fetchImpl: options?.fetchImpl,
          autoPoll: false,
          findGhExecutable: () => '/fixture/gh',
        },
      })
    } finally {
      if (prev === undefined) delete process.env.DAMIAO_DIR
      else process.env.DAMIAO_DIR = prev
    }

    const { token } = await activeDaemon.runtime.runPromise(DaemonConfig)
    const store = await activeDaemon.runtime.runPromise(SqliteStore)
    const addr = activeDaemon.server.address()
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
        signal: AbortSignal.timeout(8_000),
      })
      const json = (await res.json()) as T
      assert.equal(res.status, expectedStatus, `HTTP ${res.status} on ${method} ${path}: ${JSON.stringify(json)}`)
      return json
    }

    return {
      daemon: activeDaemon,
      stateDir,
      store,
      commandCalls,
      api,
      patchConnector: (id: string, body: unknown) =>
        api<ConnectorStatusSnapshot>(`/v2/connectors/${id}`, 200, { method: 'PATCH', body }),
      patchSensor: (id: string, body: unknown) =>
        api(`/sensors/${id}`, 200, { method: 'PATCH', body }),
      runSensor: (id: string) => api<SensorRunResultPayload>(`/sensors/${id}/run`, 200, { body: {} }),
      coldIndex: () => api<ColdIndexSnapshot>('/v2/cold-index', 200),
      setCapacity: (maxFragments: number, status = 200) =>
        api<ColdIndexSnapshot>('/v2/cold-index', status, { method: 'PATCH', body: { maxFragments } }),
    }
  }

  return { root, stateDir, commandCalls, boot }
}

async function verifyFragment(
  app: Awaited<ReturnType<Awaited<ReturnType<typeof createSa604Harness>>['boot']>>,
  { connectorId, sensorId, query }: { connectorId: SourceId; sensorId: SourceId; query: string },
) {
  const { items } = await app.api<AmbientFragmentListPayload>(`/connectors/search?q=${encodeURIComponent(query)}`, 200)
  const observation = items.flatMap(({ metadata }) => {
    const observed = metadata && typeof metadata === 'object' && 'observation' in metadata
      ? decodeObservation(metadata.observation) : undefined
    const bindingId = metadata && typeof metadata === 'object' && 'bindingId' in metadata ? metadata.bindingId : undefined
    return observed?.locator && typeof bindingId === 'string' ? [{ ...observed, locator: observed.locator, bindingId }] : []
  })[0]
  assert.ok(observation, `No verifiable observation for ${query}`)
  const ambient = await app.daemon.runtime.runPromise(AmbientContextService)
  const { sensorRuntime, connectorRegistry } = ambient
  const [sensor, connector] = await Promise.all([sensorRuntime.getRawConfig(sensorId), connectorRegistry.getRawConfig(connectorId)])
  const generation = JSON.stringify([sensorRuntime.bindingGeneration(sensorId, connectorId), sensor.updatedAt, connector.updatedAt])
  return (purpose: VerifyRequest['purpose'] = 'speak') =>
    ambient.verify({ ...observation, purpose, connectorId, sensorId, generation }, new AbortController().signal)
}

test('Jira follows token and offset pages, retains snapshots on incomplete sync, and accepts explicit closure', async (context) => {
  const issue = (key: string, closed = false) => ({ key, fields: { summary: key, status: { name: closed ? 'Closed' : 'Open' } } })
  let mode: 'token' | 'offset' | 'broken' | 'closed' = 'token'
  const seen: URL[] = []
  const harness = await createSa604Harness(context, { fetchImpl: async (input) => {
    const url = new URL(String(input))
    seen.push(url)
    const supplement = /^key in \((.+)\)$/.exec(url.searchParams.get('jql') ?? '')
    if (supplement) return Response.json({ issues: supplement[1]!.split(', ').map((key) => issue(key)), isLast: true })
    if (mode === 'token') return Response.json(url.searchParams.has('nextPageToken')
      ? { issues: [issue('ABC-2')], isLast: true }
      : { issues: [issue('ABC-1')], isLast: false, nextPageToken: 'next+page' })
    if (mode === 'offset') return url.pathname.endsWith('/jql') ? new Response(null, { status: 410 })
      : Response.json(url.searchParams.has('startAt')
        ? { issues: [issue('ABC-4')], total: 2, startAt: 1 }
        : { issues: [issue('ABC-3')], total: 2, startAt: 0, maxResults: 50 })
    if (mode === 'broken') return url.searchParams.has('nextPageToken') ? new Response(null, { status: 503 })
      : Response.json({ issues: [issue('ABC-1', true)], isLast: false, nextPageToken: 'next' })
    return Response.json({ issues: [issue('ABC-1', true)], isLast: true })
  } })
  const app = await harness.boot()
  await app.patchConnector('jira', { enabled: true, config: { baseUrl: 'https://jira.example.test' } })
  await app.patchSensor('jira-assigned', { enabled: true })
  const sync = () => app.runSensor('jira-assigned')
  const openKeys = async () => {
    const raw = JSON.parse(await readFile(sensorStateFilePath(app.stateDir, LEGACY_MIGRATED_SENSOR_IDS.jira), 'utf8')) as {
      baselineEstablished: boolean
      cursor: { issues?: Record<string, { isOpen?: boolean }> }
    }
    return Object.entries(raw.cursor.issues ?? {})
      .filter(([, meta]) => meta.isOpen !== false)
      .map(([key]) => key)
      .sort()
  }
  const firstRun = await sync()
  assert.equal(firstRun.error, null)
  assert.equal(firstRun.isBaselineRun, true)
  assert.equal(firstRun.changeCount, 0, 'First Jira sync must establish baseline only without emitting proactive changes')
  assert.equal(seen.at(-1)?.searchParams.get('nextPageToken'), 'next+page')
  assert.deepEqual(await openKeys(), ['ABC-1', 'ABC-2'])
  mode = 'offset'
  const secondRun = await sync()
  assert.equal(secondRun.error, null)
  assert.equal(secondRun.changeCount, 2, 'Subsequent Jira sync emits folded changes for newly discovered issues')
  assert.equal(seen.findLast((url) => url.searchParams.has('startAt'))?.searchParams.get('startAt'), '1')
  assert.equal(seen.at(-1)?.searchParams.get('jql'), 'key in (ABC-1, ABC-2)')
  assert.deepEqual(await openKeys(), ['ABC-1', 'ABC-2', 'ABC-3', 'ABC-4'])
  const status = async () => (await app.api<SensorsListPayload>('/sensors', 200)).items.find(({ descriptor }) => descriptor.id === 'jira-assigned')
  const previous = await status()
  mode = 'broken'
  assert.match((await sync()).error ?? '', /503/)
  assert.deepEqual(await openKeys(), ['ABC-1', 'ABC-2', 'ABC-3', 'ABC-4'])
  assert.equal((await status())?.lastSuccessAt, previous?.lastSuccessAt)
  assert.match((await status())?.lastError ?? '', /503/)
  mode = 'closed'
  await sync()
  assert.deepEqual(await openKeys(), ['ABC-2', 'ABC-3', 'ABC-4'])
})

test('probes update health without synchronizing, GitHub reads its allowlist, and the github.read plugin is registered', async (context) => {
  const timestamp = '2026-11-24T01:00:00.000Z'
  let state = 'OPEN'
  let ci = 'SUCCESS'
  const pr = () => ({
    number: 5, title: 'Fixture PR', url: 'https://github.com/owner/allowed/pull/5', updatedAt: timestamp,
    isDraft: false, reviewDecision: null, reviewRequests: null, commits: { nodes: [{ commit: { statusCheckRollup: { state: ci } } }] },
  })
  const harness = await createSa604Harness(context, {
    runCommand: async ({ command, args }) => {
      if (args[0] === '--version') return { stdout: 'fixture 1.2.3', stderr: '' }
      if (args[0] === 'status') return { stdout: JSON.stringify({ data: { permissions: { accessibility: { state: 'denied' } } } }), stderr: '' }
      if (args[0] === 'auth') throw new Error('synthetic secret must not be returned')
      if (args[0] === 'doctor') {
        assert.deepEqual(args, ['doctor', '--output', 'json', '--output-summary', 'none'])
        return { stdout: JSON.stringify({ data: { connectivity: { ok: true } } }), stderr: '' }
      }
      assert.equal(command, 'gh')
      if (args[0] === 'pr' && args.includes('merged')) return { stdout: '[]', stderr: '' }
      assert.deepEqual(args.slice(0, 3), ['api', 'graphql', '--hostname'])
      if (args.some((arg) => arg.startsWith('query=') && arg.includes('refs(refPrefix'))) {
        assert.ok(args.includes('owner=owner') && args.includes('name=allowed'))
        return { stdout: JSON.stringify({ data: { repository: { refs: { nodes: [] } } } }), stderr: '' }
      }
      assert.ok(args.includes('owner=owner') && args.includes('repo=allowed'))
      if (args.includes('number=5')) {
        return { stdout: JSON.stringify({ data: { repository: { pullRequest: { ...pr(), state } } } }), stderr: '' }
      }
      return { stdout: JSON.stringify([{ data: { repository: { pullRequests: { nodes: [pr()] } } } }]), stderr: '' }
    },
    fetchImpl: async (input, init) => {
      const path = new URL(String(input)).pathname
      if (path.endsWith('/auth.test')) {
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer slack-hidden')
        return Response.json({ ok: true })
      }
      assert.ok(path.endsWith('/myself'))
      return new Response(null, { status: 403 })
    },
  })
  const app = await harness.boot()
  await app.patchConnector('github', { enabled: true })
  await app.patchSensor('github-prs', { enabled: true, config: { repositories: ['owner/allowed'] } })
  await app.patchConnector('jira', { enabled: true, config: { baseUrl: 'https://jira.example.test' } })
  await app.patchConnector('slack', { enabled: true, config: { token: 'slack-hidden' } })
  const probe = (id: string) => app.api<ConnectorStatusSnapshot>(`/v2/connectors/${id}/probe`, 200, { method: 'POST' })
  const checked = await Promise.all(['github', 'jira', 'slack'].map(probe))
  assert.match(checked[1]?.health.detail ?? '', /403/)
  assert.equal(checked[2]?.health.status, 'ready')
  assert.doesNotMatch(JSON.stringify(checked), /slack-hidden|synthetic secret/)
  assert.equal((await app.coldIndex()).totalFragments, 0)
  const plugin = await app.daemon.runtime.runPromise(PluginHost.use((host) => host.get('github.read')))
  assert.equal(typeof plugin, 'function')
  const sync = () => app.runSensor('github-prs')
  assert.equal((await sync()).insertedCount, 1)
  assert.equal((await sync()).insertedCount, 0)
  const status = await app.coldIndex()
  assert.equal(status.countsBySource.github, 1)
  // Each sync reads the open PRs once and the remote branch heads once (deduped repository list).
  const graphql = harness.commandCalls.filter(({ args }) => args[0] === 'api')
  const heads = graphql.filter(({ args }) => args.some((arg) => arg.startsWith('query=') && arg.includes('refs(refPrefix')))
  assert.equal(graphql.length - heads.length, 2)
  assert.equal(heads.length, 2)

  const verify = await verifyFragment(app, { connectorId: 'github', sensorId: 'github-prs', query: 'Fixture PR' })
  const original = await verify()
  assert.equal(original.status, 'confirmed')
  ci = 'FAILURE'
  const changed = await verify()
  assert.equal(changed.status, 'changed', 'a CI change is not confirmed just because updatedAt stayed the same')
  assert.match(changed.proof, /CI: failing/)
  assert.equal((await verify('reopen')).status, 'confirmed')
  state = 'CLOSED'
  assert.equal((await verify('complete')).status, 'withdrawn')
  state = 'MERGED'
  assert.equal((await verify('complete')).status, 'resolved')

  const restarted = await harness.boot()
  const { items } = await restarted.api<SensorsListPayload>('/sensors', 200)
  assert.deepEqual(items.map(({ descriptor, config }) => [descriptor.id, config.enabled]), [['github-prs', true]])
  assert.equal(items[0]?.baselineEstablished, true)
  assert.equal((await restarted.runSensor('github-prs')).insertedCount, 1)
})

test('Jira verifies the observed current revision, explicit completion, and reopening', async (context) => {
  let updated = '2026-11-24T01:00:00.000Z'
  let status = { name: 'In Progress', statusCategory: { key: 'indeterminate' } }
  let resolution: { name: string } | null = null
  let singleStatus = 200
  const issue = () => ({ key: 'VER-5', fields: { summary: 'Verification fixture', updated, status, resolution } })
  const harness = await createSa604Harness(context, { fetchImpl: async (input, init) => {
    assert.equal(init?.method, 'GET')
    const path = new URL(String(input)).pathname
    if (path.endsWith('/issue/VER-5')) {
      return singleStatus === 200 ? Response.json(issue()) : new Response(null, { status: singleStatus })
    }
    assert.ok(path.endsWith('/search/jql'))
    return Response.json({ issues: [issue()], isLast: true })
  } })
  const app = await harness.boot()
  await app.patchConnector('jira', { enabled: true, config: { baseUrl: 'https://jira.example.test' } })
  await app.patchSensor('jira-assigned', { enabled: true })
  assert.equal((await app.runSensor('jira-assigned')).insertedCount, 1)

  const verify = await verifyFragment(app, { connectorId: 'jira', sensorId: 'jira-assigned', query: 'VER-5' })
  assert.equal((await verify()).status, 'confirmed')
  status = { name: 'Closed', statusCategory: { key: 'done' } }
  updated = '2026-11-24T01:01:00.000Z'
  assert.equal((await verify('complete')).status, 'changed', 'ambiguous closure is not completion proof')
  resolution = { name: 'Fixed' }
  assert.equal((await verify('complete')).status, 'resolved')
  resolution = null
  status = { name: 'Reopened', statusCategory: { key: 'indeterminate' } }
  assert.equal((await verify()).status, 'changed')
  assert.equal((await verify('reopen')).status, 'confirmed')
  status = { name: 'Reopened', statusCategory: { key: '' } }
  assert.equal((await verify('reopen')).status, 'unknown')
  singleStatus = 404
  assert.equal((await verify('complete')).status, 'unknown', 'inaccessible is not completion proof')
})

test('strict 5-tuple deduplication, rolling capacity eviction, and Chinese short-word hybrid recall', async (context) => {
  const harness = await createSa604Harness(context)
  const app = await harness.boot()

  await app.setCapacity(50)

  const fragment = {
    source: 'slack',
    sender: '小墨',
    threadId: 'slack:笔记示例群',
    threadTitle: '笔记示例群',
    timestamp: '2026-11-24T01:10:00.000Z',
    workspaceHint: 'demo-notes',
    content: 'DEMO-101 笔记模块的标签字段先暂缓，这期只做基础离线同步',
  }
  const first = await app.daemon.runtime.runPromise(app.store.write((tx) => ingestAmbientFragmentsInTx(tx, [fragment], 50)))
  assert.equal(first.deduplicatedCount, 0)
  assert.equal(first.totalFragments, 1)

  // The same (source, thread ID, sender, timestamp, content hash) is idempotent.
  const duplicate = await app.daemon.runtime.runPromise(app.store.write((tx) => ingestAmbientFragmentsInTx(tx, [
    { ...fragment, content: `${fragment.content}  ` },
  ], 50)))
  assert.equal(duplicate.deduplicatedCount, 1)
  assert.equal(duplicate.inserted.length, 0)
  assert.equal(duplicate.totalFragments, 1)

  // Chinese 2-character short-word recall ("标签", "暂缓", "小墨") + 4-character trigram FTS5 recall ("离线同步")
  const shortWordHit = await app.api<AmbientFragmentListPayload>(
    `/connectors/search?q=${encodeURIComponent('标签')}`,
    200,
  )
  assert.equal(shortWordHit.items.length, 1)
  assert.equal(shortWordHit.items[0]?.id, first.inserted[0]?.id)
  assert.equal('revisionSignal' in shortWordHit.items[0]!, false)
  assert.equal('ticketKeys' in shortWordHit.items[0]!, false)

  const twoShortWordsHit = await app.api<AmbientFragmentListPayload>(
    `/connectors/search?q=${encodeURIComponent('小墨 暂缓')}`,
    200,
  )
  assert.equal(twoShortWordsHit.items.length, 1)

  const trigramHit = await app.api<AmbientFragmentListPayload>(
    `/connectors/search?q=${encodeURIComponent('离线同步')}`,
    200,
  )
  assert.equal(trigramHit.items.length, 1)

  // Rolling eviction at maxFragments = 50
  const batch = Array.from({ length: 55 }, (_, index) => ({
    source: 'slack',
    sender: '测试机器人',
    threadId: 'slack:reconciliation',
    timestamp: new Date(Date.parse('2026-11-24T02:00:00.000Z') + (index + 1) * 1_000).toISOString(),
    content: `批量冷索引压测片段 #${String(index + 1).padStart(3, '0')} 笔记归档批次`,
  }))
  const rolled = await app.daemon.runtime.runPromise(app.store.write((tx) => ingestAmbientFragmentsInTx(tx, batch, 50)))
  assert.equal(rolled.evictedCount, 6)

  const statusAfterCap = await app.coldIndex()
  assert.equal(statusAfterCap.totalFragments, 50)

  // The earliest fragment (01:10:00Z) and #001..#005 should have been cleanly evicted from both table & FTS5!
  const evictedSearch = await app.api<AmbientFragmentListPayload>(
    `/connectors/search?q=${encodeURIComponent('离线同步')}`,
    200,
  )
  assert.equal(evictedSearch.items.length, 0)

  const newestSearch = await app.api<AmbientFragmentListPayload>(
    `/connectors/search?q=${encodeURIComponent('#055')}`,
    200,
  )
  assert.equal(newestSearch.items.length, 1)
})

test('Slack and Jira sync incrementally, secrets stay redacted and preserved, and a resolved Jira issue leaves the open snapshot', async (context) => {
  let slackMessages = [
    {
      ts: '1763943000.000100',
      username: 'Sarah',
      text: 'DEMO-99 笔记配色方案已对齐',
    },
  ]

  let jiraIssueStatus = 'In Progress'
  let jiraCategoryKey = 'indeterminate'
  const jiraComments = [
    {
      id: 'c-1',
      author: { displayName: 'Demo Editor' },
      updated: '2026-11-24T01:05:00.000Z',
      body: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: '注意核对标签排序的字母顺序' }],
          },
        ],
      },
    },
  ]

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.includes('slack.example.test/conversations.list')) {
      return Response.json({ ok: true, channels: [{ id: 'C01DEMO', name: 'demo-sync' }] })
    }
    if (url.includes('slack.example.test/conversations.history')) {
      return Response.json({ ok: true, messages: slackMessages })
    }
    if (url.includes('jira.example.test/rest/api/3/search/jql')) {
      return Response.json({
        issues: [
          {
            key: 'DEMO-101',
            fields: {
              summary: '调整笔记标签排序',
              status: { name: jiraIssueStatus, statusCategory: { key: jiraCategoryKey } },
              priority: { name: 'High' },
              assignee: { displayName: 'Casey' },
              reporter: { displayName: 'Demo Owner' },
              updated: '2026-11-24T01:00:00.000Z',
              description: {
                type: 'doc',
                content: [
                  {
                    type: 'paragraph',
                    content: [{ type: 'text', text: '支持笔记分类与标签导出。' }],
                  },
                ],
              },
              comment: { comments: jiraComments },
            },
          },
          {
            key: 'DEMO-102',
            fields: {
              summary: '补充后台归档日志索引',
              status: { name: 'To Do', statusCategory: { key: 'new' } },
              priority: { name: 'Low' },
              assignee: { displayName: 'Casey' },
              reporter: { displayName: 'Demo Tester' },
              updated: '2026-11-23T18:00:00.000Z',
              description: '常规维护项',
              comment: { comments: [] },
            },
          },
        ],
      })
    }
    return Response.json({ error: `Unhandled mock URL: ${url}` }, { status: 404 })
  }

  const harness = await createSa604Harness(context, {
    fetchImpl: mockFetch,
  })

  const app = await harness.boot()
  assert.deepEqual(await app.coldIndex(), { maxFragments: 5000, totalFragments: 0, countsBySource: {}, latestBySource: {} })
  assert.deepEqual(await app.api('/v2/connectors', 200), { items: [] })
  assert.deepEqual(await app.api('/sensors', 200), { items: [], maxFragments: 5000 })

  const slack = await app.patchConnector('slack', { enabled: true, config: {
    endpointUrl: 'http://slack.example.test', token: 'fixture-secret-token',
  } })
  const jira = await app.patchConnector('jira', { enabled: true, config: {
    baseUrl: 'http://jira.example.test', email: 'casey@example.com', apiToken: 'fixture-jira',
  } })
  await app.patchSensor('slack-mentions', { enabled: true, config: { channelAllowlist: ['#demo-sync'] } })
  await app.patchSensor('jira-assigned', { enabled: true, config: { projectAllowlist: ['demo'] } })
  assert.equal(slack.config.config.token, REDACTED_SECRET_PLACEHOLDER)
  assert.equal(slack.config.hasSecrets?.token, true)
  assert.equal(jira.config.config.apiToken, REDACTED_SECRET_PLACEHOLDER)
  assert.equal(jira.config.hasSecrets?.apiToken, true)
  await app.setCapacity(10, 400)

  // Echoing the placeholder back keeps the stored credentials intact.
  const echoedSlack = await app.patchConnector('slack', { config: { token: REDACTED_SECRET_PLACEHOLDER } })
  const echoedJira = await app.patchConnector('jira', { config: { apiToken: REDACTED_SECRET_PLACEHOLDER } })
  assert.deepEqual(echoedSlack.config.config, slack.config.config)
  assert.deepEqual(echoedJira.config.config, jira.config.config)
  const registryPath = connectorRegistryFilePath(app.stateDir)
  assert.equal((await stat(registryPath)).mode & 0o777, 0o600)
  const storedRegistry = JSON.parse(await readFile(registryPath, 'utf8')) as {
    connectors: {
      slack?: { config: { token: string | null } }
      jira?: { config: { apiToken: string | null } }
    }
  }
  assert.deepEqual(
    [storedRegistry.connectors.slack?.config.token, storedRegistry.connectors.jira?.config.apiToken],
    ['fixture-secret-token', 'fixture-jira'],
  )

  assert.equal((await app.runSensor('slack-mentions')).insertedCount, 1)
  const jiraFirst = await app.runSensor('jira-assigned')
  assert.equal(jiraFirst.error, null)
  assert.equal(jiraFirst.insertedCount, 3) // DEMO-101 issue + comment + DEMO-102 issue
  assert.equal((await app.coldIndex()).totalFragments, 4)

  // Re-syncing Slack with one new message only ingests that message.
  slackMessages = [
    ...slackMessages,
    {
      ts: '1763943600.000200',
      username: 'Alex',
      text: 'DEMO-99 同步监控面板已就绪',
    },
  ]
  assert.equal((await app.runSensor('slack-mentions')).insertedCount, 1)
  assert.equal((await app.runSensor('jira-assigned')).insertedCount, 0)

  const search = (query: string) => app.api<AmbientFragmentListPayload>(`/connectors/search?${query}`, 200)
  const allTicketHits = await search(`q=${encodeURIComponent('DEMO-101')}`)
  assert.deepEqual(
    Object.fromEntries(['slack', 'jira'].map((source) => [source, allTicketHits.items.filter((item) => item.source === source).length])),
    { slack: 0, jira: 2 },
  )
  const jiraOnly = await search(`q=${encodeURIComponent('标签排序')}&source=jira&limit=1`)
  assert.deepEqual(jiraOnly.items.map(({ source }) => source), ['jira'])
  assert.equal((await search(`q=${encodeURIComponent('同步监控')}&source=slack`)).items[0]?.sender, 'Alex')
  assert.deepEqual((await search('q=DEMO&source=wechat')).items, [])
  await app.api('/connectors/search?q=DEMO&source=INVALID%20SOURCE', 400)
  await app.api('/connectors/search?q=DEMO&limit=0', 400)
  const synced = Schema.decodeUnknownSync(ColdIndexSnapshot)(await app.coldIndex())
  assert.deepEqual(synced.countsBySource, { slack: 2, jira: 3 })
  assert.equal(synced.totalFragments, 5)
  assert.equal('openJiraIssueCount' in synced, false)
  const sensors = await app.api<SensorsListPayload>('/sensors', 200)
  assert.ok(sensors.items.every(({ config, lastSuccessAt, baselineEstablished }) =>
    config.enabled && lastSuccessAt !== null && baselineEstablished))

  jiraIssueStatus = 'Done'
  jiraCategoryKey = 'done'
  const resolvedSync = await app.runSensor('jira-assigned')
  assert.equal(resolvedSync.changeCount, 1, 'Transitioning DEMO-101 to Done after baseline emits a single folded change')

  const cleared = await app.patchConnector('slack', { config: { token: null } })
  assert.deepEqual([cleared.config.config.token, cleared.config.hasSecrets?.token], [null, false])
})

test('natural unspaced Chinese recall and immediate maxFragments eviction', async (context) => {
  const harness = await createSa604Harness(context)
  const app = await harness.boot()

  await app.setCapacity(100)

  await app.daemon.runtime.runPromise(app.store.write((tx) => ingestAmbientFragmentsInTx(tx, [
    {
      source: 'slack',
      sender: '小墨',
      threadId: 'slack:C01NOTES',
      threadTitle: '#demo-notes',
      timestamp: '2026-11-24T01:40:00.000Z',
      content: '笔记模块的标签字段先暂缓，本迭代只保留原排序逻辑',
    },
    {
      source: 'jira',
      sender: 'Jira',
      threadId: 'jira:AUDIT-1',
      timestamp: '2026-11-24T01:45:00.000Z',
      content: '后台审计导出表的字段命名保持不变',
    },
  ], 100)))

  // 1. An unspaced natural Chinese sentence without any ticket key still recalls the cold index precisely.
  const naturalSearch = await app.api<AmbientFragmentListPayload>(
    `/connectors/search?q=${encodeURIComponent('帮我立项推进群里说的笔记标签字段调整 @demo-notes')}`,
    200,
  )
  assert.ok(naturalSearch.items.length >= 1, 'Natural unspaced Chinese sentence without ticket key must recall cold index')
  assert.match(naturalSearch.items[0]!.content, /笔记模块的标签字段先暂缓/)
  assert.equal(
    naturalSearch.items.some((item) => item.content.includes('后台审计导出表')),
    false,
    'Single accidental bigram overlap ("字段") must not pollute recall results',
  )

  // 2. Lowering maxFragments evicts the overflow immediately.
  const batch = Array.from({ length: 56 }, (_, index) => ({
    source: 'custom:repo',
    sender: 'GitHub',
    threadId: 'github:acme/app',
    timestamp: new Date(Date.parse('2026-11-24T03:00:00.000Z') + (index + 1) * 1_000).toISOString(),
    content: `配置缩容淘汰测试片段 #${index + 1}`,
  }))
  await app.daemon.runtime.runPromise(app.store.write((tx) => ingestAmbientFragmentsInTx(tx, batch, 100)))
  const beforeShrink = await app.coldIndex()
  assert.equal(beforeShrink.totalFragments, 58)
  assert.deepEqual(beforeShrink.countsBySource, { slack: 1, jira: 1, 'custom:repo': 56 })

  const afterShrink = await app.setCapacity(50)
  assert.equal(afterShrink.totalFragments, 50, 'Lowering maxFragments must immediately evict overflow rows')
  assert.deepEqual(afterShrink.countsBySource, { 'custom:repo': 50 })
})
