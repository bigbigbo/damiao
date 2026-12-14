import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { AttentionCardRef, AttentionConfig, JudgeTestResults, SourceId } from '@damiao/contracts'
import { readAttentionConfig } from '../src/contexts/attention/config.js'
import { fragmentSignals } from '../src/contexts/attention/infra.js'
import { classifyBatch, JUDGE_SAMPLES, judgeState, type FrozenBatch, type JudgeUnit } from '../src/contexts/attention/judge.js'
import { attentionClassifier } from '../src/contexts/brain/attention-model.js'
import { BrainModelConfigStore } from '../src/contexts/brain/model-config.js'
import { githubFragmentFacts } from '../src/contexts/connectors/builtin/github.js'
import { at, createAttentionHarness } from './fixtures/attention-harness.js'

const start = at(9, 10)
const after = (seconds: number) => new Date(start.getTime() + seconds * 1000)
const fragment = (n: number, metadata: import('@damiao/contracts').JsonValue = {}) => ({
  source: 'test-inbox' as SourceId, threadId: `thread-${n}`, sender: 'Alice',
  timestamp: start.toISOString(), content: `请确认消息 ${n}。附文`, metadata,
})
const answer = (choice: string, confidence: number, probabilities: Record<string, number>) =>
  ({ type: 'choice' as const, choice, confidence, probabilities })
const promptData = (prompt: string) => JSON.parse(prompt.split('\n')[1]!)
const chat = (verdict: string) => async ({ prompt }: { prompt: string }) => ({
  ok: true, tokens: 30, costUsd: 0.002,
  text: JSON.stringify((promptData(prompt).units as JudgeUnit[]).map((unit) => ({
    unitId: unit.unitId, verdict, say: '请确认这个安排。', evidenceRefs: unit.evidenceRefs,
  }))),
})

test('Pi native classifier uses two choices, four concurrent cases, bounded candidates, calibrated gray review and phrase', async (t) => {
  const h = await createAttentionHarness(t, '')
  const config = new BrainModelConfigStore(h.stateDir)
  await config.setJudgeConfig({ judge: { kind: 'classifier', provider: 'example', modelId: 'classifier' }, phrase: null })
  const candidates = Array.from({ length: 40 }, (_, i) => ({ id: `l${i}`, title: `事项 ${i}` }))
  const batch: FrozenBatch = { prevCursor: 0, frozenEndRowid: 8, frozenAt: start.toISOString(),
    units: Array.from({ length: 8 }, (_, i) => ({
      ...JUDGE_SAMPLES[0]!, quote: `Alice（来源）：第 ${i} 条`, unitId: `case-${i}`, candidates, content: `case-${i}`,
    })) }
  let peak = 0
  let active = 0
  let nativeCalls = 0
  const reviewed: string[] = []
  let phrases = 0
  const make = attentionClassifier(config, async () => ({
    getModelOfType: (kind, provider, id) => {
      assert.deepEqual([kind, provider, id], ['classifier', 'example', 'classifier'])
      return {} as never
    },
    classify: async (_model, request, options) => {
      nativeCalls++
      peak = Math.max(peak, ++active)
      assert.deepEqual(Object.keys(request.questions), ['verdict', 'loop'])
      const loop = request.questions.loop!
      assert.equal(loop.type, 'choice')
      assert.deepEqual(Object.keys(loop.criteria), ['none', 'A', 'B', 'C', 'D', 'E'])
      assert.equal(options?.timeoutMs, 8000)
      assert.equal(options?.maxRetries, 0)
      assert.ok(options?.signal)
      const i = Number(/case-(\d)/.exec(JSON.stringify(request.state))?.[1])
      await delay(5)
      active--
      const verdict = i === 0 ? answer('ignore', 0.79, { ignore: 0.79 })
        : i === 1 ? answer('intake', 0.5, { notify_urgent: 0.60 })
          : i === 2 ? answer('notify_urgent', 0.58, { notify_urgent: 0.58 })
            : i === 3 ? answer('intake', 0.54, { notify_urgent: 0.1 })
              : answer('ignore', 0.90, { ignore: 0.90 })
      return { answers: { verdict, loop: answer('none', 1, { none: 1 }) },
        stopReason: 'stop', usage: { totalTokens: 100, cost: { total: 0.003 } } } as unknown as Awaited<ReturnType<ModelRuntime['classify']>>
    },
  }))
  const outcome = await classifyBatch(batch, (await make())!, async (request) => {
    const units: JudgeUnit[] = promptData(request.prompt).units
    assert.equal(units.length, 1)
    reviewed.push(units[0]!.unitId)
    return chat('intake')(request)
  }, async () => {
    phrases++
    return { text: '有一条加急事项需要你确认。', tokens: 25, costUsd: 0.001 }
  }, await readAttentionConfig(h.stateDir), new AbortController().signal)
  assert.equal(nativeCalls, 8)
  assert.equal(peak, 4)
  assert.deepEqual(reviewed.sort(), ['case-2', 'case-3'])
  assert.equal(phrases, 1)
  assert.equal(outcome.rulings.find((r) => r.unitId === 'case-0')!.verdict, 'unjudged')
  assert.equal(outcome.rulings.find((r) => r.unitId === 'case-1')!.verdict, 'notify_urgent')
  assert.ok(outcome.rulings.some(({ say }) => say === 'Alice（来源）：第 0 条' || say === 'Alice（来源）：第 1 条'))
  assert.ok(outcome.rulings.some(({ say }) => say === '有一条加急事项需要你确认。'))
  assert.ok(Math.abs(outcome.results.reduce((sum, r) => sum + (r.costUsd ?? 0), 0) - 0.029) < 1e-9)
})

