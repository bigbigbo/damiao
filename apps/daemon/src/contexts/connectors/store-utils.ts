import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { mkdir, rename, writeFile } from '../../platform/fenced-files.js'
import { dirname, join, resolve } from 'node:path'
import { type ConfigFieldSchema, type JsonValue, ValidationError } from '@damiao/contracts'
import { Option, type Schema } from 'effect'

export const REDACTED_SECRET_PLACEHOLDER = '********'
export const MIN_SCRUB_SECRET_LENGTH = 4

export interface KeyedAsyncLock {
  <Value>(key: string, fn: () => Promise<Value>): Promise<Value>
  readonly pendingCount: (key: string) => number
}

export function createKeyedAsyncLock(normalizeKey: (key: string) => string = (k) => k): KeyedAsyncLock {
  const locks = new Map<string, Promise<void>>()
  const pending = new Map<string, number>()

  async function withLock<Value>(rawKey: string, fn: () => Promise<Value>): Promise<Value> {
    const key = normalizeKey(rawKey)
    pending.set(key, (pending.get(key) ?? 0) + 1)
    const previous = locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock
    })
    const tail = previous.then(() => current)
    locks.set(key, tail)
    try {
      await previous
      return await fn()
    } finally {
      release()
      const nextCount = (pending.get(key) ?? 1) - 1
      if (nextCount <= 0) pending.delete(key)
      else pending.set(key, nextCount)
      if (locks.get(key) === tail) {
        locks.delete(key)
      }
    }
  }

  return Object.assign(withLock, {
    pendingCount(rawKey: string): number {
      return pending.get(normalizeKey(rawKey)) ?? 0
    },
  })
}

export function createDirectoryAsyncLock(): KeyedAsyncLock {
  return createKeyedAsyncLock((dir) => resolve(dir))
}

export async function atomicWriteJsonFile(
  filePath: string,
  data: unknown,
  tmpPrefix: string,
): Promise<void> {
  const parent = dirname(filePath)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const tmpPath = join(parent, `.tmp-${tmpPrefix}-${randomUUID()}.json`)
  try {
    await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(tmpPath, filePath)
  } finally {
    await rm(tmpPath, { force: true })
  }
}

export function hasNonEmptySecret(value: JsonValue | undefined): boolean {
  if (typeof value === 'string') return value.trim().length > 0
  if (isPlainObject(value)) {
    return Object.values(value).some((entry) =>
      typeof entry === 'string'
        ? entry.trim().length > 0
        : entry !== null && entry !== undefined,
    )
  }
  return value !== null && value !== undefined
}

export function redactSecretValue(value: JsonValue | undefined): {
  readonly redacted: JsonValue
  readonly hasSecret: boolean
} {
  if (isPlainObject(value)) {
    const redactedMap: Record<string, JsonValue> = {}
    let hasSecret = false
    for (const [entryKey, entryVal] of Object.entries(value)) {
      const present =
        typeof entryVal === 'string'
          ? entryVal.trim().length > 0
          : entryVal !== null && entryVal !== undefined
      redactedMap[entryKey] = present ? REDACTED_SECRET_PLACEHOLDER : null
      if (present) hasSecret = true
    }
    return { redacted: redactedMap, hasSecret }
  }
  const present = hasNonEmptySecret(value)
  return {
    redacted: present ? REDACTED_SECRET_PLACEHOLDER : null,
    hasSecret: present,
  }
}

