import assert from 'node:assert/strict'
import test from 'node:test'
import { AttentionLedger, WorldFact, type AttentionLoop, type MessagePage, type SourceId } from '@damiao/contracts'
import { Schema } from 'effect'
import { upsertWorldFact } from '../src/contexts/attention/facts.js'
import { applyJudgeBatch, freezeJudgeBatch } from '../src/contexts/attention/judge.js'
import { emptyIdentity } from '../src/contexts/attention/probes/self-identity.js'
import { at, createAttentionHarness, iso } from './fixtures/attention-harness.js'

type Harness = Awaited<ReturnType<typeof createAttentionHarness>>
const readLedger = async (h: Harness) => Schema.decodeUnknownSync(AttentionLedger)(await h.api('/attention/ledger'))
const notices = async (h: Harness) => (await h.api<MessagePage>('/messages')).messages
  .filter((msg) => msg.refs.some((ref) => ref && typeof ref === 'object' && 'kind' in ref && ref.kind === 'world_fact_status'))
  .map(({ content, silent, threadId }) => ({ content, silent, threadId }))
const sensorFact = { factKey: 'service-window', summary: '服务窗口为 13:00', impact: 'global' as const,
  deadlineAt: iso(9, 13), expiresAt: iso(9, 15), scopeTags: ['环境'] }

test('facts API exposes only active rows, validates corrections and protects a desk correction from later sensor input', async (t) => {
  let now = at(9, 11)
  const h = await createAttentionHarness(t, '', { clock: () => now })
  const fact = await h.exec((db) => {
    upsertWorldFact(db, { ...sensorFact, factKey: 'expired', deadlineAt: undefined, expiresAt: iso(9, 10) }, now)
    return upsertWorldFact(db, sensorFact, now, 'fragment:one')
  })
  const path = `/attention/facts/${fact.id}`
  await h.api('/attention/facts', 401, false)
  const rows = Schema.decodeUnknownSync(Schema.Array(WorldFact))(await h.api('/attention/facts'))
  assert.deepEqual(rows, [fact])
  assert.deepEqual((await readLedger(h)).desk?.worldFacts, rows)
  for (const body of [
    {}, { summary: ' ' }, { summary: '测'.repeat(51) }, { summary: 'https://example.test' }, { expiresAt: 'tomorrow' },
    { expiresAt: iso(9, 10) }, { expiresAt: iso(9, 12) }, { expiresAt: iso(9, 16), sourceRef: 'fragment:forged' },
  ]) await h.send('PATCH', path, body, 400)
  assert.deepEqual(await h.api('/attention/facts'), rows)
  await h.send('PATCH', '/attention/facts/missing', { summary: '仍未登记' }, 404)

  now = at(9, 11, 5)
  const changed = await h.send<WorldFact>('PATCH', path, { summary: ' 服务窗口已确认 ', expiresAt: iso(9, 16) })
  assert.deepEqual(changed, { ...fact, summary: '服务窗口已确认', expiresAt: iso(9, 16), sourceRef: `desk:${fact.id}`,
    observedAt: now.toISOString(), updatedAt: now.toISOString() })
  now = at(9, 11, 10)
  const overwritten = await h.exec((db) => upsertWorldFact(db, { ...sensorFact, summary: '旧的外部摘要' }, now, 'fragment:two'))
  assert.deepEqual(overwritten, changed)
  assert.deepEqual((await readLedger(h)).desk?.worldFacts, [changed])
  now = at(9, 16)
  assert.deepEqual(await h.api('/attention/facts'), [])
  await h.send('PATCH', path, { expiresAt: iso(9, 17) }, 404)
})

