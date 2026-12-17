import { Effect, Semaphore } from 'effect'
import type { SqliteStore } from '../../platform/sqlite-store.js'
import { readLegacyConfig } from '../proactive/preferences.js'
import { InferenceError, TOKEN_BUDGET_EXHAUSTED_MESSAGE } from './domain.js'

export async function readBackgroundTokenCap(directory: string) {
  const [background, oldAttention] = await Promise.all([
    readLegacyConfig(directory, 'proactivity-config.json'),
    readLegacyConfig(directory, 'attention-config.json'),
  ])
  const limit = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
  return Math.min(limit(background.dailyTokenBudget, 50_000), limit(oldAttention.dailyTokenCap, 1_000_000))
}

function dayKey(now: Date) {
  const day = new Date(now)
  day.setHours(day.getHours() - 4)
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map((n) => String(n).padStart(2, '0')).join('-')
}

export const makeBackgroundBudget = (store: SqliteStore['Service'], cap: () => number, now = () => new Date()) =>
  Effect.gen(function* () {
    const permit = yield* Semaphore.make(1)
    return <A, E, R>(run: (tokens: number, report: (used: number) => void) => Effect.Effect<A, E, R>) =>
      permit.withPermit(Effect.gen(function* () {
        const key = dayKey(now())
        const used = yield* store.read((db) => db.prepare<[string], number>(
          'SELECT tokens FROM background_token_usage WHERE day_key = ?',
        ).pluck().get(key) ?? 0)
        const remaining = cap() - used
        if (remaining <= 0) return yield* new InferenceError({ message: TOKEN_BUDGET_EXHAUSTED_MESSAGE })
        let spent = 0
        return yield* Effect.suspend(() => run(remaining, (tokens) => {
          if (Number.isFinite(tokens)) spent = Math.max(spent, Math.ceil(tokens))
        })).pipe(Effect.ensuring(Effect.suspend(() => spent === 0 ? Effect.void : store.write(({ db }) => {
          db.prepare(`INSERT INTO background_token_usage(day_key, tokens) VALUES (?, ?)
            ON CONFLICT(day_key) DO UPDATE SET tokens = tokens + excluded.tokens`).run(key, spent)
        }).pipe(Effect.orDie))))
      }))
  })

export const startMemoryClock = <R>(run: () => Effect.Effect<unknown, never, R>, intervalMs = 15 * 60_000) =>
  Effect.forever(Effect.suspend(run).pipe(Effect.andThen(Effect.sleep(Math.max(1, intervalMs))))).pipe(Effect.forkScoped)
