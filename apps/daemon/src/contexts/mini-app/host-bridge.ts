import { randomUUID } from 'node:crypto'
import { ClientRequestId, type Decision, type JsonValue, type MiniAppId } from '@damiao/contracts'
import { Effect } from 'effect'
import type { PluginHost } from '../../platform/plugin-host.js'
import type { Conversation } from '../conversation/domain.js'

export function makeHostBridge(conversation: Conversation['Service'], plugins: PluginHost['Service']) {
  async function proposeDecision(
    kind: 'external_write' | 'app_enable',
    proposal: JsonValue,
  ): Promise<Decision> {
    return Effect.runPromise(conversation.propose({
      clientRequestId: ClientRequestId.make(randomUUID()),
      expectedVersion: 0,
      kind,
      proposal,
    }))
  }

  async function broadcastAppUpdated(appId: MiniAppId, summary: Record<string, JsonValue>) {
    await Effect.runPromise(plugins.broadcast({
      type: 'app.updated',
      entityId: appId,
      version: 1,
      summary,
    }))
  }

  return { proposeDecision, broadcastAppUpdated }
}

export function asJsonObject(value: unknown): Record<string, JsonValue> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, JsonValue>
  }
  return {}
}
