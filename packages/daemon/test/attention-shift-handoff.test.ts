import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { AttentionLogs, Message, MessageResult, SourceId, Thread, ThreadPage, WorldFactInput } from '@damiao/contracts'
import { Effect, Layer } from 'effect'
import { inRestWindow, nextArrival } from '../src/contexts/attention/domain.js'
import { handoffPool, handoffSkipRevision } from '../src/contexts/attention/handoff.js'
import { upsertWorldFact } from '../src/contexts/attention/facts.js'
import type { JudgeUnit } from '../src/contexts/attention/judge.js'
import type { InferenceRequest } from '../src/contexts/brain/domain.js'
import { Conversation } from '../src/contexts/conversation/domain.js'
import { HerdrGateway, makeHerdrGateway } from '../src/platform/herdr-gateway.js'
import { at, createAttentionHarness, iso } from './fixtures/attention-harness.js'

const command = (expectedVersion = 0) => ({ clientRequestId: randomUUID(), expectedVersion })
const cadence = { prep: false, triage: false, patrol: false }
const replyText = '这轮已处理。'
const commandRef = (messageId: string) => `"messageId":"${messageId}"`
type Harness = Awaited<ReturnType<typeof createAttentionHarness>>

async function waitFor<A>(read: () => Promise<A | undefined>): Promise<A> {
  for (let i = 0; i < 150; i++) {
    const value = await read()
    if (value !== undefined) return value
    await delay(15)
  }
  return assert.fail('等待回合提交超时')
}

async function post(h: Harness, content: string, thread?: Thread) {
  const route = thread ? `/threads/${thread.id}/messages` : '/messages'
  const { message } = await h.send<MessageResult>('POST', route, { ...command(thread?.version), content }, 201)
  return message
}

const readReply = (h: Harness, origin: Message) => waitFor(async () => (await h.sql<{ id: string; content: string; threadId: string | null }>(
  "SELECT id, content, thread_id AS threadId FROM messages WHERE role = 'assistant' AND instr(refs_json, ?) > 0", commandRef(origin.id),
))[0])

async function ask(h: Harness, content: string, thread?: Thread) {
  return readReply(h, await post(h, content, thread))
}

async function askWithNote(h: Harness, content: string) {
  const reply = await ask(h, content)
  assert.equal(reply.content, replyText)
  return waitFor(async () => (await h.sql<{ content: string }>(`SELECT messages.content FROM touches
    JOIN messages ON messages.id = json_extract(meta_json, '$.messageId') WHERE touches.id = ?`, `handoff_reply_${reply.id}`))[0]?.content)
}

const feed = (name: string, content: string, now: Date) => ({
  source: 'team-feed' as SourceId, threadId: name, threadTitle: name, sender: '协作者', timestamp: now.toISOString(),
  content, workspaceHint: null, metadata: {},
})

function bindJudge(h: Harness, returns: ReadonlyMap<string, string>, activeTurns: () => number = () => 0) {
  h.attention.bindBrain({ activeTurns, judge: async ({ prompt }) => {
    const { units } = JSON.parse(prompt.split('\n')[1]!) as { units: JudgeUnit[] }
    return { text: JSON.stringify(units.map(({ unitId, threadId, content }) => ({
      unitId, verdict: 'intake', ...(returns.has(threadId) ? { loopRef: returns.get(threadId) } : { title: threadId }),
      say: content.split('\n').at(-1)?.replace(/^[^:]+: /u, ''),
    }))), tokens: 1 }
  } })
}

function fakeHerdr() {
  const agents = new Map(['main-watch', 'main-dispatch', 'side-dispatch', 'side-next'].map((name, index) => [name, {
    name, pane_id: `w1:p${index + 1}`, agent: 'fixture', terminal_id: `term-${index}`, agent_status: index === 0 ? 'working' : 'idle', completion_seq: 1, cwd: tmpdir(),
  }]))
  const gateway = makeHerdrGateway({ run: ({ args }) => {
    let stdout = ''
    if (args[0] === 'status') stdout = JSON.stringify({ client: { version: '0.9.5' }, server: { running: true } })
    if (args[0] === 'agent' && args[1] === 'list') stdout = JSON.stringify({ result: { agents: [...agents.values()] } })
    if (args[0] === 'agent' && args[1] === 'get') stdout = JSON.stringify({ result: { agent: [...agents.values()].find(({ pane_id }) => pane_id === args[2]) } })
    if (args[0] === 'agent' && args[1] === 'prompt') {
      const worker = [...agents.values()].find(({ pane_id }) => pane_id === args[2])!
      worker.agent_status = 'working'
      stdout = JSON.stringify({ result: { type: 'agent_prompted' } })
    }
    return Effect.succeed({ stdout, stderr: '' })
  } }, async () => '/fixture/herdr')
  return {
    options: { herdrGateway: Layer.succeed(HerdrGateway, gateway), herdrPollIntervalMs: 15 },
    set(name: string, status: string) {
      const worker = agents.get(name)!
      worker.agent_status = status
      if (status === 'done') worker.completion_seq++
    },
  }
}

async function dispatch(request: InferenceRequest, name: string) {
  const result = await request.tools.find((tool) => tool.name === 'herdr_dispatch')!.execute({
    workers: [{ mode: 'prompt', name, prompt: '请执行这一步' }], goal: '核对交付',
  })
  return (result as { status: string }).status
}

async function watch(request: InferenceRequest, name: string) {
  const result = await request.tools.find((tool) => tool.name === 'herdr_dispatch')!.execute({ workers: [{ mode: 'adopt', name }], goal: '确认后续' })
  return (result as { status: string }).status
}

const audit = (h: Harness) => h.sql<{ moment: string | null; loopId: string; digest: string; tokens: number }>(
  `SELECT moment, loop_id AS loopId, digest, tokens FROM touches WHERE loop_id IS NOT NULL
    AND json_extract(meta_json, '$.handoff') IS 1 ORDER BY rowid`,
)

async function returnLoop(h: Harness, title: string, now: Date, lane: 'work' | 'personal' = 'work') {
  const { loop } = await h.run(h.attention.capture({ title, court: 'them', lane }, now))
  bindJudge(h, new Map([[title, loop.id]]))
  await h.ingest([feed(title, '对方已经给出结果', now)], now)
  await h.run(h.attention.triageDue(new Date(+now + 3 * 60_000)))
  return loop
}

const todayFact: WorldFactInput = { factKey: 'today-freeze', impact: 'global', summary: '今天 17:00 封版', deadlineAt: iso(10, 17), expiresAt: iso(10, 19) }

test('A 线在推进时接住 B 线回球，注册 watch 后只递最值钱的一颗，下一次派发再递另一颗', async (t) => {
  const herdr = fakeHerdr()
  let clock = at(10, 9)
  const notices: string[] = []
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  const resume = new Promise<void>((resolve) => { release = resolve })
  t.after(release)
  const h = await createAttentionHarness(t, '', { herdr: herdr.options, clock: () => clock,
    notifyDesktop: ({ body }) => { notices.push(body) }, infer: async (request) => {
      switch (request.context.message.content) {
        case '继续推进本轮': enter(); await resume; break
        case '挂上测试监听': assert.equal(await watch(request, 'main-watch'), 'active'); break
        case '派发验证': assert.equal(await dispatch(request, 'main-dispatch'), 'active'); break
        case '派发不存在的成员': assert.equal(await dispatch(request, 'missing'), 'not_found'); break
      }
      return replyText
    } })
  await h.run(h.attention.capture({ title: 'A 线当前工作' }, clock))
  const b = (await h.run(h.attention.capture({ title: 'B 线发布验收', court: 'them', dueAt: iso(10, 12) }, clock))).loop
  const c = (await h.run(h.attention.capture({ title: 'C 线协作事项', court: 'them' }, clock))).loop
  let chatting = true
  bindJudge(h, new Map([['b', b.id], ['c', c.id]]), () => Number(chatting))
  const message = await post(h, '继续推进本轮')
  await entered
  await h.ingest([feed('b', '测试方已补齐回归报告', clock), feed('c', '对方给了协作结论', clock), feed('候选之一', '想请你看一下新工单', clock)], clock)
  clock = at(10, 9, 3)
  await h.run(h.attention.triageDue(clock))
  assert.deepEqual(await audit(h), [])
  assert.deepEqual(await h.sql("SELECT content FROM messages WHERE role = 'assistant'"), [])
  assert.deepEqual(notices, [])
  const [latestB] = await h.sql<{ digest: string }>('SELECT digest FROM evidence WHERE loop_id = ?', b.id)
  await h.exec((db) => db.prepare(`INSERT INTO touches (id, at, loop_id, lane, posture, shadow, meta_json) VALUES ('b-prep', ?, ?, 'work', 'quiet', 0, ?)`)
    .run(clock.toISOString(), b.id, JSON.stringify({ prep: { status: 'ready', digest: latestB!.digest, text: '- 先核对同步回归\n- 稳定后再提交' } })))
  release()
  assert.equal((await readReply(h, message)).content, replyText)
  chatting = false
  assert.equal((await ask(h, '派发不存在的成员')).content, replyText)
  assert.match(await askWithNote(h, '挂上测试监听'), /B 线发布验收.*测试方已补齐回归报告/u)
  assert.match(await askWithNote(h, '派发验证'), /C 线协作事项.*对方/u)
  assert.equal((await ask(h, '继续看当前内容')).content, replyText)
  assert.deepEqual((await audit(h)).map(({ moment, loopId, tokens }) => [moment, loopId, tokens]), [['shift', b.id, 0], ['shift', c.id, 0]])
  assert.equal(h.llmCalls(), 5, '每个前台回合只调用原有模型一次')
  await h.run(h.attention.tick(at(10, 11, 4), cadence))
  assert.deepEqual(notices, [], '已递过的两颗球不会触发防晾凉')
})

