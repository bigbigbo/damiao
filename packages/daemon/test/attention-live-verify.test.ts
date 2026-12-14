import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { MessageResult } from '@damiao/contracts'
import { Cause, Effect, Logger } from 'effect'
import type { AttentionSignal } from '../src/contexts/attention/infra.js'
import { at, createAttentionHarness, githubPullRequestFixture } from './fixtures/attention-harness.js'

type Harness = Awaited<ReturnType<typeof createAttentionHarness>>
const clock = at(10, 11)
const old = at(10, 7).toISOString()
const cadence = { prep: false, triage: false, patrol: false }
const prKey = (number: number) => `gh:pr:org/app#${number}`
const prUrl = (number: number) => `https://github.com/org/app/pull/${number}`
const reply = '主回复已完成。'

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

async function until<A>(read: () => Promise<A | undefined>): Promise<A> {
  for (let i = 0; i < 250; i++) {
    const value = await read()
    if (value !== undefined) return value
    await delay(10)
  }
  return assert.fail('等待时间线提交超时')
}

async function seed(h: Harness, items: readonly { id: string; key: string; trust?: 'explicit' | 'inferred'; told?: boolean; title?: string }[]) {
  await h.exec((db) => {
    for (const { id, key, trust = 'explicit', told, title = `发布确认 ${id}` } of items) {
      db.prepare(`INSERT INTO loops (id, title, source_key, court, trust, told_digest, created_at, updated_at)
        VALUES (?, ?, ?, 'you', ?, ?, ?, ?)`).run(id, title, `sensor:test:${id}`, trust, told ? 'earlier-notice' : null, old, old)
      db.prepare('INSERT INTO loop_objects (loop_id, object_key) VALUES (?, ?)').run(id, key)
      db.prepare(`INSERT INTO evidence (id, loop_id, object_key, probe, level, verdict, actor_is_self, summary, digest, observed_at)
        VALUES (?, ?, ?, 'sensor_fact', 2, 'progressed', 0, '此前仍待检查', ?, ?)`).run(`ev-${id}`, id, key, `old-${id}`, old)
    }
  })
}

const postTurn = async (h: Harness) => (await h.send<MessageResult>('POST', '/messages', {
  clientRequestId: randomUUID(), expectedVersion: 0, content: '这一步到这里。',
}, 201)).message
const primary = async (h: Harness, originId: string) => until(async () => (await h.sql<{ id: string; content: string }>(
  `SELECT messages.id, content FROM messages JOIN events USING (seq) WHERE json_extract(summary_json, '$.replyToMessageId') = ?`, originId,
))[0])
const psRows = (h: Harness) => h.sql<{ content: string; refs: string; quiet: number }>(`SELECT content, refs_json AS refs,
  json_extract(summary_json, '$.quiet') AS quiet FROM messages JOIN events USING (seq)
  WHERE EXISTS (SELECT 1 FROM json_each(refs_json) WHERE json_extract(value, '$.kind') = 'attention_ps')`)
const courtRows = (h: Harness) => h.sql<{ loopId: string; content: string; quiet: number }>(`SELECT loop_id AS loopId, content,
  json_extract(summary_json, '$.quiet') AS quiet FROM touches JOIN messages ON messages.id = json_extract(meta_json, '$.messageId')
  JOIN events USING (seq) WHERE json_extract(meta_json, '$.courtSync') = 1 ORDER BY loop_id`)

function prReply(number: number, changes: Record<string, unknown> = {}) {
  return { exitCode: 0, stdout: JSON.stringify({ data: { viewer: { login: 'casey' }, repository: {
    pullRequest: githubPullRequestFixture(number, prUrl(number), {
      author: { login: 'alice' }, reviewRequests: { nodes: [{ requestedReviewer: { login: 'casey' } }] }, ...changes,
    }),
  } } }) }
}