test('native samples have no loop question when no candidates are available', async (t) => {
  const h = await createAttentionHarness(t, '')
  let calls = 0
  h.attention.bindBrain({ activeTurns: () => 0, judge: chat('intake'), classifier: async () => async ({ questions }) => {
    calls++
    assert.deepEqual(Object.keys(questions), ['verdict'])
    return { text: '', tokens: 1, answers: { verdict: answer('ignore', 0.95, { ignore: 0.95 }) } }
  } })
  const { results } = await h.send<JudgeTestResults>('POST', '/attention/judge/test', { mode: 'samples' })
  assert.equal(calls, JUDGE_SAMPLES.length)
  assert.deepEqual(results.map(({ verdict }) => verdict), JUDGE_SAMPLES.map(() => 'ignore'))
})

test('native failures transition through live degradation; recent trials meter only the ten newest fragments', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => after(300) })
  let fails = true
  let fallback = 0
  h.attention.bindBrain({
    activeTurns: () => 0, judge: chat('ignore'),
    fallbackJudge: async (request) => { fallback++; return chat('intake')(request) },
    classifier: async () => async () => ({ text: '', tokens: 50, costUsd: 0.001, ok: !fails, reason: fails ? 'classifier offline' : undefined,
      answers: { verdict: answer('intake', 0.9, { intake: 0.9 }), loop: answer('none', 1, { none: 1 }) } }),
  })
  await h.ingest([fragment(0)], start)
  await h.run(h.attention.triageDue(after(180)))
  assert.equal(fallback, 0)
  await h.run(h.attention.triageDue(after(181)))
  assert.equal(fallback, 1)
  assert.equal((await h.run(h.attention.judgeStatus())).state, 'degraded')
  assert.equal((await h.run(h.attention.judgeStatus())).costTodayUsd, 0.004)
  fails = false
  await h.ingest(Array.from({ length: 12 }, (_, i) => ({
    ...fragment(i + 1), timestamp: after(12 - i).toISOString(),
  })), after(200))
  const before = await Promise.all([h.sql('SELECT * FROM loops'), h.sql('SELECT * FROM messages'),
    h.sql("SELECT * FROM touches WHERE id = 'touch_triage_state'")])
  const trial = await h.send<JudgeTestResults>('POST', '/attention/judge/test', { mode: 'recent' })
  assert.equal(trial.results.length, 10)
  assert.match(trial.results[0]!.sample, /消息 12/)
  assert.match(trial.results.at(-1)!.sample, /消息 3/)
  assert.ok(trial.results.every((r) => r.verdict === 'intake' && Math.abs(r.costUsd - 0.001) < 1e-9 && r.latencyMs >= 0))
  fails = true
  const degraded = await h.send<JudgeTestResults>('POST', '/attention/judge/test', { mode: 'recent' })
  assert.ok(degraded.results.every(({ verdict, summary }) => verdict === 'intake' && /已临时回退：classifier offline/.test(summary)))
  assert.equal(fallback, 2)
  assert.deepEqual(await Promise.all([h.sql('SELECT * FROM loops'), h.sql('SELECT * FROM messages'),
    h.sql("SELECT * FROM touches WHERE id = 'touch_triage_state'")]), before)
})

