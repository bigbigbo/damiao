import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  type ConfigFieldSchema,
  type ConnectorDescriptor,
  type ConnectorHealth,
  ConnectorInstanceConfig,
  type ConnectorKind,
  type ConnectorStatusSnapshot,
  type ConnectorToolDescriptor,
  type JsonValue,
  NotFoundError,
  SourceId,
  ValidationError,
} from '@damiao/contracts'
import { Option, Schema } from 'effect'
import type { McpClientPool } from './mcp-pool.js'
import { decodeLocator, decodeVerificationResult, decodeVerifyTool, type ConnectorVerification,
  type VerifiedObservation, type VerifyTarget } from './verification.js'
import {
  REDACTED_SECRET_PLACEHOLDER,
  atomicWriteJsonFile,
  createDirectoryAsyncLock,
  extractMcpConfigSecrets,
  extractSecretStrings,
  isPlainObject,
  mergeSecretValue,
  readEntryByEntryConfigFile,
  redactMcpArgs,
  redactMcpCommand,
  redactMcpUrl,
  redactSecretValue,
  runWithTimeout,
  scrubSecretsFromText,
  secretKeysFromSchema,
} from './store-utils.js'

export class SensorReadOnlyViolationError extends Schema.TaggedError<SensorReadOnlyViolationError>()(
  'SensorReadOnlyViolationError',
  {
    connectorId: Schema.String,
    operation: Schema.String,
    message: Schema.String,
  },
) {}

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

export interface UpdateConnectorInstancePatch {
  readonly enabled?: boolean
  readonly config?: Readonly<Record<string, JsonValue | undefined>>
}

export interface UpdateConnectorConfigOptions {
  /** Reject updates if the connector is not currently registered as an active plugin. */
  readonly requireRegistered?: boolean
  /** Internal escape hatch for syncMcpJsonToRegistry cleanup of removed mcp.json entries. */
  readonly allowRemovedMcpJson?: boolean
}

export interface ConnectorRegistryFile {
  readonly version: 1
  readonly connectors: Record<string, ConnectorInstanceConfig>
  readonly invalidRawConnectors?: Readonly<Record<string, unknown>>
  readonly extraTopLevel?: Readonly<Record<string, unknown>>
  readonly updatedAt: string | null
}

const decodeSourceId = Schema.decodeUnknownOption(SourceId)
const decodeConnectorInstance = Schema.decodeUnknownOption(ConnectorInstanceConfig)

const DEFAULT_CONNECTOR_TIMEOUT_MS = 15_000
const MCP_DISCOVERY_COOLDOWN_MS = 20_000
const MCP_BUILTIN_SECRET_KEYS = ['env', 'headers'] as const

type McpDiscovery = { readonly generation: number | undefined } & (
  | { readonly controller: AbortController; readonly waitSignal: AbortSignal; readonly promise: Promise<readonly ConnectorToolDescriptor[]> }
  | { readonly tools: readonly ConnectorToolDescriptor[] }
  | { readonly retryAt: number }
)

function containsRedactedPlaceholder(value: string, checkUrlDecoded = false): boolean {
  if (value.includes(REDACTED_SECRET_PLACEHOLDER)) return true
  if (checkUrlDecoded) {
    try {
      if (decodeURIComponent(value).includes(REDACTED_SECRET_PLACEHOLDER)) return true
    } catch {
      // Ignore malformed percent-encoding; literal check already ran.
    }
  }
  return false
}

function effectiveConnectorSecretKeys(
  kind: ConnectorKind,
  schema?: readonly ConfigFieldSchema[],
  existingSecretKeys?: readonly string[],
): string[] {
  const base = kind === 'mcp'
    ? [...(existingSecretKeys ?? []), ...MCP_BUILTIN_SECRET_KEYS]
    : existingSecretKeys
  return secretKeysFromSchema(schema, base)
}

const withRegistryDirectoryLock = createDirectoryAsyncLock()

export async function withConnectorRegistryLock<Value>(
  directory: string,
  fn: () => Promise<Value>,
): Promise<Value> {
  return withRegistryDirectoryLock(directory, fn)
}

export function connectorRegistryFilePath(directory: string): string {
  return join(directory, 'connectors', 'registry.json')
}

function defaultConfigFromSchema(schema: readonly ConfigFieldSchema[] | undefined): Record<string, JsonValue> {
  const result: Record<string, JsonValue> = {}
  for (const field of schema ?? []) {
    if (field.defaultValue !== undefined) {
      result[field.key] = field.defaultValue
    } else if (field.type === 'secret') {
      result[field.key] = null
    }
  }
  return result
}