test('primary replies persist before a blocked singleflight probe and phrase; concurrent turns send one linked P.S.', async (t) => {
  let finishProbe!: () => void
  let finishPhrase!: () => void
  let probeCalls = 0
  let phraseCalls = 0
  let verificationSignal: AbortSignal | undefined
  const probeGate = new Promise<void>((resolve) => { finishProbe = resolve })
  const phraseGate = new Promise<void>((resolve) => { finishPhrase = resolve })
  let inTransaction = () => false
  const transactions: boolean[] = []
  const h = await createAttentionHarness(t, '', {
    clock: () => clock, infer: () => reply,
    probes: { run: async (_, __, options) => {
      transactions.push(inTransaction())
      probeCalls++
      verificationSignal = options?.signal
      await probeGate
      return prReply(42)
    } },
  })
  t.after(() => { finishProbe(); finishPhrase() })
  h.attention.bindBrain({ activeTurns: () => 0, phrase: async ({ prompt }) => {
    transactions.push(inTransaction())
    phraseCalls++
    assert.match(prompt, /verified=true.*等待你评审/su)
    assert.doesNotMatch(prompt, /旧备料/u)
    await phraseGate
    return { text: '12/10 11:00 刚核过，Alice 还在等你评审。先看改动就行。', tokens: 30, costUsd: 0.01 }
  } })
  await seed(h, [{ id: 'review', key: prKey(42), title: '发布 #42' }])
  await h.exec((db) => {
    inTransaction = () => db.inTransaction
    db.prepare(`INSERT INTO touches (id, at, loop_id, lane, posture, meta_json) VALUES ('old-prep', ?, 'review', 'work', 'quiet', ?)`)
      .run(old, JSON.stringify({ prep: { status: 'ready', digest: 'old-review', text: '旧备料' } }))
  })
  const first = await postTurn(h)
  const second = await postTurn(h)
  const replies = await Promise.all([primary(h, first.id), primary(h, second.id)])
  await until(async () => verificationSignal)
  assert.deepEqual(replies.map(({ content }) => content), [reply, reply])
  assert.deepEqual(await psRows(h), [])
  const verifying = Promise.all([h.run(h.attention.verifyDue(clock)), h.run(h.attention.verifyDue(clock))])
  finishProbe()
  await verifying
  await until(async () => phraseCalls || undefined)
  assert.deepEqual(await psRows(h), [])
  finishPhrase()
  const [ps] = await until(async () => { const rows = await psRows(h); return rows.length ? rows : undefined })
  assert.equal(ps?.quiet, 1)
  assert.match(ps!.content, /刚核过.*Alice.*#42.*https:\/\/github\.com\/org\/app\/pull\/42/u)
  const [ref] = JSON.parse(ps!.refs)
  assert.equal(ref.kind, 'attention_ps')
  assert.equal(ref.line, ps!.content)
  assert.equal((await psRows(h)).length, 1)
  assert.equal(probeCalls, 1)
  assert.equal(phraseCalls, 1)
  assert.ok(transactions.length >= 2 && transactions.every((value) => !value))
  assert.deepEqual(await h.sql(`SELECT rendered_by AS renderer, json_extract(meta_json, '$.verified') AS verified,
    json_extract(meta_json, '$.hasSourceUrl') AS hasSourceUrl FROM touches WHERE id = ?`, ref.touchId),
  [{ renderer: 'llm', verified: 1, hasSourceUrl: 1 }])
  assert.ok((await h.run(h.attention.judgeStatus())).costTodayUsd >= 0.01)

  for (const [elapsed, expected] of [[59_999, 1], [60_000, 2]]) {
    const now = new Date(+clock + elapsed!)
    await h.exec((db) => db.prepare("UPDATE loops SET next_verify_at = ? WHERE id = 'review'").run(now.toISOString()))
    await h.run(h.attention.verifyDue(now))
    assert.equal(probeCalls, expected)
  }
})

test('a prewarmed probe does not overwrite a newer observation or drop the waiting P.S.', { timeout: 10_000 }, async (t) => {
  let now = clock
  let calls = 0
  const started = gate()
  const release = gate()
  const h = await createAttentionHarness(t, '', {
    clock: () => now, infer: () => reply,
    probes: { run: async () => {
      calls++
      started.resolve()
      await release.promise
      return prReply(43)
    } },
  })
  t.after(() => release.resolve())
  await seed(h, [{ id: 'moving', key: prKey(43) }])
  const source = await postTurn(h)
  await started.promise
  assert.equal((await primary(h, source.id)).content, reply)
  now = new Date(+clock + 1_000)
  await h.run(h.attention.ingestSignals([{ objectKey: prKey(43), probe: 'sensor_fact', level: 2, verdict: 'progressed',
    summary: 'Alice 补了迁移说明', courtHint: 'you', url: prUrl(43) }], now))
  assert.deepEqual(await psRows(h), [])
  release.resolve()
  const ps = await until(async () => (await psRows(h))[0])
  assert.match(ps.content, /上次看到.*Alice 补了迁移说明.*https:\/\/github\.com\/org\/app\/pull\/43/u)
  assert.doesNotMatch(ps.content, /刚核过/u)
  assert.equal(calls, 1)
  assert.deepEqual(await h.sql("SELECT last_verified_at FROM loops WHERE id = 'moving'"), [{ last_verified_at: null }])
  assert.deepEqual(await h.sql("SELECT probe, summary FROM evidence WHERE loop_id = 'moving' ORDER BY rowid DESC LIMIT 1"),
    [{ probe: 'sensor_fact', summary: 'Alice 补了迁移说明' }])
})

test('bound E2 completion bypasses a fresh read and a completion during singleflight still reaches E3 and fulfills', { timeout: 10_000 }, async (t) => {
  let now = clock
  let merged = false
  const calls: number[] = []
  const started = gate()
  const release = gate()
  const h = await createAttentionHarness(t, '', {
    clock: () => now, infer: () => reply,
    probes: { run: async (_, args) => {
      const number = Number(args.find((arg) => arg.startsWith('number='))?.slice(7))
      calls.push(number)
      if (number === 48 && calls.filter((n) => n === number).length === 2) {
        started.resolve()
        await release.promise
        return prReply(number)
      }
      return prReply(number, merged ? { state: 'MERGED', mergedBy: { login: 'alice' } } : {})
    } },
  })
  t.after(() => release.resolve())
  const capture = (number: number, fulfillment = false) => h.run(h.attention.capture({
    title: `发布 #${number}`, fulfillment, court: 'you', probe: { kind: 'gh_pr', args: { repo: 'org/app', number } },
  }, now))
  const done = (number: number, observed: Date) => h.run(h.attention.ingestSignals([{
    objectKey: prKey(number), probe: 'sensor_fact', level: 2, verdict: 'done', summary: 'Alice 已合入', observedAt: observed.toISOString(),
  }], now))
  const { loop: ordinary } = await capture(47)
  const { loop: promised } = await capture(48, true)
  assert.deepEqual(calls, [47, 48])
  merged = true
  now = new Date(+clock + 5_000)
  await done(47, clock)
  await h.run(h.attention.verifyDue(now))
  assert.equal((await h.run(h.attention.ledger(now))).items.find(({ id }) => id === ordinary.id)?.state, 'soft_closed')
  assert.deepEqual(calls, [47, 48, 47])

  now = new Date(+clock + 120_000)
  await h.exec((db) => db.prepare('UPDATE loops SET next_verify_at = ? WHERE id = ?').run(now.toISOString(), promised.id))
  const reading = h.run(h.attention.verifyDue(now))
  await started.promise
  const queryStarted = now
  now = new Date(+now + 1_000)
  await done(48, queryStarted)
  release.resolve()
  await reading
  assert.deepEqual(calls, [47, 48, 47, 48, 48])
  await h.run(h.attention.tick(now, cadence))
  assert.deepEqual(await h.sql(`SELECT reason_codes_json FROM touches WHERE loop_id = ? AND posture = 'card'`, promised.id),
    [{ reason_codes_json: '["tier0_fulfillment"]' }])
  assert.equal((await h.run(h.attention.ledger(now))).items.find(({ id }) => id === promised.id)?.state, 'soft_closed')
  assert.deepEqual(calls, [47, 48, 47, 48, 48])
})

test('probe timeout cannot hold the primary reply; the P.S. gives the last observed time and uses backoff', async (t) => {
  let signalled: AbortSignal | undefined
  let calls = 0
  const h = await createAttentionHarness(t, '', {
    clock: () => clock, infer: () => reply, probes: { timeoutMs: 500, run: async (_, __, options) => {
      calls++
      signalled = options?.signal
      return new Promise(() => {})
    } },
  })
  await seed(h, [{ id: 'slow', key: prKey(46) }])
  await h.exec((db) => db.prepare("UPDATE loops SET source_url = ? WHERE id = 'slow'").run(prUrl(46)))
  const source = await postTurn(h)
  assert.equal((await primary(h, source.id)).content, reply)
  assert.deepEqual(await psRows(h), [])
  const [ps] = await until(async () => { const rows = await psRows(h); return rows.length ? rows : undefined })
  assert.equal(signalled?.aborted, true)
  assert.match(ps!.content, /上次看到是 12\/10 07:00.*此前仍待检查.*？.*https:\/\/github\.com\/org\/app\/pull\/46/u)
  assert.doesNotMatch(ps!.content, /刚核过|有新进展等你处理/u)
  await h.run(h.attention.verifyDue(new Date(+clock + 60_000)))
  assert.equal(calls, 1)
})

test('legacy Jira reassignment cancels staleReturn, heals the probe row and posts one quiet fact', async (t) => {
  const notifications: unknown[] = []
  const paths: string[] = []
  const h = await createAttentionHarness(t, '', { clock: () => clock, notifyDesktop: (notice) => { notifications.push(notice) },
    probes: { fetchJson: async (url) => {
      paths.push(url)
      return url.endsWith('/myself') ? { accountId: 'self' }
        : { fields: { status: { name: 'In Progress' }, assignee: { accountId: 'new', displayName: 'Alice' } } }
    } },
  })
  await h.send('PATCH', '/v2/connectors/jira', { enabled: true, config: { baseUrl: 'https://jira.example.test', apiToken: 'fixture-token' } })
  await seed(h, [{ id: 'legacy', key: 'jira:demo-42', title: 'DEMO-42 上线确认' }])
  await h.run(h.attention.tick(clock, cadence))
  const [notice] = await until(async () => { const rows = await courtRows(h); return rows.length ? rows : undefined })
  assert.equal(notice?.quiet, 1)
  assert.match(notice!.content, /刚核过.*Alice.*不用你接手.*\[DEMO-42\].*https:\/\/jira\.example\.test\/browse\/DEMO-42/u)
  assert.deepEqual(notifications, [])
  assert.equal(paths.filter((url) => url.includes('/issue/')).length, 1)
  const [row] = await h.sql(`SELECT probe_kind, json_extract(probe_args_json, '$.key') AS key, probe_status, close_by, court, source_url,
    last_verified_at FROM loops WHERE id = 'legacy'`)
  assert.deepEqual(row, { probe_kind: 'jira', key: 'DEMO-42', probe_status: 'ok', close_by: 'evidence', court: 'them',
    source_url: 'https://jira.example.test/browse/DEMO-42', last_verified_at: clock.toISOString() })
  await h.run(h.attention.tick(new Date(+clock + 20 * 60_000), cadence))
  assert.equal((await courtRows(h)).length, 1)
  assert.deepEqual(await h.sql(`SELECT id FROM touches WHERE json_extract(meta_json, '$.staleReturn') = 1`), [])
})

test('current PR facts distinguish historical self-authored waiting, a real handoff, review, merged, and closed', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => clock, probes: { run: async (_, args) => {
    const number = Number(args.find((arg) => arg.startsWith('number='))?.slice(7))
    return prReply(number, number < 53 ? { author: { login: 'casey' } }
      : number === 54 ? { state: 'MERGED', mergedBy: { login: 'alice' } }
        : number === 55 ? { state: 'CLOSED' } : {})
  } } })
  await seed(h, [
    { id: 'old-self', key: prKey(51), told: true }, { id: 'actual-change', key: prKey(52) }, { id: 'reviewer', key: prKey(53) },
    { id: 'merged', key: prKey(54) }, { id: 'closed', key: prKey(55) },
  ])
  await h.run(h.attention.ingestSignals([{ objectKey: prKey(52), probe: 'sensor_fact', level: 2, verdict: 'progressed',
    summary: '此前需要修改', courtHint: 'you', observedAt: at(10, 8).toISOString() }], at(10, 8)))
  await h.run(h.attention.verifyDue(clock))
  const updates = await until(async () => { const rows = await courtRows(h); return rows.length ? rows : undefined })
  assert.deepEqual(updates.map(({ loopId, quiet }) => [loopId, quiet]), [['actual-change', 1]])
  assert.deepEqual(await h.sql('SELECT id, court, state FROM loops ORDER BY id'), [
    { id: 'actual-change', court: 'them', state: 'open' }, { id: 'closed', court: 'you', state: 'soft_closed' },
    { id: 'merged', court: 'you', state: 'soft_closed' }, { id: 'old-self', court: 'them', state: 'open' },
    { id: 'reviewer', court: 'you', state: 'open' },
  ])
})

