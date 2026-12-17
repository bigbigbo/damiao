import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type ConfigFieldSchema,
  type JsonValue,
  NotFoundError,
  type SensorDescriptor,
  SensorEvent,
  SensorFragmentInput,
  SensorInstanceConfig,
  type SensorMode,
  SensorPollResult,
  type SensorRuntimeHealth,
  type SensorStatusSnapshot,
  SourceId,
  ValidationError,
} from '@damiao/contracts'
import { Option, Schema } from 'effect'
import type {
  AgentPatrolExecutionResult,
  AgentPatrolExecutor,
} from './agent-patrol.js'
import type { ConnectorChange, NewAmbientFragmentInput } from './domain.js'
import {
  type ConnectorReadOnlyClient,
  type ConnectorRegistry,
  SensorReadOnlyViolationError,
} from './registry.js'
import { connectorSourceLabel } from './sqlite.js'
import type { VerifiedObservation, VerifyTarget } from './verification.js'
import {
  REDACTED_SECRET_PLACEHOLDER,
  atomicWriteJsonFile,
  createDirectoryAsyncLock,
  createKeyedAsyncLock,
  extractSecretStrings,
  hasNonEmptySecret,
  mergeSecretValue,
  readEntryByEntryConfigFile,
  redactSecretValue,
  runWithTimeout,
  scrubSecretsFromText,
  secretKeysFromSchema,
} from './store-utils.js'

export const DEFAULT_SENSOR_MAX_FRAGMENTS = 5000
const MaxFragmentsSchema = Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 100_000 }))
const decodeMaxFragments = Schema.decodeUnknownOption(MaxFragmentsSchema)

export interface SensorPollCtx {
  readonly sensorId: SourceId
  readonly config: Readonly<Record<string, JsonValue>>
  readonly cursor: Readonly<Record<string, JsonValue>>
  readonly baselineEstablished: boolean
  readonly connector: ConnectorReadOnlyClient | null
  readonly signal: AbortSignal
  readonly now: Date
}

export interface SensorPushCtx {
  readonly sensorId: SourceId
  readonly config: Readonly<Record<string, JsonValue>>
  readonly connector: ConnectorReadOnlyClient | null
  readonly signal: AbortSignal
  readonly emit: (event: SensorEvent, fragments?: readonly SensorFragmentInput[]) => Promise<void>
  readonly reportError?: (error: unknown) => Promise<void>
}

export interface SensorPatrolCtx {
  readonly sensorId: SourceId
  readonly config: Readonly<Record<string, JsonValue>>
  readonly connectorId: SourceId | null
  readonly readOnlyToolNames: readonly string[]
  readonly cursor?: Readonly<Record<string, JsonValue>>
}

export interface SensorPlugin {
  readonly id: SourceId
  readonly name: string
  readonly description: string
  readonly mode: SensorMode
  readonly connectorId?: SourceId | null
  readonly fixedConnector?: boolean
  readonly defaultIntervalSec?: number
  readonly configSchema: readonly ConfigFieldSchema[]
  readonly builtIn?: boolean
  poll?(ctx: SensorPollCtx): Promise<SensorPollResult>
  start?(ctx: SensorPushCtx): Promise<() => void | Promise<void>>
  patrolPrompt?(ctx: SensorPatrolCtx): string
}

export interface SensorIngestPayload {
  readonly sensorId: SourceId
  readonly connectorId: SourceId | null
  readonly mode: SensorMode
  readonly baselineEstablished: boolean
  readonly isBaselineRun: boolean
  readonly fragments: readonly NewAmbientFragmentInput[]
  readonly changes: readonly ConnectorChange[]
  readonly receivedAt: string
}

export interface SensorIngestStats {
  readonly insertedCount: number
  readonly deduplicatedCount: number
  readonly evictedCount: number
}

export interface SensorRunResult {
  readonly sensorId: SourceId
  readonly ok: boolean
  readonly skipped: boolean
  readonly reason?: 'disabled' | 'connector_disabled' | 'backoff' | 'already_running'
  readonly baselineEstablished: boolean
  readonly isBaselineRun: boolean
  readonly fragmentCount: number
  readonly changeCount: number
  readonly insertedCount: number
  readonly deduplicatedCount: number
  readonly evictedCount: number
  readonly error: string | null
  readonly syncedAt: string
}

export interface SensorPatrolPlan {
  readonly sensorId: SourceId
  readonly connectorId: SourceId | null
  readonly intervalSec: number
  readonly readOnlyToolNames: readonly string[]
  readonly prompt: string
}

export interface UpdateSensorInstancePatch {
  readonly enabled?: boolean
  readonly connectorId?: SourceId | null
  readonly intervalSec?: number | null
  readonly config?: Readonly<Record<string, JsonValue | undefined>>
}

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

const decodeSourceId = Schema.decodeUnknownOption(SourceId)
const decodeSensorInstance = Schema.decodeUnknownOption(SensorInstanceConfig)
const decodeSensorEvent = Schema.decodeUnknownOption(SensorEvent)
const decodeSensorFragments = Schema.decodeUnknownOption(Schema.Array(SensorFragmentInput))
const decodeSensorPollResult = Schema.decodeUnknownOption(SensorPollResult)

const DEFAULT_POLL_TIMEOUT_MS = 30_000
const DEFAULT_PATROL_TIMEOUT_MS = 90_000
const DEFAULT_PUSH_START_TIMEOUT_MS = 15_000
const DEFAULT_PUSH_STOP_TIMEOUT_MS = 5_000
const DEFAULT_BASE_BACKOFF_MS = 30_000
const DEFAULT_MAX_BACKOFF_MS = 3_600_000
const ERROR_HEALTH_FAILURE_THRESHOLD = 5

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

function defaultSensorState(sensorId: SourceId): SensorPersistedState {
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

function defaultSensorConfigFromSchema(schema: readonly ConfigFieldSchema[]): Record<string, JsonValue> {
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

function toSensorDescriptor(plugin: SensorPlugin): SensorDescriptor {
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    mode: plugin.mode,
    connectorId: plugin.connectorId ?? null,
    ...(plugin.defaultIntervalSec !== undefined ? { defaultIntervalSec: plugin.defaultIntervalSec } : {}),
    configSchema: [...plugin.configSchema],
    builtIn: plugin.builtIn ?? false,
  }
}

function eventToConnectorChange(event: SensorEvent): ConnectorChange {
  return {
    objectId: event.objectId,
    observation: event.observation,
    observedAt: event.observedAt,
    ...(event.sender !== undefined ? { sender: event.sender } : {}),
    ...(event.title !== undefined ? { title: event.title } : {}),
    ...(event.channel !== undefined ? { channel: event.channel } : {}),
    ...(event.workspaceHint !== undefined ? { workspaceHint: event.workspaceHint } : {}),
    ...(event.metadata !== undefined ? { metadata: event.metadata } : {}),
  }
}

function normalizeFragments(
  defaultSource: SourceId,
  events: readonly SensorEvent[],
  explicitFragments: readonly SensorFragmentInput[] | undefined,
  bindingId: string | undefined,
): NewAmbientFragmentInput[] {
  const metadata = (value: JsonValue | undefined): JsonValue => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value ?? {}
    return { ...value, bindingId: bindingId ?? null }
  }
  if (explicitFragments && explicitFragments.length > 0) {
    return explicitFragments.map((frag) => ({
      source: frag.source ?? defaultSource,
      threadId: frag.threadId,
      threadTitle: frag.threadTitle ?? null,
      sender: frag.sender,
      timestamp: frag.timestamp,
      content: frag.content,
      workspaceHint: frag.workspaceHint ?? null,
      metadata: metadata(frag.metadata),
    }))
  }
  return events.map((event) => {
    const source = event.source ?? defaultSource
    return {
      source,
      threadId: event.threadId ?? event.objectId,
      threadTitle: event.title ?? null,
      sender: event.sender ?? connectorSourceLabel(source),
      timestamp: event.observedAt,
      content: event.observation,
      workspaceHint: event.workspaceHint ?? null,
      metadata: metadata(event.metadata),
    }
  })
}

