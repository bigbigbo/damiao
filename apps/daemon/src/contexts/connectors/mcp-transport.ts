import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { ConnectorToolDescriptor, SourceId } from '@damiao/contracts'
import { fingerprintConfig, type McpConnectionConfig } from './mcp-config.js'
import { runWithTimeout } from './store-utils.js'

export interface PooledMcpEntry {
  readonly fingerprint: string
  readonly config: McpConnectionConfig
  readonly client: Client
  readonly transport: Transport
  readonly stdioTransport?: StdioClientTransport
  toolsCache: readonly ConnectorToolDescriptor[] | null
}

export async function closeClientAndTransport(client: Client | null, transport: Transport | null): Promise<void> {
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

export async function connectMcpEntry(
  connectorId: SourceId,
  config: McpConnectionConfig,
  timeoutMs: number,
  onClose: (entry: PooledMcpEntry) => void,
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
    stdioTransport.onclose = () => onClose(entry)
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
    sseTransport.onclose = () => onClose(entry)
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
    streamableTransport.onclose = () => onClose(entry)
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
      fallbackTransport.onclose = () => onClose(entry)
      return entry
    } catch {
      await closeClientAndTransport(fallbackClient, fallbackTransport)
      throw primaryError
    }
  }
}
