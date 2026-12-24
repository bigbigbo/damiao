import { ConflictError, NotFoundError, ValidationError, type DomainError, type SourceId } from '@damiao/contracts'
import { Effect, Layer, Option } from 'effect'
import { CommandRunner } from '../../platform/command-runner.js'
import { DaemonConfig } from '../../platform/config.js'
import { withAgentHomeWriterScope } from '../../platform/agent-home-lock.js'
import { HerdrGateway, makeHerdrGateway } from '../../platform/herdr-gateway.js'
import { SqliteStore } from '../../platform/sqlite-store.js'
import { readPreferences } from '../proactive/preferences.js'
import type { AgentPatrolExecutor } from './agent-patrol.js'
import { probeLocalClis, type LocalCliExecutableLookup } from './cli-probes.js'
import { ComposioManager, type ComposioClientFactory } from './composio.js'
import { withConnectorsConfigLock } from './config.js'
import { AmbientConnectorError, AmbientContextService, type ConnectorServiceError } from './domain.js'
import { McpClientPool, syncMcpJsonToRegistry } from './mcp-pool.js'
import { migrateLegacyConnectorsConfig } from './migration.js'
import { UserPluginLoader } from './plugin-loader.js'
import { createConnectorSensorPresets } from './presets/index.js'
import { ConnectorRegistry, SensorReadOnlyViolationError } from './registry.js'
import { SensorRuntime, type SensorIngestPayload, type SensorIngestStats } from './sensor-runtime.js'
import { evictOverflowFragmentsInTx, ingestAmbientFragmentsInTx, readColdIndexCounts, searchAmbientFragments } from './sqlite.js'
import { collectEnabledConnectorBrainTools, collectReadOnlyPatrolBrainTools } from './tool-bridge.js'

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

function toServiceError(error: unknown): ConnectorServiceError {
  if (error instanceof SensorReadOnlyViolationError || error instanceof AmbientConnectorError) return error
  return toDomainError(error)
}

function toDomainError(error: unknown): DomainError {
  if (error instanceof ValidationError || error instanceof NotFoundError || error instanceof ConflictError) return error
  return new ValidationError({ message: error instanceof Error ? error.message : String(error) })
}

