import assert from 'node:assert/strict'
import { rollbackV15ToV14Sql, rollbackV16ToV15Sql, rollbackV17ToV16Sql, rollbackV18ToV17Sql, rollbackV19ToV18Sql, rollbackV20ToV19Sql, rollbackV21ToV20Sql, rollbackV23ToV21Sql } from '../src/platform/schema.js'
import { legacySchemaFixtureSql } from './fixtures/schema-v24.js'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { ClientRequestId, EventSeq, ScheduleList, ScheduleRule, ValidationError, type Bootstrap, type MessageId, type MessagePage, type MessageResult, type Schedule, type Thread } from '@damiao/contracts'
import { Effect, Layer, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { BrainInference } from '../src/contexts/brain/domain.js'
import { toValidPiSessionId } from '../src/contexts/brain/infra.js'
import { dueScheduleSlot, exactScheduleInstant, nextScheduleFire } from '../src/contexts/schedules/clock.js'
import { isTransientNetworkError, makeSchedules, Schedules, type ScheduleQueryResult, type ScheduleServiceOptions } from '../src/contexts/schedules/infra.js'
import { noScheduledReply } from '../src/contexts/schedules/query.js'
import { startDaemon } from '../src/edge/server.js'
import { offlineHerdr } from './fixtures/offline-herdr.js'
import { CommandRunner } from '../src/platform/command-runner.js'
import { DaemonConfig } from '../src/platform/config.js'
import { SCHEMA_VERSION, SqliteStore } from '../src/platform/sqlite-store.js'

const command = (expectedVersion = 0) => ({ clientRequestId: ClientRequestId.make(randomUUID()), expectedVersion })
const ms = Date.parse

const managementRequests = [
  ['把周报提醒暂停一下', 'pause'], ['把那个提醒恢复', 'resume'], ['周报提醒先暂停吧', 'pause'],
  ['周报提醒改到十点', 'update'], ['帮我把周报提醒取消掉', 'cancel'],
] as const

function reminder(originMessageId: MessageId, at: string) {
  return { ...command(), originMessageId, kind: 'reminder', title: '交周报', messageText: '提交本周周报', timezone: 'Asia/Shanghai', rule: { kind: 'once', at } } as const
}

function deferred<Value>() {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((done) => { resolve = done })
  return { promise, resolve }
}

async function eventually<Result>(load: () => Result | Promise<Result>, ready: (result: Result) => boolean) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const result = await load()
    if (ready(result)) return result
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail('Timed out waiting for schedule state')
}

async function fixture(context: TestContext, startAt = '2026-11-25T00:00:00Z') {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'damiao-schedule-')))
  const home = join(directory, 'pi-home')
  let time = ms(startAt)
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  const originalEnvironment = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR }
  process.env.HOME = home
  process.env.PI_CODING_AGENT_DIR = home
  context.after(async () => {
    try { await daemon?.stop() } finally {
      for (const [key, value] of Object.entries(originalEnvironment)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(directory, { recursive: true, force: true })
    }
  })
  const clock = { now: () => time, intervalMs: 1_000_000_000 }
  async function start(infer?: BrainInference['Service']['infer'], timeoutMs = 1000,
    retryOptions: Pick<ScheduleServiceOptions, 'retryDelaysMs' | 'sleep'> = {}) {
    const previous = process.env.DAMIAO_DIR
    process.env.DAMIAO_DIR = directory
    try {
      daemon = await startDaemon({
        herdrGateway: offlineHerdr,
        port: 0, inference: infer ? Layer.succeed(BrainInference, { infer }) : undefined,
        commandRunner: Layer.succeed(CommandRunner, { run: () => Effect.die('No real external calls') }),
        connectors: { autoPoll: false }, scheduleClock: { ...clock, timeoutMs, ...retryOptions },
      })
    } finally {
      if (previous === undefined) delete process.env.DAMIAO_DIR
      else process.env.DAMIAO_DIR = previous
    }
    const active = daemon
    const { token } = await active.runtime.runPromise(DaemonConfig)
    const store = await active.runtime.runPromise(SqliteStore)
    const schedules = await active.runtime.runPromise(Schedules)
    const address = active.server.address()
    assert.ok(address && typeof address === 'object')
    const url = `http://127.0.0.1:${address.port}/v1`
    async function api<Result>(route: string, status = 200, body?: object, method?: string): Promise<Result> {
      const response = await fetch(url + route, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(3000), ...(body && { method: method ?? 'POST', body: JSON.stringify(body) }) })
      const data = await response.json() as Result
      assert.equal(response.status, status, JSON.stringify(data))
      return data
    }
    return {
      store, schedules, api, url, token, stop: active.stop,
      list: async () => Schema.decodeUnknownSync(ScheduleList)(await api('/schedules')).items,
      chat: (content: string) => api<MessageResult>('/messages', 201, { ...command(), content }),
      messages: async () => (await api<Bootstrap>('/bootstrap?limit=100')).messages,
    }
  }
  return { directory, clock, start, set: (value: string) => { time = ms(value) } }
}

test('calendar is tied to the creation zone across midnight, DST gaps and folds, and system TZ changes', () => {
  const daily = { kind: 'daily', time: '02:30' } as const
  assert.equal(nextScheduleFire(daily, 'America/New_York', ms('2026-03-08T05:30Z')), '2026-03-08T07:00:00.000Z')
  assert.equal(nextScheduleFire(daily, 'Australia/Lord_Howe', ms('2026-10-03T08:30Z')), '2026-10-03T15:30:00.000Z')
  const repeat = { kind: 'daily', time: '01:30' } as const
  assert.equal(nextScheduleFire(repeat, 'America/New_York', ms('2026-11-01T04:30Z')), '2026-11-01T05:30:00.000Z')
  assert.equal(nextScheduleFire(repeat, 'America/New_York', ms('2026-11-01T05:30Z')), '2026-11-02T06:30:00.000Z')
  const before = process.env.TZ
  try {
    for (const systemZone of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
      process.env.TZ = systemZone
      assert.equal(nextScheduleFire({ kind: 'weekdays', time: '00:15' }, 'Asia/Shanghai', ms('2026-11-27T16:00Z')), '2026-11-29T16:15:00.000Z')
      assert.equal(nextScheduleFire({ kind: 'weekly', time: '09:00', weekday: 1 }, 'Asia/Shanghai', ms('2026-11-30T01:00Z')), '2026-12-07T01:00:00.000Z')
    }
  } finally {
    if (before === undefined) delete process.env.TZ
    else process.env.TZ = before
  }
  for (const invalid of ['2026-02-30T09:00Z', '2026-11-26T09:00', '2026-11-26T24:00Z', '2026-11-26T09:00-00:00', 'NaN']) {
    assert.throws(() => exactScheduleInstant(invalid))
  }
  assert.equal(exactScheduleInstant('2026-11-26T09:00:00.1+08:00'), '2026-11-26T01:00:00.100Z')
  assert.throws(() => nextScheduleFire(daily, 'Not/A/Timezone', Date.now()))
  assert.deepEqual(dueScheduleSlot({ kind: 'daily', time: '09:00' }, 'Asia/Shanghai', '2026-11-25T01:00:00.000Z', ms('2026-11-28T02:00Z'), 2000), {
    scheduledAt: '2026-11-28T01:00:00.000Z', nextFireAt: '2026-11-29T01:00:00.000Z', missedCount: 4,
  })
})

const biweekly = { kind: 'weekly', weekday: 4, time: '10:00', intervalWeeks: 2, anchorDate: '2026-11-26' } as const

test('weekly cycle validates local anchors and preserves local phase across year, DST and UTC week boundaries', () => {
  const decode = Schema.decodeUnknownSync(ScheduleRule)
  for (const patch of [{ intervalWeeks: 0 }, { intervalWeeks: 2.5 }, { intervalWeeks: 13 }, { anchorDate: undefined },
    { anchorDate: '2026-02-29' }, { anchorDate: '0000-11-26' }, { anchorDate: '2026-11-26T00:00Z' }]) {
    assert.throws(() => decode({ ...biweekly, ...patch }))
  }
  const legacy = { kind: 'weekly', weekday: 4, time: '10:00' } as const
  assert.deepEqual(decode(legacy), legacy)
  assert.equal(nextScheduleFire(biweekly, 'Asia/Shanghai', ms('2026-11-26T01:59Z')), '2026-11-26T02:00:00.000Z')
  assert.equal(nextScheduleFire(biweekly, 'Asia/Shanghai', ms('2026-11-26T02:00Z')), '2026-12-10T02:00:00.000Z')
  assert.equal(nextScheduleFire(biweekly, 'Asia/Shanghai', ms('2026-12-31T02:00Z')), '2027-01-07T02:00:00.000Z')
  assert.equal(nextScheduleFire({ ...biweekly, intervalWeeks: 3 }, 'Asia/Shanghai', ms('2026-11-26T02:00Z')), '2026-12-17T02:00:00.000Z')
  assert.equal(nextScheduleFire({ ...biweekly, weekday: 1, time: '00:15' }, 'Asia/Shanghai', ms('2026-11-29T16:00Z')), '2026-12-06T16:15:00.000Z')
  const gap = { ...biweekly, weekday: 7, time: '02:30', anchorDate: '2026-03-08' } as const
  assert.equal(nextScheduleFire(gap, 'America/New_York', ms('2026-03-08T05:30Z')), '2026-03-08T07:00:00.000Z')
  assert.equal(nextScheduleFire(gap, 'America/New_York', ms('2026-03-08T07:00Z')), '2026-03-22T06:30:00.000Z')
  const fold = { ...gap, time: '01:30', anchorDate: '2026-11-01' } as const
  assert.equal(nextScheduleFire(fold, 'America/New_York', ms('2026-11-01T04:30Z')), '2026-11-01T05:30:00.000Z')
  assert.equal(nextScheduleFire(fold, 'America/New_York', ms('2026-11-01T05:30Z')), '2026-11-15T06:30:00.000Z')
  assert.deepEqual(dueScheduleSlot(biweekly, 'Asia/Shanghai', '2026-11-26T02:00:00.000Z', ms('2027-01-07T02:00Z'), 30_000), {
    scheduledAt: '2027-01-07T02:00:00.000Z', nextFireAt: '2027-01-21T02:00:00.000Z', missedCount: 3,
  })
})

