import { createHash } from 'node:crypto'
import type { Connection } from '../../platform/sqlite-store.js'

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
        SELECT 1 FROM events e WHERE e.entity_id = u.id AND e.type IN ('message.read', 'brain.failed')
      ) AND NOT EXISTS (
        SELECT 1 FROM messages a, json_each(a.refs_json) r
        WHERE a.seq > u.seq AND a.thread_id IS NULL AND a.role = 'assistant'
          AND CASE WHEN r.type = 'object' THEN r.value END ->> '$.kind' = 'reply_to'
          AND CASE WHEN r.type = 'object' THEN r.value END ->> '$.messageId' = u.id
      )
    ) AS unanswered FROM latest`).get()!
}
