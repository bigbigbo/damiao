import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SensorInstanceConfig, ValidationError, type ConfigFieldSchema, type JsonValue, type SourceId } from '@damiao/contracts'
import { Option, Schema } from 'effect'
import { REDACTED_SECRET_PLACEHOLDER, atomicWriteJsonFile, createDirectoryAsyncLock, hasNonEmptySecret, readEntryByEntryConfigFile, redactSecretValue, secretKeysFromSchema } from './store-utils.js'

export const DEFAULT_SENSOR_MAX_FRAGMENTS = 5000
const MaxFragmentsSchema = Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 100_000 }))
export const decodeMaxFragments = Schema.decodeUnknownOption(MaxFragmentsSchema)

export interface SensorPersistedState {
  readonly sensorId: SourceId
  readonly baselineEstablished: boolean
  readonly cursor: Record<string, JsonValue>
  readonly consecutiveFailures: number
  readonly nextRetryAt: string | null
  readonly lastSyncAt: string | null
  readonly lastSuccessAt: string | null
  readonly lastError: string | null
  readonly eventCount: number
  readonly ingestedCount: number
  readonly updatedAt: string | null
}

export interface SensorConfigFile {
  readonly version: 1
  readonly maxFragments: number
  readonly sensors: Record<string, SensorInstanceConfig>
  readonly invalidRawSensors?: Readonly<Record<string, unknown>>
  readonly extraTopLevel?: Readonly<Record<string, unknown>>
  readonly updatedAt: string | null
}

const decodeSensorInstance = Schema.decodeUnknownOption(SensorInstanceConfig)

const withSensorDirectoryLock = createDirectoryAsyncLock()

export async function withSensorConfigLock<Value>(
  directory: string,
  fn: () => Promise<Value>,
): Promise<Value> {
  return withSensorDirectoryLock(directory, fn)
}

export function sensorsConfigFilePath(directory: string): string {
  return join(directory, 'sensors', 'config.json')
}

export function sensorStateFilePath(directory: string, sensorId: SourceId): string {
  return join(directory, 'sensors', 'state', `${encodeURIComponent(sensorId)}.json`)
}

export function defaultSensorState(sensorId: SourceId): SensorPersistedState {
  return {
    sensorId,
    baselineEstablished: false,
    cursor: {},
    consecutiveFailures: 0,
    nextRetryAt: null,
    lastSyncAt: null,
    lastSuccessAt: null,
    lastError: null,
    eventCount: 0,
    ingestedCount: 0,
    updatedAt: null,
  }
}

export async function readSensorConfigFile(directory: string): Promise<SensorConfigFile> {
  const parsed = await readEntryByEntryConfigFile({
    filePath: sensorsConfigFilePath(directory),
    mapKey: 'sensors',
    decodeEntry: decodeSensorInstance,
    fileLabel: 'sensors/config.json',
  })
  const { maxFragments: rawMaxFragments, ...restExtraTopLevel } = parsed.extraTopLevel
  let maxFragments = DEFAULT_SENSOR_MAX_FRAGMENTS
  if (rawMaxFragments !== undefined) {
    const decodedMax = decodeMaxFragments(rawMaxFragments)
    if (Option.isNone(decodedMax)) {
      throw new ValidationError({
        message: 'Invalid maxFragments in sensors/config.json: expected integer between 50 and 100000.',
      })
    }
    maxFragments = decodedMax.value
  }

  return {
    version: 1,
    maxFragments,
    sensors: parsed.validEntries,
    invalidRawSensors: parsed.invalidRawEntries,
    extraTopLevel: restExtraTopLevel,
    updatedAt: parsed.updatedAt,
  }
}

export async function writeSensorConfigFile(
  directory: string,
  file: SensorConfigFile,
): Promise<void> {
  const decodedMax = decodeMaxFragments(file.maxFragments)
  if (Option.isNone(decodedMax)) {
    throw new ValidationError({
      message: 'maxFragments must be an integer between 50 and 100000.',
    })
  }
  const mergedSensors: Record<string, unknown> = {
    ...(file.invalidRawSensors ?? {}),
    ...file.sensors,
  }
  await atomicWriteJsonFile(
    sensorsConfigFilePath(directory),
    {
      ...(file.extraTopLevel ?? {}),
      version: 1,
      maxFragments: decodedMax.value,
      sensors: mergedSensors,
      updatedAt: file.updatedAt,
    },
    'sensors-config',
  )
}

