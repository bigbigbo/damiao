import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Clock, Effect, Layer, ManagedRuntime } from 'effect'
import { TestClock } from 'effect/testing'
import { HerdrCoordinator } from '../src/contexts/brain/herdr-coordinator.js'
import { InferenceError, type InferenceRequest } from '../src/contexts/brain/domain.js'
import { HerdrObserver } from '../src/contexts/brain/herdr-observer.js'
import { herdrReplyTool } from '../src/contexts/brain/herdr-reply.js'
import { activeHerdrSession, awaitingHerdrReplies, getSessionWorker, markHerdrExit, needsHerdrInput, recordHerdrEvent, sessionWorkers } from '../src/contexts/brain/herdr-session.js'
import { HerdrOrchestration } from '../src/contexts/brain/herdr-dispatch.js'
import { herdrScreenFingerprints, readHerdrFile } from '../src/contexts/brain/herdr-worker-io.js'
import { postAssistantMessage, postUserMessage } from '../src/contexts/conversation/infra.js'
import { DaemonConfig } from '../src/platform/config.js'
import { EventPubSub } from '../src/platform/event-pubsub.js'
import { makeHerdrGateway } from '../src/platform/herdr-gateway.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'

async function rig(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'herdr-slice1-'))
  const directory = join(root, 'agent')
  const repo = join(root, 'repo')
  await Promise.all([mkdir(directory), mkdir(repo)])
  const runtime = ManagedRuntime.make(SqliteStore.withConfigLock.pipe(Layer.provide(Layer.merge(
    Layer.succeed(DaemonConfig, { directory, token: 'fixture' }), EventPubSub.layer,
  ))))
  t.after(async () => { await runtime.dispose(); await rm(root, { recursive: true, force: true }) })
  const store = await runtime.runPromise(SqliteStore)
  const write = <A>(f: Parameters<typeof store.write<A>>[0]) => Effect.runPromise(store.write(f))
  const read = <A>(f: Parameters<typeof store.read<A>>[0]) => Effect.runPromise(store.read(f))
  const origin = await write((tx) => {
    const message = postUserMessage(tx, '请完成测试目标。')
    const now = new Date().toISOString()
    tx.db.prepare(`INSERT INTO herdr_sessions (id, origin_message_id, goal, roots_json, status, created_at, updated_at)
      VALUES ('session', ?, '测试任务', ?, 'active', ?, ?)`).run(message.id, JSON.stringify([repo]), now, now)
    tx.db.prepare(`INSERT INTO herdr_workers (id, origin_message_id, agent_name, kind, pane_id, terminal_id,
      cwd, owns_workspace, status, state, control, session_id, seen_state_seq, seen_completion_seq, last_prompt, created_at, updated_at)
      VALUES ('worker', ?, 'builder', 'fixture', 'w1:p1', 'term', ?, 0, 'live', 'needs_input', 'drive', 'session', 7, 1, '原始任务', ?, ?)`)
      .run(message.id, repo, now, now)
    return message
  })
  const live = { name: 'builder', paneId: 'w1:p1', agentKind: 'fixture', status: 'blocked', completionSeq: 1,
    stateChangeSeq: 7, cwd: repo, interactiveReady: true, launchPending: false, terminalId: 'term', agentSessionId: null }
  let screen = '> 1. A\n  2. B\n⠋ 5s'
  const inputs: unknown[] = []
  const synchronized: string[] = []
  type Options = ConstructorParameters<typeof HerdrCoordinator>[0]
  const commands = { run: () => Effect.die('No subprocess in this fixture') }
  const agents = new Map([[live.paneId, live]])
  const placements: { cwd: string; args?: readonly string[] }[] = []
  const gateway = {
    ...makeHerdrGateway(commands, async () => null),
    async listAgents() { return [...agents.values()].map((agent) => ({ ...agent })) },
    async getAgent(paneId: string) { return { ...agents.get(paneId)! } },
    async getPane(paneId: string) {
      return { paneId, cwd: placements.at(-1)?.cwd ?? repo, terminalId: paneId, agentKind: null }
    },
    async createWorkspace({ cwd }: { cwd: string }) {
      placements.push({ cwd })
      const workspaceId = `w${placements.length + 2}`
      return { workspaceId, paneId: `${workspaceId}:p1`, branch: null, worktreePath: null }
    },
    async startAgent({ paneId, name, kind, args }: { paneId: string; name: string; kind: string; args?: readonly string[] }) {
      const placed = placements.at(-1)!
      placed.args = args
      agents.set(paneId, { ...live, paneId, name, agentKind: kind, cwd: placed.cwd, status: 'idle', terminalId: paneId })
    },
    async readVisiblePane() { return screen },
    async readPane() { return screen },
    async sendPaneInput(_pane: string, input: unknown) { inputs.push(input) },
    async promptAgent(input: { target: string }) { inputs.push(input); agents.get(input.target)!.status = 'working' },
  }
  const orchestration = new HerdrOrchestration(store, gateway, commands, directory, 0)
  const row = () => read((db) => getSessionWorker(db, 'worker')!)
  const events = () => read((db) => db.prepare<[], { type: string; dedupe_key: string; detail_json: string }>(
    'SELECT type, dedupe_key, detail_json FROM herdr_events ORDER BY seq',
  ).all())
  const turns = () => read((db) => db.prepare<[], { detail_json: string }>(`
    SELECT detail_json FROM herdr_events WHERE type = 'action' AND worker_id IS NULL ORDER BY seq
  `).all().map(({ detail_json }) => JSON.parse(detail_json)))
  const enqueue = () => write(({ db }) => {
    needsHerdrInput(db, getSessionWorker(db, 'worker')!, 'blocked', Date.now() - 2000)
    db.prepare("UPDATE herdr_sessions SET wake_at = 0 WHERE id = 'session'").run()
  })
  const history: InferenceRequest['context']['history'][number][] = []
  const coordinator = (script: Options['infer'],
    background: Options['runInBackground'] = (attempt, signal) => attempt(signal),
    syncMessage: Options['syncMessage'] = async ({ content }) => { synchronized.push(content) }, preferences = () => '',
    coordinatorStore = store, clock = Effect.runSync(Clock.Clock)) =>
    new HerdrCoordinator({
      store: coordinatorStore, gateway, clock, directory, enabled: () => true, context: async () => ({ message: origin, history: [...history] }),
      preferences, runInBackground: background, infer: script, syncMessage, orchestration,
    })
  const apply = (request: InferenceRequest, name: string, input: object) => request.tools.find((tool) => tool.name === name)!.execute(input)
  const answer = (request: InferenceRequest, basis: object, keys = ['Enter'], token = herdrScreenFingerprints(screen).screenToken) =>
    apply(request, 'answer_worker', { worker: 'worker', keys, basis, screenToken: token })
  return { directory, repo, origin, gateway, store, orchestration, agents, placements, row, events, turns, enqueue, coordinator, history, inputs, synchronized, live, write, read, answer, apply,
    setScreen(value: string) { screen = value } }
}

test('Observer dedupes observations, requeues on intervention, detects stalled, completion and pane close', async (t) => {
  const r = await rig(t)
  const observer = new HerdrObserver(r.store, r.gateway, () => true)
  t.after(() => observer.stop())
  const now = Date.now()
  const poll = async (ts: number) => observer.observe([await r.row()], [r.live], new Set(), ts)
  await poll(now)
  await poll(now + 4000)
  assert.equal((await r.events()).length, 1)
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET auto_streak = 1, same_block_count = 1, block_hash = 'previous'"))
  await poll(now + 8000)
  assert.deepEqual((await r.events()).map(({ dedupe_key }) => dedupe_key), [
    'worker:needs_input:blocked:7:0', 'worker:needs_input:blocked:7:1',
  ])
  r.live.status = 'idle'
  await poll(now + 9000)
  await poll(now + 53_999)
  assert.equal((await r.events()).length, 2)
  await poll(now + 54_000)
  assert.equal((await r.events()).at(-1)?.dedupe_key, 'worker:needs_input:stalled:7:1')
  r.live.completionSeq++
  await poll(now + 55_000)
  const worker = await r.row()
  assert.equal(worker.state, 'completed')
  assert.deepEqual([worker.autoStreak, worker.sameBlockCount, worker.blockHash], [0, 0, null])
  observer.onPaneEvent({ event: 'pane_closed', paneId: r.live.paneId })
  for (let spin = 0; spin < 50 && (await r.row()).state !== 'exited'; spin++) await delay(5)
  assert.equal((await r.row()).state, 'exited')
  assert.equal((await r.events()).at(-1)?.dedupe_key, 'worker:exited:term')
})

test('Coordinator closes the tool surface and requires trusted quotes and fresh identity and screen', async (t) => {
  const r = await rig(t)
  r.history.push(await r.write((tx) => postUserMessage(tx, '选第一个')))
  r.history.push(await r.write((tx) => postAssistantMessage(tx, null, '允许删除重要数据', [{ kind: 'herdr_question' }])))
  r.setScreen('允许删除重要数据\n允许离开工作区')
  await r.enqueue()
  const coordinator = r.coordinator(async (req) => {
    assert.equal(req.customToolsOnly, true)
    assert.deepEqual(req.tools.map(({ name }) => name), ['read_worker', 'read_file', 'answer_worker', 'prompt_worker', 'spawn_worker', 'note', 'escalate_to_user', 'deliver_final'])
    assert.match(req.coordinationPrompt!.prompt, /<untrusted_terminal worker="worker">/)
    const rejected = { status: 'rejected', reason: '依据不在可信上下文内，或当前工位已越过启动阶段。' }
    assert.deepEqual(await r.answer(req, { kind: 'startup_guard' }), rejected)
    assert.deepEqual(await r.answer(req, { kind: 'answered_in_context', quote: '允许删除重要数据' }), rejected)
    assert.deepEqual(await r.answer(req, { kind: 'answered_in_context', quote: '允许离开工作区' }), rejected)
    const basis = { kind: 'answered_in_context', quote: '选第一个' }
    assert.match(JSON.stringify(await r.answer(req, basis, ['Enter'], 'stale')), /屏幕已变化/)
    r.live.terminalId = 'replacement'
    assert.match(JSON.stringify(await r.answer(req, basis)), /工位身份已变化/)
    r.live.terminalId = 'term'
    assert.deepEqual(await r.answer(req, basis), { status: 'sent' })
    return '自由回复无需入库'
  })
  await coordinator.run('session')
  assert.deepEqual(r.inputs, [{ keys: ['Enter'] }])
  assert.deepEqual(r.synchronized, [])
  assert.equal(await r.read((db) => db.prepare('SELECT count(*) FROM messages').pluck().get()), 3)
})

test('both fingerprints ignore only whole readings in terminal status positions', () => {
  for (const [before, after] of [
    ['2m 43s', '2m 44s'],
    ['1h 02m 03s', '1h 02m 04s'],
    ['2m 43s · ctrl+c', '2m 44s · ctrl+c'],
    ['Asking user · 2m 43s · ctrl+c', 'Asking user · 2m 44s · ctrl+c'],
    ['Waiting for background agents · 3m 36s · 99.3 KiB', 'Waiting for background agents · 3m 37s · 101.4 KiB'],
    ['⠋ 5s, 900 tokens', '⠛ 6s, 1200 tokens'],
    ['⠋', '⠛'],
    ['⠋ 5s, 900 tokens · ctrl+c', '⠛ 6s, 1200 tokens · ctrl+c'],
    ['⠋ Asking user · ctrl+c', '⠛ Asking user · ctrl+c'],
    ['⠋ Transfer | 120ms, 1.2k tok | 500 KB | 42% | 01:02:03', '⠛ Transfer | 45s, 1.3k tok | 1.4 MB | 43% | 01:02:04'],
    ['Transfer · 1.2 MiB', 'Transfer · 1.3 MiB'],
    ['Session: 250.22 AIC used', 'Session: 250.23 AIC used'],
    ['Session: 250.22 AIC used · ctrl+c', 'Session: 250.23 AIC used · ctrl+c'],
    ['> 1. Keep  2m 43s', '> 1. Keep     2m 44s'],
  ] as const) {
    const snapshot = (line: string) => herdrScreenFingerprints(`> 1. Continue\n  2. Stop\n${line}`)
    assert.deepEqual(snapshot(before), snapshot(after), before)
  }
})

test('fingerprints change for menu actions and meaningful numbers even near telemetry', () => {
  for (const [before, after] of [
    ['> 1. Keep\n  2. Stop', '  1. Keep\n> 2. Stop'],
    ['> 1. Keep  2m 43s', '> 1. Stop  2m 44s'],
    ['> 1. Keep', '> 3. Keep'],
    ['> 1. /tmp/a-2', '> 1. /tmp/a-3'],
    ['Delete 2 files', 'Delete 3 files'],
    ['port 3000', 'port 3001'],
    ['Update v1.2.3', 'Update v1.2.4'],
    ['Commit a12b34d', 'Commit a12b35d'],
    ['Error at example.ts:79 · 5s', 'Error at example.ts:80 · 6s'],
    ['Error: retry after 5s', 'Error: retry after 10s'],
    ['等待 5 秒', '等待 10 秒'],
    ['> 1. Wait 5s', '> 1. Wait 10s'],
    ['  2. Wait · 5s', '  2. Wait · 10s'],
    ['  A. Wait | 5s', '  A. Wait | 10s'],
    ['[Y] Wait · 5s', '[Y] Wait · 10s'],
    ['● Wait · 5s', '● Wait · 10s'],
    ['[✓] Wait · 5s', '[✓] Wait · 10s'],
    ['(1) Wait · 5s', '(1) Wait · 10s'],
    ['(A) Wait | 5s', '(A) Wait | 10s'],
    ['1、Wait · 5s', '1、Wait · 10s'],
    ['⠋', ''],
    ['⠋ 1. Keep', '⠛ 1. Keep'],
    ['> 1.  5s', '> 1.  10s'],
    ['> 1. Allocate  500 MB', '> 1. Allocate  600 MB'],
    ['Quota is 500 MB', 'Quota is 600 MB'],
    ['| Quota | 42% |', '| Quota | 43% |'],
    ['| 42% |', '| 43% |'],
    ['42% | Revenue', '43% | Revenue'],
    ['500 KB | Max size', '600 KB | Max size'],
    ['5s | Max wait', '10s | Max wait'],
    ['42% · Revenue', '43% · Revenue'],
    ['> 1. Keep\n  2. Stop', '> 1. Keep'],
    ['Asking user · 5s · ctrl+c', 'Asking user · 6s · Enter'],
  ] as const) {
    const one = herdrScreenFingerprints(before)
    const two = herdrScreenFingerprints(after)
    assert.notEqual(one.screenToken, two.screenToken, before)
    assert.notEqual(one.blockHash, two.blockHash, before)
  }
})