test('主对话记录交球或完成阶段才递候选，只有改期限时保持静默', async (t) => {
  let now = at(10, 9, 20)
  const h = await createAttentionHarness(t, '', { clock: () => now, infer: async (request) => {
    const { content } = request.context.message
    if (content === '交给外部') await request.tools.find(({ name }) => name === 'loop_capture')!
      .execute({ loopId: 'F-01', title: '当前实施', court: 'them' })
    if (content === '改一下期限' || content === '这件已办完') await request.tools.find(({ name }) => name === 'loop_feedback')!
      .execute(content === '这件已办完' ? { loop: 'F-02', action: 'done' } : { loop: 'F-02', action: 'update_due', dueAt: iso(10, 13) })
    return replyText
  } })
  for (const title of ['当前实施', '补测回归', '剩余大项']) await h.run(h.attention.capture({ title }, now))
  bindJudge(h, new Map())
  await h.ingest([feed('待领文案', '新版文案需要确认', at(10, 9)), feed('待领记录', '复核资料有缺项', at(10, 9, 1))], at(10, 9, 1))
  await h.run(h.attention.triageDue(now))
  assert.equal((await ask(h, '改一下期限')).content, replyText)
  assert.match(await askWithNote(h, '交给外部'), /上次看到.*？$/u)
  assert.match(await askWithNote(h, '这件已办完'), /上次看到.*？$/u)
  assert.equal((await ask(h, '这一步到这里')).content, replyText, '候选都已递过，阶段收尾不复读')
  await h.ingest([feed('新增核对', '请核对新增资料', at(10, 9, 10))], now)
  now = at(10, 9, 24)
  await h.run(h.attention.triageDue(now))
  assert.match(await askWithNote(h, '这一步到这里'), /新增核对/u)
  assert.deepEqual((await audit(h)).map(({ moment }) => moment), ['shift', 'shift', 'ps'])
})

test('IDE 埋头超过两小时只收到一条温和提示，跨 tick 去重并等冷却才递下一颗', async (t) => {
  const now = at(10, 9)
  const notices: string[] = []
  const h = await createAttentionHarness(t, '', { clock: () => now, notifyDesktop: ({ body }) => { notices.push(body) } })
  const b = (await h.run(h.attention.capture({ title: '优先回归', court: 'them', blocking: true }, now))).loop
  const c = (await h.run(h.attention.capture({ title: '常规检查', court: 'them' }, now))).loop
  bindJudge(h, new Map([['b', b.id], ['c', c.id]]))
  await h.ingest([feed('b', '对方已经给出回归结果', now), feed('c', '对方已经给出检查报告', now), feed('尚未认领', '等确认的新任务', now)], now)
  await h.run(h.attention.triageDue(at(10, 9, 3)))
  const tick = (hour: number, minute: number) => h.run(h.attention.tick(at(10, hour, minute), cadence))
  await tick(11, 3)
  assert.deepEqual(notices, [])
  const disconnect = h.attention.connectEventStream()
  t.after(disconnect)
  await Promise.all([tick(11, 4), tick(11, 4)])
  assert.equal(notices.length, 1)
  assert.match(notices[0]!, /优先回归/u)
  assert.deepEqual((await audit(h)).map(({ loopId, tokens }) => [loopId, tokens]), [[b.id, 0]])
  const rows = await h.sql<{ summary: string }>("SELECT summary_json AS summary FROM events WHERE type = 'message.created'")
  assert.equal(JSON.parse(rows[0]!.summary).quiet, true, '系统提示不会再走浏览器会话通知')
  await tick(13, 3)
  assert.equal(notices.length, 1)
  await tick(13, 4)
  await tick(18, 10)
  assert.deepEqual((await audit(h)).map(({ loopId }) => loopId), [b.id, c.id])
  assert.equal(notices.length, 2)
})

test('防晾凉阈值兼容旧配置，可修改，聊天、习惯休息与全局静音期间都压住回球', async (t) => {
  const notices: string[] = []
  let chatting = true
  const now = at(10, 4, 5)
  const h = await createAttentionHarness(t, '', { clock: () => now, notifyDesktop: ({ body }) => { notices.push(body) } })
  assert.equal((await h.run(h.attention.config())).staleReturnMinutes, 120)
  await h.send('PUT', '/attention/config', { staleReturnMinutes: 0 }, 400)
  await h.send('PUT', '/attention/config', { staleReturnMinutes: 10 })
  assert.equal((await h.run(h.attention.config())).staleReturnMinutes, 10)
  const loop = (await h.run(h.attention.capture({ title: '需要回复的测试', court: 'them' }, now))).loop
  bindJudge(h, new Map([['return', loop.id]]), () => Number(chatting))
  await h.ingest([feed('return', '测试结果已发出', now)], now)
  await h.run(h.attention.triageDue(at(10, 4, 8)))
  const tick = (hour: number, minute: number) => h.run(h.attention.tick(at(10, hour, minute), cadence))
  await tick(7, 19)
  assert.deepEqual(notices, [], '对话进行中')
  chatting = false
  await h.exec((db) => {
    const recordDay = db.prepare('INSERT INTO proactive_activity_days VALUES (?, 300, 840, 2, ?)')
    for (let index = 0; index < 14; index++) {
      const d = new Date(2026, 11, 9 - index, 12)
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      recordDay.run(key, d.toISOString())
    }
  })
  await tick(8, 0)
  assert.deepEqual(notices, [], '休息时段')
  await h.send('PUT', '/attention/config', { mutedUntil: iso(10, 10) })
  await tick(9, 30)
  assert.deepEqual(notices, [], '全局静音中')
  await tick(10, 0)
  assert.equal(notices.length, 1)
  assert.match(notices[0]!, /需要回复的测试/u)
})

test('冷启动的深夜保持安静，周六只提示打开提醒的个人线，工作线留到周一', async (t) => {
  let clock = at(11, 21)
  const notices: string[] = []
  const h = await createAttentionHarness(t, '', { clock: () => clock, notifyDesktop: ({ body }) => { notices.push(body) } })
  const work = (await h.run(h.attention.capture({ title: '周五工作回球', court: 'them', lane: 'work', blocking: true }, clock))).loop
  const personal = (await h.run(h.attention.capture({ title: '家人回复', court: 'them', lane: 'personal' }, clock))).loop
  bindJudge(h, new Map([['work', work.id], ['personal', personal.id]]))
  await h.ingest([feed('work', '验收完成', clock), feed('personal', '家人确认周末出行', clock)], clock)
  await h.run(h.attention.triageDue(at(11, 21, 3)))
  assert.deepEqual(await h.sql('SELECT * FROM proactive_activity_days'), [])
  const tick = (at: Date) => h.run(h.attention.tick(clock = at, cadence))
  await tick(at(12, 0, 10))
  assert.deepEqual(notices, [], '冷启动深夜两条线都不提示')
  await h.send('PUT', '/attention/config', { moments: { shift: { personal: false } } })
  await tick(at(12, 14))
  assert.deepEqual(notices, [], '周六拦住工作线，个人线遵守自己的开关')
  await h.send('PUT', '/attention/config', { moments: { shift: { personal: true } } })
  await tick(at(12, 14))
  assert.equal(notices.length, 1)
  assert.match(notices[0]!, /家人回复/u)
  await tick(at(12, 16))
  assert.equal(notices.length, 1, '冷却结束后仍是周六，工作线安静')
  await tick(at(14, 10))
  assert.equal(notices.length, 2)
  assert.match(notices[1]!, /周五工作回球/u)
  const logs = await h.api<AttentionLogs>('/attention/logs')
  assert.ok(logs.items.some(({ title, kind, reason }) => title === work.title && kind === 'reminded' && reason.includes('一直没顾上看')))
})

test('默认 any 线的防晾凉遵守工作开关、周末和夜间边界', async (t) => {
  let clock = at(11, 19)
  const notices: string[] = []
  const h = await createAttentionHarness(t, '', { clock: () => clock, notifyDesktop: ({ body }) => { notices.push(body) } })
  const item = (await h.run(h.attention.capture({ title: '默认分线回球', court: 'them' }))).loop
  assert.equal(item.lane, 'any')
  bindJudge(h, new Map([['default', item.id]]))
  await h.ingest([feed('default', '已经收到结果', clock)], clock)
  await h.run(h.attention.triageDue(at(11, 19, 3)))
  const tick = (date: Date) => h.run(h.attention.tick(clock = date, cadence))
  await tick(at(12, 14))
  await tick(at(13, 14))
  await tick(at(14, 6, 59))
  assert.deepEqual(notices, [])
  await h.send('PUT', '/attention/config', { moments: { shift: { work: false, personal: true } } })
  await tick(at(14, 7))
  assert.deepEqual(notices, [])
  await h.send('PUT', '/attention/config', { moments: { shift: { work: true, personal: false } } })
  await tick(at(14, 7))
  assert.equal(notices.length, 1)
  assert.match(notices[0]!, /默认分线回球/)
  assert.equal(inRestWindow(at(14, 22, 59), 'any'), false)
  assert.equal(inRestWindow(at(14, 23), 'any'), true)
  assert.equal(inRestWindow(at(13, 14), 'personal'), false)
  assert.equal(nextArrival(at(11, 19), 'any', 9).toISOString(), iso(14, 9))
})

test('换挡附注后近期巡检保持安静，次日早巡能给同一证据落卡且防晾凉不会重复推送', async (t) => {
  let clock = at(10, 9)
  const notices: string[] = []
  const h = await createAttentionHarness(t, '', { clock: () => clock, notifyDesktop: ({ body }) => { notices.push(body) },
    infer: async (request) => {
      await request.tools.find(({ name }) => name === 'loop_feedback')!.execute({ loop: 'F-02', action: 'done' })
      return replyText
    } })
  const loop = await returnLoop(h, 'B 线发布验收', clock)
  await h.run(h.attention.capture({ title: 'A 线实施' }, clock))
  clock = at(10, 9, 30)
  assert.match(await askWithNote(h, '完成实施'), /B 线发布验收/u)
  const [handoff] = await audit(h)
  assert.equal(handoff?.moment, 'shift')
  assert.ok((await h.api<AttentionLogs>('/attention/logs')).items.some(({ title, kind }) => title === loop.title && kind === 'reminded'))

  const calls: string[] = []
  h.attention.bindBrain({ activeTurns: () => 0, patrol: async () => {
    calls.push(clock.toISOString())
    return { text: JSON.stringify({ loopId: loop.id, say: '发布验收仍待确认。' }), tokens: 1 }
  } })
  await h.exec((db) => db.exec('UPDATE proactive_presence SET last_interaction_at = NULL WHERE id = 1'))
  clock = at(10, 10)
  assert.equal(await h.run(h.attention.patrolDue(() => clock)), null)
  assert.deepEqual(calls, [clock.toISOString()], '同证据在冷却窗内被选中也不落卡')
  clock = at(11, 10)
  await h.run(h.attention.tick(clock, cadence))
  assert.deepEqual(notices, [], '跨日也不会因同证据再次触发防晾凉')
  const touchId = await h.run(h.attention.patrolDue(() => clock))
  assert.ok(touchId)
  assert.deepEqual(await h.sql('SELECT posture, moment, digest FROM touches WHERE id = ?', touchId), [
    { posture: 'card', moment: 'arrival', digest: handoff!.digest },
  ])
  assert.equal(calls.length, 2)
})

