import type { JsonValue, Message, MessageId, ThreadId } from '@damiao/contracts'
import { Schema } from 'effect'
import type { Connection } from '../../platform/sqlite-store.js'
import { workerColumns, type WorkerRow } from './herdr-ledger.js'
import { herdrFailureNoticePrefix } from './herdr-turn-diagnostics.js'
import { nonblankHerdrText } from './herdr-worker-io.js'

export type HerdrSession = {
  id: string
  originMessageId: MessageId
  threadId: ThreadId | null
  goal: string
  notes: string
  roots: string[]
  contextFiles: string[]
  epoch: number
  spawnCount: number
  needsAttention: number
}
type SessionRow = Omit<HerdrSession, 'roots' | 'contextFiles'> & { rootsJson: string; contextFilesJson: string }

export function activeHerdrSession(db: Connection, id: string): HerdrSession | undefined {
  const row = db.prepare<[string], SessionRow>(`
    SELECT id, origin_message_id AS originMessageId, thread_id AS threadId, goal, notes, roots_json AS rootsJson,
      context_files_json AS contextFilesJson, epoch, spawn_count AS spawnCount, needs_attention AS needsAttention
    FROM herdr_sessions WHERE id = ? AND status = 'active'
  `).get(id)
  if (row) {
    const { rootsJson, contextFilesJson, ...session } = row
    return { ...session, roots: JSON.parse(rootsJson), contextFiles: JSON.parse(contextFilesJson) }
  }
}

export const herdrSpawnLimit = 8

export function saveHerdrSession(db: Connection, input: {
  id: string; originMessageId: MessageId; threadId: ThreadId | null; goal: string; roots: readonly string[]
  contextFiles: readonly string[]
}) {
  const now = new Date().toISOString()
  db.prepare(`
    INSERT INTO herdr_sessions (id, origin_message_id, thread_id, goal, roots_json, context_files_json, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
    ON CONFLICT(id) DO UPDATE SET goal = excluded.goal, roots_json = excluded.roots_json,
      context_files_json = excluded.context_files_json, epoch = epoch + 1, updated_at = excluded.updated_at
  `).run(input.id, input.originMessageId, input.threadId, input.goal, JSON.stringify(input.roots), JSON.stringify(input.contextFiles), now, now)
}

export function closeHerdrSession(db: Connection, id: string, status: 'delivered' | 'cancelled', now: string) {
  db.prepare(`UPDATE herdr_sessions SET status = ?, epoch = epoch + 1, needs_attention = 0,
    closed_at = ?, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND status = 'active'`)
    .run(status, now, now, id)
}

export function sessionWorkers(db: Connection, sessionId: string) {
  return db.prepare<[string], WorkerRow>(`
    SELECT ${workerColumns} FROM herdr_workers WHERE session_id = ? AND status <> 'released'
  `).all(sessionId)
}

export function getSessionWorker(db: Connection, id: string) {
  return db.prepare<[string], WorkerRow>(`
    SELECT ${workerColumns} FROM herdr_workers WHERE id = ? AND status = 'live' AND session_id IS NOT NULL
  `).get(id)
}

export function awaitingHerdrReplies(db: Connection, threadId: ThreadId | null) {
  return db.prepare<[ThreadId | null], { worker: string; name: string; question: string; control: WorkerRow['control']; state: WorkerRow['state'] }>(`
    SELECT w.id AS worker, w.agent_name AS name, m.content AS question, w.control, w.state
    FROM herdr_workers w JOIN herdr_sessions s ON s.id = w.session_id JOIN messages m ON m.id = w.question_message_id
    WHERE w.thread_id IS ? AND w.status = 'live' AND s.status = 'active'
    ORDER BY m.seq DESC LIMIT 12
  `).all(threadId)
}

export type HerdrEvent = { seq: number; workerId: string | null; type: 'completed' | 'milestone' | 'needs_input' | 'exited' | 'user_reply' | 'action'; detail: string }

