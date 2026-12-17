import type { ProactiveFeed, ProactiveFeedPage, ProactiveFeedQuery } from '@damiao/contracts'
import type { Connection } from '../../platform/sqlite-store.js'
import { readPreferences } from './preferences.js'

type FeedRow = Omit<ProactiveFeed, 'baseline'> & { baseline: number; ingestedAt: string }
export type FeedSource = { sensorId: string; connectorId: string | null; generation?: string; bindingId?: string }
type Attribution = Pick<ProactiveFeed, 'source' | 'sensorId' | 'connectorId' | 'channelId' | 'sender'>

function feedExclusion(key: string) {
  const legacy = /^(?:sensor:([^:]+)|sender:([^:]+):([^:]+))$/.exec(key)
  if (legacy) {
    try {
      return { key, source: decodeURIComponent(legacy[1] ?? legacy[2]!), sender: legacy[3] ? decodeURIComponent(legacy[3]) : null }
    } catch { /* Treat malformed legacy keys as literal source identifiers. */ }
  }
  return { key }
}

export function excludedAttribution(feed: Attribution, exclusions: readonly string[]) {
  return exclusions.some((entry) => {
    const { key, source, sender } = feedExclusion(entry)
    return [feed.source, feed.sensorId, feed.connectorId, feed.channelId, `${feed.source}:${feed.channelId}`].includes(key)
      || source?.toLowerCase() === feed.source.toLowerCase() && (sender === null || sender?.toLowerCase() === feed.sender.toLowerCase())
  })
}

const visibleFeed = `
  f.expires_at > ? AND min(f.timestamp, f.ingested_at) > ? AND f.ingested_at <= ?
  AND EXISTS (SELECT 1 FROM json_each(?) AS a
    WHERE f.sensor_id = a.value ->> '$.sensorId' AND f.connector_id IS (a.value ->> '$.connectorId'))
  AND NOT EXISTS (SELECT 1 FROM json_each(?) AS x
    WHERE (x.value ->> '$.key') IN (f.source, f.sensor_id, f.connector_id, f.thread_id, f.source || ':' || f.thread_id)
      OR (lower(f.source) = lower(x.value ->> '$.source')
        AND ((x.value ->> '$.sender') IS NULL OR lower(f.sender) = lower(x.value ->> '$.sender'))))`

function visibilityArgs(now: Date, sources: readonly FeedSource[], windowHours: number, excludedSources: readonly string[]) {
  return [now.toISOString(), new Date(now.getTime() - windowHours * 3_600_000).toISOString(), now.toISOString(),
    JSON.stringify(sources), JSON.stringify(excludedSources.map(feedExclusion))] as const
}

/** The upper bound freezes a snapshot; a trigger watermark is never a lower visibility bound. */
export function readFeedPage(db: Connection, now: Date, sources: readonly FeedSource[], query: typeof ProactiveFeedQuery.Type,
  snapshotMaxSeq = Number.MAX_SAFE_INTEGER, feedId?: string): ProactiveFeedPage {
  if (!sources.length) return { feeds: [], nextBefore: null }
  const { windowHours, excludedSources } = readPreferences(db, now)
  const limit = query.limit ?? 30
  const rows = db.prepare<[string, string, string, string, string, number, number, string | null, string | null, number], FeedRow>(`
    SELECT rowid AS seq, id, source, sensor_id AS sensorId, connector_id AS connectorId, thread_id AS channelId,
      sender, timestamp AS occurredAt, content, expires_at AS expiresAt, ingested_at AS ingestedAt, baseline
    FROM ambient_fragments AS f
    WHERE ${visibleFeed} AND f.rowid <= ? AND f.rowid < ? AND (? IS NULL OR f.id = ?)
    ORDER BY rowid DESC LIMIT ?
  `.trim()).all(...visibilityArgs(now, sources, windowHours, excludedSources),
    snapshotMaxSeq, query.before ?? Number.MAX_SAFE_INTEGER, feedId ?? null, feedId ?? null, limit + 1)
  const feeds = rows.slice(0, limit).map(({ baseline, ingestedAt, ...row }) => ({
    ...row,
    expiresAt: new Date(Math.min(Date.parse(row.expiresAt), Math.min(Date.parse(row.occurredAt), Date.parse(ingestedAt)) + windowHours * 3_600_000)).toISOString(),
    baseline: baseline === 1,
  }))
  return { feeds, nextBefore: rows.length > limit ? feeds.at(-1)!.seq : null }
}

export function readBoundFeedDelta(db: Connection, now: Date, sources: readonly FeedSource[], after: number, through: number) {
  const bindings = sources.filter(({ bindingId }) => bindingId)
  if (!bindings.length || after >= through) return []
  const { windowHours, excludedSources } = readPreferences(db, now)
  return db.prepare<[string, string, string, string, string, number, number], {
    sensorId: string; connectorId: string; metadata: string
  }>(`SELECT f.sensor_id AS sensorId, f.connector_id AS connectorId, f.metadata_json AS metadata
    FROM ambient_fragments f
    WHERE ${visibleFeed} AND f.rowid > ? AND f.rowid <= ? AND f.baseline = 0`)
    .all(...visibilityArgs(now, bindings, windowHours, excludedSources), after, through)
}
