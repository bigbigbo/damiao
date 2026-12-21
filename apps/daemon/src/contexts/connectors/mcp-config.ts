import { createHash } from 'node:crypto'
import { ValidationError, type JsonValue } from '@damiao/contracts'
import { validateHttpBaseUrl } from './connector-utils.js'
import { extractMcpConfigSecrets } from './store-utils.js'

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

export function collectMcpSecrets(config: McpConnectionConfig): string[] {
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

export function fingerprintConfig(config: McpConnectionConfig): string {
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
