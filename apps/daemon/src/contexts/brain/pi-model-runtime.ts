import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EffectiveBrainModel } from '@damiao/contracts'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import { Context, Effect, Layer, Schema } from 'effect'
import { AgentHomeLock } from '../../platform/agent-home-lock.js'
import { DaemonConfig } from '../../platform/config.js'
import { BrainModelConfigStore } from './model-config.js'
import { captureModelHttpError } from './model-request-errors.js'
import { makeModelTransport } from './model-transport.js'
import { makePiCredentials } from './pi-credentials.js'
import { configFileRevision } from './pi-config-files.js'
import { validateAndEscapeLiteralSecret } from './secret-input-guard.js'

export class PiModelRuntimeError extends Schema.TaggedError<PiModelRuntimeError>()('PiModelRuntimeError', {
  message: Schema.String,
}) {}

function loadDeviceId(directory: string, fence: AgentHomeLock['Service']): string {
  return fence.commit(() => {
    const path = join(directory, 'device-id')
    let fd: number
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const id = randomUUID()
      writeFileSync(path, `${id}\n`, { flag: 'wx', mode: 0o600 })
      return id
    }
    try {
      if (!fstatSync(fd).isFile()) throw new Error('Invalid device ID file')
      const id = readFileSync(fd, 'utf8').trim()
      if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(id)) throw new Error('Invalid device ID')
      fchmodSync(fd, 0o600)
      return id
    } finally { closeSync(fd) }
  })
}

