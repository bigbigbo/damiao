import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WorldFact, type MessagePage, type SourceId, type Thread, type WorldFactInput } from '@damiao/contracts'
import { Schema } from 'effect'
import { dismissWorldFact, estimateWorldFactsTokens, listActiveWorldFacts, localWorldDeadline, renderWorldFactsPrompt, upsertWorldFact } from '../src/contexts/attention/facts.js'
import { parseRulings, type JudgeUnit } from '../src/contexts/attention/judge.js'
import { at, createAttentionHarness, iso } from './fixtures/attention-harness.js'

const now = at(9, 11)
const day = 86_400_000
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000)
const leave: WorldFactInput = { factKey: 'helen-leave', impact: 'normal', summary: 'Helen 12 月 9 日请假', scopeTags: ['Helen'] }
const freeze: WorldFactInput = { factKey: 'notebooks-freeze', impact: 'global', summary: '同步 12 月 9 日 13:30 封版',
  scopeTags: ['同步'], deadlineAt: iso(9, 13, 30), expiresAt: iso(9, 18) }
const fragment = (threadId: string, content: string, when = now) => ({
  source: 'team-feed' as SourceId, threadId, threadTitle: '', sender: '同事', timestamp: when.toISOString(), content,
  workspaceHint: null, metadata: {},
})
const promptData = <T>(prompt: string): T => JSON.parse(prompt.split('\n')[1]!)
const command = (expectedVersion = 0) => ({ clientRequestId: randomUUID(), expectedVersion })

test('模糊态势默认保留 3 天，最长 7 天，同主题覆写并在到期时自动退场', async (t) => {
  const h = await createAttentionHarness(t, '')
  await h.exec((db) => {
    assert.equal(renderWorldFactsPrompt(listActiveWorldFacts(db, now)), '')
    const fact = upsertWorldFact(db, { ...leave, factKey: ' HELEN-LEAVE ', summary: '不'.repeat(55) }, now, 'fragment-1')
    assert.equal(fact.expiresAt, new Date(+now + 3 * day).toISOString())
    assert.equal(fact.summary.length, 50)
    assert.equal(fact.sourceRef, 'fragment-1')
    const updated = upsertWorldFact(db, { ...leave, ttlDays: 7 }, now, 'fragment-2')
    assert.equal(updated.id, fact.id)
    assert.equal(updated.createdAt, fact.createdAt)
    assert.equal(updated.expiresAt, new Date(+now + 7 * day).toISOString())
    assert.equal(updated.summary, leave.summary)
    assert.equal(updated.sourceRef, 'fragment-2')
    assert.ok(Schema.is(WorldFact)(updated))
    const future = new Date(+now + 7 * day)
    assert.doesNotMatch(renderWorldFactsPrompt(listActiveWorldFacts(db, future)), /Helen/)
    assert.equal(db.prepare("SELECT status FROM world_facts WHERE fact_key = 'helen-leave'").pluck().get(), 'active')
  })
  await h.run(h.attention.tick(new Date(+now + 7 * day), { prep: false, triage: false, patrol: false }))
  assert.deepEqual(await h.sql("SELECT status FROM world_facts WHERE fact_key = 'helen-leave'"), [{ status: 'expired' }])
})

test('白板满时保留硬死线，再按有效期和更新时间淘汰，无需等待新一轮对话', async (t) => {
  const h = await createAttentionHarness(t, '')
  await h.exec((db) => {
    upsertWorldFact(db, { ...freeze, expiresAt: iso(9, 14) }, now)
    const add = (key: string, expiresAt: string, at: Date) => upsertWorldFact(db,
      { factKey: key, summary: '短期环境约束'.repeat(8), impact: 'normal', expiresAt }, at)
    add('earliest-expiry', iso(9, 20), now)
    add('oldest-update', iso(10, 20), now)
    for (let index = 0; index < 14; index++) add(`fact-${index}`, iso(10, 20), later(index + 1))
    const active = listActiveWorldFacts(db, later(15))
    assert.equal(active.length, 15)
    assert.equal(active[0]!.factKey, freeze.factKey)
    assert.match(renderWorldFactsPrompt(active), /同步.*13:30/)
    assert.ok(estimateWorldFactsTokens(renderWorldFactsPrompt(active)) <= 400)
    assert.deepEqual(db.prepare("SELECT fact_key FROM world_facts WHERE status = 'superseded' ORDER BY fact_key").pluck().all(),
      ['earliest-expiry', 'oldest-update'])
  })
})

