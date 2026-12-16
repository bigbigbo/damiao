import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { constants } from 'node:fs'
import { copyFile, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  ConflictError, CONTINUATION_DAILY_WAIVER_LABEL, NotFoundError, ReasonCode as ReasonCodeSchema, ValidationError,
  type AttentionCardOption, type AttentionCardRef, type AttentionConfig, type AttentionExplanation,
  type AttentionExposeResult, type AttentionHabitsResult, type AttentionLedger, type AttentionLoop, type AttentionMoment, type AttentionPsRef,
  type AttentionOnboarding, type AttentionReactResult, type AttentionRuleInput, type AttentionLogs, type PresenceSnapshot, type ReportPresenceInput,
  type AttentionSurface, type AttentionWhisper, type CaptureLoopInput, type CaptureLoopReceipt, type EvidenceLevel, type EvidenceVerdict,
  type SilentProbe, type UpdateAttentionHabitInput,
  type LoopClosedBy, type LoopCloseBy, type LoopCourt, type LoopId,
  type LoopLane, type LoopProbeBinding, type LoopState, type LoopTrust, type Message, type MessageId, type ProbeKind, type ProbeStatus, type ReactAttentionTouchInput,
  type ReasonCode, type RenderedBy, type SensorProbeBinding, type TouchPosture, type UpdateAttentionConfigInput, type UpdateAttentionLoopInput,
  type RescueAttentionInboundInput, type AttentionReceiptRef,
  type JudgeModelStatus, type JudgeTestResults, type UpdateWorldFactInput, type WorldFact, type WorldFactInput,
} from '@damiao/contracts'
import { Cause, Context, Effect, Layer, Option, Schema, Semaphore } from 'effect'
import { CommandRunner } from '../../platform/command-runner.js'
import { DaemonConfig } from '../../platform/config.js'
import { notifyDesktop, type DesktopNotification } from '../../platform/desktop-notification.js'
import { SqliteStore, type Connection, type WriteTransaction } from '../../platform/sqlite-store.js'
import { InferenceError, TOKEN_BUDGET_EXHAUSTED_MESSAGE } from '../brain/domain.js'
import { validateUnattendedReadOnlyCommand } from '../brain/command-guards.js'
import { focusFilePath, parseFocusMarkdown, validatedFocusMarkdown } from '../brain/focus-store.js'
import { cachedReviewRequests, probeHasTerminalCounterEvidence, sensorProtocol, type StoredSensorFragment } from '../connectors/fragment-facts.js'
import { AmbientContextService } from '../connectors/domain.js'
import { postAssistantMessage, postUserMessage } from '../conversation/infra.js'
import { readBackgroundLimits, readAttentionConfig, writeAttentionConfig, type EffectiveAttentionConfig } from './config.js'
import {
  armContinuation, cancelContinuation, continuationDeadline, continuationManaged, continuationRecheckAt, continuationSpentToday,
  continuationView, extendContinuation, queueContinuationObservation, readContinuation, withoutContinuationSql,
  type ContinuationAttempt, type ContinuationResult, type ContinuationRow,
} from './continuation.js'
import {
  afterProbeRun, applyClosureMatrix, confirmObservation, CONTINUATION_MAX_HOP_MS, CONTINUATION_MAX_TOKENS, digestOf, explainReason, explainReasons, inRestWindow, inWrapWindow, isEntityObjectKey,
  logicalDay, logicalDayBounds, MIN_VERIFY_MS, nextArrival, P3_SILENT_PROBES, parseProbeArgs, PREP_STOP_RATIO, probeTargetKey, PROBE_BROKEN_AFTER_FAILURES, PROBE_MAX_LEVEL, safeHttpUrl,
  saidGoodbye, saidPhaseDone, UNDO_WINDOW_MS, waitingSince, wrapLine,
  type CandidateTrace, type LoopView, type Observation, type ProbeArgs,
} from './domain.js'
import { activeWorldFactById, correctWorldFact, dismissWorldFact, listActiveWorldFacts, localWorldDeadline, maintainWorldFacts, matchesWorldFactScope, renderWorldFactsPrompt, takeWorldFactNotices, upsertWorldFact, WORLD_FACT_DISMISSAL, WORLD_FACT_NOTICE } from './facts.js'
import { applyHabitAction, applyRule, circuitTripped, habitsOf, putHabit, quietSources, rhythmOf, sourceLabel, tripCircuit, writeRhythm } from './habits.js'
import { normalizeObjectKey, planFocusImport, projectOf, type LoopDraft } from './importer.js'
import {
  emptyHint, INTERRUPTED_HINT, publicOnboarding, readOnboarding, scanLocal, writeOnboarding, type OnboardingState,
} from './onboarding.js'
import { cleanPrep, prepFacts, prepRequest, prepsByLoop } from './prep.js'
import { bindSourceProbe, sourceProbeEligibleSql } from './probe-binding.js'
import { dryRunProbe, inferProbeFromObjectKeys, runProbe, sensorProbeArgs, type ProbeCommand, type ProbeDeps } from './probes/index.js'
import { jiraProbeKind } from './probes/kinds.js'
import { emptyIdentity, isSelfActor, resolveSelfIdentity, type SelfIdentity } from './probes/self-identity.js'
import {
  goalsBody, migrateGoals, PROJECTION_HEADER, readFocus, readGoals, readProjectionState, renderProjection,
  writeFocus, writeProjectionState, type ProjectedLoop, type ProjectionState,
} from './projection.js'
import {
  cardOptions, rawQuote, receiptLine, type CardSubject, type PhraseLine,
} from './render.js'
import { readAttentionLogs } from './logs.js'
import { presenceSnapshot, recordChatActivity, reportPresence } from './presence.js'
import {
  applyJudgeBatch, freezeJudgeBatch, judgeBatch, judgeState, judgeStatus, recordJudgeUsage, saveJudgeState,
  setJudgeFault, markJudgeDegraded, resetJudgeFault, urgentAllowed, judgeSourceMuted, JUDGE_SAMPLES,
  classifyBatch, judgePatrol, patrolSlot, recentJudgeUnits, JUDGE_TIMEOUT_MS, FALLBACK_JUDGE_TIMEOUT_MS,
  type ClassifyCase, type FrozenBatch, type JudgeDelivery,
} from './judge.js'
import { compactInboundText, deskActivity, filteredInbound, inboundOf, rescueInbound } from './inbound.js'
import {
  arrivalExtras, handoffDigest, handoffPool, hasFreshProbe, inHandIds, latestDeliveryEvidence, momentEnabled,
  overnightRisks, pendingCompletion, phraseHandoff, resolveDeliveryFacts, VERIFY_CACHE_MS, wrapLines,
  type HandoffFacts, type HandoffItem, type HandoffMoment, type HandoffRender, type HandoffTurnContext,
} from './handoff.js'

export { readAttentionConfig } from './config.js'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const STALE_RETURN_COOLDOWN_MS = 2 * HOUR
const DELIVERY_TIMEOUT_MS = 5_000
const PROMPT_INDEX_SIZE = 12
/** Tray actions that take a loop on; only these count as "tell me sooner". */
/** The Friday wrap names at most this many work items, and its count is the names it shows. */
const FRIDAY_PROMISE_MAX = 5
const LIVE_STATES: readonly LoopState[] = ['open', 'presumed_done', 'someday']
const isLive = (state: LoopState) => LIVE_STATES.includes(state)

const silentProbes = (config: Pick<AttentionConfig, 'silentProbes'>): ReadonlySet<ProbeKind> =>
  new Set(P3_SILENT_PROBES.filter((probe) => config.silentProbes[probe]))

// --- Ledger repository --------------------------------------------------------------------------------------------

interface LoopRow {
  id: string; source_key: string | null; source_url: string | null; title: string; court: LoopCourt; close_by: LoopCloseBy
  probe_kind: ProbeKind | null; probe_args_json: string; probe_status: ProbeStatus; probe_failures: number
  lane: LoopLane; project_key: string | null; trust: LoopTrust; engaged_at: string | null
  fulfillment: number; blocking: number; state: LoopState; due_at: string | null; lead_hours: number; irreversible: number
  ask_line: string | null; options_json: string; ask_digest: string | null; told_digest: string | null
  last_touched_at: string | null; waited_work_units: number; defer_count: number
  surface_after: string | null; next_verify_at: string | null; last_verified_at: string | null; unchanged_runs: number
  pre_authorized: string | null; closed_by: LoopClosedBy | null; closed_at: string | null; close_note: string | null
  created_at: string; updated_at: string
}

interface ViewRow extends LoopRow {
  evidence_digest: string | null
  evidence_summary: string | null
  external_delta_at: string | null
  told_at: string | null
  told_reaction: string | null
  told_replied_at: string | null
  told_sensor_updated_at: string | null
}

interface Tracked {
  readonly row: ViewRow
  readonly view: LoopView
}

const readLoop = (db: Connection, id: string) => db.prepare<[string], LoopRow>('SELECT * FROM loops WHERE id = ?').get(id)

function probeArgsOf(row: Pick<LoopRow, 'probe_kind' | 'probe_args_json'>): ProbeArgs | null {
  if (!row.probe_kind) return null
  try { return parseProbeArgs(row.probe_kind, JSON.parse(row.probe_args_json)) } catch { return null }
}

/** Caller-supplied probe arguments without a git_ref `pinned`, which only the probe's own reading may set. */
function withoutPin(args: unknown): unknown {
  if (!args || typeof args !== 'object' || !('pinned' in args)) return args
  const { pinned: _pinned, ...rest } = args as Record<string, unknown>
  return rest
}

/** A git_ref probe with the integrated commit it read; every other probe unchanged. */
const pinnedArgs = (args: ProbeArgs, pin: string | undefined): ProbeArgs =>
  (args.kind === 'git_ref' && pin ? { ...args, pinned: pin } : args)

const focusIdOf = (sourceKey: string | null) => (sourceKey?.startsWith('focus:') && !sourceKey.startsWith('focus:title:') ? sourceKey.slice(6) : null)

function objectKeysByLoop(db: Connection): Map<string, string[]> {
  const keys = new Map<string, string[]>()
  for (const { loopId, objectKey } of db.prepare<[], { loopId: string; objectKey: string }>(
    'SELECT loop_id AS loopId, object_key AS objectKey FROM loop_objects ORDER BY loop_id, object_key',
  ).all()) keys.set(loopId, [...(keys.get(loopId) ?? []), objectKey])
  return keys
}

function toContract(db: Connection, row: LoopRow, objectKeys: readonly string[]): AttentionLoop {
  const continuation = readContinuation(db, row.id)
  return {
    id: row.id as LoopId, sourceKey: row.source_key, sourceUrl: safeHttpUrl(row.source_url), title: row.title, court: row.court, closeBy: row.close_by,
    probeKind: row.probe_kind, probeStatus: row.probe_status, lane: row.lane, projectKey: row.project_key, trust: row.trust,
    fulfillment: row.fulfillment === 1, blocking: row.blocking === 1, state: row.state, dueAt: row.due_at,
    lastTouchedAt: row.last_touched_at, waitedWorkUnits: row.waited_work_units, deferCount: row.defer_count,
    surfaceAfter: row.surface_after, nextVerifyAt: row.next_verify_at, closedBy: row.closed_by, closedAt: row.closed_at,
    closeNote: row.close_note, objectKeys: [...objectKeys], ...(continuation ? { continuation: continuationView(db, continuation) } : {}),
  }
}

/** A shift reminder waits when the user has interacted in the last 15 s (actively typing in the UI). */
const SHIFT_TYPING_GUARD_MS = 15_000

const isTypingRecently = (db: Connection, now: Date) => {
  const at = db.prepare<[], { at: string | null }>('SELECT last_interaction_at AS at FROM proactive_presence WHERE id = 1').get()?.at
  if (!at) return false
  const parsed = Date.parse(at)
  if (Number.isNaN(parsed)) return false
  // Clamp forward browser clock skew (age < 0) conservatively as actively typing rather than failing open.
  return now.getTime() - parsed < SHIFT_TYPING_GUARD_MS
}

/**
 * Open-ish loops with what the kernel needs: newest evidence, newest real external change, the promised result on the
 * loop's own defining object, what the assistant last shared, and activity-aware waiting.
 */
function readTracked(db: Connection, now: Date): Tracked[] {
  const rows = db.prepare<[], ViewRow>(`
    SELECT loops.*,
      (SELECT digest FROM evidence WHERE loop_id = loops.id ORDER BY observed_at DESC, rowid DESC LIMIT 1) AS evidence_digest,
      (SELECT summary FROM evidence WHERE loop_id = loops.id AND level >= 1 ORDER BY observed_at DESC, rowid DESC LIMIT 1) AS evidence_summary,
      (SELECT MAX(observed_at) FROM evidence WHERE loop_id = loops.id AND level >= 2 AND actor_is_self = 0
         AND verdict IN ('progressed', 'done', 'reopened')) AS external_delta_at,
      (SELECT at FROM touches WHERE loop_id = loops.id AND posture = 'card' AND shadow = 0 ORDER BY at DESC, rowid DESC LIMIT 1) AS told_at,
      (SELECT reaction FROM touches WHERE loop_id = loops.id AND posture = 'card' AND shadow = 0 ORDER BY at DESC, rowid DESC LIMIT 1) AS told_reaction,
      (SELECT json_extract(meta_json, '$.repliedAt') FROM touches WHERE loop_id = loops.id AND posture = 'card' AND shadow = 0 ORDER BY at DESC, rowid DESC LIMIT 1) AS told_replied_at,
      (SELECT json_extract(meta_json, '$.sensorUpdatedAt') FROM touches WHERE loop_id = loops.id AND posture = 'card' AND shadow = 0 ORDER BY at DESC, rowid DESC LIMIT 1) AS told_sensor_updated_at
    FROM loops WHERE state IN ('open', 'presumed_done', 'someday') ORDER BY id
  `).all()
  // A result stands only while it is the newest word on its object: a later red CI or reopen withdraws it.
  const results = new Map(db.prepare<[], { key: string; at: string }>(`SELECT key, observed_at AS at FROM (
    SELECT loop_id || char(31) || probe || char(31) || object_key AS key, observed_at, level, actor_is_self, verdict,
      ROW_NUMBER() OVER (PARTITION BY loop_id, probe, object_key ORDER BY observed_at DESC, rowid DESC) AS rank
    FROM evidence WHERE loop_id IN (SELECT id FROM loops WHERE state IN ('open', 'presumed_done', 'someday')))
    WHERE rank = 1 AND level = 3 AND actor_is_self = 0 AND verdict = 'done'`).all().map(({ key, at }) => [key, at]))
  return rows.map((row) => {
    const args = probeArgsOf(row)
    const toldUnanswered = row.told_at !== null && row.told_reaction === null && row.told_replied_at === null
      && row.told_sensor_updated_at === null
    const base = {
      id: row.id, sourceKey: row.source_key, title: row.title, court: row.court, lane: row.lane, projectKey: row.project_key, trust: row.trust,
      engagedAt: row.engaged_at, fulfillment: row.fulfillment === 1, blocking: row.blocking === 1, state: row.state,
      dueAt: row.due_at, leadHours: row.lead_hours, askLine: row.ask_line, askDigest: row.ask_digest, lastTouchedAt: row.last_touched_at,
      surfaceAfter: row.surface_after, createdAt: row.created_at, evidenceDigest: row.evidence_digest,
      externalDeltaAt: row.external_delta_at, toldDigest: row.told_digest, toldAt: row.told_at,
      toldUnanswered,
      resultAt: args ? results.get([row.id, row.probe_kind, probeTargetKey(args)].join('\u001f')) ?? null : null,
    }
    return { row, view: base }
  })
}

const historicalSpend = (db: Connection, bounds: [string, string]) => db.prepare<[string, string], { tokens: number }>(`
  SELECT COALESCE(SUM(tokens_total), 0) AS tokens FROM proactive_token_usage WHERE created_at >= ? AND created_at < ?
`).get(...bounds)!.tokens

const spentToday = (db: Connection, now: Date, bounds = logicalDayBounds(now)) => historicalSpend(db, bounds)
  + db.prepare<[string, string], { spent: number }>(
    'SELECT COALESCE(SUM(tokens), 0) AS spent FROM touches WHERE shadow = 0 AND at >= ? AND at < ?',
  ).get(...bounds)!.spent

const continuationTokenBudget = (db: Connection, now: Date, config: EffectiveAttentionConfig, row: ContinuationRow) =>
  config.continuationDailyCap === null || row.budget_waived === 1 ? CONTINUATION_MAX_TOKENS
    : Math.min(CONTINUATION_MAX_TOKENS, config.dailyTokenCap - spentToday(db, now),
      config.continuationDailyCap - continuationSpentToday(db, now))

/** Proactive Prep's share of today's spend: its own sub-bucket inside the zero-exemption cap. */
const prepSpentToday = (db: Connection, now: Date) => db.prepare<[string, string], { spent: number }>(`SELECT COALESCE(SUM(tokens), 0) AS spent
  FROM touches WHERE shadow = 0 AND at >= ? AND at < ? AND json_extract(meta_json, '$.prep') IS NOT NULL`).get(...logicalDayBounds(now))!.spent

/** Live cards that count against the daily quota: spontaneous ones only. */
const quotaCardsToday = (db: Connection, now: Date) => db.prepare<[string, string], { n: number }>(`SELECT COUNT(*) AS n FROM touches
  WHERE shadow = 0 AND posture = 'card' AND at >= ? AND at < ? AND json_extract(meta_json, '$.quota') = 1`).get(...logicalDayBounds(now))!.n

const circuitOpen = (db: Connection, kind: ProbeKind | null) => kind !== null && circuitTripped(db, kind)

/** What the audit shows for a touch, frozen when it happened so later changes cannot rewrite history. */
interface TouchMeta {
  readonly handoff?: true
  readonly skipped?: true
  readonly skipRevision?: string
  readonly arrivalMarker?: string
  readonly extraFactKeys?: readonly string[]
  readonly staleReturn?: true
  readonly replyMessageId?: MessageId
  readonly courtObserved?: LoopCourt
  readonly courtObservedAt?: string
  readonly courtSync?: true
  readonly verified?: boolean
  readonly hasSourceUrl?: boolean
  readonly worldDeadline?: { readonly factId: string; readonly at: string; readonly loopIds: readonly string[] }
  readonly patrol?: NonNullable<ReturnType<typeof patrolSlot>>['name']
  readonly urgentDigest?: string
  readonly judgeRuling?: unknown
  readonly background?: 'agent_patrol' | 'memory_consolidation'
  readonly continuationRun?: 1
  readonly continuationCard?: true
  readonly continuationBudgetWaiver?: true
  readonly title?: string
  readonly focusId?: string | null
  readonly state?: LoopState
  readonly probe?: string
  readonly level?: EvidenceLevel
  readonly evidence?: string
  /** Live cards: the message that carried it, its buttons, and whether it used up a spontaneous slot. */
  readonly messageId?: string
  readonly options?: readonly AttentionCardOption[]
  readonly quota?: 0 | 1
  /** The user already asked for the next card from this one. */
  readonly nextAsked?: 1
  /** When the user answered this specific reminder touch via chat reply or quote. */
  readonly repliedAt?: string
  /** Where a live card sits (absent: the main timeline) and, off the timeline, the line it shows. */
  readonly surface?: AttentionSurface
  readonly text?: string
  /** Proactive Prep: booked before the call, settled after; the text only once it is `ready`. */
  readonly prep?: { readonly status: 'pending' | 'ready' | 'failed'; readonly digest: string | null; readonly text?: string }
}

interface TouchInput {
  readonly id?: string
  readonly at: Date
  readonly loopId: string | null
  readonly moment: AttentionMoment | null
  readonly posture: TouchPosture
  readonly reasonCodes: readonly ReasonCode[]
  readonly candidates?: readonly CandidateTrace[]
  readonly digest?: string | null
  readonly renderedBy?: RenderedBy | null
  readonly tokens?: number
  readonly meta?: TouchMeta
}

/** The schema forbids a shadow touch from spending tokens or claiming an LLM render. */
function insertTouch(db: Connection, touch: TouchInput): string {
  const id = touch.id ?? `touch_${randomUUID()}`
  db.prepare(`INSERT INTO touches (id, at, loop_id, moment, lane, posture, reason_codes_json, candidates_json, digest, rendered_by, tokens,
    shadow, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, touch.at.toISOString(), touch.loopId, touch.moment, touch.loopId && readLoop(db, touch.loopId)?.lane === 'personal' ? 'personal' : 'work', touch.posture,
    JSON.stringify(touch.reasonCodes), JSON.stringify(touch.candidates ?? []), touch.digest ?? null, touch.renderedBy ?? null,
    Math.round(touch.tokens ?? 0), 0, JSON.stringify(touch.meta ?? {}),
  )
  return id
}

const ledgerChanged = (tx: WriteTransaction, reason: string, loopId: string | null = null) =>
  tx.appendEvent({ type: 'attention.updated', entityId: 'attention-ledger', version: 1, summary: { reason, loopId } })

function broadcastAutoClose(tx: WriteTransaction, before: LoopRow | undefined, after: LoopRow | undefined) {
  if (!before || !after || (before.state !== 'open' && before.state !== 'presumed_done') || after.state !== 'soft_closed'
    || !after.closed_at || !['self', 'evidence'].includes(after.closed_by ?? '')) return
  const undoUntil = new Date(Date.parse(after.closed_at) + UNDO_WINDOW_MS).toISOString()
  if (tx.db.prepare(`SELECT 1 FROM messages, json_each(messages.refs_json) AS ref
    WHERE json_extract(ref.value, '$.kind') = 'attention_receipt'
    AND json_extract(ref.value, '$.loopId') = ? AND json_extract(ref.value, '$.undoUntil') = ?`)
    .get(after.id, undoUntil)) return
  const title = compactInboundText(after.title, 160) || '这件事'
  const summary = compactInboundText(after.close_note ?? '') || '已核实完成'
  const ref: AttentionReceiptRef = { kind: 'attention_receipt', loopId: after.id as LoopId, title, summary, undoUntil }
  postAssistantMessage(tx, null, `「${title}」已自动标为已完成（${summary}）。`, [ref], { quiet: true })
}

export interface EvidenceOutcome {
  readonly loopId: string
  readonly state: LoopState
  readonly reason: ReasonCode
  readonly shift: boolean
  readonly projectKey: string | null
}

interface CourtMoveNotice {
  readonly loopId: string
  readonly touchId: string
  readonly digest: string
  readonly facts: HandoffFacts
}

const isLiveLoop = (row: LoopRow) => row.state === 'open' || row.state === 'presumed_done' || row.state === 'someday'

function applyObservedCourt(db: Connection, row: LoopRow, observation: Observation, now: Date, notices: CourtMoveNotice[]): EvidenceOutcome | null {
  const { court, level, verdict } = observation
  if (!isLiveLoop(row) || level < 2 || verdict === 'done' || verdict === 'reopened') return null
  const confirmed = court ? db.prepare(`SELECT 1 FROM touches WHERE loop_id = ?
    AND json_extract(meta_json, '$.courtObserved') = 'you' LIMIT 1`).get(row.id) : undefined
  const moved = court === 'them' && row.court === 'you'
  const returned = court === 'you' && row.court === 'them'
  if (!moved && !returned && court === 'you' && row.court === 'you' && !confirmed) {
    insertTouch(db, { at: now, loopId: row.id, moment: null, posture: 'quiet', reasonCodes: [],
        digest: observation.digest, meta: { courtObserved: 'you', courtObservedAt: observation.observedAt } })
  }
  if (!moved && !returned) return null
  const state = moved && row.trust === 'inferred' && row.engaged_at === null ? 'soft_closed' : row.state
  const iso = now.toISOString()
  if (state === 'soft_closed') db.prepare(`UPDATE loops SET court = ?, state = 'soft_closed', closed_by = 'evidence',
    closed_at = ?, close_note = ?, updated_at = ? WHERE id = ?`).run(court, iso, observation.summary, iso, row.id)
  else db.prepare('UPDATE loops SET court = ?, updated_at = ? WHERE id = ?').run(court, iso, row.id)
  const reason = moved ? 'jit_court_moved' : 'progressed'
  const touchId = insertTouch(db, { at: now, loopId: row.id, moment: null, posture: 'quiet', digest: observation.digest,
    reasonCodes: moved ? [reason, 'not_your_court'] : [reason],
    meta: { evidence: observation.summary, courtObserved: court, courtObservedAt: observation.observedAt } })
  if (moved) {
    const sourceUrl = safeHttpUrl(observation.url) ?? safeHttpUrl(row.source_url)
    db.prepare('UPDATE loops SET source_url = COALESCE(?, source_url) WHERE id = ?').run(sourceUrl, row.id)
    const told = row.told_digest !== null || db.prepare(`SELECT 1 FROM touches WHERE loop_id = ? AND shadow = 0
      AND (posture = 'card' OR json_extract(meta_json, '$.handoff') IS 1) LIMIT 1`).get(row.id)
    if (row.state !== 'someday' && (told || row.trust === 'explicit') && (!observation.initialMisclassification || confirmed)) {
      notices.push({ loopId: row.id, touchId, digest: observation.digest, facts: {
        title: row.title, summary: observation.summary, observedAt: observation.observedAt, sourceUrl,
        verified: observation.probe !== 'sensor_fact',
      } })
    }
  }
  return { loopId: row.id, state, reason, shift: false, projectKey: row.project_key }
}

/** Appends one observation and runs the closing matrix; any state change leaves a touch behind. */
function recordEvidence(db: Connection, row: LoopRow, observation: Observation, now: Date, silent: ReadonlySet<ProbeKind>): EvidenceOutcome {
  db.prepare(`INSERT INTO evidence (id, object_key, loop_id, probe, level, verdict, actor_is_self, summary, digest, observed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    `ev_${randomUUID()}`, observation.objectKey, row.id, observation.probe, observation.level, observation.verdict,
    observation.actorIsSelf ? 1 : 0, observation.summary, observation.digest, observation.observedAt,
  )
  if (continuationManaged(db, row.id)) return { loopId: row.id, state: row.state, reason: 'noted', shift: false, projectKey: row.project_key }
  const args = probeArgsOf(row)
  const outcome = applyClosureMatrix(
    {
      title: row.title, state: row.state, closeBy: row.close_by, probeKind: row.probe_kind,
      probeTargetKey: args ? probeTargetKey(args) : null, fulfillment: row.fulfillment === 1,
    },
    observation, circuitOpen(db, row.probe_kind), silent,
  )
  if (outcome.state !== row.state) {
    const iso = now.toISOString()
    const closed = outcome.state === 'soft_closed'
    db.prepare(`UPDATE loops SET state = ?, closed_by = ?, closed_at = ?, close_note = COALESCE(?, close_note), updated_at = ? WHERE id = ?`)
      .run(outcome.state, closed ? outcome.closedBy : null, closed ? iso : null, outcome.note, iso, row.id)
    insertTouch(db, {
      at: now, loopId: row.id, moment: outcome.shift ? 'shift' : null,
      posture: closed ? 'silent_close' : 'quiet', reasonCodes: [outcome.reason],
      meta: {
        title: row.title, focusId: focusIdOf(row.source_key), state: outcome.state, probe: observation.probe,
        level: observation.level, evidence: observation.summary,
      },
    })
  }
  return { loopId: row.id, state: outcome.state, reason: outcome.reason, shift: outcome.shift, projectKey: row.project_key }
}

/**
 * The one closing pipeline for polled reads and pushed signals alike, scoped to this loop: stale reads and exact
 * replays are dropped, the probe's ceiling and flap confirmation apply, a done state disputed by a revert cannot close
 * again, and an identical repeat is not new evidence.
 */
function observe(db: Connection, row: LoopRow, raw: Observation, now: Date, silent: ReadonlySet<ProbeKind>, notices: CourtMoveNotice[] = []): { readonly changed: boolean; readonly outcome: EvidenceOutcome | null } {
  const unchanged = { changed: false, outcome: null }
  const previous = db.prepare<[string, string, string], { verdict: EvidenceVerdict; digest: string; observedAt: string }>(`SELECT verdict, digest,
    observed_at AS observedAt FROM evidence WHERE loop_id = ? AND object_key = ? AND probe = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1`)
    .get(row.id, raw.objectKey, raw.probe) ?? null
  if (previous) {
    const [next, last] = [Date.parse(raw.observedAt), Date.parse(previous.observedAt)]
    if (next < last || (next === last && raw.digest === previous.digest)) return unchanged
  }
  const sensorReopen = raw.probe === 'sensor_fact' && (raw.verdict === 'open' || raw.verdict === 'progressed')
    && (previous?.verdict === 'done' || previous?.verdict === 'reopened' && previous.digest === raw.digest)
  const observation = raw.probe in PROBE_MAX_LEVEL
    ? confirmObservation(raw.probe as ProbeKind, previous, raw)
    : { ...raw, level: Math.min(raw.level, raw.probe === 'sensor_fact' ? 2 : 1) as EvidenceLevel,
      verdict: sensorReopen ? 'reopened' as const : raw.verdict }
  if (observation.verdict === 'done' && disputedByRevert(db, row.id, observation)) return unchanged
  const changed = !previous || previous.digest !== observation.digest || previous.verdict !== observation.verdict
  const outcome = changed ? recordEvidence(db, row, observation, now, silent) : null
  if (isLive(row.state) && continuationManaged(db, row.id)) {
    const args = probeArgsOf(row)
    if (args?.kind === observation.probe && probeTargetKey(args) === observation.objectKey) {
      queueContinuationObservation(db, row.id, observation, now)
    }
    return { changed, outcome }
  }
  const lastCourt = observation.probe === 'sensor_fact' && observation.court
    ? db.prepare<[string], { observedAt: string }>(`SELECT json_extract(meta_json, '$.courtObservedAt') AS observedAt FROM touches WHERE loop_id = ?
        AND json_extract(meta_json, '$.courtObserved') IS NOT NULL AND observedAt IS NOT NULL ORDER BY rowid DESC LIMIT 1`).get(row.id)
    : undefined
  const courtIsCurrent = observation.probe !== 'sensor_fact'
    || (!row.last_verified_at || Date.parse(observation.observedAt) >= Date.parse(row.last_verified_at))
      && (!lastCourt || Date.parse(observation.observedAt) >= Date.parse(lastCourt.observedAt))
  const court = courtIsCurrent && outcome?.state !== 'soft_closed' ? applyObservedCourt(db, row, observation, now, notices) : null
  if (court && !changed) recordEvidence(db, row, observation, now, silent)
  return { changed: changed || court !== null, outcome: court ?? outcome }
}

/**
 * After first-hand counter-evidence reopened a done object, the old done cannot close it again. A reverted PR number
 * can never be merged again (re-landing is a new PR), so once any loop saw it reverted, or the cold index holds its
 * merged revert, nothing on it closes; other probes close again only on a state newer than the reopen that was never
 * done before it.
 */
function disputedByRevert(db: Connection, loopId: string, observation: Observation): boolean {
  if (probeHasTerminalCounterEvidence(db, observation.probe, observation.objectKey)) return true
  const reopened = db.prepare<[string, string, string], { rowid: number; observedAt: string }>(`SELECT rowid, observed_at AS observedAt
    FROM evidence WHERE loop_id = ? AND object_key = ? AND probe IN (?, 'sensor_fact') AND level >= 2 AND verdict = 'reopened'
    ORDER BY observed_at DESC, rowid DESC LIMIT 1`).get(loopId, observation.objectKey, observation.probe)
  if (!reopened) return false
  const doneBefore = db.prepare<[string, string, string, number, string], { one: number }>(
    `SELECT 1 AS one FROM evidence WHERE loop_id = ? AND object_key = ? AND probe = ? AND rowid < ? AND verdict = 'done' AND digest = ? LIMIT 1`,
  ).get(loopId, observation.objectKey, observation.probe, reopened.rowid, observation.digest) !== undefined
  return Date.parse(observation.observedAt) <= Date.parse(reopened.observedAt) || doneBefore
}

type ProbeResult = { readonly ok: true; readonly observation: Observation } | { readonly ok: false; readonly reason: string }

function deliveryRevision(db: Connection, row: LoopRow) {
  const target = probeArgsOf(row)
  return JSON.stringify([row.state, row.court, row.title, row.ask_digest, row.ask_line, row.surface_after, row.due_at, row.source_url,
    row.probe_kind, row.probe_args_json, row.probe_status, row.last_verified_at, readContinuation(db, row.id)?.status,
    latestDeliveryEvidence(db, row.id)?.seq, target && latestDeliveryEvidence(db, row.id, target)?.seq])
}

interface DeliveryCheck {
  readonly revision: string
  readonly skipRevision: string
  readonly court: LoopCourt
  readonly state: LoopState
  readonly done: boolean
  readonly facts: HandoffFacts
  readonly outcome: EvidenceOutcome | null
}

function abortable<A>(signal: AbortSignal, run: () => Promise<A>): Promise<A> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<A>((resolve, reject) => {
    const listener = addAbortListener(signal, () => reject(signal.reason))
    Promise.resolve().then(() => { signal.throwIfAborted(); return run() }).then(resolve, reject)
      .finally(() => listener[Symbol.dispose]())
  })
}