export async function readSensorState(
  directory: string,
  sensorId: SourceId,
): Promise<SensorPersistedState> {
  const filePath = sensorStateFilePath(directory, sensorId)
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const cursor =
      typeof parsed.cursor === 'object' && parsed.cursor !== null && !Array.isArray(parsed.cursor)
        ? (parsed.cursor as Record<string, JsonValue>)
        : {}
    return {
      sensorId,
      baselineEstablished: parsed.baselineEstablished === true,
      cursor,
      consecutiveFailures:
        typeof parsed.consecutiveFailures === 'number' && Number.isFinite(parsed.consecutiveFailures)
          ? Math.max(0, Math.floor(parsed.consecutiveFailures))
          : 0,
      nextRetryAt: typeof parsed.nextRetryAt === 'string' ? parsed.nextRetryAt : null,
      lastSyncAt: typeof parsed.lastSyncAt === 'string' ? parsed.lastSyncAt : null,
      lastSuccessAt: typeof parsed.lastSuccessAt === 'string' ? parsed.lastSuccessAt : null,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
      eventCount:
        typeof parsed.eventCount === 'number' && Number.isFinite(parsed.eventCount)
          ? Math.max(0, Math.floor(parsed.eventCount))
          : 0,
      ingestedCount:
        typeof parsed.ingestedCount === 'number' && Number.isFinite(parsed.ingestedCount)
          ? Math.max(0, Math.floor(parsed.ingestedCount))
          : 0,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    }
  } catch {
    return defaultSensorState(sensorId)
  }
}

export async function writeSensorState(
  directory: string,
  state: SensorPersistedState,
): Promise<void> {
  await atomicWriteJsonFile(sensorStateFilePath(directory, state.sensorId), state, 'sensor-state')
}

export function defaultSensorConfigFromSchema(schema: readonly ConfigFieldSchema[]): Record<string, JsonValue> {
  const result: Record<string, JsonValue> = {}
  for (const field of schema) {
    if (field.defaultValue !== undefined) result[field.key] = field.defaultValue
    else if (field.type === 'secret') result[field.key] = null
  }
  return result
}

/**
 * Redacts sensor secrets based on schema and persisted `secretKeys`.
 * I6 fail-closed rule: if BOTH `schema === undefined` AND `instance.secretKeys === undefined`
 * (e.g. an unregistered plugin with a manually written config), redact ALL non-null config values.
 */
export function redactSensorConfig(
  instance: SensorInstanceConfig,
  schema: readonly ConfigFieldSchema[] | undefined,
): SensorInstanceConfig {
  if (schema === undefined && instance.secretKeys === undefined) {
    const failClosedConfig: Record<string, JsonValue> = {}
    const hasSecrets: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(instance.config)) {
      const present = hasNonEmptySecret(value)
      failClosedConfig[key] = present ? REDACTED_SECRET_PLACEHOLDER : null
      hasSecrets[key] = present
    }
    return {
      ...instance,
      config: failClosedConfig,
      ...(Object.keys(hasSecrets).length > 0 ? { hasSecrets } : {}),
    }
  }

  const secretKeys = secretKeysFromSchema(schema, instance.secretKeys)
  if (secretKeys.length === 0) {
    return {
      ...instance,
      ...(instance.secretKeys !== undefined ? { secretKeys: [] } : {}),
    }
  }

  const secretKeySet = new Set(secretKeys)
  const redacted: Record<string, JsonValue> = {}
  const hasSecrets: Record<string, boolean> = {}

  for (const [key, value] of Object.entries(instance.config)) {
    if (secretKeySet.has(key)) {
      const { redacted: redactedVal, hasSecret } = redactSecretValue(value)
      redacted[key] = redactedVal
      hasSecrets[key] = hasSecret
    } else {
      redacted[key] = value
    }
  }
  for (const key of secretKeys) {
    if (!(key in hasSecrets)) {
      hasSecrets[key] = false
      if (!(key in redacted)) redacted[key] = null
    }
  }

  return {
    ...instance,
    config: redacted,
    secretKeys,
    hasSecrets,
  }
}
