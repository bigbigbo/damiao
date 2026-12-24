import assert from 'node:assert/strict'
import test from 'node:test'
import { ConflictError, NotFoundError, ValidationError, type ProviderAuthSessionSnapshot } from '@damiao/contracts'
import { CredentialSynchronizationError } from '@earendil-works/pi-coding-agent'
import { Clock, Effect, Fiber, Random } from 'effect'
import { TestClock } from 'effect/testing'
import { makeProviderAuthSessions } from '../src/contexts/brain/provider-auth-sessions.js'
import type { AuthInteraction } from '../src/contexts/brain/provider-auth-interaction.js'

const tick = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
const minute = 60_000
type Sessions = Effect.Success<ReturnType<typeof makeProviderAuthSessions>>
const waitFor = (sessions: Sessions, id: string, status: ProviderAuthSessionSnapshot['status']) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 20; attempt++) {
      const state = sessions.get(id)
      if (state.status === status) return state
      yield* tick
    }
    assert.fail(`Expected ${status}, received ${sessions.get(id).status}`)
  })

function fixture() {
  const lifecycle = new AbortController()
  const flows = new Map<string, {
    interaction: AuthInteraction
    resolve: () => void
    reject: (error: unknown) => void
  }>()
  const sessions = makeProviderAuthSessions({
    signal: lifecycle.signal,
    prepare: async () => {},
    login: async (id, _method, interaction) => new Promise<void>((resolve, reject) => {
      flows.set(id, { interaction, resolve, reject })
      if (id !== 'controlled') {
        interaction.signal!.addEventListener('abort', () => reject(interaction.signal!.reason), { once: true })
      }
    }),
    onLogin: (provider) => Effect.succeed({ provider, modelId: 'fixture-chat' }),
  })
  return { lifecycle, flows, sessions }
}

