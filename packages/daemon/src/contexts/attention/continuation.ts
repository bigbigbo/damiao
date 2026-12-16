import { LoopContinuationSettlement, LoopContinuationToolParameters, ValidationError, type LoopContinuation, type LoopContinuationInput,
  type LoopContinuationStatus, type LoopProbeBinding } from '@damiao/contracts'
import { Schema } from 'effect'
import type { BrainTool } from '../brain/domain.js'
import type { Connection } from '../../platform/sqlite-store.js'
import { digestOf, logicalDayBounds, type Observation } from './domain.js'
import type { dryRunProbe } from './probes/index.js'

const DEFAULT_HOPS = 5
const DEFAULT_DURATION_MINUTES = 120
const quietStatuses = "('armed', 'running', 'waiting', 'escalated')"
export const withoutContinuationSql = `NOT EXISTS (SELECT 1 FROM loop_continuations c WHERE c.loop_id = loops.id AND c.status IN ${quietStatuses})`

export interface ContinuationRow {
  loop_id: string; prompt: string; status: LoopContinuationStatus; hops_used: number; max_hops: number
  max_duration_minutes: number; started_at: string | null; deadline_at: string | null; stage_note: string | null
  last_summary: string | null; next_run_at: string | null; pending_digest: string | null; pending_summary: string | null
  run_id: string | null; resume_touch_id: string | null; tokens_used: number; budget_waived: 0 | 1
}

export const readContinuation = (db: Connection, id: string) => db.prepare<[string], ContinuationRow>(
  'SELECT * FROM loop_continuations WHERE loop_id = ?',
).get(id)

export const continuationManaged = (db: Connection, id: string) => Boolean(db.prepare(
  `SELECT 1 FROM loop_continuations WHERE loop_id = ? AND status IN ${quietStatuses}`,
).get(id))

// Historical budget-stop cards didn't offer an explicit waiver.
const offersBudgetWaiver = (db: Connection, touchId: string) => Boolean(db.prepare(
  "SELECT 1 FROM touches WHERE id = ? AND json_extract(meta_json, '$.continuationBudgetWaiver') = 1",
).get(touchId))

export const continuationView = (db: Connection, row: ContinuationRow): LoopContinuation => ({
  status: row.status, hopsUsed: row.hops_used, maxHops: row.max_hops, stageNote: row.stage_note,
  startedAt: row.started_at, nextCheckAt: row.next_run_at, canExtend: row.resume_touch_id !== null,
  ...(row.resume_touch_id && offersBudgetWaiver(db, row.resume_touch_id) ? { extendKind: 'daily_budget_waiver' } : {}),
})

export function armContinuation(db: Connection, loopId: string, input: LoopContinuationInput) {
  const existing = readContinuation(db, loopId)
  if (existing?.resume_touch_id) {
    db.prepare("UPDATE touches SET reaction = COALESCE(reaction, 'ack') WHERE id = ?").run(existing.resume_touch_id)
  }
  db.prepare(`INSERT INTO loop_continuations (loop_id, prompt, status, max_hops, max_duration_minutes)
    VALUES (?, ?, 'armed', ?, ?) ON CONFLICT(loop_id) DO UPDATE SET prompt = excluded.prompt,
      max_hops = excluded.max_hops, max_duration_minutes = excluded.max_duration_minutes,
      status = 'armed', hops_used = 0, started_at = NULL, deadline_at = NULL, stage_note = NULL, last_summary = NULL,
      next_run_at = NULL, pending_digest = NULL, pending_summary = NULL, run_id = NULL, resume_touch_id = NULL, budget_waived = 0`)
    .run(loopId, input.prompt, input.maxHops ?? DEFAULT_HOPS, input.maxDurationMinutes ?? DEFAULT_DURATION_MINUTES)
}

export function cancelContinuation(db: Connection, loopId: string) {
  db.prepare(`UPDATE loop_continuations SET status = 'cancelled', next_run_at = NULL, run_id = NULL, resume_touch_id = NULL,
    pending_digest = NULL, pending_summary = NULL, budget_waived = 0 WHERE loop_id = ? AND status IN ${quietStatuses}`).run(loopId)
}

