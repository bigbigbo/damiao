import { migrateV24ToV25Sql, migrateV25ToV26Sql, proactiveFeedWindowMs } from './schema.js'
import type { Connection } from './sqlite-store.js'
import { defaultProactiveUsdCap } from '../contexts/proactive/preferences.js'

const retainedLoopSql = `
  l.trust = 'explicit' OR l.fulfillment = 1 OR l.engaged_at IS NOT NULL
  OR COALESCE(l.source_key, '') NOT LIKE 'sensor:%' OR c.loop_id IS NOT NULL
`
const activeContinuationJoin = `
  LEFT JOIN loop_continuations c ON c.loop_id = l.id AND c.status IN ('armed', 'running', 'waiting', 'escalated')
`

export function migrateProactive(db: Connection, now = new Date()): void {
  db.exec(migrateV24ToV25Sql)

  db.prepare(`
    WITH eligible AS (
      SELECT rowid, min(COALESCE(julianday(timestamp), julianday(ingested_at)), julianday(ingested_at), julianday(?))
        + ? AS expiry
      FROM ambient_fragments WHERE ingested_at > ?
    )
    UPDATE ambient_fragments
    SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', eligible.expiry), baseline = 1
    FROM eligible WHERE ambient_fragments.rowid = eligible.rowid AND eligible.expiry > julianday(?)
  `).run(now.toISOString(), proactiveFeedWindowMs / 86_400_000,
    new Date(now.getTime() - proactiveFeedWindowMs).toISOString(), now.toISOString())

  // Keep the legacy IDs and keys, but don't guess which tasks that share an object are the same obligation.
  const imported = db.prepare(`
    INSERT INTO todos (id, legacy_ref, title, subject, intent_key, material_key, origin, state, owner, completion,
      report_required, due_at, snoozed_until, binding_json, evidence_json, closed_at, close_reason, created_at, updated_at)
    SELECT l.id,
      CASE WHEN l.source_key LIKE 'focus:%' AND l.source_key NOT LIKE 'focus:title:%' THEN substr(l.source_key, 7) END,
      l.title, 'legacy:' || l.id, 'todo', COALESCE(l.told_digest, l.ask_digest, l.id),
      l.trust,
      CASE l.state WHEN 'closed' THEN 'done' WHEN 'soft_closed' THEN 'done' WHEN 'dropped' THEN 'dismissed' ELSE 'open' END,
      CASE l.court WHEN 'me' THEN 'assistant' WHEN 'you' THEN 'user' ELSE 'external' END,
      'manual', l.fulfillment, l.due_at,
      CASE WHEN l.state = 'someday' THEN '9999-12-31T23:59:59.999Z' ELSE l.surface_after END,
      json_object('sourceUrl', l.source_url, 'legacySourceKey', l.source_key, 'court', l.court, 'closeBy', l.close_by,
        'objectKeys', (SELECT json_group_array(object_key) FROM
          (SELECT object_key FROM loop_objects WHERE loop_id = l.id ORDER BY object_key)),
        'legacyProbe', CASE WHEN l.probe_kind IS NOT NULL THEN json_object('kind', l.probe_kind, 'args',
          CASE WHEN json_valid(l.probe_args_json) THEN json(l.probe_args_json) END) END),
      json_object('legacyState', l.state, 'legacySnoozedUntil', l.surface_after, 'toldDigest', l.told_digest,
        'observations', (SELECT json_group_array(json_object(
          'id', id, 'objectKey', object_key, 'probe', probe, 'level', level, 'verdict', verdict,
          'actorIsSelf', actor_is_self, 'summary', summary, 'digest', digest, 'observedAt', observed_at))
          FROM (SELECT * FROM evidence WHERE loop_id = l.id ORDER BY observed_at DESC, id LIMIT 20)),
        'deliverySeeds', (SELECT json_group_array(json_object('digest', digest, 'at', at, 'messageId', message_id))
          FROM (SELECT digest, at, meta_json ->> '$.messageId' AS message_id FROM touches
            WHERE loop_id = l.id AND shadow = 0 AND digest IS NOT NULL
              AND (exposed_at IS NOT NULL OR EXISTS (SELECT 1 FROM messages WHERE id = touches.meta_json ->> '$.messageId'))
            ORDER BY at DESC, id LIMIT 20)),
        'continuation', CASE WHEN c.loop_id IS NOT NULL THEN json_object(
          'goal', c.prompt, 'previousStatus', c.status, 'hopsUsed', c.hops_used, 'maxHops', c.max_hops,
          'maxDurationMinutes', c.max_duration_minutes, 'deadlineAt', c.deadline_at, 'stageNote', c.stage_note,
          'lastSummary', c.last_summary, 'needsReconfirmation', json('true')) END),
      CASE WHEN l.state IN ('closed', 'soft_closed', 'dropped') THEN COALESCE(l.closed_at, l.updated_at) END,
      CASE WHEN l.state IN ('closed', 'soft_closed', 'dropped') THEN COALESCE(l.close_note, l.closed_by, l.state) END,
      l.created_at, l.updated_at
    FROM loops l ${activeContinuationJoin} WHERE ${retainedLoopSql}
  `).run().changes
  const expected = db.prepare<[], number>(`
    SELECT COUNT(*) FROM loops l ${activeContinuationJoin} WHERE ${retainedLoopSql}
  `).pluck().get()
  if (imported !== expected) throw new Error('Database v25 migration did not import all retained Todos')

  db.exec(`
    INSERT INTO background_token_usage (day_key, tokens)
    SELECT day_key, SUM(tokens_total) FROM (
      SELECT date(created_at, 'localtime', '-4 hours') AS day_key, tokens_total
      FROM proactive_token_usage WHERE kind IN ('memory_consolidation', 'agent_patrol')
      UNION ALL
      SELECT date(at, 'localtime', '-4 hours'), tokens
      FROM touches WHERE shadow = 0 AND tokens > 0 AND meta_json ->> '$.background' IN ('memory_consolidation', 'agent_patrol')
    )
    WHERE day_key IS NOT NULL GROUP BY day_key;
  `)
}

