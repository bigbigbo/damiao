import {
  NotFoundError, ValidationError, WorldFactCandidateInput, type MessageId,
  type ConfirmWorldFactCandidateResult, type DismissWorldFactCandidateResult, type WorldFactCandidate,
  type WorldFactCandidateConflict, type WorldFactCandidateQuery, type WorldFactCandidateUnprocessable,
} from '@damiao/contracts'
import { Option, Schema } from 'effect'
import type { Connection } from '../../platform/sqlite-store.js'
import { activeFactByKey, FactBoardFullError, normalizeFactDraft, upsertFact } from './facts.js'
import { logicalDay } from './gate.js'
import { DAY_MS } from './state.js'

export const maxCandidatesPerRun = 2
const perDay = 6
const maxPending = 10
const lifetime = 3 * DAY_MS
const columns = `id, message_id AS messageId, fact_key AS factKey, summary, impact,
  scope_tags_json AS scopeTagsJson, deadline_at AS deadlineAt, fact_expires_at AS expiresAt,
  candidate_expires_at AS candidateExpiresAt, source_label AS sourceLabel, evidence_feed_ids_json AS evidenceFeedIdsJson,
  observed_at AS observedAt, existing_summary AS existingSummary, status, promoted_fact_id AS promotedFactId,
  version, created_at AS createdAt, updated_at AS updatedAt, resolved_at AS resolvedAt`
type CandidateRow = Omit<WorldFactCandidate, 'scopeTags' | 'evidenceFeedIds'> & {
  scopeTagsJson: string
  evidenceFeedIdsJson: string
}
const decode = ({ scopeTagsJson, evidenceFeedIdsJson, ...row }: CandidateRow): WorldFactCandidate => ({
  ...row, scopeTags: JSON.parse(scopeTagsJson), evidenceFeedIds: JSON.parse(evidenceFeedIdsJson),
})

export type CandidateSnapshot = { runId: string; feeds: readonly { id: string; occurredAt: string }[] }
const decodeInput = Schema.decodeUnknownOption(WorldFactCandidateInput, { onExcessProperty: 'error' })

export function normalizeCandidateDraft(input: WorldFactCandidateInput, snapshot: CandidateSnapshot, now: Date) {
  const evidenceFeedIds = [...new Set(input.evidenceFeedIds)].sort()
  const feeds = new Map(snapshot.feeds.map((feed) => [feed.id, feed.occurredAt]))
  const evidenceTimes = evidenceFeedIds.map((id) => Date.parse(feeds.get(id) ?? ''))
  if (!evidenceTimes.every(Number.isFinite)) {
    throw new ValidationError({ message: 'evidenceFeedIds 必须引用本轮快照中有效的外部线索。' })
  }
  const observedAt = evidenceTimes.length ? new Date(Math.max(...evidenceTimes)) : now
  const sourceRef = evidenceFeedIds.length ? `feed:${evidenceFeedIds[0]}` : `review:${snapshot.runId}`
  const draft = normalizeFactDraft(input, now, sourceRef, observedAt)
  if (draft.expiresAt <= now.toISOString()) throw new ValidationError({ message: '态势有效期必须晚于现在。' })
  return {
    ...draft, sourceRef, evidenceFeedIdsJson: JSON.stringify(evidenceFeedIds),
    sourceLabel: evidenceFeedIds.length ? '外部线索' : '主动审查',
    candidateExpiresAt: new Date(Math.min(Date.parse(draft.expiresAt), now.getTime() + lifetime)).toISOString(),
  }
}

type PreparedCandidate = ReturnType<typeof normalizeCandidateDraft> & {
  id: string
  runId: string
  dayKey: string
  createdAt: string
  existingFactId: string | null
  existingSummary: string | null
  supersedes: string | null
}
type Comparable = Pick<WorldFactCandidate, 'summary' | 'expiresAt' | 'deadlineAt'>
const sameFact = (a: Comparable, b: Comparable) =>
  a.summary === b.summary && a.expiresAt === b.expiresAt && a.deadlineAt === b.deadlineAt

