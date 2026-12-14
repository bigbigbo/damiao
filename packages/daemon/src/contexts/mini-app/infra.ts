import { HerdrGateway } from '../../platform/herdr-gateway.js'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ClientRequestId,
  ConflictError,
  JsonValue,
  MiniAppEndpoint,
  MiniAppEndpointMethod,
  MiniAppId,
  MiniAppManifest,
  NonBlank,
  NotFoundError,
  ValidationError,
  type Decision,
  type DecisionId,
  type MiniAppRefreshResult,
  type MiniAppRefreshStatus,
  type MiniAppRefreshTrigger,
  type MiniAppSummary,
} from '@damiao/contracts'
import { Cause, Effect, Layer, Option, Schema, Scope, Stream } from 'effect'
import { DaemonConfig } from '../../platform/config.js'
import { PluginHost } from '../../platform/plugin-host.js'
import { SqliteStore } from '../../platform/sqlite-store.js'
import type { BrainMiniAppGate, BrainTool } from '../brain/domain.js'
import { Conversation } from '../conversation/domain.js'
import { CommandRunner } from '../../platform/command-runner.js'
import {
  MINI_APP_ID_PATTERN,
  MINI_APP_STRICT_CSP,
  MINI_APP_VERSION_PATTERN,
  MiniAppError,
  MiniAppHost,
  appEnableDetails,
  isReadOnlyCapability,
  matchEndpoint,
  normalizeEndpointPath,
  normalizeRefreshTriggers,
  type InstalledMiniAppInfo,
  type MiniAppHostOptions,
  type MiniAppInstallInput,
  type MiniAppInstallResult,
  type MiniAppInvokeInput,
  type MiniAppInvokeResult,
  type MiniAppServiceError,
  type MiniAppUiDocument,
  type MiniAppVersionState,
} from './domain.js'
import { withConnectorsConfigLock } from '../connectors/config.js'
import { GITHUB_READ_TIMEOUT_MS, GithubReadPluginLayer } from './github-plugin.js'
import { HerdrReadPluginLayer } from './herdr-plugin.js'

const WORKER_RUNNER_PATH = fileURLToPath(new URL('./worker-runner.mjs', import.meta.url))
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000
const DEFAULT_IDLE_TIMEOUT_MS = 60_000
const MAX_UI_ASSET_BYTES = 512 * 1024

const ProposeMiniApp = Schema.Struct({
  appId: MiniAppId.check(Schema.isPattern(MINI_APP_ID_PATTERN)),
  version: NonBlank.check(Schema.isPattern(MINI_APP_VERSION_PATTERN)),
  name: NonBlank,
  description: Schema.optionalKey(Schema.String),
  permissions: Schema.Array(NonBlank),
  endpoints: Schema.Array(MiniAppEndpoint),
  uiHtml: NonBlank,
  serverMjs: NonBlank,
  content: NonBlank,
  smokeRequests: Schema.optionalKey(Schema.Array(Schema.Struct({
    method: MiniAppEndpointMethod,
    path: NonBlank,
    query: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    body: Schema.optionalKey(JsonValue),
  }))),
})

export function proposeMiniAppTool(host: MiniAppHost['Service'], gate: BrainMiniAppGate): BrainTool {
  return {
    name: 'propose_mini_app',
    description: 'Build a global Mini-App and end the turn with an enable approval card. '
      + 'Use a new version, inline scripts calling window.damiao.request(method, path, body, query) or '
      + 'window.damiao.request({ method, path, body, query }) and window.damiao.onUpdate(fn) '
      + '(do NOT use window.prompt/confirm/alert; use inline inputs instead), and a server module exporting '
      + 'handle(req, ctx) using await ctx.readState() / await ctx.writeState(data) (or fs in ctx.dataDir) for persistence. '
      + 'Supply smokeRequests with sample paths, query and body when an endpoint requires input.',
    parameters: ProposeMiniApp,
    async execute(rawInput, signal) {
      signal?.throwIfAborted()
      const { appId, version, name, description, permissions, endpoints, uiHtml, serverMjs, content, smokeRequests } =
        Schema.decodeUnknownSync(ProposeMiniApp)(rawInput)
      if (appId === 'github-inbox') {
        throw new MiniAppError({
          code: 'permission_denied',
          message: 'Built-in Mini-App "github-inbox" is reserved and cannot be proposed via propose_mini_app',
        })
      }
      const { buildMiniAppBundle, validateMiniAppBundle } = await import('./scaffold.js')
      const bundle = buildMiniAppBundle({
        version,
        manifest: { id: appId, name, description, permissions, endpoints },
        ui: uiHtml,
        server: serverMjs,
      })
      const requests = smokeRequests ?? endpoints.map(({ method, path }) => ({
        method, path: path.replace(/(^|\/):[^/]+/g, '$1smoke-test'),
      }))
      const validated = await Effect.runPromise(validateMiniAppBundle(bundle, { requests }))
      signal?.throwIfAborted()
      const installed = await Effect.runPromise(host.installVersion({
        ...validated, proposeEnable: false, requireNewVersion: true,
      }))
      signal?.throwIfAborted()
      return gate.proposeDecision({ kind: 'app_enable', content, details: appEnableDetails(installed) })
    },
  }
}

