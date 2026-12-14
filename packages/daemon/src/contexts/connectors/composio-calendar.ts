import type { JsonValue, SensorFact, SensorFragmentInput, SourceId } from '@damiao/contracts'
import { safeHttpUrl } from '../../platform/safe-http-url.js'

export function calendarFragmentFacts(thread: string, content: string, meta: Record<string, unknown>): SensorFact[] {
  const cancelled = meta.status === 'cancelled'
  const stamp = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : undefined
  const startsAt = stamp(meta.startsAt ?? meta.start)
  const endsAt = stamp(meta.endsAt ?? meta.end)
  const summary = asText(meta.title ?? meta.summary) ?? content.split('\n', 1)[0]?.trim()
  const url = safeHttpUrl(meta.url ?? meta.htmlLink)
  if (!summary || !cancelled && !startsAt && !endsAt) return []
  return [{ object: thread, state: cancelled ? 'done' : 'open', firsthand: true, summary,
    ...(url ? { url } : {}),
    ...(cancelled ? {} : { startsAt, endsAt }) }]
}
import type { SensorPlugin } from './sensor-runtime.js'
import { isPlainObject } from './store-utils.js'

export const GOOGLECALENDAR_EVENTS_LIST = 'GOOGLECALENDAR_EVENTS_LIST'
export const GOOGLECALENDAR_FIND_EVENT = 'GOOGLECALENDAR_FIND_EVENT'
export const GOOGLECALENDAR_READ_ONLY_TOOLS = [GOOGLECALENDAR_EVENTS_LIST, GOOGLECALENDAR_FIND_EVENT] as const

const HOUR = 3_600_000
const LOOK_BACK_MS = HOUR
const LOOK_AHEAD_MS = 72 * HOUR
const DEFAULT_MAX_RESULTS = 50
const MAX_TRACKED = 500

function asText(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null
}

function calendarToolData(result: unknown): Record<string, unknown> {
  if (!isPlainObject(result) || result.isError === true) throw new Error('Google Calendar MCP tool call failed.')
  let payload: unknown = result.structuredContent ?? result
  if (payload === result && Array.isArray(result.content)) {
    const block = result.content.find((item) => isPlainObject(item) && item.type === 'text')
    if (isPlainObject(block) && typeof block.text === 'string') {
      try {
        payload = JSON.parse(block.text)
      } catch {
        throw new Error('Google Calendar MCP tool did not return JSON.')
      }
    }
  }
  if (!isPlainObject(payload) || payload.successful === false || payload.error) {
    throw new Error('Google Calendar MCP tool returned an error.')
  }
  return isPlainObject(payload.data) ? payload.data : payload
}

/** `items` (events.list), or the nested `event_data` lists some Composio tools return. */
function eventList(data: Record<string, unknown>): unknown[] | null {
  if (Array.isArray(data.items)) return data.items
  if (Array.isArray(data.events)) return data.events
  const nested = data.event_data
  if (Array.isArray(nested)) return nested
  if (isPlainObject(nested) && Array.isArray(nested.event_data)) return nested.event_data
  return null
}

/** A non-empty continuation token on the response, or on Composio's nested `event_data` wrapper. */
function hasNextPage(data: Record<string, unknown>): boolean {
  const tokenIn = (record: Record<string, unknown>) =>
    Boolean(asText(record.nextPageToken) ?? asText(record.next_page_token))
  return tokenIn(data) || (isPlainObject(data.event_data) && tokenIn(data.event_data))
}

/** A timed start/end (`dateTime`) or an all-day one (`date`, read as local midnight). */
function eventTime(value: unknown): string | null {
  if (!isPlainObject(value)) return null
  const at = asText(value.dateTime) ?? (asText(value.date) ? `${asText(value.date)}T00:00:00` : null)
  const parsed = at ? Date.parse(at) : Number.NaN
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
}

type EventStatus = 'confirmed' | 'cancelled'

/** What the cursor keeps per event: enough to retract it when it is cancelled or disappears from the window. */
interface TrackedEvent {
  readonly status: EventStatus
  readonly title: string
  readonly startsAt: string
  readonly endsAt: string
  readonly directed?: boolean
  readonly url?: string | null
}

