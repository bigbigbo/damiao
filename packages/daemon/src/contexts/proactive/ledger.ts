import { randomUUID } from 'node:crypto'
import type { Connection } from '../../platform/sqlite-store.js'
import { setWake, type Watermarks } from './checkpoint.js'
import { fingerprint } from './context.js'
import type { InferenceTokenUsage } from '../brain/domain.js'
import { dailyUsage, logicalDay } from './gate.js'

export type Run = { id: string; seen: Watermarks; watermarks: Watermarks }
type Status = 'quiet' | 'applied' | 'sent' | 'failed' | 'obsolete' | 'blocked'

export function beginRun(db: Connection, now: Date, snapshot: { mainSeq: number; watermarks: Watermarks; seen: Watermarks }): Run {
  const { dayKey } = logicalDay(now)
  const run = { id: randomUUID(), watermarks: snapshot.watermarks, seen: snapshot.seen }
  setWake(db, now.getTime())
  db.prepare(`INSERT INTO decision_runs (id,snapshot_key,day_key,engine,rubric,status,watermarks_json,started_at)
    VALUES (?,?,?, 'main','two-stage-v1','running',?,?)`).run(run.id, fingerprint([snapshot.watermarks, snapshot.mainSeq]), dayKey,
      JSON.stringify({ seen: run.seen }), now.toISOString())
  return run
}

export function finishRun(db: Connection, run: Run, now: Date, status: Status, reason: string | null, attempts?: number) {
  const complete = status === 'sent' || status === 'applied' || status === 'quiet'
  setWake(db)
  db.prepare(`UPDATE decision_runs SET status = ?, reason = ?, result_json = ?, watermarks_json = ?, finished_at = ? WHERE id = ?`)
    .run(status, reason, attempts === undefined ? null : JSON.stringify({ attempts }),
      JSON.stringify({ seen: run.seen, ...(complete ? { consumed: run.watermarks } : {}) }), now.toISOString(), run.id)
}

export function recordUsage(db: Connection, run: Run, usage: InferenceTokenUsage) {
  const count = (n: number) => Number.isFinite(n) ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(n))) : 0
  db.prepare(`UPDATE decision_runs SET input_tokens = MAX(input_tokens, ?), output_tokens = MAX(output_tokens, ?),
    cost_micro_usd = MAX(cost_micro_usd, ?), effective_tokens = MAX(effective_tokens, ?) WHERE id = ?`)
    .run(count(Math.max(usage.input + usage.cacheRead + usage.cacheWrite, usage.total - usage.output)),
      count(usage.output), count(usage.costMicroUsd ?? 0), count(usage.effective), run.id)
}

export function diagnostics(db: Connection, now: Date) {
  const { dayKey, start } = logicalDay(now)
  const { input, output, microUsd } = dailyUsage(db, dayKey)
  return {
    engine: 'main' as const, dayKey, inputTokens: input, outputTokens: output, costMicroUsd: microUsd,
    sent: db.prepare<[string], number>('SELECT COUNT(*) FROM deliveries WHERE sent_at >= ?').pluck().get(start)!,
    runs: db.prepare<[], { id: string; engine: string; status: string; reason: string | null; startedAt: string; finishedAt: string | null }>(
      `SELECT id, engine, status, reason, started_at AS startedAt, finished_at AS finishedAt
        FROM decision_runs ORDER BY rowid DESC LIMIT 12`).all(),
  }
}