function assertValidAppId(appId: string): MiniAppId {
  if (!MINI_APP_ID_PATTERN.test(appId)) {
    throw new ValidationError({
      message: `Invalid Mini-App ID "${appId}". Use lowercase letters, numbers, "-" or "_".`,
    })
  }
  return MiniAppId.make(appId)
}

function assertValidVersion(version: string): string {
  if (!MINI_APP_VERSION_PATTERN.test(version)) {
    throw new ValidationError({
      message: `Invalid Mini-App version "${version}".`,
    })
  }
  return version
}

function assertSafeRelativePath(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/').trim()
  if (
    !normalized
    || isAbsolute(normalized)
    || normalized.startsWith('/')
    || normalized.includes('\0')
    || normalized.split('/').some((part) => part === '..' || part === '')
  ) {
    throw new MiniAppError({
      code: 'invalid_path',
      message: `Path "${relativePath}" must be a clean relative path inside the Mini-App version directory.`,
    })
  }
  return normalized
}

async function resolveConfinedFile(rootDir: string, relPath: string): Promise<string> {
  const safeRel = assertSafeRelativePath(relPath)
  const realRoot = await realpath(rootDir)
  const candidate = resolve(realRoot, safeRel)
  const realTarget = await realpath(candidate).catch(() => {
    throw new MiniAppError({
      code: 'invalid_path',
      message: `Required Mini-App file not found: ${safeRel}`,
    })
  })
  const rel = relative(realRoot, realTarget)
  if (!rel || isAbsolute(rel) || rel.startsWith('..') || rel.split(sep).includes('..')) {
    throw new MiniAppError({
      code: 'invalid_path',
      message: `Mini-App file "${safeRel}" escapes the version directory.`,
    })
  }
  return realTarget
}

async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  const tmpPath = `${filePath}.tmp.${randomUUID()}`
  try {
    await writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await rename(tmpPath, filePath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}

async function atomicSymlink(target: string, linkPath: string): Promise<void> {
  const tmpLink = `${linkPath}.tmp.${randomUUID()}`
  try {
    await symlink(target, tmpLink)
    await rename(tmpLink, linkPath)
  } catch (error) {
    await rm(tmpLink, { force: true }).catch(() => {})
    throw error
  }
}

async function readVersionState(appDir: string): Promise<MiniAppVersionState> {
  const statePath = join(appDir, 'state.json')
  try {
    const raw = JSON.parse(await readFile(statePath, 'utf8')) as Partial<MiniAppVersionState>
    return {
      enabledVersion: typeof raw.enabledVersion === 'string' ? raw.enabledVersion : null,
      previousVersion: typeof raw.previousVersion === 'string' ? raw.previousVersion : null,
      history: Array.isArray(raw.history)
        ? raw.history.filter((item): item is string => typeof item === 'string')
        : [],
      pendingVersion: typeof raw.pendingVersion === 'string' ? raw.pendingVersion : null,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        enabledVersion: null,
        previousVersion: null,
        history: [],
        pendingVersion: null,
        updatedAt: new Date().toISOString(),
      }
    }
    throw error
  }
}