test('OAuth locks globally, API keys lock per provider, and locks survive abort until SDK cleanup settles', async () => {
  const f = fixture()
  await Effect.runPromise(Effect.gen(function* () {
    const sessions = yield* f.sessions
    const oauth = { providerId: 'controlled', method: 'oauth' as const }
    const start = yield* sessions.start(oauth)
    const id = start.snapshot.sessionId
    assert.equal(start.created, true)
    assert.equal((yield* sessions.start(oauth)).snapshot.sessionId, id)
    assert.equal((yield* sessions.start(oauth)).created, false)
    const conflict = (input: Parameters<Sessions['start']>[0]) => sessions.start(input).pipe(Effect.flip)
    assert.ok((yield* conflict({ providerId: 'second', method: 'oauth' })) instanceof ConflictError)
    assert.ok((yield* conflict({ providerId: 'controlled', method: 'api_key' })) instanceof ConflictError)
    const api = yield* sessions.start({ providerId: 'second', method: 'api_key' })
    assert.equal((yield* sessions.start({ providerId: 'second', method: 'api_key' })).snapshot.sessionId, api.snapshot.sessionId)
    assert.equal((yield* sessions.start({ providerId: 'third', method: 'api_key' })).created, true)
    yield* tick
    const cancelled = yield* sessions.cancel(id).pipe(Effect.forkScoped)
    try {
      yield* tick
      assert.equal(f.flows.get('controlled')?.interaction.signal?.aborted, true)
      assert.ok((yield* conflict(oauth)) instanceof ConflictError)
      assert.ok((yield* conflict({ providerId: 'unrelated', method: 'oauth' })) instanceof ConflictError)
    } finally { f.flows.get('controlled')?.reject(syncError('controlled')) }
    const terminal = yield* Fiber.join(cancelled)
    assert.equal(terminal.status, 'cancelled')
    assert.match(terminal.warning!, /auth\.json/)
    assert.deepEqual(yield* sessions.cancel(id), terminal)
    assert.equal((yield* sessions.start({ providerId: 'unrelated', method: 'oauth' })).created, true)
    f.flows.get('second')!.reject(syncError('second'))
    const warned = yield* waitFor(sessions, api.snapshot.sessionId, 'synced_with_warning')
    assert.ok(warned.warning && !JSON.stringify(warned).includes('fixture-secret'))
    assert.equal(sessions.list().some((session) => session.sessionId === id), false)
    yield* TestClock.adjust(retention - 1)
    assert.equal(sessions.get(id).status, 'cancelled')
    yield* TestClock.adjust(1)
    assert.throws(() => sessions.get(id), NotFoundError)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Random.withSeed('fixture-sessions')))
})

const retention = 2 * minute
const syncError = (id: string) => new CredentialSynchronizationError(id, 'login', { type: 'api_key', key: 'fixture-secret' }, {})

test('start expires a due lease before the timer wakes and rejects reuse until the SDK settles', async () => {
  for (const contender of [
    { providerId: 'controlled', method: 'api_key' },
    { providerId: 'controlled', method: 'oauth' },
    { providerId: 'other', method: 'oauth' },
  ] as const) {
    const f = fixture()
    let now = 0
    // Advance observed time without waking the timer fiber.
    const clock = await Effect.runPromise(Clock.clockWith(Effect.succeed))
    const frozenTimer: Clock.Clock = { ...clock, currentTimeMillisUnsafe: () => now,
      currentTimeMillis: Effect.sync(() => now), sleep: () => Effect.never }
    await Effect.runPromise(Effect.gen(function* () {
      const sessions = yield* f.sessions
      const { snapshot } = yield* sessions.start({ ...contender, providerId: 'controlled' })
      yield* tick
      const flow = f.flows.get('controlled')!
      try {
        now = Date.parse(snapshot.expiresAt)
        assert.equal(flow.interaction.signal?.aborted, false)
        assert.ok((yield* sessions.start(contender).pipe(Effect.flip)) instanceof ConflictError)
        assert.equal(flow.interaction.signal?.aborted, true)
      } finally { flow.reject(new Error('SDK cleanup settled')) }
      yield* waitFor(sessions, snapshot.sessionId, 'expired')
      const next = yield* sessions.start(contender)
      assert.equal(next.created, true)
      yield* tick
      f.flows.get(contender.providerId)!.resolve()
      yield* waitFor(sessions, next.snapshot.sessionId, 'succeeded')
    }).pipe(Effect.scoped, Effect.provideService(Clock.Clock, frozenTimer)))
  }
})

test('多步提示支持空回车、严格输入、通知与回调抢先中止', async () => {
  const f = fixture()
  await Effect.runPromise(Effect.gen(function* () {
    const sessions = yield* f.sessions
    const { snapshot: { sessionId: id } } = yield* sessions.start({ providerId: 'fixture', method: 'oauth' })
    yield* tick
    const flow = f.flows.get('fixture')!
    flow.interaction.notify({ type: 'info', message: 'Use the provider site', links: [
      { url: 'https://login.invalid/help' }, { url: 'javascript:ignored' },
    ] })
    flow.interaction.notify({ type: 'progress', message: 'Waiting' })
    flow.interaction.notify({ type: 'auth_url', url: 'https://login.invalid/start?state=fixture' })
    flow.interaction.notify({ type: 'device_code', userCode: 'CODE', verificationUri: 'https://login.invalid/device',
      intervalSeconds: 2, expiresInSeconds: 900 })
    const external = sessions.get(id)
    assert.equal(external.status, 'awaiting_external')
    assert.deepEqual(external.notices.map(({ type }) => type), ['info', 'progress', 'auth_url', 'device_code'])
    assert.equal(external.notices[0]?.type === 'info' && external.notices[0].links.length, 1)

    const text = flow.interaction.prompt({ type: 'text', message: 'Press Enter to continue' })
    const input = sessions.get(id).activePrompt!
    assert.equal(input.type === 'text' && input.allowEmpty, true)
    assert.throws(() => sessions.respond(id, { promptId: input.promptId, value: '\n' }), ValidationError)
    assert.equal(sessions.respond(id, { promptId: input.promptId, value: '' }).status, 'verifying')
    assert.equal(yield* Effect.promise(() => text), '')

    const select = flow.interaction.prompt({ type: 'select', message: 'Select account', options: [{ id: 'one', label: 'One' }] })
    const selectId = sessions.get(id).activePrompt!.promptId
    assert.throws(() => sessions.respond(id, { promptId: input.promptId, value: 'one' }), ConflictError)
    assert.throws(() => sessions.respond(id, { promptId: selectId, value: 'two' }), ValidationError)
    sessions.respond(id, { promptId: selectId, value: 'one' })
    assert.equal(yield* Effect.promise(() => select), 'one')

    const abort = new AbortController()
    const manual = flow.interaction.prompt({ type: 'manual_code', message: 'Callback or paste code', signal: abort.signal })
    const lost = assert.rejects(manual, /callback won/)
    const manualId = sessions.get(id).activePrompt!.promptId
    assert.throws(() => sessions.respond(id, { promptId: manualId, value: ' ' }), ValidationError)
    abort.abort(new Error('callback won'))
    yield* Effect.promise(() => lost)
    assert.equal(sessions.get(id).status, 'awaiting_external')
    assert.throws(() => sessions.respond(id, { promptId: manualId, value: 'late' }), ConflictError)

    const secret = flow.interaction.prompt({ type: 'secret', message: 'Key' })
    const secretId = sessions.get(id).activePrompt!.promptId
    assert.throws(() => sessions.respond(id, { promptId: secretId, value: ' !command' }), ValidationError)
    sessions.respond(id, { promptId: secretId, value: 'example$VAR' })
    assert.equal(yield* Effect.promise(() => secret), 'example$$VAR')
    flow.resolve()
    const success = yield* waitFor(sessions, id, 'succeeded')
    assert.deepEqual(success.autoSelectedModel, { provider: 'fixture', modelId: 'fixture-chat' })
    assert.deepEqual(success.notices, [])
    assert.equal(success.activePrompt, null)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())))
})

test('OAuth activity extends 16 minutes only up to the 20-minute hard deadline; API keys expire at 10 minutes', async () => {
  const f = fixture()
  await Effect.runPromise(Effect.gen(function* () {
    const sessions = yield* f.sessions
    const oauth = (yield* sessions.start({ providerId: 'oauth', method: 'oauth' })).snapshot
    const api = (yield* sessions.start({ providerId: 'api', method: 'api_key' })).snapshot
    yield* tick
    assert.equal(Date.parse(oauth.expiresAt), 16 * minute)
    yield* TestClock.adjust(5 * minute)
    f.flows.get('oauth')!.interaction.notify({ type: 'progress', message: 'Still waiting' })
    f.flows.get('api')!.interaction.notify({ type: 'progress', message: 'Still waiting' })
    assert.equal(Date.parse(sessions.get(oauth.sessionId).expiresAt), 20 * minute)
    assert.equal(Date.parse(sessions.get(api.sessionId).expiresAt), 10 * minute)
    yield* TestClock.adjust(5 * minute - 1)
    assert.equal(f.flows.get('api')?.interaction.signal?.aborted, false)
    yield* TestClock.adjust(1)
    yield* waitFor(sessions, api.sessionId, 'expired')
    yield* TestClock.adjust(10 * minute - 1)
    assert.equal(f.flows.get('oauth')?.interaction.signal?.aborted, false)
    yield* TestClock.adjust(1)
    yield* waitFor(sessions, oauth.sessionId, 'expired')
    assert.equal(sessions.list().length, 0)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())))
})
