import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { ClientRequestId } from '@damiao/contracts'
import { advanceTime, virtualTimeMillis } from '@damiao/testing'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { BrainInference } from '../apps/daemon/src/contexts/brain/domain.js'
import { DaemonConfig } from '../apps/daemon/src/platform/config.js'
import { SCHEMA_VERSION } from '../apps/daemon/src/platform/sqlite-store.js'
import { UnauthorizedError } from '../apps/web/src/services/errors.js'
import { forbidSockets, makeFixture, webClient, webProjection } from './fixtures/in-process.js'

test('concurrent in-process daemons isolate SQLite, configuration, and teardown', { timeout: 5_000 }, async (t) => {
  forbidSockets(t)
  const started = performance.now()
  const environment = { ...process.env }
  const start = async () => {
    const fixture = await makeFixture()
    t.after(fixture.stop)
    const { directory } = await fixture.runtime.runPromise(DaemonConfig)
    const api = webClient(fixture.fetch, () => fixture.token)
    return { ...fixture, directory, api }
  }
  const [first, second] = await Promise.all([start(), start()])
  assert.notEqual(first.directory, second.directory)
  assert.deepEqual({ ...process.env }, environment)
  await assert.rejects(Effect.runPromise(webClient(second.fetch, () => first.token).bootstrap()), UnauthorizedError)

  const post = (fixture: typeof first, content: string, id: string) => Effect.runPromise(fixture.api.postMessage({
    content, clientRequestId: ClientRequestId.make(id),
  }))
  const messages = await Promise.all([
    post(first, 'First fixture only', 'shared-id'),
    post(second, 'Second fixture only', 'shared-id'),
  ])
  for (const [index, fixture] of [first, second].entries()) {
    const storage = await fixture.runtime.runPromise(fixture.store.read((db) => ({
      memory: db.memory, schemaVersion: db.pragma('user_version', { simple: true }),
    })))
    assert.deepEqual(storage, { memory: true, schemaVersion: SCHEMA_VERSION })
    const { id, seq, content } = messages[index]!.message
    assert.deepEqual(await fixture.persistedMessages(), [{ id, seq, content }])
    const assets = await Effect.runPromise(fixture.api.listAssets())
    assert.equal(assets.rootDir, join(fixture.directory, 'assets'))
    assert.deepEqual(
      (await readdir(fixture.directory, { recursive: true })).filter((name) => /\.db(?:$|-)/.test(name)),
      ['daemon-fence.db'],
    )
  }

  await first.stop()
  assert.deepEqual({ ...process.env }, environment)
  await post(second, 'Second fixture still running', 'after-stop')
  assert.deepEqual((await second.persistedMessages()).map(({ content }) => content),
    ['Second fixture only', 'Second fixture still running'])
  await second.stop()
  assert.deepEqual({ ...process.env }, environment)
  t.diagnostic(`Two concurrent fixtures, isolated writes and teardown: ${(performance.now() - started).toFixed(2)} ms`)
})

