import { rm } from '../../platform/fenced-files.js'
import { NotFoundError, SourceId, ValidationError, type ConfigFieldSchema, type JsonValue, type SensorDescriptor, type SensorEvent, type SensorFragmentInput, type SensorInstanceConfig, type SensorMode, type SensorPollResult, type SensorRuntimeHealth, type SensorStatusSnapshot } from '@damiao/contracts'
import { Option, Schema } from 'effect'
import type { AgentPatrolExecutor } from './agent-patrol.js'
import type { ConnectorChange, NewAmbientFragmentInput } from './domain.js'
import type { ConnectorReadOnlyClient, ConnectorRegistry } from './registry.js'
import { buildPatrolPrompt } from './sensor-patrol.js'
import { makePullRunner } from './sensor-pull.js'
import { makePushRunner } from './sensor-push.js'
import { ERROR_HEALTH_FAILURE_THRESHOLD, collectSecretValuesForScrubbing, resolveBoundConnectorClient, type SensorRunContext } from './sensor-run-context.js'
import { decodeMaxFragments, defaultSensorConfigFromSchema, defaultSensorState, readSensorConfigFile, readSensorState, redactSensorConfig, sensorStateFilePath, withSensorConfigLock, writeSensorConfigFile, writeSensorState, type SensorPersistedState } from './sensor-storage.js'
import { createKeyedAsyncLock, mergeSecretValue, runWithTimeout, secretKeysFromSchema } from './store-utils.js'
import type { VerifiedObservation, VerifyTarget } from './verification.js'

export { DEFAULT_SENSOR_MAX_FRAGMENTS, readSensorConfigFile, readSensorState, redactSensorConfig, sensorStateFilePath, sensorsConfigFilePath, withSensorConfigLock, writeSensorConfigFile, writeSensorState } from './sensor-storage.js'
export type { SensorConfigFile, SensorPersistedState } from './sensor-storage.js'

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

const decodeSourceId = Schema.decodeUnknownOption(SourceId)

const DEFAULT_POLL_TIMEOUT_MS = 30_000
const DEFAULT_PATROL_TIMEOUT_MS = 90_000
const DEFAULT_PUSH_START_TIMEOUT_MS = 15_000
const DEFAULT_PUSH_STOP_TIMEOUT_MS = 5_000
const DEFAULT_BASE_BACKOFF_MS = 30_000
const DEFAULT_MAX_BACKOFF_MS = 3_600_000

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