test('long near-matches stay out of telemetry parsing', () => {
  const padded = `Report${' '.repeat(65_536)}`
  const digits = '9'.repeat(65_536)
  assert.notEqual(herdrScreenFingerprints(`${padded}${digits}ms remaining`).screenToken,
    herdrScreenFingerprints(`${padded}${digits}ns remaining`).screenToken)
})

const numbered = '> 1. Allow\n  2. Deny\n'
const timer = (time: string) => numbered + '\n○ Asking user ... ' + time
const trusted = { kind: 'answered_in_context', quote: '请完成测试目标。' }
type Rig = Awaited<ReturnType<typeof rig>>
const readToken = async (r: Rig, req: InferenceRequest) =>
  (await r.apply(req, 'read_worker', { worker: 'builder' }) as { screenToken: string }).screenToken
const actions = async (r: Rig) => (await r.events()).map((e) => JSON.parse(e.detail_json)).filter((e) => e.action)

test('only the final circular timer below a numbered menu may redraw', async () => {
  for (const dot of '○●◌◯◦•') for (const separator of [' ... ', '… ', '... ', ' · ']) {
    const screen = (time: string) => herdrScreenFingerprints(numbered + dot + ' Status' + separator + time + ' · help\n\n')
    assert.deepEqual(screen(' 9s'), screen('10s'))
    assert.deepEqual(screen('59s'), screen('1m 0s'))
  }
  const startup = await readFile(new URL('fixtures/screens/startup-pending.txt', import.meta.url), 'utf8')
  for (const screen of [
    '● Wait · 5s\n○ Cancel', '● Wait ... 5s\n○ Cancel', '> ● Wait · 5s\n  ○ Cancel', '● Wait · 5s\n\n○ Cancel',
    '● Wait · 5s\n  details\n○ Cancel', '● Wait · 5s\n\t○ Cancel', '○ Wait · 5s\n☐ Cancel', '○ Wait · 5s',
    '◌ Wait · 5s', '○ Wait ... 5s', '● Wait ·  5s', '> 1. Wait ...  5s', '  2. Wait ·  5s', '[abc] TTL (5s)',
    '1. Only\n○ Status ... 5s', '○ Other\n' + timer('5s'), timer('5s') + '\nNext', numbered + '○ Status ·5s',
    numbered + '○ Status· 5s', numbered + '○ Status 5s', timer('5s remaining'), timer('5s)'),
    numbered + '○ Status ... 5s\n○ Cancel', '● Read(a.ts)\n○ Status ... 5s', startup.replace('2 s', '5s'),
  ]) {
    const a = herdrScreenFingerprints(screen)
    const b = herdrScreenFingerprints(screen.replace('5s', '10s'))
    assert.notEqual(a.screenToken, b.screenToken, screen)
    assert.notEqual(a.blockHash, b.blockHash, screen)
  }
  const baseline = herdrScreenFingerprints(timer('19s'))
  for (const changed of [timer('20s').replace('○', '●'), timer('20s · help'), timer('20s').replace('Allow', 'Delete')]) {
    assert.notEqual(baseline.screenToken, herdrScreenFingerprints(changed).screenToken)
  }
  const tail = '\nline'.repeat(40)
  const first = herdrScreenFingerprints('A' + tail)
  const second = herdrScreenFingerprints('B' + tail)
  assert.equal(first.blockHash, second.blockHash)
  assert.notEqual(first.screenToken, second.screenToken)
})

