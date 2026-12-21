import type { ConnectorToolDescriptor, JsonValue, SourceId } from '@damiao/contracts'
import type { McpConnectionConfig } from './mcp-config.js'
import type { PooledMcpEntry } from './mcp-transport.js'
import { runWithTimeout } from './store-utils.js'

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

export async function discoverMcpTools(
  connectorId: SourceId,
  entry: PooledMcpEntry,
  timeoutMs: number,
  forceRefresh: boolean,
  cachedToolsByConnector: Map<SourceId, readonly ConnectorToolDescriptor[]>,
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
  cachedToolsByConnector.set(connectorId, descriptors)
  return descriptors
}
