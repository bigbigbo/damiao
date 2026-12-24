import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  ClientRequestId, DecisionId, TurnTraceRef, type Bootstrap, type Decision, type DecisionExecutionStepKey,
  type MessagePage, type MessageResult, type Thread,
} from '@damiao/contracts'
import { Clock, Deferred, Effect, Fiber, Layer, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { DecisionExecutionService } from '../src/contexts/brain/decision-execution.js'
import { BrainInference, BrainService, type BrainTool, type InferenceRequest } from '../src/contexts/brain/domain.js'
import { runMemoryMetabolism } from '../src/contexts/brain/memory-metabolism.js'
import { OnboardingProposalGate } from '../src/contexts/brain/onboarding-proposal-gate.js'
import { mergeManagedUserSection } from '../src/contexts/brain/onboarding-proposal-files.js'
import { CodingCliProbe } from '../src/contexts/connectors/cli-probes.js'
import { Conversation } from '../src/contexts/conversation/domain.js'
import { AgentHomeConfigLock } from '../src/platform/agent-home-config-lock.js'
import { AgentHomeLock } from '../src/platform/agent-home-lock.js'
import { DaemonConfig } from '../src/platform/config.js'
import { writeFile as fencedWriteFile } from '../src/platform/fenced-files.js'
import { HerdrGateway } from '../src/platform/herdr-gateway.js'
import { SqliteStore, type Connection } from '../src/platform/sqlite-store.js'
import { startTestDaemon } from './fixtures/start-daemon.js'

const token = 'a'.repeat(64)
const profile = {
  assistantName: 'Fixture assistant', personality: 'Give concise updates.',
  userPreferredName: 'Example', userPreferenceBullets: ['Keep the evidence close.'],
}
const rules = { content: '# Rules\n\nPrefer a separate worktree.', enableHerdr: true }
const stamp = '2026-12-12T00:00:00.000Z'
const soulFile = 'SOUL.md'
const userFile = 'memory/USER.md'
const oldUser = Buffer.from('# Existing section\r\nCafé  \r\n\n# Another section\nTail without newline')

function deferred<A>() {
  let resolve!: (value: A) => void
  const promise = new Promise<A>((done) => { resolve = done })
  return { promise, resolve }
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-proposals-'))
  const config = Layer.succeed(DaemonConfig, { directory, home: directory, piAgentDir: join(directory, 'pi'), token })
  const daemons: Awaited<ReturnType<typeof startTestDaemon>>[] = []
  t.after(async () => {
    try { for (const daemon of daemons) await daemon.stop() }
    finally { await rm(directory, { recursive: true, force: true }) }
  })
  let serial = 0
  const id = (label: string) => ClientRequestId.make(`${label}-${++serial}`)
  async function start(options?: Parameters<typeof startTestDaemon>[0]) {
    const daemon = await startTestDaemon({ port: 0, config, connectors: { autoPoll: false }, clock: TestClock.layer(), ...options })
    daemons.push(daemon)
    const address = daemon.server.address()
    assert.ok(typeof address === 'object' && address)
    const request = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
      fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(5000),
      })
    const api = async <A>(path: string, status: number, body?: unknown, method?: string): Promise<A> => {
      const response = await request(path, body, method)
      const value = await response.json()
      assert.equal(response.status, status, JSON.stringify(value))
      return value as A
    }
    const send = (requestId = id('message')) => api<MessageResult>('/messages', 201, {
      clientRequestId: requestId, expectedVersion: 0, content: 'Please prepare a draft.',
    }).then(({ message }) => message)
    const propose = async (kind: 'profile' | 'orchestration' = 'profile', extra = {}) => {
      const source = await send()
      const gate = await daemon.runtime.runPromise(OnboardingProposalGate)
      const conversation = await daemon.runtime.runPromise(Conversation)
      const tool = gate.tools(source, () => true, (_tool, content, proposal) => Effect.gen(function* () {
        const expiresAt = new Date((yield* Clock.currentTimeMillis) + 24 * 60 * 60 * 1000).toISOString()
        return yield* Conversation.use((conversation) =>
          conversation.saveBrainProposal(source, { content, refs: [] }, { ...proposal, expiresAt }))
      }).pipe(Effect.provideService(Conversation, conversation)))[kind === 'profile' ? 0 : 1]!
      const result = await tool.execute({ ...(kind === 'profile' ? profile : rules), ...extra })
      assert.ok(result && typeof result === 'object' && 'decisionId' in result && typeof result.decisionId === 'string')
      return api<Decision>(`/decisions/${result.decisionId}`, 200)
    }
    const run = daemon.runtime.runPromise
    const read = <A>(read: (db: Connection) => A) => run(SqliteStore.use((store) => store.read(read)))
    return { ...daemon, api, request, send, propose, read }
  }
  return { directory, config, start, id }
}

