import { JsonValue, type SourceId } from '@damiao/contracts'
import { Schema } from 'effect'
import type { ConnectorReadOnlyClient } from './registry.js'
import { isPlainObject } from './store-utils.js'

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
