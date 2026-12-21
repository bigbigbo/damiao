import type { ProactiveFeed } from '@damiao/contracts'
import type { Connection } from '../../platform/sqlite-store.js'
import { decodeObservation, type Observation } from '../connectors/verification.js'

export function jsonRecord(raw: string | undefined) {
  try {
    const value: unknown = JSON.parse(raw ?? '{}')
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
  } catch { return {} }
}

interface FeedEvidence {
  observation: Observation | undefined
  bindingId: string | undefined
}

export function feedEvidenceReader(db: Connection) {
  const query = db.prepare<[string], string>('SELECT metadata_json FROM ambient_fragments WHERE id = ?').pluck()
  return (feedId: string): FeedEvidence => {
    const metadata = jsonRecord(query.get(feedId))
    const observation = decodeObservation(metadata.observation)
    return { observation, bindingId: typeof metadata.bindingId === 'string' ? metadata.bindingId : undefined }
  }
}

export type EvidenceBinding = Pick<ProactiveFeed, 'source' | 'channelId' | 'sender'> & {
  readonly sensorId: string
  readonly connectorId: string
  readonly bindingId: string
  readonly observation: Observation & { locator: NonNullable<Observation['locator']> }
}

export function evidenceBinding(feed: ProactiveFeed, { observation, bindingId }: FeedEvidence): EvidenceBinding | undefined {
  const { sensorId, connectorId, source, channelId, sender } = feed
  if (!sensorId || !connectorId || !bindingId || !observation?.locator) return
  return { sensorId, connectorId, bindingId, source, channelId, sender, observation: { ...observation, locator: observation.locator } }
}
