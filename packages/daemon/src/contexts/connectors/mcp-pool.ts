import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  type ConfigFieldSchema,
  type ConnectorToolDescriptor,
  type JsonValue,
  NotFoundError,
  SourceId,
  ValidationError,
} from '@damiao/contracts'
import { Option, Schema } from 'effect'
import { validateHttpBaseUrl } from './connector-utils.js'
import {
  type ConnectorRegistry,
  type McpConnectorRegistration,
  SensorReadOnlyViolationError,
  readConnectorRegistryFile,
} from './registry.js'
import {
  createKeyedAsyncLock,
  extractMcpConfigSecrets,
  runWithTimeout,
  scrubSecretsFromText,
} from './store-utils.js'

const DEFAULT_MCP_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_MCP_CALL_TIMEOUT_MS = 30_000

const decodeSourceId = Schema.decodeUnknownOption(SourceId)

export type McpTransportKind = 'stdio' | 'http' | 'sse'

export interface McpStdioConnectionConfig {
  readonly transport: 'stdio'
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly readOnlyTools: readonly string[]
}

export interface McpRemoteConnectionConfig {
  readonly transport: 'http' | 'sse'
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly readOnlyTools: readonly string[]
  readonly composioManaged?: boolean
}

export type McpConnectionConfig = McpStdioConnectionConfig | McpRemoteConnectionConfig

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

interface PooledMcpEntry {
  readonly fingerprint: string
  readonly config: McpConnectionConfig
  readonly client: Client
  readonly transport: Transport
  readonly stdioTransport?: StdioClientTransport
  toolsCache: readonly ConnectorToolDescriptor[] | null
}

function asStringRecord(value: JsonValue | undefined): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') {
      result[k] = v
    }
  }
  return result
}

