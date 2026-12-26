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
import { PiModelRuntime } from '../contexts/brain/pi-model-runtime.js'
import { BrainModelUpdates } from '../contexts/brain/brain-model-updates.js'
import { ModelsJsonStore } from '../contexts/brain/models-json-store.js'
import { ProviderAuthSessions } from '../contexts/brain/provider-auth-sessions.js'
import { LocalRuntimesProbe } from '../contexts/brain/local-runtimes-probe.js'
import { initializeSoul } from '../contexts/brain/soul.js'
import { OnboardingService } from '../contexts/brain/onboarding-service.js'
import { DecisionExecutionService } from '../contexts/brain/decision-execution.js'
import { OnboardingProposalGate } from '../contexts/brain/onboarding-proposal-gate.js'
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
import { DaemonConfig, defaultAgentHome } from '../platform/config.js'
import { AgentHomeLock, withAgentHomeWriterScope } from '../platform/agent-home-lock.js'
import { AgentHomeConfigLock } from '../platform/agent-home-config-lock.js'
import { HerdrGateway } from '../platform/herdr-gateway.js'
import { EventPubSub } from '../platform/event-pubsub.js'
import { PluginHost } from '../platform/plugin-host.js'
import { SqliteStore } from '../platform/sqlite-store.js'
import { desktopWeb } from './desktop-web.js'
import { createGateway } from './gateway.js'
import { scaffoldAgentHomeLayout } from './agent-home.js'
import { Pairing } from './pairing.js'
import { defaultPort, hostname } from './local-address.js'

export { defaultPort, hostname } from './local-address.js'

export interface DaemonOptions {
  /** Without an inference layer the daemon serves storage and APIs only; user messages get no reply. */
  inference?: Layer.Layer<BrainInference, never, PiModelRuntime>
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
  inference, config, clock, herdrPollIntervalMs, herdrGateway, commandRunner,
  miniApp, connectors, scheduleClock, memoryClock, proactiveClock, proactiveDecision, proactiveWorker,
}: DaemonOptions = {}) {
  const home = config
    ? AgentHomeLock.forDirectory(DaemonConfig.use((config) => Effect.succeed(config.directory))).pipe(Layer.provideMerge(config))
    : DaemonConfig.layer.pipe(Layer.provideMerge(AgentHomeLock.forDirectory(Effect.sync(defaultAgentHome))))
  const layout = Layer.effectDiscard(Effect.gen(function* () {
    const { directory } = yield* DaemonConfig
    const fence = yield* AgentHomeLock
    yield* Effect.promise(() => fence.initialize(() => scaffoldAgentHomeLayout(directory)))
  })).pipe(Layer.provideMerge(home))
  const storage = Layer.merge(SqliteStore.layer, AgentHomeConfigLock.layer).pipe(
    Layer.provideMerge(Layer.merge(layout, EventPubSub.layer)),
  )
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
  const modelRuntime = Layer.merge(PiModelRuntime.layer, Pairing.layer).pipe(Layer.provideMerge(withProactive))
  const modelSettings = Layer.mergeAll(BrainModelUpdates.layer, ModelsJsonStore.layer, LocalRuntimesProbe.layer)
    .pipe(Layer.provideMerge(modelRuntime))
  const modelServices = Layer.mergeAll(
    ProviderAuthSessions.layer, OnboardingService.layer, DecisionExecutionService.layer, OnboardingProposalGate.layer,
  ).pipe(Layer.provideMerge(modelSettings))
  const daemonLayer = inference
    ? brainLayer({ herdrPollIntervalMs, memoryIntervalMs: memoryClock?.intervalMs, now: memoryClock?.now })
      .pipe(Layer.provide(inference), Layer.provideMerge(modelServices))
    : modelServices
  const runtime = ManagedRuntime.make(clock ? daemonLayer.pipe(Layer.provideMerge(clock)) : daemonLayer)
  try {
    const app = await runtime.runPromise(withAgentHomeWriterScope(Effect.gen(function* () {
      const { directory, token, home, piAgentDir } = yield* DaemonConfig
      const lock = yield* AgentHomeLock
      const configLock = yield* AgentHomeConfigLock
      const decisionExecution = yield* DecisionExecutionService
      const models = yield* PiModelRuntime
      const providers = {
        updates: yield* BrainModelUpdates, files: yield* ModelsJsonStore, sessions: yield* ProviderAuthSessions,
        localRuntimes: yield* LocalRuntimesProbe,
      }
      const pairing = yield* Pairing
      const onboarding = yield* OnboardingService
      yield* Effect.promise(() => configLock.withWrite(() => initializeSoul(directory)))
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
        directory, home, piAgentDir, lock, models, providers, pairing, schedules, assets, herdr, codingClis, herdrOrchestration,
        proactive, presence, proactiveRuns: worker?.runs, onboarding, configLock, decisionExecution,
      })
    })).pipe(Scope.provide(runtime.scope)))
    return { app, runtime, stop: () => runtime.dispose() }
  } catch (error) {
    await runtime.dispose()
    throw error
  }
}

export async function startDaemon({
  port = defaultPort, webRoot, ...options
}: DaemonOptions & { port?: number; webRoot?: string } = {}) {
  const { app, runtime, stop } = await createDaemon(options)
  try {
    const server = await runtime.runPromise(Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.sync(() => createAdaptorServer({ fetch: webRoot ? desktopWeb(webRoot, app.fetch) : app.fetch })),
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