export function mergeSecretValue(existing: JsonValue | undefined, incoming: JsonValue | undefined): JsonValue {
  if (incoming === undefined) return existing ?? null
  if (incoming === null) return null
  if (isPlainObject(incoming)) {
    const prevMap = isPlainObject(existing) ? existing : {}
    const nextMap: Record<string, JsonValue> = {}
    for (const [entryKey, entryVal] of Object.entries(incoming)) {
      if (entryVal === null || entryVal === undefined) continue
      if (typeof entryVal === 'string') {
        const trimmed = entryVal.trim()
        if (!trimmed) continue
        if (trimmed === REDACTED_SECRET_PLACEHOLDER) {
          const prevVal = prevMap[entryKey]
          if (typeof prevVal === 'string' && prevVal.trim().length > 0) {
            nextMap[entryKey] = prevVal
          }
          continue
        }
        nextMap[entryKey] = trimmed
      } else {
        nextMap[entryKey] = entryVal as JsonValue
      }
    }
    return nextMap
  }
  if (typeof incoming === 'string') {
    const trimmed = incoming.trim()
    if (!trimmed) return null
    if (trimmed === REDACTED_SECRET_PLACEHOLDER) return existing ?? null
    return trimmed
  }
  return incoming
}

export function secretKeysFromSchema(
  schema: readonly ConfigFieldSchema[] | undefined,
  existingSecretKeys?: readonly string[],
): string[] {
  const keys = new Set<string>(existingSecretKeys ?? [])
  for (const field of schema ?? []) {
    if (field.type === 'secret') keys.add(field.key)
  }
  return [...keys]
}

const BASIC_AUTH_PRINCIPAL_KEYS = ['email', 'username', 'user', 'account', 'login'] as const

export function extractSecretStrings(
  config: Readonly<Record<string, JsonValue>>,
  secretKeys: readonly string[],
): string[] {
  const values: string[] = []
  const secretKeySet = new Set(secretKeys)
  const principals: string[] = []

  for (const key of BASIC_AUTH_PRINCIPAL_KEYS) {
    if (secretKeySet.has(key)) continue
    const raw = config[key]
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (trimmed.length > 0) principals.push(trimmed)
    }
  }

  const addSecretCandidate = (rawSecret: string) => {
    const trimmed = rawSecret.trim()
    if (trimmed.length < MIN_SCRUB_SECRET_LENGTH || trimmed === REDACTED_SECRET_PLACEHOLDER) return
    values.push(trimmed)
    values.push(Buffer.from(trimmed, 'utf8').toString('base64'))
    for (const principal of principals) {
      values.push(Buffer.from(`${principal}:${trimmed}`, 'utf8').toString('base64'))
    }
    // Also scrub trailing bearer/basic credential payloads inside Authorization header values.
    const schemeMatch = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(trimmed)
    const tokenPart = schemeMatch?.[1]?.trim()
    if (tokenPart && tokenPart.length >= MIN_SCRUB_SECRET_LENGTH && tokenPart !== REDACTED_SECRET_PLACEHOLDER) {
      values.push(tokenPart)
      values.push(Buffer.from(tokenPart, 'utf8').toString('base64'))
    }
  }

  for (const key of secretKeys) {
    const val = config[key]
    if (typeof val === 'string') {
      addSecretCandidate(val)
    } else if (isPlainObject(val)) {
      for (const entryVal of Object.values(val)) {
        if (typeof entryVal === 'string') {
          addSecretCandidate(entryVal)
        }
      }
    }
  }
  return [...new Set(values)]
}

const MCP_ALLOWED_URL_PATH_SEGMENT_RE = /^(?:|api|mcp|sse|v\d+|stream|streamable-http)$/i

function maskByEnvSecrets(value: string, envValues: readonly string[]): string {
  return envValues.some((secret) => secret.length > 0 && value.includes(secret))
    ? REDACTED_SECRET_PLACEHOLDER
    : value
}

/**
 * Masks an MCP stdio command using the exact same rules as `/v1/capabilities`.
 */
export function redactMcpCommand(command: string, envValues: readonly string[] = []): string {
  return maskByEnvSecrets(command, envValues)
}

/**
 * Masks MCP stdio CLI arguments using the exact same rules as `/v1/capabilities`.
 */
