import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { SourceId } from '@damiao/contracts'
import { Effect, Exit, Layer, Scope } from 'effect'
import { AmbientContextService } from '../src/contexts/connectors/domain.js'
import { createMcpConnectorRegistration } from '../src/contexts/connectors/mcp-pool.js'
import { readSensorConfigFile, writeSensorConfigFile } from '../src/contexts/connectors/sensor-runtime.js'
import { postOriginReply, postUserMessage } from '../src/contexts/conversation/infra.js'
import { readProgress } from '../src/contexts/proactive/checkpoint.js'
import { readSnapshot, type Candidate } from '../src/contexts/proactive/context.js'
import type { DecisionPlan, DecisionPort, TextModel } from '../src/contexts/proactive/decision.js'
import { gate, logicalDay } from '../src/contexts/proactive/gate.js'
import { beginRun } from '../src/contexts/proactive/ledger.js'
import { createProactivePresence } from '../src/contexts/proactive/presence.js'
import { authorizedFeeds, changed, ProactiveService } from '../src/contexts/proactive/service.js'
import { commitSpeech } from '../src/contexts/proactive/speech.js'
import { makeProactiveWorker, type ProactiveWorkerOptions } from '../src/contexts/proactive/worker.js'
import { SqliteStore, type Connection, type WriteTransaction } from '../src/platform/sqlite-store.js'
import { CommandRunner } from '../src/platform/command-runner.js'
import { DaemonConfig } from '../src/platform/config.js'
import { startTestDaemon } from './fixtures/start-daemon.js'

const MINUTE = 60_000
const DAY = 86_400_000
const source = SourceId.make('fixture-wire')
const quiet: DecisionPlan = { coveredIds: [], updates: [], speakCandidate: null }
const proposal = (id: string, urgency: 'quiet' | 'ring' = 'quiet', assertion: 'historical' | 'current' = 'historical') =>
  ({ ...quiet, speakCandidate: { id, urgency, assertion, evidenceIds: [id] } })

async function eventually(predicate: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 250; i++) {
    if (await predicate()) return
    await pause(8)
  }
  assert.fail('Timed out waiting for proactive worker')
}

async function fixture(t: TestContext, overrides: Partial<ProactiveWorkerOptions> = {}, runInServer = false,
  daemonOptions: Pick<NonNullable<Parameters<typeof startTestDaemon>[0]>, 'connectors' | 'commandRunner'> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-proactive-replay-'))
  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  let ms = Date.now()
  const now = () => new Date(ms)
  let scope = Scope.makeUnsafe()
  const app = await startTestDaemon({
    port: 0, proactiveClock: now, ...(runInServer ? { proactiveWorker: { now, ...overrides } } : {}), ...daemonOptions,
  }).finally(() => {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  })
  t.after(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    await app.stop()
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  })
  const store = app.runtime.runSync(SqliteStore)
  const state = app.runtime.runSync(ProactiveService)
  const ambient = app.runtime.runSync(AmbientContextService)
  const operate = app.runtime.runPromise.bind(app.runtime)
  const read = <A>(f: (db: Connection) => A) => operate(store.read(f))
  const write = <A>(f: (tx: WriteTransaction) => A) => operate(store.write(f))
  ambient.sensorRuntime.register({ id: source, name: 'Fixture', description: 'Offline', mode: 'pull',
    connectorId: null, configSchema: [], poll: async () => ({ events: [], nextCursor: {}, baselineEstablished: true }) })
  await operate(ambient.updateSensor(source, { enabled: true }))
  const presence = createProactivePresence()
  const releaseStream = presence.openStream()
  t.after(releaseStream)
  const recorded: { shared: unknown; groups: readonly Candidate[] }[] = []
  const synced: string[] = []
  let activeTurns = 0
  let decide: DecisionPort['decide'] = async (_shared, groups) => groups[0] ? proposal(groups[0].id) : quiet
  let draft: TextModel['generate'] = async (input, _max, _signal, record) => {
    record({ input: 20, output: 20, microUsd: 1 })
    const data = JSON.parse(input.split('\n').at(-1)!)
    return JSON.stringify({ kind: 'say', text: `${data.anchor} wrote: "${data.evidence}"`, claimIds: [data.id] })
  }
  const worker = makeProactiveWorker({
    store, ambient, directory, project: state.project, presence, activeTurns: () => activeTurns, hasStreams: presence.hasStreams,
    syncPi: async (message) => { synced.push(message.id); return true }, soul: async () => 'Fixture persona',
  }, {
    now, sleep: (duration) => Effect.sleep(Math.max(1, Math.min(8, duration))), debounceMs: 30, maxDebounceMs: 120,
    patrolMs: 2 * DAY, retryMs: [60_000, 300_000, 1_200_000], jitter: () => 0.5,
    select: async () => ({ id: 'gemini', decide: (shared, groups, account, signal) => {
      recorded.push({ shared, groups: groups as readonly Candidate[] })
      return decide(shared, groups, account, signal)
    } }),
    prepareMain: async () => ({ estimate: (_input, output) => ({ input: 100, output, microUsd: 10 }),
      generate: (...args) => draft(...args) }),
    ...overrides,
  })
  const addFeed = (id: string, content: string, channel: string, age = 0, baseline = false, meta?: object) => write((tx) => {
    const at = new Date(ms - age).toISOString()
    const { lastInsertRowid } = tx.db.prepare(`INSERT INTO ambient_fragments
      (id,source,thread_id,sender,timestamp,content,content_hash,search_text,ingested_at,expires_at,baseline,sensor_id,metadata_json)
      VALUES (?, ?, ?, 'release-bot', ?,?,?,?,?,?,?,?,?)`).run(id, meta ? 'github' : 'fixture', channel, at, content, id, content, at,
        new Date(ms - age + 2 * DAY).toISOString(), Number(baseline), source, JSON.stringify(meta ?? {}))
    if (!baseline) tx.db.prepare('UPDATE proactive_checkpoint SET feed_seq = ? WHERE id = 1').run(lastInsertRowid)
    tx.appendEvent({ type: 'connectors.synced', entityId: source, version: 1, summary: { feedDelta: !baseline } })
  })
  const runs = () => read((db) => db.prepare<[], { status: string; reason: string | null }>(
    'SELECT status, reason FROM decision_runs ORDER BY rowid').all())
  const progress = () => read(readProgress)
  const snapshot = async () => {
    const auth = await operate(authorizedFeeds(ambient))
    return read((db) => readSnapshot(db, now(), auth))
  }
  return {
    now, advance: (delta: number) => { ms += delta }, start: () => operate(worker.start().pipe(Scope.provide(scope))),
    stop: async () => { await Effect.runPromise(Scope.close(scope, Exit.void)); scope = Scope.makeUnsafe() },
    setNoon: () => { ms = new Date(ms).setHours(12, 0, 0, 0) },
    setActiveTurns: (count: number) => { activeTurns = count },
    setDecision: (value: DecisionPort['decide']) => { decide = value }, setDraft: (value: TextModel['generate']) => { draft = value },
    state, operate, addFeed, presence, read, write, runs, progress, recorded, synced, app, directory, ambient,
    wake: async () => { await eventually(async () => (await progress()).wakeAt !== null); ms += 200 },
    expectWake: (at: number) => eventually(async () => (await progress()).wakeAt === new Date(at).toISOString()),
    hold: () => read((db) => gate(db, now(), { presence, activeTurns: () => activeTurns })),
    seedDelivery: async (ago: number, mode: 'quiet' | 'ring', subject = 'other-subject') => {
      const snap = await snapshot()
      return write((tx) => {
        const time = new Date(ms - ago)
        const { message } = commitSpeech(tx, time, beginRun(tx.db, time, snap, 'main'), {
          candidate: { id: 'previous', subject, intentKey: 'notice', materialKey: 'previous', summary: '', text: '' },
          mode, proof: { key: 'proof', text: '', until: ms + DAY }, text: 'Previous fixture message', report: false,
        }, () => {}, [])
        tx.db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(time.toISOString(), message.id)
        return message.id
      })
    },
    sent: () => read((db) => db.prepare<[], { content: string; synced: string | null }>(
      'SELECT content, pi_synced_at AS synced FROM deliveries JOIN messages ON messages.id = deliveries.message_id').all()),
    snapshot,
  }
}

