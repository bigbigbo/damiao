import type { PresenceSnapshot, PresenceState, ReportPresenceInput } from '@damiao/contracts'
import type { Connection } from '../../platform/sqlite-store.js'
import { LOGICAL_DAY_ANCHOR_MINUTES, logicalDay, logicalDayBounds } from './domain.js'

export const DEFAULT_AWAY_THRESHOLD_MS = 30 * 60 * 1_000
export const DEFAULT_ACTIVE_CHAT_WINDOW_MS = 5 * 60 * 1_000
export const MIN_ROUTINE_SPAN_DAYS = 13 // 14 calendar days inclusive (today - 13 .. today)
export const MIN_ROUTINE_ACTIVE_DAYS = 10

export interface ActivityDayRow {
  readonly logicalDate: string
  readonly firstMinute: number
  readonly lastMinute: number
  readonly sampleCount: number
}

export interface InducedRoutine {
  readonly startMinuteOffset: number
  readonly endMinuteOffset: number
  readonly usualStartHHMM: string
  readonly usualEndHHMM: string
  readonly summaryText: string
  readonly activeDays: number
}

/** Uses the local wall clock (not a fixed 4h shift) so the 04:00 boundary holds on DST transition days. */
export function toLogicalDaySample(date: Date): {
  readonly logicalDate: string
  readonly minuteOffset: number
} {
  const clockMinutes = date.getHours() * 60 + date.getMinutes()
  const minuteOffset = (clockMinutes - LOGICAL_DAY_ANCHOR_MINUTES + 1440) % 1440
  return { logicalDate: logicalDay(date), minuteOffset }
}

export function offsetToClockMinutes(minuteOffset: number): number {
  return (Math.round(minuteOffset) + LOGICAL_DAY_ANCHOR_MINUTES) % 1440
}

