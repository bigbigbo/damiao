import { readdir, readFile } from 'node:fs/promises'
import { mkdir, rm, writeFile } from '../../platform/fenced-files.js'
import { join } from 'node:path'
import { MiniAppId, type JsonValue, type MiniAppEndpointMethod, type MiniAppManifest, type MiniAppRefreshResult, type MiniAppRefreshStatus, type MiniAppRefreshTrigger } from '@damiao/contracts'
import { Cause, Effect, type Scope, Stream } from 'effect'
import type { SqliteStore } from '../../platform/sqlite-store.js'
import { atomicWriteJson, readRefreshStatus, resolveCurrentVersion, writeRefreshStatus } from './app-storage.js'
import { MINI_APP_ID_PATTERN, MiniAppError, matchEndpoint, normalizeEndpointPath, normalizeRefreshTriggers, type MiniAppHostOptions } from './domain.js'
import type { makeEndpointDispatcher } from './endpoint-dispatch.js'
import { asJsonObject, type makeHostBridge } from './host-bridge.js'
import { assertValidAppId, loadManifestFromVersion } from './manifest.js'

function mergeArrayByDedupeKey(
  existingList: readonly JsonValue[],
  incomingList: readonly JsonValue[],
  dedupeKeyField: string,
): JsonValue[] {
  const byKey = new Map<string, Record<string, JsonValue>>()
  const order: Array<{ kind: 'keyed'; key: string } | { kind: 'anon'; value: JsonValue }> = []

  const ingest = (items: readonly JsonValue[]) => {
    for (const item of items) {
      if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
        const rec = item as Record<string, JsonValue>
        const rawKey = rec[dedupeKeyField]
        if (typeof rawKey === 'string' || typeof rawKey === 'number') {
          const k = String(rawKey)
          const prev = byKey.get(k)
          if (prev) {
            byKey.set(k, { ...prev, ...rec })
          } else {
            byKey.set(k, rec)
            order.push({ kind: 'keyed', key: k })
          }
          continue
        }
      }
      order.push({ kind: 'anon', value: item })
    }
  }

  ingest(existingList)
  ingest(incomingList)

  return order.map((slot) => (slot.kind === 'keyed' ? byKey.get(slot.key)! : slot.value))
}

function matchesEventPattern(patterns: readonly string[] | undefined, eventType: string): boolean {
  if (!patterns || patterns.length === 0) return false
  for (const raw of patterns) {
    const pat = raw.trim()
    if (!pat) continue
    if (pat === '*' || pat === eventType) return true
    if (pat.endsWith('.*')) {
      const prefix = pat.slice(0, -1)
      if (eventType.startsWith(prefix)) return true
    }
  }
  return false
}

function resolveTriggerRequest(
  manifest: MiniAppManifest,
  trigger: MiniAppRefreshTrigger,
): { readonly method: MiniAppEndpointMethod; readonly path: string } | null {
  const raw = trigger.endpoint.trim()
  const methodMatch = /^(GET|POST|PUT|PATCH|DELETE)\s+(.+)$/i.exec(raw)
  if (methodMatch) {
    return {
      method: methodMatch[1]!.toUpperCase() as MiniAppEndpointMethod,
      path: normalizeEndpointPath(methodMatch[2]!),
    }
  }
  const path = normalizeEndpointPath(raw)
  if (trigger.method) {
    return { method: trigger.method, path }
  }
  for (const candidateMethod of ['POST', 'PUT', 'GET'] as const) {
    if (matchEndpoint(manifest.endpoints, candidateMethod, path)) {
      return { method: candidateMethod, path }
    }
  }
  return { method: 'POST', path }
}