// Delivery may be skipped after preparing refs, so preparation must not mutate SQLite.
export function prepareCandidates(db: Connection, drafts: readonly unknown[], snapshot: CandidateSnapshot, now: Date,
  newId: () => string): PreparedCandidate[] {
  const at = now.toISOString()
  const { dayKey } = logicalDay(now)
  const count = (where: string, value: string) => db.prepare<[string], number>(
    `SELECT COUNT(*) FROM world_fact_candidates WHERE ${where}`,
  ).pluck().get(value)!
  const limit = Math.min(maxCandidatesPerRun - count('run_id = ?', snapshot.runId), perDay - count('day_key = ?', dayKey))
  if (limit <= 0) return []
  let pendingCount = count("status = 'pending' AND candidate_expires_at > ?", at)
  const pendingByKey = db.prepare<[string, string], CandidateRow>(`SELECT ${columns} FROM world_fact_candidates
    WHERE fact_key = ? AND status = 'pending' AND candidate_expires_at > ?`)
  const cooledDown = db.prepare<[string, string, string, string], number>(`SELECT 1 FROM world_fact_candidates
    WHERE fact_key = ? AND status = 'dismissed' AND updated_at > ?
      AND (observed_at >= ? OR evidence_feed_ids_json = ?) LIMIT 1`).pluck()
  const cooldownStart = new Date(now.getTime() - DAY_MS).toISOString()
  const byKey = new Map<string, ReturnType<typeof normalizeCandidateDraft>>()
  for (const raw of drafts) {
    const input = decodeInput(raw)
    if (Option.isNone(input)) continue
    try {
      const draft = normalizeCandidateDraft(input.value, snapshot, now)
      byKey.set(draft.factKey, draft)
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error
    }
  }

  const accepted: PreparedCandidate[] = []
  for (const [factKey, draft] of byKey) {
    const existing = activeFactByKey(db, factKey, now)
    if (existing && (existing.impact === 'global' || sameFact(existing, draft))) continue
    const pending = pendingByKey.get(factKey, at)
    if (pending ? sameFact(pending, draft) : pendingCount >= maxPending) continue
    if (cooledDown.get(factKey, cooldownStart, draft.observedAt, draft.evidenceFeedIdsJson)) continue
    accepted.push({
      ...draft, id: newId(), runId: snapshot.runId, dayKey, createdAt: at,
      existingFactId: existing?.id ?? null, existingSummary: existing?.summary ?? null, supersedes: pending?.id ?? null,
    })
    if (!pending) pendingCount++
    if (accepted.length === limit) break
  }
  return accepted
}

export function expireCandidates(db: Connection, now: Date) {
  const at = now.toISOString()
  return db.prepare(`UPDATE world_fact_candidates SET status = 'expired', resolved_at = ?, updated_at = ?, version = version + 1
    WHERE status = 'pending' AND candidate_expires_at <= ?`).run(at, at, at).changes
}

function resolveCandidate(db: Connection, id: string, status: Exclude<WorldFactCandidate['status'], 'pending'>,
  at: string, promotedFactId: string | null = null) {
  const row = db.prepare<[string, string, string, string | null, string], CandidateRow>(`UPDATE world_fact_candidates
    SET status = ?, resolved_at = ?, updated_at = ?, promoted_fact_id = ?, version = version + 1
    WHERE id = ? AND status = 'pending' RETURNING ${columns}`).get(status, at, at, promotedFactId, id)
  if (!row) throw new Error('Expected a pending world fact candidate')
  return decode(row)
}

// Prepare, deliver and insert in the same write transaction so a failed delivery cannot supersede a candidate.
export function insertPreparedCandidates(db: Connection, messageId: MessageId, prepared: readonly PreparedCandidate[]) {
  if (!prepared.length) return []
  if (!db.inTransaction) throw new Error('Candidate insertion requires a write transaction')
  expireCandidates(db, new Date(prepared[0]!.createdAt))
  const insert = db.prepare<[object], CandidateRow>(`INSERT INTO world_fact_candidates (
    id, run_id, message_id, fact_key, summary, scope_tags_json, deadline_at, fact_expires_at, candidate_expires_at,
    source_ref, source_label, evidence_feed_ids_json, observed_at, existing_fact_id, existing_summary, day_key, created_at, updated_at
  ) VALUES (@id, @runId, @messageId, @factKey, @summary, @scopeTagsJson, @deadlineAt, @expiresAt, @candidateExpiresAt,
    @sourceRef, @sourceLabel, @evidenceFeedIdsJson, @observedAt, @existingFactId, @existingSummary, @dayKey, @createdAt, @createdAt)
    RETURNING ${columns}`)
  return prepared.map((candidate) => {
    if (candidate.supersedes) resolveCandidate(db, candidate.supersedes, 'superseded', candidate.createdAt)
    return decode(insert.get({ ...candidate, messageId })!)
  })
}

