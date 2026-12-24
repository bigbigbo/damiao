import { Schema } from 'effect'
import { LocalCliProbeItem } from './connectors-sensors.js'
import { NonBlank, Timestamp } from './ids.js'

export const HerdrAvailabilityState = Schema.Literals(['absent', 'stopped', 'incompatible', 'ready'])
export type HerdrAvailabilityState = typeof HerdrAvailabilityState.Type

export const HerdrSocketMode = Schema.Literals(['shared', 'isolated'])
const binaryPath = NonBlank.check(Schema.isMaxLength(4096), Schema.isPattern(/^(?:\/|[A-Za-z]:[\\/]|\\\\)[^\0]*$/))
export const HerdrIntegrationTarget = NonBlank.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/))
export const HerdrIntegrationInstallInput = Schema.Struct({ target: HerdrIntegrationTarget })
export const HerdrIntegration = Schema.Struct({
  target: HerdrIntegrationTarget, label: Schema.String, command: Schema.String, available: Schema.Boolean,
  state: Schema.Literals(['current', 'outdated', 'not_installed']),
})
export const HerdrRuntimeSnapshot = Schema.Struct({
  source: Schema.NullOr(Schema.Literals(['system', 'managed', 'custom'])),
  socketMode: HerdrSocketMode,
  serverVersion: Schema.NullOr(Schema.String),
  protocol: Schema.NullOr(Schema.Number),
  integrations: Schema.Array(HerdrIntegration),
})
export type HerdrRuntimeSnapshot = typeof HerdrRuntimeSnapshot.Type
export const HerdrRuntimeEnsureInput = Schema.Struct({ installManaged: Schema.optionalKey(Schema.Boolean) })

export const HerdrStatusSnapshot = Schema.Struct({
  state: HerdrAvailabilityState,
  binaryPath: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  detail: Schema.String,
  installUrl: Schema.String,
  managedInstallPath: Schema.optionalKey(NonBlank),
  skillEnabled: Schema.Boolean,
  integrationWarnings: Schema.Array(Schema.String),
  detectedCodingClis: Schema.Array(LocalCliProbeItem),
  checkedAt: Timestamp,
  runtime: Schema.optionalKey(HerdrRuntimeSnapshot),
})
export type HerdrStatusSnapshot = typeof HerdrStatusSnapshot.Type

export const HerdrSettingsSnapshot = Schema.Struct({
  binaryPath: Schema.NullOr(binaryPath),
  socketMode: HerdrSocketMode,
  autoStartServer: Schema.Boolean,
})
export type HerdrSettingsSnapshot = typeof HerdrSettingsSnapshot.Type

export const UpdateHerdrSettingsInput = Schema.Struct({
  binaryPath: Schema.optionalKey(Schema.NullOr(binaryPath)),
  socketMode: Schema.optionalKey(HerdrSocketMode),
  autoStartServer: Schema.optionalKey(Schema.Boolean),
})
export type UpdateHerdrSettingsInput = typeof UpdateHerdrSettingsInput.Type

export const maxOrchestrationChars = 4096

export const OrchestrationPreferencesPayload = Schema.Struct({
  content: Schema.String,
  exists: Schema.Boolean,
  path: Schema.String,
  revision: NonBlank,
  maxChars: Schema.Literal(maxOrchestrationChars),
  fallbackSource: Schema.NullOr(Schema.Literal('user_md')),
})
export type OrchestrationPreferencesPayload = typeof OrchestrationPreferencesPayload.Type

export const UpdateOrchestrationPreferencesInput = Schema.Struct({
  content: Schema.String.check(Schema.isMaxLength(maxOrchestrationChars)),
  expectedRevision: NonBlank,
})
export type UpdateOrchestrationPreferencesInput = typeof UpdateOrchestrationPreferencesInput.Type

export const GenerateOrchestrationDraftInput = Schema.Struct({
  prompt: Schema.String.check(Schema.isMaxLength(maxOrchestrationChars)),
  currentMarkdown: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(maxOrchestrationChars))),
})
export type GenerateOrchestrationDraftInput = typeof GenerateOrchestrationDraftInput.Type

export const GenerateOrchestrationDraftResult = Schema.Struct({ draft: NonBlank.check(Schema.isMaxLength(maxOrchestrationChars)) })
export type GenerateOrchestrationDraftResult = typeof GenerateOrchestrationDraftResult.Type

export const HerdrCleanupResult = Schema.Struct({
  status: Schema.Literals(['cleaned', 'cleanable', 'not_owned', 'agent_working', 'active_watch_exists',
    'dirty_worktree', 'invalid_confirmation', 'unavailable', 'cleanup_failed']),
  workspaceId: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  confirmToken: Schema.optionalKey(Schema.String),
  dirtyFiles: Schema.Array(Schema.String),
  commits: Schema.Array(Schema.String),
  message: Schema.String,
})
export type HerdrCleanupResult = typeof HerdrCleanupResult.Type

export const HERDR_KEY_PATTERN = /^(?=.{1,32}$)[A-Za-z0-9][A-Za-z0-9_-]*(?:\+[A-Za-z0-9][A-Za-z0-9_-]*)*$/
