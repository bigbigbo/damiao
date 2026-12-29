import { Schema } from 'effect'
import { SourceId } from './connectors-sensors.js'
import {
  AmbientFragmentId, AssistantName, ClientRequestId, DecisionId, EventSeq, MessageId, MiniAppId, NonBlank,
  ThinkingLevel, ThreadId, Version,
} from './ids.js'
import { ActionReceiptView, OnboardingBootstrapSummary } from './onboarding.js'
import { DecisionExecutionView, OnboardingDecisionKind } from './decision-execution.js'

export { ThinkingLevel } from './ids.js'

export const JsonValue = Schema.Json
export type JsonValue = typeof JsonValue.Type
export const proactiveComposingLeaseMs = 15_000
export const ProactivePresenceInput = Schema.Struct({
  windowId: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/)),
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  composing: Schema.optionalKey(Schema.Boolean),
  interacted: Schema.Boolean,
})
export type ProactivePresenceInput = typeof ProactivePresenceInput.Type
export const maxImageAttachmentBytes = 15 * 1024 * 1024
export const ImageAttachmentMimeType = Schema.Literals(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'])
export const ImageAttachment = Schema.Struct({
  path: NonBlank,
  filename: NonBlank,
  mimeType: ImageAttachmentMimeType,
  size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxImageAttachmentBytes })),
})
export type ImageAttachment = typeof ImageAttachment.Type
export const defaultAssistantName = 'Damiao'
export const AssistantSoul = Schema.Struct({
  name: AssistantName,
  personality: NonBlank.check(Schema.isPattern(/^[\s\S]{1,12000}(?![\s\S])/)),
})
export type AssistantSoul = typeof AssistantSoul.Type
export const defaultAssistantSoul: AssistantSoul = {
  name: defaultAssistantName,
  personality: [
    'Be a warm, observant, quietly curious desk companion with the spirit of a little black cat.',
    'Be direct and practical. Say what you noticed, what you did, and what still needs attention.',
    'A touch of playfulness is welcome when it fits. Keep serious work calm and grounded.',
  ].join('\n'),
}
const Timestamp = Schema.String
const IsoTimestamp = NonBlank.check(Schema.makeFilter((value) => !Number.isNaN(Date.parse(value))))
const MessageRole = Schema.Literals(['user', 'assistant', 'system'])
const quoteExcerptLimit = 240
export const QuoteRef = Schema.Struct({
  kind: Schema.Literal('quote'),
  messageId: MessageId,
  role: Schema.Literals(['user', 'assistant']),
  excerpt: NonBlank.check(Schema.isMaxLength(quoteExcerptLimit)),
})
export type QuoteRef = typeof QuoteRef.Type

export function quoteExcerpt(content: string): string {
  const text = content.replace(/\s+/gu, ' ').trim()
  return text.length > quoteExcerptLimit ? `${text.slice(0, quoteExcerptLimit - 1).replace(/[\uD800-\uDBFF]$/u, '')}…` : text
}

const decodeStrictQuote = Schema.decodeUnknownOption(QuoteRef, { onExcessProperty: 'error' })
export function isQuoteCandidate(ref: JsonValue): boolean {
  return ref !== null && typeof ref === 'object' && !Array.isArray(ref) && 'kind' in ref && ref.kind === 'quote'
}

export const MessageWriteRefs = Schema.Array(JsonValue).check(
  Schema.isMaxLength(1),
  Schema.makeFilter((refs) => refs.every((ref) => decodeStrictQuote(ref)._tag === 'Some')
    ? undefined : 'Expected a strict quote reference without extra fields'),
)
export const DecisionKind = Schema.Literals(['external_write', 'app_enable', ...OnboardingDecisionKind.literals])
export type DecisionKind = typeof DecisionKind.Type
const DecisionAnswer = Schema.Literals(['approved', 'rejected'])
const commandFields = { clientRequestId: ClientRequestId, expectedVersion: Version }
export const Command = Schema.Struct(commandFields)
export type Command = typeof Command.Type

function commandSchema<Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.StructWithRest(Schema.Struct({ ...commandFields, ...fields }), [Schema.Record(Schema.String, JsonValue)])
}

export const Message = Schema.Struct({
  id: MessageId, seq: EventSeq, threadId: Schema.NullOr(ThreadId),
  role: MessageRole, content: Schema.String, refs: Schema.Array(JsonValue), version: Version, createdAt: Timestamp,
  silent: Schema.optionalKey(Schema.Literal(true)),
})
export type Message = typeof Message.Type