test('sleep coalesces biweekly slots and resume skips every paused slot', async (context) => {
  const { start, set } = await fixture(context)
  const app = await start()
  const origin = (await app.chat('每两周提醒我提交周报')).message
  const reminderRow = await app.api<Schedule>('/schedules', 201, { ...reminder(origin.id, ''), rule: biweekly })
  set('2026-12-25T02:00Z')
  await app.schedules.tick()
  const [delivered] = await app.list()
  assert.equal(delivered?.runs.length, 1)
  assert.equal(delivered?.runs[0]?.scheduledAt, '2026-12-24T02:00:00.000Z')
  assert.equal(delivered?.runs[0]?.missedCount, 3)
  assert.match((await app.messages()).at(-1)!.content, /已错过 3 次，仅补最近一次/)
  const paused = await app.api<Schedule>(`/schedules/${reminderRow.id}/pause`, 200, command(delivered!.version))
  set('2027-02-01T02:00Z')
  await app.schedules.tick()
  const resumed = await app.api<Schedule>(`/schedules/${reminderRow.id}/resume`, 200, command(paused.version))
  assert.equal(resumed.nextFireAt, '2027-02-04T02:00:00.000Z')
  assert.equal(resumed.runs.length, 1)
})

test('upgrading a v9 database preserves an existing weekly row and its next fire time', async (context) => {
  const { directory, start, set } = await fixture(context)
  const app = await start()
  const origin = (await app.chat('每周四上午十点提醒我')).message
  const legacyRule = { kind: 'weekly', weekday: 4, time: '10:00' }
  const before = await app.api<Schedule>('/schedules', 201, { ...reminder(origin.id, ''), rule: legacyRule })
  await app.stop()
  const db = new Database(join(directory, 'damiao.db'))
  try {
    db.exec(legacySchemaFixtureSql + rollbackV23ToV21Sql)
    db.exec(rollbackV21ToV20Sql)
    db.exec(rollbackV20ToV19Sql)
    db.exec(rollbackV19ToV18Sql)
    db.exec(rollbackV18ToV17Sql)
    db.exec(rollbackV17ToV16Sql)
    db.exec(rollbackV16ToV15Sql)
    db.exec(rollbackV15ToV14Sql)
    db.exec('DROP TABLE touches; DROP TABLE evidence; DROP TABLE loop_objects; DROP TABLE habits; DROP TABLE loops; DROP TABLE proactive_token_usage; ALTER TABLE proactive_facts DROP COLUMN channel; ALTER TABLE proactive_presence DROP COLUMN return_pending_since; ALTER TABLE proactive_deferred DROP COLUMN reviewed_at; ALTER TABLE schedules DROP COLUMN query_scope_json; PRAGMA user_version=9;')
  } finally { db.close() }
  const reopened = await start()
  assert.deepEqual(await reopened.list(), [before])
  set(before.nextFireAt!)
  await reopened.schedules.tick()
  const [delivered] = await reopened.list()
  assert.equal(delivered?.nextFireAt, '2026-12-03T02:00:00.000Z')
  assert.equal(delivered?.runs[0]?.status, 'delivered')
})

test('reminders ignore proactive controls, route to open or closed origins, catch up once and survive rollback/restart', { timeout: 10_000 }, async (context) => {
  const { directory, start, clock, set } = await fixture(context)
  await writeFile(join(directory, 'proactivity-config.json'), '{"dailyTokenBudget":0}')
  let calls = 0
  const infer: BrainInference['Service']['infer'] = () => Effect.sync(() => { calls += 1; return '收到' })
  const app = await start(infer)
  await app.api('/proactive/preferences', 200, { muted: true, dailyMessages: 0 }, 'PUT')
  const thread = await app.api<Thread>('/threads', 201, { ...command(), title: '原旁聊' })
  const origin = await app.api<MessageResult>(`/threads/${thread.id}/messages`, 201, { ...command(thread.version), content: '请提醒我交周报' })
  const main = await app.chat('提醒我复核账单')
  await eventually(() => Effect.runPromise(app.store.read((db) => db.prepare("SELECT count(*) FROM messages WHERE role = 'assistant'").pluck().get())), (count) => count === 2)
  const before = calls
  const first = await app.api<Schedule>('/schedules', 201, reminder(origin.message.id, '2026-11-25T09:00+08:00'))
  const recurring = await app.api<Schedule>('/schedules', 201, { ...reminder(main.message.id, ''), rule: { kind: 'daily', time: '09:00' } })
  const next = await app.api<Schedule>('/schedules', 201, reminder(origin.message.id, '2026-11-25T10:00+08:00'))
  const twin = makeSchedules(app.store, clock)
  set('2026-11-25T01:00Z')
  await Promise.all([app.schedules.tick(), twin.tick()])
  const openRun = (await app.list()).find(({ id }) => id === first.id)!.runs[0]!
  assert.equal(openRun.deliveredThreadId, thread.id)
  assert.equal(openRun.missedCount, 0)
  const threadVersion = await Effect.runPromise(app.store.read((db) => db.prepare('SELECT version FROM threads WHERE id = ?').pluck().get(thread.id))) as number
  await app.api(`/threads/${thread.id}/close`, 200, command(threadVersion))
  await app.stop()
  set('2027-02-25T02:00:00Z')
  const reopened = await start(infer)
  const records = await reopened.list()
  const once = records.find(({ id }) => id === next.id)!
  const cycle = records.find(({ id }) => id === recurring.id)!
  assert.equal(once.status, 'completed')
  assert.equal(once.runs[0]?.deliveredThreadId, null)
  assert.equal(once.runs[0]?.missedCount, 1)
  const messages = await reopened.messages()
  const fallback = messages.find(({ id }) => id === once.runs[0]?.deliveredMessageId)!
  assert.match(fallback.content, /原定 11-25 10:00，已错过/)
  assert.ok(fallback.refs.some((ref) => ref && typeof ref === 'object' && 'messageId' in ref && ref.messageId === origin.message.id))
  assert.ok(!fallback.refs.some((ref) => ref && typeof ref === 'object' && 'kind' in ref && ref.kind === 'quote'))
  assert.ok(fallback.refs.some((ref) => ref && typeof ref === 'object' && 'kind' in ref && ref.kind === 'schedule' && 'title' in ref && ref.title === once.title))
  assert.ok(fallback.refs.some((ref) => ref && typeof ref === 'object' && 'threadId' in ref && ref.threadId === thread.id))
  assert.equal(cycle.runs.length, 2)
  assert.equal(cycle.nextFireAt, '2027-02-26T01:00:00.000Z')
  assert.match(messages.find(({ id }) => id === cycle.runs[0]?.deliveredMessageId)!.content, /已错过 92 次，仅补最近一次/)
  set('2026-11-25T01:00Z')
  await reopened.schedules.tick()
  assert.equal((await reopened.list()).find(({ id }) => id === recurring.id)!.runs.length, 2)
  assert.equal((await reopened.messages()).length, messages.length)
  assert.equal(calls, before)
})