test('已回球的正式 Focus 在真实 prepDue 里排在普通在手事项前，并把要点带到附注', async (t) => {
  let clock = at(10, 9)
  const h = await createAttentionHarness(t, '', { clock: () => clock, prepDailyCap: 20_000, infer: () => replyText })
  const loop = await returnLoop(h, '优先备料回球', clock)
  await h.exec((db) => db.prepare(`INSERT INTO loops (id, title, court, trust, created_at, updated_at)
    VALUES ('loop_0-first', '普通在手实施', 'you', 'explicit', ?, ?)`).run(clock.toISOString(), clock.toISOString()))
  const prompts: string[] = []
  h.attention.bindBrain({ activeTurns: () => 0, canEnforcePhraseCap: async () => true, phrase: async ({ prompt }) => {
    prompts.push(prompt)
    return { text: '- 先比对回归测试结果', tokens: 100 }
  } })
  clock = at(10, 9, 10)
  assert.ok(await h.run(h.attention.prepDue(clock)))
  assert.equal(prompts.length, 1)
  assert.match(prompts[0]!, /优先备料回球/u)
  assert.doesNotMatch(prompts[0]!, /普通在手实施/u)
  assert.deepEqual((await h.run(h.attention.ledger(clock))).preps.map(({ loopId, text }) => ({ loopId, text })),
    [{ loopId: loop.id, text: '- 先比对回归测试结果' }])
  assert.match(await askWithNote(h, '这一步到这里'), /优先备料回球/u)
  assert.match(prompts[1]!, /先比对回归测试结果/u, '新鲜备料只作为模型背景，不直接抄到附注')
})

test('模型正文已提到的回球不再附一句，关闭对应的 shift 或 ps 也不递球', async (t) => {
  let clock = at(10, 9)
  const mentioned = '已办完。另外「发布验收回球」也可以接着看。'
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: async (request) => {
    if (request.context.message.content === '结束当前实施') {
      await request.tools.find(({ name }) => name === 'loop_feedback')!.execute({ loop: 'F-02', action: 'done' })
    }
    return request.context.message.content === '这一步完成了' ? mentioned : replyText
  } })
  const loop = await returnLoop(h, '发布验收回球', clock)
  await h.run(h.attention.capture({ title: '当前实施' }, clock))
  clock = at(10, 9, 10)
  assert.equal((await ask(h, '这一步完成了')).content, mentioned)
  await h.send('PUT', '/attention/config', { moments: { shift: { work: false }, ps: { work: false } } })
  assert.equal((await ask(h, '结束当前实施')).content, replyText)
  assert.equal((await ask(h, '这一步到这里')).content, replyText)
  assert.deepEqual(await audit(h), [])
  await h.send('PUT', '/attention/config', { moments: { ps: { work: true } } })
  assert.match(await askWithNote(h, '这一步到这里'), /发布验收回球/u)
  assert.deepEqual((await audit(h)).map(({ moment, loopId }) => [moment, loopId]), [['ps', loop.id]])
})

test('有回球时模型失败、用户中断和全局静音回合都不附注，也不消费回球', async (t) => {
  let clock = at(10, 9)
  let mode: 'failure' | 'abort' | 'normal' = 'failure'
  let markEntered!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => { markEntered = resolve })
  const resume = new Promise<void>((resolve) => { release = resolve })
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: async (request) => {
    if (mode === 'failure') throw new Error('模拟模型失败')
    if (mode === 'abort') {
      request.onDelta('部分回答')
      markEntered()
      await resume
    }
    return replyText
  } })
  t.after(release)
  const loop = await returnLoop(h, '等你接的回球', clock)
  clock = at(10, 9, 10)
  const phase = '这一步到这里'
  const failed = await post(h, phase)
  await waitFor(async () => (await h.sql("SELECT seq FROM events WHERE type = 'brain.failed' AND entity_id = ?", failed.id))[0])
  assert.deepEqual(await h.sql("SELECT content FROM messages WHERE role = 'assistant'"), [])
  mode = 'abort'
  const aborted = await post(h, phase)
  try {
    await entered
    assert.deepEqual(await h.send('POST', '/brain/abort', { messageId: aborted.id }), { aborted: true, messageId: aborted.id })
  } finally { release() }
  assert.equal((await readReply(h, aborted)).content, '部分回答\n\n*(已手动停止生成)*')
  mode = 'normal'
  await h.send('PUT', '/attention/config', { mutedUntil: iso(10, 9, 20) })
  assert.equal((await ask(h, phase)).content, replyText)
  assert.deepEqual(await audit(h), [])
  clock = at(10, 9, 20)
  assert.match(await askWithNote(h, phase), /等你接的回球/u)
  assert.deepEqual((await audit(h)).map(({ loopId }) => loopId), [loop.id])
})

test('主回复独立保存且重试幂等', async (t) => {
  const h = await createAttentionHarness(t, '', { withoutInference: true })
  const source = await post(h, '保存正常回复')
  const conversation = await h.runtime.runPromise(Conversation)
  const save = () => h.run(conversation.saveBrainReply(source, { content: replyText, refs: [] }))
  const id = await save()
  assert.equal(await save(), id)
  assert.equal((await readReply(h, source)).content, replyText)
  assert.deepEqual(await h.sql('SELECT return_pending_since FROM proactive_presence'), [{ return_pending_since: null }])
  assert.equal((await h.sql("SELECT id FROM messages WHERE role = 'assistant'")).length, 1)
})

test('归来只对齐两项回球、一项候选和当天态势，傍晚只问过夜风险、未递候选和当天灰区', async (t) => {
  let clock = at(10, 11)
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: () => replyText })
  const urgent = (await h.run(h.attention.capture({ title: '今晚到期的提交', court: 'them', dueAt: iso(10, 22) }, at(10, 9)))).loop
  const later = (await h.run(h.attention.capture({ title: '下周再看回归', court: 'them', dueAt: iso(16, 12) }, at(10, 9)))).loop
  bindJudge(h, new Map([['urgent', urgent.id], ['later', later.id]]))
  await h.ingest([feed('urgent', '晚上还要提交', at(10, 10)), feed('later', '下周看反馈', at(10, 10)),
    ...['候选甲件', '候选乙件', '候选丙件'].map((name) => feed(name, `请确认${name}`, at(10, 10)))], at(10, 10))
  await h.run(h.attention.triageDue(clock))
  await h.exec((db) => {
    upsertWorldFact(db, todayFact, clock)
    upsertWorldFact(db, { ...todayFact, factKey: 'future-freeze', summary: '下周封版', deadlineAt: iso(16, 17), expiresAt: iso(16, 20) }, clock)
    upsertWorldFact(db, { factKey: 'team-leave', impact: 'normal', summary: '同事下午不在' }, clock, 'fragment:leave')
    upsertWorldFact(db, { factKey: 'low-risk', impact: 'normal', summary: '测试环境维护' }, clock, 'fragment:env')
  })
  const arrival = (await askWithNote(h, '我回来了')).split('\n\n')
  assert.equal(arrival.length, 4)
  assert.match(arrival[0]!, /今晚到期的提交/u)
  assert.match(arrival[1]!, /下周再看回归/u)
  assert.match(arrival[2]!, /候选[甲乙丙]件/u)
  assert.match(arrival[3]!, /今天 17:00 封版/u)
  assert.doesNotMatch(arrival.join(''), /下周封版|同事下午不在/u)
  assert.equal((await ask(h, '看下当前情况')).content, replyText)
  clock = at(10, 18, 30)
  const wrap = (await askWithNote(h, '今天先这样')).split('\n\n')
  assert.equal(wrap.length, 4)
  assert.match(wrap[0]!, /今晚到期的提交.*今晚要先看/u)
  assert.ok(wrap.slice(1, 3).every((line) => /候选.件.*还是明天再看/u.test(line)))
  assert.match(wrap[3]!, /同事下午不在|测试环境维护/u)
  assert.ok(!wrap[3]!.includes('同事下午不在') || !wrap[3]!.includes('测试环境维护'))
  assert.equal((await ask(h, '再补充一句然后收工')).content, replyText)
  assert.deepEqual((await audit(h)).map(({ moment }) => moment), ['arrival', 'arrival', 'arrival', 'wrap', 'wrap', 'wrap'])
})

test('当天曾对齐，离开后先回到旁聊也能在主对话对齐新回球，没变化时安静', async (t) => {
  let clock = at(10, 10)
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: () => replyText })
  await h.exec((db) => upsertWorldFact(db, todayFact, clock))
  assert.match(await askWithNote(h, '上午开始工作'), /今天 17:00 封版/u)
  const loop = (await h.run(h.attention.capture({ title: '下午验收', court: 'them' }, clock))).loop
  bindJudge(h, new Map([['return', loop.id]]))
  await h.ingest([feed('return', '验收数据已经就绪', at(10, 11))], at(10, 11))
  await h.run(h.attention.triageDue(at(10, 11, 3)))

  const leaveDesk = async (previous: Date, atDesk: Date) => {
    clock = atDesk
    await h.exec((db) => db.prepare(`UPDATE proactive_presence SET visible = 0, current_state = 'away',
      away_since = ?, last_interaction_at = ? WHERE id = 1`).run(previous.toISOString(), previous.toISOString()))
  }
  await leaveDesk(at(10, 10), at(10, 13, 10))
  const thread = await h.send<Thread>('POST', '/threads', command(), 201)
  assert.equal((await ask(h, '先处理旁聊里的事', thread)).content, replyText)
  assert.deepEqual(await h.sql('SELECT return_pending_since AS pending FROM proactive_presence'), [{ pending: clock.toISOString() }])
  assert.match(await askWithNote(h, '下午回到主对话'), /下午验收/u)
  assert.deepEqual(await h.sql('SELECT return_pending_since AS pending FROM proactive_presence'), [{ pending: null }])
  await leaveDesk(at(10, 13, 10), at(10, 16, 20))
  assert.equal((await h.run(h.attention.reportPresence({ now: clock.toISOString(), lastInteractionAt: clock.toISOString(), visible: true }))).returnedFromAway, true)
  assert.equal((await ask(h, '回来继续')).content, replyText)
  assert.deepEqual((await audit(h)).map(({ moment, loopId }) => [moment, loopId]), [['arrival', loop.id]])
})

