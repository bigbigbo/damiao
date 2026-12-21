import { NotFoundError, ValidationError, type ConnectorInstanceConfig, type ConnectorToolDescriptor, type JsonValue, type SourceId } from '@damiao/contracts'
import { Schema } from 'effect'
import type { McpClientPool } from './mcp-pool.js'
import type { ConnectorPlugin, ConnectorReadOnlyClient, ConnectorRuntimeCtx, ConnectorTool, McpConnectorRegistration, RegisteredConnector } from './registry.js'
import { runWithTimeout } from './store-utils.js'

export class SensorReadOnlyViolationError extends Schema.TaggedError<SensorReadOnlyViolationError>()(
  'SensorReadOnlyViolationError',
  {
    connectorId: Schema.String,
    operation: Schema.String,
    message: Schema.String,
  },
) {}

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

/**
 * Resolves whether a tool is permitted for read-only Sensors.
 * M1: If a tool is listed in `readOnlyToolAllowlist` AND explicitly declares `readOnly: false`,
 * fails closed with ValidationError rather than silently allowing a mutating tool.
 */
export function isToolAllowedReadOnly(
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

export async function resolveLocalTools(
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

export async function resolveMcpTools(
  mcpPool: McpClientPool | undefined,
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
  if (mcpPool) {
    if (!raw.enabled) return []
    return await mcpPool.listTools(plugin.id, raw.config, {
      timeoutMs,
      signal,
      readOnlyToolAllowlist: plugin.readOnlyToolAllowlist,
      ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
    })
  }
  return []
}

/**
 * Security Hard Boundary: returns a read-only proxy client for bound Sensors.
 * Any invocation of a non-read-only tool or disallowed native method/property throws
 * SensorReadOnlyViolationError.
 */
export async function acquireReadOnlyClient(
  { getPlugin, getRawConfig, defaultTimeoutMs, mcpPool }: {
    readonly getPlugin: (id: SourceId) => RegisteredConnector | undefined
    readonly getRawConfig: (id: SourceId) => Promise<ConnectorInstanceConfig>
    readonly defaultTimeoutMs: number
    readonly mcpPool: McpClientPool | undefined
  },
  connectorId: SourceId,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<ConnectorReadOnlyClient> {
  const plugin = getPlugin(connectorId)
  if (!plugin) {
    throw new NotFoundError({ message: `Connector "${connectorId}" is not registered.` })
  }
  const capturedGeneration = plugin.kind === 'mcp' ? mcpPool?.getGeneration(connectorId) : undefined
  const raw = await getRawConfig(connectorId)
  if (
    getPlugin(connectorId) !== plugin
    || (
      plugin.kind === 'mcp'
      && mcpPool
      && capturedGeneration !== undefined
      && mcpPool.getGeneration(connectorId) !== capturedGeneration
    )
  ) {
    throw new NotFoundError({
      message: `Connector "${connectorId}" was unregistered or reconfigured while acquiring read-only client.`,
    })
  }
  if (!raw.enabled) {
    throw new ValidationError({ message: `Connector "${connectorId}" is disabled.` })
  }

  const effectiveTimeoutMs = Math.max(10, timeoutMs ?? defaultTimeoutMs)
  const capturedPlugin = plugin
  const capturedUpdatedAt = raw.updatedAt

  const assertHandleStillValid = async (): Promise<void> => {
    if (getPlugin(connectorId) !== capturedPlugin) {
      throw new NotFoundError({
        message: `Connector "${connectorId}" has been unregistered or replaced.`,
      })
    }
    const latestRaw = await getRawConfig(connectorId)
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
      && mcpPool
      && capturedGeneration !== undefined
      && mcpPool.getGeneration(connectorId) !== capturedGeneration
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
    const tools = await resolveLocalTools(plugin, raw, effectiveTimeoutMs)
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

  const tools = await resolveMcpTools(mcpPool, plugin, raw, effectiveTimeoutMs, capturedGeneration, signal)
  const allowedNames = new Set<string>()
  for (const tool of tools) {
    if (isToolAllowedReadOnly(connectorId, tool, plugin.readOnlyToolAllowlist)) {
      allowedNames.add(tool.name)
    }
  }
  const readOnlyToolNames = Object.freeze([...allowedNames])
  const mcpProxy =
    !plugin.callTool && mcpPool
      ? mcpPool.createReadOnlyProxy(connectorId, raw.config, {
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
