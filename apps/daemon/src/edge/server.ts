import { once } from 'node:events'
import { createAdaptorServer } from '@hono/node-server'
import { Clock, Effect, Layer, ManagedRuntime, Option, Scope } from 'effect'
import { AssetsService } from '../contexts/assets/index.js'
import { readBackgroundTokenCap } from '../contexts/brain/background.js'
import { CapabilitySettings } from '../contexts/brain/capabilities.js'
import { HerdrObserver } from '../contexts/brain/herdr-observer.js'
import { BrainInference, BrainService } from '../contexts/brain/domain.js'
import { HerdrOrchestrationService } from '../contexts/brain/herdr-dispatch.js'
import { brainLayer } from '../contexts/brain/infra.js'
import { initializeSoul } from '../contexts/brain/soul.js'
import { CodingCliProbe } from '../contexts/connectors/cli-probes.js'
import { AmbientContextService } from '../contexts/connectors/domain.js'
import { makeAmbientContextLayer, type AmbientConnectorsOptions } from '../contexts/connectors/index.js'
import { ConversationSqlite } from '../contexts/conversation/infra.js'
import {
  collectMiniAppBriefing, GithubReadPluginLayer, HerdrReadPluginLayer, makeMiniAppLayer, MiniAppHost, type MiniAppHostOptions,
} from '../contexts/mini-app/index.js'
import { NativeDecision } from '../contexts/proactive/decision-native.js'
import { ProactiveService } from '../contexts/proactive/service.js'
import { createProactivePresence } from '../contexts/proactive/presence.js'
import { makeProactiveWorker, type ProactiveWorkerOptions } from '../contexts/proactive/worker.js'
import { makeSchedules, Schedules } from '../contexts/schedules/infra.js'
import { CommandRunner } from '../platform/command-runner.js'
import { DaemonConfig } from '../platform/config.js'
import { HerdrGateway } from '../platform/herdr-gateway.js'
import { EventPubSub } from '../platform/event-pubsub.js'
import { PluginHost } from '../platform/plugin-host.js'
import { SqliteStore } from '../platform/sqlite-store.js'
import { createGateway } from './gateway.js'

export const hostname = '127.0.0.1'
export const defaultPort = 17471

export interface DaemonOptions {
  /** Without an inference layer the daemon serves storage and APIs only; user messages get no reply. */
  inference?: Layer.Layer<BrainInference>
  config?: Layer.Layer<DaemonConfig>
  /** Installs an optional Effect Clock reference (for example TestClock.layer()). */
  clock?: Layer.Layer<never>
  herdrPollIntervalMs?: number
  herdrGateway?: Layer.Layer<HerdrGateway>
  commandRunner?: Layer.Layer<CommandRunner>
  miniApp?: MiniAppHostOptions
  connectors?: AmbientConnectorsOptions
  scheduleClock?: Parameters<typeof makeSchedules>[1]
  memoryClock?: { intervalMs?: number; now?: () => Date }
  proactiveClock?: () => Date
  proactiveDecision?: Layer.Layer<NativeDecision>
  proactiveWorker?: Omit<ProactiveWorkerOptions, 'tokenCap'> & { tokenCap?: number }
}

