import {
  ConflictError, NotFoundError, ValidationError,
  type AttentionHabit, type AttentionRuleInput, type SwitchableMoment, type UpdateAttentionConfigInput,
  type UpdateAttentionHabitInput, type WorkLane,
} from '@damiao/contracts'
import { randomUUID } from 'node:crypto'
import type { Connection } from '../../platform/sqlite-store.js'
import { digestOf, sensorKey, senderKey, type Rhythm } from './domain.js'
import { probeSourceLabels } from './probes/kinds.js'

/**
 * The habits notebook (手账): at most 20 human sentences in the v14 `habits` table. Keys say what a row governs:
 * `window:arrival|wrap` (hours), `quiet:<moment>:<lane>` (an auto-quiet or the user's "keep it"), `source:<kind>`,
 * `propose:quota:<n>` (a louder proposal, applied only on `[对]`), `circuit:<probe>` (silent-close breaker) and
 * `rule:<digest>` (a rule stated in conversation). A pinned row is the user's word: statistics never overwrite it,
 * and nothing ever evicts it. The v14 table holds at most 20 rows, so every one of them is a notebook line: the
 * bookkeeping (a silent-close breaker's trips and lifts, and the learned rows the user said `[不对]` to) lives in
 * live `quiet` touches instead (`meta_json` `{circuit}`, `{circuitLift}`, `{suppressed}`; a table with no cap).
 * Rows an older build wrote for them (`circuit:<probe>`, `_suppressed:<key>`) are still read, and are moved into
 * touches when the table runs out of room.
 */
const HABIT_CAP = 20
const TABLE_CAP = 20
const SUPPRESSED = '_suppressed:'
/** SQL for "a notebook row" (not a legacy bookkeeping row); `_` is a LIKE wildcard, hence the escape. */
const VISIBLE = `key NOT LIKE 'circuit:%' AND key NOT LIKE '!_suppressed:%' ESCAPE '!'`
const isHidden = (key: string) => key.startsWith('circuit:') || key.startsWith(SUPPRESSED)
/** The key an older build gave a suppression row; still read, never written. */
export const suppressedKey = (key: string) => `${SUPPRESSED}${key}`

export interface HabitStats {
  readonly hour?: number
  /** Damiao changed something on its own: say it once, until the user answers. */
  readonly notice?: boolean
  readonly proposal?: { readonly dailyQuota: number }
  readonly moment?: SwitchableMoment
  readonly lane?: WorkLane
  readonly source?: string
  readonly kept?: boolean
  readonly declined?: boolean
  readonly [key: string]: unknown
}

interface HabitRow { key: string; sentence: string; stats_json: string; pinned: number; updated_at: string }

const parseStats = (json: string): HabitStats => {
  try {
    const value = JSON.parse(json) as unknown
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as HabitStats : {}
  } catch { return {} }
}

const habitRow = (db: Connection, key: string) => db.prepare<[string], HabitRow>('SELECT * FROM habits WHERE key = ?').get(key)

export function habitsOf(db: Connection): AttentionHabit[] {
  return db.prepare<[], HabitRow>(`SELECT * FROM habits WHERE ${VISIBLE}
    AND (pinned = 1 OR key LIKE 'window:%') ORDER BY pinned, updated_at DESC, key`).all().map((row) => {
    const stats = parseStats(row.stats_json)
    return {
      key: row.key, sentence: row.sentence, pinned: row.pinned === 1, notice: stats.notice === true,
      proposal: stats.proposal !== undefined, hour: Number.isInteger(stats.hour) ? stats.hour! : null, updatedAt: row.updated_at,
    }
  })
}

/**
 * Writes one row, never over a pinned one unless `pin` (the user's own word). Room is only ever made by the oldest
 * unpinned notebook row. With none left an automatic write returns `false`, and the user's own word fails with a
 * ConflictError that says so: nothing the user pinned is ever pushed out.
 */
