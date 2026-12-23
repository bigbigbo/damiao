import { readdir } from 'node:fs/promises'
import { mkdir, rm, writeFile } from '../../platform/fenced-files.js'
import { dirname, join } from 'node:path'
import { ConflictError, MiniAppId, MiniAppManifest, NotFoundError, type Decision, type MiniAppRefreshStatus, type MiniAppSummary } from '@damiao/contracts'
import { Schema } from 'effect'
import { atomicSymlink, atomicWriteJson, listInstalledVersions, readRefreshStatus, readVersionState, resolveCurrentVersion } from './app-storage.js'
import { MINI_APP_ID_PATTERN, MINI_APP_STRICT_CSP, MiniAppError, appEnableDetails, normalizeRefreshTriggers, type InstalledMiniAppInfo, type MiniAppInstallInput, type MiniAppInstallResult, type MiniAppUiDocument, type MiniAppVersionState } from './domain.js'
import { asJsonObject, type makeHostBridge } from './host-bridge.js'
import { assertSafeRelativePath, assertValidAppId, assertValidVersion, inlineLocalUiAssets, loadManifestFromVersion } from './manifest.js'
import type { makeAppRefresh } from './app-refresh.js'
import type { makeWorkerRuntime } from './worker-runtime.js'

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

export function makeAppCatalog(
  appsRoot: string,
  { proposeDecision, broadcastAppUpdated }: ReturnType<typeof makeHostBridge>,
  runtime: ReturnType<typeof makeWorkerRuntime>,
  refreshApp: ReturnType<typeof makeAppRefresh>['refreshApp'],
  publishVersionLink = atomicSymlink,
) {
  const { beginVersionSwitch, finishVersionSwitch, bumpVersionEpoch, getWorker, disposeWorker } = runtime
  const versionSwitchLocks = new Map<string, Promise<void>>()
  const openedOnceApps = new Set<string>()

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
    const previousWorker = getWorker(appId)
    let symlinkCommitted = false
    let committed = false

    // Mark switching synchronously BEFORE the first publish I/O so concurrent dispatches
    // cannot observe the renamed `current` symlink and prematurely spawn a target worker.
    beginVersionSwitch(appId)
    try {
      await publishVersionLink(join('versions', targetVersion), currentLink)
      symlinkCommitted = true
      await atomicWriteJson(statePath, nextState)
      committed = true

      // Synchronously advance version epoch, dispose only non-target old worker(s), and clear switching flag.
      bumpVersionEpoch(appId)
      if (previousWorker && previousWorker.version !== targetVersion) {
        disposeWorker(previousWorker, terminateSignal)
      }
      const currentRegistered = getWorker(appId)
      if (currentRegistered && currentRegistered !== previousWorker && currentRegistered.version !== targetVersion) {
        disposeWorker(currentRegistered, terminateSignal)
      }
      finishVersionSwitch(appId)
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
        const currentRegistered = getWorker(appId)
        if (currentRegistered && currentRegistered.version !== actualCurrent) {
          disposeWorker(currentRegistered, terminateSignal)
        }
      }
      finishVersionSwitch(appId)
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

  async function getUi(appId: MiniAppId): Promise<MiniAppUiDocument> {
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
  }

  return {
    listEnabledApps,
    listInstalledApps,
    getApp: (appId: MiniAppId) => inspectApp(assertValidAppId(appId)),
    installVersion,
    proposeEnableVersion,
    enableVersion,
    rollbackApp,
    handleApprovedEnableDecision,
    getUi,
    previewVersion: (appId: MiniAppId, version?: string) => buildUiDocument(appId, version, { isPreview: true }),
  }
}
