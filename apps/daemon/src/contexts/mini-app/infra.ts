import { join } from 'node:path'
import { realpath } from 'node:fs/promises'
import { AgentHomeUnavailable, ConflictError, NotFoundError, ValidationError } from '@damiao/contracts'
import { Effect, Layer, Option, Scope } from 'effect'
import { CommandRunner } from '../../platform/command-runner.js'
import { DaemonConfig } from '../../platform/config.js'
import { HerdrGateway } from '../../platform/herdr-gateway.js'
import { PluginHost } from '../../platform/plugin-host.js'
import { SqliteStore } from '../../platform/sqlite-store.js'
import { AgentHomeLock, withAgentHomeWriterScope } from '../../platform/agent-home-lock.js'
import { Conversation } from '../conversation/domain.js'
import { makeAppCatalog } from './app-catalog.js'
import { makeAppRefresh } from './app-refresh.js'
import { MiniAppError, MiniAppHost, type MiniAppHostOptions, type MiniAppServiceError } from './domain.js'
import { makeEndpointDispatcher } from './endpoint-dispatch.js'
import { GithubReadPluginLayer } from './github-plugin.js'
import { HerdrReadPluginLayer } from './herdr-plugin.js'
import { makeHostBridge } from './host-bridge.js'
import { makeWorkerRuntime } from './worker-runtime.js'

export { proposeMiniAppTool } from './proposal-tool.js'

function wrapPromise<Value>(fn: () => Promise<Value>): Effect.Effect<Value, MiniAppServiceError> {
  return Effect.tryPromise({
    try: fn,
    catch(error) {
      if (
        error instanceof MiniAppError
        || error instanceof ValidationError
        || error instanceof NotFoundError
        || error instanceof ConflictError
        || error instanceof AgentHomeUnavailable
      ) {
        return error
      }
      return new MiniAppError({
        code: 'runtime_error',
        message: error instanceof Error ? error.message : String(error),
      })
    },
  })
}

export function makeMiniAppLayer(options: MiniAppHostOptions = {}) {
  return Layer.effect(MiniAppHost, withAgentHomeWriterScope(Effect.gen(function* () {
    const config = yield* DaemonConfig
    const fence = yield* AgentHomeLock
    const plugins = yield* PluginHost
    const conversation = yield* Conversation
    const storeOpt = Option.getOrUndefined(yield* Effect.serviceOption(SqliteStore))
    const scope = yield* Scope.Scope

    const appsRoot = join(config.directory, 'apps')
    const host = makeHostBridge(conversation, plugins)
    const directory = yield* Effect.promise(() => realpath(config.directory))
    const runtime = makeWorkerRuntime(plugins, host.proposeDecision, fence, directory, options)
    const dispatchEndpoint = makeEndpointDispatcher(config.directory, appsRoot, host, runtime, options.requestTimeoutMs)
    const refresh = makeAppRefresh(appsRoot, dispatchEndpoint, host.broadcastAppUpdated)
    const catalog = makeAppCatalog(appsRoot, host, runtime, refresh.refreshApp, options.publishVersionLink)

    yield* Effect.addFinalizer(() => Effect.sync(runtime.shutdown))
    yield* refresh.start(options, storeOpt, scope)

    return MiniAppHost.of({
      listEnabled: () => wrapPromise(catalog.listEnabledApps),
      listInstalled: () => wrapPromise(catalog.listInstalledApps),
      getApp: (appId) => wrapPromise(() => catalog.getApp(appId)),
      installVersion: (input) => wrapPromise(() => catalog.installVersion(input)),
      proposeEnable: (appId, version) => wrapPromise(() => catalog.proposeEnableVersion(appId, version)),
      enableVersion: (appId, version) => wrapPromise(() => catalog.enableVersion(appId, version)),
      rollback: (appId) => wrapPromise(() => catalog.rollbackApp(appId)),
      handleApprovedEnableDecision: (decision) => wrapPromise(() => catalog.handleApprovedEnableDecision(decision)),
      getUi: (appId) => wrapPromise(() => catalog.getUi(appId)),
      previewVersion: (appId, version) => wrapPromise(() => catalog.previewVersion(appId, version)),
      invokeHttp: (input) => wrapPromise(() => dispatchEndpoint(input)),
      refreshApp: (appId, reason) => wrapPromise(() => refresh.refreshApp(appId, reason)),
      activeWorkerCount: () => Effect.sync(runtime.activeWorkerCount),
    })
  })))
}

export const MiniAppHostLive = makeMiniAppLayer().pipe(
  Layer.provide(Layer.merge(GithubReadPluginLayer, HerdrReadPluginLayer).pipe(Layer.provide(HerdrGateway.layer), Layer.provide(CommandRunner.live))),
)
