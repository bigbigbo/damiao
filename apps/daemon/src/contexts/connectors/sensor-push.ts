import { NotFoundError, type SensorEvent, type SensorFragmentInput, type SensorRuntimeHealth, type SourceId } from '@damiao/contracts'
import { Option } from 'effect'
import { decodeSensorEvent, decodeSensorFragments, eventToConnectorChange, normalizeFragments } from './sensor-ingest.js'
import { ERROR_HEALTH_FAILURE_THRESHOLD, type SensorRunContext } from './sensor-run-context.js'
import { readSensorState } from './sensor-storage.js'
import { createKeyedAsyncLock, runWithTimeout, scrubSecretsFromText } from './store-utils.js'

interface ActivePushHandle {
  stop: () => Promise<void>
  readonly abortController: AbortController
  stopped: boolean
}

export function makePushRunner(
  ctx: SensorRunContext,
  defaultPushStartTimeoutMs: number,
  defaultPushStopTimeoutMs: number,
) {
  const activePushHandles = new Map<SourceId, ActivePushHandle>()
  const startingPushSensors = new Set<SourceId>()
  const pendingPushRetries = new Set<SourceId>()
  const withLifecycleLock = createKeyedAsyncLock()

  async function stopPushSensorUnlocked(sensorId: SourceId): Promise<void> {
    const handle = activePushHandles.get(sensorId)
    if (!handle) return
    activePushHandles.delete(sensorId)
    handle.stopped = true
    handle.abortController.abort()
    try {
      await runWithTimeout(
        () => handle.stop(),
        defaultPushStopTimeoutMs,
        `Sensor "${sensorId}" push stop`,
      )
    } catch {
      // Isolate stop timeouts/errors so teardown never leaks or blocks shutdown.
    }
    const cfg = await ctx.getRawConfig(sensorId).catch(() => null)
    ctx.liveHealth.set(sensorId, cfg?.enabled ? 'idle' : 'disabled')
  }

  async function startPushSensorUnlocked(sensorId: SourceId): Promise<boolean> {
    startingPushSensors.add(sensorId)
    try {
      const plugin = ctx.getPlugin(sensorId)
      if (!plugin) {
        throw new NotFoundError({ message: `Sensor "${sensorId}" is not registered.` })
      }
      if (plugin.mode !== 'push' || !plugin.start) {
        return false
      }

      await stopPushSensorUnlocked(sensorId)

      const nowDate = ctx.now()
      const nowIso = nowDate.toISOString()
      const cfg = await ctx.getRawConfig(sensorId)

      if (!cfg.enabled) {
        ctx.liveHealth.set(sensorId, 'disabled')
        return false
      }

      const effectiveConnectorId = cfg.connectorId ?? plugin.connectorId ?? null
      const secretValues = await ctx.collectSecretValuesForScrubbing(plugin, cfg, effectiveConnectorId)
      const bound = await ctx.resolveBoundConnectorClient(effectiveConnectorId)
      if (!bound.ok) {
        const scrubbedError = scrubSecretsFromText(bound.error, secretValues)
        ctx.liveHealth.set(sensorId, 'error')
        await ctx.updateSensorState(sensorId, (current) => {
          const failures = current.consecutiveFailures + 1
          return {
            ...current,
            consecutiveFailures: failures,
            nextRetryAt: ctx.computeNextRetryAt(failures, nowDate),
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
        const emitNow = ctx.now().toISOString()
        const decodedEvent = decodeSensorEvent(rawEvent)
        if (Option.isNone(decodedEvent)) {
          await ctx.updateSensorState(sensorId, (current) => {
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
            await ctx.updateSensorState(sensorId, (current) => {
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
          if (ctx.onIngest) {
            const maybeStats = await ctx.onIngest({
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
          await ctx.updateSensorState(sensorId, (current) => {
            if (handle.stopped || abortController.signal.aborted) return null
            ctx.liveHealth.set(sensorId, 'listening')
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
          await ctx.updateSensorState(sensorId, (current) => {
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
        const errNowDate = ctx.now()
        const errNowIso = errNowDate.toISOString()
        const rawMessage = rawError instanceof Error ? rawError.message : String(rawError)
        const message = scrubSecretsFromText(rawMessage.trim() || 'Push sensor runtime error.', secretValues)
        console.warn(`[Sensor:${sensorId}] Push watcher error: ${message}`)
        await ctx.updateSensorState(sensorId, (current) => {
          if (handle.stopped || abortController.signal.aborted) return null
          const failures = current.consecutiveFailures + 1
          ctx.liveHealth.set(sensorId, 'error')
          return {
            ...current,
            consecutiveFailures: failures,
            nextRetryAt: ctx.computeNextRetryAt(failures, errNowDate),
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
                      defaultPushStopTimeoutMs,
                      `Sensor "${sensorId}" late push cleanup`,
                    ).catch(() => {})
                  }
                },
                () => {},
              )
              reject(new Error(`Sensor "${sensorId}" push start timed out after ${defaultPushStartTimeoutMs}ms`))
            }, defaultPushStartTimeoutMs)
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

        activePushHandles.set(sensorId, handle)
        ctx.liveHealth.set(sensorId, 'listening')

        // I4: Update against latest state so any emit() called during start() is preserved.
        await ctx.updateSensorState(sensorId, (current) => ({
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
        const updatedState = await ctx.updateSensorState(sensorId, (current) => {
          const failures = current.consecutiveFailures + 1
          return {
            ...current,
            consecutiveFailures: failures,
            nextRetryAt: ctx.computeNextRetryAt(failures, nowDate),
            lastSyncAt: nowIso,
            lastError: message,
            updatedAt: nowIso,
          }
        })
        const health: SensorRuntimeHealth =
          updatedState.consecutiveFailures >= ERROR_HEALTH_FAILURE_THRESHOLD ? 'error' : 'backoff'
        ctx.liveHealth.set(sensorId, health)
        return false
      } finally {
        if (startTimer !== undefined) clearTimeout(startTimer)
      }
    } finally {
      startingPushSensors.delete(sensorId)
    }
  }

  /**
   * R3-I1: Lock-protected per-sensor push retry helper.
   * Deduplicates overlapping scheduler ticks / concurrent retry calls synchronously before
   * awaiting the lifecycle lock, and re-validates active handles, enabled state, and backoff
   * inside the lock so healthy listeners are never torn down and backoff is never bypassed.
   */
  async function retryPushSensorIfDue(sensorId: SourceId): Promise<boolean> {
    if (
      activePushHandles.has(sensorId)
      || startingPushSensors.has(sensorId)
      || pendingPushRetries.has(sensorId)
    ) {
      return false
    }
    pendingPushRetries.add(sensorId)
    try {
      return await withLifecycleLock(sensorId, async () => {
        const plugin = ctx.getPlugin(sensorId)
        if (!plugin || plugin.mode !== 'push' || !plugin.start) return false
        if (activePushHandles.has(sensorId)) return false

        const cfg = await ctx.getRawConfig(sensorId).catch(() => null)
        if (!cfg || !cfg.enabled) return false

        const state = await readSensorState(ctx.directory, sensorId)
        if (!state.nextRetryAt) return false
        const retryMs = Date.parse(state.nextRetryAt)
        if (Number.isNaN(retryMs) || ctx.now().getTime() < retryMs) return false

        return await startPushSensorUnlocked(sensorId)
      })
    } finally {
      pendingPushRetries.delete(sensorId)
    }
  }

  return {
    withLifecycleLock,
    startPushSensorUnlocked,
    stopPushSensorUnlocked,
    retryPushSensorIfDue,
    isListening: (id: SourceId) => activePushHandles.has(id),
    listeningIds: () => activePushHandles.keys(),
    isActiveOrPending: (id: SourceId) => activePushHandles.has(id) || startingPushSensors.has(id) || pendingPushRetries.has(id),
  }
}