async function resolveCurrentVersion(appDir: string): Promise<string | null> {
  const currentLink = join(appDir, 'current')
  try {
    const stats = await lstat(currentLink)
    if (!stats.isSymbolicLink()) return null
    const rawTarget = await readlink(currentLink)
    const targetDir = resolve(appDir, rawTarget)
    const versionsRoot = resolve(appDir, 'versions')
    const rel = relative(versionsRoot, targetDir)
    if (!rel || rel.startsWith('..') || rel.includes(sep)) return null
    return assertValidVersion(rel)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function listInstalledVersions(appDir: string): Promise<string[]> {
  const versionsDir = join(appDir, 'versions')
  const entries = await readdir(versionsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  return entries
    .filter((entry) => entry.isDirectory() && MINI_APP_VERSION_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort()
}

async function loadManifestFromVersion(
  appDir: string,
  appId: MiniAppId,
  version: string,
): Promise<{
  readonly versionDir: string
  readonly manifest: MiniAppManifest
  readonly uiEntryPath: string
  readonly serverEntryPath: string
}> {
  const versionDir = join(appDir, 'versions', assertValidVersion(version))
  const manifestPath = join(versionDir, 'manifest.json')
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new NotFoundError({ message: `Mini-App "${appId}" version "${version}" was not found` })
    }
    throw new MiniAppError({
      code: 'invalid_manifest',
      message: `Failed to parse manifest.json for "${appId}@${version}": ${error instanceof Error ? error.message : String(error)}`,
    })
  }

  const decoded = Schema.decodeUnknownResult(MiniAppManifest)(parsedJson)
  if (decoded._tag === 'Failure') {
    throw new MiniAppError({
      code: 'invalid_manifest',
      message: `Invalid manifest.json for "${appId}@${version}": ${decoded.failure.message}`,
    })
  }
  const manifest = decoded.success
  if (manifest.id !== appId) {
    throw new MiniAppError({
      code: 'invalid_manifest',
      message: `Manifest id "${manifest.id}" does not match app directory "${appId}"`,
    })
  }
  for (const endpoint of manifest.endpoints) {
    if (!endpoint.path.startsWith('/') || endpoint.path.includes('..')) {
      throw new MiniAppError({
        code: 'invalid_manifest',
        message: `Invalid endpoint path "${endpoint.path}" in manifest for "${appId}"`,
      })
    }
  }

  const uiEntryPath = await resolveConfinedFile(versionDir, manifest.uiEntry)
  const serverEntryPath = await resolveConfinedFile(versionDir, manifest.serverEntry)
  return { versionDir, manifest, uiEntryPath, serverEntryPath }
}

async function inlineLocalUiAssets(versionDir: string, uiEntryPath: string): Promise<string> {
  const realVersionDir = await realpath(versionDir)
  const htmlBuffer = await readFile(uiEntryPath)
  if (htmlBuffer.byteLength > MAX_UI_ASSET_BYTES) {
    throw new MiniAppError({
      code: 'invalid_manifest',
      message: `Mini-App UI HTML exceeds maximum allowed size (${MAX_UI_ASSET_BYTES} bytes)`,
    })
  }
  let html = htmlBuffer.toString('utf8')
  const uiDir = dirname(uiEntryPath)

  // Inline local relative stylesheets and strip external stylesheet links.
  const linkMatches = [...html.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*>/gi)]
  for (const match of linkMatches) {
    const tag = match[0]
    const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1]
    if (!href) continue
    if (/^(?:https?:)?\/\//i.test(href)) {
      html = html.replace(tag, '')
      continue
    }
    const assetRel = relative(realVersionDir, resolve(uiDir, href))
    const resolvedAsset = await resolveConfinedFile(realVersionDir, assetRel)
    const css = await readFile(resolvedAsset, 'utf8')
    html = html.replace(tag, `<style>\n${css.replace(/<\/style>/gi, '<\\/style>')}\n</style>`)
  }

  // Inline local relative scripts and strip external script tags.
  const scriptMatches = [...html.matchAll(/<script\b[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi)]
  for (const match of scriptMatches) {
    const tag = match[0]
    const src = match[1]!
    if (/^(?:https?:)?\/\//i.test(src)) {
      html = html.replace(tag, '')
      continue
    }
    const assetRel = relative(realVersionDir, resolve(uiDir, src))
    const resolvedAsset = await resolveConfinedFile(realVersionDir, assetRel)
    const js = await readFile(resolvedAsset, 'utf8')
    html = html.replace(tag, `<script>\n${js.replace(/<\/script>/gi, '<\\/script>')}\n</script>`)
  }

  return html
}

interface PendingWorkerRequest {
  readonly resolve: (value: MiniAppInvokeResult) => void
  readonly reject: (error: MiniAppError) => void
  readonly timer: ReturnType<typeof setTimeout>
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

function asJsonObject(value: unknown): Record<string, JsonValue> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, JsonValue>
  }
  return {}
}

function isWriteMethod(method: MiniAppEndpointMethod): boolean {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'
}

function toSummary(
  appId: MiniAppId,
  manifest: MiniAppManifest,
  version: string,
  previousVersion: string | null,
  refreshStatus?: MiniAppRefreshStatus | null,
): MiniAppSummary {
  const includeRefreshStatus =
    refreshStatus
    && (
      manifest.refreshTriggers !== undefined
      || refreshStatus.lastRefreshedAt !== null
      || refreshStatus.lastError !== null
    )
  return {
    id: appId,
    name: manifest.name,
    ...(manifest.description !== undefined ? { description: manifest.description } : {}),
    version,
    previousVersion,
    permissions: [...manifest.permissions],
    ...(includeRefreshStatus ? { refreshStatus } : {}),
  }
}

const DEFAULT_REFRESH_STATUS: MiniAppRefreshStatus = {
  lastRefreshedAt: null,
  lastTriggerReason: null,
  lastError: null,
  lastErrorAt: null,
  consecutiveFailures: 0,
}

