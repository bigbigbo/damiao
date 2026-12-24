import { NotFoundError, SourceId, ValidationError, type ConfigFieldSchema, type ConnectorDescriptor, type ConnectorHealth, type ConnectorInstanceConfig, type ConnectorKind, type ConnectorStatusSnapshot, type ConnectorToolDescriptor, type JsonValue } from '@damiao/contracts'
import { Option, Schema } from 'effect'
import { probeConnector } from './connector-health.js'
import { acquireReadOnlyClient, isToolAllowedReadOnly, resolveLocalTools, resolveMcpTools } from './connector-tools.js'
import type { McpClientPool } from './mcp-pool.js'
import { connectorSecretValues, defaultConfigFromSchema, effectiveConnectorSecretKeys, readConnectorConfig, readConnectorRegistryFile, redactConnectorInstanceConfig, updateConnectorConfigWith, withConnectorRegistryLock, writeConnectorRegistryFile, type UpdateConnectorConfigOptions, type UpdateConnectorInstancePatch } from './registry-config.js'
import { verifyConnectorObservation, type ConnectorVerification, type VerifiedObservation, type VerifyTarget } from './verification.js'

export { SensorReadOnlyViolationError } from './connector-tools.js'
export { connectorRegistryFilePath, readConnectorRegistryFile, redactConnectorInstanceConfig, withConnectorRegistryLock, writeConnectorRegistryFile } from './registry-config.js'
export type { ConnectorRegistryFile, UpdateConnectorConfigOptions, UpdateConnectorInstancePatch } from './registry-config.js'

export interface ConnectorRuntimeCtx {
  readonly connectorId: SourceId
  readonly config: Readonly<Record<string, JsonValue>>
  readonly enabled: boolean
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly expectedGeneration?: number
}

export interface ConnectorTool extends ConnectorToolDescriptor {
  readonly execute?: (args: Readonly<Record<string, JsonValue>>, signal?: AbortSignal) => Promise<unknown>
}

export interface ConnectorPlugin {
  readonly id: SourceId
  readonly kind: 'local-plugin'
  readonly name: string
  readonly description: string
  readonly builtIn?: boolean
  readonly configSchema: readonly ConfigFieldSchema[]
  readonly readOnlyToolAllowlist?: readonly string[]
  /**
   * Explicit allowlist of own method names permitted on the read-only native facade (default-deny).
   * When omitted or empty, NO callable native methods are exposed to Sensors.
   * Plugin authors are responsible for ensuring explicitly allowlisted methods are strictly
   * side-effect-free and never return mutable or write-capable client handles.
   */
  readonly readOnlyNativeMethods?: readonly string[]
  readonly verification?: ConnectorVerification
  probe(ctx: ConnectorRuntimeCtx): Promise<Omit<ConnectorHealth, 'checkedAt'> | ConnectorHealth>
  getTools?(ctx: ConnectorRuntimeCtx): readonly ConnectorTool[] | Promise<readonly ConnectorTool[]>
  createReadOnlyClient?(ctx: ConnectorRuntimeCtx): Readonly<Record<string, unknown>>
}

export interface McpConnectorRegistration {
  readonly id: SourceId
  readonly kind: 'mcp'
  readonly name: string
  readonly description: string
  readonly builtIn?: boolean
  readonly configSchema?: readonly ConfigFieldSchema[]
  readonly readOnlyToolAllowlist?: readonly string[]
  readonly icon?: ConnectorDescriptor['icon']
  readonly managedBy?: ConnectorDescriptor['managedBy']
  readonly accountLabel?: ConnectorDescriptor['accountLabel']
  readonly tools?: readonly ConnectorToolDescriptor[]
  probe?(ctx: ConnectorRuntimeCtx): Promise<Omit<ConnectorHealth, 'checkedAt'> | ConnectorHealth>
  listTools?(ctx: ConnectorRuntimeCtx): Promise<readonly ConnectorToolDescriptor[]>
  callTool?(
    toolName: string,
    args: Readonly<Record<string, JsonValue>>,
    ctx: ConnectorRuntimeCtx,
  ): Promise<unknown>
}

export type RegisteredConnector = ConnectorPlugin | McpConnectorRegistration

