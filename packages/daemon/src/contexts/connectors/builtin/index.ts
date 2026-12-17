import { createHash } from 'node:crypto'
import { JsonValue, type ConnectorToolDescriptor, type SourceId } from '@damiao/contracts'
import { Schema } from 'effect'
import type { CommandRunner } from '../../../platform/command-runner.js'
import type { BrainTool } from '../../brain/domain.js'
import { LEGACY_MIGRATED_SENSOR_IDS } from '../migration.js'
import type { ConnectorPlugin, ConnectorRegistry } from '../registry.js'
import type { SensorPlugin, SensorRuntime } from '../sensor-runtime.js'
import { isPlainObject, runWithTimeout } from '../store-utils.js'
import { createFsWatchSensorPlugin } from './fs-watch-sensor.js'
import { createGithubBuiltinConnectorPlugin, createGithubPrsSensorPlugin } from './github.js'
import { createJiraAssignedSensorPlugin, createJiraBuiltinConnectorPlugin } from './jira.js'
import { asString, asStringList } from './shared.js'
import { createSlackBuiltinConnectorPlugin, createSlackMentionsSensorPlugin } from './slack.js'

export * from './fs-watch-sensor.js'
export * from './github.js'
export * from './jira.js'
export * from './shared.js'
export * from './slack.js'

export interface BuiltinCatalogOptions {
  readonly runner: CommandRunner['Service']
  readonly fetchImpl?: typeof fetch
  readonly sensorRuntime?: SensorRuntime
  readonly findGhExecutable?: () => string | null
}

export interface BuiltinCatalogBundle {
  readonly connectors: readonly ConnectorPlugin[]
  readonly sensors: readonly SensorPlugin[]
}

/**
 * Creates the 3 built-in optional Connector + Sensor presets (github, jira, slack).
 * All presets are disabled by default until explicitly enabled or migrated from legacy config.
 */
export function createBuiltinConnectorsAndSensors(options: BuiltinCatalogOptions): BuiltinCatalogBundle {
  const { runner, fetchImpl, sensorRuntime, findGhExecutable } = options

  const githubConnector = createGithubBuiltinConnectorPlugin({
    runner,
    findGhExecutable,
    getConfiguredRepositories: async () => {
      if (!sensorRuntime) return []
      try {
        const cfg = await sensorRuntime.getRawConfig(LEGACY_MIGRATED_SENSOR_IDS.github)
        return asStringList(cfg.config.repositories)
      } catch {
        return []
      }
    },
  })

  const jiraConnector = createJiraBuiltinConnectorPlugin({
    fetchImpl,
    getDefaultJql: async () => {
      if (!sensorRuntime) return ''
      try {
        const cfg = await sensorRuntime.getRawConfig(LEGACY_MIGRATED_SENSOR_IDS.jira)
        return asString(cfg.config.jql) ?? ''
      } catch {
        return ''
      }
    },
  })

  const slackConnector = createSlackBuiltinConnectorPlugin({
    fetchImpl,
    getChannelAllowlist: async () => {
      if (!sensorRuntime) return []
      try {
        const cfg = await sensorRuntime.getRawConfig(LEGACY_MIGRATED_SENSOR_IDS.slack)
        return asStringList(cfg.config.channelAllowlist)
      } catch {
        return []
      }
    },
  })

  return {
    connectors: [githubConnector, jiraConnector, slackConnector],
    sensors: [
      createGithubPrsSensorPlugin(),
      createJiraAssignedSensorPlugin(),
      createSlackMentionsSensorPlugin(),
      createFsWatchSensorPlugin(),
    ],
  }
}

export function registerBuiltinConnectorsAndSensors(
  registry: ConnectorRegistry,
  sensorRuntime: SensorRuntime,
  options: Omit<BuiltinCatalogOptions, 'sensorRuntime'>,
): BuiltinCatalogBundle {
  const bundle = createBuiltinConnectorsAndSensors({
    ...options,
    sensorRuntime,
  })
  for (const connector of bundle.connectors) {
    registry.register(connector)
  }
  for (const sensor of bundle.sensors) {
    sensorRuntime.register(sensor)
  }
  return bundle
}

const AnyRecordArgsSchema = Schema.Record(Schema.String, JsonValue)
const mcpDiscoveryTimeoutMs = 3_000
const maxToolsPerMcpConnector = 32
const maxMcpBrainTools = 64

function toolNamePart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '')
}