test('real daemon and web project a persisted reminder after 24 virtual hours without TCP', { timeout: 5_000 }, async (t) => {
  forbidSockets(t)
  const started = performance.now()
  const start = Date.parse('2026-01-15T12:00:00Z')
  const at = new Date(start + 86_400_000).toISOString()
  const clock = Layer.effectDiscard(TestClock.setTime(start)).pipe(Layer.provideMerge(TestClock.layer()))
  const replyText = 'Fixture acknowledgement.'
  const fixture = await makeFixture({
    clock,
    scheduleClock: { intervalMs: 6 * 60 * 60 * 1_000 },
    inference: Layer.succeed(BrainInference, { infer: () => Effect.succeed(replyText) }),
  })
  let token = 'invalid-fixture-token'
  const api = webClient(fixture.fetch, () => token)
  const projection = webProjection(api)
  const stream = new AbortController()
  const signal = AbortSignal.any([t.signal, stream.signal])
  let streaming: Promise<unknown> | undefined
  try {
    await assert.rejects(Effect.runPromise(api.bootstrap()), UnauthorizedError)
    token = fixture.token
    const snapshot = await Effect.runPromise(api.bootstrap())
    assert.deepEqual(snapshot.messages, [])
    await projection.bootstrap(snapshot)
    const opened = Promise.withResolvers<void>()
    streaming = Effect.runPromise(api.streamEvents({
      after: snapshot.cursorSeq, signal, onOpen: opened.resolve, onEvent: projection.receive,
    })).catch((error: unknown) => {
      if (!signal.aborted) {
        opened.reject(error)
        stream.abort(error)
      }
    })
    await opened.promise

    const { message } = await Effect.runPromise(api.postMessage({ content: 'Remind me to check the fixture tomorrow.' }))
    await projection.waitForEvent((event) => event.type === 'message.created' && event.entityId === message.id, signal)
    const acknowledgement = await projection.waitForEvent((event) => event.type === 'message.created' && event.entityId !== message.id, signal)
    assert.deepEqual(projection.timeline().map((entry) => entry.content), [message.content, replyText])
    assert.deepEqual(await fixture.persistedMessages(), projection.timeline().map(({ id, seq, content }) => ({ id, seq, content })))
    assert.equal(projection.unread.getSnapshot().main ?? 0, 0)
    projection.unread.select(null)

    const schedule = await Effect.runPromise(api.createSchedule({
      clientRequestId: ClientRequestId.make('fixture-reminder'), expectedVersion: 0, originMessageId: message.id,
      kind: 'reminder', title: 'Fixture check', messageText: 'Check the fixture.', timezone: 'UTC', rule: { kind: 'once', at },
    }))
    assert.equal(schedule.createdAt, new Date(start).toISOString())
    assert.equal(schedule.nextFireAt, at)
    assert.deepEqual(schedule.runs, [])
    assert.equal((await fixture.persistedMessages()).length, 2)

    const advanceStarted = performance.now()
    await fixture.runtime.runPromise(advanceTime('24 hours'))
    const reminder = await projection.waitForEvent((event) => event.type === 'message.created'
      && event.entityId !== message.id && event.entityId !== acknowledgement.entityId, signal)
    const elapsed = performance.now() - advanceStarted
    const [completed] = (await Effect.runPromise(api.listSchedules())).items
    assert.equal(await fixture.runtime.runPromise(virtualTimeMillis), Date.parse(at))
    assert.equal(completed?.status, 'completed')
    assert.equal(completed?.runs.length, 1)
    assert.equal(completed?.runs[0]?.status, 'delivered')
    assert.equal(completed?.runs[0]?.actualStartedAt, at)
    assert.equal(completed?.runs[0]?.deliveredMessageId, reminder.entityId)
    assert.deepEqual(projection.timeline().map(({ content }) => content), [message.content, replyText, 'Check the fixture.'])
    assert.deepEqual(projection.timeline().at(-1)?.refs, [
      { kind: 'schedule', scheduleId: schedule.id, scheduledAt: at, title: schedule.title, scheduleKind: 'reminder' },
      { kind: 'reply_to', messageId: message.id },
    ])
    assert.deepEqual(await fixture.persistedMessages(), projection.timeline().map(({ id, seq, content }) => ({ id, seq, content })))
    assert.equal(projection.unread.getSnapshot().main, 1)
    projection.unread.select('main')
    assert.equal(projection.unread.getSnapshot().main ?? 0, 0)
    const journey = performance.now() - started
    t.diagnostic(`24 virtual hours through SQLite and SSE: ${elapsed.toFixed(2)} ms; journey: ${journey.toFixed(2)} ms`)
    assert.ok(elapsed < 1_000, `Virtual reminder delivery took ${elapsed.toFixed(2)} ms`)
    assert.ok(journey < 2_000, `In-process journey took ${journey.toFixed(2)} ms`)
  } finally {
    stream.abort()
    await streaming
    try { await projection.drain() } finally {
      projection.dispose()
      await fixture.stop()
    }
  }
})