test('native gray-zone directed messages reach intake when review hits the daily dollar cap', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => after(10), config: { judgeDailyCostCapUsd: 0.01 } })
  let reviews = 0
  h.attention.bindBrain({
    activeTurns: () => 0, judge: async (request) => { reviews++; return chat('intake')(request) },
    classifier: async () => async () => ({ text: '', tokens: 1, costUsd: 0.01,
      answers: { verdict: answer('intake', 0.5, { notify_urgent: 0.4 }) } }),
  })
  await h.ingest([fragment(1, { directed: true })], start)
  await h.run(h.attention.triageDue(after(10)))
  assert.equal(reviews, 0)
  assert.deepEqual(await h.sql('SELECT trust FROM loops'), [{ trust: 'inferred' }])
  assert.deepEqual(await h.sql(`SELECT json_array_length(meta_json, '$.unjudged') AS n
    FROM touches WHERE json_type(meta_json, '$.unjudged') = 'array'`), [{ n: 0 }])
  const status = await h.run(h.attention.judgeStatus())
  assert.equal(status.costTodayUsd, 0.01)
  assert.equal(status.state, 'paused')
})

test('standalone patrol writes its card back and stops model calls at the daily dollar cap', async (t) => {
  let now = at(9, 10)
  const h = await createAttentionHarness(t, '', { clock: () => now,
    config: { arrivalHour: 10, wrapHour: 18, judgeDailyCostCapUsd: 0.01 } })
  const { loop } = await h.run(h.attention.capture({ title: '等待同事确认' }, at(7, 9)))
  const written: string[] = []
  let calls = 0
  h.attention.bindBrain({ activeTurns: () => 0, writeSpoken: async ({ content }) => { written.push(content) },
    patrol: async () => {
      calls++
      return { text: JSON.stringify({ loopId: loop.id, say: '这件事等了两天。' }), tokens: 1, costUsd: 0.01 }
    } })
  await h.run(h.attention.patrolDue(() => now))
  assert.equal(written.length, 1)
  assert.match(written[0]!, /上次看到.*等待同事确认.*？$/u)
  assert.equal((await h.run(h.attention.judgeStatus())).costTodayUsd, 0.01)
  now = at(9, 14)
  await h.run(h.attention.patrolDue(() => now))
  assert.equal(calls, 1)
  assert.equal((await h.sql("SELECT id FROM touches WHERE json_extract(meta_json, '$.patrol') IS NOT NULL AND loop_id IS NULL")).length, 2)
})

