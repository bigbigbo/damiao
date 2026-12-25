import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  ConfirmWorldFactCandidateResult, DismissWorldFactCandidateResult, MessageId, ProactiveState, WorldFact,
  WorldFactCandidateConflict, WorldFactCandidateList, WorldFactCandidateUnprocessable,
} from '@damiao/contracts'
import { Layer, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import {
  insertPreparedCandidates, listRecentCandidateKeys, prepareCandidates,
} from '../src/contexts/proactive/fact-candidates.js'
import { logicalDay } from '../src/contexts/proactive/gate.js'
import { changed, ProactiveService } from '../src/contexts/proactive/service.js'
import { DAY_MS } from '../src/contexts/proactive/state.js'
import { createDaemon } from '../src/edge/server.js'
import { DaemonConfig } from '../src/platform/config.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'
import { offlineHerdr } from './fixtures/offline-herdr.js'

const origin = new Date(2035, 0, 10, 3, 59).getTime()
const iso = (delta = 0) => new Date(origin + delta).toISOString()
const candidatePath = '/proactive/fact-candidates'
const notice = (factKey: string) => ({ factKey, summary: '某同事未来两天请假' })
const command = (clientRequestId: string, expectedVersion = 1) => ({ clientRequestId, expectedVersion })

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-foreign-notices-'))
  const token = 'a'.repeat(64)
  let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined
  t.after(async () => {
    try { await daemon?.stop() } finally { await rm(directory, { recursive: true, force: true }) }
  })
  daemon = await createDaemon({
    config: Layer.succeed(DaemonConfig, { directory, home: directory, piAgentDir: join(directory, 'pi'), token }),
    connectors: { autoPoll: false }, scheduleClock: { intervalMs: 7 * DAY_MS },
    clock: Layer.effectDiscard(TestClock.setTime(origin)).pipe(Layer.provideMerge(TestClock.layer())),
    proactiveClock: () => new Date(origin), herdrGateway: offlineHerdr,
  })
  const { app, runtime } = daemon
  const store = await runtime.runPromise(SqliteStore)
  const proactive = await runtime.runPromise(ProactiveService)
  let serial = 0
  const request = (path: string, body?: unknown, auth = true) => app.request(`/v1${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(auth && { Authorization: `Bearer ${token}` }), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const api = async (path: string, status: number, body?: unknown) => {
    const response = await request(path, body)
    const value: unknown = await response.json()
    assert.equal(response.status, status, JSON.stringify(value))
    return value
  }
  return {
    api, request, runtime, store,
    adjust: (ms: number) => runtime.runPromise(TestClock.adjust(ms)),
    state: async () => Schema.decodeUnknownSync(ProactiveState)(await api('/proactive/state', 200)),
    prompt: () => runtime.runPromise(proactive.prompt(true, true)),
    list: async (query = '') => Schema.decodeUnknownSync(WorldFactCandidateList)(await api(candidatePath + query, 200)).candidates,
    stage: (drafts: readonly unknown[], feeds: readonly { id: string; occurredAt: string }[] = [], deliver = true) =>
      runtime.runPromise(store.write((tx) => {
        const { db, now } = tx
        const runId = `run-${++serial}`
        const at = new Date(now)
        const accepted = prepareCandidates(db, drafts, { runId, feeds }, at, () => `candidate-${++serial}`)
        if (!accepted.length || !deliver) return []
        const messageId = MessageId.make(`message-${serial}`)
        db.prepare(`INSERT INTO decision_runs (id, snapshot_key, day_key, engine, rubric, status, started_at)
          VALUES (?, 'fixture', ?, 'fixture', 'fixture', 'sent', ?)`).run(runId, logicalDay(at).dayKey, now)
        const event = tx.appendEvent({ type: 'message.created', entityId: messageId, version: 1, summary: {} })
        db.prepare(`INSERT INTO messages (id, seq, role, content, refs_json, created_at)
          VALUES (?, ?, 'assistant', '外部通知', '[]', ?)`).run(messageId, event.seq, now)
        const candidates = insertPreparedCandidates(db, messageId, accepted)
        changed(tx, 'fact_candidates')
        return candidates
      })),
    revisions: () => runtime.runPromise(store.read((db) => ({
      facts: db.prepare('SELECT facts_rev FROM proactive_checkpoint WHERE id = 1').pluck().get(),
      events: db.prepare(`SELECT entity_id, version FROM events WHERE type = 'proactive.changed' ORDER BY seq`).all(),
    }))),
  }
}

test('prepare isolates external text; confirmation preserves the displayed draft and replays without duplicate events', async (t) => {
  const app = await fixture(t)
  const summary = 'cookie: synthetic\n某同事未来两天请假 https://example.test/details ' + '测试内容'.repeat(24)
  const feeds = [{ id: 'notice-1', occurredAt: iso(-60_000) }]
  const [candidate] = await app.stage([
    { ...notice('injected-key'), sourceRef: 'desk:example' },
    { ...notice('global-write'), impact: 'global' },
    { ...notice('unknown-evidence'), evidenceFeedIds: ['not-in-snapshot'] },
    { ...notice('  Leave.NOTICE  '), summary, scopeTags: [' team ', 'team'], ttlDays: 7, evidenceFeedIds: ['notice-1'] },
  ], feeds)
  assert.ok(candidate)
  assert.equal(candidate.factKey, 'leave.notice')
  assert.equal(candidate.expiresAt, iso(7 * DAY_MS - 60_000))
  assert.equal(candidate.candidateExpiresAt, iso(3 * DAY_MS))
  assert.equal(Array.from(candidate.summary).length, 50)
  assert.match(candidate.summary, /\[REDACTED\] 某同事/)
  assert.doesNotMatch(candidate.summary, /synthetic|https?:/)
  assert.deepEqual(await app.list('?status=pending'), [candidate])
  assert.equal((await app.request(candidatePath, undefined, false)).status, 401)
  await app.api(`${candidatePath}?ids=${Array.from({ length: 51 }, (_, i) => `c${i}`).join(',')}`, 400)
  await app.api(`${candidatePath}?ids=,`, 400)
  await app.api(`${candidatePath}?status=confirmed`, 400)
  assert.deepEqual((await app.state()).facts, [])
  assert.deepEqual(JSON.parse(await app.prompt()).facts, [])
  const keys = await app.runtime.runPromise(app.store.read((db) => listRecentCandidateKeys(db, new Date(origin))))
  assert.deepEqual(keys, [{ factKey: 'leave.notice', status: 'pending', expiresAt: candidate.candidateExpiresAt }])
  const provenance = await app.runtime.runPromise(app.store.read((db) =>
    db.prepare('SELECT source_ref FROM world_fact_candidates').pluck().get()))
  assert.equal(provenance, 'feed:notice-1')

  const path = `${candidatePath}/${candidate.id}/confirm`
  await app.api(`${candidatePath}/missing/confirm`, 404, command('missing'))
  await app.api(path, 400, { ...command('invalid-override'), summary: 'override' })
  const stale = Schema.decodeUnknownSync(WorldFactCandidateConflict)(await app.api(path, 409, command('stale', 2)))
  assert.deepEqual(stale, { code: 'version_conflict', candidate })
  const before = await app.revisions()
  const { candidate: confirmed, fact } = Schema.decodeUnknownSync(ConfirmWorldFactCandidateResult)(await app.api(path, 200, command('confirm')))
  assert.deepEqual([confirmed.status, confirmed.promotedFactId, confirmed.version, confirmed.resolvedAt], ['confirmed', fact.id, 2, iso()])
  assert.deepEqual([fact.summary, fact.expiresAt, fact.deadlineAt, fact.scopeTags], [candidate.summary, candidate.expiresAt, candidate.deadlineAt, candidate.scopeTags])
  assert.equal(fact.impact, 'normal')
  assert.equal(fact.sourceRef, `desk:fact-candidate:${candidate.id}`)
  assert.deepEqual(await app.api(path, 200, command('confirm')), { candidate: confirmed, fact })
  await app.api(path, 409, command('confirm', 2))
  const terminal = Schema.decodeUnknownSync(WorldFactCandidateConflict)(
    await app.api(`${candidatePath}/${candidate.id}/dismiss`, 409, command('other-tab')),
  )
  assert.deepEqual(terminal, { code: 'candidate_not_pending', candidate: confirmed })
  assert.deepEqual(await app.list(), [])
  assert.deepEqual(await app.list(`?ids=${candidate.id}`), [confirmed])
  assert.deepEqual(await app.list(`?ids=${candidate.id},${candidate.id}`), [confirmed])
  assert.deepEqual((await app.state()).facts, [fact])
  assert.equal(JSON.parse(await app.prompt()).facts[0].summary, fact.summary)
  assert.deepEqual(await app.revisions(), { facts: Number(before.facts) + 1, events: [
    ...before.events, { entity_id: 'facts', version: fact.version }, { entity_id: 'fact_candidates', version: 2 },
  ] })
})

test('confirmation, dismissal and queries persist lazy expiry at the exact boundary', async (t) => {
  const app = await fixture(t)
  const drafts = ['confirm', 'dismiss', 'list'].map((key) => ({ ...notice(key), expiresAt: iso(60_000) }))
  const [confirm, dismiss] = await app.stage(drafts.slice(0, 2))
  const [list] = await app.stage(drafts.slice(2))
  assert.ok(confirm && dismiss && list)
  await app.adjust(60_000)
  const before = await app.revisions()
  const expired = (candidate: typeof confirm) => ({ ...candidate, status: 'expired', version: 2, resolvedAt: iso(60_000), updatedAt: iso(60_000) })
  for (const [action, candidate] of [['confirm', confirm], ['dismiss', dismiss]] as const) {
    const input = command(`late-${action}`)
    const path = `${candidatePath}/${candidate.id}/${action}`
    const response = { code: 'candidate_expired', candidate: expired(candidate) }
    assert.deepEqual(await app.api(path, 409, input), response)
    assert.deepEqual(await app.api(path, 409, input), response)
    const row = await app.runtime.runPromise(app.store.read((db) =>
      db.prepare('SELECT status, resolved_at, version FROM world_fact_candidates WHERE id = ?').get(candidate.id)))
    assert.deepEqual(row, { status: 'expired', resolved_at: iso(60_000), version: 2 })
  }
  assert.deepEqual(await app.list(`?ids=${list.id}`), [expired(list)])
  assert.deepEqual(await app.list(), [])
  assert.deepEqual((await app.state()).facts, [])
  const after = await app.revisions()
  assert.equal(after.facts, before.facts)
  assert.deepEqual(after.events.slice(before.events.length).map((row) => (row as { entity_id: string }).entity_id),
    ['fact_candidates', 'fact_candidates', 'fact_candidates'])
})

test('an active global fact added after a proposal is unchanged; the candidate remains dismissible', async (t) => {
  const app = await fixture(t)
  const [candidate] = await app.stage([notice('leave')])
  assert.ok(candidate)
  const global = Schema.decodeUnknownSync(WorldFact)(await app.api('/proactive/facts', 200, {
    factKey: 'leave', summary: '全局安排', impact: 'global',
  }))
  const before = await app.revisions()
  assert.deepEqual(await app.stage([{ ...notice('leave'), summary: '更新的安排' }]), [])
  const response = Schema.decodeUnknownSync(WorldFactCandidateConflict)(
    await app.api(`${candidatePath}/${candidate.id}/confirm`, 409, command('blocked-global')),
  )
  assert.equal(response.code, 'global_fact_protected')
  assert.match(response.message ?? '', /全局态势/)
  assert.deepEqual(response.candidate, candidate)
  assert.deepEqual((await app.state()).facts, [global])
  assert.deepEqual(await app.revisions(), before)
  const path = `${candidatePath}/${candidate.id}/dismiss`
  const input = command('dismiss-global')
  const { candidate: dismissed } = Schema.decodeUnknownSync(DismissWorldFactCandidateResult)(await app.api(path, 200, input))
  assert.deepEqual(await app.api(path, 200, input), { candidate: dismissed })
  assert.equal(dismissed.status, 'dismissed')
  assert.equal(dismissed.promotedFactId, null)
  assert.equal((await app.revisions()).facts, before.facts)
})

test('dedup compares normalized summary, expiry and deadline for facts and pending candidates', async (t) => {
  const app = await fixture(t)
  const draft = { ...notice('leave'), expiresAt: iso(2 * DAY_MS), deadlineAt: iso(DAY_MS) }
  const existing = Schema.decodeUnknownSync(WorldFact)(await app.api('/proactive/facts', 200, { ...draft, impact: 'normal' }))
  assert.deepEqual(await app.stage([{ ...draft, summary: `${draft.summary} https://example.test/details` }]), [])
  const [expiryChange] = await app.stage([{ ...draft, expiresAt: iso(2 * DAY_MS - 60_000) }])
  assert.ok(expiryChange)
  assert.equal(expiryChange.existingSummary, existing.summary)
  assert.deepEqual(await app.stage([{ ...draft, expiresAt: expiryChange.expiresAt }]), [])
  const [deadlineChange] = await app.stage([{ ...draft, expiresAt: expiryChange.expiresAt, deadlineAt: iso(DAY_MS + 60_000) }])
  assert.ok(deadlineChange)
  assert.equal((await app.list(`?ids=${expiryChange.id}`))[0]?.status, 'superseded')
  const [secondExpiry] = await app.stage([{ ...draft, deadlineAt: deadlineChange.deadlineAt, expiresAt: iso(2 * DAY_MS + 60_000) }])
  assert.ok(secondExpiry)
  assert.equal((await app.list(`?ids=${deadlineChange.id}`))[0]?.status, 'superseded')
  assert.deepEqual(await app.stage([{ ...draft, deadlineAt: secondExpiry.deadlineAt, expiresAt: secondExpiry.expiresAt }]), [])
  await app.stage([{ ...draft, expiresAt: iso(2 * DAY_MS + 120_000) }], [], false)
  assert.deepEqual(await app.list(), [secondExpiry])
  const { fact } = Schema.decodeUnknownSync(ConfirmWorldFactCandidateResult)(
    await app.api(`${candidatePath}/${secondExpiry.id}/confirm`, 200, command('update')),
  )
  assert.deepEqual([fact.id, fact.version, fact.summary, fact.expiresAt, fact.deadlineAt],
    [existing.id, existing.version + 1, existing.summary, secondExpiry.expiresAt, secondExpiry.deadlineAt])
  const [deadlineOnly] = await app.stage([{ ...draft, deadlineAt: iso(DAY_MS + 120_000), expiresAt: fact.expiresAt }])
  assert.ok(deadlineOnly)
  assert.equal(deadlineOnly.expiresAt, fact.expiresAt)
  const asUtcPlusEight = (value: string) =>
    new Date(Date.parse(value) + 8 * 60 * 60_000).toISOString().replace('Z', '+08:00')
  assert.deepEqual(await app.stage([{ ...draft, deadlineAt: asUtcPlusEight(deadlineOnly.deadlineAt!), expiresAt: asUtcPlusEight(fact.expiresAt) }]), [])
  const [withoutDeadline] = await app.stage([{ ...notice('leave'), expiresAt: fact.expiresAt }])
  assert.equal(withoutDeadline?.deadlineAt, null)
  assert.equal((await app.list(`?ids=${deadlineOnly.id}`))[0]?.status, 'superseded')
  const [withDeadline] = await app.stage([{ ...draft, deadlineAt: deadlineOnly.deadlineAt!, expiresAt: fact.expiresAt }])
  assert.equal(withDeadline?.deadlineAt, deadlineOnly.deadlineAt)
  assert.equal((await app.list(`?ids=${withoutDeadline!.id}`))[0]?.status, 'superseded')
})