test('schedule API validates and dedupes writes, exposes SSE, and pause/resume/cancel wins in transaction order', { timeout: 10_000 }, async (context) => {
  const { start, set, clock } = await fixture(context)
  const app = await start()
  const origin = (await app.chat('每天九点提醒我交周报')).message
  const input = { ...reminder(origin.id, ''), rule: { kind: 'daily', time: '09:00' } }
  const { maxSeq } = await Effect.runPromise(app.store.eventBounds)
  const events = await fetch(`${app.url}/events/stream?after=${maxSeq}`, { headers: { Authorization: `Bearer ${app.token}` }, signal: AbortSignal.timeout(2500) })
  assert.equal(events.status, 200)
  assert.match(events.headers.get('Content-Type')!, /text\/event-stream/)
  const reader = events.body!.getReader()
  context.after(() => reader.cancel().catch(() => undefined))
  const row = await app.api<Schedule>('/schedules', 201, input)
  assert.equal((await app.api<Schedule>('/schedules', 201, input)).id, row.id)
  let output = ''
  while (!output.includes('schedule.updated')) {
    const chunk = await reader.read()
    assert.ok(!chunk.done)
    output += new TextDecoder().decode(chunk.value)
  }
  await reader.cancel()
  assert.match(output, new RegExp(row.id))
  await app.api('/schedules', 409, { ...input, title: 'changed' })
  await app.api('/schedules', 400, { ...input, ...command(), timezone: 'Bogus/Zone' })
  await app.api('/schedules', 400, { ...input, ...command(), rule: { kind: 'cron', cron: '0 9 * * *' } })
  await app.api('/schedules', 400, { ...input, ...command(), rule: { kind: 'daily', time: '09:00', cron: '0 9 * * *' } })
  await app.api('/schedules', 400, { ...input, ...command(), messageText: ' ' })
  await app.api('/schedules', 400, { ...input, ...command(), title: ' ' })
  await app.api('/schedules', 400, { ...input, ...command(), kind: 'readonly_query', messageText: undefined, queryPrompt: ' ' })
  await app.api('/schedules', 400, { ...input, ...command(), rule: { ...biweekly, anchorDate: undefined } })
  await app.api('/schedules', 400, { ...input, ...command(), originMessageId: 'made-up' })
  await app.api(`/schedules/${row.id}`, 400, { ...command(row.version), timezone: 'UTC' }, 'PATCH')
  set('2026-11-25T01:00Z')
  const pause = Effect.runPromise(app.schedules.change(row.id, 'pause', command(row.version)))
  await makeSchedules(app.store, clock).tick()
  const paused = await pause
  assert.equal(paused.status, 'paused')
  assert.equal((await app.list())[0]?.runs.length, 0)
  set('2026-11-28T01:01Z')
  const resumed = await app.api<Schedule>(`/schedules/${row.id}/resume`, 200, command(paused.version))
  assert.equal(resumed.nextFireAt, '2026-11-29T01:00:00.000Z')
  const updated = await app.api<Schedule>(`/schedules/${row.id}`, 200, { ...command(resumed.version), messageText: '更新后的周报' }, 'PATCH')
  set('2026-11-29T01:00Z')
  await app.schedules.tick()
  await app.api(`/schedules/${row.id}/cancel`, 409, command(updated.version))
  const delivered = (await app.list())[0]!
  await app.api(`/schedules/${row.id}/cancel`, 200, command(delivered.version))
  set('2026-11-30T01:00Z')
  await app.schedules.tick()
  assert.match((await app.messages()).at(-1)!.content, /更新后的周报/)
  assert.equal((await app.list())[0]?.runs.length, 1)
  assert.ok((await Effect.runPromise(app.store.eventsAfter(EventSeq.make(0)))).some(({ type }) => type === 'message.created'))
})

test('foreground schedule is always available, persists a reminder once and catches up Pi JSONL by message ID', { timeout: 10_000 }, async (context) => {
  const { directory, start, set } = await fixture(context)
  const sessionDir = join(directory, 'sessions')
  await mkdir(sessionDir)
  const session = SessionManager.create(directory, sessionDir, { id: toValidPiSessionId(null) })
  session.appendMessage({ role: 'assistant', content: [{ type: 'text', text: '已打开会话' }], timestamp: Date.now() } as never)
  let calls = 0
  const app = await start((request) => Effect.promise(async () => {
    calls += 1
    const tool = request.tools.find(({ name }) => name === 'schedule')
    const input = { action: 'create', kind: 'reminder', title: '周报', messageText: '交周报', timezone: 'Asia/Shanghai', rule: { kind: 'once', at: '2026-11-25T01:00Z' } }
    assert.ok(tool)
    if (request.context.message.content === '你好') return '你好'
    const receipt = await tool.execute(input)
    assert.deepEqual(await tool.execute(input), receipt)
    await assert.rejects(tool.execute({ ...input, title: '重复调用但改写了标题' }), /clientRequestId/)
    return '已约定纯提醒，Asia/Shanghai，2026-11-25 09:00，交周报。'
  }))
  await app.chat('你好')
  const { message: origin } = await app.chat('今天九点提醒我交周报')
  await eventually(app.messages, (messages) => messages.length === 4)
  const [row] = await app.list()
  assert.ok(row)
  const page = await app.api<MessagePage>('/messages', 200)
  const actionReceipts = page.actionReceipts?.filter(({ originMessageId }) => originMessageId === origin.id)
  assert.equal(actionReceipts?.length, 1)
  assert.equal(actionReceipts?.[0]?.actionKind, 'schedule_created')
  assert.equal(actionReceipts?.[0]?.entityId, row.id)
  set('2026-11-25T01:00Z')
  await app.schedules.tick()
  const [finished] = await app.list()
  const id = finished?.runs[0]?.deliveredMessageId
  assert.ok(id)
  const entries = () => SessionManager.open(session.getSessionFile()!, sessionDir, directory).getEntries()
  await eventually(entries, (all) => all.some((entry) => entry.type === 'custom_message' && entry.customType === `schedule:${id}`))
  await app.stop()
  const reopened = await start()
  await reopened.schedules.tick()
  assert.equal(entries().filter((entry) => entry.type === 'custom_message' && entry.customType === `schedule:${id}`).length, 1)
  assert.equal(calls, 2)
})

test('Chinese foreground requests persist create, pause, resume, update and cancel through schedule', { timeout: 10_000 }, async (context) => {
  const { start } = await fixture(context)
  let id = ''
  const app = await start((request) => Effect.promise(async () => {
    const text = request.context.message.content
    const tool = request.tools.find(({ name }) => name === 'schedule')
    assert.ok(tool, text)
    if (text.startsWith('提醒我')) {
      const created = await tool.execute({ action: 'create', kind: 'reminder', title: '周报提醒', messageText: '交周报', timezone: 'Asia/Shanghai',
        rule: { kind: 'once', at: '2026-11-26T01:00Z' } }) as Pick<Schedule, 'id'>
      id = created.id
      return '已约定'
    }
    const action = managementRequests.find(([content]) => content === text)?.[1]
    assert.ok(action)
    await tool.execute(action === 'update' ? { action, id, patch: { rule: { kind: 'once', at: '2026-11-26T02:00Z' } } } : { action, id })
    return '已处理'
  }))
  const ask = async (text: string) => {
    const count = (await app.messages()).length
    await app.chat(text)
    await eventually(app.messages, (messages) => messages.length === count + 2)
    return (await app.list())[0]!
  }
  assert.equal((await ask('提醒我交周报。明天九点。')).status, 'active')
  assert.equal((await ask('把周报提醒暂停一下')).status, 'paused')
  assert.equal((await ask('把那个提醒恢复')).status, 'active')
  assert.equal((await ask('周报提醒改到十点')).nextFireAt, '2026-11-26T02:00:00.000Z')
  assert.equal((await ask('周报提醒先暂停吧')).status, 'paused')
  assert.equal((await ask('帮我把周报提醒取消掉')).status, 'cancelled')
})

test('default grace absorbs a 30-second delay and can be overridden without delay in the test', async (context) => {
  const { start, set, clock } = await fixture(context)
  const app = await start()
  const origin = (await app.chat('提醒我交周报')).message
  const first = await app.api<Schedule>('/schedules', 201, reminder(origin.id, '2026-11-25T01:00Z'))
  const second = await app.api<Schedule>('/schedules', 201, reminder(origin.id, '2026-11-25T01:01Z'))
  set('2026-11-25T01:00:30Z')
  await app.schedules.tick()
  assert.equal((await Effect.runPromise(app.schedules.get(first.id))).runs[0]?.missedCount, 0)
  set('2026-11-25T01:01:03Z')
  await makeSchedules(app.store, { ...clock, deliveryGraceMs: 2000 }).tick()
  assert.equal((await Effect.runPromise(app.schedules.get(second.id))).runs[0]?.missedCount, 1)
  assert.match((await app.messages()).at(-1)!.content, /原定 09:01，已错过/)
})