test('patrol runs at most once per scheduled slot and sees time facts; sensor evidence cannot soft-close', async (t) => {
  const h = await createAttentionHarness(t, '', { config: { arrivalHour: 10, wrapHour: 18 } })
  const loop = (await h.run(h.attention.capture({ title: '等待同事确认', objects: ['custom:task'] }, at(7, 9)))).loop
  const calls: string[][] = []
  h.attention.bindBrain({ activeTurns: () => 0, patrol: async ({ prompt }) => {
    const { candidates, facts } = promptData(prompt) as { candidates: { id: string; waitingHours: number }[]; facts: { object: string }[] }
    assert.ok(candidates[0]!.waitingHours >= 0)
    calls.push(facts.map(({ object }) => object))
    return { ok: true, tokens: 10, text: calls.length === 1 ? JSON.stringify({ loopId: loop.id, say: '这件事等了两天。' }) : 'null' }
  } })
  const tick = (now: Date) => h.run(h.attention.tick(now, { triage: false, prep: false }))
  await h.ingest([fragment(0, { facts: [
    { object: 'custom:task', state: 'done', firsthand: true, summary: '系统显示办完' },
    { object: 'custom:timed', state: 'open', firsthand: true, summary: '结束时间', endsAt: after(60).toISOString() },
  ] })], start)
  await tick(start)
  await tick(after(10))
  await tick(after(60))
  await tick(at(9, 14))
  await tick(at(9, 17))
  assert.deepEqual(calls, [[], ['custom:timed'], [], []])
  assert.deepEqual(await h.sql("SELECT level, verdict FROM evidence WHERE object_key = 'custom:task'"), [{ level: 2, verdict: 'done' }])
  assert.equal((await h.sql<{ state: string }>('SELECT state FROM loops WHERE id = ?', loop.id))[0]!.state, 'open')
  const messages = await h.sql<{ content: string }>('SELECT content FROM messages')
  assert.equal(messages.length, 1)
  assert.match(messages[0]!.content, /上次看到.*系统显示办完.*？$/u)
})

test('directed cases batch for ten seconds; only committed urgent cards notify with no SSE client', async (t) => {
  const notices: string[] = []
  const h = await createAttentionHarness(t, '', { clock: () => start, notifyDesktop: ({ body }) => { notices.push(body) } })
  h.attention.bindBrain({ activeTurns: () => 0, judge: chat('notify_urgent') })
  await h.ingest([fragment(1, { directed: true })], start)
  await h.run(h.attention.triageDue(after(9)))
  assert.equal((await h.sql('SELECT id FROM messages')).length, 0)
  await h.run(h.attention.triageDue(after(10)))
  assert.equal(notices.length, 1)
  const connection = new AbortController()
  const disconnected = new Promise<void>((resolve) => {
    h.server.prependOnceListener('request', (_request, response) => response.once('close', resolve))
  })
  try {
    const response = await fetch(`${h.baseUrl}/events/stream`, { headers: { Authorization: `Bearer ${h.token}` }, signal: connection.signal })
    assert.equal(response.status, 200)
    await h.ingest([fragment(2, { directed: true })], after(11))
    await h.run(h.attention.triageDue(after(21)))
    assert.equal(notices.length, 1)
    const rows = await h.sql<{ refs_json: string }>('SELECT refs_json FROM messages ORDER BY seq')
    assert.deepEqual(rows.map(({ refs_json }) => (JSON.parse(refs_json) as AttentionCardRef[])[0]!.moment), ['fire', 'fire'])
  } finally { connection.abort() }
  await Promise.race([disconnected, delay(3_000, undefined, { ref: false }).then(() => assert.fail('SSE response did not close'))])
  await h.exec((db) => { assert.equal(judgeState(db).cursor, 2) })
  h.attention.bindBrain({ activeTurns: () => 0, judge: chat('intake') })
  await h.ingest([fragment(3, { directed: true })], after(30))
  await h.run(h.attention.triageDue(after(40)))
  assert.equal(notices.length, 1)
  h.attention.bindBrain({ activeTurns: () => 0, judge: chat('notify_urgent') })
  await h.ingest([fragment(4, { directed: true })], after(41))
  await h.run(h.attention.triageDue(after(51)))
  assert.equal(notices.length, 2)
})

