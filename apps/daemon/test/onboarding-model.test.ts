import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ValidationError } from '@damiao/contracts'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { Deferred, Effect, Fiber, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { testModelConnectivity } from '../src/contexts/brain/connectivity-test.js'
import { makeModelTransport } from '../src/contexts/brain/model-transport.js'
import { makePiModelRuntime, PiModelRuntime } from '../src/contexts/brain/pi-model-runtime.js'
import { validateAndEscapeLiteralSecret, validatePromptText } from '../src/contexts/brain/secret-input-guard.js'
import { acquireAgentHomeLock } from '../src/platform/agent-home-lock.js'
import { DaemonConfig } from '../src/platform/config.js'
import { startTestDaemon } from './fixtures/start-daemon.js'

const provider = 'fixture-local'
const modelId = 'fixture-chat'
const model = {
  id: modelId, name: 'Fixture Chat', reasoning: false, input: ['text'], contextWindow: 8192, maxTokens: 512,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}
const input = { provider, modelId }
const modelConfig = (baseUrl: string, apiKey?: string) => ({
  providers: { [provider]: { api: 'openai-completions', baseUrl, apiKey, models: [model] } },
})

async function localServer(context: TestContext, listener: RequestListener, host = '127.0.0.1') {
  const server = createServer(listener)
  server.listen(0, host)
  await once(server, 'listening')
  context.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return address.port
}

test('literal secret guards reject commands and control characters and round trip 11 cases with real Pi auth', async () => {
  for (const raw of ['', ' ', '!printf denied', '  !printf denied ', '\nkey', 'key\r', 'key\0x', 'key\t', 'key\x7f', 'key\u0085']) {
    assert.throws(() => validateAndEscapeLiteralSecret(raw), ValidationError)
  }
  const directory = await mkdtemp(join(tmpdir(), 'damiao-secrets-'))
  await writeFile(join(directory, 'models.json'), JSON.stringify(modelConfig('http://127.0.0.1:8080/v1')))
  const lock = acquireAgentHomeLock(directory)
  const singleton = await makePiModelRuntime({ directory, piAgentDir: directory }, lock)
  try {
    const runtime = await singleton.getRuntime()
    const cases = ['key', '  key  ', '$', '$$', '$$$', '$HOME', '${HOME}', 'mid$end', '$!hello', 'a$', 'a$$${HOME}$_']
    for (const raw of cases) {
      await singleton.storeApiKey(provider, raw)
      const disk = JSON.parse(await readFile(join(directory, 'auth.json'), 'utf8'))
      assert.deepEqual(disk[provider], { type: 'api_key', key: raw.trim().split('$').join('$$') })
      assert.equal((await runtime.getAuth(provider))?.auth.apiKey, raw.trim())
      runtime.registerProvider('fixture-template', {
        ...modelConfig('http://127.0.0.1:8080/v1', validateAndEscapeLiteralSecret(raw)).providers[provider],
        api: 'openai-completions', models: [{ ...model, input: ['text'] }],
      })
      assert.equal((await runtime.getAuth('fixture-template'))?.auth.apiKey, raw.trim())
    }
    runtime.unregisterProvider('fixture-template')
    const settings = { defaultProvider: provider, defaultModel: modelId }
    assert.equal((await singleton.resolveModel()).effectiveBrainModel.authStatus, 'unconfigured')
    assert.equal((await singleton.resolveModel()).effectiveBrainModel.hasAnyConfiguredProvider, true)
    await writeFile(join(directory, 'settings.json'), JSON.stringify(settings))
    assert.equal((await singleton.resolveModel()).effectiveBrainModel.modelReady, true)
    await singleton.configStore.setConfig({ provider, modelId: 'missing' })
    assert.equal((await singleton.resolveModel()).effectiveBrainModel.authStatus, 'model_missing')
    await singleton.configStore.setConfig(input)
    await writeFile(join(directory, 'models.json'), JSON.stringify(modelConfig('http://127.0.0.1:8080/v1')))
    await writeFile(join(directory, 'auth.json'), '{}')
    const missing = (await singleton.resolveModel()).effectiveBrainModel
    assert.equal(missing.authStatus, 'auth_missing')
    assert.equal(missing.modelReady, false)
    assert.equal(missing.hasAnyConfiguredProvider, false)
    assert.strictEqual(await singleton.getRuntime(), runtime)
    const path = join(directory, 'device-id')
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.equal((await readFile(path, 'utf8')).trim(), singleton.deviceId)
    const reopened = await makePiModelRuntime({ directory, piAgentDir: directory }, lock)
    try { assert.equal(reopened.deviceId, singleton.deviceId) } finally { await reopened.close() }
  } finally { await singleton.close(); lock.release(); await rm(directory, { recursive: true, force: true }) }
})

test('prompt text preserves literal text and permits empty input only when requested', () => {
  assert.equal(validatePromptText('  ', true), '')
  assert.equal(validatePromptText('', true), '')
  assert.equal(validatePromptText('  示例 $VAR!  ', false), '示例 $VAR!')
  for (const raw of [' !literal', '\ntext', 'text\r', 'text\t', 'text\x00', 'text\x7f', 'text\u2028']) {
    assert.throws(() => validatePromptText(raw, true), ValidationError)
  }
  assert.throws(() => validatePromptText('  ', false), ValidationError)
})

test('all loopback hosts and real Pi connectivity bypass environment proxies', async (context) => {
  const requests: { body: unknown; auth?: string }[] = []
  const backend4 = await localServer(context, (_req, res) => res.end('local-v4'))
  const backend = await localServer(context, async (req, res) => {
    if (req.url === '/probe') { res.end('local'); return }
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push({ body: JSON.parse(raw), auth: req.headers.authorization })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish_reason] of [[{ content: 'OK' }, null], [{}, 'stop']] as const) {
      res.write(`data: ${JSON.stringify({ id: 'fixture', model: modelId, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  }, '::1')
  let proxied = 0
  const proxy = createServer((_request, response) => {
    proxied++
    response.writeHead(502).end()
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  context.after(() => proxy.close())
  const address = proxy.address()
  assert.ok(address && typeof address !== 'string')
  const previous = getGlobalDispatcher()
  const variables = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']
  const env = new Map(variables.map((key) => [key, process.env[key]]))
  const proxyUrl = `http://127.0.0.1:${address.port}`
  for (const key of variables) process.env[key] = proxyUrl
  const forcedProxy = new EnvHttpProxyAgent({ noProxy: '' })
  setGlobalDispatcher(forcedProxy)
  context.after(async () => {
    setGlobalDispatcher(previous)
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await forcedProxy.destroy()
  })

  // Verify the fixture would proxy an ordinary fetch, not just echo a local bypass.
  const control = await fetch(`http://127.0.0.1:${backend4}/probe`, { signal: AbortSignal.timeout(2000) })
  await control.text()
  assert.equal(control.status, 502)
  assert.equal(proxied, 1)
  proxied = 0

  const transport = makeModelTransport(new AbortController().signal)
  try {
    assert.equal(await (await transport.fetch(`http://127.0.0.1:${backend4}/probe`)).text(), 'local-v4')
    for (const host of ['[::1]', 'localhost']) {
      assert.equal(await (await transport.fetch(`http://${host}:${backend}/probe`)).text(), 'local')
    }
  } finally { await transport.close() }

  const directory = await mkdtemp(join(tmpdir(), 'damiao-probe-'))
  await writeFile(join(directory, 'models.json'), JSON.stringify(modelConfig(`http://[::1]:${backend}/v1`, 'fixture-key')))
  const token = 'b'.repeat(64)
  const daemon = await startTestDaemon({
    port: 0, config: Layer.succeed(DaemonConfig, { directory, token, piAgentDir: directory }),
  })
  context.after(async () => { await daemon.stop(); await rm(directory, { recursive: true, force: true }) })
  const gateway = daemon.server.address()
  assert.ok(gateway && typeof gateway !== 'string')
  const response = await makeModelTransport(new AbortController().signal)
  try {
    const post = () => response.fetch(`http://127.0.0.1:${gateway.port}/v1/system/brain-model/test`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    const result = await post()
    assert.equal(result.status, 200)
    assert.equal((await result.json() as { ok: boolean }).ok, true)
  } finally { await response.close() }
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.auth, 'Bearer fixture-key')
  const body = requests[0]!.body as Record<string, unknown>
  assert.equal(body.max_tokens ?? body.max_completion_tokens, 16)

  const singleton = await daemon.runtime.runPromise(PiModelRuntime)
  const runtime = await singleton.getRuntime()
  const physical = runtime.getPhysicalModel(provider, modelId)!
  let guardCalls = 0
  const result = await runtime.completeSimple(physical, {
    messages: [{ role: 'user', content: 'ping', timestamp: 0 }],
  }, {
    maxTokens: 16, maxRetries: 0,
    fetch: (url, init) => { guardCalls++; return singleton.fetch(url, init) },
  })
  assert.equal(result.stopReason, 'stop')
  assert.equal(guardCalls, 1)
  assert.equal(proxied, 0)
})

type Probe = Pick<ModelRuntime, 'getPhysicalModel' | 'checkAuth' | 'completeSimple' | 'settleCredentialWrites'>
test('connectivity classifies stop reasons and never returns provider error text', async () => {
  let settled = 0
  const probe = (content: unknown[], stopReason: string, errorMessage?: string) => ({
    getPhysicalModel: () => model,
    checkAuth: async () => ({}),
    completeSimple: async () => ({ stopReason, content, errorMessage }),
    settleCredentialWrites: async () => { settled++ },
  }) as unknown as Probe
  for (const [fixture, expected] of [
    [probe([{ type: 'text', text: 'OK' }], 'error', '401 fixture-private-key'), 'auth_invalid'],
    [probe([{ type: 'text', text: 'OK' }], 'aborted'), 'timeout'],
    [probe([{ type: 'text', text: ' ' }], 'stop'), 'model_error'],
    [probe([], 'error', '429 fixture-private-key'), 'rate_limited'],
    [probe([], 'error', 'ECONNREFUSED fixture-private-key'), 'network'],
  ] as const) {
    const result = await Effect.runPromise(testModelConnectivity(async () => fixture, input))
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.errorCode, expected)
    assert.ok(!JSON.stringify(result).includes('fixture-private-key'))
  }
  assert.equal(settled, 5)
})

test('connectivity timeout aborts Pi and settles credential writes at 15 virtual seconds', async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const started = yield* Deferred.make<AbortSignal>()
    const settled = yield* Deferred.make<void>()
    const fixture = {
      getPhysicalModel: () => model,
      checkAuth: async () => ({}),
      completeSimple: (...[_model, _context, options]: Parameters<Probe['completeSimple']>) => new Promise((_resolve, reject) => {
        const signal = options!.signal!
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        Effect.runSync(Deferred.succeed(started, signal))
      }),
      settleCredentialWrites: async () => { Effect.runSync(Deferred.succeed(settled, undefined)) },
    } as unknown as Probe
    const fiber = yield* testModelConnectivity(async () => fixture, input).pipe(Effect.forkScoped)
    const signal = yield* Deferred.await(started)
    yield* TestClock.adjust(14_999)
    assert.equal(signal.aborted, false)
    yield* TestClock.adjust(1)
    const result = yield* Fiber.join(fiber)
    assert.equal(signal.aborted, true)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.errorCode, 'timeout')
    yield* Deferred.await(settled)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())))
})