export function redactMcpArgs(args: readonly string[], envValues: readonly string[] = []): string[] {
  return args.map((arg, index, all) => {
    const previous = all[index - 1] ?? ''
    if (
      ['-c', '-lc', '-e', '--eval', '--command', '-H', '--header'].includes(previous)
      || /^--?.*(?:key|token|secret|pass|auth|credential)/i.test(previous)
    ) {
      return REDACTED_SECRET_PLACEHOLDER
    }
    if (/^--?[\w-]+$/.test(arg)) return maskByEnvSecrets(arg, envValues)
    if (/^--?[\w-]+=/.test(arg)) return `${maskByEnvSecrets(arg.split('=', 1)[0] ?? '', envValues)}=${REDACTED_SECRET_PLACEHOLDER}`
    if (/^[@\w./-]+\.(?:mjs|cjs|js|py|ts)$/.test(arg) || /^@[\w-]+\/[\w.-]+(?:@[\w.-]+)?$/.test(arg)) {
      return maskByEnvSecrets(arg, envValues)
    }
    return REDACTED_SECRET_PLACEHOLDER
  })
}

/**
 * Masks an MCP HTTP/SSE URL using the exact same rules as `/v1/capabilities`:
 * masks non-allowlisted path segments to `********` and strips query/hash.
 */
export function redactMcpUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const maskedPath = parsed.pathname
      .split('/')
      .map((part) => (MCP_ALLOWED_URL_PATH_SEGMENT_RE.test(part) ? part : REDACTED_SECRET_PLACEHOLDER))
      .join('/')
    return `${parsed.origin}${maskedPath}`
  } catch {
    return REDACTED_SECRET_PLACEHOLDER
  }
}

/**
 * Extracts all secret candidates from an MCP connector config (env, headers, masked args values,
 * non-allowlisted URL path segments, and URL query strings/parameters) for error/log scrubbing.
 */
export function extractMcpConfigSecrets(config: Readonly<Record<string, JsonValue>>): string[] {
  const candidates = new Set<string>(extractSecretStrings(config, ['env', 'headers']))

  const pushCandidate = (raw: string | undefined | null) => {
    if (!raw) return
    const trimmed = raw.trim()
    if (trimmed.length < MIN_SCRUB_SECRET_LENGTH || trimmed === REDACTED_SECRET_PLACEHOLDER) return
    candidates.add(trimmed)
    candidates.add(Buffer.from(trimmed, 'utf8').toString('base64'))
    const schemeMatch = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(trimmed)
    const tokenPart = schemeMatch?.[1]?.trim()
    if (tokenPart && tokenPart.length >= MIN_SCRUB_SECRET_LENGTH && tokenPart !== REDACTED_SECRET_PLACEHOLDER) {
      candidates.add(tokenPart)
      candidates.add(Buffer.from(tokenPart, 'utf8').toString('base64'))
    }
  }

  const envValues = isPlainObject(config.env)
    ? Object.values(config.env).filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : []

  if (Array.isArray(config.args)) {
    const strArgs = config.args.filter((item): item is string => typeof item === 'string')
    const maskedArgs = redactMcpArgs(strArgs, envValues)
    for (let i = 0; i < strArgs.length; i += 1) {
      const original = strArgs[i]!
      const masked = maskedArgs[i]!
      if (masked === REDACTED_SECRET_PLACEHOLDER && original !== REDACTED_SECRET_PLACEHOLDER) {
        pushCandidate(original)
      } else if (masked.endsWith(`=${REDACTED_SECRET_PLACEHOLDER}`)) {
        const eqIdx = original.indexOf('=')
        if (eqIdx >= 0) {
          pushCandidate(original.slice(eqIdx + 1))
        }
      }
    }
  }

  if (typeof config.url === 'string' && config.url.trim().length > 0) {
    try {
      const parsed = new URL(config.url.trim())
      for (const segment of parsed.pathname.split('/')) {
        if (!MCP_ALLOWED_URL_PATH_SEGMENT_RE.test(segment)) {
          pushCandidate(segment)
          try {
            pushCandidate(decodeURIComponent(segment))
          } catch {
            // Ignore malformed percent-encoding.
          }
        }
      }
      if (parsed.search.length > 1) {
        const rawQuery = parsed.search.slice(1)
        pushCandidate(rawQuery)
        for (const [, val] of parsed.searchParams.entries()) {
          pushCandidate(val)
        }
        for (const pair of rawQuery.split('&')) {
          const eqIdx = pair.indexOf('=')
          if (eqIdx >= 0) {
            pushCandidate(pair.slice(eqIdx + 1))
          }
        }
      }
    } catch {
      // Unparseable URL cannot have structured query/path extracted safely.
    }
  }

  return [...candidates]
}

