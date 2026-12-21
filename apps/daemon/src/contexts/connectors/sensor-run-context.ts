import type { SensorInstanceConfig, SensorRuntimeHealth, SourceId } from '@damiao/contracts'
import type { ConnectorReadOnlyClient, ConnectorRegistry } from './registry.js'
import type { SensorIngestPayload, SensorIngestStats, SensorPlugin } from './sensor-runtime.js'
import type { SensorPersistedState } from './sensor-storage.js'
import { extractSecretStrings, secretKeysFromSchema } from './store-utils.js'

export const ERROR_HEALTH_FAILURE_THRESHOLD = 5

export interface SensorRunContext {
  readonly directory: string
  readonly now: () => Date
  readonly getPlugin: (sensorId: SourceId) => SensorPlugin | undefined
  readonly getRawConfig: (sensorId: SourceId) => Promise<SensorInstanceConfig>
  readonly collectSecretValuesForScrubbing: (plugin: SensorPlugin, cfg: SensorInstanceConfig, connectorId: SourceId | null) => Promise<string[]>
  readonly resolveBoundConnectorClient: (connectorId: SourceId | null) => ReturnType<typeof resolveBoundConnectorClient>
  readonly updateSensorState: (
    sensorId: SourceId,
    updater: (prev: SensorPersistedState) => SensorPersistedState | null,
  ) => Promise<SensorPersistedState>
  readonly computeNextRetryAt: (consecutiveFailures: number, nowDate: Date) => string
  readonly onIngest: ((payload: SensorIngestPayload) => void | SensorIngestStats | Promise<void | SensorIngestStats>) | undefined
  readonly liveHealth: Map<SourceId, SensorRuntimeHealth>
}

export async function collectSecretValuesForScrubbing(
  connectorRegistry: ConnectorRegistry | undefined,
  plugin: SensorPlugin,
  cfg: SensorInstanceConfig,
  connectorId: SourceId | null,
): Promise<string[]> {
  const sensorSecretKeys = secretKeysFromSchema(plugin.configSchema, cfg.secretKeys)
  const secrets = extractSecretStrings(cfg.config, sensorSecretKeys)
  if (connectorId && connectorRegistry) {
    const connSecrets = await connectorRegistry.getSecretValuesForScrubbing(connectorId)
    secrets.push(...connSecrets)
  }
  return secrets
}

export async function resolveBoundConnectorClient(
  connectorRegistry: ConnectorRegistry | undefined,
  connectorId: SourceId | null,
): Promise<{ ok: true; client: ConnectorReadOnlyClient | null } | { ok: false; error: string }> {
  if (!connectorId) return { ok: true, client: null }
  if (!connectorRegistry) {
    return { ok: false, error: `ConnectorRegistry is unavailable for bound connector "${connectorId}".` }
  }
  const enabled = await connectorRegistry.isEnabled(connectorId)
  if (!enabled) {
    return { ok: false, error: `Bound connector "${connectorId}" is disabled or not registered.` }
  }
  try {
    const client = await connectorRegistry.getReadOnlyClient(connectorId)
    return { ok: true, client }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