test('adversarial lines preserve meaningful digits within a bounded subprocess', () => {
  const script = [
    "import { herdrScreenFingerprints as fp } from './src/contexts/brain/herdr-worker-io.ts'",
    "import assert from 'node:assert/strict'",
    "for (const part of ['.', '(', '()', '9', ' · ', '... ', '\\t', '\\x01\\x1b[0m']) {",
    "  const prefix = '> 1. A\\n  2. B\\n○ ' + part.repeat(65536)",
    "  assert.notEqual(fp(prefix + '5s)').screenToken, fp(prefix + '10s)').screenToken)",
    "  assert.notEqual(fp(prefix + '5s remaining').blockHash, fp(prefix + '10s remaining').blockHash)",
    "}",
  ].join('\n')
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
    { cwd: new URL('../', import.meta.url), timeout: 15_000, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})

test('a settled batch and fresh coordinator cannot replay confirmations on the same stage', async (t) => {
  for (const payload of [{ keys: ['Enter'] }, { keys: ['Down', 'Enter'] }, { text: 'yes' }]) {
    const r = await rig(t)
    const results: unknown[] = []
    for (const seconds of [19, 21]) {
      r.setScreen(timer(seconds + 's'))
      await r.enqueue()
      await r.coordinator(async (req) => {
        const screenToken = await readToken(r, req)
        r.setScreen(timer(seconds + 1 + 's'))
        results.push(await r.apply(req, 'answer_worker', { worker: 'worker', basis: trusted, screenToken, ...payload }))
      }).run('session')
    }
    assert.deepEqual(results[0], { status: 'sent' })
    assert.match(JSON.stringify(results[1]), /可能已经送达/)
    assert.equal(r.inputs.length, 1)
    assert.equal((await actions(r)).length, 1)
    const row = await r.row()
    assert.deepEqual([row.autoStreak, row.sameBlockCount], [1, 1])
  }
})

test('automatic answers allow one trailing Enter only and retain the navigation breaker', async (t) => {
  const r = await rig(t)
  const results: unknown[] = []
  for (const second of [19, 20, 21]) {
    r.setScreen(timer(second + 's'))
    await r.enqueue()
    await r.coordinator(async (req) => {
      const token = await readToken(r, req)
      if (second === 19) for (const keys of [['Enter', 'Enter'], ['enter', 'Down']]) {
        results.push(await r.answer(req, trusted, keys, token))
      }
      results.push(await r.answer(req, trusted, ['Down'], token))
    }).run('session')
  }
  assert.deepEqual(r.inputs, [{ keys: ['Down'] }, { keys: ['Down'] }])
  assert.equal((await r.row()).sameBlockCount, 2)
  assert.match(JSON.stringify(results.at(-1)), /自动干预额度/)
})

test('a missing, failed, torn or superseded read cannot authorize an answer', async (t) => {
  for (const mode of ['missing', 'pre-read failure', 'failed reread', 'torn read', 'new stage', 'new token', 'torn answer']) {
    const r = await rig(t)
    const previous = herdrScreenFingerprints(await r.gateway.readVisiblePane()).screenToken
    if (mode === 'missing') {
      await r.write(({ db }) => recordHerdrEvent(db, { id: null, sessionId: 'session' }, 'milestone', 'side', {}, Date.now() - 2000))
    } else await r.enqueue()
    const failRead = () => t.mock.method(r.gateway, 'readPane', async () => { throw new Error('fixture') }, { times: 1 })
    if (mode === 'pre-read failure') failRead()
    const results: unknown[] = []
    await r.coordinator(async (req) => {
      const change = () => t.mock.method(r.gateway, 'readVisiblePane', async () => {
        r.live.stateChangeSeq += 2
        return r.gateway.readPane()
      }, { times: 1 })
      if (mode === 'failed reread') failRead()
      if (mode === 'torn read') change()
      if (mode === 'new token') r.setScreen('other')
      if (!['missing', 'pre-read failure'].includes(mode)) results.push(await r.apply(req, 'read_worker', { worker: 'builder' }))
      if (mode === 'new token') r.setScreen('> 1. A\n  2. B\n⠋ 5s')
      if (mode === 'new stage') r.live.stateChangeSeq += 2
      if (mode === 'torn answer') change()
      results.push(await r.answer(req, trusted, ['Enter'], previous))
    }).run('session')
    if (mode === 'torn read') assert.match(JSON.stringify(results[0]), /工位状态已变化/)
    assert.match(JSON.stringify(results.at(-1)), /重新读取/, mode)
    assert.deepEqual(r.inputs, [], mode)
    assert.deepEqual(await actions(r), [], mode)
  }
})

test('the journal uses verified live sequences and separates new stages from changed questions', async (t) => {
  for (const mode of ['catch-up', 'state', 'completion', 'question']) {
    const r = await rig(t)
    r.live.stateChangeSeq = 9
    r.live.completionSeq = 2
    await r.enqueue()
    const results: unknown[] = []
    await r.coordinator(async (req) => {
      results.push(await r.answer(req, trusted, ['Enter'], await readToken(r, req)))
      await r.write(({ db }) => db.exec('UPDATE herdr_workers SET seen_state_seq = 9, seen_completion_seq = 2'))
      if (mode === 'state') r.live.stateChangeSeq++
      if (mode === 'completion') r.live.completionSeq++
      if (mode === 'question') r.setScreen('Q2')
      results.push(await r.answer(req, trusted, ['Enter'], await readToken(r, req)))
    }).run('session')
    const [first] = await actions(r)
    assert.deepEqual([first.stateChangeSeq, first.completionSeq, first.outcome], [9, 2, 'sent'])
    assert.equal(r.inputs.length, mode === 'catch-up' ? 1 : 2, mode)
    if (mode === 'catch-up') assert.match(JSON.stringify(results[1]), /可能已经送达/)
  }
})

test('legacy confirms survive changed hashes and unknown pending stages require evidence of progress', async (t) => {
  const hash = (s: string) => createHash('sha256').update(s).digest('hex')
  for (const [outcome, old, now, boundary, send] of [
    ['pending', undefined, 8, '', false], ['sent', undefined, 8, '', false],
    ['sent', undefined, 8, 'completed', true], ['pending', undefined, 8, 'user_reply', true],
    ['sent', null, 0, '', true], ['sent', null, null, '', false], ['pending', null, 0, '', false],
    ['pending', 7, null, '', false], ['pending', 7, 0, '', false], ['pending', 7, 8, '', true],
    ['pending', 0, 0, '', false], ['refused', 7, 7, '', true],
  ] as const) {
    const r = await rig(t)
    Object.assign(r.live, { stateChangeSeq: now })
    r.setScreen(timer('21s'))
    await r.write(({ db }) => {
      const row = getSessionWorker(db, 'worker')!
      recordHerdrEvent(db, row, 'action', 'prior', {
        action: 'answer_worker', inputHash: hash(JSON.stringify({ keys: ['Enter'] })), batch: [0], outcome,
        screenToken: old === undefined ? hash(timer('19s')) : herdrScreenFingerprints(timer('19s')).screenToken,
        completionSeq: 1, ...(old === undefined ? {} : { stateChangeSeq: old }),
      })
      if (boundary) recordHerdrEvent(db, row, boundary, 'later', {}, Date.now() - 2000)
    })
    await r.enqueue()
    let result: unknown
    await r.coordinator(async (req) => { result = await r.answer(req, trusted, ['Enter'], await readToken(r, req)) }).run('session')
    assert.equal(r.inputs.length, Number(send), JSON.stringify({ outcome, old, now, boundary, result }))
    if (!send) assert.match(JSON.stringify(result), /可能已经送达/)
  }
})

test('prompt readiness is rechecked across screen reads and after file staging', async (t) => {
  for (const mode of ['interactiveReady', 'launchPending', 'staged']) {
    const r = await rig(t)
    r.live.status = 'idle'
    await r.enqueue()
    let result: unknown
    await r.coordinator(async (req) => {
      const get = r.gateway.getAgent
      let reads = 0
      t.mock.method(r.gateway, 'getAgent', async (pane: string) => {
        if (++reads === (mode === 'staged' ? 3 : 2)) {
          if (mode === 'launchPending') r.live.launchPending = true
          else r.live.interactiveReady = false
        }
        return get(pane)
      })
      result = await r.apply(req, 'prompt_worker', { worker: 'worker', text: mode === 'staged' ? 'x'.repeat(16001) : 'follow up' })
    }).run('session')
    assert.match(JSON.stringify(result), /工位状态已变化|未准备好/, mode)
    assert.deepEqual(r.inputs, [])
  }
})

test('observer conflict at reservation or dispatch prevents input without rejecting catch-up', async (t) => {
  for (const timing of ['before', 'after', 'settled', 'completion', 'catch-up']) {
    const r = await rig(t)
    await r.enqueue()
    const update = () => r.write(({ db }) => {
      if (timing === 'settled') db.exec("UPDATE herdr_workers SET state = 'completed'")
      else if (timing === 'completion') db.exec('UPDATE herdr_workers SET seen_completion_seq = 2')
      else db.exec('UPDATE herdr_workers SET seen_state_seq = 9')
    })
    const store: typeof r.store = {
      ...r.store,
      write: (fn) => r.store.write(fn).pipe(Effect.tap(() => Effect.promise(async () => {
        if (timing === 'after' && (await r.row()).autoStreak === 1) await update()
      }))),
    }
    if (timing === 'catch-up') r.live.stateChangeSeq = 9
    let result: unknown
    await r.coordinator(async (req) => {
      const token = await readToken(r, req)
      const read = r.gateway.readVisiblePane
      if (timing !== 'after') t.mock.method(r.gateway, 'readVisiblePane', async () => { await update(); return read() })
      result = await r.answer(req, trusted, ['Enter'], token)
    }, undefined, undefined, undefined, store).run('session')
    assert.equal(r.inputs.length, Number(timing === 'catch-up'), timing)
    const expected = timing === 'after' ? ['pending'] : timing === 'catch-up' ? ['sent'] : []
    assert.deepEqual((await actions(r)).map((a) => a.outcome), expected)
    if (timing !== 'catch-up') assert.match(JSON.stringify(result), /工位.*变化/)
  }
})

test('journal evidence cannot replace a fresh pre-read after recovery', async (t) => {
  const r = await rig(t)
  await r.enqueue()
  await r.coordinator(async (req) => r.answer(req, trusted, ['Down'], await readToken(r, req))).run('session')
  await r.enqueue()
  t.mock.method(r.gateway, 'readPane', async () => { throw new Error('fixture') }, { times: 1 })
  const results: unknown[] = []
  await r.coordinator(async (req) => {
    const log = req.coordinationPrompt!.prompt.split('动作流水：')[1].split('\n')[0]
    const old = JSON.parse(JSON.parse(log)[0].detail).screenToken
    results.push(await r.answer(req, trusted, ['Down'], old))
    results.push(await r.answer(req, trusted, ['Down'], await readToken(r, req)))
  }).run('session')
  assert.match(JSON.stringify(results[0]), /重新读取/)
  assert.deepEqual(results[1], { status: 'sent' })
  assert.deepEqual(r.inputs, [{ keys: ['Down'] }, { keys: ['Down'] }])
})

test('non-submitting text and follow-up prompts retain cross-batch retries', async (t) => {
  for (const prompt of [false, true]) {
    const r = await rig(t)
    r.live.stateChangeSeq = 9
    r.live.completionSeq = 2
    for (let i = 0; i < 2; i++) {
      r.live.status = 'idle'
      await r.write(({ db }) => recordHerdrEvent(db, getSessionWorker(db, 'worker')!, 'milestone', String(i), {}, Date.now() - 2000))
      await r.coordinator(async (req) => {
        if (prompt) return r.apply(req, 'prompt_worker', { worker: 'worker', text: 'next' })
        return r.apply(req, 'answer_worker', { worker: 'worker', text: 'next', submit: false, basis: trusted, screenToken: await readToken(r, req) })
      }).run('session')
    }
    assert.equal(r.inputs.length, 2)
    assert.deepEqual((await actions(r)).map((a) => [a.outcome, a.stateChangeSeq, a.completionSeq]), [['sent', 9, 2], ['sent', 9, 2]])
  }
})

test('answer_worker fences semantic changes, dedupes redraws and allows a new stage with the same screen', async (t) => {
  const r = await rig(t)
  r.history.push(await r.write((tx) => postUserMessage(tx, '选第一个')))
  const basis = { kind: 'answered_in_context', quote: '选第一个' }
  const screen = (label: string, seconds: number) => `> 1. ${label}\nAsking user · 2m ${seconds}s · ctrl+c`
  r.setScreen(screen('Wait 5s', 43))
  await r.enqueue()
  await r.coordinator(async (request) => {
    const { screenToken } = await r.apply(request, 'read_worker', { worker: 'worker' }) as { screenToken: string }
    r.setScreen(screen('Wait 10s', 44))
    assert.match(JSON.stringify(await r.answer(request, basis, ['Enter'], screenToken)), /屏幕已变化/)
    r.setScreen(screen('Wait 5s', 45))
    assert.deepEqual(await r.answer(request, basis, ['Enter'], screenToken), { status: 'sent' })
    r.setScreen(screen('Wait 5s', 46))
    assert.match(JSON.stringify(await r.answer(request, basis, ['Enter'], screenToken)), /可能已经送达/)
  }).run('session')
  assert.deepEqual(r.inputs, [{ keys: ['Enter'] }])

  await observeCompletion(r)
  r.live.status = 'blocked'
  r.live.stateChangeSeq++
  const observer = new HerdrObserver(r.store, r.gateway, () => true)
  t.after(() => observer.stop())
  await observer.observe([await r.row()], [r.live], new Set(), Date.now() - 2000)
  r.setScreen(screen('Wait 5s', 47))
  await r.enqueue()
  await r.coordinator(async (request) => {
    const { screenToken } = await r.apply(request, 'read_worker', { worker: 'worker' }) as { screenToken: string }
    assert.deepEqual(await r.answer(request, basis, ['Enter'], screenToken), { status: 'sent' })
  }).run('session')
  assert.deepEqual(r.inputs, [{ keys: ['Enter'] }, { keys: ['Enter'] }])
})

test('automatic actions stop on attempt four or after two visits to one block', async (t) => {
  const r = await rig(t)
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET state = 'starting'"))
  let outcome: unknown
  const coordinator = r.coordinator(async (req) => { outcome = await r.answer(req, { kind: 'startup_guard' }, ['Down']) })
  for (const screen of ['> 1\n  2\n  3', '  1\n> 2\n  3', '  1\n  2\n> 3', '> 1\n  2\n  3']) {
    r.setScreen(screen)
    await r.enqueue()
    await coordinator.run('session')
  }
  assert.equal(r.inputs.length, 3)
  assert.match(JSON.stringify(outcome), /自动干预额度/)
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET auto_streak = 0, same_block_count = 0, block_hash = NULL, seen_state_seq = 8"))
  for (const screen of ['> 1\n⠋ 1s', '> 1\n⠙ 2s', '> 1\n⠹ 3s']) {
    r.setScreen(screen)
    await r.enqueue()
    await coordinator.run('session')
  }
  assert.equal(r.inputs.length, 5)
  assert.equal((await r.row()).sameBlockCount, 2)
  assert.match(JSON.stringify(outcome), /自动干预额度/)
})

test('escalation preserves prose and parks the Worker; a later user reply clears all counters', async (t) => {
  const r = await rig(t)
  const question = '工位问：「金额字段选哪种？」\n\n> A. `整数分`\n> B. 元\n\n建议 A。\n' + '现有接口用分。'.repeat(125)
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET auto_streak = 1, same_block_count = 1, block_hash = 'old'"))
  await r.enqueue()
  const coordinator = r.coordinator(async (req) => {
    assert.match(JSON.stringify(await r.apply(req, 'escalate_to_user', { workers: ['worker'], message: question })), /parked/)
    assert.match(JSON.stringify(await r.answer(req, { kind: 'startup_guard' })), /等待用户答复/)
  })
  await coordinator.run('session')
  const parked = await r.row()
  assert.ok(parked.questionMessageId)
  assert.equal(parked.autoStreak, 1)
  assert.deepEqual(r.synchronized, [question])
  const message = await r.read((db) => db.prepare<[string], { content: string; refs_json: string }>(
    'SELECT content, refs_json FROM messages WHERE id = ?').get(parked.questionMessageId!)!)
  assert.equal(message.content, question)
  assert.deepEqual(JSON.parse(message.refs_json)[0], { kind: 'herdr_question', scope: 'worker', sessionId: 'session', workerIds: ['worker'] })
  assert.deepEqual(r.inputs, [])
  const reply = await r.write((tx) => postUserMessage(tx, '选第一个'))
  const tool = herdrReplyTool({ ...r, messageId: reply.id, threadId: null, isAccepting: () => true, wake() {} })
  assert.deepEqual(await tool.execute({ worker: 'worker', text: reply.content }), { status: 'sent' })
  assert.deepEqual(r.inputs, [{ text: reply.content, keys: ['Enter'] }])
  const unparked = await r.row()
  assert.deepEqual([unparked.questionMessageId, unparked.autoStreak, unparked.sameBlockCount, unparked.blockHash], [null, 0, 0, null])
  assert.equal((await r.events()).at(-1)?.dedupe_key, `worker:user_reply:${reply.id}`)
})

test('an interrupted attempt re-reads the epoch, screen and latest conversation without repeating input', async (t) => {
  const r = await rig(t)
  r.history.push(await r.write((tx) => postUserMessage(tx, '选第一个')))
  let runs = 0
  let interruption: AbortController
  await r.enqueue()
  const coordinator = r.coordinator(async (req) => {
    runs++
    if (runs === 1) {
      assert.match(req.coordinationPrompt!.prompt, /选第一个/)
      assert.deepEqual(await r.answer(req, { kind: 'answered_in_context', quote: '选第一个' }), { status: 'sent' })
      interruption.abort()
      return
    }
    assert.match(req.coordinationPrompt!.prompt, /先等等/)
    assert.match(req.coordinationPrompt!.prompt, /新屏幕/)
    assert.match(req.coordinationPrompt!.prompt, /answer_worker/)
    assert.match(JSON.stringify(await r.answer(req, { kind: 'answered_in_context', quote: '选第一个' }, ['Enter'],
      herdrScreenFingerprints('> 1. A\n  2. B\n⠋ 5s').screenToken)), /屏幕已变化/)
  }, async (attempt) => {
    interruption = new AbortController()
    await attempt(interruption.signal)
    r.history.push(await r.write((tx) => {
      tx.db.exec('UPDATE herdr_sessions SET epoch = epoch + 1')
      return postUserMessage(tx, '先等等')
    }))
    r.setScreen('新屏幕')
    await attempt(new AbortController().signal)
  })
  await coordinator.run('session')
  assert.equal(runs, 2)
  assert.equal(r.inputs.length, 1)
  assert.deepEqual((await r.turns()).map(({ outcome, attempt }) => [outcome, attempt]), [['aborted', 1], ['tool_rejected', 1]])
})

test('read_file checks physical roots, Agent Home and dotenv files', async (t) => {
  const r = await rig(t)
  await mkdir(join(r.directory, 'artifacts'))
  await writeFile(join(r.directory, 'artifacts', 'report.md'), '报告')
  await writeFile(join(r.directory, 'private'), 'private')
  await writeFile(join(r.repo, '.env.local'), 'private')
  await symlink(join(r.directory, 'private'), join(r.repo, 'alias'))
  await symlink(join(r.directory, 'private'), join(r.directory, 'artifacts', 'alias'))
  await assert.rejects(readHerdrFile(r.directory, [r.repo], join(r.repo, 'alias')), { code: 'forbidden_path' })
  await assert.rejects(readHerdrFile(r.directory, [r.repo], join(r.directory, 'artifacts', 'alias')), { code: 'forbidden_path' })
  await assert.rejects(readHerdrFile(r.directory, [r.repo], join(r.repo, '.env.local')), { code: 'forbidden_path' })
  assert.equal(await readHerdrFile(r.directory, [r.repo], join(r.directory, 'artifacts', 'report.md')), '报告')
})

test('startup answer and initial prompt keep the current session without a chat reply', async (t) => {
  const r = await rig(t)
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET state = 'starting'"))
  await r.enqueue()
  const coordinator = r.coordinator(async (req) => {
    assert.deepEqual(await r.answer(req, { kind: 'startup_guard' }), { status: 'sent' })
    r.live.status = 'idle'
    r.setScreen('输入任务')
    assert.deepEqual(await r.apply(req, 'prompt_worker', { worker: 'worker' }), { status: 'working' })
  })
  await coordinator.run('session')
  assert.deepEqual(r.inputs, [{ keys: ['Enter'] }, { target: 'w1:p1', prompt: '原始任务', waitForStart: true }])
  assert.equal((await r.row()).sessionId, 'session')
  assert.equal((await r.row()).state, 'working')
  assert.equal(await r.read((db) => db.prepare('SELECT count(*) FROM messages').pluck().get()), 1)
})

test('coordination can act at the old turn limit and deliver after it without a pause', async (t) => {
  const r = await rig(t)
  await r.write(({ db }) => db.exec("UPDATE herdr_sessions SET turn_count = turn_limit - 1; UPDATE herdr_workers SET state = 'starting'"))
  await r.enqueue()
  let action: unknown
  await r.coordinator(async (req) => {
    action = await r.answer(req, { kind: 'startup_guard' })
  }).run('session')
  assert.deepEqual(action, { status: 'sent' })
  await observeCompletion(r)
  await r.coordinator((req) => r.apply(req, 'deliver_final', { message: '交付完成。' })).run('session')
  assert.deepEqual(r.synchronized, ['交付完成。'])
  assert.deepEqual(await r.read((db) => db.prepare('SELECT turn_count, turn_limit, needs_attention FROM herdr_sessions').get()),
    { turn_count: 41, turn_limit: 40, needs_attention: 0 })
})

test('Observer revokes startup authorization after working or completion, including a later blocked screen', async (t) => {
  const r = await rig(t)
  const observer = new HerdrObserver(r.store, r.gateway, () => true)
  const observe = async () => observer.observe([await r.row()], [r.live], new Set(), Date.now() - 2000)
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET state = 'starting'"))
  r.live.status = 'working'
  await observe()
  assert.equal((await r.row()).state, 'working')
  r.live.status = 'blocked'
  r.live.stateChangeSeq++
  await observe()
  assert.equal((await r.row()).state, 'needs_input')
  let result: unknown
  await r.coordinator(async (request) => { result = await r.answer(request, { kind: 'startup_guard' }) }).run('session')
  assert.match(JSON.stringify(result), /越过启动阶段/)
  assert.deepEqual(r.inputs, [])

  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET state = 'starting'"))
  r.live.status = 'done'
  r.live.completionSeq++
  await observe()
  assert.equal((await r.row()).state, 'completed')
})

test('Observer immediately queues a late idle terminal with no prior automatic input', async (t) => {
  const r = await rig(t)
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET terminal_id = NULL, state = 'starting'"))
  assert.deepEqual(await r.events(), [])
  r.live.status = 'idle'
  const observer = new HerdrObserver(r.store, r.gateway, () => true)
  await observer.observe([await r.row()], [r.live], new Set(), Date.now())
  assert.equal((await r.row()).terminalId, r.live.terminalId)
  assert.deepEqual((await r.events()).map(({ dedupe_key }) => dedupe_key), ['worker:needs_input:startup:7:0'])
})

test('escalation redacts credentials, reserves space for options and caps the chat and Pi message', async (t) => {
  const r = await rig(t)
  const text = '工位停下了，token=secret-fixture\n\n' + '请查看背景。'.repeat(460)
  const options = ['继续使用原方案', '保存当前结果，password=another-secret-fixture']
  await r.enqueue()
  let result: unknown
  await r.coordinator(async (request) => {
    result = await r.apply(request, 'escalate_to_user', { workers: ['worker'], message: text, options })
  }).run('session')
  assert.match(JSON.stringify(result), /parked/)
  const [content] = await r.read((db) => db.prepare("SELECT content FROM messages WHERE role = 'assistant'").pluck().all()) as string[]
  assert.equal([...content!].length, 2000)
  assert.match(content!, /token=\[REDACTED\]/)
  assert.match(content!, /选项\n- 继续使用原方案\n- 保存当前结果，password=\[REDACTED\]$/)
  assert.doesNotMatch(content!, /secret-fixture/)
  assert.deepEqual(r.synchronized, [content])
})

test('a committed question survives foreground interruption and Pi sync failure without rejecting the tool', async (t) => {
  const r = await rig(t)
  let insideBackground = false
  let toolResult: unknown
  let syncCount = 0
  const interrupted = new AbortController()
  await r.enqueue()
  const coordinator = r.coordinator(async (request) => {
    toolResult = await r.apply(request, 'escalate_to_user', { workers: ['worker'], message: '请确认取舍。' })
    interrupted.abort()
  }, async (attempt) => {
    insideBackground = true
    try {
      await attempt(interrupted.signal)
      await attempt(new AbortController().signal)
    } finally {
      insideBackground = false
    }
  }, async () => {
    assert.equal(insideBackground, false)
    syncCount++
    throw new Error('fixture Pi write failure')
  })
  await coordinator.run('session')
  assert.match(JSON.stringify(toolResult), /parked/)
  assert.ok((await r.row()).questionMessageId)
  assert.equal(syncCount, 1)
  assert.equal(await r.read((db) => db.prepare("SELECT count(*) FROM messages WHERE role = 'assistant'").pluck().get()), 1)
})

test('a prompt reply to a parked needs_input worker resumes coordination', async (t) => {
  const r = await rig(t)
  await r.enqueue()
  await r.coordinator(async (request) => r.apply(request, 'escalate_to_user', { workers: ['worker'], message: '要继续吗？' })).run('session')
  assert.equal((await r.row()).state, 'needs_input')
  r.live.status = 'idle'
  const user = await r.write((tx) => postUserMessage(tx, '继续执行。'))
  const tool = herdrReplyTool({ ...r, messageId: user.id, threadId: null, isAccepting: () => true, wake() {} })
  assert.deepEqual(await tool.execute({ worker: 'worker', prompt: user.content }), { status: 'sent' })
  const row = await r.row()
  assert.equal(row.questionMessageId, null)
  assert.equal(row.state, 'working')
  assert.equal(row.sessionId, 'session')
  assert.ok((await r.events()).some(({ type }) => type === 'user_reply'))
})

test('pane exit preserves a parked question until the user replies without sending to the exited worker', async (t) => {
  const r = await rig(t)
  await r.enqueue()
  await r.coordinator(async (request) => r.apply(request, 'escalate_to_user', { workers: ['worker'], message: '要继续吗？' })).run('session')
  const questionId = (await r.row()).questionMessageId
  assert.ok(questionId)

  r.agents.clear()
  const observer = new HerdrObserver(r.store, r.gateway, () => true)
  await observer.observe([await r.row()], [], new Set([r.live.paneId]), Date.now())
  const exited = await r.row()
  assert.equal(exited.state, 'exited')
  assert.equal(exited.questionMessageId, questionId)
  assert.deepEqual((await r.read((db) => awaitingHerdrReplies(db, null))).map(({ worker }) => worker), ['worker'])

  const finals: unknown[] = []
  const coordinator = r.coordinator(async (request) => { finals.push(await r.apply(request, 'deliver_final', { message: '已结束。' })) })
  await r.write(({ db }) => db.exec("UPDATE herdr_sessions SET wake_at = 0; UPDATE herdr_events SET created_at = '2000-01-01T00:00:00.000Z'"))
  await coordinator.run('session')
  assert.match(JSON.stringify(finals[0]), /仍有工位未结算/)

  const user = await r.write((tx) => postUserMessage(tx, '不用再继续。'))
  const tool = herdrReplyTool({ ...r, messageId: user.id, threadId: null, isAccepting: () => true, wake() {} })
  assert.deepEqual(await tool.execute({ worker: 'worker', prompt: user.content }), { status: 'acknowledged' })
  assert.equal((await r.row()).questionMessageId, null)
  assert.deepEqual(r.inputs, [])
  await r.write(({ db }) => db.exec("UPDATE herdr_sessions SET wake_at = 0"))
  await coordinator.run('session')
  assert.match(JSON.stringify(finals.at(-1)), /"status":"delivered"/)
})

test('stop cannot commit between the final follow-up fence and gateway invocation', async (t) => {
  const r = await rig(t)
  const order: string[] = []
  r.live.status = 'done'
  r.gateway.promptAgent = async () => { order.push('prompt'); r.live.status = 'working' }
  const cleanup = r.orchestration.tools({ originMessageId: r.origin.id, threadId: null, onChange() {} })
    .find(({ name }) => name === 'herdr_cleanup')!
  const store: typeof r.store = {
    ...r.store,
    read: (read) => r.store.read(read).pipe(Effect.tap(() => Effect.promise(async () => {
      if (order.includes('stopped')) return
      const pending = (await r.events()).some(({ type, detail_json }) =>
        type === 'action' && JSON.parse(detail_json).action === 'prompt_worker')
      if (!pending) return
      assert.deepEqual(await cleanup.execute({ mode: 'stop', sessionId: 'session' }), { status: 'stopped', sessionId: 'session' })
      order.push('stopped')
    }))),
  }
  await r.write(({ db }) => {
    db.exec("UPDATE herdr_workers SET state = 'completed'")
    recordHerdrEvent(db, getSessionWorker(db, 'worker')!, 'completed', 'first-task', {}, Date.now() - 2000)
  })
  await r.coordinator(
    async (request) => r.apply(request, 'prompt_worker', { worker: 'worker', text: 'Follow up on the synthetic task.' }),
    undefined, undefined, undefined, store,
  ).run('session')
  assert.deepEqual(order, ['prompt', 'stopped'])
})

test('foreground stop increments the epoch and rejects all later tools and the pending commit', async (t) => {
  for (const selector of [{ sessionId: 'session' }, { workerId: 'worker' }]) await t.test(JSON.stringify(selector), async (t) => {
    const r = await rig(t)
    await r.enqueue()
    let changes = 0
    const cleanup = r.orchestration.tools({ originMessageId: r.origin.id, threadId: null, onChange() { changes++ } })
      .find(({ name }) => name === 'herdr_cleanup')!
    const results: unknown[] = []
    const coordinator = r.coordinator(async (request) => {
      results.push(await cleanup.execute({ mode: 'stop', ...selector }))
      for (const tool of request.tools) results.push(await tool.execute({}))
    })
    await coordinator.run('session')
    assert.deepEqual(results[0], { status: 'stopped', sessionId: 'session' })
    assert.equal(changes, 1)
    assert.equal(results.length, 9)
    for (const result of results.slice(1)) assert.match(JSON.stringify(result), /会话已变更/)
    const session = await r.read((db) => db.prepare<[], { status: string; epoch: number; closed_at: string }>(
      'SELECT status, epoch, closed_at FROM herdr_sessions').get()!)
    assert.equal(session.status, 'cancelled')
    assert.equal(session.epoch, 1)
    assert.ok(session.closed_at)
    assert.equal(await r.read((db) => db.prepare("SELECT handled_at FROM herdr_events WHERE type = 'needs_input'").pluck().get()), null)
    assert.deepEqual(r.inputs, [])
    assert.deepEqual(r.synchronized, [])
  })
})

test('an epoch change leaves the new attempt four failures before notifying and parking the stuck Worker', async (t) => {
  const r = await rig(t)
  let stale = true
  await r.enqueue()
  const coordinator = r.coordinator(async () => {
    if (stale) {
      await r.write(({ db }) => db.exec('UPDATE herdr_sessions SET epoch = epoch + 1'))
      return ''
    }
    throw new Error('unavailable token=never-share-this')
  })
  await coordinator.run('session')
  stale = false
  const wakeAt = () => r.read((db) => db.prepare('SELECT wake_at FROM herdr_sessions').pluck().get() as number)
  assert.equal(await wakeAt(), 0)
  for (let failures = 1; failures <= 4; failures++) {
    await r.write(({ db }) => db.exec('UPDATE herdr_sessions SET wake_at = 0'))
    await coordinator.run('session')
    assert.equal(r.synchronized.length, Number(failures === 4))
    if (failures === 1) assert.ok(await wakeAt() >= Date.now() + 3000 && await wakeAt() <= Date.now() + 4500)
  }
  assert.match(r.synchronized[0]!, /连续 4 次失败.*builder/)
  assert.doesNotMatch(r.synchronized[0]!, /never-share-this/)
  assert.ok((await r.row()).questionMessageId)
  assert.equal(await r.read((db) => db.prepare('SELECT needs_attention FROM herdr_sessions').pluck().get()), 1)
  await coordinator.run('session')
  assert.equal(r.synchronized.length, 1)
})

async function anotherWorker(r: Awaited<ReturnType<typeof rig>>, id: string, state: 'working' | 'completed') {
  const agent = { ...r.live, name: id, paneId: `w1:p${r.agents.size + 1}`, status: state === 'working' ? 'working' : 'done', terminalId: id }
  r.agents.set(agent.paneId, agent)
  await r.write(({ db }) => {
    const timestamp = new Date().toISOString()
    db.prepare(`INSERT INTO herdr_workers (id, origin_message_id, session_id, agent_name, kind, pane_id, terminal_id,
      cwd, control, owns_workspace, status, state, seen_completion_seq, created_at, updated_at)
      VALUES (?, ?, 'session', ?, 'fixture', ?, ?, ?, 'drive', 0, 'live', ?, ?, ?, ?)`)
      .run(id, r.origin.id, id, agent.paneId, agent.terminalId, r.repo, state, agent.completionSeq, timestamp, timestamp)
  })
  return agent
}

const pendingEvents = (r: Awaited<ReturnType<typeof rig>>) => r.read((db) => db.prepare<[], { worker_id: string | null; type: string }>(
  'SELECT worker_id, type FROM herdr_events WHERE handled_at IS NULL ORDER BY seq',
).all())

const wakeAt = (r: Awaited<ReturnType<typeof rig>>) =>
  r.read((db) => db.prepare<[], { wake_at: number }>('SELECT wake_at FROM herdr_sessions').get()!.wake_at)

async function observeCompletion(r: Awaited<ReturnType<typeof rig>>) {
  r.live.status = 'done'
  r.live.completionSeq++
  const observer = new HerdrObserver(r.store, r.gateway, () => true)
  await observer.observe([await r.row()], [r.live], new Set(), Date.now() - 2000)
}

test('a completed worker survives a text-only turn and delivers after the tool retry prompt', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const r = await rig(t)
  await observeCompletion(r)
  let attempts = 0
  const coordinator = r.coordinator(async (request) => {
    if (++attempts === 1) return '任务已完成。'
    assert.match(request.coordinationPrompt!.prompt, /必须调用.*deliver_final.*escalate_to_user.*自由文本/)
    return r.apply(request, 'deliver_final', { message: '这是最终交付。' })
  })

  await coordinator.run('session')
  assert.deepEqual(await pendingEvents(r), [{ worker_id: 'worker', type: 'completed' }])
  assert.equal(await wakeAt(r), Date.now() + 4000)
  assert.deepEqual(r.synchronized, [])
  await coordinator.run('session')
  assert.equal(attempts, 1)

  t.mock.timers.setTime(await wakeAt(r))
  await coordinator.run('session')
  assert.equal(attempts, 2)
  assert.deepEqual(await pendingEvents(r), [])
  assert.deepEqual(r.synchronized, ['这是最终交付。'])
  assert.equal(await r.read((db) => db.prepare('SELECT status FROM herdr_sessions').pluck().get()), 'delivered')
})