function uniqueMcpToolName(prefix: string, connectorId: SourceId, toolName: string, seenNames: Set<string>): string {
  const base = `${prefix}__${toolNamePart(toolName) || 'tool'}`
  if (base.length <= 64 && !seenNames.has(base)) return base
  for (let attempt = 0; ; attempt += 1) {
    const suffix = createHash('sha256').update(JSON.stringify([connectorId, toolName, attempt])).digest('hex').slice(0, 12)
    const name = `${base.slice(0, 50)}__${suffix}`
    if (!seenNames.has(name)) return name
  }
}

function mcpBrainTool(
  tool: ConnectorToolDescriptor,
  name: string,
  callReadOnly: (args: Readonly<Record<string, JsonValue>>, signal?: AbortSignal) => Promise<unknown>,
  connectorName?: string,
): BrainTool {
  return {
    name,
    readOnly: true,
    description: connectorName ? `[${connectorName}] ${tool.description || tool.name}` : tool.description,
    ...(connectorName ? { stepLabel: `调用连接器工具: ${connectorName}` } : {}),
    parameters: AnyRecordArgsSchema,
    jsonSchema: tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
      ? (tool.inputSchema as Record<string, unknown>)
      : { type: 'object', additionalProperties: true, properties: {} },
    async execute(input, signal) {
      signal?.throwIfAborted()
      const args = input && typeof input === 'object' && !Array.isArray(input)
        ? (input as Readonly<Record<string, JsonValue>>)
        : {}
      return ((await callReadOnly(args, signal)) ?? null) as JsonValue
    },
  }
}

/**
 * Collects read-only tools from enabled local and MCP connectors.
 */
export async function collectEnabledConnectorBrainTools(
  registry: ConnectorRegistry,
  { discoveryTimeoutMs = mcpDiscoveryTimeoutMs }: { readonly discoveryTimeoutMs?: number } = {},
): Promise<readonly BrainTool[]> {
  const tools: BrainTool[] = []
  const seenNames = new Set<string>()
  const descriptors = registry.listDescriptors()

  const mcpDiscovery = Promise.allSettled(descriptors.filter(({ kind }) => kind === 'mcp').map((descriptor) =>
    runWithTimeout(async (signal) => {
      const config = await registry.getRawConfig(descriptor.id)
      if (!config.enabled) return null
      signal.throwIfAborted()
      const { composio } = config.config
      const toolkit = isPlainObject(composio) && typeof composio.toolkit === 'string' ? composio.toolkit.trim() : ''
      const tools = await registry.discoverBrainMcpTools(descriptor.id, signal)
      return { descriptor, toolkit, tools }
    }, discoveryTimeoutMs, `Brain MCP discovery (${descriptor.id})`),
  ))

  for (const descriptor of descriptors) {
    if (descriptor.kind !== 'local-plugin') continue
    const plugin = registry.getPlugin(descriptor.id)
    if (!plugin || plugin.kind !== 'local-plugin' || !plugin.getTools) continue

    let rawConfig
    try {
      rawConfig = await registry.getRawConfig(descriptor.id)
    } catch {
      continue
    }
    if (!rawConfig.enabled) continue

    const connectorTools = await Promise.resolve(
      plugin.getTools({
        connectorId: descriptor.id,
        config: rawConfig.config,
        enabled: rawConfig.enabled,
      }),
    ).catch(() => [])

    const { readOnlyToolAllowlist } = descriptor
    for (const tool of connectorTools) {
      if (tool.readOnly !== true || !tool.execute || seenNames.has(tool.name) ||
        (readOnlyToolAllowlist && !readOnlyToolAllowlist.includes(tool.name))) continue
      seenNames.add(tool.name)
      const jsonSchema =
        tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
          ? (tool.inputSchema as Record<string, unknown>)
          : { type: 'object', additionalProperties: true, properties: {} }

      tools.push({
        name: tool.name,
        readOnly: true,
        description: tool.description,
        parameters: AnyRecordArgsSchema,
        jsonSchema,
        async execute(input, signal) {
          signal?.throwIfAborted()
          const recordInput =
            input && typeof input === 'object' && !Array.isArray(input)
              ? (input as Readonly<Record<string, JsonValue>>)
              : {}
          const result = await tool.execute!(recordInput, signal)
          return (result ?? null) as JsonValue
        },
      })
    }
  }

  const discovered = await mcpDiscovery
  const displayNames = new Map<string, number>()
  for (const { kind, name } of descriptors) {
    if (kind === 'mcp') displayNames.set(name, (displayNames.get(name) ?? 0) + 1)
  }
  let mcpToolCount = 0
  for (const result of discovered) {
    if (result.status !== 'fulfilled' || !result.value) continue
    const { descriptor, toolkit, tools: connectorTools } = result.value
    const { id, accountLabel, readOnlyToolAllowlist } = descriptor
    const shortId = id.split('-').at(-1)?.slice(-8) ?? id
    const connectorName = (displayNames.get(descriptor.name) ?? 0) > 1
      ? `${descriptor.name} (${id})`
      : descriptor.name
    const prefix = descriptor.managedBy === 'composio'
      ? `composio_${toolNamePart(toolkit || descriptor.icon || 'app')}_${toolNamePart(accountLabel ?? '') || toolNamePart(shortId)}`
      : `mcp_${toolNamePart(id.replace(/^mcp:/, ''))}`
    const added = new Set<string>()
    for (const tool of connectorTools) {
      if (mcpToolCount === maxMcpBrainTools) return tools
      if (added.size === maxToolsPerMcpConnector) break
      if (tool.readOnly !== true || added.has(tool.name) ||
        (readOnlyToolAllowlist && !readOnlyToolAllowlist.includes(tool.name))) continue
      const name = uniqueMcpToolName(prefix, id, tool.name, seenNames)
      added.add(tool.name)
      seenNames.add(name)
      mcpToolCount += 1
      tools.push(mcpBrainTool(tool, name, async (args, signal) => {
        const client = await registry.getReadOnlyClient(id)
        signal?.throwIfAborted()
        return await client.callReadOnly(tool.name, args)
      }, connectorName))
    }
  }

  return tools
}

