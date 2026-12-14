import { Schema } from 'effect'
import { NonBlank } from './ids.js'

export const McpExposure = Schema.Literals(['deferred', 'direct', 'hidden'])
export const McpName = NonBlank.check(Schema.isPattern(/^[\p{L}\p{N}_. @/-]{1,128}$/u))
const McpFields = {
  description: Schema.optionalKey(Schema.String),
  timeout: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))),
}
const StringMap = Schema.Record(Schema.String, Schema.String)
export const McpDefinition = Schema.Union([
  Schema.Struct({
    ...McpFields,
    type: Schema.Literal('stdio'), command: NonBlank, args: Schema.optionalKey(Schema.Array(Schema.String)),
    env: Schema.optionalKey(StringMap), cwd: Schema.optionalKey(NonBlank),
  }),
  Schema.Struct({
    ...McpFields,
    type: Schema.Literal('http'), url: NonBlank, headers: Schema.optionalKey(StringMap),
    auth: Schema.optionalKey(Schema.Struct({ provider: NonBlank })),
    oauth: Schema.optionalKey(Schema.Struct({
      clientId: Schema.optionalKey(Schema.String), clientSecret: Schema.optionalKey(Schema.String),
      callbackPort: Schema.optionalKey(Schema.Number), callbackUrl: Schema.optionalKey(Schema.String),
      scope: Schema.optionalKey(Schema.String), clientName: Schema.optionalKey(Schema.String),
      clientRegistration: Schema.optionalKey(Schema.Literals(['auto', 'cimd', 'dcr'])),
    })),
  }),
])
export type McpDefinition = typeof McpDefinition.Type

export const McpSummary = Schema.Struct({
  name: NonBlank, source: NonBlank, transport: Schema.Literals(['stdio', 'streamable-http']),
  command: Schema.NullOr(Schema.String), args: Schema.Array(Schema.String), url: Schema.NullOr(Schema.String),
  envKeys: Schema.Array(Schema.String), headerKeys: Schema.Array(Schema.String),
  enabled: Schema.Boolean, exposure: McpExposure, imported: Schema.Boolean,
})
export type McpSummary = typeof McpSummary.Type
export const CapabilitiesSnapshot = Schema.Struct({
  skills: Schema.Array(Schema.Struct({
    name: NonBlank, description: Schema.String, path: NonBlank, sources: Schema.Array(NonBlank),
    enabled: Schema.Boolean, defaultEnabled: Schema.Boolean,
  })),
  configuredMcp: Schema.Array(McpSummary), discoveredMcp: Schema.Array(McpSummary),
  warnings: Schema.Array(Schema.String),
})
export type CapabilitiesSnapshot = typeof CapabilitiesSnapshot.Type

export const UpdateCapabilities = Schema.Union([
  Schema.Struct({ action: Schema.Literal('skill'), name: NonBlank, enabled: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal('import'), name: McpName, source: NonBlank }),
  Schema.Struct({ action: Schema.Literal('remove'), name: McpName }),
  Schema.Struct({ action: Schema.Literal('add'), name: McpName, definition: McpDefinition }),
  Schema.Struct({
    action: Schema.Literal('edit'), name: McpName,
    enabled: Schema.optionalKey(Schema.Boolean), exposure: Schema.optionalKey(McpExposure),
    command: Schema.optionalKey(NonBlank), args: Schema.optionalKey(Schema.Array(Schema.String)),
    url: Schema.optionalKey(NonBlank), env: Schema.optionalKey(StringMap), headers: Schema.optionalKey(StringMap),
  }),
])
export type UpdateCapabilities = typeof UpdateCapabilities.Type