test('global correction and dismissal post only silent main status lines, including during cooldown', async (t) => {
  let now = at(9, 11)
  const desktop: unknown[] = []
  const h = await createAttentionHarness(t, '', { clock: () => now, notifyDesktop: (notice) => { desktop.push(notice) } })
  const global = await h.run(h.attention.upsertWorldFact(sensorFact, 'message:user', () => {}))
  const normal = await h.run(h.attention.upsertWorldFact({ ...sensorFact, factKey: 'ordinary', impact: 'normal' }, 'message:user', () => {}))
  now = at(9, 11, 30)
  const corrected = await h.send<WorldFact>('PATCH', `/attention/facts/${global.id}`, { summary: '已更正服务窗口' })
  assert.equal(corrected.sourceRef, 'message:user')
  now = at(9, 11, 35)
  await h.send('PATCH', `/attention/facts/${global.id}`, { summary: '冷却期内的更新' })
  assert.deepEqual(await h.send('POST', `/attention/facts/${normal.id}/dismiss`, undefined), { dismissed: true })
  assert.deepEqual(await h.send('POST', `/attention/facts/${global.id}/dismiss`, undefined), { dismissed: true })
  await h.send('POST', `/attention/facts/${global.id}/dismiss`, undefined, 404)
  await h.send('POST', '/attention/facts/missing/dismiss', undefined, 404)
  assert.deepEqual((await readLedger(h)).desk?.worldFacts, [])
  assert.deepEqual(await notices(h), ['态势：服务窗口为 13:00', '态势：已更正服务窗口', '态势解除：已更正服务窗口']
    .map((content) => ({ content, silent: true, threadId: null })))
  assert.deepEqual(desktop, [])
  assert.equal(await h.run(h.attention.worldFactsPrompt()), '')
})

test('desk candidates use existing loops and today shows durable settlements, receipts and rescuable filters', async (t) => {
  const now = at(9, 11)
  const h = await createAttentionHarness(t, '', { clock: () => now })
  const existing = (await h.run(h.attention.capture({ title: '已经在跟进的线' }))).loop
  const threads = ['claim', 'drop', 'attach', 'ignore'] as const
  await h.ingest(threads.map((threadId) => ({ source: 'generic-feed' as SourceId, threadId, threadTitle: threadId,
    sender: '协作者', timestamp: iso(9, 10), content: `${threadId} 内容`, workspaceHint: null, metadata: {} })), now)
  await h.exec((db) => {
    const batch = freezeJudgeBatch(db, now, emptyIdentity, 0)!
    applyJudgeBatch(db, batch, batch.units.map((unit) => ({ unitId: unit.unitId,
      verdict: unit.threadId === 'attach' ? 'attach' : unit.threadId === 'ignore' ? 'ignore' : 'intake',
      title: unit.threadId, say: '已收到进展', ...(unit.threadId === 'attach' ? { loopRef: existing.id } : {}),
    })), now, () => false)
    const receipt = db.prepare(`INSERT INTO touches (id, at, loop_id, lane, posture, shadow, meta_json)
      VALUES (?, ?, ?, 'work', 'silent_close', 0, '{"evidence":"确认完成"}')`)
    receipt.run('old-receipt', iso(9, 3, 59), existing.id)
    receipt.run('today-receipt', iso(9, 4), existing.id)
  })
  const initial = await readLedger(h)
  assert.ok(initial.desk)
  assert.deepEqual(initial.desk.candidates.map(({ title }) => title).sort(), ['claim', 'drop'])
  assert.deepEqual(initial.active.map(({ id }) => id), [existing.id])
  assert.equal(initial.desk.dayStart, iso(9, 4))
  assert.deepEqual(initial.desk.activity.map(({ kind, summary }) => [kind, summary]), [['attached', '已收到进展'], ['receipt', '确认完成']])
  const [noise] = initial.desk.filtered
  assert.ok(noise)
  const claim = initial.desk.candidates.find(({ title }) => title === 'claim')!.loopId
  const drop = initial.desk.candidates.find(({ title }) => title === 'drop')!.loopId
  const feedback = (id: string, action: string, status = 200) =>
    h.send<AttentionLoop>('PATCH', `/attention/loops/${id}`, { action, from: 'candidate' }, status)
  await feedback(claim, 'done', 400)
  assert.equal((await feedback(claim, 'claim')).trust, 'explicit')
  assert.equal((await feedback(claim, 'claim')).id, claim)
  await feedback(claim, 'drop', 409)
  assert.equal((await feedback(drop, 'drop')).state, 'dropped')
  await feedback(drop, 'drop')
  const rescued = await h.send<AttentionLoop>('POST', '/attention/inbound/rescue', { touchId: noise.touchId, itemId: noise.id })
  const final = await readLedger(h)
  assert.deepEqual(final.desk?.candidates, [])
  assert.deepEqual(final.desk?.filtered, [])
  assert.deepEqual(final.desk?.activity, initial.desk.activity)
  assert.ok(final.active.some(({ id }) => id === claim))
  assert.ok(final.active.some(({ id }) => id === rescued.id))
  assert.ok(!final.active.some(({ id }) => id === drop))
})
