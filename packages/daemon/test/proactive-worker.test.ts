import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { SourceId } from '@damiao/contracts'
import { Effect, Exit, Scope } from 'effect'
import { AmbientContextService } from '../src/contexts/connectors/domain.js'
import { postOriginReply, postUserMessage } from '../src/contexts/conversation/infra.js'
import { readProgress } from '../src/contexts/proactive/checkpoint.js'
import { readSnapshot, type Candidate } from '../src/contexts/proactive/context.js'
import type { DecisionPlan, DecisionPort, TextModel } from '../src/contexts/proactive/decision.js'
import { beginRun } from '../src/contexts/proactive/ledger.js'
import { createProactivePresence } from '../src/contexts/proactive/presence.js'
import { authorizedFeeds, changed, ProactiveService } from '../src/contexts/proactive/service.js'
import { commitSpeech } from '../src/contexts/proactive/speech.js'
import { makeProactiveWorker, type ProactiveWorkerOptions } from '../src/contexts/proactive/worker.js'
import { SqliteStore, type Connection, type WriteTransaction } from '../src/platform/sqlite-store.js'
import { DaemonConfig } from '../src/platform/config.js'
import { startTestDaemon } from './fixtures/start-daemon.js'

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

async function fixture(t: TestContext, overrides: Partial<ProactiveWorkerOptions> = {}, runInServer = false) {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-proactive-replay-'))
  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  let ms = Date.now()
  const now = () => new Date(ms)
  const scope = Scope.makeUnsafe()
  const app = await startTestDaemon({
    port: 0, proactiveClock: now, ...(runInServer ? { proactiveWorker: { now, ...overrides } } : {}),
  }).finally(() => {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  })
  t.after(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    await app.stop()
    await rm(directory, { recursive: true, force: true })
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
  let decide: DecisionPort['decide'] = async (_shared, groups) => groups[0] ? proposal(groups[0].id) : quiet
  let draft: TextModel['generate'] = async (input, _max, _signal, record) => {
    record({ input: 20, output: 20, microUsd: 1 })
    const data = JSON.parse(input.split('\n').at(-1)!)
    return JSON.stringify({ kind: 'say', text: `${data.anchor} wrote: "${data.evidence}"`, claimIds: [data.id] })
  }
  const worker = makeProactiveWorker({
    store, ambient, directory, project: state.project, presence, activeTurns: () => 0, hasStreams: presence.hasStreams,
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
  return {
    now, advance: (delta: number) => { ms += delta }, start: () => operate(worker.start().pipe(Scope.provide(scope))),
    setDecision: (value: DecisionPort['decide']) => { decide = value }, setDraft: (value: TextModel['generate']) => { draft = value },
    state, operate, addFeed, presence, read, write, runs, progress, recorded, synced, app,
    wake: async () => { await eventually(async () => (await progress()).wakeAt !== null); ms += 200 },
    sent: () => read((db) => db.prepare<[], { content: string; synced: string | null }>(
      'SELECT content, pi_synced_at AS synced FROM deliveries JOIN messages ON messages.id = deliveries.message_id').all()),
    snapshot: async () => {
      const auth = await operate(authorizedFeeds(ambient))
      return read((db) => readSnapshot(db, now(), auth))
    },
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
  const blueState = { number: 2386, state: 'OPEN', ci: 'SUCCESS' }
  await f.addFeed('red', 'The submitted review', 'red/repo#2386', 0, false, { number: 2386, state: 'OPEN' })
  await f.addFeed('blue', 'Use the blue release channel', 'blue/repo#2386', 0, false, blueState)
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
  await f.addFeed('blue-rename', 'Release on the blue channel', 'blue/repo#2386', 0, true, blueState)
  assert.equal((await f.snapshot()).groups.length, 0)
  await f.addFeed('blue-failed', 'Blue release checks failed', 'blue/repo#2386', 0, true, { ...blueState, ci: 'FAILURE' })
  assert.equal((await f.snapshot()).groups[0]?.feed?.id, 'blue-failed')
})

for (const trigger of ['focus', 'facts'] as const) {
  test(`yesterday's baseline can surface on a ${trigger} change with zero new Feed`, async (t) => {
    const f = await fixture(t)
    await f.start()
    await f.addFeed('yesterday', 'Only green certificates are accepted', 'release', DAY, true)
    await f.addFeed('newer-baseline', 'No other news', 'release', 0, true)
    f.setDecision(async (_shared, groups) => proposal(groups.find((group) => group.text.includes('green certificates'))!.id))
    await pause(35)
    assert.equal(f.recorded.length, 0)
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

test('muting in-flight blocks even verified ring/report and resume fences the backlog through patrol', async (t) => {
  let verifications = 0
  const f = await fixture(t, { allowRing: true, patrolMs: 2_000,
    verify: async (item, purpose) => {
      assert.equal(purpose, 'report')
      verifications++
      return { status: 'resolved', subject: item.subject, intentKey: item.intentKey, materialKey: item.materialKey,
        authoritative: true, proof: 'Release was signed.', validUntil: new Date(Date.now() + DAY).toISOString() }
    } })
  const todo = await f.operate(f.state.createTodo({ title: 'Sign the release', reportRequired: true }))
  await f.write(({ db }) => { db.prepare("UPDATE todos SET completion = 'verified' WHERE id = ?").run(todo.id) })
  await f.addFeed('old', 'Do not replay after unmute', 'rollout')
  f.setDecision(async (_shared, groups) => proposal(groups.at(-1)!.id, 'ring', 'current'))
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
  await f.operate(f.state.updatePreferences({ muted: false }))
  f.advance(3000)
  await eventually(async () => (await f.runs()).at(-1)?.reason === 'empty')
  assert.equal(f.recorded.length, 1)
  assert.deepEqual(await f.sent(), [])
})

test('a report-required Todo stays open when no strong verifier exists', async (t) => {
  const f = await fixture(t)
  const todo = await f.operate(f.state.createTodo({ title: 'Verify the release', reportRequired: true }))
  await f.write(({ db }) => { db.prepare("UPDATE todos SET completion = 'verified' WHERE id = ?").run(todo.id) })
  f.setDecision(async (_shared, groups) => {
    const id = groups[0]!.id
    return { ...proposal(id, 'quiet', 'current'), updates: [{ id, action: 'check_done', evidenceIds: [id] }] }
  })

  test('diagnostics requires authentication and exposes only engine, usage and sanitized runs', async (t) => {
    const f = await fixture(t, { select: async () => ({ id: 'main', decide: async () => quiet }) }, true)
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
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
    const raw = await response.text()
    assert.doesNotMatch(raw, /internal-key|internal evidence/)
    assert.equal(JSON.parse(raw).engine, 'main')
    assert.equal(JSON.parse(raw).runs[0]?.status, 'quiet')
  })
  await f.start()
  await f.wake()
  await eventually(async () => (await f.runs()).at(-1)?.reason === 'unsupported')
  assert.equal((await f.operate(f.state.state())).todos[0]?.state, 'open')
  assert.deepEqual(await f.sent(), [])
})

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
