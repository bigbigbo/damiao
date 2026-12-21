import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Effect, Fiber, Random, Schema } from 'effect'
import fc from 'fast-check'
import {
  advanceTime, assertProperty, assertSchemaRoundTrip, makeChaosFetch, makeInProcessFetch, schemaArbitrary,
  virtualTimeMillis, withSeed, withTestClock,
} from '../src/index.js'

test('virtual time wakes a sleeping fiber at its deadline', async () => {
  const [wakeTime, finalTime] = await Effect.runPromise(withTestClock(Effect.gen(function* () {
    const sleeper = yield* Effect.forkChild(Effect.sleep('2 hours').pipe(Effect.andThen(virtualTimeMillis)), { startImmediately: true })
    yield* advanceTime('3 hours')
    return [yield* Fiber.join(sleeper), yield* virtualTimeMillis]
  })))
  assert.equal(wakeTime, 2 * 60 * 60 * 1_000)
  assert.equal(finalTime, 3 * 60 * 60 * 1_000)
})

test('seeded Effect execution replays a sequence of draws', () => {
  const draws = Effect.all([Random.next, Random.next, Random.next])
  const run = (seed: number) => Effect.runSync(withSeed(draws, seed))
  assert.deepEqual(run(42), run(42))
  assert.notDeepEqual(run(42), run(43))
})

test('schema-generated values round trip and failed assertions report a replay seed', () => {
  assertSchemaRoundTrip(Schema.NumberFromString, { seed: 7821 })
  assert.throws(() => assertProperty(
    fc.property(schemaArbitrary(Schema.Boolean), () => false), { seed: 7821 },
  ), /seed: 7821, path:/)
})

test('fast-check shrinks a schema-generated counterexample without changing its seed', (t) => {
  const schema = Schema.Struct({ count: Schema.Int, label: Schema.String })
  const property = fc.property(schemaArbitrary(schema), ({ count }) => count < 10)
  const result = fc.check(property, { seed: 7821 })
  assert.equal(result.failed, true)
  assert.ok(result.numShrinks > 0)
  assert.deepEqual(result.counterexample, [{ count: 10, label: '' }])
  const replay = fc.check(property, { seed: result.seed, path: result.counterexamplePath! })
  assert.deepEqual(replay.counterexample, result.counterexample)
  t.diagnostic(`${result.numShrinks} shrinks; seed ${result.seed}, path ${result.counterexamplePath}`)
})

test('filtered schema shrinking bounds discarded candidates and replays valid shrinks', (t) => {
  let inspected = 0
  const schema = Schema.String.check(Schema.makeFilter((value) => {
    assert.ok(++inspected <= 5_000, 'Filtered shrink traversal did not terminate within the inspection limit')
    return /^-?[0-9]+$/.test(value)
  }))
  const property = fc.property(schemaArbitrary(schema), () => false)
  const check = (seed: number, path?: string) => {
    inspected = 0
    return fc.check(property, { seed, path, numRuns: 1 })
  }

  const started = performance.now()
  const sparse = check(7821)
  assert.deepEqual(sparse.counterexample, ['-1'])
  const sparseInspections = inspected

  const shrunk = check(42)
  assert.ok(shrunk.numShrinks > 0)
  assert.deepEqual(shrunk.counterexample, ['4'])
  const replay = check(shrunk.seed, shrunk.counterexamplePath!)
  assert.deepEqual(replay.counterexample, shrunk.counterexample)
  assert.equal(replay.counterexamplePath, shrunk.counterexamplePath)
  t.diagnostic(`Sparse seed: ${sparseInspections} filter evaluations; ${shrunk.numShrinks} shrinks for seed 42, `
    + `path ${shrunk.counterexamplePath}; both checks and replay: ${(performance.now() - started).toFixed(2)} ms`)
})