export function putHabit(
  db: Connection, key: string, sentence: string, stats: HabitStats, now: Date,
  options: { readonly pin?: boolean } = {},
): boolean {
  // Bookkeeping never takes a notebook row; it is written as touches (`tripCircuit`, `suppress`).
  if (isHidden(key)) throw new Error(`habits: ${key} is bookkeeping, not a notebook row`)
  const iso = now.toISOString()
  const existing = habitRow(db, key)
  if (existing?.pinned === 1 && !options.pin) return false
  const pinned = options.pin || existing?.pinned === 1 ? 1 : 0
  if (existing) {
    db.prepare('UPDATE habits SET sentence = ?, stats_json = ?, pinned = ?, updated_at = ? WHERE key = ?')
      .run(sentence, JSON.stringify(stats), pinned, iso, key)
    return true
  }
  const count = (where: string) => db.prepare<[], { n: number }>(`SELECT COUNT(*) AS n FROM habits WHERE ${where}`).get()!.n
  // Rows an older build spent on bookkeeping give their room back first.
  if (count('1 = 1') >= TABLE_CAP) moveLegacyBookkeeping(db, now)
  const full = count(VISIBLE) >= HABIT_CAP || count('1 = 1') >= TABLE_CAP
  if (full) {
    const victim = db.prepare<[], { key: string }>(`SELECT key FROM habits WHERE pinned = 0 AND ${VISIBLE} ORDER BY updated_at, key LIMIT 1`).get()
    if (!victim) {
      if (options.pin) {
        throw new ConflictError({ message: '提醒偏好已满，新的这条暂未保存：请先删掉一条不用的规则。' })
      }
      return false
    }
    db.prepare('DELETE FROM habits WHERE key = ?').run(victim.key)
  }
  db.prepare('INSERT INTO habits (key, sentence, stats_json, pinned, updated_at) VALUES (?, ?, ?, ?, ?)').run(key, sentence, JSON.stringify(stats), pinned, iso)
  return true
}

/** One bookkeeping record: a live `quiet` touch, which no notebook cap ever squeezes out. */
const bookkeeping = (db: Connection, at: string, loopId: string | null, codes: readonly string[], meta: Record<string, string>) => {
  db.prepare(`INSERT INTO touches (id, at, loop_id, moment, lane, posture, reason_codes_json, shadow, meta_json)
    VALUES (?, ?, ?, NULL, 'work', 'quiet', ?, 0, ?)`).run(`touch_${randomUUID()}`, at, loopId, JSON.stringify(codes), JSON.stringify(meta))
}

/**
 * A silent-close breaker trips on an undo. The trip is a live `quiet` touch (`{circuit}`), never a notebook row, so a
 * notebook full of the user's pinned rules neither blocks it nor loses a line to it; only the user's `[不对]` (a
 * `{circuitLift}` touch) lifts it.
 */
export function tripCircuit(db: Connection, kind: string, sentence: string, now: Date, loopId: string | null) {
  bookkeeping(db, now.toISOString(), loopId, ['circuit_open'], { circuit: kind, sentence })
}

/** The newest trip of this breaker is newer than its newest lift (or an older build left its row). */
export function circuitTripped(db: Connection, kind: string): boolean {
  if (habitRow(db, `circuit:${kind}`)) return true
  const latest = db.prepare<[string, string], { at: string | null; lifted: string | null }>(`SELECT
    (SELECT MAX(at) FROM touches WHERE shadow = 0 AND posture = 'quiet' AND json_extract(meta_json, '$.circuit') = ?) AS at,
    (SELECT MAX(at) FROM touches WHERE shadow = 0 AND posture = 'quiet' AND json_extract(meta_json, '$.circuitLift') = ?) AS lifted`)
    .get(kind, kind)!
  return latest.at !== null && (latest.lifted === null || latest.at > latest.lifted)
}

/** The user said `[不对]` to this learned row: the learner leaves it alone from now on. */
export const isSuppressed = (db: Connection, key: string) => habitRow(db, suppressedKey(key)) !== undefined
  || db.prepare<[string], { one: number }>(`SELECT 1 AS one FROM touches WHERE shadow = 0 AND posture = 'quiet'
    AND json_extract(meta_json, '$.suppressed') = ? LIMIT 1`).get(key) !== undefined

