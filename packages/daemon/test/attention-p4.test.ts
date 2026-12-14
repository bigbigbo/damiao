import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { AttentionLogs, type AttentionConfig, type AttentionLedger, type PresenceSnapshot, type LiveActivitySnapshot } from '@damiao/contracts'
import { Deferred, Effect, Logger, Schema } from 'effect'
import { AttentionService, startAttentionTicker } from '../src/contexts/attention/infra.js'
import { PROJECTION_HEADER } from '../src/contexts/attention/projection.js'
import { TOKEN_BUDGET_EXHAUSTED_MESSAGE } from '../src/contexts/brain/domain.js'
import { at, createAttentionHarness, iso } from './fixtures/attention-harness.js'

const focus = '## 目标\n- 稳住发布\n\n## 在跟的事\n### [F-01] 核对发布\n- 在等谁：用户\n- 怎么算结束：用户确认\n\n## 已关闭\n'

test('old disk config boots the same ledger and keeps settings, goals and original Focus bytes', async (t) => {
  for (const engine of ['legacy', 'shadow', 'v2'] as const) {
    await t.test(engine, async (context) => {
      const h = await createAttentionHarness(context, focus, { engine, config: { dailyQuota: 4, dailyTokenCap: 1234 } })
      const ledger = await h.api<AttentionLedger>('/attention/ledger')
      assert.deepEqual(ledger.items.map(({ title }) => title), ['核对发布'])
      assert.deepEqual(ledger.goals.map(({ title }) => title), ['稳住发布'])
      assert.equal((await h.api<AttentionConfig>('/attention/config')).dailyTokenCap, 1234)
      const path = join(h.stateDir, 'memory/FOCUS.md')
      assert.match(await readFile(path, 'utf8'), /^<!-- 只读视图/u)
      assert.equal(await readFile(`${path}.before-attention`, 'utf8'), focus)
      await h.writeFocus(focus.replace('核对发布', '手工改写'))
      await h.run(h.attention.tick(at(8, 10)))
      assert.equal((await h.loopOf('F-01')).title, '核对发布')
      assert.equal((await h.api<AttentionLedger>('/attention/ledger')).items.length, 1)
      await h.send('PUT', '/attention/config', { engine: 'legacy' }, 400)
      await h.send('PUT', '/attention/config', { prepDailyCap: 12 })
      const config = JSON.parse(await readFile(join(h.stateDir, 'attention-config.json'), 'utf8'))
      assert.deepEqual([config.engine, config.dailyQuota, config.dailyTokenCap, config.prepDailyCap], [undefined, 4, 1234, 12])
    })
  }
})

test('an existing projection never becomes the source for an empty ledger', async (t) => {
  const h = await createAttentionHarness(t, `${PROJECTION_HEADER}\n${focus}`)
  assert.deepEqual((await h.api<AttentionLedger>('/attention/ledger')).items, [])
})

test('Live Desk resumes after the configured mute expires', async (t) => {
  let now = at(8, 10)
  const h = await createAttentionHarness(t, '', { clock: () => now })
  await h.send('PUT', '/attention/config', { mutedUntil: iso(8, 11) })
  assert.equal((await h.api<LiveActivitySnapshot>('/live-activity')).proactivePaused, true)
  now = at(8, 11)
  assert.equal((await h.api<LiveActivitySnapshot>('/live-activity')).proactivePaused, false)
})

