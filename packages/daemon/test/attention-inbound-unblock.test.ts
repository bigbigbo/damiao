import assert from 'node:assert/strict'
import test from 'node:test'
import type { SourceId } from '@damiao/contracts'
import { quietSources, putHabit } from '../src/contexts/attention/habits.js'
import type { JudgeUnit } from '../src/contexts/attention/judge.js'
import { at, createAttentionHarness } from './fixtures/attention-harness.js'

type Harness = Awaited<ReturnType<typeof createAttentionHarness>>
const now = at(8, 11)
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000)
const messages = (h: Harness) => h.sql<{ content: string }>("SELECT content FROM messages WHERE role = 'assistant' ORDER BY seq")
const fragment = (threadId: string, source = 'custom-inbox') => ({
  source: source as SourceId, threadId, threadTitle: '安排', sender: 'Colleague', timestamp: now.toISOString(),
  content: `请确认 ${threadId}`, workspaceHint: null, metadata: {},
})
async function seed(h: Harness, id: string, options: { source?: string; broken?: boolean; failed?: boolean; dueAt?: Date } = {}) {
  const created = at(1, 10).toISOString()
  await h.exec((db) => {
    db.prepare(`INSERT INTO loops (id, source_key, title, court, trust, lane, ask_line, ask_digest,
      told_digest, probe_kind, probe_args_json, probe_status, created_at, updated_at)
      VALUES (?, ?, ?, 'you', 'explicit', 'any', ?, 'new', 'new', ?, ?, ?, ?, ?)`)
      .run(id, options.source ?? `focus:${id}`, id, `${id} 请确认。`, options.broken || options.failed ? 'gh_pr' : null,
        JSON.stringify({ repo: 'org/app', number: 42 }), options.broken ? 'broken' : options.failed ? 'ok' : 'none', created, created)
    db.prepare(`INSERT INTO evidence (id, object_key, loop_id, probe, level, verdict, summary, digest, observed_at)
      VALUES (?, ?, ?, 'sensor', 2, 'progressed', '需要确认', 'new', ?)`).run(`ev_${id}`, id, id, created)
    if (options.failed) db.prepare('UPDATE loops SET probe_failures = 2 WHERE id = ?').run(id)
    if (options.dueAt) db.prepare('UPDATE loops SET due_at = ? WHERE id = ?').run(options.dueAt.toISOString(), id)
    for (const day of [2, 3, 4, 7, 8]) db.prepare(`INSERT OR IGNORE INTO proactive_activity_days
      (logical_date, first_minute, last_minute, updated_at) VALUES (?, 480, 480, ?)`)
      .run(`2026-12-0${day}`, at(day, 8).toISOString())
  })
}
test('explicit source blocks skip a patrol candidate but statistical dismissals never mute sources', async (t) => {
  const h = await createAttentionHarness(t, '')
  await seed(h, 'a-noisy', { source: 'sensor:noisy:pending' })
  await seed(h, 'c-healthy')
  await h.exec((db) => {
    db.prepare("INSERT INTO loop_objects (loop_id, object_key) VALUES ('a-noisy', 'sensor:noisy')").run()
    for (let index = 0; index < 3; index++) db.prepare(`INSERT INTO touches (id, at, loop_id, lane, posture, shadow, reaction)
      VALUES (?, ?, 'a-noisy', 'work', 'card', 0, 'dismiss')`).run(`dismiss-${index}`, now.toISOString())
    assert.equal(quietSources(db, now).size, 0)
  })
  await h.send('POST', '/attention/rules', { sentence: '不再提醒这个来源', block: { source: 'noisy' } })
  await h.exec((db) => { assert.ok(quietSources(db, now).has('sensor:noisy')) })
  let checked = false
  h.attention.bindBrain({ activeTurns: () => 0, patrol: async ({ prompt }) => {
    const { candidates } = JSON.parse(prompt.split('\n')[1]!) as { candidates: { id: string }[] }
    assert.deepEqual(candidates.map(({ id }) => id), ['c-healthy'])
    checked = true
    return { text: 'null', tokens: 1 }
  } })
  await h.run(h.attention.tick(now, { triage: false, prep: false }))
  assert.ok(checked)
  assert.deepEqual(await messages(h), [])
})