export function makeAppRefresh(
  appsRoot: string,
  dispatchEndpoint: ReturnType<typeof makeEndpointDispatcher>,
  broadcastAppUpdated: ReturnType<typeof makeHostBridge>['broadcastAppUpdated'],
) {
  const refreshingInFlight = new Map<string, Promise<MiniAppRefreshResult>>()

  async function refreshApp(rawAppId: MiniAppId, reason = 'manual'): Promise<MiniAppRefreshResult> {
    const appId = assertValidAppId(rawAppId)
    const inFlight = refreshingInFlight.get(appId)
    if (inFlight) return inFlight

    const run = (async (): Promise<MiniAppRefreshResult> => {
      const appDir = join(appsRoot, appId)
      const enabledVersion = await resolveCurrentVersion(appDir)
      if (!enabledVersion) {
        throw new MiniAppError({
          code: 'not_enabled',
          message: `Mini-App "${appId}" is not enabled`,
        })
      }
      const { manifest } = await loadManifestFromVersion(appDir, appId, enabledVersion)
      const triggers = normalizeRefreshTriggers(manifest.refreshTriggers)
      const prevStatus = await readRefreshStatus(appDir)
      if (triggers.length === 0) {
        return {
          appId,
          refreshed: false,
          mutated: false,
          preservedPreviousState: true,
          status: prevStatus,
        }
      }

      const dataDir = join(appDir, 'data')
      await mkdir(dataDir, { recursive: true })
      const stateFilePath = join(dataDir, 'app-state.json')
      const kvFilePath = join(dataDir, 'kv-store.json')

      const snapshotStateRaw = await readFile(stateFilePath, 'utf8').catch(() => null)
      const snapshotKvRaw = await readFile(kvFilePath, 'utf8').catch(() => null)
      const parsedBeforeState: JsonValue | null = snapshotStateRaw !== null
        ? (() => { try { return JSON.parse(snapshotStateRaw) as JsonValue } catch { return null } })()
        : null

      const restorePreviousGoodState = async () => {
        if (snapshotStateRaw !== null) {
          await writeFile(stateFilePath, snapshotStateRaw, { mode: 0o600 }).catch(() => {})
        } else {
          await rm(stateFilePath, { force: true }).catch(() => {})
        }
        if (snapshotKvRaw !== null) {
          await writeFile(kvFilePath, snapshotKvRaw, { mode: 0o600 }).catch(() => {})
        } else {
          await rm(kvFilePath, { force: true }).catch(() => {})
        }
      }

      const nowIso = new Date().toISOString()

      try {
        for (const trigger of triggers) {
          const target = resolveTriggerRequest(manifest, trigger)
          if (!target) continue

          const outcome = await dispatchEndpoint({
            appId,
            method: target.method,
            path: target.path,
            body: { reason, triggeredAt: nowIso },
            source: 'refresh',
          })

          if (outcome.kind === 'pending_decision') {
            throw new Error(`Refresh endpoint "${target.method} ${target.path}" cannot require interactive approval`)
          }
          if (outcome.status >= 400) {
            const errBody = asJsonObject(outcome.body)
            throw new Error(
              typeof errBody.error === 'string' && errBody.error.trim()
                ? errBody.error
                : `Refresh endpoint returned HTTP ${outcome.status}`,
            )
          }
          if (
            typeof outcome.body === 'object'
            && outcome.body !== null
            && !Array.isArray(outcome.body)
            && (outcome.body as Record<string, JsonValue>).ok === false
          ) {
            const errMsg = (outcome.body as Record<string, JsonValue>).error
            throw new Error(typeof errMsg === 'string' ? errMsg : 'Refresh endpoint reported ok=false')
          }

          // Host-assisted idempotent merge when `dedupeKeyField` is declared on trigger!
          if (trigger.dedupeKeyField) {
            const keyField = trigger.dedupeKeyField
            const itemsField = trigger.itemsField ?? 'items'
            const afterStateRaw = await readFile(stateFilePath, 'utf8').catch(() => null)
            const afterState: JsonValue | null = afterStateRaw !== null
              ? (() => { try { return JSON.parse(afterStateRaw) as JsonValue } catch { return null } })()
              : null

            const baseItems: JsonValue[] =
              parsedBeforeState && typeof parsedBeforeState === 'object' && !Array.isArray(parsedBeforeState) && Array.isArray((parsedBeforeState as Record<string, JsonValue>)[itemsField])
                ? ((parsedBeforeState as Record<string, JsonValue>)[itemsField] as JsonValue[])
                : Array.isArray(parsedBeforeState)
                  ? parsedBeforeState
                  : []

            const stateWrittenItems: JsonValue[] =
              afterState && typeof afterState === 'object' && !Array.isArray(afterState) && Array.isArray((afterState as Record<string, JsonValue>)[itemsField])
                ? ((afterState as Record<string, JsonValue>)[itemsField] as JsonValue[])
                : Array.isArray(afterState)
                  ? afterState
                  : []

            const bodyItems: JsonValue[] =
              outcome.body && typeof outcome.body === 'object' && !Array.isArray(outcome.body) && Array.isArray((outcome.body as Record<string, JsonValue>)[itemsField])
                ? ((outcome.body as Record<string, JsonValue>)[itemsField] as JsonValue[])
                : Array.isArray(outcome.body)
                  ? outcome.body
                  : []

            if (baseItems.length > 0 || stateWrittenItems.length > 0 || bodyItems.length > 0) {
              const step1 = mergeArrayByDedupeKey(baseItems, stateWrittenItems, keyField)
              const mergedItems = mergeArrayByDedupeKey(step1, bodyItems, keyField)
              const containerObj =
                afterState && typeof afterState === 'object' && !Array.isArray(afterState)
                  ? (afterState as Record<string, JsonValue>)
                  : parsedBeforeState && typeof parsedBeforeState === 'object' && !Array.isArray(parsedBeforeState)
                    ? (parsedBeforeState as Record<string, JsonValue>)
                    : {}
              await atomicWriteJson(stateFilePath, {
                ...containerObj,
                [itemsField]: mergedItems,
              })
            }
          }
        }

        const finalStateRaw = await readFile(stateFilePath, 'utf8').catch(() => null)
        const finalKvRaw = await readFile(kvFilePath, 'utf8').catch(() => null)
        const mutated = finalStateRaw !== snapshotStateRaw || finalKvRaw !== snapshotKvRaw

        const nextStatus: MiniAppRefreshStatus = {
          lastRefreshedAt: nowIso,
          lastTriggerReason: reason,
          lastError: null,
          lastErrorAt: null,
          consecutiveFailures: 0,
        }
        await writeRefreshStatus(appDir, nextStatus)

        if (mutated) {
          await broadcastAppUpdated(appId, {
            appId,
            version: enabledVersion,
            action: 'refreshed',
            reason,
            lastRefreshedAt: nowIso,
          })
        }

        return {
          appId,
          refreshed: true,
          mutated,
          preservedPreviousState: false,
          status: nextStatus,
        }
      } catch (error) {
        // Strict Failure Fallback: restore exact pre-refresh state so existing Space data NEVER wipes or white-screens!
        await restorePreviousGoodState()
        const errorMessage = error instanceof Error ? error.message : String(error)
        const failedStatus: MiniAppRefreshStatus = {
          lastRefreshedAt: prevStatus.lastRefreshedAt,
          lastTriggerReason: reason,
          lastError: errorMessage,
          lastErrorAt: nowIso,
          consecutiveFailures: prevStatus.consecutiveFailures + 1,
        }
        await writeRefreshStatus(appDir, failedStatus)
        return {
          appId,
          refreshed: false,
          mutated: false,
          preservedPreviousState: true,
          status: failedStatus,
        }
      }
    })()

    refreshingInFlight.set(appId, run)
    try {
      return await run
    } finally {
      refreshingInFlight.delete(appId)
    }
  }

  function start(options: MiniAppHostOptions, storeOpt: SqliteStore['Service'] | undefined, scope: Scope.Scope) {
    return Effect.gen(function* () {
    // Event-driven declarative refresh (`onEvents`) — zero LLM token cost!
    if (storeOpt) {
      const { maxSeq } = yield* storeOpt.eventBounds
      yield* storeOpt.followEvents(maxSeq).pipe(
        Stream.runForEach((event) => {
          if (event.type === 'app.updated' || event.type.startsWith('brain.')) {
            return Effect.void
          }
          return Effect.forkIn(
            Effect.promise(async () => {
              const entries = await readdir(appsRoot, { withFileTypes: true }).catch(() => [])
              for (const entry of entries) {
                if (!entry.isDirectory() || !MINI_APP_ID_PATTERN.test(entry.name)) continue
                const appId = MiniAppId.make(entry.name)
                const appDir = join(appsRoot, appId)
                const currentVersion = await resolveCurrentVersion(appDir)
                if (!currentVersion) continue
                try {
                  const { manifest } = await loadManifestFromVersion(appDir, appId, currentVersion)
                  const triggers = normalizeRefreshTriggers(manifest.refreshTriggers)
                  if (triggers.some((t) => matchesEventPattern(t.onEvents, event.type))) {
                    await refreshApp(appId, `event:${event.type}`)
                  }
                } catch {
                  // Ignore broken manifest during background event check
                }
              }
            }).pipe(Effect.catchCause((c) => (Cause.hasInterruptsOnly(c) ? Effect.void : Effect.void))),
            scope,
          ).pipe(Effect.asVoid)
        }),
        Effect.forkScoped,
      )
    }

    // Periodic declarative refresh (`intervalSec`) — zero LLM token cost!
    if (options.autoRefresh !== false) {
      const tickMs = Math.max(250, options.refreshTickMs ?? 5_000)
      const nextDueByApp = new Map<string, number>()
      const pollRefresh = Effect.promise(async () => {
        const nowMs = Date.now()
        const entries = await readdir(appsRoot, { withFileTypes: true }).catch(() => [])
        for (const entry of entries) {
          if (!entry.isDirectory() || !MINI_APP_ID_PATTERN.test(entry.name)) continue
          const appId = MiniAppId.make(entry.name)
          const appDir = join(appsRoot, appId)
          const currentVersion = await resolveCurrentVersion(appDir)
          if (!currentVersion) continue
          try {
            const { manifest } = await loadManifestFromVersion(appDir, appId, currentVersion)
            const triggers = normalizeRefreshTriggers(manifest.refreshTriggers)
            const intervals = triggers
              .map((t) => t.intervalSec)
              .filter((v): v is number => typeof v === 'number' && v >= 5)
            if (intervals.length === 0) continue
            const minSec = Math.min(...intervals)
            const dueAt = nextDueByApp.get(appId)
            if (dueAt === undefined) {
              nextDueByApp.set(appId, nowMs + minSec * 1000)
              continue
            }
            if (nowMs >= dueAt) {
              nextDueByApp.set(appId, nowMs + minSec * 1000)
              await refreshApp(appId, 'interval')
            }
          } catch {
            // Ignore per-app errors
          }
        }
      })

      yield* Effect.forever(
        Effect.sleep(tickMs).pipe(
          Effect.andThen(pollRefresh.pipe(Effect.catch(() => Effect.void))),
        ),
      ).pipe(Effect.forkScoped)
    }
    })
  }

  return { refreshApp, start }
}
