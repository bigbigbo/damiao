import { Schema } from 'effect'
import { ClientRequestId, MessageId, NonBlank, ThreadId } from './ids.js'

const ClockTime = Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/))
const AnchorDate = Schema.String.check(Schema.makeFilter((value) => {
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return 'anchorDate 必须是 YYYY-MM-DD 本地日期'
  const at = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value || 'anchorDate 必须是有效日期'
}))
export const ScheduleRule = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('once'), at: NonBlank }),
  Schema.Struct({ kind: Schema.Literals(['daily', 'weekdays']), time: ClockTime }),
  Schema.Struct({
    kind: Schema.Literal('weekly'), time: ClockTime, weekday: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 })),
    intervalWeeks: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 }))),
    anchorDate: Schema.optionalKey(AnchorDate),
  }).check(Schema.makeFilter((rule) => (rule.intervalWeeks ?? 1) <= 1 || rule.anchorDate !== undefined || '隔周或每 N 周规则须指定 anchorDate')),
])
export type ScheduleRule = typeof ScheduleRule.Type

export const ScheduleKind = Schema.Literals(['reminder', 'readonly_query'])
export const ScheduleReportMode = Schema.Literals(['always', 'on_change'])
const ScheduleStatus = Schema.Literals(['active', 'paused', 'completed', 'cancelled', 'needs_attention'])
const ScheduleTitle = NonBlank.check(Schema.isMaxLength(160))
const ScheduleText = NonBlank.check(Schema.isMaxLength(4000))
const ScheduleTimezone = NonBlank.check(Schema.isMaxLength(80))

export const ScheduleDefinition = Schema.Struct({
  kind: ScheduleKind, title: ScheduleTitle, timezone: ScheduleTimezone, rule: ScheduleRule,
  messageText: Schema.optionalKey(ScheduleText), queryPrompt: Schema.optionalKey(ScheduleText),
  reportMode: Schema.optionalKey(ScheduleReportMode), focusId: Schema.optionalKey(NonBlank),
})
export type ScheduleDefinition = typeof ScheduleDefinition.Type

export const SchedulePatch = Schema.Struct({
  title: Schema.optionalKey(ScheduleTitle), timezone: Schema.optionalKey(ScheduleTimezone),
  rule: Schema.optionalKey(ScheduleRule), messageText: Schema.optionalKey(ScheduleText),
  queryPrompt: Schema.optionalKey(ScheduleText), reportMode: Schema.optionalKey(ScheduleReportMode),
  focusId: Schema.optionalKey(Schema.NullOr(NonBlank)),
})
export type SchedulePatch = typeof SchedulePatch.Type

const command = { clientRequestId: ClientRequestId, expectedVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }
export const ScheduleCommand = Schema.Struct(command)
export type ScheduleCommandInput = typeof ScheduleCommand.Type
export const CreateSchedule = Schema.Struct({ ...command, ...ScheduleDefinition.fields, originMessageId: MessageId })
export const UpdateSchedule = Schema.Struct({ ...command, ...SchedulePatch.fields })
export const ScheduleAction = Schema.Literals(['pause', 'resume', 'cancel'])
export type ScheduleAction = typeof ScheduleAction.Type

const ScheduleRun = Schema.Struct({
  id: NonBlank, scheduleId: NonBlank, scheduledAt: Schema.String, actualStartedAt: Schema.String,
  finishedAt: Schema.NullOr(Schema.String), status: Schema.Literals(['running', 'delivered', 'no_change', 'failed', 'missed_skipped']),
  missedCount: Schema.Int, deliveredMessageId: Schema.NullOr(MessageId), deliveredThreadId: Schema.NullOr(ThreadId),
  tokensUsed: Schema.Int, summary: Schema.NullOr(Schema.String), error: Schema.NullOr(Schema.String),
})
export type ScheduleRun = typeof ScheduleRun.Type

export const Schedule = Schema.Struct({
  id: NonBlank, kind: ScheduleKind, title: ScheduleTitle, messageText: Schema.NullOr(Schema.String),
  queryPrompt: Schema.NullOr(Schema.String), reportMode: ScheduleReportMode, originMessageId: MessageId,
  threadId: Schema.NullOr(ThreadId), focusId: Schema.NullOr(Schema.String), timezone: ScheduleTimezone,
  rule: ScheduleRule, nextFireAt: Schema.NullOr(Schema.String), status: ScheduleStatus, version: Schema.Int,
  consecutiveFailures: Schema.Int, lastFiredAt: Schema.NullOr(Schema.String), lastError: Schema.NullOr(Schema.String),
  createdAt: Schema.String, updatedAt: Schema.String, runs: Schema.Array(ScheduleRun),
})
export type Schedule = typeof Schedule.Type

export const ScheduleList = Schema.Struct({
  items: Schema.Array(Schedule),
  legacy: Schema.Array(Schema.Struct({
    focusKey: Schema.String, title: Schema.String, remindAt: Schema.String,
    status: Schema.Literals(['migrated', 'already_delivered', 'needs_review']), reason: Schema.String,
  })),
})

export const ScheduleToolInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal('create'), ...ScheduleDefinition.fields }),
  Schema.Struct({ action: Schema.Literal('list') }),
  Schema.Struct({ action: Schema.Literal('update'), id: NonBlank, patch: SchedulePatch }),
  Schema.Struct({ action: ScheduleAction, id: NonBlank }),
])

export const ScheduleToolParameters = Schema.Struct({
  action: Schema.Literals(['create', 'list', 'update', 'pause', 'resume', 'cancel']),
  ...ScheduleDefinition.mapFields((fields) => ({
    ...fields,
    kind: Schema.optionalKey(fields.kind), title: Schema.optionalKey(fields.title),
    timezone: Schema.optionalKey(fields.timezone), rule: Schema.optionalKey(fields.rule),
  })).fields,
  id: Schema.optionalKey(NonBlank), patch: Schema.optionalKey(SchedulePatch),
})
