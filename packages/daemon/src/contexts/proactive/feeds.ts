import type { ProactiveFeed, ProactiveFeedPage, ProactiveFeedQuery } from '@damiao/contracts'
import type { Connection } from '../../platform/sqlite-store.js'
import { readPreferences } from './preferences.js'

type FeedRow = Omit<ProactiveFeed, 'baseline'> & { baseline: number; ingestedAt: string }
type FeedSource = { sensorId: string; connectorId: string | null; since: string | null }

function feedExclusion(key: string) {
  const legacy = /^(?:sensor:([^:]+)|sender:([^:]+):([^:]+))$/.exec(key)
  if (legacy) {
    try {
      return { key, source: decodeURIComponent(legacy[1] ?? legacy[2]!), sender: legacy[3] ? decodeURIComponent(legacy[3]) : null }
    } catch { /* Treat malformed legacy keys as literal source identifiers. */ }
  }
  return { key }
}

/** The upper bound freezes a snapshot; a trigger watermark is never a lower visibility bound. */
export function readFeedPage(db: Connection, now: Date, sources: readonly FeedSource[], query: typeof ProactiveFeedQuery.Type,
  snapshotMaxSeq = Number.MAX_SAFE_INTEGER): ProactiveFeedPage {
  if (!sources.length) return { feeds: [], nextBefore: null }
  const { windowHours, excludedSources } = readPreferences(db, now)
  const limit = query.limit ?? 30
  const rows = db.prepare<[string, string, string, number, number, string, string, number], FeedRow>(`
    SELECT rowid AS seq, id, source, sensor_id AS sensorId, connector_id AS connectorId, thread_id AS channelId,
      sender, timestamp AS occurredAt, content, expires_at AS expiresAt, ingested_at AS ingestedAt, baseline
    FROM ambient_fragments AS f
    WHERE f.expires_at > ? AND min(f.timestamp, f.ingested_at) > ? AND f.ingested_at <= ?
      AND f.rowid <= ? AND f.rowid < ?
      AND EXISTS (SELECT 1 FROM json_each(?) AS a
        WHERE f.sensor_id = a.value ->> '$.sensorId' AND f.connector_id IS (a.value ->> '$.connectorId')
          AND ((a.value ->> '$.since') IS NULL OR f.ingested_at >= (a.value ->> '$.since')))
      AND NOT EXISTS (SELECT 1 FROM json_each(?) AS x
        WHERE (x.value ->> '$.key') IN (f.source, f.sensor_id, f.connector_id, f.thread_id, f.source || ':' || f.thread_id)
          OR (lower(f.source) = lower(x.value ->> '$.source')
            AND ((x.value ->> '$.sender') IS NULL OR lower(f.sender) = lower(x.value ->> '$.sender'))))
    ORDER BY rowid DESC LIMIT ?
  `.trim()).all(now.toISOString(), new Date(now.getTime() - windowHours * 3_600_000).toISOString(),
    now.toISOString(), snapshotMaxSeq, query.before ?? Number.MAX_SAFE_INTEGER, JSON.stringify(sources),
    JSON.stringify(excludedSources.map(feedExclusion)), limit + 1)
  const feeds = rows.slice(0, limit).map(({ baseline, ingestedAt, ...row }) => ({
    ...row,
    expiresAt: new Date(Math.min(Date.parse(row.expiresAt), Math.min(Date.parse(row.occurredAt), Date.parse(ingestedAt)) + windowHours * 3_600_000)).toISOString(),
    baseline: baseline === 1,
  }))
  return { feeds, nextBefore: rows.length > limit ? feeds.at(-1)!.seq : null }
}
