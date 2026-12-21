import { NotFoundError, type ConnectorToolDescriptor, type JsonValue, type SourceId } from '@damiao/contracts'
import { collectMcpSecrets, fingerprintConfig, parseMcpConnectionConfig } from './mcp-config.js'
import { discoverMcpTools } from './mcp-tools.js'
import { closeClientAndTransport, connectMcpEntry, type PooledMcpEntry } from './mcp-transport.js'
import { SensorReadOnlyViolationError } from './connector-tools.js'
import { createKeyedAsyncLock, extractMcpConfigSecrets, runWithTimeout, scrubSecretsFromText } from './store-utils.js'

export { parseMcpConnectionConfig } from './mcp-config.js'
export type { McpConnectionConfig, McpRemoteConnectionConfig, McpStdioConnectionConfig, McpTransportKind } from './mcp-config.js'
export { DEFAULT_MCP_CONFIG_SCHEMA, createMcpConnectorRegistration, normalizeMcpConnectorSourceId, syncMcpJsonToRegistry } from './mcp-registration.js'

const DEFAULT_MCP_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_MCP_CALL_TIMEOUT_MS = 30_000

export interface McpProbeResult {
  readonly status: 'ready' | 'error'
  readonly toolCount: number
  readonly readOnlyToolNames: readonly string[]
  readonly tools: readonly ConnectorToolDescriptor[]
  readonly message: string
}

export interface McpCallToolOptions {
  readonly config?: Readonly<Record<string, JsonValue>>
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly readOnlyToolAllowlist?: readonly string[]
  readonly expectedGeneration?: number
}

export interface McpReadOnlyProxy {
  readonly connectorId: SourceId
  listTools(): Promise<readonly ConnectorToolDescriptor[]>
  callReadOnly(
    toolName: string,
    args?: Readonly<Record<string, JsonValue>>,
    opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<unknown>
}

export interface McpClientPoolOptions {
  readonly defaultConnectTimeoutMs?: number
  readonly defaultCallTimeoutMs?: number
}

/**
 * Persistent MCP client connection pool built on the official `@modelcontextprotocol/sdk`.
 * - Supports stdio (`StdioClientTransport`) and Streamable HTTP (`StreamableHTTPClientTransport`)
 *   with automatic fallback to SSE (`SSEClientTransport`).
 * - Caches live connections keyed by connectorId + config fingerprint and auto-reconnects on config drift.
 * - Enforces strict read-only proxies for Sensors (throwing SensorReadOnlyViolationError on any write/unknown tool).
 */
export class McpClientPool {
  private readonly defaultConnectTimeoutMs: number
  private readonly defaultCallTimeoutMs: number
  private readonly entries = new Map<SourceId, PooledMcpEntry>()
  private readonly cachedToolsByConnector = new Map<SourceId, readonly ConnectorToolDescriptor[]>()
  private readonly trackedConnectorIds = new Set<SourceId>()
  private readonly generations = new Map<SourceId, number>()
  private readonly withConnectorLock = createKeyedAsyncLock()
  private closed = false

  constructor(options: McpClientPoolOptions = {}) {
    this.defaultConnectTimeoutMs = Math.max(100, options.defaultConnectTimeoutMs ?? DEFAULT_MCP_CONNECT_TIMEOUT_MS)
    this.defaultCallTimeoutMs = Math.max(100, options.defaultCallTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS)
  }

  getGeneration(connectorId: SourceId): number {
    return this.generations.get(connectorId) ?? 0
  }

  getActivePid(connectorId: SourceId): number | null {
    return this.entries.get(connectorId)?.stdioTransport?.pid ?? null
  }

  hasConnection(connectorId: SourceId): boolean {
    return this.entries.has(connectorId)
  }

  /**
   * Pure in-memory read of cached tool descriptors for passive status views.
   * Never spawns a child process or opens a remote network connection.
   */
  getCachedTools(connectorId: SourceId): readonly ConnectorToolDescriptor[] | null {
    const live = this.entries.get(connectorId)?.toolsCache
    if (live !== undefined && live !== null) return live
    return this.cachedToolsByConnector.get(connectorId) ?? null
  }