/** Books one probe run on the single clock: backoff, three strikes to `probe_broken`, and a failed birth run to `close_by = you`. */
function settleProbe(db: Connection, loopId: string, result: ProbeResult, now: Date, silent: ReadonlySet<ProbeKind>, notices: CourtMoveNotice[]): EvidenceOutcome | null {
  const row = readLoop(db, loopId)
  if (!row?.probe_kind) return null
  const iso = now.toISOString()
  const note = (summary: string) => ({
    objectKey: `loop:${row.id}`, probe: row.probe_kind!, level: 0 as const, verdict: 'unknown' as const, actorIsSelf: false,
    summary, digest: summary, observedAt: iso,
  })
  if (!result.ok && row.probe_status === 'pending') {
    const schedule = afterProbeRun({ unchangedRuns: 0, failures: 0 }, { ok: false }, now)
    db.prepare(`UPDATE loops SET probe_kind = NULL, probe_args_json = '{}', probe_status = 'none', probe_failures = ?, close_by = 'you',
      next_verify_at = ?, updated_at = ? WHERE id = ?`).run(schedule.failures, schedule.nextVerifyAt, iso, row.id)
    recordEvidence(db, { ...row, probe_kind: null, close_by: 'you' }, { ...note(`自动检查暂不可用，改为由你确认：${result.reason}`), probe: row.probe_kind }, now, silent)
    insertTouch(db, { at: now, loopId: row.id, moment: null, posture: 'quiet', reasonCodes: ['probe_dry_run_failed'] })
    return { loopId: row.id, state: row.state, reason: 'probe_dry_run_failed', shift: false, projectKey: row.project_key }
  }
  if (!result.ok) {
    const schedule = afterProbeRun({ unchangedRuns: row.unchanged_runs, failures: row.probe_failures }, { ok: false }, now)
    db.prepare('UPDATE loops SET probe_failures = ?, probe_status = ?, next_verify_at = ?, updated_at = ? WHERE id = ?')
      .run(schedule.failures, schedule.status, schedule.nextVerifyAt, iso, row.id)
    if (schedule.status !== 'broken') return null
    recordEvidence(db, row, note(`自动检查连续失败 ${schedule.failures} 次，已暂停：${result.reason}`), now, silent)
    insertTouch(db, { at: now, loopId: row.id, moment: null, posture: 'quiet', reasonCodes: ['probe_broken'] })
    return { loopId: row.id, state: row.state, reason: 'probe_broken', shift: false, projectKey: row.project_key }
  }
  const { changed, outcome } = observe(db, row, result.observation, now, silent, notices)
  const schedule = afterProbeRun({ unchangedRuns: row.unchanged_runs, failures: row.probe_failures }, { ok: true, changed }, now)
  db.prepare(`UPDATE loops SET probe_status = 'ok', probe_failures = 0, unchanged_runs = ?, next_verify_at = ?, last_verified_at = ?,
    source_url = COALESCE(?, source_url), updated_at = ? WHERE id = ?`)
    .run(schedule.unchangedRuns, schedule.nextVerifyAt, iso, safeHttpUrl(result.observation.url), iso, row.id)
  return outcome
}

const draftFields = (draft: LoopDraft) => [draft.title, draft.court, draft.lane, draft.projectKey, draft.trust, draft.fulfillment ? 1 : 0,
  draft.blocking ? 1 : 0, draft.dueAt, draft.surfaceAfter, draft.deferCount, draft.preAuthorized] as const