test('scheduled queries load standing memory according to their originating thread', { timeout: 10_000 }, async (context) => {
  const { directory, start, set } = await fixture(context)
  await mkdir(join(directory, 'memory'))
  await writeFile(join(directory, 'memory/FOCUS.md'), '## 在跟的事\n### [F-01] 合同确认\n- 在等谁：用户\n## 已关闭\n')
  const instructionsByThread = new Map<string | null, string>()
  const app = await start((request) => Effect.sync(() => {
    if (request.scheduledQuery) {
      instructionsByThread.set(request.context.message.threadId, request.scheduledQuery.instructions)
      return '查询完成。'
    }
    return '收到。'
  }))
  const thread = await app.api<Thread>('/threads', 201, { ...command(), title: '独立查询' })
  const side = await app.api<MessageResult>(`/threads/${thread.id}/messages`, 201, { ...command(thread.version), content: '定时查状态' })
  const main = await app.chat('定时查状态')
  const at = '2026-11-25T01:00:00.000Z'
  for (const { message } of [side, main]) {
    await app.api<Schedule>('/schedules', 201, {
      ...command(), originMessageId: message.id, kind: 'readonly_query', title: '查询状态', queryPrompt: '汇报状态',
      timezone: 'UTC', rule: { kind: 'once', at }, reportMode: 'always',
    })
  }
  set(at)
  await eventually(async () => {
    await app.schedules.tick()
    return app.list()
  }, (schedules) => schedules.length === 2 && schedules.every(({ runs }) => runs[0]?.status === 'delivered'))
  const mainInstructions = instructionsByThread.get(null)!
  const sideInstructions = instructionsByThread.get(thread.id)!
  assert.match(mainInstructions, /## 待办、正在办与态势[\s\S]*合同确认/)
  assert.doesNotMatch(mainInstructions, /不要修改 Agent Home/)
  assert.doesNotMatch(sideInstructions, /## FOCUS\.md|合同确认/)
  assert.match(sideInstructions, /不要修改 Agent Home 的 `memory\/FOCUS\.md` 等常驻记忆文件。/)
})

test('a readonly_query schedule uses an enabled V2 MCP connector discovered on demand', { timeout: 10_000 }, async (context) => {
  const { directory, start, set } = await fixture(context)
  const mcpScript = fileURLToPath(new URL('./fixtures/mcp-stdio-fixture.mjs', import.meta.url))
  await writeFile(join(directory, 'mcp.json'), JSON.stringify({
    mcpServers: { schedule: { type: 'stdio', command: process.execPath, args: [mcpScript],
      env: { FIXTURE_TAG: 'scheduled-briefing' }, enabled: true } },
  }))
  const app = await start((request) => Effect.promise(async () => {
    if (!request.scheduledQuery) return '收到。'
    assert.deepEqual(request.tools.map(({ name }) => name), ['mcp_schedule__list_signals', 'asset'])
    const result = await request.tools[0]!.execute({})
    assert.match(JSON.stringify(result), /scheduled-briefing/)
    return '定时查询已收到连接器结果。'
  }), 5_000)
  const { message } = await app.chat('定时查询状态')
  await eventually(app.messages, (messages) => messages.some(({ content, role }) => role === 'assistant' && content === '收到。'))
  await app.api('/v2/connectors/mcp:schedule', 200, { enabled: true }, 'PATCH')
  const at = '2026-11-25T01:00:00Z'
  const schedule = await app.api<Schedule>('/schedules', 201, {
    ...command(), originMessageId: message.id, kind: 'readonly_query', title: '查询状态', queryPrompt: '汇报状态',
    timezone: 'UTC', rule: { kind: 'once', at },
  })
  set(at)
  await app.schedules.tick()
  await eventually(() => Effect.runPromise(app.schedules.get(schedule.id)), (row) => row.runs[0]?.status === 'delivered')
  assert.ok((await app.messages()).some(({ content }) => content.includes('定时查询已收到连接器结果。')))
})

test('foreground clarifications create a biweekly agent task without source syntax; v10 Handoff runs after restart', { timeout: 10_000 }, async (context) => {
  const { directory, start, set } = await fixture(context)
  const prompt = '扫下个迭代 ticket，按 PM/BE 与 CI/CD 准备 Handoff 提问'
  const requestText = `从 2026 年 11 月 26 日起，隔周四北京时间 10 点${prompt}`
  const app = await start((request) => Effect.promise(async () => {
    const tool = request.tools.find(({ name }) => name === 'schedule')
    assert.ok(tool)
    if (request.context.message.content === requestText) return '从 11 月 26 日开始，隔周四北京时间 10 点，有变化才告知。确认创建吗？'
    assert.equal(request.context.message.content, '创建吧')
    assert.ok(request.context.history.some(({ content }) => content === requestText))
    await tool.execute({ action: 'create', kind: 'readonly_query', title: '隔周 Handoff', queryPrompt: prompt,
      timezone: 'Asia/Shanghai', rule: biweekly, reportMode: 'on_change' })
    return '已约定隔周四 10:00，Asia/Shanghai。'
  }))
  await app.chat(requestText)
  await eventually(app.messages, (messages) => messages.length === 2)
  const origin = (await app.chat('创建吧')).message
  await eventually(app.messages, (messages) => messages.length === 4)
  const [created] = await app.list()
  assert.equal(created?.originMessageId, origin.id)
  assert.equal(created?.queryPrompt, prompt)
  assert.equal(created?.nextFireAt, '2026-11-26T02:00:00.000Z')
  const updatedPrompt = `${prompt}，按影响排序`
  const updated = await app.api<Schedule>(`/schedules/${created!.id}`, 200,
    { ...command(created!.version), queryPrompt: updatedPrompt }, 'PATCH')
  assert.equal(updated.queryPrompt, updatedPrompt)
  await app.stop()

  const sessionDir = join(directory, 'sessions')
  const session = SessionManager.create(directory, sessionDir, { id: toValidPiSessionId(null) })
  session.appendMessage({ role: 'assistant', content: [{ type: 'text', text: '已约定 Handoff' }], timestamp: Date.now() } as never)
  const legacyScope = JSON.stringify({ jiraProjects: ['DEMO'], repositories: { '/missing/old/repo': ['old-alias'] } })
  const db = new Database(join(directory, 'damiao.db'))
  try {
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION)
    db.prepare('UPDATE schedules SET query_scope_json = ?, last_state_json = ?, max_runs_or_budget = 1 WHERE id = ?')
      .run(legacyScope, '{"previous":"上次 Handoff"}', updated.id)
  } finally { db.close() }

  let runs = 0
  const reopened = await start((request) => Effect.sync(() => {
    runs += 1
    assert.equal(request.sessionMode, 'ephemeral')
    assert.equal(request.customToolsOnly, undefined)
    assert.equal(request.disableAllTools, undefined)
    assert.deepEqual(request.tools.map(({ name }) => name), ['asset'])
    assert.equal(request.context.message.content, updatedPrompt)
    assert.equal(request.context.history.length, 0)
    assert.match(request.context.quotedMessage?.content ?? '', runs === 1 ? /上次 Handoff/ : /本次 Handoff/)
    assert.match(request.scheduledQuery!.instructions, /\[NO_USER_REPLY\]/)
    assert.match(request.scheduledQuery!.instructions, runs === 1 ? /你是 Nova，/u : /你是 Atlas，/u)
    assert.doesNotMatch(request.scheduledQuery!.instructions, /\bDamiao\b/u)
    request.onUsage?.({ input: 80, output: 20, cacheRead: 0, cacheWrite: 0, total: 100, effective: 100 })
    return runs === 1 ? '本次 Handoff：请 PM 确认验收范围。' : noScheduledReply
  }))
  assert.deepEqual(await reopened.list(), [updated])
  await writeFile(join(directory, 'SOUL.md'), '---\nname: Nova\n---\n\n简短回复。\n')
  set(updated.nextFireAt!)
  await reopened.schedules.tick()
  const first = await eventually(() => Effect.runPromise(reopened.schedules.get(updated.id)), (row) => row.runs[0]?.status === 'delivered')
  assert.equal(first.nextFireAt, '2026-12-10T02:00:00.000Z')
  assert.equal(first.runs[0]?.tokensUsed, 100)
  const delivered = (await reopened.messages()).find(({ id }) => id === first.runs[0]?.deliveredMessageId)!
  assert.equal(delivered.content, '本次 Handoff：请 PM 确认验收范围。')
  assert.ok(!delivered.refs.some((ref) => ref && typeof ref === 'object' && 'kind' in ref && ref.kind === 'quote'))
  assert.ok(delivered.refs.some((ref) => ref && typeof ref === 'object' && 'kind' in ref && ref.kind === 'schedule' && 'title' in ref && ref.title === '隔周 Handoff'))
  assert.ok(delivered.refs.some((ref) => ref && typeof ref === 'object' && 'messageId' in ref && ref.messageId === origin.id))
  await reopened.schedules.tick()
  const entries = () => SessionManager.open(session.getSessionFile()!, sessionDir, directory).getEntries()
  const synced = await eventually(entries, (all) => all.some((entry) => entry.type === 'custom_message' && entry.customType === `schedule:${delivered.id}`))
  assert.ok(synced.some((entry) => entry.type === 'custom_message' && JSON.stringify(entry.content).includes(delivered.content)))

  const messageCount = (await reopened.messages()).length
  await writeFile(join(directory, 'SOUL.md'), '---\nname: Atlas\n---\n\n简短回复。\n')
  set(first.nextFireAt!)
  await reopened.schedules.tick()
  const second = await eventually(() => Effect.runPromise(reopened.schedules.get(updated.id)), (row) => row.runs[0]?.status === 'no_change')
  assert.equal(second.runs[0]?.deliveredMessageId, null)
  assert.equal(second.nextFireAt, '2026-12-24T02:00:00.000Z')
  assert.equal((await reopened.messages()).length, messageCount)
  assert.equal(runs, 2)
  assert.equal(await Effect.runPromise(reopened.store.read((conn) => conn.prepare('SELECT query_scope_json FROM schedules WHERE id = ?')
    .pluck().get(updated.id))), legacyScope)
})

test('an in-flight query holds no write lock, cannot publish after cancel, and stop drains it', { timeout: 10_000 }, async (context) => {
  const { start, set } = await fixture(context)
  const app = await start(undefined, 1000)
  const origin = (await app.chat('查询 /fixture/status.txt 与提醒')).message
  const query = await app.api<Schedule>('/schedules', 201, { ...command(), originMessageId: origin.id, title: '卡住的查询', kind: 'readonly_query',
    queryPrompt: '查询 /fixture/status.txt 当前状态', timezone: 'UTC', rule: { kind: 'daily', time: '01:00' } })
  let release!: (result: ScheduleQueryResult) => void
  let started = false
  app.schedules.bind({ query: (_row, _previousReport, signal) => new Promise((resolve, reject) => {
    started = true
    release = resolve
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }), async writeSession() {} })
  set('2026-11-25T01:00Z')
  await app.schedules.tick()
  await eventually(() => started, Boolean)
  const running = await Effect.runPromise(app.schedules.get(query.id))
  assert.equal(running.runs[0]?.status, 'running')
  const item = await app.api<Schedule>('/schedules', 201, reminder(origin.id, '2026-11-25T01:00:01Z'))
  set('2026-11-25T01:00:01Z')
  await app.schedules.tick()
  assert.equal((await Effect.runPromise(app.schedules.get(item.id))).status, 'completed')
  await app.api(`/schedules/${query.id}/cancel`, 200, command(running.version))
  release({ ok: true, summary: '不得发送', tokens: 10 })
  const cancelled = await eventually(() => Effect.runPromise(app.schedules.get(query.id)), (row) => row.runs[0]?.tokensUsed === 10)
  assert.equal(cancelled.runs[0]?.status, 'missed_skipped')
  assert.equal(cancelled.runs[0]?.deliveredMessageId, null)
  await app.stop()
})

test('run-now delivers reminders once per request and never consumes the automatic slot', async (context) => {
  const { start, set } = await fixture(context)
  const app = await start()
  const origin = (await app.chat('九点提醒我交周报')).message
  const item = await app.api<Schedule>('/schedules', 201, reminder(origin.id, '2026-11-25T01:00Z'))
  const route = `/schedules/${item.id}/run-now`
  await app.api('/schedules/missing/run-now', 404, command(item.version))
  await app.api(route, 409, command(item.version - 1))
  const input = command(item.version)
  const { maxSeq } = await Effect.runPromise(app.store.eventBounds)
  set(item.nextFireAt!)
  const first = await app.api<Schedule>(route, 200, input)
  const run = first.runs[0]!
  assert.equal(first.version, item.version + 1)
  assert.equal(first.nextFireAt, item.nextFireAt)
  assert.equal(first.status, 'active')
  assert.equal(run.status, 'delivered')
  assert.equal(run.scheduledAt, item.nextFireAt)
  assert.equal(run.actualStartedAt, run.scheduledAt)
  assert.equal(run.finishedAt, run.scheduledAt)
  assert.equal(run.missedCount, 0)
  assert.equal((await app.messages()).find(({ id }) => id === run.deliveredMessageId)?.content, '提交本周周报')
  assert.ok((await Effect.runPromise(app.store.eventsAfter(maxSeq))).some((event) =>
    event.type === 'schedule.updated' && event.entityId === item.id && event.version === first.version))
  assert.deepEqual(await app.api<Schedule>(route, 200, input), first)
  await app.api(route, 409, { ...input, expectedVersion: first.version })
  const second = await app.api<Schedule>(route, 200, command(first.version))
  assert.equal(second.runs.length, 2)
  assert.notEqual(second.runs[0]?.id, run.id)
  assert.equal(ms(second.runs[0]!.scheduledAt), ms(run.scheduledAt))
  await app.schedules.tick()
  const completed = await Effect.runPromise(app.schedules.get(item.id))
  assert.equal(completed.status, 'completed')
  assert.equal(completed.runs.length, 3)
  assert.equal((await app.messages()).filter(({ role }) => role === 'assistant').length, 3)
  await app.api(route, 400, command(completed.version))

  const other = await app.api<Schedule>('/schedules', 201, reminder(origin.id, '2026-11-26T01:00Z'))
  const cancelled = await app.api<Schedule>(`/schedules/${other.id}/cancel`, 200, command(other.version))
  assert.equal((await app.api<{ error: string }>(`/schedules/${other.id}/run-now`, 400, command(cancelled.version))).error,
    '已取消的定时任务无法立即运行')
  assert.deepEqual(await Effect.runPromise(app.schedules.get(other.id)), cancelled)
})

test('run-now queries return before inference and share the automatic query slot without duplicates', async (context) => {
  const { start, set } = await fixture(context)
  const app = await start(undefined, 10_000)
  const origin = (await app.chat('检查每日报告')).message
  const definition = { originMessageId: origin.id, title: '检查每日报告', kind: 'readonly_query', queryPrompt: '汇报当前状态',
    reportMode: 'on_change', timezone: 'UTC', rule: { kind: 'daily', time: '01:00' } }
  const item = await app.api<Schedule>('/schedules', 201, { ...command(), ...definition })
  const other = await app.api<Schedule>('/schedules', 201, { ...command(), ...definition, title: '另一个任务' })
  await Effect.runPromise(app.store.write(({ db }) => db.prepare(
    'UPDATE schedules SET last_state_json = ?, consecutive_failures = 2, last_error = ? WHERE id = ?',
  ).run(JSON.stringify('状态不变'), '旧错误', item.id)))
  const calls: Array<{ mode: Schedule['reportMode']; previous: string | null }> = []
  let finish!: (result: ScheduleQueryResult) => void
  app.schedules.bind({
    async query(row, previous, signal) {
      calls.push({ mode: row.reportMode, previous })
      if (calls.length > 1) return { ok: true, summary: null, tokens: 1 }
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        finish = resolve
      })
    },
    async writeSession() {},
  })
  const route = `/schedules/${item.id}/run-now`
  const input = command(item.version)
  const { maxSeq } = await Effect.runPromise(app.store.eventBounds)
  const [running, replay] = await Promise.all([app.api<Schedule>(route, 200, input), app.api<Schedule>(route, 200, input)])
  assert.deepEqual(replay, running)
  assert.equal(running.runs[0]?.status, 'running')
  assert.equal(running.nextFireAt, item.nextFireAt)
  assert.equal((await app.api<{ error: string }>(route, 409, command(running.version))).error, '该定时任务正在运行中，请稍候')
  assert.equal((await app.api<{ error: string }>(`/schedules/${item.id}/pause`, 409, command(running.version))).error,
    '该定时任务正在运行中，请稍候')
  const otherRoute = `/schedules/${other.id}/run-now`
  assert.match((await app.api<{ error: string }>(otherRoute, 409, command(other.version))).error, /其他后台定时任务正在运行/)
  set(item.nextFireAt!)
  await app.schedules.tick()
  assert.deepEqual(await Effect.runPromise(app.schedules.get(other.id)), other)
  assert.deepEqual(calls, [{ mode: 'always', previous: null }])
  finish({ ok: true, summary: '状态不变', tokens: 12 })
  const delivered = await eventually(() => Effect.runPromise(app.schedules.get(item.id)), (row) => row.runs[0]?.status === 'delivered')
  assert.equal(delivered.runs.length, 1)
  assert.equal(delivered.version, running.version + 1)
  assert.equal(delivered.status, 'active')
  assert.equal(delivered.nextFireAt, item.nextFireAt)
  assert.equal(delivered.lastFiredAt, item.lastFiredAt)
  assert.equal(delivered.consecutiveFailures, 0)
  assert.equal(delivered.lastError, null)
  assert.equal(delivered.reportMode, 'on_change')
  assert.match((await app.messages()).find(({ id }) => id === delivered.runs[0]?.deliveredMessageId)!.content, /状态不变/)
  assert.deepEqual((await Effect.runPromise(app.store.eventsAfter(maxSeq))).filter((event) =>
    event.type === 'schedule.updated' && event.entityId === item.id).map(({ version }) => version), [running.version, delivered.version])
  assert.deepEqual(await app.api<Schedule>(route, 200, input), running)
  await app.schedules.tick()
  await eventually(app.list, (items) => items.some((row) => row.runs[0]?.status === 'no_change'))
  await app.schedules.tick()
  await eventually(() => calls, (items) => items.length === 3)
  assert.deepEqual(calls.slice(1).sort((a, b) => Number(a.previous !== null) - Number(b.previous !== null)),
    [{ mode: 'on_change', previous: null }, { mode: 'on_change', previous: '状态不变' }])
})

