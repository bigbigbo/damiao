import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SourceId, type ConfigFieldSchema, type JsonValue } from '@damiao/contracts'
import { Option, Schema } from 'effect'
import { validateHttpBaseUrl } from './connector-utils.js'
import type { McpTransportKind } from './mcp-config.js'
import type { McpClientPool } from './mcp-pool.js'
import { readConnectorRegistryFile } from './registry-config.js'
import type { ConnectorRegistry, McpConnectorRegistration } from './registry.js'

const decodeSourceId = Schema.decodeUnknownOption(SourceId)

export const DEFAULT_MCP_CONFIG_SCHEMA: readonly ConfigFieldSchema[] = [
  {
    key: 'transport',
    label: '传输协议',
    type: 'select',
    defaultValue: 'stdio',
    options: [
      { label: 'Stdio 本地进程', value: 'stdio' },
      { label: 'Streamable HTTP', value: 'http' },
      { label: 'SSE', value: 'sse' },
    ],
  },
  { key: 'command', label: '启动命令（stdio）', type: 'string', placeholder: 'npx' },
  { key: 'args', label: '命令行参数（stdio）', type: 'string_list' },
  { key: 'env', label: '环境变量（stdio，密钥隔离）', type: 'secret' },
  { key: 'url', label: '远程端点 URL（http/sse）', type: 'string', placeholder: 'https://mcp.example.com/mcp' },
  { key: 'headers', label: '请求头（http/sse，密钥隔离）', type: 'secret' },
  { key: 'readOnlyTools', label: '显式只读工具白名单', type: 'string_list' },
]

export function createMcpConnectorRegistration(options: Pick<McpConnectorRegistration,
  'id' | 'name' | 'description' | 'builtIn' | 'configSchema' | 'readOnlyToolAllowlist' | 'icon' | 'managedBy' | 'accountLabel'
> & {
  readonly mcpPool: McpClientPool
}): McpConnectorRegistration {
  const { mcpPool, builtIn, configSchema, ...descriptor } = options
  const { readOnlyToolAllowlist } = descriptor
  return {
    ...descriptor,
    kind: 'mcp',
    builtIn: builtIn ?? false,
    configSchema: configSchema ?? DEFAULT_MCP_CONFIG_SCHEMA,
    async probe(ctx) {
      const result = await mcpPool.probe(ctx.connectorId, ctx.config, {
        readOnlyToolAllowlist,
        ...(ctx.expectedGeneration !== undefined ? { expectedGeneration: ctx.expectedGeneration } : {}),
      })
      return {
        status: result.status,
        detail: result.message,
      }
    },
    async listTools(ctx) {
      if (!ctx.enabled) return []
      return await mcpPool.listTools(ctx.connectorId, ctx.config, {
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
        readOnlyToolAllowlist,
        ...(ctx.expectedGeneration !== undefined ? { expectedGeneration: ctx.expectedGeneration } : {}),
      })
    },
    async callTool(toolName, args, ctx) {
      return await mcpPool.callTool(ctx.connectorId, toolName, args, {
        config: ctx.config,
        readOnlyToolAllowlist,
        expectedGeneration: ctx.expectedGeneration,
        signal: ctx.signal,
        timeoutMs: ctx.timeoutMs,
      })
    },
  }
}

export function normalizeMcpConnectorSourceId(serverName: string): SourceId | null {
  const cleaned = serverName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!cleaned) return null
  const candidate = `mcp:${cleaned}`.slice(0, 64)
  const decoded = decodeSourceId(candidate)
  return Option.isSome(decoded) ? decoded.value : null
}

function normalizeSecretMapForSync(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const normalized: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') continue
    const trimmed = v.trim()
    if (!trimmed) continue
    normalized[k] = trimmed
  }
  return Object.keys(normalized).length > 0 ? normalized : null
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (value === undefined || value === null) return null
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue)
  if (typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalizeJsonValue((value as Record<string, unknown>)[key])
    }
    return sorted
  }
  return value
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalizeJsonValue(left)) === JSON.stringify(canonicalizeJsonValue(right))
}

/**
 * Non-destructively imports and synchronizes servers from `<directory>/mcp.json` into
 * `ConnectorRegistry` backed by `McpClientPool`, without modifying `mcp.json` or breaking
 * `brain/capabilities.ts`.
 *
 * - Newly imported entries default to `enabled: false` so Damiao does not spawn duplicate MCP
 *   processes alongside `capabilities.ts` until explicitly enabled in V2.
 * - Already-imported `mcp.json`-managed entries track connection and credential changes from
 *   `mcp.json` atomically under `ConnectorRegistry`'s lock (disabling + disconnecting if disabled
 *   in `mcp.json`), while preserving user V2 overrides such as `enabled` and `readOnlyTools`.
 * - Entries removed from `mcp.json` (including when `mcp.json` is deleted with ENOENT) are
 *   atomically disabled, scrubbed of env/headers credentials, disconnected from `McpClientPool`,
 *   and unregistered from active plugins.
 */