export function recordHerdrEvent(db: Connection, worker: { id: string | null; sessionId: string | null },
  type: HerdrEvent['type'], key: string, detail: JsonValue, now = Date.now(), readyAt = now) {
  if (!worker.sessionId || !db.prepare("SELECT 1 FROM herdr_sessions WHERE id = ? AND status = 'active'").get(worker.sessionId)) return
  const timestamp = new Date(now).toISOString()
  const handled = type === 'action' ? timestamp : null
  const result = db.prepare(`
    INSERT INTO herdr_events (session_id, worker_id, type, dedupe_key, detail_json, created_at, handled_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING
  `).run(worker.sessionId, worker.id, type, `${worker.id ?? worker.sessionId}:${type}:${key}`, JSON.stringify(detail), new Date(readyAt).toISOString(), handled)
  if (!result.changes) return
  if (type !== 'action' && readyAt === now) db.prepare(`
    UPDATE herdr_sessions SET wake_at = MAX(wake_at, ?), updated_at = ? WHERE id = ?
  `).run(now + 1500, timestamp, worker.sessionId)
  return Number(result.lastInsertRowid)
}

export function needsHerdrInput(db: Connection, worker: WorkerRow, reason: 'startup' | 'blocked' | 'stalled', now = Date.now()) {
  recordHerdrEvent(db, worker, 'needs_input', `${reason}:${worker.seenStateSeq}:${worker.autoStreak}`, {
    reason, stateChangeSeq: worker.seenStateSeq, autoStreak: worker.autoStreak,
  }, now)
}

export function markHerdrExit(db: Connection, worker: WorkerRow, now = Date.now()) {
  db.prepare(`UPDATE herdr_workers SET state = 'exited', updated_at = ?,
    question_message_id = CASE WHEN state = 'completed' THEN NULL ELSE question_message_id END WHERE id = ?`)
    .run(new Date(now).toISOString(), worker.id)
  recordHerdrEvent(db, worker, 'exited', worker.terminalId ?? 'init', {}, now)
}

export function clearHerdrQuestion(db: Connection, worker: WorkerRow, userMessageId: MessageId) {
  const { sessionId, threadId, questionMessageId } = worker
  if (!sessionId || !questionMessageId) return
  const cleared = db.prepare<[string, string, MessageId, string, ThreadId | null], { state: WorkerRow['state'] }>(`
    UPDATE herdr_workers SET question_message_id = NULL, auto_streak = 0, same_block_count = 0, block_hash = NULL,
      updated_at = ? WHERE id = ? AND question_message_id = ? AND status = 'live'
      AND session_id = ? AND session_id IN (SELECT id FROM herdr_sessions WHERE status = 'active' AND thread_id IS ?)
    RETURNING state
  `).get(new Date().toISOString(), worker.id, questionMessageId, sessionId, threadId)
  if (!cleared) return
  if (!resumeHerdrSession(db, sessionId, threadId, userMessageId, questionMessageId)) db.prepare(`UPDATE herdr_sessions SET epoch = epoch + 1,
    wake_at = CASE WHEN needs_attention = 0 THEN 0 ELSE wake_at END WHERE id = ?`).run(sessionId)
  recordHerdrEvent(db, worker, 'user_reply', userMessageId, { userMessageId })
  return cleared.state
}