const pageFields = {
  messages: Schema.Array(Message),
  actionReceipts: Schema.optionalKey(Schema.Array(ActionReceiptView)),
  nextBefore: Schema.NullOr(EventSeq),
  nextAfter: Schema.optionalKey(Schema.NullOr(EventSeq)),
}

export const ThreadStatus = Schema.Literals(['open', 'closed'])
export type ThreadStatus = typeof ThreadStatus.Type
export const threadListLimit = 100

export const Thread = Schema.Struct({
  id: ThreadId, title: Schema.NullOr(Schema.String), summary: Schema.NullOr(Schema.String),
  status: ThreadStatus, version: Version, updatedAt: Timestamp,
})
export type Thread = typeof Thread.Type

export const MessageReadMode = Schema.Literals(['replied', 'acknowledged', 'proposed'])
export type MessageReadMode = typeof MessageReadMode.Type

export const MessageReadReceipt = Schema.Struct({
  messageId: MessageId,
  threadId: Schema.NullOr(ThreadId),
  mode: MessageReadMode,
  note: Schema.NullOr(Schema.String),
  readAt: Timestamp,
})
export type MessageReadReceipt = typeof MessageReadReceipt.Type

export const MessagePage = Schema.Struct({
  ...pageFields,
  readReceipts: Schema.optionalKey(Schema.Array(MessageReadReceipt)),
})
export type MessagePage = typeof MessagePage.Type

export const ThreadPage = Schema.Struct({
  thread: Thread,
  ...pageFields,
  readReceipts: Schema.optionalKey(Schema.Array(MessageReadReceipt)),
})
export type ThreadPage = typeof ThreadPage.Type

export const ConversationSearchInput = Schema.Struct({
  query: NonBlank.check(Schema.isMaxLength(200), Schema.isPattern(/^[^\0]+$/u)),
  // Omitted searches all conversations; null scopes to the main conversation.
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  limit: Schema.optionalKey(Version.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
})
export type ConversationSearchInput = typeof ConversationSearchInput.Type

const searchHitFields = {
  title: Schema.NullOr(Schema.String),
  status: ThreadStatus,
  timestamp: Timestamp,
  snippet: Schema.Array(Schema.Struct({ text: Schema.String, match: Schema.Boolean })),
  truncated: Schema.optionalKey(Schema.Literal(true)),
}
export const ConversationSearchHit = Schema.Union([
  Schema.Struct({
    ...searchHitFields, kind: Schema.Literal('message'), isMain: Schema.Boolean, threadId: Schema.NullOr(ThreadId),
    messageId: MessageId, seq: EventSeq, role: MessageRole,
  }),
  Schema.Struct({
    ...searchHitFields, kind: Schema.Literal('thread'), isMain: Schema.Literal(false), threadId: ThreadId,
    field: Schema.Literals(['title', 'summary']),
  }),
])
export type ConversationSearchHit = typeof ConversationSearchHit.Type

export const ConversationSearchResult = Schema.Struct({ hits: Schema.Array(ConversationSearchHit) })
export type ConversationSearchResult = typeof ConversationSearchResult.Type

export const AIConversationSearchResult = Schema.Struct({
  hits: Schema.Array(Schema.Struct({ hit: ConversationSearchHit, explanation: Schema.NullOr(Schema.String) })),
  notice: Schema.NullOr(Schema.String),
})
export type AIConversationSearchResult = typeof AIConversationSearchResult.Type

export const Decision = Schema.Struct({
  id: DecisionId, threadId: Schema.NullOr(ThreadId), kind: NonBlank, proposal: JsonValue, answer: JsonValue,
  status: Schema.Literals(['pending', 'approved', 'rejected']),
  expiresAt: Schema.NullOr(Timestamp), version: Version, createdAt: Timestamp,
  execution: Schema.optionalKey(DecisionExecutionView),
})
export type Decision = typeof Decision.Type

export const AgentEvent = Schema.Struct({
  seq: EventSeq, type: NonBlank, entityId: NonBlank, version: Version, summary: JsonValue, createdAt: Timestamp,
})
export type AgentEvent = typeof AgentEvent.Type

export const BrainFailureModel = Schema.Struct({ provider: NonBlank, modelId: NonBlank })
export type BrainFailureModel = typeof BrainFailureModel.Type
export const BrainFailure = Schema.Struct({
  reason: NonBlank,
  model: Schema.optionalKey(BrainFailureModel),
})
export type BrainFailure = typeof BrainFailure.Type

export const LastSeen = Schema.Struct({ userLastSeenSeq: EventSeq, version: Version })
export type LastSeen = typeof LastSeen.Type

export const MiniAppEndpointMethod = Schema.Literals(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
export type MiniAppEndpointMethod = typeof MiniAppEndpointMethod.Type

export const MiniAppEndpoint = Schema.Struct({
  method: MiniAppEndpointMethod,
  path: NonBlank,
  agentTool: Schema.optionalKey(NonBlank),
  description: Schema.String,
  writeExternal: Schema.optionalKey(Schema.Boolean),
})
export type MiniAppEndpoint = typeof MiniAppEndpoint.Type

export const MiniAppRefreshTrigger = Schema.Struct({
  endpoint: NonBlank,
  method: Schema.optionalKey(MiniAppEndpointMethod),
  intervalSec: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 86_400 }))),
  onFirstOpen: Schema.optionalKey(Schema.Boolean),
  onEvents: Schema.optionalKey(Schema.Array(NonBlank)),
  dedupeKeyField: Schema.optionalKey(NonBlank),
  itemsField: Schema.optionalKey(NonBlank),
})
export type MiniAppRefreshTrigger = typeof MiniAppRefreshTrigger.Type

