import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CreateIsolatedRelayProviderInput, LocalRuntimesProbeSnapshot, ProviderAuthSessionSnapshot,
  ProviderCatalogSnapshot, ProviderModelsSnapshot, RespondProviderAuthInput, UpsertCustomProviderInput,
} from '@damiao/contracts'
import { Arbitrary, Effect, Schema } from 'effect'

function assertWireRoundTrip<S extends Schema.ConstraintCodec<unknown, unknown>>(schema: S) {
  const encode = Schema.encodeSync(Schema.fromJsonString(schema))
  const decode = Schema.decodeSync(Schema.fromJsonString(schema))
  const result = Effect.runSync(Arbitrary.checkEffect(Arbitrary.schema(schema), (value) => Effect.sync(() => {
    const wire = encode(value)
    assert.deepEqual(decode(wire), JSON.parse(wire))
    return true
  }), { seed: 'provider-auth', runs: 100 }))
  assert.equal(result._tag, 'Passed', result._tag === 'Passed' ? undefined : Arbitrary.formatCheckFailure(result))
}

test('provider contracts round trip and reject extra fields even within credential variants', () => {
  assertWireRoundTrip(ProviderAuthSessionSnapshot)
  assertWireRoundTrip(ProviderCatalogSnapshot)
  assertWireRoundTrip(ProviderModelsSnapshot)
  assertWireRoundTrip(LocalRuntimesProbeSnapshot)
  assertWireRoundTrip(CreateIsolatedRelayProviderInput)
  assertWireRoundTrip(UpsertCustomProviderInput)
  assertWireRoundTrip(RespondProviderAuthInput)

  const relay = Schema.decodeUnknownSync(CreateIsolatedRelayProviderInput, { onExcessProperty: 'error' })
  const input = {
    baseUrl: 'https://relay.invalid/v1', modelId: 'fixture-chat', baseModelRef: null,
    explicitApi: 'openai-completions', credential: { mode: 'env_var', envVarName: 'FIXTURE_KEY' }, selectAsActiveBrain: false,
  }
  assert.deepEqual(relay(input), input)
  assert.throws(() => relay({ ...input, credential: { ...input.credential, apiKey: 'extra' } }))
  assert.throws(() => relay({ ...input, explicitApi: undefined }))
  for (const baseUrl of ['http://relay.invalid', 'http://127.1', 'http://2130706433', 'http://%6cocalhost',
    'https://relay.invalid/?', 'https://relay.invalid/#', 'https://user:pass@relay.invalid']) {
    assert.throws(() => relay({ ...input, baseUrl }), baseUrl)
  }
  assert.equal(relay({ ...input, baseUrl: 'http://[::1]:8000/v1' }).baseUrl, 'http://[::1]:8000/v1')
  const upsert = Schema.decodeUnknownSync(UpsertCustomProviderInput, { onExcessProperty: 'error' })
  const custom = { name: 'Local', api: 'openai-completions', models: [{ id: 'fixture-chat' }], authMode: 'none' }
  assert.throws(() => upsert({ ...custom, baseUrl: 'https://remote.invalid' }))
  assert.throws(() => upsert({ ...custom, baseUrl: 'http://127.0.0.1', authHeader: true }))
})
