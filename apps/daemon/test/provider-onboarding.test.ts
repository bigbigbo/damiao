import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  LocalRuntimesProbeSnapshot, ProviderAuthSessionSnapshot, ProviderCatalogSnapshot, ProviderModelsSnapshot,
  type EffectiveBrainModel, type ProviderCatalogItem,
} from '@damiao/contracts'
import { Effect, Layer, Schema } from 'effect'
import { LocalRuntimesProbe } from '../src/contexts/brain/local-runtimes-probe.js'
import { PiModelRuntime } from '../src/contexts/brain/pi-model-runtime.js'
import { createDaemon } from '../src/edge/server.js'
import { DaemonConfig } from '../src/platform/config.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'

const modelId = 'fixture-chat'
const baseUrl = 'https://relay.invalid/v1'
const model = { id: modelId, name: 'Chat', reasoning: true, input: ['text', 'image'], contextWindow: 8192, maxTokens: 512 }
const definition = { api: 'openai-completions', baseUrl, models: [model] }
const custom = { ...definition, name: 'Local Model', baseUrl: 'http://[::1]:8000/v1', models: [{ id: modelId }] }
const relay = {
  baseUrl, modelId, explicitApi: 'openai-completions', baseModelRef: null, selectAsActiveBrain: false,
  credential: { mode: 'stored_key', apiKey: 'fixture$LITERAL' },
}
const token = 'a'.repeat(64)
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
const authSession = Schema.decodeUnknownSync(ProviderAuthSessionSnapshot)
type RelayResult = { providerId: string; provider: ProviderCatalogItem; effectiveBrainModel: EffectiveBrainModel }
type BrainModelResult = { effectiveBrainModel: EffectiveBrainModel }