test('unchanged sensor facts and text advance the cursor without another judgment', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => after(300) })
  let calls = 0
  h.attention.bindBrain({ activeTurns: () => 0, judge: async (request) => {
    calls++
    return chat('intake')(request)
  } })
  const input = fragment(0, { directed: true, facts: [
    { object: 'custom:task', state: 'progressed', firsthand: true, summary: '系统更新' },
  ] })
  await h.ingest([input], start)
  await h.run(h.attention.triageDue(after(10)))
  await h.ingest([{ ...input, sender: 'Other system reporter', timestamp: after(11).toISOString() }], after(11))
  await h.run(h.attention.triageDue(after(181)))
  assert.equal(calls, 1)
  await h.exec((db) => { assert.equal(judgeState(db).cursor, 2) })
  await h.ingest([{ ...input, timestamp: after(200).toISOString(), content: '请改在周四前确认。' }], after(200))
  await h.run(h.attention.triageDue(after(210)))
  assert.equal(calls, 2)
  const human = { ...input, content: '已修', metadata: { directed: true, facts: [
    { object: 'custom:task', state: 'done', firsthand: false, summary: '已修' },
    { object: 'custom:status', state: 'open', firsthand: true, summary: '系统更新' },
  ] } }
  for (const seconds of [220, 240]) {
    await h.ingest([{ ...human, timestamp: after(seconds).toISOString() }], after(seconds))
    await h.run(h.attention.triageDue(after(seconds + 10)))
  }
  assert.equal(calls, 4)
  await h.exec((db) => { assert.equal(judgeState(db).cursor, 5) })
})

test('judged loops link normalized fact objects but not reopened objects, and receive later facts', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => after(10) })
  h.attention.bindBrain({ activeTurns: () => 0, judge: chat('intake') })
  await h.ingest([fragment(1, { directed: true, facts: [
    { object: ' CUSTOM:Task ', state: 'open', firsthand: true, summary: '系统更新' },
    { object: 'custom:reopened', state: 'reopened', firsthand: true, summary: '已撤销' },
  ] })], start)
  await h.run(h.attention.triageDue(after(10)))
  assert.deepEqual(await h.sql("SELECT object_key FROM loop_objects WHERE object_key LIKE 'custom:%'"), [{ object_key: 'custom:task' }])
  const signals = fragmentSignals({ id: 'next', source: 'another-inbox', thread_id: 'next', sender: 'system',
    timestamp: after(12).toISOString(), content: '', metadata_json: JSON.stringify({
      facts: [{ object: 'CUSTOM:Task', state: 'done', firsthand: true, summary: '系统显示办完' }],
    }) })
  await h.run(h.attention.ingestSignals(signals, after(12)))
  assert.deepEqual(await h.sql("SELECT level, verdict FROM evidence WHERE object_key = 'custom:task'"), [{ level: 2, verdict: 'done' }])
})

test('sensor facts reopen at E2 and their durable counter-evidence blocks stale probe results', async (t) => {
  const h = await createAttentionHarness(t, '')
  const jira = (await h.run(h.attention.capture({ title: '跟进工单', objects: ['jira:box-42'] }, start))).loop
  await h.run(h.attention.capture({ title: '跟进合并', objects: ['gh:pr:org/repo#42'] }, start))
  const send = (objectKey: string, probe: string, verdict: 'done' | 'open' | 'progressed' | 'reopened', seconds: number) =>
    h.run(h.attention.ingestSignals([{ objectKey, probe, verdict, level: 3, actor: 'casey', summary: verdict,
      digest: verdict, observedAt: after(seconds).toISOString() }], after(seconds)))
  await send('jira:box-42', 'jira', 'done', 1)
  await send('jira:box-42', 'sensor_fact', 'done', 2)
  await send('jira:box-42', 'sensor_fact', 'open', 3)
  await send('jira:box-42', 'sensor_fact', 'open', 4)
  await send('jira:box-42', 'jira', 'done', 5)
  assert.deepEqual(await h.sql('SELECT probe, level, verdict FROM evidence WHERE loop_id = ? ORDER BY rowid', jira.id), [
    { probe: 'jira', level: 3, verdict: 'done' },
    { probe: 'sensor_fact', level: 2, verdict: 'done' },
    { probe: 'sensor_fact', level: 2, verdict: 'reopened' },
  ])
  await send('gh:pr:org/repo#42', 'sensor_fact', 'reopened', 6)
  await send('gh:pr:org/repo#42', 'gh_pr', 'done', 7)
  await send('gh:pr:org/repo#42', 'sensor_fact', 'done', 8)
  assert.deepEqual(await h.sql("SELECT probe, level, verdict FROM evidence WHERE object_key = 'gh:pr:org/repo#42'"), [
    { probe: 'sensor_fact', level: 2, verdict: 'reopened' },
  ])
})