interface ActivePushHandle {
  stop: () => Promise<void>
  readonly abortController: AbortController
  stopped: boolean
}

export interface SensorRuntimeOptions {
  readonly directory: string
  readonly connectorRegistry?: ConnectorRegistry
  readonly onIngest?: (payload: SensorIngestPayload) => void | SensorIngestStats | Promise<void | SensorIngestStats>
  readonly runAgentPatrol?: AgentPatrolExecutor
  readonly defaultPollTimeoutMs?: number
  readonly defaultPatrolTimeoutMs?: number
  readonly defaultPushStartTimeoutMs?: number
  readonly defaultPushStopTimeoutMs?: number
  readonly baseBackoffMs?: number
  readonly maxBackoffMs?: number
  readonly now?: () => Date
}

export interface RunSensorOptions {
  readonly timeoutMs?: number
  readonly ignoreBackoff?: boolean
  readonly force?: boolean
}

export interface BuildPatrolPromptOptions {
  readonly force?: boolean
}

/**
 * Dual-mode Sensor runtime supporting Pull, Push, and Agent-Patrol sensors.
 *
 * Slice 2 bootstrap boundary note:
 * Daemon startup wiring (`migrateLegacyConnectorsConfig()` + `SensorRuntime.startScheduler()` +
 * `startPushSensors()`) is intentionally deferred to Slice 2 so that legacy `/v1/connectors/*`
 * routes and the new built-in Connector/Sensor plugins cut over atomically without split-brain
 * edits between `connectors/config.json` and `connectors/registry.json` + `sensors/config.json`.
 */
