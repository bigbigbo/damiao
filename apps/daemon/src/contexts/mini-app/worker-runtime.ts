import { spawn, type ChildProcess } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentHomeUnavailable, type DecisionId, type JsonValue, type MiniAppId, type MiniAppManifest } from '@damiao/contracts'
import { Effect } from 'effect'
import type { AgentHomeLock } from '../../platform/agent-home-lock.js'
import { mkdirSync } from '../../platform/fenced-files.js'
import type { PluginHost } from '../../platform/plugin-host.js'
import { MiniAppError, isReadOnlyCapability, type MiniAppInvokeInput, type MiniAppInvokeResult } from './domain.js'
import { resolveCurrentVersion } from './app-storage.js'
import { asJsonObject, type makeHostBridge } from './host-bridge.js'
import { applyStorageOperation, decodeStorageOperation } from './worker-storage.js'

const WORKER_RUNNER_PATH = fileURLToPath(new URL('./worker-runner.mjs', import.meta.url))
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000
const DEFAULT_IDLE_TIMEOUT_MS = 60_000

interface PendingWorkerRequest {
  readonly resolve: (value: MiniAppInvokeResult) => void
  readonly reject: (error: MiniAppError | AgentHomeUnavailable) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly epoch: number
  gatedDecisionId?: DecisionId
}

interface ManagedWorker {
  readonly appId: MiniAppId
  readonly version: string
  readonly manifest: MiniAppManifest
  readonly child: ChildProcess
  readonly ready: Promise<void>
  readonly rejectReady: (error: MiniAppError) => void
  readonly inFlight: Map<string, PendingWorkerRequest>
  startupTimer: ReturnType<typeof setTimeout> | null
  idleTimer: ReturnType<typeof setTimeout> | null
  disposed: boolean
  lastError: string | null
}

