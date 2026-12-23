import {
  type Decision,
  type DecisionId,
  type DomainError,
  type JsonValue,
  type MiniAppEndpoint,
  type MiniAppEndpointMethod,
  type MiniAppId,
  type MiniAppManifest,
  type MiniAppRefreshResult,
  type MiniAppRefreshStatus,
  type MiniAppRefreshTrigger,
  type MiniAppRefreshTriggers,
  type MiniAppSummary,
} from '@damiao/contracts'
import { Context, Schema, type Effect } from 'effect'

export const MINI_APP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const MINI_APP_VERSION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

export const MINI_APP_STRICT_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ')

export class MiniAppError extends Schema.TaggedError<MiniAppError>()(
  'MiniAppError',
  {
    code: Schema.Literals([
      'invalid_manifest',
      'invalid_path',
      'not_enabled',
      'no_previous_version',
      'permission_denied',
      'timeout',
      'crashed',
      'runtime_error',
    ]),
    message: Schema.String,
  },
) {}

export interface MiniAppVersionState {
  readonly enabledVersion: string | null
  readonly previousVersion: string | null
  readonly history: readonly string[]
  readonly pendingVersion: string | null
  readonly updatedAt: string
}

export interface InstalledMiniAppInfo {
  readonly id: MiniAppId
  readonly name: string
  readonly description?: string
  readonly enabledVersion: string | null
  readonly previousVersion: string | null
  readonly pendingVersion: string | null
  readonly versions: readonly string[]
  readonly permissions: readonly string[]
}

export interface MiniAppInstallInput {
  readonly appId: MiniAppId
  readonly version: string
  readonly manifest: MiniAppManifest
  readonly files: Readonly<Record<string, string>>
  readonly proposeEnable?: boolean
  readonly requireNewVersion?: boolean
  readonly allowReservedBuiltin?: boolean
}

export interface MiniAppInstallResult {
  readonly appId: MiniAppId
  readonly version: string
  readonly enabledVersion: string | null
  readonly decisionId: DecisionId | null
  readonly manifest: MiniAppManifest
}

export function appEnableDetails(
  { appId, version, enabledVersion, manifest }: Pick<MiniAppInstallResult, 'appId' | 'version' | 'enabledVersion' | 'manifest'>,
): Record<string, JsonValue> {
  return {
    title: enabledVersion ? `升级小应用「${manifest.name}」至 ${version}` : `启用独立小应用「${manifest.name}」`,
    appId,
    name: manifest.name,
    version,
    currentVersion: enabledVersion,
    description: manifest.description ?? '',
    permissions: [...manifest.permissions],
    endpoints: manifest.endpoints.map(({ method, path, description, agentTool, writeExternal }) => ({
      method, path, description,
      ...(agentTool ? { agentTool } : {}),
      ...(writeExternal ? { writeExternal: true } : {}),
    })),
    previewPath: `/v1/apps/${appId}/preview/${version}`,
  }
}

export interface MiniAppUiDocument {
  readonly appId: MiniAppId
  readonly version: string
  readonly enabledVersion: string | null
  readonly previousVersion: string | null
  readonly manifest: MiniAppManifest
  readonly html: string
  readonly csp: string
  readonly trustedBuiltinPopups?: boolean
  readonly refreshStatus?: MiniAppRefreshStatus
}

export interface MiniAppInvokeInput {
  readonly appId: MiniAppId
  readonly method: MiniAppEndpointMethod
  readonly path: string
  readonly query?: Readonly<Record<string, string>>
  readonly body?: JsonValue
  readonly source: 'http' | 'agent' | 'refresh'
}

export type MiniAppInvokeResult =
  | {
    readonly kind: 'response'
    readonly status: number
    readonly body: JsonValue
    readonly mutated: boolean
  }
  | {
    readonly kind: 'pending_decision'
    readonly decisionId: DecisionId
    readonly decisionKind: 'external_write'
  }

export interface MiniAppHostOptions {
  readonly requestTimeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly autoRefresh?: boolean
  readonly refreshTickMs?: number
  readonly publishVersionLink?: (target: string, linkPath: string) => Promise<void>
}

export function normalizeRefreshTriggers(
  raw: MiniAppRefreshTriggers | undefined,
): readonly MiniAppRefreshTrigger[] {
  if (!raw) return []
  return 'endpoint' in raw ? [raw] : raw
}

export type MiniAppServiceError = DomainError | MiniAppError

export function isReadOnlyCapability(capability: string): boolean {
  return capability.endsWith('.read') || capability.startsWith('read.')
}

export function normalizeEndpointPath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return '/'
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  if (withLeading.length > 1 && withLeading.endsWith('/')) {
    return withLeading.slice(0, -1)
  }
  return withLeading
}

export function matchEndpoint(
  endpoints: readonly MiniAppEndpoint[],
  method: MiniAppEndpointMethod,
  requestPath: string,
): { readonly endpoint: MiniAppEndpoint; readonly params: Record<string, string> } | null {
  const normalizedRequest = normalizeEndpointPath(requestPath)
  const reqSegments = normalizedRequest.split('/').filter(Boolean)

  for (const endpoint of endpoints) {
    if (endpoint.method !== method) continue
    const normalizedPattern = normalizeEndpointPath(endpoint.path)
    const patSegments = normalizedPattern.split('/').filter(Boolean)
    if (patSegments.length !== reqSegments.length) continue

    const params: Record<string, string> = {}
    let matched = true
    for (let index = 0; index < patSegments.length; index += 1) {
      const patternPart = patSegments[index]!
      const requestPart = reqSegments[index]!
      if (patternPart.startsWith(':') && patternPart.length > 1) {
        params[patternPart.slice(1)] = decodeURIComponent(requestPart)
      } else if (patternPart !== requestPart) {
        matched = false
        break
      }
    }
    if (matched) return { endpoint, params }
  }
  return null
}

export class MiniAppHost extends Context.Service<MiniAppHost, {
  listEnabled(): Effect.Effect<readonly MiniAppSummary[], MiniAppServiceError>
  listInstalled(): Effect.Effect<readonly InstalledMiniAppInfo[], MiniAppServiceError>
  getApp(appId: MiniAppId): Effect.Effect<{
    readonly info: InstalledMiniAppInfo
    readonly manifest: MiniAppManifest | null
  }, MiniAppServiceError>
  installVersion(input: MiniAppInstallInput): Effect.Effect<MiniAppInstallResult, MiniAppServiceError>
  proposeEnable(appId: MiniAppId, version: string): Effect.Effect<Decision, MiniAppServiceError>
  enableVersion(appId: MiniAppId, version: string): Effect.Effect<MiniAppSummary, MiniAppServiceError>
  rollback(appId: MiniAppId): Effect.Effect<MiniAppSummary, MiniAppServiceError>
  handleApprovedEnableDecision(decision: Decision): Effect.Effect<MiniAppSummary | null, MiniAppServiceError>
  getUi(appId: MiniAppId): Effect.Effect<MiniAppUiDocument, MiniAppServiceError>
  previewVersion(appId: MiniAppId, version?: string): Effect.Effect<MiniAppUiDocument, MiniAppServiceError>
  invokeHttp(input: MiniAppInvokeInput): Effect.Effect<MiniAppInvokeResult, MiniAppServiceError>
  refreshApp(appId: MiniAppId, reason?: string): Effect.Effect<MiniAppRefreshResult, MiniAppServiceError>
  activeWorkerCount(): Effect.Effect<number>
}>()('@damiao/daemon/MiniAppHost') {}
