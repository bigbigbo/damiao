import type { ProactiveRunsPayload } from '@damiao/contracts'
import { randomUUID } from 'node:crypto'
import type { Connection } from '../../platform/sqlite-store.js'
import { setWake, type Watermarks } from './checkpoint.js'
import { fingerprint } from './context.js'
import type { InferenceTokenUsage } from '../brain/domain.js'
import { dailyUsage, logicalDay } from './gate.js'

type Engine = NonNullable<ProactiveRunsPayload['engine']>
type Link = { screeningRunId?: string; decisionFallback?: string }
type Run = { id: string; seen: Watermarks; watermarks: Watermarks; link?: Link }
type Status = 'quiet' | 'applied' | 'sent' | 'failed' | 'obsolete' | 'blocked'

export function beginRun(db: Connection, now: Date, snapshot: { mainSeq: number; watermarks: Watermarks; seen: Watermarks },
  engine: Engine = 'main', link?: Link): Run {
  const { dayKey } = logicalDay(now)
  const run = { id: randomUUID(), watermarks: snapshot.watermarks, seen: snapshot.seen, link }
  setWake(db, now.getTime())
  db.prepare(`INSERT INTO decision_runs (id,snapshot_key,day_key,engine,rubric,status,watermarks_json,started_at,result_json)
    VALUES (?,?,?,?,?,'running',?,?,?)`).run(run.id, fingerprint([snapshot.watermarks, snapshot.mainSeq]), dayKey,
      engine, engine === 'main' ? 'two-stage-v1' : 'stage-1-screen-v1', JSON.stringify({ seen: run.seen }), now.toISOString(),
      link ? JSON.stringify(link) : null)
  return run
}

export function finishRun(db: Connection, run: Run, now: Date, status: Status, reason: string | null,
  options?: { attempts?: number; consume?: false; yes?: number }) {
  const complete = options?.consume !== false && (status === 'sent' || status === 'applied' || status === 'quiet')
  const result = {
    ...run.link, ...(options?.attempts === undefined ? {} : { attempts: options.attempts }),
    ...(options?.yes === undefined ? {} : { yes: options.yes }),
  }
  setWake(db)
  db.prepare(`UPDATE decision_runs SET status = ?, reason = ?, result_json = ?, watermarks_json = ?, finished_at = ? WHERE id = ?`)
    .run(status, reason ?? run.link?.decisionFallback ?? null, Object.keys(result).length ? JSON.stringify(result) : null,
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
    engine: db.prepare<[], Engine>(`SELECT engine FROM decision_runs
      WHERE engine IN ('main','gemini','jev') ORDER BY rowid DESC LIMIT 1`).pluck().get() ?? null,
    dayKey, inputTokens: input, outputTokens: output, costMicroUsd: microUsd,
    sent: db.prepare<[string], number>('SELECT COUNT(*) FROM deliveries WHERE sent_at >= ?').pluck().get(start)!,
    runs: db.prepare<[], { id: string; engine: string; status: string; reason: string | null; startedAt: string; finishedAt: string | null }>(
      `SELECT id, engine, status, reason, started_at AS startedAt, finished_at AS finishedAt
        FROM decision_runs ORDER BY rowid DESC LIMIT 12`).all(),
  }
}
