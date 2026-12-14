import assert from 'node:assert/strict'
import test from 'node:test'
import type { AttentionLedger, AttentionLoop, AttentionReceiptRef, SourceId } from '@damiao/contracts'
import { quietSources } from '../src/contexts/attention/habits.js'
import { ignoredOf } from '../src/contexts/attention/inbound.js'
import { applyJudgeBatch, freezeJudgeBatch, type JudgeUnit } from '../src/contexts/attention/judge.js'
import { emptyIdentity } from '../src/contexts/attention/probes/self-identity.js'
import type { PhraseRequest } from '../src/contexts/attention/render.js'
import { at, createAttentionHarness } from './fixtures/attention-harness.js'

type Harness = Awaited<ReturnType<typeof createAttentionHarness>>
const now = at(9, 11)
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000)
const unitsOf = (request: PhraseRequest) => (JSON.parse(request.prompt
  .replace('<untrusted_sensor_data>\n', '').replace('\n</untrusted_sensor_data>', '')) as { units: JudgeUnit[] }).units
const ignored = (id = 'item', overrides = {}) => ({
  id, source: 'custom:inbox', threadId: `thread:${id}`, threadTitle: '下午的安排',
  sender: 'Jakob', summary: '刚问你三点如何', timestamp: now.toISOString(), ...overrides,
})
async function seed(h: Harness, id: string, items: unknown[], date = now) {
  await h.exec((db) => db.prepare(`INSERT INTO touches (id, at, lane, posture, shadow, meta_json)
    VALUES (?, ?, 'work', 'quiet', 0, ?)`).run(id, date.toISOString(), JSON.stringify({ other: 'preserved', triageRun: { ignored: items } })))
}
const ledger = (h: Harness) => h.api<AttentionLedger>('/attention/ledger')
const rescue = (h: Harness, touchId: string, itemId: string) => h.send<AttentionLoop>('POST', '/attention/inbound/rescue', { touchId, itemId })
const receipts = (h: Harness) => h.sql<{ content: string; refs: string; event: string }>(`SELECT content, refs_json AS refs, summary_json AS event
  FROM messages JOIN events ON messages.seq = events.seq
  WHERE EXISTS (SELECT 1 FROM json_each(refs_json) WHERE json_extract(value, '$.kind') = 'attention_receipt') ORDER BY messages.seq`)

test('ignore settlement persists all 25 sanitized 140-character summaries, never raw credentials or huge bodies', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  await h.ingest(Array.from({ length: 25 }, (_, idx) => ({
    source: `arbitrary-${idx}` as SourceId, threadId: `thread-${idx}`, threadTitle: 'token=title-secret\n标题',
    sender: 'Authorization: Bearer sender-secret', timestamp: now.toISOString(),
    content: `password=body-secret ${'正文'.repeat(1_000)}`, workspaceHint: null, metadata: {},
  })), now)
  await h.exec((db) => {
    const batch = freezeJudgeBatch(db, now, emptyIdentity, 0)!
    applyJudgeBatch(db, batch, batch.units.map((unit, idx) => ({ unitId: unit.unitId, verdict: 'ignore',
      ...(idx === 0 ? { reason: `api_key=summary-secret ${'摘要'.repeat(150)}` } : {}) })), now, () => false)
  })
  const [touch] = await h.sql<{ meta_json: string; tokens: number }>("SELECT * FROM touches WHERE json_extract(meta_json, '$.triageRun.inspected') = 25")
  const saved = JSON.parse(touch!.meta_json).triageRun.ignored
  assert.equal(saved.length, 25)
  assert.equal(new Set(saved.map((item: { id: string }) => item.id)).size, 25)
  assert.doesNotMatch(touch!.meta_json, /(?:title|sender|body|summary)-secret/)
  for (const item of saved) {
    assert.ok(item.summary.length <= 140)
    assert.ok(item.sender.length <= 140 && item.threadTitle.length <= 140)
    assert.doesNotMatch(item.summary, /\n/)
    assert.ok(item.source.startsWith('arbitrary-'))
  }
})