export function repairLegacyProactiveTodos(db: Connection, now: Date): void {
  const iso = now.toISOString()
  db.prepare(`
    WITH imported AS (
      SELECT t.id, l.source_key LIKE 'sensor:%' AND l.engaged_at IS NULL AND l.fulfillment = 0
        AND t.evidence_json ->> '$.continuation' IS NULL AS unclaimed_sensor
      FROM todos t JOIN loops l ON l.id = t.id
      WHERE t.subject = 'legacy:' || l.id AND t.version = 1 AND t.state = 'open' AND t.completion = 'manual'
        AND t.evidence_json ->> '$.legacyState' = l.state
    )
    UPDATE todos SET state = 'faded',
      origin = CASE WHEN imported.unclaimed_sensor THEN 'inferred' ELSE todos.origin END,
      closed_at = ?, updated_at = ?, version = version + 1, close_reason = 'legacy_unconfirmed',
      evidence_json = json_set(evidence_json, '$.reviewNote', 'Archived an unconfirmed legacy item; it can be reopened.')
    FROM imported WHERE todos.id = imported.id
      AND (imported.unclaimed_sensor OR todos.evidence_json ->> '$.legacyState' = 'presumed_done')
  `).run(iso, iso)
  db.prepare(`UPDATE focus SET ended_at = ?, version = version + 1
    WHERE ended_at IS NULL AND todo_id IN (SELECT id FROM todos WHERE close_reason = 'legacy_unconfirmed')`).run(iso)
}

export function migrateProactiveAgent(db: Connection, now = new Date()): void {
  db.exec(migrateV25ToV26Sql)
  repairLegacyProactiveTodos(db, now)
  db.prepare(`UPDATE proactive_preferences SET config_json = json_set(config_json, '$.dailyUsdCap', ?)
    WHERE config_json ->> '$.dailyUsdCap' = 0.25`).run(defaultProactiveUsdCap)
}
