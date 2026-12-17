import { HerdrGateway, makeHerdrGateway } from '../../platform/herdr-gateway.js'
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  defaultConnectorsConfig,
  defaultGithubConnectorConfig,
  type AmbientConnectorKind,
  type ConnectorProbe,
  type ConnectorSyncRunItem,
  type ConnectorSyncStatus,
  type ConnectorsConfig,
  type ConnectorsStatusSnapshot,
  type DomainError,
  type JsonValue,
  type SourceId,
  type UpdateConnectorsConfig,
} from '@damiao/contracts'
import { Effect, Layer, Option } from 'effect'
import { CommandRunner } from '../../platform/command-runner.js'
import { DaemonConfig } from '../../platform/config.js'
import { SqliteStore } from '../../platform/sqlite-store.js'
import { readPreferences } from '../proactive/preferences.js'
import type { AgentPatrolExecutor } from './agent-patrol.js'
import {
  asString,
  asStringList,
  collectEnabledConnectorBrainTools,
  collectReadOnlyPatrolBrainTools,
  createBuiltinConnectorsAndSensors,
} from './builtin/index.js'
import { probeLocalClis, type LocalCliExecutableLookup } from './cli-probes.js'
import { ComposioManager, type ComposioClientFactory } from './composio.js'
import { redactConnectorsConfig, withConnectorsConfigLock } from './config.js'
import {
  AmbientConnectorError,
  AmbientContextService,
  type ConnectorServiceError,
} from './domain.js'
import { McpClientPool, syncMcpJsonToRegistry } from './mcp-pool.js'
import { LEGACY_MIGRATED_SENSOR_IDS, migrateLegacyConnectorsConfig } from './migration.js'
import { UserPluginLoader } from './plugin-loader.js'
import { probeConnectors } from './probe.js'
import { ConnectorRegistry, SensorReadOnlyViolationError } from './registry.js'
import {
  SensorRuntime,
  readSensorState,
  type SensorIngestPayload,
  type SensorIngestStats,
} from './sensor-runtime.js'
import {
  evictOverflowFragmentsInTx,
  ingestAmbientFragmentsInTx,
  readColdIndexCounts,
  searchAmbientFragments,
} from './sqlite.js'

export interface AmbientConnectorsOptions {
  readonly fetchImpl?: typeof fetch
  readonly autoPoll?: boolean
  readonly pollTickMs?: number
  readonly findGhExecutable?: () => string | null
  readonly runAgentPatrol?: AgentPatrolExecutor
  readonly pluginImportTimeoutMs?: number
  readonly pluginStartupTimeoutMs?: number
  readonly createComposioClient?: ComposioClientFactory
  readonly findLocalCliExecutable?: LocalCliExecutableLookup
}

const LEGACY_CONNECTOR_KINDS: readonly AmbientConnectorKind[] = ['slack', 'jira', 'github']

function toServiceError(error: unknown): ConnectorServiceError {
  if (
    error instanceof ValidationError
    || error instanceof NotFoundError
    || error instanceof ConflictError
    || error instanceof SensorReadOnlyViolationError
    || error instanceof AmbientConnectorError
  ) {
    return error
  }
  return new ValidationError({
    message: error instanceof Error ? error.message : String(error),
  })
}

function toDomainError(error: unknown): DomainError {
  if (
    error instanceof ValidationError
    || error instanceof NotFoundError
    || error instanceof ConflictError
  ) {
    return error
  }
  return new ValidationError({
    message: error instanceof Error ? error.message : String(error),
  })
}