/** Coordinates registration, scheduling, and status for pull, push, and agent-patrol sensors. */
export class SensorRuntime {
  private readonly directory: string
  private readonly connectorRegistry: ConnectorRegistry | undefined
  private runAgentPatrol: AgentPatrolExecutor | undefined
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly now: () => Date
  private readonly plugins = new Map<SourceId, SensorPlugin>()
  private readonly revisions = new Map<SourceId, number>()
  private readonly liveHealth = new Map<SourceId, SensorRuntimeHealth>()
  private readonly baselineCache = new Map<SourceId, boolean>()
  private readonly withStateLock = createKeyedAsyncLock()
  private readonly runContext: SensorRunContext
  private readonly pullRunner: ReturnType<typeof makePullRunner>
  private readonly pushRunner: ReturnType<typeof makePushRunner>
  private schedulerTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: SensorRuntimeOptions) {
    this.directory = options.directory
    this.connectorRegistry = options.connectorRegistry
    const onIngest = options.onIngest
    this.runAgentPatrol = options.runAgentPatrol
    this.baseBackoffMs = Math.max(10, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS)
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS)
    this.now = options.now ?? (() => new Date())
    this.runContext = {
      directory: this.directory,
      now: () => this.now(),
      getPlugin: (id) => this.plugins.get(id),
      getRawConfig: (id) => this.getRawConfig(id),
      collectSecretValuesForScrubbing: (plugin, config, id) => collectSecretValuesForScrubbing(this.connectorRegistry, plugin, config, id),
      resolveBoundConnectorClient: (id) => resolveBoundConnectorClient(this.connectorRegistry, id),
      updateSensorState: (id, update) => this.updateSensorState(id, update),
      computeNextRetryAt: (failures, now) => this.computeNextRetryAt(failures, now),
      onIngest: onIngest && onIngest.bind(this),
      liveHealth: this.liveHealth,
    }
    this.pullRunner = makePullRunner(
      this.runContext,
      this.baselineCache,
      () => this.runAgentPatrol,
      Math.max(10, options.defaultPollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS),
      Math.max(10, options.defaultPatrolTimeoutMs ?? DEFAULT_PATROL_TIMEOUT_MS),
    )
    this.pushRunner = makePushRunner(
      this.runContext,
      Math.max(10, options.defaultPushStartTimeoutMs ?? DEFAULT_PUSH_START_TIMEOUT_MS),
      Math.max(10, options.defaultPushStopTimeoutMs ?? DEFAULT_PUSH_STOP_TIMEOUT_MS),
    )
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
    return this.pushRunner.withLifecycleLock(sensorId, async () => {
      await this.pushRunner.stopPushSensorUnlocked(sensorId)
      this.liveHealth.delete(sensorId)
      this.baselineCache.delete(sensorId)
      return this.plugins.delete(sensorId)
    })
  }

  async remove(sensorId: SourceId): Promise<void> {
    await this.unregister(sensorId)
    await this.pullRunner.waitForRun(sensorId)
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

  async enabledCount() {
    const file = await readSensorConfigFile(this.directory)
    let count = 0
    for (const id of this.plugins.keys()) {
      if (file.invalidRawSensors && id in file.invalidRawSensors) {
        throw new ValidationError({ message: `Stored configuration for sensor "${id}" is invalid.` })
      }
      if (file.sensors[id]?.enabled) count++
    }
    return count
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
      } else if (this.pushRunner.isListening(parsedId.value)) {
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

  runSensor(sensorId: SourceId, options: RunSensorOptions = {}): Promise<SensorRunResult> {
    return this.pullRunner.runSensor(sensorId, options)
  }

  async startPushSensor(sensorId: SourceId): Promise<boolean> {
    return this.pushRunner.withLifecycleLock(sensorId, () => this.pushRunner.startPushSensorUnlocked(sensorId))
  }

  async stopPushSensor(sensorId: SourceId): Promise<void> {
    return this.pushRunner.withLifecycleLock(sensorId, () => this.pushRunner.stopPushSensorUnlocked(sensorId))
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
    const ids = [...this.pushRunner.listeningIds()]
    await Promise.allSettled(ids.map((id) => this.stopPushSensor(id)))
  }

  async restartSensor(sensorId: SourceId): Promise<boolean> {
    const plugin = this.plugins.get(sensorId)
    if (!plugin) {
      throw new NotFoundError({ message: `Sensor "${sensorId}" is not registered.` })
    }
    if (plugin.mode === 'push') {
      return this.pushRunner.withLifecycleLock(sensorId, async () => {
        await this.pushRunner.stopPushSensorUnlocked(sensorId)
        return await this.pushRunner.startPushSensorUnlocked(sensorId)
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
      if (this.pullRunner.isInFlight(plugin.id)) continue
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
   * R2-I2 + R3-I1: Checks all enabled push sensors that are not currently listening or starting
   * and whose `nextRetryAt` backoff window has elapsed, retrying startup concurrently without
   * stacking retries across overlapping ticks.
   */
  async runDuePushSensorRetries(): Promise<readonly SourceId[]> {
    const nowMs = this.now().getTime()
    const dueIds: SourceId[] = []

    for (const plugin of this.plugins.values()) {
      if (plugin.mode !== 'push') continue
      if (this.pushRunner.isActiveOrPending(plugin.id)) {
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
      dueIds.map(async (id) => ({ id, ok: await this.pushRunner.retryPushSensorIfDue(id) })),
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

  buildPatrolPrompt(sensorId: SourceId, options: BuildPatrolPromptOptions = {}): Promise<SensorPatrolPlan> {
    return buildPatrolPrompt(this.runContext, sensorId, options)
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
    } else if (this.pullRunner.isRunning(sensorId)) {
      health = 'running'
    } else if (this.pushRunner.isListening(sensorId)) {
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
