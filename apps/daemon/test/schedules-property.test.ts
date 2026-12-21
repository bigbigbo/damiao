import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertProperty } from '@damiao/testing'
import fc from 'fast-check'
import { dueScheduleSlot, nextScheduleFire } from '../src/contexts/schedules/clock.js'

const dayMs = 86_400_000
const weekMs = 7 * dayMs
const start = Date.UTC(2024, 0, 1)
const zones = ['UTC', 'America/New_York', 'Europe/Berlin', 'Asia/Kathmandu', 'Pacific/Auckland']
const zone = fc.constantFrom(...zones)
const now = fc.integer({ min: start, max: start + 3 * 366 * dayMs })
const time = fc.integer({ min: 6 * 60, max: 22 * 60 }).map((minutes) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`,
)
const weekday = fc.integer({ min: 1, max: 7 })
const isoWeekday = (localDay: number) => new Date(localDay).getUTCDay() || 7
const weekStart = (localDay: number) => localDay - (isoWeekday(localDay) - 1) * dayMs
const formats = new Map(zones.map((timeZone) => [timeZone, new Intl.DateTimeFormat('sv-SE', {
  timeZone, dateStyle: 'short', timeStyle: 'short',
})]))

function local(at: string, zone: string) {
  const [date, time] = formats.get(zone)!.format(Date.parse(at)).split(' ')
  return { day: Date.parse(`${date}T00:00:00Z`), time }
}

test('daily and weekday rules advance strictly and keep the requested local time', () => {
  assertProperty(fc.property(fc.constantFrom('daily', 'weekdays'), zone, now, time, (kind, tz, after, wallTime) => {
    const rule = { kind, time: wallTime } as const
    const next = nextScheduleFire(rule, tz, after)!
    const at = Date.parse(next)
    assert.ok(Number.isFinite(at) && at > after)
    assert.equal(nextScheduleFire(rule, tz, at - 1), next)
    const zoned = local(next, tz)
    assert.equal(zoned.time, wallTime)
    if (kind === 'weekdays') assert.ok(isoWeekday(zoned.day) <= 5)
  }), { seed: 20261, numRuns: 100 })
})

test('weekly recurrence follows ISO weekday and local anchor phase in every timezone', () => {
  assertProperty(fc.property(
    zone, now, time, weekday, fc.integer({ min: 1, max: 12 }), fc.integer({ min: -366, max: 366 }),
    (tz, after, wallTime, requestedDay, intervalWeeks, anchorOffset) => {
      const anchor = start + anchorOffset * dayMs
      const rule = {
        kind: 'weekly', time: wallTime, weekday: requestedDay, intervalWeeks,
        anchorDate: new Date(anchor).toISOString().slice(0, 10),
      } as const
      const next = nextScheduleFire(rule, tz, after)!
      const at = Date.parse(next)
      assert.ok(Number.isFinite(at) && at > after)
      const first = local(next, tz)
      assert.equal(first.time, wallTime)
      assert.equal(isoWeekday(first.day), requestedDay)
      assert.ok((weekStart(first.day) - weekStart(anchor)) % (intervalWeeks * weekMs) === 0)
      const following = local(nextScheduleFire(rule, tz, at)!, tz)
      assert.equal(following.day - first.day, intervalWeeks * weekMs)
    },
  ), { seed: 20262, numRuns: 100 })
})

test('catch-up coalesces exactly the missed anchored slots without skipping the next one', () => {
  assertProperty(fc.property(
    zone, now, time, weekday, fc.integer({ min: 2, max: 12 }), fc.integer({ min: 0, max: 12 }),
    (tz, after, wallTime, requestedDay, intervalWeeks, skipped) => {
      const rule = { kind: 'weekly', time: wallTime, weekday: requestedDay, intervalWeeks, anchorDate: '2024-01-03' } as const
      const first = nextScheduleFire(rule, tz, after)!
      let latest = first
      for (let i = 0; i < skipped; i++) latest = nextScheduleFire(rule, tz, Date.parse(latest))!
      assert.equal(dueScheduleSlot(rule, tz, first, Date.parse(first) - 1, 0), null)
      assert.deepEqual(dueScheduleSlot(rule, tz, first, Date.parse(latest), 0), {
        scheduledAt: latest, nextFireAt: nextScheduleFire(rule, tz, Date.parse(latest)), missedCount: skipped,
      })
    },
  ), { seed: 20263, numRuns: 100 })
})
