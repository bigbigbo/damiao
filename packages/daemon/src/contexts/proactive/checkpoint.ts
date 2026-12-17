import type { Connection } from '../../platform/sqlite-store.js'

export type Watermarks = { feedSeq: number; focusRev: number; factsRev: number; todoRev: number; preferenceRev: number }
export const initialWatermarks: Watermarks = { feedSeq: 0, focusRev: 0, factsRev: 0, todoRev: 0, preferenceRev: 0 }

export function dirtyVector(db: Connection): Watermarks {
  return db.prepare<[], Watermarks>(`
    SELECT feed_seq AS feedSeq, focus_rev AS focusRev, facts_rev AS factsRev,
      COALESCE((SELECT MAX(seq) FROM events WHERE type = 'proactive.changed' AND entity_id = 'todos'), 0) AS todoRev,
      COALESCE((SELECT MAX(seq) FROM events WHERE type = 'proactive.changed' AND entity_id = 'preferences'), 0) AS preferenceRev
    FROM proactive_checkpoint WHERE id = 1`).get()!
}

export const sameWatermarks = (a: Watermarks | undefined, b: Watermarks) =>
  a !== undefined && a.feedSeq === b.feedSeq && a.focusRev === b.focusRev && a.factsRev === b.factsRev
    && a.todoRev === b.todoRev && a.preferenceRev === b.preferenceRev

export function setWake(db: Connection, value?: number) {
  const iso = value === undefined ? null : new Date(value).toISOString()
  db.prepare('UPDATE proactive_checkpoint SET wake_at = ? WHERE id = 1 AND wake_at IS NOT ?').run(iso, iso)
}

export function readProgress(db: Connection) {
  const timer = db.prepare<[], { lastPatrolAt: string | null; wakeAt: string | null }>(`
    SELECT last_patrol_at AS lastPatrolAt, wake_at AS wakeAt FROM proactive_checkpoint WHERE id = 1`).get()!
  const cursor = db.prepare<[], { seq: number; fence: string }>(`
    SELECT seq, summary_json ->> '$.fence' AS fence FROM events WHERE type = 'proactive.changed' AND entity_id = 'preferences'
      AND summary_json ->> '$.resumed' = 1 ORDER BY seq DESC LIMIT 1`).get()
  const saved = db.prepare<[], string>(`SELECT watermarks_json FROM decision_runs
    WHERE status IN ('quiet','applied','sent') AND json_type(watermarks_json, '$.consumed') = 'object'
    ORDER BY rowid DESC LIMIT 1`).pluck().get()
  const evaluated: Watermarks = saved ? JSON.parse(saved).consumed : initialWatermarks
  const fence: Watermarks = cursor ? { ...JSON.parse(cursor.fence), preferenceRev: cursor.seq } : initialWatermarks
  // A resume fence discards old pending work; it never advances the write-side counters.
  const consumed = {
    feedSeq: Math.max(evaluated.feedSeq, fence.feedSeq), focusRev: Math.max(evaluated.focusRev, fence.focusRev),
    factsRev: Math.max(evaluated.factsRev, fence.factsRev), todoRev: Math.max(evaluated.todoRev, fence.todoRev),
    preferenceRev: Math.max(evaluated.preferenceRev, fence.preferenceRev),
  }
  const failed = db.prepare<[], { status: string; marks: string; result: string | null }>(`
    SELECT status, watermarks_json AS marks, result_json AS result FROM decision_runs ORDER BY rowid DESC LIMIT 1`).get()
  const vector = dirtyVector(db)
  const attempts = failed?.status === 'failed' && sameWatermarks(JSON.parse(failed.marks).seen, vector)
    ? Number(JSON.parse(failed.result ?? '{}').attempts ?? 0) : 0
  return { ...timer, vector, consumed, resumedAt: cursor?.seq ?? 0, attempts }
}