export class SensorRuntime {
  private readonly directory: string
  private readonly connectorRegistry: ConnectorRegistry | undefined
  private readonly onIngest: ((payload: SensorIngestPayload) => void | SensorIngestStats | Promise<void | SensorIngestStats>) | undefined
  private runAgentPatrol: AgentPatrolExecutor | undefined
  private readonly defaultPollTimeoutMs: number
  private readonly defaultPatrolTimeoutMs: number
  private readonly defaultPushStartTimeoutMs: number
  private readonly defaultPushStopTimeoutMs: number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly now: () => Date
  private readonly plugins = new Map<SourceId, SensorPlugin>()
  private readonly revisions = new Map<SourceId, number>()
  private readonly runningPulls = new Map<SourceId, Promise<void>>()
  private readonly timedOutPulls = new Set<SourceId>()
  private readonly activePushHandles = new Map<SourceId, ActivePushHandle>()
  private readonly startingPushSensors = new Set<SourceId>()
  private readonly pendingPushRetries = new Set<SourceId>()
  private readonly liveHealth = new Map<SourceId, SensorRuntimeHealth>()
  private readonly baselineCache = new Map<SourceId, boolean>()
  private readonly withLifecycleLock = createKeyedAsyncLock()
  private readonly withStateLock = createKeyedAsyncLock()
  private schedulerTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: SensorRuntimeOptions) {
    this.directory = options.directory
    this.connectorRegistry = options.connectorRegistry
    this.onIngest = options.onIngest
    this.runAgentPatrol = options.runAgentPatrol
    this.defaultPollTimeoutMs = Math.max(10, options.defaultPollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS)
    this.defaultPatrolTimeoutMs = Math.max(10, options.defaultPatrolTimeoutMs ?? DEFAULT_PATROL_TIMEOUT_MS)
    this.defaultPushStartTimeoutMs = Math.max(10, options.defaultPushStartTimeoutMs ?? DEFAULT_PUSH_START_TIMEOUT_MS)
    this.defaultPushStopTimeoutMs = Math.max(10, options.defaultPushStopTimeoutMs ?? DEFAULT_PUSH_STOP_TIMEOUT_MS)
    this.baseBackoffMs = Math.max(10, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS)
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS)
    this.now = options.now ?? (() => new Date())
  }

  setAgentPatrolExecutor(executor: AgentPatrolExecutor | undefined): void {
    this.runAgentPatrol = executor
  }

  register(plugin: SensorPlugin): void {
    const parsedId = decodeSourceId(plugin.id)
    if (Option.isNone(parsedId)) {
      throw new ValidationError({ message: `Invalid sensor id: "${plugin.id}"` })
    }
    if (plugin.connectorId !== undefined && plugin.connectorId !== null) {
      if (Option.isNone(decodeSourceId(plugin.connectorId))) {
        throw new ValidationError({ message: `Invalid bound connector id: "${plugin.connectorId}"` })
      }
    }
    if (plugin.mode === 'pull' && typeof plugin.poll !== 'function') {
      throw new ValidationError({ message: `Pull sensor "${plugin.id}" must implement poll().` })
    }
    if (plugin.mode === 'push' && typeof plugin.start !== 'function') {
      throw new ValidationError({ message: `Push sensor "${plugin.id}" must implement start().` })
    }
    if (plugin.mode === 'agent-patrol' && typeof plugin.patrolPrompt !== 'function') {
      throw new ValidationError({ message: `Agent-patrol sensor "${plugin.id}" must implement patrolPrompt().` })
    }
    this.plugins.set(parsedId.value, plugin)
    this.revisions.set(parsedId.value, (this.revisions.get(parsedId.value) ?? 0) + 1)
  }

  bindingGeneration(sensorId: SourceId, connectorId: SourceId | null): string {
    const sensor = this.plugins.has(sensorId) ? this.revisions.get(sensorId) : undefined
    return JSON.stringify([sensor, connectorId && this.connectorRegistry?.revision(connectorId)])
  }

  async verify(target: VerifyTarget, signal: AbortSignal): Promise<VerifiedObservation> {
    const { sensorId, connectorId, generation } = target
    const registry = this.connectorRegistry
    if (!registry) return { status: 'unknown', reason: 'unsupported' }
    const allowed = async () => {
      if (!this.plugins.has(sensorId) || !registry.getPlugin(connectorId)) return false
      const [sensor, connector] = await Promise.all([this.getRawConfig(sensorId), registry.getRawConfig(connectorId)])
      const current = JSON.stringify([this.bindingGeneration(sensorId, connectorId), sensor.updatedAt, connector.updatedAt])
      const boundId = sensor.connectorId === undefined ? this.plugins.get(sensorId)?.connectorId ?? null : sensor.connectorId
      return sensor.enabled && connector.enabled && boundId === connectorId && generation === current
        && (connector.bindingId ?? connectorId) === target.bindingId
    }
    const stale = { status: 'unknown', reason: 'stale' } as const
    try {
      return await runWithTimeout<VerifiedObservation>(async (deadline) => {
        if (!await allowed()) return stale
        deadline.throwIfAborted()
        const result = await registry.verify(target, deadline)
        return await allowed() ? result : stale
      }, 4000, 'Sensor binding verification', signal)
    } catch {
      return { status: 'unknown', reason: 'timeout' }
    }
  }

  async unregister(sensorId: SourceId): Promise<boolean> {
    return this.withLifecycleLock(sensorId, async () => {
      await this.stopPushSensorUnlocked(sensorId)
      this.liveHealth.delete(sensorId)
      this.baselineCache.delete(sensorId)
      return this.plugins.delete(sensorId)
    })
  }

  async remove(sensorId: SourceId): Promise<void> {
    await this.unregister(sensorId)
    await this.runningPulls.get(sensorId)
    await withSensorConfigLock(this.directory, async () => {
      const file = await readSensorConfigFile(this.directory)
      const sensors = { ...file.sensors }
      const invalidRawSensors = { ...file.invalidRawSensors }
      if (Object.hasOwn(sensors, sensorId) || Object.hasOwn(invalidRawSensors, sensorId)) {
        delete sensors[sensorId]
        delete invalidRawSensors[sensorId]
        await writeSensorConfigFile(this.directory, {
          ...file, sensors, invalidRawSensors, updatedAt: this.now().toISOString(),
        })
      }
    })
    await rm(sensorStateFilePath(this.directory, sensorId), { force: true })
    this.liveHealth.delete(sensorId)
    this.baselineCache.delete(sensorId)
  }

  async unregisterSensor(
    sensorId: SourceId,
    options: { readonly allowBuiltIn?: boolean } = {},
  ): Promise<boolean> {
    const existing = this.plugins.get(sensorId)
    if (!existing) return false
    if (existing.builtIn === true && !options.allowBuiltIn) {
      throw new ValidationError({
        message: `Cannot unregister built-in sensor "${sensorId}".`,
      })
    }
    return this.unregister(sensorId)
  }

  getPlugin(sensorId: SourceId): SensorPlugin | undefined {
    return this.plugins.get(sensorId)
  }

  listDescriptors(): readonly SensorDescriptor[] {
    return [...this.plugins.values()].map(toSensorDescriptor)
  }

  async getMaxFragments(): Promise<number> {
    const file = await readSensorConfigFile(this.directory)
    return file.maxFragments
  }

  async setMaxFragments(maxFragments: number): Promise<number> {
    const decoded = decodeMaxFragments(maxFragments)
    if (Option.isNone(decoded)) {
      throw new ValidationError({
        message: 'maxFragments must be an integer between 50 and 100000.',
      })
    }
    return withSensorConfigLock(this.directory, async () => {
      const file = await readSensorConfigFile(this.directory)
      await writeSensorConfigFile(this.directory, {
        ...file,
        maxFragments: decoded.value,
        updatedAt: this.now().toISOString(),
      })
      return decoded.value
    })
  }

  async getBoundSensorIdsByConnector(): Promise<ReadonlyMap<SourceId, readonly SourceId[]>> {
    const map = new Map<SourceId, SourceId[]>()
    for (const plugin of this.plugins.values()) {
      let boundId: SourceId | null = plugin.connectorId ?? null
      try {
        const cfg = await this.getRawConfig(plugin.id)
        boundId = cfg.connectorId ?? plugin.connectorId ?? null
      } catch {
        // Fall back to plugin descriptor binding if a single sensor entry is invalid on disk.
      }
      if (!boundId) continue
      const list = map.get(boundId) ?? []
      list.push(plugin.id)
      map.set(boundId, list)
    }
    return map
  }

  async getRawConfig(sensorId: SourceId): Promise<SensorInstanceConfig> {
    const plugin = this.plugins.get(sensorId)
    const file = await readSensorConfigFile(this.directory)
    if (file.invalidRawSensors && sensorId in file.invalidRawSensors) {
      throw new ValidationError({
        message: `Stored configuration for sensor "${sensorId}" is invalid.`,
      })
    }
    const stored = file.sensors[sensorId]
    if (stored) {
      if (plugin) {
        const secretKeys = secretKeysFromSchema(plugin.configSchema, stored.secretKeys)
        return { ...stored, secretKeys }
      }
      return stored
    }
    if (!plugin) {
      throw new NotFoundError({ message: `Sensor "${sensorId}" is not registered.` })
    }
    const secretKeys = secretKeysFromSchema(plugin.configSchema)
    return {
      id: plugin.id,
      enabled: false,
      connectorId: plugin.connectorId ?? null,
      intervalSec: plugin.defaultIntervalSec ?? null,
      config: defaultSensorConfigFromSchema(plugin.configSchema),
      secretKeys,
      updatedAt: null,
    }
  }

  async getConfig(sensorId: SourceId): Promise<SensorInstanceConfig> {
    const raw = await this.getRawConfig(sensorId)
    return redactSensorConfig(raw, this.plugins.get(sensorId)?.configSchema)
  }

  async updateConfig(
    sensorId: SourceId,
    patch: UpdateSensorInstancePatch,
  ): Promise<SensorInstanceConfig> {
    const parsedId = decodeSourceId(sensorId)
    if (Option.isNone(parsedId)) {
      throw new ValidationError({ message: `Invalid sensor id: "${sensorId}"` })
    }
    const saved = await withSensorConfigLock(this.directory, async () => {
      const plugin = this.plugins.get(parsedId.value)
      const file = await readSensorConfigFile(this.directory)
      if (file.invalidRawSensors && parsedId.value in file.invalidRawSensors) {
        throw new ValidationError({
          message: `Stored configuration for sensor "${sensorId}" is invalid and cannot be updated blindly.`,
        })
      }
      const existing = file.sensors[parsedId.value]
      if (!plugin && !existing) {
        throw new NotFoundError({ message: `Sensor "${sensorId}" is not registered.` })
      }
      if (plugin?.fixedConnector && patch.connectorId !== undefined && patch.connectorId !== plugin.connectorId) {
        throw new ValidationError({ message: `Sensor "${sensorId}" is bound to its managed connector.` })
      }
      if (patch.intervalSec !== undefined && patch.intervalSec !== null) {
        if (!Number.isInteger(patch.intervalSec) || patch.intervalSec < 5 || patch.intervalSec > 86_400) {
          throw new ValidationError({ message: 'intervalSec must be an integer between 5 and 86400' })
        }
      }
      const secretKeys = secretKeysFromSchema(plugin?.configSchema, existing?.secretKeys)
      const secretKeySet = new Set(secretKeys)
      const baseConfig: Record<string, JsonValue> = {
        ...defaultSensorConfigFromSchema(plugin?.configSchema ?? []),
        ...(existing?.config ?? {}),
      }
      if (patch.config) {
        for (const [key, value] of Object.entries(patch.config)) {
          if (secretKeySet.has(key)) {
            baseConfig[key] = mergeSecretValue(baseConfig[key], value)
          } else if (value !== undefined) {
            baseConfig[key] = value
          }
        }
      }
      const nowIso = this.now().toISOString()
      const nextRaw: SensorInstanceConfig = {
        id: parsedId.value,
        enabled: patch.enabled ?? existing?.enabled ?? false,
        connectorId:
          patch.connectorId !== undefined
            ? patch.connectorId
            : (existing?.connectorId ?? plugin?.connectorId ?? null),
        intervalSec:
          patch.intervalSec !== undefined
            ? patch.intervalSec
            : (existing?.intervalSec ?? plugin?.defaultIntervalSec ?? null),
        config: baseConfig,
        secretKeys,
        updatedAt: nowIso,
      }
      await writeSensorConfigFile(this.directory, {
        version: 1,
        maxFragments: file.maxFragments,
        sensors: { ...file.sensors, [parsedId.value]: nextRaw },
        invalidRawSensors: file.invalidRawSensors,
        extraTopLevel: file.extraTopLevel,
        updatedAt: nowIso,
      })
      this.revisions.set(parsedId.value, (this.revisions.get(parsedId.value) ?? 0) + 1)
      return nextRaw
    })

    const plugin = this.plugins.get(parsedId.value)
    if (plugin?.mode === 'push') {
      if (!saved.enabled) {
        await this.stopPushSensor(parsedId.value)
        this.liveHealth.set(parsedId.value, 'disabled')
      } else if (this.activePushHandles.has(parsedId.value)) {
        await this.restartSensor(parsedId.value)
      } else {
        await this.startPushSensor(parsedId.value)
      }
    } else if (!saved.enabled) {
      this.liveHealth.set(parsedId.value, 'disabled')
    }

    return redactSensorConfig(saved, plugin?.configSchema)
  }

  private async updateSensorState(
    sensorId: SourceId,
    updater: (prev: SensorPersistedState) => SensorPersistedState | null,
  ): Promise<SensorPersistedState> {
    return this.withStateLock(sensorId, async () => {
      const prev = await readSensorState(this.directory, sensorId)
      const next = updater(prev)
      if (next === null) return prev
      await writeSensorState(this.directory, next)
      this.baselineCache.set(sensorId, next.baselineEstablished)
      return next
    })
  }

  private computeNextRetryAt(consecutiveFailures: number, nowDate: Date): string {
    const exponent = Math.max(0, consecutiveFailures - 1)
    const delayMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** exponent)
    return new Date(nowDate.getTime() + delayMs).toISOString()
  }

  private async collectSecretValuesForScrubbing(
    plugin: SensorPlugin,
    cfg: SensorInstanceConfig,
    connectorId: SourceId | null,
  ): Promise<string[]> {
    const sensorSecretKeys = secretKeysFromSchema(plugin.configSchema, cfg.secretKeys)
    const secrets = extractSecretStrings(cfg.config, sensorSecretKeys)
    if (connectorId && this.connectorRegistry) {
      const connSecrets = await this.connectorRegistry.getSecretValuesForScrubbing(connectorId)
      secrets.push(...connSecrets)
    }
    return secrets
  }

  private async resolveBoundConnectorClient(
    connectorId: SourceId | null,
  ): Promise<{ ok: true; client: ConnectorReadOnlyClient | null } | { ok: false; error: string }> {
    if (!connectorId) return { ok: true, client: null }
    if (!this.connectorRegistry) {
      return { ok: false, error: `ConnectorRegistry is unavailable for bound connector "${connectorId}".` }
    }
    const enabled = await this.connectorRegistry.isEnabled(connectorId)
    if (!enabled) {
      return { ok: false, error: `Bound connector "${connectorId}" is disabled or not registered.` }
    }
    try {
      const client = await this.connectorRegistry.getReadOnlyClient(connectorId)
      return { ok: true, client }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async runSensor(sensorId: SourceId, options: RunSensorOptions = {}): Promise<SensorRunResult> {
    const plugin = this.plugins.get(sensorId)
    if (!plugin) {
      throw new NotFoundError({ message: `Sensor "${sensorId}" is not registered.` })
    }
    const isPull = plugin.mode === 'pull' && typeof plugin.poll === 'function'
    const isAgentPatrol = plugin.mode === 'agent-patrol' && typeof plugin.patrolPrompt === 'function'
    if (!isPull && !isAgentPatrol) {
      throw new ValidationError({ message: `Sensor "${sensorId}" is mode "${plugin.mode}" and cannot be polled.` })
    }

    const nowDate = this.now()
    const nowIso = nowDate.toISOString()

    // B2: Check and acquire in-flight lock synchronously BEFORE any await.
    if (this.runningPulls.has(sensorId)) {
      return {
        sensorId,
        ok: false,
        skipped: true,
        reason: 'already_running',
        baselineEstablished: this.baselineCache.get(sensorId) ?? false,
        isBaselineRun: false,
        fragmentCount: 0,
        changeCount: 0,
        insertedCount: 0,
        deduplicatedCount: 0,
        evictedCount: 0,
        error: null,
        syncedAt: nowIso,
      }
    }
    let finishRun!: () => void
    const runCompletion = new Promise<void>((resolve) => { finishRun = resolve })
    this.runningPulls.set(sensorId, runCompletion)
    let pollSettled = true
    let runFinished = false
    const releasePullLockIfReady = () => {
      if (pollSettled && runFinished) {
        this.runningPulls.delete(sensorId)
      }
    }

    try {
      const cfg = await this.getRawConfig(sensorId)
      const prevState = await readSensorState(this.directory, sensorId)
      this.baselineCache.set(sensorId, prevState.baselineEstablished)

      if (!cfg.enabled && !options.force) {
        this.liveHealth.set(sensorId, 'disabled')
        return {
          sensorId,
          ok: false,
          skipped: true,
          reason: 'disabled',
          baselineEstablished: prevState.baselineEstablished,
          isBaselineRun: false,
          fragmentCount: 0,
          changeCount: 0,
          insertedCount: 0,
          deduplicatedCount: 0,
          evictedCount: 0,
          error: null,
          syncedAt: nowIso,
        }
      }

      if (!options.ignoreBackoff && prevState.nextRetryAt) {
        const retryMs = Date.parse(prevState.nextRetryAt)
        if (!Number.isNaN(retryMs) && nowDate.getTime() < retryMs) {
          return {
            sensorId,
            ok: false,
            skipped: true,
            reason: 'backoff',
            baselineEstablished: prevState.baselineEstablished,
            isBaselineRun: false,
            fragmentCount: 0,
            changeCount: 0,
            insertedCount: 0,
            deduplicatedCount: 0,
            evictedCount: 0,
            error: prevState.lastError,
            syncedAt: nowIso,
          }
        }
      }

      const effectiveConnectorId = cfg.connectorId ?? plugin.connectorId ?? null
      const secretValues = await this.collectSecretValuesForScrubbing(plugin, cfg, effectiveConnectorId)
      const bound = await this.resolveBoundConnectorClient(effectiveConnectorId)
      if (!bound.ok) {
        return {
          sensorId,
          ok: false,
          skipped: true,
          reason: 'connector_disabled',
          baselineEstablished: prevState.baselineEstablished,
          isBaselineRun: false,
          fragmentCount: 0,
          changeCount: 0,
          insertedCount: 0,
          deduplicatedCount: 0,
          evictedCount: 0,
          error: scrubSecretsFromText(bound.error, secretValues),
          syncedAt: nowIso,
        }
      }

      this.liveHealth.set(sensorId, 'running')
      const defaultTimeout = isAgentPatrol ? this.defaultPatrolTimeoutMs : this.defaultPollTimeoutMs
      const timeoutMs = Math.max(10, options.timeoutMs ?? defaultTimeout)

      try {
        const controller = new AbortController()
        let nextCursor: Record<string, JsonValue>
        let events: readonly SensorEvent[]
        let explicitFragments: readonly SensorFragmentInput[] | undefined
        let resultBaselineEstablished: boolean

        if (isPull) {
          const pollPromise = Promise.resolve().then(() =>
            plugin.poll!({
              sensorId,
              config: cfg.config,
              cursor: prevState.cursor,
              baselineEstablished: prevState.baselineEstablished,
              connector: bound.client,
              signal: controller.signal,
              now: nowDate,
            }),
          )

          // R2-B1 + I3: Keep sensorId locked in runningPulls until BOTH pollPromise has settled
          // AND the entire runSensor invocation (including onIngest & updateSensorState) has finished.
          pollSettled = false
          void pollPromise
            .catch(() => {})
            .finally(() => {
              pollSettled = true
              this.timedOutPulls.delete(sensorId)
              releasePullLockIfReady()
            })

          let timer: ReturnType<typeof setTimeout> | undefined
          let rawResult: unknown
          try {
            rawResult = await Promise.race([
              pollPromise,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                  this.timedOutPulls.add(sensorId)
                  controller.abort()
                  reject(new Error(`Sensor "${sensorId}" poll timed out after ${timeoutMs}ms`))
                }, timeoutMs)
              }),
            ])
          } finally {
            if (timer !== undefined) clearTimeout(timer)
          }

          // I7: Strictly validate poll() output against SensorPollResult schema before ingestion.
          const decodedResult = decodeSensorPollResult(rawResult)
          if (Option.isNone(decodedResult)) {
            throw new ValidationError({
              message: `Pull sensor "${sensorId}" returned an invalid SensorPollResult payload.`,
            })
          }
          const result = decodedResult.value
          nextCursor = { ...result.nextCursor }
          events = result.events
          explicitFragments = result.fragments
          resultBaselineEstablished = result.baselineEstablished
        } else {
          const executor = this.runAgentPatrol
          if (!executor) {
            throw new ValidationError({
              message: `Agent-patrol executor is not configured for sensor "${sensorId}".`,
            })
          }

          const readOnlyToolNames = bound.client?.readOnlyToolNames ?? []
          const rawPreviousSummary = prevState.cursor.lastSummary
          const previousSummary =
            typeof rawPreviousSummary === 'string' && rawPreviousSummary.trim().length > 0
              ? rawPreviousSummary.trim()
              : null
          const patrolPromise = Promise.resolve().then(async (): Promise<AgentPatrolExecutionResult> => {
            const rawPromptResult = await Promise.resolve(
              plugin.patrolPrompt!({
                sensorId,
                config: cfg.config,
                connectorId: effectiveConnectorId,
                readOnlyToolNames,
                cursor: prevState.cursor,
              }),
            )
            const rawPrompt = typeof rawPromptResult === 'string' ? rawPromptResult.trim() : ''
            if (!rawPrompt) {
              throw new ValidationError({
                message: `Agent-patrol sensor "${sensorId}" produced an empty prompt.`,
              })
            }
            const toolClause =
              readOnlyToolNames.length > 0
                ? `Allowed read-only tools: ${readOnlyToolNames.join(', ')}.`
                : 'Do not invoke any mutating or write tools.'
            const guardedPrompt = `${rawPrompt}\n\n[Read-Only Guardrail] Strictly read-only patrol: never perform write, create, update, or delete actions. ${toolClause}`
            return await executor({
              sensorId,
              prompt: guardedPrompt,
              connectorId: effectiveConnectorId,
              readOnlyToolNames,
              cursor: prevState.cursor,
              previousSummary,
              signal: controller.signal,
            })
          })

          pollSettled = false
          void patrolPromise
            .catch(() => {})
            .finally(() => {
              pollSettled = true
              this.timedOutPulls.delete(sensorId)
              releasePullLockIfReady()
            })

          let timer: ReturnType<typeof setTimeout> | undefined
          let patrolResult: AgentPatrolExecutionResult
          try {
            patrolResult = await Promise.race([
              patrolPromise,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                  this.timedOutPulls.add(sensorId)
                  controller.abort()
                  reject(new Error(`Sensor "${sensorId}" agent-patrol timed out after ${timeoutMs}ms`))
                }, timeoutMs)
              }),
            ])
          } finally {
            if (timer !== undefined) clearTimeout(timer)
          }

          if (!patrolResult || typeof patrolResult.hasSignal !== 'boolean') {
            throw new ValidationError({
              message: `Agent-patrol executor returned an invalid result for sensor "${sensorId}".`,
            })
          }

          const trimmedSummary = typeof patrolResult.summary === 'string' ? patrolResult.summary.trim() : ''
          const hasValidSignal = patrolResult.hasSignal && trimmedSummary.length > 0
          const baseCursor = patrolResult.nextCursor
            ? { ...patrolResult.nextCursor }
            : { ...prevState.cursor }
          const preservedSummary =
            hasValidSignal
              ? trimmedSummary
              : typeof baseCursor.lastSummary === 'string' && baseCursor.lastSummary.trim().length > 0
                ? baseCursor.lastSummary.trim()
                : previousSummary
          nextCursor = {
            ...baseCursor,
            lastPatrolAt: nowIso,
            ...(preservedSummary !== null ? { lastSummary: preservedSummary } : {}),
          }

          if (hasValidSignal) {
            const observedAt =
              typeof patrolResult.observedAt === 'string' && !Number.isNaN(Date.parse(patrolResult.observedAt))
                ? patrolResult.observedAt
                : nowIso
            const objectId =
              typeof patrolResult.objectId === 'string' && patrolResult.objectId.trim().length > 0
                ? patrolResult.objectId.trim()
                : `patrol:${sensorId}`
            const rawEvent: SensorEvent = {
              objectId,
              observation: trimmedSummary,
              observedAt,
              title: patrolResult.title !== undefined ? patrolResult.title : plugin.name,
              // Model-produced patrol results can provide leads, never executable locators.
              ...(patrolResult.metadata && typeof patrolResult.metadata === 'object' && !Array.isArray(patrolResult.metadata) ? {
                metadata: Object.fromEntries(Object.entries(patrolResult.metadata).filter(([key]) => key !== 'observation')),
              } : {}),
            }
            const decodedEvent = decodeSensorEvent(rawEvent)
            if (Option.isNone(decodedEvent)) {
              throw new ValidationError({
                message: `Agent-patrol sensor "${sensorId}" produced an invalid SensorEvent payload.`,
              })
            }
            events = [decodedEvent.value]
          } else {
            events = []
          }
          explicitFragments = undefined
          resultBaselineEstablished = true
        }

        const isBaselineRun = !prevState.baselineEstablished
        const nextBaselineEstablished = prevState.baselineEstablished || resultBaselineEstablished
        const defaultSource = effectiveConnectorId ?? sensorId
        const fragments = normalizeFragments(defaultSource, events, explicitFragments, bound.client?.bindingId)
        const changes = isBaselineRun ? [] : events.map(eventToConnectorChange)

        let ingestStats: SensorIngestStats = {
          insertedCount: fragments.length,
          deduplicatedCount: 0,
          evictedCount: 0,
        }
        if (this.onIngest && (fragments.length > 0 || changes.length > 0)) {
          const maybeStats = await this.onIngest({
            sensorId,
            connectorId: effectiveConnectorId,
            mode: plugin.mode,
            baselineEstablished: nextBaselineEstablished,
            isBaselineRun,
            fragments,
            changes,
            receivedAt: nowIso,
          })
          if (maybeStats) {
            ingestStats = maybeStats
          }
        }

        await this.updateSensorState(sensorId, (current) => ({
          ...current,
          baselineEstablished: nextBaselineEstablished,
          cursor: nextCursor,
          consecutiveFailures: 0,
          nextRetryAt: null,
          lastSyncAt: nowIso,
          lastSuccessAt: nowIso,
          lastError: null,
          eventCount: current.eventCount + changes.length,
          ingestedCount: current.ingestedCount + ingestStats.insertedCount,
          updatedAt: nowIso,
        }))
        this.liveHealth.set(sensorId, 'idle')

        return {
          sensorId,
          ok: true,
          skipped: false,
          baselineEstablished: nextBaselineEstablished,
          isBaselineRun,
          fragmentCount: fragments.length,
          changeCount: changes.length,
          insertedCount: ingestStats.insertedCount,
          deduplicatedCount: ingestStats.deduplicatedCount,
          evictedCount: ingestStats.evictedCount,
          error: null,
          syncedAt: nowIso,
        }
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : String(error)
        const message = scrubSecretsFromText(rawMessage, secretValues)
        const consecutiveFailures = prevState.consecutiveFailures + 1
        const nextRetryAt = this.computeNextRetryAt(consecutiveFailures, nowDate)
        const health: SensorRuntimeHealth =
          error instanceof SensorReadOnlyViolationError || consecutiveFailures >= ERROR_HEALTH_FAILURE_THRESHOLD
            ? 'error'
            : 'backoff'

        // M8: Update liveHealth BEFORE persisting state so a state write failure never leaves health stuck at 'running'.
        this.liveHealth.set(sensorId, health)
        try {
          await this.updateSensorState(sensorId, (current) => ({
            ...current,
            consecutiveFailures: current.consecutiveFailures + 1,
            nextRetryAt,
            lastSyncAt: nowIso,
            lastError: message,
            updatedAt: nowIso,
          }))
        } catch {
          // Guarded so liveHealth & return value stay consistent even if state persistence fails.
        }

        return {
          sensorId,
          ok: false,
          skipped: false,
          baselineEstablished: prevState.baselineEstablished,
          isBaselineRun: false,
          fragmentCount: 0,
          changeCount: 0,
          insertedCount: 0,
          deduplicatedCount: 0,
          evictedCount: 0,
          error: message,
          syncedAt: nowIso,
        }
      }
    } finally {
      runFinished = true
      releasePullLockIfReady()
      finishRun()
    }
  }

  private async stopPushSensorUnlocked(sensorId: SourceId): Promise<void> {
    const handle = this.activePushHandles.get(sensorId)
    if (!handle) return
    this.activePushHandles.delete(sensorId)
    handle.stopped = true
    handle.abortController.abort()
    try {
      await runWithTimeout(
        () => handle.stop(),
        this.defaultPushStopTimeoutMs,
        `Sensor "${sensorId}" push stop`,
      )
    } catch {
      // Isolate stop timeouts/errors so teardown never leaks or blocks shutdown.
    }
    const cfg = await this.getRawConfig(sensorId).catch(() => null)
    this.liveHealth.set(sensorId, cfg?.enabled ? 'idle' : 'disabled')
  }

  private async startPushSensorUnlocked(sensorId: SourceId): Promise<boolean> {
    this.startingPushSensors.add(sensorId)
    try {
      const plugin = this.plugins.get(sensorId)
      if (!plugin) {
        throw new NotFoundError({ message: `Sensor "${sensorId}" is not registered.` })
      }
      if (plugin.mode !== 'push' || !plugin.start) {
        return false
      }

      await this.stopPushSensorUnlocked(sensorId)

      const nowDate = this.now()
      const nowIso = nowDate.toISOString()
      const cfg = await this.getRawConfig(sensorId)

      if (!cfg.enabled) {
        this.liveHealth.set(sensorId, 'disabled')
        return false
      }

      const effectiveConnectorId = cfg.connectorId ?? plugin.connectorId ?? null
      const secretValues = await this.collectSecretValuesForScrubbing(plugin, cfg, effectiveConnectorId)
      const bound = await this.resolveBoundConnectorClient(effectiveConnectorId)
      if (!bound.ok) {
        const scrubbedError = scrubSecretsFromText(bound.error, secretValues)
        this.liveHealth.set(sensorId, 'error')
        await this.updateSensorState(sensorId, (current) => {
          const failures = current.consecutiveFailures + 1
          return {
            ...current,
            consecutiveFailures: failures,
            nextRetryAt: this.computeNextRetryAt(failures, nowDate),
            lastSyncAt: nowIso,
            lastError: scrubbedError,
            updatedAt: nowIso,
          }
        })
        return false
      }

    const abortController = new AbortController()
    const handle: ActivePushHandle = {
      stop: async () => {},
      abortController,
      stopped: false,
    }

    const emit = async (
      rawEvent: SensorEvent,
      explicitFragments?: readonly SensorFragmentInput[],
    ): Promise<void> => {
      if (handle.stopped || abortController.signal.aborted) return
      const emitNow = this.now().toISOString()
      const decodedEvent = decodeSensorEvent(rawEvent)
      if (Option.isNone(decodedEvent)) {
        await this.updateSensorState(sensorId, (current) => {
          if (handle.stopped || abortController.signal.aborted) return null
          return {
            ...current,
            lastError: `Push sensor "${sensorId}" emitted an invalid SensorEvent payload.`,
            updatedAt: emitNow,
          }
        })
        return
      }

      // I7: Validate explicit fragments before ingestion.
      let validatedFragments: readonly SensorFragmentInput[] | undefined
      if (explicitFragments !== undefined) {
        const decodedFragments = decodeSensorFragments(explicitFragments)
        if (Option.isNone(decodedFragments)) {
          await this.updateSensorState(sensorId, (current) => {
            if (handle.stopped || abortController.signal.aborted) return null
            return {
              ...current,
              lastError: `Push sensor "${sensorId}" emitted invalid explicit fragments.`,
              updatedAt: emitNow,
            }
          })
          return
        }
        validatedFragments = decodedFragments.value
      }

      const event = decodedEvent.value
      const defaultSource = effectiveConnectorId ?? sensorId
      const fragments = normalizeFragments(defaultSource, [event], validatedFragments, bound.client?.bindingId)
      const changes = [eventToConnectorChange(event)]

      if (handle.stopped || abortController.signal.aborted) return

      try {
        let insertedCount = fragments.length
        if (this.onIngest) {
          const maybeStats = await this.onIngest({
            sensorId,
            connectorId: effectiveConnectorId,
            mode: 'push',
            baselineEstablished: true,
            isBaselineRun: false,
            fragments,
            changes,
            receivedAt: emitNow,
          })
          if (maybeStats) {
            insertedCount = maybeStats.insertedCount
          }
        }
        // I4: Re-check stopped flag inside serialized state lock so stop races cannot write post-stop state.
        await this.updateSensorState(sensorId, (current) => {
          if (handle.stopped || abortController.signal.aborted) return null
          this.liveHealth.set(sensorId, 'listening')
          return {
            ...current,
            baselineEstablished: true,
            consecutiveFailures: 0,
            nextRetryAt: null,
            lastSyncAt: emitNow,
            lastSuccessAt: emitNow,
            lastError: null,
            eventCount: current.eventCount + 1,
            ingestedCount: current.ingestedCount + insertedCount,
            updatedAt: emitNow,
          }
        })
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : String(error)
        const message = scrubSecretsFromText(rawMessage, secretValues)
        await this.updateSensorState(sensorId, (current) => {
          if (handle.stopped || abortController.signal.aborted) return null
          return {
            ...current,
            lastSyncAt: emitNow,
            lastError: message,
            updatedAt: emitNow,
          }
        })
      }
    }

    const reportError = async (rawError: unknown): Promise<void> => {
      if (handle.stopped || abortController.signal.aborted) return
      const errNowDate = this.now()
      const errNowIso = errNowDate.toISOString()
      const rawMessage = rawError instanceof Error ? rawError.message : String(rawError)
      const message = scrubSecretsFromText(rawMessage.trim() || 'Push sensor runtime error.', secretValues)
      console.warn(`[Sensor:${sensorId}] Push watcher error: ${message}`)
      await this.updateSensorState(sensorId, (current) => {
        if (handle.stopped || abortController.signal.aborted) return null
        const failures = current.consecutiveFailures + 1
        this.liveHealth.set(sensorId, 'error')
        return {
          ...current,
          consecutiveFailures: failures,
          nextRetryAt: this.computeNextRetryAt(failures, errNowDate),
          lastSyncAt: errNowIso,
          lastError: message,
          updatedAt: errNowIso,
        }
      })
    }

    let startTimedOut = false
    let startTimer: ReturnType<typeof setTimeout> | undefined

    try {
      const startPromise = Promise.resolve().then(() =>
        plugin.start!({
          sensorId,
          config: cfg.config,
          connector: bound.client,
          signal: abortController.signal,
          emit,
          reportError,
        }),
      )

      const cleanup = await Promise.race([
        startPromise,
        new Promise<never>((_resolve, reject) => {
          startTimer = setTimeout(() => {
            startTimedOut = true
            handle.stopped = true
            abortController.abort()
            // I2: If timed-out start() eventually resolves with a cleanup function, invoke it immediately.
            startPromise.then(
              (lateCleanup) => {
                if (typeof lateCleanup === 'function') {
                  void runWithTimeout(
                    () => Promise.resolve(lateCleanup()),
                    this.defaultPushStopTimeoutMs,
                    `Sensor "${sensorId}" late push cleanup`,
                  ).catch(() => {})
                }
              },
              () => {},
            )
            reject(new Error(`Sensor "${sensorId}" push start timed out after ${this.defaultPushStartTimeoutMs}ms`))
          }, this.defaultPushStartTimeoutMs)
        }),
      ])

      let cleanupCalled = false
      handle.stop = async () => {
        if (cleanupCalled) return
        cleanupCalled = true
        handle.stopped = true
        abortController.abort()
        if (typeof cleanup === 'function') {
          await cleanup()
        }
      }

      this.activePushHandles.set(sensorId, handle)
      this.liveHealth.set(sensorId, 'listening')

      // I4: Update against latest state so any emit() called during start() is preserved.
      await this.updateSensorState(sensorId, (current) => ({
        ...current,
        baselineEstablished: true,
        consecutiveFailures: 0,
        nextRetryAt: null,
        lastError: null,
        updatedAt: nowIso,
      }))
      return true
    } catch (error) {
      if (!startTimedOut) {
        handle.stopped = true
        abortController.abort()
      }
      const rawMessage = error instanceof Error ? error.message : String(error)
      const message = scrubSecretsFromText(rawMessage, secretValues)
      const updatedState = await this.updateSensorState(sensorId, (current) => {
        const failures = current.consecutiveFailures + 1
        return {
          ...current,
          consecutiveFailures: failures,
          nextRetryAt: this.computeNextRetryAt(failures, nowDate),
          lastSyncAt: nowIso,
          lastError: message,
          updatedAt: nowIso,
        }
      })
      const health: SensorRuntimeHealth =
        updatedState.consecutiveFailures >= ERROR_HEALTH_FAILURE_THRESHOLD ? 'error' : 'backoff'
      this.liveHealth.set(sensorId, health)
      return false
    } finally {
      if (startTimer !== undefined) clearTimeout(startTimer)
    }
    } finally {
      this.startingPushSensors.delete(sensorId)
    }
  }

  async startPushSensor(sensorId: SourceId): Promise<boolean> {
    return this.withLifecycleLock(sensorId, () => this.startPushSensorUnlocked(sensorId))
  }

  async stopPushSensor(sensorId: SourceId): Promise<void> {
    return this.withLifecycleLock(sensorId, () => this.stopPushSensorUnlocked(sensorId))
  }

  async startPushSensors(): Promise<readonly SourceId[]> {
    const pushIds = [...this.plugins.values()]
      .filter((plugin) => plugin.mode === 'push')
      .map((plugin) => plugin.id)

    const outcomes = await Promise.allSettled(
      pushIds.map(async (id) => ({ id, ok: await this.startPushSensor(id) })),
    )
    const started: SourceId[] = []
    for (const outcome of outcomes) {
      if (outcome.status === 'fulfilled' && outcome.value.ok) {
        started.push(outcome.value.id)
      }
    }
    return started
  }

  async stopPushSensors(): Promise<void> {
    const ids = [...this.activePushHandles.keys()]
    await Promise.allSettled(ids.map((id) => this.stopPushSensor(id)))
  }

  async restartSensor(sensorId: SourceId): Promise<boolean> {
    const plugin = this.plugins.get(sensorId)
    if (!plugin) {
      throw new NotFoundError({ message: `Sensor "${sensorId}" is not registered.` })
    }
    if (plugin.mode === 'push') {
      return this.withLifecycleLock(sensorId, async () => {
        await this.stopPushSensorUnlocked(sensorId)
        return await this.startPushSensorUnlocked(sensorId)
      })
    }
    return true
  }

  /**
   * I8: Checks all enabled pull and agent-patrol sensors against `intervalSec`, `lastSyncAt`,
   * and `nextRetryAt` backoff, executing all due sensors concurrently.
   */
  async runDuePullSensors(): Promise<readonly SensorRunResult[]> {
    const nowMs = this.now().getTime()
    const dueIds: SourceId[] = []

    for (const plugin of this.plugins.values()) {
      if (plugin.mode !== 'pull' && plugin.mode !== 'agent-patrol') continue
      if (this.runningPulls.has(plugin.id)) continue
      const cfg = await this.getRawConfig(plugin.id).catch(() => null)
      if (!cfg || !cfg.enabled) continue

      const state = await readSensorState(this.directory, plugin.id)
      if (state.nextRetryAt) {
        const retryMs = Date.parse(state.nextRetryAt)
        if (!Number.isNaN(retryMs) && nowMs < retryMs) continue
      }

      const defaultInterval = plugin.mode === 'agent-patrol' ? 1800 : 300
      const intervalSec = cfg.intervalSec ?? plugin.defaultIntervalSec ?? defaultInterval
      if (state.lastSyncAt) {
        const lastMs = Date.parse(state.lastSyncAt)
        if (!Number.isNaN(lastMs) && nowMs - lastMs < intervalSec * 1000) continue
      }

      dueIds.push(plugin.id)
    }

    const settled = await Promise.allSettled(dueIds.map((id) => this.runSensor(id)))
    const results: SensorRunResult[] = []
    for (const item of settled) {
      if (item.status === 'fulfilled') results.push(item.value)
    }
    return results
  }

  /**
   * R3-I1: Lock-protected per-sensor push retry helper.
   * Deduplicates overlapping scheduler ticks / concurrent retry calls synchronously before
   * awaiting the lifecycle lock, and re-validates active handles, enabled state, and backoff
   * inside the lock so healthy listeners are never torn down and backoff is never bypassed.
   */
  private async retryPushSensorIfDue(sensorId: SourceId): Promise<boolean> {
    if (
      this.activePushHandles.has(sensorId)
      || this.startingPushSensors.has(sensorId)
      || this.pendingPushRetries.has(sensorId)
    ) {
      return false
    }
    this.pendingPushRetries.add(sensorId)
    try {
      return await this.withLifecycleLock(sensorId, async () => {
        const plugin = this.plugins.get(sensorId)
        if (!plugin || plugin.mode !== 'push' || !plugin.start) return false
        if (this.activePushHandles.has(sensorId)) return false

        const cfg = await this.getRawConfig(sensorId).catch(() => null)
        if (!cfg || !cfg.enabled) return false

        const state = await readSensorState(this.directory, sensorId)
        if (!state.nextRetryAt) return false
        const retryMs = Date.parse(state.nextRetryAt)
        if (Number.isNaN(retryMs) || this.now().getTime() < retryMs) return false

        return await this.startPushSensorUnlocked(sensorId)
      })
    } finally {
      this.pendingPushRetries.delete(sensorId)
    }
  }

  /**
   * R2-I2 + R3-I1: Checks all enabled push sensors that are not currently listening or starting
   * and whose `nextRetryAt` backoff window has elapsed, retrying startup concurrently without
   * stacking retries across overlapping ticks.
   */
  async runDuePushSensorRetries(): Promise<readonly SourceId[]> {
    const nowMs = this.now().getTime()
    const dueIds: SourceId[] = []

    for (const plugin of this.plugins.values()) {
      if (plugin.mode !== 'push') continue
      if (
        this.activePushHandles.has(plugin.id)
        || this.startingPushSensors.has(plugin.id)
        || this.pendingPushRetries.has(plugin.id)
      ) {
        continue
      }
      const cfg = await this.getRawConfig(plugin.id).catch(() => null)
      if (!cfg || !cfg.enabled) continue

      const state = await readSensorState(this.directory, plugin.id)
      if (!state.nextRetryAt) continue
      const retryMs = Date.parse(state.nextRetryAt)
      if (Number.isNaN(retryMs) || nowMs < retryMs) continue

      dueIds.push(plugin.id)
    }

    const settled = await Promise.allSettled(
      dueIds.map(async (id) => ({ id, ok: await this.retryPushSensorIfDue(id) })),
    )
    const restarted: SourceId[] = []
    for (const item of settled) {
      if (item.status === 'fulfilled' && item.value.ok) {
        restarted.push(item.value.id)
      }
    }
    return restarted
  }

  /**
   * Unified scheduler tick executing due pull sensors and due push-sensor backoff retries.
   */
  async runDueSensors(): Promise<{
    readonly pullResults: readonly SensorRunResult[]
    readonly retriedPushSensors: readonly SourceId[]
  }> {
    const [pullResults, retriedPushSensors] = await Promise.all([
      this.runDuePullSensors(),
      this.runDuePushSensorRetries(),
    ])
    return { pullResults, retriedPushSensors }
  }

  startScheduler(tickIntervalMs = 10_000): void {
    this.stopScheduler()
    const safeTickMs = Math.max(50, tickIntervalMs)
    const timer = setInterval(() => {
      void this.runDueSensors().catch(() => {})
    }, safeTickMs)
    timer.unref()
    this.schedulerTimer = timer
  }

  stopScheduler(): void {
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer)
      this.schedulerTimer = null
    }
  }

  async buildPatrolPrompt(
    sensorId: SourceId,
    options: BuildPatrolPromptOptions = {},
  ): Promise<SensorPatrolPlan> {
    const plugin = this.plugins.get(sensorId)
    if (!plugin) {
      throw new NotFoundError({ message: `Sensor "${sensorId}" is not registered.` })
    }
    if (plugin.mode !== 'agent-patrol' || !plugin.patrolPrompt) {
      throw new ValidationError({
        message: `Sensor "${sensorId}" is mode "${plugin.mode}" and does not provide an agent-patrol prompt.`,
      })
    }
    const cfg = await this.getRawConfig(sensorId)
    // M7: Require enabled unless force=true.
    if (!cfg.enabled && !options.force) {
      throw new ValidationError({
        message: `Agent-patrol sensor "${sensorId}" is disabled.`,
      })
    }
    const effectiveConnectorId = cfg.connectorId ?? plugin.connectorId ?? null
    let readOnlyToolNames: readonly string[] = []
    if (effectiveConnectorId) {
      const bound = await this.resolveBoundConnectorClient(effectiveConnectorId)
      if (!bound.ok) {
        throw new ValidationError({ message: bound.error })
      }
      readOnlyToolNames = bound.client?.readOnlyToolNames ?? []
    }
    const state = await readSensorState(this.directory, sensorId)
    const rawPrompt = plugin.patrolPrompt({
      sensorId,
      config: cfg.config,
      connectorId: effectiveConnectorId,
      readOnlyToolNames,
      cursor: state.cursor,
    }).trim()
    if (!rawPrompt) {
      throw new ValidationError({ message: `Agent-patrol sensor "${sensorId}" produced an empty prompt.` })
    }
    // M7: Explicitly enforce read-only execution guardrail in the returned patrol prompt.
    const toolClause =
      readOnlyToolNames.length > 0
        ? `Allowed read-only tools: ${readOnlyToolNames.join(', ')}.`
        : 'Do not invoke any mutating or write tools.'
    const prompt = `${rawPrompt}\n\n[Read-Only Guardrail] Strictly read-only patrol: never perform write, create, update, or delete actions. ${toolClause}`
    return {
      sensorId,
      connectorId: effectiveConnectorId,
      intervalSec: cfg.intervalSec ?? plugin.defaultIntervalSec ?? 1800,
      readOnlyToolNames,
      prompt,
    }
  }

  async getStatus(sensorId: SourceId): Promise<SensorStatusSnapshot> {
    const plugin = this.plugins.get(sensorId)
    if (!plugin) {
      throw new NotFoundError({ message: `Sensor "${sensorId}" is not registered.` })
    }
    const rawCfg = await this.getRawConfig(sensorId)
    const state = await readSensorState(this.directory, sensorId)
    let health: SensorRuntimeHealth
    if (!rawCfg.enabled) {
      health = 'disabled'
    } else if (this.runningPulls.has(sensorId) && !this.timedOutPulls.has(sensorId)) {
      health = 'running'
    } else if (this.activePushHandles.has(sensorId)) {
      health = this.liveHealth.get(sensorId) === 'error' ? 'error' : 'listening'
    } else if (this.liveHealth.has(sensorId) && this.liveHealth.get(sensorId) !== 'disabled') {
      health = this.liveHealth.get(sensorId)!
    } else if (state.consecutiveFailures >= ERROR_HEALTH_FAILURE_THRESHOLD) {
      health = 'error'
    } else if (state.consecutiveFailures > 0 && state.nextRetryAt) {
      health = 'backoff'
    } else {
      health = 'idle'
    }

    return {
      descriptor: toSensorDescriptor(plugin),
      config: redactSensorConfig(rawCfg, plugin.configSchema),
      health,
      lastSyncAt: state.lastSyncAt,
      lastSuccessAt: state.lastSuccessAt,
      lastError: state.lastError,
      consecutiveFailures: state.consecutiveFailures,
      nextRetryAt: state.nextRetryAt,
      baselineEstablished: state.baselineEstablished,
      eventCount: state.eventCount,
    }
  }

  async listStatuses(): Promise<readonly SensorStatusSnapshot[]> {
    const ids = [...this.plugins.keys()]
    return await Promise.all(
      ids.map(async (id) => {
        try {
          return await this.getStatus(id)
        } catch (error) {
          const plugin = this.plugins.get(id)!
          const state = await readSensorState(this.directory, id).catch(() => defaultSensorState(id))
          const errorMessage = error instanceof Error ? error.message : String(error)
          const secretKeys = secretKeysFromSchema(plugin.configSchema)
          const fallbackConfig = redactSensorConfig(
            {
              id: plugin.id,
              enabled: false,
              connectorId: plugin.connectorId ?? null,
              intervalSec: plugin.defaultIntervalSec ?? null,
              config: defaultSensorConfigFromSchema(plugin.configSchema),
              secretKeys,
              updatedAt: null,
            },
            plugin.configSchema,
          )
          return {
            descriptor: toSensorDescriptor(plugin),
            config: fallbackConfig,
            health: 'error',
            lastSyncAt: state.lastSyncAt,
            lastSuccessAt: state.lastSuccessAt,
            lastError: errorMessage,
            consecutiveFailures: state.consecutiveFailures,
            nextRetryAt: state.nextRetryAt,
            baselineEstablished: state.baselineEstablished,
            eventCount: state.eventCount,
          } satisfies SensorStatusSnapshot
        }
      }),
    )
  }
}