function extractEnvSecretValues(config: Readonly<Record<string, JsonValue>>): string[] {
  if (!isPlainObject(config.env)) return []
  return Object.values(config.env).filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0 && v.trim() !== REDACTED_SECRET_PLACEHOLDER,
  )
}

export function redactConnectorInstanceConfig(
  instance: ConnectorInstanceConfig,
  schema?: readonly ConfigFieldSchema[],
): ConnectorInstanceConfig {
  const secretKeys = effectiveConnectorSecretKeys(instance.kind, schema, instance.secretKeys)
  const secretKeySet = new Set(secretKeys)
  const redactedConfig: Record<string, JsonValue> = {}
  const hasSecrets: Record<string, boolean> = {}
  const mcpEnvValues = instance.kind === 'mcp' ? extractEnvSecretValues(instance.config) : []

  for (const [key, value] of Object.entries(instance.config)) {
    if (secretKeySet.has(key)) {
      const { redacted, hasSecret } = redactSecretValue(value)
      redactedConfig[key] = redacted
      hasSecrets[key] = hasSecret
    } else if (instance.kind === 'mcp' && key === 'command' && typeof value === 'string' && value.trim().length > 0) {
      redactedConfig[key] = redactMcpCommand(value, mcpEnvValues)
    } else if (instance.kind === 'mcp' && key === 'args' && Array.isArray(value)) {
      const strArgs = value.filter((item): item is string => typeof item === 'string')
      redactedConfig[key] = redactMcpArgs(strArgs, mcpEnvValues)
    } else if (instance.kind === 'mcp' && key === 'url' && typeof value === 'string' && value.trim().length > 0) {
      redactedConfig[key] = redactMcpUrl(value)
    } else {
      redactedConfig[key] = value
    }
  }
  for (const key of secretKeys) {
    if (!(key in hasSecrets)) {
      hasSecrets[key] = false
      if (!(key in redactedConfig)) redactedConfig[key] = null
    }
  }

  return {
    ...instance,
    config: redactedConfig,
    ...(secretKeys.length > 0 ? { secretKeys, hasSecrets } : {}),
  }
}

export async function readConnectorRegistryFile(directory: string): Promise<ConnectorRegistryFile> {
  const parsed = await readEntryByEntryConfigFile({
    filePath: connectorRegistryFilePath(directory),
    mapKey: 'connectors',
    decodeEntry: decodeConnectorInstance,
    fileLabel: 'connectors/registry.json',
  })
  return {
    version: 1,
    connectors: parsed.validEntries,
    invalidRawConnectors: parsed.invalidRawEntries,
    extraTopLevel: parsed.extraTopLevel,
    updatedAt: parsed.updatedAt,
  }
}

export async function writeConnectorRegistryFile(
  directory: string,
  file: ConnectorRegistryFile,
): Promise<void> {
  const mergedConnectors: Record<string, unknown> = {
    ...(file.invalidRawConnectors ?? {}),
    ...file.connectors,
  }
  await atomicWriteJsonFile(
    connectorRegistryFilePath(directory),
    {
      ...(file.extraTopLevel ?? {}),
      version: 1,
      connectors: mergedConnectors,
      updatedAt: file.updatedAt,
    },
    'connector-registry',
  )
}

/**
 * Security Hard Boundary (B1 + R2-I1): builds a frozen null-prototype facade from ONLY own
 * enumerable properties of `rawClient`, strictly fail-closed (default-deny).
 * - Only own functions explicitly declared in `readOnlyNativeMethods` are exposed as bound wrappers.
 *   When `readOnlyNativeMethods` is omitted or empty, NO callable methods are exposed.
 * - Any undeclared own function or any non-function / nested object property is replaced with a
 *   non-configurable throwing stub/getter that raises SensorReadOnlyViolationError.
 * - Prototype chain is `null` so class prototype methods are completely unreachable.
 */