/**
 * Collects read-only BrainTools strictly scoped to a single bound connector for `agent-patrol`.
 * - Standalone sensors (`connectorId === null`) receive `[]`.
 * - Local-plugin connectors expose ONLY their own read-only tools matching `allowedToolNames`.
 * - MCP connectors expose ONLY their discovered `readOnly: true` tools matching `allowedToolNames`.
 * - Every tool invocation delegates through `readOnlyClient.callReadOnly(...)` for hard-boundary defense-in-depth.
 */
export async function collectReadOnlyPatrolBrainTools(
  registry: ConnectorRegistry,
  connectorId: SourceId | null,
  allowedToolNames: readonly string[],
): Promise<readonly BrainTool[]> {
  if (!connectorId || allowedToolNames.length === 0) return []
  const plugin = registry.getPlugin(connectorId)
  if (!plugin) return []

  let rawConfig
  try {
    rawConfig = await registry.getRawConfig(connectorId)
  } catch {
    return []
  }
  if (!rawConfig.enabled) return []

  let readOnlyClient
  try {
    readOnlyClient = await registry.getReadOnlyClient(connectorId)
  } catch {
    return []
  }

  const requestedSet = new Set(allowedToolNames)
  const permittedNames = new Set(
    readOnlyClient.readOnlyToolNames.filter((name) => requestedSet.has(name)),
  )
  if (permittedNames.size === 0) return []

  const tools: BrainTool[] = []
  const seenNames = new Set<string>()

  if (plugin.kind === 'local-plugin') {
    if (!plugin.getTools) return []
    const localTools = await Promise.resolve(
      plugin.getTools({
        connectorId,
        config: rawConfig.config,
        enabled: rawConfig.enabled,
      }),
    ).catch(() => [])

    for (const tool of localTools) {
      if (tool.readOnly !== true || !tool.execute || !permittedNames.has(tool.name) || seenNames.has(tool.name)) {
        continue
      }
      seenNames.add(tool.name)
      const jsonSchema =
        tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
          ? (tool.inputSchema as Record<string, unknown>)
          : { type: 'object', additionalProperties: true, properties: {} }

      tools.push({
        name: tool.name,
        description: tool.description,
        parameters: AnyRecordArgsSchema,
        jsonSchema,
        async execute(input, signal) {
          signal?.throwIfAborted()
          const recordInput =
            input && typeof input === 'object' && !Array.isArray(input)
              ? (input as Readonly<Record<string, JsonValue>>)
              : {}
          const result = await readOnlyClient.callReadOnly(tool.name, recordInput)
          return (result ?? null) as JsonValue
        },
      })
    }
    return tools
  }

  const mcpTools = await readOnlyClient.listTools().catch(() => [])
  for (const tool of mcpTools) {
    if (tool.readOnly !== true || !permittedNames.has(tool.name) || seenNames.has(tool.name)) {
      continue
    }
    seenNames.add(tool.name)
    tools.push(mcpBrainTool(tool, tool.name, (args) => readOnlyClient.callReadOnly(tool.name, args)))
  }

  return tools
}