export async function syncMcpJsonToRegistry(
  directory: string,
  registry: ConnectorRegistry,
  mcpPool: McpClientPool,
): Promise<readonly SourceId[]> {
  const mcpJsonPath = join(directory, 'mcp.json')
  let rawServers: Record<string, unknown>

  let rawText: string | null = null
  try {
    rawText = await readFile(mcpJsonPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      rawServers = {}
    } else {
      return []
    }
  }

  if (rawText !== null) {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      return []
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    const serversField = (parsed as { mcpServers?: unknown }).mcpServers
    if (!serversField || typeof serversField !== 'object' || Array.isArray(serversField)) return []
    rawServers = serversField as Record<string, unknown>
  } else {
    rawServers = {}
  }

  const activeIds = new Set<SourceId>()
  const syncedIds: SourceId[] = []

  for (const [name, rawServer] of Object.entries(rawServers)) {
    if (!rawServer || typeof rawServer !== 'object' || Array.isArray(rawServer)) continue
    const connectorId = normalizeMcpConnectorSourceId(name)
    if (!connectorId) continue

    const serverObj = rawServer as Record<string, unknown>
    const rawType = typeof serverObj.type === 'string'
      ? serverObj.type.trim().toLowerCase()
      : (typeof serverObj.command === 'string' ? 'stdio' : typeof serverObj.url === 'string' ? 'http' : '')
    const transport: McpTransportKind | null =
      rawType === 'stdio'
        ? 'stdio'
        : rawType === 'sse'
          ? 'sse'
          : rawType === 'http' || rawType === 'streamable-http' || rawType === 'streamablehttp'
            ? 'http'
            : null
    if (!transport) continue

    const mcpJsonEnabled = serverObj.enabled === true
    const incomingConfig: Record<string, JsonValue> = {
      transport,
      mcpJsonSource: 'mcp.json',
      mcpJsonEnabled,
      removedFromMcpJson: false,
    }
    if (transport === 'stdio') {
      if (typeof serverObj.command !== 'string' || !serverObj.command.trim()) continue
      incomingConfig.command = serverObj.command.trim()
      incomingConfig.args = Array.isArray(serverObj.args)
        ? serverObj.args.filter((item): item is string => typeof item === 'string')
        : []
      incomingConfig.env = normalizeSecretMapForSync(serverObj.env)
      incomingConfig.cwd = typeof serverObj.cwd === 'string' && serverObj.cwd.trim() ? serverObj.cwd.trim() : null
      incomingConfig.url = null
      incomingConfig.headers = null
    } else {
      if (typeof serverObj.url !== 'string' || !serverObj.url.trim()) continue
      try {
        incomingConfig.url = validateHttpBaseUrl(serverObj.url, `MCP "${name}" url`, { stripTrailingSlash: false })
      } catch {
        continue
      }
      incomingConfig.headers = normalizeSecretMapForSync(serverObj.headers)
      incomingConfig.command = null
      incomingConfig.args = []
      incomingConfig.env = null
      incomingConfig.cwd = null
    }

    const existingPlugin = registry.getPlugin(connectorId)
    if (existingPlugin && existingPlugin.kind !== 'mcp') {
      continue
    }

    activeIds.add(connectorId)

    if (!existingPlugin) {
      registry.register(
        createMcpConnectorRegistration({
          id: connectorId,
          name,
          description: `Imported from mcp.json (${transport})`,
          mcpPool,
          builtIn: false,
        }),
      )
    }

    try {
      await registry.updateConfigWith(connectorId, (stored) => {
        if (!stored) {
          return {
            enabled: false,
            config: incomingConfig,
          }
        }
        if (stored.config.mcpJsonSource !== 'mcp.json') {
          return null
        }

        const wasRemoved = stored.config.removedFromMcpJson === true
        const prevMcpEnabled = stored.config.mcpJsonEnabled === true
        const disabledInMcpJson = prevMcpEnabled && !mcpJsonEnabled
        const nextEnabled = wasRemoved || disabledInMcpJson ? false : stored.enabled

        const trackedKeys = [
          'transport',
          'command',
          'args',
          'env',
          'cwd',
          'url',
          'headers',
          'mcpJsonEnabled',
          'removedFromMcpJson',
        ] as const
        const configChanged = trackedKeys.some((key) => {
          if (key === 'env' || key === 'headers') {
            return !jsonValuesEqual(
              normalizeSecretMapForSync(stored.config[key]),
              incomingConfig[key],
            )
          }
          return !jsonValuesEqual(stored.config[key], incomingConfig[key])
        })

        if (!configChanged && nextEnabled === stored.enabled) {
          return null
        }
        return {
          enabled: nextEnabled,
          config: incomingConfig,
        }
      })
    } catch {
      // Skip individual invalid stored entries without failing sibling syncs.
      continue
    }

    syncedIds.push(connectorId)
  }

  // I1 + M1: Clean up mcp.json-managed connectors removed from mcp.json (including ENOENT).
  const currentRegistry = await readConnectorRegistryFile(directory).catch(() => null)
  if (currentRegistry) {
    for (const [rawId, entry] of Object.entries(currentRegistry.connectors)) {
      const id = rawId as SourceId
      if (activeIds.has(id)) continue
      if (entry.config.mcpJsonSource !== 'mcp.json') continue

      try {
        await registry.updateConfigWith(
          id,
          (stored) => {
            if (!stored || stored.config.mcpJsonSource !== 'mcp.json') return null
            const alreadyClean =
              stored.enabled === false
              && stored.config.mcpJsonEnabled === false
              && stored.config.removedFromMcpJson === true
              && stored.config.env === null
              && stored.config.headers === null
              && stored.config.command === null
              && stored.config.args === null
              && stored.config.url === null
            if (alreadyClean) return null
            return {
              enabled: false,
              config: {
                mcpJsonEnabled: false,
                removedFromMcpJson: true,
                env: null,
                headers: null,
                command: null,
                args: null,
                url: null,
              },
            }
          },
          { allowRemovedMcpJson: true },
        )
      } catch {
        // Best-effort cleanup for invalid entries.
      }
      registry.unregister(id)
      await mcpPool.disconnect(id).catch(() => {})
    }
  }

  return syncedIds
}