test('归来唯一候选核实已完成时，消费原归来标记但不补发附注', async (t) => {
  const clock = at(10, 13)
  const h = await createAttentionHarness(t, '', { clock: () => clock, withoutInference: true })
  const open = { state: 'OPEN', author: { login: 'alice' }, reviewRequests: { nodes: [{ requestedReviewer: { login: 'casey' } }] } }
  h.github.prs.set('org/app#42', open)
  const { loop } = await h.run(h.attention.capture({
    title: '发布变更请复核', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 42 } },
  }, at(10, 10)))
  await h.run(h.attention.ingestSignals([{
    objectKey: 'gh:pr:org/app#42', probe: 'sensor_fact', level: 2, verdict: 'progressed', summary: '可以进行复核', actor: 'Alice', courtHint: 'you',
  }], at(10, 11)))
  h.github.prs.set('org/app#42', { state: 'MERGED', mergedBy: { login: 'alice' } })
  await h.exec((db) => db.prepare('UPDATE proactive_presence SET return_pending_since = ?').run(clock.toISOString()))
  const source = await post(h, '回到工作台')
  const conversation = await h.runtime.runPromise(Conversation)
  const primaryId = await h.run(conversation.saveBrainReply(source, { content: replyText, refs: [] }))
  await h.run(h.attention.finishHandoffTurn(source, { inHand: new Set(), shiftCursor: 0 }, new Set(), false, [], replyText, primaryId))
  await waitFor(async () => (await h.sql<{ pending: string | null }>(
    'SELECT return_pending_since AS pending FROM proactive_presence'))[0]?.pending === null || undefined)
  assert.equal((await h.run(h.attention.ledger(clock))).items.find(({ id }) => id === loop.id)?.state, 'soft_closed')
  assert.deepEqual(await h.sql('SELECT id FROM touches WHERE id = ?', `handoff_reply_${primaryId}`), [])
  assert.deepEqual(await audit(h), [])
})

test('归来文案过期只发当天态势时，仍记录归来附注原因', { timeout: 10_000 }, async (t) => {
  const clock = at(10, 13)
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  const resume = new Promise<void>((resolve) => { release = resolve })
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: () => replyText })
  t.after(release)
  const loop = await returnLoop(h, '下午交付结果', at(10, 11))
  await h.exec((db) => {
    upsertWorldFact(db, todayFact, clock)
    db.prepare('INSERT INTO loop_objects (loop_id, object_key) VALUES (?, ?)').run(loop.id, 'external:changed')
  })
  h.attention.bindBrain({ activeTurns: () => 0, phrase: async () => {
    enter()
    await resume
    return { text: '', tokens: 0 }
  } })
  const source = await post(h, '回到工作台')
  const primary = await readReply(h, source)
  assert.equal(primary.content, replyText)
  await entered
  await h.run(h.attention.ingestSignals([{
    objectKey: 'external:changed', probe: 'sensor_fact', level: 2, verdict: 'progressed', summary: '修订后的结果',
  }], clock))
  release()
  const synced = await waitFor(async () => (await h.sql<{ content: string; reasons: string }>(`SELECT content, reason_codes_json AS reasons
    FROM touches JOIN messages ON messages.id = json_extract(meta_json, '$.messageId')
    WHERE touches.id LIKE 'handoff_arrival_%' AND json_extract(meta_json, '$.replyMessageId') = ?`, primary.id))[0])
  assert.deepEqual(synced, { content: '今天的安排留意「今天 17:00 封版」。', reasons: '["arrival_aligned"]' })
  assert.deepEqual(await audit(h), [])
})

test('凌晨归来只说本逻辑日尚未到点的全局态势，空行省略且 04:00 划给次日', async (t) => {
  const clock = at(11, 1)
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: () => replyText })
  await h.exec((db) => {
    db.prepare(`UPDATE proactive_presence SET last_interaction_at = ? WHERE id = 1`).run(iso(10, 20))
    for (const [factKey, summary, deadlineAt] of [
      ['past', '已经过了死线', iso(11, 0, 30)], ['now', '正在到点', iso(11, 1)],
      ['upcoming', '凌晨 03:30 停机', iso(11, 3, 30)], ['tomorrow', '凌晨 04:00 冻结', iso(11, 4)],
    ] as const) {
      upsertWorldFact(db, { factKey, summary, deadlineAt, expiresAt: iso(11, 5), impact: 'global' }, at(10, 20))
    }
  })
  assert.equal(await askWithNote(h, '回到工作台'), '今天的安排留意「凌晨 03:30 停机」。')
  assert.ok((await h.api<AttentionLogs>('/attention/logs')).items.some(({ title, reason }) => title === null && reason.includes('在你回来时')))
})

test('旁聊实际派发、回合收尾与 Herdr 续接共享白板，并且三种时机都不消费主线回球', async (t) => {
  const herdr = fakeHerdr()
  let clock = at(10, 11)
  const sideCalls: string[] = []
  const h = await createAttentionHarness(t, '', { clock: () => clock, herdr: herdr.options, infer: async (request) => {
    const { content, threadId } = request.context.message
    if (threadId === null) return replyText
    const names = request.tools.map(({ name }) => name)
    assert.ok(!names.some((name) => name.startsWith('loop_') || name === 'attention_rule'))
    assert.match(request.instructions ?? '', /共同维护窗/u)
    assert.doesNotMatch(request.instructions ?? '', /主线专属回球|候选专属事项|在跟的事/u)
    if (request.coordinationPrompt) {
      assert.equal(request.customToolsOnly, true)
      assert.deepEqual(request.context.history.filter((message) => message.threadId !== threadId), [])
      const delivered = await request.tools.find(({ name }) => name === 'deliver_final')!.execute({ message: '旁聊验收完成。' })
      assert.equal((delivered as { status: string }).status, 'delivered')
      sideCalls.push('delivery')
      return '静默'
    }
    if (content === '派发旁聊工作') {
      assert.equal(await dispatch(request, 'side-dispatch'), 'active')
      sideCalls.push('dispatch')
    }
    return replyText
  } })
  const loop = (await h.run(h.attention.capture({ title: '主线专属回球', court: 'them' }, clock))).loop
  bindJudge(h, new Map([['return', loop.id]]))
  await h.ingest([feed('return', '主线有新结果', at(10, 10)), feed('候选专属事项', '主线新请求', at(10, 10))], at(10, 10))
  await h.run(h.attention.triageDue(clock))
  await h.exec((db) => upsertWorldFact(db, { factKey: 'maintenance', impact: 'normal', summary: '共同维护窗' }, clock))
  const thread = await h.send<Thread>('POST', '/threads', command(), 201)
  assert.equal((await ask(h, '派发旁聊工作', thread)).content, replyText)
  const pollThread = () => h.api<ThreadPage>(`/threads/${thread.id}`)
  herdr.set('side-dispatch', 'done')
  const relay = await waitFor(async () => (await pollThread()).messages.find(({ content }) => content === '旁聊验收完成。'))
  assert.equal(relay.threadId, thread.id)
  clock = at(10, 18, 15)
  const latest = (await pollThread()).thread
  assert.equal((await ask(h, '今天先这样', latest)).content, replyText)
  assert.deepEqual(sideCalls, ['dispatch', 'delivery'])
  assert.deepEqual(await h.sql("SELECT moment FROM touches WHERE moment IN ('shift', 'ps', 'arrival', 'wrap')"), [])
  assert.deepEqual(await h.sql("SELECT content FROM messages WHERE thread_id IS NULL AND role = 'assistant'"), [])
  assert.match(await askWithNote(h, '这一步到这里'), /主线专属回球/u)
})

test('冷却内的全局更正未展示就作废时，只解除已发布的旧摘要，接口只返回态势', async (t) => {
  let clock = at(10, 10)
  const h = await createAttentionHarness(t, '', { clock: () => clock })
  const raw = await h.exec((db) => upsertWorldFact(db, { factKey: 'standalone', impact: 'normal', summary: '单独记录' }, clock))
  assert.equal(raw.factKey, 'standalone')
  assert.ok(!('announce' in raw))
  const set = (summary: string) => h.run(h.attention.upsertWorldFact({ ...todayFact, summary }, 'message:origin', () => {}))
  const dismiss = () => h.run(h.attention.dismissWorldFact(todayFact.factKey, () => {}))
  await set('原封版时间')
  clock = at(10, 10, 5)
  await set('待发布的新封版时间')
  assert.equal(await dismiss(), true)
  clock = at(10, 10, 15)
  await set('冷却期内重新生效')
  assert.equal(await dismiss(), true)
  await h.run(h.attention.tick(at(10, 10, 40), cadence))
  assert.deepEqual(await h.sql(`SELECT content, json_extract(summary_json, '$.silent') AS silent FROM messages JOIN events USING (seq) ORDER BY seq`), [
    { content: '态势：原封版时间', silent: 1 }, { content: '态势解除：原封版时间', silent: 1 },
  ])
})

test('纯语义撞题（零共同 ID / object_key）：模型返回 SKIP 时静默不发 P.S. 且绝不回退模板', async (t) => {
  const herdr = fakeHerdr()
  const clock = at(10, 10)
  const assistantTurnReply = '收到，我全流程接管结算回调超时的排查和修复，已经开始核查链路。'
  const h = await createAttentionHarness(t, '', { clock: () => clock, herdr: herdr.options, infer: async (request) => {
    if (request.context.message.content.includes('全流程接管')) {
      await request.tools.find(({ name }) => name === 'loop_capture')!.execute({
        title: '全流程处理结算超时故障', court: 'me',
      })
      assert.equal(await dispatch(request, 'main-dispatch'), 'active')
      return assistantTurnReply
    }
    return replyText
  } })
  bindJudge(h, new Map())
  await h.ingest([feed('支付回调超时排查', '外部系统仍显示待办，麻烦尽快看一下', at(10, 9))], at(10, 9))
  await h.run(h.attention.triageDue(at(10, 9, 5)))
  const [candidate] = await h.sql<{ id: string }>("SELECT id FROM loops WHERE trust = 'inferred' AND title = '支付回调超时排查'")
  assert.ok(candidate)

  const seenPrompts: string[] = []
  h.attention.bindBrain({
    activeTurns: () => 0,
    phrase: async ({ instructions, prompt }) => {
      seenPrompts.push(prompt)
      assert.match(instructions, /SKIP/u)
      assert.match(prompt, /全流程处理结算超时故障/u)
      assert.match(prompt, /核对交付/u)
      assert.match(prompt, /我全流程接管结算回调超时/u)
      return { text: 'SKIP', tokens: 6 }
    },
  })

  const reply = await ask(h, '帮我全流程接管结算回调偶尔超时的排查')
  assert.equal(reply.content, assistantTurnReply)
  const skippedTouch = await waitFor(async () => (await h.sql<{ id: string; reasons: string; meta: string }>(
    `SELECT id, reason_codes_json AS reasons, meta_json AS meta FROM touches
      WHERE loop_id = ? AND json_extract(meta_json, '$.skipped') IS 1`, candidate.id,
  ))[0])
  assert.deepEqual(JSON.parse(skippedTouch.reasons), ['llm_skipped_in_turn'])
  assert.equal(JSON.parse(skippedTouch.meta).replyMessageId, reply.id)
  assert.equal(seenPrompts.length, 1)
  assert.deepEqual(await audit(h), [], 'SKIP 后不得记为已提醒')
  const assistantMessages = await h.sql<{ content: string }>("SELECT content FROM messages WHERE role = 'assistant'")
  assert.deepEqual(assistantMessages, [{ content: assistantTurnReply }], '绝不发 P.S.、不回退模板、不把 SKIP 发给用户')

  // 后续阶段收尾不再重复打扰同一条已被 SKIP 的候选
  assert.equal((await ask(h, '这一步到这里')).content, replyText)
  await delay(60)
  assert.equal(seenPrompts.length, 1)
  assert.equal((await h.sql("SELECT id FROM messages WHERE role = 'assistant'")).length, 2)
})