test('four failures preserve the events and pause exactly once with a classified notice', async (t) => {
  for (const [expected, notice, errorKind] of [
    ['unsettled', /没有调用成功的结算或推进动作/, 'no_progress'],
    ['tool_rejected', /工具调用被拒绝/, 'invalid_arguments'],
    ['infer_error', /模型调用失败/, 'InferenceError'],
    ['timeout', /单轮超时/, 'TimeoutError'],
  ] as const) await t.test(expected, async (t) => {
    t.mock.timers.enable({ apis: ['Date'] })
    const warn = t.mock.method(console, 'warn', () => {})
    const error = t.mock.method(console, 'error', () => {})
    const r = await rig(t)
    const clockRuntime = ManagedRuntime.make(TestClock.layer())
    t.after(() => clockRuntime.dispose())
    const clock = await clockRuntime.runPromise(Clock.Clock)
    await observeCompletion(r)
    const completionSeq = await r.read((db) => db.prepare("SELECT seq FROM herdr_events WHERE type = 'completed'").pluck().get())
    let attempts = 0
    let markStarted: () => void
    const coordinator = r.coordinator(async (request, signal) => {
      attempts++
      assert.deepEqual((await r.turns()).at(-1), { phase: 'preparing', outcome: 'running', attempt: attempts, events: [completionSeq] })
      if (expected === 'timeout') return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reportToolError(request, 'read_worker')
          reject(signal.reason)
        }, { once: true })
        markStarted()
      })
      if (expected === 'infer_error') throw new InferenceError({
        message: `Fixture inference outage token=private-provider-value ${'x'.repeat(300)}\nprivate-terminal-line`,
      })
      if (expected === 'tool_rejected') await r.apply(request, 'deliver_final', { invalid: 'private-tool-input' })
      return 'private-free-text'
    }, undefined, undefined, undefined, undefined, clock)
    for (const [index, backoff] of [4000, 8000, 16000, 0].entries()) {
      const started = new Promise<void>((resolve) => { markStarted = resolve })
      const running = coordinator.run('session')
      if (expected === 'timeout') {
        await started
        await clockRuntime.runPromise(TestClock.adjust('179 seconds'))
        assert.equal((await r.turns()).at(-1).outcome, 'running')
        await clockRuntime.runPromise(TestClock.adjust('1 second'))
      }
      await running
      assert.deepEqual(await pendingEvents(r), [{ worker_id: 'worker', type: 'completed' }])
      const details = (await r.turns()).at(-1)
      assert.deepEqual([details.phase, details.outcome, details.errorKind, details.attempt, details.events, details.durationMs],
        [expected === 'unsettled' || expected === 'tool_rejected' ? 'settlement' : 'inference',
          expected, errorKind, index + 1, [completionSeq], expected === 'timeout' ? 180_000 : 0])
      assert.equal(details.tools.length, expected === 'tool_rejected' ? 1 : 0)
      if (expected === 'tool_rejected') assert.deepEqual(details.tools[0], {
        name: 'deliver_final', status: 'rejected', errorKind: 'invalid_arguments', errorSummary: '工具参数不符合声明。',
      })
      if (backoff) {
        assert.equal(await wakeAt(r), Date.now() + backoff)
        assert.deepEqual(r.synchronized, [])
        t.mock.timers.setTime(await wakeAt(r))
      }
    }
    await coordinator.run('session')
    assert.equal(attempts, 4)
    assert.equal(await r.read((db) => activeHerdrSession(db, 'session')?.needsAttention), 1)
    assert.equal((await r.turns()).length, 4)
    assert.equal(r.synchronized.length, 1)
    assert.match(r.synchronized[0]!, /^后台协调连续 4 次失败，暂时无法继续。当前工位：builder/)
    assert.match(r.synchronized[0]!, notice)
    const logs = [...warn.mock.calls, ...error.mock.calls].map(({ arguments: args }) => args.at(-1))
    assert.deepEqual(logs.map(({ outcome }) => outcome), Array(4).fill(expected))
    assert.doesNotMatch(JSON.stringify([logs, await r.turns(), r.synchronized]), /private-(?:provider|terminal|tool|free)/)
    if (expected === 'infer_error') {
      assert.match(logs[0].errorSummary, /Fixture inference outage token=\[REDACTED\]/)
      assert.equal(logs[0].errorSummary.length, 240)
    }
  })
})

