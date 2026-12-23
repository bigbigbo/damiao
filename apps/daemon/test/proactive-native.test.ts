import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Deferred, Effect, Fiber, Result } from 'effect'
import { TestClock } from 'effect/testing'
import { nativeCredential } from '../src/contexts/proactive/decision-credentials.js'
import { NativeDecision, prepareNative } from '../src/contexts/proactive/decision-native.js'

test('native credential discovery uses env, private agent-home files, then Pi API keys without evaluating Pi entries', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-decision-credentials-'))
  const names = ['GEMINI_API_KEY', 'TYPESAFE_API_KEY'] as const
  const previous = names.map((name) => process.env[name])
  for (const name of names) delete process.env[name]
  t.after(async () => {
    for (const [i, name] of names.entries()) {
      if (previous[i] === undefined) delete process.env[name]
      else process.env[name] = previous[i]
    }
    await rm(directory, { recursive: true, force: true })
  })
  const pi = join(directory, 'pi')
  const auth = join(pi, 'auth.json')
  const credentials = join(directory, 'decision-credentials.json')
  await mkdir(pi)
  await writeFile(auth, JSON.stringify({
    google: { type: 'api_key', key: 'pi-fixture' }, typesafe: { type: 'api_key', key: '!not-a-literal-key' },
  }), { mode: 0o600 })
  await writeFile(credentials, JSON.stringify({ google: { apiKey: 'file-fixture' }, typesafe_api_key: 'jev-fixture' }), { mode: 0o600 })
  process.env.GEMINI_API_KEY = ' env-fixture '
  assert.equal(await nativeCredential('gemini', directory, pi), 'env-fixture')
  delete process.env.GEMINI_API_KEY
  assert.equal(await nativeCredential('gemini', directory, pi), 'file-fixture')
  assert.equal(await nativeCredential('jev', directory, pi), 'jev-fixture')
  await chmod(credentials, 0o644)
  assert.equal(await nativeCredential('gemini', directory, pi), 'pi-fixture')
  assert.equal(await nativeCredential('jev', directory, pi), undefined)
  await rm(credentials)
  const target = join(directory, 'elsewhere.json')
  await writeFile(target, JSON.stringify({ google: 'linked-fixture' }), { mode: 0o600 })
  await symlink(target, credentials)
  await writeFile(auth, JSON.stringify({ google: { type: 'oauth', access: 'not-an-api-key' } }))
  assert.equal(await nativeCredential('gemini', directory, pi), undefined)
})

test('invalid native answers fail open but keep usage reported by the provider', async () => {
  const recorded: unknown[] = []
  const outcome = await Effect.runPromise(Effect.gen(function* () {
    const api = yield* NativeDecision
    const selected = (yield* api.select('gemini', '/fixture'))!
    return yield* Effect.result(selected.ask(prepareNative('gemini', '{}')!, (usage) => recorded.push(usage)))
  }).pipe(Effect.provide(NativeDecision.layer(async () => Response.json({
    answers: { wake_agent: { type: 'noul', noul: -0.5, confidence: 1 } },
    usage: { total_input_tokens: 70, total_output_tokens: 0 },
  }), async () => 'fixture-key'))))
  assert.equal(Result.isFailure(outcome) && outcome.failure.reason, 'invalid_response')
  assert.deepEqual(recorded, [{ input: 70, output: 0, microUsd: 7 }])
})

test('native deadline aborts transport and reports a typed timeout without fabricated usage', async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const started = yield* Deferred.make<AbortSignal>()
    const api = yield* NativeDecision.pipe(Effect.provide(NativeDecision.layer(async (_, init) => {
      Effect.runSync(Deferred.succeed(started, init!.signal!))
      return new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true })
      })
    }, async () => 'fixture-key')))
    const selected = (yield* api.select('jev', '/fixture'))!
    const fiber = yield* Effect.forkChild(Effect.result(selected.ask(prepareNative('jev', '{}')!, () => {
      assert.fail('No usage was reported')
    })))
    const signal = yield* Deferred.await(started)
    yield* TestClock.adjust('20 seconds')
    const outcome = yield* Fiber.join(fiber)
    assert.equal(Result.isFailure(outcome) && outcome.failure.reason, 'timeout')
    assert.ok(signal.aborted)
  }).pipe(Effect.provide(TestClock.layer())))
})