async function fixture(context: TestContext, configure?: (files: { modelsPath: string; authPath: string; journal: string }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'damiao-provider-onboarding-'))
  const directory = join(root, 'state')
  const pi = join(root, 'pi')
  const modelsPath = join(pi, 'models.json')
  const authPath = join(pi, 'auth.json')
  const journal = join(pi, 'pending-relay-tx.json')
  const saved = process.env.PI_OFFLINE
  process.env.PI_OFFLINE = '1'
  let stop: (() => Promise<void>) | undefined
  context.after(async () => {
    try { await stop?.() } finally {
      if (saved === undefined) delete process.env.PI_OFFLINE
      else process.env.PI_OFFLINE = saved
      await rm(root, { force: true, recursive: true })
    }
  })
  await mkdir(pi)
  await configure?.({ modelsPath, authPath, journal })
  const daemon = await createDaemon({
    config: Layer.succeed(DaemonConfig, { directory, token, piAgentDir: pi, home: join(root, 'home') }),
    miniApp: { autoRefresh: false }, connectors: { autoPoll: false },
  })
  stop = daemon.stop
  const models = await daemon.runtime.runPromise(Effect.service(PiModelRuntime))
  const request = async <T = { error: string }>(method: string, route: string, status: number, body?: unknown, authenticated = true) => {
    const response = await daemon.app.request(`/v1/system${route}`, {
      method, headers: authenticated ? headers : { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const payload = await response.json()
    assert.equal(response.status, status, JSON.stringify(payload))
    return payload as T
  }
  const cursor = () => daemon.runtime.runPromise(SqliteStore.use((store) => Effect.map(store.eventBounds, (bounds) => bounds.maxSeq)))
  return { ...daemon, directory, pi, modelsPath, authPath, journal, models, request, cursor,
    json: async (path: string) => JSON.parse(await readFile(path, 'utf8')),
  }
}

test('relay allocation covers the four independent occupancies and creates a single isolated entry', async (context) => {
  const f = await fixture(context, async ({ modelsPath, authPath }) => {
    await writeFile(modelsPath, JSON.stringify({
      unknown: { n: 1, note: '// and /* inside a JSON string are not comments' },
      providers: { 'relay-fixture-chat': { ...definition, future: ['preserve'] } },
    }))
    await writeFile(authPath, JSON.stringify({ 'relay-fixture-chat-2': { type: 'api_key', key: 'unrelated-fixture' } }))
  })
  const runtime = await f.models.getRuntime()
  const getProviders = runtime.getProviders.bind(runtime)
  const refresh = runtime.refresh.bind(runtime)
  const registrationRefreshes: ReturnType<typeof refresh>[] = []
  runtime.refresh = (...args) => {
    const pending = refresh(...args)
    registrationRefreshes.push(pending)
    return pending
  }
  runtime.registerProvider('relay-fixture-chat-3', { name: 'Registered', api: 'openai-completions', baseUrl, models: [] })
  await Promise.all(registrationRefreshes)
  runtime.refresh = refresh
  // Isolate the models.json and registry sets from the getProviders() set.
  runtime.getProviders = () => getProviders().filter(({ id }) => id !== 'relay-fixture-chat' && id !== 'relay-fixture-chat-3')
  for (const id of ['relay-fixture-chat', 'relay-fixture-chat-2', 'relay-fixture-chat-3', 'openai']) {
    assert.match((await f.request('POST', '/relay-providers', 409, { ...relay, providerId: id })).error, /ID 已被占用/)
  }
  const response = await f.request<RelayResult>('POST', '/relay-providers', 201, { ...relay, selectAsActiveBrain: true })
  assert.equal(response.providerId, 'relay-fixture-chat-4')
  assert.equal(response.effectiveBrainModel.modelReady, true)
  assert.equal(response.provider.authStatus.source, 'stored')
  const disk = await f.json(f.modelsPath)
  assert.deepEqual(disk.unknown, { n: 1, note: '// and /* inside a JSON string are not comments' })
  assert.deepEqual(disk.providers['relay-fixture-chat'].future, ['preserve'])
  assert.equal(disk.providers[response.providerId].apiKey, undefined)
  assert.equal((await f.json(f.authPath))[response.providerId].key, 'fixture$$LITERAL')
  assert.equal((await runtime.getAuth(response.providerId))?.auth.apiKey, 'fixture$LITERAL')
  for (const path of [f.modelsPath, f.authPath]) assert.equal((await stat(path)).mode & 0o777, 0o600)
  assert(!(await readdir(f.pi)).includes('pending-relay-tx.json'))
  assert(!JSON.stringify(response).includes('LITERAL'))
  const catalog = Schema.decodeUnknownSync(ProviderCatalogSnapshot)(await f.request('GET', '/providers?refresh=1', 200))
  assert.equal(catalog.providers.find(({ id }) => id === 'openai')?.origin, 'builtin')
  assert.equal(catalog.providers.find(({ id }) => id === 'relay-fixture-chat-3')?.origin, 'extension')
  assert.deepEqual(Schema.decodeUnknownSync(ProviderModelsSnapshot)(
    await f.request('GET', `/providers/${response.providerId}/models`, 200),
  ).models.map(({ id }) => id), [modelId])
  await f.request('GET', '/providers/unknown/models', 404)
})

test('relay schema and safety gates reject extra fields, malformed or uncomposable configuration, symlinks and command input', async (context) => {
  const f = await fixture(context)
  for (const route of ['/providers', '/local-runtimes/probe', '/provider-auth/sessions']) {
    await f.request('GET', route, 401, undefined, false)
  }
  await f.request('POST', '/relay-providers', 401, relay, false)
  const probe = await f.runtime.runPromise(Effect.service(LocalRuntimesProbe))
  const emptyProbe = { candidates: [], checkedAt: new Date(0).toISOString() }
  probe.probe = Effect.succeed(emptyProbe)
  assert.deepEqual(Schema.decodeUnknownSync(LocalRuntimesProbeSnapshot)(
    await f.request('GET', '/local-runtimes/probe', 200),
  ), emptyProbe)
  const extra = await f.request('POST', '/relay-providers', 400, { ...relay, credential: {
    ...relay.credential, envVarName: 'FIXTURE_SHOULD_NOT_APPEAR',
  } })
  assert(!JSON.stringify(extra).includes('FIXTURE_SHOULD_NOT_APPEAR'))
  await f.request('POST', '/relay-providers', 400, { ...relay, credential: { mode: 'stored_key', apiKey: '!command' } })
  for (const baseUrl of ['https://relay.invalid?', 'https://relay.invalid#', 'https://user:pass@relay.invalid', 'http://relay.invalid']) {
    await f.request('POST', '/relay-providers', 400, { ...relay, baseUrl })
  }
  const rejected = [
    [f.modelsPath, '{"providers":{"broken":'],
    [f.modelsPath, '{"providers":{"broken":{"models":1}}}'],
    [f.modelsPath, '{"providers":{"broken":{"models":[{"id":"orphan","api":"openai-completions"}]}}}'],
    [f.authPath, '{"old":'],
    [f.authPath, '{"old":{"type":"oauth","access":"invalid"}}'],
  ] as const
  for (const [path, original] of rejected) {
    await writeFile(path, original)
    await f.request('POST', '/relay-providers', 409, { ...relay, providerId: 'broken' })
    assert.equal(await readFile(path, 'utf8'), original)
    assert(!(await readdir(f.pi)).includes('pending-relay-tx.json'))
    await rm(path)
  }
  await writeFile(f.authPath, '{}')
  await symlink(f.authPath, f.modelsPath)
  await f.request('POST', '/relay-providers', 409, relay)
  assert.equal(await readFile(f.authPath, 'utf8'), '{}')
})

test('models JSONC remains visible but all shared-file writes reject nonstandard JSON byte-for-byte', async (context) => {
  const f = await fixture(context)
  const id = 'fixture-local'
  const providers = JSON.stringify({ [id]: definition })
  const credential = { [id]: { type: 'api_key', key: 'fixture-existing' } }
  const auth = `\uFEFF${JSON.stringify(credential)}\n`
  await writeFile(f.authPath, auth)
  const checkNoWrites = async (models: string, auth: string, file: string) => {
    const fingerprint = async () => Promise.all([f.modelsPath, f.authPath].map(async (path) => {
      const { ino, mtimeNs } = await stat(path, { bigint: true })
      return { bytes: await readFile(path), ino, mtimeNs }
    }))
    const original = await fingerprint()
    const path = `/custom-providers/${id}`
    for (const [method, route, body] of [
      ['POST', '/relay-providers', relay],
      ['PUT', path, { ...custom, authMode: 'none' }],
      ['DELETE', path, undefined],
      ['DELETE', `/providers/${id}/auth?confirmShared=1`, undefined],
      ['POST', '/provider-auth/sessions', { providerId: id, method: 'api_key', confirmOverwrite: true }],
    ] as const) {
      assert.ok((await f.request(method, route, 409, body)).error.includes(file))
      assert.deepEqual(await fingerprint(), original)
    }
    await assert.rejects(f.models.storeApiKey(id, 'fixture-other'), { _tag: 'ConflictError', message: new RegExp(file) })
    assert.deepEqual(await fingerprint(), original)
    assert.deepEqual(original.map(({ bytes }) => bytes), [Buffer.from(models), Buffer.from(auth)])
    await assert.rejects(stat(f.journal), { code: 'ENOENT' })
  }
  for (const models of [
    `{\n // Keep this note.\n "providers":${providers}\n}\n`,
    `{/* Keep this note. */"providers":${providers}}\n`,
    `{"providers":${providers},}\n`,
  ]) {
    await writeFile(f.modelsPath, models)
    const { providers } = Schema.decodeUnknownSync(ProviderCatalogSnapshot)(await f.request('GET', '/providers', 200))
    assert.equal(providers.find((provider) => provider.id === id)?.editableCustom, false)
    await checkNoWrites(models, auth, 'models.json')
  }
  const models = `{"providers":${providers}}\n`
  await writeFile(f.modelsPath, models)
  const plainAuth = JSON.stringify(credential)
  for (const invalid of [`// Keep this note.\n${plainAuth}`, `${plainAuth.slice(0, -1)},}\n`]) {
    await writeFile(f.authPath, invalid)
    await checkNoWrites(models, invalid, 'auth.json')
  }
})

test('command-configured providers are read-only even when a shared credential could be deleted', async (context) => {
  const models = JSON.stringify({ providers: {
    'command-key': { ...definition, apiKey: '!fixture-command-not-executed' },
    'command-header': { ...definition, headers: { 'X-Fixture': '!fixture-command-not-executed' } },
  } })
  const auth = JSON.stringify({ 'command-header': { type: 'api_key', key: 'fixture-existing' } })
  const f = await fixture(context, async ({ modelsPath, authPath }) => {
    await writeFile(modelsPath, models)
    await writeFile(authPath, auth)
  })
  const catalog = Schema.decodeUnknownSync(ProviderCatalogSnapshot)(await f.request('GET', '/providers', 200))
  assert.equal(catalog.providers.find(({ id }) => id === 'command-key')?.authStatus.source, 'models_json_command')
  for (const id of ['command-key', 'command-header']) {
    assert.equal(catalog.providers.find((provider) => provider.id === id)?.editableCustom, false)
    const route = `/custom-providers/${id}`
    await f.request('PUT', route, 409, { ...custom, authMode: 'none' })
    await f.request('DELETE', route, 409)
    assert.deepEqual(await readFile(f.modelsPath), Buffer.from(models))
    assert.deepEqual(await readFile(f.authPath), Buffer.from(auth))
    await assert.rejects(stat(f.journal), { code: 'ENOENT' })
  }
})

test('environment relays resolve a real env reference, never rewrite or create auth.json, and clone only model capabilities', async (context) => {
  const env = 'DAMIAO_FIXTURE_RELAY_TOKEN'
  const before = process.env[env]
  process.env[env] = 'fixture-environment-value'
  context.after(() => { if (before === undefined) delete process.env[env]; else process.env[env] = before })
  const f = await fixture(context, ({ modelsPath }) => writeFile(modelsPath, JSON.stringify({ providers: {
    baseline: { ...definition, baseUrl: 'https://source.invalid/v1', headers: { 'X-Fixture': 'value' },
      models: [{ ...model, baseUrl: 'https://model-source.invalid', headers: { 'X-Model-Fixture': 'value' },
        samplingParams: { url: 'https://another.invalid' }, extra: 'opaque' }] },
  } })))
  const body = { ...relay, credential: { mode: 'env_var', envVarName: env }, explicitApi: undefined,
    baseModelRef: { provider: 'baseline', modelId }, providerId: 'cloned' }
  const first = await f.request<RelayResult>('POST', '/relay-providers', 201, body)
  assert.equal(first.provider.authStatus.source, 'environment')
  await assert.rejects(stat(f.authPath), { code: 'ENOENT' })
  const snapshot = await f.json(f.modelsPath)
  assert.deepEqual(snapshot.providers.cloned, {
    name: modelId, baseUrl, api: definition.api, apiKey: `$${env}`, models: [
      { id: modelId, name: modelId, reasoning: true, input: ['text', 'image'], contextWindow: 8192, maxTokens: 512 },
    ],
  })
  const runtime = await f.models.getRuntime()
  assert.equal((await runtime.getAuth('cloned'))?.auth.apiKey, 'fixture-environment-value')
  await f.request('DELETE', '/providers/cloned/auth?confirmShared=1', 409)
  await writeFile(f.authPath, '{ "other": {"type":"api_key","key":"fixture-other"} }\n')
  const original = await readFile(f.authPath)
  const file = await stat(f.authPath, { bigint: true })
  await f.request('POST', '/relay-providers', 201, { ...body, providerId: 'another' })
  const after = await stat(f.authPath, { bigint: true })
  assert.equal(after.ino, file.ino)
  assert.equal(after.mtimeNs, file.mtimeNs)
  assert.deepEqual(await readFile(f.authPath), original)
  delete process.env[env]
  await f.request('POST', '/relay-providers', 409, { ...body, providerId: 'missing-env' })
  assert.equal((await f.json(f.modelsPath)).providers['missing-env'], undefined)
  assert.deepEqual(await readFile(f.authPath), original)
})

test('stored relay refuses auth baseUrl drift and rolls back both exact file snapshots', async (context) => {
  const originalModels = '{ "providers": {}, "extra": true }\n'
  const originalAuth = '{ "other": { "type": "api_key", "key": "other-fixture" } }\n'
  const f = await fixture(context, async ({ modelsPath, authPath }) => {
    await writeFile(modelsPath, originalModels)
    await writeFile(authPath, originalAuth)
  })
  const runtime = await f.models.getRuntime()
  const original = runtime.getAuth.bind(runtime)
  runtime.getAuth = async (target: Parameters<typeof runtime.getAuth>[0] | string, options) => {
    const resolved = typeof target === 'string' ? await original(target, options) : await original(target, options)
    if (typeof target !== 'string' && target.provider === 'drift' && resolved) {
      assert.equal((await stat(f.journal)).mode & 0o777, 0o600)
      assert.equal((await f.json(f.authPath)).drift.type, 'api_key')
      return { ...resolved, auth: { ...resolved.auth, baseUrl: 'https://different.invalid/' } }
    }
    return resolved
  }
  await f.request('POST', '/relay-providers', 409, { ...relay, providerId: 'drift' })
  assert.equal(await readFile(f.modelsPath, 'utf8'), originalModels)
  assert.equal(await readFile(f.authPath, 'utf8'), originalAuth)
  await assert.rejects(stat(f.journal), { code: 'ENOENT' })
  assert.equal(runtime.getPhysicalModel('drift', modelId), undefined)
})

test('custom provider no-auth projection clears a stored key, preserves unknown fields, and deleting clears auth and emits an update', async (context) => {
  const id = 'fixture-local'
  const path = `/custom-providers/${id}`
  const f = await fixture(context)
  for (const method of ['PUT', 'DELETE']) {
    await f.request(method, '/custom-providers/openai', 409, method === 'PUT' ? { ...custom, authMode: 'none' } : undefined)
  }
  await f.request('PUT', path, 400, { ...custom, authMode: 'none', extra: 'no' })
  await f.request('PUT', path, 400, { ...custom, authMode: 'none', providerId: 'wrong' })
  const stored = await f.request<ProviderCatalogItem>('PUT', path, 200, { ...custom, authMode: 'stored_key', apiKey: 'fixture-store' })
  assert.equal(stored.customAuthMode, 'stored_key')
  const disk = await f.json(f.modelsPath)
  Object.assign(disk.providers[id], { future: { marker: true }, modelOverrides: { [modelId]: { name: 'Override' } } })
  disk.providers[id].models[0].future = 'metadata'
  await writeFile(f.modelsPath, JSON.stringify(disk))

  const result = await f.request<ProviderCatalogItem>('PUT', path, 200, { ...custom, authMode: 'none' })
  assert.equal(result.customAuthMode, 'none')
  assert.equal(result.authStatus.configured, true)
  const none = (await f.json(f.modelsPath)).providers[id]
  assert.equal(none.apiKey, 'damiao-no-auth')
  assert.equal(none.authHeader, false)
  assert.deepEqual(none.future, { marker: true })
  assert.equal(none.models[0].future, 'metadata')
  assert.equal(none.modelOverrides[modelId].name, 'Override')
  assert.equal((await f.json(f.authPath))[id], undefined)

  await f.request('PUT', path, 200, { ...custom, authMode: 'stored_key', apiKey: 'fixture-store' })
  await f.request('PUT', '/brain-model', 200, { provider: id, modelId })
  const cursor = await f.cursor()
  const deleted = await f.request<BrainModelResult>('DELETE', path, 200)
  assert.equal(deleted.effectiveBrainModel.authStatus, 'model_missing')
  assert.equal((await f.json(f.authPath))[id], undefined)
  assert.equal((await f.json(f.modelsPath)).providers[id], undefined)
  const events = await f.runtime.runPromise(SqliteStore.use((store) => store.eventsAfter(cursor)))
  assert.deepEqual(events.map(({ type, summary }) => ({ type, summary })), [{ type: 'brain.model_updated', summary: deleted }])
})

test('startup rolls back unapplied, partly applied and fully applied uncommitted journals', async (context) => {
  const models = '{\n // A journal written before strict writes must preserve this comment.\n "providers": {}\n}\n'
  const changedModels = '{"providers":{"pending":{}}}'
  const auth = '{ "keep": {"type": "api_key", "key": "keep-fixture"} }\n'
  const changedAuth = '{ "pending": {"type": "api_key", "key": "pending-fixture"} }\n'
  const digest = (raw: string) => createHash('sha256').update(`\x01${raw}`).digest('hex')
  for (const [phase, modelsOnDisk, authOnDisk] of [
    ['prepared', models, auth],
    ['auth published', models, changedAuth],
    ['both published', changedModels, changedAuth],
    ['external edit', '{ "providers": {}, "external": true }\n', changedAuth],
  ] as const) await context.test(phase, async (subtest) => {
    const f = await fixture(subtest, async ({ modelsPath, authPath, journal }) => {
      await writeFile(modelsPath, modelsOnDisk)
      await writeFile(authPath, authOnDisk)
      await writeFile(journal, JSON.stringify({
        models: { before: models, after: digest(changedModels) },
        auth: { before: auth, after: digest(changedAuth) },
      }), { mode: 0o600 })
    })
    if (phase === 'external edit') {
      await f.request('POST', '/relay-providers', 409, relay)
      assert.equal(await readFile(f.modelsPath, 'utf8'), modelsOnDisk)
      assert.equal(await readFile(f.authPath, 'utf8'), authOnDisk)
      assert.equal((await stat(f.journal)).isFile(), true)
    } else {
      assert.equal(await readFile(f.modelsPath, 'utf8'), models)
      assert.equal(await readFile(f.authPath, 'utf8'), auth)
      await assert.rejects(stat(f.journal), { code: 'ENOENT' })
    }
  })
})

test('native Pi login saves a key with no redundant refresh, auto-selects only once, and emits only the durable SSE event', async (context) => {
  const f = await fixture(context, ({ modelsPath }) => writeFile(modelsPath, JSON.stringify({
    providers: { first: definition, second: definition },
  })))
  const runtime = await f.models.getRuntime()
  const refresh = runtime.refresh.bind(runtime)
  const piLogin = runtime.login.bind(runtime)
  let refreshes = 0
  runtime.refresh = (...args) => { refreshes++; return refresh(...args) }
  runtime.login = (id, method, interaction, options) => {
    assert.equal(options?.agentName, 'Damiao')
    assert.equal(options?.getDeviceId?.(), f.models.deviceId)
    return piLogin(id, method, interaction, options)
  }
  const wait = async (id: string, status: ProviderAuthSessionSnapshot['status']) => {
    for (let attempt = 0; attempt < 30; attempt++) {
      const state = authSession(await f.request('GET', `/provider-auth/sessions/${id}`, 200))
      if (state.status === status) return state
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    assert.fail(`Missing state ${status}`)
  }
  const cursor = await f.cursor()
  const streamAbort = new AbortController()
  const stream = await f.app.request(`/v1/events/stream?after=${cursor}`, { headers, signal: streamAbort.signal })
  assert.equal(stream.status, 200)
  const reader = stream.body!.getReader()
  context.after(() => { streamAbort.abort() })
  assert.match(Buffer.from((await reader.read()).value!).toString(), /: connected/)
  async function login(providerId: string) {
    const start = authSession(await f.request('POST', '/provider-auth/sessions', 201, { providerId, method: 'api_key' }))
    const prompt = (await wait(start.sessionId, 'awaiting_input')).activePrompt!
    const endpoint = `/provider-auth/sessions/${start.sessionId}`
    await f.request('POST', `${endpoint}/respond`, 400, { promptId: prompt.promptId, value: 'extra', nope: true })
    await f.request('POST', `${endpoint}/respond`, 409, { promptId: 'stale', value: 'ignored' })
    await f.request('POST', `${endpoint}/respond`, 200, { promptId: prompt.promptId, value: 'fixture$EXAMPLE' })
    return wait(start.sessionId, 'succeeded')
  }
  assert.deepEqual((await login('first')).autoSelectedModel, { provider: 'first', modelId })
  const decoder = new TextDecoder()
  let frame = ''
  while (!frame.includes('\n\n')) frame += decoder.decode((await reader.read()).value, { stream: true })
  assert.match(frame, /"type":"brain.model_updated"/)
  assert.doesNotMatch(frame, /\bevent:|fixture\$EXAMPLE|awaiting_input/)
  streamAbort.abort()
  await reader.cancel()
  assert.equal((await login('second')).autoSelectedModel, null)
  assert.equal(refreshes, 0)
  assert.equal((await f.models.configStore.getConfig()).provider, 'first')
  assert.equal((await runtime.getAuth('first'))?.auth.apiKey, 'fixture$EXAMPLE')
  await f.request('POST', '/provider-auth/sessions', 409, { providerId: 'first', method: 'api_key' })
  await f.request('DELETE', '/providers/first/auth', 409)
  const signout = await f.request<BrainModelResult>('DELETE', '/providers/first/auth?confirmShared=1', 200)
  const effective: EffectiveBrainModel = signout.effectiveBrainModel
  assert.equal(effective.authStatus, 'auth_missing')
  assert.equal(effective.provider, 'first')
  assert.equal(refreshes, 0)
  const cancelled = authSession(await f.request('POST', '/provider-auth/sessions', 201, { providerId: 'first', method: 'api_key' }))
  const cancel = `/provider-auth/sessions/${cancelled.sessionId}/cancel`
  await wait(cancelled.sessionId, 'awaiting_input')
  await f.request('POST', cancel, 400, { extra: 'no' })
  assert.equal(authSession(await f.request('POST', cancel, 200)).status, 'cancelled')
  assert.equal(authSession(await f.request('POST', cancel, 200)).status, 'cancelled')

  await rmdir(join(f.directory, 'daemon.lock'))
  await f.request('POST', '/relay-providers', 503, relay)
  await f.request('POST', '/provider-auth/sessions', 503, { providerId: 'first', method: 'api_key' })
  await f.request('DELETE', '/providers/second/auth?confirmShared=1', 503)
  assert.equal((await f.json(f.authPath)).second.type, 'api_key')
})

test('ordinary reads detect creation, atomic replacement and removal of auth.json, and reject symlinks', async (context) => {
  const f = await fixture(context, ({ modelsPath }) => writeFile(modelsPath, JSON.stringify({
    providers: { external: definition, second: definition },
  })))
  const authStatus = async (id: string) => {
    const catalog = Schema.decodeUnknownSync(ProviderCatalogSnapshot)(await f.request('GET', '/providers', 200))
    return catalog.providers.find((provider) => provider.id === id)?.authStatus
  }
  assert.equal((await authStatus('external'))?.configured, false)
  await f.request('PUT', '/brain-model', 422, { provider: 'external', modelId })
  await writeFile(f.authPath, '\uFEFF{"external":{"type":"api_key","key":"fixture-external"}}')
  assert.equal((await authStatus('external'))?.source, 'stored')
  await f.request('PUT', '/brain-model', 200, { provider: 'external', modelId })

  const replacement = join(f.pi, 'external-replacement.json')
  await writeFile(replacement, '{"second":{"type":"api_key","key":"fixture-other"}}')
  await rename(replacement, f.authPath)
  assert.equal((await authStatus('external'))?.configured, false)
  assert.equal((await authStatus('second'))?.source, 'stored')
  await rm(f.authPath)
  assert.equal((await authStatus('second'))?.configured, false)

  await writeFile(replacement, '{"second":{"type":"api_key","key":"fixture-other"}}')
  await symlink(replacement, f.authPath)
  await assert.rejects(f.models.getRuntime(), { _tag: 'ConflictError', message: /auth\.json/ })
  const catalog = Schema.decodeUnknownSync(ProviderCatalogSnapshot)(await f.request('GET', '/providers', 200))
  assert.ok(catalog.modelsJsonError)
  assert.equal(catalog.providers.find(({ id }) => id === 'second')?.authStatus.configured, false)
})

test('login does not acknowledge unrelated auth.json edits made while waiting for input', async (context) => {
  const f = await fixture(context, ({ modelsPath }) => writeFile(modelsPath, JSON.stringify({
    providers: { first: definition, external: definition },
  })))
  const runtime = await f.models.getRuntime()
  await f.models.login('first', 'api_key', {
    notify() {},
    async prompt() {
      await writeFile(f.authPath, '{"external":{"type":"api_key","key":"fixture-external"}}')
      return 'fixture-login'
    },
  })
  assert.equal(runtime.hasConfiguredAuth('first'), true)
  assert.equal(runtime.hasConfiguredAuth('external'), false)
  assert.equal((await f.models.getRuntime()).getProviderAuthStatus('external').source, 'stored')
})

test('catalog reads during SDK credential settlement do not start a redundant refresh', async (context) => {
  const f = await fixture(context, ({ modelsPath }) => writeFile(modelsPath, JSON.stringify({
    providers: { first: definition },
  })))
  const runtime = await f.models.getRuntime()
  const sdkLogin = runtime.login.bind(runtime)
  const refresh = runtime.refresh.bind(runtime)
  let markWritten!: () => void
  let settle!: () => void
  const written = new Promise<void>((resolve) => { markWritten = resolve })
  const settled = new Promise<void>((resolve) => { settle = resolve })
  let refreshes = 0
  runtime.refresh = (...args) => { refreshes++; return refresh(...args) }
  runtime.login = async (...args) => {
    const result = await sdkLogin(...args)
    markWritten()
    await settled
    return result
  }
  const login = f.models.login('first', 'api_key', { notify() {}, prompt: async () => 'fixture-login' })
  try {
    await Promise.race([written, login])
    const inFlightRead = f.models.getRuntime()
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(refreshes, 0)
    settle()
    assert.equal((await inFlightRead).getProviderAuthStatus('first').source, 'stored')
  } finally {
    settle()
    await login
  }
  assert.equal(refreshes, 0)
})