const suppress = (db: Connection, key: string, sentence: string, at: string) => {
  if (!isSuppressed(db, key)) bookkeeping(db, at, null, [], { suppressed: key, sentence })
}

/**
 * Moves the rows an older build spent on bookkeeping into touches, at no change in meaning: a `circuit:<probe>` row is
 * a breaker that is open now (its `[不对]` deleted the row), a `_suppressed:<key>` row keeps its time so the louder
 * proposal still counts only the signals after it.
 */
export function moveLegacyBookkeeping(db: Connection, now: Date) {
  const rows = db.prepare<[], HabitRow>(`SELECT * FROM habits WHERE NOT (${VISIBLE})`).all()
  for (const row of rows) {
    if (row.key.startsWith('circuit:')) {
      const kind = row.key.slice('circuit:'.length)
      db.prepare('DELETE FROM habits WHERE key = ?').run(row.key)
      if (!circuitTripped(db, kind)) bookkeeping(db, now.toISOString(), null, ['circuit_open'], { circuit: kind, sentence: row.sentence })
    } else {
      db.prepare('DELETE FROM habits WHERE key = ?').run(row.key)
      suppress(db, row.key.slice(SUPPRESSED.length), row.sentence, row.updated_at)
    }
  }
}

const hourOf = (db: Connection, key: string) => {
  const row = habitRow(db, key)
  const hour = row ? parseStats(row.stats_json).hour : undefined
  return Number.isInteger(hour) && hour! >= 0 && hour! < 24 ? hour! : null
}

/** The learned (or stated) working rhythm; the config file's hours are only the defaults. */
export const rhythmOf = (db: Connection) => ({ arrivalHour: hourOf(db, 'window:arrival'), wrapHour: hourOf(db, 'window:wrap') })

const arrivalSentence = (hour: number) => `你通常 ${hour} 点前后开始一天的工作，每天开始提醒放在这之后`
const wrapSentence = (hour: number) => `你通常 ${hour} 点前后结束当天工作，今日小结放在 ${hour}-${(hour + 2) % 24} 点`

/** Day-1 git-log rhythm: written as statistics, so a row the user pinned keeps their word. */
export function writeRhythm(db: Connection, rhythm: Rhythm, now: Date) {
  putHabit(db, 'window:arrival', arrivalSentence(rhythm.arrivalHour), { hour: rhythm.arrivalHour, source: 'git_log', days: rhythm.days }, now)
  putHabit(db, 'window:wrap', wrapSentence(rhythm.wrapHour), { hour: rhythm.wrapHour, source: 'git_log', days: rhythm.days }, now)
}

/** Explicit habit edits and silent-close breaker controls. */
export function applyHabitAction(db: Connection, key: string, input: UpdateAttentionHabitInput, now: Date): UpdateAttentionConfigInput | null {
  const circuit = key.startsWith('circuit:') ? key.slice('circuit:'.length) : null
  if (circuit !== null) return answerCircuit(db, circuit, input, now)
  const row = isHidden(key) ? undefined : habitRow(db, key)
  if (!row) throw new NotFoundError({ message: '提醒偏好里没有这一条' })
  const stats = parseStats(row.stats_json)
  const { notice: _notice, proposal: _proposal, ...rest } = stats
  switch (input.action) {
    case 'confirm':
      putHabit(db, key, row.sentence, rest, now, { pin: true })
      return null
    case 'reject': {
      db.prepare('DELETE FROM habits WHERE key = ?').run(key)
      const learned = key.startsWith('quiet:') || key.startsWith('source:') || key.startsWith('propose:quota:')
      // The row is gone and its line is free; the suppression is a touch, so it never takes the line back.
      if (learned) suppress(db, key, row.sentence, now.toISOString())
      return null
    }
    case 'edit': {
      if (input.sentence === undefined && input.hour === undefined) throw new ValidationError({ message: '修改偏好需要提供新的说明或时间' })
      const window = key === 'window:arrival' || key === 'window:wrap'
      if (input.hour !== undefined && !window) throw new ValidationError({ message: '只有每天开始和结束时间可以修改小时数' })
      const hour = input.hour ?? stats.hour
      const sentence = input.sentence ?? (window && hour !== undefined
        ? (key === 'window:arrival' ? arrivalSentence(hour) : wrapSentence(hour)) : row.sentence)
      putHabit(db, key, sentence, { ...rest, ...(hour !== undefined ? { hour } : {}), source: 'user' }, now, { pin: true })
      return null
    }
  }
}

