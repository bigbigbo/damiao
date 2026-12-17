import { createHash } from 'node:crypto'
import type { ProactiveFeed, ProactiveTodo, WorldFact } from '@damiao/contracts'
import type { Connection } from '../../platform/sqlite-store.js'
import { dirtyVector } from './checkpoint.js'
import type { DecisionGroup } from './decision.js'
import { evidenceBinding, feedEvidenceReader, todoEvidence, type EvidenceBinding } from './evidence.js'
import { excludedAttribution, readFeedPage } from './feeds.js'
import { readState } from './service.js'

export const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function mainStatus(db: Connection) {
  return db.prepare<[], { seq: number; replyAt: string | null; unanswered: number }>(`
    WITH latest AS (
      SELECT COALESCE(MAX(seq), 0) AS seq, MAX(created_at) FILTER (WHERE role = 'assistant') AS replyAt,
        MAX(seq) FILTER (WHERE role = 'user') AS userSeq
      FROM messages WHERE thread_id IS NULL
    )
    SELECT seq, replyAt, EXISTS (
      SELECT 1 FROM messages u WHERE u.seq = latest.userSeq AND NOT EXISTS (
        SELECT 1 FROM messages a, json_each(a.refs_json) r
        WHERE a.seq > u.seq AND a.thread_id IS NULL AND a.role = 'assistant'
          AND CASE WHEN r.type = 'object' THEN r.value END ->> '$.kind' = 'reply_to'
          AND ((CASE WHEN r.type = 'object' THEN r.value END ->> '$.messageId') = u.id OR EXISTS (
            SELECT 1 FROM events e WHERE e.type = 'message.read' AND e.entity_id = u.id
              AND e.summary_json ->> '$.note' = '已实时插话并入当前推理回合'
              AND e.created_at <= a.created_at))
      )
    ) AS unanswered FROM latest`).get()!
}

const recentMain = (db: Connection) => db.prepare(`
  SELECT seq, role, content, created_at AS at FROM messages
  WHERE thread_id IS NULL AND role IN ('user', 'assistant') AND seq >= COALESCE(
    (SELECT MIN(seq) FROM (SELECT seq FROM messages WHERE thread_id IS NULL AND role = 'user' ORDER BY seq DESC LIMIT 8)),
    (SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE thread_id IS NULL))
  ORDER BY seq`).all()

const activeWork = (db: Connection) => db.prepare(`
  SELECT s.id, s.goal, s.needs_attention AS needsAttention, s.roots_json AS roots, s.updated_at AS updatedAt,
    (SELECT json_group_array(target) FROM (
      SELECT DISTINCT COALESCE(w.repo_root, w.cwd) AS target FROM herdr_workers w
      WHERE w.session_id = s.id AND w.status <> 'released' AND w.state <> 'exited' ORDER BY target
    )) AS occupied
  FROM herdr_sessions s WHERE s.status = 'active' ORDER BY s.id`).all()

export interface Candidate extends DecisionGroup {
  readonly subject: string
  readonly intentKey: string
  readonly materialKey: string
  readonly feed?: ProactiveFeed
  readonly todo?: ProactiveTodo
  readonly fact?: WorldFact
  readonly mutable?: boolean
  readonly binding?: EvidenceBinding
}