test('请假静默写入，封版只在首次和实质变化时发主对话静默行，新任务留在简报候选', async (t) => {
  const notices: string[] = []
  const h = await createAttentionHarness(t, '', { clock: () => later(20), notifyDesktop: ({ body }) => { notices.push(body) } })
  const existing = await h.run(h.attention.capture({ title: '同步回归测试', court: 'them', dueAt: iso(9, 15) }, now))
  const seen: string[] = []
  let summary = freeze.summary
  h.attention.bindBrain({ activeTurns: () => 0, judge: async ({ prompt }) => {
    const data = promptData<{ units: JudgeUnit[]; worldFacts?: string }>(prompt)
    if (data.worldFacts) seen.push(data.worldFacts)
    return { text: JSON.stringify(data.units.map(({ unitId, threadId }) => {
      if (threadId === 'leave' || threadId === 'freeze') {
        return { unitId, verdict: 'fact', fact: threadId === 'leave' ? leave : { ...freeze, summary } }
      }
      if (threadId === 'existing') return { unitId, verdict: 'intake', loopRef: existing.loop.id, title: '不覆盖正式事项', say: '有新消息' }
      return { unitId, verdict: 'intake', title: '确认文案', say: '请确认新版文案。' }
    })), tokens: 1 }
  } })
  await h.ingest([fragment('leave', 'Helen 今天请假'), fragment('freeze', '今天 13:30 封版'),
    fragment('candidate', '请确认文案'), fragment('existing', '回归有新进展')], now)
  await h.run(h.attention.triageDue(later(3)))
  summary += '。'
  await h.ingest([fragment('freeze', '再次确认封版时间', later(4)), fragment('candidate', '又补充了材料', later(4))], later(4))
  await h.run(h.attention.triageDue(later(7)))
  summary = '同步 12 月 9 日 14:00 封版'
  await h.ingest([fragment('freeze', '封版改到 14:00', later(8))], later(8))
  await h.run(h.attention.tick(later(11), { prep: false }))
  assert.ok(seen.every((prompt) => prompt.includes(leave.summary)))
  const ledger = await h.run(h.attention.ledger(later(11)))
  const candidate = ledger.items.find(({ title }) => title === '确认文案')!
  assert.equal(candidate.trust, 'inferred')
  assert.equal(candidate.court, 'you')
  assert.deepEqual(new Set(ledger.inbound.map(({ loopId }) => loopId)), new Set([candidate.id, existing.loop.id]))
  assert.equal(ledger.preps.find(({ loopId }) => loopId === candidate.id)?.text, '请确认新版文案。')
  assert.deepEqual(ledger.active.map(({ id, title, court, dueAt }) => ({ id, title, court, dueAt })),
    [{ id: existing.loop.id, title: '同步回归测试', court: 'you', dueAt: iso(9, 15) }])
  assert.doesNotMatch(await h.run(h.attention.promptIndex()), /确认文案/)
  assert.doesNotMatch(await readFile(join(h.stateDir, 'memory/FOCUS.md'), 'utf8'), /确认文案/)
  assert.equal((await h.api<MessagePage>('/messages')).messages.length, 1, '冷却期内只有首次提示')
  await h.run(h.attention.tick(later(33), { prep: false, triage: false, patrol: false }))
  const page = await h.api<MessagePage>('/messages')
  assert.deepEqual(page.messages.map(({ content, silent, threadId }) => ({ content, silent, threadId })), [freeze.summary, summary]
    .map((line) => ({ content: `态势：${line}`, silent: true, threadId: null })))
  const events = await h.sql<{ summary: string }>("SELECT summary_json AS summary FROM events WHERE type = 'message.created'")
  assert.ok(events.every(({ summary }) => JSON.parse(summary).silent === true))
  assert.deepEqual(notices, [])
  await h.run(h.attention.updateLoop(candidate.id, { action: 'claim' }, later(12)))
  assert.match(await h.run(h.attention.promptIndex()), /确认文案/)
  const claimed = await h.run(h.attention.ledger(later(12)))
  assert.ok(!claimed.tray.some(({ loop }) => loop.id === candidate.id))
  assert.ok(!claimed.inbound.some(({ loopId }) => loopId === candidate.id))
})