export const MiniAppRefreshTriggers = Schema.Union([
  MiniAppRefreshTrigger,
  Schema.Array(MiniAppRefreshTrigger),
])
export type MiniAppRefreshTriggers = typeof MiniAppRefreshTriggers.Type

export const MiniAppRefreshStatus = Schema.Struct({
  lastRefreshedAt: Schema.NullOr(Timestamp),
  lastTriggerReason: Schema.NullOr(NonBlank),
  lastError: Schema.NullOr(Schema.String),
  lastErrorAt: Schema.NullOr(Timestamp),
  consecutiveFailures: Version,
})
export type MiniAppRefreshStatus = typeof MiniAppRefreshStatus.Type

export const MiniAppRefreshResult = Schema.Struct({
  appId: MiniAppId,
  refreshed: Schema.Boolean,
  mutated: Schema.Boolean,
  preservedPreviousState: Schema.Boolean,
  status: MiniAppRefreshStatus,
})
export type MiniAppRefreshResult = typeof MiniAppRefreshResult.Type

export const MiniAppManifest = Schema.Struct({
  id: MiniAppId,
  name: NonBlank,
  version: Schema.optionalKey(NonBlank),
  description: Schema.optionalKey(Schema.String),
  uiEntry: NonBlank,
  serverEntry: NonBlank,
  permissions: Schema.Array(NonBlank),
  endpoints: Schema.Array(MiniAppEndpoint),
  refreshTriggers: Schema.optionalKey(MiniAppRefreshTriggers),
})
export type MiniAppManifest = typeof MiniAppManifest.Type

export const MiniAppSummary = Schema.Struct({
  id: NonBlank,
  name: NonBlank,
  description: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(NonBlank),
  previousVersion: Schema.optionalKey(Schema.NullOr(NonBlank)),
  permissions: Schema.optionalKey(Schema.Array(NonBlank)),
  refreshStatus: Schema.optionalKey(MiniAppRefreshStatus),
})
export type MiniAppSummary = typeof MiniAppSummary.Type

export const BrainModelConfig = Schema.Struct({
  provider: Schema.NullOr(NonBlank),
  modelId: Schema.NullOr(NonBlank),
  thinkingLevel: Schema.NullOr(ThinkingLevel),
  updatedAt: Schema.NullOr(Timestamp),
})
export type BrainModelConfig = typeof BrainModelConfig.Type

export const UpdateBrainModelConfig = Schema.Struct({
  provider: Schema.NullOr(NonBlank),
  modelId: Schema.NullOr(NonBlank),
  thinkingLevel: Schema.optionalKey(Schema.NullOr(ThinkingLevel)),
})
export type UpdateBrainModelConfig = typeof UpdateBrainModelConfig.Type

export const EffectiveBrainModelAuthStatus = Schema.Literals(['ready', 'auth_missing', 'model_missing', 'unconfigured'])
export const EffectiveBrainModel = Schema.Struct({
  provider: Schema.NullOr(Schema.String),
  modelId: Schema.NullOr(Schema.String),
  thinkingLevel: Schema.NullOr(Schema.String),
  source: Schema.Literals(['configured', 'pi_global_default', 'none']),
  authStatus: Schema.optionalKey(EffectiveBrainModelAuthStatus),
  modelReady: Schema.optionalKey(Schema.Boolean),
  hasAnyConfiguredProvider: Schema.optionalKey(Schema.Boolean),
})
export type EffectiveBrainModel = typeof EffectiveBrainModel.Type