export function scrubSecretsFromText(text: string, secretValues: readonly string[]): string {
  let scrubbed = text
  const expanded = new Set<string>()
  for (const secret of secretValues) {
    const trimmed = secret.trim()
    if (trimmed.length < MIN_SCRUB_SECRET_LENGTH || trimmed === REDACTED_SECRET_PLACEHOLDER) continue
    expanded.add(trimmed)
    expanded.add(Buffer.from(trimmed, 'utf8').toString('base64'))
  }
  // Sort longest first so longer tokens (e.g. base64 Basic Auth) are replaced before shorter substrings
  const ordered = [...expanded].sort((a, b) => b.length - a.length)
  for (const secret of ordered) {
    if (scrubbed.includes(secret)) {
      scrubbed = scrubbed.split(secret).join(REDACTED_SECRET_PLACEHOLDER)
    }
  }
  return scrubbed
}

export async function runWithTimeout<Result>(
  fn: (signal: AbortSignal) => Promise<Result>,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<Result> {
  signal?.throwIfAborted()
  const controller = new AbortController()
  const abort = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', abort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
        timer = setTimeout(() => controller.abort(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
      fn(controller.signal),
    ])
  } finally {
    signal?.removeEventListener('abort', abort)
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface EntryByEntryFile<Entry> {
  readonly version: 1
  readonly validEntries: Record<string, Entry>
  readonly invalidRawEntries: Record<string, unknown>
  readonly updatedAt: string | null
  readonly extraTopLevel: Record<string, unknown>
}

export async function readEntryByEntryConfigFile<Entry>(options: {
  readonly filePath: string
  readonly mapKey: string
  readonly decodeEntry: (value: unknown) => Option.Option<Entry>
  readonly fileLabel: string
}): Promise<EntryByEntryFile<Entry>> {
  let raw: string
  try {
    raw = await readFile(options.filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        version: 1,
        validEntries: {},
        invalidRawEntries: {},
        updatedAt: null,
        extraTopLevel: {},
      }
    }
    throw error
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new ValidationError({
      message: `Corrupt JSON in ${options.fileLabel}: ${error instanceof Error ? error.message : String(error)}`,
    })
  }

  if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed[options.mapKey])) {
    throw new ValidationError({
      message: `Invalid top-level schema in ${options.fileLabel}: expected { version: 1, ${options.mapKey}: {...} }`,
    })
  }

  const rawUpdatedAt = parsed.updatedAt
  if (rawUpdatedAt !== undefined && rawUpdatedAt !== null && typeof rawUpdatedAt !== 'string') {
    throw new ValidationError({
      message: `Invalid updatedAt field in ${options.fileLabel}`,
    })
  }

  const rawMap = parsed[options.mapKey] as Record<string, unknown>
  const validEntries: Record<string, Entry> = {}
  const invalidRawEntries: Record<string, unknown> = {}

  for (const [id, entryValue] of Object.entries(rawMap)) {
    const decoded = options.decodeEntry(entryValue)
    if (Option.isSome(decoded)) {
      validEntries[id] = decoded.value
    } else {
      invalidRawEntries[id] = entryValue
    }
  }

  const extraTopLevel: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (key === 'version' || key === options.mapKey || key === 'updatedAt') continue
    extraTopLevel[key] = value
  }

  return {
    version: 1,
    validEntries,
    invalidRawEntries,
    updatedAt: typeof rawUpdatedAt === 'string' ? rawUpdatedAt : null,
    extraTopLevel,
  }
}

export type DecodeOptionFn<T> = (value: unknown) => Option.Option<T>
export type SchemaType<S extends Schema.Top> = S['Type']