export function readSnapshot(db: Connection, now: Date, authorization: {
  sources: Parameters<typeof readFeedPage>[2]; identity: string
}) {
  const watermarks = dirtyVector(db)
  const mainSeq = mainStatus(db).seq
  const snapshotMaxSeq = db.prepare<[], number>('SELECT COALESCE(MAX(rowid), 0) FROM ambient_fragments').pluck().get()!
  const { todos, focus, facts: storedFacts, preferences } = readState(db, now)
  const feedEvidence = feedEvidenceReader(db)
  const bindings = new Map(authorization.sources.map((pair) => [pair.sensorId, pair]))
  const attribution = db.prepare<[string], Pick<ProactiveFeed, 'source' | 'sensorId' | 'connectorId' | 'channelId' | 'sender'>>(
    'SELECT source, sensor_id AS sensorId, connector_id AS connectorId, thread_id AS channelId, sender FROM ambient_fragments WHERE id = ?')
  const facts = storedFacts.filter(({ sourceRef }) => {
    if (!sourceRef?.startsWith('feed:')) return true
    const origin = attribution.get(sourceRef.slice(5))
    if (!origin?.sensorId || excludedAttribution(origin, preferences.excludedSources)) return false
    const active = bindings.get(origin.sensorId)
    const { bindingId } = feedEvidence(sourceRef.slice(5))
    return active && active.connectorId === origin.connectorId && (!bindingId || active.bindingId === bindingId)
  })
  const deliveries = db.prepare<[string]>(`SELECT d.subject, d.intent_key AS intentKey, d.material_key AS materialKey,
    d.sent_at AS sentAt, m.content FROM deliveries d JOIN messages m ON m.id = d.message_id
    WHERE d.sent_at >= ? ORDER BY d.sent_at DESC`).all(new Date(now.getTime() - 7 * 86_400_000).toISOString())
  const work = activeWork(db)
  const feeds = new Map<string, { subject: string; materialKey: string; rows: ProactiveFeed[]; mutable: boolean; binding?: EvidenceBinding }>()
  let before: number | undefined
  do {
    const page = readFeedPage(db, now, authorization.sources, { limit: 100, ...(before === undefined ? {} : { before }) }, snapshotMaxSeq)
    for (const feed of page.feeds) {
      const evidence = feedEvidence(feed.id)
      const { observation, mutable, bindingId } = evidence
      if (bindingId && (!feed.sensorId || bindings.get(feed.sensorId)?.bindingId !== bindingId)) continue
      const subject = `feed:${fingerprint([feed.sensorId, bindingId ?? feed.connectorId, feed.source, observation?.objectKey ?? feed.channelId])}`
      const materialKey = fingerprint(observation ? ['state', observation.materialKey]
        : [mutable ? 'legacy_state' : 'historical', feed.content.normalize('NFKC').replace(/\s+/gu, ' ').trim()])
      const key = `${subject}:${materialKey}`
      const group = feeds.get(key)
      if (group) group.rows.push(feed)
      else feeds.set(key, { subject, materialKey, rows: [feed], mutable, binding: evidenceBinding(feed, evidence) })
    }
    before = page.nextBefore ?? undefined
  } while (before !== undefined)
  const groups: Candidate[] = []
  for (const { subject, materialKey, rows, mutable, binding } of feeds.values()) {
    const feed = rows[0]!
    groups.push({ id: `c${groups.length + 1}`, subject, intentKey: 'notice', materialKey, feed, mutable, binding,
      summary: `${feed.source} ${feed.channelId} ${feed.occurredAt}: ${feed.content.slice(0, 100)}`,
      text: JSON.stringify(rows.map(({ source, sender, occurredAt, content }) => ({ source, sender, occurredAt, content }))) })
  }
  const completionCondition = db.prepare<[string], string>(`SELECT json_extract(evidence_json, '$.completionCondition')
    FROM todos WHERE id = ?`).pluck()
  for (const todo of todos) if (todo.state === 'open' && !todo.needsReconfirmation
    && (!todo.snoozedUntil || todo.snoozedUntil <= now.toISOString())) {
    groups.push({ id: `c${groups.length + 1}`, subject: todo.subject, intentKey: todo.intentKey, materialKey: todo.materialKey,
      summary: todo.title, text: JSON.stringify({ ...todo, completionCondition: completionCondition.get(todo.id) }), todo,
      reportRequired: todo.reportRequired, binding: todoEvidence(db, todo.id) })
  }
  for (const fact of facts) groups.push({ id: `c${groups.length + 1}`, subject: `fact:${fact.id}`, intentKey: 'notice',
    materialKey: fingerprint([fact.summary, fact.deadlineAt]), summary: fact.summary, text: JSON.stringify(fact), fact })
  const suppressed = new Set(db.prepare<[string], string>(`SELECT DISTINCT v.value FROM decision_runs r, json_each(r.result_json, '$.covered') v
    WHERE r.status IN ('quiet','applied','sent') AND r.started_at >= ?`).pluck()
    .all(new Date(now.getTime() - 3 * 86_400_000).toISOString()))
  const known = db.prepare<[string, string, string]>('SELECT 1 FROM deliveries WHERE subject = ? AND intent_key = ? AND material_key = ?')
  const shared = { now: now.toISOString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, focus,
    todos: todos.filter(({ state }) => state === 'open'), facts,
    recentMain: recentMain(db), activeWork: work, deliveries, rules: preferences.rules }
  return { watermarks, mainSeq, snapshotMaxSeq, workKey: fingerprint(work), authorization: authorization.identity, shared,
    groups: groups.filter((item) => !suppressed.has(candidateKey(item)) && !known.get(item.subject, item.intentKey, item.materialKey)) }
}

export type Snapshot = ReturnType<typeof readSnapshot>
export const candidateKey = (item: Candidate) => fingerprint([item.subject, item.intentKey, item.materialKey])
export const currentWorkKey = (db: Connection) => fingerprint(activeWork(db))