test('不相关事项：本轮聊 A、候选是 B 时模型正常生成口语提醒并附安全链接', async (t) => {
  const clock = at(10, 10)
  const topicAReply = '好的，我来全流程跟进移动端冷启动优化方案。'
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: async (request) => {
    if (request.context.message.content.includes('冷启动优化')) {
      await request.tools.find(({ name }) => name === 'loop_capture')!.execute({
        title: '移动端冷启动优化', court: 'me',
      })
      return topicAReply
    }
    return replyText
  } })
  bindJudge(h, new Map())
  await h.ingest([feed('季度成本对账单', '财务补充了最新明细，请你复核', at(10, 9))], at(10, 9))
  await h.run(h.attention.triageDue(at(10, 9, 5)))
  await h.exec((db) => db.prepare("UPDATE loops SET source_url = ? WHERE title = '季度成本对账单'")
    .run('https://example.test/items/cost-q4'))

  const seen: string[] = []
  h.attention.bindBrain({
    activeTurns: () => 0,
    phrase: async ({ prompt }) => {
      seen.push(prompt)
      assert.match(prompt, /帮我跟进移动端冷启动优化方案/u)
      assert.match(prompt, /我来全流程跟进移动端冷启动优化方案/u)
      assert.match(prompt, /移动端冷启动优化/u)
      const time = prompt.match(/观测时间=([^\n]+)/u)![1]!
      return { text: `上次看到是 ${time}，季度成本对账单财务刚补了明细，要先看一下吗？`, tokens: 20 }
    },
  })

  const reply = await ask(h, '帮我跟进移动端冷启动优化方案')
  assert.equal(reply.content, topicAReply)
  const note = await waitFor(async () => (await h.sql<{ content: string }>(`SELECT messages.content FROM touches
    JOIN messages ON messages.id = json_extract(meta_json, '$.messageId') WHERE touches.id = ?`, `handoff_reply_${reply.id}`))[0]?.content)
  assert.equal(seen.length, 1)
  assert.match(note, /季度成本对账单财务刚补了明细，要先看一下吗？/u)
  assert.match(note, /\[查看原文\]\(<https:\/\/example\.test\/items\/cost-q4>\)/u)
})

test('精确 object_key 去重：captureLoop 收编同实体 inferred 候选并继承安全链接，且元数据 key 不误伤不同事项', async (t) => {
  let clock = at(10, 10)
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: async (request) => {
    if (request.context.message.content === '接管结账任务') {
      await request.tools.find(({ name }) => name === 'loop_capture')!.execute({
        title: '接管结账流程修复', court: 'me',
        objects: ['workitem:checkout-99', 'sensor:team-feed', 'sender:team-feed:alice'],
      })
    }
    if (request.context.message.content === '完结另一项') {
      await request.tools.find(({ name }) => name === 'loop_feedback')!.execute({ loop: 'F-02', action: 'done' })
    }
    return replyText
  } })
  bindJudge(h, new Map())
  await h.ingest([
    { ...feed('结账流程异常', '结账流程报错待跟进', at(10, 9)), sender: 'alice' },
    { ...feed('对账报表核对', '请核对本周报表', at(10, 9, 1)), sender: 'alice' },
  ], at(10, 9, 1))
  await h.run(h.attention.triageDue(at(10, 9, 5)))
  const [dupCandidate] = await h.sql<{ id: string }>("SELECT id FROM loops WHERE trust = 'inferred' AND title = '结账流程异常'")
  const [otherCandidate] = await h.sql<{ id: string }>("SELECT id FROM loops WHERE trust = 'inferred' AND title = '对账报表核对'")
  assert.ok(dupCandidate && otherCandidate)
  await h.exec((db) => {
    db.prepare('INSERT OR IGNORE INTO loop_objects (loop_id, object_key) VALUES (?, ?)').run(dupCandidate.id, 'workitem:checkout-99')
    db.prepare('UPDATE loops SET source_url = ? WHERE id = ?').run('https://example.test/workitem/checkout-99', dupCandidate.id)
    db.prepare('INSERT OR IGNORE INTO loop_objects (loop_id, object_key) VALUES (?, ?)').run(otherCandidate.id, 'workitem:other-77')
  })

  // captureLoop 建 explicit / court='me' 同实体 loop：收编重复候选、继承 source_url，且不误伤同 sensor/sender 的另一候选
  assert.match(await askWithNote(h, '接管结账任务'), /对账报表核对/u, '重复实体候选被收编压制，同来源同发件人的另一事项正常推送')
  const ledger = await h.run(h.attention.ledger(clock))
  const owned = ledger.items.find(({ title }) => title === '接管结账流程修复')
  const retired = ledger.items.find(({ id }) => id === dupCandidate.id)
  const untouched = ledger.items.find(({ id }) => id === otherCandidate.id)
  assert.equal(owned?.trust, 'explicit')
  assert.equal(owned?.court, 'me')
  assert.equal(owned?.sourceUrl, 'https://example.test/workitem/checkout-99')
  assert.equal(retired?.state, 'dropped')
  assert.equal(untouched?.state, 'open', 'sensor:/sender: 元数据 key 绝不能误伤同来源同发件人的不同事项')
  assert.deepEqual(await h.sql("SELECT id FROM touches WHERE loop_id = ? AND reaction = 'drop'", dupCandidate.id), [],
    '自动收编重复候选不计入静音习惯')

  // 即使后续又出现一条同实体 object_key 的 inferred 候选，handoffPool 也直接过滤掉，只保留不同实体的候选
  await h.exec((db) => {
    const isoNow = clock.toISOString()
    db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_dup_late', 'sensor:team-feed:late-99', '结账流程重复提醒', 'you', 'you', 'inferred', 'any', 'open', '待处理', 'dig-late', ?, ?)`)
      .run(isoNow, isoNow)
    db.prepare('INSERT INTO loop_objects (loop_id, object_key) VALUES (?, ?)').run('loop_dup_late', 'workitem:checkout-99')
  })
  const poolCandidateIds = await h.exec((db) => handoffPool(db, clock).candidates.map(({ id }) => id))
  assert.ok(!poolCandidateIds.includes('loop_dup_late'))
  assert.ok(poolCandidateIds.includes(otherCandidate.id))

  // 本轮 progress 刚完结的 explicit loop（state 已不再 open）携带相同实体 key 时，finishHandoffTurn 同样压制对应 inferred 候选
  await h.run(h.attention.capture({ title: '手工核对本周报表', objects: ['workitem:report-88'] }, clock))
  await h.exec((db) => {
    const isoNow = clock.toISOString()
    db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_progress_dup', 'sensor:team-feed:report-88', '报表候选重复项', 'you', 'you', 'inferred', 'any', 'open', '待核对报表', 'dig-report-88', ?, ?)`)
      .run(isoNow, isoNow)
    db.prepare('INSERT INTO loop_objects (loop_id, object_key) VALUES (?, ?)').run('loop_progress_dup', 'workitem:report-88')
  })
  clock = at(10, 10, 10)
  assert.equal((await ask(h, '完结另一项')).content, replyText)
  await delay(80)
  assert.deepEqual((await audit(h)).map(({ loopId }) => loopId), [otherCandidate.id],
    '同实体候选被本轮 progress 精确重合规则直接压制，不再弹 P.S.')
  // 当轮 progress 压制不永久隐藏该候选；F-02 已关闭（非 open），后续无 progress 时 handoffPool 仍保留该 open 候选
  const afterClosePool = await h.exec((db) => handoffPool(db, clock).candidates.map(({ id }) => id))
  assert.ok(afterClosePool.includes('loop_progress_dup'), 'handoffPool 仅按 open loop 去重，progress 压制仅限当轮')
})

test('patrolDue 硬截止期预约投递不受 SKIP 否决，即使 phrase 返回 SKIP 仍按模板发出提醒', async (t) => {
  const clock = at(10, 15, 30)
  const h = await createAttentionHarness(t, '', { clock: () => clock, withoutInference: true })
  const { loop } = await h.run(h.attention.capture({ title: '版本封版前回归验收', court: 'you' }, at(10, 9)))
  await h.exec((db) => {
    upsertWorldFact(db, {
      factKey: 'release-freeze-hard', impact: 'global', summary: '17:00 正式封版',
      deadlineAt: iso(10, 17), expiresAt: iso(10, 19),
    }, at(10, 9))
  })
  h.attention.bindBrain({
    activeTurns: () => 0,
    patrol: async () => ({ text: JSON.stringify({ loopId: loop.id, reason: '封版硬死线临近' }), tokens: 5 }),
    phrase: async ({ instructions }) => {
      assert.doesNotMatch(instructions, /\bSKIP\b/u, 'patrolDue 不向 phrase model 开放 SKIP 否决权')
      return { text: '「SKIP」：12/10 15:30 刚核过，无需提醒', tokens: 5 }
    },
  })
  const touchId = await h.run(h.attention.patrolDue(() => clock))
  assert.ok(touchId, '硬截止期提醒绝不能被 SKIP 静默吞掉')
  const [card] = await h.sql<{ content: string; posture: string }>(`SELECT messages.content, touches.posture
    FROM touches JOIN messages ON messages.id = json_extract(touches.meta_json, '$.messageId')
    WHERE touches.id = ?`, touchId)
  assert.equal(card?.posture, 'card')
  assert.match(card?.content ?? '', /版本封版前回归验收.*关联死线/u)
  assert.doesNotMatch(card?.content ?? '', /SKIP/iu)
})