/** Imports a plain historical FOCUS once, only into an empty ledger. */
function applyImport(db: Connection, drafts: readonly LoopDraft[], now: Date) {
  if (db.prepare('SELECT 1 FROM loops LIMIT 1').get()) return
  const iso = now.toISOString()
  const insert = db.prepare(`INSERT INTO loops (id, source_key, title, court, lane, project_key, trust, fulfillment, blocking, due_at, surface_after,
    defer_count, pre_authorized, close_by, probe_kind, probe_args_json, probe_status, engaged_at, state, next_verify_at, closed_by,
    closed_at, close_note, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const link = db.prepare('INSERT OR IGNORE INTO loop_objects (loop_id, object_key) VALUES (?, ?)')
  for (const draft of drafts) {
    const id = `loop_${randomUUID()}`
    const closed = draft.state === 'closed'
    insert.run(id, draft.sourceKey, ...draftFields(draft), draft.closeBy, draft.probe?.kind ?? null, JSON.stringify(draft.probe ?? {}),
      draft.probe ? 'pending' : 'none', draft.trust === 'explicit' ? iso : null, draft.state,
      draft.probe && !closed ? iso : null, closed ? 'import' : null, closed ? iso : null, draft.closeNote, iso, iso)
    for (const key of draft.objectKeys) link.run(id, key)
  }
}

const MENTION = /https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|(?:gh:pr:|gh:ci:)?[\w.-]+\/[\w.-]+#\d+|(?<![a-z0-9_-])(?:jira:)?[a-z][a-z0-9]{0,9}-\d{1,7}(?![a-z0-9_-])|(?<![a-z0-9_-])loop_[a-z0-9_-]+(?![a-z0-9_-])|#\d+(?![a-z0-9])/gi

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Boundary-aware exact matcher for a canonical object key (e.g., `branch:feat`, `file:/a/b`, `slack:c1:123`). */
function compileCanonicalKeyMatcher(key: string): RegExp {
  const escaped = escapeRegExp(key)
  const left = /^[a-z0-9]/i.test(key) ? '(?<![a-z0-9_-])' : '(?<!\\S)'
  const right = /[a-z0-9]$/i.test(key) ? '(?![a-z0-9_-])' : '(?!\\S)'
  return new RegExp(`${left}${escaped}${right}`, 'i')
}

/**
 * Boundary-aware whole-title matcher for attributing a user reply to a loop (stricter than `titlePieces`, which is
 * reserved for deciding what a P.S. should avoid repeating).
 */
function compileWholeTitleMatcher(title: string, normTitle: string): (content: string, normContent: string) => boolean {
  if (!normTitle) return () => false
  const trimmed = title.trim()
  if (!trimmed) return () => false
  if (normTitle.length === 1) {
    const re = new RegExp(`(?:^|[\\s\\p{P}\\p{S}])${escapeRegExp(trimmed)}(?:$|[\\s\\p{P}\\p{S}])`, 'iu')
    return (content, normContent) => normContent === normTitle || re.test(content)
  }
  const hasLatinBoundary = /^[a-z0-9]/i.test(trimmed) || /[a-z0-9]$/i.test(trimmed)
  if (hasLatinBoundary) {
    const parts = trimmed.split(/\s+/)
    let pattern = escapeRegExp(parts[0]!)
    for (let index = 1; index < parts.length; index += 1) {
      const prev = parts[index - 1]!
      const curr = parts[index]!
      const sep = /[a-z0-9]$/i.test(prev) && /^[a-z0-9]/i.test(curr) ? '\\s+' : '\\s*'
      pattern += sep + escapeRegExp(curr)
    }
    const left = /^[a-z0-9]/i.test(trimmed)
      ? '(?<![a-z0-9_-])'
      : normTitle.length < 4 ? '(?:^|[\\s\\p{P}\\p{S}])' : ''
    const right = /[a-z0-9]$/i.test(trimmed)
      ? '(?![a-z0-9_-])'
      : normTitle.length < 4 ? '(?:$|[\\s\\p{P}\\p{S}])' : ''
    const re = new RegExp(`${left}${pattern}${right}`, 'iu')
    return (content) => re.test(content)
  }
  if (normTitle.length < 4) {
    const escaped = escapeRegExp(trimmed)
    const re = new RegExp(`(?:^|[\\s\\p{P}\\p{S}])${escaped}(?:$|[\\s\\p{P}\\p{S}])`, 'iu')
    return (content, normContent) => normContent === normTitle || re.test(content)
  }
  return (_content, normContent) => normContent.includes(normTitle)
}

const MESSAGE_SCAN_BATCH_SIZE = 500

/**
 * A user message that names a loop's object, handle, ID or unique title, or quotes an attention card / P.S. message,
 * counts as touching it; bare `#91` only when unambiguous. Live, asking about a loop that waited in the tray and was
 * never told is a "tell me sooner" signal; a goodbye opens the wrap receipt.
 */
/** The latest goodbye the user said in `[since, now]`, read in full (no batch limit) so a long day cannot hide it. */
function goodbyeSince(db: Connection, since: string, now: Date): string | null {
  const rows = db.prepare<[string, string], { content: string; createdAt: string }>(`SELECT content, created_at AS createdAt FROM messages
    WHERE role = 'user' AND thread_id IS NULL AND created_at >= ? AND created_at <= ? ORDER BY created_at DESC`).iterate(since, now.toISOString())
  for (const row of rows) if (saidGoodbye(row.content)) return row.createdAt
  return null
}

function touchFromMessagesBatch(db: Connection, afterSeq: number, now: Date): { readonly cursor: number; readonly count: number; readonly goodbyeAt: string | null } {
  const messages = db.prepare<[number, number], { seq: number; content: string; refs: string; createdAt: string }>(`SELECT seq, content, refs_json AS refs, created_at AS createdAt
    FROM messages WHERE role = 'user' AND thread_id IS NULL AND seq > ? ORDER BY seq ASC LIMIT ?`).all(afterSeq, MESSAGE_SCAN_BATCH_SIZE)
  if (messages.length === 0) return { cursor: afterSeq, count: 0, goodbyeAt: null }
  const byKey = db.prepare<[string, string, string], { id: string }>(`SELECT id FROM loops WHERE lower(source_key) = lower(?)
    UNION SELECT loop_id AS id FROM loop_objects WHERE lower(object_key) IN (lower(?), lower(?))`)
  const byLoopId = db.prepare<[string], { id: string }>('SELECT id FROM loops WHERE lower(id) = lower(?)')
  const bySuffix = db.prepare<[string], { id: string }>('SELECT DISTINCT loop_id AS id FROM loop_objects WHERE lower(object_key) LIKE lower(?)')
  const byQuotedMessage = db.prepare<[string], { refs: string }>('SELECT refs_json AS refs FROM messages WHERE id = ?')
  const byCardTouchId = db.prepare<[string], { id: string; loopId: string }>(`SELECT id, loop_id AS loopId FROM touches
    WHERE id = ? AND shadow = 0 AND posture = 'card' AND loop_id IS NOT NULL`)
  const latestCardForLoop = db.prepare<[string, string], { id: string }>(`SELECT id FROM touches
    WHERE shadow = 0 AND posture = 'card' AND loop_id = ? AND at <= ? ORDER BY at DESC, rowid DESC LIMIT 1`)
  const markTouchReplied = db.prepare(`UPDATE touches SET meta_json = json_set(meta_json, '$.repliedAt', ?)
    WHERE id = ? AND json_extract(meta_json, '$.repliedAt') IS NULL`)
  const touch = db.prepare('UPDATE loops SET last_touched_at = ? WHERE id = ? AND (last_touched_at IS NULL OR last_touched_at < ?)')
  let goodbyeAt: string | null = null
  const liveRows = db.prepare<[], { id: string; title: string }>(`SELECT id, title FROM loops WHERE state IN ('open', 'presumed_done')`).all()
  const counts = new Map<string, number>()
  const parsed = liveRows.map((row) => {
    const normTitle = normalizeText(row.title)
    if (normTitle) counts.set(normTitle, (counts.get(normTitle) ?? 0) + 1)
    return { id: row.id, title: row.title, normTitle }
  })
  // Duplicate titles among open loops are ambiguous and excluded from free-text title attribution.
  const liveTitleCandidates = parsed
    .filter((item) => item.normTitle !== '' && counts.get(item.normTitle) === 1)
    .map((item) => ({ ...item, match: compileWholeTitleMatcher(item.title, item.normTitle) }))
  const liveCanonicalKeys = db.prepare<[], { loopId: string; key: string }>(`SELECT loop_objects.loop_id AS loopId, loop_objects.object_key AS key
    FROM loop_objects JOIN loops ON loops.id = loop_objects.loop_id
    WHERE loops.state IN ('open', 'presumed_done')`).all()
    .map((entry) => ({ loopId: entry.loopId, match: compileCanonicalKeyMatcher(entry.key) }))

  for (const message of messages) {
    if (saidGoodbye(message.content)) goodbyeAt = message.createdAt
    const quotedTouches = new Map<string, string>()
    const unquotedLoops = new Set<string>()

    // Quote-replying to an attention card or assistant reply carrying a P.S. directly answers that specific touch.
    if (message.refs && message.refs !== '[]') {
      try {
        const refs = JSON.parse(message.refs) as unknown
        if (Array.isArray(refs)) {
          for (const ref of refs) {
            if (!ref || typeof ref !== 'object' || (ref as { kind?: unknown }).kind !== 'quote'
              || typeof (ref as { messageId?: unknown }).messageId !== 'string') continue
            const quoted = byQuotedMessage.get((ref as { messageId: string }).messageId)
            if (!quoted?.refs || quoted.refs === '[]') continue
            try {
              const targetRefs = JSON.parse(quoted.refs) as unknown
              if (!Array.isArray(targetRefs)) continue
              for (const targetRef of targetRefs) {
                if (!targetRef || typeof targetRef !== 'object') continue
                const kind = (targetRef as { kind?: unknown }).kind
                const touchId = (targetRef as { touchId?: unknown }).touchId
                if ((kind === 'attention_card' || kind === 'attention_ps') && typeof touchId === 'string') {
                  const hit = byCardTouchId.get(touchId)
                  if (hit) quotedTouches.set(hit.id, hit.loopId)
                }
              }
            } catch {
              // Ignore malformed refs_json on historical quoted messages.
            }
          }
        }
      } catch {
        // Ignore malformed refs_json on historical rows.
      }
    }

    // Case-insensitive handles (`f-01`, `F-01`), `loop_...` IDs, Jira/PR/object keys, and unambiguous `#N`.
    for (const [mention] of message.content.matchAll(MENTION)) {
      let ids: string[]
      if (mention.startsWith('#')) {
        ids = bySuffix.all(`%${mention}`).map(({ id }) => id).filter((_, __, all) => all.length === 1)
      } else if (/^loop_/i.test(mention)) {
        ids = byLoopId.all(mention).map(({ id }) => id)
      } else {
        const key = normalizeObjectKey(mention) ?? mention.toLowerCase()
        ids = byKey.all(`focus:${mention}`, key, key.replace(/^gh:pr:/, 'gh:ci:')).map(({ id }) => id)
      }
      for (const id of ids) unquotedLoops.add(id)
    }

    // Exact boundary-aware canonical object keys (e.g. `branch:...`, `file:...`, `slack:...`, `gh:pr:...`).
    if (liveCanonicalKeys.length > 0 && message.content.includes(':')) {
      for (const entry of liveCanonicalKeys) {
        if (!unquotedLoops.has(entry.loopId) && entry.match.test(message.content)) {
          unquotedLoops.add(entry.loopId)
        }
      }
    }

    // Unique boundary-aware whole-title matching; drop shorter titles subsumed by a longer matched title.
    const flat = normalizeText(message.content)
    if (flat !== '' && liveTitleCandidates.length > 0) {
      const matched = liveTitleCandidates.filter((loop) =>
        !unquotedLoops.has(loop.id) && loop.match(message.content, flat))
      for (const loop of matched) {
        const subsumed = matched.some((other) => other.id !== loop.id
          && other.normTitle.length > loop.normTitle.length && other.normTitle.includes(loop.normTitle))
        if (!subsumed) unquotedLoops.add(loop.id)
      }
    }

    const quotedLoopIds = new Set<string>()
    const touched = new Set<string>()
    for (const [touchId, loopId] of quotedTouches) {
      markTouchReplied.run(message.createdAt, touchId)
      quotedLoopIds.add(loopId)
      touched.add(loopId)
    }
    for (const loopId of unquotedLoops) {
      touched.add(loopId)
      if (!quotedLoopIds.has(loopId)) {
        const latest = latestCardForLoop.get(loopId, message.createdAt)
        if (latest) markTouchReplied.run(message.createdAt, latest.id)
      }
    }
    for (const id of touched) touch.run(message.createdAt, id, message.createdAt)
  }
  return { cursor: messages.at(-1)!.seq, count: messages.length, goodbyeAt }
}

const TITLE_NOISE = /[\s\p{P}\p{S}]+/gu
const normalizeText = (text: string) => text.toLowerCase().replace(TITLE_NOISE, '')

// --- Local connector signals --------------------------------------------------------------------------------------

export interface AttentionSignal {
  readonly objectKey: string
  readonly probe: string
  readonly level: EvidenceLevel
  readonly verdict: EvidenceVerdict
  readonly summary: string
  readonly courtHint?: LoopCourt
  readonly initialMisclassification?: boolean
  readonly url?: string
  readonly sourceProbe?: SensorProbeBinding
  readonly actor?: string | null
  readonly observedAt?: string
  /** Stable identity of the observed state, so a replay of the same state is recognised; defaults to verdict and summary. */
  readonly digest?: string
  /** Addressed to the user directly; only these are worth counting when nothing on the ledger matches. */
  readonly direct?: boolean
}

function latestSensorFacts(db: Connection) {
  const seen = new Set<string>()
  return db.prepare<[], StoredSensorFragment>('SELECT * FROM ambient_fragments ORDER BY rowid DESC LIMIT 5000').all().flatMap((row) => {
    return sensorProtocol(row).facts.flatMap((fact) => {
      const key = `${row.source}:${fact.object}`
      if (seen.has(key)) return []
      seen.add(key)
      return [{ row, fact }]
    })
  })
}

export function fragmentSignals(fragment: StoredSensorFragment): AttentionSignal[] {
  const { facts, directed } = sensorProtocol(fragment)
  return facts.map((fact) => ({
    objectKey: fact.object, probe: 'sensor_fact', level: fact.firsthand ? 2 : 1, verdict: fact.state,
    summary: fact.changeSummary ?? fact.summary, actor: fact.actor ?? fragment.sender, observedAt: fragment.timestamp,
    courtHint: fact.courtHint, initialMisclassification: fact.initialMisclassification, url: fact.url, sourceProbe: fact.probe,
    digest: digestOf(fact), direct: directed,
  }))
}

// --- Shadow report and explanations -------------------------------------------------------------------------------

interface TouchRow {
  id: string; at: string; loop_id: string | null; moment: AttentionMoment | null; posture: TouchPosture
  reason_codes_json: string; candidates_json: string; rendered_by: RenderedBy | null; meta_json: string
}

const decodeCodes = (json: string) => (JSON.parse(json) as unknown[]).filter(Schema.is(ReasonCodeSchema))

function buildExplanation(db: Connection, id: string, now: Date, config: AttentionConfig): AttentionExplanation {
  const row = readLoop(db, id)
  if (!row) throw new NotFoundError({ message: `未找到这条待办 ${id}` })
  const touch = db.prepare<[string, string], TouchRow>(`SELECT * FROM touches WHERE shadow = 0 AND (loop_id = ? OR EXISTS (
    SELECT 1 FROM json_each(touches.candidates_json) AS candidate WHERE json_extract(candidate.value, '$.loopId') = ?))
    ORDER BY at DESC, rowid DESC LIMIT 1`).get(id, id)
  const touchCodes = !touch ? []
    : touch.loop_id === id ? decodeCodes(touch.reason_codes_json)
      : (JSON.parse(touch.candidates_json) as CandidateTrace[]).filter((c) => c.loopId === id && c.excluded).map((c) => c.excluded!)
  const stateCodes: ReasonCode[] = row.state === 'soft_closed'
    ? [row.closed_by === 'self' ? 'self_closed' : row.fulfillment === 1 ? 'tier0_fulfillment' : 'silent_closed']
    : row.state === 'presumed_done' ? ['presumed_done'] : row.probe_status === 'broken' ? ['probe_broken'] : []
  const reasonCodes = [...new Set([...stateCodes, ...touchCodes])]
  const meta = touch?.loop_id === id ? JSON.parse(touch.meta_json) as { judgeRuling?: { reason?: string; model?: string }; ruling?: { reason?: string; model?: string } } : null
  const ruling = meta?.judgeRuling ?? meta?.ruling
  const legacyComposerWhisper = touch?.loop_id === id && (() => {
    try { return (JSON.parse(touch.meta_json) as TouchMeta).surface === 'whisper' } catch { return false }
  })()
  const explanationLines = explainReasons(reasonCodes).map((sentence) =>
    legacyComposerWhisper && sentence === explainReason('shift_whisper')
      ? '之前趁你告一段落时轻声提醒过你一次，没有弹窗打扰。'
      : sentence)
  return {
    loopId: row.id as LoopId, title: row.title, state: row.state, reasonCodes,
    sentences: [...(row.close_note ? [row.close_note] : []), ...(ruling?.reason ? [ruling.reason] : []),
      ...(ruling?.model ? [`决策模型：${ruling.model}`] : []), ...explanationLines],
    lastTouchAt: touch?.at ?? null,
  }
}

// --- Live ledger: feedback, capture, ledger view, projection ------------------------------------------------------

const contractOf = (db: Connection, id: string) => toContract(db, readLoop(db, id)!, objectKeysByLoop(db).get(id) ?? [])

/** A loop by id or by its FOCUS-style handle (`F-12`, `[F-12]`). */
function findLoop(db: Connection, idOrRef: string): LoopRow | undefined {
  const ref = idOrRef.trim().replace(/^\[|\]$/g, '')
  return readLoop(db, ref) ?? db.prepare<[string], LoopRow>('SELECT * FROM loops WHERE lower(source_key) = lower(?)').get(`focus:${ref}`)
}

/** The next free `F-NN` handle, so captured loops line up with imported ones in FOCUS.md. */
function nextFocusRef(db: Connection): string {
  const max = db.prepare<[], { n: number | null }>(`SELECT MAX(CAST(substr(source_key, 9) AS INTEGER)) AS n FROM loops
    WHERE source_key LIKE 'focus:F-%' AND substr(source_key, 9) GLOB '[0-9]*'`).get()!.n ?? 0
  return `F-${String(max + 1).padStart(2, '0')}`
}

/** Friday 18:00 of this week, or of next week once it has passed. */
function endOfWeek(now: Date): Date {
  const friday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ((5 - now.getDay() + 7) % 7), 18)
  return friday > now ? friday : new Date(friday.getFullYear(), friday.getMonth(), friday.getDate() + 7, 18)
}

/** Undoes a silent close inside the 7-day window and trips the circuit for that probe kind. */
function undoSoftClose(db: Connection, row: LoopRow, now: Date) {
  if (row.state !== 'soft_closed' || !row.closed_at || now.getTime() - Date.parse(row.closed_at) > UNDO_WINDOW_MS) {
    throw new NotFoundError({ message: '没有 7 天内可撤销的自动完成记录' })
  }
  const iso = now.toISOString()
  db.prepare(`UPDATE loops SET state = 'open', closed_by = NULL, closed_at = NULL, close_note = ?, updated_at = ? WHERE id = ?`)
    .run(`你撤销了「${row.title}」的自动完成，已恢复跟进。`, iso, row.id)
  if (row.probe_kind) {
    // A safety record kept in touches: it never takes a notebook line, holds even in a full notebook, and only the
    // user's `[不对]` lifts it.
    tripCircuit(db, row.probe_kind, `你撤销过一次「${sourceLabel(row.probe_kind)}」的自动完成，这类事项暂不自动标为已完成，先保留等你确认。`, now, row.id)
  }
}

/** One user decision on one loop; the same rules serve card buttons, `loop_feedback` and the Live Desk. */
function applyFeedback(db: Connection, row: LoopRow, input: UpdateAttentionLoopInput, now: Date, arrivalHour: number): void {
  const iso = now.toISOString()
  const run = (sql: string, ...params: unknown[]) => db.prepare(`UPDATE loops SET ${sql}, updated_at = ? WHERE id = ?`).run(...params, iso, row.id)
  if (input.action === 'undo_close') return undoSoftClose(db, row, now)
  if (input.action === 'reopen') {
    if (row.state === 'open') return
    run(`state = 'open', closed_by = NULL, closed_at = NULL, surface_after = NULL, close_note = ?`, `你已恢复跟进「${row.title}」。`)
    return
  }
  if (!isLive(row.state)) throw new ValidationError({ message: `「${row.title}」已不在跟进中，需要的话请先恢复跟进。` })
  switch (input.action) {
    case 'not_urgent':
      run('blocking = 0')
      putHabit(db, `urgency:${row.id}`, `你说「${row.title}」这不急，下次遇到类似情况不要加急。`, { notUrgent: true }, now)
      return
    case 'done':
      run(`state = 'closed', closed_by = 'you', closed_at = ?, close_note = ?, next_verify_at = NULL`, iso, input.note ?? '你已标记为已完成')
      cancelContinuation(db, row.id)
      return
    case 'drop':
      run(`state = 'dropped', closed_by = 'you', closed_at = ?, close_note = ?, next_verify_at = NULL`, iso, input.note ?? '你已标记为不再跟进')
      cancelContinuation(db, row.id)
      return
    case 'extend_continuation':
      return extendContinuation(db, row.id, now)
    case 'someday':
      run(`state = 'someday', surface_after = NULL`)
      return
    case 'defer':
    case 'snooze': {
      const until = input.until ? new Date(input.until) : nextArrival(now, row.lane, arrivalHour)
      if (until.getTime() <= now.getTime()) throw new ValidationError({ message: '暂缓时间必须晚于现在' })
      run(`state = 'open', surface_after = ?, defer_count = defer_count + 1`, until.toISOString())
      return
    }
    case 'update_due':
      if (input.dueAt === undefined) throw new ValidationError({ message: 'update_due 需要 dueAt（null 表示清除截止）' })
      run('due_at = ?', input.dueAt === null ? null : new Date(input.dueAt).toISOString())
      return
    case 'claim':
      run("trust = 'explicit', engaged_at = COALESCE(engaged_at, ?)", iso)
      return
    case 'this_week':
      run(`state = 'open', due_at = COALESCE(due_at, ?), surface_after = NULL, defer_count = 0, engaged_at = COALESCE(engaged_at, ?)`,
        endOfWeek(now).toISOString(), iso)
      return
  }
}

const COURT_TEXT: Record<LoopCourt, string> = { you: '待你处理', me: '处理中', them: '等对方', time: '到点提醒' }
const shortTime = (value: string) => {
  const at = new Date(value)
  return `${at.getMonth() + 1}-${String(at.getDate()).padStart(2, '0')} ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

// An unclaimed sensor inference is a candidate. Older Focus rows may still carry the inferred label.
const focusTrustSql = "(trust = 'explicit' OR COALESCE(source_key, '') NOT LIKE 'sensor:%' OR engaged_at IS NOT NULL)"
const isFocusLoop = (row: LoopRow) => row.trust === 'explicit' || !row.source_key?.startsWith('sensor:') || row.engaged_at !== null
const isDeskCandidate = (row: LoopRow) => row.state === 'open' && !isFocusLoop(row)

/** The v2 main-thread prompt sees this compact index from SQLite, never the raw FOCUS.md. */
function buildPromptIndex(db: Connection): string {
  const rows = db.prepare<[], LoopRow>(`SELECT * FROM loops WHERE ${focusTrustSql} AND state IN ('open', 'presumed_done', 'someday')
    ORDER BY CASE state WHEN 'open' THEN 0 WHEN 'presumed_done' THEN 1 ELSE 2 END, due_at IS NULL, due_at, blocking DESC,
      CASE court WHEN 'you' THEN 0 WHEN 'them' THEN 1 ELSE 2 END, updated_at DESC, id`).all()
  if (rows.length === 0) return '（目前还没有跟进中的待办。用户交代、你承诺或在等的事，用 `loop_capture` 记录。）'
  const lines = rows.slice(0, PROMPT_INDEX_SIZE).map((row) => {
    const ref = focusIdOf(row.source_key) ?? row.id
    const continuation = readContinuation(db, row.id)
    const tags = [COURT_TEXT[row.court], ...(row.due_at ? [`截止 ${shortTime(row.due_at)}`] : []),
      ...(row.surface_after && Date.parse(row.surface_after) > Date.now() ? [`暂缓到 ${shortTime(row.surface_after)}`] : []),
      ...(row.fulfillment ? ['有结果要告诉用户'] : []), ...(row.probe_kind && row.close_by === 'evidence' ? [`自动核实：${row.probe_kind}`] : []),
      ...(row.state === 'presumed_done' ? ['疑似已完成，等用户确认'] : row.state === 'someday' ? ['以后再说'] : []),
      ...(continuation ? [`续跑进度 ${continuation.hops_used}/${continuation.max_hops}${continuation.stage_note ? `：${continuation.stage_note}` : ''}`] : [])]
    return `- [${ref}] ${row.title}（${tags.join('｜')}）`
  })
  const more = rows.length > PROMPT_INDEX_SIZE ? [`（共 ${rows.length} 件在跟，以上是前 ${PROMPT_INDEX_SIZE} 件。）`] : []
  return [...lines, ...more].join('\n')
}

function projectedLoops(db: Connection): ProjectedLoop[] {
  const keys = objectKeysByLoop(db)
  return db.prepare<[], LoopRow>(`SELECT * FROM loops WHERE ${focusTrustSql} ORDER BY id`).all().map((row) => ({
    ref: focusIdOf(row.source_key), title: row.title, court: row.court, closeBy: row.close_by, probeKind: row.probe_kind,
    trust: row.trust, state: row.state, dueAt: row.due_at, surfaceAfter: row.surface_after, deferCount: row.defer_count,
    objectKeys: keys.get(row.id) ?? [], closedAt: row.closed_at, closeNote: row.close_note,
    stageNote: readContinuation(db, row.id)?.stage_note,
  }))
}

interface CardTouchRow extends TouchRow { reaction: string | null; exposed_at: string | null }

/** A live card can still be acted on for a day, while its loop is live or inside its undo window. */
const cardOpen = (touch: Pick<CardTouchRow, 'at'>, loop: Pick<LoopRow, 'state'>, now: Date) =>
  Date.parse(touch.at) >= now.getTime() - DAY && (isLive(loop.state) || loop.state === 'soft_closed')

interface LedgerExtras {
  readonly onboarding: AttentionOnboarding
  /** Inside the wrap window, or the user said goodbye today. */
  readonly wrapActive: boolean
}

const SILENT_PROBES: readonly SilentProbe[] = P3_SILENT_PROBES

function buildLedger(db: Connection, now: Date, config: AttentionConfig, extras: LedgerExtras): Omit<AttentionLedger, 'goals'> {
  const keys = objectKeysByLoop(db)
  const all = db.prepare<[], LoopRow>(`SELECT * FROM loops ORDER BY CASE state WHEN 'open' THEN 0 WHEN 'presumed_done' THEN 1
    WHEN 'soft_closed' THEN 2 ELSE 3 END, updated_at DESC, id`).all()
  const contract = (row: LoopRow) => toContract(db, row, keys.get(row.id) ?? [])
  const [dayStart] = logicalDayBounds(now)
  const cardRows = db.prepare<[string], CardTouchRow>(`SELECT * FROM touches WHERE shadow = 0 AND posture = 'card' AND reaction IS NULL
    AND at >= ? ORDER BY at DESC, rowid DESC`).all(new Date(now.getTime() - DAY).toISOString())
  const byId = new Map(all.map((row) => [row.id, row]))
  const preps = prepsByLoop(db)
  // Keep `whisper` in the ledger contract for backward compatibility, always empty now that shift lands in main chat.
  const whisper: AttentionWhisper[] = []
  const historicalWhisperLoops = new Set<string>()
  const cards = cardRows.flatMap((touch) => {
    const loop = touch.loop_id ? byId.get(touch.loop_id) : undefined
    if (!loop || !touch.moment || !cardOpen(touch, loop, now)) return []
    const meta = JSON.parse(touch.meta_json) as TouchMeta
    const surface = meta.surface ?? 'main'
    if (surface === 'whisper') {
      if (!meta.repliedAt && loop.state === 'open') historicalWhisperLoops.add(loop.id)
      return []
    }
    return [{ touchId: touch.id, loopId: loop.id as LoopId, title: loop.title, moment: touch.moment, at: touch.at,
      messageId: meta.messageId ?? null, exposedAt: touch.exposed_at, surface }]
  })
  // A card already open in the timeline or under a reply does not duplicate in the Calm Tray.
  const onCard = new Set(cards.map((card) => card.loopId as string))
  const lastTray = db.prepare<[string, LoopTrust], { codes: string; judgeUnit: string | null; reason: string | null }>(`SELECT
    tray.reason_codes_json AS codes, json_extract(tray.meta_json, '$.judgeUnit') AS judgeUnit,
    COALESCE(json_extract(tray.meta_json, '$.ruling.reason'), json_extract(tray.meta_json, '$.judgeRuling.reason')) AS reason FROM touches AS tray
    WHERE tray.loop_id = ? AND tray.shadow = 0 AND tray.posture = 'tray'
    AND NOT (? = 'explicit' AND json_extract(tray.meta_json, '$.candidateIntake') IS 1)
    AND (json_extract(tray.meta_json, '$.judgeUnit') IS NULL OR NOT EXISTS (
      SELECT 1 FROM touches AS card WHERE card.loop_id = tray.loop_id AND card.shadow = 0 AND card.posture = 'card'
      AND (card.at > tray.at OR (card.at = tray.at AND card.rowid > tray.rowid))))
    ORDER BY tray.at DESC, tray.rowid DESC LIMIT 1`)
  const tray = all.flatMap((row) => {
    if (onCard.has(row.id) || row.state !== 'open' || row.court !== 'you'
      || row.surface_after && Date.parse(row.surface_after) > now.getTime()) return []
    const held = lastTray.get(row.id, row.trust)
    if (!held && !historicalWhisperLoops.has(row.id)) return []
    const reasonCode = decodeCodes(held?.codes ?? '[]').find((code) => code.endsWith('_tray')) ?? 'shift_tray'
    return [{ loop: contract(row), reasonCode, sentence: held?.reason || explainReason(reasonCode) }]
  })
  const counts = db.prepare<[string, string, string], { captured: number; closed: number; autoClosed: number }>(`SELECT
    (SELECT COUNT(*) FROM loops WHERE created_at >= ? AND (source_key IS NULL OR source_key NOT LIKE 'focus:title:%')) AS captured,
    (SELECT COUNT(*) FROM loops WHERE closed_at >= ? AND state IN ('soft_closed', 'closed')) AS closed,
    (SELECT COUNT(*) FROM loops WHERE closed_at >= ? AND state = 'soft_closed' AND closed_by IN ('evidence', 'self')) AS autoClosed`)
    .get(dayStart, dayStart, dayStart)!
  const tomorrowFirst = null
  const workOpen = now.getDay() === 5 ? all.filter((row) => row.state === 'open' && isFocusLoop(row) && row.lane === 'work') : null
  // The promise names exactly the items it counts: "these N" is the list the user reads, never a larger hidden total.
  const fridayTitles = workOpen ? workOpen.slice(0, FRIDAY_PROMISE_MAX).map((row) => row.title) : []
  const fridayPromise = fridayTitles.length > 0 ? { count: fridayTitles.length, titles: fridayTitles } : null
  const silentOn = silentProbes(config)
  const inbound = inboundOf(db)
  return {
    desk: {
      worldFacts: listActiveWorldFacts(db, now),
      candidates: inbound.filter(({ loopId }) => isDeskCandidate(byId.get(loopId)!)),
      activity: deskActivity(db, dayStart, now),
      filtered: filteredInbound(db, now, dayStart),
      dayStart,
    },
    unjudged: db.prepare<[string, string], { value: string }>(`SELECT entry.value AS value FROM touches, json_each(touches.meta_json, '$.unjudged') AS entry
      WHERE touches.at >= ? AND touches.at <= ? AND json_type(touches.meta_json, '$.unjudged') = 'array'
      ORDER BY touches.at DESC, touches.rowid DESC, json_extract(entry.value, '$.timestamp') DESC, entry.key LIMIT 50`)
      .all(new Date(now.getTime() - DAY).toISOString(), now.toISOString())
      .map(({ value }) => JSON.parse(value) as { unitId: string; source: string; sender: string; quote: string; directed: boolean; timestamp: string }),
    inbound,
    filteredLowNoise: filteredInbound(db, now),
    items: all.map(contract),
    active: all.filter((row) => row.state === 'open' && isFocusLoop(row)).map(contract),
    tray,
    presumedDone: all.filter((row) => row.state === 'presumed_done' && isFocusLoop(row)).map(contract),
    receipts: all.filter((row) => row.state === 'soft_closed' && row.closed_at && now.getTime() - Date.parse(row.closed_at) <= UNDO_WINDOW_MS)
      .map((row) => ({ loop: contract(row), undoUntil: new Date(Date.parse(row.closed_at!) + UNDO_WINDOW_MS).toISOString() })),
    cards,
    budget: {
      spentTokens: spentToday(db, now), tokenCap: config.dailyTokenCap, cardsToday: quotaCardsToday(db, now), dailyQuota: config.dailyQuota,
      prepTokens: prepSpentToday(db, now), prepCap: config.prepDailyCap,
      continuationTokens: continuationSpentToday(db, now), continuationCap: config.continuationDailyCap,
    },
    today: { captured: counts.captured, closed: counts.closed, nextUp: null },
    whisper,
    habits: habitsOf(db),
    onboarding: extras.onboarding,
    wrap: {
      active: extras.wrapActive, captured: counts.captured, autoClosed: counts.autoClosed, tomorrowFirst, fridayPromise,
      line: wrapLine({ captured: counts.captured, autoClosed: counts.autoClosed, tomorrowFirst, fridayCount: fridayPromise?.count ?? null }),
    },
    preps: [...preps].filter(([loopId]) => {
      const row = byId.get(loopId)
      return row !== undefined && row.state === 'open'
    }).map(([loopId, prep]) => ({ loopId: loopId as LoopId, text: prep.text, at: prep.at })),
    silentClose: SILENT_PROBES.map((probe) => ({ probe, enabled: silentOn.has(probe), circuitOpen: circuitOpen(db, probe) })),
  }
}

const subjectOf = ({ row }: Tracked): CardSubject => {
  let draftOptions: CardSubject['draftOptions'] = []
  try { draftOptions = (JSON.parse(row.options_json) as CardSubject['draftOptions']).filter((option) => typeof option?.label === 'string') } catch { draftOptions = [] }
  return {
    title: row.title, court: row.court, draftOptions,
  }
}

// --- Service ------------------------------------------------------------------------------------------------------

export interface AttentionOptions {
  readonly notifyDesktop?: (notification: DesktopNotification) => void | Promise<void>
  readonly identity?: SelfIdentity
  /** Where the consented Day-1 scan looks for local repos; defaults to the user's home. */
  readonly home?: string
  readonly probes?: Partial<Pick<ProbeDeps, 'run' | 'readFile' | 'fetchJson' | 'slackReplies'>> & { readonly timeoutMs?: number }
  /** Injectable wall clock for live typing-guard sampling and default timestamps. */
  readonly clock?: () => Date
}

/** Bound by the brain layer, which owns model access and the Pi sessions. */
export interface AttentionBrainBridge {
  readonly continueLoop?: (request: ContinuationAttempt, signal: AbortSignal) => Promise<ContinuationResult>
  readonly judge?: PhraseLine
  readonly classifier?: () => Promise<ClassifyCase | undefined>
  readonly patrol?: PhraseLine
  readonly fallbackJudge?: PhraseLine
  /** Tool-less one-shot phrase (tier 3); absent means templates only. */
  readonly phrase?: PhraseLine
  /**
   * Whether the model a phrase runs on caps its reply on the provider side. Only then is the reserved bound a true
   * upper bound, so without a `true` here nothing is reserved or sent and the card uses its 0-token template.
   */
  readonly canEnforcePhraseCap?: () => Promise<boolean>
  /** Foreground user turns in flight; a breakpoint waits until the user's turn is over. */
  readonly activeTurns: () => number
  readonly maintainMemory?: (now: Date) => Effect.Effect<void>
  /** Lets Damiao remember what was said when the user answers the card. Waits for the provider, so it is never awaited. */
  readonly writeSpoken?: (message: Message, signal: AbortSignal) => Promise<void>
}

interface IngestResult {
  readonly matched: number
  readonly cold: number
  readonly unmatchedDirect: number
  readonly outcomes: readonly EvidenceOutcome[]
}

export interface AttentionTickResult {
  readonly verified: number
  readonly outcomes: readonly EvidenceOutcome[]
  readonly moments: readonly AttentionMoment[]
  readonly touchIds: readonly string[]
}

type LedgerError = NotFoundError | ValidationError | ConflictError

interface TurnHandoffStart {
  readonly inHand: ReadonlySet<string>
  readonly shiftCursor: number
}

type TurnMoment = 'shift' | 'ps' | 'arrival' | 'wrap'
interface TurnHandoffPlan {
  readonly moment: TurnMoment
  readonly marker: string | null
  readonly pending: string | null
  readonly items: readonly HandoffItem[]
  readonly extras: readonly string[]
  readonly extraFactKeys?: readonly string[]
}

export interface AttentionServiceShape {
  readonly judgeStatus: () => Effect.Effect<JudgeModelStatus>
  readonly resetJudgeFault: () => Effect.Effect<void>
  readonly testJudge: (mode?: 'samples' | 'recent') => Effect.Effect<JudgeTestResults>
  readonly connectEventStream: () => () => void
  readonly initialize: () => Effect.Effect<void>
  readonly logs: (limit: number) => Effect.Effect<AttentionLogs>
  readonly isMuted: () => Effect.Effect<boolean>
  readonly reportPresence: (input: ReportPresenceInput) => Effect.Effect<PresenceSnapshot>
  readonly recordChatActivity: (at: string) => Effect.Effect<void>
  readonly startHandoffTurn: () => Effect.Effect<TurnHandoffStart>
  readonly finishHandoffTurn: (source: Message, start: TurnHandoffStart, progress: ReadonlySet<string>,
    newHandoff: boolean, phaseTexts: readonly string[], reply: string, replyMessageId: MessageId) => Effect.Effect<void>
  readonly getPresence: () => Effect.Effect<PresenceSnapshot>
  readonly maintainMemory: (now: Date) => Effect.Effect<void>
  readonly canMaintainMemory: () => Effect.Effect<boolean>
  readonly spendBackgroundBudget: <A, E>(kind: 'agent_patrol' | 'memory_consolidation',
    run: (tokenBudget: number, reportUsage: (tokens: number) => void) => Effect.Effect<A, E>) => Effect.Effect<A, E | InferenceError>
  readonly config: () => Effect.Effect<AttentionConfig>
  readonly updateConfig: (input: UpdateAttentionConfigInput, now?: Date) => Effect.Effect<AttentionConfig>
  /** Model work can be skipped so the ticker can run it beside its cadence. */
  readonly tick: (now?: Date, options?: { readonly prep?: boolean; readonly triage?: boolean; readonly patrol?: boolean; readonly clock?: () => Date }) => Effect.Effect<AttentionTickResult>
  readonly patrolDue: (clock: () => Date) => Effect.Effect<string | null>
  readonly verifyDue: (now?: Date) => Effect.Effect<readonly EvidenceOutcome[]>
  readonly ingestSignals: (signals: readonly AttentionSignal[], now?: Date) => Effect.Effect<IngestResult>
  readonly undoClose: (loopId: string, now?: Date) => Effect.Effect<AttentionLoop | null, NotFoundError>
  readonly capture: (input: CaptureLoopInput, now?: Date, guard?: (db: Connection) => void) => Effect.Effect<CaptureLoopReceipt, LedgerError>
  readonly updateLoop: (loopId: string, input: UpdateAttentionLoopInput, now?: Date) => Effect.Effect<AttentionLoop, LedgerError>
  readonly expose: (touchId: string, now?: Date) => Effect.Effect<AttentionExposeResult, NotFoundError>
  readonly react: (touchId: string, input: ReactAttentionTouchInput, now?: Date) => Effect.Effect<AttentionReactResult, LedgerError>
  /** The compact Top-12 index for the main-thread prompt. */
  readonly promptIndex: (now?: Date) => Effect.Effect<string>
  readonly worldFactsPrompt: (now?: Date) => Effect.Effect<string>
  readonly activeWorldFacts: () => Effect.Effect<WorldFact[]>
  readonly correctWorldFact: (id: string, input: UpdateWorldFactInput) => Effect.Effect<WorldFact, LedgerError>
  readonly dismissWorldFactById: (id: string) => Effect.Effect<{ dismissed: boolean }, LedgerError>
  readonly upsertWorldFact: (input: WorldFactInput, sourceRef: string, guard: () => void) => Effect.Effect<WorldFact, LedgerError>
  readonly dismissWorldFact: (factKey: string, guard: () => void) => Effect.Effect<boolean, LedgerError>
  readonly ledger: (now?: Date) => Effect.Effect<AttentionLedger>
  readonly rescueInbound: (input: RescueAttentionInboundInput, now?: Date) => Effect.Effect<AttentionLoop, NotFoundError>
  readonly explain: (loopId: string, now?: Date) => Effect.Effect<AttentionExplanation, NotFoundError>
  /** Day-1 invite: `consent: false` declines for good; `true` runs the one read-only local scan. */
  readonly onboard: (consent: boolean, now?: Date) => Effect.Effect<AttentionOnboarding, LedgerError>
  /** Captures the candidates the user ticked (at most three). */
  readonly confirmOnboarding: (candidateIds: readonly string[], now?: Date) => Effect.Effect<AttentionOnboarding, LedgerError>
  readonly updateHabit: (key: string, input: UpdateAttentionHabitInput, now?: Date) => Effect.Effect<AttentionHabitsResult, LedgerError>
  /** A rule the user stated in conversation: pinned, and in effect in the same turn. */
  readonly addRule: (input: AttentionRuleInput, now?: Date) => Effect.Effect<AttentionHabitsResult, LedgerError>
  /** One Proactive Prep round (the tick runs it too); returns the prep touch or `null`. */
  /** A fixed `Date` books at that instant; a clock (the default is the wall clock) is read when the booking is made. */
  readonly prepDue: (now?: Date | (() => Date)) => Effect.Effect<string | null>
  readonly triageDue: (now?: Date | (() => Date)) => Effect.Effect<void>
  readonly bindBrain: (bridge: AttentionBrainBridge) => void
}

type JiraConfig = ProbeDeps[typeof jiraProbeKind]

const jiraFrom = (enabled: unknown, config: { baseUrl?: unknown; email?: unknown; apiToken?: unknown } | undefined): JiraConfig =>
  enabled === true && typeof config?.baseUrl === 'string' && typeof config.apiToken === 'string'
    && safeHttpUrl(config.baseUrl.trim()) && config.apiToken.trim()
    ? { baseUrl: config.baseUrl.trim(), email: typeof config.email === 'string' ? config.email.trim() || null : null, apiToken: config.apiToken.trim() } : null

const domainErrors = <A>(effect: Effect.Effect<A, unknown>): Effect.Effect<A, LedgerError> => effect.pipe(Effect.catch((error) => (
  error instanceof NotFoundError || error instanceof ValidationError || error instanceof ConflictError ? Effect.fail(error) : Effect.die(error))))

export class AttentionService extends Context.Service<AttentionService, AttentionServiceShape>()('@damiao/daemon/AttentionService') {
  static layer(options: AttentionOptions = {}) {
    return Layer.effect(this, Effect.gen(function* () {
      const { directory } = yield* DaemonConfig
      const store = yield* SqliteStore
      const runner = Option.getOrUndefined(yield* Effect.serviceOption(CommandRunner))
      const ambient = Option.getOrUndefined(yield* Effect.serviceOption(AmbientContextService))
      const scope = yield* Effect.scope
      const lifecycle = new AbortController()
      yield* Effect.addFinalizer(() => Effect.sync(() => lifecycle.abort()))
      const logDeliveryFailure = (cause: Cause.Cause<never>) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning('Attention background delivery failed', cause)
      const background = (task: Effect.Effect<void>) => Effect.forkIn(task.pipe(
        Effect.catchCause(logDeliveryFailure),
      ), scope).pipe(Effect.asVoid)
      const mutex = yield* Semaphore.make(1)
      const backgroundBudget = yield* Semaphore.make(1)
      const judgeBudget = yield* Semaphore.make(1)
      const handoffQueue = yield* Semaphore.make(1)
      const classifierBudget = yield* Semaphore.make(4)
      const orDie = <Result>(effect: Effect.Effect<Result, unknown>) => effect.pipe(Effect.orDie)
      /** The settings file, with the arrival and wrap hours the habits notebook learned (or the user pinned) on top. */
      const config = Effect.promise(() => readAttentionConfig(directory)).pipe(Effect.flatMap((file) => orDie(store.read(rhythmOf)).pipe(
        Effect.map((rhythm) => ({ ...file, arrivalHour: rhythm.arrivalHour ?? file.arrivalHour, wrapHour: rhythm.wrapHour ?? file.wrapHour })),
      )))
      const home = options.home ?? homedir()
      const liveClock = options.clock ?? (() => new Date())
      const worldFactsPrompt = (now = liveClock()) => orDie(store.read((db) => renderWorldFactsPrompt(listActiveWorldFacts(db, now))))
      const postWorldFactNotices = (tx: WriteTransaction, now: Date) => {
        for (const { id, summary, status } of takeWorldFactNotices(tx.db, now)) {
          postAssistantMessage(tx, null, `${status === 'dismissed' ? WORLD_FACT_DISMISSAL : WORLD_FACT_NOTICE}${summary}`,
            [{ kind: 'world_fact_status', factId: id }], { silent: true })
        }
      }
      let bridge: AttentionBrainBridge | undefined
      const activeTurns = () => bridge?.activeTurns() ?? 0
      const backgroundLimits = Effect.promise(() => readBackgroundLimits(directory))
      const startHandoffTurn = () => Effect.gen(function* () {
        const now = liveClock()
        const { start, warm } = yield* orDie(store.read((db) => {
          const start: TurnHandoffStart = {
            inHand: inHandIds(db, now),
            shiftCursor: db.prepare<[], { cursor: number }>('SELECT COALESCE(MAX(rowid), 0) AS cursor FROM touches').get()!.cursor,
          }
          const pool = handoffPool(db, now)
          return { start, warm: [...pool.returned, ...pool.candidates.filter(pool.freshCandidate)].slice(0, 2) }
        }))
        if (warm.length) yield* background(Effect.gen(function* () {
          const current = yield* config
          if (current.mutedUntil && Date.parse(current.mutedUntil) > +now) return
          yield* Effect.forEach(warm.filter(({ lane }) => (['shift', 'ps', 'arrival', 'wrap'] as const)
            .some((moment) => momentEnabled(current, moment, lane))), ({ id }) =>
            verifyBeforeDelivery(id, now, current), { concurrency: 2, discard: true })
        }))
        return start
      })

      const readActiveWorkContext = (db: Connection): Pick<HandoffTurnContext, 'activeWork' | 'activeSessions'> => {
        const activeWork = db.prepare<[], { title: string }>(`SELECT title FROM loops
          WHERE state = 'open' AND court = 'me' ORDER BY updated_at DESC, id LIMIT 8`).all()
          .map(({ title }) => compactInboundText(title, 80)).filter(Boolean)
        const activeSessions = db.prepare<[], { goal: string }>(`SELECT goal FROM herdr_sessions
          WHERE status = 'active' ORDER BY updated_at DESC, id LIMIT 4`).all()
          .map(({ goal }) => compactInboundText(goal, 100)).filter(Boolean)
        return {
          ...(activeWork.length ? { activeWork } : {}),
          ...(activeSessions.length ? { activeSessions } : {}),
        }
      }

      const finishHandoffTurn: AttentionServiceShape['finishHandoffTurn'] = (source, start, progress, newHandoff, phaseTexts, reply, replyMessageId) => {
        const plan = (db: Connection, current: AttentionConfig, now: Date): TurnHandoffPlan | null => {
          if (source.threadId !== null || source.role !== 'user' || current.mutedUntil && Date.parse(current.mutedUntil) > +now) return null
          const day = logicalDay(now)
          const [dayStart] = logicalDayBounds(now)
          const lines = [source.content, ...phaseTexts]
          const bye = lines.some(saidGoodbye)
          const checked = db.prepare('SELECT 1 FROM touches WHERE id = ?')
          if (checked.get(`handoff_reply_${replyMessageId}`)) return null
          const wrapId = `handoff_wrap_${day}`
          const pending = db.prepare<[], { at: string | null }>('SELECT return_pending_since AS at FROM proactive_presence WHERE id = 1').get()!.at
          const returned = pending !== null && pending >= dayStart && pending <= now.toISOString()
          const morning = new Date(now.getFullYear(), now.getMonth(), now.getDate(), current.arrivalHour)
          const firstAtDesk = now >= morning && !db.prepare(`SELECT 1 FROM messages WHERE thread_id IS NULL AND role = 'user'
            AND seq < ? AND created_at >= ? LIMIT 1`).get(source.seq, morning.toISOString())
          const arrivalId = `handoff_arrival_${returned ? digestOf(pending) : day}`
          const wrapWindow = inWrapWindow(now, current.wrapHour)
          const wrap = (bye || wrapWindow) && !checked.get(wrapId)
          const unfinalizedArrival = !checked.get(arrivalId) && Boolean(db.prepare<[string], { one: number }>(`SELECT 1 AS one FROM touches
            WHERE json_extract(meta_json, '$.arrivalMarker') = ? LIMIT 1`).get(arrivalId))
          const arrival = !bye && !wrapWindow && (firstAtDesk || returned || unfinalizedArrival) && !checked.get(arrivalId)
          const after = progress.size ? inHandIds(db, now) : null
          const handedOff = newHandoff || Boolean(db.prepare(`SELECT 1 FROM herdr_sessions WHERE origin_message_id = ?
            AND thread_id IS NULL AND status <> 'cancelled' AND needs_attention = 0 LIMIT 1`).get(source.id))
            // A task the user just finished elsewhere also frees a hand during this turn.
            || db.prepare(`SELECT 1 FROM touches WHERE rowid > ? AND moment = 'shift' AND posture IN ('quiet', 'silent_close')
              AND json_extract(meta_json, '$.state') IS NOT NULL LIMIT 1`).get(start.shiftCursor) !== undefined
            || after !== null && [...progress].some((id) => start.inHand.has(id) && !after.has(id))
          const phaseDone = lines.some(saidPhaseDone)
          if (!wrap && !arrival && !handedOff && !phaseDone) return null

          const pool = handoffPool(db, now)
          const turnTexts = [...lines, reply].map((text) => ({ text, normalized: normalizeText(text) }))
          // Current-turn only: suppress inferred candidates sharing an entity key with any loop
          // touched/closed/updated in this turn's `progress` (while `handoffPool` strictly checks `state = 'open'`).
          const progressEntityKeys = progress.size > 0
            ? new Set(db.prepare<[string], { object_key: string }>(`SELECT DISTINCT loop_objects.object_key
                FROM loop_objects JOIN loops ON loops.id = loop_objects.loop_id
                WHERE loop_objects.loop_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...progress]))
                .map(({ object_key }) => object_key.toLowerCase()).filter(isEntityObjectKey))
            : new Set<string>()
          const loopObjects = progressEntityKeys.size > 0
            ? db.prepare<[string], { object_key: string }>('SELECT object_key FROM loop_objects WHERE loop_id = ?') : null
          const alreadyInTurn = (item: Pick<HandoffItem, 'id' | 'title' | 'ref' | 'intake'>) => {
            if (progress.has(item.id)) return true
            if (item.intake && loopObjects && loopObjects.all(item.id).some(({ object_key }) =>
              isEntityObjectKey(object_key) && progressEntityKeys.has(object_key.toLowerCase()))) return true
            const matchesTitle = compileWholeTitleMatcher(item.title, normalizeText(item.title))
            const matchesRef = compileCanonicalKeyMatcher(item.ref)
            return turnTexts.some(({ text, normalized }) => matchesTitle(text, normalized) || matchesRef.test(text))
          }
          const freshReturns = pool.returned.filter((item) => !alreadyInTurn(item))
          const finish = (moment: TurnMoment, items: HandoffItem[], extras: readonly string[] = [], extraFactKeys?: readonly string[]): TurnHandoffPlan | null => {
            if (!items.length && !extras.length) return null
            return { moment, items, extras: [...extras], ...(extraFactKeys?.length ? { extraFactKeys } : {}), pending: returned ? pending : null,
              marker: moment === 'arrival' ? arrivalId : moment === 'wrap' ? wrapId : null }
          }
          if (wrap && (bye || !handedOff && !phaseDone)) {
            const enabled = current.moments.wrap.work || current.moments.wrap.personal
            const risks = overnightRisks(pool.inHand.filter((item) => momentEnabled(current, 'wrap', item.lane)
              && !alreadyInTurn(item) && !pool.recentlySkipped(item)), now, current.arrivalHour)
            const candidates = pool.candidates.filter((item) => momentEnabled(current, 'wrap', item.lane) && !alreadyInTurn(item)
              && pool.freshCandidate(item)).slice(0, 2)
            const note = finish('wrap', [...risks, ...candidates], wrapLines(db, now, dayStart, enabled))
            if (note || bye) return note
          }
          if (bye) return null
          if (arrival && !handedOff && !phaseDone) {
            const returned = freshReturns.filter((item) => momentEnabled(current, 'arrival', item.lane)).slice(0, 2)
            const candidates = pool.candidates.filter((item) => momentEnabled(current, 'arrival', item.lane) && !alreadyInTurn(item)
              && pool.freshCandidate(item))
            const alreadyAligned = db.prepare(`SELECT 1 FROM touches WHERE id LIKE 'handoff_arrival_%' AND at >= ? LIMIT 1`).get(dayStart)
            if (alreadyAligned && !returned.length && !candidates.length) return null
            const publishedFactKeys = new Set(db.prepare<[string], { keys: string }>(`SELECT json_extract(meta_json, '$.extraFactKeys') AS keys
              FROM touches WHERE id LIKE 'handoff_arrival_extra_%' AND json_extract(meta_json, '$.arrivalMarker') = ?`)
              .all(arrivalId).flatMap(({ keys }) => {
                try { return JSON.parse(keys) as string[] } catch { return [] }
              }))
            const extras = arrivalExtras(db, now, current.moments.arrival.work || current.moments.arrival.personal, publishedFactKeys)
            return finish('arrival', [...returned, ...candidates.slice(0, 1)], extras.lines, extras.factKeys)
          }
          if (!handedOff && !phaseDone) return null
          const moment = handedOff ? 'shift' : 'ps'
          // A disabled lane with a returned Focus still takes precedence over suggesting new work.
          const top = freshReturns.find((item) => momentEnabled(current, moment, item.lane))
            ?? (freshReturns.length === 0 ? pool.candidates.find((item) => !alreadyInTurn(item)
              && momentEnabled(current, moment, item.lane) && pool.freshCandidate(item)) : undefined)
          return top ? finish(moment, [top]) : null
        }
        const stalePendingArrival = (db: Connection, current: AttentionConfig, now: Date): { readonly marker: string; readonly pending: string | null } | null => {
          if (source.threadId !== null || source.role !== 'user' || current.mutedUntil && Date.parse(current.mutedUntil) > +now) return null
          const lines = [source.content, ...phaseTexts]
          if (lines.some(saidGoodbye) || lines.some(saidPhaseDone) || inWrapWindow(now, current.wrapHour)) return null
          const after = progress.size ? inHandIds(db, now) : null
          const handedOff = newHandoff || Boolean(db.prepare(`SELECT 1 FROM herdr_sessions WHERE origin_message_id = ?
            AND thread_id IS NULL AND status <> 'cancelled' AND needs_attention = 0 LIMIT 1`).get(source.id))
            || db.prepare(`SELECT 1 FROM touches WHERE rowid > ? AND moment = 'shift' AND posture IN ('quiet', 'silent_close')
              AND json_extract(meta_json, '$.state') IS NOT NULL LIMIT 1`).get(start.shiftCursor) !== undefined
            || after !== null && [...progress].some((id) => start.inHand.has(id) && !after.has(id))
          if (handedOff) return null
          const day = logicalDay(now)
          const [dayStart] = logicalDayBounds(now)
          const pending = db.prepare<[], { at: string | null }>('SELECT return_pending_since AS at FROM proactive_presence WHERE id = 1').get()!.at
          const returned = pending !== null && pending >= dayStart && pending <= now.toISOString()
          const arrivalId = `handoff_arrival_${returned ? digestOf(pending) : day}`
          if (db.prepare('SELECT 1 FROM touches WHERE id = ?').get(arrivalId)) return null
          const hasPending = db.prepare<[string], { one: number }>(`SELECT 1 AS one FROM touches
            WHERE json_extract(meta_json, '$.arrivalMarker') = ? LIMIT 1`).get(arrivalId)
          return hasPending ? { marker: arrivalId, pending: returned ? pending : null } : null
        }
        // Serialize only background notes, so the next turn picks again before spending on expression.
        return background(handoffQueue.withPermit(Effect.gen(function* () {
          const current = yield* config
          const now = liveClock()
          const selected = yield* orDie(store.read((db) => {
            const planned = plan(db, current, now)
            if (!planned) {
              const emptyArrival = stalePendingArrival(db, current, now)
              return emptyArrival ? { planned: null, emptyArrival } : null
            }
            const userMessage = compactInboundText([source.content, ...phaseTexts].join(' '), 240)
            const assistantReply = compactInboundText(reply, 320)
            const turnContext: HandoffTurnContext = {
              ...(userMessage ? { userMessage } : {}),
              ...(assistantReply ? { assistantReply } : {}),
              ...readActiveWorkContext(db),
            }
            return { planned, turnContext }
          }))
          if (!selected) return
          if (!selected.planned) {
            const latest = yield* config
            yield* orDie(store.write((tx) => {
              const at = liveClock()
              if (plan(tx.db, latest, at)) return
              const emptyArrival = stalePendingArrival(tx.db, latest, at)
              if (!emptyArrival) return
              if (emptyArrival.pending) {
                tx.db.prepare('UPDATE proactive_presence SET return_pending_since = NULL WHERE id = 1 AND return_pending_since = ?').run(emptyArrival.pending)
              }
              insertTouch(tx.db, { id: emptyArrival.marker, at, loopId: null, moment: 'arrival', posture: 'quiet', reasonCodes: [], meta: { replyMessageId } })
            }))
            return
          }
          const { planned: initialPlan, turnContext } = selected
          const rendered = yield* Effect.forEach(initialPlan.items, (item) => Effect.gen(function* () {
            const verified = yield* verifyBeforeDelivery(item.id, now, current)
            if (!verified || verified.done || verified.state !== 'open' || verified.court !== 'you') return { id: item.id, verified, line: null }
            const nextStep = initialPlan.moment === 'wrap'
              ? item.intake ? '这件要记进待办，还是明天再看？' : '今晚要先看一下这件吗？' : undefined
            const line = yield* express({ ...verified.facts, ...(nextStep && { nextStep }), turnContext }, initialPlan.moment)
            return { id: item.id, verified, line }
          }), { concurrency: 2 })
          const latest = yield* config
          yield* orDie(store.write((tx) => {
            const at = liveClock()
            const planned = plan(tx.db, latest, at)
            const clearPending = (pending: string | null) => {
              if (pending) tx.db.prepare('UPDATE proactive_presence SET return_pending_since = NULL WHERE id = 1 AND return_pending_since = ?').run(pending)
            }
            const finalizeUnfinishedArrival = (marker: string | null) => {
              if (!marker || tx.db.prepare('SELECT 1 FROM touches WHERE id = ?').get(marker)) return
              if (tx.db.prepare<[string], { one: number }>(`SELECT 1 AS one FROM touches
                WHERE json_extract(meta_json, '$.arrivalMarker') = ? LIMIT 1`).get(marker)) {
                insertTouch(tx.db, { id: marker, at, loopId: null, moment: 'arrival', posture: 'quiet', reasonCodes: [], meta: { replyMessageId } })
              }
            }
            if (!planned) {
              if (initialPlan.moment === 'arrival' && initialPlan.items.length && !initialPlan.extras.length
                && initialPlan.items.every(({ id }) => {
                  const row = readLoop(tx.db, id)
                  const entry = rendered.find((candidate) => candidate.id === id)
                  const checked = entry?.verified
                  return !row || row.state !== 'open' || row.court !== 'you'
                    || Boolean(checked?.done && deliveryUnchanged(tx.db, id, checked))
                })) {
                clearPending(initialPlan.pending)
                finalizeUnfinishedArrival(initialPlan.marker)
              }
              return []
            }
            if (planned.moment !== initialPlan.moment || planned.marker !== initialPlan.marker) return []
            const { moment } = planned
            const reason = { shift: 'shift_whisper', ps: 'ps_attached', arrival: 'arrival_aligned', wrap: 'wrap_prompted' } as const
            const notes: { item: HandoffItem; line: HandoffRender; touchId: string }[] = []
            const skipped: { item: HandoffItem; line: HandoffRender; skipRevision: string }[] = []
            for (const item of planned.items) {
              const result = rendered.find((entry) => entry.id === item.id)
              if (!result?.line || !result.verified || !deliveryUnchanged(tx.db, item.id, result.verified)) continue
              if (result.line.skipped) skipped.push({ item, line: result.line, skipRevision: result.verified.skipRevision })
              else notes.push({ item, line: result.line, touchId: `touch_${randomUUID()}` })
            }
            for (const { item, line, skipRevision } of skipped) {
              insertTouch(tx.db, {
                at, loopId: item.id, moment, posture: 'quiet', reasonCodes: ['llm_skipped_in_turn'],
                digest: handoffDigest(item), renderedBy: line.renderedBy,
                meta: { ...line.meta, skipped: true, skipRevision, title: item.title, replyMessageId },
              })
            }
            const markArrivalPending = (marker: string | null) => {
              if (!marker) return
              const pendingMarker = `handoff_arrival_pending_${digestOf(marker)}`
              if (!tx.db.prepare('SELECT 1 FROM touches WHERE id = ?').get(pendingMarker)) {
                insertTouch(tx.db, { id: pendingMarker, at, loopId: null, moment: 'arrival', posture: 'quiet', reasonCodes: [],
                  meta: { arrivalMarker: marker, replyMessageId } })
              }
            }
            const allItemsSettled = notes.length + skipped.length === planned.items.length
            const text = [...notes.map(({ line }) => line.text), ...planned.extras].join('\n\n')
            if (!text) {
              if (moment === 'arrival' && planned.items.length > 0) {
                if (allItemsSettled) {
                  clearPending(planned.pending)
                  finalizeUnfinishedArrival(planned.marker)
                } else if (!planned.pending) {
                  // Preserve firstAtDesk arrival eligibility across the next turn when unsettled items remain.
                  markArrivalPending(planned.marker)
                }
              }
              return []
            }
            const first = notes[0]
            const ref: AttentionPsRef | null = first
              ? { kind: 'attention_ps', touchId: first.touchId, loopId: first.item.id as LoopId, line: text, options: [] } : null
            const message = postAssistantMessage(tx, null, text, ref ? [ref] : [], { quiet: true })
            for (const { item, line, touchId } of notes) {
              insertTouch(tx.db, { id: touchId, at, loopId: item.id, moment, posture: 'quiet', reasonCodes: [reason[moment]],
                digest: handoffDigest(item), renderedBy: line.renderedBy,
                meta: { ...line.meta, handoff: true, title: item.title, messageId: message.id, replyMessageId } })
            }
            // Mark an arrival complete and consume return_pending_since only after every item in the recomputed plan settled.
            const completeMarker = planned.marker && (moment !== 'arrival' || allItemsSettled) ? planned.marker : null
            const extraMarker = !completeMarker && moment === 'arrival' && planned.marker && planned.extras.length
              ? `handoff_arrival_extra_${digestOf([planned.marker, ...(planned.extraFactKeys ?? []), ...planned.extras])}` : null
            for (const id of [`handoff_reply_${replyMessageId}`, completeMarker, extraMarker]) if (id) {
              const extraOnly = (id === completeMarker || id === extraMarker) && !notes.length
              insertTouch(tx.db, {
                id, at, loopId: null, moment, posture: 'quiet', reasonCodes: extraOnly ? [reason[moment]] : [],
                ...(extraOnly && { renderedBy: 'template' as const }),
                meta: {
                  messageId: message.id, replyMessageId,
                  ...(extraOnly && { handoff: true as const }),
                  ...(id === extraMarker && { arrivalMarker: planned.marker!, extraFactKeys: [...(planned.extraFactKeys ?? [])] }),
                },
              })
            }
            if (moment === 'arrival' && !allItemsSettled && !extraMarker && !planned.pending) {
              markArrivalPending(planned.marker)
            }
            if (moment !== 'arrival' || allItemsSettled) clearPending(planned.pending)
            ledgerChanged(tx, 'return')
            return [message]
          })).pipe(Effect.tap((messages) => Effect.sync(() => speak(messages))))
        })))
      }

      const staleReturn = (clock: () => Date, current: EffectiveAttentionConfig, awayThresholdMs: number) => Effect.gen(function* () {
        const pick = (db: Connection, now: Date, current: EffectiveAttentionConfig, checkedId?: string) => {
          if (current.mutedUntil && Date.parse(current.mutedUntil) > +now) return
          const presence = presenceSnapshot(db, now, activeTurns(), awayThresholdMs).state
          if (presence === 'chatting' || presence === 'resting') return
          if (db.prepare(`SELECT 1 FROM touches WHERE at > ? AND json_extract(meta_json, '$.staleReturn') IS 1 LIMIT 1`)
            .get(new Date(+now - STALE_RETURN_COOLDOWN_MS).toISOString())) return
          const staleBefore = +now - current.staleReturnMinutes * 60_000
          return handoffPool(db, now).returned.find((item) => !inRestWindow(now, item.lane)
            && momentEnabled(current, 'shift', item.lane) && (checkedId ? item.id === checkedId : Date.parse(item.externalAt!) < staleBefore))
        }
        const selected = yield* orDie(store.read((db) => {
          const item = pick(db, clock(), current)
          return item ? { item, turnContext: readActiveWorkContext(db) } : null
        }))
        if (!selected) return { delivery: null, outcome: null }
        const verified = yield* verifyBeforeDelivery(selected.item.id, clock(), current)
        const outcome = verified?.outcome ?? null
        if (!verified || verified.done || verified.state !== 'open' || verified.court !== 'you') return { delivery: null, outcome }
        const line = yield* express({ ...verified.facts, turnContext: selected.turnContext }, 'staleReturn')
        const latest = yield* config
        const delivery = yield* orDie(store.write((tx) => {
          const now = clock()
          const top = pick(tx.db, now, latest, selected.item.id)
          if (!top || !deliveryUnchanged(tx.db, top.id, verified)) return null
          if (line.skipped) {
            insertTouch(tx.db, { at: now, loopId: top.id, moment: null, posture: 'quiet', reasonCodes: ['llm_skipped_in_turn'],
              digest: handoffDigest(top), renderedBy: line.renderedBy,
              meta: { ...line.meta, skipped: true, skipRevision: verified.skipRevision, title: top.title } })
            return null
          }
          const message = postAssistantMessage(tx, null, line.text, [], { quiet: true })
          const touchId = insertTouch(tx.db, { at: now, loopId: top.id, moment: null, posture: 'quiet', reasonCodes: ['stale_return_reminded'],
            digest: handoffDigest(top), renderedBy: line.renderedBy,
            meta: { ...line.meta, handoff: true, staleReturn: true, messageId: message.id, title: top.title } })
          ledgerChanged(tx, 'return', top.id)
          return { message, touchId }
        }))
        return { delivery, outcome }
      })
      const remainingBackground = (db: Connection, now: Date, cap: number, backgroundCap: number) => {
        const bounds = logicalDayBounds(now)
        const previousSpend = historicalSpend(db, bounds)
        const backgroundSpend = db.prepare<[string, string], { tokens: number }>(`SELECT COALESCE(SUM(tokens), 0) AS tokens FROM touches
          WHERE shadow = 0 AND at >= ? AND at < ? AND json_extract(meta_json, '$.background') IS NOT NULL`).get(...bounds)!.tokens
        return Math.min(cap - spentToday(db, now, bounds), backgroundCap - backgroundSpend - previousSpend)
      }
      const canMaintainMemory = () => Effect.gen(function* () {
        const { dailyTokenCap } = yield* config
        const { backgroundTokenCap, awayThresholdMs } = yield* backgroundLimits
        const now = liveClock()
        return yield* orDie(store.read((db) => !isTypingRecently(db, now)
          && presenceSnapshot(db, now, activeTurns(), awayThresholdMs).state !== 'chatting'
          && remainingBackground(db, now, dailyTokenCap, backgroundTokenCap) > 0))
      })
      let nextMemoryCheck = -Infinity
      const maintainMemory = (now: Date) => Effect.gen(function* () {
        const maintain = bridge?.maintainMemory
        if (!maintain || now.getTime() < nextMemoryCheck || !(yield* canMaintainMemory())) return
        nextMemoryCheck = now.getTime() + 15 * 60_000
        yield* maintain(now)
      })

      // Cards delivered under the permit reach the Pi session only after it is released, one after another and never
      // awaited: the write waits for the provider, which a foreground turn holds while it calls back into the ledger.
      const unspoken: Message[] = []
      const eventStreams = new Set<symbol>()
      const publishJudgeMessages = (messages: Message[]) => {
        unspoken.push(...messages)
        if (eventStreams.size) return
        for (const message of messages) {
          if (!message.refs.some((ref) => ref && typeof ref === 'object' && !Array.isArray(ref)
            && 'kind' in ref && ref.kind === 'attention_card' && 'moment' in ref && ref.moment === 'fire')) continue
          void Promise.resolve().then(() => {
            if (!eventStreams.size) return (options.notifyDesktop ?? notifyDesktop)({ title: '大喵 · 加急提醒', body: message.content })
          }).catch(() => {})
        }
      }
      let spoken: Promise<void> = Promise.resolve()
      const speak = (messages: readonly Message[]) => {
        const write = bridge?.writeSpoken
        for (const message of messages) if (write) spoken = spoken.then(() => {
          if (!lifecycle.signal.aborted) return write(message, lifecycle.signal)
        }).catch(() => undefined)
      }
      const flushSpoken = Effect.sync(() => speak(unspoken.splice(0)))
      const locked = <Result, Failure>(effect: Effect.Effect<Result, Failure>) => mutex.withPermit(effect).pipe(Effect.ensuring(flushSpoken))
      const express = (facts: HandoffFacts, moment: HandoffMoment) => Effect.promise((signal) =>
        phraseHandoff(facts, moment, bridge?.phrase, AbortSignal.any([signal, lifecycle.signal, AbortSignal.timeout(DELIVERY_TIMEOUT_MS)])))

      const deliverCourtNotices = (notices: readonly CourtMoveNotice[]) => Effect.forEach(notices, (notice) => Effect.gen(function* () {
        const current = yield* config
        if (current.mutedUntil && Date.parse(current.mutedUntil) > +liveClock()) return
        const line = yield* express(notice.facts, 'courtSync')
        const latestConfig = yield* config
        if (latestConfig.mutedUntil && Date.parse(latestConfig.mutedUntil) > +liveClock()) return
        const posted = yield* orDie(store.write((tx) => {
          const last = tx.db.prepare<[string], { id: string }>(`SELECT id FROM touches WHERE loop_id = ?
            AND json_extract(meta_json, '$.courtObserved') IS NOT NULL ORDER BY rowid DESC LIMIT 1`).get(notice.loopId)
          const loop = readLoop(tx.db, notice.loopId)
          if (last?.id !== notice.touchId || loop?.court !== 'them' || loop.state === 'someday'
            || !(isLiveLoop(loop) || loop.state === 'soft_closed' && loop.close_note === notice.facts.summary)
            || tx.db.prepare(`SELECT 1 FROM touches WHERE loop_id = ? AND digest = ?
              AND json_extract(meta_json, '$.courtSync') IS 1`).get(notice.loopId, notice.digest)) return
          const message = postAssistantMessage(tx, null, line.text, [], { quiet: true })
          insertTouch(tx.db, { at: new Date(Math.max(+liveClock(), Date.parse(notice.facts.observedAt))), loopId: notice.loopId, moment: null,
            posture: 'quiet', reasonCodes: ['jit_court_moved'], digest: notice.digest, renderedBy: line.renderedBy,
            meta: { ...line.meta, courtSync: true, messageId: message.id, title: notice.facts.title } })
          return message
        }))
        if (posted) speak([posted])
      }), { discard: true })

      const run: ProbeCommand = options.probes?.run ?? ((command, args, runOptions) => runner
        ? Effect.runPromise(runner.run({ command, args, ...(runOptions?.cwd ? { cwd: runOptions.cwd } : {}), timeoutMs: runOptions?.timeoutMs }).pipe(
          Effect.map(({ stdout }) => ({ stdout, exitCode: 0 })),
          Effect.catch((error) => (typeof error.exitCode === 'number'
            ? Effect.succeed({ stdout: error.stdout, exitCode: error.exitCode })
            : Effect.fail(new Error(error.message)))),
        ), runOptions?.signal ? { signal: runOptions.signal } : undefined)
        : Promise.reject(new Error('没有可用的命令执行器')))
      const readText = options.probes?.readFile ?? ((path: string, signal?: AbortSignal) => readFile(path, { encoding: 'utf8', ...(signal ? { signal } : {}) }))
      let identity: Promise<SelfIdentity> | undefined = options.identity ? Promise.resolve(options.identity) : undefined
      /** Set while a consented Day-1 scan runs outside the permit; a second request waits for it to finish. */
      let onboardingInFlight = false
      const selfIdentity = () => identity ??= resolveSelfIdentity({ run, readFile: readText, home, directory, signal: lifecycle.signal })
        .catch(() => emptyIdentity)

      /** The active connector registry is the only source of Jira credentials; the legacy file only counts without one. */
      const jiraConfig = async (signal: AbortSignal): Promise<JiraConfig> => {
        if (ambient) {
          const raw = await ambient.connectorRegistry.getRawConfig(jiraProbeKind).catch(() => null)
          return raw ? jiraFrom(raw.enabled, raw.config) : null
        }
        const legacy = await readText(join(directory, 'connectors', 'config.json'), signal)
          .then((text) => (JSON.parse(text) as { jira?: { enabled?: unknown; baseUrl?: unknown; email?: unknown; apiToken?: unknown } }).jira)
          .catch(() => undefined)
        return jiraFrom(legacy?.enabled, legacy)
      }

      const fetchJson: ProbeDeps['fetchJson'] = options.probes?.fetchJson ?? (async (url, headers, abort) => {
        const timeout = AbortSignal.timeout(5_000)
        const response = await fetch(url, { headers, redirect: 'error', signal: abort ? AbortSignal.any([abort, timeout]) : timeout })
        if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status })
        return response.json() as Promise<unknown>
      })
      const probeDeps = async (now: Date, signal: AbortSignal): Promise<ProbeDeps> => ({
        run,
        readFile: readText,
        fetchJson,
        jira: await jiraConfig(signal),
        slackReplies: options.probes?.slackReplies ?? ((channel, threadTs) => Effect.runPromise(store.read((db) => db.prepare<[string, string], { sender: string; timestamp: string }>(
          `SELECT sender, timestamp FROM ambient_fragments WHERE thread_id = ? AND timestamp > ? ORDER BY timestamp`,
        ).all(`slack:${channel}:${threadTs}`, new Date(Number(threadTs) * 1000).toISOString())))),
        identity: await selfIdentity(),
        now: () => now,
        signal,
        lifecycleSignal: lifecycle.signal,
      })

      const readDelivery = (db: Connection, row: LoopRow, now: Date, maxCacheAgeMs: number, outcome: EvidenceOutcome | null): DeliveryCheck => {
        const { done, facts, skipRevision } = resolveDeliveryFacts(db, row, now, maxCacheAgeMs)
        return { revision: deliveryRevision(db, row), skipRevision, state: row.state, court: row.court, done, facts, outcome }
      }
      const deliveryUnchanged = (db: Connection, id: string, check: DeliveryCheck) => {
        const row = readLoop(db, id)
        return row && deliveryRevision(db, row) === check.revision
      }

      const verifyLatest = (id: string, now: Date, current: Pick<AttentionConfig, 'silentProbes'>, maxCacheAgeMs: number,
        cancellation: AbortSignal, retry = true): Effect.Effect<DeliveryCheck | null> => Effect.gen(function* () {
        const initial = yield* orDie(store.read((db) => {
          const row = readLoop(db, id)
          if (!row) return null
          const snapshot = readDelivery(db, row, now, maxCacheAgeMs, null)
          if (hasFreshProbe(row, now, maxCacheAgeMs) && !pendingCompletion(db, row) || !isLiveLoop(row) && row.state !== 'soft_closed' || row.probe_status === 'broken'
            || row.probe_failures > 0 && row.next_verify_at && Date.parse(row.next_verify_at) > +now) return { snapshot }
          const inferred = !row.probe_kind && isLiveLoop(row) && db.prepare(`SELECT 1 FROM loops WHERE id = ? AND ${sourceProbeEligibleSql}`).get(id)
            ? inferProbeFromObjectKeys(db.prepare<[string], { key: string }>('SELECT object_key AS key FROM loop_objects WHERE loop_id = ?').all(id)
              .map(({ key }) => key)) : null
          const args = probeArgsOf(row) ?? inferred
          if (!args && !row.probe_kind) return { snapshot }
          return { row, args, inferred, evidenceSeq: latestDeliveryEvidence(db, id)?.seq, snapshot }
        }))
        if (!initial?.row) return initial?.snapshot ?? null
        const { row, args, inferred, evidenceSeq } = initial
        const silent = silentProbes(current)
        const signal = AbortSignal.any([cancellation, AbortSignal.timeout(options.probes?.timeoutMs ?? DELIVERY_TIMEOUT_MS)])
        const result: ProbeResult = args
          ? yield* Effect.promise(() => abortable(signal, async () => {
            const deps = await probeDeps(now, signal)
            signal.throwIfAborted()
            return runProbe(args, deps)
          }).then(
            (observation) => ({ ok: true as const, observation }),
            (error: unknown) => ({ ok: false as const, reason: error instanceof Error ? error.message : String(error) }),
          ))
          : { ok: false, reason: '探针参数无效' }
        if (cancellation.aborted) return null
        const notices: CourtMoveNotice[] = []
        const checked = yield* orDie(store.write((tx): DeliveryCheck | Date | null => {
          const before = readLoop(tx.db, id)
          if (!before) return null
          const latest = latestDeliveryEvidence(tx.db, id)
          const latestMs = latest ? Date.parse(latest.observedAt) : -Infinity
          const newerEvidence = latestMs > +now || latest?.seq !== evidenceSeq && latestMs === +now
          const changedTarget = before.probe_kind !== row.probe_kind || before.probe_args_json !== row.probe_args_json
          if (changedTarget || before.state !== row.state || before.court !== row.court || newerEvidence) {
            const snapshotAt = new Date(Math.max(+now, +liveClock(), latestMs))
            // A newly requested E3 check survives joining an older flight. Ordinary new facts can be used as-is.
            if (retry && !changedTarget && (isLiveLoop(before) || before.state === 'soft_closed')
              && pendingCompletion(tx.db, before) && before.next_verify_at && Date.parse(before.next_verify_at) <= +snapshotAt) return snapshotAt
            return readDelivery(tx.db, before, snapshotAt, maxCacheAgeMs, null)
          }
          if (inferred && !result.ok) {
            const schedule = afterProbeRun({ unchangedRuns: 0, failures: before.probe_failures }, { ok: false }, now)
            tx.db.prepare('UPDATE loops SET probe_failures = ?, next_verify_at = ? WHERE id = ?')
              .run(Math.min(schedule.failures, PROBE_BROKEN_AFTER_FAILURES), schedule.nextVerifyAt ?? new Date(+now + DAY).toISOString(), row.id)
            return readDelivery(tx.db, before, now, maxCacheAgeMs, null)
          }
          if (inferred && !bindSourceProbe(tx.db, row.id, inferred, now, silent)) return readDelivery(tx.db, before, now, maxCacheAgeMs, null)
          // The first commit seen integrated becomes the ref's durable identity (only if the probe was not changed
          // meanwhile). An existing pin is never replaced; only retargeting the probe (new args) clears it.
          const pin = result.ok ? result.observation.pin : undefined
          if (args?.kind === 'git_ref' && pin && args.pinned === undefined) {
            tx.db.prepare('UPDATE loops SET probe_args_json = ? WHERE id = ? AND probe_args_json = ?')
              .run(JSON.stringify(pinnedArgs(args, pin)), row.id, row.probe_args_json)
          }
          const settled = settleProbe(tx.db, row.id, result, now, silent, notices)
          const after = readLoop(tx.db, row.id)
          if (settled?.reason !== 'jit_court_moved') broadcastAutoClose(tx, before, after)
          if (settled || before.state !== after?.state || before.probe_status !== after?.probe_status || before.source_url !== after?.source_url) {
            ledgerChanged(tx, 'evidence', row.id)
          }
          if (!after) return null
          const check = readDelivery(tx.db, after, now, maxCacheAgeMs, settled)
          return result.ok && result.observation.verdict === 'done' ? { ...check, done: true } : check
        }))
        if (checked instanceof Date) return yield* verifyLatest(id, checked, current, maxCacheAgeMs, cancellation, false)
        if (notices.length) yield* background(deliverCourtNotices(notices))
        return checked
      })
      const inFlightVerifies = new Map<string, { reading: Promise<DeliveryCheck | null>; cancel: () => void; waiters: number }>()
      const verifyBeforeDelivery = (id: string, now: Date, current: Pick<AttentionConfig, 'silentProbes'>, maxCacheAgeMs = VERIFY_CACHE_MS) =>
        Effect.promise((signal) => {
          if (lifecycle.signal.aborted) return Promise.resolve(null)
          let flight = inFlightVerifies.get(id)
          if (!flight) {
            const controller = new AbortController()
            const cancellation = AbortSignal.any([controller.signal, lifecycle.signal])
            const reading = Effect.runPromise(verifyLatest(id, now, current, maxCacheAgeMs, cancellation).pipe(
              Effect.catchCause((cause) => logDeliveryFailure(cause).pipe(Effect.as(null))),
            ), { signal: cancellation })
              .catch(() => null).finally(() => { if (inFlightVerifies.get(id) === flight) inFlightVerifies.delete(id) })
            flight = { reading, cancel: () => controller.abort(), waiters: 0 }
            inFlightVerifies.set(id, flight)
          }
          const joined = flight
          joined.waiters++
          let released = false
          const release = () => {
            if (released) return
            released = true
            if (--joined.waiters === 0 && inFlightVerifies.get(id) === joined) {
              inFlightVerifies.delete(id)
              joined.cancel()
            }
          }
          const listener = addAbortListener(signal, release)
          return joined.reading.finally(() => { listener[Symbol.dispose](); release() })
        })

      const readState = Effect.promise(() => readProjectionState(directory))
      const writeState = (state: ProjectionState) => Effect.promise(() => writeProjectionState(directory, state))

      const project = (now: Date) => Effect.gen(function* () {
        const loops = yield* orDie(store.read(projectedLoops))
        const text = renderProjection(loops, yield* Effect.promise(() => readGoals(directory)), now)
        if ((yield* Effect.promise(() => readFocus(directory))) !== text) yield* Effect.promise(() => writeFocus(directory, text))
      })

      let focusMigrated = false
      const migrateFocus = (now: Date) => Effect.gen(function* () {
        if (focusMigrated) return
        const state = yield* readState
        if (state.v2Since) {
          focusMigrated = true
          return
        }
        const focus = yield* Effect.promise(() => readFocus(directory))
        if (focus && !focus.startsWith(PROJECTION_HEADER)) {
          // Preserve the original document, including free-form notes the ledger cannot represent.
          const path = focusFilePath(directory)
          yield* Effect.promise(() => copyFile(path, `${path}.before-attention`, constants.COPYFILE_EXCL).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error
          }))
          const drafts = yield* Effect.try(() => planFocusImport(validatedFocusMarkdown(focus))).pipe(Effect.orElseSucceed(() => []))
          yield* orDie(store.write((tx) => applyImport(tx.db, drafts, now)))
        }
        yield* Effect.promise(() => migrateGoals(directory, focus))
        yield* project(now)
        yield* writeState({ ...state, v2Since: now.toISOString() })
        focusMigrated = true
      })
      const ensureFocusMigrated = (now: Date) => Effect.suspend(() => focusMigrated ? Effect.void : locked(migrateFocus(now)))

      type ContinuationStop = 'continuation_escalated' | 'continuation_limit' | 'continuation_budget_stopped'
      const continuationNotice = (tx: WriteTransaction, loop: LoopRow, row: ContinuationRow, now: Date, report: string,
        reason: ContinuationStop, extend: boolean, decisions: readonly { label: string; replyText?: string }[] = []) => {
        const title = `「${loop.title}」`
        const budgetStop = reason === 'continuation_budget_stopped'
        const waiveBudget = budgetStop && extend
        const content = `${title}${report}${(extend || budgetStop) && row.stage_note ? `\n最新进度：${row.stage_note}` : ''}`
        const choices: AttentionCardOption[] = decisions.map(({ label, replyText }, index) =>
          ({ id: `reply_${index}`, label, action: 'reply', replyText: replyText ?? label }))
        if (extend) choices.push({ id: 'extend', label: waiveBudget ? CONTINUATION_DAILY_WAIVER_LABEL : '继续盯 5 轮', action: 'extend_continuation', replyText: null })
        if (extend || budgetStop) choices.push({ id: 'ack', label: '我自己看', action: 'ack', replyText: null })
        const touchId = `touch_${randomUUID()}`
        const ref: AttentionCardRef = { kind: 'attention_card', touchId, loopId: loop.id as LoopId, moment: 'fire',
          options: choices, receipt: null, calmCount: 0, chained: false }
        const message = postAssistantMessage(tx, null, content, choices.length ? [ref] : [])
        insertTouch(tx.db, { id: touchId, at: now, loopId: loop.id, reasonCodes: [reason],
          posture: choices.length ? 'card' : 'quiet', moment: choices.length ? 'fire' : null, renderedBy: 'template',
          meta: { title: loop.title, messageId: message.id, options: choices, surface: 'main', continuationCard: true,
            ...(waiveBudget ? { continuationBudgetWaiver: true } : {}) } })
        tx.db.prepare(`UPDATE loop_continuations SET status = 'escalated', stage_note = ?, next_run_at = NULL,
          pending_digest = NULL, pending_summary = NULL, run_id = NULL, budget_waived = 0, resume_touch_id = ? WHERE loop_id = ?`)
          .run(row.stage_note ?? compactInboundText(report, 160), extend ? touchId : null, loop.id)
        tx.db.prepare(`UPDATE loops SET state = 'open', court = 'you', updated_at = ? WHERE id = ?`).run(now.toISOString(), loop.id)
        ledgerChanged(tx, reason, loop.id)
        return message
      }

      const checkContinuationProbe = async (binding: LoopProbeBinding, now: Date, cancellation: AbortSignal) => {
        const signal = AbortSignal.any([cancellation, AbortSignal.timeout(options.probes?.timeoutMs ?? DELIVERY_TIMEOUT_MS)])
        return abortable(signal, async () => {
          const args = withoutPin(binding.args)
          const parsed = parseProbeArgs(binding.kind, args)
          if (parsed.kind === 'shell_ro') {
            validateUnattendedReadOnlyCommand(parsed.command)
            if (!parsed.expect) {
              throw new ValidationError({ message: '续跑使用 shell_ro 探针时必须提供 expect 完成判据，否则无法唤醒。' })
            }
          }
          return dryRunProbe(binding.kind, args, await probeDeps(now, signal))
        }).catch((error: unknown) => ({ ok: false as const, reason: error instanceof Error ? error.message : String(error) }))
      }

      const CONTINUATION_TEARDOWN_GRACE_MS = 10_000
      const settleContinuationExecution = (signal: AbortSignal, run: () => Promise<ContinuationResult>): Promise<ContinuationResult> => {
        const execution = Promise.resolve().then(run)
          .catch((error: unknown): ContinuationResult => ({ failure: compactInboundText(error instanceof Error ? error.message : String(error), 1200) }))
        return new Promise<ContinuationResult>((resolve) => {
          let timer: ReturnType<typeof setTimeout> | undefined
          const finish = (result: ContinuationResult) => {
            if (timer) clearTimeout(timer)
            signal.removeEventListener('abort', startGrace)
            resolve(result)
          }
          const startGrace = () => {
            timer = setTimeout(() => finish({ failure: '后台核实中止超时。' }), CONTINUATION_TEARDOWN_GRACE_MS)
            timer.unref?.()
          }
          if (signal.aborted) startGrace()
          else signal.addEventListener('abort', startGrace, { once: true })
          void execution.then(finish)
        })
      }

      let activeContinuation: { loopId: string; controller: AbortController } | undefined
      const abortContinuation = (loopId: string) => {
        if (activeContinuation?.loopId === loopId) activeContinuation.controller.abort()
      }
      const runContinuation = (loop: LoopRow, row: ContinuationRow, runId: string, tokenBudget: number, started: Date,
        clock: () => Date, controller: AbortController, execute: NonNullable<AttentionBrainBridge['continueLoop']>) => Effect.gen(function* () {
        const deadline = Date.parse(row.deadline_at!)
        const stopAt = Math.min(deadline, +started + CONTINUATION_MAX_HOP_MS)
        const remaining = stopAt - Math.max(+started, +clock())
        const timeout = remaining > 0 ? AbortSignal.timeout(remaining) : AbortSignal.abort()
        const signal = AbortSignal.any([lifecycle.signal, controller.signal, timeout])
        let tokens = 0
        const reportUsage = (used: number) => { if (Number.isFinite(used)) tokens = Math.max(tokens, Math.ceil(used)) }
        const result: ContinuationResult = yield* Effect.promise(() => settleContinuationExecution(signal, () => {
          signal.throwIfAborted()
          return execute({
            title: loop.title, prompt: row.prompt, previousSummary: row.last_summary,
            evidence: row.pending_summary ?? '等待时间已到，请重新核实现状。',
            hop: row.hops_used, maxHops: row.max_hops, tokenBudget, reportUsage,
            checkProbe: async (binding, probeSignal) => {
              const checked = await checkContinuationProbe(binding, clock(), probeSignal)
              if (!checked.ok) throw new Error(`新探针试跑失败：${checked.reason}`)
              return checked
            },
          }, signal)
        }))
        if (lifecycle.signal.aborted) return
        const current = yield* config
        const now = clock()
        const iso = now.toISOString()
        const message = yield* orDie(store.write((tx) => {
          const db = tx.db
          const latest = readContinuation(db, loop.id)
          const live = readLoop(db, loop.id)
          db.prepare('UPDATE touches SET tokens = ? WHERE id = ?').run(tokens, runId)
          db.prepare('UPDATE loop_continuations SET tokens_used = tokens_used + ? WHERE loop_id = ?').run(tokens, loop.id)
          if (latest?.run_id !== runId || !live || !isLive(live.state)) return null
          const settlement = result.settlement
          const after = { ...latest, stage_note: settlement?.outcome === 'wait' ? settlement.stageNote
            : settlement?.outcome === 'escalate' ? settlement.stageNote ?? latest.stage_note : latest.stage_note }
          if (settlement?.outcome === 'wait') db.prepare('UPDATE loop_continuations SET last_summary = ? WHERE loop_id = ?')
            .run(settlement.summary, loop.id)
          if (settlement?.outcome === 'done') {
            db.prepare(`UPDATE loop_continuations SET status = 'done', run_id = NULL, budget_waived = 0, stage_note = ? WHERE loop_id = ?`)
              .run(compactInboundText(settlement.report, 160), loop.id)
            db.prepare(`UPDATE loops SET state = 'closed', closed_by = 'evidence', closed_at = ?, close_note = ?,
              next_verify_at = NULL, updated_at = ? WHERE id = ?`).run(iso, settlement.report, iso, loop.id)
            insertTouch(db, { at: now, loopId: loop.id, moment: null, posture: 'quiet', reasonCodes: ['continuation_done'],
              meta: { title: live.title, evidence: settlement.report } })
            ledgerChanged(tx, 'continuation_done', loop.id)
            return postAssistantMessage(tx, null, `「${live.title}」已核实完成。${settlement.report}`)
          }
          if (settlement?.outcome === 'escalate') {
            return continuationNotice(tx, live, after, now,
              `需要你处理。${settlement.report}`, 'continuation_escalated', false, settlement.options)
          }
          const timedOut = timeout.aborted || +now >= stopAt
          if (timedOut && stopAt === deadline) {
            return continuationNotice(tx, live, after, now, '的后台核实已达到总时长上限。', 'continuation_limit', true)
          }
          const hitTokenBudget = !settlement && (result.budgetExhausted || tokens >= tokenBudget)
          const hitTokenFuse = hitTokenBudget && (tokens >= CONTINUATION_MAX_TOKENS || tokenBudget >= CONTINUATION_MAX_TOKENS)
          if (timedOut || hitTokenFuse) {
            const report = timedOut ? '的本轮后台核实耗时达到单轮安全上限，已熔断暂停。' : '的本轮后台核实调用量已达到单轮安全上限，已熔断暂停。'
            return continuationNotice(tx, live, after, now, report, 'continuation_budget_stopped', false)
          }
          if ((settlement || hitTokenBudget) && continuationTokenBudget(db, now, current, latest) <= 0) {
            return continuationNotice(tx, live, after, now, '的今日后台核实额度已用完。', 'continuation_budget_stopped', true)
          }
          if (!settlement && !hitTokenBudget) {
            return continuationNotice(tx, live, after, now,
              `的后台核实已中断。${result.failure ?? '本轮未提交结果。'}`, 'continuation_escalated', true)
          }
          if (latest.hops_used >= latest.max_hops) {
            return continuationNotice(tx, live, after, now, `已跑完 ${latest.max_hops} 轮后台核实。`, 'continuation_limit', true)
          }
          if (!settlement) {
            // The launch budget ran out, but there's headroom now. Keep this attempt counted and retry on the next tick.
            db.prepare(`UPDATE loop_continuations SET status = 'waiting', run_id = NULL, next_run_at = ?, pending_summary = ?
              WHERE loop_id = ?`).run(iso, row.pending_summary, loop.id)
            insertTouch(db, { at: now, loopId: loop.id, moment: null, posture: 'quiet', reasonCodes: ['continuation_waiting'] })
            ledgerChanged(tx, 'continuation_waiting', loop.id)
            return null
          }
          const checked = settlement.checkedProbe
          const nextRunAt = settlement.recheckAfterSeconds === undefined ? null : continuationRecheckAt(now, settlement.recheckAfterSeconds)
          db.prepare(`UPDATE loop_continuations SET status = 'waiting', run_id = NULL, stage_note = ?, next_run_at = ? WHERE loop_id = ?`)
            .run(settlement.stageNote, nextRunAt, loop.id)
          db.prepare(`UPDATE loops SET state = 'open', court = 'me', close_by = ?, probe_kind = ?, probe_args_json = ?,
            probe_status = ?, probe_failures = 0, unchanged_runs = 0, last_verified_at = ?, next_verify_at = ?, updated_at = ? WHERE id = ?`)
            .run(checked ? 'evidence' : 'you', checked?.args.kind ?? null, checked ? JSON.stringify(pinnedArgs(checked.args, checked.observation.pin)) : '{}',
              checked ? 'ok' : 'none', checked?.observation.observedAt ?? null, checked ? new Date(+now + MIN_VERIFY_MS).toISOString() : null, iso, loop.id)
          if (checked) {
            const object = probeTargetKey(checked.args)
            db.prepare('INSERT OR IGNORE INTO loop_objects (loop_id, object_key) VALUES (?, ?)').run(loop.id, object)
            observe(db, readLoop(db, loop.id)!, checked.observation, now, silentProbes(current))
          }
          insertTouch(db, { at: now, loopId: loop.id, moment: null, posture: 'quiet', reasonCodes: ['continuation_waiting'] })
          ledgerChanged(tx, 'continuation_waiting', loop.id)
          return null
        }))
        if (message) speak([message])
        yield* locked(project(now))
      }).pipe(Effect.ensuring(Effect.sync(() => { activeContinuation = undefined })))

      const continuationDue = (now: Date, clock: () => Date) => Effect.uninterruptible(Effect.gen(function* () {
        const current = yield* config
        const execute = bridge?.continueLoop
        const iso = now.toISOString()
        const { messages, claim } = yield* orDie(store.write((tx) => {
          const db = tx.db
          const messages: Message[] = []
          const queued = db.prepare<[string, string], ContinuationRow>(`SELECT c.* FROM loop_continuations c JOIN loops l ON l.id = c.loop_id
            WHERE c.status IN ('armed', 'waiting') AND l.state IN ('open', 'presumed_done', 'someday')
            AND (pending_digest IS NOT NULL OR next_run_at <= ? OR deadline_at <= ?
              OR next_run_at IS NULL AND l.probe_status IN ('none', 'broken'))
            ORDER BY COALESCE(started_at, next_run_at), loop_id`).all(iso, iso)
          for (const row of queued) {
            const loop = readLoop(db, row.loop_id)!
            if (row.deadline_at && row.deadline_at <= iso) {
              messages.push(continuationNotice(tx, loop, row, now, '的后台核实已达到总时长上限。', 'continuation_limit', true))
            } else if (!row.pending_digest && row.next_run_at === null) {
              messages.push(continuationNotice(tx, loop, row, now, '的只读探针暂不可用，后台核实已暂停。', 'continuation_escalated', true))
            }
          }
          if (activeContinuation || db.prepare("SELECT 1 FROM loop_continuations WHERE status = 'running'").get()) return { messages }
          const pending = queued.find(({ loop_id }) => {
            const row = readContinuation(db, loop_id)!
            return row.status !== 'escalated' && (row.pending_digest || row.next_run_at && row.next_run_at <= iso)
          })
          if (!pending) return { messages }
          const loop = readLoop(db, pending.loop_id)!
          const row = { ...pending, stage_note: pending.stage_note ?? (pending.pending_summary ? compactInboundText(pending.pending_summary, 160) : null) }
          const tokens = continuationTokenBudget(db, now, current, row)
          if (row.hops_used >= row.max_hops || tokens <= 0 || !execute) {
            const stop: ContinuationStop = row.hops_used >= row.max_hops ? 'continuation_limit'
              : tokens <= 0 ? 'continuation_budget_stopped' : 'continuation_escalated'
            const report = stop === 'continuation_limit' ? '已达到后台核实轮数上限。'
              : stop === 'continuation_budget_stopped' ? '的今日后台核实额度已用完。' : '暂时没有可用的后台模型。'
            messages.push(continuationNotice(tx, loop, row, now, report, stop, true))
            return { messages }
          }
          const runId = `touch_${randomUUID()}`
          const deadline = row.deadline_at ?? continuationDeadline(now, row.max_duration_minutes)
          const changed = db.prepare(`UPDATE loop_continuations SET status = 'running', hops_used = hops_used + 1,
            started_at = COALESCE(started_at, ?), deadline_at = ?, run_id = ?, stage_note = ?, next_run_at = NULL,
            pending_digest = NULL, pending_summary = NULL WHERE loop_id = ? AND status IN ('armed', 'waiting')`)
            .run(iso, deadline, runId, row.stage_note, loop.id).changes
          if (!changed) return { messages }
          insertTouch(db, { id: runId, at: now, loopId: loop.id, moment: null, posture: 'quiet', reasonCodes: ['continuation_running'],
            digest: row.pending_digest, tokens, meta: { continuationRun: 1 } })
          db.prepare(`UPDATE loops SET court = 'me', updated_at = ? WHERE id = ?`).run(iso, loop.id)
          ledgerChanged(tx, 'continuation_running', loop.id)
          return { messages, claim: { loop, row: { ...row, hops_used: row.hops_used + 1, deadline_at: deadline }, runId, tokens, execute } }
        }))
        speak(messages)
        if (claim) {
          const controller = new AbortController()
          activeContinuation = { loopId: claim.loop.id, controller }
          // A close can commit between the claim transaction and the fork.
          const stillClaimed = yield* orDie(store.read((db) => readContinuation(db, claim.loop.id)?.run_id === claim.runId))
          if (!stillClaimed) controller.abort()
          yield* background(Effect.interruptible(runContinuation(claim.loop, claim.row, claim.runId, claim.tokens, now, clock, controller, claim.execute)))
        }
      }))

      const recoverContinuations = (now: Date) => orDie(store.write((tx) => {
        const messages: Message[] = []
        for (const row of tx.db.prepare<[], ContinuationRow>("SELECT * FROM loop_continuations WHERE status = 'running'").all()) {
          const loop = readLoop(tx.db, row.loop_id)!
          if (isLive(loop.state)) {
            messages.push(continuationNotice(tx, loop, row, now, '的后台核实因服务重启中断。', 'continuation_escalated', true))
          } else cancelContinuation(tx.db, loop.id)
        }
        return messages
      })).pipe(Effect.tap((messages) => Effect.sync(() => speak(messages))), Effect.asVoid)

      /**
       * Due probes on the single clock; rest time pauses all but first runs and items that cannot wait until arrival.
       * A soft close is re-read for its 7-day undo window, a merged ref for as long as it lasts: an ordinary `git revert`
       * can land weeks later, and the backoff keeps an unchanged ref cheap.
       */
      const verifyDue = (now = new Date()) => Effect.gen(function* () {
        const { arrivalHour, ...current } = yield* config
        const critical = (row: LoopRow) => row.irreversible === 1 || (row.due_at !== null
          && Date.parse(row.due_at) - row.lead_hours * HOUR < nextArrival(now, row.lane, arrivalHour).getTime())
        const due = yield* orDie(store.read((db) => {
          const existing = db.prepare<[string, string], LoopRow>(`SELECT * FROM loops
          WHERE probe_kind IS NOT NULL AND probe_status IN ('pending', 'ok')
            AND NOT EXISTS (SELECT 1 FROM loop_continuations c WHERE c.loop_id = loops.id AND c.status IN ('running', 'escalated'))
            AND (state IN ('open', 'presumed_done') OR (state = 'soft_closed' AND (closed_at > ? OR probe_kind = 'git_ref')))
            AND (probe_status = 'pending' OR next_verify_at IS NULL OR next_verify_at <= ?)
          ORDER BY next_verify_at, id LIMIT 200`).all(new Date(now.getTime() - UNDO_WINDOW_MS).toISOString(), now.toISOString())
          const legacy = db.prepare<[string], LoopRow & { keys: string }>(`SELECT loops.*,
            (SELECT json_group_array(object_key) FROM loop_objects WHERE loop_id = loops.id) AS keys
            FROM loops WHERE probe_kind IS NULL AND probe_status = 'none' AND state IN ('open', 'presumed_done')
            AND ${sourceProbeEligibleSql} AND ${withoutContinuationSql} AND (next_verify_at IS NULL OR next_verify_at <= ?) ORDER BY next_verify_at, id`).all(now.toISOString())
          const eligible = existing.filter((row) => row.probe_status === 'pending' || !inRestWindow(now, row.lane)
            || critical(row) || continuationManaged(db, row.id) || pendingCompletion(db, row))
          return [...legacy.filter((row) => (!inRestWindow(now, row.lane) || critical(row))
            && inferProbeFromObjectKeys(JSON.parse(row.keys) as string[])), ...eligible]
            .sort((a, b) => (a.next_verify_at ?? '').localeCompare(b.next_verify_at ?? ''))
        }))
        const outcomes: EvidenceOutcome[] = []
        for (const row of due.slice(0, 20)) {
          const checked = yield* verifyBeforeDelivery(row.id, now, current)
          if (checked?.outcome) outcomes.push(checked.outcome)
        }
        return outcomes
      })

      const ingestSignals = (signals: readonly AttentionSignal[], now = new Date()) => Effect.gen(function* () {
        const self = yield* Effect.promise(selfIdentity)
        const silent = silentProbes(yield* config)
        const notices: CourtMoveNotice[] = []
        const evidence = yield* orDie(store.write((tx) => {
          let matched = 0
          let cold = 0
          let unmatchedDirect = 0
          let metadataChanged = false
          const outcomes: EvidenceOutcome[] = []
          const loopsOf = tx.db.prepare<[string], { id: string }>('SELECT loop_id AS id FROM loop_objects WHERE object_key = ?')
          for (const signal of signals) {
            if (signal.probe === 'git_push') continue
            const objectKey = normalizeObjectKey(signal.objectKey)
            const loopIds = objectKey ? loopsOf.all(objectKey).map(({ id }) => id) : []
            if (loopIds.length === 0) {
              if (signal.direct) unmatchedDirect++
              else cold++
              continue
            }
            matched++
            for (const id of loopIds) {
              let before = readLoop(tx.db, id)!
              if (signal.probe === 'sensor_fact' && isLiveLoop(before)) {
                const url = safeHttpUrl(signal.url)
                if (!before.source_url && url) {
                  tx.db.prepare('UPDATE loops SET source_url = ? WHERE id = ?').run(url, id)
                  metadataChanged = true
                }
                const probe = sensorProbeArgs(signal.sourceProbe, objectKey!)
                if (probe && !continuationManaged(tx.db, id) && signal.level >= 2 && signal.verdict !== 'reopened' && bindSourceProbe(tx.db, id, probe, now, silent)) {
                  before = readLoop(tx.db, id)!
                  metadataChanged = true
                }
              }
              const { outcome } = observe(tx.db, before, {
                objectKey: objectKey!, probe: signal.probe, level: signal.level, verdict: signal.verdict,
                actorIsSelf: isSelfActor(signal.actor, self), summary: signal.summary,
                ...(signal.courtHint && signal.probe === 'sensor_fact' ? { court: signal.courtHint } : {}),
                initialMisclassification: signal.initialMisclassification, url: signal.url,
                digest: signal.digest ?? `${signal.verdict}:${signal.summary}`, observedAt: signal.observedAt ?? now.toISOString(),
              }, now, silent, notices)
              const args = probeArgsOf(before)
              const observedMs = Date.parse(signal.observedAt ?? now.toISOString())
              if (signal.probe === 'sensor_fact' && signal.level >= 2 && signal.verdict === 'done' && outcome && args
                && Number.isFinite(observedMs) && (!before.last_verified_at || observedMs >= Date.parse(before.last_verified_at))
                && probeTargetKey(args) === objectKey && ['ok', 'pending'].includes(before.probe_status)) {
                // Keep an equal-clock observation due even when the delivery of that observation was delayed.
                const dueAt = new Date(Math.min(+now, observedMs))
                tx.db.prepare('UPDATE loops SET next_verify_at = ? WHERE id = ?').run(dueAt.toISOString(), id)
              }
              if (outcome?.reason !== 'jit_court_moved') broadcastAutoClose(tx, before, readLoop(tx.db, id))
              if (outcome) outcomes.push(outcome)
            }
          }
          if (outcomes.length > 0 || metadataChanged) ledgerChanged(tx, 'evidence')
          return { matched, cold, unmatchedDirect, outcomes }
        }))
        if (notices.length) yield* background(deliverCourtNotices(notices))
        return evidence satisfies IngestResult
      })

      let messageSeqCursor: number | undefined
      let persistedMessageSeqCursor: number | null | undefined
      let fragmentCursor: number | undefined
      let goodbyeDay: string | null = null

      let lastWrapActive: boolean | null = null

      /**
       * User messages since the durable monotonic `messages.seq` checkpoint touch the loops they name or quote.
       * On a cold start without a persisted cursor, runs a bounded backfill covering outstanding unanswered cards
       * (up to 30 days) or at least 12 hours, and checks today's logical day for a goodbye.
       */
      const syncMessages = (now: Date) => Effect.gen(function* () {
        if (messageSeqCursor === undefined) {
          const state = yield* readState
          persistedMessageSeqCursor = state.messageSeqCursor ?? null
          messageSeqCursor = yield* orDie(store.read((db) => {
            const earlier = goodbyeSince(db, logicalDayBounds(now)[0], now)
            if (earlier) goodbyeDay = logicalDay(new Date(earlier))
            if (persistedMessageSeqCursor !== null) return persistedMessageSeqCursor
            const earliestCard = db.prepare<[string], { at: string | null }>(`SELECT MIN(at) AS at FROM touches
              WHERE shadow = 0 AND posture = 'card' AND reaction IS NULL
                AND json_extract(meta_json, '$.repliedAt') IS NULL AND at >= ?`)
              .get(new Date(now.getTime() - 30 * DAY).toISOString())?.at
            const lookbackMs = Math.max(
              now.getTime() - 30 * DAY,
              Math.min(now.getTime() - 12 * HOUR, earliestCard ? Date.parse(earliestCard) : now.getTime() - 12 * HOUR),
            )
            return db.prepare<[string], { seq: number }>(
              `SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE role = 'user' AND created_at < ?`,
            ).get(new Date(lookbackMs).toISOString())!.seq
          }))
        }
        let cursor = messageSeqCursor!
        for (;;) {
          const batch = yield* orDie(store.write((tx) => touchFromMessagesBatch(tx.db, cursor, now)))
          cursor = batch.cursor
          messageSeqCursor = cursor
          if (batch.goodbyeAt) goodbyeDay = logicalDay(new Date(batch.goodbyeAt))
          if (persistedMessageSeqCursor !== cursor) {
            const state = yield* readState
            yield* writeState({ ...state, messageSeqCursor: cursor })
            persistedMessageSeqCursor = cursor
          }
          if (batch.count < MESSAGE_SCAN_BATCH_SIZE) break
        }
      })

      /** Whether the wrap panel shows: its window or today's goodbye. */
      const wrapActiveAt = (now: Date, current: AttentionConfig) =>
        inWrapWindow(now, current.wrapHour) || goodbyeDay === logicalDay(now)

      /** The panel flips on a clock or a goodbye, not a write, so the flip itself tells the desk to re-read. */
      const noteWrap = (tx: WriteTransaction, now: Date, current: AttentionConfig) => {
        const active = wrapActiveAt(now, current)
        if (lastWrapActive !== null && lastWrapActive !== active) ledgerChanged(tx, 'wrap')
        lastWrapActive = active
      }

      const factWakeups = (db: Connection, now: Date) => {
        const alreadyBooked = db.prepare('SELECT 1 FROM touches WHERE id = ?')
        return latestSensorFacts(db).flatMap(({ row, fact }) => {
          if (fact.state === 'done') return []
          return (['startsAt', 'endsAt', 'dueAt'] as const).flatMap((edge) => {
            const value = fact[edge]
            const age = now.getTime() - Date.parse(value ?? '')
            if (!(age >= 0 && age < 2 * HOUR)) return []
            const id = `patrol_fact_${digestOf([row.source, fact.object, edge, value])}`
            return alreadyBooked.get(id) ? [] : [{ id, fact }]
          })
        }).slice(0, 12)
      }

      /**
       * Proactive Prep (2B): one explicit loop at a time that is about to need the user (due within 36 hours, or
       * eligible now) gets read-only talking points from one tool-less call. Only while the day's total spend is under
       * 70%, inside its own sub-bucket, and only when the provider enforces the reply cap; the bound is booked before the
       * call and settled after, with no refund on failure. At most one attempt per loop and evidence state per day.
       *
       * `clock` is read when the booking is made, not when prep was asked for: a call that waits on the permit or on the
       * provider check across 04:00 books on the new logical day, against the new day's budget.
       */
      const prepDue = (clock: () => Date) => Effect.gen(function* () {
        const booked = yield* locked(reservePrep(clock))
        if (!booked) return null
        const { touchId, target, request, digest } = booked
        // The call itself runs outside the ledger permit, so a foreground turn never waits on it.
        const result = yield* Effect.promise(() => bridge!.phrase!(request, AbortSignal.timeout(30_000)).then(
          ({ text, tokens, ok = true, budgetExhausted }) => ({ text: ok ? cleanPrep(text) : '', tokens, budgetExhausted }),
          () => ({ text: '', tokens: 0 }),
        ))
        if ('budgetExhausted' in result && result.budgetExhausted) {
          yield* orDie(store.write(({ db }) => { db.prepare('DELETE FROM touches WHERE id = ?').run(touchId) }))
          return null
        }
        yield* orDie(store.write((tx) => {
          const ok = result.text.length > 0
          // Reported usage is booked as is, an overrun included; on failure (or unreported usage) the larger of what was
          // reported and the reservation stands: never refunded below the bound, never dropping a reported overrun.
          const tokens = ok && result.tokens > 0 ? result.tokens : Math.max(result.tokens, request.reserve)
          tx.db.prepare('UPDATE touches SET tokens = ?, reason_codes_json = ?, meta_json = ? WHERE id = ?').run(
            Math.round(tokens), JSON.stringify(ok ? ['prep_ready'] : ['prep_failed']),
            JSON.stringify({ title: target.row.title, prep: ok ? { status: 'ready', digest, text: result.text } : { status: 'failed', digest } }), touchId,
          )
          if (ok) ledgerChanged(tx, 'prep', target.row.id)
        }))
        return touchId
      })

      /** Picks the loop and books the bound, under the permit; `null` when nothing qualifies or the budget says no. */
      const reservePrep = (clock: () => Date) => Effect.gen(function* () {
        const current = yield* config
        if (current.prepDailyCap <= 0 || !bridge?.phrase || !bridge.canEnforcePhraseCap) return null
        if (bridge.activeTurns() > 0) return null
        const tried = (db: Connection, loopId: string, now: Date, digest: string) => db.prepare<[string, string, string], { one: number }>(
          `SELECT 1 AS one FROM touches WHERE shadow = 0 AND loop_id = ? AND json_extract(meta_json, '$.prep') IS NOT NULL
            AND (at >= ? OR COALESCE(json_extract(meta_json, '$.prep.digest'), '') = ?) LIMIT 1`).get(loopId, logicalDayBounds(now)[0], digest) !== undefined
        // Sampled once the permit is held, so the wait for it never leaves a stale day behind.
        const picked = clock()
        const facts = yield* orDie(store.read((db) => {
          const spent = spentToday(db, picked)
          if (current.dailyTokenCap <= 0 || spent / current.dailyTokenCap >= PREP_STOP_RATIO) return null
          const prepLeft = current.prepDailyCap - prepSpentToday(db, picked)
          const left = Math.min(prepLeft, current.dailyTokenCap - spent)
          const horizon = picked.getTime() + 36 * HOUR
          const tracked = readTracked(db, picked)
          const byId = new Map(tracked.map((item) => [item.row.id, item]))
          const returned = handoffPool(db, picked).returned.map(({ id }) => byId.get(id)!)
          const target = [...returned, ...tracked].find(({ row, view }) => row.trust === 'explicit' && row.state === 'open' && !continuationManaged(db, row.id)
            && row.court === 'you' && !tried(db, row.id, picked, view.evidenceDigest ?? '')
            && (row.due_at !== null && Date.parse(row.due_at) <= horizon
              || (!row.surface_after || Date.parse(row.surface_after) <= picked.getTime()) && !view.toldAt))
          if (!target) return null
          const subject = { loopId: target.row.id, title: target.row.title, court: target.row.court, dueAt: target.row.due_at }
          const request = prepRequest(subject, prepFacts(db, subject), left)
          return request ? { target, request } : null
        }))
        if (!facts) return null
        if (!(yield* Effect.promise(() => bridge!.canEnforcePhraseCap!().catch(() => false)))) return null
        const { target, request } = facts
        const digest = target.view.evidenceDigest ?? null
        const touchId = yield* orDie(store.write((tx) => {
          // The provider check is async and may have crossed 04:00: the clock is read again here and the bound is
          // re-checked against that day's budgets (both the sub-bucket and the total cap) and that day's one attempt.
          const now = clock()
          const spent = spentToday(tx.db, now)
          if (spent / current.dailyTokenCap >= PREP_STOP_RATIO || spent + request.reserve > current.dailyTokenCap
            || prepSpentToday(tx.db, now) + request.reserve > current.prepDailyCap || tried(tx.db, target.row.id, now, digest ?? '')) return null
          return insertTouch(tx.db, {
            at: now, loopId: target.row.id, moment: null, posture: 'quiet', reasonCodes: ['prep_ready'], digest,
            tokens: request.reserve, meta: { title: target.row.title, prep: { status: 'pending', digest } },
          })
        }))
        return touchId ? { touchId, target, request, digest } : null
      })

      /** New cold-index fragments since the last tick, read locally; the first tick looks back 12 hours. */
      const readFragments = (db: Connection, now: Date) => {
        const after = fragmentCursor ?? db.prepare<[string], { rowid: number }>(
          'SELECT COALESCE(MAX(rowid), 0) AS rowid FROM ambient_fragments WHERE ingested_at < ?',
        ).get(new Date(now.getTime() - 12 * HOUR).toISOString())!.rowid
        const rows = db.prepare<[number], StoredSensorFragment & { rowid: number }>(`SELECT rowid, id, source, thread_id, sender, timestamp, content, content_hash,
          workspace_hint, metadata_json FROM ambient_fragments WHERE rowid > ? ORDER BY rowid LIMIT 500`).all(after)
        fragmentCursor = rows.at(-1)?.rowid ?? after
        return rows.flatMap(fragmentSignals)
      }

      let triageInFlight = false
      // Persisted pending cards from before Slice 1 still use the normal delivery path.
      type PendingJudgeDelivery = Omit<JudgeDelivery, 'ruling'> & {
        ruling: Omit<JudgeDelivery['ruling'], 'verdict'> & { verdict: JudgeDelivery['ruling']['verdict'] | 'notify_normal' }
      }
      const postJudgeCard = (tx: WriteTransaction, delivery: PendingJudgeDelivery, current: AttentionConfig, now: Date, postedMessages: Message[]) => {
        const { loopId, unit, ruling } = delivery
        const row = readLoop(tx.db, loopId)
        if (!row || continuationManaged(tx.db, row.id) || row.state !== 'open' || row.court !== 'you' || row.surface_after && Date.parse(row.surface_after) > now.getTime()
          || judgeSourceMuted(quietSources(tx.db, now), unit)) return false
        if (tx.db.prepare('SELECT 1 FROM touches WHERE loop_id = ? AND posture = ? AND digest = ?').get(loopId, 'card', unit.digest)) return true
        const urgent = ruling.verdict === 'notify_urgent'
        if (urgent && !urgentAllowed(tx.db, unit.digest, now)) return false
        const muted = current.mutedUntil !== null && Date.parse(current.mutedUntil) > now.getTime()
        if (!urgent && (muted || (bridge?.activeTurns() ?? 0) > 0 || isTypingRecently(tx.db, now))) return false
        const touchId = `judge_card_${unit.unitId}`
        const options: AttentionCardOption[] = urgent
          ? [{ id: 'done', label: '已完成', action: 'done', replyText: null },
            { id: 'not_urgent', label: '这不急', action: 'not_urgent', replyText: null },
            { id: 'defer', label: '稍后再说', action: 'defer', replyText: null }]
          : [{ id: 'done', label: '已完成', action: 'done', replyText: null },
            { id: 'defer', label: '稍后再说', action: 'defer', replyText: null },
            { id: 'drop', label: '不再跟进', action: 'drop', replyText: null }]
        const moment = urgent ? 'fire' : 'shift'
        const ref: AttentionCardRef = { kind: 'attention_card', touchId, loopId: loopId as LoopId, moment,
          options, receipt: null, calmCount: 0, chained: false }
        const text = ruling.say?.trim() || unit.quote || rawQuote(unit.senders.join('、'), unit.source, unit.content)
        const posted = postAssistantMessage(tx, null, text, [ref], { quiet: !urgent })
        insertTouch(tx.db, { id: touchId, at: now, loopId, moment, posture: 'card', reasonCodes: [],
          candidates: [], digest: unit.digest, renderedBy: ruling.say ? 'llm' : 'draft',
          meta: { title: row.title, messageId: posted.id, options, surface: 'main', quota: 0,
            ...(urgent ? { urgentDigest: unit.digest } : {}), judgeRuling: ruling } })
        tx.db.prepare('UPDATE loops SET told_digest = ?, updated_at = ? WHERE id = ?').run(unit.digest, now.toISOString(), loopId)
        postedMessages.push(posted)
        return true
      }
      const readyForChain = (db: Connection, now: Date, exclude?: string) => {
        const blocked = quietSources(db, now)
        const keys = objectKeysByLoop(db)
        return readTracked(db, now).filter(({ row, view }) => row.id !== exclude && row.state === 'open' && !continuationManaged(db, row.id)
          && row.court === 'you' && (!row.surface_after || Date.parse(row.surface_after) <= now.getTime())
          && !view.toldUnanswered
          && !blocked.has(row.source_key?.toLowerCase() ?? '') && !(keys.get(row.id) ?? []).some((key) => blocked.has(key)))
          .sort((a, b) => waitingSince(a.view).localeCompare(waitingSince(b.view)) || a.row.id.localeCompare(b.row.id))
      }
      const postCommittedCard = (tx: WriteTransaction, item: Tracked, tier: number, now: Date, current: AttentionConfig, line?: HandoffRender) => {
        const { row, view } = item
        const chained = tier > 1
        const moment = chained ? 'arrival' : 'fire'
        const touchId = `touch_${randomUUID()}`
        const subject = subjectOf(item)
        const choices = cardOptions(subject, tier, nextArrival(now, row.lane, current.arrivalHour), now, row.lane)
        const previousCard = tx.db.prepare<[], { at: string | null }>("SELECT MAX(at) AS at FROM touches WHERE shadow = 0 AND posture = 'card'").get()!.at
        const since = previousCard ?? new Date(now.getTime() - DAY).toISOString()
        const closedTitles = tx.db.prepare<[string], { title: string }>(
          "SELECT title FROM loops WHERE state = 'soft_closed' AND closed_by = 'evidence' AND closed_at > ? ORDER BY closed_at, id",
        ).all(since).map(({ title }) => title)
        const prep = prepsByLoop(tx.db).get(row.id)?.text
        const ref: AttentionCardRef = { kind: 'attention_card', touchId, loopId: row.id as LoopId, moment, options: choices,
          receipt: receiptLine(closedTitles), calmCount: 0, chained, ...(prep ? { prep } : {}) }
        const text = line?.text ?? (row.ask_line || (tier === 0 ? row.evidence_summary : null) || row.title)
        const posted = postAssistantMessage(tx, null, text, [ref], { quiet: chained })
        const digest = view.evidenceDigest ?? row.ask_digest
        const reason: ReasonCode = tier === 0 ? 'tier0_fulfillment' : tier === 1 ? 'tier1_deadline' : 'on_demand'
        insertTouch(tx.db, { id: touchId, at: now, loopId: row.id, moment, posture: 'card', reasonCodes: [reason],
          digest, renderedBy: line?.renderedBy ?? 'draft', meta: { ...line?.meta, title: row.title, messageId: posted.id, options: choices, surface: 'main', quota: 0,
            ...(tier === 1 ? { deadline: row.due_at } : {}) } })
        tx.db.prepare('UPDATE loops SET told_digest = ?, updated_at = ? WHERE id = ?').run(digest, now.toISOString(), row.id)
        if (tier === 0) tx.db.prepare("UPDATE loops SET state = 'soft_closed', closed_by = 'evidence', closed_at = ?, close_note = ? WHERE id = ?")
          .run(now.toISOString(), `结果已告诉你：「${row.title}」`, row.id)
        ledgerChanged(tx, 'card', row.id)
        return { touchId, posted }
      }
      const deliverCommitments = (now: Date, current: AttentionConfig) => Effect.gen(function* () {
        if ((bridge?.activeTurns() ?? 0) > 0) return []
        const pick = (db: Connection) => {
          const deadlineDelivered = db.prepare(`SELECT 1 FROM touches WHERE loop_id = ? AND shadow = 0 AND posture = 'card'
            AND EXISTS (SELECT 1 FROM json_each(reason_codes_json) WHERE value = 'tier1_deadline')
            AND (json_extract(meta_json, '$.deadline') = ? OR json_extract(meta_json, '$.deadline') IS NULL AND at >= ?) LIMIT 1`)
          return readTracked(db, now).flatMap((item) => {
            const { row, view } = item
            if (row.state !== 'open' || continuationManaged(db, row.id)) return []
            const lastTold = Date.parse(view.toldAt ?? '') || 0
            if (view.fulfillment && view.resultAt && Date.parse(view.resultAt) > lastTold
              && Date.parse(view.resultAt) > (Date.parse(view.lastTouchedAt ?? '') || 0)) return [{ item, tier: 0, lead: 0 }]
            const lead = row.due_at ? Date.parse(row.due_at) - row.lead_hours * HOUR : Infinity
            if (row.irreversible !== 1 || !Number.isFinite(lead) || lead > now.getTime()
              || deadlineDelivered.get(row.id, row.due_at, new Date(lead).toISOString())) return []
            return [{ item, tier: 1, lead }]
          }).sort((a, b) => a.tier - b.tier || a.lead - b.lead)[0]
        }
        const selected = yield* orDie(store.read(pick))
        if (!selected) return []
        const checked = yield* verifyBeforeDelivery(selected.item.row.id, now, current)
        if (!checked || checked.state !== 'open' || checked.court !== selected.item.row.court || checked.done && selected.tier !== 0) return []
        const line = yield* express(checked.facts, 'commitment')
        const card = yield* orDie(store.write((tx) => {
          if (activeTurns() > 0) return null
          const target = pick(tx.db)
          return target?.item.row.id === selected.item.row.id && target.tier === selected.tier
            && deliveryUnchanged(tx.db, target.item.row.id, checked)
            ? postCommittedCard(tx, target.item, target.tier, now, current, line) : null
        }))
        if (!card) return []
        speak([card.posted])
        return [card.touchId]
      })
      const primaryJudge = async (batch: FrozenBatch, current: AttentionConfig, signal: AbortSignal, feedback: string, worldFacts: string) => {
        const currentBridge = bridge
        if (!currentBridge?.judge) return undefined
        const classifier = await currentBridge.classifier?.().catch((error: unknown): ClassifyCase =>
          async () => ({ text: '', tokens: 0, ok: false, reason: String(error) }))
        return classifier
          ? classifyBatch(batch, classifier, currentBridge.fallbackJudge ?? currentBridge.judge, currentBridge.phrase, current, signal, feedback, worldFacts)
          : judgeBatch(batch, currentBridge.judge, current, signal, feedback, worldFacts)
      }
      const patrolDue = (clock: () => Date) => Effect.gen(function* () {
        const now = clock()
        const current = yield* config
        const call = bridge?.patrol
        if (!call || (bridge?.activeTurns() ?? 0) > 0) return null
        const muted = current.mutedUntil !== null && Date.parse(current.mutedUntil) > now.getTime()
        if (muted) return null
        const slot = patrolSlot(now, current.arrivalHour, current.wrapHour)
        const booking = yield* orDie(store.write(({ db }) => {
          if (isTypingRecently(db, now)) return null
          const edges = factWakeups(db, now)
          const slotId = slot ? `patrol_${slot.day}_${slot.name}` : null
          const seen = db.prepare('SELECT 1 FROM touches WHERE id = ?')
          const dueSlot = slotId && !seen.get(slotId) ? slotId : undefined
          const worldFacts = listActiveWorldFacts(db, now)
          const deadlines = worldFacts.filter(({ deadlineAt }) => deadlineAt && Date.parse(deadlineAt) > now.getTime()
            && Date.parse(deadlineAt) <= now.getTime() + 2 * HOUR)
          if (!dueSlot && !edges.length && !deadlines.length) return null
          const blocked = quietSources(db, now)
          const keys = objectKeysByLoop(db)
          const deadlineEdges = new Map<string, { factId: string; at: string; loopIds: string[] }>()
          const candidates = readTracked(db, now).filter(({ row }) => row.state === 'open' && isFocusLoop(row) && !continuationManaged(db, row.id)
            && !blocked.has(row.source_key?.toLowerCase() ?? '') && !(keys.get(row.id) ?? []).some((key) => blocked.has(key)))
            .map(({ row, view }) => {
              const snoozed = !!row.surface_after && Date.parse(row.surface_after) > now.getTime()
              const related = snoozed ? [] : deadlines.filter((fact) => matchesWorldFactScope(fact, row.lane, [row.title, row.project_key ?? '', ...(keys.get(row.id) ?? [])]))
              for (const fact of related) {
                const edge = `patrol_world_${digestOf([fact.id, fact.deadlineAt])}`
                if (seen.get(edge)) continue
                const pending = deadlineEdges.get(edge) ?? { factId: fact.id, at: fact.deadlineAt!, loopIds: [] }
                pending.loopIds.push(row.id)
                deadlineEdges.set(edge, pending)
              }
              const worldDeadlineAt = related[0]?.deadlineAt ?? undefined
              const since = waitingSince(view)
              return { since, id: row.id, title: row.title, court: row.court, evidence: row.evidence_summary,
                waitingHours: Math.max(0, Math.floor((now.getTime() - Date.parse(since)) / HOUR)),
                toldHoursAgo: view.toldAt ? Math.max(0, Math.floor((now.getTime() - Date.parse(view.toldAt)) / HOUR)) : null,
                deadlineHours: row.due_at ? Math.ceil((Date.parse(row.due_at) - now.getTime()) / HOUR) : null,
                ...(worldDeadlineAt ? { worldDeadlineAt } : {}), snoozed }
            }).sort((a, b) => Number(!a.worldDeadlineAt) - Number(!b.worldDeadlineAt)
              || (a.worldDeadlineAt ?? '').localeCompare(b.worldDeadlineAt ?? '') || a.since.localeCompare(b.since))
            .slice(0, 40).map(({ since: _since, ...candidate }) => candidate)
          const [deadlineEdge, worldDeadline] = [...deadlineEdges].sort((a, b) => a[1].at.localeCompare(b[1].at))[0] ?? []
          const id = deadlineEdge ?? dueSlot ?? edges[0]?.id
          if (!id) return null
          if (!candidates.some((candidate) => !candidate.snoozed)) return null
          const rules = db.prepare<[], { sentence: string }>('SELECT sentence FROM habits WHERE pinned = 1 ORDER BY updated_at DESC LIMIT 20')
            .all().map(({ sentence }) => sentence).join('\n')
          for (const key of new Set([id, ...(dueSlot ? [dueSlot] : []), ...edges.map((edge) => edge.id)])) {
            insertTouch(db, { id: key, at: now, loopId: null, moment: null, posture: 'quiet', reasonCodes: [],
              meta: { patrol: slot?.name, ...(key === deadlineEdge && { worldDeadline }) } })
          }
          const fallback = worldDeadline && candidates.find(({ id, court }) => court === 'you' && worldDeadline.loopIds.includes(id))
          return { id, candidates, rules, fallback, worldDeadline,
            facts: [...new Set(edges.map((edge) => edge.fact))], worldFacts: renderWorldFactsPrompt(worldFacts) }
        }))
        if (!booking) return null
        const modelRuling = yield* Effect.promise((signal) =>
          judgePatrol(call, booking.candidates, booking.facts, current.interruptLevel, booking.rules, now, signal, booking.worldFacts).catch(() => null))
        const fallback = !modelRuling && booking.fallback && booking.worldDeadline
        const ruling = modelRuling ?? (fallback && booking.fallback ? { loopId: booking.fallback.id, reason: '关联硬死线临近' } : null)
        if (!ruling) return null
        const worldDeadlineAt = fallback ? fallback.at : booking.candidates.find(({ id }) => id === ruling.loopId)?.worldDeadlineAt
        const original = booking.candidates.find(({ id }) => id === ruling.loopId)
        const checked = yield* verifyBeforeDelivery(ruling.loopId, clock(), current)
        if (!original || !checked || checked.done || checked.state !== 'open' || checked.court !== original.court) return null
        // Booked patrol / hard-deadline deliveries are outside the phrase model's SKIP veto.
        const line = yield* express({
          ...checked.facts,
          allowSkip: false,
          ...(worldDeadlineAt && { summary: `${checked.facts.summary ? `${checked.facts.summary}；` : ''}关联死线为 ${localWorldDeadline(worldDeadlineAt)}` }),
        }, 'arrival')
        const latestConfig = yield* config
        const delivery = yield* locked(orDie(store.write((tx) => {
          const now = clock()
          const row = readLoop(tx.db, ruling.loopId)
          const blocked = quietSources(tx.db, now)
          const keys = objectKeysByLoop(tx.db).get(ruling.loopId) ?? []
          if (!row || !deliveryUnchanged(tx.db, row.id, checked) || row.state !== 'open' || !isFocusLoop(row) || fallback && row.court !== 'you'
            || row.surface_after && Date.parse(row.surface_after) > now.getTime()
            || blocked.has(row.source_key?.toLowerCase() ?? '') || keys.some((key) => blocked.has(key))
            || latestConfig.mutedUntil && Date.parse(latestConfig.mutedUntil) > now.getTime()) return null
          const digest = tx.db.prepare<[string], { digest: string }>(
            'SELECT digest FROM evidence WHERE loop_id = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1',
          ).get(row.id)?.digest ?? row.ask_digest
          // Avoid back-to-back notices without suppressing later patrols for the same evidence.
          if (!worldDeadlineAt && digest && tx.db.prepare(`SELECT 1 FROM touches WHERE loop_id = ? AND digest = ?
            AND shadow = 0 AND at > ? AND at <= ? AND json_extract(meta_json, '$.handoff') IS 1 LIMIT 1`)
            .get(row.id, digest, new Date(+now - STALE_RETURN_COOLDOWN_MS).toISOString(), now.toISOString())) return null
          if (worldDeadlineAt && (Date.parse(worldDeadlineAt) <= now.getTime() || !listActiveWorldFacts(tx.db, now)
            .some((fact) => (!fallback || fact.id === fallback.factId) && fact.deadlineAt === worldDeadlineAt
              && matchesWorldFactScope(fact, row.lane, [row.title, row.project_key ?? '', ...keys])))) return null
          const text = line.text
          const touchId = `${booking.id}_result`
          let message: Message | undefined
          if ((bridge?.activeTurns() ?? 0) > 0 || isTypingRecently(tx.db, now)) {
            insertTouch(tx.db, { id: touchId, at: now, loopId: row.id, moment: null, posture: 'tray',
              reasonCodes: [], renderedBy: line.renderedBy, meta: { ...line.meta, title: text, patrol: slot?.name, judgeRuling: ruling } })
          } else {
            const ref: AttentionCardRef = { kind: 'attention_card', touchId, loopId: row.id as LoopId, moment: 'arrival',
              options: [{ id: 'done', label: '已完成', action: 'done', replyText: null },
                { id: 'defer', label: '稍后再说', action: 'defer', replyText: null }], receipt: null, calmCount: 0, chained: false }
            message = postAssistantMessage(tx, null, text, [ref], { quiet: true })
            insertTouch(tx.db, { id: touchId, at: now, loopId: row.id, moment: 'arrival', posture: 'card', reasonCodes: [], digest,
              renderedBy: line.renderedBy,
              meta: { ...line.meta, title: row.title, messageId: message.id, options: ref.options, surface: 'main', patrol: slot?.name, judgeRuling: ruling } })
            tx.db.prepare('UPDATE loops SET told_digest = ? WHERE id = ?').run(digest, row.id)
          }
          ledgerChanged(tx, 'patrol', row.id)
          return { touchId, message }
        })).pipe(Effect.tap((delivery) => Effect.sync(() => {
          if (delivery?.message) unspoken.push(delivery.message)
        }))))
        return delivery?.touchId ?? null
      })
      const triageDue = (clock: () => Date) => Effect.suspend(() => {
        if (triageInFlight) return Effect.void
        triageInFlight = true
        return Effect.gen(function* () {
          const self = yield* Effect.promise(selfIdentity)
          const batch = yield* locked(migrateFocus(clock()).pipe(
            Effect.andThen(orDie(store.write((tx) => freezeJudgeBatch(tx.db, clock(), self)))),
          ))
          if (!batch) return
          if (batch.units.length === 0) {
            yield* locked(orDie(store.write(({ db }) => applyJudgeBatch(db, batch, [], clock(), () => false))))
            return
          }
          const current = yield* config
          const now = clock()
          const worldFacts = yield* worldFactsPrompt(now)
          const status = yield* orDie(store.read((db) => judgeStatus(db, now)))
          let budgetExhausted = status.costTodayUsd >= (current.judgeDailyCostCapUsd ?? 1)
          const state = yield* orDie(store.read(judgeState))
          const currentBatch = (db: Connection) => {
            const latest = judgeState(db)
            return latest.cursor === batch.prevCursor && latest.resetAt === state.resetAt
          }
          const updateFault = (update: (db: Connection) => void) => orDie(store.write(({ db }) => {
            if (currentBatch(db)) update(db)
          }))
          const feedback = yield* orDie(store.read((db) => db.prepare<[], { sentence: string }>(
            "SELECT sentence FROM habits WHERE pinned = 1 OR key LIKE 'urgency:%' ORDER BY updated_at DESC LIMIT 20",
          ).all().map(({ sentence }) => sentence).join('\n')))
          let result: Awaited<ReturnType<typeof judgeBatch>> | undefined
          const probeDue = !state.lastProbeAt || now.getTime() - Date.parse(state.lastProbeAt) >= 5 * 60_000
          if (!budgetExhausted && (state.state !== 'paused' || probeDue)) {
            const call = bridge?.judge
            const usePrimary = state.state === 'normal' || state.state === 'draining' || probeDue
            if (usePrimary) {
              yield* updateFault((db) => saveJudgeState(db, { ...judgeState(db), lastProbeAt: now.toISOString() }, now))
              if (call) result = yield* Effect.promise((signal) => primaryJudge(batch, current,
                signal, feedback, worldFacts))
              if (result?.budgetExhausted) budgetExhausted = true
              else if (!result || result.failed) yield* updateFault((db) =>
                setJudgeFault(db, clock(), 'primary_failed', result?.reason ?? '决策模型不可用'))
              else {
                const degraded = result.results.find((usage) => usage.degraded)
                if (degraded) yield* updateFault((db) => markJudgeDegraded(db, clock(), degraded.reason ?? '秘书模型'))
                else yield* updateFault((db) => setJudgeFault(db, clock(), 'recovered', ''))
              }
            }
            const after = yield* orDie(store.read(judgeState))
            if (!budgetExhausted && (!result || result.failed) && (after.state === 'degraded' || after.failures >= 2) && bridge?.fallbackJudge) {
              result = yield* Effect.promise((signal) => judgeBatch(batch, bridge!.fallbackJudge!, current,
                signal, feedback, worldFacts))
              if (result.budgetExhausted) budgetExhausted = true
              else if (result.failed) yield* updateFault((db) =>
                setJudgeFault(db, clock(), 'fallback_failed', result?.reason ?? '备用模型不可用'))
              else if (after.state === 'paused') yield* updateFault((db) => {
                saveJudgeState(db, { ...judgeState(db), state: 'draining', pausedAt: null }, clock())
              })
            }
            if (!bridge?.judge) yield* updateFault((db) => setJudgeFault(db, clock(), 'fallback_failed', '决策模型未连接'))
          }
          const latest = yield* orDie(store.read(judgeState))
          const bounded = budgetExhausted || latest.state === 'paused' && latest.pausedAt !== null
            && clock().getTime() - Date.parse(latest.pausedAt) >= 10 * 60_000
          if ((!result || result.failed) && !bounded) return
          yield* locked(orDie(store.write((tx) => {
            const postedMessages: Message[] = []
            if (!currentBatch(tx.db)) return postedMessages
            const appliedAt = clock()
            applyJudgeBatch(tx.db, batch, result?.rulings ?? [], appliedAt,
              (delivery) => postJudgeCard(tx, delivery, current, appliedAt, postedMessages), bounded,
              (quote) => postedMessages.push(postAssistantMessage(tx, null, quote, [], { quiet: true })), silentProbes(current))
            postWorldFactNotices(tx, appliedAt)
            if (budgetExhausted) setJudgeFault(tx.db, appliedAt, 'budget', '今日决策预算已用尽')
            ledgerChanged(tx, 'sensor')
            return postedMessages
          })).pipe(Effect.tap((postedMessages) => Effect.sync(() => publishJudgeMessages(postedMessages)))))
        }).pipe(Effect.ensuring(Effect.sync(() => { triageInFlight = false })))
      })

      /**
       * The clock is read when the tick runs, not when the effect is built, so a reused `tick()` never freezes time; prep
       * reads it again when it books. The ticker skips model work here and runs it beside the cadence.
       */
      const tick: AttentionServiceShape['tick'] = (at, tickOptions) => Effect.suspend(() => {
        const sampleNow = tickOptions?.clock ?? (at ? () => at : liveClock)
        const decideTick = Effect.suspend(() => tickAt(at ?? sampleNow(), sampleNow))
        const cadence = tickOptions?.triage === false ? decideTick : triageDue(sampleNow).pipe(Effect.andThen(decideTick))
        if (tickOptions?.patrol === false) return cadence
        return cadence.pipe(Effect.flatMap((result) => patrolDue(sampleNow).pipe(Effect.map((id) =>
          id ? { ...result, moments: [...result.moments, 'arrival' as const], touchIds: [...result.touchIds, id] } : result))))
      }).pipe(
        Effect.tap(() => (tickOptions?.prep !== false
          ? Effect.suspend(() => prepDue(tickOptions?.clock ?? (at ? () => at : liveClock))) : Effect.void)),
      )
      const tickAt = (now: Date, sampleNow: () => Date) => Effect.gen(function* () {
        const current = yield* config
        const { awayThresholdMs } = yield* backgroundLimits
        const fragments = yield* locked(Effect.gen(function* () {
          yield* migrateFocus(now)
          const postedMessages = yield* orDie(store.write((tx) => {
            if (maintainWorldFacts(tx.db, now)) ledgerChanged(tx, 'facts_expired')
            postWorldFactNotices(tx, now)
            const postedMessages: Message[] = []
            const pending = tx.db.prepare<[], { id: string; loop_id: string; meta_json: string }>(`SELECT id, loop_id, meta_json FROM touches
              WHERE json_extract(meta_json, '$.judgePending') = 1 ORDER BY at, rowid`).all()
            for (const touch of pending) {
              const meta = JSON.parse(touch.meta_json) as Pick<PendingJudgeDelivery, 'unit' | 'ruling'>
              const loop = readLoop(tx.db, touch.loop_id)
              const age = now.getTime() - Date.parse(meta.unit.latestTimestamp)
              if (!loop || loop.state !== 'open' || loop.court !== 'you' || age > 2 * HOUR || loop.ask_digest !== meta.unit.digest
                || meta.ruling.verdict !== 'notify_normal' && (meta.ruling.verdict !== 'notify_urgent' || age > 15 * 60_000)) {
                tx.db.prepare("UPDATE touches SET meta_json = json_set(meta_json, '$.judgePending', 0) WHERE id = ?").run(touch.id)
                continue
              }
              if (postJudgeCard(tx, { loopId: touch.loop_id, ...meta }, current, now, postedMessages)) {
                tx.db.prepare("UPDATE touches SET posture = 'quiet', meta_json = json_set(meta_json, '$.judgePending', 0) WHERE id = ?").run(touch.id)
                ledgerChanged(tx, 'sensor', touch.loop_id)
              }
            }
            return postedMessages
          }))
          publishJudgeMessages(postedMessages)
          yield* settleInterruptedScan(now)
          yield* syncMessages(now)
          return yield* orDie(store.write((tx) => {
            noteWrap(tx, now, current)
            return readFragments(tx.db, now)
          }))
        }))
        const ingested = fragments.length > 0 ? yield* ingestSignals(fragments, now) : null
        const { delivery: fallback, outcome } = yield* staleReturn(sampleNow, current, awayThresholdMs)
        if (fallback) {
          speak([fallback.message])
          // This timeline item is quiet, so the browser will not also announce it.
          void Promise.resolve().then(() => (options.notifyDesktop ?? notifyDesktop)({
            title: '大喵 · 跟进一件事', body: fallback.message.content,
          })).catch(() => {})
        }
        const outcomes = [...(ingested?.outcomes ?? []), ...(outcome ? [outcome] : []), ...yield* verifyDue(now)]
        yield* continuationDue(sampleNow(), sampleNow)
        const touchIds = yield* deliverCommitments(now, current)
        yield* locked(syncMessages(now))
        yield* locked(project(now))
        return { verified: outcomes.length, outcomes, moments: touchIds.length ? ['fire' as const] : [],
          touchIds: fallback ? [...touchIds, fallback.touchId] : touchIds }
      })

      const withLedger = <Result, Failure>(effect: (at: Date) => Effect.Effect<Result, Failure>, now: Date) => locked(
        migrateFocus(now).pipe(Effect.andThen(effect(now)), Effect.tap(() => project(now))),
      )

      const capture = (input: CaptureLoopInput, now: Date, guard?: (db: Connection) => void) => Effect.gen(function* () {
        if (guard) yield* store.read(guard).pipe(domainErrors)
        // A probe that already reads done at birth closes under the same silent scope as any later read.
        const silent = silentProbes(yield* config)
        const existing = input.loopId ? yield* orDie(store.read((db) => findLoop(db, input.loopId!))) : undefined
        if (input.loopId && (!existing || !isLive(existing.state))) {
          return yield* Effect.fail(new NotFoundError({ message: `未找到跟进中的事项 ${input.loopId}` }))
        }
        const managed = existing && (yield* orDie(store.read((db) => continuationManaged(db, existing.id))))
        const existingArgs = existing ? probeArgsOf(existing) : null
        if (input.continuation && !input.probe && !existingArgs) {
          return yield* Effect.fail(new ValidationError({ message: '续跑需要先绑定一个可用的只读探针。' }))
        }
        const objectKeys = [...new Set((input.objects ?? []).map(normalizeObjectKey).filter((key): key is string => key !== null))]
        // Dry run at birth: a probe that cannot run now never gets the authority to close the loop.
        // A git_ref pin is only ever the probe's own reading, never something a caller hands in.
        const binding = input.probe ?? (input.continuation && existingArgs ? { kind: existingArgs.kind, args: { ...existingArgs } } : undefined)
        const dry = binding
          ? yield* Effect.promise((signal) => input.continuation || managed ? checkContinuationProbe(binding, now, signal)
            : probeDeps(now, signal).then((deps) => dryRunProbe(binding.kind, withoutPin(binding.args), deps)))
          : null
        if ((input.continuation || managed) && dry && !dry.ok) {
          return yield* Effect.fail(new ValidationError({ message: `续跑探针试跑失败：${dry.reason}` }))
        }
        return yield* store.write((tx) => {
          guard?.(tx.db)
          if (existing && (input.continuation || input.probe) && readContinuation(tx.db, existing.id)?.status === 'running') {
            throw new ConflictError({ message: '正在后台核实，请在本轮交卷后调整探针或续跑设置。' })
          }
          const iso = now.toISOString()
          const id = existing?.id ?? `loop_${randomUUID()}`
          const keys = [...new Set([...objectKeys, ...(dry?.ok ? [probeTargetKey(dry.args)] : [])])].sort()
          const lane: LoopLane = input.lane ?? existing?.lane ?? (keys.some((key) => /^(?:gh|jira|repo|branch|git):/.test(key)) ? 'work' : 'any')
          const options = input.options ? JSON.stringify(input.options) : existing?.options_json ?? '[]'
          const probe = dry?.ok ? { kind: dry.args.kind, json: JSON.stringify(pinnedArgs(dry.args, dry.observation.pin)), closeBy: 'evidence' as const }
            : dry ? { kind: null, json: '{}', closeBy: 'you' as const } : null
          if (!existing) {
            tx.db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, probe_kind, probe_args_json, probe_status, lane, project_key,
              trust, engaged_at, fulfillment, blocking, state, due_at, irreversible, ask_line, options_json, next_verify_at, last_verified_at,
              created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'explicit', ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
              id, `focus:${nextFocusRef(tx.db)}`, input.title, input.court ?? 'you', probe?.closeBy ?? 'you', probe?.kind ?? null,
              probe?.json ?? '{}', probe?.kind ? 'ok' : 'none', lane, projectOf(keys), iso, input.fulfillment ? 1 : 0, input.blocking ? 1 : 0,
              input.dueAt ? new Date(input.dueAt).toISOString() : null, input.irreversible ? 1 : 0, input.askLine ?? null, options,
              probe?.kind ? new Date(now.getTime() + MIN_VERIFY_MS).toISOString() : null, probe?.kind ? iso : null, iso, iso,
            )
          } else {
            tx.db.prepare(`UPDATE loops SET title = ?, court = ?, lane = ?, fulfillment = ?, blocking = ?, irreversible = ?, due_at = ?,
              ask_line = ?, options_json = ?, project_key = COALESCE(?, project_key), engaged_at = COALESCE(engaged_at, ?), updated_at = ? WHERE id = ?`).run(
              input.title, input.court ?? existing.court, lane, input.fulfillment === undefined ? existing.fulfillment : input.fulfillment ? 1 : 0,
              input.blocking === undefined ? existing.blocking : input.blocking ? 1 : 0,
              input.irreversible === undefined ? existing.irreversible : input.irreversible ? 1 : 0,
              input.dueAt === undefined ? existing.due_at : input.dueAt === null ? null : new Date(input.dueAt).toISOString(),
              input.askLine ?? existing.ask_line, options, projectOf(keys), iso, iso, id,
            )
            if (probe) {
              tx.db.prepare(`UPDATE loops SET close_by = ?, probe_kind = ?, probe_args_json = ?, probe_status = ?, probe_failures = 0,
                unchanged_runs = 0, next_verify_at = ?, last_verified_at = ? WHERE id = ?`).run(probe.closeBy, probe.kind, probe.json,
                probe.kind ? 'ok' : 'none', probe.kind ? new Date(now.getTime() + MIN_VERIFY_MS).toISOString() : null, probe.kind ? iso : null, id)
            }
          }
          if (input.continuation) {
            armContinuation(tx.db, id, input.continuation)
            tx.db.prepare("UPDATE loops SET court = 'me', state = 'open' WHERE id = ?").run(id)
          } else if (managed && probe) {
            tx.db.prepare('UPDATE loop_continuations SET pending_digest = NULL, pending_summary = NULL WHERE loop_id = ?').run(id)
          }
          const link = tx.db.prepare('INSERT OR IGNORE INTO loop_objects (loop_id, object_key) VALUES (?, ?)')
          for (const key of keys) link.run(id, key)
          if (dry?.ok) {
            const before = readLoop(tx.db, id)!
            const url = safeHttpUrl(dry.observation.url)
            if (url) tx.db.prepare('UPDATE loops SET source_url = ? WHERE id = ?').run(url, id)
            const { outcome } = observe(tx.db, before, dry.observation, now, silent)
            if (outcome?.reason !== 'jit_court_moved') broadcastAutoClose(tx, before, readLoop(tx.db, id))
          }
          const captured = readLoop(tx.db, id)!
          const entityKeys = keys.filter(isEntityObjectKey)
          if (captured.state === 'open' && captured.trust === 'explicit' && entityKeys.length > 0) {
            const duplicates = tx.db.prepare<[string, string], { id: string; sourceUrl: string | null }>(`SELECT DISTINCT loops.id, loops.source_url AS sourceUrl
              FROM loops JOIN loop_objects ON loop_objects.loop_id = loops.id
              WHERE loops.id <> ? AND loops.state = 'open' AND loops.trust = 'inferred' AND loops.source_key LIKE 'sensor:%' AND loops.engaged_at IS NULL
                AND loop_objects.object_key IN (SELECT value FROM json_each(?))
              ORDER BY loops.updated_at DESC, loops.id`).all(id, JSON.stringify(entityKeys))
            if (duplicates.length > 0) {
              const retire = tx.db.prepare(`UPDATE loops SET state = 'dropped', closed_by = 'you', closed_at = ?,
                close_note = ?, next_verify_at = NULL, updated_at = ? WHERE id = ?`)
              const closeNote = `已由「${compactInboundText(input.title, 80) || id}」接管`
              let inheritedUrl: string | null = null
              for (const duplicate of duplicates) {
                retire.run(iso, closeNote, iso, duplicate.id)
                if (!inheritedUrl) inheritedUrl = safeHttpUrl(duplicate.sourceUrl)
              }
              if (inheritedUrl) tx.db.prepare('UPDATE loops SET source_url = COALESCE(source_url, ?) WHERE id = ?').run(inheritedUrl, id)
            }
          }
          if (dry && !dry.ok) insertTouch(tx.db, { at: now, loopId: id, moment: null, posture: 'quiet', reasonCodes: ['probe_dry_run_failed'] })
          // The draft is written against the evidence as it stands now; new evidence retires it.
          const digest = tx.db.prepare<[string], { digest: string }>('SELECT digest FROM evidence WHERE loop_id = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1').get(id)?.digest ?? null
          tx.db.prepare('UPDATE loops SET ask_digest = ? WHERE id = ?').run(input.askLine || existing?.ask_line ? digest : null, id)
          const row = readLoop(tx.db, id)!
          const summary = dry?.ok ? dry.observation.summary : null
          const echo = row.state === 'soft_closed' ? `${row.title}（查到已完成，已自动标为已完成）`
            : dry && !dry.ok ? `${row.title}（暂无法自动核实，之后由你确认）`
              : summary ? `${row.title}（当前：${summary}）` : row.title
          ledgerChanged(tx, existing ? 'updated' : 'captured', id)
          return {
            loop: contractOf(tx.db, id), created: !existing, ref: focusIdOf(row.source_key), echo,
            probe: { status: dry === null ? 'none' as const : dry.ok ? 'ok' as const : 'failed' as const, summary: dry?.ok ? summary : dry ? dry.reason : null },
          }
        }).pipe(domainErrors)
      })

      const updateLoop = (loopId: string, input: UpdateAttentionLoopInput, now: Date) => Effect.gen(function* () {
        const { arrivalHour } = yield* config
        return yield* store.write((tx) => {
          const row = findLoop(tx.db, loopId)
          if (!row) throw new NotFoundError({ message: `未找到这条待办 ${loopId}` })
          if (input.from === 'candidate' && !isDeskCandidate(row)) {
            if (input.action === 'claim' && row.state === 'open' && row.trust === 'explicit'
              || input.action === 'drop' && row.state === 'dropped') return contractOf(tx.db, row.id)
            throw new ConflictError({ message: '这件事已不在候选里，请查看最新状态。' })
          }
          applyFeedback(tx.db, row, input, now, arrivalHour)
          if (input.action === 'drop' && row.state !== 'dropped' && row.source_key?.startsWith('sensor:')) {
            const id = insertTouch(tx.db, { at: now, loopId: row.id, moment: null, posture: 'tray', reasonCodes: [] })
            tx.db.prepare("UPDATE touches SET reaction = 'drop' WHERE id = ?").run(id)
          }
          ledgerChanged(tx, input.action, row.id)
          return contractOf(tx.db, row.id)
        }).pipe(domainErrors, Effect.tap((loop) => Effect.sync(() => {
          if (input.action === 'done' || input.action === 'drop') abortContinuation(loop.id)
        })))
      })

      const remainingAfter = (now: Date) => orDie(store.read((db) => readyForChain(db, now).length))

      /**
       * A card is answered once, while it is still current; the answer, its feedback and a draft reply (posted as the
       * user's own message, which the Brain then answers) commit together. "接着来" follows an answered card, once.
       */
      const react = (touchId: string, input: ReactAttentionTouchInput, now: Date) => Effect.gen(function* () {
        const { arrivalHour } = yield* config
        const answered = yield* store.write((tx) => {
          const touch = tx.db.prepare<[string], CardTouchRow>(`SELECT * FROM touches WHERE id = ? AND shadow = 0 AND posture = 'card'`).get(touchId)
          const row = touch?.loop_id ? readLoop(tx.db, touch.loop_id) : undefined
          if (!touch || !row) throw new NotFoundError({ message: '未找到这条提醒' })
          if ('dismiss' in input) {
            // Dismissing closes the card, not the loop.
            if (!cardOpen(touch, row, now)) throw new ConflictError({ message: '这条提醒已经过期了。' })
            if (tx.db.prepare(`UPDATE touches SET reaction = 'dismiss' WHERE id = ? AND reaction IS NULL`).run(touchId).changes === 0) {
              throw new ConflictError({ message: '这条提醒已经处理过了。' })
            }
            ledgerChanged(tx, 'dismissed', row.id)
            return { reaction: 'dismiss', loopId: row.id, busy: false }
          }
          const meta = JSON.parse(touch.meta_json) as TouchMeta
          if ('next' in input) {
            if (meta.continuationCard) throw new ConflictError({ message: '这条续跑结果没有下一条提醒。' })
            if (touch.reaction === null) throw new ConflictError({ message: '先处理完当前提醒，再看下一条。' })
            if (Date.parse(touch.at) < now.getTime() - DAY) throw new ConflictError({ message: '这条提醒已经过期了。' })
            const chained = () => new ConflictError({ message: '已经展示过下一条提醒了。' })
            if ((JSON.parse(touch.meta_json) as TouchMeta).nextAsked) throw chained()
            if ((bridge?.activeTurns() ?? 0) > 0) return { reaction: touch.reaction, loopId: row.id, busy: true }
            const asked = tx.db.prepare(`UPDATE touches SET meta_json = json_set(meta_json, '$.nextAsked', 1)
              WHERE id = ? AND json_extract(meta_json, '$.nextAsked') IS NULL`).run(touchId).changes
            if (asked === 0) throw chained()
            return { reaction: touch.reaction, loopId: row.id, busy: false }
          }
          const option = meta.options?.find((candidate) => candidate.id === input.optionId)
          if (!option) throw new ValidationError({ message: '这条提醒没有这个选项' })
          if (!cardOpen(touch, row, now)) throw new ConflictError({ message: '这条提醒已经过期了。' })
          const offeredUntil = (option.action === 'defer' || option.action === 'snooze') && option.until ? option.until : undefined
          if (offeredUntil !== undefined) {
            const offeredMs = Date.parse(offeredUntil)
            if (Number.isNaN(offeredMs) || offeredMs <= now.getTime()) {
              throw new ConflictError({ message: `按钮上的时间（${option.label}）已经过了，请在跟进面板重新设置暂缓时间，或直接回复处理。` })
            }
          }
          if (tx.db.prepare('UPDATE touches SET reaction = ? WHERE id = ? AND reaction IS NULL').run(option.action, touchId).changes === 0) {
            throw new ConflictError({ message: '这条提醒已经处理过了。' })
          }
          const iso = now.toISOString()
          if (option.action === 'ack' || option.action === 'reply') {
            tx.db.prepare('UPDATE loops SET last_touched_at = ?, updated_at = ? WHERE id = ?').run(iso, iso, row.id)
            if (meta.continuationCard) tx.db.prepare('UPDATE loop_continuations SET resume_touch_id = NULL WHERE loop_id = ? AND resume_touch_id = ?')
              .run(row.id, touchId)
          } else if (option.action === 'extend_continuation') {
            extendContinuation(tx.db, row.id, now, touchId)
          } else {
            applyFeedback(tx.db, row, { action: option.action, ...(offeredUntil ? { until: offeredUntil } : {}) }, now, arrivalHour)
          }
          if (option.action === 'reply' && option.replyText) postUserMessage(tx, option.replyText)
          ledgerChanged(tx, 'reacted', row.id)
          return { reaction: option.action, loopId: row.id, busy: false, continuationCard: meta.continuationCard }
        }).pipe(domainErrors)
        if (answered.reaction === 'done' || answered.reaction === 'drop') abortContinuation(answered.loopId)
        const next = !('next' in input) ? { nextTouchId: null, nextStatus: null }
          : answered.busy ? { nextTouchId: null, nextStatus: 'busy' as const }
            : yield* chainNext(touchId, now)
        return {
          touchId, reaction: answered.reaction, loop: yield* orDie(store.read((db) => contractOf(db, answered.loopId))),
          remaining: answered.continuationCard ? 0 : yield* remainingAfter(now), ...next,
        }
      })

      /** A turn starting between the reaction and delivery leaves the button retryable. */
      const chainNext = (touchId: string, now: Date) => Effect.gen(function* () {
        if ((bridge?.activeTurns() ?? 0) > 0) {
          yield* orDie(store.write((tx) => {
            tx.db.prepare(`UPDATE touches SET meta_json = json_remove(meta_json, '$.nextAsked') WHERE id = ?`).run(touchId)
          }))
          return { nextTouchId: null, nextStatus: 'busy' as const }
        }
        const current = yield* config
        const card = yield* orDie(store.write((tx) => {
          const origin = tx.db.prepare<[string], { loop_id: string }>('SELECT loop_id FROM touches WHERE id = ?').get(touchId)
          const next = readyForChain(tx.db, now, origin?.loop_id)[0]
          return next ? postCommittedCard(tx, next, 3, now, current) : null
        }))
        if (card) unspoken.push(card.posted)
        return card ? { nextTouchId: card.touchId, nextStatus: 'delivered' as const } : { nextTouchId: null, nextStatus: 'empty' as const }
      })

      /**
       * Calendar events the cold index already holds (0 tokens); used only by the consented scan. A sensor re-reads an
       * event on every poll, so the newest fragment per event (its id, else title and start) stands for it.
       */
      const upcomingEvents = (db: Connection) => latestSensorFacts(db).flatMap(({ fact }) =>
        fact.startsAt && fact.endsAt && fact.state !== 'done' ? [{ title: fact.summary.slice(0, 80), startsAt: fact.startsAt }] : [])

      const writeOnboardingState = (state: OnboardingState) => Effect.promise(() => writeOnboarding(directory, state)).pipe(
        Effect.andThen(orDie(store.write((tx) => ledgerChanged(tx, 'onboarding')))),
        Effect.as(publicOnboarding(state)),
      )
      const scanFinished = (status: OnboardingState['status']) => status === 'scanned' || status === 'empty' || status === 'confirmed'

      /**
       * A persisted scan claim without an active scan was interrupted by a restart. Consent stays recorded and the
       * invite stays hidden. Runs under the permit.
       */
      const settleInterruptedScan = (now: Date) => Effect.gen(function* () {
        const state = yield* Effect.promise(() => readOnboarding(directory))
        if (state.status !== 'scanning' || onboardingInFlight) return null
        return yield* writeOnboardingState({ ...state, status: 'empty', candidates: [], hint: INTERRUPTED_HINT, at: now.toISOString() })
      })

      /**
       * Nothing is read before the user says yes; the scan is local git and the cold index, never a network. It runs in
       * three steps so a slow disk never holds the ledger: under the permit the consent and the scan claim are written to
       * disk and the inputs read; the scan runs outside it, under its own deadline, while turns, captures and ticks go
       * on. Under the permit again, the result is written only while the claim is current.
       */
      const onboard = (consent: boolean, now: Date) => Effect.gen(function* () {
        // Only the call that claimed the scan may release the claim.
        let claimed = false
        const release = Effect.sync(() => { if (claimed) onboardingInFlight = false })
        const begun = yield* withLedger(() => Effect.gen(function* () {
          if (onboardingInFlight) return yield* Effect.fail(new ConflictError({ message: '正在扫描，请稍等。' }))
          const settled = yield* settleInterruptedScan(now)
          if (settled) return { done: settled, inputs: null }
          const state = yield* Effect.promise(() => readOnboarding(directory))
          if (scanFinished(state.status)) return { done: publicOnboarding(state), inputs: null }
          if (!consent) return { done: yield* writeOnboardingState({ ...state, status: 'declined', at: now.toISOString() }), inputs: null }
          // The claim is on disk before the permit is released and before any scan I/O.
          onboardingInFlight = true
          claimed = true
          yield* writeOnboardingState({
            ...state, status: 'scanning', hint: null, at: now.toISOString(), consentedAt: state.consentedAt ?? now.toISOString(), claimedAt: now.toISOString(),
          })
          const inputs = yield* orDie(store.read((db) => ({
            knownRepos: db.prepare<[], { args: string }>(`SELECT probe_args_json AS args FROM loops WHERE probe_kind = 'git_ref'`).all().flatMap(({ args }) => {
              try {
                const repo = (JSON.parse(args) as { repo?: unknown }).repo
                return typeof repo === 'string' ? [repo] : []
              } catch { return [] }
            }),
            events: upcomingEvents(db),
            reviews: cachedReviewRequests(db, now),
          })))
          return { done: null, inputs }
        }).pipe(Effect.onError(() => release)), now)
        const { done, inputs } = begun
        if (done !== null || inputs === null) return done!
        return yield* Effect.gen(function* () {
          const identity = yield* Effect.promise(selfIdentity)
          const scan = yield* Effect.promise((signal) => scanLocal({ run, home, identity, now, ...inputs, signal })
            .catch(() => ({ candidates: [], repos: [], rhythm: null })))
          return yield* withLedger(() => Effect.gen(function* () {
            const state = yield* Effect.promise(() => readOnboarding(directory))
            if (state.status !== 'scanning') return publicOnboarding(state)
            if (scan.rhythm) yield* orDie(store.write((tx) => writeRhythm(tx.db, scan.rhythm!, now)))
            const found = scan.candidates.length > 0
            return yield* writeOnboardingState({
              ...state, status: found ? 'scanned' : 'empty', candidates: scan.candidates, hint: found ? null : emptyHint(scan.repos.length),
              repos: scan.repos, at: now.toISOString(),
            })
          }), now)
        }).pipe(Effect.ensuring(release))
      })

      const confirmOnboarding = (candidateIds: readonly string[], now: Date) => Effect.gen(function* () {
        const state = yield* Effect.promise(() => readOnboarding(directory))
        if (state.status !== 'scanned') return yield* Effect.fail(new ConflictError({ message: '没有等你确认的扫描结果。' }))
        const chosen = state.candidates.filter((candidate) => candidateIds.includes(candidate.id))
        if (chosen.length !== new Set(candidateIds).size) return yield* Effect.fail(new ValidationError({ message: '有勾选的事项不在这次的扫描结果里' }))
        for (const candidate of chosen) yield* capture(candidate.capture, now)
        return yield* writeOnboardingState({ ...state, status: 'confirmed', candidates: [], at: now.toISOString() })
      })

      const habitsResult = Effect.gen(function* () {
        return { habits: yield* orDie(store.read(habitsOf)), config: yield* config }
      })
      const applyPatch = (patch: UpdateAttentionConfigInput | null) => (patch && Object.keys(patch).length > 0
        ? Effect.promise(() => writeAttentionConfig(directory, patch)).pipe(Effect.asVoid) : Effect.void)

      const updateHabit = (key: string, input: UpdateAttentionHabitInput, now: Date) => Effect.gen(function* () {
        const patch = yield* store.write((tx) => {
          const result = applyHabitAction(tx.db, key, input, now)
          ledgerChanged(tx, 'habits')
          return result
        }).pipe(domainErrors)
        yield* applyPatch(patch)
        return yield* habitsResult
      })

      const addRule = (input: AttentionRuleInput, now: Date) => Effect.gen(function* () {
        const patch = yield* store.write((tx) => {
          const result = applyRule(tx.db, input, now)
          ledgerChanged(tx, 'habits')
          return result
        }).pipe(domainErrors)
        yield* applyPatch(patch)
        return yield* habitsResult
      })

      const service: AttentionServiceShape = {
        initialize: () => ensureFocusMigrated(liveClock()).pipe(Effect.andThen(Effect.suspend(() => recoverContinuations(liveClock())))),
        logs: (limit) => orDie(store.read((db) => readAttentionLogs(db, limit))),
        isMuted: () => config.pipe(Effect.map(({ mutedUntil }) => mutedUntil !== null && Date.parse(mutedUntil) > liveClock().getTime())),
        recordChatActivity: (at) => backgroundLimits.pipe(Effect.flatMap(({ returnThresholdMs }) =>
          orDie(store.write(({ db }) => recordChatActivity(db, at, liveClock(), returnThresholdMs))))),
        startHandoffTurn,
        finishHandoffTurn,
        getPresence: () => backgroundLimits.pipe(Effect.flatMap(({ awayThresholdMs }) =>
          orDie(store.read((db) => presenceSnapshot(db, liveClock(), activeTurns(), awayThresholdMs))))),
        reportPresence: (input) => backgroundLimits.pipe(Effect.flatMap((limits) => orDie(store.write(({ db }) =>
          reportPresence(db, input, input.now ? new Date(input.now) : liveClock(), activeTurns(), limits))))),
        canMaintainMemory,
        maintainMemory,
        spendBackgroundBudget: (kind, run) => backgroundBudget.withPermit(Effect.gen(function* () {
          const { dailyTokenCap } = yield* config
          const { backgroundTokenCap } = yield* backgroundLimits
          // Reserve in the same ledger used by prep, triage and cards. Settle even on failure or interruption.
          return yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
            const booking = yield* orDie(store.write(({ db }) => {
              const now = liveClock()
              const remaining = remainingBackground(db, now, dailyTokenCap, backgroundTokenCap)
              if (remaining <= 0) return null
              const id = insertTouch(db, { at: now, loopId: null, moment: null, posture: 'quiet', reasonCodes: [],
                tokens: remaining, meta: { background: kind } })
              return { id, remaining }
            }))
            if (!booking) return yield* new InferenceError({ message: TOKEN_BUDGET_EXHAUSTED_MESSAGE })
            let spent = 0
            return yield* restore(Effect.suspend(() => run(booking.remaining, (tokens) => { if (Number.isFinite(tokens)) spent = Math.max(spent, Math.ceil(tokens)) })))
              .pipe(Effect.ensuring(orDie(store.write(({ db }) => {
                db.prepare('UPDATE touches SET tokens = ? WHERE id = ?').run(spent, booking.id)
              }))))
          }))
        })),
        config: () => config,
        judgeStatus: () => orDie(store.read((db) => judgeStatus(db, liveClock()))),
        connectEventStream: () => {
          const id = Symbol()
          eventStreams.add(id)
          return () => { eventStreams.delete(id) }
        },
        resetJudgeFault: () => locked(orDie(store.write(({ db }) => resetJudgeFault(db, liveClock())))),
        testJudge: (mode = 'samples') => Effect.gen(function* () {
          const current = yield* config
          const resetAt = yield* orDie(store.read((db) => judgeState(db).resetAt))
          const results: JudgeTestResults['results'][number][] = []
          let degradedReason: string | undefined
          let allSucceeded = true
          const identity = mode === 'recent' ? yield* Effect.promise(selfIdentity) : undefined
          const rawUnits = identity ? yield* orDie(store.read((db) => recentJudgeUnits(db, identity))) : JUDGE_SAMPLES
          const units = rawUnits.map((sample) => (mode === 'recent' ? sample : { ...sample, latestTimestamp: liveClock().toISOString() }))
          if (units.length > 0) {
            const batch = { prevCursor: 0, frozenEndRowid: 0, frozenAt: liveClock().toISOString(), units }
            const worldFacts = mode === 'recent' ? yield* worldFactsPrompt() : ''
            const start = Date.now()
            const { outcome, fallbackReason } = yield* Effect.promise(async (signal) => {
              const primary = await primaryJudge(batch, current, signal, '', worldFacts)
              if (mode === 'recent' && primary?.failed && !primary.budgetExhausted && bridge?.fallbackJudge) {
                const fallback = await judgeBatch(batch, bridge.fallbackJudge, current, signal, '', worldFacts)
                return { outcome: { ...fallback, results: [...primary.results, ...fallback.results] },
                  fallbackReason: primary.reason ?? '主决策模型未能判断' }
              }
              return { outcome: primary, fallbackReason: undefined }
            })
            const totalElapsed = Date.now() - start
            const totalCost = outcome?.results.reduce((sum, usage) => sum + (usage.costUsd ?? 0), 0) ?? 0
            const perUnitCost = units.length > 0 ? totalCost / units.length : 0
            const degraded = outcome?.results.find((usage) => usage.degraded)
            const reason = fallbackReason ?? (degraded ? degraded.reason ?? '使用秘书模型' : undefined)
            degradedReason = reason
            allSucceeded = outcome?.complete === true && !degraded
            const rulingByUnit = new Map((outcome?.rulings ?? []).map((ruling) => [ruling.unitId, ruling]))
            for (const sample of units) {
              const ruling = rulingByUnit.get(sample.unitId)
              const summary = ruling?.fact?.summary || ruling?.say || ruling?.reason || outcome?.reason || '模型未连接'
              results.push({
                sample: mode === 'recent' ? sample.quote ?? sample.content : sample.content,
                verdict: ruling?.verdict === 'unjudged' ? '未能判断' : ruling?.verdict ?? '未能判断',
                summary: reason ? `已临时回退：${reason}。${summary}` : summary,
                latencyMs: totalElapsed,
                costUsd: perUnitCost,
              })
            }
          }
          if (mode === 'samples' && (degradedReason || allSucceeded)) yield* locked(orDie(store.write(({ db }) => {
            if (judgeState(db).resetAt !== resetAt) return
            if (degradedReason) markJudgeDegraded(db, liveClock(), degradedReason)
            else resetJudgeFault(db, liveClock())
          })))
          return { results }
        }),
        updateConfig: (input, now = liveClock()) => locked(Effect.gen(function* () {
          yield* Effect.promise(() => writeAttentionConfig(directory, input))
          yield* orDie(store.write((tx) => {
            const exists = tx.db.prepare('SELECT 1 FROM habits WHERE key = ?')
            if (input.arrivalHour !== undefined && exists.get('window:arrival')) putHabit(tx.db, 'window:arrival',
              `每天 ${input.arrivalHour} 点开始工作`, { hour: input.arrivalHour, source: 'user' }, now, { pin: true })
            if (input.wrapHour !== undefined && exists.get('window:wrap')) putHabit(tx.db, 'window:wrap',
              `每天 ${input.wrapHour} 点结束工作`, { hour: input.wrapHour, source: 'user' }, now, { pin: true })
            tx.appendEvent({ type: 'attention.config_updated', entityId: 'attention-config', version: 1, summary: {} })
          }))
          return yield* config
        })),
        tick,
        patrolDue,
        verifyDue: (now = liveClock()) => ensureFocusMigrated(now).pipe(Effect.andThen(verifyDue(now)), Effect.tap(() => locked(project(now)))),
        ingestSignals: (signals, now = liveClock()) => ensureFocusMigrated(now).pipe(
          Effect.andThen(ingestSignals(signals, now)), Effect.tap(() => locked(project(now))),
        ),
        undoClose: (loopId, now = liveClock()) => withLedger(() => store.write((tx) => {
          const row = readLoop(tx.db, loopId)
          if (!row) throw new NotFoundError({ message: '没有 7 天内可撤销的自动完成记录' })
          undoSoftClose(tx.db, row, now)
          ledgerChanged(tx, 'undo_close', row.id)
          return contractOf(tx.db, row.id)
        }).pipe(Effect.catch((error) => (error instanceof NotFoundError ? Effect.fail(error) : Effect.die(error)))), now),
        capture: (input, now = liveClock(), guard) => withLedger((at) => capture(input, at, guard), now).pipe(
          Effect.tap((receipt) => receipt.loop.continuation ? continuationDue(now, () => new Date(Math.max(+now, +liveClock()))) : Effect.void),
        ),
        rescueInbound: (input, now = liveClock()) => withLedger(() => store.write((tx) => {
          const id = rescueInbound(tx.db, input, now)
          ledgerChanged(tx, 'rescued', id)
          return contractOf(tx.db, id)
        }).pipe(Effect.catch((error) => error instanceof NotFoundError ? Effect.fail(error) : Effect.die(error))), now),
        updateLoop: (loopId, input, now = liveClock()) => withLedger((at) => updateLoop(loopId, input, at), now).pipe(
          Effect.tap(() => input.action === 'extend_continuation' ? continuationDue(now, () => new Date(Math.max(+now, +liveClock()))) : Effect.void),
        ),
        expose: (touchId, now = liveClock()) => store.write((tx) => {
          const changed = tx.db.prepare(`UPDATE touches SET exposed_at = COALESCE(exposed_at, ?) WHERE id = ? AND shadow = 0 AND posture = 'card'`)
            .run(now.toISOString(), touchId).changes
          if (changed === 0) throw new NotFoundError({ message: '未找到这条提醒' })
          return { touchId, exposedAt: tx.db.prepare<[string], { at: string }>('SELECT exposed_at AS at FROM touches WHERE id = ?').get(touchId)!.at }
        }).pipe(Effect.catch((error) => (error instanceof NotFoundError ? Effect.fail(error) : Effect.die(error)))),
        react: (touchId, input, now = liveClock()) => withLedger((at) => react(touchId, input, at), now).pipe(
          Effect.tap((result) => result.reaction === 'extend_continuation' ? continuationDue(now, () => new Date(Math.max(+now, +liveClock()))) : Effect.void),
        ),
        promptIndex: (now = liveClock()) => ensureFocusMigrated(now).pipe(Effect.andThen(orDie(store.read(buildPromptIndex)))),
        worldFactsPrompt,
        activeWorldFacts: () => orDie(store.read((db) => listActiveWorldFacts(db, liveClock()))),
        correctWorldFact: (id, input) => store.write((tx) => {
          const now = liveClock()
          const fact = correctWorldFact(tx.db, id, input, now)
          postWorldFactNotices(tx, now)
          ledgerChanged(tx, 'fact_corrected')
          return fact
        }).pipe(domainErrors),
        dismissWorldFactById: (id) => store.write((tx) => {
          const now = liveClock()
          const { factKey } = activeWorldFactById(tx.db, id, now)
          const dismissed = dismissWorldFact(tx.db, factKey, now)
          postWorldFactNotices(tx, now)
          ledgerChanged(tx, 'fact_dismissed')
          return { dismissed }
        }).pipe(domainErrors),
        upsertWorldFact: (input, sourceRef, guard) => store.write((tx) => {
          guard()
          const now = liveClock()
          const fact = upsertWorldFact(tx.db, input, now, sourceRef)
          postWorldFactNotices(tx, now)
          ledgerChanged(tx, 'fact_recorded')
          return fact
        }),
        dismissWorldFact: (factKey, guard) => store.write((tx) => {
          guard()
          const now = liveClock()
          const dismissed = dismissWorldFact(tx.db, factKey, now)
          if (dismissed) {
            postWorldFactNotices(tx, now)
            ledgerChanged(tx, 'fact_dismissed')
          }
          return dismissed
        }),
        ledger: (now = liveClock()) => Effect.gen(function* () {
          yield* ensureFocusMigrated(now)
          const current = yield* config
          const onboarding = publicOnboarding(yield* Effect.promise(() => readOnboarding(directory)))
          const wrapActive = wrapActiveAt(now, current)
          const goals = parseFocusMarkdown(`## 目标\n${goalsBody(yield* Effect.promise(() => readGoals(directory))).join('\n')}`).goals
          return yield* orDie(store.read((db) => ({ ...buildLedger(db, now, current, { onboarding, wrapActive }), goals })))
        }),
        explain: (loopId, now = liveClock()) => ensureFocusMigrated(now).pipe(Effect.andThen(Effect.gen(function* () {
          const current = yield* config
          return yield* store.read((db) => buildExplanation(db, loopId, now, current)).pipe(
            Effect.catch((error) => (error instanceof NotFoundError ? Effect.fail(error) : Effect.die(error))),
          )
        }))),
        onboard: (consent, now = new Date()) => onboard(consent, now),
        confirmOnboarding: (candidateIds, now = new Date()) => withLedger((at) => confirmOnboarding(candidateIds, at), now),
        updateHabit: (key, input, now = liveClock()) => withLedger((at) => updateHabit(key, input, at), now),
        addRule: (input, now = liveClock()) => withLedger((at) => addRule(input, at), now),
        prepDue: (now = () => new Date()) => prepDue(typeof now === 'function' ? now : () => now),
        triageDue: (now = liveClock) => triageDue(typeof now === 'function' ? now : () => now),
        bindBrain: (next) => {
          const meterClassifier = (call: ClassifyCase): ClassifyCase => (request, signal) =>
            Effect.runPromise(classifierBudget.withPermit(Effect.gen(function* () {
              const current = yield* config
              const allowed = yield* orDie(store.read((db) => judgeStatus(db, liveClock()).costTodayUsd < (current.judgeDailyCostCapUsd ?? 1)))
              if (!allowed) return { text: '', tokens: 0, ok: false, budgetExhausted: true, reason: '今日决策预算已用尽' }
              if (signal.aborted) return { text: '', tokens: 0, ok: false, reason: '模型调用已取消' }
              const result = yield* Effect.promise(() => call(request, AbortSignal.any([signal, AbortSignal.timeout(JUDGE_TIMEOUT_MS)]))
                .catch((error: unknown) => ({ text: '', tokens: 0, ok: false, reason: String(error) })))
              yield* orDie(store.write(({ db }) => recordJudgeUsage(db, 'judge', result, liveClock())))
              return result
            })))
          const meter = (kind: 'judge' | 'phrase' | 'patrol', call: PhraseLine, timeout?: number): PhraseLine => (request, signal) =>
            Effect.runPromise(judgeBudget.withPermit(Effect.gen(function* () {
              const current = yield* config
              const allowed = yield* orDie(store.read((db) => judgeStatus(db, liveClock()).costTodayUsd < (current.judgeDailyCostCapUsd ?? 1)))
              if (!allowed) return { text: '', tokens: 0, ok: false, budgetExhausted: true, reason: '今日决策预算已用尽' }
              if (signal.aborted) return { text: '', tokens: 0, ok: false, reason: '模型调用已取消' }
              const taskSignal = AbortSignal.any([signal, lifecycle.signal, ...(timeout ? [AbortSignal.timeout(timeout)] : [])])
              const result = yield* Effect.promise(() => abortable(taskSignal, () => call(request, taskSignal))
                .catch((error: unknown) => ({ text: '', tokens: 0, ok: false, reason: String(error) })))
              yield* orDie(store.write(({ db }) => recordJudgeUsage(db, kind, result, liveClock())))
              return result
            })), { signal: AbortSignal.any([signal, lifecycle.signal]) })
          bridge = { ...next,
            ...(next.classifier ? { classifier: async () => {
              const call = await next.classifier!()
              return call && meterClassifier(call)
            } } : {}),
            ...(next.judge ? { judge: meter('judge', next.judge, JUDGE_TIMEOUT_MS) } : {}),
            ...(next.patrol ? { patrol: meter('patrol', next.patrol, FALLBACK_JUDGE_TIMEOUT_MS) } : {}),
            ...(next.fallbackJudge ? { fallbackJudge: meter('judge', next.fallbackJudge, FALLBACK_JUDGE_TIMEOUT_MS) } : {}),
            ...(next.phrase ? { phrase: meter('phrase', next.phrase) } : {}),
          }
        },
      }
      return service
    }))
  }
}