export function makeWorkerRuntime(
  plugins: PluginHost['Service'],
  proposeDecision: ReturnType<typeof makeHostBridge>['proposeDecision'],
  fence: AgentHomeLock['Service'],
  directory: string,
  options: { readonly requestTimeoutMs?: number; readonly idleTimeoutMs?: number },
) {
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  const workers = new Map<string, ManagedWorker>()
  const versionEpochs = new Map<string, number>()
  const switchingApps = new Set<string>()
  let requestCounter = 0
  let closed = false
  const unavailable = () => new AgentHomeUnavailable({ message: 'Mini-App worker is unavailable. Restart the daemon.' })

  function assertAvailable() {
    if (closed) throw unavailable()
    fence.assertOwner()
  }

  function shutdown() {
    if (closed) return
    closed = true
    fence.signal.removeEventListener('abort', shutdown)
    for (const worker of workers.values()) disposeWorker(worker, 'SIGKILL')
  }

  if (fence.signal.aborted) shutdown()
  else fence.signal.addEventListener('abort', shutdown, { once: true })

  function getVersionEpoch(appId: string): number {
    return versionEpochs.get(appId) ?? 0
  }

  function bumpVersionEpoch(appId: string): number {
    const next = getVersionEpoch(appId) + 1
    versionEpochs.set(appId, next)
    return next
  }

  function isVersionStateCurrent(appId: string, expectedEpoch: number): boolean {
    return !switchingApps.has(appId) && getVersionEpoch(appId) === expectedEpoch
  }

  function assertVersionEpochCurrent(appId: MiniAppId, expectedEpoch: number) {
    assertAvailable()
    if (!isVersionStateCurrent(appId, expectedEpoch)) {
      throw new MiniAppError({
        code: 'crashed',
        message: `Mini-App "${appId}" switched active version while request was in progress; please retry`,
      })
    }
  }

  function disposeWorker(
    worker: ManagedWorker,
    signal: NodeJS.Signals | null = 'SIGTERM',
    reason?: string,
  ) {
    if (workers.get(worker.appId) === worker) {
      workers.delete(worker.appId)
    }
    worker.disposed = true
    if (worker.startupTimer) {
      clearTimeout(worker.startupTimer)
      worker.startupTimer = null
    }
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer)
      worker.idleTimer = null
    }
    const message = reason
      ?? worker.lastError
      ?? `Mini-App "${worker.appId}" worker process terminated before completing request.`
    worker.rejectReady(new MiniAppError({ code: 'crashed', message }))
    for (const [reqId, pending] of worker.inFlight) {
      clearTimeout(pending.timer)
      worker.inFlight.delete(reqId)
      pending.reject(closed ? unavailable() : new MiniAppError({ code: 'crashed', message }))
    }
    if (signal && !worker.child.killed && worker.child.exitCode === null && worker.child.signalCode === null) {
      try {
        worker.child.kill(signal)
      } catch {
        // Process may have already exited.
      }
      if (signal !== 'SIGKILL') {
        const forceKill = setTimeout(() => {
          if (worker.child.exitCode === null && worker.child.signalCode === null) {
            try {
              worker.child.kill('SIGKILL')
            } catch {
              // Ignore if already dead.
            }
          }
        }, 500)
        forceKill.unref()
      }
    }
  }

  function scheduleIdleReclaim(worker: ManagedWorker) {
    if (worker.disposed || worker.inFlight.size > 0) return
    if (worker.idleTimer) clearTimeout(worker.idleTimer)
    worker.idleTimer = setTimeout(() => {
      if (workers.get(worker.appId) === worker && worker.inFlight.size === 0) {
        disposeWorker(worker, 'SIGTERM')
      }
    }, idleTimeoutMs)
    worker.idleTimer.unref()
  }

  function isWorkerChannelOpen(worker: ManagedWorker): boolean {
    return (
      !closed && !worker.disposed
      && worker.child.exitCode === null
      && worker.child.signalCode === null
      && worker.child.connected
      && typeof worker.child.send === 'function'
    )
  }

  function sendWorkerReply(
    worker: ManagedWorker,
    reqId: string,
    payload: Record<string, unknown>,
  ): boolean {
    if (!reqId || !worker.inFlight.has(reqId) || !isWorkerChannelOpen(worker)) {
      return false
    }
    try {
      worker.child.send(payload, () => {
        // Swallow late IPC channel-close errors; worker exit/timeout handlers own request settlement.
      })
      return true
    } catch {
      return false
    }
  }

  function spawnWorker(
    appId: MiniAppId,
    version: string,
    manifest: MiniAppManifest,
    serverEntryPath: string,
    dataDir: string,
    versionDir: string,
  ): ManagedWorker {
    // Strictly stripped environment: zero host secrets, zero DAMIAO_TOKEN, cwd locked to data/.
    const sanitizedEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      // process.execPath is the desktop executable under Electron. Keep its child in Node mode.
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      DAMIAO_APP_ID: appId,
      DAMIAO_APP_VERSION: version,
      DAMIAO_APP_DATA_DIR: dataDir,
      DAMIAO_APP_ENTRY: serverEntryPath,
      DAMIAO_APP_PERMISSIONS: JSON.stringify(manifest.permissions),
    }

    const child = spawn(process.execPath, [
      '--permission',
      `--allow-fs-read=${WORKER_RUNNER_PATH}`,
      `--allow-fs-read=${versionDir}/*`,
      `--allow-fs-read=${dataDir}/*`,
      WORKER_RUNNER_PATH,
    ], {
      cwd: dataDir,
      env: sanitizedEnv,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })

    let resolveReady!: () => void
    let rejectReady!: (error: MiniAppError) => void
    const ready = new Promise<void>((resolveFn, rejectFn) => {
      resolveReady = resolveFn
      rejectReady = rejectFn
    })
    // Avoid unhandled rejection if caller checks later or worker exits immediately.
    ready.catch(() => {})

    const worker: ManagedWorker = {
      appId,
      version,
      manifest,
      child,
      ready,
      rejectReady,
      inFlight: new Map(),
      startupTimer: null,
      idleTimer: null,
      disposed: false,
      lastError: null,
    }

    worker.startupTimer = setTimeout(() => {
      worker.startupTimer = null
      if (!worker.disposed) {
        worker.lastError = `Mini-App "${appId}" worker timed out during startup.`
        rejectReady(new MiniAppError({ code: 'timeout', message: worker.lastError }))
        disposeWorker(worker, 'SIGKILL', worker.lastError)
      }
    }, requestTimeoutMs)
    worker.startupTimer.unref()

    let stderrTail = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-2000)
    })

    child.on('message', (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return
      const msg = raw as Record<string, unknown>

      if (msg.type === 'storage_call') {
        const { callId, requestId } = msg
        if (typeof callId !== 'string' || typeof requestId !== 'string' || !isWorkerChannelOpen(worker)) return
        const pending = worker.inFlight.get(requestId)
        if (!pending || workers.get(appId) !== worker) return
        let result: JsonValue
        try {
          assertVersionEpochCurrent(appId, pending.epoch)
          const input = decodeStorageOperation(msg.operation)
          result = fence.commit(() => applyStorageOperation(dataDir, input))
        } catch {
          sendWorkerReply(worker, requestId, {
            type: 'storage_result', callId, ok: false, error: 'Mini-App storage operation rejected.',
          })
          return
        }
        sendWorkerReply(worker, requestId, { type: 'storage_result', callId, ok: true, result })
        return
      }

      if (msg.type === 'ready') {
        if (worker.startupTimer) {
          clearTimeout(worker.startupTimer)
          worker.startupTimer = null
        }
        resolveReady()
        scheduleIdleReclaim(worker)
        return
      }

      if (msg.type === 'startup_error' || msg.type === 'fatal') {
        if (worker.startupTimer) {
          clearTimeout(worker.startupTimer)
          worker.startupTimer = null
        }
        const detail = typeof msg.message === 'string' ? msg.message : 'Mini-App worker crashed'
        worker.lastError = detail
        rejectReady(new MiniAppError({ code: 'crashed', message: detail }))
        disposeWorker(worker, 'SIGTERM', detail)
        return
      }

      if (msg.type === 'response') {
        const reqId = String(msg.id ?? '')
        const pending = worker.inFlight.get(reqId)
        if (!pending) return
        clearTimeout(pending.timer)
        worker.inFlight.delete(reqId)
        scheduleIdleReclaim(worker)

        if (pending.gatedDecisionId) {
          pending.resolve({
            kind: 'pending_decision',
            decisionId: pending.gatedDecisionId,
            decisionKind: 'external_write',
          })
          return
        }

        if (msg.ok === true) {
          pending.resolve({
            kind: 'response',
            status: typeof msg.status === 'number' ? msg.status : 200,
            body: (msg.body as JsonValue) ?? null,
            mutated: false,
          })
        } else {
          pending.reject(new MiniAppError({
            code: 'runtime_error',
            message: typeof msg.error === 'string' ? msg.error : 'Mini-App handler failed',
          }))
        }
        return
      }

      if (msg.type === 'host_call') {
        const callId = String(msg.callId ?? '')
        const reqId = String(msg.requestId ?? '')
        const capability = String(msg.capability ?? '')
        const params = msg.params
        if (!reqId || !worker.inFlight.has(reqId) || !isWorkerChannelOpen(worker)) return

        void (async () => {
          try {
            assertAvailable()
            if (!manifest.permissions.includes(capability)) {
              sendWorkerReply(worker, reqId, {
                type: 'host_result',
                callId,
                ok: false,
                error: `Permission denied: "${capability}" is not declared in manifest.permissions`,
              })
              return
            }

            // Non-read capabilities are NEVER executed directly; route through host Decision gate!
            if (!isReadOnlyCapability(capability)) {
              const proposal: Record<string, JsonValue> = {
                title: `${manifest.name} · 宿主权限操作确认`,
                appId: manifest.id,
                appName: manifest.name,
                version,
                capability,
                action: capability,
                target: `${manifest.id}:${capability}`,
                draft: JSON.stringify(params ?? {}, null, 2),
                payload: (params as JsonValue) ?? null,
              }
              const decision = await proposeDecision('external_write', proposal)
              const pendingReq = worker.inFlight.get(reqId)
              if (!pendingReq || worker.disposed) return
              pendingReq.gatedDecisionId = decision.id
              sendWorkerReply(worker, reqId, {
                type: 'host_result',
                callId,
                ok: true,
                result: { status: 'pending_decision', decisionId: decision.id },
              })
              return
            }

            const registered = await Effect.runPromise(plugins.get(capability))
            if (typeof registered !== 'function') {
              sendWorkerReply(worker, reqId, {
                type: 'host_result',
                callId,
                ok: false,
                error: `Host capability "${capability}" is not registered`,
              })
              return
            }
            const result = await (registered as (input: unknown) => unknown)(params)
            sendWorkerReply(worker, reqId, { type: 'host_result', callId, ok: true, result: result ?? null })
          } catch (error) {
            sendWorkerReply(worker, reqId, {
              type: 'host_result',
              callId,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        })()
        return
      }

      if (msg.type === 'gate_request') {
        const callId = String(msg.callId ?? '')
        const reqId = String(msg.requestId ?? '')
        if (!reqId || !worker.inFlight.has(reqId) || !isWorkerChannelOpen(worker)) return
        const proposalObj = asJsonObject(msg.proposal)
        const enrichedProposal: Record<string, JsonValue> = {
          title: typeof proposalObj.title === 'string'
            ? proposalObj.title
            : `${manifest.name} · 外部写入确认`,
          appId: manifest.id,
          appName: manifest.name,
          version,
          ...proposalObj,
        }

        void (async () => {
          try {
            assertAvailable()
            const decision = await proposeDecision('external_write', enrichedProposal)
            const pendingReq = worker.inFlight.get(reqId)
            if (!pendingReq || worker.disposed) return
            pendingReq.gatedDecisionId = decision.id
            sendWorkerReply(worker, reqId, {
              type: 'gate_result',
              callId,
              ok: true,
              pending: { status: 'pending_decision', decisionId: decision.id },
            })
          } catch (error) {
            sendWorkerReply(worker, reqId, {
              type: 'gate_result',
              callId,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        })()
      }
    })

    child.on('disconnect', () => {
      const reason = worker.lastError ?? `Mini-App "${appId}" IPC channel disconnected`
      worker.lastError = reason
      disposeWorker(worker, 'SIGTERM', reason)
    })

    child.on('error', (error) => {
      const detail = error instanceof Error ? error.message : String(error)
      worker.lastError = worker.lastError ?? detail
      if (worker.disposed) return
      if (!isWorkerChannelOpen(worker)) {
        disposeWorker(worker, 'SIGTERM', detail)
        return
      }
      rejectReady(new MiniAppError({ code: 'crashed', message: detail }))
    })

    child.on('exit', (code, sig) => {
      const reason = worker.lastError
        ?? (stderrTail.trim()
          ? `Mini-App "${appId}" crashed: ${stderrTail.trim().split('\n').at(-1)}`
          : `Mini-App "${appId}" exited unexpectedly (code=${code}, signal=${sig})`)
      disposeWorker(worker, null, reason)
    })

    const previous = workers.get(appId)
    if (previous && previous !== worker) {
      disposeWorker(previous, 'SIGTERM')
    }
    workers.set(appId, worker)
    return worker
  }

  async function getOrSpawnWorker(
    appId: MiniAppId,
    appDir: string,
    version: string,
    expectedEpoch: number,
    manifest: MiniAppManifest,
    serverEntryPath: string,
    dataDir: string,
    versionDir: string,
  ): Promise<ManagedWorker> {
    assertAvailable()
    const expectedDir = join(directory, 'apps', appId, 'data')
    fence.commit(() => {
      if (realpathSync(appDir) !== join(directory, 'apps', appId)) throw unavailable()
      mkdirSync(dataDir, { recursive: true })
    })
    dataDir = await realpath(dataDir)
    assertVersionEpochCurrent(appId, expectedEpoch)
    if (dataDir !== expectedDir) throw unavailable()

    for (let attempt = 0; attempt < 2; attempt += 1) {
      assertVersionEpochCurrent(appId, expectedEpoch)
      const existing = workers.get(appId)
      if (existing && existing.version === version && isWorkerChannelOpen(existing)) {
        if (existing.idleTimer) {
          clearTimeout(existing.idleTimer)
          existing.idleTimer = null
        }
        let readyError: unknown = null
        try {
          await existing.ready
        } catch (error) {
          readyError = error
        }
        assertVersionEpochCurrent(appId, expectedEpoch)
        if (!readyError && workers.get(appId) === existing && isWorkerChannelOpen(existing)) {
          if (existing.idleTimer) {
            clearTimeout(existing.idleTimer)
            existing.idleTimer = null
          }
          return existing
        }
        if (!existing.disposed) {
          disposeWorker(existing, 'SIGTERM')
        }
        // Bounded retry: a caller that joined an existing startup retries at most once,
        // re-reading `workers.get(appId)` to coalesce onto any replacement already starting.
        if (attempt === 0) {
          continue
        }
        if (readyError instanceof MiniAppError) throw readyError
        throw new MiniAppError({
          code: 'crashed',
          message: existing.lastError ?? `Mini-App "${appId}" worker failed before becoming ready`,
        })
      }

      if (existing) {
        if (existing.version !== version) {
          if (attempt > 0) {
            throw new MiniAppError({
              code: 'crashed',
              message: `Mini-App "${appId}" switched to version "${existing.version}" during startup`,
            })
          }
          // Never blindly evict a different-version worker even on attempt 0: verify disk symlink & epoch first.
          const diskVersion = await resolveCurrentVersion(appDir)
          assertVersionEpochCurrent(appId, expectedEpoch)
          if (diskVersion !== version) {
            throw new MiniAppError({
              code: 'crashed',
              message: `Mini-App "${appId}" active version changed from "${version}" to "${diskVersion ?? 'none'}"`,
            })
          }
          if (workers.get(appId) === existing) {
            disposeWorker(existing, 'SIGTERM')
          } else {
            continue
          }
        } else {
          disposeWorker(existing, 'SIGTERM')
        }
      }

      assertVersionEpochCurrent(appId, expectedEpoch)
      const spawned = fence.commit(() => spawnWorker(appId, version, manifest, serverEntryPath, dataDir, versionDir))
      await spawned.ready.catch((error) => { assertAvailable(); throw error })
      assertAvailable()
      if (!isVersionStateCurrent(appId, expectedEpoch)) {
        if (!spawned.disposed) {
          disposeWorker(spawned, 'SIGTERM', `Mini-App "${appId}" switched active version during startup`)
        }
        assertVersionEpochCurrent(appId, expectedEpoch)
      }
      if (workers.get(appId) === spawned && isWorkerChannelOpen(spawned)) {
        if (spawned.idleTimer) {
          clearTimeout(spawned.idleTimer)
          spawned.idleTimer = null
        }
        return spawned
      }
      const message = spawned.lastError ?? `Mini-App "${appId}" IPC channel closed during startup`
      if (!spawned.disposed) {
        disposeWorker(spawned, 'SIGTERM', message)
      }
      throw new MiniAppError({ code: 'crashed', message })
    }

    throw new MiniAppError({
      code: 'crashed',
      message: `Mini-App "${appId}" worker failed to start`,
    })
  }

  function sendRequest(
    worker: ManagedWorker,
    expectedEpoch: number,
    input: MiniAppInvokeInput,
    normalizedPath: string,
    params: Record<string, string>,
    deadlineMs: number = requestTimeoutMs,
  ): Promise<MiniAppInvokeResult> {
    assertAvailable()
    const { appId } = worker
    return new Promise<MiniAppInvokeResult>((resolveReq, rejectReq) => {
      const reqId = `req-${++requestCounter}`
      if (!isVersionStateCurrent(appId, expectedEpoch)) {
        rejectReq(new MiniAppError({
          code: 'crashed',
          message: `Mini-App "${appId}" switched active version while request was in progress; please retry`,
        }))
        return
      }
      if (workers.get(appId) !== worker || !isWorkerChannelOpen(worker)) {
        const message = worker.lastError ?? `Mini-App "${appId}" IPC channel is closed`
        if (!worker.disposed) {
          disposeWorker(worker, 'SIGTERM', message)
        }
        rejectReq(new MiniAppError({ code: 'crashed', message }))
        return
      }
      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer)
        worker.idleTimer = null
      }
      const failSend = (detail?: string) => {
        const pending = worker.inFlight.get(reqId)
        if (!pending) return
        clearTimeout(pending.timer)
        worker.inFlight.delete(reqId)
        const message = detail ? `Mini-App "${appId}" IPC send failed: ${detail}` : `Mini-App "${appId}" IPC channel is closed`
        if (!isWorkerChannelOpen(worker) || workers.get(appId) !== worker) {
          worker.lastError = worker.lastError ?? message
          disposeWorker(worker, 'SIGTERM', message)
        } else {
          scheduleIdleReclaim(worker)
        }
        rejectReq(new MiniAppError({
          code: 'crashed',
          message,
        }))
      }

      const timer = setTimeout(() => {
        worker.inFlight.delete(reqId)
        worker.lastError = `Mini-App "${appId}" timed out after ${deadlineMs}ms`
        disposeWorker(worker, 'SIGKILL', worker.lastError)
        rejectReq(new MiniAppError({
          code: 'timeout',
          message: worker.lastError,
        }))
      }, deadlineMs)
      timer.unref()

      worker.inFlight.set(reqId, { resolve: resolveReq, reject: rejectReq, timer, epoch: expectedEpoch })

      if (!isVersionStateCurrent(appId, expectedEpoch) || workers.get(appId) !== worker || !isWorkerChannelOpen(worker)) {
        failSend()
        return
      }

      try {
        // Do not treat a `false` return value as failure: Node ChildProcess.send()
        // returns `false` under IPC backpressure while still queuing and delivering
        // the message. Terminal state is decided by callback error, exit, response,
        // or execution timeout so inFlight and any held locks stay intact.
        worker.child.send(
          {
            type: 'request',
            id: reqId,
            req: {
              method: input.method,
              path: normalizedPath,
              query: input.query ?? {},
              params,
              body: input.body ?? null,
              source: input.source,
            },
          },
          (sendError) => {
            if (sendError) failSend(sendError.message)
          },
        )
      } catch (sendError) {
        failSend(sendError instanceof Error ? sendError.message : String(sendError))
      }
    })
  }

  return {
    assertVersionEpochCurrent,
    getVersionEpoch,
    bumpVersionEpoch,
    beginVersionSwitch: (appId: MiniAppId) => { switchingApps.add(appId) },
    finishVersionSwitch: (appId: MiniAppId) => { switchingApps.delete(appId) },
    getWorker: (appId: MiniAppId) => workers.get(appId),
    disposeWorker,
    getOrSpawnWorker,
    sendRequest,
    activeWorkerCount: () => workers.size,
    shutdown,
  }
}
