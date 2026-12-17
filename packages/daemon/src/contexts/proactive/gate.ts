import type { Connection } from '../../platform/sqlite-store.js'
import type { Candidate } from './context.js'
import { mainStatus } from './context.js'
import type { Usage } from './decision.js'
import { readPreferences } from './preferences.js'

const MINUTE = 60_000
export function logicalDay(now: Date) {
  const start = new Date(now)
  if (start.getHours() < 4) start.setDate(start.getDate() - 1)
  start.setHours(4, 0, 0, 0)
  const end = new Date(start)
  end.setDate(end.getDate() + 1)
  const dayKey = [start.getFullYear(), start.getMonth() + 1, start.getDate()].map((n) => String(n).padStart(2, '0')).join('-')
  return { dayKey, start: start.toISOString(), end: end.getTime() }
}

export function dailyUsage(db: Connection, dayKey: string) {
  return db.prepare<[string], Usage>(`SELECT COALESCE(SUM(input_tokens),0) AS input,
    COALESCE(SUM(output_tokens),0) AS output, COALESCE(SUM(cost_micro_usd),0) AS microUsd
    FROM decision_runs WHERE day_key = ?`).get(dayKey)!
}

export type GatePorts = {
  readonly activeTurns: () => number
  readonly presence: { snapshot(now: number): { lastInteractionAt: number; composingUntil: number } }
}
type Hold = { reason: string; wakeAt?: number }

export function gate(db: Connection, now: Date, ports: GatePorts, candidate?: Candidate, mode = 'quiet'): Hold | undefined {
  const preferences = readPreferences(db, now)
  if (!preferences.enabled || preferences.muted) return { reason: 'muted' }
  const ms = now.getTime()
  const main = mainStatus(db)
  const { lastInteractionAt, composingUntil } = ports.presence.snapshot(ms)
  const guard = Math.max(lastInteractionAt ? lastInteractionAt + 15_000 : 0, composingUntil,
    main.replyAt ? Date.parse(main.replyAt) + 120_000 : 0)
  if (ports.activeTurns() || main.unanswered || guard > ms) return { reason: 'busy', wakeAt: Math.max(guard, ms + 1000) }
  const day = logicalDay(now)
  const usage = dailyUsage(db, day.dayKey)
  const usdCap = Math.floor(preferences.dailyUsdCap * 1_000_000)
  if (usage.input + usage.output > 1_000_000 || usage.microUsd > usdCap
    || !candidate && (usage.input + usage.output === 1_000_000 || usage.microUsd === usdCap)) {
    return { reason: 'over_budget', wakeAt: day.end }
  }
  const sends = db.prepare<[string], { sent: number; rings: number }>(`SELECT COUNT(*) AS sent,
    COUNT(*) FILTER (WHERE mode = 'ring') AS rings FROM deliveries WHERE sent_at >= ?`).get(day.start)!
  if (sends.sent >= preferences.dailyMessages) return { reason: 'quota', wakeAt: day.end }
  if (mode === 'ring' && sends.rings >= 1) return { reason: 'ring_quota' }
  const last = db.prepare<[], string>('SELECT MAX(sent_at) FROM deliveries').pluck().get()
  if (last && Date.parse(last) + 30 * MINUTE > ms) return { reason: 'cooldown', wakeAt: Date.parse(last) + 30 * MINUTE }
  if (candidate) {
    if (db.prepare('SELECT 1 FROM deliveries WHERE subject = ? AND intent_key = ? AND material_key = ?')
      .get(candidate.subject, candidate.intentKey, candidate.materialKey)) return { reason: 'duplicate' }
    const previous = db.prepare<[string], string>('SELECT MAX(sent_at) FROM deliveries WHERE subject = ?').pluck().get(candidate.subject)
    if (previous && Date.parse(previous) + 360 * MINUTE > ms) return { reason: 'subject_cooldown' }
  }
}
