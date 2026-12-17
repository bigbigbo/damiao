import type { ProactiveFeed } from '@damiao/contracts'
import type { Connection } from '../../platform/sqlite-store.js'
import { decodeObservation, type Observation, type VerifyTarget } from '../connectors/verification.js'
import { object } from './decision-validation.js'
import { excludedAttribution, readBoundFeedDelta, type FeedSource } from './feeds.js'

export function jsonRecord(raw: string | undefined) {
  try {
    const value: unknown = JSON.parse(raw ?? '{}')
    return object(value) ? value : {}
  } catch { return {} }
}

interface FeedEvidence {
  observation: Observation | undefined
  mutable: boolean
  bindingId: string | undefined
}

export function feedEvidenceReader(db: Connection) {
  const query = db.prepare<[string], string>('SELECT metadata_json FROM ambient_fragments WHERE id = ?').pluck()
  return (feedId: string): FeedEvidence => {
    const metadata = jsonRecord(query.get(feedId))
    const observation = decodeObservation(metadata.observation)
    // Old state snapshots without a versioned locator cannot be treated as historical messages.
    const mutable = ['observation', 'state', 'status', 'probe'].some((key) => Object.hasOwn(metadata, key))
    return { observation, mutable, bindingId: typeof metadata.bindingId === 'string' ? metadata.bindingId : undefined }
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

export function boundTarget(binding: EvidenceBinding | undefined, sources: readonly FeedSource[], excluded: readonly string[],
  purpose: VerifyTarget['purpose']): VerifyTarget | undefined {
  if (!binding || excludedAttribution(binding, excluded)) return
  const generation = sources.find((pair) => pair.sensorId === binding.sensorId && pair.connectorId === binding.connectorId
    && pair.bindingId === binding.bindingId)?.generation
  if (!generation) return
  return { ...binding.observation, sensorId: binding.sensorId, connectorId: binding.connectorId, bindingId: binding.bindingId, generation, purpose }
}

export function updatedObjectKeys(db: Connection, now: Date, sources: readonly FeedSource[], after: number, through: number) {
  const keys = new Map<string, { sensorId: string; connectorId: string; bindingId: string; objectKey: string }>()
  for (const { sensorId, connectorId, metadata } of readBoundFeedDelta(db, now, sources, after, through)) {
    const raw = jsonRecord(metadata)
    const observation = decodeObservation(raw.observation)
    const bindingId = raw.bindingId
    if (!observation?.locator || typeof bindingId !== 'string'
      || !sources.some((source) => source.sensorId === sensorId && source.connectorId === connectorId && source.bindingId === bindingId)) continue
    const { objectKey } = observation
    keys.set(JSON.stringify([sensorId, connectorId, bindingId, objectKey]), { sensorId, connectorId, bindingId, objectKey })
  }
  return [...keys.values()]
}

export function todoEvidence(db: Connection, id: string): EvidenceBinding | undefined {
  const binding = jsonRecord(db.prepare<[string], string>('SELECT binding_json FROM todos WHERE id = ?').pluck().get(id))
  const observation = decodeObservation(binding.observation)
  if (!observation?.locator || typeof binding.sensorId !== 'string' || typeof binding.connectorId !== 'string' || typeof binding.bindingId !== 'string'
    || typeof binding.source !== 'string' || typeof binding.sender !== 'string'
    || binding.channelId !== null && typeof binding.channelId !== 'string') return
  return { sensorId: binding.sensorId, connectorId: binding.connectorId, bindingId: binding.bindingId, source: binding.source, channelId: binding.channelId,
    sender: binding.sender, observation: { ...observation, locator: observation.locator } }
}