function buildReadOnlyNativeFacade(
  connectorId: SourceId,
  rawClient: Readonly<Record<string, unknown>>,
  explicitAllowedMethods?: readonly string[],
): Readonly<Record<string, unknown>> {
  const facade: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  const allowlistSet = new Set(explicitAllowedMethods ?? [])

  for (const key of Object.keys(rawClient)) {
    const value = rawClient[key]
    if (typeof value === 'function') {
      if (allowlistSet.has(key)) {
        const fn = value as (...args: unknown[]) => unknown
        Object.defineProperty(facade, key, {
          value: (...args: unknown[]) => fn.apply(rawClient, args),
          enumerable: true,
          writable: false,
          configurable: false,
        })
      } else {
        Object.defineProperty(facade, key, {
          value: () => {
            throw new SensorReadOnlyViolationError({
              connectorId,
              operation: key,
              message: `Read-only native facade blocked undeclared method "${key}" on connector "${connectorId}".`,
            })
          },
          enumerable: true,
          writable: false,
          configurable: false,
        })
      }
    } else {
      Object.defineProperty(facade, key, {
        get() {
          throw new SensorReadOnlyViolationError({
            connectorId,
            operation: key,
            message: `Read-only native facade blocked non-function property "${key}" on connector "${connectorId}".`,
          })
        },
        enumerable: true,
        configurable: false,
      })
    }
  }

  return Object.freeze(facade)
}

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

/**
 * Resolves whether a tool is permitted for read-only Sensors.
 * M1: If a tool is listed in `readOnlyToolAllowlist` AND explicitly declares `readOnly: false`,
 * fails closed with ValidationError rather than silently allowing a mutating tool.
 */