const signatureOf = (event: TrackedEvent) => `${event.status}|${event.title}|${event.startsAt}|${event.endsAt}|${event.directed === true}|${event.url ?? ''}`

/** A cursor entry: the current object, or the bare `title|startsAt|endsAt` string an earlier version stored. */
function trackedOf(value: unknown): TrackedEvent | null {
  if (isPlainObject(value)) {
    const title = asText(value.title)
    const startsAt = asText(value.startsAt)
    const endsAt = asText(value.endsAt)
    return title && startsAt && endsAt
      ? { status: value.status === 'cancelled' ? 'cancelled' : 'confirmed', title, startsAt, endsAt, directed: value.directed === true, url: safeHttpUrl(value.url) }
      : null
  }
  if (typeof value !== 'string') return null
  const parts = value.split('|')
  if (parts.length < 3) return null
  return { status: 'confirmed', title: parts.slice(0, -2).join('|'), startsAt: parts.at(-2)!, endsAt: parts.at(-1)! }
}

/**
 * Read-only Google Calendar sensor: events from an hour ago to 72 hours ahead become `calendar` fragments in the cold
 * index (`{ eventId, status, title, startsAt, endsAt }`), each again only when it changes, a move or a cancellation
 * included. An event the calendar cancels, or one that is no longer in a complete listing of the window, gets a
 * `status: 'cancelled'` revision. They are context, not proactive changes: the attention engine reads the newest
 * revision of each for the Day-1 scan and for the "a meeting just ended" breakpoint.
 */