export interface ConnectorReadOnlyClient {
  readonly connectorId: SourceId
  readonly bindingId?: string
  readonly kind: ConnectorKind
  readonly readOnlyToolNames: readonly string[]
  listTools(): Promise<readonly ConnectorToolDescriptor[]>
  callTool(toolName: string, args?: Readonly<Record<string, JsonValue>>, signal?: AbortSignal): Promise<unknown>
  callReadOnly(toolName: string, args?: Readonly<Record<string, JsonValue>>, signal?: AbortSignal): Promise<unknown>
  readonly native?: Readonly<Record<string, unknown>>
}

const decodeSourceId = Schema.decodeUnknownOption(SourceId)

const DEFAULT_CONNECTOR_TIMEOUT_MS = 15_000
const MCP_DISCOVERY_COOLDOWN_MS = 20_000

type McpDiscovery = { readonly generation: number | undefined } & (
  | { readonly controller: AbortController; readonly waitSignal: AbortSignal; readonly promise: Promise<readonly ConnectorToolDescriptor[]> }
  | { readonly tools: readonly ConnectorToolDescriptor[] }
  | { readonly retryAt: number }
)

function toDescriptor(connector: RegisteredConnector): ConnectorDescriptor {
  const mcp = connector.kind === 'mcp' ? connector : undefined
  return {
    id: connector.id,
    kind: connector.kind,
    name: connector.name,
    description: connector.description,
    builtIn: connector.builtIn ?? false,
    configSchema: [...(connector.configSchema ?? [])],
    icon: mcp?.icon ?? (mcp ? 'mcp' : connector.builtIn ? connector.id : 'plugin'),
    managedBy: mcp?.managedBy ?? (mcp ? 'mcp' : connector.builtIn ? 'builtin' : 'user-plugin'),
    ...(mcp?.accountLabel !== undefined ? { accountLabel: mcp.accountLabel } : {}),
    ...(connector.readOnlyToolAllowlist ? { readOnlyToolAllowlist: [...connector.readOnlyToolAllowlist] } : {}),
  }
}

export interface ConnectorRegistryOptions {
  readonly directory: string
  readonly defaultTimeoutMs?: number
  readonly now?: () => Date
  readonly mcpPool?: McpClientPool
}

export class ConnectorRegistry {
  private readonly directory: string
  private readonly defaultTimeoutMs: number
  private readonly now: () => Date
  private readonly mcpPool: McpClientPool | undefined
  private readonly plugins = new Map<SourceId, RegisteredConnector>()
  private readonly revisions = new Map<SourceId, number>()
  private readonly healthCache = new Map<SourceId, ConnectorHealth>()
  private readonly mcpDiscovery = new Map<SourceId, McpDiscovery>()
  private mcpDiscoveryClosed = false

  constructor(options: ConnectorRegistryOptions) {
    this.directory = options.directory
    this.defaultTimeoutMs = Math.max(10, options.defaultTimeoutMs ?? DEFAULT_CONNECTOR_TIMEOUT_MS)
    this.now = options.now ?? (() => new Date())
    this.mcpPool = options.mcpPool
  }

  register(connector: RegisteredConnector): void {
    const parsedId = decodeSourceId(connector.id)
    if (Option.isNone(parsedId)) {
      throw new ValidationError({ message: `Invalid connector id: "${connector.id}"` })
    }
    this.clearMcpDiscovery(parsedId.value)
    this.plugins.set(parsedId.value, connector)
    this.revisions.set(parsedId.value, (this.revisions.get(parsedId.value) ?? 0) + 1)
  }

  unregister(connectorId: SourceId): boolean {
    this.healthCache.delete(connectorId)
    this.clearMcpDiscovery(connectorId)
    if (this.mcpPool) {
      void this.mcpPool.disconnect(connectorId).catch(() => {})
    }
    return this.plugins.delete(connectorId)
  }

  async remove(connectorId: SourceId): Promise<void> {
    await withConnectorRegistryLock(this.directory, async () => {
      const file = await readConnectorRegistryFile(this.directory)
      const connectors = { ...file.connectors }
      const invalidRawConnectors = { ...file.invalidRawConnectors }
      if (Object.hasOwn(connectors, connectorId) || Object.hasOwn(invalidRawConnectors, connectorId)) {
        delete connectors[connectorId]
        delete invalidRawConnectors[connectorId]
        await writeConnectorRegistryFile(this.directory, {
          ...file, connectors, invalidRawConnectors, updatedAt: this.now().toISOString(),
        })
      }
      this.healthCache.delete(connectorId)
      this.clearMcpDiscovery(connectorId)
      this.plugins.delete(connectorId)
      await this.mcpPool?.disconnect(connectorId)
    })
  }