function asStringArray(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

function collectMcpSecrets(config: McpConnectionConfig): string[] {
  if (config.transport === 'stdio') {
    return extractMcpConfigSecrets({
      command: config.command,
      args: [...config.args],
      env: config.env,
    })
  }
  return extractMcpConfigSecrets({
    url: config.url,
    headers: config.headers,
  })
}

function normalizeTransportKind(raw: Readonly<Record<string, JsonValue>>): McpTransportKind {
  const rawType = typeof raw.transport === 'string'
    ? raw.transport.trim().toLowerCase()
    : typeof raw.type === 'string'
      ? raw.type.trim().toLowerCase()
      : ''
  if (rawType === 'stdio') return 'stdio'
  if (rawType === 'sse') return 'sse'
  if (rawType === 'http' || rawType === 'streamable-http' || rawType === 'streamablehttp') return 'http'
  if (typeof raw.command === 'string' && raw.command.trim().length > 0) return 'stdio'
  if (typeof raw.url === 'string' && raw.url.trim().length > 0) return 'http'
  throw new ValidationError({
    message: 'MCP connector config must specify either a stdio command or an http/sse url.',
  })
}

export function parseMcpConnectionConfig(
  raw: Readonly<Record<string, JsonValue>>,
  fallbackReadOnlyAllowlist?: readonly string[],
): McpConnectionConfig {
  const transport = normalizeTransportKind(raw)
  const configuredAllowlist = asStringArray(raw.readOnlyTools)
  const readOnlyTools = [...new Set([...configuredAllowlist, ...(fallbackReadOnlyAllowlist ?? [])])].sort()

  if (transport === 'stdio') {
    const command = typeof raw.command === 'string' ? raw.command.trim() : ''
    if (!command) {
      throw new ValidationError({ message: 'MCP stdio connector requires a non-empty command.' })
    }
    const args = asStringArray(raw.args)
    const env = asStringRecord(raw.env)
    const cwd = typeof raw.cwd === 'string' && raw.cwd.trim().length > 0 ? raw.cwd.trim() : undefined
    return {
      transport: 'stdio',
      command,
      args,
      env,
      ...(cwd ? { cwd } : {}),
      readOnlyTools,
    }
  }

  const rawUrl = typeof raw.url === 'string' ? raw.url.trim() : ''
  const url = validateHttpBaseUrl(rawUrl, 'MCP url', { stripTrailingSlash: false })
  const headers = asStringRecord(raw.headers)
  return {
    transport,
    url,
    headers,
    readOnlyTools,
    ...(raw.composio ? { composioManaged: true } : {}),
  }
}

function fingerprintConfig(config: McpConnectionConfig): string {
  const canonical =
    config.transport === 'stdio'
      ? {
          transport: config.transport,
          command: config.command,
          args: config.args,
          env: Object.entries(config.env).sort(([a], [b]) => a.localeCompare(b)),
          cwd: config.cwd ?? null,
          readOnlyTools: config.readOnlyTools,
        }
      : {
          transport: config.transport,
          url: config.url,
          headers: Object.entries(config.headers).sort(([a], [b]) => a.localeCompare(b)),
          readOnlyTools: config.readOnlyTools,
          composioManaged: config.composioManaged,
        }
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

interface RawMcpToolShape {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: unknown
  readonly annotations?: {
    readonly readOnlyHint?: boolean
  }
}

function mapMcpToolsToDescriptors(
  rawTools: readonly RawMcpToolShape[],
  config: McpConnectionConfig,
): readonly ConnectorToolDescriptor[] {
  const allowSet = new Set(config.readOnlyTools)
  const composioManaged = config.transport !== 'stdio' && config.composioManaged === true
  return rawTools.map((tool) => {
    const hint = tool.annotations?.readOnlyHint
    const composioMetaTool = composioManaged && /^composio_/i.test(tool.name)
    // Default-deny: only readOnlyHint === true OR explicit user allowlist (when hint is not explicitly false).
    const readOnly = !composioMetaTool && (hint === true || (hint !== false && allowSet.has(tool.name)))
    const inputSchema =
      tool.inputSchema !== undefined && tool.inputSchema !== null
        ? (tool.inputSchema as JsonValue)
        : undefined
    return {
      name: tool.name,
      description: tool.description ?? '',
      readOnly,
      ...(inputSchema !== undefined ? { inputSchema } : {}),
    }
  })
}

async function closeClientAndTransport(client: Client | null, transport: Transport | null): Promise<void> {
  try {
    if (client) {
      await client.close()
    } else if (transport) {
      await transport.close()
    }
  } catch {
    try {
      await transport?.close()
    } catch {
      // Best-effort cleanup on shutdown.
    }
  }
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

  private async connectEntry(
    connectorId: SourceId,
    config: McpConnectionConfig,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<PooledMcpEntry> {
    const fingerprint = fingerprintConfig(config)

    const createClient = () =>
      new Client(
        { name: 'damiao-daemon', version: '0.1.0' },
        { capabilities: {} },
      )

    if (config.transport === 'stdio') {
      const mergedEnv: Record<string, string> = {
        ...getDefaultEnvironment(),
        ...config.env,
      }
      const stdioTransport = new StdioClientTransport({
        command: config.command,
        args: [...config.args],
        env: mergedEnv,
        stderr: 'pipe',
        ...(config.cwd ? { cwd: config.cwd } : {}),
      })
      // Drain stderr silently so child logs never block pipe buffers or pollute daemon stdout.
      stdioTransport.stderr?.on('data', () => {})

      const client = createClient()
      try {
        await runWithTimeout(
          async () => {
            await client.connect(stdioTransport)
          },
          timeoutMs,
          `MCP stdio connect (${connectorId})`,
          signal,
        )
      } catch (error) {
        await closeClientAndTransport(client, stdioTransport)
        throw error
      }

      const entry: PooledMcpEntry = {
        fingerprint,
        config,
        client,
        transport: stdioTransport,
        stdioTransport,
        toolsCache: null,
      }
      stdioTransport.onclose = () => {
        if (this.entries.get(connectorId) === entry) {
          this.entries.delete(connectorId)
        }
      }
      return entry
    }

    const endpoint = new URL(config.url)
    const transportOptions = {
      requestInit: Object.keys(config.headers).length > 0 ? { headers: { ...config.headers } } : undefined,
      // Keep the Composio project key on the origin validated by the SDK.
      ...(config.composioManaged ? { fetch: ((input, init) => fetch(input, { ...init, redirect: 'error' })) satisfies typeof fetch } : {}),
    }

    if (config.transport === 'sse') {
      const sseTransport = new SSEClientTransport(endpoint, transportOptions)
      const client = createClient()
      try {
        await runWithTimeout(
          async () => {
            await client.connect(sseTransport)
          },
          timeoutMs,
          `MCP SSE connect (${connectorId})`,
          signal,
        )
      } catch (error) {
        await closeClientAndTransport(client, sseTransport)
        throw error
      }
      const entry: PooledMcpEntry = {
        fingerprint,
        config,
        client,
        transport: sseTransport,
        toolsCache: null,
      }
      sseTransport.onclose = () => {
        if (this.entries.get(connectorId) === entry) {
          this.entries.delete(connectorId)
        }
      }
      return entry
    }

    // Streamable HTTP with graceful fallback to legacy SSE transport.
    const streamableTransport = new StreamableHTTPClientTransport(endpoint, transportOptions)
    const streamableClient = createClient()
    try {
      await runWithTimeout(
        async () => {
          await streamableClient.connect(streamableTransport)
        },
        timeoutMs,
        `MCP HTTP connect (${connectorId})`,
        signal,
      )
      const entry: PooledMcpEntry = {
        fingerprint,
        config,
        client: streamableClient,
        transport: streamableTransport,
        toolsCache: null,
      }
      streamableTransport.onclose = () => {
        if (this.entries.get(connectorId) === entry) {
          this.entries.delete(connectorId)
        }
      }
      return entry
    } catch (primaryError) {
      await closeClientAndTransport(streamableClient, streamableTransport)
      signal?.throwIfAborted()

      const fallbackTransport = new SSEClientTransport(endpoint, transportOptions)
      const fallbackClient = createClient()
      try {
        await runWithTimeout(
          async () => {
            await fallbackClient.connect(fallbackTransport)
          },
          timeoutMs,
          `MCP SSE fallback connect (${connectorId})`,
          signal,
        )
        const entry: PooledMcpEntry = {
          fingerprint,
          config,
          client: fallbackClient,
          transport: fallbackTransport,
          toolsCache: null,
        }
        fallbackTransport.onclose = () => {
          if (this.entries.get(connectorId) === entry) {
            this.entries.delete(connectorId)
          }
        }
        return entry
      } catch {
        await closeClientAndTransport(fallbackClient, fallbackTransport)
        throw primaryError
      }
    }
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
    const fresh = await this.connectEntry(connectorId, parsed, timeoutMs, signal)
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

  private async discoverToolsUnlocked(
    connectorId: SourceId,
    entry: PooledMcpEntry,
    timeoutMs: number,
    forceRefresh: boolean,
    signal?: AbortSignal,
  ): Promise<readonly ConnectorToolDescriptor[]> {
    if (!forceRefresh && entry.toolsCache !== null) {
      return entry.toolsCache
    }
    const result = await runWithTimeout(
      (requestSignal) => entry.client.listTools(undefined, { signal: requestSignal }),
      timeoutMs,
      `MCP listTools (${connectorId})`,
      signal,
    )
    const descriptors = mapMcpToolsToDescriptors(
      (result.tools ?? []) as readonly RawMcpToolShape[],
      entry.config,
    )
    entry.toolsCache = descriptors
    this.cachedToolsByConnector.set(connectorId, descriptors)
    return descriptors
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
        const tools = await this.discoverToolsUnlocked(connectorId, entry, timeoutMs, true)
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
      return await this.discoverToolsUnlocked(connectorId, entry, timeoutMs, opts?.forceRefresh === true, opts?.signal)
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