export function formatClockHHMM(clockMinutes: number): string {
  const normalized = ((Math.round(clockMinutes) % 1440) + 1440) % 1440
  const hours = Math.floor(normalized / 60)
  const mins = normalized % 60
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`
}

function formatNaturalClockPhrase(clockMinutes: number): string {
  const rounded = Math.round(clockMinutes / 15) * 15
  const normalized = ((rounded % 1440) + 1440) % 1440
  const hours = Math.floor(normalized / 60)
  const mins = normalized % 60
  const prefix = hours < 5 ? '凌晨 ' : ''
  const hh = String(hours).padStart(2, '0')
  const mm = String(mins).padStart(2, '0')
  return `${prefix}${hh}:${mm}`
}

function quantile(sortedValues: readonly number[], q: number): number {
  if (sortedValues.length === 0) return 0
  const pos = (sortedValues.length - 1) * q
  const lower = Math.floor(pos)
  const upper = Math.ceil(pos)
  if (lower === upper) return sortedValues[lower]!
  const weight = pos - lower
  return Math.round(sortedValues[lower]! * (1 - weight) + sortedValues[upper]! * weight)
}

function logicalDateDiffDays(earlier: string, later: string): number {
  const [y1, m1, d1] = earlier.split('-').map(Number)
  const [y2, m2, d2] = later.split('-').map(Number)
  const utc1 = Date.UTC(y1!, m1! - 1, d1!)
  const utc2 = Date.UTC(y2!, m2! - 1, d2!)
  return Math.round((utc2 - utc1) / 86_400_000)
}

/**
 * Induces routine from the last 14 logical days using quantiles (median) so occasional all-nighters
 * do not skew the rest window. Returns null whenever history spans fewer than two weeks.
 */
export function induceRoutineFromActivityDays(
  allDays: readonly ActivityDayRow[],
  now: Date,
): InducedRoutine | null {
  if (allDays.length < MIN_ROUTINE_ACTIVE_DAYS) return null

  const sortedByDate = [...allDays].sort((a, b) => a.logicalDate.localeCompare(b.logicalDate))
  const { logicalDate: todayLogical } = toLogicalDaySample(now)
  const earliestDate = sortedByDate[0]!.logicalDate

  if (logicalDateDiffDays(earliestDate, todayLogical) < MIN_ROUTINE_SPAN_DAYS) {
    return null
  }

  const windowDays = sortedByDate.filter((row) => {
    const age = logicalDateDiffDays(row.logicalDate, todayLogical)
    return age >= 0 && age < 14
  })
  if (windowDays.length < MIN_ROUTINE_ACTIVE_DAYS) return null

  // Exclude single-event days where first === last when computing end-of-day quantile if multi-sample days exist.
  const multiSampleDays = windowDays.filter((d) => d.lastMinute > d.firstMinute + 15)
  const effectiveEndDays = multiSampleDays.length >= 7 ? multiSampleDays : windowDays

  const firstSorted = windowDays.map((d) => d.firstMinute).sort((a, b) => a - b)
  const lastSorted = effectiveEndDays.map((d) => d.lastMinute).sort((a, b) => a - b)

  const startMinuteOffset = quantile(firstSorted, 0.5)
  const endMinuteOffset = Math.max(startMinuteOffset + 180, quantile(lastSorted, 0.5))
  if (endMinuteOffset - startMinuteOffset >= 1320) {
    // Active >= 22h/day makes rest window meaningless.
    return null
  }

  const startClock = offsetToClockMinutes(startMinuteOffset)
  const endClock = offsetToClockMinutes(endMinuteOffset)

  return {
    startMinuteOffset,
    endMinuteOffset,
    usualStartHHMM: formatClockHHMM(startClock),
    usualEndHHMM: formatClockHHMM(endClock),
    summaryText: `通常 ${formatNaturalClockPhrase(startClock)} 前后开工，${formatNaturalClockPhrase(endClock)} 前后收工`,
    activeDays: windowDays.length,
  }
}

export function isInRestWindow(routine: InducedRoutine | null, now: Date): boolean {
  if (!routine) return false
  const { minuteOffset } = toLogicalDaySample(now)
  return minuteOffset < routine.startMinuteOffset || minuteOffset > routine.endMinuteOffset
}

export function evaluatePresenceState(input: {
  readonly visible: boolean
  readonly lastInteractionAt: string | null
  readonly lastUserChatAt: string | null
  readonly activeForegroundTurns: number
  readonly routine: InducedRoutine | null
  readonly now: Date
  readonly awayThresholdMs?: number
  readonly activeChatWindowMs?: number
}): PresenceState {
  const nowMs = input.now.getTime()
  const activeChatMs = input.activeChatWindowMs ?? DEFAULT_ACTIVE_CHAT_WINDOW_MS
  const awayMs = input.awayThresholdMs ?? DEFAULT_AWAY_THRESHOLD_MS

  if (input.activeForegroundTurns > 0) return 'chatting'

  const chatAtMs = input.lastUserChatAt ? Date.parse(input.lastUserChatAt) : Number.NaN
  if (!Number.isNaN(chatAtMs) && nowMs >= chatAtMs && nowMs - chatAtMs < activeChatMs) {
    return 'chatting'
  }

  const interactionMs = input.lastInteractionAt ? Date.parse(input.lastInteractionAt) : Number.NaN
  const recentlyActiveOnPage =
    input.visible && !Number.isNaN(interactionMs) && nowMs >= interactionMs && nowMs - interactionMs < awayMs
  if (recentlyActiveOnPage) {
    return 'present'
  }

  if (isInRestWindow(input.routine, input.now)) {
    return 'resting'
  }

  return 'away'
}

export function readActivityDaysFromDb(db: Connection): ActivityDayRow[] {
  return db.prepare<[], ActivityDayRow>(`
    SELECT logical_date AS logicalDate, first_minute AS firstMinute,
           last_minute AS lastMinute, sample_count AS sampleCount
    FROM proactive_activity_days
    ORDER BY logical_date ASC
  `).all()
}

function lastUserMessage(db: Connection) {
  return db.prepare<[], { at: string | null }>("SELECT MAX(created_at) AS at FROM messages WHERE role = 'user'").get()!.at
}

function presenceRow(db: Connection) {
  return db.prepare<[], { visible: number; lastInteractionAt: string | null; previousState: PresenceState; awaySince: string | null; updatedAt: string }>(`
    SELECT visible, last_interaction_at AS lastInteractionAt, current_state AS previousState,
      away_since AS awaySince, updated_at AS updatedAt FROM proactive_presence WHERE id = 1
  `).get()!
}

export function presenceSnapshot(db: Connection, now: Date, activeForegroundTurns: number, awayThresholdMs: number): PresenceSnapshot {
  const row = presenceRow(db)
  const visible = row.visible === 1
  const lastUserChatAt = lastUserMessage(db)
  const routine = induceRoutineFromActivityDays(readActivityDaysFromDb(db), now)
  const state = evaluatePresenceState({
    visible, lastInteractionAt: row.lastInteractionAt ?? lastUserChatAt, lastUserChatAt, activeForegroundTurns, routine, now, awayThresholdMs,
  })
  return { ...row, visible, state, returnedFromAway: false, routineSummary: routine?.summaryText ?? null }
}

function recordActivityDay(db: Connection, reported: string) {
  const { logicalDate, minuteOffset } = toLogicalDaySample(new Date(reported))
  db.prepare(`INSERT INTO proactive_activity_days (logical_date, first_minute, last_minute, sample_count, updated_at)
    VALUES (?, ?, ?, 1, ?) ON CONFLICT(logical_date) DO UPDATE SET
      first_minute = MIN(first_minute, excluded.first_minute), last_minute = MAX(last_minute, excluded.last_minute),
      sample_count = sample_count + 1, updated_at = MAX(updated_at, excluded.updated_at)`)
    .run(logicalDate, minuteOffset, minuteOffset, reported)
}

export function recordChatActivity(db: Connection, timestamp: string, now: Date, returnThresholdMs: number) {
  const { lastInteractionAt } = presenceRow(db)
  if (lastInteractionAt && +now - Date.parse(lastInteractionAt) >= returnThresholdMs) {
    // Either chat can end an absence. Only a completed main reply consumes this marker.
    db.prepare(`UPDATE proactive_presence SET return_pending_since = ? WHERE id = 1
      AND (return_pending_since IS NULL OR return_pending_since < ?)`).run(now.toISOString(), logicalDayBounds(now)[0])
  }
  recordActivityDay(db, timestamp)
  db.prepare(`UPDATE proactive_presence SET visible = 1, current_state = 'chatting', away_since = NULL,
    last_interaction_at = MAX(COALESCE(last_interaction_at, ?), ?), updated_at = MAX(updated_at, ?) WHERE id = 1`)
    .run(timestamp, timestamp, timestamp)
}

export function reportPresence(
  db: Connection, input: ReportPresenceInput, now: Date, activeForegroundTurns: number,
  { awayThresholdMs, returnThresholdMs }: { awayThresholdMs: number; returnThresholdMs: number },
): PresenceSnapshot {
  const previous = presenceRow(db)
  const reported = input.lastInteractionAt ? new Date(input.lastInteractionAt).toISOString() : null
  const lastInteractionAt = reported && (!previous.lastInteractionAt || reported > previous.lastInteractionAt)
    ? reported : previous.lastInteractionAt
  if (input.visible && reported) recordActivityDay(db, reported)
  const updatedAt = now.toISOString()
  db.prepare('UPDATE proactive_presence SET visible = ?, last_interaction_at = ?, updated_at = ? WHERE id = 1')
    .run(input.visible ? 1 : 0, lastInteractionAt, updatedAt)
  const snapshot = presenceSnapshot(db, now, activeForegroundTurns, awayThresholdMs)
  const previousActivity = previous.lastInteractionAt ?? lastUserMessage(db)
  const gap = lastInteractionAt && previousActivity ? Date.parse(lastInteractionAt) - Date.parse(previousActivity) : 0
  const wasAway = gap >= awayThresholdMs || previous.previousState === 'away' || previous.previousState === 'resting'
  const returnedFromAway = snapshot.state === 'present' && wasAway && gap > 0 && (gap >= returnThresholdMs
    || toLogicalDaySample(new Date(lastInteractionAt!)).logicalDate !== toLogicalDaySample(new Date(previousActivity!)).logicalDate)
  const awaySince = snapshot.state === 'away' || snapshot.state === 'resting'
    ? previous.awaySince ?? previousActivity ?? updatedAt : null
  db.prepare(`UPDATE proactive_presence SET current_state = ?, away_since = ?,
    return_pending_since = COALESCE(?, return_pending_since) WHERE id = 1`)
    .run(snapshot.state, awaySince, returnedFromAway ? lastInteractionAt : null)
  return { ...snapshot, awaySince, returnedFromAway, previousState: wasAway && previous.previousState !== 'resting' ? 'away' : previous.previousState }
}