test('profile preparation never writes, merges exact bytes, and reserves global idempotency on approval', async (t) => {
  const { directory, start, id } = await fixture(t)
  const app = await start()
  await writeFile(join(directory, userFile), oldUser)
  const originalSoul = await readFile(join(directory, soulFile))
  const reserved = id('already-message')
  await app.send(reserved)
  const proposal = await app.propose()
  const route = `/decisions/${proposal.id}/answer`
  const input = { status: 'approved', expectedVersion: 1, clientRequestId: id('approve') }
  assert.deepEqual(await readFile(join(directory, soulFile)), originalSoul)
  assert.deepEqual(await readFile(join(directory, userFile)), oldUser)
  const page = await app.api<MessagePage>('/messages', 200)
  assert.ok(page.messages.some(({ refs }) => refs.some((ref) => ref && typeof ref === 'object'
    && 'decisionId' in ref && ref.decisionId === proposal.id)))
  await app.api(route, 409, { ...input, clientRequestId: reserved })
  await writeFile(join(directory, userFile), 'External change')
  assert.equal((await app.api<{ code: string }>(route, 409, input)).code, 'baseline_changed')
  assert.equal((await app.api<Decision>(`/decisions/${proposal.id}`, 200)).status, 'pending')
  assert.deepEqual(await readFile(join(directory, soulFile)), originalSoul)
  await writeFile(join(directory, userFile), oldUser)
  const completed = await app.api<Decision>(route, 200, input)
  const actual = await readFile(join(directory, userFile))
  assert.deepEqual(actual.subarray(0, oldUser.length), oldUser)
  assert.match(actual.subarray(oldUser.length).toString(), /Example.*\r\n- Keep the evidence close\./)
  assert.equal(completed.status, 'approved')
  assert.equal(completed.execution?.phase, 'completed')
  assert.equal(completed.execution?.executionVersion, 4)
  assert.deepEqual(await app.api(route, 200, input), completed)
  await app.api(route, 409, { ...input, answer: { extra: true } })
  await app.api('/messages', 409, { clientRequestId: input.clientRequestId, expectedVersion: 0, content: 'Collision' })
  const bootstrap = await app.api<Bootstrap>('/bootstrap', 200)
  assert.equal(bootstrap.onboarding?.railSteps.personaConfigured, true)
  const events = await app.read((db) => db.prepare("SELECT type, summary_json FROM events WHERE entity_id = ? ORDER BY seq").all(proposal.id))
  assert.doesNotMatch(JSON.stringify([completed, events]), /targets_json|targetSha256|baselineSha256|active_request_id/)
  assert.match(JSON.stringify(events), /decision\.execution_updated.*decision\.answered.*soul\.updated/)
  for (const [step, old] of [['soul', originalSoul], ['user_md', oldUser]] as const) {
    const path = join(directory, 'config-backups', proposal.id, step)
    assert.deepEqual(await readFile(path), old)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
  }
  assert.equal((await stat(join(directory, 'config-backups', proposal.id))).mode & 0o777, 0o700)
})