export const ContextWindow = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000_000 }))
export const isContextWindow = Schema.is(ContextWindow)

export const DiscoveredModel = Schema.Struct({
  provider: NonBlank,
  id: NonBlank,
  name: NonBlank,
  reasoning: Schema.Boolean,
  contextWindow: Schema.optionalKey(Schema.NullOr(ContextWindow)),
  strengths: Schema.Array(Schema.String),
  recommendedFor: Schema.String,
})
export type DiscoveredModel = typeof DiscoveredModel.Type

export const BrainModelSettings = Schema.Struct({
  models: Schema.Array(DiscoveredModel),
  brainConfig: BrainModelConfig,
  effectiveBrainModel: EffectiveBrainModel,
})
export type BrainModelSettings = typeof BrainModelSettings.Type

export const BriefingCategory = Schema.Literals(['mini_app', 'proactive_shelved'])
export type BriefingCategory = typeof BriefingCategory.Type

export const BriefingItem = Schema.Struct({
  count: Version,
  latest: AgentEvent,
  category: Schema.optionalKey(BriefingCategory),
  headline: Schema.optionalKey(NonBlank),
  summaryText: Schema.optionalKey(NonBlank),
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  appId: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type BriefingItem = typeof BriefingItem.Type

export const SteerBrainInput = Schema.Struct({
  messageId: MessageId,
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
})
export type SteerBrainInput = typeof SteerBrainInput.Type

export const SteerBrainResult = Schema.Struct({
  steered: Schema.Boolean,
  messageId: Schema.NullOr(MessageId),
  targetMessageId: Schema.NullOr(MessageId),
  reason: Schema.optionalKey(Schema.Literals(['not_waiting', 'scope_mismatch', 'no_active_turn', 'not_accepted'])),
})
export type SteerBrainResult = typeof SteerBrainResult.Type

export const BrainRunningTurn = Schema.Struct({
  messageId: MessageId,
  threadId: Schema.NullOr(ThreadId),
  canSteer: Schema.Boolean,
})
export type BrainRunningTurn = typeof BrainRunningTurn.Type

export const BrainQueueSnapshot = Schema.Struct({
  queuedMessageIds: Schema.Array(MessageId),
  running: Schema.Array(BrainRunningTurn),
})
export type BrainQueueSnapshot = typeof BrainQueueSnapshot.Type

export const Bootstrap = Schema.Struct({
  ...pageFields,
  cursorSeq: EventSeq,
  lastSeen: LastSeen,
  brief: Schema.Array(BriefingItem),
  pendingDecisions: Schema.Array(Decision),
  enabledMiniApps: Schema.Array(MiniAppSummary),
  threads: Schema.optionalKey(Schema.Array(Thread)),
  readReceipts: Schema.optionalKey(Schema.Array(MessageReadReceipt)),
  effectiveBrainModel: Schema.optionalKey(EffectiveBrainModel),
  activeBrainMessages: Schema.optionalKey(Schema.Array(MessageId)),
  brainQueue: Schema.optionalKey(BrainQueueSnapshot),
  onboarding: Schema.optionalKey(OnboardingBootstrapSummary),
})
export type Bootstrap = typeof Bootstrap.Type

const QueryNumber = Schema.String.check(Schema.isPattern(/^\d+$/)).pipe(Schema.decodeTo(Schema.NumberFromString))
export const PageQuery = Schema.Struct({
  limit: Schema.optionalKey(QueryNumber.pipe(Schema.decodeTo(
    Version.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  ))),
  before: Schema.optionalKey(QueryNumber.pipe(Schema.decodeTo(EventSeq))),
  after: Schema.optionalKey(QueryNumber.pipe(Schema.decodeTo(EventSeq))),
  aroundSeq: Schema.optionalKey(QueryNumber.pipe(Schema.decodeTo(EventSeq))),
  aroundMessageId: Schema.optionalKey(MessageId),
}).check(Schema.makeFilter(({ before, after, aroundSeq, aroundMessageId }) =>
  [before, after, aroundSeq, aroundMessageId].filter((value) => value !== undefined).length <= 1
    || 'Use only one of before, after, aroundSeq or aroundMessageId'))
export type PageQuery = typeof PageQuery.Type
export const EventQuery = Schema.Struct({ after: Schema.optionalKey(QueryNumber.pipe(Schema.decodeTo(EventSeq))) })
export const ThreadListQuery = Schema.Struct({ status: Schema.optionalKey(ThreadStatus) })
export type ThreadListQuery = typeof ThreadListQuery.Type

export const CreateMessage = commandSchema({
  content: NonBlank, role: Schema.optionalKey(MessageRole), refs: Schema.optionalKey(MessageWriteRefs),
})
export type CreateMessage = typeof CreateMessage.Type
export const MessageResult = Schema.Struct({ message: Message, threadVersion: Schema.NullOr(Version) })
export type MessageResult = typeof MessageResult.Type

export const CreateThread = commandSchema({
  title: Schema.optionalKey(NonBlank),
  contextSummary: Schema.optionalKey(Schema.String),
  openingMessage: Schema.optionalKey(Schema.String),
})
export type CreateThread = typeof CreateThread.Type

export const maxThreadTitleLength = 120
const forbiddenTitleChars = /[\p{Cc}\p{Cf}\u2028\u2029]/u
export const ThreadTitle = NonBlank.check(
  Schema.makeFilter((value) => {
    const trimmed = value.trim()
    return trimmed.length >= 1 && trimmed.length <= maxThreadTitleLength && !forbiddenTitleChars.test(value)
  }),
)
/** Renaming only touches the display title, so it deliberately carries no `expectedVersion` lock. */
export const RenameThread = commandSchema({ expectedVersion: Schema.optionalKey(Version), title: ThreadTitle })
export type RenameThread = typeof RenameThread.Type

export const CreateDecision = commandSchema({
  kind: DecisionKind, proposal: JsonValue, threadId: Schema.optionalKey(ThreadId),
  expiresAt: Schema.optionalKey(IsoTimestamp),
})
export type CreateDecision = typeof CreateDecision.Type

export const AnswerDecision = commandSchema({
  status: DecisionAnswer, answer: Schema.optionalKey(JsonValue),
})
export type AnswerDecision = typeof AnswerDecision.Type

export const AdvanceLastSeen = commandSchema({ seq: EventSeq })
export type AdvanceLastSeen = typeof AdvanceLastSeen.Type

// --- Connectors & Cold Index Contracts (Connector-agnostic Kernel) ---

export const AmbientConnectorSource = SourceId
export type AmbientConnectorSource = SourceId

export const UpdateColdIndexCapacity = Schema.Struct({
  maxFragments: Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 100_000 })),
})
export type UpdateColdIndexCapacity = typeof UpdateColdIndexCapacity.Type