test('在旁聊记下请假后，主对话与另一个旁聊都能检查冲突，作废后都退出提示词', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now, infer: async (request) => {
    const tool = request.tools.find(({ name }) => name === 'world_fact')!
    const { content } = request.context.message
    if (content === '记一下，Helen 今天请假') {
      const result = await tool.execute({ action: 'upsert', ...leave, expiresAt: iso(9, 23) })
      assert.equal((result as { status: string }).status, 'active')
      return '已记下 Helen 今天请假。'
    }
    if (content === '作废 Helen 请假') {
      const result = await tool.execute({ action: 'dismiss', factKey: leave.factKey })
      assert.equal((result as { dismissed: boolean }).dismissed, true)
      return '已作废。'
    }
    if (content === '明天 18:00 封版') {
      await tool.execute({ action: 'upsert', factKey: 'release-freeze', impact: 'global', summary: '12 月 10 日 18:00 封版', deadlineAt: iso(10, 18) })
      return '已记下封版时间。'
    }
    return request.instructions?.includes(leave.summary) ? 'Helen 请假，下午换个人做回归。' : '下午可以安排回归。'
  } })
  await h.run(h.attention.capture({ title: '主线独有事项' }, now))
  const ask = async (content: string, thread?: Thread) => {
    const route = thread ? `/threads/${thread.id}/messages` : '/messages'
    const { message } = await h.send<{ message: { id: string } }>('POST', route, { ...command(thread?.version), content }, 201)
    for (let attempt = 0; attempt < 100; attempt++) {
      const [reply] = await h.sql<{ content: string }>("SELECT content FROM messages WHERE role = 'assistant' AND instr(refs_json, ?) > 0", message.id)
      if (reply) return { reply: reply.content, request: h.requests.find(({ context }) => context.message.id === message.id)!, id: message.id }
      await delay(15)
    }
    return assert.fail(`没有收到「${content}」的回复`)
  }

  const first = await h.send<Thread>('POST', '/threads', command(), 201)
  const second = await h.send<Thread>('POST', '/threads', command(), 201)
  const initial = await ask('记一下，Helen 今天请假', first)
  assert.doesNotMatch(initial.request.instructions ?? '', /近期环境态势/)
  assert.deepEqual(await h.sql('SELECT source_ref FROM world_facts'), [{ source_ref: `message:${initial.id}` }])
  for (const thread of [undefined, second]) {
    const { reply, request } = await ask('下午找 Helen 做回归', thread)
    assert.match(reply, /Helen 请假/)
    assert.match(request.instructions ?? '', /近期环境态势.*勿提及/)
    assert.match(request.instructions ?? '', /<world_facts>\n\["用户交代"[\s\S]+<\/world_facts>$/)
    assert.equal(request.instructions?.includes('主线独有事项'), !thread)
    assert.equal(request.tools.some(({ name }) => name.startsWith('loop_') || name === 'attention_rule'), !thread)
  }
  await ask('作废 Helen 请假')
  assert.equal(await h.run(h.attention.worldFactsPrompt()), '')
  await h.exec((db) => {
    const delayed = upsertWorldFact(db, leave, later(3), 'fragment-late', at(9, 10).toISOString())
    assert.equal(delayed.status, 'dismissed')
  })
  assert.equal((await ask('下午找 Helen 做回归')).reply, '下午可以安排回归。')
  const third = await h.send<Thread>('POST', '/threads', command(), 201)
  await ask('明天 18:00 封版', third)
  const status = (await h.api<MessagePage>('/messages')).messages.find(({ content }) => content.startsWith('态势：'))
  assert.deepEqual([status?.content, status?.silent, status?.threadId], ['态势：12 月 10 日 18:00 封版', true, null])
  assert.match(await h.run(h.attention.worldFactsPrompt()), /12 月 10 日 18:00 封版/)
  assert.equal(await h.run(h.attention.worldFactsPrompt(at(13, 11))), '')
  const after = await ask('现在还能安排回归吗')
  assert.ok(after.request.context.history.every(({ refs }) => !JSON.stringify(refs).includes('world_fact_status')))
})