test('updating the managed section preserves literal bytes and mixed line endings outside it', () => {
  const prefix = Buffer.from([0xff, 0x0d, 0x0a])
  const suffix = Buffer.from('\r\n\r\n# Untouched\nCafé \n')
  const managed = Buffer.from('<!-- damiao:onboarding-profile:start -->\r\nOld\r\n<!-- damiao:onboarding-profile:end -->')
  const { after } = mergeManagedUserSection(Buffer.concat([prefix, managed, suffix]), profile)
  assert.deepEqual(after.subarray(0, prefix.length), prefix)
  assert.deepEqual(after.subarray(-suffix.length), suffix)
  assert.match(after.toString(), /Example\r\n- Keep/)
  assert.doesNotMatch(after.toString(), /Old/)
})

test('an unexecuted draft can be rejected at its approval deadline, but not approved', async (t) => {
  const { start, id } = await fixture(t)
  const app = await start()
  const draft = await app.propose()
  await app.runtime.runPromise(SqliteStore.use((store) => store.write(({ db, now }) => {
    db.prepare('UPDATE decisions SET expires_at = ? WHERE id = ?').run(now, draft.id)
  })))
  const route = `/decisions/${draft.id}/answer`
  const request = { clientRequestId: id('deadline'), expectedVersion: draft.version }
  const blocked = await app.api<{ decision: Decision }>(route, 409, { ...request, status: 'approved' })
  assert.equal(blocked.decision.status, 'pending')
  assert.equal(blocked.decision.execution, undefined)
  const rejected = await app.api<Decision>(route, 200, { ...request, status: 'rejected' })
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.execution, undefined)
  assert.deepEqual((await app.api<Bootstrap>('/bootstrap', 200)).pendingDecisions, [])
})