test('logs filter historical, cursor, provisional and empty rows before applying limit', async (t) => {
  const h = await createAttentionHarness(t, focus)
  const loop = await h.loopOf('F-01')
  await h.exec((db) => {
    const insert = db.prepare(`INSERT INTO touches (id, at, loop_id, lane, posture, shadow, reason_codes_json, meta_json)
      VALUES (?, ?, ?, 'work', ?, ?, ?, ?)`)
    const row = (id: string, minute: number, posture: string, codes: string[] = [], meta = {}, loopId: string | null = loop.id, shadow = 0) =>
      insert.run(id, iso(8, 10, minute), loopId, posture, shadow, JSON.stringify(codes), JSON.stringify(meta))
    row('card', 1, 'card', ['tier0_fulfillment'])
    row('later', 2, 'tray')
    row('receipt', 3, 'silent_close')
    row('prep', 4, 'quiet', [], { prep: { status: 'ready' } })
    row('triage', 5, 'quiet', [], { triageRun: { inspected: 4, tracked: 1 } }, null)
    row('muted', 6, 'tray', ['muted_tray'])
    row('quota', 7, 'tray', ['quota_tray'])
    row('busy', 8, 'quiet', ['foreground_busy'])
    row('cooldown', 9, 'tray', ['cooldown_tray'])
    row('budget', 10, 'tray', ['budget_exhausted_tray'], { title: '核对发布 🎯' })
    db.prepare(`UPDATE loops SET source_key = 'sensor:custom:room' WHERE id = ?`).run(loop.id)
    row('shadow', 11, 'card', [], {}, loop.id, 1)
    row('touch_triage_state', 12, 'quiet', [], { triage: { cursor: 5 } }, null)
    row('prep-pending', 13, 'quiet', ['prep_ready'], { prep: { status: 'pending' } })
    row('triage-pending', 14, 'quiet', [], { triageRun: { inspected: 2 } }, null)
    row('empty', 15, 'quiet')
  })
  const result = Schema.decodeUnknownSync(AttentionLogs)(await h.api('/attention/logs'))
  assert.deepEqual(result.items.map(({ id, kind }) => [id, kind]), [
    ['budget', 'held'], ['cooldown', 'held'], ['busy', 'held'], ['quota', 'held'], ['muted', 'held'],
    ['triage', 'reviewed'], ['prep', 'prepared'], ['receipt', 'completed'], ['later', 'later'], ['card', 'reminded'],
  ])
  assert.equal(result.items[5]!.reason, '看了 4 组外部动态，有 1 项已记入待办。')
  for (const item of result.items) {
    assert.match(item.reason, /\p{Script=Han}/u)
    assert.doesNotMatch(item.reason, /tier0|posture|evidenceDigest|blocking|soft_closed|triageRun|cooldown|source_key|\p{Extended_Pictographic}/u)
    if (item.kind !== 'reviewed') assert.deepEqual([item.title, item.sourceLabel], ['核对发布', '外部动态'])
  }
  const limited = await h.api<typeof result>('/attention/logs?limit=1')
  assert.deepEqual(limited.items, result.items.slice(0, 1))
  await h.api('/attention/logs', 401, false)
  for (const limit of ['0', '201', '1.5', 'garbage']) await h.api(`/attention/logs?limit=${limit}`, 400)
})

test('dropping a sensor loop keeps the learning row out of the journal and Live Desk', async (t) => {
  const h = await createAttentionHarness(t, focus, { clock: () => at(8, 11) })
  const loop = await h.loopOf('F-01')
  await h.exec((db) => {
    db.prepare("UPDATE loops SET source_key = 'sensor:custom:room' WHERE id = ?").run(loop.id)
    db.prepare(`INSERT INTO touches (id, at, loop_id, moment, lane, posture, shadow)
      VALUES ('earlier-tray', ?, ?, 'shift', 'work', 'tray', 0)`).run(iso(8, 10), loop.id)
  })
  await h.send('PATCH', `/attention/loops/${loop.id}`, { action: 'drop', from: 'tray' })
  const learningRows = await h.sql("SELECT id FROM touches WHERE loop_id = ? AND posture = 'tray' AND moment IS NULL AND reaction = 'drop'", loop.id)
  assert.equal(learningRows.length, 1)
  const logs = Schema.decodeUnknownSync(AttentionLogs)(await h.api('/attention/logs?limit=1'))
  assert.deepEqual(logs.items.map(({ id, kind }) => [id, kind]), [['earlier-tray', 'later']])
  assert.equal((await h.api<LiveActivitySnapshot>('/live-activity')).recentPatrol?.id, 'earlier-tray')
})

