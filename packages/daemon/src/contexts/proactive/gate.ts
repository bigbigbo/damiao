import type { Connection } from '../../platform/sqlite-store.js'
import { mainStatus } from './context.js'
import { localDateKey, parseProactivePreferences, type ProactivePreferenceLimits } from './preference-file.js'
import { readPreferences } from './preferences.js'

const minute = 60_000
const week = 7 * 86_400_000

export function logicalDay(now: Date) {
  const start = new Date(now)
  if (start.getHours() < 4) start.setDate(start.getDate() - 1)
  start.setHours(4, 0, 0, 0)
  const end = new Date(start)
  end.setDate(end.getDate() + 1)
  return { dayKey: localDateKey(start), start: start.toISOString(), end: end.getTime() }
}

export function dailyUsage(db: Connection, dayKey: string) {
  return db.prepare<[string], { input: number; output: number; microUsd: number; effective: number }>(`SELECT COALESCE(SUM(input_tokens),0) AS input,
    COALESCE(SUM(output_tokens),0) AS output, COALESCE(SUM(cost_micro_usd),0) AS microUsd,
    COALESCE(SUM(effective_tokens),0) AS effective
    FROM decision_runs WHERE day_key = ?`).get(dayKey)!
}

function midnight(now: Date) {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  return start
}

export function proactiveVolume(db: Connection, now: Date, file: ProactivePreferenceLimits, dailyMessages: number) {
  const count = db.prepare<[string, string], number>('SELECT COUNT(*) FROM deliveries WHERE sent_at >= ? AND sent_at <= ?').pluck()
  const iso = now.toISOString()
  const today = count.get(midnight(now).toISOString(), iso)!
  const { daily } = file
  return {
    sent: { today, lastSevenDays: count.get(new Date(now.getTime() - week + 1).toISOString(), iso)! },
    limits: {
      daily: daily === undefined ? dailyMessages : Math.min(100, daily),
      dailyWindowStart: daily === undefined ? '04:00 local' : '00:00 local',
      sentInDailyWindow: daily === undefined ? count.get(logicalDay(now).start, iso)! : today,
      weekly: file.weekly ?? null,
    },
  }
}

export type GatePorts = {
  readonly activeTurns: () => number
  readonly presence: { snapshot(now: number): { lastInteractionAt: number; composingUntil: number } }
}
type Hold = { reason: string; wakeAt: number }

export function gate(db: Connection, now: Date, ports: GatePorts, markdown: string, tokenCap?: number): Hold | undefined {
  const preferences = readPreferences(db, now)
  const ms = now.getTime()
  const file = parseProactivePreferences(markdown, now)
  if (!preferences.enabled || preferences.muted) return { reason: 'muted', wakeAt: ms + minute }
  if (file.paused) return { reason: 'paused', wakeAt: ms + minute }
  const main = mainStatus(db)
  const { lastInteractionAt, composingUntil } = ports.presence.snapshot(ms)
  const guard = Math.max(lastInteractionAt ? lastInteractionAt + 15_000 : 0, composingUntil,
    main.replyAt ? Date.parse(main.replyAt) + 120_000 : 0)
  if (ports.activeTurns() || main.unanswered || guard > ms) return { reason: 'busy', wakeAt: Math.max(guard, ms + 1000) }
  const day = logicalDay(now)
  if (tokenCap !== undefined) {
    const usage = dailyUsage(db, day.dayKey)
    if (usage.effective >= tokenCap || usage.microUsd >= Math.floor(preferences.dailyUsdCap * 1_000_000)) {
      return { reason: 'over_budget', wakeAt: day.end }
    }
  } else if (preferences.dailyUsdCap === 0) {
    return { reason: 'over_budget', wakeAt: day.end }
  }
  const { sent, limits } = proactiveVolume(db, now, file, preferences.dailyMessages)
  // Poll even at the SQLite limit: a file edit can override it without a database event.
  if (limits.sentInDailyWindow >= limits.daily) {
    return { reason: file.daily !== undefined ? 'file_quota' : 'quota', wakeAt: Math.min(day.end, ms + minute) }
  }
  if (limits.weekly !== null && sent.lastSevenDays >= limits.weekly) {
    return { reason: 'file_quota', wakeAt: ms + minute }
  }
  const last = db.prepare<[], string>('SELECT MAX(sent_at) FROM deliveries').pluck().get()
  if (last && Date.parse(last) + 30 * minute > ms) return { reason: 'cooldown', wakeAt: Date.parse(last) + 30 * minute }
}

export function ringAvailable(db: Connection, now: Date) {
  return !db.prepare("SELECT 1 FROM deliveries WHERE mode = 'ring' AND sent_at >= ? LIMIT 1").get(logicalDay(now).start)
}