for (const winner of ['resume_remaining', 'accept_partial_and_close'] as const) {
  test(`${winner} wins the shared CAS; loser and old-version retries leave no reservations or events`, async (t) => {
    const { directory, start, id } = await fixture(t)
    const app = await start()
    await writeFile(join(directory, userFile), oldUser)
    const proposal = await app.propose()
    await app.runtime.runPromise(SqliteStore.use((store) => store.write(({ db, now }) => {
      const deadline = new Date(Date.parse(now) + 100).toISOString()
      db.prepare('UPDATE decisions SET expires_at = ? WHERE id = ?').run(deadline, proposal.id)
    })))
    const backup = join(directory, 'config-backups', proposal.id, 'user_md')
    await mkdir(backup, { recursive: true, mode: 0o700 })
    const route = `/decisions/${proposal.id}`
    const first = { clientRequestId: id('first'), expectedVersion: 1, status: 'approved' as const }
    const partial = await app.api<Decision>(`${route}/answer`, 200, first)
    assert.equal(partial.execution?.phase, 'partially_failed')
    assert.deepEqual(partial.execution.steps.map(({ status }) => status), ['applied', 'failed_io'])
    await app.api(`${route}/answer`, 409, { ...first, clientRequestId: id('reject'), status: 'rejected' })
    const replacement = { supersedes: { supersedesDecisionId: proposal.id, expectedDecisionVersion: 1 } }
    await assert.rejects(app.propose('profile', replacement), /人工结案/)
    await rm(backup, { recursive: true })
    // A prior attempt already stored these baseline bytes. A resumed write must keep the original inode.
    await writeFile(backup, oldUser, { flag: 'wx', mode: 0o600 })
    const inode = (await stat(backup)).ino
    const stale = partial.execution.executionVersion
    const win = { clientRequestId: id('winner'), expectedExecutionVersion: stale, resolution: winner }
    const lose = { clientRequestId: id('loser'), expectedExecutionVersion: stale,
      resolution: winner === 'resume_remaining' ? 'accept_partial_and_close' : 'resume_remaining' } as const
    await app.api(`${route}/execution/retry`, 400, { ...win, extra: true })
    const lock = await app.runtime.runPromise(AgentHomeConfigLock)
    const service = await app.runtime.runPromise(DecisionExecutionService)
    await app.runtime.runPromise(TestClock.adjust('101 millis'))
    await app.api(`${route}/answer`, 409, { ...first, clientRequestId: id('reject-expired'), status: 'rejected' })
    const outcomes = await app.runtime.runPromise(Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const held = yield* Effect.forkChild(lock.withLock(Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(release)))))
      yield* Deferred.await(ready)
      const a = yield* Effect.forkChild(Effect.exit(service.retry(proposal.id, win)), { startImmediately: true })
      const b = yield* Effect.forkChild(Effect.exit(service.retry(proposal.id, lose)), { startImmediately: true })
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(held)
      return [yield* Fiber.join(a), yield* Fiber.join(b)]
    }))
    assert.equal(outcomes[0]?._tag, 'Success')
    assert.equal(outcomes[1]?._tag, 'Failure')
    const terminal = await app.api<Decision>(route, 200)
    const completed = winner === 'resume_remaining'
    assert.equal(terminal.execution?.phase, completed ? 'completed' : 'resolved_manual')
    const late = await app.api<{ decision: Decision }>(`${route}/execution/retry`, 409, { ...lose, clientRequestId: id('later') })
    assert.deepEqual(late.decision, terminal)
    assert.deepEqual(await app.api(`${route}/answer`, 200, first), terminal)
    assert.deepEqual(await app.api(`${route}/execution/retry`, 200, win), terminal)
    await app.api(`${route}/execution/retry`, 409, { ...lose, clientRequestId: win.clientRequestId })
    const state = await app.api<Bootstrap>('/bootstrap', 200)
    assert.equal(state.onboarding?.railSteps.personaConfigured, completed)
    assert.ok(!state.pendingDecisions.some(({ id }) => id === proposal.id))
    assert.equal((await stat(backup)).ino, inode)
    assert.deepEqual(await readFile(backup), oldUser)
    const requests = await app.read((db) => db.prepare(`SELECT id FROM client_requests
      WHERE operation IN (?, ?) ORDER BY id`).pluck().all(`decision.answer:${proposal.id}`, `decision.execution.retry:${proposal.id}`))
    assert.deepEqual(requests, [first.clientRequestId, win.clientRequestId].sort())
    const updates = await app.read((db) => db.prepare("SELECT version FROM events WHERE entity_id = ? AND type = 'decision.execution_updated' ORDER BY seq")
      .pluck().all(proposal.id))
    assert.deepEqual(updates, Array.from({ length: terminal.execution!.executionVersion }, (_, i) => i + 1))
  })
}

test('superseding is restricted to an explicit same-kind pending draft in the main conversation', async (t) => {
  const { start, id } = await fixture(t)
  const app = await start()
  const profileDraft = await app.propose()
  const orchestrationDraft = await app.propose('orchestration')
  const other = await app.api<Thread>('/threads', 201, { expectedVersion: 0, clientRequestId: id('thread') })
  const wrongThread = DecisionId.make('side-fixture')
  await app.runtime.runPromise(SqliteStore.use((store) => store.write(({ db }) => {
    db.prepare(`INSERT INTO decisions(id, thread_id, kind, proposal_json, created_at)
      VALUES (?, ?, 'profile_update', '{}', ?)`).run(wrongThread, other.id, stamp)
  })))
  const supersedes = (id: DecisionId) => ({ supersedes: { supersedesDecisionId: id, expectedDecisionVersion: 1 } })
  await assert.rejects(app.propose('profile', supersedes(orchestrationDraft.id)), /仅可替代/)
  await assert.rejects(app.propose('profile', supersedes(wrongThread)), /仅可替代/)
  assert.equal((await app.api<Decision>(`/decisions/${orchestrationDraft.id}`, 200)).status, 'pending')
  assert.equal((await app.api<Decision>(`/decisions/${wrongThread}`, 200)).status, 'pending')
  const replacement = await app.propose('profile', supersedes(profileDraft.id))
  assert.notEqual(replacement.id, profileDraft.id)
  assert.deepEqual((await app.api<Decision>(`/decisions/${profileDraft.id}`, 200)).answer, { outcome: 'superseded' })
})