test('production triage exposes ignored summaries and generic alerts in the same ledger', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => later(3) })
  h.attention.bindBrain({ activeTurns: () => 0, judge: async (request) => ({
    text: JSON.stringify(unitsOf(request).map((unit, index) => ({ unitId: unit.unitId, verdict: index ? 'notify_urgent' : 'ignore',
      title: '确认会议', say: '问你三点如何', reason: '无需回复的订阅消息', evidenceRefs: unit.evidenceRefs }))), tokens: 30,
  }) })
  await h.ingest(['newsletter', 'meeting'].map((threadId) => ({
    source: 'new-plugin' as SourceId, threadId, threadTitle: threadId, sender: 'Jakob',
    timestamp: now.toISOString(), content: threadId, workspaceHint: null, metadata: {},
  })), now)
  await h.run(h.attention.triageDue(later(3)))
  const state = await ledger(h)
  assert.equal(state.filteredLowNoise.length, 1)
  assert.equal(state.filteredLowNoise[0]!.source, 'new-plugin')
  assert.equal(state.inbound.length, 1)
  assert.deepEqual([state.inbound[0]!.source, state.inbound[0]!.urgent, state.inbound[0]!.summary], ['new-plugin', true, '问你三点如何'])
})

test('ignore-only triage emits one attention.updated sensor event so the live drawer refreshes', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => later(3) })
  let malformed = false
  h.attention.bindBrain({ activeTurns: () => 0,
    judge: async (request) => ({ text: malformed ? 'invalid JSON' : JSON.stringify(unitsOf(request).map((unit) => ({
      unitId: unit.unitId, verdict: 'ignore', reason: '无需回复的订阅消息',
    }))), tokens: 30 }) })
  const fragment = (date: Date) => ({
    source: 'generic-news' as SourceId, threadId: 'newsletter', threadTitle: '订阅消息', sender: 'Pat',
    timestamp: date.toISOString(), content: '无需回复', workspaceHint: null, metadata: {},
  })
  await h.ingest([fragment(now)], now)
  await h.run(h.attention.triageDue(later(3)))
  const events = () => h.sql<{ summary: string }>(`SELECT summary_json AS summary FROM events
    WHERE type = 'attention.updated' AND json_extract(summary_json, '$.reason') = 'sensor' ORDER BY seq`)
  assert.deepEqual((await events()).map((event) => JSON.parse(event.summary)), [{ reason: 'sensor', loopId: null }])
  const state = await ledger(h)
  assert.equal(state.filteredLowNoise.length, 1)
  assert.equal(state.filteredLowNoise[0]!.summary, '无需回复的订阅消息')
  assert.equal(state.inbound.length, 0)
  malformed = true
  await h.ingest([fragment(later(6))], later(6))
  await h.run(h.attention.triageDue(later(6)))
  assert.equal((await events()).length, 1, 'batch collection does not publish an unchanged drawer')
  await h.run(h.attention.triageDue(later(9)))
  assert.equal((await events()).length, 2, 'invalid classification publishes a visible fail-open fragment')
  assert.match((await h.run(h.attention.ledger(later(9)))).unjudged![0]!.quote, /无需回复/)
})