test('run-now preserves paused and needs-attention states, and handles an unbound bridge and restart', async (context) => {
  const { start, directory } = await fixture(context)
  let finish!: (output: string) => void
  let inferenceOutput = new Promise<string>((resolve) => { finish = resolve })
  const app = await start((request) => request.scheduledQuery ? Effect.promise(() => inferenceOutput) : Effect.succeed('收到'))
  const origin = (await app.chat('请检查状态')).message
  const item = await app.api<Schedule>('/schedules', 201, {
    ...command(), originMessageId: origin.id, title: '检查状态', kind: 'readonly_query',
    queryPrompt: '汇报状态', reportMode: 'on_change', timezone: 'UTC', rule: { kind: 'daily', time: '01:00' },
  })
  const route = `/schedules/${item.id}`
  const paused = await app.api<Schedule>(`${route}/pause`, 200, command(item.version))
  await Effect.runPromise(app.store.write(({ db }) => db.prepare(
    'UPDATE schedules SET consecutive_failures = 2, last_error = ? WHERE id = ?',
  ).run('旧错误', item.id)))
  const unbound = makeSchedules(app.store)
  await assert.rejects(Effect.runPromise(unbound.runNow(item.id, command(paused.version))), /推理服务尚未就绪/)
  const pausedRunning = await app.api<Schedule>(`${route}/run-now`, 200, command(paused.version))
  assert.equal(pausedRunning.runs[0]?.status, 'running')
  assert.equal((await app.api<{ error: string }>(`${route}/resume`, 409, command(pausedRunning.version))).error,
    '该定时任务正在运行中，请稍候')
  finish(noScheduledReply)
  const passed = await eventually(() => Effect.runPromise(app.schedules.get(item.id)), (row) => row.runs[0]?.status === 'delivered')
  assert.equal(passed.status, 'paused')
  assert.equal(passed.nextFireAt, paused.nextFireAt)
  assert.equal(passed.lastError, null)
  assert.equal(passed.consecutiveFailures, 0)
  assert.equal(passed.runs[0]?.summary, '无值得告知的变化')
  assert.match((await app.messages()).find(({ id }) => id === passed.runs[0]?.deliveredMessageId)!.content, /无值得告知的变化/)

  await Effect.runPromise(app.store.write(({ db }) => db.prepare(
    `UPDATE schedules SET status = 'needs_attention', consecutive_failures = 3, last_error = ? WHERE id = ?`,
  ).run('旧错误', item.id)))
  inferenceOutput = Promise.resolve('状态已核实')
  await app.api(`${route}/run-now`, 200, command(passed.version))
  const attention = await eventually(() => Effect.runPromise(app.schedules.get(item.id)), (row) => row.version === passed.version + 2)
  assert.equal(attention.status, 'needs_attention')
  assert.equal(attention.nextFireAt, null)
  assert.equal(attention.consecutiveFailures, 0)
  assert.equal(attention.lastError, null)
  assert.equal(attention.runs[0]?.summary, '状态已核实')

  const active = await app.api<Schedule>(`${route}/resume`, 200, command(attention.version))
  app.schedules.bind({ async query() { return { ok: false, error: '任务不可用', tokens: 2 } }, async writeSession() {} })
  await app.api(`${route}/run-now`, 200, command(active.version))
  const failed = await eventually(() => Effect.runPromise(app.schedules.get(item.id)), (row) => row.runs[0]?.status === 'failed')
  assert.equal(failed.status, 'active')
  assert.equal(failed.lastError, '任务不可用')
  assert.equal(failed.nextFireAt, active.nextFireAt)
  assert.equal(failed.consecutiveFailures, 0)

  let signalStarted!: () => void
  const started = new Promise<void>((resolve) => { signalStarted = resolve })
  app.schedules.bind({
    async query(_row, _previous, signal) {
      signalStarted()
      await delay(60_000, undefined, { signal })
      return assert.fail('Shutdown should abort the manual query')
    },
    async writeSession() {},
  })
  const running = await app.api<Schedule>(`${route}/run-now`, 200, command(failed.version))
  await started
  await app.stop()
  const db = new Database(join(directory, 'damiao.db'))
  try {
    assert.equal(db.prepare('SELECT error FROM schedule_runs WHERE id = ?').pluck().get(running.runs[0]!.id), '服务已停止，任务中断')
    db.prepare(`UPDATE schedule_runs SET status = 'running', finished_at = NULL, error = NULL WHERE id = ?`).run(running.runs[0]!.id)
  } finally { db.close() }
  const reopened = await start()
  const recovered = await Effect.runPromise(reopened.schedules.get(item.id))
  assert.equal(recovered.status, 'active')
  assert.equal(recovered.nextFireAt, active.nextFireAt)
  assert.equal(recovered.runs[0]?.status, 'failed')
  assert.match(recovered.lastError!, /上次任务执行中断/)
})