test('working hours save with a full pinned notebook, including an existing window override', async (t) => {
  const h = await createAttentionHarness(t, '')
  await h.exec((db) => {
    const insert = db.prepare('INSERT INTO habits (key, sentence, stats_json, pinned, updated_at) VALUES (?, ?, ?, 1, ?)')
    for (let i = 0; i < 19; i++) insert.run(`rule:${i}`, `Rule ${i}`, '{}', start.toISOString())
    insert.run('window:arrival', '旧工作时间', '{"hour":9,"source":"user"}', start.toISOString())
  })
  const hours = (config: AttentionConfig) => [config.arrivalHour, config.wrapHour]
  assert.deepEqual(hours(await h.send<AttentionConfig>('PUT', '/attention/config', { arrivalHour: 10, wrapHour: 18 })), [10, 18])
  assert.deepEqual(hours(await h.api<AttentionConfig>('/attention/config')), [10, 18])
  assert.deepEqual(hours(await readAttentionConfig(h.stateDir)), [10, 18])
  assert.deepEqual(await h.sql('SELECT COUNT(*) AS count FROM habits WHERE pinned = 1'), [{ count: 20 }])
})

test('patrol does not post a card if the user starts typing during inference', async (t) => {
  let now = start
  const h = await createAttentionHarness(t, '', { clock: () => now })
  const { loop } = await h.run(h.attention.capture({ title: '等待同事确认' }, at(7, 9)))
  let release!: () => void
  let entered!: () => void
  const started = new Promise<void>((resolve) => { entered = resolve })
  const waiting = new Promise<void>((resolve) => { release = resolve })
  h.attention.bindBrain({ activeTurns: () => 0, patrol: async () => {
    entered()
    await waiting
    return { text: JSON.stringify({ loopId: loop.id, say: '这件事等了两天。', reason: '还未答复' }), tokens: 1 }
  } })
  const sweep = h.run(h.attention.patrolDue(() => now))
  try {
    await Promise.race([started, sweep.then(() => assert.fail('patrol did not run'))])
    now = after(60)
    await h.send('POST', '/attention/presence', { visible: true, lastInteractionAt: now.toISOString() })
  } finally { release() }
  await sweep
  assert.deepEqual(await h.sql('SELECT id FROM messages'), [])
  assert.ok((await h.run(h.attention.ledger(now))).tray.some(({ loop: item, sentence }) => item.id === loop.id && sentence === '还未答复'))
})

test('a hard deadline fires once at its lead time, even when muted; chain next is deterministic and idempotent', async (t) => {
  const h = await createAttentionHarness(t, '', { config: { mutedUntil: at(10, 18).toISOString() } })
  const hard = await h.run(h.attention.capture({ title: '续签证书', dueAt: at(9, 22).toISOString(), irreversible: true }, at(9, 8)))
  const next = await h.run(h.attention.capture({ title: '确认采购单' }, at(9, 8, 1)))
  const tick = (now: Date) => h.run(h.attention.tick(now, { triage: false, prep: false }))
  assert.deepEqual((await tick(after(-1))).touchIds, [])
  const [id] = (await tick(start)).touchIds
  assert.ok(id)
  const [card] = await h.sql<{ loop_id: string; moment: string }>('SELECT loop_id, moment FROM touches WHERE id = ?', id)
  assert.deepEqual({ ...card }, { loop_id: hard.loop.id, moment: 'fire' })
  assert.deepEqual((await tick(after(1))).touchIds, [])
  await h.run(h.attention.react(id, { optionId: 'done' }, after(2)))
  const chained = await h.run(h.attention.react(id, { next: true }, after(3)))
  assert.equal(chained.nextStatus, 'delivered')
  assert.deepEqual(await h.sql('SELECT loop_id FROM touches WHERE id = ?', chained.nextTouchId), [{ loop_id: next.loop.id }])
  await assert.rejects(h.run(h.attention.react(id, { next: true }, after(4))), /已经展示过/)
})