test('上下文 SKIP 不永久压制新证据或次日提醒，且连续 wrap 轮次不会反复落盘重复 skip touch', async (t) => {
  let clock = at(10, 10)
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: () => replyText })
  bindJudge(h, new Map())
  await h.ingest([feed('待确认接口方案', '对方提了第一版接口建议', at(10, 9))], at(10, 9))
  await h.run(h.attention.triageDue(at(10, 9, 5)))
  const [candidate] = await h.sql<{ id: string }>("SELECT id FROM loops WHERE trust = 'inferred' AND title = '待确认接口方案'")
  assert.ok(candidate)

  let phraseCalls = 0
  h.attention.bindBrain({
    activeTurns: () => 0,
    phrase: async () => {
      phraseCalls++
      return { text: 'SKIP', tokens: 4 }
    },
  })

  // 第 1 轮（10:10）被上下文 SKIP
  assert.equal((await ask(h, '这一步到这里')).content, replyText)
  await waitFor(async () => (await h.sql(
    `SELECT id FROM touches WHERE loop_id = ? AND json_extract(meta_json, '$.skipped') IS 1`, candidate.id,
  ))[0])
  assert.equal(phraseCalls, 1)

  // 同修订版短期内被压制
  clock = at(10, 10, 15)
  assert.deepEqual(await h.exec((db) => handoffPool(db, clock).candidates.map(({ id }) => id)), [])

  // 新外部证据到来（含 level-2 `open` observation，即便 ask_digest 未变），修订版变化立即重新开放评估
  clock = at(10, 10, 20)
  await h.exec((db) => db.prepare(`INSERT INTO evidence (id, object_key, loop_id, probe, level, verdict, actor_is_self, summary, digest, observed_at)
    VALUES ('ev_open_obs', 'workitem:api-spec', ?, 'sensor_fact', 2, 'open', 0, '对方补充了鉴权变更说明', 'dig-open-obs', ?)`)
    .run(candidate.id, clock.toISOString()))
  assert.deepEqual(await h.exec((db) => handoffPool(db, clock).candidates.map(({ id }) => id)), [candidate.id],
    '新 level-2 open 观测证据到来后旧上下文 SKIP 立即失效')

  // 再次 SKIP 后，跨过次日逻辑日也不会被永久饿死
  assert.equal((await ask(h, '这一步到这里')).content, replyText)
  await waitFor(async () => (await h.sql(
    `SELECT id FROM touches WHERE loop_id = ? AND json_extract(meta_json, '$.skipped') IS 1`, candidate.id,
  )).length === 2 || undefined)
  clock = at(11, 10)
  assert.deepEqual(await h.exec((db) => handoffPool(db, clock).candidates.map(({ id }) => id)), [candidate.id],
    '跨天后上下文 SKIP 过期，候选重新可见')

  // 连续两轮 wrap 面对同一过夜风险：第 1 轮落 1 条 skip touch，第 2 轮直接过滤不再重复调用模型或落盘
  clock = at(11, 18, 10)
  const { loop: risk } = await h.run(h.attention.capture({ title: '明早截止的发布单', court: 'you', dueAt: iso(12, 9) }, at(11, 10)))
  // 先清除候选避免 wrap 同时选入候选
  await h.run(h.attention.updateLoop(candidate.id, { action: 'drop' }, clock))
  const callsBeforeWrap = phraseCalls
  assert.equal((await ask(h, '先看下进展')).content, replyText)
  await waitFor(async () => (await h.sql(
    `SELECT id FROM touches WHERE loop_id = ? AND json_extract(meta_json, '$.skipped') IS 1`, risk.id,
  ))[0])
  assert.equal(phraseCalls, callsBeforeWrap + 1)

  clock = at(11, 18, 20)
  assert.equal((await ask(h, '再确认一下')).content, replyText)
  await delay(80)
  assert.equal(phraseCalls, callsBeforeWrap + 1, '连续 wrap 轮次不对同一过夜风险重复调用 phrase')
  assert.equal((await h.sql(
    `SELECT id FROM touches WHERE loop_id = ? AND json_extract(meta_json, '$.skipped') IS 1`, risk.id,
  )).length, 1, '连续 wrap 轮次不重复落盘 skip touch')
})

test('capture 拒绝空标识符实体 key 且非 open（someday）explicit loop 绝不误收编 open 候选', async (t) => {
  const clock = at(10, 10)
  const h = await createAttentionHarness(t, '', { clock: () => clock, withoutInference: true })
  await h.exec((db) => {
    const isoNow = clock.toISOString()
    db.prepare(`INSERT INTO loops (id, source_key, source_url, title, court, close_by, trust, lane, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_empty_key_cand', 'sensor:team-feed:empty', 'https://example.test/unrelated', '不相关候选', 'you', 'you', 'inferred', 'any', 'open', '待看', 'd-empty', ?, ?)`)
      .run(isoNow, isoNow)
    db.prepare('INSERT INTO loop_objects (loop_id, object_key) VALUES (?, ?)').run('loop_empty_key_cand', 'workitem:')

    db.prepare(`INSERT INTO loops (id, source_key, source_url, title, court, close_by, trust, lane, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_someday_cand', 'sensor:team-feed:someday', 'https://example.test/someday-cand', '活跃待办候选', 'you', 'you', 'inferred', 'any', 'open', '待看', 'd-someday', ?, ?)`)
      .run(isoNow, isoNow)
    db.prepare('INSERT INTO loop_objects (loop_id, object_key) VALUES (?, ?)').run('loop_someday_cand', 'workitem:someday-1')
  })

  // 1) 空标识符 key `workitem:` 不应匹配、drop 或继承不相关候选的 URL
  const { loop: emptyCaptured } = await h.run(h.attention.capture({
    title: '新事项', court: 'me', objects: ['workitem:'],
  }, clock))
  assert.equal(emptyCaptured.sourceUrl, null)
  assert.deepEqual(emptyCaptured.objectKeys, [])
  assert.equal((await h.sql<{ state: string }>('SELECT state FROM loops WHERE id = ?', 'loop_empty_key_cand'))[0]?.state, 'open')

  // 2) 更新 state = 'someday' 的 explicit loop 绝不能吞掉同实体 key 的 open 候选
  const { loop: parked } = await h.run(h.attention.capture({ title: '以后再说的任务', court: 'you' }, clock))
  await h.run(h.attention.updateLoop(parked.id, { action: 'someday' }, clock))
  await h.run(h.attention.capture({ loopId: parked.id, title: '以后再说的任务（补充对象）', objects: ['workitem:someday-1'] }, clock))
  assert.equal((await h.sql<{ state: string }>('SELECT state FROM loops WHERE id = ?', 'loop_someday_cand'))[0]?.state, 'open',
    'someday explicit loop 绝不能收编 open 传感器候选')
})

test('归来异步 phrasing 候选 A 期间候选 B 反超且 A 返回 SKIP 时，不误清 return_pending_since 且下一轮正常送达 B', { timeout: 10_000 }, async (t) => {
  const clock = at(10, 13)
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  const resume = new Promise<void>((resolve) => { release = resolve })
  t.after(release)
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: () => replyText })
  await h.exec((db) => {
    const isoAt = at(10, 11).toISOString()
    db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, blocking, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_arrival_a', 'sensor:team-feed:a', '普通候选甲', 'you', 'you', 'inferred', 'work', 0, 'open', '甲件待确认', 'dig-a', ?, ?)`)
      .run(isoAt, isoAt)
    db.prepare('UPDATE proactive_presence SET return_pending_since = ? WHERE id = 1').run(clock.toISOString())
  })
  const calls: string[] = []
  h.attention.bindBrain({
    activeTurns: () => 0,
    phrase: async ({ prompt }) => {
      calls.push(prompt)
      if (prompt.includes('普通候选甲')) {
        enter()
        await resume
        return { text: 'SKIP', tokens: 4 }
      }
      const time = prompt.match(/观测时间=([^\n]+)/u)![1]!
      return { text: `上次看到是 ${time}，紧急候选乙卡着进度，要先看一下吗？`, tokens: 16 }
    },
  })

  const firstReply = await ask(h, '回到工作台')
  assert.equal(firstReply.content, replyText)
  await entered
  // 异步 phrasing A 期间，更高优先级的候选 B 到达并在 arrival 排序中反超 A
  await h.exec((db) => {
    const isoAt = at(10, 12).toISOString()
    db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, blocking, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_arrival_b', 'sensor:team-feed:b', '紧急候选乙', 'you', 'you', 'inferred', 'work', 1, 'open', '乙件阻塞上线', 'dig-b', ?, ?)`)
      .run(isoAt, isoAt)
  })
  release()
  await delay(80)

  // A 已过期且 B 尚未渲染，绝不能误清 return_pending_since
  assert.deepEqual(await h.sql('SELECT return_pending_since AS pending FROM proactive_presence WHERE id = 1'),
    [{ pending: clock.toISOString() }], '候选 B 反超后不得因为过时候选 A 的 SKIP 提前清空 return_pending_since')
  assert.deepEqual(await audit(h), [])

  // 下一轮普通对话仍能命中 arrival，顺利送达候选 B 并消费 return_pending_since
  const delivered = await askWithNote(h, '继续看今天的事')
  assert.match(delivered, /紧急候选乙/u)
  assert.deepEqual(await h.sql('SELECT return_pending_since AS pending FROM proactive_presence WHERE id = 1'), [{ pending: null }])
  assert.equal(calls.length, 2)
})