test('transient network classifier accepts only retryable network and upstream failures', () => {
  for (const message of [
    'Model error: 502: dial tcp: lookup api.github.com: no such host', 'NO SUCH HOST', 'ENOTFOUND', 'EAI_AGAIN',
    'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'socket hang up', 'fetch failed',
    'Network Error', 'TLS handshake timeout', 'connection reset', '502 Bad Gateway', 'HTTP 503', '504',
    'bad gateway', 'Service Unavailable', 'gateway timeout',
  ]) assert.equal(isTransientNetworkError(message), true, message)
  for (const message of [
    '400 Bad Request', '401 Unauthorized', '403 Forbidden', '404 Not Found', '没有配置可用的推理服务',
    '任务超时', '服务已停止，任务中断', 'validation failed', 'schema decoding failed', 'quota exceeded',
    '429 Too Many Requests', 'rate limit exceeded', 'HTTP 502: quota exceeded', '503: rate limit exceeded',
    '401: fetch failed', 'schema validation failed for value 502', 'Agent 暂时不可用', 'request timed out',
    'id 15023', 'id 5030', '',
  ]) assert.equal(isTransientNetworkError(message), false, message)
})

async function retryFixture(context: TestContext, options: ScheduleServiceOptions = {}) {
  const { directory, start, set } = await fixture(context)
  const app = await start(undefined, options.timeoutMs ?? 1000, options)
  const origin = (await app.chat('每天查询状态')).message
  const schedule = await app.api<Schedule>('/schedules', 201, {
    ...command(), originMessageId: origin.id, title: '网络恢复查询', kind: 'readonly_query',
    queryPrompt: '汇报当前状态', timezone: 'UTC', rule: { kind: 'daily', time: '01:00' },
  })
  set('2026-11-25T01:05Z')
  return { ...app, directory, schedule, finished: () => eventually(() => Effect.runPromise(app.schedules.get(schedule.id)),
    (row) => row.runs[0]?.status === 'delivered' || row.runs[0]?.status === 'failed' || row.runs[0]?.status === 'no_change') }
}

test('transient query retry delivers once, resets failures and accumulates tokens with the default delays', async (context) => {
  const waits: number[] = []
  const app = await retryFixture(context, { sleep: async (ms, signal) => {
    assert.equal(signal.aborted, false)
    waits.push(ms)
    const running = await Effect.runPromise(app.schedules.get(app.schedule.id))
    assert.equal(running.runs.length, 1)
    assert.equal(running.runs[0]?.status, 'running')
    assert.equal(running.consecutiveFailures, 2)
    await app.schedules.tick()
  } })
  await Effect.runPromise(app.store.write(({ db }) => db.prepare('UPDATE schedules SET consecutive_failures = 2 WHERE id = ?')
    .run(app.schedule.id)))
  let calls = 0
  app.schedules.bind({ async query() {
    calls += 1
    return calls === 1
      ? { ok: false, error: 'Model error: 502: dial tcp: lookup api.github.com: no such host', tokens: 7 }
      : { ok: true, summary: '网络恢复，查询完成。', tokens: 11 }
  }, async writeSession() {} })
  await app.schedules.tick()
  const row = await app.finished()
  assert.equal(calls, 2)
  assert.deepEqual(waits, [30_000])
  assert.equal(row.status, 'active')
  assert.equal(row.nextFireAt, '2026-11-26T01:00:00.000Z')
  assert.equal(row.consecutiveFailures, 0)
  assert.equal(row.lastError, null)
  assert.equal(row.runs.length, 1)
  assert.equal(row.runs[0]?.status, 'delivered')
  assert.equal(row.runs[0]?.tokensUsed, 18)
  const messages = (await app.messages()).filter(({ id }) => id === row.runs[0]?.deliveredMessageId)
  assert.equal(messages.length, 1)
  assert.match(messages[0]!.content, /网络恢复，查询完成/)
})