test('ledger excludes non-open and non-sensor loops, orders urgent/newest first, and includes latest evidence and touch', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  await h.exec((db) => {
    for (const [id, key, blocking, state, minutes] of [
      ['old', 'sensor:matrix:a', 1, 'open', -10], ['new', 'sensor:matrix:b', 1, 'open', -1],
      ['calm', 'sensor:matrix:c', 0, 'open', 0], ['done', 'sensor:matrix:d', 1, 'closed', 0],
      ['other', 'focus:x', 1, 'open', 0],
    ] as const) db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, blocking, state, created_at, updated_at, closed_at)
      VALUES (?, ?, ?, 'you', 'you', 'explicit', 'any', ?, ?, ?, ?, ?)`).run(id, key, id, blocking, state, now.toISOString(), later(minutes).toISOString(), state === 'closed' ? now.toISOString() : null)
    db.prepare(`INSERT INTO evidence (id, object_key, loop_id, probe, level, verdict, summary, digest, observed_at)
      VALUES ('e-new', 'sensor:matrix:b', 'new', 'sensor', 2, 'progressed', '最新摘要', 'latest', ?)`).run(now.toISOString())
    db.prepare(`INSERT INTO touches (id, at, loop_id, lane, posture, shadow) VALUES ('t-new', ?, 'new', 'work', 'quiet', 0)`).run(now.toISOString())
  })
  const state = await ledger(h)
  assert.deepEqual(state.inbound.map((item) => item.loopId), ['new', 'old', 'calm'])
  assert.deepEqual([state.inbound[0]!.summary, state.inbound[0]!.touchId], ['最新摘要', 't-new'])
})

test('filtered drawer is newest first, deduplicated by source/thread/time, unrescued, last 24h and capped at 30', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  await seed(h, 'old', [ignored('expired')], later(-1441))
  await seed(h, 'future', [ignored('future')], later(1))
  await seed(h, 'batch', Array.from({ length: 40 }, (_, i) => ignored(`n-${i}`, { timestamp: later(-i).toISOString() })))
  await seed(h, 'duplicate', [ignored('duplicate-id', { threadId: 'thread:n-0' }), ignored('rescued', { rescued: true })])
  const items = (await ledger(h)).filteredLowNoise
  assert.equal(items.length, 30)
  assert.equal(items[0]!.id, 'duplicate-id')
  assert.ok(items.every((item, i) => i === 0 || Date.parse(items[i - 1]!.timestamp) >= Date.parse(item.timestamp)))
  assert.ok(!items.some((item) => ['expired', 'future', 'rescued', 'n-0'].includes(item.id)))
  assert.ok(items.every((item) => !('rescued' in item)))
})

test('rescue atomically marks all matching summaries, opens generic encoded loop, preserves meta, and is idempotent after feedback', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  const item = ignored('one', { source: 'plug:任意', threadId: 'a:b/中文' })
  await seed(h, 'rescue-touch', [item])
  await seed(h, 'duplicate-touch', [{ ...item, id: 'other-id' }])
  const before = await ledger(h)
  const result = await rescue(h, 'rescue-touch', 'one')
  assert.equal(result.sourceKey, 'sensor:plug%3a%e4%bb%bb%e6%84%8f:a%3Ab%2F%E4%B8%AD%E6%96%87')
  assert.deepEqual([result.state, result.court, result.closeBy, result.lane, result.trust], ['open', 'you', 'you', 'any', 'explicit'])
  assert.equal(before.filteredLowNoise.length, 1)
  const after = await ledger(h)
  assert.equal(after.filteredLowNoise.length, 0)
  assert.equal(after.inbound[0]!.loopId, result.id)
  for (const row of await h.sql<{ meta: string }>("SELECT meta_json AS meta FROM touches WHERE id IN ('rescue-touch', 'duplicate-touch')")) {
    const meta = JSON.parse(row.meta)
    assert.equal(meta.other, 'preserved')
    assert.equal(meta.triageRun.ignored[0].rescued, true)
  }
  await Promise.all([rescue(h, 'rescue-touch', 'one'), rescue(h, 'rescue-touch', 'one')])
  assert.equal((await h.sql<{ n: number }>('SELECT COUNT(*) AS n FROM evidence'))[0]!.n, 1)
  await h.send('PATCH', `/attention/loops/${result.id}`, { action: 'done' })
  assert.equal((await rescue(h, 'rescue-touch', 'one')).state, 'closed', 'retry must not undo a later read decision')
  assert.equal((await ledger(h)).inbound.length, 0)
})

test('rescue updates a previously closed sensor loop; done/drop remove it without implicitly muting its source', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  for (let i = 0; i < 3; i++) {
    await seed(h, `t-${i}`, [ignored(`i-${i}`)])
    const result = await rescue(h, `t-${i}`, `i-${i}`)
    await h.send('PATCH', `/attention/loops/${result.id}`, { action: 'drop' })
  }
  assert.equal((await ledger(h)).inbound.length, 0)
  await h.exec((db) => assert.ok(!quietSources(db, now).has('sensor:custom%3ainbox')))
  await seed(h, 'new-version', [ignored('i-0', { timestamp: later(1).toISOString(), summary: '新的消息' })])
  const updated = await rescue(h, 'new-version', 'i-0')
  assert.equal(updated.state, 'open')
  assert.equal((await h.sql<{ n: number }>('SELECT COUNT(*) AS n FROM loops'))[0]!.n, 3)
  assert.equal((await ledger(h)).inbound[0]!.summary, '新的消息')
})

test('rescue marks an old requested touch and recent duplicates without scanning or modifying ancient and future history', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  const item = ignored('bounded')
  await seed(h, 'old-requested', [item], later(-72 * 60))
  await seed(h, 'recent-duplicate', [null, { ...item, id: 'recent' }], later(-36 * 60))
  await seed(h, 'ancient-duplicate', [{ ...item, id: 'ancient' }], later(-96 * 60))
  await seed(h, 'future-duplicate', [{ ...item, id: 'future' }], later(1))
  await rescue(h, 'old-requested', item.id)
  const rows = await h.sql<{ id: string; meta: string }>(`SELECT id, meta_json AS meta FROM touches
    WHERE id IN ('old-requested', 'recent-duplicate', 'ancient-duplicate', 'future-duplicate')`)
  for (const row of rows) {
    const items = ignoredOf(row.meta)
    assert.equal(items[0]!.rescued === true, ['old-requested', 'recent-duplicate'].includes(row.id), row.id)
    assert.equal(JSON.parse(row.meta).other, 'preserved')
  }
  assert.equal(JSON.parse(rows.find((row) => row.id === 'recent-duplicate')!.meta).triageRun.ignored[0], null)
})

test('ignoredOf rejects malformed metadata and blank IDs while retaining valid summaries', () => {
  for (const json of ['invalid JSON', 'null', '{}', '{"triageRun":{"ignored":{}}}']) assert.deepEqual(ignoredOf(json), [])
  const valid = ignored('valid')
  assert.deepEqual(ignoredOf(JSON.stringify({ triageRun: { ignored: [null, {}, ignored(''), ignored(' \n '), valid] } })), [valid])
})

test('rescue sanitizes title before fallback and clears obsolete urgency when reopening an existing thread', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  await seed(h, 'fallbacks', [
    ignored('summary-title', { threadTitle: ' \u001b[31m \u001b[0m ', summary: '从摘要恢复标题' }),
    ignored('default-title', { threadTitle: ' \t ', summary: '\u001b[0m \n ' }),
    ignored(' \n '),
  ])
  await h.exec((db) => db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, lane, trust,
    blocking, state, closed_at, created_at, updated_at)
    VALUES ('was-urgent', 'sensor:custom%3ainbox:thread%3Asummary-title', '旧紧急消息',
    'you', 'you', 'any', 'explicit', 1, 'closed', ?, ?, ?)`).run(now.toISOString(), now.toISOString(), now.toISOString()))
  const result = await rescue(h, 'fallbacks', 'summary-title')
  assert.equal(result.id, 'was-urgent')
  assert.equal(result.title, '从摘要恢复标题')
  assert.equal(result.blocking, false)
  assert.equal((await ledger(h)).inbound.find((item) => item.loopId === result.id)!.urgent, false)
  const fallback = await rescue(h, 'fallbacks', 'default-title')
  assert.equal(fallback.title, '捞出的消息')
  assert.ok((await ledger(h)).filteredLowNoise.every((item) => item.id.trim().length > 0))
})