test('定时文件探针复核把摘要从传感器报告切换为探针结果时，旧 SKIP 冷却立即失效', async (t) => {
  let clock = at(10, 9)
  let fileReadable = true
  const h = await createAttentionHarness(t, '', {
    clock: () => clock,
    probes: {
      readFile: async (path) => {
        assert.equal(path, '/tmp/release-ready.txt')
        if (!fileReadable) throw new Error('temporary read failure')
        return 'STILL_PENDING'
      },
    },
    infer: () => replyText,
  })
  const { loop } = await h.run(h.attention.capture({
    title: '明早封版检查文件', court: 'you', dueAt: iso(11, 9),
    probe: { kind: 'file', args: { path: '/tmp/release-ready.txt', contains: 'READY' } },
  }, clock))
  // 传感器在 10:30 上报了更新的说明（比 09:00 探针观测更新）
  clock = at(10, 10, 30)
  await h.run(h.attention.ingestSignals([{
    objectKey: 'file:/tmp/release-ready.txt', probe: 'sensor_fact', level: 2, verdict: 'progressed',
    summary: '传感器提示文件尚未更新', actor: 'Alice', observedAt: clock.toISOString(),
  }], clock))
  // 18:10 进入 wrap，此时文件探针短暂不可读，phrasing 看到的是传感器摘要并返回 SKIP
  fileReadable = false
  clock = at(10, 18, 10)
  const seenPrompts: string[] = []
  h.attention.bindBrain({
    activeTurns: () => 0,
    phrase: async ({ prompt }) => {
      seenPrompts.push(prompt)
      if (prompt.includes('传感器提示文件尚未更新')) return { text: 'SKIP', tokens: 4 }
      const time = prompt.match(/观测时间=([^\n]+)/u)![1]!
      return { text: `刚核过（${time}），明早封版检查文件仍未出现 READY，今晚要先看一下这件吗？`, tokens: 18 }
    },
  })
  assert.equal((await ask(h, '先看下进展')).content, replyText)
  await waitFor(async () => (await h.sql(
    `SELECT id FROM touches WHERE loop_id = ? AND json_extract(meta_json, '$.skipped') IS 1`, loop.id,
  ))[0])
  assert.equal(seenPrompts.length, 1)
  assert.match(seenPrompts[0]!, /传感器提示文件尚未更新/u)

  // 18:12 未复核前仍受旧 SKIP 冷却压制
  clock = at(10, 18, 12)
  assert.equal(await h.exec((db) => {
    const pool = handoffPool(db, clock)
    const item = pool.inHand.find(({ id }) => id === loop.id)!
    return pool.recentlySkipped(item)
  }), true)

  // 18:21 退避窗结束后，定时探针复核恢复可读并读到与初始相同的未就绪状态（不新增通用 evidence 行，但切换为 bound probe 结果）
  fileReadable = true
  clock = at(10, 18, 21)
  await h.run(h.attention.verifyDue(clock))
  // 无论在探针缓存内（18:21）还是缓存过期后（18:23），旧 SKIP 冷却都已立即失效
  for (const checkAt of [at(10, 18, 21), at(10, 18, 23)]) {
    assert.equal(await h.exec((db) => {
      const pool = handoffPool(db, checkAt)
      const item = pool.inHand.find(({ id }) => id === loop.id)!
      return pool.recentlySkipped(item)
    }), false, 'bound probe 结果生效后旧 SKIP 冷却必须失效')
  }
  clock = at(10, 18, 23)
  const wrapNote = await askWithNote(h, '再确认下今晚收口')
  assert.match(wrapNote, /明早封版检查文件仍未出现 READY/u)
  assert.equal(seenPrompts.length, 2)
  assert.doesNotMatch(seenPrompts[1]!, /传感器提示文件尚未更新/u)
})

test('归来并发反超叠加全局态势 extra 时，局部发布 extra 不提前消费归来，下一轮送达 B 且不重复发 extra', { timeout: 10_000 }, async (t) => {
  const clock = at(10, 13)
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  const resume = new Promise<void>((resolve) => { release = resolve })
  t.after(release)
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: () => replyText })
  await h.exec((db) => {
    const isoAt = at(10, 11).toISOString()
    upsertWorldFact(db, todayFact, clock)
    db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, blocking, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_arrival_extra_a', 'sensor:team-feed:ea', '普通候选甲', 'you', 'you', 'inferred', 'work', 0, 'open', '甲件待确认', 'dig-ea', ?, ?)`)
      .run(isoAt, isoAt)
    db.prepare('UPDATE proactive_presence SET return_pending_since = ? WHERE id = 1').run(clock.toISOString())
  })
  h.attention.bindBrain({
    activeTurns: () => 0,
    phrase: async ({ prompt }) => {
      if (prompt.includes('普通候选甲')) {
        enter()
        await resume
        return { text: 'SKIP', tokens: 4 }
      }
      const time = prompt.match(/观测时间=([^\n]+)/u)![1]!
      return { text: `上次看到是 ${time}，紧急候选乙卡着上线，要先看一下吗？`, tokens: 16 }
    },
  })

  // 第 1 轮：异步 phrasing A 期间 B 反超且 A 返回 SKIP，仅先发布全局态势 extra
  const firstReply = await ask(h, '回到工作台')
  assert.equal(firstReply.content, replyText)
  await entered
  await h.exec((db) => {
    const isoAt = at(10, 12).toISOString()
    db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, blocking, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_arrival_extra_b', 'sensor:team-feed:eb', '紧急候选乙', 'you', 'you', 'inferred', 'work', 1, 'open', '乙件阻塞上线', 'dig-eb', ?, ?)`)
      .run(isoAt, isoAt)
  })
  release()
  const extraNote = await waitFor(async () => (await h.sql<{ content: string }>(`SELECT messages.content FROM touches
    JOIN messages ON messages.id = json_extract(meta_json, '$.messageId') WHERE touches.id = ?`, `handoff_reply_${firstReply.id}`))[0]?.content)
  assert.equal(extraNote, '今天的安排留意「今天 17:00 封版」。')
  // B 尚未结算，绝不能提前清理 return_pending_since
  assert.deepEqual(await h.sql('SELECT return_pending_since AS pending FROM proactive_presence WHERE id = 1'),
    [{ pending: clock.toISOString() }])

  // 第 2 轮普通对话：继续送达 B，不再重复发已发过的 extra，且全部结算后清理 return_pending_since
  const secondNote = await askWithNote(h, '继续聊今天的工作')
  assert.match(secondNote, /紧急候选乙卡着上线/u)
  assert.doesNotMatch(secondNote, /今天 17:00 封版/u, '已发布的 extra 绝不能在下一轮重复推送')
  assert.deepEqual(await h.sql('SELECT return_pending_since AS pending FROM proactive_presence WHERE id = 1'), [{ pending: null }])
})

test('当日首次上桌（firstAtDesk，无 return_pending_since）并发反超叠加 extra 时，下一轮仍送达 B 且后续不再重触发', { timeout: 10_000 }, async (t) => {
  const clock = at(10, 11)
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  const resume = new Promise<void>((resolve) => { release = resolve })
  t.after(release)
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: () => replyText })
  await h.exec((db) => {
    const isoAt = at(10, 9).toISOString()
    upsertWorldFact(db, todayFact, clock)
    db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, blocking, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_first_a', 'sensor:team-feed:fa', '早桌候选甲', 'you', 'you', 'inferred', 'work', 0, 'open', '甲件待确认', 'dig-fa', ?, ?)`)
      .run(isoAt, isoAt)
  })
  // 确认没有 return_pending_since，纯靠 firstAtDesk 触发 arrival
  assert.deepEqual(await h.sql('SELECT return_pending_since AS pending FROM proactive_presence WHERE id = 1'), [{ pending: null }])
  const phrasePrompts: string[] = []
  h.attention.bindBrain({
    activeTurns: () => 0,
    phrase: async ({ prompt }) => {
      phrasePrompts.push(prompt)
      if (prompt.includes('早桌候选甲')) {
        enter()
        await resume
        return { text: 'SKIP', tokens: 4 }
      }
      const time = prompt.match(/观测时间=([^\n]+)/u)![1]!
      return { text: `上次看到是 ${time}，早桌紧急乙阻塞发布，要先看一下吗？`, tokens: 16 }
    },
  })

  const firstReply = await ask(h, '早安开始工作')
  assert.equal(firstReply.content, replyText)
  await entered
  await h.exec((db) => {
    const isoAt = at(10, 10).toISOString()
    db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, blocking, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_first_b', 'sensor:team-feed:fb', '早桌紧急乙', 'you', 'you', 'inferred', 'work', 1, 'open', '乙件阻塞发布', 'dig-fb', ?, ?)`)
      .run(isoAt, isoAt)
  })
  release()
  const extraNote = await waitFor(async () => (await h.sql<{ content: string }>(`SELECT messages.content FROM touches
    JOIN messages ON messages.id = json_extract(meta_json, '$.messageId') WHERE touches.id = ?`, `handoff_reply_${firstReply.id}`))[0]?.content)
  assert.equal(extraNote, '今天的安排留意「今天 17:00 封版」。')

  // 第 2 轮已不是 firstAtDesk，仍须继续完成未结案的 arrival 送达 B，且不重复发 extra
  const secondNote = await askWithNote(h, '继续推进上午任务')
  assert.match(secondNote, /早桌紧急乙阻塞发布/u)
  assert.doesNotMatch(secondNote, /今天 17:00 封版/u)
  assert.equal(phrasePrompts.length, 2)

  // 第 3 轮普通对话：arrival 已结案，不再重复触发
  assert.equal((await ask(h, '再核对一条细节')).content, replyText)
  await delay(80)
  assert.equal(phrasePrompts.length, 2)
})

test('探针复核与传感器观测时间戳相同时，新鲜读与缓存读 skipRevision 一致，1 秒后不会误打破 SKIP 冷却', async (t) => {
  let clock = at(10, 18, 10)
  const h = await createAttentionHarness(t, '', {
    clock: () => clock,
    probes: { readFile: async () => 'STILL_PENDING' },
    infer: () => replyText,
  })
  const { loop } = await h.run(h.attention.capture({
    title: '同毫秒时间戳检查项', court: 'you', dueAt: iso(11, 9),
    probe: { kind: 'file', args: { path: '/tmp/tie-ts.txt', contains: 'READY' } },
  }, at(10, 9)))
  // 在 18:10:00 写入传感器报告，随后同毫秒 18:10:00 运行 wrap（触发新鲜探针复核，使 latest.observedAt === last_verified_at）
  await h.run(h.attention.ingestSignals([{
    objectKey: 'file:/tmp/tie-ts.txt', probe: 'sensor_fact', level: 2, verdict: 'progressed',
    summary: '传感器在同毫秒报告仍未就绪', actor: 'Alice', observedAt: clock.toISOString(),
  }], clock))
  let phraseCalls = 0
  h.attention.bindBrain({
    activeTurns: () => 0,
    phrase: async () => {
      phraseCalls++
      return { text: 'SKIP', tokens: 4 }
    },
  })

  assert.equal((await ask(h, '先看下进展')).content, replyText)
  const [skipTouch] = await waitFor(async () => {
    const rows = await h.sql<{ rev: string }>(`SELECT json_extract(meta_json, '$.skipRevision') AS rev
      FROM touches WHERE loop_id = ? AND json_extract(meta_json, '$.skipped') IS 1`, loop.id)
    return rows.length ? rows : undefined
  })
  assert.equal(phraseCalls, 1)

  // 1 秒后无任何新证据：缓存读计算出的 skipRevision 必须与新鲜读落盘值完全一致，且不再重复调用 phrase
  clock = new Date(+clock + 1_000)
  const cachedRev = await h.exec((db) => handoffSkipRevision(db, loop.id, clock))
  assert.equal(cachedRev, skipTouch!.rev, '同时间戳下新鲜读与缓存读的 skipRevision 必须一致')
  assert.equal(await h.exec((db) => {
    const pool = handoffPool(db, clock)
    return pool.recentlySkipped(pool.inHand.find(({ id }) => id === loop.id)!)
  }), true)

  assert.equal((await ask(h, '再确认一下')).content, replyText)
  await delay(80)
  assert.equal(phraseCalls, 1, '无新证据时 1 秒后不应再次触发 phrase')
})