test('transient query exhaustion records only one failure, the last error and all tokens', async (context) => {
  const waits: number[] = []
  const app = await retryFixture(context, { sleep: async (ms) => { waits.push(ms) } })
  let calls = 0
  app.schedules.bind({ async query() {
    calls += 1
    return { ok: false, error: `ENOTFOUND attempt ${calls}`, tokens: calls }
  }, async writeSession() {} })
  await app.schedules.tick()
  const row = await app.finished()
  assert.equal(calls, 3)
  assert.deepEqual(waits, [30_000, 120_000])
  assert.equal(row.consecutiveFailures, 1)
  assert.equal(row.lastError, 'ENOTFOUND attempt 3')
  assert.equal(row.status, 'active')
  assert.equal(row.runs.length, 1)
  assert.equal(row.runs[0]?.status, 'failed')
  assert.equal(row.runs[0]?.error, row.lastError)
  assert.equal(row.runs[0]?.tokensUsed, 6)
  assert.equal(row.runs[0]?.deliveredMessageId, null)
  assert.equal((await app.messages()).length, 1)
})

test('non-transient query errors never enter retry backoff', async (context) => {
  for (const error of ['401 Unauthorized', '任务超时', 'quota exceeded', '429 Too Many Requests', 'schema validation failed']) {
    await context.test(error, async (child) => {
      const app = await retryFixture(child, { sleep: async () => { assert.fail('Permanent errors must not retry') } })
      let calls = 0
      app.schedules.bind({ async query() { calls += 1; return { ok: false, error, tokens: 5 } }, async writeSession() {} })
      await app.schedules.tick()
      const row = await app.finished()
      assert.equal(calls, 1)
      assert.equal(row.lastError, error)
      assert.equal(row.consecutiveFailures, 1)
      assert.equal(row.runs[0]?.tokensUsed, 5)
    })
  }
})

test('query retry delays are injectable and an empty list disables retries', async (context) => {
  for (const retryDelaysMs of [[1, 2], []] as const) {
    await context.test(JSON.stringify(retryDelaysMs), async (child) => {
      const app = await retryFixture(child, { retryDelaysMs })
      let calls = 0
      app.schedules.bind({ async query() {
        calls += 1
        return { ok: false, error: 'fetch failed', tokens: 2 }
      }, async writeSession() {} })
      await app.schedules.tick()
      const row = await app.finished()
      assert.equal(calls, retryDelaysMs.length + 1)
      assert.equal(row.runs[0]?.tokensUsed, calls * 2)
      assert.equal(row.consecutiveFailures, 1)
    })
  }
})

test('query retries thrown network errors and preserves silent success', async (context) => {
  const app = await retryFixture(context, { retryDelaysMs: [0, 0] })
  let calls = 0
  app.schedules.bind({ async query() {
    calls += 1
    if (calls === 1) throw new Error('socket hang up')
    if (calls === 2) return { ok: false, error: '503 Service Unavailable', tokens: 4 }
    return { ok: true, summary: null, tokens: 8 }
  }, async writeSession() {} })
  await app.schedules.tick()
  const row = await app.finished()
  assert.equal(calls, 3)
  assert.equal(row.runs[0]?.status, 'no_change')
  assert.equal(row.runs[0]?.tokensUsed, 12)
  assert.equal(row.consecutiveFailures, 0)
  assert.equal(row.runs[0]?.deliveredMessageId, null)
  assert.equal((await app.messages()).length, 1)
})

test('finished attempts cancel their timers, and an expired attempt never retries', async (context) => {
  const signals: AbortSignal[] = []
  const app = await retryFixture(context, { timeoutMs: 25, retryDelaysMs: [1, 1], sleep: async (ms, signal) => {
    assert.equal(ms, 1)
    await delay(50, undefined, { signal })
    assert.equal(signals[0]?.aborted, false)
  } })
  app.schedules.bind({ async query(_row, _previous, signal) {
    signals.push(signal)
    if (signals.length === 1) return { ok: false, error: 'ECONNRESET', tokens: 6 }
    assert.equal(signal.aborted, false)
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { ok: false, error: 'fetch failed', tokens: 9 }
  }, async writeSession() {} })
  await app.schedules.tick()
  const row = await app.finished()
  assert.equal(signals.length, 2)
  assert.notEqual(signals[0], signals[1])
  assert.equal(row.lastError, '任务超时')
  assert.equal(row.runs[0]?.tokensUsed, 15)
  assert.equal(row.consecutiveFailures, 1)
})

test('TestClock aborts a readonly query at its exact millisecond deadline', { timeout: 5_000 }, async (context) => {
  const app = await retryFixture(context)
  const start = ms('2026-11-25T01:05Z')
  const timeoutMs = 60_000
  await Effect.runPromise(Effect.gen(function* () {
    yield* TestClock.setTime(start)
    const schedules = makeSchedules(app.store, { timeoutMs }, yield* Effect.context())
    const started = deferred<AbortSignal>()
    schedules.bind({
      query: (_row, _previous, signal) => new Promise<ScheduleQueryResult>((resolve) => {
        signal.addEventListener('abort', () => resolve({ ok: false, error: 'aborted', tokens: 3 }), { once: true })
        started.resolve(signal)
      }),
      async writeSession() {},
    })
    try {
      yield* Effect.promise(() => schedules.tick())
      const signal = yield* Effect.promise(() => started.promise)
      const { maxSeq } = yield* app.store.eventBounds
      const wallStart = performance.now()
      yield* TestClock.adjust(timeoutMs - 1)
      assert.equal(signal.aborted, false)
      yield* TestClock.adjust(1)
      assert.equal(signal.aborted, true)
      assert.equal(signal.reason.name, 'TimeoutError')
      yield* app.store.followEvents(maxSeq).pipe(
        Stream.filter((event) => event.type === 'schedule.updated' && event.entityId === app.schedule.id),
        Stream.runHead,
      )
      const run = (yield* schedules.get(app.schedule.id)).runs[0]!
      assert.equal(run.status, 'failed')
      assert.equal(run.error, '任务超时')
      assert.equal(run.tokensUsed, 3)
      assert.equal(run.finishedAt, new Date(start + timeoutMs).toISOString())
      context.diagnostic(`${timeoutMs - 1} + 1 virtual ms; timeout and persistence: ${(performance.now() - wallStart).toFixed(2)} ms wall time`)
    } finally {
      yield* Effect.promise(() => schedules.stop())
    }
  }).pipe(Effect.provide(TestClock.layer())))
})

test('stopped schedules reject new manual reminders and ignore ticks with a caller signal', async (context) => {
  const app = await retryFixture(context)
  let time = ms('2026-11-25T01:05Z')
  const schedules = makeSchedules(app.store, { now: () => time })
  const row = await Effect.runPromise(schedules.create(reminder(app.schedule.originMessageId, '2026-11-25T01:06:00Z')))
  await schedules.stop()
  await assert.rejects(Effect.runPromise(schedules.runNow(row.id, command(row.version))), ValidationError)

  time = ms('2026-11-25T01:07Z')
  await schedules.tick(new AbortController().signal)
  assert.deepEqual((await Effect.runPromise(schedules.get(row.id))).runs, [])
})

test('stop drains query and reply sync even when a concurrent tick fails', { timeout: 5_000 }, async (context) => {
  const app = await retryFixture(context)
  const scanStarted = deferred<void>()
  const releaseScan = deferred<void>()
  const failure = new ValidationError({ message: 'Fixture scan failed' })
  let blockScan = false
  const schedules = makeSchedules({
    ...app.store,
    read: (read) => blockScan ? Effect.promise(() => {
      scanStarted.resolve()
      return releaseScan.promise
    }).pipe(Effect.andThen(Effect.fail(failure))) : app.store.read(read),
  }, { now: () => ms('2026-11-25T01:05Z') })
  const queryStarted = deferred<AbortSignal>()
  const syncStarted = deferred<AbortSignal>()
  const releaseQuery = deferred<void>()
  const releaseSync = deferred<void>()
  schedules.bind({
    async query(_row, _previous, signal) {
      queryStarted.resolve(signal)
      await releaseQuery.promise
      return { ok: false, error: 'aborted', tokens: 7 }
    },
    async writeSession(_reply, signal) {
      syncStarted.resolve(signal)
      await releaseSync.promise
    },
  })
  try {
    const reminderRow = await Effect.runPromise(schedules.create(
      reminder(app.schedule.originMessageId, '2026-11-25T01:06:00Z'),
    ))
    await Effect.runPromise(schedules.runNow(reminderRow.id, command(reminderRow.version)))
    await schedules.tick()
    const signals = await Promise.all([queryStarted.promise, syncStarted.promise])
    blockScan = true
    const failed = assert.rejects(schedules.tick(), failure)
    await scanStarted.promise
    let stopped = false
    const stopping = Promise.allSettled([schedules.stop().then(() => { stopped = true })])
    releaseScan.resolve()
    await failed
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(stopped, false)
    assert.ok(signals.every((signal) => signal.aborted))
    releaseQuery.resolve()
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(stopped, false, 'stop must still wait for reply sync')
    releaseSync.resolve()
    assert.deepEqual(await stopping, [{ status: 'fulfilled', value: undefined }])
    blockScan = false
    const queryRun = (await Effect.runPromise(schedules.get(app.schedule.id))).runs[0]!
    assert.equal(queryRun.error, '服务已停止，任务中断')
    assert.equal(queryRun.tokensUsed, 7)
    assert.ok(await Effect.runPromise(app.store.read((db) => db.prepare(
      'SELECT 1 FROM schedule_runs WHERE schedule_id = ? AND pi_synced_at IS NOT NULL',
    ).get(reminderRow.id))))
  } finally {
    releaseScan.resolve()
    releaseQuery.resolve()
    releaseSync.resolve()
    await schedules.stop()
  }
})