function normalizeStringList(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of items) {
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function normalizeNullableString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function latestTimestamp(candidates: readonly (string | null | undefined)[]): string | null {
  let latest: string | null = null
  for (const ts of candidates) {
    if (!ts) continue
    if (latest === null || ts > latest) latest = ts
  }
  return latest
}

export function makeAmbientContextLayer(options: AmbientConnectorsOptions = {}) {
  return Layer.effect(AmbientContextService, Effect.gen(function* () {
    const { directory } = yield* DaemonConfig
    const store = yield* SqliteStore
    const runnerOpt = yield* Effect.serviceOption(CommandRunner)
    const herdr = Option.getOrUndefined(yield* Effect.serviceOption(HerdrGateway))
    const runner = Option.isSome(runnerOpt)
      ? runnerOpt.value
      : CommandRunner.of({ run: () => Effect.die('CommandRunner unavailable') })
    const lookup = options.findLocalCliExecutable
    const herdrProbe = lookup ? makeHerdrGateway(runner, () => lookup('herdr')) : herdr
    const fetchImpl = options.fetchImpl ?? fetch
    let probes: readonly ConnectorProbe[] = []

    const mcpPool = new McpClientPool()
    const connectorRegistry = new ConnectorRegistry({ directory, mcpPool })

    const handleSensorIngest = async (payload: SensorIngestPayload): Promise<SensorIngestStats> => {
      const now = new Date(payload.receivedAt)
      const safeNow = Number.isNaN(now.getTime()) ? new Date() : now
      const maxFragments = await sensorRuntime.getMaxFragments().catch(() => 5000)

      let stats: SensorIngestStats = {
        insertedCount: 0,
        deduplicatedCount: 0,
        evictedCount: 0,
      }

      if (payload.fragments.length > 0) {
        const batch = await Effect.runPromise(
          store.write((tx) => {
            const committed = ingestAmbientFragmentsInTx(tx, payload.fragments, maxFragments, safeNow, {
              sensorId: payload.sensorId, connectorId: payload.connectorId, baseline: payload.isBaselineRun,
              windowHours: readPreferences(tx.db, safeNow).windowHours,
            })
            const high = committed.inserted.length > 0 && !payload.isBaselineRun
              ? tx.db.prepare<[string, string], number>(`SELECT MAX(rowid) FROM ambient_fragments
                WHERE sensor_id = ? AND expires_at > ? AND baseline = 0`).pluck().get(payload.sensorId, safeNow.toISOString())
              : null
            const feedDelta = high != null && tx.db.prepare('UPDATE proactive_checkpoint SET feed_seq = ? WHERE id = 1 AND feed_seq < ?')
              .run(high, high).changes > 0
            if (committed.inserted.length > 0 || committed.claimedCount > 0) {
              tx.appendEvent({
                type: 'connectors.synced',
                entityId: payload.connectorId ?? payload.sensorId,
                version: 1,
                summary: {
                  connector: payload.connectorId ?? payload.sensorId,
                  sensorId: payload.sensorId,
                  insertedCount: committed.inserted.length,
                  ...(committed.claimedCount > 0 ? { claimedCount: committed.claimedCount } : {}),
                  ...(feedDelta ? { feedDelta } : {}),
                  totalFragments: committed.totalFragments,
                },
              })
            }
            return committed
          }),
        )
        stats = {
          insertedCount: batch.inserted.length,
          deduplicatedCount: batch.deduplicatedCount,
          evictedCount: batch.evictedCount,
        }
      }

      return stats
    }

    const sensorRuntime = new SensorRuntime({
      directory,
      connectorRegistry,
      onIngest: handleSensorIngest,
      runAgentPatrol: options.runAgentPatrol,
    })
    const composio = new ComposioManager({
      directory, connectorRegistry, sensorRuntime, mcpPool, createClient: options.createComposioClient,
    })

    const userPluginLoader = new UserPluginLoader({
      directory,
      connectorRegistry,
      sensorRuntime,
      importTimeoutMs: options.pluginImportTimeoutMs,
    })

    // One-time lossless migration from legacy connectors/config.json into V2 (never destroys legacy file).
    yield* Effect.promise(() =>
      migrateLegacyConnectorsConfig(directory).catch((error) => {
        console.warn('[Connectors] Legacy migration skipped:', error instanceof Error ? error.message : String(error))
      }),
    )

    const presets = createBuiltinConnectorsAndSensors({ runner, fetchImpl, sensorRuntime, findGhExecutable: options.findGhExecutable })
    function installConnectorPreset(id: SourceId) {
      const preset = presets.connectors.find((item) => item.id === id)
      if (preset && !connectorRegistry.getPlugin(preset.id)) connectorRegistry.register(preset)
    }
    function installSensorPreset(id: SourceId) {
      const preset = presets.sensors.find((item) => item.id === id)
      if (!preset || sensorRuntime.getPlugin(id)) return
      if (preset.connectorId) installConnectorPreset(preset.connectorId)
      sensorRuntime.register(preset)
    }
    yield* Effect.promise(async () => {
      for (const preset of presets.connectors) {
        const config = await connectorRegistry.getRawConfig(preset.id).catch(() => null)
        if (config) installConnectorPreset(preset.id)
      }
      for (const preset of presets.sensors) {
        const config = await sensorRuntime.getRawConfig(preset.id).catch(() => null)
        if (config) installSensorPreset(preset.id)
      }
    })

    yield* Effect.promise(() => composio.rehydrate().catch((error) => {
      console.warn('[Composio] Restore skipped:', error instanceof Error ? error.message : String(error))
    }))

    // Non-destructively sync existing mcp.json entries into ConnectorRegistry.
    yield* Effect.promise(() =>
      syncMcpJsonToRegistry(directory, connectorRegistry, mcpPool).catch((error) => {
        console.warn('[Connectors] mcp.json sync skipped:', error instanceof Error ? error.message : String(error))
      }),
    )

    // Load user-directory dynamic .mjs connector & sensor plugins (strictly non-fatal & startup-bounded).
    // Do not auto-start push sensors here; acquireRelease starts enabled push sensors when autoPoll is true.
    const startupPluginTimeoutMs = Math.max(50, options.pluginStartupTimeoutMs ?? 10_000)
    yield* Effect.promise(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const reloadPromise = userPluginLoader.reloadUserPlugins({ startEnabledPushSensors: false })
      void reloadPromise.catch(() => {})
      try {
        await Promise.race([
          reloadPromise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`Startup user plugin reload exceeded ${startupPluginTimeoutMs}ms`))
            }, startupPluginTimeoutMs)
          }),
        ])
      } catch (error) {
        console.warn('[Connectors] User plugin reload skipped:', error instanceof Error ? error.message : String(error))
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    })

    // Lifecycle management: start scheduler + push sensors when autoPoll enabled; always clean up on dispose.
    yield* Effect.acquireRelease(
      Effect.promise(async () => {
        if (options.autoPoll) {
          sensorRuntime.startScheduler(options.pollTickMs ?? 10_000)
          await sensorRuntime.startPushSensors()
        }
      }),
      () =>
        Effect.promise(async () => {
          connectorRegistry.closeMcpDiscovery()
          sensorRuntime.stopScheduler()
          await sensorRuntime.stopPushSensors()
          await mcpPool.closeAll()
        }),
    )

    /**
     * Single Source of Truth (I1): projects the legacy ConnectorsConfig shape directly from
     * V2 ConnectorRegistry + SensorRuntime state (raw secrets included for internal consumers;
     * callers returning to HTTP MUST redact via redactConnectorsConfig).
     */
    async function projectRawLegacyConnectorsConfig(): Promise<ConnectorsConfig> {
      const absent = (error: unknown) => {
        if (error instanceof NotFoundError) return { enabled: false, config: {} as Readonly<Record<string, JsonValue>>, updatedAt: null, intervalSec: null } as const
        throw error
      }
      const [
        maxFragments,
        githubConn,
        jiraConn,
        slackConn,
        githubSensor,
        jiraSensor,
        slackSensor,
      ] = await Promise.all([
        sensorRuntime.getMaxFragments(),
        connectorRegistry.getRawConfig('github').catch(absent),
        connectorRegistry.getRawConfig('jira').catch(absent),
        connectorRegistry.getRawConfig('slack').catch(absent),
        sensorRuntime.getRawConfig(LEGACY_MIGRATED_SENSOR_IDS.github).catch(absent),
        sensorRuntime.getRawConfig(LEGACY_MIGRATED_SENSOR_IDS.jira).catch(absent),
        sensorRuntime.getRawConfig(LEGACY_MIGRATED_SENSOR_IDS.slack).catch(absent),
      ])

      const slackToken = asString(slackConn.config.token)
      const jiraApiToken = asString(jiraConn.config.apiToken)

      return {
        maxFragments,
        github: {
          enabled: githubConn.enabled,
          pollIntervalSec: githubSensor.intervalSec ?? defaultGithubConnectorConfig.pollIntervalSec,
          repositories: asStringList(githubSensor.config.repositories).map((r) => r.toLowerCase()),
        },
        slack: {
          enabled: slackConn.enabled,
          pollIntervalSec: slackSensor.intervalSec ?? defaultConnectorsConfig.slack.pollIntervalSec,
          endpointUrl: asString(slackConn.config.endpointUrl),
          token: slackToken,
          hasToken: Boolean(slackToken),
          channelAllowlist: asStringList(slackSensor.config.channelAllowlist),
          mentionHandles: asStringList(slackSensor.config.mentionHandles),
        },
        jira: {
          enabled: jiraConn.enabled,
          pollIntervalSec: jiraSensor.intervalSec ?? defaultConnectorsConfig.jira.pollIntervalSec,
          baseUrl: asString(jiraConn.config.baseUrl),
          email: asString(jiraConn.config.email),
          apiToken: jiraApiToken,
          hasApiToken: Boolean(jiraApiToken),
          jql: asString(jiraSensor.config.jql) ?? defaultConnectorsConfig.jira.jql,
          projectAllowlist: asStringList(jiraSensor.config.projectAllowlist).map((k) => k.toUpperCase()),
        },
        updatedAt: latestTimestamp([
          githubConn.updatedAt,
          jiraConn.updatedAt,
          slackConn.updatedAt,
          githubSensor.updatedAt,
          jiraSensor.updatedAt,
          slackSensor.updatedAt,
        ]),
      }
    }

    /**
     * Single Source of Truth (I1): applies ONLY the explicitly supplied sections of a legacy
     * PUT /v1/connectors/config payload directly to V2 ConnectorRegistry + SensorRuntime,
     * never clobbering untouched connectors or credentials and never swallowing errors.
     */
    async function applyLegacyConfigPatchToV2(patch: UpdateConnectorsConfig): Promise<ConnectorsConfig> {
      return await withConnectorsConfigLock(directory, async () => {
        for (const kind of LEGACY_CONNECTOR_KINDS) {
          if (patch[kind] !== undefined) installSensorPreset(LEGACY_MIGRATED_SENSOR_IDS[kind])
        }
        if (patch.maxFragments !== undefined) {
          await sensorRuntime.setMaxFragments(patch.maxFragments)
        }

        if (patch.github !== undefined) {
          if (patch.github.enabled !== undefined) {
            await connectorRegistry.updateConfig('github', { enabled: patch.github.enabled })
          }
          const sensorPatch: {
            enabled?: boolean
            intervalSec?: number
            config?: Record<string, JsonValue>
          } = {}
          if (patch.github.enabled !== undefined) sensorPatch.enabled = patch.github.enabled
          if (patch.github.pollIntervalSec !== undefined) sensorPatch.intervalSec = patch.github.pollIntervalSec
          if (patch.github.repositories !== undefined) {
            sensorPatch.config = {
              repositories: normalizeStringList(patch.github.repositories.map((repo) => repo.toLowerCase())),
            }
          }
          if (Object.keys(sensorPatch).length > 0) {
            await sensorRuntime.updateConfig(LEGACY_MIGRATED_SENSOR_IDS.github, sensorPatch)
          }
        }

        if (patch.jira !== undefined) {
          const connConfigPatch: Record<string, JsonValue> = {}
          if (patch.jira.baseUrl !== undefined) connConfigPatch.baseUrl = normalizeNullableString(patch.jira.baseUrl)
          if (patch.jira.email !== undefined) connConfigPatch.email = normalizeNullableString(patch.jira.email)
          if (patch.jira.apiToken !== undefined) connConfigPatch.apiToken = patch.jira.apiToken
          if (patch.jira.enabled !== undefined || Object.keys(connConfigPatch).length > 0) {
            await connectorRegistry.updateConfig('jira', {
              ...(patch.jira.enabled !== undefined ? { enabled: patch.jira.enabled } : {}),
              ...(Object.keys(connConfigPatch).length > 0 ? { config: connConfigPatch } : {}),
            })
          }

          const sensorConfigPatch: Record<string, JsonValue> = {}
          if (patch.jira.jql !== undefined) sensorConfigPatch.jql = patch.jira.jql.trim()
          if (patch.jira.projectAllowlist !== undefined) {
            sensorConfigPatch.projectAllowlist = normalizeStringList(
              patch.jira.projectAllowlist.map((key) => key.toUpperCase()),
            )
          }
          if (
            patch.jira.enabled !== undefined
            || patch.jira.pollIntervalSec !== undefined
            || Object.keys(sensorConfigPatch).length > 0
          ) {
            await sensorRuntime.updateConfig(LEGACY_MIGRATED_SENSOR_IDS.jira, {
              ...(patch.jira.enabled !== undefined ? { enabled: patch.jira.enabled } : {}),
              ...(patch.jira.pollIntervalSec !== undefined ? { intervalSec: patch.jira.pollIntervalSec } : {}),
              ...(Object.keys(sensorConfigPatch).length > 0 ? { config: sensorConfigPatch } : {}),
            })
          }
        }

        if (patch.slack !== undefined) {
          const connConfigPatch: Record<string, JsonValue> = {}
          if (patch.slack.endpointUrl !== undefined) {
            connConfigPatch.endpointUrl = normalizeNullableString(patch.slack.endpointUrl)
          }
          if (patch.slack.token !== undefined) connConfigPatch.token = patch.slack.token
          if (patch.slack.enabled !== undefined || Object.keys(connConfigPatch).length > 0) {
            await connectorRegistry.updateConfig('slack', {
              ...(patch.slack.enabled !== undefined ? { enabled: patch.slack.enabled } : {}),
              ...(Object.keys(connConfigPatch).length > 0 ? { config: connConfigPatch } : {}),
            })
          }

          const sensorConfigPatch: Record<string, JsonValue> = {}
          if (patch.slack.channelAllowlist !== undefined) {
            sensorConfigPatch.channelAllowlist = normalizeStringList(patch.slack.channelAllowlist)
          }
          if (patch.slack.mentionHandles !== undefined) {
            sensorConfigPatch.mentionHandles = normalizeStringList(patch.slack.mentionHandles)
          }
          if (
            patch.slack.enabled !== undefined
            || patch.slack.pollIntervalSec !== undefined
            || Object.keys(sensorConfigPatch).length > 0
          ) {
            await sensorRuntime.updateConfig(LEGACY_MIGRATED_SENSOR_IDS.slack, {
              ...(patch.slack.enabled !== undefined ? { enabled: patch.slack.enabled } : {}),
              ...(patch.slack.pollIntervalSec !== undefined ? { intervalSec: patch.slack.pollIntervalSec } : {}),
              ...(Object.keys(sensorConfigPatch).length > 0 ? { config: sensorConfigPatch } : {}),
            })
          }
        }

        return redactConnectorsConfig(await projectRawLegacyConnectorsConfig())
      })
    }

    const status = (probe = false) => Effect.gen(function* () {
      const rawConfig = yield* Effect.tryPromise({
        try: () => projectRawLegacyConnectorsConfig(),
        catch: toDomainError,
      })
      if (probe) probes = yield* Effect.promise(() => probeConnectors(rawConfig, runner, fetchImpl))
      const config = redactConnectorsConfig(rawConfig)
      const { totalFragments, countsBySource, latestBySource } = yield* store.read(readColdIndexCounts)

      const connectors: ConnectorSyncStatus[] = yield* Effect.tryPromise({
        try: async () =>
          await Promise.all(
            LEGACY_CONNECTOR_KINDS.map(async (kind): Promise<ConnectorSyncStatus> => {
              const sensorId = LEGACY_MIGRATED_SENSOR_IDS[kind]
              const [sensorStatus, persistedState] = await Promise.all([
                sensorRuntime.getPlugin(sensorId) ? sensorRuntime.getStatus(sensorId) : null,
                readSensorState(directory, sensorId),
              ])
              const cursorKeys = Object.keys(persistedState.cursor)
              return {
                connector: kind,
                enabled: (config[kind]?.enabled ?? false) && (sensorStatus?.config.enabled ?? false),
                baselineEstablished: sensorStatus?.baselineEstablished ?? persistedState.baselineEstablished,
                lastSyncedAt: sensorStatus?.lastSuccessAt ?? persistedState.lastSuccessAt,
                lastError: sensorStatus?.lastError ?? persistedState.lastError,
                ingestedCount: persistedState.ingestedCount,
                cursorSummary: persistedState.baselineEstablished
                  ? `baseline ready (${cursorKeys.length} key(s))`
                  : null,
              }
            }),
          ),
        catch: toDomainError,
      })

      return {
        config,
        totalFragments,
        countsBySource: { slack: countsBySource.slack, jira: countsBySource.jira, github: countsBySource.github },
        latestBySource: { slack: latestBySource.slack, jira: latestBySource.jira, github: latestBySource.github },
        connectors,
        probes,
      } satisfies ConnectorsStatusSnapshot
    })

    return AmbientContextService.of({
      connectorRegistry,
      sensorRuntime,
      mcpPool,
      userPluginLoader,

      getComposioStatus: () => Effect.tryPromise({ try: () => composio.getStatus(), catch: toServiceError }),
      updateComposioConfig: (input) => Effect.tryPromise({ try: () => composio.updateConfig(input), catch: toServiceError }),
      startComposioAuth: (input) => Effect.tryPromise({ try: () => composio.startAuth(input), catch: toServiceError }),
      pollComposioAuth: (id) => Effect.tryPromise({ try: () => composio.pollAuth(id), catch: toServiceError }),
      deleteComposioAccount: (id) => Effect.tryPromise({ try: () => composio.deleteAccount(id), catch: toServiceError }),
      probeLocalClis: () => Effect.tryPromise({
        try: () => probeLocalClis(runner, lookup, undefined, herdrProbe),
        catch: toServiceError,
      }),

      getConfig: () =>
        Effect.tryPromise({
          try: async () => redactConnectorsConfig(await projectRawLegacyConnectorsConfig()),
          catch: toDomainError,
        }),

      updateConfig: (input) => Effect.gen(function* () {
        const saved = yield* Effect.tryPromise({
          try: () => applyLegacyConfigPatchToV2(input),
          catch: toDomainError,
        })
        probes = []
        yield* store.write((tx) => {
          const evictedCount = evictOverflowFragmentsInTx(tx, saved.maxFragments)
          tx.appendEvent({
            type: 'connectors.config_updated',
            entityId: 'connectors-config',
            version: 1,
            summary: {
              slackEnabled: saved.slack.enabled,
              jiraEnabled: saved.jira.enabled,
              githubEnabled: saved.github?.enabled ?? false,
              maxFragments: saved.maxFragments,
              evictedCount,
            },
          })
        })
        return saved
      }),

      getStatus: () => status(),
      probe: () => status(true),

      search: (searchOpts) =>
        store.read((db) => searchAmbientFragments(db, searchOpts)),

      syncConnectors: (target) => Effect.gen(function* () {
        const kinds: readonly AmbientConnectorKind[] = target ? [target] : LEGACY_CONNECTOR_KINDS
        const results: ConnectorSyncRunItem[] = []
        for (const kind of kinds) {
          const sensorId = LEGACY_MIGRATED_SENSOR_IDS[kind]
          if (!sensorRuntime.getPlugin(sensorId)) {
            results.push({ connector: kind, skipped: true, insertedCount: 0, deduplicatedCount: 0, evictedCount: 0,
              error: null, syncedAt: new Date().toISOString() })
            continue
          }
          const runResult = yield* Effect.tryPromise({
            try: () => sensorRuntime.runSensor(sensorId, { ignoreBackoff: true }),
            catch: toDomainError,
          })
          if (runResult.skipped && (runResult.reason === 'disabled' || runResult.reason === 'connector_disabled')) {
            results.push({
              connector: kind,
              skipped: true,
              insertedCount: 0,
              deduplicatedCount: 0,
              evictedCount: 0,
              error: null,
              syncedAt: runResult.syncedAt,
            })
          } else {
            results.push({
              connector: kind,
              skipped: runResult.skipped,
              baselineEstablished: runResult.isBaselineRun && runResult.baselineEstablished,
              changeCount: runResult.changeCount,
              insertedCount: runResult.insertedCount,
              deduplicatedCount: runResult.deduplicatedCount,
              evictedCount: runResult.evictedCount,
              error: runResult.error,
              syncedAt: runResult.syncedAt,
            })
          }
        }
        const totalFragments = yield* store.read((db) =>
          db.prepare<[], number>('SELECT COUNT(*) FROM ambient_fragments').pluck().get() ?? 0,
        )
        return {
          results,
          totalFragments,
        }
      }),

      listConnectorsV2: () =>
        Effect.tryPromise({
          try: async () => {
            const boundMap = await sensorRuntime.getBoundSensorIdsByConnector()
            return await connectorRegistry.listStatuses(boundMap)
          },
          catch: toServiceError,
        }),

      updateConnectorV2: (id, patch) =>
        Effect.tryPromise({
          try: () => withConnectorsConfigLock(directory, async () => {
            installConnectorPreset(id)
            const plugin = connectorRegistry.getPlugin(id)
            if (plugin?.kind === 'mcp' && plugin.managedBy === 'composio' && patch.config && Object.keys(patch.config).length > 0) {
              throw new ValidationError({ message: '此连接由 Composio 管理。请通过 Composio 授权更新连接配置。' })
            }
            await connectorRegistry.updateConfig(id, patch, { requireRegistered: true })
            const boundMap = await sensorRuntime.getBoundSensorIdsByConnector()
            return await connectorRegistry.getStatus(id, boundMap.get(id) ?? [])
          }),
          catch: toServiceError,
        }),

      probeConnectorV2: (id) =>
        Effect.tryPromise({
          try: async () => {
            await connectorRegistry.probe(id)
            const boundMap = await sensorRuntime.getBoundSensorIdsByConnector()
            return await connectorRegistry.getStatus(id, boundMap.get(id) ?? [])
          },
          catch: toServiceError,
        }),

      listSensors: () =>
        Effect.tryPromise({
          try: async () => {
            const [items, maxFragments] = await Promise.all([
              sensorRuntime.listStatuses(),
              sensorRuntime.getMaxFragments(),
            ])
            return { items, maxFragments }
          },
          catch: toServiceError,
        }),

      updateSensor: (id, patch) =>
        Effect.tryPromise({
          try: () => withConnectorsConfigLock(directory, async () => {
            installSensorPreset(id)
            await sensorRuntime.updateConfig(id, patch)
            return await sensorRuntime.getStatus(id)
          }),
          catch: toServiceError,
        }),

      runSensor: (id, opts) =>
        Effect.tryPromise({
          try: async () => {
            const result = await sensorRuntime.runSensor(id, {
              force: opts?.force ?? false,
              ignoreBackoff: opts?.ignoreBackoff ?? true,
            })
            const snapshot = await sensorRuntime.getStatus(id)
            return {
              ...result,
              status: snapshot,
            }
          },
          catch: toServiceError,
        }),

      getUserPluginsSnapshot: () => Effect.sync(() => userPluginLoader.getSnapshot()),

      reloadUserPlugins: () =>
        Effect.tryPromise({
          try: () => withConnectorsConfigLock(directory, () => userPluginLoader.reloadUserPlugins()),
          catch: toServiceError,
        }),

      bindAgentPatrol: (executor) => {
        if (!options.runAgentPatrol) {
          sensorRuntime.setAgentPatrolExecutor(executor)
        }
      },

      listEnabledBrainTools: () =>
        Effect.tryPromise({
          try: () => collectEnabledConnectorBrainTools(connectorRegistry),
          catch: toServiceError,
        }),

      listReadOnlyPatrolTools: (connectorId, allowedToolNames) =>
        Effect.tryPromise({
          try: () => collectReadOnlyPatrolBrainTools(connectorRegistry, connectorId, allowedToolNames),
          catch: toServiceError,
        }),

      syncMcpJson: () =>
        Effect.tryPromise({
          try: () => syncMcpJsonToRegistry(directory, connectorRegistry, mcpPool),
          catch: toServiceError,
        }),
    })
  }))
}
