import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { NotFoundError, type JsonValue, type MiniAppEndpoint, type MiniAppEndpointMethod, type MiniAppManifest } from '@damiao/contracts'
import { withConnectorsConfigLock } from '../connectors/config.js'
import { resolveCurrentVersion } from './app-storage.js'
import { matchEndpoint, normalizeEndpointPath, type MiniAppInvokeInput, type MiniAppInvokeResult } from './domain.js'
import { GITHUB_READ_TIMEOUT_MS } from './github-plugin.js'
import { asJsonObject, type makeHostBridge } from './host-bridge.js'
import { assertValidAppId, loadManifestFromVersion } from './manifest.js'
import type { makeWorkerRuntime } from './worker-runtime.js'

function isWriteMethod(method: MiniAppEndpointMethod): boolean {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'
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

export function makeEndpointDispatcher(
  directory: string,
  appsRoot: string,
  host: ReturnType<typeof makeHostBridge>,
  runtime: ReturnType<typeof makeWorkerRuntime>,
  requestTimeoutMs?: number,
) {
  const { assertVersionEpochCurrent, getVersionEpoch, getOrSpawnWorker, sendRequest } = runtime
  const { proposeDecision, broadcastAppUpdated } = host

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
      const deadlineMs = requestTimeoutMs === undefined && isGithubSync
        ? GITHUB_READ_TIMEOUT_MS + 3_000
        : requestTimeoutMs
      const result = await sendRequest(worker, expectedEpoch, input, normalizedPath, matched.params, deadlineMs)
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
      ? await withConnectorsConfigLock(directory, executeDispatch)
      : await executeDispatch()
  }

  return dispatchEndpoint
}