test('daemon stop aborts the default retry backoff promptly and preserves consumed tokens', { timeout: 5000 }, async (context) => {
  const app = await retryFixture(context)
  let calls = 0
  app.schedules.bind({ async query() {
    calls += 1
    return { ok: false, error: 'ENOTFOUND', tokens: 13 }
  }, async writeSession() {} })
  await app.schedules.tick()
  await eventually(() => calls, (count) => count === 1)
  await delay(10)
  assert.equal((await Effect.runPromise(app.schedules.get(app.schedule.id))).runs[0]?.status, 'running')
  const started = Date.now()
  await app.stop()
  assert.ok(Date.now() - started < 1000, 'Shutdown must not wait for the 30-second backoff')
  assert.equal(calls, 1)
  const db = new Database(join(app.directory, 'damiao.db'))
  try {
    const row = db.prepare('SELECT status, tokens_used AS tokensUsed, error FROM schedule_runs WHERE schedule_id = ?')
      .get(app.schedule.id)
    assert.deepEqual(row, { status: 'failed', tokensUsed: 13, error: '服务已停止，任务中断' })
  } finally { db.close() }
})

test('timeouts and Agent failures advance future slots, pause on the third failure, and abort on stop', { timeout: 10_000 }, async (context) => {
  const { start, set } = await fixture(context)
  const app = await start(undefined, 25)
  const origin = (await app.chat('查 /fixture/status.txt 的状态')).message
  const input = { ...command(), originMessageId: origin.id, title: '定时核实', kind: 'readonly_query', queryPrompt: '查询 /fixture/status.txt 当前状态', timezone: 'UTC' }
  const cycle = await app.api<Schedule>('/schedules', 201, { ...input, rule: { kind: 'daily', time: '01:00' }, reportMode: 'on_change' })
  let calls = 0
  let aborted = 0
  app.schedules.bind({ query: (_row, _previousReport, signal) => {
    calls += 1
    if (calls === 2 || calls === 3) return Promise.resolve({ ok: false, error: 'Agent 暂时不可用', tokens: 5 })
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted += 1; reject(signal.reason) }, { once: true })
    })
  }, async writeSession() {} })
  for (const day of [25, 26, 27]) {
    set(`2026-11-${day}T01:00Z`)
    await app.schedules.tick()
    const finished = await eventually(() => Effect.runPromise(app.schedules.get(cycle.id)), (row) => row.runs.length === day - 24 && row.runs[0]?.status === 'failed')
    assert.equal(finished.consecutiveFailures, day - 24)
    assert.match(finished.lastError!, day === 25 ? /任务超时/ : /Agent 暂时不可用/)
    assert.equal(finished.status, day === 27 ? 'needs_attention' : 'active')
    assert.equal(finished.nextFireAt, day === 27 ? null : `2026-11-${day + 1}T01:00:00.000Z`)
    assert.equal(finished.runs[0]?.deliveredMessageId === null, day < 27)
  }
  const alerts = (await app.messages()).filter(({ role }) => role === 'assistant')
  assert.equal(alerts.length, 1)
  assert.match(alerts[0]!.content, /连续 3 次执行失败，已暂停。最近一次失败：Agent 暂时不可用/)
  const stopping = await app.api<Schedule>('/schedules', 201, { ...input, ...command(), rule: { kind: 'once', at: '2026-11-28T01:00Z' } })
  set('2026-11-28T01:00Z')
  await app.schedules.tick()
  await eventually(() => calls, (count) => count === 4)
  await app.stop()
  assert.equal(aborted, 2)
  const reopened = await start()
  const row = await Effect.runPromise(reopened.schedules.get(stopping.id))
  assert.equal(row.status, 'needs_attention')
  assert.equal(row.runs[0]?.status, 'failed')
  assert.match(row.lastError!, /服务已停止/)
})

test('v9 upgrades legacy reminders once, preserves Markdown and does not replay old delivery evidence or a crashed query', { timeout: 10_000 }, async (context) => {
  const { start, directory, set } = await fixture(context)
  const app = await start()
  const origin = (await app.chat('明天九点提醒我交周报')).message
  const delivered = (await app.api<MessageResult>('/messages', 201, { ...command(), role: 'assistant', content: '已送达过' })).message
  await app.stop()
  const focusPath = join(directory, 'memory', 'FOCUS.md')
  const markdown = `## 在跟的事\n\n### [F-01] 可迁入\n- 来由：${origin.id}\n- 提醒时间：2026-11-26T09:00+08:00\n\n### [F-02] 待核对\n- 提醒时间：2026-11-26T09:00\n\n### [F-03] 旧 fact\n- 提醒时间：2026-11-26T09:00+08:00\n\n### [F-04] 旧交付\n- 提醒时间：2026-11-26T09:00+08:00\n\n### [F-05] 重复 ID 有提醒\n- 来由：${origin.id}\n- 提醒时间：2026-11-26T09:00+08:00\n\n### [f-05] 重复 ID 没有提醒\n`
  await writeFile(focusPath, markdown)
  const legacyDb = new Database(join(directory, 'damiao.db'))
  try {
    legacyDb.exec(legacySchemaFixtureSql + rollbackV23ToV21Sql)
    legacyDb.exec(rollbackV21ToV20Sql)
    legacyDb.exec(rollbackV20ToV19Sql)
    legacyDb.exec(rollbackV19ToV18Sql)
    legacyDb.exec(rollbackV18ToV17Sql)
    legacyDb.exec(rollbackV17ToV16Sql)
    legacyDb.exec(rollbackV16ToV15Sql)
    legacyDb.exec(rollbackV15ToV14Sql)
    legacyDb.exec('DROP TABLE touches; DROP TABLE evidence; DROP TABLE loop_objects; DROP TABLE habits; DROP TABLE loops; DROP TABLE proactive_token_usage; ALTER TABLE proactive_facts DROP COLUMN channel; ALTER TABLE proactive_presence DROP COLUMN return_pending_since; ALTER TABLE proactive_deferred DROP COLUMN reviewed_at; DROP TABLE legacy_focus_reminders; DROP TABLE schedule_runs; DROP TABLE schedules; PRAGMA user_version=8;')
    const addFact = legacyDb.prepare(`INSERT INTO proactive_facts (id, object_id, source, observation, observed_at, created_at, updated_at, missed_message_id)
      VALUES (?, ?, ?, 'legacy', ?, ?, ?, ?)`)
    for (const key of ['F-03', 'F-04']) addFact.run(key, `reminder:${key}:2026-11-26T09:00+08:00`, `reminder:${key}`, origin.createdAt, origin.createdAt, origin.createdAt, key === 'F-04' ? delivered.id : null)
  } finally { legacyDb.close() }
  const migrated = await start()
  const mapping = Schema.decodeUnknownSync(ScheduleList)(await migrated.api('/schedules'))
  assert.deepEqual(mapping.legacy.map(({ status }) => status), ['needs_review', 'needs_review', 'already_delivered', 'needs_review'])
  assert.equal(mapping.items[0]?.timezone, 'Etc/GMT-8')
  assert.equal(await readFile(`${focusPath}.before-proactive-v25`, 'utf8'), markdown)
  const queryOrigin = (await migrated.chat('请核实 /fixture/status.txt')).message
  const query = await migrated.api<Schedule>('/schedules', 201, { ...command(), originMessageId: queryOrigin.id, title: '中断查询', kind: 'readonly_query',
    queryPrompt: '核实 /fixture/status.txt 状态', timezone: 'UTC', rule: { kind: 'once', at: '2026-11-26T01:00Z' } })
  await Effect.runPromise(migrated.store.write(({ db }) => {
    db.prepare(`INSERT INTO schedule_runs (id, schedule_id, scheduled_at, actual_started_at, status, tokens_used)
      VALUES ('interrupted', ?, ?, ?, 'running', 8000)`).run(query.id, query.nextFireAt, query.nextFireAt)
    db.prepare('UPDATE schedules SET next_fire_at = NULL WHERE id = ?').run(query.id)
  }))
  await migrated.stop()
  set('2026-11-26T02:00Z')
  const second = await start()
  const state = await second.list()
  assert.equal(state.length, 2)
  assert.equal(state.find(({ id }) => id === query.id)?.runs[0]?.status, 'failed')
  assert.match(state.find(({ id }) => id === query.id)!.lastError!, /未重复运行/)
  assert.equal(state.find(({ id }) => id !== query.id)?.runs.length, 1)
  assert.match((await second.messages()).at(-1)!.content, /原定 09:00，已错过/)
  assert.equal(await readFile(`${focusPath}.before-proactive-v25`, 'utf8'), markdown)
})