function reportToolError(request: InferenceRequest, toolName: string) {
  request.onActivity?.({ phase: 'thinking',
    step: { kind: 'tool', id: 'runtime-rejection', toolName, label: 'private-tool-input', status: 'error' } })
}

test('a tool rejected before execute is not mistaken for a missing tool call and unknown names are hidden', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const warn = t.mock.method(console, 'warn', () => {})
  const r = await rig(t)
  await observeCompletion(r)
  const coordinator = r.coordinator(async (request) => {
    reportToolError(request, 'private-unknown-tool-name')
    reportToolError(request, 'deliver_final')
    return ''
  })
  await coordinator.run('session')
  assert.deepEqual(await pendingEvents(r), [{ worker_id: 'worker', type: 'completed' }])
  assert.equal(await wakeAt(r), Date.now() + 4000)
  assert.deepEqual((await r.turns())[0].tools.map(({ name, status, errorKind }: Record<string, string>) => [name, status, errorKind]),
    [['(unknown tool)', 'rejected', 'tool_runtime_error'], ['deliver_final', 'rejected', 'tool_runtime_error']])
  assert.equal((await r.turns())[0].outcome, 'tool_rejected')
  const log = JSON.stringify(warn.mock.calls.map(({ arguments: args }) => args))
  assert.match(log, /deliver_final/)
  assert.doesNotMatch(log + JSON.stringify(await r.turns()), /private-(?:tool-input|unknown-tool-name)/)
})

test('read-only rejections do not block a valid observation, but failed advancement still does', async (t) => {
  for (const rejectedDelivery of [false, true]) await t.test(rejectedDelivery ? 'rejected delivery' : 'read-only recovery', async (t) => {
    const r = await rig(t)
    await anotherWorker(r, 'parallel', 'working')
    await observeCompletion(r)
    await r.coordinator(async (request) => {
      if (rejectedDelivery) assert.match(JSON.stringify(await r.apply(request, 'deliver_final', { message: 'Premature' })), /仍有工位未结算/)
      reportToolError(request, 'read_file')
      t.mock.method(r.gateway, 'readPane', async () => { throw new Error('Fixture read temporarily unavailable') }, { times: 1 })
      assert.match(JSON.stringify(await r.apply(request, 'read_worker', { worker: 'worker' })), /"status":"rejected"/)
      assert.ok(Object.hasOwn(await r.apply(request, 'read_worker', { worker: 'worker' }) as object, 'screenToken'))
      await r.apply(request, 'note', { text: '静待另一工位完成。' })
    }).run('session')
    const [turn] = await r.turns()
    assert.equal(turn.outcome, rejectedDelivery ? 'tool_rejected' : 'observing')
    if (rejectedDelivery) assert.match(turn.errorSummary, /^deliver_final:.*仍有工位未结算/)
    assert.deepEqual(turn.tools.slice(-4).map(({ name, status }: Record<string, string>) => [name, status]),
      [['read_file', 'rejected'], ['read_worker', 'rejected'], ['read_worker', 'ok'], ['note', 'ok']])
    assert.deepEqual(await pendingEvents(r), rejectedDelivery ? [{ worker_id: 'worker', type: 'completed' }] : [])
    assert.deepEqual(r.synchronized, [])
  })
})

test('runtime cancellation callbacks after delivery are not recorded as tool rejections', async (t) => {
  const r = await rig(t)
  await observeCompletion(r)
  await r.coordinator(async (request) => {
    assert.match(JSON.stringify(await r.apply(request, 'deliver_final', { message: '交付完成。' })), /"status":"delivered"/)
    reportToolError(request, 'note')
  }).run('session')
  assert.deepEqual((await r.turns()).map(({ outcome, tools }) => [outcome, tools]), [
    ['settled', [{ name: 'deliver_final', status: 'ok' }]],
  ])
  assert.deepEqual(r.synchronized, ['交付完成。'])
})

test('foreground preemption records an in-flight tool as interrupted and ignores cancellation callbacks', async (t) => {
  const r = await rig(t)
  const interrupted = new AbortController()
  const coordinator = r.coordinator(async (request) => {
    t.mock.method(r.gateway, 'readPane', async (_pane: string, _lines: number, signal: AbortSignal) => {
      interrupted.abort()
      signal.throwIfAborted()
      return ''
    })
    await r.apply(request, 'read_worker', { worker: 'worker' })
    reportToolError(request, 'note')
  }, (attempt) => attempt(interrupted.signal))
  await observeCompletion(r)
  await coordinator.run('session')
  assert.deepEqual((await r.turns()).map(({ outcome, tools }) => [outcome, tools]), [
    ['aborted', [{ name: 'read_worker', status: 'interrupted' }]],
  ])
  assert.deepEqual(await pendingEvents(r), [{ worker_id: 'worker', type: 'completed' }])
  assert.deepEqual(r.synchronized, [])
})

test('a committed session pause does not mask later inference failures or rearm retries', async (t) => {
  for (const [expected, failure] of [
    ['infer_error', new InferenceError({ message: 'Fixture inference failure after pause' })],
    ['timeout', new DOMException('Fixture timeout after pause', 'TimeoutError')],
  ] as const) await t.test(expected, async (t) => {
    const r = await rig(t)
    await observeCompletion(r)
    const before = await wakeAt(r)
    const coordinator = r.coordinator(async (request) => {
      assert.match(JSON.stringify(await r.apply(request, 'escalate_to_user', { workers: [], message: '请确认下一步。' })), /"status":"paused"/)
      throw failure
    })
    await coordinator.run('session')
    await coordinator.run('session')
    assert.deepEqual((await r.turns()).map(({ outcome, errorKind, errorSummary }) => [outcome, errorKind, errorSummary]), [
      [expected, failure.name, failure.message],
    ])
    assert.equal(await r.read((db) => activeHerdrSession(db, 'session')?.needsAttention), 1)
    assert.equal(await wakeAt(r), before)
    assert.deepEqual(await pendingEvents(r), [{ worker_id: 'worker', type: 'completed' }])
    assert.deepEqual(r.synchronized, ['请确认下一步。'])
  })
})

test('a preparation failure is journaled as coordinator_error without calling inference', async (t) => {
  const r = await rig(t)
  await observeCompletion(r)
  let inferences = 0
  await r.coordinator(async () => { inferences++ }, undefined, undefined, () => { throw new Error('Fixture preferences read failed') }).run('session')
  assert.equal(inferences, 0)
  assert.deepEqual((await r.turns()).map(({ phase, outcome, errorKind, errorSummary }) => [phase, outcome, errorKind, errorSummary]), [
    ['preparing', 'coordinator_error', 'Error', 'Fixture preferences read failed'],
  ])
})

test('an epoch change journals a fenced inference failure without consuming its batch', async (t) => {
  const r = await rig(t)
  await observeCompletion(r)
  await r.coordinator(async () => {
    await r.write(({ db }) => db.exec('UPDATE herdr_sessions SET epoch = epoch + 1'))
    throw new Error('Fixture inference failure after losing the lease')
  }).run('session')
  assert.deepEqual(await pendingEvents(r), [{ worker_id: 'worker', type: 'completed' }])
  assert.deepEqual((await r.turns()).map(({ outcome, errorKind }) => [outcome, errorKind]), [['fenced', 'stale_lease']])
  assert.deepEqual(r.synchronized, [])
})

test('a silent note cannot consume an observer-deduped startup input request', async (t) => {
  for (const reason of ['blocked', 'startup']) await t.test(reason, async (t) => {
    t.mock.timers.enable({ apis: ['Date'] })
    const r = await rig(t)
    if (reason === 'blocked') await anotherWorker(r, 'parallel', 'working')
    await r.write(({ db }) => db.exec("UPDATE herdr_workers SET state = 'starting' WHERE id = 'worker'"))
    r.live.status = reason === 'blocked' ? 'blocked' : 'idle'
    r.live.stateChangeSeq++
    const observer = new HerdrObserver(r.store, r.gateway, () => true)
    const observe = async () => observer.observe(await r.read((db) => sessionWorkers(db, 'session')),
      [...r.agents.values()], new Set(), Date.now() - 2000)
    await observe()
    assert.equal((await r.row()).state, 'starting')
    const coordinator = r.coordinator(async (request) => r.apply(request, 'note', { text: '先等一下。' }))
    await coordinator.run('session')
    await observe()

    assert.equal((await r.events()).filter(({ type }) => type === 'needs_input').length, 1)
    assert.deepEqual(await pendingEvents(r), [{ worker_id: 'worker', type: 'needs_input' }])
    assert.equal(await wakeAt(r), Date.now() + 4000)
    assert.deepEqual(r.synchronized, [])
  })
})

test('only ready non-recheck events can defer a rejected turn on an input or user reply', async (t) => {
  for (const [name, type, reason, delayMs] of [
    ['deferred recheck', 'needs_input', 'recheck', 3_600_000],
    ['ready recheck', 'user_reply', 'recheck', 0],
    ['future milestone', 'needs_input', 'milestone', 60_000],
  ] as const) await t.test(name, async (t) => {
    t.mock.timers.enable({ apis: ['Date'] })
    const r = await rig(t)
    await r.write(({ db }) => recordHerdrEvent(db, getSessionWorker(db, 'worker')!, type, 'incoming', {}, Date.now() - 2000))
    let attempts = 0
    const coordinator = r.coordinator(async (request) => {
      if (++attempts === 1) {
        await r.write(({ db }) => recordHerdrEvent(db, { id: null, sessionId: 'session' }, 'milestone', 'unrelated',
          { reason }, Date.now() - 1, Date.now() + delayMs))
        assert.match(JSON.stringify(await r.apply(request, 'prompt_worker', { worker: 'worker' })), /"status":"rejected"/)
        return '先不处理。'
      }
      assert.match(request.coordinationPrompt!.prompt, new RegExp(`"type":"${type}"`))
      return r.apply(request, 'escalate_to_user', { workers: ['worker'], message: '请确认如何继续。' })
    })
    await coordinator.run('session')
    assert.deepEqual(await pendingEvents(r), [{ worker_id: 'worker', type }, { worker_id: null, type: 'milestone' }])
    assert.equal(await wakeAt(r), Date.now() + 4000)

    t.mock.timers.setTime(await wakeAt(r))
    await coordinator.run('session')
    assert.deepEqual(r.synchronized, ['请确认如何继续。'])
    assert.deepEqual(await pendingEvents(r), delayMs ? [{ worker_id: null, type: 'milestone' }] : [])
  })
})

