import { Schema } from 'effect'
import { NonBlank, Timestamp } from './ids.js'

const text = (max: number) => NonBlank.check(Schema.isMaxLength(max))
const optional = Schema.optionalKey
const timeOrNull = Schema.NullOr(Timestamp)
const version = Schema.Int.check(Schema.isGreaterThan(0))
const between = (min: number, max: number) => Schema.Int.check(Schema.isBetween({ minimum: min, maximum: max }))

export const TodoState = Schema.Literals(['open', 'done', 'faded', 'dismissed'])
export const TodoOwner = Schema.Literals(['user', 'assistant', 'external'])
export const ProactiveTodo = Schema.Struct({
  id: NonBlank, legacyRef: Schema.NullOr(NonBlank), title: NonBlank, subject: NonBlank,
  intentKey: NonBlank, materialKey: NonBlank, origin: Schema.Literals(['explicit', 'inferred']),
  state: TodoState, owner: TodoOwner, completion: Schema.Literals(['manual', 'verified']),
  reportRequired: Schema.Boolean, needsReconfirmation: Schema.optionalKey(Schema.Boolean),
  dueAt: timeOrNull, snoozedUntil: timeOrNull, fadeAt: timeOrNull,
  closedAt: timeOrNull, closeReason: Schema.NullOr(Schema.String), version,
  reviewNote: optional(text(2000)),
  undoUntil: optional(timeOrNull),
  createdAt: Timestamp, updatedAt: Timestamp,
})
export type ProactiveTodo = typeof ProactiveTodo.Type
export const CreateProactiveTodo = Schema.Struct({
  title: text(300), owner: optional(TodoOwner), dueAt: optional(timeOrNull),
  reportRequired: optional(Schema.Boolean), completionCondition: optional(text(500)), completionFeedId: optional(NonBlank),
})
export const UpdateProactiveTodo = Schema.Struct({
  version, title: optional(text(300)), owner: optional(TodoOwner), dueAt: optional(timeOrNull),
  state: optional(TodoState), snoozedUntil: optional(timeOrNull), reviewNote: optional(text(2000)),
  claim: optional(Schema.Boolean), undoVerified: optional(Schema.Boolean),
})

export const ProactiveFocus = Schema.Struct({
  id: NonBlank, todoId: Schema.NullOr(NonBlank), subject: NonBlank, label: NonBlank,
  startedAt: Timestamp, endedAt: timeOrNull, version,
})
export type ProactiveFocus = typeof ProactiveFocus.Type
export const SetProactiveFocus = Schema.Struct({ label: optional(text(300)), todoId: optional(NonBlank) })

export const WorldFactImpact = Schema.Literals(['normal', 'global'])
export const WorldFactStatus = Schema.Literals(['active', 'superseded', 'expired', 'dismissed'])
const scopeTags = Schema.Array(text(40)).check(Schema.isMaxLength(8))
export const WorldFactInput = Schema.Struct({
  factKey: text(80), summary: text(500), impact: WorldFactImpact, scopeTags: optional(scopeTags),
  deadlineAt: optional(Timestamp), expiresAt: optional(Timestamp), ttlDays: optional(between(3, 7)),
}).check(Schema.makeFilter(({ deadlineAt, expiresAt }) => !deadlineAt || !expiresAt || Date.parse(deadlineAt) <= Date.parse(expiresAt)))
export type WorldFactInput = typeof WorldFactInput.Type
export const UpdateWorldFactInput = Schema.Struct({
  summary: optional(text(500)), expiresAt: optional(Timestamp),
}).check(Schema.makeFilter(({ summary, expiresAt }) => summary !== undefined || expiresAt !== undefined))
export type UpdateWorldFactInput = typeof UpdateWorldFactInput.Type
export const WorldFact = Schema.Struct({
  id: NonBlank, factKey: NonBlank, summary: NonBlank, impact: WorldFactImpact, scopeTags,
  deadlineAt: timeOrNull, expiresAt: Timestamp, sourceRef: Schema.NullOr(NonBlank),
  observedAt: Timestamp, status: WorldFactStatus, createdAt: Timestamp, updatedAt: Timestamp, version,
})
export type WorldFact = typeof WorldFact.Type

export const ProactiveEngine = Schema.Literals(['auto', 'gemini', 'jev', 'main'])
export const ProactivePreferences = Schema.Struct({
  enabled: Schema.Boolean, muted: Schema.Boolean, engine: ProactiveEngine,
  dailyUsdCap: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  windowHours: between(24, 72), dailyMessages: between(0, 100),
  excludedSources: Schema.Array(text(4096)).check(Schema.isMaxLength(200)),
  rules: Schema.Array(text(300)).check(Schema.isMaxLength(30)),
})
export type ProactivePreferences = typeof ProactivePreferences.Type
export const UpdateProactivePreferences = Schema.Struct({
  enabled: optional(ProactivePreferences.fields.enabled), muted: optional(ProactivePreferences.fields.muted),
  engine: optional(ProactiveEngine), dailyUsdCap: optional(ProactivePreferences.fields.dailyUsdCap),
  windowHours: optional(ProactivePreferences.fields.windowHours), dailyMessages: optional(ProactivePreferences.fields.dailyMessages),
  excludedSources: optional(ProactivePreferences.fields.excludedSources), rules: optional(ProactivePreferences.fields.rules),
})
export type UpdateProactivePreferences = typeof UpdateProactivePreferences.Type

export const ProactiveState = Schema.Struct({
  todos: Schema.Array(ProactiveTodo), focus: Schema.NullOr(ProactiveFocus), facts: Schema.Array(WorldFact),
  preferences: ProactivePreferences,
})
export type ProactiveState = typeof ProactiveState.Type

export const ProactiveFeed = Schema.Struct({
  seq: version, id: NonBlank, source: NonBlank, sensorId: Schema.NullOr(NonBlank), connectorId: Schema.NullOr(NonBlank),
  channelId: Schema.NullOr(Schema.String), sender: Schema.String, occurredAt: Timestamp, content: Schema.String,
  expiresAt: Timestamp, baseline: Schema.Boolean,
})
export type ProactiveFeed = typeof ProactiveFeed.Type
export const ProactiveFeedQuery = Schema.Struct({ before: optional(version), limit: optional(between(1, 100)) })
export const ProactiveFeedPage = Schema.Struct({ feeds: Schema.Array(ProactiveFeed), nextBefore: Schema.NullOr(version) })
export type ProactiveFeedPage = typeof ProactiveFeedPage.Type

const counter = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const ProactiveRunsPayload = Schema.Struct({
  engine: Schema.NullOr(Schema.Literals(['gemini', 'jev', 'main'])),
  dayKey: NonBlank,
  inputTokens: counter,
  outputTokens: counter,
  costMicroUsd: counter,
  sent: counter,
  runs: Schema.Array(Schema.Struct({
    id: NonBlank,
    engine: Schema.String,
    status: Schema.String,
    reason: Schema.NullOr(Schema.String),
    startedAt: Timestamp,
    finishedAt: timeOrNull,
  })),
})
export type ProactiveRunsPayload = typeof ProactiveRunsPayload.Type