function isToolAllowedReadOnly(
  connectorId: SourceId,
  tool: ConnectorToolDescriptor,
  allowlist: readonly string[] | undefined,
): boolean {
  if (allowlist !== undefined) {
    if (!allowlist.includes(tool.name)) return false
    if (tool.readOnly === false) {
      throw new ValidationError({
        message: `Connector "${connectorId}" lists tool "${tool.name}" in readOnlyToolAllowlist, but the tool declares readOnly=false.`,
      })
    }
    return true
  }
  return tool.readOnly === true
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

  async listEnabledMcpConnectorIds(): Promise<ReadonlySet<SourceId>> {
    const file = await readConnectorRegistryFile(this.directory)
    return new Set(Object.values(file.connectors)
      .filter(({ id, kind, enabled }) => kind === 'mcp' && enabled && this.plugins.get(id)?.kind === 'mcp')
      .map(({ id }) => id))
  }

  async getRawConfig(connectorId: SourceId): Promise<ConnectorInstanceConfig> {
    const plugin = this.plugins.get(connectorId)
    const file = await readConnectorRegistryFile(this.directory)
    if (file.invalidRawConnectors && connectorId in file.invalidRawConnectors) {
      throw new ValidationError({
        message: `Stored configuration for connector "${connectorId}" is invalid.`,
      })
    }
    const stored = file.connectors[connectorId]
    if (stored) {
      const secretKeys = effectiveConnectorSecretKeys(stored.kind, plugin?.configSchema, stored.secretKeys)
      return {
        ...stored,
        ...(secretKeys.length > 0 ? { secretKeys } : {}),
      }
    }
    if (!plugin) {
      throw new NotFoundError({ message: `Connector "${connectorId}" is not registered.` })
    }
    const secretKeys = effectiveConnectorSecretKeys(plugin.kind, plugin.configSchema)
    return {
      id: plugin.id,
      kind: plugin.kind,
      enabled: false,
      config: defaultConfigFromSchema(plugin.configSchema),
      ...(secretKeys.length > 0 ? { secretKeys } : {}),
      updatedAt: null,
    }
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
      const secretKeys = effectiveConnectorSecretKeys(raw.kind, plugin?.configSchema, raw.secretKeys)
      const base = extractSecretStrings(raw.config, secretKeys)
      if (raw.kind === 'mcp') {
        return [...new Set([...base, ...extractMcpConfigSecrets(raw.config)])]
      }
      return base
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

  async updateConfigWith(
    connectorId: SourceId,
    buildPatch: (existing: ConnectorInstanceConfig | undefined) => UpdateConnectorInstancePatch | null,
    opts?: UpdateConnectorConfigOptions,
  ): Promise<{ readonly updated: boolean; readonly config: ConnectorInstanceConfig | null }> {
    const parsedId = decodeSourceId(connectorId)
    if (Option.isNone(parsedId)) {
      throw new ValidationError({ message: `Invalid connector id: "${connectorId}"` })
    }
    return withConnectorRegistryLock(this.directory, async () => {
      const plugin = this.plugins.get(parsedId.value)
      const file = await readConnectorRegistryFile(this.directory)
      if (file.invalidRawConnectors && parsedId.value in file.invalidRawConnectors) {
        throw new ValidationError({
          message: `Stored configuration for connector "${connectorId}" is invalid and cannot be updated blindly.`,
        })
      }
      const existing = file.connectors[parsedId.value]
      if (opts?.requireRegistered && !plugin) {
        throw new NotFoundError({ message: `Connector "${connectorId}" is not registered.` })
      }
      if (!plugin && existing?.config.removedFromMcpJson === true && !opts?.allowRemovedMcpJson) {
        throw new NotFoundError({ message: `Connector "${connectorId}" has been removed.` })
      }
      if (!plugin && !existing) {
        throw new NotFoundError({ message: `Connector "${connectorId}" is not registered.` })
      }

      const patch = buildPatch(existing)
      if (patch === null) {
        return {
          updated: false,
          config: existing ? redactConnectorInstanceConfig(existing, plugin?.configSchema) : null,
        }
      }

      const effectiveKind = plugin?.kind ?? existing!.kind
      const secretKeys = effectiveConnectorSecretKeys(effectiveKind, plugin?.configSchema, existing?.secretKeys)
      const secretKeySet = new Set(secretKeys)
      const baseConfig: Record<string, JsonValue> = {
        ...defaultConfigFromSchema(plugin?.configSchema),
        ...(existing?.config ?? {}),
      }

      // B1: Precompute redacted MCP command/url/args from existing config so round-tripping
      // redacted fields via PATCH preserves underlying secrets instead of storing '********'.
      const existingEnvValues = effectiveKind === 'mcp' && existing ? extractEnvSecretValues(existing.config) : []
      const existingCommand =
        effectiveKind === 'mcp' && typeof existing?.config.command === 'string' ? existing.config.command : null
      const redactedExistingCommand =
        existingCommand !== null ? redactMcpCommand(existingCommand, existingEnvValues) : null
      const existingUrl =
        effectiveKind === 'mcp' && typeof existing?.config.url === 'string' ? existing.config.url : null
      const redactedExistingUrl = existingUrl !== null ? redactMcpUrl(existingUrl) : null
      const existingArgs =
        effectiveKind === 'mcp' && Array.isArray(existing?.config.args)
          ? existing.config.args.filter((item): item is string => typeof item === 'string')
          : null
      const redactedExistingArgs =
        existingArgs !== null ? redactMcpArgs(existingArgs, existingEnvValues) : null

      if (patch.config) {
        for (const [key, value] of Object.entries(patch.config)) {
          if (secretKeySet.has(key)) {
            baseConfig[key] = mergeSecretValue(baseConfig[key], value)
          } else if (effectiveKind === 'mcp' && key === 'command' && typeof value === 'string') {
            const trimmed = value.trim()
            if (
              existingCommand !== null
              && (trimmed === REDACTED_SECRET_PLACEHOLDER || value === redactedExistingCommand)
            ) {
              baseConfig[key] = existingCommand
            } else if (containsRedactedPlaceholder(value)) {
              throw new ValidationError({
                message: `Connector "${connectorId}" config.command contains redacted placeholder "${REDACTED_SECRET_PLACEHOLDER}" and cannot be resolved unambiguously; provide the full command or keep it unchanged.`,
              })
            } else {
              baseConfig[key] = value
            }
          } else if (effectiveKind === 'mcp' && key === 'url' && typeof value === 'string') {
            const trimmed = value.trim()
            if (
              existingUrl !== null
              && (trimmed === REDACTED_SECRET_PLACEHOLDER || trimmed === redactedExistingUrl)
            ) {
              baseConfig[key] = existingUrl
            } else if (containsRedactedPlaceholder(value, true)) {
              throw new ValidationError({
                message: `Connector "${connectorId}" config.url contains redacted placeholder "${REDACTED_SECRET_PLACEHOLDER}" and cannot be resolved unambiguously; provide the full URL or keep it unchanged.`,
              })
            } else {
              baseConfig[key] = value
            }
          } else if (effectiveKind === 'mcp' && key === 'args' && Array.isArray(value)) {
            const incomingStrings = value.every((item) => typeof item === 'string')
              ? (value as readonly string[])
              : null
            if (
              existingArgs !== null
              && redactedExistingArgs !== null
              && incomingStrings !== null
              && incomingStrings.length === redactedExistingArgs.length
              && incomingStrings.every((item, idx) => item === redactedExistingArgs[idx])
            ) {
              baseConfig[key] = [...existingArgs]
            } else if (
              existingArgs !== null
              && redactedExistingArgs !== null
              && incomingStrings !== null
              && incomingStrings.length > redactedExistingArgs.length
              && redactedExistingArgs.every((item, idx) => incomingStrings[idx] === item)
            ) {
              const appendedTail = incomingStrings.slice(existingArgs.length)
              const badTailIdx = appendedTail.findIndex((item) => item.includes(REDACTED_SECRET_PLACEHOLDER))
              if (badTailIdx >= 0) {
                throw new ValidationError({
                  message: `Connector "${connectorId}" config.args[${existingArgs.length + badTailIdx}] contains redacted placeholder "${REDACTED_SECRET_PLACEHOLDER}" that cannot be matched unambiguously to the existing argument; provide the full secret value instead.`,
                })
              }
              baseConfig[key] = [...existingArgs, ...appendedTail]
            } else if (
              existingArgs !== null
              && redactedExistingArgs !== null
              && incomingStrings !== null
              && incomingStrings.length === redactedExistingArgs.length
            ) {
              baseConfig[key] = incomingStrings.map((item, idx) => {
                if (!item.includes(REDACTED_SECRET_PLACEHOLDER)) return item
                if (
                  item === redactedExistingArgs[idx]
                  && (idx === 0 || incomingStrings[idx - 1] === redactedExistingArgs[idx - 1])
                ) {
                  return existingArgs[idx]!
                }
                throw new ValidationError({
                  message: `Connector "${connectorId}" config.args[${idx}] contains redacted placeholder "${REDACTED_SECRET_PLACEHOLDER}" that cannot be matched unambiguously to the existing argument; provide the full secret value instead.`,
                })
              })
            } else {
              for (let idx = 0; idx < value.length; idx += 1) {
                const item = value[idx]
                if (typeof item === 'string' && item.includes(REDACTED_SECRET_PLACEHOLDER)) {
                  throw new ValidationError({
                    message: `Connector "${connectorId}" config.args[${idx}] contains redacted placeholder "${REDACTED_SECRET_PLACEHOLDER}" that cannot be matched unambiguously to the existing argument; provide the full secret value instead.`,
                  })
                }
              }
              baseConfig[key] = value
            }
          } else if (value !== undefined) {
            baseConfig[key] = value
          }
        }
      }

      const nowIso = this.now().toISOString()
      if (effectiveKind === 'mcp' && baseConfig.verifyTool != null) {
        const mapping = decodeVerifyTool(baseConfig.verifyTool)
        const declared = Array.isArray(baseConfig.readOnlyTools) ? baseConfig.readOnlyTools : []
        if (!mapping || (!declared.includes(mapping.toolName) && !plugin?.readOnlyToolAllowlist?.includes(mapping.toolName))) {
          throw new ValidationError({ message: 'verifyTool must map locator arguments to an explicitly allowlisted read-only tool.' })
        }
      }
      const identityConfig = (config: Readonly<Record<string, JsonValue>> | undefined) => {
        const { verifyTool: _verifyTool, readOnlyTools: _readOnlyTools, ...rest } = config ?? {}
        return rest
      }
      const bindingId = existing && isDeepStrictEqual(identityConfig(existing.config), identityConfig(baseConfig))
        ? existing.bindingId ?? connectorId : randomUUID()
      const nextRaw: ConnectorInstanceConfig = {
        id: parsedId.value,
        kind: effectiveKind,
        enabled: patch.enabled ?? existing?.enabled ?? false,
        bindingId,
        config: baseConfig,
        ...(secretKeys.length > 0 ? { secretKeys } : {}),
        updatedAt: nowIso,
      }

      await writeConnectorRegistryFile(this.directory, {
        version: 1,
        connectors: {
          ...file.connectors,
          [parsedId.value]: nextRaw,
        },
        invalidRawConnectors: file.invalidRawConnectors,
        extraTopLevel: file.extraTopLevel,
        updatedAt: nowIso,
      })
      this.healthCache.delete(parsedId.value)
      this.clearMcpDiscovery(parsedId.value)
      this.revisions.set(parsedId.value, (this.revisions.get(parsedId.value) ?? 0) + 1)
      if (this.mcpPool && nextRaw.kind === 'mcp') {
        await this.mcpPool.disconnect(parsedId.value).catch(() => {})
      }
      return {
        updated: true,
        config: redactConnectorInstanceConfig(nextRaw, plugin?.configSchema),
      }
    })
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

  async probe(connectorId: SourceId, timeoutMs?: number): Promise<ConnectorHealth> {
    const plugin = this.plugins.get(connectorId)
    if (!plugin) {
      throw new NotFoundError({ message: `Connector "${connectorId}" is not registered.` })
    }
    this.clearMcpDiscovery(connectorId)
    const capturedGeneration = plugin.kind === 'mcp' ? this.mcpPool?.getGeneration(connectorId) : undefined
    const isStillCurrent = (): boolean =>
      this.plugins.get(connectorId) === plugin
      && (
        plugin.kind !== 'mcp'
        || !this.mcpPool
        || capturedGeneration === undefined
        || this.mcpPool.getGeneration(connectorId) === capturedGeneration
      )

    const raw = await this.getRawConfig(connectorId)
    if (!isStillCurrent()) {
      throw new NotFoundError({
        message: `Connector "${connectorId}" was unregistered or reconfigured during probe.`,
      })
    }

    const checkedAt = this.now().toISOString()
    if (!raw.enabled) {
      const disabledHealth: ConnectorHealth = {
        status: 'disabled',
        detail: 'Connector is disabled.',
        checkedAt,
      }
      if (isStillCurrent()) {
        this.healthCache.set(connectorId, disabledHealth)
      }
      return disabledHealth
    }

    const baseSecrets = extractSecretStrings(
      raw.config,
      effectiveConnectorSecretKeys(raw.kind, plugin.configSchema, raw.secretKeys),
    )
    const secretValues =
      raw.kind === 'mcp'
        ? [...new Set([...baseSecrets, ...extractMcpConfigSecrets(raw.config)])]
        : baseSecrets
    const effectiveTimeoutMs = Math.max(10, timeoutMs ?? this.defaultTimeoutMs)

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
          this.healthCache.set(connectorId, normalized)
        }
        return normalized
      }
      if (plugin.kind === 'mcp' && this.mcpPool) {
        const probeRes = await this.mcpPool.probe(connectorId, raw.config, {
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
          this.healthCache.set(connectorId, normalized)
        }
        return normalized
      }
      const fallback: ConnectorHealth = {
        status: 'ready',
        detail: 'Connector is enabled.',
        checkedAt,
      }
      if (isStillCurrent()) {
        this.healthCache.set(connectorId, fallback)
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
        this.healthCache.set(connectorId, failed)
      }
      return failed
    }
  }

  private async resolveLocalTools(
    plugin: ConnectorPlugin,
    raw: ConnectorInstanceConfig,
    timeoutMs: number,
  ): Promise<readonly ConnectorTool[]> {
    if (!plugin.getTools) return []
    return await runWithTimeout(
      (signal) =>
        Promise.resolve(
          plugin.getTools!({
            connectorId: plugin.id,
            config: raw.config,
            enabled: raw.enabled,
            signal,
          }),
        ),
      timeoutMs,
      `Connector "${plugin.id}" getTools`,
    )
  }

  private async resolveMcpTools(
    plugin: McpConnectorRegistration,
    raw: ConnectorInstanceConfig,
    timeoutMs: number,
    expectedGeneration?: number,
    signal?: AbortSignal,
  ): Promise<readonly ConnectorToolDescriptor[]> {
    if (plugin.listTools) {
      return await runWithTimeout(
        (signal) =>
          plugin.listTools!({
            connectorId: plugin.id,
            config: raw.config,
            enabled: raw.enabled,
            signal,
            timeoutMs,
            ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
          }),
        timeoutMs,
        `Connector "${plugin.id}" listTools`,
        signal,
      )
    }
    if (plugin.tools !== undefined) {
      return plugin.tools
    }
    if (this.mcpPool) {
      if (!raw.enabled) return []
      return await this.mcpPool.listTools(plugin.id, raw.config, {
        timeoutMs,
        signal,
        readOnlyToolAllowlist: plugin.readOnlyToolAllowlist,
        ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
      })
    }
    return []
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
      const tools = await this.resolveLocalTools(plugin, raw, effectiveTimeoutMs)
      return tools.map(({ name, description, readOnly, inputSchema }) => ({
        name,
        description,
        readOnly,
        ...(inputSchema !== undefined ? { inputSchema } : {}),
      }))
    }
    const discovery = this.mcpDiscovery.get(connectorId)
    const tools = await this.resolveMcpTools(plugin, raw, effectiveTimeoutMs, capturedGeneration, signal)
    if (discovery && 'retryAt' in discovery && this.mcpDiscovery.get(connectorId) === discovery) {
      this.mcpDiscovery.delete(connectorId)
    }
    return tools
  }

  /**
   * Security Hard Boundary: returns a read-only proxy client for bound Sensors.
   * Any invocation of a non-read-only tool or disallowed native method/property throws
   * SensorReadOnlyViolationError.
   */
  revision(connectorId: SourceId) {
    return this.plugins.has(connectorId) ? this.revisions.get(connectorId) : undefined
  }

  async verify(target: VerifyTarget, signal: AbortSignal): Promise<VerifiedObservation> {
    const { connectorId } = target
    const plugin = this.plugins.get(connectorId)
    const revision = this.revision(connectorId)
    const unavailable = { status: 'unknown', reason: 'unsupported' } as const
    const stale = { status: 'unknown', reason: 'stale' } as const
    if (!plugin) return unavailable
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)])
    try {
      return await runWithTimeout<VerifiedObservation>(async (bounded) => {
        const config = await this.getRawConfig(connectorId)
        if (!config.enabled || (config.bindingId ?? connectorId) !== target.bindingId || this.revision(connectorId) !== revision) return stale
        let result: unknown
        let canProveCompletion = false
        if (plugin.kind === 'local-plugin') {
          const capability = plugin.verification
          if (!capability || !capability.locatorKinds.includes(target.locator.kind)) return unavailable
          canProveCompletion = capability.canProveCompletion
          if (target.purpose !== 'speak' && !canProveCompletion) return unavailable
          const locator = decodeLocator(capability.parseLocator(target.locator))
          if (!locator || locator.kind !== target.locator.kind || locator.version !== target.locator.version) return unavailable
          const client = await this.getReadOnlyClient(connectorId, 4000, bounded)
          bounded.throwIfAborted()
          result = await capability.verify({ ...target, locator }, client, bounded)
        } else {
          const mapping = decodeVerifyTool(config.config.verifyTool)
          const allowlist = config.config.readOnlyTools
          if (!mapping || target.purpose !== 'speak' || target.locator.kind !== 'mcp' || target.locator.version !== 1
            || !(Array.isArray(allowlist) && allowlist.includes(mapping.toolName))
              && !plugin.readOnlyToolAllowlist?.includes(mapping.toolName)) return unavailable
          const args = Object.fromEntries(mapping.mappings.flatMap(([param, field]) =>
            Object.hasOwn(target.locator.args, field) ? [[param, target.locator.args[field]!]] : []))
          if (Object.keys(args).length !== mapping.mappings.length) return unavailable
          const client = await this.getReadOnlyClient(connectorId, 4000, bounded)
          if (!client.readOnlyToolNames.includes(mapping.toolName)) return unavailable
          bounded.throwIfAborted()
          const response = await client.callReadOnly(mapping.toolName, args, bounded)
          if (isPlainObject(response) && response.isError !== true && isPlainObject(response.structuredContent)
            && response.structuredContent.objectKey === target.objectKey) result = response.structuredContent
        }
        bounded.throwIfAborted()
        if (this.revision(connectorId) !== revision) return stale
        const verified = decodeVerificationResult(result)
        if (!verified || verified.status === 'confirmed' && target.purpose !== 'reopen' && verified.revision !== target.revision) {
          return { status: 'unknown', reason: 'unverified' }
        }
        return { ...verified, target, canProveCompletion, validUntil: new Date(this.now().getTime() + 30_000).toISOString() }
      }, 4000, 'Connector verification', deadline)
    } catch {
      return { status: 'unknown', reason: deadline.aborted ? 'timeout' : 'unverified' }
    }
  }

  async getReadOnlyClient(connectorId: SourceId, timeoutMs?: number, signal?: AbortSignal): Promise<ConnectorReadOnlyClient> {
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
        message: `Connector "${connectorId}" was unregistered or reconfigured while acquiring read-only client.`,
      })
    }
    if (!raw.enabled) {
      throw new ValidationError({ message: `Connector "${connectorId}" is disabled.` })
    }

    const effectiveTimeoutMs = Math.max(10, timeoutMs ?? this.defaultTimeoutMs)
    const capturedPlugin = plugin
    const capturedUpdatedAt = raw.updatedAt

    const assertHandleStillValid = async (): Promise<void> => {
      if (this.plugins.get(connectorId) !== capturedPlugin) {
        throw new NotFoundError({
          message: `Connector "${connectorId}" has been unregistered or replaced.`,
        })
      }
      const latestRaw = await this.getRawConfig(connectorId)
      if (!latestRaw.enabled) {
        throw new ValidationError({
          message: `Connector "${connectorId}" is disabled.`,
        })
      }
      if (latestRaw.updatedAt !== capturedUpdatedAt) {
        throw new ValidationError({
          message: `Connector "${connectorId}" configuration changed; read-only handle is stale.`,
        })
      }
      if (
        capturedPlugin.kind === 'mcp'
        && this.mcpPool
        && capturedGeneration !== undefined
        && this.mcpPool.getGeneration(connectorId) !== capturedGeneration
      ) {
        throw new NotFoundError({
          message: `MCP connector "${connectorId}" handle is stale (disconnected or reconfigured).`,
        })
      }
    }

    const ctx: ConnectorRuntimeCtx = {
      connectorId,
      config: raw.config,
      enabled: raw.enabled,
      ...(signal ? { signal } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
      ...(capturedGeneration !== undefined ? { expectedGeneration: capturedGeneration } : {}),
    }

    if (plugin.kind === 'local-plugin') {
      const tools = await this.resolveLocalTools(plugin, raw, effectiveTimeoutMs)
      const allowedByName = new Map<string, ConnectorTool>()
      for (const tool of tools) {
        if (isToolAllowedReadOnly(connectorId, tool, plugin.readOnlyToolAllowlist)) {
          allowedByName.set(tool.name, tool)
        }
      }
      const readOnlyToolNames = Object.freeze([...allowedByName.keys()])
      const rawNative = plugin.createReadOnlyClient?.(ctx)
      const native = rawNative
        ? buildReadOnlyNativeFacade(connectorId, rawNative, plugin.readOnlyNativeMethods)
        : undefined

      const callReadOnlyTool = async (
        toolName: string,
        args: Readonly<Record<string, JsonValue>> = {},
        callSignal?: AbortSignal,
      ): Promise<unknown> => {
        await assertHandleStillValid()
        const tool = allowedByName.get(toolName)
        if (!tool) {
          throw new SensorReadOnlyViolationError({
            connectorId,
            operation: toolName,
            message: `Tool "${toolName}" on connector "${connectorId}" is not permitted for read-only Sensors.`,
          })
        }
        if (!tool.execute) {
          throw new ValidationError({
            message: `Read-only tool "${toolName}" on connector "${connectorId}" has no execute handler.`,
          })
        }
        const requestSignal = signal && callSignal ? AbortSignal.any([signal, callSignal]) : callSignal ?? signal
        requestSignal?.throwIfAborted()
        return await tool.execute(args, requestSignal)
      }

      return Object.freeze({
        connectorId,
        bindingId: raw.bindingId ?? connectorId,
        kind: plugin.kind,
        readOnlyToolNames,
        listTools: async () => {
          await assertHandleStillValid()
          return [...allowedByName.values()].map(({ execute: _execute, ...descriptor }) => descriptor)
        },
        ...(native ? { native } : {}),
        callTool: callReadOnlyTool,
        callReadOnly: callReadOnlyTool,
      })
    }

    const tools = await this.resolveMcpTools(plugin, raw, effectiveTimeoutMs, capturedGeneration, signal)
    const allowedNames = new Set<string>()
    for (const tool of tools) {
      if (isToolAllowedReadOnly(connectorId, tool, plugin.readOnlyToolAllowlist)) {
        allowedNames.add(tool.name)
      }
    }
    const readOnlyToolNames = Object.freeze([...allowedNames])
    const mcpProxy =
      !plugin.callTool && this.mcpPool
        ? this.mcpPool.createReadOnlyProxy(connectorId, raw.config, {
            timeoutMs: effectiveTimeoutMs,
            readOnlyToolAllowlist: plugin.readOnlyToolAllowlist,
            signal,
          })
        : null

    const callMcpReadOnly = async (
      toolName: string,
      args: Readonly<Record<string, JsonValue>> = {},
      callSignal?: AbortSignal,
    ): Promise<unknown> => {
      await assertHandleStillValid()
      const requestSignal = signal && callSignal ? AbortSignal.any([signal, callSignal]) : callSignal ?? signal
      requestSignal?.throwIfAborted()
      if (!allowedNames.has(toolName)) {
        throw new SensorReadOnlyViolationError({
          connectorId,
          operation: toolName,
          message: `MCP tool "${toolName}" on connector "${connectorId}" is not read-only and is blocked for Sensors.`,
        })
      }
      if (mcpProxy) {
        return await mcpProxy.callReadOnly(toolName, args, { signal: requestSignal })
      }
      if (!plugin.callTool) {
        throw new ValidationError({
          message: `MCP connector "${connectorId}" has no callTool runtime handler.`,
        })
      }
      return await plugin.callTool(toolName, args, { ...ctx, signal: requestSignal })
    }

    return Object.freeze({
      connectorId,
      bindingId: raw.bindingId ?? connectorId,
      kind: plugin.kind,
      readOnlyToolNames,
      listTools: async () => {
        await assertHandleStillValid()
        return tools.filter((tool) => allowedNames.has(tool.name))
      },
      callTool: callMcpReadOnly,
      callReadOnly: callMcpReadOnly,
    })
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