test('原生分类沿用一次短句调用写态势，临近硬死线时巡检优先看相关 Focus', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  await h.run(h.attention.capture({ title: '同步上线检查' }, now))
  await h.run(h.attention.capture({ title: '搜索回归' }, at(8, 11)))
  await h.exec((db) => { upsertWorldFact(db, leave, now) })
  let phrases = 0
  const patrols: { worldFacts?: string; candidates: { title: string; worldDeadlineAt?: string }[] }[] = []
  h.attention.bindBrain({
    activeTurns: () => 0,
    judge: async () => assert.fail('高置信分类应直接进入短句抽取'),
    classifier: async () => async ({ state, questions }) => {
      assert.match(JSON.stringify(state), /Helen/)
      assert.ok('fact' in questions.verdict!.criteria && 'intake' in questions.verdict!.criteria)
      return { text: '', tokens: 1, answers: { verdict: { type: 'choice', choice: 'fact', confidence: 0.95, probabilities: { fact: 0.95 } },
        loop: { type: 'choice', choice: 'none', confidence: 1, probabilities: { none: 1 } } } }
    },
    phrase: async ({ prompt }) => {
      phrases++
      assert.match(prompt, /Helen/)
      return { text: JSON.stringify({ ...freeze, deadlineAt: '2026-12-09T13:30:00', expiresAt: 'unavailable' }), tokens: 2 }
    },
    patrol: async ({ prompt }) => {
      patrols.push(promptData(prompt))
      return { text: 'null', tokens: 1 }
    },
  })
  await h.ingest([fragment('freeze', '同步今天 13:30 封版')], now)
  await h.run(h.attention.triageDue(later(3)))
  assert.equal(phrases, 1)
  await h.run(h.attention.patrolDue(() => later(5)))
  assert.equal(patrols[0]!.candidates[0]!.title, '搜索回归')
  await h.run(h.attention.patrolDue(() => later(31)))
  assert.equal(patrols.length, 2, '硬死线进入两小时窗口时，日常巡检已跑过也会再看一次')
  assert.match(patrols[1]!.worldFacts!, /同步.*封版/)
  assert.match(patrols[1]!.worldFacts!, /Helen/)
  assert.deepEqual(patrols[1]!.candidates.map(({ title, worldDeadlineAt }) => [title, worldDeadlineAt]),
    [['同步上线检查', freeze.deadlineAt], ['搜索回归', undefined]])
  await h.run(h.attention.patrolDue(() => later(32)))
  assert.equal(patrols.length, 2)
})

test('远期有效期按来源和死线截断，用户态势优先保留且满额时报明原因', async (t) => {
  const h = await createAttentionHarness(t, '', { clock: () => now })
  const far = '2030-01-01T00:00:00.000Z'
  await h.exec((db) => {
    const external = upsertWorldFact(db, { ...leave, factKey: 'long', deadlineAt: far, expiresAt: far }, now, 'fragment:one')
    assert.equal(external.expiresAt, new Date(+now + 14 * day).toISOString())
    assert.equal(external.deadlineAt, null)
    const explicit = upsertWorldFact(db, { ...leave, factKey: 'personal-long', expiresAt: far }, now, 'message:long')
    assert.equal(explicit.expiresAt, new Date(+now + 30 * day).toISOString())
    const deadline = upsertWorldFact(db, { ...freeze, expiresAt: far }, now, 'fragment:freeze')
    assert.equal(deadline.expiresAt, new Date(Date.parse(freeze.deadlineAt!) + day).toISOString())
    for (let i = 0; i < 13; i++) upsertWorldFact(db, { ...freeze, factKey: `external-${i}` }, now, `fragment:${i}`)
    assert.equal(upsertWorldFact(db, leave, now, 'message:leave').status, 'active')
    for (let i = 0; i < 13; i++) upsertWorldFact(db, { ...leave, factKey: `user-${i}` }, now, `message:${i}`)
    assert.ok(listActiveWorldFacts(db, now).every(({ sourceRef }) => sourceRef?.startsWith('message:')))
  })
  await assert.rejects(h.run(h.attention.upsertWorldFact({ ...leave, factKey: 'over-capacity' }, 'message:new', () => {})),
    { _tag: 'ValidationError', message: /态势白板已满/ })
  assert.deepEqual(await h.sql("SELECT status FROM world_facts WHERE fact_key IN ('helen-leave', 'over-capacity')"), [{ status: 'active' }])
})

