import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { ConnectorInstanceConfig, NotFoundError, SourceId, ValidationError, type ConfigFieldSchema, type ConnectorKind, type JsonValue } from '@damiao/contracts'
import { Option, Schema } from 'effect'
import type { McpClientPool } from './mcp-pool.js'
import type { RegisteredConnector } from './registry.js'
import { REDACTED_SECRET_PLACEHOLDER, atomicWriteJsonFile, createDirectoryAsyncLock, extractMcpConfigSecrets, extractSecretStrings, isPlainObject, mergeSecretValue, readEntryByEntryConfigFile, redactMcpArgs, redactMcpCommand, redactMcpUrl, redactSecretValue, secretKeysFromSchema } from './store-utils.js'
import { decodeVerifyTool } from './verification.js'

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

const MCP_BUILTIN_SECRET_KEYS = ['env', 'headers'] as const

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

export function effectiveConnectorSecretKeys(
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

export function defaultConfigFromSchema(schema: readonly ConfigFieldSchema[] | undefined): Record<string, JsonValue> {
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

export function connectorSecretValues(raw: ConnectorInstanceConfig, schema?: readonly ConfigFieldSchema[]): string[] {
  const base = extractSecretStrings(raw.config, effectiveConnectorSecretKeys(raw.kind, schema, raw.secretKeys))
  return raw.kind === 'mcp' ? [...new Set([...base, ...extractMcpConfigSecrets(raw.config)])] : base
}

export async function readConnectorConfig(directory: string, connectorId: SourceId, plugin: RegisteredConnector | undefined): Promise<ConnectorInstanceConfig> {
  const file = await readConnectorRegistryFile(directory)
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

export async function updateConnectorConfigWith(
  { directory, getPlugin, now, onWritten, mcpPool }: {
    readonly directory: string
    readonly getPlugin: (id: SourceId) => RegisteredConnector | undefined
    readonly now: () => Date
    readonly onWritten: (id: SourceId) => void
    readonly mcpPool: McpClientPool | undefined
  },
  connectorId: SourceId,
  buildPatch: (existing: ConnectorInstanceConfig | undefined) => UpdateConnectorInstancePatch | null,
  opts?: UpdateConnectorConfigOptions,
): Promise<{ readonly updated: boolean; readonly config: ConnectorInstanceConfig | null }> {
  const parsedId = decodeSourceId(connectorId)
  if (Option.isNone(parsedId)) {
    throw new ValidationError({ message: `Invalid connector id: "${connectorId}"` })
  }
  return withConnectorRegistryLock(directory, async () => {
    const plugin = getPlugin(parsedId.value)
    const file = await readConnectorRegistryFile(directory)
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

    const nowIso = now().toISOString()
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

    await writeConnectorRegistryFile(directory, {
      version: 1,
      connectors: {
        ...file.connectors,
        [parsedId.value]: nextRaw,
      },
      invalidRawConnectors: file.invalidRawConnectors,
      extraTopLevel: file.extraTopLevel,
      updatedAt: nowIso,
    })
    onWritten(parsedId.value)
    if (mcpPool && nextRaw.kind === 'mcp') {
      await mcpPool.disconnect(parsedId.value).catch(() => {})
    }
    return {
      updated: true,
      config: redactConnectorInstanceConfig(nextRaw, plugin?.configSchema),
    }
  })
}