test('in-process fetch preserves request data and streams a response before the producer closes', async () => {
  const produce = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
  const fetch = makeInProcessFetch(async (request) => {
    assert.equal(new URL(request.url).pathname, '/stream')
    assert.equal(request.headers.get('x-example'), 'fixture')
    assert.equal(request.method, 'POST')
    assert.equal(await request.text(), 'payload')
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { produce.resolve(controller) },
    }), { status: 201, headers: { 'content-type': 'text/event-stream' } })
  })

  const response = await fetch('/stream', { method: 'POST', headers: { 'x-example': 'fixture' }, body: 'payload' })
  const producer = await produce.promise
  const reader = response.body!.getReader()
  const chunk = new TextEncoder().encode('data: hello\n\n')
  producer.enqueue(chunk)
  assert.deepEqual(await reader.read(), { done: false, value: chunk })
  assert.equal(response.status, 201)
  assert.equal(response.headers.get('content-type'), 'text/event-stream')
  producer.close()
  assert.equal((await reader.read()).done, true)
})

test('abort interrupts pending headers and body reads and cancels the upstream stream', async () => {
  const requestStarted = Promise.withResolvers<void>()
  const headers = Promise.withResolvers<Response>()
  const cancellation = Promise.withResolvers<unknown>()
  const fetch = makeInProcessFetch((request) => {
    assert.equal(request.url, 'https://test.invalid/stream')
    requestStarted.resolve()
    return headers.promise
  })
  const controller = new AbortController()
  const pending = fetch(new Request('https://test.invalid/stream', { signal: controller.signal }))
  const upstream = () => new Response(new ReadableStream<Uint8Array>({
    cancel: cancellation.resolve,
  }))
  await requestStarted.promise
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  headers.resolve(upstream())
  assert.equal(await cancellation.promise, controller.signal.reason)

  const bodyCancellation = Promise.withResolvers<unknown>()
  const bodyFetch = makeInProcessFetch(() => new Response(new ReadableStream<Uint8Array>({ cancel: bodyCancellation.resolve })))
  const bodyController = new AbortController()
  const response = await bodyFetch('/stream', { signal: bodyController.signal })
  const read = response.body!.getReader().read()
  bodyController.abort()
  await assert.rejects(read, { name: 'AbortError' })
  assert.equal(await bodyCancellation.promise, bodyController.signal.reason)
})

test('chaos faults match requests and replay both probabilistic failures and SSE truncation', async () => {
  async function run(seed: number) {
    let cancelled = false
    const baseFetch = makeInProcessFetch((request) => new URL(request.url).pathname === '/json'
      ? Response.json({ ok: true })
      : new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode('data: event\n\n')) },
        cancel() { cancelled = true },
      }), { headers: { 'content-type': 'text/event-stream' } }))
    const chaos = makeChaosFetch(baseFetch, { seed, rules: [
      { method: 'POST', pathname: '/json', kind: 'http', status: 503, probability: 0.5 },
      { method: 'GET', pathname: '/events', kind: 'disconnect', afterBytes: 6, times: 1 },
    ] })
    assert.equal((await (await chaos.fetch('/json')).json()).ok, true)
    const statuses = []
    for (let i = 0; i < 12; i++) {
      const response = await chaos.fetch('/json', { method: 'POST' })
      statuses.push(response.status)
      await response.body?.cancel()
    }
    assert.ok(statuses.includes(503) && statuses.includes(200))
    assert.equal(await (await chaos.fetch('/events')).text(), 'data: ')
    assert.ok(cancelled)
    assert.match(chaos.diagnostics(), new RegExp(`Chaos seed=${seed}`))
    assert.deepEqual(chaos.faults.at(-1), {
      request: 14, rule: 1, method: 'GET', pathname: '/events', kind: 'disconnect', afterBytes: 6,
    })
    return statuses
  }
  assert.deepEqual(await run(1397), await run(1397))
  assert.notDeepEqual(await run(1397), await run(1398))
})
