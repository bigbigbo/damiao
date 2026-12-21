import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ClientRequestId } from '@damiao/contracts'
import { makeChaosFetch } from '@damiao/testing'
import { Effect } from 'effect'
import { createActor, SimulatedClock, waitFor } from 'xstate'
import { connectionMachine } from '../apps/web/src/machines/connectionMachine.js'
import { HttpError } from '../apps/web/src/services/errors.js'
import { forbidSockets, makeFixture, webClient, webProjection } from './fixtures/in-process.js'

async function replay(t: TestContext, seed: number, bootstrapRetries: number) {
  const fixture = await makeFixture()
  const chaos = makeChaosFetch(fixture.fetch, { seed, rules: [
    { pathname: '/v1/bootstrap', method: 'GET', kind: 'http', status: 503, probability: 0.95, times: 1 },
    { pathname: '/v1/bootstrap', method: 'GET', kind: 'http', status: 503, probability: 0.5, times: 1 },
    { pathname: '/v1/messages', method: 'POST', kind: 'http', status: 429, times: 1 },
    { pathname: '/v1/events/stream', method: 'GET', kind: 'disconnect', afterBytes: 20, times: 1 },
    { pathname: '/v1/events/stream', method: 'GET', kind: 'http', status: 409, times: 1 },
  ] })
  const api = webClient(chaos.fetch, () => fixture.token)
  const projection = webProjection(api)
  const clock = new SimulatedClock()
  const bootstraps: Array<{ resync: boolean; messages: string[] }> = []
  let opened = 0
  const streams = new Set<Promise<void>>()
  const actor = createActor(connectionMachine, {
    clock,
    input: {
      initialToken: fixture.token, baseRetryMs: 5, maxRetryMs: 5,
      loadBootstrap: (_token, signal) => Effect.runPromise(api.bootstrap(undefined, signal), { signal }),
      connectStream: (params) => {
        const stream = Effect.runPromise(api.streamEvents({
          ...params,
          onOpen() { opened++; params.onOpen() },
        }))
        streams.add(stream)
        const remove = () => { streams.delete(stream) }
        void stream.then(remove, remove)
        return stream
      },
      onBootstrap(snapshot, { resync }) {
        bootstraps.push({ resync, messages: snapshot.messages.map(({ content }) => content) })
        void projection.bootstrap(snapshot)
      },
      onEvent: projection.receive,
    },
  })
  const waitOptions = { signal: t.signal, timeout: 1_500 }
  const connected = () => waitFor(actor, (state) => state.matches('streaming') && state.context.connected, waitOptions)
  const reconnecting = (retryCount: number) => waitFor(actor,
    (state) => state.matches('reconnecting') && state.context.retryCount === retryCount, waitOptions)
  const post = (content: string, id: string) => Effect.runPromise(api.postMessage({
    content, clientRequestId: ClientRequestId.make(id),
  }))

  try {
    actor.start()
    for (let attempt = 1; attempt <= bootstrapRetries; attempt++) {
      const state = await reconnecting(attempt)
      assert.equal(state.context.cursorSeq, null)
      clock.increment(5)
    }
    const initial = await connected()
    const firstPost = () => post('Persisted during SSE truncation', 'chaos-first')
    await assert.rejects(firstPost(), (error) => error instanceof HttpError && error.status === 429)
    assert.deepEqual(await fixture.persistedMessages(), [])
    const { message: truncated } = await firstPost()

    const lostConnection = await reconnecting(1)
    assert.equal(lostConnection.context.cursorSeq, initial.context.cursorSeq, 'A partial frame cannot advance the cursor')
    assert.deepEqual(projection.timeline(), [])
    const { message: offline } = await post('Persisted while disconnected', 'chaos-offline')
    assert.deepEqual((await fixture.persistedMessages()).map(({ id }) => id), [truncated.id, offline.id])

    clock.increment(5)
    const recovered = await connected()
    assert.equal(recovered.context.resyncCount, 1)
    assert.equal(recovered.context.cursorSeq, offline.seq)
    assert.equal(opened, 2)
    assert.deepEqual(bootstraps, [
      { resync: false, messages: [] },
      { resync: true, messages: [truncated.content, offline.content] },
    ])
    assert.deepEqual(projection.timeline().map(({ id }) => id), [truncated.id, offline.id])

    const { message: live } = await post('Streamed after reconnect', 'chaos-live')
    await projection.waitForEvent((event) => event.type === 'message.created' && event.entityId === live.id, t.signal)
    const timeline = projection.timeline()
    assert.deepEqual(timeline.map(({ id }) => id), [truncated.id, offline.id, live.id])
    assert.deepEqual(await fixture.persistedMessages(), timeline.map(({ id, seq, content }) => ({ id, seq, content })))
    assert.deepEqual(chaos.faults.map((fault) => fault.kind === 'http' ? fault.status : fault.kind), [
      ...Array.from({ length: bootstrapRetries }, () => 503), 429, 'disconnect', 409,
    ])
    return { trace: chaos.diagnostics(), timeline: timeline.map(({ seq, content }) => ({ seq, content })), bootstraps }
  } catch (error) {
    throw new Error(chaos.diagnostics(), { cause: error })
  } finally {
    actor.stop()
    await Promise.allSettled(streams)
    try { await projection.drain() } finally {
      projection.dispose()
      await fixture.stop()
    }
  }
}

for (const [seed, bootstrapRetries] of [[1397, 2], [1400, 1]] as const) {
  test(`in-process chaos seed ${seed} recovers and replays exactly`, { timeout: 5_000 }, async (t) => {
    forbidSockets(t)
    const start = performance.now()
    const first = await replay(t, seed, bootstrapRetries)
    const second = await replay(t, seed, bootstrapRetries)
    assert.deepEqual(second, first)
    t.diagnostic(`Seed ${seed}, two full replays: ${(performance.now() - start).toFixed(2)} ms`)
  })
}