export async function createDaemon({
  inference, config = DaemonConfig.layer, clock, herdrPollIntervalMs, herdrGateway, commandRunner,
  miniApp, connectors, scheduleClock, memoryClock, proactiveClock, proactiveDecision, proactiveWorker,
}: DaemonOptions = {}) {
  const storage = SqliteStore.layer.pipe(Layer.provideMerge(Layer.merge(config, EventPubSub.layer)))
  const conversationAndPlugins = Layer.merge(ConversationSqlite, PluginHost.layer).pipe(Layer.provideMerge(storage))
  const runner = commandRunner ?? CommandRunner.live
  const cliProbes = CodingCliProbe.layer.pipe(Layer.provide(runner))
  const base = Layer.mergeAll(runner, cliProbes, herdrGateway ?? HerdrGateway.runtimeLayer.pipe(Layer.provide(runner))).pipe(
    Layer.provideMerge(conversationAndPlugins),
  )
  const core = Layer.mergeAll(
    makeMiniAppLayer(miniApp).pipe(Layer.provide(Layer.merge(GithubReadPluginLayer, HerdrReadPluginLayer))),
    makeAmbientContextLayer(connectors),
    Schedules.layer(scheduleClock),
    AssetsService.layer,
    HerdrOrchestrationService.layer,
  ).pipe(Layer.provideMerge(base))
  const withProactive = Layer.merge(ProactiveService.layer(proactiveClock), proactiveDecision ?? NativeDecision.layer())
    .pipe(Layer.provideMerge(core))
  const daemonLayer = inference
    ? brainLayer({ herdrPollIntervalMs, memoryIntervalMs: memoryClock?.intervalMs, now: memoryClock?.now })
      .pipe(Layer.provide(inference), Layer.provideMerge(withProactive))
    : withProactive
  const runtime = ManagedRuntime.make(clock ? daemonLayer.pipe(Layer.provideMerge(clock)) : daemonLayer)
  try {
    const app = await runtime.runPromise(Effect.gen(function* () {
      const { directory, token, home, piAgentDir } = yield* DaemonConfig
      yield* Effect.promise(() => initializeSoul(directory))
      const proactive = yield* ProactiveService
      yield* proactive.initialize()
      const herdr = yield* HerdrGateway
      const codingClis = yield* CodingCliProbe
      const herdrOrchestration = yield* HerdrOrchestrationService
      yield* Effect.promise(() => herdrOrchestration.reconcileAtStartup())
      if (!inference) {
        const store = yield* SqliteStore
        const capabilities = new CapabilitySettings(directory, home, piAgentDir)
        const observer = new HerdrObserver(store, herdr, () => {
          try { return capabilities.herdrEnabled() } catch { return false }
        }, undefined, herdrPollIntervalMs)
        yield* Effect.acquireRelease(Effect.sync(() => observer.start()), () => Effect.promise(() => observer.stop()))
      }
      yield* collectMiniAppBriefing(yield* MiniAppHost, yield* SqliteStore).pipe(Effect.ignore)
      const schedules = yield* Schedules
      yield* Effect.acquireRelease(Effect.promise(() => schedules.start()), () => Effect.promise(() => schedules.stop()))
      const assets = yield* AssetsService
      yield* Effect.try(() => assets.start()).pipe(Effect.catch((error) => Effect.logWarning('Asset index sync failed', error)))
      const brain = Option.getOrUndefined(yield* Effect.serviceOption(BrainService))
      const presence = createProactivePresence()
      const workerClock = yield* Clock.Clock
      const worker = proactiveWorker && brain ? makeProactiveWorker({
        directory, piAgentDir, store: yield* SqliteStore, ambient: yield* AmbientContextService, project: proactive.project, presence,
        activeTurns: brain.activeTurns, hasStreams: presence.hasStreams, agent: brain.proactiveAgent, decision: yield* NativeDecision,
      }, {
        ...proactiveWorker, now: proactiveWorker.now ?? (() => new Date(workerClock.currentTimeMillisUnsafe())),
        tokenCap: proactiveWorker.tokenCap ?? (yield* Effect.promise(() => readBackgroundTokenCap(directory))),
      }) : null
      if (worker) yield* worker.start()
      return createGateway(runtime, token, brain, {
        directory, home, piAgentDir, schedules, assets, herdr, codingClis, herdrOrchestration, proactive, presence, proactiveRuns: worker?.runs,
      })
    }).pipe(Scope.provide(runtime.scope)))
    return { app, runtime, stop: () => runtime.dispose() }
  } catch (error) {
    await runtime.dispose()
    throw error
  }
}

export async function startDaemon({ port = defaultPort, ...options }: DaemonOptions & { port?: number } = {}) {
  const { app, runtime, stop } = await createDaemon(options)
  try {
    const server = await runtime.runPromise(Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.sync(() => createAdaptorServer({ fetch: app.fetch })),
        (server) => Effect.promise(() => new Promise<void>((resolve, reject) => {
          if (!server.listening) return resolve()
          server.close((error) => error ? reject(error) : resolve())
          if ('closeAllConnections' in server) server.closeAllConnections()
        })),
      )
      yield* Effect.promise(() => {
        const listening = once(server, 'listening')
        server.listen(port, hostname)
        return listening
      })
      return server
    }).pipe(Scope.provide(runtime.scope)))
    return { server, runtime, stop }
  } catch (error) {
    await stop()
    throw error
  }
}