export const ColdIndexSnapshot = Schema.Struct({
  ...UpdateColdIndexCapacity.fields,
  totalFragments: Version,
  countsBySource: Schema.Record(SourceId, Version),
  latestBySource: Schema.Record(SourceId, Schema.NullOr(Timestamp)),
})
export type ColdIndexSnapshot = typeof ColdIndexSnapshot.Type

export const AmbientFragment = Schema.Struct({
  id: AmbientFragmentId,
  source: AmbientConnectorSource,
  threadId: NonBlank,
  threadTitle: Schema.NullOr(Schema.String),
  sender: NonBlank,
  timestamp: Timestamp,
  content: NonBlank,
  contentHash: NonBlank,
  workspaceHint: Schema.NullOr(Schema.String),
  metadata: JsonValue,
  ingestedAt: Timestamp,
})
export type AmbientFragment = typeof AmbientFragment.Type

export const AmbientFragmentListPayload = Schema.Struct({
  items: Schema.Array(AmbientFragment),
})
export type AmbientFragmentListPayload = typeof AmbientFragmentListPayload.Type

// --- Live Activity Telemetry Contracts (Damiao Live Desk) ---

export const LiveActivityWatchItem = Schema.Struct({
  watchId: NonBlank,
  goal: Schema.String,
  targets: Schema.Array(Schema.String),
  updatedAt: Timestamp,
})
export type LiveActivityWatchItem = typeof LiveActivityWatchItem.Type

export const LiveActivityScheduleItem = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  startedAt: Timestamp,
})
export type LiveActivityScheduleItem = typeof LiveActivityScheduleItem.Type

const LiveActivityCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const LiveActivitySnapshot = Schema.Struct({
  activeWatches: Schema.Array(LiveActivityWatchItem),
  runningSchedules: Schema.Array(LiveActivityScheduleItem),
  proactivePaused: Schema.Boolean,
  pendingAttentionCount: LiveActivityCount,
  needsAttentionCount: Schema.optionalKey(LiveActivityCount),
  activeWatchTargetCount: Schema.optionalKey(LiveActivityCount),
  generatedAt: Timestamp,
})
export type LiveActivitySnapshot = typeof LiveActivitySnapshot.Type