export function createComposioCalendarSensorPlugin(
  id: SourceId, connectorId: SourceId, label: string,
): SensorPlugin {
  return {
    id,
    connectorId,
    fixedConnector: true,
    name: `Google Calendar 日程 · ${label}`,
    description: '通过此 Google Calendar 账户的只读 MCP 工具读取未来 72 小时的日程。',
    mode: 'pull',
    defaultIntervalSec: 600,
    builtIn: false,
    configSchema: [
      { key: 'calendarId', type: 'string', defaultValue: 'primary', label: '日历 ID' },
      { key: 'maxResults', type: 'number', defaultValue: DEFAULT_MAX_RESULTS, label: '每次拉取上限' },
    ],
    async poll({ connector, config, cursor, signal, now }) {
      if (connector?.connectorId !== connectorId) throw new Error('The Google Calendar sensor requires its own MCP connector.')
      const tools = await connector.listTools()
      const readTool = (name: string) => tools.find((tool) => tool.readOnly && tool.name.toUpperCase() === name)
      const listEvents = readTool(GOOGLECALENDAR_EVENTS_LIST)
      const findEvent = listEvents ? undefined : readTool(GOOGLECALENDAR_FIND_EVENT)
      // Calendar sessions preload direct read tools; generic Composio meta-tools could execute writes.
      if (!listEvents && !findEvent) throw new Error('Google Calendar MCP must expose a direct read-only event listing tool.')

      const calendarId = asText(config.calendarId) ?? 'primary'
      const limit = typeof config.maxResults === 'number' && Number.isFinite(config.maxResults)
        ? Math.max(1, Math.min(250, Math.trunc(config.maxResults)))
        : DEFAULT_MAX_RESULTS
      const timeMin = new Date(now.getTime() - LOOK_BACK_MS).toISOString()
      const timeMax = new Date(now.getTime() + LOOK_AHEAD_MS).toISOString()
      const args: Record<string, JsonValue> = listEvents
        ? { calendarId, timeMin, timeMax, singleEvents: true, orderBy: 'startTime', maxResults: limit }
        : { calendar_id: calendarId, timeMin, timeMax, single_events: true, order_by: 'startTime', max_results: limit }
      signal.throwIfAborted()
      const data = calendarToolData(await connector.callReadOnly((listEvents ?? findEvent)!.name, args))
      const events = eventList(data)
      if (!events) throw new Error('Google Calendar MCP result is missing its event list.')

      const previous = isPlainObject(cursor.events) ? cursor.events : {}
      const tracked: Record<string, TrackedEvent> = {}
      const fragments: SensorFragmentInput[] = []
      const revise = (eventId: string, event: TrackedEvent, sender: string, timestamp: string) => {
        tracked[eventId] = event
        const before = trackedOf(previous[eventId])
        if (before && signatureOf(before) === signatureOf(event)) return
        const cancelled = event.status === 'cancelled'
        const directed = !cancelled && event.directed === true
        fragments.push({
          source: 'calendar',
          threadId: `calendar:${connectorId}:${eventId}`,
          threadTitle: event.title,
          sender,
          timestamp,
          content: `${cancelled ? '已取消：' : ''}${event.title}\n${event.startsAt} - ${event.endsAt}${event.url ? `\n${event.url}` : ''}`,
          metadata: { eventId, status: event.status, title: event.title, startsAt: event.startsAt, endsAt: event.endsAt,
            ...(event.url ? { url: event.url } : {}) },
          directed,
          facts: [{ object: `calendar:${connectorId}:${eventId}`, state: cancelled ? 'done' : 'open',
            firsthand: true, summary: event.title, actor: sender,
            ...(event.url ? { url: event.url } : {}),
            ...(cancelled ? {} : { startsAt: event.startsAt, endsAt: event.endsAt }),
            ...(directed ? { request: { toSelf: true, what: '回复会议邀请' } } : {}),
          }],
        })
      }
      const listed = events.slice(0, limit)
      for (const entry of listed) {
        if (!isPlainObject(entry)) continue
        const eventId = asText(entry.id)
        if (!eventId) continue
        const before = trackedOf(previous[eventId])
        const startsAt = eventTime(entry.start) ?? before?.startsAt ?? null
        const endsAt = eventTime(entry.end) ?? before?.endsAt ?? startsAt
        // A cancelled instance may come back bare (no title or times): it retracts what was known, or there is nothing to say.
        if (!startsAt || !endsAt) continue
        const title = (asText(entry.summary) ?? before?.title ?? '未命名日程').slice(0, 200)
        const status: EventStatus = entry.status === 'cancelled' ? 'cancelled' : 'confirmed'
        if (status === 'cancelled' && !before) continue
        const organizer = isPlainObject(entry.organizer) ? asText(entry.organizer.email) ?? asText(entry.organizer.displayName) : null
        const directed = Array.isArray(entry.attendees) && entry.attendees.some((item) =>
          isPlainObject(item) && item.self === true && item.responseStatus === 'needsAction')
        const url = safeHttpUrl(entry.htmlLink) ?? before?.url ?? null
        revise(eventId, { status, title, startsAt, endsAt, directed, url }, organizer ?? 'Google Calendar', asText(entry.updated) ?? now.toISOString())
      }
      // A tracked event still in the window that this listing did not return. A complete listing (fewer than the page
      // limit and no continuation token) means it was cancelled or moved away. A partial page proves nothing: the event
      // is carried over as it was, so a later bare cancellation of it still has something to retract.
      const complete = events.length < limit && !hasNextPage(data)
      const windowStart = Date.parse(timeMin)
      const live = (event: TrackedEvent) => Date.parse(event.endsAt) > windowStart
      const carried: Record<string, TrackedEvent> = {}
      for (const [eventId, value] of Object.entries(previous)) {
        const before = trackedOf(value)
        if (!before || eventId in tracked || !live(before)) continue
        if (complete) revise(eventId, { ...before, status: 'cancelled' }, 'Google Calendar', now.toISOString())
        else carried[eventId] = before
      }
      // Freshly listed first, then what was carried; anything that already ended before the window is let go.
      const kept = [...Object.entries(tracked), ...Object.entries(carried)].filter(([, event]) => live(event)).slice(0, MAX_TRACKED)
      return {
        nextCursor: { events: Object.fromEntries(kept.map(([id, event]) => [id, { ...event }])) },
        baselineEstablished: true,
        events: [],
        fragments,
      }
    },
  }
}
