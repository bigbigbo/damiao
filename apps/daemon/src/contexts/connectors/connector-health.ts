import { NotFoundError, type ConnectorHealth, type ConnectorInstanceConfig, type SourceId } from '@damiao/contracts'
import type { McpClientPool } from './mcp-pool.js'
import { connectorSecretValues } from './registry-config.js'
import type { RegisteredConnector } from './registry.js'
import { runWithTimeout, scrubSecretsFromText } from './store-utils.js'

export async function probeConnector(
  { getPlugin, getRawConfig, clearMcpDiscovery, healthCache, defaultTimeoutMs, now, mcpPool }: {
    readonly getPlugin: (id: SourceId) => RegisteredConnector | undefined
    readonly getRawConfig: (id: SourceId) => Promise<ConnectorInstanceConfig>
    readonly clearMcpDiscovery: (id: SourceId) => void
    readonly healthCache: Map<SourceId, ConnectorHealth>
    readonly defaultTimeoutMs: number
    readonly now: () => Date
    readonly mcpPool: McpClientPool | undefined
  },
  connectorId: SourceId,
  timeoutMs?: number,
): Promise<ConnectorHealth> {
  const plugin = getPlugin(connectorId)
  if (!plugin) {
    throw new NotFoundError({ message: `Connector "${connectorId}" is not registered.` })
  }
  clearMcpDiscovery(connectorId)
  const capturedGeneration = plugin.kind === 'mcp' ? mcpPool?.getGeneration(connectorId) : undefined
  const isStillCurrent = (): boolean =>
    getPlugin(connectorId) === plugin
    && (
      plugin.kind !== 'mcp'
      || !mcpPool
      || capturedGeneration === undefined
      || mcpPool.getGeneration(connectorId) === capturedGeneration
    )

  const raw = await getRawConfig(connectorId)
  if (!isStillCurrent()) {
    throw new NotFoundError({
      message: `Connector "${connectorId}" was unregistered or reconfigured during probe.`,
    })
  }

  const checkedAt = now().toISOString()
  if (!raw.enabled) {
    const disabledHealth: ConnectorHealth = {
      status: 'disabled',
      detail: 'Connector is disabled.',
      checkedAt,
    }
    if (isStillCurrent()) {
      healthCache.set(connectorId, disabledHealth)
    }
    return disabledHealth
  }

  const secretValues = connectorSecretValues(raw, plugin.configSchema)
  const effectiveTimeoutMs = Math.max(10, timeoutMs ?? defaultTimeoutMs)

  try {
    if (plugin.probe) {
      const result = await runWithTimeout(
        (signal) =>
          plugin.probe!({
            connectorId,
            config: raw.config,
            enabled: raw.enabled,
            signal,
            ...(capturedGeneration !== undefined ? { expectedGeneration: capturedGeneration } : {}),
          }),
        effectiveTimeoutMs,
        `Connector "${connectorId}" probe`,
      )
      const normalized: ConnectorHealth = {
        status: result.status,
        detail: scrubSecretsFromText(result.detail, secretValues),
        checkedAt: 'checkedAt' in result && result.checkedAt ? result.checkedAt : checkedAt,
      }
      if (isStillCurrent()) {
        healthCache.set(connectorId, normalized)
      }
      return normalized
    }
    if (plugin.kind === 'mcp' && mcpPool) {
      const probeRes = await mcpPool.probe(connectorId, raw.config, {
        timeoutMs: effectiveTimeoutMs,
        readOnlyToolAllowlist: plugin.readOnlyToolAllowlist,
        ...(capturedGeneration !== undefined ? { expectedGeneration: capturedGeneration } : {}),
      })
      const normalized: ConnectorHealth = {
        status: probeRes.status,
        detail: scrubSecretsFromText(probeRes.message, secretValues),
        checkedAt,
      }
      if (isStillCurrent()) {
        healthCache.set(connectorId, normalized)
      }
      return normalized
    }
    const fallback: ConnectorHealth = {
      status: 'ready',
      detail: 'Connector is enabled.',
      checkedAt,
    }
    if (isStillCurrent()) {
      healthCache.set(connectorId, fallback)
    }
    return fallback
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error)
    const failed: ConnectorHealth = {
      status: 'error',
      detail: scrubSecretsFromText(rawMessage, secretValues),
      checkedAt,
    }
    if (isStillCurrent()) {
      healthCache.set(connectorId, failed)
    }
    return failed
  }
}