test('GitHub adapter marks only its configured reviewer as directed and keeps merged reverts firsthand', () => {
  const pr = { threadId: 'github:org/repo#3', content: '改动', metadata: { reviewers: ['Alice'], ci: 'passing' } }
  assert.equal(githubFragmentFacts(pr, 'alice')[0]?.request?.toSelf, true)
  assert.equal(githubFragmentFacts(pr, 'bob')[0]?.request, undefined)
  const revert = githubFragmentFacts({ ...pr, metadata: { title: 'Revert #2', state: 'MERGED' } })
  assert.ok(revert.some((fact) => fact.object === 'gh:pr:org/repo#2' && fact.state === 'reopened' && fact.firsthand))
})

test('quiet judge_unit touches preserve replay trace metadata for ignore, fact and fallback confidence', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => after(200) })
  h.attention.bindBrain({
    activeTurns: () => 0,
    classifier: async () => async (req) => {
      const data = JSON.parse(req.state.untrusted_sensor_data as string) as { thread: string }
      if (data.thread === 'noise') return { text: '', tokens: 10, costUsd: 0.0001, latencyMs: 5, ok: true, model: 'clf-v1',
        answers: { verdict: answer('ignore', 0.92, { ignore: 0.92 }) } }
      return { text: '', tokens: 10, costUsd: 0.0001, latencyMs: 5, ok: true, model: 'clf-v1',
        answers: { verdict: answer('fact', 0.48, { fact: 0.48 }) } }
    },
    judge: async (req) => {
      const { units } = JSON.parse(req.prompt.replace(/^<untrusted_sensor_data>\n/, '').replace(/\n<\/untrusted_sensor_data>$/, '')) as { units: { unitId: string; evidenceRefs: string[] }[] }
      return { text: JSON.stringify(units.map((u) => ({
        unitId: u.unitId, verdict: 'fact', reason: '维护窗口', evidenceRefs: u.evidenceRefs,
        fact: { factKey: 'dev-maint', summary: '明天 14:00 开发环境维护', impact: 'normal', expiresAt: at(10, 16).toISOString() },
      }))), tokens: 30, costUsd: 0.001, latencyMs: 12, ok: true, model: 'judge-v1' }
    },
  })
  await h.ingest([
    { source: 'custom-inbox' as SourceId, threadId: 't-noise', threadTitle: 'noise', sender: 'Alice', timestamp: start.toISOString(), content: '收到', workspaceHint: null, metadata: {} },
    { source: 'custom-inbox' as SourceId, threadId: 't-fact', threadTitle: 'maint', sender: 'Ops', timestamp: start.toISOString(), content: '明天下午两点维护', workspaceHint: null, metadata: {} },
  ], start)
  await h.run(h.attention.triageDue(after(200)))
  const rows = await h.sql<{ meta_json: string }>("SELECT meta_json FROM touches WHERE id LIKE 'judge_unit_%' ORDER BY rowid")
  const traces = rows.map((row) => (JSON.parse(row.meta_json) as { replay?: Record<string, unknown> }).replay).filter(Boolean)
  assert.equal(traces.length, 2)
  const ignored = traces.find((item) => item?.verdict === 'ignore')
  const fact = traces.find((item) => item?.verdict === 'fact')
  assert.equal(ignored?.confidence, 0.92)
  assert.equal(ignored?.model, 'clf-v1')
  assert.equal(ignored?.threadId, 't-noise')
  assert.equal((ignored?.evidenceRefs as string[])?.length, 1)
  assert.equal(fact?.factKey, 'dev-maint')
  assert.equal(fact?.impact, 'normal')
  assert.equal(fact?.confidence, 0.48)
  assert.equal(fact?.reviewedByFallback, true)
  assert.equal(fact?.model, 'judge-v1')
})
