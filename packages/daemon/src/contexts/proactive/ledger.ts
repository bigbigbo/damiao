import { randomUUID } from 'node:crypto'
import type { Connection } from '../../platform/sqlite-store.js'
import { setWake, type Watermarks } from './checkpoint.js'
import { fingerprint, type Snapshot } from './context.js'
import type { Account, DecisionPort, Usage } from './decision.js'
import { dailyUsage, logicalDay } from './gate.js'
import { readPreferences } from './preferences.js'

export class HoldRun extends Error {
  constructor(readonly reason: string, readonly wakeAt?: number) { super(reason) }
}

export type Run = { id: string; dayKey: string; watermarks: Watermarks }
type Status = 'quiet' | 'applied' | 'sent' | 'failed' | 'obsolete' | 'blocked'
type WriteDb = <A>(write: (db: Connection) => A) => Promise<A>

export function beginRun(db: Connection, now: Date, snapshot: Pick<Snapshot, 'mainSeq' | 'watermarks' | 'snapshotMaxSeq'>, engine: string): Run {
  const { dayKey } = logicalDay(now)
  const run = { id: randomUUID(), dayKey, watermarks: snapshot.watermarks }
  setWake(db, now.getTime())
  db.prepare(`INSERT INTO decision_runs (id,snapshot_key,day_key,engine,rubric,status,watermarks_json,started_at)
    VALUES (?,?,?,?, 'funnel-v1','running',?,?)`).run(run.id, fingerprint([snapshot.watermarks, snapshot.mainSeq, snapshot.snapshotMaxSeq]), dayKey, engine,
      JSON.stringify({ seen: run.watermarks }), now.toISOString())
  return run
}

export function finishRun(db: Connection, run: Run, now: Date, status: Status, reason: string | null, covered: readonly string[] = [], attempts?: number) {
  const complete = status === 'sent' || status === 'applied' || status === 'quiet'
  setWake(db)
  db.prepare(`UPDATE decision_runs SET status = ?, reason = ?, result_json = ?, watermarks_json = ?, finished_at = ? WHERE id = ?`)
    .run(status, reason, JSON.stringify({ covered, ...(attempts === undefined ? {} : { attempts }) }),
      JSON.stringify({ seen: run.watermarks, ...(complete ? { consumed: run.watermarks } : {}) }), now.toISOString(), run.id)
}

const valid = (u: Usage) => [u.input, u.output, u.microUsd].every((n) => Number.isSafeInteger(n) && n >= 0)

/** Book the worst case before dispatch so a crash or a response without usage is not free. */
export function accountFor(write: WriteDb, run: Run, now: () => Date): Account {
  const book = (db: Connection, usage: Usage) => db.prepare(`UPDATE decision_runs SET
    input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, cost_micro_usd = cost_micro_usd + ? WHERE id = ?`)
    .run(usage.input, usage.output, usage.microUsd, run.id)
  return async (upper, call) => {
    if (!valid(upper)) throw new HoldRun('over_budget')
    await write((db) => {
      const time = now()
      const preferences = readPreferences(db, time)
      const { dayKey, end } = logicalDay(time)
      if (!preferences.enabled || preferences.muted) throw new HoldRun('muted')
      if (dayKey !== run.dayKey) throw new HoldRun('day_changed', time.getTime())
      const used = dailyUsage(db, dayKey)
      if (used.input + used.output + upper.input + upper.output > 1_000_000
        || used.microUsd + upper.microUsd > Math.floor(preferences.dailyUsdCap * 1_000_000)) throw new HoldRun('over_budget', end)
      book(db, upper)
    })
    let actual = upper
    try {
      return await call((usage) => {
        if (!valid(usage)) throw new Error('invalid_usage')
        actual = usage
        if (usage.input > upper.input || usage.output > upper.output || usage.microUsd > upper.microUsd) {
          throw new HoldRun('over_budget', logicalDay(now()).end)
        }
      })
    } finally {
      await write((db) => book(db, { input: actual.input - upper.input, output: actual.output - upper.output,
        microUsd: actual.microUsd - upper.microUsd }))
    }
  }
}

export function diagnostics(db: Connection, now: Date, engine: DecisionPort['id'] | null) {
  const { dayKey, start } = logicalDay(now)
  const { input, output, microUsd } = dailyUsage(db, dayKey)
  return {
    engine, dayKey, inputTokens: input, outputTokens: output, costMicroUsd: microUsd,
    sent: db.prepare<[string], number>('SELECT COUNT(*) FROM deliveries WHERE sent_at >= ?').pluck().get(start)!,
    runs: db.prepare<[], { id: string; engine: string; status: string; reason: string | null; startedAt: string; finishedAt: string | null }>(
      `SELECT id, engine, status, reason, started_at AS startedAt, finished_at AS finishedAt
        FROM decision_runs ORDER BY rowid DESC LIMIT 12`).all(),
  }
}