test('PR #2386 at +6s waits out main protection, then a different repo with the same number is delivered', async (t) => {
  const f = await fixture(t)
  await f.write((tx) => {
    const message = postUserMessage(tx, 'Review red/repo#2386')
    postOriginReply(tx, message, 'Review delivered for red/repo#2386', [])
    tx.db.prepare('UPDATE messages SET created_at = ?').run(f.now().toISOString())
  })
  f.advance(6000)
  await f.addFeed('red', 'The submitted review', 'red/repo#2386')
  await f.addFeed('blue', 'Use the blue release channel', 'blue/repo#2386')
  f.setDecision(async (shared, groups) => {
    assert.match(JSON.stringify(shared), /Review delivered for red\/repo#2386/)
    const red = groups.find(({ summary }) => summary.includes('red/repo#2386'))!
    const blue = groups.find(({ summary }) => summary.includes('blue/repo#2386'))!
    return { ...proposal(blue.id), coveredIds: [red.id] }
  })
  await f.start()
  const expected = new Date(f.now().getTime() + 114_000).toISOString()
  await f.wake()
  await eventually(async () => (await f.progress()).wakeAt === expected)
  assert.equal(f.recorded.length, 0)
  f.advance(114_000)
  await eventually(async () => (await f.sent())[0]?.synced != null)
  assert.match((await f.sent())[0]!.content, /blue\/repo#2386/)
  assert.equal(f.synced.length, 1)
  assert.equal((await f.snapshot()).groups.length, 0)
  await f.addFeed('blue-rename', ' Use the blue release channel ', 'blue/repo#2386', 0, true)
  assert.equal((await f.snapshot()).groups.length, 0)
  await f.addFeed('blue-failed', 'Blue release checks failed', 'blue/repo#2386', 0, true)
  assert.equal((await f.snapshot()).groups[0]?.feed?.id, 'blue-failed')
})

for (const trigger of ['focus', 'facts'] as const) {
  test(`after unmute, ${trigger} can recall yesterday's baseline with zero new Feed`, async (t) => {
    const f = await fixture(t)
    await f.operate(f.state.updatePreferences({ muted: true }))
    await f.start()
    await f.addFeed('yesterday', 'Only green certificates are accepted', 'release', DAY, true)
    await f.addFeed('newer-baseline', 'No other news', 'release', 0, true)
    f.setDecision(async (_shared, groups) => proposal(groups.find((group) => group.text.includes('green certificates'))!.id))
    await pause(35)
    assert.equal(f.recorded.length, 0)
    await f.operate(f.state.updatePreferences({ muted: false }))
    if (trigger === 'focus') await f.operate(f.state.setFocus({ label: 'Green release' }))
    else await f.operate(f.state.upsertFact({ factKey: 'release', summary: 'Release moved to today', impact: 'global' }))
    await f.wake()
    await eventually(async () => (await f.sent()).length === 1)
    assert.equal((await f.progress()).consumed.feedSeq, 0)
    assert.match((await f.sent())[0]!.content, /Only green certificates/)
  })
}

test('a concurrent facts revision invalidates the run without consuming the newer vector', async (t) => {
  const f = await fixture(t)
  await f.start()
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  f.setDecision(async (_shared, groups) => { await wait; return proposal(groups[0]!.id) })
  await f.addFeed('release', 'Update the rollout checklist', 'release')
  await f.wake()
  await eventually(() => f.recorded.length === 1)
  await f.operate(f.state.upsertFact({ factKey: 'release', summary: 'Delay rollout', impact: 'global' }))
  release()
  await eventually(async () => (await f.runs()).at(-1)?.reason === 'stale_snapshot')
  const progress = await f.progress()
  assert.equal(progress.consumed.factsRev, 0)
  assert.equal(progress.vector.factsRev, 1)
  assert.deepEqual(await f.sent(), [])
  f.advance(1000)
  await eventually(async () => (await f.sent()).length === 1)
  assert.equal((await f.progress()).consumed.factsRev, 1)
})

for (const interruption of ['composing', 'mainSeq'] as const) {
  test(`${interruption} changes during generation withdraw speech and set the next wake`, async (t) => {
    const f = await fixture(t)
    await f.start()
    let injected = false
    f.setDraft(async (prompt) => {
      if (!injected) {
        injected = true
        if (interruption === 'composing') f.presence.report({ windowId: 'w1', seq: 1, composing: true, interacted: true }, f.now().getTime())
        else await f.write((tx) => {
          const message = postUserMessage(tx, 'What is the status?')
          postOriginReply(tx, message, 'The planned release is still going ahead.', [])
          tx.db.prepare('UPDATE messages SET created_at = ?').run(f.now().toISOString())
        })
      }
      const data = JSON.parse(prompt.split('\n').at(-1)!)
      return JSON.stringify({ kind: 'say', text: `${data.anchor} wrote: "${data.evidence}"`, claimIds: [data.id] })
    })
    await f.addFeed('notice', 'Bring a release certificate', 'rollout')
    await f.wake()
    const ms = interruption === 'composing' ? 15_000 : 120_000
    await eventually(async () => (await f.progress()).wakeAt === new Date(f.now().getTime() + ms).toISOString())
    assert.equal((await f.runs()).at(-1)?.reason, 'busy')
    assert.deepEqual(await f.sent(), [])
    f.advance(ms)
    await eventually(async () => (await f.sent()).length === 1)
  })
}

test('muting blocks verified ring/report; resume does not dispatch until a normal patrol and keeps all candidates', async (t) => {
  let verifications = 0
  const f = await fixture(t, { allowRing: true, patrolMs: 2_000,
    verify: async (item, purpose) => {
      assert.equal(purpose, 'report')
      verifications++
      return { status: 'resolved', subject: item.subject, intentKey: item.intentKey, materialKey: item.materialKey,
        authoritative: true, canProveCompletion: true, proof: 'Release was signed.', validUntil: new Date(Date.now() + DAY).toISOString() }
    } })
  const dueAt = new Date(f.now().getTime() + DAY).toISOString()
  const todo = await f.operate(f.state.createTodo({ title: 'Sign the release', reportRequired: true, dueAt }))
  const fact = await f.operate(f.state.upsertFact({ factKey: 'rollout', summary: 'Use the release signing key', impact: 'global' }))
  await f.write(({ db }) => { db.prepare("UPDATE todos SET completion = 'verified' WHERE id = ?").run(todo.id) })
  await f.addFeed('old', 'Do not replay after unmute', 'rollout')
  f.setDecision(async (_shared, groups) => proposal((groups as readonly Candidate[]).find((item) => item.todo?.id === todo.id)!.id, 'ring', 'current'))
  f.setDraft(async (input) => {
    const { id } = JSON.parse(input.split('\n').at(-1)!)
    await f.operate(f.state.updatePreferences({ muted: true }))
    return JSON.stringify({ kind: 'say', text: 'Release was signed.', claimIds: [id] })
  })
  await f.start()
  await f.wake()
  await eventually(async () => (await f.runs()).at(-1)?.reason === 'muted')
  assert.equal(verifications, 1)
  assert.equal((await f.operate(f.state.state())).todos[0]?.state, 'open')
  await f.addFeed('muted', 'A different notice during mute', 'signing')
  f.setDecision(async () => quiet)
  await f.operate(f.state.updatePreferences({ muted: false }))
  const resume = await f.progress()
  assert.deepEqual(resume.consumed, resume.vector)
  f.advance(800)
  await pause(35)
  assert.equal(f.recorded.length, 1)
  assert.deepEqual(await f.sent(), [])
  f.advance(2000)
  await eventually(async () => (await f.runs()).at(-1)?.reason === 'no_candidate')
  const groups = f.recorded[1]!.groups
  assert.deepEqual(groups.flatMap(({ feed }) => feed ? [feed.id] : []).sort(), ['muted', 'old'])
  assert.ok(groups.some((item) => item.todo?.id === todo.id && item.todo.dueAt === dueAt && item.todo.reportRequired))
  assert.ok(groups.some((item) => item.fact?.id === fact.id))
})

test('a report-required Todo stays open when no strong verifier exists', async (t) => {
  const f = await fixture(t)
  const todo = await f.operate(f.state.createTodo({ title: 'Verify the release', reportRequired: true }))
  await f.write(({ db }) => { db.prepare("UPDATE todos SET completion = 'verified' WHERE id = ?").run(todo.id) })
  f.setDecision(async (_shared, groups) => {
    const id = groups[0]!.id
    return { ...proposal(id, 'quiet', 'current'), updates: [{ id, action: 'check_done', evidenceIds: [id] }] }
  })
  await f.start()
  await f.wake()
  await eventually(async () => (await f.runs()).at(-1)?.reason === 'unsupported')
  assert.equal((await f.operate(f.state.state())).todos[0]?.state, 'open')
  assert.deepEqual(await f.sent(), [])
})

const ticketSource = SourceId.make('acme-tickets')
const ticketSensor = SourceId.make('acme-ticket-pull')
type Replay = Awaited<ReturnType<typeof fixture>>
const ticketNotice = 'Ticket AC-7 is awaiting deployment.'
const verifiedTicket = 'Ticket AC-7 has a pending deployment.'

async function ticketFixture(f: Replay, { mcp = false, historical = false } = {}) {
  const connectorId = mcp ? SourceId.make('mcp:acme-tickets') : ticketSource
  await Promise.all(['connectors', 'sensors'].map((name) => mkdir(join(f.directory, name), { recursive: true })))
  const resultPath = join(f.directory, 'connectors', 'fixture-result.json')
  const setProof = (status: string, revision = 'r1', proof = verifiedTicket) =>
    writeFile(resultPath, JSON.stringify({ status, revision, proof }))
  const toolCalls: unknown[] = []
  let toolDelay: Promise<void> | undefined
  if (mcp) {
    f.ambient.connectorRegistry.register({ id: connectorId, name: 'Acme', description: 'MCP tickets', kind: 'mcp',
      tools: [{ name: 'read_ticket', description: 'Read one ticket', readOnly: true }],
      callTool: async (name, args) => {
        toolCalls.push({ name, args })
        await toolDelay
        return { structuredContent: { status: 'confirmed', objectKey: 'AC-7', revision: 'r1', proof: verifiedTicket } }
      } })
  } else {
    await writeFile(join(f.directory, 'connectors', 'acme.mjs'), `
      import { readFile } from 'node:fs/promises'
      export default {
        id: 'acme-tickets', kind: 'local-plugin', name: 'Acme', description: 'Fixture tickets', configSchema: [],
        probe() { throw new Error('Verification must not call probe') },
        readOnlyNativeMethods: ['ticket'],
        createReadOnlyClient() {
          return { async ticket(id, signal) {
            if (id !== 'AC-7') throw new Error('Unexpected ticket')
            return JSON.parse(await readFile(new URL('./fixture-result.json', import.meta.url), { signal, encoding: 'utf8' }))
          } }
        },
        verification: {
          locatorKinds: ['ticket'], canProveCompletion: true,
          parseLocator(locator) {
            return this.locatorKinds.includes(locator.kind) && locator.version === 1 && locator.args.id === 'AC-7' ? locator : null
          },
          async verify(target, client, signal) {
            if (!this.canProveCompletion || target.objectKey !== 'AC-7') return { status: 'unknown' }
            return client.native.ticket(target.locator.args.id, signal)
          }
        }
      }
    `)
  }
  const observationPath = join(f.directory, 'sensors', 'fixture-observation.json')
  const setObservation = (revision: string, materialKey = 'pending') => writeFile(observationPath, JSON.stringify(historical ? {} : {
    observation: { objectKey: 'AC-7', materialKey, revision, locator: { kind: mcp ? 'mcp' : 'ticket', version: 1, args: { id: 'AC-7' } } },
  }))
  await setObservation('r1')
  await writeFile(join(f.directory, 'sensors', 'acme.mjs'), `
    import { readFile } from 'node:fs/promises'
    export default {
      id: 'acme-ticket-pull', connectorId: ${JSON.stringify(connectorId)}, name: 'Acme tickets',
      description: 'Ticket sensor', mode: 'pull', configSchema: [],
      async poll({ now, signal }) {
        return { baselineEstablished: true, nextCursor: {}, events: [], fragments: [{
          source: 'acme-tickets', threadId: 'AC-7', sender: 'Acme', timestamp: now.toISOString(),
          content: ${JSON.stringify(ticketNotice)},
          metadata: JSON.parse(await readFile(new URL('./fixture-observation.json', import.meta.url), { signal, encoding: 'utf8' })),
        }] }
      }
    }
  `)
  await setProof('confirmed')
  await f.operate(f.ambient.reloadUserPlugins())
  if (mcp) await f.ambient.connectorRegistry.updateConfig(connectorId, { enabled: true })
  else await f.operate(f.ambient.updateConnectorV2(connectorId, { enabled: true }))
  await f.operate(f.ambient.updateSensor(ticketSensor, { enabled: true }))
  assert.equal((await f.operate(f.ambient.runSensor(ticketSensor))).insertedCount, 1)
  f.advance(1000)
  const feedId = (await f.operate(f.state.feeds({ limit: 1 }))).feeds[0]!.id
  return { setProof, setObservation, feedId, connectorId, toolCalls, delayTool: (promise: Promise<void>) => { toolDelay = promise } }
}

test('verified speech accepts a standalone Chinese claim without whitespace between sentences', async (t) => {
  const f = await fixture(t)
  const { setProof } = await ticketFixture(f)
  await setProof('confirmed', 'r1', 'AC-7 正在部署。AC-7 仍在等待复核。')
  f.setDraft(async (prompt) => {
    const { id } = JSON.parse(prompt.split('\n').at(-1)!)
    return JSON.stringify({ kind: 'say', text: 'AC-7 仍在等待复核。', claimIds: [id] })
  })
  await f.operate(f.state.setFocus({ label: 'Check deployment' }))
  await f.start()
  await f.wake()
  await eventually(async () => (await f.sent())[0]?.content === 'AC-7 仍在等待复核。')
})

for (const scenario of ['github-open', 'github-report', 'jira-open'] as const) {
  test(`real preset ${scenario} sends a safe verified claim through the worker`, async (t) => {
    const timestamp = new Date(Date.now() - 1000).toISOString()
    const title = '升级<Dialog>\u0000 https://fixture.example/secret 标签 ]( [文档](https://fixture.example/docs) 。' + '摘要'.repeat(250)
    let prState = 'OPEN'
    let githubReads = 0
    let jiraReads = 0
    const pr = () => ({
      number: 5, title, url: 'https://github.com/owner/allowed/pull/5', updatedAt: timestamp, state: prState,
      isDraft: false, reviewDecision: 'REVIEW_REQUIRED', reviewRequests: {
        nodes: [{ requestedReviewer: { login: 'reviewer-one' } }],
      },
      commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    })
    const issue = {
      key: 'ABC-7', fields: { summary: title, updated: timestamp, status: { name: '进行中', statusCategory: { key: 'indeterminate' } },
        priority: { name: 'High' }, assignee: { displayName: '维护者 <Team> https://fixture.example/team' }, duedate: '2027-01-03' },
    }
    const f = await fixture(t, {}, false, {
      commandRunner: Layer.succeed(CommandRunner, { run: ({ command, args }) => Effect.sync(() => {
        assert.equal(command, 'gh')
        let payload: unknown
        if (args[0] === 'pr' && args.includes('merged')) payload = []
        else if (args.includes('number=5')) {
          githubReads++
          payload = { data: { repository: { pullRequest: pr() } } }
        } else if (args.some((arg) => arg.includes('refs(refPrefix'))) {
          payload = { data: { repository: { refs: { nodes: [] } } } }
        } else {
          assert.ok(args.some((arg) => arg.includes('pullRequests(')))
          payload = [{ data: { repository: { pullRequests: { nodes: [pr()] } } } }]
        }
        return { stdout: JSON.stringify(payload), stderr: '' }
      }) }),
      connectors: { autoPoll: false, findGhExecutable: () => '/fixture/gh', fetchImpl: async (input) => {
        const path = new URL(String(input)).pathname
        if (path === '/rest/api/3/issue/ABC-7') {
          jiraReads++
          return Response.json(issue)
        }
        assert.equal(path, '/rest/api/3/search/jql')
        return Response.json({ issues: [issue], isLast: true })
      } },
    })
    const jira = scenario === 'jira-open'
    const sensor = jira ? 'jira-assigned' : 'github-prs'
    if (jira) {
      await f.operate(f.ambient.updateConnectorV2('jira', { enabled: true, config: { baseUrl: 'https://jira.example.test' } }))
      await f.operate(f.ambient.updateSensor(sensor, { enabled: true }))
    } else {
      await f.operate(f.ambient.updateConnectorV2('github', { enabled: true }))
      await f.operate(f.ambient.updateSensor(sensor, { enabled: true, config: { repositories: ['owner/allowed'] } }))
    }
    const pulled = await f.operate(f.ambient.runSensor(sensor))
    assert.equal(pulled.error, null)
    assert.equal(pulled.insertedCount, 1)
    f.advance(1000)
    const feed = (await f.operate(f.state.feeds({ limit: 1 }))).feeds[0]!
    const todo = scenario === 'github-report' ? await f.operate(f.state.createTodo({
      title: 'Report PR #5 merge', completionCondition: 'PR is merged', completionFeedId: feed.id, reportRequired: true,
    })) : undefined
    if (todo) prState = 'MERGED'
    f.setDecision(async (_shared, groups) => {
      const item = (groups as readonly Candidate[]).find((candidate) => todo ? candidate.todo?.id === todo.id : candidate.feed?.id === feed.id)
      return proposal(item!.id, 'quiet', 'current')
    })
    let proof = ''
    f.setDraft(async (prompt) => {
      const { id, evidence, anchor } = JSON.parse(prompt.split('\n').at(-1)!)
      assert.equal(anchor, undefined)
      proof = evidence
      return JSON.stringify({ kind: 'say', text: proof.split('\n')[0], claimIds: [id] })
    })
    await f.operate(f.state.setFocus({ label: 'Check delivery status' }))
    await f.start()
    await f.wake()
    await eventually(async () => (await f.runs()).some(({ status }) => status !== 'running'))
    assert.equal((await f.runs()).at(-1)?.status, 'sent', JSON.stringify(await f.runs()))
    assert.equal(jira ? jiraReads : githubReads, 1)
    assert.doesNotMatch(proof, /[<>\u0000]|https?:\/\/|\]\s*(?:\(|\[)/i)
    const content = (await f.sent())[0]!.content
    assert.ok(content.length <= 420)
    assert.match(content, /升级Dialog 标签 文档/)
    if (jira) {
      assert.match(content, /^ABC-7.*当前状态：进行中/)
      assert.match(proof, /\nABC-7 截止：2027-01-03。$/)
    } else if (!todo) {
      assert.match(content, /^owner\/allowed#5.*仍开放/)
      assert.match(proof, /\nowner\/allowed#5 待评审人：reviewer-one。$/)
    } else {
      assert.match(content, /^owner\/allowed#5.*已合并。$/)
      assert.deepEqual(await f.read((db) => db.prepare(`SELECT t.state, t.undo_until AS undoUntil, m.content, d.verified_at AS verifiedAt
        FROM todos t JOIN deliveries d ON d.todo_id = t.id JOIN messages m ON m.id = d.message_id WHERE t.id = ?`).get(todo.id)),
      { state: 'done', undoUntil: new Date(f.now().getTime() + 7 * DAY).toISOString(), content, verifiedAt: f.now().toISOString() })
    }
  })
}

for (const status of ['confirmed', 'changed', 'withdrawn', 'unknown', 'resolved', 'stale-revision'] as const) {
  test(`installed acme-tickets ${status}: only fresh confirmed state may speak`, async (t) => {
    const f = await fixture(t)
    const { setProof, feedId } = await ticketFixture(f)
    await setProof(status === 'stale-revision' ? 'confirmed' : status, status === 'stale-revision' ? 'r2' : 'r1')
    f.setDecision(async (_shared, groups) => proposal((groups as Candidate[]).find(({ feed }) => feed?.id === feedId)!.id))
    f.setDraft(async (prompt) => {
      const { id, evidence, anchor } = JSON.parse(prompt.split('\n').at(-1)!)
      assert.equal(anchor, undefined, 'A mutable observation cannot downgrade to historical speech')
      return JSON.stringify({ kind: 'say', text: evidence, claimIds: [id] })
    })
    await f.start()
    await f.operate(f.state.setFocus({ label: 'AC-7' }))
    await f.wake()
    await eventually(async () => ['sent', 'quiet'].includes((await f.runs()).at(-1)?.status ?? ''))
    assert.deepEqual((await f.sent()).map(({ content }) => content), status === 'confirmed' ? [verifiedTicket] : [])
  })
}

test('bound completion, authoritative reopening and seven-day undo never re-close on the same proof', async (t) => {
  const f = await fixture(t, { patrolMs: 2000 })
  const { setProof, feedId } = await ticketFixture(f)
  const todo = await f.operate(f.state.createTodo({
    title: 'Deploy AC-7', completionCondition: 'Connector confirms the rollout completed', completionFeedId: feedId,
  }))
  const current = async () => (await f.operate(f.state.state())).todos.find(({ id }) => id === todo.id)!
  f.setDecision(async (_shared, groups) => {
    const item = (groups as Candidate[]).find(({ todo: entry }) => entry?.id === todo.id)
    return item ? { ...quiet, updates: [{ id: item.id, action: 'check_done', evidenceIds: [item.id] }] } : quiet
  })
  await setProof('withdrawn', 'r2')
  await f.start()
  await f.wake()
  await eventually(async () => (await f.runs()).at(-1)?.reason === 'unverified')
  assert.equal((await current()).state, 'open')
  await setProof('resolved', 'r2')
  await f.operate(f.state.setFocus({ label: 'Check deployment' }))
  await f.wake()
  await eventually(async () => (await current()).state === 'done')
  const closed = await current()
  assert.equal(Date.parse(closed.undoUntil!) - Date.parse(closed.closedAt!), 7 * DAY)
  await setProof('confirmed', 'r3')
  f.advance(2100)
  await eventually(async () => (await current()).state === 'open')
  await setProof('resolved', 'r4')
  await f.operate(f.state.setFocus({ label: 'Recheck deployment' }))
  await f.wake()
  await eventually(async () => (await current()).state === 'done')
  await f.operate(f.state.updateTodo(todo.id, { version: (await current()).version, undoVerified: true }))
  await f.wake()
  await eventually(async () => (await f.runs()).at(-1)?.reason === 'no_candidate')
  assert.equal((await current()).state, 'open')
  assert.deepEqual(await f.sent(), [])
})

test('a report closes only with an atomic verified delivery from the bound ticket', async (t) => {
  const f = await fixture(t)
  const { setProof, feedId } = await ticketFixture(f)
  const todo = await f.operate(f.state.createTodo({
    title: 'Send the AC-7 result', completionCondition: 'Connector confirms deployment', completionFeedId: feedId, reportRequired: true,
  }))
  const proof = 'Ticket AC-7 deployment completed.'
  await setProof('resolved', 'r2', proof)
  f.setDecision(async (_shared, groups) => proposal((groups as readonly Candidate[]).find((group) => group.todo?.id === todo.id)!.id, 'quiet', 'current'))
  f.setDraft(async (prompt) => {
    const { id, evidence } = JSON.parse(prompt.split('\n').at(-1)!)
    return JSON.stringify({ kind: 'say', text: evidence, claimIds: [id] })
  })
  await f.start()
  await f.wake()
  await eventually(async () => (await f.sent()).length === 1)
  assert.deepEqual(await f.read((db) => db.prepare(`SELECT t.state, t.undo_until AS undoUntil, m.content, d.verified_at AS verifiedAt
    FROM todos t JOIN deliveries d ON d.todo_id = t.id JOIN messages m ON m.id = d.message_id WHERE t.id = ?`).get(todo.id)),
  { state: 'done', undoUntil: new Date(f.now().getTime() + 7 * DAY).toISOString(), content: proof, verifiedAt: f.now().toISOString() })
  await f.stop()
  f.advance(7 * DAY)
  await assert.rejects(f.operate(f.state.updateTodo(todo.id, { version: todo.version + 1, undoVerified: true })), /无法撤销/)
})

test('a new revision of a delivered material reopens the verified Todo without patrol', async (t) => {
  const f = await fixture(t)
  const { setProof, setObservation, feedId } = await ticketFixture(f)
  f.setDraft(async (prompt) => {
    const { id, evidence } = JSON.parse(prompt.split('\n').at(-1)!)
    return JSON.stringify({ kind: 'say', text: evidence, claimIds: [id] })
  })
  await f.operate(f.state.setFocus({ label: 'Check deployment' }))
  await f.start()
  await f.wake()
  await eventually(async () => (await f.sent()).length === 1)
  assert.equal((await f.snapshot()).groups.length, 0)
  await f.stop()
  await f.write(({ db }) => {
    // Keep the worker clock aligned with the real connector's proof TTL.
    const sentAt = new Date(f.now().getTime() - 31 * MINUTE).toISOString()
    db.prepare('UPDATE deliveries SET sent_at = ?').run(sentAt)
    db.prepare('UPDATE messages SET created_at = ? WHERE id IN (SELECT message_id FROM deliveries)').run(sentAt)
  })
  const todo = await f.operate(f.state.createTodo({
    title: 'Deploy AC-7', completionCondition: 'Connector confirms deployment', completionFeedId: feedId,
  }))
  const current = async () => (await f.operate(f.state.state())).todos.find(({ id }) => id === todo.id)!
  f.setDecision(async (_shared, groups) => {
    const item = (groups as readonly Candidate[]).find(({ todo: entry }) => entry?.id === todo.id)
    return item ? { ...quiet, updates: [{ id: item.id, action: 'check_done', evidenceIds: [item.id] }] } : quiet
  })
  await setProof('resolved', 'r2')
  await f.start()
  await f.wake()
  await eventually(async () => (await f.runs()).slice(1).some(({ status }) => status !== 'running'))
  assert.equal((await current()).state, 'done', JSON.stringify(await f.runs()))
  const patrol = (await f.progress()).lastPatrolAt
  f.setDecision(async () => quiet)
  await setProof('confirmed', 'r3')
  await setObservation('r3')
  assert.equal((await f.operate(f.ambient.runSensor(ticketSensor))).insertedCount, 1)
  f.advance(1000)
  assert.deepEqual((await f.snapshot()).groups, [], 'The original delivery still suppresses both revisions from decision groups')
  await eventually(async () => {
    f.advance(50)
    return (await f.runs()).some(({ reason }) => reason === 'counterevidence')
  })
  assert.equal((await current()).state, 'open')
  assert.equal((await f.progress()).lastPatrolAt, patrol)
  assert.equal((await f.sent()).length, 1)
})

for (const mode of ['historical', 'current', 'ring'] as const) {
  test(`MCP without a verifier: ${mode} ${mode === 'historical' ? 'may quote a lead quietly' : 'must not send'}`, async (t) => {
    const f = await fixture(t, { allowRing: true })
    const { feedId, toolCalls } = await ticketFixture(f, { mcp: true, historical: true })
    await assert.rejects(f.operate(f.state.createTodo({ title: 'No authoritative binding', completionCondition: 'Done', completionFeedId: feedId })))
    f.setDecision(async (_shared, groups) => proposal(groups[0]!.id, mode === 'ring' ? 'ring' : 'quiet',
      mode === 'current' ? 'current' : 'historical'))
    await f.start()
    await f.operate(f.state.setFocus({ label: 'AC-7 notice' }))
    await f.wake()
    await eventually(async () => ['sent', 'quiet'].includes((await f.runs()).at(-1)?.status ?? ''))
    const sent = await f.sent()
    if (mode === 'historical') assert.match(sent[0]!.content, /acme-tickets\/AC-7 \(.+\) wrote: "Ticket AC-7 is awaiting deployment\."/)
    else assert.deepEqual(sent, [])
    assert.deepEqual(toolCalls, [])
  })
}

test('declared MCP verification forwards only explicit mapped read-only arguments and honors revoked generation', async (t) => {
  const f = await fixture(t)
  const { connectorId, toolCalls, delayTool } = await ticketFixture(f, { mcp: true })
  const mapping = { toolName: 'read_ticket', argMap: { ticket: 'id' } }
  await assert.rejects(f.ambient.connectorRegistry.updateConfig(connectorId, { config: { verifyTool: mapping } }))
  await f.ambient.connectorRegistry.updateConfig(connectorId, { config: { verifyTool: mapping, readOnlyTools: ['read_ticket'] } })
  const { sources } = await f.operate(authorizedFeeds(f.ambient))
  const active = sources.find((pair) => pair.sensorId === ticketSensor)!
  const target = {
    sensorId: ticketSensor, connectorId, bindingId: active.bindingId!, generation: active.generation,
    purpose: 'speak' as const, objectKey: 'AC-7', materialKey: 'pending', revision: 'r1',
    locator: { kind: 'mcp', version: 1, args: { id: 'AC-7', ignored: 'unmapped' } },
  }
  const signal = new AbortController().signal
  assert.equal((await f.ambient.verify(target, signal)).status, 'confirmed')
  assert.deepEqual(await f.ambient.verify({ ...target, purpose: 'complete' }, signal), { status: 'unknown', reason: 'unsupported' })
  let release!: () => void
  delayTool(new Promise<void>((resolve) => { release = resolve }))
  const inFlight = f.ambient.verify(target, signal)
  try {
    await eventually(() => toolCalls.length === 2)
    await f.operate(f.ambient.updateSensor(ticketSensor, { enabled: false }))
    await f.operate(f.ambient.updateSensor(ticketSensor, { enabled: true }))
  } finally { release() }
  assert.deepEqual(await inFlight, { status: 'unknown', reason: 'stale' })
  assert.deepEqual(await f.ambient.verify(target, signal), { status: 'unknown', reason: 'stale' })
  assert.deepEqual(toolCalls, Array.from({ length: 2 }, () => ({ name: 'read_ticket', args: { ticket: 'AC-7' } })))
})

test('declared MCP verification propagates its hard deadline to the tool transport', async (t) => {
  const f = await fixture(t)
  const { connectorId } = await ticketFixture(f, { mcp: true })
  const { mcpPool, connectorRegistry } = f.ambient
  const tool = { name: 'read_ticket', description: 'Read one ticket', readOnly: true }
  t.mock.method(mcpPool, 'listTools', async () => [tool])
  let transportSignal: AbortSignal | undefined
  t.mock.method(mcpPool, 'callTool', async (...args: Parameters<typeof mcpPool.callTool>) => {
    transportSignal = args[3]?.signal
    await pause(10_000, undefined, { signal: transportSignal })
    assert.fail('Timed-out verification must cancel the underlying request')
  })
  connectorRegistry.register(createMcpConnectorRegistration({ id: connectorId, name: 'Acme', description: 'MCP tickets', mcpPool }))
  await connectorRegistry.updateConfig(connectorId, {
    config: { verifyTool: { toolName: tool.name, argMap: { ticket: 'id' } }, readOnlyTools: [tool.name] },
  })
  const { sources } = await f.operate(authorizedFeeds(f.ambient))
  const active = sources.find((pair) => pair.sensorId === ticketSensor)!
  assert.deepEqual(await f.ambient.verify({
    sensorId: ticketSensor, connectorId, bindingId: active.bindingId!, generation: active.generation,
    purpose: 'speak', objectKey: 'AC-7', materialKey: 'pending', revision: 'r1',
    locator: { kind: 'mcp', version: 1, args: { id: 'AC-7' } },
  }, new AbortController().signal), { status: 'unknown', reason: 'timeout' })
  assert.equal(transportSignal?.aborted, true)
})

test('verification uses the installed Sensor binding when omitted, but not when explicitly null', async (t) => {
  const f = await fixture(t)
  const { connectorId } = await ticketFixture(f)
  const file = await readSensorConfigFile(f.directory)
  const { connectorId: _stored, ...stored } = file.sensors[ticketSensor]!
  const writeBinding = (binding: typeof stored & { connectorId?: null }) =>
    writeSensorConfigFile(f.directory, { ...file, sensors: { ...file.sensors, [ticketSensor]: binding } })
  await writeBinding(stored)
  assert.equal((await f.ambient.sensorRuntime.getRawConfig(ticketSensor)).connectorId, undefined)
  const { sources } = await f.operate(authorizedFeeds(f.ambient))
  const active = sources.find((pair) => pair.sensorId === ticketSensor)!
  const target = {
    sensorId: ticketSensor, connectorId, bindingId: active.bindingId!, generation: active.generation,
    purpose: 'speak' as const, objectKey: 'AC-7', materialKey: 'pending', revision: 'r1',
    locator: { kind: 'ticket', version: 1, args: { id: 'AC-7' } },
  }
  const signal = new AbortController().signal
  assert.equal((await f.ambient.verify(target, signal)).status, 'confirmed')
  await writeBinding({ ...stored, connectorId: null })
  assert.deepEqual(await f.ambient.verify(target, signal), { status: 'unknown', reason: 'stale' })
})

test('excluding an installed source hides its facts and prevents even an attributed historical send', async (t) => {
  const f = await fixture(t)
  const { feedId } = await ticketFixture(f, { mcp: true, historical: true })
  await f.operate(f.state.upsertFact({ factKey: 'ticket', summary: 'Rollout is scheduled', impact: 'normal' }, `feed:${feedId}`))
  assert.ok((await f.snapshot()).groups.some(({ fact }) => fact?.factKey === 'ticket'))
  await f.operate(f.state.updatePreferences({ excludedSources: [ticketSource] }))
  assert.deepEqual((await f.snapshot()).groups, [])
  await f.start()
  await f.wake()
  await eventually(async () => (await f.runs()).at(-1)?.reason === 'empty')
  assert.deepEqual(await f.sent(), [])
})

test('changing connector identity cannot verify the prior account’s locator; sensor tuning preserves it', async (t) => {
  const f = await fixture(t)
  const { connectorId, feedId } = await ticketFixture(f)
  const before = (await f.snapshot()).groups[0]!.binding
  assert.ok(before)
  await f.operate(f.ambient.updateSensor(ticketSensor, { intervalSec: 300 }))
  assert.deepEqual((await f.snapshot()).groups[0]!.binding, before)
  await f.operate(f.ambient.updateConnectorV2(connectorId, { config: { endpointAccount: 'second-account' } }))
  assert.deepEqual((await f.snapshot()).groups, [])
  assert.equal((await f.operate(f.state.feeds({ limit: 1 }))).feeds[0]?.id, feedId)
  await assert.rejects(f.operate(f.state.createTodo({
    title: 'Forbidden old binding', completionCondition: 'Closed', completionFeedId: feedId,
  })))
})

test('diagnostics are authenticated, sanitized and do not prepare Pi on native polls', async (t) => {
  const previous = process.env.GEMINI_API_KEY
  process.env.GEMINI_API_KEY = 'synthetic-gemini'
  t.after(() => {
    if (previous === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = previous
  })
  let prepared = 0
  const f = await fixture(t, { prepareMain: async () => {
    prepared++
    return {
      estimate: () => ({ input: 1, output: 400, microUsd: 1 }),
      generate: async () => assert.fail('Diagnostics must not call a model'),
    }
  } }, true)
  const address = f.app.server.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}/v1/proactive/runs`
  assert.equal((await fetch(url)).status, 401)
  const { token } = await f.operate(DaemonConfig)
  await f.write(({ db }) => {
    db.prepare(`INSERT INTO decision_runs (id,snapshot_key,day_key,engine,rubric,status,started_at,result_json)
      VALUES ('fixture','internal-key','obsolete','main','funnel-v1','quiet',?,?)`)
      .run(f.now().toISOString(), JSON.stringify({ evidence: 'internal evidence' }))
  })
  const getRuns = async () => {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
    const raw = await response.text()
    assert.doesNotMatch(raw, /internal-key|internal evidence|synthetic-gemini/)
    return JSON.parse(raw)
  }
  assert.equal((await getRuns()).engine, 'gemini')
  assert.equal((await getRuns()).runs[0]?.status, 'quiet')
  assert.equal(prepared, 0)
  await f.operate(f.state.updatePreferences({ engine: 'main' }))
  assert.equal((await getRuns()).engine, 'main')
  assert.equal(prepared, 1)
})

for (const guard of ['active turns', 'an unanswered user message'] as const) {
  test(`foreground gate blocks evaluation with ${guard} until work clears`, async (t) => {
    const f = await fixture(t)
    if (guard === 'active turns') f.setActiveTurns(1)
    const user = guard === 'an unanswered user message'
      ? await f.write((tx) => postUserMessage(tx, 'Please confirm the release')) : undefined
    await f.start()
    await f.addFeed('lead', 'Use the green release channel', 'release')
    await f.wake()
    await f.expectWake(f.now().getTime() + 1000)
    assert.equal(f.recorded.length, 0)
    assert.deepEqual(await f.sent(), [])
    f.setActiveTurns(0)
    if (user) {
      await f.write((tx) => {
        const reply = postOriginReply(tx, user, 'The planned release is on track.', [])
        tx.db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(f.now().toISOString(), reply.id)
      })
      f.advance(1000)
      await f.expectWake(f.now().getTime() + 119_000)
    }
    f.advance(user ? 119_000 : 1000)
    await eventually(async () => (await f.sent()).length === 1)
  })
}

for (const reason of ['over_budget', 'quota'] as const) {
  test(`${reason} holds the model but raising the limit allows an immediate recheck`, async (t) => {
    const f = await fixture(t)
    f.setNoon()
    const limit = reason === 'over_budget' ? { dailyUsdCap: 0 } : { dailyMessages: 0 }
    const raised = reason === 'over_budget' ? { dailyUsdCap: 0.25 } : { dailyMessages: 3 }
    await f.operate(f.state.updatePreferences(limit))
    await f.start()
    await f.addFeed('lead', 'A useful release notice', 'release')
    await f.wake()
    const { end } = logicalDay(f.now())
    await f.expectWake(end)
    assert.deepEqual(await f.hold(), { reason, wakeAt: end })
    assert.equal(f.recorded.length, 0)
    await f.operate(f.state.updatePreferences(raised))
    await eventually(async () => (await f.sent()).length === 1)
    assert.equal((await f.progress()).wakeAt, null)
    assert.equal(f.recorded.length, 1)
    assert.ok(f.now().getTime() < end)
  })
}

test('raising a limit while the worker is stopped clears the durable hold before restart', async (t) => {
  const f = await fixture(t)
  f.setNoon()
  await f.operate(f.state.updatePreferences({ dailyMessages: 0 }))
  await f.start()
  await f.addFeed('lead', 'A useful release notice', 'release')
  await f.wake()
  await f.expectWake(logicalDay(f.now()).end)
  await f.stop()
  await f.operate(f.state.updatePreferences({ dailyMessages: 3 }))
  assert.equal((await f.progress()).wakeAt, null)
  await f.start()
  await f.wake()
  await eventually(async () => (await f.sent()).length === 1)
})

test('patrol still fades Todos and retries Pi sync under an unexpired model hold', async (t) => {
  const f = await fixture(t, { patrolMs: 2000 })
  f.setNoon()
  const previous = await f.seedDelivery(45 * MINUTE, 'quiet')
  await f.operate(f.state.updatePreferences({ dailyUsdCap: 0 }))
  const todo = await f.operate(f.state.createTodo({ title: 'Old inferred follow-up' }))
  const fadeAt = new Date(f.now().getTime() + 1000).toISOString()
  await f.write(({ db }) => {
    db.prepare("UPDATE todos SET origin = 'inferred', fade_at = ? WHERE id = ?").run(fadeAt, todo.id)
  })
  await f.start()
  assert.deepEqual(f.synced, [previous])
  await f.wake()
  const { end } = logicalDay(f.now())
  await f.expectWake(end)
  await f.write(({ db }) => {
    db.prepare('UPDATE deliveries SET pi_synced_at = NULL WHERE message_id = ?').run(previous)
  })
  f.advance(2000)
  await eventually(async () => (await f.progress()).lastPatrolAt === f.now().toISOString())
  assert.equal((await f.operate(f.state.state())).todos[0]?.state, 'faded')
  assert.deepEqual(f.synced, [previous, previous])
  assert.ok((await f.sent())[0]?.synced)
  assert.equal(f.recorded.length, 0)
  await f.expectWake(end)
})

test('ring quota rejects only that candidate and leaves quiet deliveries available', async (t) => {
  const f = await fixture(t, { allowRing: true })
  f.setNoon()
  await f.seedDelivery(45 * MINUTE, 'ring')
  f.setDecision(async (_shared, groups) => proposal(groups[0]!.id, 'ring', 'current'))
  await f.start()
  await f.addFeed('ring', 'A candidate for another ring', 'release')
  await f.wake()
  await eventually(async () => (await f.runs()).at(-1)?.reason === 'ring_quota')
  assert.equal((await f.progress()).wakeAt, null)
  assert.equal((await f.sent()).length, 1)
  f.setDecision(async (_shared, groups) => proposal(groups.find((group) => group.text.includes('Quiet release notice'))!.id))
  await f.addFeed('quiet', 'Quiet release notice', 'release')
  await f.wake()
  await eventually(async () => (await f.sent()).length === 2)
})

test('the 30-minute global cooldown defers even a different subject to the exact boundary', async (t) => {
  const f = await fixture(t)
  f.setNoon()
  await f.seedDelivery(10 * MINUTE, 'quiet')
  const next = f.now().getTime() + 20 * MINUTE
  await f.start()
  await f.addFeed('lead', 'A different release notice', 'release')
  await f.wake()
  await f.expectWake(next)
  assert.equal(f.recorded.length, 0)
  f.advance(next - f.now().getTime())
  await eventually(async () => (await f.sent()).length === 2)
})

test('six-hour subject cooldown suppresses new material without freezing other subjects', async (t) => {
  const f = await fixture(t)
  f.setNoon()
  await f.addFeed('new-material', 'A revision on the original subject', 'release', 0, true)
  const original = (await f.snapshot()).groups[0]!
  const boundary = f.now().getTime() + MINUTE
  await f.seedDelivery(359 * MINUTE, 'quiet', original.subject)
  f.setDecision(async (_shared, groups) => proposal(groups[0]!.id))
  await f.start()
  await f.operate(f.state.setFocus({ label: 'Original subject' }))
  await f.wake()
  await eventually(async () => (await f.runs()).at(-1)?.reason === 'subject_cooldown')
  assert.equal((await f.sent()).length, 1)
  assert.equal((await f.progress()).wakeAt, null)
  f.advance(boundary - f.now().getTime())
  await f.operate(f.state.setFocus({ label: 'Original subject after six hours' }))
  await f.wake()
  await eventually(async () => (await f.sent()).length === 2)
})

for (const duplicate of ['same material', 'another open version'] as const) {
  test(`add_todo for ${duplicate} does not swallow the same plan's speech`, async (t) => {
    const f = await fixture(t)
    const calls: number[] = []
    let evidenceId: string
    f.setDecision(async (_shared, groups) => {
      const { id } = (groups as readonly Candidate[]).find((group) => group.feed)!
      evidenceId = id
      return { ...proposal(id), updates: [{ id, action: 'add_todo', evidenceIds: [id] }] }
    })
    f.setDraft(async (input, max) => {
      calls.push(max)
      if (max === 120) {
        return JSON.stringify({ title: 'Review release updates', dueAt: null, evidenceIds: [evidenceId] })
      }
      const { id, anchor, evidence } = JSON.parse(input.split('\n').at(-1)!)
      return JSON.stringify({ kind: 'say', text: `${anchor} wrote: "${evidence}"`, claimIds: [id] })
    })
    await f.addFeed('lead', 'A useful release notice', 'release')
    if (duplicate === 'another open version') {
      const item = (await f.snapshot()).groups[0]!
      const todo = await f.operate(f.state.createTodo({ title: 'An older release Todo' }))
      await f.write(({ db }) => {
        db.prepare("UPDATE todos SET subject = ?, material_key = 'previous' WHERE id = ?").run(item.subject, todo.id)
      })
    }
    await f.start()
    await f.wake()
    if (duplicate === 'same material') {
      await eventually(async () => (await f.runs()).at(-1)?.status === 'applied')
      assert.deepEqual(await f.sent(), [])
      await f.wake()
    }
    await eventually(async () => (await f.sent()).length === 1)
    assert.deepEqual(calls, [120, 160])
    assert.deepEqual((await f.runs()).map(({ status }) => status), duplicate === 'same material' ? ['applied', 'sent'] : ['sent'])
    assert.equal((await f.operate(f.state.state())).todos.length, 1)
  })
}

test('a delivery UNIQUE conflict rolls back the ordinary message, message event and run completion', async (t) => {
  const f = await fixture(t)
  await f.addFeed('notice', 'An old release notice', 'rollout')
  const snapshot = await f.snapshot()
  const candidate = snapshot.groups[0]!
  const draft = { candidate, mode: 'quiet' as const, proof: { key: 'proof', text: '', until: f.now().getTime() + DAY },
    text: 'A generated message', report: false }
  await f.write((tx) => { commitSpeech(tx, f.now(), beginRun(tx.db, f.now(), snapshot, 'main'), draft, () => {}, []) })
  const next = await f.write(({ db }) => beginRun(db, f.now(), snapshot, 'main'))
  await assert.rejects(f.write((tx) => commitSpeech(tx, f.now(), next, draft, () => {}, [])), /UNIQUE constraint failed/)
  assert.deepEqual(await f.read((db) => [
    db.prepare('SELECT COUNT(*) FROM messages').pluck().get(),
    db.prepare("SELECT COUNT(*) FROM events WHERE type='message.created'").pluck().get(),
    db.prepare('SELECT status FROM decision_runs WHERE id = ?').pluck().get(next.id),
  ]), [1, 1, 'running'])
  const ring = await f.write((tx) => commitSpeech(tx, f.now(), next, {
    ...draft, mode: 'ring', candidate: { ...candidate, materialKey: 'new-material' },
  }, () => {}, [], () => true))
  assert.equal(ring.notifyVia, 'web')
  assert.deepEqual(await f.read((db) => db.prepare(`SELECT summary_json ->> '$.quiet' AS quiet,
    summary_json ->> '$.notifyVia' AS notifyVia FROM events WHERE type='message.created' ORDER BY seq`).all()),
  [{ quiet: 1, notifyVia: null }, { quiet: null, notifyVia: 'web' }])
})

for (const problem of ['invalid_response', 'timeout', 'abstain'] as const) {
  test(`SOUL ${problem} emits no message or template`, async (t) => {
    const f = await fixture(t)
    f.setDraft(async () => {
      if (problem === 'timeout') throw new DOMException('Synthetic timeout', 'TimeoutError')
      return problem === 'abstain' ? '{"kind":"abstain"}' : '```json\n{"kind":"say"}\n```'
    })
    await f.start()
    await f.addFeed('notice', 'A useful release notice', 'rollout')
    await f.wake()
    await eventually(async () => (await f.runs()).at(-1)?.reason === problem)
    assert.deepEqual(await f.sent(), [])
    if (problem !== 'abstain') {
      assert.equal((await f.progress()).consumed.feedSeq, 0)
      await eventually(async () => (await f.progress()).wakeAt === new Date(f.now().getTime() + 60_000).toISOString())
    }
  })
}

test('patrol fades only eligible inferred Todos without extending a deadline, explicit claim, Focus, or report', async (t) => {
  const f = await fixture(t, { patrolMs: 1000 })
  for (const title of ['stale', 'explicit', 'report', 'due', 'focused', 'snoozed', 'almost']) {
    const todo = await f.operate(f.state.createTodo({ title, reportRequired: title === 'report' }))
    if (title === 'explicit') continue
    await f.write(({ db }) => {
      db.prepare(`UPDATE todos SET origin='inferred', fade_at=?, due_at=?, snoozed_until=? WHERE id=?`)
        .run(new Date(f.now().getTime() + (title === 'almost' ? 3000 : -1)).toISOString(),
          title === 'due' ? f.now().toISOString() : null, title === 'snoozed' ? new Date(f.now().getTime() + DAY).toISOString() : null, todo.id)
    })
    if (title === 'focused') await f.operate(f.state.setFocus({ todoId: todo.id }))
  }
  f.setDecision(async () => quiet)
  const fadeAt = (await f.operate(f.state.state())).todos.find(({ title }) => title === 'almost')!.fadeAt
  await f.start()
  await f.wake()
  await eventually(async () => (await f.operate(f.state.state())).todos.some(({ title, state }) => title === 'stale' && state === 'faded'))
  f.advance(1000)
  await eventually(async () => (await f.runs()).length >= 2)
  assert.equal((await f.operate(f.state.state())).todos.find(({ title }) => title === 'almost')?.fadeAt, fadeAt)
  f.advance(3000)
  await eventually(async () => (await f.operate(f.state.state())).todos.some(({ title, state }) => title === 'almost' && state === 'faded'))
  assert.deepEqual((await f.operate(f.state.state())).todos.filter(({ state }) => state === 'open').map(({ title }) => title).sort(),
    ['due', 'explicit', 'focused', 'report', 'snoozed'])
})