  unregisterPlugin(
    connectorId: SourceId,
    options: { readonly allowBuiltIn?: boolean } = {},
  ): boolean {
    const existing = this.plugins.get(connectorId)
    if (!existing) return false
    if (existing.builtIn === true && !options.allowBuiltIn) {
      throw new ValidationError({
        message: `Cannot unregister built-in connector "${connectorId}".`,
      })
    }
    return this.unregister(connectorId)
  }

  getPlugin(connectorId: SourceId): RegisteredConnector | undefined {
    return this.plugins.get(connectorId)
  }

  getCachedHealth(connectorId: SourceId): ConnectorHealth | undefined {
    return this.healthCache.get(connectorId)
  }

  listDescriptors(): readonly ConnectorDescriptor[] {
    return [...this.plugins.values()].map(toDescriptor)
  }

  async setupAvailability() {
    const file = await readConnectorRegistryFile(this.directory)
    let enabledCount = 0
    const disabledIds = new Set<SourceId>()
    for (const [id, plugin] of this.plugins) {
      if (file.invalidRawConnectors && id in file.invalidRawConnectors) {
        throw new ValidationError({ message: `Stored configuration for connector "${id}" is invalid.` })
      }
      const config = file.connectors[id]
      if (config && config.kind !== plugin.kind) continue
      if (config?.enabled) enabledCount++
      else disabledIds.add(id)
    }
    return { enabledCount, disabledIds }
  }

  async listEnabledMcpConnectorIds(): Promise<ReadonlySet<SourceId>> {
    const file = await readConnectorRegistryFile(this.directory)
    return new Set(Object.values(file.connectors)
      .filter(({ id, kind, enabled }) => kind === 'mcp' && enabled && this.plugins.get(id)?.kind === 'mcp')
      .map(({ id }) => id))
  }

  getRawConfig(connectorId: SourceId): Promise<ConnectorInstanceConfig> {
    return readConnectorConfig(this.directory, connectorId, this.plugins.get(connectorId))
  }

  async getConfig(connectorId: SourceId): Promise<ConnectorInstanceConfig> {
    const raw = await this.getRawConfig(connectorId)
    const plugin = this.plugins.get(connectorId)
    return redactConnectorInstanceConfig(raw, plugin?.configSchema)
  }

  async getSecretValuesForScrubbing(connectorId: SourceId): Promise<readonly string[]> {
    try {
      const raw = await this.getRawConfig(connectorId)
      const plugin = this.plugins.get(connectorId)
      return connectorSecretValues(raw, plugin?.configSchema)
    } catch {
      return []
    }
  }

  async listConfigs(): Promise<readonly ConnectorInstanceConfig[]> {
    const file = await readConnectorRegistryFile(this.directory)
    const ids = new Set<SourceId>([...this.plugins.keys(), ...(Object.keys(file.connectors) as SourceId[])])
    const results: ConnectorInstanceConfig[] = []
    for (const id of ids) {
      if (file.invalidRawConnectors && id in file.invalidRawConnectors) continue
      const plugin = this.plugins.get(id)
      const stored = file.connectors[id]
      const raw: ConnectorInstanceConfig = stored ?? {
        id,
        kind: plugin!.kind,
        enabled: false,
        config: defaultConfigFromSchema(plugin?.configSchema),
        updatedAt: null,
      }
      results.push(redactConnectorInstanceConfig(raw, plugin?.configSchema))
    }
    return results
  }