/**
 * A breaker is not a notebook line: `[不对]` lifts it (a `{circuitLift}` touch; an older build's row is deleted), `[对]`
 * leaves it open, and it has no sentence to edit.
 */
function answerCircuit(db: Connection, kind: string, input: UpdateAttentionHabitInput, now: Date): null {
  if (!circuitTripped(db, kind)) throw new NotFoundError({ message: '这类自动完成目前并未暂停' })
  if (input.action === 'edit') throw new ValidationError({ message: '已暂停的自动完成只能恢复或保持' })
  if (input.action === 'reject') {
    db.prepare('DELETE FROM habits WHERE key = ?').run(`circuit:${kind}`)
    bookkeeping(db, now.toISOString(), null, [], { circuitLift: kind })
  }
  return null
}

/** A rule stated in conversation: pinned at once, and its config change is applied in the same turn. */
export function applyRule(db: Connection, input: AttentionRuleInput, now: Date): UpdateAttentionConfigInput {
  const patch: { -readonly [K in keyof UpdateAttentionConfigInput]: UpdateAttentionConfigInput[K] } = {}
  let covered = false
  if (input.interruptLevel !== undefined) patch.interruptLevel = input.interruptLevel
  if (input.muteHours !== undefined) patch.mutedUntil = new Date(now.getTime() + input.muteHours * 3_600_000).toISOString()
  if (input.unmute) patch.mutedUntil = null
  if (input.block) {
    const { source, sender } = input.block
    putHabit(db, `source:${sender ? senderKey(source, sender) : sensorKey(source)}`, input.sentence, { source: 'user' }, now, { pin: true })
    covered = true
  }
  if (input.arrivalHour !== undefined) {
    patch.arrivalHour = input.arrivalHour
    putHabit(db, 'window:arrival', input.sentence, { hour: input.arrivalHour, source: 'user' }, now, { pin: true })
    covered = true
  }
  if (input.wrapHour !== undefined) {
    patch.wrapHour = input.wrapHour
    putHabit(db, 'window:wrap', input.sentence, { hour: input.wrapHour, source: 'user' }, now, { pin: true })
    covered = true
  }
  if (!covered) putHabit(db, `rule:${digestOf(input.sentence).slice(0, 8)}`, input.sentence, { source: 'user' }, now, { pin: true })
  return patch
}

/** Human-readable label for a loop source or probe kind in user-facing notebook sentences. */
export function sourceLabel(source: string): string {
  const decode = (value: string) => { try { return decodeURIComponent(value) } catch { return value } }
  if (source.startsWith('sensor:')) return `外部来源（${decode(source.slice(7))}）`
  if (source.startsWith('sender:')) {
    const [origin, ...name] = source.slice(7).split(':')
    return `${decode(name.join(':'))}（${decode(origin!)}）`
  }
  return source === 'chat' ? '对话' : probeSourceLabels[source] ?? source
}

/** External sources and senders the user explicitly muted. */
export function quietSources(db: Connection, _now: Date): Set<string> {
  const quiet = new Set<string>()
  for (const row of db.prepare<[], HabitRow>(`SELECT * FROM habits WHERE pinned = 1
    AND (key LIKE 'source:sensor:%' OR key LIKE 'source:sender:%')`).all()) {
    const source = row.key.slice(7)
    if (parseStats(row.stats_json).kept !== true) quiet.add(source.toLowerCase())
  }
  return quiet
}