  private async ensureConnectedUnlocked(
    connectorId: SourceId,
    rawConfig: Readonly<Record<string, JsonValue>> | undefined,
    readOnlyToolAllowlist: readonly string[] | undefined,
    timeoutMs: number,
    expectedGeneration?: number,
    signal?: AbortSignal,
  ): Promise<PooledMcpEntry> {
    if (this.closed) {
      throw new Error(`McpClientPool is closed and cannot connect "${connectorId}".`)
    }
    if (expectedGeneration !== undefined && this.getGeneration(connectorId) !== expectedGeneration) {
      throw new NotFoundError({
        message: `MCP connector "${connectorId}" handle is stale (disconnected or reconfigured).`,
      })
    }
    const existing = this.entries.get(connectorId)
    if (!rawConfig) {
      if (existing) return existing
      throw new NotFoundError({
        message: `MCP connector "${connectorId}" is not connected and no config was supplied.`,
      })
    }

    const parsed = parseMcpConnectionConfig(rawConfig, readOnlyToolAllowlist)
    const nextFingerprint = fingerprintConfig(parsed)
    if (existing && existing.fingerprint === nextFingerprint) {
      return existing
    }
    if (existing) {
      this.entries.delete(connectorId)
      this.cachedToolsByConnector.delete(connectorId)
      await closeClientAndTransport(existing.client, existing.transport)
    }

    this.trackedConnectorIds.add(connectorId)
    const fresh = await connectMcpEntry(connectorId, parsed, timeoutMs, (entry) => {
      if (this.entries.get(connectorId) === entry) {
        this.entries.delete(connectorId)
      }
    }, signal)
    if (signal?.aborted || this.closed || (expectedGeneration !== undefined && this.getGeneration(connectorId) !== expectedGeneration)) {
      await closeClientAndTransport(fresh.client, fresh.transport)
      this.trackedConnectorIds.delete(connectorId)
      throw new NotFoundError({
        message: `MCP connector "${connectorId}" handle became stale while connecting.`,
      })
    }
    this.entries.set(connectorId, fresh)
    return fresh
  }

  async probe(
    connectorId: SourceId,
    rawConfig: Readonly<Record<string, JsonValue>>,
    opts?: {
      readonly timeoutMs?: number
      readonly readOnlyToolAllowlist?: readonly string[]
      readonly expectedGeneration?: number
    },
  ): Promise<McpProbeResult> {
    let secrets: string[] = extractMcpConfigSecrets(rawConfig)
    try {
      const parsed = parseMcpConnectionConfig(rawConfig, opts?.readOnlyToolAllowlist)
      secrets = [...new Set([...secrets, ...collectMcpSecrets(parsed)])]
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error)
      return {
        status: 'error',
        toolCount: 0,
        readOnlyToolNames: [],
        tools: [],
        message: scrubSecretsFromText(rawMessage, secrets),
      }
    }

    const timeoutMs = Math.max(100, opts?.timeoutMs ?? this.defaultConnectTimeoutMs)
    return await this.withConnectorLock(connectorId, async () => {
      try {
        const entry = await this.ensureConnectedUnlocked(
          connectorId,
          rawConfig,
          opts?.readOnlyToolAllowlist,
          timeoutMs,
          opts?.expectedGeneration,
        )
        const tools = await discoverMcpTools(connectorId, entry, timeoutMs, true, this.cachedToolsByConnector)
        const readOnlyToolNames = tools.filter((t) => t.readOnly).map((t) => t.name)
        return {
          status: 'ready',
          toolCount: tools.length,
          readOnlyToolNames,
          tools,
          message: `Connected (${tools.length} tool(s), ${readOnlyToolNames.length} read-only).`,
        }
      } catch (error) {
        const generationMismatch =
          opts?.expectedGeneration !== undefined
          && this.getGeneration(connectorId) !== opts.expectedGeneration
        if (!generationMismatch) {
          const existing = this.entries.get(connectorId)
          if (existing) {
            this.entries.delete(connectorId)
            await closeClientAndTransport(existing.client, existing.transport)
          }
        }
        const rawMessage = error instanceof Error ? error.message : String(error)
        return {
          status: 'error',
          toolCount: 0,
          readOnlyToolNames: [],
          tools: [],
          message: scrubSecretsFromText(rawMessage, secrets),
        }
      }
    })
  }

  async listTools(
    connectorId: SourceId,
    rawConfig?: Readonly<Record<string, JsonValue>>,
    opts?: {
      readonly timeoutMs?: number
      readonly readOnlyToolAllowlist?: readonly string[]
      readonly forceRefresh?: boolean
      readonly expectedGeneration?: number
      readonly signal?: AbortSignal
    },
  ): Promise<readonly ConnectorToolDescriptor[]> {
    const timeoutMs = Math.max(100, opts?.timeoutMs ?? this.defaultConnectTimeoutMs)
    return await this.withConnectorLock(connectorId, async () => {
      opts?.signal?.throwIfAborted()
      const entry = await this.ensureConnectedUnlocked(
        connectorId,
        rawConfig,
        opts?.readOnlyToolAllowlist,
        timeoutMs,
        opts?.expectedGeneration,
        opts?.signal,
      )
      opts?.signal?.throwIfAborted()
      return await discoverMcpTools(connectorId, entry, timeoutMs, opts?.forceRefresh === true, this.cachedToolsByConnector, opts?.signal)
    })
  }