export function extendContinuation(db: Connection, loopId: string, now: Date, touchId?: string) {
  const row = readContinuation(db, loopId)
  const offered = row?.resume_touch_id
  if (row?.status !== 'escalated' || !offered || (touchId && touchId !== offered)) {
    throw new ValidationError({ message: '续跑状态已变化，请查看最新进度。' })
  }
  db.prepare(`UPDATE loop_continuations SET status = 'waiting', hops_used = 0, max_hops = ?, started_at = NULL,
    deadline_at = NULL, next_run_at = ?, resume_touch_id = NULL, budget_waived = ? WHERE loop_id = ?`)
    .run(DEFAULT_HOPS, now.toISOString(), Number(offersBudgetWaiver(db, offered)), loopId)
  db.prepare("UPDATE touches SET reaction = COALESCE(reaction, 'extend_continuation') WHERE id = ?").run(offered)
  db.prepare("UPDATE loops SET state = 'open', court = 'me', updated_at = ? WHERE id = ?").run(now.toISOString(), loopId)
}

export const continuationDeadline = (now: Date, minutes: number) => new Date(+now + minutes * 60_000).toISOString()

/** The caller supplies a current, confirmed observation of the bound probe and its exact object. */
export function queueContinuationObservation(db: Connection, loopId: string, observation: Observation, now: Date) {
  const row = readContinuation(db, loopId)
  if (!row || (row.status !== 'armed' && row.status !== 'waiting')) return
  const digest = digestOf([observation.probe, observation.objectKey, observation.digest])
  if (observation.verdict !== 'done' || observation.level < 2 || db.prepare(`SELECT 1 FROM touches
    WHERE loop_id = ? AND digest = ? AND json_extract(meta_json, '$.continuationRun') = 1`).get(loopId, digest)) {
    if (row.pending_digest) db.prepare('UPDATE loop_continuations SET pending_digest = NULL, pending_summary = NULL WHERE loop_id = ?').run(loopId)
    return
  }
  db.prepare(`UPDATE loop_continuations SET pending_digest = ?, pending_summary = ?,
    started_at = COALESCE(started_at, ?), deadline_at = COALESCE(deadline_at, ?) WHERE loop_id = ?`)
    .run(digest, observation.summary.slice(0, 500), now.toISOString(), continuationDeadline(now, row.max_duration_minutes), loopId)
}

export const continuationSpentToday = (db: Connection, now: Date) => db.prepare<[string, string], { spent: number }>(`
  SELECT COALESCE(SUM(tokens), 0) AS spent FROM touches WHERE shadow = 0 AND at >= ? AND at < ?
  AND json_extract(meta_json, '$.continuationRun') = 1`).get(...logicalDayBounds(now))!.spent

export const continuationRecheckAt = (now: Date, seconds: number) =>
  new Date(+now + Math.max(120, Math.min(3600, seconds)) * 1000).toISOString()

type CheckedProbe = Extract<Awaited<ReturnType<typeof dryRunProbe>>, { ok: true }>
export type CheckedSettlement = Exclude<LoopContinuationSettlement, { outcome: 'wait' }>
  | (Omit<Extract<LoopContinuationSettlement, { outcome: 'wait' }>, 'probe'> & { checkedProbe?: CheckedProbe })

export interface ContinuationAttempt {
  readonly title: string
  readonly prompt: string
  readonly evidence: string
  readonly previousSummary: string | null
  readonly hop: number
  readonly maxHops: number
  readonly tokenBudget: number
  readonly checkProbe: (binding: LoopProbeBinding, signal: AbortSignal) => Promise<CheckedProbe>
  readonly reportUsage: (tokens: number) => void
}

export interface ContinuationResult {
  readonly settlement?: CheckedSettlement
  readonly failure?: string
  readonly budgetExhausted?: boolean
}

const decodeSettlement = Schema.decodeUnknownSync(LoopContinuationSettlement, { onExcessProperty: 'error' })

export function continuationSettlementTool(attempt: ContinuationAttempt, signal: AbortSignal, accept: (result: CheckedSettlement) => void): BrainTool {
  let submitted = false
  return {
    name: 'loop_continuation_settle', stepLabel: '提交续跑结果',
    description: 'Settle this read-only hop once. done: give the verified report. wait: provide a one-line stageNote, factual handoff summary, and a new probe and/or recheckAfterSeconds (120 to 3600). escalate: give the blocker and up to two user decision options. Write progress and reports in Chinese.',
    parameters: LoopContinuationToolParameters, endsTurnOnCompletion: true,
    async execute(input, toolSignal) {
      const current = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal
      current.throwIfAborted()
      if (submitted) throw new Error('本轮续跑已经交卷')
      const settlement = decodeSettlement(input)
      if (settlement.outcome === 'wait') {
        const { probe, ...wait } = settlement
        const checkedProbe = probe ? await attempt.checkProbe(probe, current) : undefined
        current.throwIfAborted()
        if (submitted) throw new Error('本轮续跑已经交卷')
        accept({ ...wait, ...(checkedProbe ? { checkedProbe } : {}) })
      } else accept(settlement)
      submitted = true
      return { __endProactiveTurn: true }
    },
  }
}