async function readRefreshStatus(appDir: string): Promise<MiniAppRefreshStatus> {
  const filePath = join(appDir, 'refresh-status.json')
  try {
    const raw = JSON.parse(await readFile(filePath, 'utf8')) as Partial<MiniAppRefreshStatus>
    return {
      lastRefreshedAt: typeof raw.lastRefreshedAt === 'string' ? raw.lastRefreshedAt : null,
      lastTriggerReason: typeof raw.lastTriggerReason === 'string' ? raw.lastTriggerReason : null,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      lastErrorAt: typeof raw.lastErrorAt === 'string' ? raw.lastErrorAt : null,
      consecutiveFailures: typeof raw.consecutiveFailures === 'number' ? raw.consecutiveFailures : 0,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return DEFAULT_REFRESH_STATUS
    return DEFAULT_REFRESH_STATUS
  }
}

async function writeRefreshStatus(appDir: string, status: MiniAppRefreshStatus): Promise<void> {
  await mkdir(appDir, { recursive: true })
  await atomicWriteJson(join(appDir, 'refresh-status.json'), status)
}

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

function buildExternalWriteProposal(
  manifest: MiniAppManifest,
  version: string,
  endpoint: MiniAppEndpoint,
  path: string,
  body: JsonValue | undefined,
  extra?: Record<string, JsonValue>,
): Record<string, JsonValue> {
  const payload = body ?? null
  const draft =
    typeof extra?.draft === 'string'
      ? extra.draft
      : typeof extra?.content === 'string'
        ? extra.content
        : typeof payload === 'string'
          ? payload
          : JSON.stringify(payload ?? {}, null, 2)
  return {
    title: typeof extra?.title === 'string' ? extra.title : `${manifest.name} · 外部写入确认`,
    target: typeof extra?.target === 'string' ? extra.target : `${manifest.id}:${path}`,
    action: typeof extra?.action === 'string' ? extra.action : (endpoint.agentTool ?? `${endpoint.method} ${path}`),
    ...(typeof extra?.identity === 'string' ? { identity: extra.identity } : {}),
    draft,
    appId: manifest.id,
    appName: manifest.name,
    version,
    method: endpoint.method,
    path,
    description: endpoint.description,
    payload,
    ...extra,
  }
}

function wrapPromise<Value>(fn: () => Promise<Value>): Effect.Effect<Value, MiniAppServiceError> {
  return Effect.tryPromise({
    try: fn,
    catch(error) {
      if (
        error instanceof MiniAppError
        || error instanceof ValidationError
        || error instanceof NotFoundError
        || error instanceof ConflictError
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
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS

  return Layer.effect(MiniAppHost, Effect.gen(function* () {
    const config = yield* DaemonConfig
    const plugins = yield* PluginHost
    const conversation = yield* Conversation
    const storeOpt = Option.getOrUndefined(yield* Effect.serviceOption(SqliteStore))
    const scope = yield* Scope.Scope

    const appsRoot = join(config.directory, 'apps')
    const workers = new Map<string, ManagedWorker>()
    const versionEpochs = new Map<string, number>()
    const switchingApps = new Set<string>()
    const versionSwitchLocks = new Map<string, Promise<void>>()
    const openedOnceApps = new Set<string>()
    const refreshingInFlight = new Map<string, Promise<MiniAppRefreshResult>>()
    let requestCounter = 0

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
      if (!isVersionStateCurrent(appId, expectedEpoch)) {
        throw new MiniAppError({
          code: 'crashed',
          message: `Mini-App "${appId}" switched active version while request was in progress; please retry`,
        })
      }
    }

    async function withVersionSwitchLock<Value>(
      appId: string,
      fn: () => Promise<Value>,
    ): Promise<Value> {
      const previous = versionSwitchLocks.get(appId) ?? Promise.resolve()
      let release!: () => void
      const current = new Promise<void>((resolveLock) => {
        release = resolveLock
      })
      const tail = previous.then(() => current)
      versionSwitchLocks.set(appId, tail)
      await previous
      try {
        return await fn()
      } finally {
        release()
        if (versionSwitchLocks.get(appId) === tail) {
          versionSwitchLocks.delete(appId)
        }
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
        pending.reject(new MiniAppError({ code: 'crashed', message }))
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

    function terminateWorker(appId: string, signal: NodeJS.Signals = 'SIGTERM') {
      const worker = workers.get(appId)
      if (!worker) return
      disposeWorker(worker, signal)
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

    yield* Effect.addFinalizer(() => Effect.sync(() => {
      for (const appId of [...workers.keys()]) {
        terminateWorker(appId, 'SIGKILL')
      }
    }))

    async function proposeDecision(
      kind: 'external_write' | 'app_enable',
      proposal: JsonValue,
    ): Promise<Decision> {
      return Effect.runPromise(conversation.propose({
        clientRequestId: ClientRequestId.make(randomUUID()),
        expectedVersion: 0,
        kind,
        proposal,
      }))
    }

    async function broadcastAppUpdated(appId: MiniAppId, summary: Record<string, JsonValue>) {
      await Effect.runPromise(plugins.broadcast({
        type: 'app.updated',
        entityId: appId,
        version: 1,
        summary,
      }))
    }

    function isWorkerChannelOpen(worker: ManagedWorker): boolean {
      return (
        !worker.disposed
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
        `--allow-fs-write=${dataDir}/*`,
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
      await mkdir(dataDir, { recursive: true })
      dataDir = await realpath(dataDir)
      assertVersionEpochCurrent(appId, expectedEpoch)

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
        const spawned = spawnWorker(appId, version, manifest, serverEntryPath, dataDir, versionDir)
        await spawned.ready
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

    async function dispatchEndpoint(input: MiniAppInvokeInput): Promise<MiniAppInvokeResult> {
      const appId = assertValidAppId(input.appId)
      const appDir = join(appsRoot, appId)
      const normalizedPath = normalizeEndpointPath(input.path)
      const isGithubWatchPrune =
        appId === 'github-inbox'
        && input.method === 'POST'
        && normalizedPath === '/watch'
        && asJsonObject(input.body).pruneClosed === true

      const executeDispatch = async (): Promise<MiniAppInvokeResult> => {
        const expectedEpoch = getVersionEpoch(appId)
        assertVersionEpochCurrent(appId, expectedEpoch)
        const enabledVersion = await resolveCurrentVersion(appDir)
        assertVersionEpochCurrent(appId, expectedEpoch)
        if (!enabledVersion) {
          throw new NotFoundError({ message: `Mini-App "${appId}" is not enabled` })
        }
        const { manifest, serverEntryPath, versionDir } = await loadManifestFromVersion(appDir, appId, enabledVersion)
        assertVersionEpochCurrent(appId, expectedEpoch)
        const matched = matchEndpoint(manifest.endpoints, input.method, input.path)
        if (!matched) {
          throw new NotFoundError({
            message: `Mini-App "${appId}" has no declared endpoint ${input.method} ${input.path}`,
          })
        }

        // Static external-write gate: intercept BEFORE executing any worker external write!
        if (matched.endpoint.writeExternal) {
          const proposal = buildExternalWriteProposal(
            manifest,
            enabledVersion,
            matched.endpoint,
            normalizedPath,
            input.body,
          )
          const decision = await proposeDecision('external_write', proposal)
          return { kind: 'pending_decision', decisionId: decision.id, decisionKind: 'external_write' }
        }

        const dataDir = join(appDir, 'data')
        const realVersionDir = await realpath(versionDir)
        assertVersionEpochCurrent(appId, expectedEpoch)
        const worker = await getOrSpawnWorker(
          appId,
          appDir,
          enabledVersion,
          expectedEpoch,
          manifest,
          serverEntryPath,
          dataDir,
          realVersionDir,
        )
        const isGithubSync = input.method === 'POST' && manifest.permissions.includes('github.read')
          && ((appId === 'github-inbox' && normalizedPath === '/sync') || (appId === 'pr-radar' && normalizedPath === '/scan'))
        const deadlineMs = options.requestTimeoutMs === undefined && isGithubSync
          ? GITHUB_READ_TIMEOUT_MS + 3_000
          : requestTimeoutMs

        const result = await new Promise<MiniAppInvokeResult>((resolveReq, rejectReq) => {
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

          worker.inFlight.set(reqId, { resolve: resolveReq, reject: rejectReq, timer })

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
                  params: matched.params,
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

        if (result.kind === 'response' && isWriteMethod(input.method) && result.status >= 200 && result.status < 300) {
          if (input.source !== 'refresh') {
            await broadcastAppUpdated(appId, {
              appId,
              version: enabledVersion,
              action: 'mutated',
              method: input.method,
              path: normalizedPath,
              source: input.source,
            })
          }
          return { ...result, mutated: true }
        }
        return result
      }

      return isGithubWatchPrune
        ? await withConnectorsConfigLock(config.directory, executeDispatch)
        : await executeDispatch()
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

    async function inspectApp(appId: MiniAppId): Promise<{
      readonly info: InstalledMiniAppInfo
      readonly manifest: MiniAppManifest | null
    }> {
      const appDir = join(appsRoot, appId)
      const versions = await listInstalledVersions(appDir)
      if (versions.length === 0) {
        throw new NotFoundError({ message: `Mini-App "${appId}" not found` })
      }
      const state = await readVersionState(appDir)
      const enabledVersion = await resolveCurrentVersion(appDir)
      const representativeVersion = enabledVersion ?? state.pendingVersion ?? versions.at(-1)!
      const { manifest } = await loadManifestFromVersion(appDir, appId, representativeVersion)
      const previousVersion =
        state.previousVersion && versions.includes(state.previousVersion) && state.previousVersion !== enabledVersion
          ? state.previousVersion
          : null

      return {
        info: {
          id: appId,
          name: manifest.name,
          ...(manifest.description !== undefined ? { description: manifest.description } : {}),
          enabledVersion,
          previousVersion,
          pendingVersion: state.pendingVersion && state.pendingVersion !== enabledVersion ? state.pendingVersion : null,
          versions,
          permissions: [...manifest.permissions],
        },
        manifest: enabledVersion ? manifest : null,
      }
    }

    async function listEnabledApps(): Promise<MiniAppSummary[]> {
      const entries = await readdir(appsRoot, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      const enabled: MiniAppSummary[] = []
      for (const entry of entries) {
        if (!entry.isDirectory() || !MINI_APP_ID_PATTERN.test(entry.name)) continue
        const appId = MiniAppId.make(entry.name)
        const appDir = join(appsRoot, appId)
        const currentVersion = await resolveCurrentVersion(appDir)
        if (!currentVersion) continue
        try {
          const state = await readVersionState(appDir)
          const { manifest } = await loadManifestFromVersion(appDir, appId, currentVersion)
          const refreshStatus = await readRefreshStatus(appDir)
          const previousVersion =
            state.previousVersion && state.previousVersion !== currentVersion ? state.previousVersion : null
          enabled.push(toSummary(appId, manifest, currentVersion, previousVersion, refreshStatus))
        } catch {
          // Skip corrupted app directories rather than breaking /v1/bootstrap.
        }
      }
      return enabled.sort((a, b) => a.id.localeCompare(b.id))
    }

    async function listInstalledApps(): Promise<InstalledMiniAppInfo[]> {
      const entries = await readdir(appsRoot, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      const installed: InstalledMiniAppInfo[] = []
      for (const entry of entries) {
        if (!entry.isDirectory() || !MINI_APP_ID_PATTERN.test(entry.name)) continue
        try {
          const { info } = await inspectApp(MiniAppId.make(entry.name))
          installed.push(info)
        } catch {
          // Skip invalid entries.
        }
      }
      return installed.sort((a, b) => a.id.localeCompare(b.id))
    }

    async function proposeEnableVersion(appId: MiniAppId, version: string): Promise<Decision> {
      const safeId = assertValidAppId(appId)
      const safeVersion = assertValidVersion(version)
      const appDir = join(appsRoot, safeId)
      const currentVersion = await resolveCurrentVersion(appDir)
      const { manifest } = await loadManifestFromVersion(appDir, safeId, safeVersion)
      const proposal = appEnableDetails({ appId: safeId, version: safeVersion, enabledVersion: currentVersion, manifest })
      return proposeDecision('app_enable', proposal)
    }

    async function installVersion(input: MiniAppInstallInput): Promise<MiniAppInstallResult> {
      const appId = assertValidAppId(input.appId)
      if (appId === 'github-inbox' && !input.allowReservedBuiltin) {
        throw new MiniAppError({
          code: 'permission_denied',
          message: 'Built-in Mini-App "github-inbox" is reserved and can only be installed via /v1/apps/install/github-inbox',
        })
      }
      const version = assertValidVersion(input.version)
      const decoded = Schema.decodeUnknownResult(MiniAppManifest)(input.manifest)
      if (decoded._tag === 'Failure') {
        throw new MiniAppError({
          code: 'invalid_manifest',
          message: `Invalid Mini-App manifest: ${decoded.failure.message}`,
        })
      }
      const manifest: MiniAppManifest = { ...decoded.success, version }
      if (manifest.id !== appId) {
        throw new MiniAppError({
          code: 'invalid_manifest',
          message: `Manifest id "${manifest.id}" must match appId "${appId}"`,
        })
      }

      const appDir = join(appsRoot, appId)
      const versionDir = join(appDir, 'versions', version)
      const dataDir = join(appDir, 'data')
      if (input.requireNewVersion) {
        await mkdir(dirname(versionDir), { recursive: true })
        await mkdir(versionDir).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error
          throw new ConflictError({ message: `Mini-App "${appId}" version "${version}" is already installed` })
        })
      } else {
        await mkdir(versionDir, { recursive: true })
      }

      try {
        await mkdir(dataDir, { recursive: true })
        for (const [relPath, content] of Object.entries(input.files)) {
          const safeRel = assertSafeRelativePath(relPath)
          const target = join(versionDir, safeRel)
          await mkdir(dirname(target), { recursive: true })
          await writeFile(target, content, 'utf8')
        }
        await atomicWriteJson(join(versionDir, 'manifest.json'), manifest)
      } catch (error) {
        if (input.requireNewVersion) await rm(versionDir, { recursive: true, force: true })
        throw error
      }

      try {
        await loadManifestFromVersion(appDir, appId, version)
      } catch (error) {
        await rm(versionDir, { recursive: true, force: true })
        throw error
      }

      const state = await readVersionState(appDir)
      const enabledVersion = await resolveCurrentVersion(appDir)
      await atomicWriteJson(join(appDir, 'state.json'), {
        ...state,
        enabledVersion,
        pendingVersion: version,
        updatedAt: new Date().toISOString(),
      } satisfies MiniAppVersionState)

      const decision = input.proposeEnable ? await proposeEnableVersion(appId, version) : null
      return {
        appId,
        version,
        enabledVersion,
        decisionId: decision?.id ?? null,
        manifest,
      }
    }

    async function commitVersionSwitch(input: {
      readonly appId: MiniAppId
      readonly appDir: string
      readonly currentVersion: string | null
      readonly targetVersion: string
      readonly nextState: MiniAppVersionState
      readonly terminateSignal: NodeJS.Signals
    }): Promise<void> {
      const { appId, appDir, currentVersion, targetVersion, nextState, terminateSignal } = input
      const currentLink = join(appDir, 'current')
      const statePath = join(appDir, 'state.json')
      const previousWorker = workers.get(appId)
      let symlinkCommitted = false
      let committed = false

      // Mark switching synchronously BEFORE the first publish I/O so concurrent dispatches
      // cannot observe the renamed `current` symlink and prematurely spawn a target worker.
      switchingApps.add(appId)
      try {
        await atomicSymlink(join('versions', targetVersion), currentLink)
        symlinkCommitted = true
        await atomicWriteJson(statePath, nextState)
        committed = true

        // Synchronously advance version epoch, dispose only non-target old worker(s), and clear switching flag.
        bumpVersionEpoch(appId)
        if (previousWorker && previousWorker.version !== targetVersion) {
          disposeWorker(previousWorker, terminateSignal)
        }
        const currentRegistered = workers.get(appId)
        if (currentRegistered && currentRegistered !== previousWorker && currentRegistered.version !== targetVersion) {
          disposeWorker(currentRegistered, terminateSignal)
        }
        switchingApps.delete(appId)
      } catch (error) {
        if (symlinkCommitted && !committed) {
          // Restore prior `current` pointer so disk `current` and `state.json` never split on write failure.
          try {
            if (currentVersion) {
              await atomicSymlink(join('versions', currentVersion), currentLink)
            } else {
              await rm(currentLink, { force: true })
            }
          } catch {
            // Best-effort restore; reconcile epoch & stale worker below against actual disk pointer.
          }
        }
        const actualCurrent = await resolveCurrentVersion(appDir).catch(() => null)
        if (actualCurrent !== currentVersion) {
          bumpVersionEpoch(appId)
          const currentRegistered = workers.get(appId)
          if (currentRegistered && currentRegistered.version !== actualCurrent) {
            disposeWorker(currentRegistered, terminateSignal)
          }
        }
        switchingApps.delete(appId)
        throw error
      }
    }

    async function enableVersion(appId: MiniAppId, version: string): Promise<MiniAppSummary> {
      const safeId = assertValidAppId(appId)
      const safeVersion = assertValidVersion(version)
      return withVersionSwitchLock(safeId, async () => {
        const appDir = join(appsRoot, safeId)
        const { manifest } = await loadManifestFromVersion(appDir, safeId, safeVersion)
        await mkdir(join(appDir, 'data'), { recursive: true })

        const state = await readVersionState(appDir)
        const currentVersion = await resolveCurrentVersion(appDir)

        // Idempotent if already pointing at this exact version AND metadata is consistent.
        if (currentVersion === safeVersion) {
          if (state.enabledVersion === safeVersion) {
            const previousVersion =
              state.previousVersion && state.previousVersion !== safeVersion ? state.previousVersion : null
            return toSummary(safeId, manifest, safeVersion, previousVersion)
          }
          // Repair split metadata where `current` points to `safeVersion` while `state.json` lags behind.
          const repairedPrevious =
            state.enabledVersion && state.enabledVersion !== safeVersion
              ? state.enabledVersion
              : state.previousVersion && state.previousVersion !== safeVersion
                ? state.previousVersion
                : null
          const repairedHistory = repairedPrevious
            ? [...state.history.filter((entry) => entry !== repairedPrevious && entry !== safeVersion), repairedPrevious]
            : state.history.filter((entry) => entry !== safeVersion)
          await atomicWriteJson(join(appDir, 'state.json'), {
            enabledVersion: safeVersion,
            previousVersion: repairedPrevious,
            history: repairedHistory,
            pendingVersion: state.pendingVersion === safeVersion ? null : state.pendingVersion,
            updatedAt: new Date().toISOString(),
          } satisfies MiniAppVersionState)
          return toSummary(safeId, manifest, safeVersion, repairedPrevious)
        }

        const nextHistory = currentVersion
          ? [...state.history.filter((entry) => entry !== currentVersion), currentVersion]
          : [...state.history]
        const previousVersion = currentVersion ?? state.previousVersion

        await commitVersionSwitch({
          appId: safeId,
          appDir,
          currentVersion,
          targetVersion: safeVersion,
          nextState: {
            enabledVersion: safeVersion,
            previousVersion,
            history: nextHistory,
            pendingVersion: state.pendingVersion === safeVersion ? null : state.pendingVersion,
            updatedAt: new Date().toISOString(),
          },
          terminateSignal: 'SIGTERM',
        })

        await broadcastAppUpdated(safeId, {
          appId: safeId,
          version: safeVersion,
          previousVersion,
          action: 'enabled',
        })

        return toSummary(safeId, manifest, safeVersion, previousVersion)
      })
    }

    async function rollbackApp(appId: MiniAppId): Promise<MiniAppSummary> {
      const safeId = assertValidAppId(appId)
      return withVersionSwitchLock(safeId, async () => {
        const appDir = join(appsRoot, safeId)
        const state = await readVersionState(appDir)
        const currentVersion = await resolveCurrentVersion(appDir)
        const targetVersion = state.previousVersion ?? state.history.at(-1) ?? null

        if (!targetVersion || targetVersion === currentVersion) {
          throw new MiniAppError({
            code: 'no_previous_version',
            message: `Mini-App "${safeId}" has no previous version available for rollback.`,
          })
        }

        const { manifest } = await loadManifestFromVersion(appDir, safeId, targetVersion)
        const remainingHistory = state.history.filter((entry) => entry !== targetVersion)
        const nextPrevious = remainingHistory.at(-1) ?? null

        await commitVersionSwitch({
          appId: safeId,
          appDir,
          currentVersion,
          targetVersion,
          nextState: {
            enabledVersion: targetVersion,
            previousVersion: nextPrevious,
            history: remainingHistory,
            pendingVersion: state.pendingVersion,
            updatedAt: new Date().toISOString(),
          },
          terminateSignal: 'SIGKILL',
        })

        await broadcastAppUpdated(safeId, {
          appId: safeId,
          version: targetVersion,
          previousVersion: nextPrevious,
          rolledBackFrom: currentVersion,
          action: 'rolled_back',
        })

        return toSummary(safeId, manifest, targetVersion, nextPrevious)
      })
    }

    async function buildUiDocument(
      appId: MiniAppId,
      requestedVersion?: string,
      options?: { readonly isPreview?: boolean },
    ): Promise<MiniAppUiDocument> {
      const safeId = assertValidAppId(appId)
      const appDir = join(appsRoot, safeId)
      const state = await readVersionState(appDir)
      const enabledVersion = await resolveCurrentVersion(appDir)
      const targetVersion = requestedVersion
        ? assertValidVersion(requestedVersion)
        : enabledVersion ?? state.pendingVersion
      if (!targetVersion) {
        throw new NotFoundError({ message: `Mini-App "${safeId}" has no available version` })
      }
      const { versionDir, manifest, uiEntryPath } = await loadManifestFromVersion(appDir, safeId, targetVersion)
      const html = await inlineLocalUiAssets(versionDir, uiEntryPath)
      const refreshStatus = await readRefreshStatus(appDir)
      const previousVersion =
        state.previousVersion && state.previousVersion !== enabledVersion ? state.previousVersion : null
      let trustedBuiltinPopups = false
      if (!options?.isPreview && safeId === 'github-inbox') {
        const { githubInboxBundle, verifyBuiltInGithubInboxIntegrity } = await import('./github-inbox.js')
        if (targetVersion === githubInboxBundle.version) {
          trustedBuiltinPopups = await verifyBuiltInGithubInboxIntegrity(versionDir, html)
        }
      }
      return {
        appId: safeId,
        version: targetVersion,
        enabledVersion,
        previousVersion,
        manifest,
        html,
        csp: MINI_APP_STRICT_CSP,
        trustedBuiltinPopups,
        ...(manifest.refreshTriggers !== undefined || refreshStatus.lastRefreshedAt !== null || refreshStatus.lastError !== null
          ? { refreshStatus }
          : {}),
      }
    }

    async function handleApprovedEnableDecision(decision: Decision): Promise<MiniAppSummary | null> {
      if (decision.kind !== 'app_enable' || decision.status !== 'approved') return null
      const proposal = asJsonObject(decision.proposal)
      const rawAppId = typeof proposal.appId === 'string' ? proposal.appId : null
      const rawVersion = typeof proposal.version === 'string' ? proposal.version : null
      if (!rawAppId || !rawVersion) return null
      return enableVersion(assertValidAppId(rawAppId), assertValidVersion(rawVersion))
    }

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

    return MiniAppHost.of({
      listEnabled: () => wrapPromise(listEnabledApps),
      listInstalled: () => wrapPromise(listInstalledApps),
      getApp: (appId) => wrapPromise(() => inspectApp(assertValidAppId(appId))),
      installVersion: (input) => wrapPromise(() => installVersion(input)),
      proposeEnable: (appId, version) => wrapPromise(() => proposeEnableVersion(appId, version)),
      enableVersion: (appId, version) => wrapPromise(() => enableVersion(appId, version)),
      rollback: (appId) => wrapPromise(() => rollbackApp(appId)),
      handleApprovedEnableDecision: (decision) => wrapPromise(() => handleApprovedEnableDecision(decision)),
      getUi: (appId) => wrapPromise(async () => {
        const safeId = assertValidAppId(appId)
        const appDir = join(appsRoot, safeId)
        const enabledVersion = await resolveCurrentVersion(appDir)
        if (!enabledVersion) {
          throw new MiniAppError({
            code: 'not_enabled',
            message: `Mini-App "${safeId}" is not enabled`,
          })
        }
        if (!openedOnceApps.has(safeId)) {
          openedOnceApps.add(safeId)
          try {
            const { manifest } = await loadManifestFromVersion(appDir, safeId, enabledVersion)
            if (normalizeRefreshTriggers(manifest.refreshTriggers).some((t) => t.onFirstOpen === true)) {
              await refreshApp(safeId, 'first_open')
            }
          } catch {
            // Failure fallback keeps UI rendering cleanly with last good data
          }
        }
        return buildUiDocument(safeId, enabledVersion, { isPreview: false })
      }),
      previewVersion: (appId, version) => wrapPromise(() => buildUiDocument(appId, version, { isPreview: true })),
      invokeHttp: (input) => wrapPromise(() => dispatchEndpoint(input)),
      refreshApp: (appId, reason) => wrapPromise(() => refreshApp(appId, reason)),
      activeWorkerCount: () => Effect.sync(() => workers.size),
    })
  }))
}

export const MiniAppHostLive = makeMiniAppLayer().pipe(
  Layer.provide(Layer.merge(GithubReadPluginLayer, HerdrReadPluginLayer).pipe(Layer.provide(HerdrGateway.layer), Layer.provide(CommandRunner.live))),
)