test('ingestion syncs told and explicit loops, never untouched intake or known bad history, and dedupes replay', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => clock })
  const items = [
    { id: 'focus', key: prKey(61) }, { id: 'told', key: prKey(62), trust: 'inferred', told: true },
    { id: 'unseen', key: prKey(63), trust: 'inferred' }, { id: 'misclassified', key: prKey(64), told: true },
  ] as const
  await seed(h, items)
  const signals = items.map(({ id, key }, i): AttentionSignal => ({
    objectKey: key, probe: 'sensor_fact', level: 2, verdict: 'progressed', summary: 'Alice 已接手', courtHint: 'them',
    url: prUrl(61 + i), observedAt: clock.toISOString(), digest: `move-${id}`, initialMisclassification: id === 'misclassified',
  }))
  await h.run(h.attention.ingestSignals(signals, clock))
  await h.run(h.attention.ingestSignals(signals, clock))
  const updates = await until(async () => { const rows = await courtRows(h); return rows.length >= 2 ? rows : undefined })
  assert.deepEqual(updates.map(({ loopId, quiet }) => [loopId, quiet]), [['focus', 1], ['told', 1]])
  assert.ok(updates.every(({ content }) => /Alice 已接手.*不用你接手.*https:\/\/github\.com/u.test(content)))
  assert.deepEqual(await h.sql(`SELECT count(*) AS n FROM touches WHERE json_extract(meta_json, '$.courtObserved') = 'them'
    AND reason_codes_json LIKE '%jit_court_moved%'`), [{ n: 4 }])
  assert.deepEqual(await h.sql(`SELECT court, state, closed_by, last_verified_at FROM loops WHERE id = 'unseen'`),
    [{ court: 'them', state: 'soft_closed', closed_by: 'evidence', last_verified_at: null }])
})

