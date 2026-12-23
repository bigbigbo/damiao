import { Schema, SchemaGetter } from 'effect'
import { NonBlank, Timestamp } from './ids.js'
import { PairCode } from './local-pairing.js'
import { ThinkingLevel } from './protocol.js'

const authorities = Schema.Literals(['localhost', '127.0.0.1', '[::1]', 'example.invalid'])
const urlSamples = Schema.Struct({
  protocol: Schema.Literals(['http', 'https']),
  authority: authorities,
  port: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  path: Schema.String.check(Schema.isPattern(/^[a-z0-9/]{0,20}$/)),
})

export const ProviderBaseUrl = Schema.declare((raw): raw is string => {
  if (typeof raw !== 'string' || raw.length > 2048 || /[\s?#<>()`"'\\\x00-\x1f\x7f-\x9f]/.test(raw)) return false
  const authority = /^https?:\/\/([^/]+)/i.exec(raw)?.[1]
  if (!authority || authority.includes('@')) return false
  if (authority.startsWith('[') && !/^\[::1\](?::\d+)?$/.test(authority)) return false
  try { return Boolean(new URL(raw).hostname) } catch { return false }
}, {
  expected: 'an HTTP(S) provider URL without credentials, query or fragment',
  toCodecArbitrary: () => Schema.link<string>()(urlSamples, {
    decode: SchemaGetter.transform(({ protocol, authority, port, path }) =>
      `${protocol}://${authority}${port === null ? '' : `:${port}`}/${path}`),
    encode: SchemaGetter.forbiddenEncoding,
  }),
  toCodecJson: () => Schema.link<string>()(Schema.String, {
    decode: SchemaGetter.passthrough(), encode: SchemaGetter.passthrough(),
  }),
})
export type ProviderBaseUrl = typeof ProviderBaseUrl.Type

export const BrainModelConnectivityInput = Schema.Struct({
  provider: NonBlank.check(Schema.isMaxLength(200)),
  modelId: NonBlank.check(Schema.isMaxLength(256)),
  // Accepted from the model selection, but connectivity probes always omit reasoning.
  thinkingLevel: Schema.optionalKey(Schema.NullOr(ThinkingLevel)),
})
export type BrainModelConnectivityInput = typeof BrainModelConnectivityInput.Type
export const BrainModelConnectivityError = Schema.Literals([
  'not_found', 'auth_missing', 'auth_invalid', 'rate_limited', 'timeout', 'network', 'model_error',
])
export type BrainModelConnectivityError = typeof BrainModelConnectivityError.Type
const ConnectivitySummary = {
  provider: NonBlank,
  modelId: NonBlank,
  latencyMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  checkedAt: Timestamp,
}
export const BrainModelConnectivityResult = Schema.Union([
  Schema.Struct({
    ...ConnectivitySummary, ok: Schema.Literal(true), replyPreview: Schema.NullOr(Schema.Literal('OK')),
    errorCode: Schema.Null, errorMessage: Schema.Null,
  }),
  Schema.Struct({
    ...ConnectivitySummary, ok: Schema.Literal(false), replyPreview: Schema.Null,
    errorCode: BrainModelConnectivityError, errorMessage: NonBlank,
  }),
])
export type BrainModelConnectivityResult = typeof BrainModelConnectivityResult.Type

export const PairInput = Schema.Struct({})
export const PairExchangeInput = Schema.Struct({ code: PairCode })
export const PairExchangeResult = Schema.Struct({
  token: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  pairedAt: Timestamp,
})