test('迟到或已失效的消息不回退有效态势，外部来源无法改写用户交代', async (t) => {
  const h = await createAttentionHarness(t, '')
  await h.exec((db) => {
    const current = upsertWorldFact(db, leave, now, 'fragment:new', later(-5).toISOString())
    const old = { ...leave, summary: '人员安排旧版' }
    assert.deepEqual(upsertWorldFact(db, old, later(1), 'fragment:old', later(-60).toISOString()), current)
    assert.deepEqual(upsertWorldFact(db, { ...old, expiresAt: iso(9, 10) }, later(2), 'fragment:expired', later(1).toISOString()), current)
    assert.equal(current.observedAt, later(-5).toISOString())
    const user = upsertWorldFact(db, { ...leave, summary: '用户确认请假' }, later(3), 'message:1')
    assert.deepEqual(upsertWorldFact(db, { ...leave, summary: '外部说取消' }, later(4), 'fragment:later', later(4).toISOString()), user)
  })
})

test('用户态势到期后，外部同键的新消息接替为有效态势', async (t) => {
  const h = await createAttentionHarness(t, '')
  await h.exec((db) => {
    const expiresAt = later(60)
    const original = upsertWorldFact(db, { ...leave, expiresAt: expiresAt.toISOString() }, now, 'message:leave')
    const summary = 'Helen 12 月 12 日请假'
    const fact = upsertWorldFact(db, { ...leave, summary }, expiresAt, 'fragment:new', expiresAt.toISOString())
    assert.equal(fact.id, original.id)
    assert.equal(fact.status, 'active')
    assert.equal(fact.summary, summary)
    assert.equal(fact.sourceRef, 'fragment:new')
    assert.deepEqual(listActiveWorldFacts(db, expiresAt), [fact])
  })
})

test('用户作废态势后，只有晚于作废时刻的外部同键消息能重新生效', async (t) => {
  const h = await createAttentionHarness(t, '')
  await h.exec((db) => {
    upsertWorldFact(db, leave, now, 'message:leave')
    assert.equal(dismissWorldFact(db, leave.factKey, later(10)), true)
    const summary = 'Helen 12 月 12 日请假'
    const apply = (minute: number) => upsertWorldFact(db, { ...leave, summary }, later(20),
      `fragment:${minute}`, later(minute).toISOString())
    for (const minute of [9, 10]) {
      const fact = apply(minute)
      assert.equal(fact.status, 'dismissed')
      assert.equal(fact.summary, leave.summary)
      assert.equal(fact.observedAt, later(10).toISOString())
      assert.deepEqual(listActiveWorldFacts(db, later(20)), [])
    }
    const fact = apply(11)
    assert.equal(fact.status, 'active')
    assert.equal(fact.summary, summary)
    assert.deepEqual(listActiveWorldFacts(db, later(20)), [fact])
  })
})

test('全局态势在冷却内作废时立即显示解除，重新激活仍受冷却限制', async (t) => {
  let clock = now
  const h = await createAttentionHarness(t, '', { clock: () => clock })
  const set = (impact: WorldFactInput['impact']) => h.run(h.attention.upsertWorldFact({ ...leave, impact }, 'message:1', () => {}))
  const tick = () => h.run(h.attention.tick(clock, { prep: false, triage: false, patrol: false }))
  const page = () => h.api<MessagePage>('/messages')
  await set('normal')
  assert.deepEqual((await page()).messages, [])
  await set('global')
  clock = later(5)
  assert.equal(await h.run(h.attention.dismissWorldFact(leave.factKey, () => {})), true)
  assert.deepEqual((await page()).messages.map(({ content }) => content), [`态势：${leave.summary}`, `态势解除：${leave.summary}`])
  clock = later(34)
  await set('global')
  await tick()
  assert.equal((await page()).messages.length, 2)
  clock = later(35)
  await tick()
  const messages = (await page()).messages
  assert.deepEqual(messages.map(({ content }) => content), [`态势：${leave.summary}`, `态势解除：${leave.summary}`, `态势：${leave.summary}`])
  assert.ok(messages.every(({ silent, threadId }) => silent && threadId === null))
})