test('orchestration checks the skills baseline only when enabling; unrelated keys are preserved', async (t) => {
  const { start, id, directory } = await fixture(t)
  const app = await start()
  const path = join(directory, 'skills.json')
  await writeFile(path, '{"herdr":false,"other":true}\n')
  const draft = await app.propose('orchestration')
  const input = { expectedVersion: 1, status: 'approved', clientRequestId: id('rules') }
  const route = `/decisions/${draft.id}/answer`
  await writeFile(path, '{"herdr":false,"other":false}\n')
  assert.equal((await app.api<{ code: string }>(route, 409, { ...input, answer: { enableHerdr: true } })).code, 'baseline_changed')
  assert.equal((await app.api<Decision>(route, 200, { ...input, answer: { enableHerdr: false } })).execution?.steps.length, 1)
  assert.equal(await readFile(path, 'utf8'), '{"herdr":false,"other":false}\n')
  const next = await app.propose('orchestration', { content: 'Updated rules.' })
  const result = await app.api<Decision>(`/decisions/${next.id}/answer`, 200, {
    ...input, clientRequestId: id('enable'), answer: { enableHerdr: true },
  })
  assert.equal(result.execution?.phase, 'completed')
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { herdr: true, other: false })
  assert.equal((await app.api<Bootstrap>('/bootstrap', 200)).onboarding?.railSteps.orchestrationConfigured, true)
})

test('config lock gates all four HTTP writers and memory commits, and refuses a released owner', { timeout: 15_000 }, async (t) => {
  const { start, directory } = await fixture(t)
  const app = await start()
  const lock = await app.runtime.runPromise(AgentHomeConfigLock)
  const original = await readFile(join(directory, soulFile))
  const discovered = deferred<void>()
  const open = deferred<void>()
  const held = lock.withWrite(async () => { discovered.resolve(); await open.promise })
  await discovered.promise
  const memory = join(directory, 'memory')
  const day = '2026-12-12'
  const pinned = 'Prefer reproducible fixtures.'
  await writeFile(join(memory, 'journal', `${day}.md`), `# ${day}\n\n### 明确规则\n> ${pinned}\n`)
  const inferred = deferred<void>()
  const metabolism = runMemoryMetabolism(directory, new Date(`${day}T12:00:00Z`), async () => {
    inferred.resolve()
    return JSON.stringify({ promotions: [{ file: 'USER.md', kind: '规则', anchors: [{ date: day, quote: pinned }] }], archives: [] })
  }, undefined, false, lock)
  const writes = Promise.all([
    app.api('/system/soul', 200, { name: 'Fixture', personality: 'No changes without confirmation.' }, 'PUT'),
    app.api('/v2/herdr/enabled', 200, { enabled: false }, 'PUT'),
    app.api('/v2/herdr/orchestration', 200, { expectedRevision: 'missing', content: 'Fixture rules.' }, 'PUT'),
    app.api('/capabilities', 200, { action: 'skill', name: 'herdr', enabled: false }),
  ])
  void writes.catch(() => {})
  try {
    await inferred.promise
    await app.api('/bootstrap', 200)
    assert.deepEqual(await readFile(join(directory, soulFile)), original)
    await assert.rejects(stat(join(directory, 'skills.json')), { code: 'ENOENT' })
    await assert.rejects(stat(join(directory, 'memory/ORCHESTRATION.md')), { code: 'ENOENT' })
    assert.doesNotMatch(await readFile(join(directory, userFile), 'utf8'), /reproducible/)
  } finally { open.resolve() }
  await held
  await writes
  assert.equal((await metabolism).status, 'consolidated')
  assert.match(await readFile(join(directory, userFile), 'utf8'), /Prefer reproducible/)
  const processLock = await app.runtime.runPromise(AgentHomeLock)
  const inFlight = deferred<void>()
  const tryWrite = deferred<void>()
  const stale = join(directory, 'stale-test-file')
  const writer = lock.withWrite(async () => {
    inFlight.resolve()
    await tryWrite.promise
    await fencedWriteFile(stale, 'Must never land')
  })
  await inFlight.promise
  processLock.release()
  tryWrite.resolve()
  await assert.rejects(writer, /写锁/)
  await assert.rejects(stat(stale), { code: 'ENOENT' })
  await assert.rejects(lock.withWrite(() => assert.fail('stale owner wrote')), /写锁/)
  await app.api('/v2/herdr/enabled', 503, { enabled: true }, 'PUT')
})