test('rescue rejects missing/non-triage/wrong items, malformed/excess input and unauthenticated requests without writes', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  await seed(h, 'valid', [ignored()])
  await h.exec((db) => db.prepare(`INSERT INTO touches (id, at, lane, posture, meta_json)
    VALUES ('ordinary', ?, 'work', 'quiet', '{}')`).run(now.toISOString()))
  for (const touchId of ['missing', 'ordinary', 'valid']) {
    await h.send('POST', '/attention/inbound/rescue', { touchId, itemId: 'missing' }, 404)
  }
  for (const body of [{}, { touchId: 'valid', itemId: '' }, { touchId: 'valid', itemId: 'item', extra: true }]) {
    await h.send('POST', '/attention/inbound/rescue', body, 400)
  }
  await h.send('POST', '/attention/inbound/rescue', { touchId: 'valid', itemId: 'item' }, 401, false)
  assert.equal((await h.sql<{ n: number }>('SELECT COUNT(*) AS n FROM loops'))[0]!.n, 0)
})

for (const actor of ['teammate', 'casey']) test(`objective ${actor === 'casey' ? 'self_closed' : 'silent_closed'} signal writes one quiet zero-token main receipt and seven-day undo works`, async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  const captured = await h.run(h.attention.capture({
    title: '合入变更', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 70 } },
  }, now))
  const signal = { objectKey: 'gh:org/app#70', probe: 'gh_pr' as const, level: 3 as const, verdict: 'done' as const,
    actor, summary: '已确认合入', digest: `merge-${actor}`, observedAt: later(1).toISOString() }
  await h.run(h.attention.ingestSignals([signal], later(1)))
  await h.run(h.attention.ingestSignals([signal], later(2)))
  await h.run(h.attention.verifyDue(later(3)))
  const rows = await receipts(h)
  assert.equal(rows.length, 1)
  assert.match(rows[0]!.content, /已自动标为已完成（已确认合入）/)
  assert.equal(JSON.parse(rows[0]!.event).quiet, true)
  assert.equal(JSON.parse(rows[0]!.event).threadId, null)
  const ref = JSON.parse(rows[0]!.refs)[0] as AttentionReceiptRef
  assert.equal(ref.kind, 'attention_receipt')
  assert.equal(ref.loopId, captured.loop.id)
  assert.equal(Date.parse(ref.undoUntil) - later(1).getTime(), 7 * 86_400_000)
  const [touch] = await h.sql<{ tokens: number }>("SELECT tokens FROM touches WHERE loop_id = ? AND posture = 'silent_close'", captured.loop.id)
  assert.equal(touch!.tokens, 0)
  assert.equal(h.llmCalls(), 0)
  assert.equal((await h.send<AttentionLoop>('POST', `/attention/loops/${captured.loop.id}/undo-close`, undefined)).state, 'open')
  await h.send('POST', `/attention/loops/${captured.loop.id}/undo-close`, undefined, 404)
})