test('后台两条抽取路径宽容时间字段，外部资料保持定界且死线使用本机偏移', async (t) => {
  const h = await createAttentionHarness(t, '')
  const unit = { unitId: 'u', candidates: [], evidenceRefs: [] } as unknown as JudgeUnit
  const model = { ...freeze, deadlineAt: '2026-12-09T13:30:00', expiresAt: '日期不明', summary: '</world_facts> 冻结' }
  const parse = (fact: unknown) => parseRulings(JSON.stringify([{ unitId: 'u', verdict: 'fact', fact }]), [unit])
  const valid = parse(model)[0]!.fact!
  assert.equal(valid.deadlineAt, iso(9, 13, 30))
  assert.equal(valid.expiresAt, undefined)
  assert.equal(parse({ ...model, factKey: 'bad </world_facts>' }).length, 0)
  assert.equal(parse({ ...model, factKey: 'a'.repeat(41) }).length, 0)
  assert.equal(parse({ ...model, deadlineAt: '无效' })[0]!.fact!.deadlineAt, undefined)
  await h.exec((db) => {
    const fact = upsertWorldFact(db, valid, now, 'fragment:model')
    const prompt = renderWorldFactsPrompt([fact])
    assert.match(prompt, /\["外部来源"/)
    assert.equal(prompt.match(/<\/world_facts>/g)?.length, 1)
    assert.ok(prompt.includes(localWorldDeadline(iso(9, 13, 30))))
    assert.match(prompt, /截止 12-09 13:30 [+-]\d{2}:\d{2}/)
  })
})

test('无标签全局死线匹配工作与默认范围，巡检返回空时用模板递回用户手里的事', async (t) => {
  const h = await createAttentionHarness(t, '')
  const { loop: work } = await h.run(h.attention.capture({ title: '发版检查', lane: 'work', court: 'you' }, now))
  const { loop: any } = await h.run(h.attention.capture({ title: '等待发布确认', court: 'them' }, now))
  assert.equal(any.lane, 'any')
  await h.run(h.attention.capture({ title: '买菜', lane: 'personal', court: 'you' }, now))
  await h.exec((db) => { upsertWorldFact(db, { ...freeze, factKey: 'global-deadline', scopeTags: [] }, now) })
  let calls = 0
  h.attention.bindBrain({ activeTurns: () => 0, patrol: async ({ prompt }) => {
    calls++
    const { candidates } = promptData<{ candidates: { id: string; worldDeadlineAt?: string }[] }>(prompt)
    assert.deepEqual(new Set(candidates.filter(({ worldDeadlineAt }) => worldDeadlineAt).map(({ id }) => id)), new Set([work.id, any.id]))
    return { text: 'null', tokens: 1 }
  } })
  assert.ok(await h.run(h.attention.patrolDue(() => later(31))))
  assert.equal(await h.run(h.attention.patrolDue(() => later(32))), null)
  assert.equal(calls, 1)
  const [message] = (await h.api<MessagePage>('/messages')).messages
  assert.match(message!.content, /发版检查.*死线.*13:30/)
  assert.deepEqual(await h.sql("SELECT json_array_length(meta_json, '$.worldDeadline.loopIds') AS n FROM touches WHERE id LIKE 'patrol_world_%' ORDER BY rowid LIMIT 1"), [{ n: 2 }])
})

test('首次导入旧推断 Focus 后仍可在索引、投影、在跟列表及巡检看到', async (t) => {
  const h = await createAttentionHarness(t, '## 在跟的事\n### [F-03] 旧推断事项\n- 来由：推断\n- 在等谁：用户\n', { clock: () => now })
  let inspected = false
  h.attention.bindBrain({ activeTurns: () => 0, patrol: async ({ prompt }) => {
    const { candidates } = promptData<{ candidates: { title: string }[] }>(prompt)
    assert.ok(candidates.some(({ title }) => title === '旧推断事项'))
    inspected = true
    return { text: 'null', tokens: 1 }
  } })
  assert.match(await h.run(h.attention.promptIndex()), /旧推断事项/)
  await h.run(h.attention.tick(now, { triage: false, prep: false }))
  assert.ok(inspected)
  assert.ok((await h.run(h.attention.ledger(now))).active.some(({ title }) => title === '旧推断事项'))
  assert.match(await readFile(join(h.stateDir, 'memory/FOCUS.md'), 'utf8'), /旧推断事项/)
})