test('the runtime gate mounts only on main user turns; soft rollback keeps approval and retry readable', async (t) => {
  const { start, id, directory } = await fixture(t)
  const app = await start()
  const draft = await app.propose()
  await app.stop()
  const before = process.env.DAMIAO_ONBOARDING_PROPOSALS
  process.env.DAMIAO_ONBOARDING_PROPOSALS = '0'
  let disabled
  try { disabled = await start() } finally {
    if (before === undefined) delete process.env.DAMIAO_ONBOARDING_PROPOSALS
    else process.env.DAMIAO_ONBOARDING_PROPOSALS = before
  }
  const source = await disabled.send()
  const gate = await disabled.runtime.runPromise(OnboardingProposalGate)
  assert.deepEqual(gate.tools(source, () => true, () => Effect.die('disabled proposal tool committed')), [])
  const path = `/decisions/${draft.id}`
  await mkdir(join(directory, 'config-backups', draft.id, 'user_md'), { recursive: true, mode: 0o700 })
  const partial = await disabled.api<Decision>(`${path}/answer`, 200, { status: 'approved', expectedVersion: 1, clientRequestId: id('apply') })
  assert.equal(partial.execution?.phase, 'partially_failed')
  const closed = await disabled.api<Decision>(`${path}/execution/retry`, 200, {
    clientRequestId: id('close'), resolution: 'accept_partial_and_close', expectedExecutionVersion: partial.execution!.executionVersion,
  })
  assert.equal(closed.execution?.phase, 'resolved_manual')
  await disabled.stop()
  const observed = deferred<string[]>()
  const side = deferred<string[]>()
  const live = await start({ inference: Layer.succeed(BrainInference, { infer: (request) => Effect.sync(() => {
    const tools = request.tools.map(({ name }) => name).filter((name) => name.startsWith('propose_'))
    if (request.context.message.threadId === null) observed.resolve(tools)
    else side.resolve(tools)
    return 'Fixture reply'
  }) }) })
  await live.send()
  assert.deepEqual(await observed.promise, ['propose_profile_update', 'propose_orchestration_setup'])
  const thread = await live.api<Thread>('/threads', 201, { expectedVersion: 0, clientRequestId: id('thread') })
  await live.api<MessageResult>(`/threads/${thread.id}/messages`, 201, {
    expectedVersion: thread.version, clientRequestId: id('side'), content: 'Side conversation.',
  })
  assert.deepEqual(await side.promise, [])
})

function proposalTool(request: InferenceRequest, name: BrainTool['name']) {
  const tool = request.tools.find((candidate) => candidate.name === name)
  assert.ok(tool, name)
  return tool
}