test('round, 04:00 logical-day and pending quotas allow replacement without occupying another slot', async (t) => {
  const app = await fixture(t)
  const batch = (start: number) => [start, start + 1, start + 2].map((i) => notice(`notice-${i}`))
  const [first] = await app.stage([notice('notice-0'), { factKey: ' NOTICE-0 ', summary: '同主题更新' }, ...batch(1)])
  assert.equal(first?.summary, '同主题更新')
  assert.equal((await app.list()).length, 2)
  assert.equal((await app.stage(batch(3))).length, 2)
  assert.equal((await app.stage(batch(6))).length, 2)
  assert.deepEqual(await app.stage(batch(9)), [])
  await app.adjust(60_000)
  assert.equal((await app.stage(batch(9))).length, 2)
  assert.equal((await app.stage(batch(12))).length, 2)
  assert.deepEqual(await app.stage(batch(15)), [])
  const [replacement] = await app.stage([{ factKey: 'notice-0', summary: '同主题再次更新' }, notice('overflow')])
  assert.equal(replacement?.factKey, 'notice-0')
  assert.equal((await app.list()).length, 10)
  assert.equal((await app.list(`?ids=${first!.id}`))[0]?.status, 'superseded')
})

test('dismissal cooldown blocks repeated evidence but admits newer evidence and expires after 24 hours', async (t) => {
  const app = await fixture(t)
  const feed = { id: 'old-notice', occurredAt: iso(-60_000) }
  const draft = { ...notice('leave'), evidenceFeedIds: [feed.id] }
  const [candidate] = await app.stage([draft], [feed])
  assert.ok(candidate)
  await app.api(`${candidatePath}/${candidate.id}/dismiss`, 200, command('ignore'))
  assert.deepEqual(await app.stage([draft], [feed]), [])
  assert.deepEqual(await app.stage([{ ...draft, evidenceFeedIds: ['stale-notice'] }],
    [{ id: 'stale-notice', occurredAt: iso(-120_000) }]), [])
  const [fresh] = await app.stage([{ ...draft, evidenceFeedIds: ['new-notice'] }], [{ id: 'new-notice', occurredAt: iso() }])
  assert.ok(fresh)
  assert.equal(fresh.observedAt, iso())
  await app.adjust(DAY_MS - 1)
  assert.deepEqual(await app.stage([draft], [feed]), [])
  await app.adjust(1)
  assert.equal((await app.stage([draft], [feed])).length, 1)
})

