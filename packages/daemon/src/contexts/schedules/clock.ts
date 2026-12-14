import { ValidationError, type ScheduleRule } from '@damiao/contracts'

const minute = 60_000
const day = 24 * 60 * minute

export function scheduleTimezone(value: string) {
  try {
    if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(value)) throw new Error()
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: value, calendar: 'iso8601', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
  } catch {
    throw new ValidationError({ message: '请提供有效的 IANA 时区，例如 Asia/Shanghai' })
  }
}

export function exactScheduleInstant(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d)(?::([0-5]\d)(\.\d{1,3})?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value)
  if (!match || value.startsWith('0000-') || match[5] === '-00:00') throw new ValidationError({ message: '单次时间必须是带明确时区偏移的 ISO 时刻' })
  const [, date, time, seconds = '00', fraction = '', offset] = match
  const utcWall = `${date}T${time}:${seconds}.${fraction.slice(1).padEnd(3, '0')}Z`
  const wallMs = Date.parse(utcWall)
  const ms = Date.parse(`${date}T${time}:${seconds}${fraction}${offset}`)
  if (!Number.isFinite(ms) || !Number.isFinite(wallMs) || new Date(wallMs).toISOString() !== utcWall
    || !/^\d{4}-/.test(new Date(ms).toISOString())) {
    throw new ValidationError({ message: '单次时间无效，请核对日期和时区' })
  }
  return new Date(ms).toISOString()
}

function localMinute(format: Intl.DateTimeFormat, at: number) {
  const parts = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]))
  return Date.parse(`${parts.year!.padStart(4, '0')}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00Z`)
}

function localStart(format: Intl.DateTimeFormat, at: number) {
  return Math.floor(localMinute(format, at) / day) * day
}

function isoWeekStart(date: number) {
  return date - ((new Date(date).getUTCDay() || 7) - 1) * day
}

function weekCycle(rule: Exclude<ScheduleRule, { kind: 'once' }>) {
  if (rule.kind !== 'weekly' || (rule.intervalWeeks ?? 1) === 1) return null
  const interval = rule.intervalWeeks!
  const anchor = Date.parse(`${rule.anchorDate}T00:00:00Z`)
  if (!Number.isInteger(interval) || interval < 2 || interval > 12 || !Number.isFinite(anchor)
    || new Date(anchor).toISOString().slice(0, 10) !== rule.anchorDate || rule.anchorDate.startsWith('0000-')) {
    throw new ValidationError({ message: '每 N 周的规则需要有效的本地锚点日期和 2 到 12 周的间隔' })
  }
  return { anchor: isoWeekStart(anchor), span: interval * 7 * day }
}

function applies(rule: Exclude<ScheduleRule, { kind: 'once' }>, date: number, cycle: ReturnType<typeof weekCycle>) {
  const weekday = new Date(date).getUTCDay() || 7
  if (rule.kind !== 'weekly') return rule.kind === 'daily' || weekday <= 5
  return weekday === rule.weekday && (!cycle || (isoWeekStart(date) - cycle.anchor) % cycle.span === 0)
}

function resolveWall(format: Intl.DateTimeFormat, date: number, time: string) {
  const [hours, minutes] = time.split(':').map(Number) as [number, number]
  const wall = date + (hours * 60 + minutes) * minute
  const offsets = new Set([wall - day, wall, wall + day].map((at) => localMinute(format, at) - at))
  for (let candidate = wall; candidate < date + day; candidate += minute) {
    const matches = [...offsets].map((offset) => candidate - offset).filter((at) => localMinute(format, at) === candidate)
    if (matches.length) return Math.min(...matches)
  }
  return null
}

export function nextScheduleFire(rule: ScheduleRule, timezone: string, after: number): string | null {
  const format = scheduleTimezone(timezone)
  if (rule.kind === 'once') {
    const at = exactScheduleInstant(rule.at)
    return Date.parse(at) > after ? at : null
  }
  const cycle = weekCycle(rule)
  for (let date = localStart(format, after); ; date += day) {
    if (!applies(rule, date, cycle)) continue
    const at = resolveWall(format, date, rule.time)
    if (at !== null && at > after) return new Date(at).toISOString()
  }
}

export function dueScheduleSlot(rule: ScheduleRule, timezone: string, nextFireAt: string, now: number, graceMs: number) {
  const first = Date.parse(nextFireAt)
  if (first > now) return null
  if (rule.kind === 'once') return { scheduledAt: nextFireAt, nextFireAt: null, missedCount: Number(now - first > graceMs) }
  const format = scheduleTimezone(timezone)
  const cycle = weekCycle(rule)
  const start = localStart(format, first)
  let latest = first
  let count = 0
  for (let date = start + day, end = localStart(format, now); date <= end; date += day) {
    if (!applies(rule, date, cycle)) continue
    const at = resolveWall(format, date, rule.time)
    if (at !== null && at <= now) {
      latest = at
      count += 1
    }
  }
  return {
    scheduledAt: new Date(latest).toISOString(), nextFireAt: nextScheduleFire(rule, timezone, now),
    missedCount: count + Number(now - latest > graceMs),
  }
}

export function scheduleLocalTime(at: string, timezone: string, deliveredAt: string) {
  const format = scheduleTimezone(timezone)
  const parts = Object.fromEntries(format.formatToParts(new Date(at)).map(({ type, value }) => [type, value]))
  const date = localStart(format, Date.parse(at)) === localStart(format, Date.parse(deliveredAt)) ? '' : `${parts.month}-${parts.day} `
  return `${date}${parts.hour}:${parts.minute}`
}