async function proposalTurn(t: TestContext, infer: BrainInference['Service']['infer']) {
  const { start } = await fixture(t)
  const original = await start()
  const source = await original.send()
  await original.stop()
  // Replay a persisted user turn explicitly so tests can await its actual settlement.
  const app = await start({ inference: Layer.succeed(BrainInference, { infer }) })
  const brain = await app.runtime.runPromise(Effect.serviceOption(BrainService))
  assert.equal(brain._tag, 'Some')
  return { ...app, source, runTurn: () => app.runtime.runPromise(brain.value.run(source.id)) }
}

async function holdProposalProbes(t: TestContext, app: Awaited<ReturnType<typeof proposalTurn>>) {
  const herdr = await app.runtime.runPromise(HerdrGateway)
  const clis = await app.runtime.runPromise(CodingCliProbe)
  const status = await herdr.probeStatus()
  const herdrStarted = deferred<void>()
  const clisStarted = deferred<void>()
  const release = deferred<void>()
  t.mock.method(herdr, 'probeStatus', async () => {
    herdrStarted.resolve()
    await release.promise
    return status
  })
  t.mock.method(clis, 'probe', async () => {
    clisStarted.resolve()
    await release.promise
    return []
  })
  return { started: Promise.all([herdrStarted.promise, clisStarted.promise]), release: release.resolve }
}

test('two proposal tools competing in one turn can commit only one linked decision', { timeout: 8000 }, async (t) => {
  const tools = deferred<InferenceRequest>()
  const runTools = deferred<void>()
  const app = await proposalTurn(t, (request) => Effect.promise(async () => {
    tools.resolve(request)
    await runTools.promise
    return 'Unused inference reply'
  }))
  const turn = app.runTurn()
  const request = await tools.promise
  const probes = await holdProposalProbes(t, app)
  try {
    const orchestration = proposalTool(request, 'propose_orchestration_setup').execute(rules)
    const declined = assert.rejects(orchestration, /当前回合已结束/)
    await probes.started
    request.onActivity?.({ step: {
      id: 'profile-step', kind: 'tool', toolName: 'propose_profile_update', label: 'Fixture profile', status: 'running',
    } })
    const saved = await proposalTool(request, 'propose_profile_update').execute(profile)
    probes.release()
    await declined
    assert.deepEqual(await turn, saved)
    const snapshot = await app.api<Bootstrap>('/bootstrap', 200)
    assert.equal(snapshot.pendingDecisions.length, 1)
    const [draft] = snapshot.pendingDecisions
    assert.equal(draft?.kind, 'profile_update')
    const cards = snapshot.messages.filter(({ role }) => role === 'assistant')
    assert.equal(cards.length, 1)
    const trace = cards[0]!.refs.find(Schema.is(TurnTraceRef))
    assert.deepEqual(trace?.blocks.map(({ id, status }) => [id, status]), [['profile-step', 'done']])
    assert.deepEqual(cards[0]!.refs.filter((ref) => !Schema.is(TurnTraceRef)(ref)), [
      { kind: 'profile_update', decisionId: draft.id }, { kind: 'reply_to', messageId: app.source.id },
    ])
    assert.equal(snapshot.onboarding?.mainTurnCount, 0)
  } finally {
    probes.release()
    runTools.resolve()
    await turn
  }
})

test('aborting a turn while both orchestration probes are pending creates no proposal', { timeout: 8000 }, async (t) => {
  const ready = deferred<void>()
  const runTool = deferred<void>()
  const result = deferred<PromiseSettledResult<unknown>>()
  const app = await proposalTurn(t, (request) => Effect.promise(async () => {
    ready.resolve()
    await runTool.promise
    const [probeResult] = await Promise.allSettled([proposalTool(request, 'propose_orchestration_setup').execute(rules)])
    result.resolve(probeResult!)
    return 'Unused inference reply'
  }))
  const turn = app.runTurn()
  await ready.promise
  const probes = await holdProposalProbes(t, app)
  runTool.resolve()
  try {
    await probes.started
    assert.deepEqual(await app.api('/brain/abort', 200, { threadId: null }), { aborted: true, messageId: app.source.id })
  } finally {
    probes.release()
  }
  assert.deepEqual(await turn, { status: 'acknowledged', messageId: app.source.id })
  const probeResult = await result.promise
  assert.equal(probeResult.status, 'rejected')
  assert.match(String(probeResult.reason), /当前回合已结束/)
  const snapshot = await app.api<Bootstrap>('/bootstrap', 200)
  assert.deepEqual(snapshot.pendingDecisions, [])
  assert.deepEqual(snapshot.messages.map(({ id }) => id), [app.source.id])
})