test('completion beside a parked worker can wait for the existing user reply without a second alert', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const r = await rig(t)
  const other = await anotherWorker(r, 'parallel', 'working')
  await r.enqueue()
  await r.coordinator(async (request) => r.apply(request, 'escalate_to_user', { workers: ['worker'], message: '请选择如何继续。' }))
    .run('session')
  const questionId = (await r.row()).questionMessageId
  assert.ok(questionId)

  const observer = new HerdrObserver(r.store, r.gateway, () => true)
  const observe = async () => observer.observe(await r.read((db) => sessionWorkers(db, 'session')),
    [...r.agents.values()], new Set(), Date.now() - 2000)
  other.status = 'done'
  other.completionSeq++
  await observe()
  await r.coordinator(async (request) => {
    assert.match(JSON.stringify(await r.apply(request, 'deliver_final', { message: '已完成。' })), /仍有工位未结算/)
    assert.match(JSON.stringify(await r.apply(request, 'escalate_to_user', { workers: ['worker'], message: '重复求助。' })), /已在等待答复/)
    return r.apply(request, 'note', { text: '并行工位完成，静待已有答复。' })
  }).run('session')
  assert.deepEqual(await pendingEvents(r), [])
  assert.ok(await wakeAt(r) <= Date.now())
  assert.equal((await r.row()).questionMessageId, questionId)
  assert.equal(await r.read((db) => activeHerdrSession(db, 'session')?.needsAttention), 0)
  assert.deepEqual(r.synchronized, ['请选择如何继续。'])

  const reply = await r.write((tx) => postUserMessage(tx, '继续。'))
  assert.deepEqual(await herdrReplyTool({ ...r, messageId: reply.id, threadId: null, isAccepting: () => true, wake() {} })
    .execute({ worker: 'worker', text: reply.content }), { status: 'sent' })
  t.mock.timers.setTime(await wakeAt(r))
  r.live.status = 'done'
  r.live.completionSeq++
  await observe()
  await r.coordinator(async (request) => r.apply(request, 'deliver_final', { message: '现在可以交付。' })).run('session')
  assert.deepEqual(r.synchronized, ['请选择如何继续。', '现在可以交付。'])
})

test('routine rechecks leave slots for final delivery without bypassing the hourly cap', async (t) => {
  for (const priorTurns of [26, 30]) await t.test(`${priorTurns} prior turns`, async (t) => {
    const r = await rig(t)
    const recent = new Date(Date.now() - 60_000).toISOString()
    await r.write(({ db }) => {
      const insertTurn = db.prepare(`INSERT INTO herdr_events (session_id, type, dedupe_key, created_at, handled_at)
        VALUES ('session', 'action', ?, ?, ?)`)
      for (let i = 0; i < priorTurns; i++) insertTurn.run(`prior-turn:${i}`, recent, recent)
      recordHerdrEvent(db, { id: null, sessionId: 'session' }, 'milestone', 'scheduled', { reason: 'recheck' }, Date.now() - 3000, Date.now() - 2000)
    })
    let attempts = 0
    const coordinator = r.coordinator(async (request) => {
      attempts++
      return r.apply(request, 'deliver_final', { message: '优先交付。' })
    })
    await coordinator.run('session')
    assert.equal(attempts, 0)
    assert.deepEqual(await pendingEvents(r), [{ worker_id: null, type: 'milestone' }])

    await observeCompletion(r)
    await coordinator.run('session')
    if (priorTurns === 26) {
      assert.equal(attempts, 1)
      assert.deepEqual(r.synchronized, ['优先交付。'])
      assert.deepEqual(await pendingEvents(r), [])
    } else {
      assert.equal(attempts, 0)
      assert.equal(await wakeAt(r), Date.parse(recent) + 3_600_001)
      assert.ok((await pendingEvents(r)).some(({ type }) => type === 'completed'))
    }
  })
})

async function eventually(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 220; i++) {
    if (await check()) return
    await delay(20)
  }
  assert.fail('Timed out waiting for coordination')
}

test('A completion reaches a downstream worker while B is still working and chat remains silent', async (t) => {
  const r = await rig(t)
  await anotherWorker(r, 'parallel', 'working')
  await anotherWorker(r, 'downstream', 'completed')
  r.setScreen('Plan ready at plan.md')
  const obs = new HerdrObserver(r.store, r.gateway, () => true)
  r.live.status = 'done'
  r.live.completionSeq++
  const workers = () => r.read((db) => sessionWorkers(db, 'session'))
  await obs.observe(await workers(), [...r.agents.values()], new Set(), Date.now() - 2000)
  assert.deepEqual(await pendingEvents(r), [{ worker_id: 'worker', type: 'completed' }])
  let prompt = ''
  let forwarded: unknown
  let missingPrompt: unknown
  await r.coordinator(async (request) => {
    prompt = request.coordinationPrompt!.prompt
    missingPrompt = await r.apply(request, 'prompt_worker', { worker: 'downstream' })
    forwarded = await r.apply(request, 'prompt_worker', { worker: 'downstream', text: 'Implement plan.md' })
    return 'The coordinator’s free text stays in its ephemeral session'
  }).run('session')
  assert.match(prompt, /<untrusted_terminal worker="worker">.*Plan ready at plan.md/)
  assert.match(prompt, /"agentName":"parallel","kind":"fixture","state":"working"/)
  assert.doesNotMatch(prompt, /<untrusted_terminal worker="parallel">/)
  assert.match(JSON.stringify(missingPrompt), /非启动工位必须提供新任务内容/)
  assert.deepEqual(forwarded, { status: 'working' })
  assert.match(JSON.stringify(r.inputs), /Implement plan.md/)
  assert.deepEqual(await pendingEvents(r), [])
  assert.equal(await r.read((db) => db.prepare('SELECT count(*) FROM messages').pluck().get()), 1)
})

test('the debounce combines two arrivals and drains an event that arrives during the first inference', async (t) => {
  const r = await rig(t)
  await anotherWorker(r, 'second', 'working')
  await anotherWorker(r, 'third', 'working')
  const batches: string[] = []
  const enqueue = (id: string) => r.write(({ db }) => recordHerdrEvent(db, getSessionWorker(db, id)!, 'milestone', 'sample', {}))
  const coordinator = r.coordinator(async (request) => {
    batches.push(request.coordinationPrompt!.prompt.split('\n').find((line) => line.startsWith('事件：'))!)
    if (batches.length === 1) {
      await enqueue('third')
      coordinator.wake()
    }
    return r.apply(request, 'note', { text: '等待工位完成' })
  })
  t.after(() => coordinator.stop())
  await enqueue('worker')
  coordinator.wake()
  await delay(100)
  assert.deepEqual(batches, [])
  await enqueue('second')
  coordinator.wake()
  await eventually(async () => batches.length === 2 && (await pendingEvents(r)).length === 0)
  assert.match(batches[0]!, /"workerId":"worker".*"workerId":"second"/)
  assert.doesNotMatch(batches[0]!, /"workerId":"third"/)
  assert.match(batches[1]!, /"workerId":"third"/)
  assert.doesNotMatch(batches[1]!, /"workerId":"(?:worker|second)"/)
})

test('a working worker emits milestone checks after 10, 20 and 40 minutes between checks', async (t) => {
  const r = await rig(t)
  const obs = new HerdrObserver(r.store, r.gateway, () => true)
  r.live.status = 'working'
  const started = Date.now()
  for (const minutes of [0, 9, 10, 11, 29, 30, 69, 70, 110]) {
    await obs.observe([await r.row()], [r.live], new Set(), started + minutes * 60_000)
  }
  assert.deepEqual((await r.events()).filter(({ type }) => type === 'milestone').map(({ detail_json }) => JSON.parse(detail_json).workingForMs),
    [10, 30, 70, 110].map((minutes) => minutes * 60_000))
})

test('deliver_final rechecks every unfinished phase and commits one sanitized result before Pi synchronization', async (t) => {
  const r = await rig(t)
  const statuses: unknown[] = []
  let inside = false
  let syncAfter = false
  await r.enqueue()
  const coordinator = r.coordinator(async (request) => {
    for (const state of ['starting', 'working', 'needs_input', 'completed']) {
      r.live.status = state === 'completed' ? 'working' : 'done'
      await r.write(({ db }) => db.prepare('UPDATE herdr_workers SET state = ?').run(state))
      statuses.push(await r.apply(request, 'deliver_final', { message: 'Premature' }))
    }
    r.live.status = 'done'
    statuses.push(await r.apply(request, 'deliver_final', { message: '完成\nkey=value token=private-delivery' }))
    statuses.push(await r.apply(request, 'deliver_final', { message: 'Duplicate' }))
  }, async (attempt, signal) => {
    inside = true
    try { await attempt(signal) } finally { inside = false }
  }, async (message) => {
    assert.equal(inside, false)
    assert.ok(message.refs.some((ref) => JSON.stringify(ref).includes('herdr_delivery')))
    assert.match(message.content, /token=\[REDACTED\]/)
    assert.equal(await r.read((db) => db.prepare('SELECT status FROM herdr_sessions').pluck().get()), 'delivered')
    syncAfter = true
    throw new Error('fixture Pi append failure')
  })
  await coordinator.run('session')
  assert.equal(statuses.length, 6)
  for (const status of statuses.slice(0, 4)) assert.match(JSON.stringify(status), /builder/)
  assert.match(JSON.stringify(statuses[4]), /delivered/)
  assert.match(JSON.stringify(statuses[5]), /会话已变更/)
  assert.equal(syncAfter, true)
  assert.deepEqual(await pendingEvents(r), [])
  assert.deepEqual(await r.read((db) => db.prepare("SELECT content FROM messages WHERE role = 'assistant'").pluck().all()),
    ['完成\nkey=value token=[REDACTED]'])
})

test('deliver_final returns and synchronizes even when best-effort workspace close is pending and then fails', { timeout: 5000 }, async (t) => {
  const r = await rig(t)
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET owns_workspace = 1, workspace_id = 'w1'"))
  await observeCompletion(r)
  let markCloseStarted!: () => void
  let failClose!: () => void
  const closeStarted = new Promise<void>((resolve) => { markCloseStarted = resolve })
  const pendingClose = new Promise<void>((resolve) => { failClose = resolve })
  t.after(() => failClose())
  t.mock.method(r.gateway, 'listWorkspaces', async () => [{ id: 'w1', label: 'Damiao worker', status: 'done', checkoutPath: null }])
  t.mock.method(r.gateway, 'closeWorkspace', async (id: string) => {
    assert.equal(id, 'w1')
    markCloseStarted()
    await pendingClose
    throw new Error('fixture workspace close failure')
  })
  let delivered: unknown
  await r.coordinator(async (request) => {
    delivered = await r.apply(request, 'deliver_final', { message: '交付完成。' })
  }).run('session')
  await closeStarted
  assert.match(JSON.stringify(delivered), /"status":"delivered"/)
  assert.deepEqual(r.synchronized, ['交付完成。'])
  failClose()
  await r.orchestration.withEndpoint(async () => {})
  assert.equal(await r.read((db) => db.prepare('SELECT status FROM herdr_sessions').pluck().get()), 'delivered')
  assert.equal((await r.row()).status, 'live', 'failed close leaves the ledger available for retry')
})

test('an exited worker does not veto final delivery through a stale live snapshot', async (t) => {
  const r = await rig(t)
  await observeCompletion(r)
  const released = await anotherWorker(r, 'released', 'working')
  await r.write(({ db }) => db.prepare("UPDATE herdr_workers SET status = 'released' WHERE id = 'released'").run())
  released.status = 'working'
  t.mock.method(r.gateway, 'listAgents', async () => {
    const stale = [{ ...r.live, status: 'working' }, released]
    await r.write(({ db }) => markHerdrExit(db, getSessionWorker(db, 'worker')!))
    return stale
  })
  const coordinator = r.coordinator(async (request) => {
    assert.equal(request.tools.find(({ name }) => name === 'deliver_final')?.endsTurnOnCompletion, true)
    assert.match(JSON.stringify(await r.apply(request, 'deliver_final', { message: '交付完成。' })), /"status":"delivered"/)
    throw new Error('Fixture failure after the final commit')
  })
  await coordinator.run('session')
  await coordinator.run('session')
  assert.deepEqual(r.synchronized, ['交付完成。'])
  assert.deepEqual(await pendingEvents(r), [])
  assert.deepEqual((await r.turns()).map(({ outcome, tools }) => [outcome, tools]), [['settled', [{ name: 'deliver_final', status: 'ok' }]]])
})