/** Every round reads the clock afresh, so the logical day (and its budget) rolls over at 04:00 for a long-running daemon. */
export const startAttentionTicker = (intervalMs = 15_000, clock: () => Date = () => new Date()) => Effect.gen(function* () {
  const service = yield* AttentionService
  // Model calls run beside the cadence, one at a time, so a slow reply never delays the next tick.
  let prepping = false
  let triaging = false
  let patrolling = false
  let maintainingMemory = false
  const prepBeside = () => Effect.suspend(() => {
    if (prepping) return Effect.void
    prepping = true
    return Effect.suspend(() => service.prepDue(clock)).pipe(
      Effect.catchCause((cause) => Effect.logWarning('Attention prep failed', cause)),
      Effect.ensuring(Effect.sync(() => { prepping = false })),
      Effect.forkScoped,
      Effect.asVoid,
    )
  })
  const triageBeside = () => Effect.suspend(() => {
    if (triaging) return Effect.void
    triaging = true
    return Effect.suspend(() => service.triageDue(clock)).pipe(
      Effect.catchCause((cause) => Effect.logWarning('Attention triage failed', cause)),
      Effect.ensuring(Effect.sync(() => { triaging = false })),
      Effect.forkScoped,
      Effect.asVoid,
    )
  })
  const maintainMemoryBeside = () => Effect.suspend(() => {
    if (maintainingMemory) return Effect.void
    maintainingMemory = true
    return Effect.suspend(() => service.maintainMemory(clock())).pipe(
      Effect.catchCause((cause) => Effect.logWarning('Attention memory maintenance failed', cause)),
      Effect.ensuring(Effect.sync(() => { maintainingMemory = false })),
      Effect.forkScoped,
      Effect.asVoid,
    )
  })
  const patrolBeside = () => Effect.suspend(() => {
    if (patrolling) return Effect.void
    patrolling = true
    return service.patrolDue(clock).pipe(
      Effect.catchCause((cause) => Effect.logWarning('Attention patrol failed', cause)),
      Effect.ensuring(Effect.sync(() => { patrolling = false })),
      Effect.forkScoped,
      Effect.asVoid,
    )
  })
  yield* Effect.forever(Effect.suspend(() => service.tick(clock(), { prep: false, triage: false, patrol: false, clock })).pipe(
    Effect.tap(prepBeside),
    Effect.andThen(triageBeside),
    Effect.andThen(patrolBeside),
    Effect.andThen(maintainMemoryBeside),
    Effect.catchCause((cause) => Effect.logWarning('Attention tick failed', cause)),
    Effect.andThen(Effect.sleep(intervalMs)),
  )).pipe(Effect.forkScoped)
})