test('the completed proposal suppresses a later ordinary saveBrainReply', { timeout: 8000 }, async (t) => {
  const returnText = deferred<void>()
  const returnedText = deferred<void>()
  const app = await proposalTurn(t, (request) => Effect.promise(async () => {
    await proposalTool(request, 'propose_profile_update').execute(profile)
    await returnText.promise
    returnedText.resolve()
    return 'Trailing plain reply'
  }))
  const conversation = await app.runtime.runPromise(Conversation)
  const plainSave = t.mock.method(conversation, 'saveBrainReply')
  try {
    assert.equal((await app.runTurn()).status, 'pending_decision')
  } finally {
    returnText.resolve()
  }
  await returnedText.promise
  const snapshot = await app.api<Bootstrap>('/bootstrap', 200)
  assert.equal(snapshot.messages.filter(({ role }) => role === 'assistant').length, 1)
  assert.equal(plainSave.mock.callCount(), 0)
})

for (const { kind, step, phase } of [
  { kind: 'profile', step: 'soul', phase: 'partially_failed' },
  { kind: 'profile', step: 'user_md', phase: 'completed' },
  { kind: 'orchestration', step: 'orchestration_md', phase: 'partially_failed' },
  { kind: 'orchestration', step: 'herdr_skill', phase: 'completed' },
] satisfies { kind: 'profile' | 'orchestration'; step: DecisionExecutionStepKey; phase: string }[]) {
  test(`SIGKILL after ${step} rename before bookkeeping recovers as ${phase}`, async (t) => {
    const { start, directory, id } = await fixture(t)
    const app = await start()
    const proposal = await app.propose(kind)
    const clientRequestId = id('crash')
    await app.stop()
    const worker = fork(new URL('./fixtures/crash-decision-execution.ts', import.meta.url), [directory, proposal.id, clientRequestId, step], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: ['--import', 'tsx'],
    })
    t.after(() => { if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL') })
    const [code, signal] = await once(worker, 'exit')
    assert.deepEqual([code, signal], [null, 'SIGKILL'])
    const expired = new Date(0)
    await utimes(join(directory, 'daemon.lock'), expired, expired)
    const firstStep = kind === 'profile' ? 'soul' : 'orchestration_md'
    const backup = join(directory, 'config-backups', proposal.id, firstStep)
    const snapshot = await readFile(backup)
    const inode = (await stat(backup)).ino
    if (kind === 'orchestration' && phase === 'partially_failed') {
      await writeFile(join(directory, 'skills.json'), '{"herdr":false}\n')
    }
    const restarted = await start()
    const latest = await restarted.api<Decision>(`/decisions/${proposal.id}`, 200)
    assert.equal(latest.execution?.phase, phase)
    const expected = phase === 'completed' ? ['applied', 'applied']
      : ['applied', kind === 'orchestration' ? 'failed_conflict' : 'pending']
    assert.deepEqual(latest.execution?.steps.map(({ status }) => status), expected)
    assert.deepEqual(await restarted.api(`/decisions/${proposal.id}/answer`, 200, {
      clientRequestId, expectedVersion: 1, status: 'approved', ...(kind === 'orchestration' && { answer: { enableHerdr: true } }),
    }), latest)
    assert.equal((await stat(backup)).ino, inode)
    assert.deepEqual(await readFile(backup), snapshot)
  })
}
