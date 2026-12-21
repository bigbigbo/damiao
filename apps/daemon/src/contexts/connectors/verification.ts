import { JsonValue, type SourceId } from '@damiao/contracts'
import { Schema } from 'effect'
import type { ConnectorReadOnlyClient, ConnectorRegistry } from './registry.js'
import { isPlainObject, runWithTimeout } from './store-utils.js'

type Args = Readonly<Record<string, JsonValue>>
export interface Locator { readonly kind: string; readonly version: number; readonly args: Args }
export interface Observation {
  readonly objectKey: string
  readonly materialKey: string
  readonly revision: string
  readonly locator?: Locator
}
export interface VerifyRequest extends Observation {
  readonly locator: Locator
  readonly purpose: 'speak' | 'complete' | 'report' | 'reopen'
}
export interface VerifyTarget extends VerifyRequest {
  readonly sensorId: SourceId
  readonly connectorId: SourceId
  readonly bindingId: string
  readonly generation: string
}
export type VerificationResult = { status: 'unknown'; reason?: string } |
  { status: 'confirmed' | 'changed' | 'resolved' | 'withdrawn'; revision: string; proof: string }
export type VerifiedObservation = { status: 'unknown'; reason: 'unsupported' | 'stale' | 'unverified' | 'timeout' } |
  (Exclude<VerificationResult, { status: 'unknown' }> & {
    readonly canProveCompletion: boolean
    readonly target: VerifyTarget
    readonly validUntil: string
  })

export interface ConnectorVerification {
  readonly locatorKinds: readonly string[]
  readonly canProveCompletion: boolean
  parseLocator(locator: Locator): Locator | null
  verify(target: VerifyRequest, client: ConnectorReadOnlyClient, signal: AbortSignal): Promise<VerificationResult>
}

const isArgs = Schema.is(Schema.Record(Schema.String, JsonValue))
const key = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 512
const name = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)

export function decodeLocator(value: unknown): Locator | null {
  if (!isPlainObject(value) || !name(value.kind) || typeof value.version !== 'number'
    || !Number.isSafeInteger(value.version) || value.version < 1 || !isArgs(value.args)) return null
  return { kind: value.kind, version: value.version, args: value.args }
}

export function decodeObservation(value: unknown): Observation | undefined {
  if (!isPlainObject(value) || !key(value.objectKey) || !key(value.materialKey) || !key(value.revision)) return
  const locator = decodeLocator(value.locator)
  return { objectKey: value.objectKey, materialKey: value.materialKey, revision: value.revision, ...(locator ? { locator } : {}) }
}

export function decodeVerificationResult(value: unknown): Exclude<VerificationResult, { status: 'unknown' }> | null {
  if (!isPlainObject(value) || (value.status !== 'confirmed' && value.status !== 'changed' &&
    value.status !== 'resolved' && value.status !== 'withdrawn')
    || !key(value.revision) || typeof value.proof !== 'string' || value.proof.length > 2000) return null
  if ((value.status === 'confirmed' || value.status === 'resolved') && !value.proof.trim()) return null
  return { status: value.status, revision: value.revision, proof: value.proof }
}

export function decodeVerifyTool(value: unknown) {
  if (!isPlainObject(value) || !name(value.toolName) || !isPlainObject(value.argMap)) return null
  const mappings = Object.entries(value.argMap)
  if (!mappings.length || mappings.length > 20 || mappings.some(([to, from]) => !name(to) || !name(from))) return null
  return { toolName: value.toolName, mappings: mappings as [string, string][] }
}

export function bindVerification(value: unknown): ConnectorVerification | null {
  if (!isPlainObject(value) || !Array.isArray(value.locatorKinds) || !value.locatorKinds.length
    || !value.locatorKinds.every(name) || new Set(value.locatorKinds).size !== value.locatorKinds.length
    || typeof value.canProveCompletion !== 'boolean' || typeof value.parseLocator !== 'function'
    || typeof value.verify !== 'function') return null
  const capability = value as unknown as ConnectorVerification
  return { locatorKinds: [...capability.locatorKinds], canProveCompletion: capability.canProveCompletion,
    parseLocator: capability.parseLocator.bind(value), verify: capability.verify.bind(value) }
}

export async function verifyConnectorObservation(
  registry: Pick<ConnectorRegistry, 'getPlugin' | 'revision' | 'getRawConfig' | 'getReadOnlyClient'>,
  now: () => Date,
  target: VerifyTarget,
  signal: AbortSignal,
): Promise<VerifiedObservation> {
  const { connectorId } = target
  const plugin = registry.getPlugin(connectorId)
  const revision = registry.revision(connectorId)
  const unavailable = { status: 'unknown', reason: 'unsupported' } as const
  const stale = { status: 'unknown', reason: 'stale' } as const
  if (!plugin) return unavailable
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)])
  try {
    return await runWithTimeout<VerifiedObservation>(async (bounded) => {
      const config = await registry.getRawConfig(connectorId)
      if (!config.enabled || (config.bindingId ?? connectorId) !== target.bindingId || registry.revision(connectorId) !== revision) return stale
      let result: unknown
      let canProveCompletion = false
      if (plugin.kind === 'local-plugin') {
        const capability = plugin.verification
        if (!capability || !capability.locatorKinds.includes(target.locator.kind)) return unavailable
        canProveCompletion = capability.canProveCompletion
        if (target.purpose !== 'speak' && !canProveCompletion) return unavailable
        const locator = decodeLocator(capability.parseLocator(target.locator))
        if (!locator || locator.kind !== target.locator.kind || locator.version !== target.locator.version) return unavailable
        const client = await registry.getReadOnlyClient(connectorId, 4000, bounded)
        bounded.throwIfAborted()
        result = await capability.verify({ ...target, locator }, client, bounded)
      } else {
        const mapping = decodeVerifyTool(config.config.verifyTool)
        const allowlist = config.config.readOnlyTools
        if (!mapping || target.purpose !== 'speak' || target.locator.kind !== 'mcp' || target.locator.version !== 1
          || !(Array.isArray(allowlist) && allowlist.includes(mapping.toolName))
            && !plugin.readOnlyToolAllowlist?.includes(mapping.toolName)) return unavailable
        const args = Object.fromEntries(mapping.mappings.flatMap(([param, field]) =>
          Object.hasOwn(target.locator.args, field) ? [[param, target.locator.args[field]!]] : []))
        if (Object.keys(args).length !== mapping.mappings.length) return unavailable
        const client = await registry.getReadOnlyClient(connectorId, 4000, bounded)
        if (!client.readOnlyToolNames.includes(mapping.toolName)) return unavailable
        bounded.throwIfAborted()
        const response = await client.callReadOnly(mapping.toolName, args, bounded)
        if (isPlainObject(response) && response.isError !== true && isPlainObject(response.structuredContent)
          && response.structuredContent.objectKey === target.objectKey) result = response.structuredContent
      }
      bounded.throwIfAborted()
      if (registry.revision(connectorId) !== revision) return stale
      const verified = decodeVerificationResult(result)
      if (!verified || verified.status === 'confirmed' && target.purpose !== 'reopen' && verified.revision !== target.revision) {
        return { status: 'unknown', reason: 'unverified' }
      }
      return { ...verified, target, canProveCompletion, validUntil: new Date(now().getTime() + 30_000).toISOString() }
    }, 4000, 'Connector verification', deadline)
  } catch {
    return { status: 'unknown', reason: deadline.aborted ? 'timeout' : 'unverified' }
  }
}