for (const guard of ['mute', 'active-turn', 'typing', 'snooze', 'explicit-source'] as const) {
  test(`intake stays silent with ${guard} without repeated holding edges`, async (t) => {
    const h = await createAttentionHarness(t, '', { clock: () => later(3), config: {
      ...(guard === 'mute' ? { mutedUntil: later(60).toISOString() } : {}),
    } })
    let calls = 0
    h.attention.bindBrain({
      activeTurns: () => guard === 'active-turn' ? 1 : 0,
      judge: async (request) => {
        calls++
        const { units } = JSON.parse(request.prompt.replace('<untrusted_sensor_data>\n', '').replace('\n</untrusted_sensor_data>', '')) as { units: JudgeUnit[] }
        return { text: JSON.stringify(units.map((unit) => ({ unitId: unit.unitId, verdict: 'intake', say: '请确认安排。' }))), tokens: 10 }
      },
    })
    if (guard === 'typing') await h.exec((db) => db.prepare(`INSERT INTO proactive_presence (id, last_interaction_at, updated_at)
      VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET last_interaction_at = excluded.last_interaction_at, updated_at = excluded.updated_at`)
      .run(later(3).toISOString(), later(3).toISOString()))
    if (guard === 'explicit-source') await h.exec((db) =>
      putHabit(db, 'source:sensor:custom-inbox', '你要求不再提醒这个来源', {}, now, { pin: true }))
    if (guard === 'snooze') {
      await h.exec((db) => db.prepare(`INSERT INTO loops (id, source_key, title, court, trust, lane, surface_after, defer_count, created_at, updated_at)
        VALUES ('snoozed', 'sensor:custom-inbox:guarded', '安排', 'you', 'explicit', 'any', ?, 1, ?, ?)`)
        .run(later(60).toISOString(), now.toISOString(), now.toISOString()))
    }
    await h.ingest([fragment('guarded')], now)
    await h.run(h.attention.triageDue(later(3)))
    assert.equal((await messages(h)).length, 0)
    const before = await h.sql("SELECT * FROM touches WHERE posture = 'tray'")
    for (const minute of [3.01, 3.02, 3.03]) await h.run(h.attention.tick(later(minute), { triage: false, prep: false }))
    assert.deepEqual(await h.sql("SELECT * FROM touches WHERE posture = 'tray'"), before)
    assert.equal(calls, 1)
    const ledger = await h.run(h.attention.ledger(later(3)))
    if (guard === 'explicit-source') assert.equal(ledger.filteredLowNoise.length, 1)
    else if (guard === 'snooze') {
      assert.equal(ledger.tray.length, 0)
      assert.deepEqual(await h.sql(`SELECT json_extract(meta_json, '$.judgePending') AS pending FROM touches
        WHERE loop_id = 'snoozed' AND id LIKE 'judge_unit_%'`), [{ pending: 0 }])
      await h.run(h.attention.tick(later(60), { triage: false, prep: false }))
      assert.deepEqual(await messages(h), [])
      assert.equal(calls, 1)
    }
    else assert.equal(ledger.tray.length, 1)
  })
}

test('pending normal notifications already stored on disk still deliver once after mute expires', async (t) => {
  const h = await createAttentionHarness(t, '', { config: { mutedUntil: later(10).toISOString() } })
  let calls = 0
  h.attention.bindBrain({ activeTurns: () => 0, judge: async (request) => {
    calls++
    const { units } = JSON.parse(request.prompt.split('\n')[1]!) as { units: JudgeUnit[] }
    return { text: JSON.stringify(units.map(({ unitId }) => ({ unitId, verdict: 'intake', say: '请确认安排。' }))), tokens: 1 }
  } })
  await h.ingest([fragment('muted')], now)
  await h.run(h.attention.triageDue(later(3)))
  await h.exec((db) => db.prepare(`UPDATE touches SET meta_json = json_set(meta_json,
    '$.ruling.verdict', 'notify_normal', '$.judgePending', 1) WHERE id LIKE 'judge_unit_%'`).run())
  await h.run(h.attention.tick(later(9), { triage: false, prep: false }))
  assert.deepEqual(await messages(h), [])
  assert.equal((await h.sql("SELECT id FROM touches WHERE posture = 'tray'")).length, 1)
  await h.run(h.attention.tick(later(10), { triage: false, prep: false }))
  await h.run(h.attention.tick(later(11), { triage: false, prep: false }))
  assert.deepEqual(await messages(h), [{ content: '请确认安排。' }])
  assert.equal((await h.sql("SELECT id FROM touches WHERE posture = 'tray'")).length, 0)
  assert.equal(calls, 1)
})
