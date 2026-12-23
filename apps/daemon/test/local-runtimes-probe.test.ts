import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import test, { type TestContext } from 'node:test'
import { Deferred, Effect, Fiber, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { LocalRuntimesProbeSnapshot } from '@damiao/contracts'
import { probeLocalRuntimes } from '../src/contexts/brain/local-runtimes-probe.js'

async function server(context: TestContext, host: string, handler: RequestListener) {
  const server = createServer(handler)
  server.listen(0, host)
  await once(server, 'listening')
  context.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert(address && typeof address !== 'string')
  return `http://${host === '::1' ? '[::1]' : host}:${address.port}`
}

test('Ollama and vLLM IPv4/IPv6 probing bypasses global and environment proxies and projects only safe model IDs', async (context) => {
  const targets = []
  for (const host of ['::1', '127.0.0.1']) {
    const origin = await server(context, host, (request, response) => {
      assert.equal(request.headers.authorization, undefined)
      const fixture = { name: 'fixture-chat:q4', id: 'fixture-chat:q4', token: 'not-for-ui', root: '/fixture/private/path' }
      const path = { id: '/fixture/private/path', model: '/fixture/private/path' }
      if (request.url === '/api/tags') response.end(JSON.stringify({ models: [fixture, { ...fixture }, path] }))
      else if (request.url === '/v1/models') response.end(JSON.stringify({ data: [fixture, path] }))
      else response.writeHead(404).end()
    })
    targets.push({ runtime: 'ollama' as const, origin }, { runtime: 'vllm' as const, origin })
  }
  let proxied = 0
  const proxy = await server(context, '127.0.0.1', (_request, response) => { proxied++; response.writeHead(502).end() })
  const previous = getGlobalDispatcher()
  const proxyKeys = ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY']
  const saved = proxyKeys.map((key) => process.env[key])
  for (const key of proxyKeys) process.env[key] = /no_proxy/i.test(key) ? '' : proxy
  const dispatcher = new EnvHttpProxyAgent()
  setGlobalDispatcher(dispatcher)
  context.after(async () => {
    setGlobalDispatcher(previous)
    for (const [index, key] of proxyKeys.entries()) {
      if (saved[index] === undefined) delete process.env[key]
      else process.env[key] = saved[index]
    }
    await dispatcher.destroy()
  })
  const result = await Effect.runPromise(probeLocalRuntimes(targets))
  assert.deepEqual(Schema.decodeUnknownSync(LocalRuntimesProbeSnapshot)(result), result)
  assert.deepEqual(result.candidates, targets.map(({ runtime, origin }) => ({
    runtime, baseUrl: `${origin}/v1`, authMode: 'none', api: 'openai-completions', models: [{ id: 'fixture-chat:q4' }],
  })))
  assert.equal(proxied, 0)
})

test('redirects are not followed and the body cap rejects both declared and chunked oversize replies', async (context) => {
  let contacted = 0
  const sink = await server(context, '127.0.0.1', (_request, response) => { contacted++; response.end('{}') })
  const probes = []
  for (const code of [301, 302, 307, 308]) {
    const origin = await server(context, '127.0.0.1', (_request, response) =>
      response.writeHead(code, { Location: `${sink}/v1/models` }).end('{"data":[{"id":"redirect"}]}'))
    probes.push({ runtime: 'vllm' as const, origin })
  }
  assert.deepEqual((await Effect.runPromise(probeLocalRuntimes(probes))).candidates, [])
  assert.equal(contacted, 0)
  for (const chunked of [true, false]) {
    const raw = JSON.stringify({ data: [{ id: 'oversize', ignored: 'x'.repeat(256 * 1024) }] })
    const origin = await server(context, '127.0.0.1', (_request, response) => {
      if (!chunked) response.setHeader('content-length', Buffer.byteLength(raw))
      response.write(raw.slice(0, 100))
      response.end(raw.slice(100))
    })
    assert.deepEqual((await Effect.runPromise(probeLocalRuntimes([{ runtime: 'vllm', origin }]))).candidates, [])
  }
})

test('an oversized vLLM response cannot consume the healthy Ollama body budget', async (context) => {
  const closed = Deferred.makeUnsafe<void>()
  const vllm = await server(context, '127.0.0.1', (_request, response) => {
    response.on('close', () => Deferred.doneUnsafe(closed, Effect.void))
    response.write('x'.repeat(256 * 1024), () => response.write('overflow'))
  })
  const raw = JSON.stringify({ models: [{ name: 'ready:q4', ignored: 'x'.repeat(192 * 1024) }] })
  const ollama = await server(context, '::1', (_request, response) => {
    void Effect.runPromise(Deferred.await(closed)).then(() => {
      response.setHeader('content-length', Buffer.byteLength(raw))
      response.end(raw)
    })
  })
  const { candidates } = await Effect.runPromise(probeLocalRuntimes([
    { runtime: 'vllm', origin: vllm }, { runtime: 'ollama', origin: ollama },
  ]))
  assert.deepEqual(candidates.map(({ runtime, models }) => ({ runtime, models })), [
    { runtime: 'ollama', models: [{ id: 'ready:q4' }] },
  ])
})

test('an unfinished probe is destroyed at the shared 800ms deadline without discarding completed results', async (context) => {
  const opened = Deferred.makeUnsafe<void>()
  const closed = Deferred.makeUnsafe<void>()
  const completed = Deferred.makeUnsafe<void>()
  const slow = await server(context, '::1', (_request, response) => {
    response.on('close', () => Deferred.doneUnsafe(closed, Effect.void))
    response.write('{"models":[')
    Deferred.doneUnsafe(opened, Effect.void)
  })
  const fast = await server(context, '127.0.0.1', (_request, response) =>
    response.end('{"data":[{"id":"ready"}]}', () => Deferred.doneUnsafe(completed, Effect.void)))
  await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* probeLocalRuntimes([{ runtime: 'vllm', origin: fast }, { runtime: 'ollama', origin: slow }])
      .pipe(Effect.forkScoped)
    yield* Deferred.await(opened)
    yield* Deferred.await(completed)
    yield* TestClock.adjust(799)
    assert.equal(fiber.pollUnsafe(), undefined)
    yield* TestClock.adjust(1)
    const snapshot = yield* Fiber.join(fiber)
    yield* Deferred.await(closed)
    assert.deepEqual(snapshot.candidates.flatMap(({ models }) => models), [{ id: 'ready' }])
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())))
})