test('无 extra 的首次上桌局部归来已发第一条提醒但仍有未结算新项时，写 pending 并在下一轮继续送达剩余项', { timeout: 10_000 }, async (t) => {
  const clock = at(10, 11)
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  const resume = new Promise<void>((resolve) => { release = resolve })
  t.after(release)
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: () => replyText })
  await returnLoop(h, '第一条回球', at(10, 9))
  const r2 = (await h.run(h.attention.capture({ title: '并发新到回球', court: 'them', blocking: true }, at(10, 9)))).loop
  assert.deepEqual(await h.sql('SELECT return_pending_since AS pending FROM proactive_presence WHERE id = 1'), [{ pending: null }])

  const seen: string[] = []
  h.attention.bindBrain({
    activeTurns: () => 0,
    phrase: async ({ prompt }) => {
      seen.push(prompt)
      const time = prompt.match(/观测时间=([^\n]+)/u)![1]!
      if (prompt.includes('第一条回球')) {
        enter()
        await resume
        return { text: `上次看到是 ${time}，第一条回球有结果了，要先看一下吗？`, tokens: 16 }
      }
      return { text: `上次看到是 ${time}，并发新到回球也回球了，要先看一下吗？`, tokens: 16 }
    },
  })

  const firstReply = await ask(h, '早安开始工作')
  assert.equal(firstReply.content, replyText)
  await entered
  // phrasing 第一条回球期间，第二条更高优回球到达，且无任何 extra
  await h.run(h.attention.ingestSignals([{
    objectKey: 'workitem:r2-concurrent', probe: 'sensor_fact', level: 2, verdict: 'progressed',
    summary: '对方刚补充了阻塞结论', actor: 'Alice', courtHint: 'you', observedAt: at(10, 10).toISOString(),
  }], at(10, 10)))
  await h.exec((db) => {
    db.prepare(`UPDATE loops SET court = 'you' WHERE id = ?`).run(r2.id)
    db.prepare(`INSERT INTO evidence (id, object_key, loop_id, probe, level, verdict, actor_is_self, summary, digest, observed_at)
      VALUES ('ev_r2_arr', 'workitem:r2-concurrent', ?, 'sensor_fact', 2, 'progressed', 0, '对方刚补充了阻塞结论', 'dig-r2', ?)`)
      .run(r2.id, at(10, 10).toISOString())
  })
  release()
  const firstNote = await waitFor(async () => (await h.sql<{ content: string }>(`SELECT messages.content FROM touches
    JOIN messages ON messages.id = json_extract(meta_json, '$.messageId') WHERE touches.id = ?`, `handoff_reply_${firstReply.id}`))[0]?.content)
  assert.match(firstNote, /第一条回球/u)
  assert.doesNotMatch(firstNote, /并发新到回球/u)
  assert.equal((await h.sql("SELECT id FROM touches WHERE id LIKE 'handoff_arrival_pending_%'")).length, 1,
    '无 extra 且未全量结算时必须写入 pending 占位')

  // 第 2 轮已不是 firstAtDesk，仍继续送达未结算的并发新到回球并结案
  const secondNote = await askWithNote(h, '继续上午工作')
  assert.match(secondNote, /并发新到回球/u)
  assert.equal(seen.length, 2)

  // 第 3 轮普通对话不再重复触发 arrival
  assert.equal((await ask(h, '再核对一下')).content, replyText)
  await delay(80)
  assert.equal(seen.length, 2)
})

test('存在 pending 归来但剩余候选在两轮间被关空时，立即结案 arrivalId 避免后续无关候选误触发旧归来', { timeout: 10_000 }, async (t) => {
  const clock = at(10, 11)
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  const resume = new Promise<void>((resolve) => { release = resolve })
  t.after(release)
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: () => replyText })
  await h.exec((db) => {
    const isoAt = at(10, 9).toISOString()
    db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, blocking, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_empty_a', 'sensor:team-feed:ema', '空结案候选甲', 'you', 'you', 'inferred', 'work', 0, 'open', '甲待看', 'dig-ema', ?, ?)`)
      .run(isoAt, isoAt)
  })
  let phraseCalls = 0
  h.attention.bindBrain({
    activeTurns: () => 0,
    phrase: async ({ prompt }) => {
      phraseCalls++
      if (prompt.includes('空结案候选甲')) {
        enter()
        await resume
        return { text: 'SKIP', tokens: 4 }
      }
      const time = prompt.match(/观测时间=([^\n]+)/u)![1]!
      return { text: `上次看到是 ${time}，后续新候选丙，要先看一下吗？`, tokens: 16 }
    },
  })

  // 第 1 轮：无 extra 并发反超，落盘 handoff_arrival_pending_*
  assert.equal((await ask(h, '早安')).content, replyText)
  await entered
  await h.exec((db) => {
    const isoAt = at(10, 10).toISOString()
    db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, blocking, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_empty_b', 'sensor:team-feed:emb', '空结案候选乙', 'you', 'you', 'inferred', 'work', 1, 'open', '乙待看', 'dig-emb', ?, ?)`)
      .run(isoAt, isoAt)
  })
  release()
  await waitFor(async () => (await h.sql("SELECT id FROM touches WHERE id LIKE 'handoff_arrival_pending_%'"))[0])

  // 两轮之间把候选甲乙都关空
  await h.exec((db) => db.exec("UPDATE loops SET state = 'dropped' WHERE id IN ('loop_empty_a', 'loop_empty_b')"))

  // 第 2 轮普通对话：无剩余待对齐项，应立即落盘最终 handoff_arrival_<day> 结案
  assert.equal((await ask(h, '先聊点别的')).content, replyText)
  await waitFor(async () => (await h.sql("SELECT id FROM touches WHERE id = 'handoff_arrival_2026-12-10'"))[0])

  // 之后新来一条毫不相干的候选丙，第 3 轮普通对话绝不能误触发旧归来
  await h.exec((db) => {
    const isoAt = at(10, 10, 30).toISOString()
    db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, blocking, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_empty_c', 'sensor:team-feed:emc', '后续无关候选丙', 'you', 'you', 'inferred', 'work', 1, 'open', '丙待看', 'dig-emc', ?, ?)`)
      .run(isoAt, isoAt)
  })
  assert.equal((await ask(h, '下午再确认一句')).content, replyText)
  await delay(80)
  assert.equal(phraseCalls, 1, '已结案的旧归来绝不能被后续新候选误触发')
  assert.deepEqual(await audit(h), [])
})

test('局部归来已发第一条全局态势后又新增第二条全局态势，下一轮按单条 fact 去重只发第二条不重发第一条', { timeout: 10_000 }, async (t) => {
  const clock = at(10, 13)
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  const resume = new Promise<void>((resolve) => { release = resolve })
  t.after(release)
  const h = await createAttentionHarness(t, '', { clock: () => clock, infer: () => replyText })
  await h.exec((db) => {
    const isoAt = at(10, 11).toISOString()
    upsertWorldFact(db, todayFact, clock)
    db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, blocking, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_fact_dedup_a', 'sensor:team-feed:fda', '态势去重候选甲', 'you', 'you', 'inferred', 'work', 0, 'open', '甲待看', 'dig-fda', ?, ?)`)
      .run(isoAt, isoAt)
    db.prepare('UPDATE proactive_presence SET return_pending_since = ? WHERE id = 1').run(clock.toISOString())
  })
  h.attention.bindBrain({
    activeTurns: () => 0,
    phrase: async ({ prompt }) => {
      if (prompt.includes('态势去重候选甲')) {
        enter()
        await resume
        return { text: 'SKIP', tokens: 4 }
      }
      const time = prompt.match(/观测时间=([^\n]+)/u)![1]!
      return { text: `上次看到是 ${time}，态势去重候选乙待确认，要先看一下吗？`, tokens: 16 }
    },
  })

  // 第 1 轮：局部发布第一条全局态势（今天 17:00 封版），B 尚未结算
  const firstReply = await ask(h, '回到工作台')
  assert.equal(firstReply.content, replyText)
  await entered
  await h.exec((db) => {
    const isoAt = at(10, 12).toISOString()
    db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, blocking, state, ask_line, ask_digest, created_at, updated_at)
      VALUES ('loop_fact_dedup_b', 'sensor:team-feed:fdb', '态势去重候选乙', 'you', 'you', 'inferred', 'work', 1, 'open', '乙阻塞', 'dig-fdb', ?, ?)`)
      .run(isoAt, isoAt)
  })
  release()
  const firstNote = await waitFor(async () => (await h.sql<{ content: string }>(`SELECT messages.content FROM touches
    JOIN messages ON messages.id = json_extract(meta_json, '$.messageId') WHERE touches.id = ?`, `handoff_reply_${firstReply.id}`))[0]?.content)
  assert.equal(firstNote, '今天的安排留意「今天 17:00 封版」。')

  // 两轮之间新增第二条全局态势（今天 18:00 停机维护）
  await h.exec((db) => upsertWorldFact(db, {
    factKey: 'today-maint', impact: 'global', summary: '今天 18:00 停机维护',
    deadlineAt: iso(10, 18), expiresAt: iso(10, 20),
  }, clock))

  // 第 2 轮：送达候选乙 + 仅附加新增的第二条态势，绝不把已发过的第一条态势顺带重发
  const secondNote = await askWithNote(h, '继续看今天的事')
  assert.match(secondNote, /态势去重候选乙/u)
  assert.match(secondNote, /今天的安排留意「今天 18:00 停机维护」。/u)
  assert.doesNotMatch(secondNote, /今天 17:00 封版/u, '已发过的第一条全局态势绝不能因新增第二条态势而重发')
  assert.deepEqual(await h.sql('SELECT return_pending_since AS pending FROM proactive_presence WHERE id = 1'), [{ pending: null }])
})