export function listCandidates(db: Connection, query: WorldFactCandidateQuery, now: Date) {
  const candidates = query.ids
    ? db.prepare<[string], CandidateRow>(`SELECT ${columns} FROM world_fact_candidates
        WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at, id`).all(JSON.stringify(query.ids))
    : db.prepare<[string], CandidateRow>(`SELECT ${columns} FROM world_fact_candidates
        WHERE status = 'pending' AND candidate_expires_at > ? ORDER BY created_at, id`).all(now.toISOString())
  return { candidates: candidates.map(decode) }
}

type RecentKey = Pick<WorldFactCandidate, 'factKey' | 'status' | 'expiresAt'>
export function listRecentCandidateKeys(db: Connection, now: Date): RecentKey[] {
  return db.prepare<[string, string], RecentKey>(`SELECT factKey, status, expiresAt FROM (
    SELECT fact_key AS factKey, status, candidate_expires_at AS expiresAt, updated_at, rowid AS insertion,
      ROW_NUMBER() OVER (PARTITION BY fact_key ORDER BY updated_at DESC, rowid DESC) AS rank
    FROM world_fact_candidates WHERE updated_at > ? AND (status <> 'pending' OR candidate_expires_at > ?)
  ) WHERE rank = 1 ORDER BY updated_at DESC, insertion DESC LIMIT 50`)
    .all(new Date(now.getTime() - lifetime).toISOString(), now.toISOString())
}

type CandidateResult<A> = { response: A | WorldFactCandidateConflict; changed: boolean }

function candidateForCommand(db: Connection, id: string, expectedVersion: number, at: string):
  { candidate: WorldFactCandidate } | { response: WorldFactCandidateConflict; changed: boolean } {
  const row = db.prepare<[string], CandidateRow>(`SELECT ${columns} FROM world_fact_candidates WHERE id = ?`).get(id)
  if (!row) throw new NotFoundError({ message: '未找到这条态势候选。' })
  const candidate = decode(row)
  if (candidate.status === 'pending' && candidate.candidateExpiresAt <= at) {
    // Return rather than throw: the expiration and its event must commit with the receipt.
    return { response: { code: 'candidate_expired', candidate: resolveCandidate(db, id, 'expired', at) }, changed: true }
  }
  if (candidate.status !== 'pending') {
    return { response: { code: candidate.status === 'expired' ? 'candidate_expired' : 'candidate_not_pending', candidate }, changed: false }
  }
  if (candidate.version !== expectedVersion) return { response: { code: 'version_conflict', candidate }, changed: false }
  return { candidate }
}

// Recoverable blockers roll back without freezing the request ID, so users can retry after fixing the whiteboard.
export class FactCandidateRejected extends ValidationError {
  constructor(readonly response: WorldFactCandidateUnprocessable | (WorldFactCandidateConflict & { message: string })) {
    super({ message: response.message })
  }
}

export function confirmCandidate(db: Connection, id: string, expectedVersion: number, now: Date):
  CandidateResult<ConfirmWorldFactCandidateResult> {
  const at = now.toISOString()
  const ready = candidateForCommand(db, id, expectedVersion, at)
  if ('response' in ready) return ready
  const { candidate } = ready
  if (activeFactByKey(db, candidate.factKey, now)?.impact === 'global') {
    throw new FactCandidateRejected({
      code: 'global_fact_protected', candidate, message: '同主题已有全局态势。请在对话中调整全局态势，或忽略这条候选。',
    })
  }
  const { factKey, summary, scopeTags, deadlineAt, expiresAt } = candidate
  if (expiresAt <= at) {
    throw new FactCandidateRejected({ code: 'fact_expired', candidate, message: '这条态势的有效期已过。' })
  }
  try {
    const { fact } = upsertFact(db, {
      candidate: { factKey, summary, scopeTagsJson: JSON.stringify(scopeTags), deadlineAt, expiresAt },
    }, now, `desk:fact-candidate:${id}`)
    return { response: { candidate: resolveCandidate(db, id, 'confirmed', at, fact.id), fact }, changed: true }
  } catch (error) {
    if (!(error instanceof FactBoardFullError)) throw error
    throw new FactCandidateRejected({
      code: 'fact_board_full', candidate, message: '态势白板已满（15 条）。请在对话中让助手先作废一条已有态势，再试一次。',
    })
  }
}

export function dismissCandidate(db: Connection, id: string, expectedVersion: number, now: Date):
  CandidateResult<DismissWorldFactCandidateResult> {
  const at = now.toISOString()
  const ready = candidateForCommand(db, id, expectedVersion, at)
  if ('response' in ready) return ready
  return { response: { candidate: resolveCandidate(db, id, 'dismissed', at) }, changed: true }
}