test('full whiteboard leaves the candidate pending and the same one-click request succeeds after freeing a slot', async (t) => {
  const app = await fixture(t)
  const [candidate] = await app.stage([notice('leave')])
  assert.ok(candidate)
  for (let i = 0; i < 15; i++) {
    await app.api('/proactive/facts', 200, { ...notice(`existing-${i}`), impact: 'normal' })
  }
  const { facts } = await app.state()
  const before = await app.revisions()
  const input = command('board-full-retry')
  const path = `${candidatePath}/${candidate.id}/confirm`
  const blocked = Schema.decodeUnknownSync(WorldFactCandidateUnprocessable)(await app.api(path, 422, input))
  assert.equal(blocked.code, 'fact_board_full')
  assert.match(blocked.message, /在对话中让助手先作废一条已有态势/)
  assert.deepEqual(blocked.candidate, candidate)
  assert.deepEqual(await app.list(), [candidate])
  assert.deepEqual((await app.state()).facts, facts)
  assert.deepEqual(await app.revisions(), before)
  await app.api(`/proactive/facts/${facts[0]!.id}/dismiss`, 200, {})
  assert.equal(Schema.decodeUnknownSync(ConfirmWorldFactCandidateResult)(await app.api(path, 200, input)).candidate.status, 'confirmed')
})