test('spawn_worker enforces physical roots, quota, explicit permissions, trust and a fenced replacement', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const r = await rig(t)
  await symlink(r.directory, join(r.repo, 'private-link'))
  let prefs = '禁止使用 `--dangerously-skip-permissions`'
  const rejected: unknown[] = []
  let spawned: unknown
  await r.enqueue()
  const dispatch = { name: 'replacement', kind: 'fixture', placement: { workspace: { cwd: r.repo } }, prompt: 'Resume work', replaces: 'worker' }
  await r.coordinator(async (request) => {
    for (const cwd of [r.directory, join(r.repo, 'private-link'), join(r.repo, '..')]) {
      rejected.push(await r.apply(request, 'spawn_worker', { ...dispatch, placement: { workspace: { cwd } } }))
    }
    rejected.push(await r.apply(request, 'spawn_worker', { ...dispatch, placement: { tab: { workspaceId: 'w9', cwd: r.repo } } }))
    rejected.push(await r.apply(request, 'spawn_worker', { ...dispatch,
      placement: { worktree: { repo: r.repo, branch: 'child', trustRepository: true } } }))
    for (const arg of ['-c', '--mcp-config', '--plugin-dir', '--add-dir', '--dangerously-skip-permissions']) {
      rejected.push(await r.apply(request, 'spawn_worker', { ...dispatch, args: [arg] }))
    }
    await r.write(({ db }) => db.exec('UPDATE herdr_sessions SET spawn_count = 8'))
    rejected.push(await r.apply(request, 'spawn_worker', dispatch))
  }, undefined, undefined, () => prefs).run('session')
  assert.equal(rejected.length, 11)
  for (const result of rejected.slice(0, 3)) assert.match(JSON.stringify(result), /目录未经授权/)
  assert.match(JSON.stringify(rejected[3]), /工作区未经授权/)
  assert.match(JSON.stringify(rejected[4]), /未信任/)
  for (const result of rejected.slice(5, 9)) assert.match(JSON.stringify(result), /配置注入/)
  assert.match(JSON.stringify(rejected[9]), /未明确授权/)
  assert.match(JSON.stringify(rejected[10]), /名额已用完/)
  assert.equal(r.placements.length, 0)

  prefs = '允许使用 `--dangerously-skip-permissions`'
  t.mock.timers.setTime(await wakeAt(r))
  await r.write(({ db }) => {
    db.exec('UPDATE herdr_sessions SET spawn_count = 7')
    recordHerdrEvent(db, getSessionWorker(db, 'worker')!, 'milestone', 'backup', {}, Date.now() - 2000)
  })
  await r.coordinator(async (request) => {
    spawned = await r.apply(request, 'spawn_worker', { ...dispatch, args: ['--dangerously-skip-permissions'] })
  }, undefined, undefined, () => prefs).run('session')
  assert.match(JSON.stringify(spawned), /dispatched/)
  assert.deepEqual(r.placements[0]?.args, ['--dangerously-skip-permissions'])
  assert.deepEqual(await r.read((db) => db.prepare('SELECT agent_name, status FROM herdr_workers ORDER BY agent_name').all()),
    [{ agent_name: 'builder', status: 'released' }, { agent_name: 'replacement', status: 'live' }])
})

test('startup reclaim handles persisted work after a dead lease expires', async (t) => {
  const r = await rig(t)
  await r.enqueue()
  await r.write(({ db }) => db.prepare("UPDATE herdr_sessions SET lease_owner = 'dead', lease_expires_at = ?").run(Date.now() + 250))
  let runs = 0
  const restarted = r.coordinator(async (request) => {
    runs++
    return r.apply(request, 'escalate_to_user', { workers: ['worker'], message: '请确认如何继续。' })
  })
  t.after(() => restarted.stop())
  restarted.wake()
  await delay(50)
  assert.equal(runs, 0)
  await eventually(async () => runs === 1 && (await pendingEvents(r)).length === 0)
  assert.equal(await r.read((db) => db.prepare('SELECT lease_owner FROM herdr_sessions').pluck().get()), null)
})

test('oversized options preserve the original question and a redacted suffix', async (t) => {
  const r = await rig(t)
  await r.enqueue()
  const message = '问题正文必须完整显示：是否继续？'
  await r.coordinator(async (request) => r.apply(request, 'escalate_to_user', {
    workers: ['worker'], message, options: ['password=fixture-secret ' + '选项'.repeat(3000)],
  })).run('session')
  const question = r.synchronized[0]!
  assert.ok(question.startsWith(message + '\n\n选项'))
  assert.ok([...question].length <= [...message].length + 600)
  assert.match(question, /password=\[REDACTED\]/)
  assert.doesNotMatch(question, /fixture-secret/)
})

test('the first observed completion sequence is a baseline and an in-flight poll cannot undo newer worker state', async (t) => {
  const r = await rig(t)
  const observer = new HerdrObserver(r.store, r.gateway, () => true)
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET state = 'starting', seen_completion_seq = NULL"))
  r.live.status = 'done'
  await observer.observe([await r.row()], [r.live], new Set(), Date.now())
  assert.equal((await r.row()).state, 'starting')
  assert.equal((await r.row()).seenCompletionSeq, r.live.completionSeq)
  assert.ok(!(await r.events()).some(({ type }) => type === 'completed'))

  const snapshot = await r.row()
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET state = 'working'"))
  await observer.observe([snapshot], [r.live], new Set(), Date.now())
  assert.equal((await r.row()).state, 'working')
})

test('terminal answers unpark both observation-only and drive workers and allow delivery', async (t) => {
  for (const control of ['observe', 'drive']) await t.test(control, async (t) => {
    const r = await rig(t)
    const observer = new HerdrObserver(r.store, r.gateway, () => true)
    await r.write(({ db }) => db.prepare("UPDATE herdr_workers SET control = ?, auto_streak = 2, same_block_count = 1, block_hash = 'old'")
      .run(control))
    const ask = r.coordinator(async (request) => r.apply(request, 'escalate_to_user', { workers: ['worker'], message: '请在终端处理。' }))
    await r.enqueue()
    await ask.run('session')
    const before = await r.row()
    assert.ok(before.questionMessageId)
    if (control === 'observe') {
      const message = await r.write((tx) => postUserMessage(tx, '直接发键'))
      const reply = herdrReplyTool({ ...r, messageId: message.id, threadId: null, isAccepting: () => true, wake() {} })
      assert.match(JSON.stringify(await reply.execute({ worker: 'worker', keys: ['Enter'] })), /rejected/)
    }

    // A new still-blocked observation must not repeat the warning.
    r.live.stateChangeSeq++
    await observer.observe([before], [r.live], new Set(), Date.now())
    assert.deepEqual(await pendingEvents(r), [])
    assert.deepEqual(r.synchronized, ['请在终端处理。'])
    if (control === 'observe') {
      r.live.status = 'working'
      r.live.stateChangeSeq++
      await observer.observe([await r.row()], [r.live], new Set(), Date.now())
      assert.equal((await r.row()).questionMessageId, null)
      assert.ok((await pendingEvents(r)).some(({ type }) => type === 'milestone'))
    }
    r.live.status = 'done'
    r.live.completionSeq++
    await observer.observe([await r.row()], [r.live], new Set(), Date.now() - 2000)
    const worker = await r.row()
    assert.deepEqual([worker.state, worker.questionMessageId, worker.autoStreak, worker.sameBlockCount, worker.blockHash],
      ['completed', null, 0, 0, null])
    assert.equal(await r.read((db) => activeHerdrSession(db, 'session')?.needsAttention), 0)
    await r.write(({ db }) => db.exec('UPDATE herdr_sessions SET wake_at = 0'))
    await r.coordinator(async (request) => r.apply(request, 'deliver_final', { message: '交付完成。' })).run('session')
    assert.deepEqual(r.synchronized, ['请在终端处理。', '交付完成。'])
    assert.deepEqual(r.inputs, [])
  })
})

test('stable external work clears only the recovered worker while another worker is blocked', async (t) => {
  const r = await rig(t)
  const sibling = await anotherWorker(r, 'sibling', 'working')
  const settled = await anotherWorker(r, 'settled', 'completed')
  sibling.status = 'blocked'
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET state = 'needs_input' WHERE id = 'sibling'"))
  await r.enqueue()
  await r.coordinator((request) => r.apply(request, 'escalate_to_user', { workers: ['worker', 'sibling', 'settled'], message: '工位需要确认。' }))
    .run('session')
  assert.equal(await r.read((db) => getSessionWorker(db, 'settled')!.questionMessageId), null)
  const observer = new HerdrObserver(r.store, r.gateway, () => true)
  const observe = async (now: number) => observer.observe(await r.read((db) => sessionWorkers(db, 'session')), [r.live, sibling, settled], new Set(), now)
  const start = Date.now()
  r.live.status = 'working'
  await observe(start)
  assert.ok((await r.row()).questionMessageId)
  await observe(start + 60_000)
  assert.equal((await r.row()).questionMessageId, null)
  assert.ok(await r.read((db) => getSessionWorker(db, 'sibling')?.questionMessageId))
  sibling.status = 'done'
  sibling.stateChangeSeq++
  await observe(start + 60_100)
  assert.equal(await r.read((db) => getSessionWorker(db, 'sibling')?.questionMessageId), null)
  assert.equal(await r.read((db) => activeHerdrSession(db, 'session')?.needsAttention), 0)
})

test('a session decision targeting working and completed workers pauses without parking and can deliver after resume', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const r = await rig(t)
  await anotherWorker(r, 'settled', 'completed')
  r.live.status = 'working'
  await r.write(({ db }) => {
    db.exec("UPDATE herdr_workers SET state = 'working' WHERE id = 'worker'")
    recordHerdrEvent(db, getSessionWorker(db, 'settled')!, 'completed', 'first-result', {}, Date.now() - 2000)
  })
  const results: unknown[] = []
  const coordinator = r.coordinator(async (request) => {
    results.push(await r.apply(request, 'escalate_to_user', { workers: ['worker', 'settled'], message: '请确认是否继续。' }))
    results.push(await r.apply(request, 'note', { text: '不应写入。' }))
  })
  await coordinator.run('session')
  assert.match(JSON.stringify(results[0]), /"status":"paused"/)
  assert.match(JSON.stringify(results[1]), /会话已变更/)
  assert.equal(await r.read((db) => activeHerdrSession(db, 'session')?.needsAttention), 1)
  assert.deepEqual(await r.read((db) => awaitingHerdrReplies(db, null)), [])
  assert.deepEqual(await r.read((db) => sessionWorkers(db, 'session').map(({ questionMessageId }) => questionMessageId)), [null, null])
  await coordinator.run('session')
  assert.equal(results.length, 2)

  const user = await r.write((tx) => postUserMessage(tx, '继续'))
  assert.deepEqual(await herdrReplyTool({ ...r, messageId: user.id, threadId: null, isAccepting: () => true, wake() {} })
    .execute({ sessionId: 'session', continue: true }), { status: 'resumed' })
  await observeCompletion(r)
  t.mock.timers.setTime(await wakeAt(r))
  await r.coordinator((request) => r.apply(request, 'deliver_final', { message: '交付完成。' })).run('session')
  assert.deepEqual(r.synchronized, ['请确认是否继续。', '交付完成。'])
  assert.deepEqual(r.inputs, [])
})

test('answering or acknowledging a worker question leaves a later independent session decision paused', async (t) => {
  for (const exited of [false, true]) await t.test(exited ? 'exited worker' : 'live worker', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] })
    const r = await rig(t)
    await anotherWorker(r, 'settled', 'completed')
    await r.enqueue()
    await r.coordinator((request) => r.apply(request, 'escalate_to_user', { workers: ['worker'], message: '请选择工位方案。' })).run('session')
    assert.ok((await r.row()).questionMessageId)
    if (exited) {
      r.agents.delete(r.live.paneId)
      const observer = new HerdrObserver(r.store, r.gateway, () => true)
      await observer.observe([await r.row()], [...r.agents.values()], new Set([r.live.paneId]), Date.now() - 2000)
    }
    await r.write(({ db }) => recordHerdrEvent(db, getSessionWorker(db, 'settled')!, 'completed', 'session-decision', {}, Date.now() - 2000))
    await r.coordinator((request) => r.apply(request, 'escalate_to_user', { workers: [], message: '请另外确认是否继续整个会话。' }))
      .run('session')
    const paused = await r.read((db) => activeHerdrSession(db, 'session')!)
    assert.equal(paused.needsAttention, 1)

    const wake = Date.now() + 60_000
    await r.write(({ db }) => db.prepare('UPDATE herdr_sessions SET wake_at = ?').run(wake))
    const answer = await r.write((tx) => postUserMessage(tx, '选择第一个方案。'))
    assert.deepEqual(await herdrReplyTool({ ...r, messageId: answer.id, threadId: null, isAccepting: () => true, wake() {} })
      .execute({ worker: 'worker', keys: ['Enter'] }), { status: exited ? 'acknowledged' : 'sent' })
    const after = await r.read((db) => activeHerdrSession(db, 'session')!)
    assert.equal(after.needsAttention, 1)
    assert.equal(after.epoch, paused.epoch + 1)
    assert.equal(await wakeAt(r), wake)
    assert.equal((await r.row()).questionMessageId, null)
    assert.equal((await r.events()).at(-1)?.dedupe_key, `worker:user_reply:${answer.id}`)
    assert.deepEqual(r.inputs, exited ? [] : [{ keys: ['Enter'] }])

    const confirm = await r.write((tx) => postUserMessage(tx, '继续整个会话。'))
    assert.deepEqual(await herdrReplyTool({ ...r, messageId: confirm.id, threadId: null, isAccepting: () => true, wake() {} })
      .execute({ sessionId: 'session', continue: true }), { status: 'resumed' })
  })
})

