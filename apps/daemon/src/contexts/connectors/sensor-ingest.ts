import { SensorEvent, SensorFragmentInput, SensorPollResult, type JsonValue, type SourceId } from '@damiao/contracts'
import { Schema } from 'effect'
import type { ConnectorChange, NewAmbientFragmentInput } from './domain.js'
import { connectorSourceLabel } from './sqlite.js'

export const decodeSensorEvent = Schema.decodeUnknownOption(SensorEvent)
export const decodeSensorFragments = Schema.decodeUnknownOption(Schema.Array(SensorFragmentInput))
export const decodeSensorPollResult = Schema.decodeUnknownOption(SensorPollResult)

export function eventToConnectorChange(event: SensorEvent): ConnectorChange {
  return {
    objectId: event.objectId,
    observation: event.observation,
    observedAt: event.observedAt,
    ...(event.sender !== undefined ? { sender: event.sender } : {}),
    ...(event.title !== undefined ? { title: event.title } : {}),
    ...(event.channel !== undefined ? { channel: event.channel } : {}),
    ...(event.workspaceHint !== undefined ? { workspaceHint: event.workspaceHint } : {}),
    ...(event.metadata !== undefined ? { metadata: event.metadata } : {}),
  }
}

export function normalizeFragments(
  defaultSource: SourceId,
  events: readonly SensorEvent[],
  explicitFragments: readonly SensorFragmentInput[] | undefined,
  bindingId: string | undefined,
): NewAmbientFragmentInput[] {
  const metadata = (value: JsonValue | undefined): JsonValue => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value ?? {}
    return { ...value, bindingId: bindingId ?? null }
  }
  if (explicitFragments && explicitFragments.length > 0) {
    return explicitFragments.map((frag) => ({
      source: frag.source ?? defaultSource,
      threadId: frag.threadId,
      threadTitle: frag.threadTitle ?? null,
      sender: frag.sender,
      timestamp: frag.timestamp,
      content: frag.content,
      workspaceHint: frag.workspaceHint ?? null,
      metadata: metadata(frag.metadata),
    }))
  }
  return events.map((event) => {
    const source = event.source ?? defaultSource
    return {
      source,
      threadId: event.threadId ?? event.objectId,
      threadTitle: event.title ?? null,
      sender: event.sender ?? connectorSourceLabel(source),
      timestamp: event.observedAt,
      content: event.observation,
      workspaceHint: event.workspaceHint ?? null,
      metadata: metadata(event.metadata),
    }
  })
}
