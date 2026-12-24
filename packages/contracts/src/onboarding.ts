import { Schema, SchemaGetter } from 'effect'
import { AssistantName, EventSeq, MessageId, NonBlank, ProviderId, ThinkingLevel, ThreadId, Timestamp, Version } from './ids.js'
import { PairCode } from './local-pairing.js'
import { DeclinableCapability } from './inline-widgets.js'

export { CapabilitySuggestionRef, DeclinableCapability, InlineWidgetRef } from './inline-widgets.js'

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

export const IcebreakerCli = Schema.Literals(['claude', 'codex', 'cursor-agent', 'agy', 'gemini', 'opencode', 'copilot'])
export const IcebreakerDisclosedPayload = Schema.Struct({
  timeBucket: Schema.Literals(['morning', 'afternoon', 'evening', 'late_night']),
  assistantName: AssistantName,
  modelLabel: NonBlank.check(Schema.isMaxLength(80)),
  installedClis: Schema.Array(IcebreakerCli).check(Schema.isMaxLength(7)),
  enabledSkillsCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 })),
})
export type IcebreakerDisclosedPayload = typeof IcebreakerDisclosedPayload.Type

export const OnboardingModelPreviewQuery = Schema.Struct({
  provider: ProviderId,
  modelId: NonBlank.check(Schema.isMaxLength(200)),
})
export type OnboardingModelPreviewQuery = typeof OnboardingModelPreviewQuery.Type
export const AuthorizedIcebreakerTarget = Schema.Struct({
  ...OnboardingModelPreviewQuery.fields,
  targetOriginAndPath: ProviderBaseUrl,
  modelConfigRevision: NonBlank.check(Schema.isMaxLength(128)),
  disclosedPayload: IcebreakerDisclosedPayload,
})
export type AuthorizedIcebreakerTarget = typeof AuthorizedIcebreakerTarget.Type

export const StartOrRetryIcebreakerInput = Schema.Struct({
  expectedStateVersion: Version,
  authorizedTarget: AuthorizedIcebreakerTarget,
})
export type StartOrRetryIcebreakerInput = typeof StartOrRetryIcebreakerInput.Type
export const SkipIcebreakerInput = Schema.Struct({
  expectedStateVersion: Version,
  claimId: Schema.NullOr(MessageId),
})
export type SkipIcebreakerInput = typeof SkipIcebreakerInput.Type
export const DismissOnboardingRailInput = Schema.Struct({})
export const DeclineCapabilityInput = Schema.Struct({ capability: DeclinableCapability })
export type DeclineCapabilityInput = typeof DeclineCapabilityInput.Type

export const OnboardingRailSteps = Schema.Struct({
  brainConnected: Schema.Boolean,
  personaConfigured: Schema.Boolean,
  orchestrationConfigured: Schema.Boolean,
  railDismissed: Schema.Boolean,
})
export const IcebreakerErrorCode = Schema.Literals([
  'auth_invalid', 'rate_limited', 'timeout', 'network', 'truncated', 'interrupted',
  'target_changed', 'model_error', 'tool_use', 'deferred', 'empty',
])
export type IcebreakerErrorCode = typeof IcebreakerErrorCode.Type
export const OnboardingUpdatedSummary = Schema.Struct({
  status: Schema.Literals([
    'pending', 'icebreaker_generating', 'icebreaker_failed', 'icebreaker_sent', 'completed', 'completed_legacy', 'skipped',
  ]),
  stateVersion: Version,
  claimId: Schema.NullOr(MessageId),
  messageId: Schema.NullOr(MessageId),
  messageSeq: Schema.NullOr(EventSeq),
  error: Schema.NullOr(Schema.Struct({ code: IcebreakerErrorCode, message: Schema.String })),
  railSteps: OnboardingRailSteps,
  declinedCapabilities: Schema.Array(DeclinableCapability),
  mainTurnCount: Version,
})
export type OnboardingUpdatedSummary = typeof OnboardingUpdatedSummary.Type

export const IcebreakerPreview = Schema.Struct({
  authorizedTarget: Schema.NullOr(AuthorizedIcebreakerTarget),
  fetchBindable: Schema.Boolean,
  effectiveMaxTokens: Schema.NullOr(Version),
})
export const OnboardingBootstrapSummary = Schema.Struct({
  ...OnboardingUpdatedSummary.fields,
  preview: Schema.optionalKey(IcebreakerPreview),
  capabilitySuggestionsEnabled: Schema.optionalKey(Schema.Boolean),
})
export type OnboardingBootstrapSummary = typeof OnboardingBootstrapSummary.Type
export const OnboardingStatus = Schema.Struct({
  ...OnboardingUpdatedSummary.fields,
  preview: IcebreakerPreview,
  capabilitySuggestionsEnabled: Schema.Boolean,
  attempt: Version,
  startedAt: Schema.NullOr(Timestamp),
  requestDispatchedAt: Schema.NullOr(Timestamp),
  deadlineAt: Schema.NullOr(Timestamp),
  sentAt: Schema.NullOr(Timestamp),
  piSyncedAt: Schema.NullOr(Timestamp),
  firstModelReadyAt: Schema.NullOr(Timestamp),
  completedAt: Schema.NullOr(Timestamp),
  updatedAt: Timestamp,
})
export type OnboardingStatus = typeof OnboardingStatus.Type

export const ActionReceiptView = Schema.Struct({
  id: NonBlank,
  originMessageId: MessageId,
  threadId: Schema.NullOr(ThreadId),
  actionKind: Schema.Literals(['todo_created', 'focus_set', 'schedule_created']),
  entityId: NonBlank,
  title: NonBlank,
  nextFireAt: Schema.NullOr(Timestamp),
  seq: EventSeq,
  createdAt: Timestamp,
})
export type ActionReceiptView = typeof ActionReceiptView.Type

export const BrainActivityStepFrame = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(['tool', 'steer', 'compaction']),
  toolName: Schema.optionalKey(Schema.String),
  label: Schema.String,
  status: Schema.Literals(['running', 'done', 'error']),
  durationMs: Schema.optionalKey(Schema.Number),
})
export type BrainActivityStepFrame = typeof BrainActivityStepFrame.Type
export const BrainDeltaFrame = Schema.Struct({
  messageId: MessageId,
  threadId: Schema.NullOr(ThreadId),
  text: Schema.String,
  thinkingDelta: Schema.optionalKey(Schema.String),
  phase: Schema.optionalKey(Schema.Literals(['thinking', 'tool', 'replying', 'compacting'])),
  step: Schema.optionalKey(BrainActivityStepFrame),
  purpose: Schema.optionalKey(Schema.Literals(['turn', 'onboarding_icebreaker'])),
  onboardingStateVersion: Schema.optionalKey(Version),
})
export type BrainDeltaFrame = typeof BrainDeltaFrame.Type