export function resumeHerdrSession(db: Connection, id: string, threadId: ThreadId | null, userMessageId: MessageId, answeredQuestion?: MessageId) {
  const questions = db.prepare<[string, string, ThreadId | null, MessageId], { id: MessageId; scope: 'worker' | 'session'; beforeReply: number }>(`
    SELECT q.id, q.seq < u.seq AS beforeReply, CASE WHEN ref.json ->> (ref.fullkey || '.scope') = 'session' OR (ref.json ->> (ref.fullkey || '.scope') IS NULL AND (
      q.content GLOB '本段协调已用完 [0-9]* 轮。当前工位：*' OR q.content LIKE ?
    )) THEN 'session' ELSE 'worker' END AS scope
    FROM herdr_sessions s JOIN messages u ON u.thread_id IS s.thread_id JOIN messages q ON q.thread_id IS u.thread_id, json_each(q.refs_json) AS ref
    WHERE s.id = ? AND s.status = 'active' AND s.needs_attention = 1
      AND ref.json ->> (ref.fullkey || '.kind') = 'herdr_question' AND ref.json ->> (ref.fullkey || '.sessionId') = s.id
      AND q.role = 'assistant' AND u.thread_id IS ? AND u.id = ? AND u.role = 'user'
    ORDER BY q.seq DESC
  `).all(`${herdrFailureNoticePrefix}%`, id, threadId, userMessageId)
  const latest = questions[0]
  if (!latest?.beforeReply) return false
  const sessionIds = questions.filter(({ scope }) => scope === 'session').map(({ id }) => id)
  if (answeredQuestion && answeredQuestion !== latest.id && !sessionIds.includes(answeredQuestion)) return false
  const timestamp = new Date().toISOString()
  if (!db.prepare(`
    UPDATE herdr_sessions SET needs_attention = 0, wake_at = 0, epoch = epoch + 1, updated_at = ?
    WHERE id = ? AND thread_id IS ? AND status = 'active' AND needs_attention = 1
  `).run(timestamp, id, threadId).changes) return false
  // The old final-turn escalation marked its pause as worker-scoped even for workers not waiting for input.
  const resumed = db.prepare<[string, string, string, MessageId], WorkerRow>(`
    UPDATE herdr_workers SET question_message_id = NULL, auto_streak = 0, same_block_count = 0, block_hash = NULL, updated_at = ?
    WHERE session_id = ? AND status = 'live' AND (
      question_message_id IN (SELECT value FROM json_each(?))
      OR (question_message_id = ? AND state IN ('working', 'completed'))
    ) RETURNING ${workerColumns}
  `).all(timestamp, id, JSON.stringify(sessionIds), latest.id)
  for (const worker of resumed) {
    if (worker.state === 'starting' || worker.state === 'needs_input') {
      recordHerdrEvent(db, worker, 'needs_input', `resume:${userMessageId}`, { reason: 'resume' })
    }
  }
  if (!answeredQuestion) recordHerdrEvent(db, { id: null, sessionId: id }, 'user_reply', userMessageId, { userMessageId })
  return true
}

export function recordHerdrCompletion(db: Connection, worker: WorkerRow, completionSeq: number | null,
  stateSeq: number | null, now = Date.now()) {
  const key = completionSeq !== null && completionSeq !== worker.seenCompletionSeq
    ? String(completionSeq) : `settled:${stateSeq ?? 'unknown'}:${now}`
  recordHerdrEvent(db, worker, 'completed', key, { completionSeq, stateChangeSeq: stateSeq }, now)
}

const meaningful = (value: string) => value.trim().replace(/\s+/g, ' ')
export const quoteBasis = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('startup_guard') }),
  Schema.Struct({ kind: Schema.Literal('answered_in_context'), quote: nonblankHerdrText }),
])

export function trustedHerdrMessage(message: Pick<Message, 'role' | 'refs'>) {
  return ['user', 'assistant'].includes(message.role) && !message.refs.some((ref) =>
    ref && typeof ref === 'object' && 'kind' in ref && ['herdr_question', 'herdr_incident_digest', 'herdr_watch_report', 'herdr_delivery'].includes(String(ref.kind)))
}

export function authorizedHerdrQuote(quote: string, messages: readonly Pick<Message, 'content' | 'role' | 'refs'>[], documents: readonly string[]) {
  const trusted = messages.filter(trustedHerdrMessage)
  if (quote.trim() && trusted.some(({ role, content }) => role === 'user' && content.trim() === quote.trim())) return true
  const phrase = meaningful(quote)
  if ([...phrase].length < 4 || !/(?:\p{Script=Han}.*\p{Script=Han}|\p{L}{4,})/u.test(phrase)) return false
  return [...trusted.map(({ content }) => content), ...documents].some((text) => meaningful(text).includes(phrase))
}