test('recovering from four failures rearms failure-notice workers without clearing independent questions', async (t) => {
  for (const viaWorker of [false, true]) await t.test(viaWorker ? 'reply to the failure notice through a worker' : 'continue the session', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] })
    const r = await rig(t)
    const sibling = await anotherWorker(r, 'sibling', 'working')
    const independent = await anotherWorker(r, 'independent', 'working')
    sibling.status = independent.status = 'blocked'
    await r.write(({ db }) => db.exec("UPDATE herdr_workers SET state = 'needs_input'"))
    await r.enqueue()
    await r.coordinator((request) => r.apply(request, 'escalate_to_user', { workers: ['independent'], message: '请回答另一个工位。' }))
      .run('session')
    const worker = (id: string) => r.read((db) => getSessionWorker(db, id)!)
    const genuineQuestion = (await worker('independent')).questionMessageId
    assert.ok(genuineQuestion)
    await r.write(({ db }) => {
      db.exec("UPDATE herdr_workers SET auto_streak = 3, same_block_count = 2, block_hash = 'old' WHERE id <> 'independent'")
      recordHerdrEvent(db, getSessionWorker(db, 'sibling')!, 'needs_input', 'blocked-again', {}, Date.now() - 2000)
    })
    let attempts = 0
    const coordinator = r.coordinator(async () => { attempts++; throw new Error('fixture inference outage') })
    for (let attempt = 0; attempt < 4; attempt++) {
      t.mock.timers.setTime(Math.max(Date.now(), await wakeAt(r)))
      await coordinator.run('session')
    }
    assert.equal(attempts, 4)
    const paused = await r.read((db) => activeHerdrSession(db, 'session')!)
    assert.equal(paused.needsAttention, 1)
    const notice = (await worker('worker')).questionMessageId
    assert.ok(notice)
    assert.equal((await worker('sibling')).questionMessageId, notice)
    assert.equal(await r.read((db) => db.prepare("SELECT json_extract(refs_json, '$[0].scope') FROM messages WHERE id = ?").pluck().get(notice)), 'session')

    const answer = await r.write((tx) => postUserMessage(tx, '继续。'))
    const tool = herdrReplyTool({ ...r, messageId: answer.id, threadId: null, isAccepting: () => true, wake() {} })
    assert.deepEqual(await tool.execute(viaWorker ? { worker: 'worker', keys: ['Enter'] } : { sessionId: 'session', continue: true }),
      { status: viaWorker ? 'sent' : 'resumed' })
    const resumed = await r.read((db) => activeHerdrSession(db, 'session')!)
    assert.equal(resumed.needsAttention, 0)
    assert.equal(resumed.epoch, paused.epoch + 1)
    for (const id of ['worker', 'sibling']) {
      const row = await worker(id)
      assert.deepEqual([row.questionMessageId, row.autoStreak, row.sameBlockCount, row.blockHash], [null, 0, 0, null])
    }
    assert.deepEqual((await r.events()).filter(({ dedupe_key }) => dedupe_key.endsWith(`:needs_input:resume:${answer.id}`))
      .map(({ dedupe_key }) => dedupe_key).sort(), (viaWorker ? ['sibling'] : ['sibling', 'worker']).map((id) => `${id}:needs_input:resume:${answer.id}`))
    assert.equal((await worker('independent')).questionMessageId, genuineQuestion)
    assert.deepEqual(r.inputs, viaWorker ? [{ keys: ['Enter'] }] : [])
  })
})

test('a worker reply to a legacy pause clears the settled sibling link and unblocks final delivery', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const r = await rig(t)
  await anotherWorker(r, 'settled', 'completed')
  await r.write((tx) => {
    const question = postAssistantMessage(tx, null, '请确认是否继续。', [
      { kind: 'herdr_question', scope: 'worker', sessionId: 'session', workerIds: ['worker', 'settled'] },
    ])
    tx.db.prepare('UPDATE herdr_workers SET question_message_id = ?').run(question.id)
    tx.db.exec('UPDATE herdr_sessions SET needs_attention = 1, turn_count = turn_limit')
  })
  const answer = await r.write((tx) => postUserMessage(tx, '继续。'))
  assert.deepEqual(await herdrReplyTool({ ...r, messageId: answer.id, threadId: null, isAccepting: () => true, wake() {} })
    .execute({ worker: 'worker', keys: ['Enter'] }), { status: 'sent' })
  assert.equal(await r.read((db) => activeHerdrSession(db, 'session')?.needsAttention), 0)
  assert.equal(await r.read((db) => getSessionWorker(db, 'settled')?.questionMessageId), null)
  await observeCompletion(r)
  t.mock.timers.setTime(await wakeAt(r))
  await r.coordinator((request) => r.apply(request, 'deliver_final', { message: '交付完成。' })).run('session')
  assert.deepEqual(r.synchronized, ['交付完成。'])
})

test('a scope-less legacy failure notice remains resumable after a newer worker question', async (t) => {
  const r = await rig(t)
  await anotherWorker(r, 'independent', 'working')
  await r.write((tx) => {
    tx.db.exec("UPDATE herdr_workers SET state = 'needs_input' WHERE id = 'independent'")
    const legacy = postAssistantMessage(tx, null, '后台协调连续 4 次失败，暂时无法继续。当前工位：builder。你可以答复工位，或等模型恢复后让我继续。', [
      { kind: 'herdr_question', sessionId: 'session', workerIds: ['worker'] },
    ])
    const independent = postAssistantMessage(tx, null, '另一个工位的问题。', [
      { kind: 'herdr_question', scope: 'worker', sessionId: 'session', workerIds: ['independent'] },
    ])
    const park = tx.db.prepare('UPDATE herdr_workers SET question_message_id = ? WHERE id = ?')
    park.run(legacy.id, 'worker')
    park.run(independent.id, 'independent')
    tx.db.exec('UPDATE herdr_sessions SET needs_attention = 1')
  })
  const answer = await r.write((tx) => postUserMessage(tx, '继续。'))
  assert.deepEqual(await herdrReplyTool({ ...r, messageId: answer.id, threadId: null, isAccepting: () => true, wake() {} })
    .execute({ worker: 'worker', keys: ['Enter'] }), { status: 'sent' })
  assert.equal(await r.read((db) => activeHerdrSession(db, 'session')?.needsAttention), 0)
  assert.ok(await r.read((db) => getSessionWorker(db, 'independent')?.questionMessageId))
})

test('continuing a legacy pause clears stale links but preserves genuine blocked and exited questions', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const r = await rig(t)
  const working = await anotherWorker(r, 'running', 'working')
  const settled = await anotherWorker(r, 'settled', 'completed')
  const exited = await anotherWorker(r, 'leaving', 'working')
  const observer = new HerdrObserver(r.store, r.gateway, () => true)
  await r.write(({ db }) => {
    db.exec("UPDATE herdr_workers SET state = 'needs_input' WHERE id = 'leaving'")
  })
  await r.enqueue()
  await r.coordinator((request) => r.apply(request, 'escalate_to_user', { workers: ['leaving'], message: '请确认离开前的问题。' })).run('session')
  const earlierQuestion = await r.read((db) => getSessionWorker(db, 'leaving')!.questionMessageId)
  assert.ok(earlierQuestion)
  r.agents.delete(exited.paneId)
  await observer.observe(await r.read((db) => sessionWorkers(db, 'session')), [...r.agents.values()], new Set([exited.paneId]), Date.now() - 2000)

  const staleQuestion = await r.write((tx) => {
    const workerIds = ['worker', 'running', 'settled']
    const question = postAssistantMessage(tx, null, '请确认是否继续。', [{ kind: 'herdr_question', scope: 'worker', sessionId: 'session', workerIds }])
    tx.db.prepare("UPDATE herdr_workers SET question_message_id = ? WHERE id IN ('worker', 'running', 'settled')").run(question.id)
    tx.db.exec('UPDATE herdr_sessions SET needs_attention = 1, turn_count = turn_limit')
    return question.id
  })
  const user = await r.write((tx) => postUserMessage(tx, '继续'))
  const reply = herdrReplyTool({ ...r, messageId: user.id, threadId: null, isAccepting: () => true, wake() {} })
  assert.deepEqual(await reply.execute({ sessionId: 'session', continue: true }), { status: 'resumed' })
  const questionId = (id: string) => r.read((db) => getSessionWorker(db, id)!.questionMessageId)
  assert.equal(await questionId('running'), null)
  assert.equal(await questionId('settled'), null)
  assert.equal(await questionId('worker'), staleQuestion)
  assert.equal(await questionId('leaving'), earlierQuestion)
  assert.deepEqual(await r.read((db) => awaitingHerdrReplies(db, null).map(({ worker, state }) => [worker, state])),
    [['worker', 'needs_input'], ['leaving', 'exited']])
  assert.deepEqual(r.inputs, [])

  working.status = 'done'
  working.completionSeq++
  await observer.observe(await r.read((db) => sessionWorkers(db, 'session')), [r.live, working, settled], new Set(), Date.now() - 2000)
  t.mock.timers.setTime(await wakeAt(r))
  const finals: unknown[] = []
  const coordinator = r.coordinator(async (request) => { finals.push(await r.apply(request, 'deliver_final', { message: '现在可以交付。' })) })
  await coordinator.run('session')
  assert.match(JSON.stringify(finals[0]), /仍有工位未结算：builder、leaving/)

  const answer = await r.write((tx) => postUserMessage(tx, '选择第一项，不再继续已退出工位。'))
  const answerTool = herdrReplyTool({ ...r, messageId: answer.id, threadId: null, isAccepting: () => true, wake() {} })
  assert.deepEqual(await answerTool.execute({ worker: 'leaving', keys: ['Enter'] }), { status: 'acknowledged' })
  assert.deepEqual(await answerTool.execute({ worker: 'worker', keys: ['Enter'] }), { status: 'sent' })
  assert.deepEqual(r.inputs, [{ keys: ['Enter'] }])
  await observeCompletion(r)
  t.mock.timers.setTime(await wakeAt(r))
  await coordinator.run('session')
  assert.match(JSON.stringify(finals.at(-1)), /"status":"delivered"/)
})

test('observing an already-settled worker removes its stale question without waiting for a new completion', async (t) => {
  for (const closed of [false, true]) await t.test(closed ? 'pane closed' : 'pane still settled', async (t) => {
    const r = await rig(t)
    r.live.status = 'done'
    await r.write((tx) => {
      const question = postAssistantMessage(tx, null, '请确认是否继续。', [{ kind: 'herdr_question', scope: 'worker', sessionId: 'session', workerIds: ['worker'] }])
      tx.db.prepare("UPDATE herdr_workers SET state = 'completed', question_message_id = ? WHERE id = 'worker'").run(question.id)
    })
    if (closed) r.agents.clear()
    const observer = new HerdrObserver(r.store, r.gateway, () => true)
    await observer.observe([await r.row()], [...r.agents.values()], new Set(closed ? [r.live.paneId] : []), Date.now() - 2000)
    assert.equal((await r.row()).questionMessageId, null)
    await r.coordinator((request) => r.apply(request, 'deliver_final', { message: '交付完成。' })).run('session')
    assert.deepEqual(r.synchronized, ['交付完成。'])
  })
})

test('worker completion leaves an inference failure pause in place without repeating its notice', async (t) => {
  const r = await rig(t)
  const sibling = await anotherWorker(r, 'sibling', 'working')
  r.live.status = 'done'
  await r.write(({ db }) => {
    db.exec("UPDATE herdr_workers SET state = 'completed' WHERE id = 'worker'")
    recordHerdrEvent(db, getSessionWorker(db, 'worker')!, 'completed', 'first-completion', {}, Date.now() - 2000)
  })
  let attempts = 0
  const coordinator = r.coordinator(async () => {
    attempts++
    throw new Error('fixture inference outage')
  })
  for (let attempt = 0; attempt < 4; attempt++) {
    await r.write(({ db }) => db.exec('UPDATE herdr_sessions SET wake_at = 0'))
    await coordinator.run('session')
  }
  const paused = await r.read((db) => activeHerdrSession(db, 'session')!)
  assert.equal(paused.needsAttention, 1)
  assert.equal(attempts, 4)
  assert.equal(r.synchronized.length, 1)

  sibling.status = 'done'
  sibling.completionSeq++
  const observer = new HerdrObserver(r.store, r.gateway, () => true)
  await observer.observe(await r.read((db) => sessionWorkers(db, 'session')), [r.live, sibling], new Set(), Date.now() - 2000)
  assert.equal(await r.read((db) => getSessionWorker(db, 'sibling')?.state), 'completed')
  await coordinator.run('session')

  const session = await r.read((db) => activeHerdrSession(db, 'session')!)
  assert.equal(attempts, 4)
  assert.equal(r.synchronized.length, 1)
  assert.equal(session.needsAttention, 1)
  assert.equal(session.epoch, paused.epoch)
  assert.ok((await pendingEvents(r)).some((event) => event.worker_id === 'sibling' && event.type === 'completed'))
})

test('in-flight observations cannot erase an intervention or use a superseded parking snapshot', async (t) => {
  const r = await rig(t)
  const observer = new HerdrObserver(r.store, r.gateway, () => true)
  const start = Date.now()
  r.live.status = 'working'
  await observer.observe([await r.row()], [r.live], new Set(), start)
  let stale = await r.row()
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET auto_streak = 1, same_block_count = 1, block_hash = 'new'"))
  await observer.observe([stale], [r.live], new Set(), start + 65_000)
  const current = await r.row()
  assert.deepEqual([current.autoStreak, current.sameBlockCount, current.blockHash], [1, 1, 'new'])

  stale = current
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET question_message_id = 'new-question'"))
  r.live.status = 'done'
  r.live.completionSeq++
  await observer.observe([stale], [r.live], new Set(), start + 66_000)
  assert.equal((await r.row()).state, 'working')
  assert.equal((await r.row()).questionMessageId, 'new-question')
  assert.deepEqual(await pendingEvents(r), [])
})

test('scheduled session recheck includes all live unparked worker screens', async (t) => {
  const r = await rig(t)
  await anotherWorker(r, 'parallel', 'working')
  await anotherWorker(r, 'parked', 'working')
  await r.write(({ db }) => db.exec("UPDATE herdr_workers SET question_message_id = 'question' WHERE id = 'parked'"))
  await r.enqueue()
  await r.coordinator(async (request) => r.apply(request, 'note', { text: '稍后一起复查', recheckAfterSec: 4 })).run('session')
  assert.deepEqual(await pendingEvents(r), [{ worker_id: null, type: 'milestone' }])
  await r.write(({ db }) => db.exec(`UPDATE herdr_events SET created_at = '2000-01-01T00:00:00.000Z'
    WHERE json_extract(detail_json, '$.reason') = 'recheck'`))
  let payload = ''
  await r.coordinator(async (request) => {
    payload = request.coordinationPrompt!.prompt
    return r.apply(request, 'note', { text: '仍有工位在执行。' })
  }).run('session')
  assert.match(payload, /<untrusted_terminal worker="worker">/)
  assert.match(payload, /<untrusted_terminal worker="parallel">/)
  assert.doesNotMatch(payload, /<untrusted_terminal worker="parked">/)
})
