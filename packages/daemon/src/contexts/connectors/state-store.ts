import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AmbientConnectorKind, JsonValue } from '@damiao/contracts'

export interface ConnectorDirectoryState {
  readonly connector: AmbientConnectorKind
  readonly initialized: boolean
  readonly cursor: Record<string, JsonValue>
  readonly lastSyncedAt: string | null
  readonly lastError: string | null
  readonly ingestedCount: number
  readonly updatedAt: string | null
}

export function connectorStateFilePath(directory: string, connector: AmbientConnectorKind): string {
  return join(directory, 'connectors', connector, 'state.json')
}

export async function readConnectorDirectoryState(
  directory: string,
  connector: AmbientConnectorKind,
): Promise<ConnectorDirectoryState> {
  const path = connectorStateFilePath(directory, connector)
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const cursor =
      typeof parsed.cursor === 'object' && parsed.cursor !== null && !Array.isArray(parsed.cursor)
        ? (parsed.cursor as Record<string, JsonValue>)
        : {}
    return {
      connector,
      initialized: parsed.initialized === true,
      cursor,
      lastSyncedAt: typeof parsed.lastSyncedAt === 'string' ? parsed.lastSyncedAt : null,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
      ingestedCount: typeof parsed.ingestedCount === 'number' && Number.isFinite(parsed.ingestedCount)
        ? Math.max(0, Math.floor(parsed.ingestedCount))
        : 0,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    }
  } catch {
    return {
      connector,
      initialized: false,
      cursor: {},
      lastSyncedAt: null,
      lastError: null,
      ingestedCount: 0,
      updatedAt: null,
    }
  }
}

export async function writeConnectorDirectoryState(
  directory: string,
  input: {
    readonly connector: AmbientConnectorKind
    readonly initialized?: boolean
    readonly cursor?: Record<string, JsonValue>
    readonly lastSyncedAt?: string | null
    readonly lastError?: string | null
    readonly addedIngestedCount?: number
  },
  now = new Date(),
): Promise<ConnectorDirectoryState> {
  const prev = await readConnectorDirectoryState(directory, input.connector)
  const nowIso = now.toISOString()
  const next: ConnectorDirectoryState = {
    connector: input.connector,
    initialized: input.initialized !== undefined ? input.initialized : prev.initialized,
    cursor: input.cursor !== undefined ? input.cursor : prev.cursor,
    lastSyncedAt: input.lastSyncedAt !== undefined ? input.lastSyncedAt : prev.lastSyncedAt,
    lastError: input.lastError !== undefined ? input.lastError : prev.lastError,
    ingestedCount: prev.ingestedCount + Math.max(0, input.addedIngestedCount ?? 0),
    updatedAt: nowIso,
  }

  const path = connectorStateFilePath(directory, input.connector)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
  return next
}