test('ticker keeps ticking during memory maintenance, warns on failure and starts the next run', async (t) => {
  const h = await createAttentionHarness(t, '')
  const release = Deferred.makeUnsafe<void>()
  const threeTicks = Deferred.makeUnsafe<void>()
  const retried = Deferred.makeUnsafe<void>()
  const warnings: string[] = []
  let ticks = 0
  let runs = 0
  const service: AttentionService['Service'] = {
    ...h.attention,
    tick: () => Effect.gen(function* () {
      if (++ticks === 3) yield* Deferred.succeed(threeTicks, undefined)
      return { verified: 0, outcomes: [], moments: [], touchIds: [] }
    }),
    maintainMemory: () => Effect.suspend(() => {
      if (++runs === 1) return Deferred.await(release).pipe(Effect.andThen(Effect.die('maintenance failed')))
      return Deferred.succeed(retried, undefined).pipe(Effect.andThen(Effect.never))
    }),
  }
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === 'Warn') warnings.push(String(message))
  })
  await h.run(Effect.scoped(Effect.gen(function* () {
    yield* startAttentionTicker(10, () => at(8, 11))
    yield* Deferred.await(threeTicks).pipe(Effect.timeout('3 seconds'))
    assert.equal(runs, 1)
    yield* Deferred.succeed(release, undefined)
    yield* Deferred.await(retried).pipe(Effect.timeout('3 seconds'))
    assert.equal(runs, 2)
    assert.ok(warnings.some((message) => message.includes('Attention memory maintenance failed')))
  })).pipe(Effect.provideService(AttentionService, service), Effect.provide(Logger.layer([logger]))))
})

test('presence persists monotonic activity, protects typing, and detects a return from away', async (t) => {
  let now = at(8, 10)
  const h = await createAttentionHarness(t, focus, { clock: () => now })
  const ping = (visible: boolean, lastInteractionAt: string | null) =>
    h.send<PresenceSnapshot>('POST', '/attention/presence', { visible, lastInteractionAt })
  assert.equal((await ping(true, now.toISOString())).state, 'present')
  assert.equal(await h.run(h.attention.canMaintainMemory()), false)
  assert.equal((await ping(true, iso(8, 9, 59))).lastInteractionAt, iso(8, 10))
  now = at(8, 14)
  assert.equal((await ping(false, null)).state, 'away')
  assert.equal((await h.api<PresenceSnapshot>('/attention/presence')).visible, false)
  const returned = await ping(true, now.toISOString())
  assert.deepEqual([returned.state, returned.previousState, returned.returnedFromAway], ['present', 'away', true])
  h.attention.bindBrain({ activeTurns: () => 1 })
  assert.equal((await h.api<PresenceSnapshot>('/attention/presence')).state, 'chatting')
})

test('memory and patrol share a durable daily budget, honor old limits, and settle reported usage on failure', async (t) => {
  let now = at(8, 10)
  const h = await createAttentionHarness(t, '', { clock: () => now, config: { dailyTokenCap: 100 } })
  await writeFile(join(h.stateDir, 'proactivity-config.json'), JSON.stringify({ dailyTokenBudget: 80 }))
  await h.exec((db) => db.prepare(`INSERT INTO proactive_token_usage (id, kind, tokens_total, created_at)
    VALUES ('prior-usage', 'agent_patrol', 15, ?)`).run(now.toISOString()))
  const spend = h.attention.spendBackgroundBudget
  await h.run(spend('agent_patrol', (cap, report) => Effect.sync(() => {
    assert.equal(cap, 65)
    report(35)
  })))
  await assert.rejects(h.run(spend('memory_consolidation', (cap, report) => Effect.suspend(() => {
    assert.equal(cap, 30)
    report(30)
    return Effect.fail(new Error('failed after inference'))
  }))), /failed after inference/)
  assert.equal(await h.run(h.attention.canMaintainMemory()), false)
  await assert.rejects(h.run(spend('agent_patrol', () => Effect.die('must not call model'))), new RegExp(TOKEN_BUDGET_EXHAUSTED_MESSAGE))
  now = at(9, 4)
  await h.run(spend('agent_patrol', (cap) => Effect.sync(() => assert.equal(cap, 80))))
  await h.send('PUT', '/attention/config', { dailyTokenCap: 0 })
  await assert.rejects(h.run(spend('agent_patrol', () => Effect.die('must not call model'))), new RegExp(TOKEN_BUDGET_EXHAUSTED_MESSAGE))
})