test('competing clicks settle exactly once and terminal receipts stay tied to their command', async (t) => {
  const app = await fixture(t)
  const [candidate] = await app.stage([notice('leave')])
  assert.ok(candidate)
  const path = `${candidatePath}/${candidate.id}`
  const actions = ['confirm', 'dismiss'] as const
  const responses = await Promise.all(actions.map((action) => app.request(`${path}/${action}`, command(action))))
  const winner = responses.findIndex(({ status }) => status === 200)
  assert.notEqual(winner, -1)
  assert.equal(responses[1 - winner]?.status, 409)
  const receipt = Schema.decodeUnknownSync(DismissWorldFactCandidateResult)(await responses[winner]!.json())
  assert.deepEqual(Schema.decodeUnknownSync(WorldFactCandidateConflict)(await responses[1 - winner]!.json()), {
    code: 'candidate_not_pending', candidate: receipt.candidate,
  })
  assert.equal(receipt.candidate.version, 2)
  assert.equal((await app.state()).facts.length, winner === 0 ? 1 : 0)
  await app.api(`${path}/${actions[1 - winner]}`, 409, command(actions[winner]!))
})

test('SQLite rejects invalid candidate writes and cascades candidate deletion from its message', async (t) => {
  const app = await fixture(t)
  const [candidate] = await app.stage([notice('leave')])
  assert.ok(candidate)
  await app.runtime.runPromise(app.store.write(({ db }) => {
    for (const assignment of [
      "impact = 'global'", "source_ref = 'desk:example'", "fact_key = 'natural language'",
      "status = 'dismissed'", `status = 'confirmed', resolved_at = '${iso()}'`,
    ]) {
      assert.throws(() => db.prepare(`UPDATE world_fact_candidates SET ${assignment} WHERE id = ?`).run(candidate.id), /CHECK constraint/)
    }
    assert.throws(() => db.prepare("UPDATE world_fact_candidates SET message_id = 'missing'").run(), /FOREIGN KEY constraint/)
    db.prepare('DELETE FROM messages WHERE id = ?').run(candidate.messageId)
  }))
  assert.deepEqual(await app.list(`?ids=${candidate.id}`), [])
})