export async function makePiModelRuntime(
  { directory, piAgentDir }: Pick<DaemonConfig['Service'], 'directory' | 'piAgentDir'>,
  fence: AgentHomeLock['Service'],
) {
  const { ModelRuntime, getAgentDir } = await import('@earendil-works/pi-coding-agent')
  const agentDir = piAgentDir ?? getAgentDir()
  const modelPath = join(agentDir, 'models.json')
  const authPath = join(agentDir, 'auth.json')
  const authWrites = new AsyncLocalStorage<{ revisions: Map<string, string>; settled: Promise<void> }>()
  const streamAuthWrites = new AsyncLocalStorage<{ provider: string; revisions: Map<string, string> }>()
  const pendingSyncs = new Set<Promise<void>>()
  let writeVersion = 0
  const credentials = makePiCredentials(authPath, fence, (before, after, refreshedProvider) => {
    writeVersion++
    const operation = authWrites.getStore()
    if (operation) {
      operation.revisions.set(before, after)
      pendingSyncs.add(operation.settled)
    }
    const stream = streamAuthWrites.getStore()
    if (stream && stream.provider === refreshedProvider) stream.revisions.set(before, after)
  })
  const configStore = new BrainModelConfigStore(directory, { agentDir })
  const deviceId = loadDeviceId(directory, fence)
  const transport = makeModelTransport(fence.signal)
  let runtimePromise: ReturnType<typeof ModelRuntime.create> | undefined
  const fileRevisions = () => ({
    models: configFileRevision(modelPath, 'models.json'),
    auth: configFileRevision(authPath, 'auth.json'),
  })
  let revision: ReturnType<typeof fileRevisions>
  const synchronizedWrites = new Map<string, string>()
  let refresh = Promise.resolve<unknown>(undefined)

  const enqueueSync = <A>(work: () => A | Promise<A>) => {
    const next = refresh.then(work)
    refresh = next.catch(() => {})
    return next
  }
  const synchronizeCredentials = async <A>(work: () => Promise<A>) => {
    let resolve!: () => void
    const settled = new Promise<void>((done) => { resolve = done })
    const revisions = new Map<string, string>()
    try {
      const result = await authWrites.run({ revisions, settled }, work)
      for (const [before, after] of revisions) synchronizedWrites.set(before, after)
      // Only acknowledge the SDK's own synchronized writes. Gaps in the chain
      // leave external edits (or failed synchronization) visible to getRuntime.
      for (let after = synchronizedWrites.get(revision.auth); after !== undefined; after = synchronizedWrites.get(revision.auth)) {
        synchronizedWrites.delete(revision.auth)
        revision.auth = after
      }
      return result
    } finally {
      pendingSyncs.delete(settled)
      resolve()
    }
  }
  const getRuntime = async (forceRefresh = false) => {
    if (!runtimePromise) {
      runtimePromise = (async () => {
        revision = fileRevisions()
        const runtime = await ModelRuntime.create({
          credentials, modelsPath: modelPath, allowModelNetwork: false, signal: fence.signal,
        })
        const stream = runtime.streamSimple.bind(runtime)
        // Pi's AgentSession and completeSimple both enter this public method.
        runtime.streamSimple = (model, context, options) => {
          const http = captureModelHttpError(options?.fetch ?? transport.fetch)
          const source = stream(model, context, {
            ...options, fetch: http.fetch,
            signal: options?.signal ? AbortSignal.any([options.signal, fence.signal]) : fence.signal,
          })
          const output = createAssistantMessageEventStream()
          void (async () => {
            for await (const event of source) {
              if (event.type === 'error' && event.reason === 'error') {
                const detail = await http.detail()
                if (detail) {
                  output.push({ ...event, error: { ...event.error, errorMessage: detail } })
                  return
                }
              }
              output.push(event)
            }
            output.end(await source.result())
          })()
          return output
        }
        return runtime
      })().catch((error) => { runtimePromise = undefined; throw error })
    }
    const runtime = await runtimePromise
    await enqueueSync(async () => {
      while (true) {
        // Wait only after an SDK write, never while a user is still logging in.
        if (pendingSyncs.size > 0) {
          await Promise.all(pendingSyncs)
          continue
        }
        const current = fileRevisions()
        if (current.models === revision.models && current.auth === revision.auth && !forceRefresh) return
        const version = writeVersion
        await runtime.refresh({ allowNetwork: false, signal: fence.signal })
        if (version !== writeVersion) {
          forceRefresh = true
          continue
        }
        revision = current
        synchronizedWrites.clear()
        return
      }
    })
    return runtime
  }
  return {
    configStore, deviceId, getRuntime, agentDir, directory, signal: fence.signal,
    refreshRuntime: () => getRuntime(true),
    // Request-specific guards can wrap the same direct transport instead of global fetch.
    fetch: transport.fetch,
    trackStreamAuthRefresh(provider: string) {
      const revisions = new Map<string, string>()
      // A preview may survive the calling stream's refresh, not writes from another login or stream.
      return {
        run: <A>(start: () => A) => streamAuthWrites.run({ provider, revisions }, start),
        matches: (before: string, after: string) => revisions.get(before) === after,
      }
    },
    async resolveModel(cwd = directory, { currentSnapshot = false } = {}) {
      const runtime = await getRuntime()
      const selection = await configStore.getEffectiveModel(cwd)
      const available = currentSnapshot ? runtime.getAvailableSnapshot()
        : await runtime.getAvailable(undefined, { signal: fence.signal })
      const providers = runtime.getProviders()
      const configured = providers.filter(({ id }) => runtime.hasConfiguredAuth(id) && runtime.getModels(id).length > 0)
      const { provider, modelId } = selection
      const authStatus = !provider || !modelId ? 'unconfigured'
        : !runtime.getPhysicalModel(provider, modelId) ? 'model_missing'
          : !runtime.hasConfiguredAuth(provider) ? 'auth_missing' : 'ready'
      const effectiveBrainModel = {
        ...selection, authStatus, modelReady: authStatus === 'ready', hasAnyConfiguredProvider: configured.length > 0,
      } satisfies EffectiveBrainModel
      return { effectiveBrainModel, available, configuredProviders: configured.length, totalProviders: providers.length }
    },
    async storeApiKey(provider: string, literal: string) {
      const key = validateAndEscapeLiteralSecret(literal)
      await credentials.modify(provider, async () => ({ type: 'api_key', key }), { signal: fence.signal })
    },
    async login(...[provider, type, interaction]: Parameters<Awaited<ReturnType<typeof getRuntime>>['login']>) {
      fence.assertOwner()
      const signal = interaction.signal ? AbortSignal.any([interaction.signal, fence.signal]) : fence.signal
      const runtime = await getRuntime()
      return synchronizeCredentials(() => runtime.login(provider, type, { ...interaction, signal }, {
        getDeviceId: () => deviceId, agentName: 'Damiao',
      }))
    },
    async logout(provider: string) {
      fence.assertOwner()
      const runtime = await getRuntime()
      return synchronizeCredentials(() => runtime.logout(provider, { signal: fence.signal }))
    },
    async close() {
      await transport.close()
      const runtime = await runtimePromise?.catch(() => undefined)
      await runtime?.settleCredentialWrites()
    },
  }
}

export class PiModelRuntime extends Context.Service<PiModelRuntime, Awaited<ReturnType<typeof makePiModelRuntime>>>()(
  '@damiao/daemon/PiModelRuntime',
) {
  static readonly layer = Layer.effect(this, Effect.gen(function* () {
    const config = yield* DaemonConfig
    const fence = yield* AgentHomeLock
    return yield* Effect.acquireRelease(Effect.tryPromise({
      try: () => makePiModelRuntime(config, fence),
      catch: () => new PiModelRuntimeError({ message: '无法初始化模型运行环境。' }),
    }), (runtime) => Effect.promise(runtime.close))
  }))
}