test('a sensor court move on a repeated digest records evidence without renewing an old probe', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => clock, probes: { run: async () => prReply(65) } })
  await seed(h, [{ id: 'sensed', key: prKey(65) }])
  await h.run(h.attention.verifyDue(at(10, 8)))
  const fact = { objectKey: prKey(65), probe: 'sensor_fact', level: 2, verdict: 'progressed', summary: '最新交接记录', digest: 'same' } as const
  await h.run(h.attention.ingestSignals([{ ...fact, courtHint: 'you' }], at(10, 9)))
  await h.run(h.attention.ingestSignals([{ ...fact, courtHint: 'them' }], clock))
  const notice = await until(async () => (await courtRows(h))[0])
  assert.match(notice.content, /上次看到.*最新交接记录/u)
  assert.deepEqual(await h.sql("SELECT last_verified_at, court FROM loops WHERE id = 'sensed'"),
    [{ last_verified_at: at(10, 8).toISOString(), court: 'them' }])
  assert.deepEqual(await h.sql("SELECT probe, observed_at FROM evidence WHERE loop_id = 'sensed' ORDER BY rowid DESC LIMIT 1"),
    [{ probe: 'sensor_fact', observed_at: clock.toISOString() }])
})

test('an explicitly deferred loop moves court silently even when another move syncs on the main timeline', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => clock })
  await seed(h, [{ id: 'deferred', key: prKey(66) }, { id: 'active', key: prKey(67) }])
  await h.exec((db) => db.exec("UPDATE loops SET state = 'someday' WHERE id = 'deferred'"))
  await h.run(h.attention.ingestSignals([66, 67].map((number) => ({
    objectKey: prKey(number), probe: 'sensor_fact', level: 2, verdict: 'progressed', summary: 'Alice 已接手', courtHint: 'them',
  })), clock))
  await until(async () => (await courtRows(h)).find(({ loopId }) => loopId === 'active'))
  assert.deepEqual((await courtRows(h)).map(({ loopId }) => loopId), ['active'])
  assert.deepEqual(await h.sql("SELECT state, court FROM loops WHERE id = 'deferred'"), [{ state: 'someday', court: 'them' }])
})

