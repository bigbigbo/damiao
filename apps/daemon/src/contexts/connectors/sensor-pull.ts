import { NotFoundError, ValidationError, type JsonValue, type SensorEvent, type SensorFragmentInput, type SensorRuntimeHealth, type SourceId } from '@damiao/contracts'
import { Option } from 'effect'
import type { AgentPatrolExecutionResult, AgentPatrolExecutor } from './agent-patrol.js'
import { SensorReadOnlyViolationError } from './connector-tools.js'
import { decodeSensorPollResult, eventToConnectorChange, normalizeFragments } from './sensor-ingest.js'
import { normalizePatrolResult, startAgentPatrol } from './sensor-patrol.js'
import { ERROR_HEALTH_FAILURE_THRESHOLD, type SensorRunContext } from './sensor-run-context.js'
import type { RunSensorOptions, SensorIngestStats, SensorRunResult } from './sensor-runtime.js'
import { readSensorState } from './sensor-storage.js'
import { scrubSecretsFromText } from './store-utils.js'

export function makePullRunner(
  ctx: SensorRunContext,
  baselineCache: Map<SourceId, boolean>,
  getPatrolExecutor: () => AgentPatrolExecutor | undefined,
  defaultPollTimeoutMs: number,
  defaultPatrolTimeoutMs: number,
) {
  const runningPulls = new Map<SourceId, Promise<void>>()
  const timedOutPulls = new Set<SourceId>()

  async function runSensor(sensorId: SourceId, options: RunSensorOptions = {}): Promise<SensorRunResult> {
    const plugin = ctx.getPlugin(sensorId)
    if (!plugin) {
      throw new NotFoundError({ message: `Sensor "${sensorId}" is not registered.` })
    }
    const isPull = plugin.mode === 'pull' && typeof plugin.poll === 'function'
    const isAgentPatrol = plugin.mode === 'agent-patrol' && typeof plugin.patrolPrompt === 'function'
    if (!isPull && !isAgentPatrol) {
      throw new ValidationError({ message: `Sensor "${sensorId}" is mode "${plugin.mode}" and cannot be polled.` })
    }

    const nowDate = ctx.now()
    const nowIso = nowDate.toISOString()

    // B2: Check and acquire in-flight lock synchronously BEFORE any await.
    if (runningPulls.has(sensorId)) {
      return {
        sensorId,
        ok: false,
        skipped: true,
        reason: 'already_running',
        baselineEstablished: baselineCache.get(sensorId) ?? false,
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
    runningPulls.set(sensorId, runCompletion)
    let pollSettled = true
    let runFinished = false
    const releasePullLockIfReady = () => {
      if (pollSettled && runFinished) {
        runningPulls.delete(sensorId)
      }
    }

    try {
      const cfg = await ctx.getRawConfig(sensorId)
      const prevState = await readSensorState(ctx.directory, sensorId)
      baselineCache.set(sensorId, prevState.baselineEstablished)

      if (!cfg.enabled && !options.force) {
        ctx.liveHealth.set(sensorId, 'disabled')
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
      const secretValues = await ctx.collectSecretValuesForScrubbing(plugin, cfg, effectiveConnectorId)
      const bound = await ctx.resolveBoundConnectorClient(effectiveConnectorId)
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

      ctx.liveHealth.set(sensorId, 'running')
      const defaultTimeout = isAgentPatrol ? defaultPatrolTimeoutMs : defaultPollTimeoutMs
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
              timedOutPulls.delete(sensorId)
              releasePullLockIfReady()
            })

          let timer: ReturnType<typeof setTimeout> | undefined
          let rawResult: unknown
          try {
            rawResult = await Promise.race([
              pollPromise,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                  timedOutPulls.add(sensorId)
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
          const executor = getPatrolExecutor()
          if (!executor) {
            throw new ValidationError({
              message: `Agent-patrol executor is not configured for sensor "${sensorId}".`,
            })
          }

          const { patrolPromise, previousSummary } = startAgentPatrol(
            executor, sensorId, plugin, cfg, prevState, effectiveConnectorId, bound.client, controller,
          )

          pollSettled = false
          void patrolPromise
            .catch(() => {})
            .finally(() => {
              pollSettled = true
              timedOutPulls.delete(sensorId)
              releasePullLockIfReady()
            })

          let timer: ReturnType<typeof setTimeout> | undefined
          let patrolResult: AgentPatrolExecutionResult
          try {
            patrolResult = await Promise.race([
              patrolPromise,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                  timedOutPulls.add(sensorId)
                  controller.abort()
                  reject(new Error(`Sensor "${sensorId}" agent-patrol timed out after ${timeoutMs}ms`))
                }, timeoutMs)
              }),
            ])
          } finally {
            if (timer !== undefined) clearTimeout(timer)
          }

          const normalized = normalizePatrolResult(patrolResult, sensorId, plugin, prevState, previousSummary, nowIso)
          nextCursor = normalized.nextCursor
          events = normalized.events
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
        if (ctx.onIngest && (fragments.length > 0 || changes.length > 0)) {
          const maybeStats = await ctx.onIngest({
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

        await ctx.updateSensorState(sensorId, (current) => ({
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
        ctx.liveHealth.set(sensorId, 'idle')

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
        const nextRetryAt = ctx.computeNextRetryAt(consecutiveFailures, nowDate)
        const health: SensorRuntimeHealth =
          error instanceof SensorReadOnlyViolationError || consecutiveFailures >= ERROR_HEALTH_FAILURE_THRESHOLD
            ? 'error'
            : 'backoff'

        // M8: Update liveHealth BEFORE persisting state so a state write failure never leaves health stuck at 'running'.
        ctx.liveHealth.set(sensorId, health)
        try {
          await ctx.updateSensorState(sensorId, (current) => ({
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

  return {
    runSensor,
    waitForRun: (id: SourceId) => runningPulls.get(id),
    isInFlight: (id: SourceId) => runningPulls.has(id),
    isRunning: (id: SourceId) => runningPulls.has(id) && !timedOutPulls.has(id),
  }
}