  updateConfigWith(
    connectorId: SourceId,
    buildPatch: (existing: ConnectorInstanceConfig | undefined) => UpdateConnectorInstancePatch | null,
    opts?: UpdateConnectorConfigOptions,
  ): Promise<{ readonly updated: boolean; readonly config: ConnectorInstanceConfig | null }> {
    return updateConnectorConfigWith({
      directory: this.directory,
      getPlugin: (id) => this.plugins.get(id),
      now: () => this.now(),
      onWritten: (id) => {
        this.healthCache.delete(id)
        this.clearMcpDiscovery(id)
        this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1)
      },
      mcpPool: this.mcpPool,
    }, connectorId, buildPatch, opts)
  }

  async updateConfig(
    connectorId: SourceId,
    patch: UpdateConnectorInstancePatch,
    opts?: UpdateConnectorConfigOptions,
  ): Promise<ConnectorInstanceConfig> {
    const result = await this.updateConfigWith(connectorId, () => patch, opts)
    return result.config!
  }

  async isEnabled(connectorId: SourceId): Promise<boolean> {
    try {
      const raw = await this.getRawConfig(connectorId)
      return raw.enabled
    } catch (error) {
      if (error instanceof NotFoundError) return false
      throw error
    }
  }

  probe(connectorId: SourceId, timeoutMs?: number): Promise<ConnectorHealth> {
    return probeConnector({
      getPlugin: (id) => this.plugins.get(id),
      getRawConfig: (id) => this.getRawConfig(id),
      clearMcpDiscovery: (id) => this.clearMcpDiscovery(id),
      healthCache: this.healthCache,
      defaultTimeoutMs: this.defaultTimeoutMs,
      now: () => this.now(),
      mcpPool: this.mcpPool,
    }, connectorId, timeoutMs)
  }

  private clearMcpDiscovery(connectorId: SourceId): void {
    const discovery = this.mcpDiscovery.get(connectorId)
    this.mcpDiscovery.delete(connectorId)
    if (discovery && 'controller' in discovery) discovery.controller.abort()
  }

  closeMcpDiscovery(): void {
    this.mcpDiscoveryClosed = true
    for (const id of this.mcpDiscovery.keys()) this.clearMcpDiscovery(id)
  }

  async discoverBrainMcpTools(connectorId: SourceId, waitSignal: AbortSignal): Promise<readonly ConnectorToolDescriptor[]> {
    if (this.mcpDiscoveryClosed) return []
    const cached = this.mcpPool?.getCachedTools(connectorId)
    if (cached) return cached
    const generation = this.mcpPool?.getGeneration(connectorId)
    const discovery = this.mcpDiscovery.get(connectorId)
    if (discovery && discovery.generation === generation) {
      if ('tools' in discovery) return discovery.tools
      // Once the initial turn's wait expires, let the warmup finish without delaying later turns.
      if ('controller' in discovery) return discovery.waitSignal.aborted ? [] : discovery.promise
      if (discovery.retryAt > this.now().getTime()) return []
    }

    this.clearMcpDiscovery(connectorId)
    const controller = new AbortController()
    const promise = this.listTools(connectorId, undefined, controller.signal).then((tools) => {
      if (this.mcpDiscovery.get(connectorId) !== pending || this.mcpPool?.getGeneration(connectorId) !== generation) return []
      if (this.mcpPool?.getCachedTools(connectorId)) this.mcpDiscovery.delete(connectorId)
      else this.mcpDiscovery.set(connectorId, { generation, tools })
      return tools
    }, () => {
      if (this.mcpDiscovery.get(connectorId) === pending) {
        this.mcpDiscovery.set(connectorId, { generation, retryAt: this.now().getTime() + MCP_DISCOVERY_COOLDOWN_MS })
      }
      return []
    })
    const pending: McpDiscovery = { generation, controller, waitSignal, promise }
    this.mcpDiscovery.set(connectorId, pending)
    return promise
  }

  async listTools(connectorId: SourceId, timeoutMs?: number, signal?: AbortSignal): Promise<readonly ConnectorToolDescriptor[]> {
    signal?.throwIfAborted()
    const plugin = this.plugins.get(connectorId)
    if (!plugin) {
      throw new NotFoundError({ message: `Connector "${connectorId}" is not registered.` })
    }
    const capturedGeneration = plugin.kind === 'mcp' ? this.mcpPool?.getGeneration(connectorId) : undefined
    const raw = await this.getRawConfig(connectorId)
    if (
      this.plugins.get(connectorId) !== plugin
      || (
        plugin.kind === 'mcp'
        && this.mcpPool
        && capturedGeneration !== undefined
        && this.mcpPool.getGeneration(connectorId) !== capturedGeneration
      )
    ) {
      throw new NotFoundError({
        message: `Connector "${connectorId}" was unregistered or reconfigured during listTools.`,
      })
    }
    const effectiveTimeoutMs = Math.max(10, timeoutMs ?? this.defaultTimeoutMs)
    if (plugin.kind === 'local-plugin') {
      const tools = await resolveLocalTools(plugin, raw, effectiveTimeoutMs)
      return tools.map(({ name, description, readOnly, inputSchema }) => ({
        name,
        description,
        readOnly,
        ...(inputSchema !== undefined ? { inputSchema } : {}),
      }))
    }
    const discovery = this.mcpDiscovery.get(connectorId)
    const tools = await resolveMcpTools(this.mcpPool, plugin, raw, effectiveTimeoutMs, capturedGeneration, signal)
    if (discovery && 'retryAt' in discovery && this.mcpDiscovery.get(connectorId) === discovery) {
      this.mcpDiscovery.delete(connectorId)
    }
    return tools
  }

  revision(connectorId: SourceId) {
    return this.plugins.has(connectorId) ? this.revisions.get(connectorId) : undefined
  }

  verify(target: VerifyTarget, signal: AbortSignal): Promise<VerifiedObservation> {
    return verifyConnectorObservation(this, () => this.now(), target, signal)
  }

  getReadOnlyClient(connectorId: SourceId, timeoutMs?: number, signal?: AbortSignal): Promise<ConnectorReadOnlyClient> {
    return acquireReadOnlyClient({
      getPlugin: (id) => this.plugins.get(id),
      getRawConfig: (id) => this.getRawConfig(id),
      defaultTimeoutMs: this.defaultTimeoutMs,
      mcpPool: this.mcpPool,
    }, connectorId, timeoutMs, signal)
  }

  async getStatus(
    connectorId: SourceId,
    boundSensorIds: readonly SourceId[] = [],
  ): Promise<ConnectorStatusSnapshot> {
    const plugin = this.plugins.get(connectorId)
    if (!plugin) {
      throw new NotFoundError({ message: `Connector "${connectorId}" is not registered.` })
    }
    const raw = await this.getRawConfig(connectorId)
    const redacted = redactConnectorInstanceConfig(raw, plugin.configSchema)
    // I3a: Never spawn stdio processes or open remote MCP connections during passive status reads.
    // For MCP connectors, read only already-cached tool descriptors (populated by probe or sensor runs)
    // or statically declared tools.
    let tools: readonly ConnectorToolDescriptor[]
    if (plugin.kind === 'mcp') {
      tools = this.mcpPool?.getCachedTools(connectorId) ?? plugin.tools ?? []
    } else {
      tools = await this.listTools(connectorId).catch(() => [] as readonly ConnectorToolDescriptor[])
    }
    const readOnlyToolNames: string[] = []
    for (const tool of tools) {
      try {
        if (isToolAllowedReadOnly(connectorId, tool, plugin.readOnlyToolAllowlist)) {
          readOnlyToolNames.push(tool.name)
        }
      } catch {
        // Skip conflicting tools in status view; getReadOnlyClient enforces ValidationError strictly.
      }
    }

    const cachedHealth = this.healthCache.get(connectorId)
    const health: ConnectorHealth = !raw.enabled
      ? { status: 'disabled', detail: 'Connector is disabled.', checkedAt: cachedHealth?.checkedAt ?? null }
      : (cachedHealth ?? { status: 'unconfigured', detail: 'Not probed yet.', checkedAt: null })

    return {
      descriptor: toDescriptor(plugin),
      config: redacted,
      health,
      toolCount: tools.length,
      readOnlyToolNames,
      boundSensorIds: [...boundSensorIds],
    }
  }

  async listStatuses(
    boundSensorIdsByConnector?: ReadonlyMap<SourceId, readonly SourceId[]>,
  ): Promise<readonly ConnectorStatusSnapshot[]> {
    const ids = [...this.plugins.keys()]
    return await Promise.all(
      ids.map(async (id) => {
        const boundSensorIds = [...(boundSensorIdsByConnector?.get(id) ?? [])]
        try {
          return await this.getStatus(id, boundSensorIds)
        } catch (error) {
          const plugin = this.plugins.get(id)!
          const detail = error instanceof Error ? error.message : String(error)
          const secretKeys = effectiveConnectorSecretKeys(plugin.kind, plugin.configSchema)
          const fallbackConfig = redactConnectorInstanceConfig(
            {
              id: plugin.id,
              kind: plugin.kind,
              enabled: false,
              config: defaultConfigFromSchema(plugin.configSchema),
              ...(secretKeys.length > 0 ? { secretKeys } : {}),
              updatedAt: null,
            },
            plugin.configSchema,
          )
          return {
            descriptor: toDescriptor(plugin),
            config: fallbackConfig,
            health: {
              status: 'error',
              detail,
              checkedAt: null,
            },
            toolCount: 0,
            readOnlyToolNames: [],
            boundSensorIds,
          } satisfies ConnectorStatusSnapshot
        }
      }),
    )
  }
}