test('a failed background court delivery is logged and does not roll back the court move', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => clock })
  await seed(h, [{ id: 'focus', key: prKey(68) }])
  await h.exec((db) => db.exec(`CREATE TRIGGER fail_notice BEFORE INSERT ON touches
    WHEN json_extract(NEW.meta_json, '$.courtSync') = 1 BEGIN SELECT RAISE(ABORT, 'notice write failed'); END`))
  let warning: string | undefined
  const logger = Logger.make(({ logLevel, message, cause }) => {
    if (logLevel === 'Warn') warning = `${String(message)} ${Cause.pretty(cause)}`
  })
  await h.run(h.attention.ingestSignals([{ objectKey: prKey(68), probe: 'sensor_fact', level: 2, verdict: 'progressed',
    summary: 'Alice 已接手', courtHint: 'them',
  }], clock).pipe(Effect.provide(Logger.layer([logger]))))
  assert.match(await until(async () => warning), /Attention background delivery failed.*notice write failed/su)
  assert.deepEqual(await h.sql("SELECT court FROM loops WHERE id = 'focus'"), [{ court: 'them' }])
  assert.deepEqual(await h.sql("SELECT id FROM messages WHERE role = 'assistant'"), [])
})

test('patrol and an irreversible deadline both check again when the scheduler has not reached the loop', async (t) => {
  const calls: number[] = []
  const h = await createAttentionHarness(t, '', { clock: () => clock, probes: { run: async (_, args) => {
    const number = Number(args.find((arg) => arg.startsWith('number='))?.slice(7))
    calls.push(number)
    return prReply(number, { state: 'MERGED', mergedBy: { login: 'alice' } })
  } } })
  await seed(h, [{ id: 'patrol', key: prKey(71) }, { id: 'deadline', key: prKey(72) }])
  await h.exec((db) => {
    for (const [id, number] of [['patrol', 71], ['deadline', 72]]) db.prepare(`UPDATE loops
      SET probe_kind = 'gh_pr', probe_args_json = ?, probe_status = 'ok', last_verified_at = ?, next_verify_at = ?,
      close_by = 'evidence', last_touched_at = ? WHERE id = ?`).run(
      JSON.stringify({ kind: 'gh_pr', repo: 'org/app', number }), old, at(10, 17).toISOString(), old, id,
    )
    db.prepare(`UPDATE loops SET due_at = ?, irreversible = 1 WHERE id = 'deadline'`).run(at(10, 12).toISOString())
  })
  h.attention.bindBrain({ activeTurns: () => 0,
    patrol: async () => ({ text: '{"loopId":"patrol","say":"需要尽快处理"}', tokens: 1 }),
  })
  assert.equal(await h.run(h.attention.patrolDue(() => clock)), null)
  assert.deepEqual((await h.run(h.attention.tick(clock, cadence))).touchIds, [])
  assert.deepEqual(calls, [71, 72])
  assert.deepEqual(await h.sql('SELECT id, state FROM loops ORDER BY id'), [
    { id: 'deadline', state: 'soft_closed' }, { id: 'patrol', state: 'soft_closed' },
  ])
  assert.deepEqual(await h.sql("SELECT id FROM touches WHERE posture = 'card'"), [])
})

test('closing the daemon cancels a hanging probe and a hanging background phrase', async (t) => {
  let phrasing: AbortSignal | undefined
  let probing: AbortSignal | undefined
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: () => reply, probes: { run: async (_, __, options) => {
    probing = options?.signal
    return new Promise(() => {})
  } } })
  h.attention.bindBrain({ activeTurns: () => 0, phrase: async (_, signal) => {
    phrasing = signal
    return new Promise(() => {})
  } })
  await seed(h, [{ id: 'writing', key: 'external:outline' }])
  const source = await postTurn(h)
  assert.equal((await primary(h, source.id)).content, reply)
  await until(async () => phrasing)
  await seed(h, [{ id: 'probing', key: prKey(73) }])
  const verification = h.run(h.attention.verifyDue(clock)).catch(() => undefined)
  await until(async () => probing)
  await h.runtime.dispose()
  await verification
  assert.equal(phrasing?.aborted, true)
  assert.equal(probing?.aborted, true)
})