  async callTool(
    connectorId: SourceId,
    toolName: string,
    args: Readonly<Record<string, JsonValue>> = {},
    opts?: McpCallToolOptions,
  ): Promise<unknown> {
    const timeoutMs = Math.max(100, opts?.timeoutMs ?? this.defaultCallTimeoutMs)
    opts?.signal?.throwIfAborted()
    const entry = await this.withConnectorLock(connectorId, async () =>
      await this.ensureConnectedUnlocked(
        connectorId,
        opts?.config,
        opts?.readOnlyToolAllowlist,
        this.defaultConnectTimeoutMs,
        opts?.expectedGeneration,
        opts?.signal,
      ),
    )
    const secrets = collectMcpSecrets(entry.config)
    try {
      return await runWithTimeout(
        async (signal) =>
          await entry.client.callTool({
            name: toolName,
            arguments: { ...args },
          }, undefined, { signal }),
        timeoutMs,
        `MCP callTool ${connectorId}/${toolName}`,
        opts?.signal,
      )
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error)
      throw new Error(scrubSecretsFromText(rawMessage, secrets))
    }
  }

  /**
   * Security Hard Boundary: builds a strictly read-only proxy for bound Sensors.
   * Any invocation of a tool not discovered as `readOnly: true` immediately throws
   * SensorReadOnlyViolationError without ever sending a request to the MCP server.
   * Captures the connector generation at creation time so stale handles after
   * disconnect/remove/reconfigure can never respawn orphan MCP processes.
   */
  createReadOnlyProxy(
    connectorId: SourceId,
    rawConfig?: Readonly<Record<string, JsonValue>>,
    opts?: { readonly timeoutMs?: number; readonly readOnlyToolAllowlist?: readonly string[]; readonly signal?: AbortSignal },
  ): McpReadOnlyProxy {
    const capturedGeneration = this.getGeneration(connectorId)
    return Object.freeze({
      connectorId,
      listTools: async () =>
        await this.listTools(connectorId, rawConfig, {
          timeoutMs: opts?.timeoutMs,
          signal: opts?.signal,
          readOnlyToolAllowlist: opts?.readOnlyToolAllowlist,
          expectedGeneration: capturedGeneration,
        }),
      callReadOnly: async (
        toolName: string,
        args: Readonly<Record<string, JsonValue>> = {},
        callOpts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
      ) => {
        const signal = opts?.signal && callOpts?.signal ? AbortSignal.any([opts.signal, callOpts.signal]) : callOpts?.signal ?? opts?.signal
        const tools = await this.listTools(connectorId, rawConfig, {
          timeoutMs: opts?.timeoutMs,
          signal,
          readOnlyToolAllowlist: opts?.readOnlyToolAllowlist,
          expectedGeneration: capturedGeneration,
        })
        const matched = tools.find((tool) => tool.name === toolName)
        if (!matched || matched.readOnly !== true) {
          throw new SensorReadOnlyViolationError({
            connectorId,
            operation: toolName,
            message: `MCP tool "${toolName}" on connector "${connectorId}" is not read-only and is blocked for Sensors.`,
          })
        }
        return await this.callTool(connectorId, toolName, args, {
          config: rawConfig,
          timeoutMs: callOpts?.timeoutMs ?? opts?.timeoutMs,
          signal,
          readOnlyToolAllowlist: opts?.readOnlyToolAllowlist,
          expectedGeneration: capturedGeneration,
        })
      },
    })
  }

  async disconnect(connectorId: SourceId): Promise<void> {
    await this.withConnectorLock(connectorId, async () => {
      this.generations.set(connectorId, this.getGeneration(connectorId) + 1)
      const existing = this.entries.get(connectorId)
      this.entries.delete(connectorId)
      this.cachedToolsByConnector.delete(connectorId)
      this.trackedConnectorIds.delete(connectorId)
      if (!existing) return
      await closeClientAndTransport(existing.client, existing.transport)
    })
  }

  async closeAll(): Promise<void> {
    this.closed = true
    const ids = new Set<SourceId>([...this.entries.keys(), ...this.trackedConnectorIds])
    await Promise.allSettled([...ids].map((id) => this.disconnect(id)))
  }
}