export function makeAmbientContextLayer(options: AmbientConnectorsOptions = {}) {
  return Layer.effect(AmbientContextService, withAgentHomeWriterScope(Effect.gen(function* () {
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

    const mcpPool = new McpClientPool()
    const connectorRegistry = new ConnectorRegistry({ directory, mcpPool })

    const handleSensorIngest = async (payload: SensorIngestPayload): Promise<SensorIngestStats> => {
      const now = new Date(payload.receivedAt)
      const safeNow = Number.isNaN(now.getTime()) ? new Date() : now
      const maxFragments = await sensorRuntime.getMaxFragments().catch(() => 5000)
      if (payload.fragments.length === 0) return { insertedCount: 0, deduplicatedCount: 0, evictedCount: 0 }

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
      return { insertedCount: batch.inserted.length, deduplicatedCount: batch.deduplicatedCount, evictedCount: batch.evictedCount }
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

    yield* Effect.promise(() =>
      migrateLegacyConnectorsConfig(directory).catch((error) => {
        console.warn('[Connectors] Legacy migration skipped:', error instanceof Error ? error.message : String(error))
      }),
    )

    const presets = createConnectorSensorPresets({ runner, fetchImpl, sensorRuntime, findGhExecutable: options.findGhExecutable })
    function installConnectorPreset(id: SourceId) {
      const preset = presets.connectors.find((item) => item.id === id)
      if (preset && !connectorRegistry.getPlugin(id)) connectorRegistry.register(preset)
    }
    function installSensorPreset(id: SourceId, connectorId?: SourceId | null) {
      const preset = presets.sensors.find((item) => item.id === id)
      if (!preset || sensorRuntime.getPlugin(id)) return
      const binding = connectorId === undefined ? preset.connectorId : connectorId
      if (binding) installConnectorPreset(binding)
      sensorRuntime.register(preset)
    }
    yield* Effect.promise(async () => {
      // Check persisted entries before registering: registered presets synthesize disabled defaults.
      for (const preset of presets.connectors) {
        const config = await connectorRegistry.getRawConfig(preset.id).catch(() => null)
        if (config?.kind === preset.kind) installConnectorPreset(preset.id)
      }
      for (const preset of presets.sensors) {
        const config = await sensorRuntime.getRawConfig(preset.id).catch(() => null)
        if (config) installSensorPreset(preset.id, config.connectorId)
      }
    })

    yield* Effect.promise(() => composio.rehydrate().catch((error) => {
      console.warn('[Composio] Restore skipped:', error instanceof Error ? error.message : String(error))
    }))
    yield* Effect.promise(() =>
      syncMcpJsonToRegistry(directory, connectorRegistry, mcpPool).catch((error) => {
        console.warn('[Connectors] mcp.json sync skipped:', error instanceof Error ? error.message : String(error))
      }),
    )

    // Load user plugins without starting push sensors here; lifecycle startup honors autoPoll.
    const startupPluginTimeoutMs = Math.max(50, options.pluginStartupTimeoutMs ?? 10_000)
    yield* Effect.promise(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const reloadPromise = userPluginLoader.reloadUserPlugins({ startEnabledPushSensors: false })
      void reloadPromise.catch(() => {})
      try {
        await Promise.race([
          reloadPromise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`Startup user plugin reload exceeded ${startupPluginTimeoutMs}ms`)), startupPluginTimeoutMs)
          }),
        ])
      } catch (error) {
        console.warn('[Connectors] User plugin reload skipped:', error instanceof Error ? error.message : String(error))
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    })

    yield* Effect.acquireRelease(
      Effect.promise(async () => {
        if (options.autoPoll) {
          sensorRuntime.startScheduler(options.pollTickMs ?? 10_000)
          await sensorRuntime.startPushSensors()
        }
      }),
      () => Effect.promise(async () => {
        connectorRegistry.closeMcpDiscovery()
        sensorRuntime.stopScheduler()
        await sensorRuntime.stopPushSensors()
        await mcpPool.closeAll()
      }),
    )

    const readMaxFragments = () => Effect.tryPromise({ try: () => sensorRuntime.getMaxFragments(), catch: toDomainError })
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

      getColdIndex: () => Effect.gen(function* () {
        const maxFragments = yield* readMaxFragments()
        const counts = yield* store.read(readColdIndexCounts)
        return { maxFragments, ...counts }
      }),
      updateColdIndex: ({ maxFragments }) => Effect.gen(function* () {
        yield* Effect.tryPromise({
          try: () => withConnectorsConfigLock(directory, () => sensorRuntime.setMaxFragments(maxFragments)),
          catch: toDomainError,
        })
        return yield* store.write((tx) => {
          const evictedCount = evictOverflowFragmentsInTx(tx, maxFragments)
          tx.appendEvent({
            type: 'connectors.config_updated',
            entityId: 'cold-index',
            version: 1,
            summary: { maxFragments, evictedCount },
          })
          return { maxFragments, ...readColdIndexCounts(tx.db) }
        })
      }),
      search: (searchOpts) => store.read((db) => searchAmbientFragments(db, searchOpts)),
      verify: (target, signal) => sensorRuntime.verify(target, signal),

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
            installSensorPreset(id, patch.connectorId)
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
            return { ...result, status: snapshot }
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
        if (!options.runAgentPatrol) sensorRuntime.setAgentPatrolExecutor(executor)
      },
      listEnabledBrainTools: () => Effect.tryPromise({
        try: () => collectEnabledConnectorBrainTools(connectorRegistry),
        catch: toServiceError,
      }),
      listReadOnlyPatrolTools: (connectorId, allowedToolNames) => Effect.tryPromise({
        try: () => collectReadOnlyPatrolBrainTools(connectorRegistry, connectorId, allowedToolNames),
        catch: toServiceError,
      }),
      syncMcpJson: () => Effect.tryPromise({
        try: () => syncMcpJsonToRegistry(directory, connectorRegistry, mcpPool),
        catch: toServiceError,
      }),
    })
  })))
}