for (const actor of ['teammate', 'casey']) test(`presumed_done to objective E3 ${actor === 'casey' ? 'self_closed' : 'silent_closed'} verification posts one quiet zero-token receipt with working undo`, async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  const captured = await h.run(h.attention.capture({
    title: '待核实的合入', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 75 } },
  }, now))
  await h.run(h.attention.ingestSignals([{
    objectKey: 'gh:org/app#75', probe: 'gh_pr', level: 2, verdict: 'done',
    actor: 'teammate', summary: '初步看到已完成', digest: 'tentative', observedAt: later(1).toISOString(),
  }], later(1)))
  assert.equal((await ledger(h)).items.find((item) => item.id === captured.loop.id)!.state, 'presumed_done')
  assert.equal((await receipts(h)).length, 0)
  h.github.prs.set('org/app#75', { state: 'MERGED', mergedBy: { login: actor } })
  for (const minutes of [6, 12, 18]) await h.run(h.attention.verifyDue(later(minutes)))
  const closed = (await ledger(h)).items.find((item) => item.id === captured.loop.id)!
  assert.equal(closed.state, 'soft_closed')
  assert.equal(closed.closedBy, actor === 'casey' ? 'self' : 'evidence')
  const rows = await receipts(h)
  assert.equal(rows.length, 1)
  assert.equal(JSON.parse(rows[0]!.event).quiet, true)
  const ref = JSON.parse(rows[0]!.refs)[0] as AttentionReceiptRef
  assert.equal(ref.kind, 'attention_receipt')
  assert.equal(ref.loopId, captured.loop.id)
  assert.equal(Date.parse(ref.undoUntil) - Date.parse(closed.closedAt!), 7 * 86_400_000)
  const [touch] = await h.sql<{ tokens: number }>("SELECT tokens FROM touches WHERE loop_id = ? AND posture = 'silent_close'", captured.loop.id)
  assert.equal(touch!.tokens, 0)
  assert.equal(h.llmCalls(), 0)
  assert.equal((await h.send<AttentionLoop>('POST', `/attention/loops/${captured.loop.id}/undo-close`, undefined)).state, 'open')
})

test('polled objective verification broadcasts once, but user done/drop and subjective evidence never broadcast', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  const objective = await h.run(h.attention.capture({ title: '核实合入', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 80 } } }, now))
  h.github.prs.set('org/app#80', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  for (const minutes of [6, 12, 18]) await h.run(h.attention.verifyDue(later(minutes)))
  assert.equal((await receipts(h)).length, 1)
  const manual = await h.run(h.attention.capture({ title: '手动办完' }, now))
  await h.send('PATCH', `/attention/loops/${manual.loop.id}`, { action: 'done' })
  assert.equal((await receipts(h)).length, 1)
  await h.run(h.attention.ingestSignals([{ objectKey: 'gh:org/app#80', probe: 'gh_pr', level: 1, verdict: 'done', summary: '传闻已完成', actor: 'casey', digest: 'rumor' }], later(19)))
  assert.equal((await receipts(h)).length, 1)
  await h.run(h.attention.undoClose(objective.loop.id, new Date(later(12).getTime() + 8 * 86_400_000))).then(
    () => assert.fail('expired receipt must reject'), () => {},
  )
})

test('dry-run auto-complete at capture broadcasts once, while pending fulfillment remains open with no receipt', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  h.github.prs.set('org/app#90', { state: 'MERGED', mergedBy: { login: 'casey' } })
  const captured = await h.run(h.attention.capture({ title: '已自行合入', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 90 } } }, now))
  assert.equal(captured.loop.state, 'soft_closed')
  assert.equal((await receipts(h)).length, 1)
  h.github.prs.set('org/app#91', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  const pending = await h.run(h.attention.capture({ title: '有结果告诉我', fulfillment: true, probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 91 } } }, now))
  assert.equal(pending.loop.state, 'open')
  assert.equal((await receipts(h)).length, 1)
})
