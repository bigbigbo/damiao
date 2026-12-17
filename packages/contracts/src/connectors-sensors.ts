import { Schema, SchemaGetter } from 'effect'
import { HttpUrl, NonBlank, Version } from './ids.js'

const Timestamp = Schema.String

/**
 * Open, validated identifier for any Connector, Sensor, or Ambient cold-index source
 * (e.g. 'github', 'jira', 'slack', 'mcp:linear', 'os-notifications', 'custom:webhook').
 */
export const SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9:._-]{0,63}$/
export const SourceId = NonBlank.check(Schema.isPattern(SOURCE_ID_PATTERN))
export type SourceId = typeof SourceId.Type

export const ConfigFieldType = Schema.Literals([
  'string',
  'secret',
  'number',
  'boolean',
  'string_list',
  'select',
])
export type ConfigFieldType = typeof ConfigFieldType.Type

export const ConfigFieldOption = Schema.Struct({
  label: NonBlank,
  value: NonBlank,
})
export type ConfigFieldOption = typeof ConfigFieldOption.Type

/** Declarative configuration field schema driving UI forms and automatic secret redaction. */
export const ConfigFieldSchema = Schema.Struct({
  key: NonBlank,
  label: NonBlank,
  type: ConfigFieldType,
  required: Schema.optionalKey(Schema.Boolean),
  description: Schema.optionalKey(Schema.String),
  placeholder: Schema.optionalKey(Schema.String),
  defaultValue: Schema.optionalKey(Schema.Json),
  options: Schema.optionalKey(Schema.Array(ConfigFieldOption)),
})
export type ConfigFieldSchema = typeof ConfigFieldSchema.Type

// --- Connector (Hands) Contracts ---

export const ConnectorKind = Schema.Literals(['mcp', 'local-plugin'])
export type ConnectorKind = typeof ConnectorKind.Type

export const ConnectorHealthStatus = Schema.Literals([
  'ready',
  'unconfigured',
  'degraded',
  'error',
  'disabled',
])
export type ConnectorHealthStatus = typeof ConnectorHealthStatus.Type

export const ConnectorHealth = Schema.Struct({
  status: ConnectorHealthStatus,
  detail: Schema.String,
  checkedAt: Schema.NullOr(Timestamp),
})
export type ConnectorHealth = typeof ConnectorHealth.Type

export const ConnectorToolDescriptor = Schema.Struct({
  name: NonBlank,
  description: Schema.String,
  readOnly: Schema.Boolean,
  inputSchema: Schema.optionalKey(Schema.Json),
})
export type ConnectorToolDescriptor = typeof ConnectorToolDescriptor.Type

export const ConnectorDescriptor = Schema.Struct({
  id: SourceId,
  kind: ConnectorKind,
  name: NonBlank,
  description: Schema.String,
  builtIn: Schema.Boolean,
  configSchema: Schema.Array(ConfigFieldSchema),
  readOnlyToolAllowlist: Schema.optionalKey(Schema.Array(NonBlank)),
  icon: Schema.optionalKey(Schema.NullOr(NonBlank)),
  managedBy: Schema.optionalKey(Schema.NullOr(Schema.Literals(['builtin', 'composio', 'mcp', 'user-plugin']))),
  accountLabel: Schema.optionalKey(Schema.NullOr(NonBlank)),
})
export type ConnectorDescriptor = typeof ConnectorDescriptor.Type

export const ConnectorInstanceConfig = Schema.Struct({
  id: SourceId,
  kind: ConnectorKind,
  enabled: Schema.Boolean,
  config: Schema.Record(Schema.String, Schema.Json),
  secretKeys: Schema.optionalKey(Schema.Array(NonBlank)),
  hasSecrets: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  updatedAt: Schema.NullOr(Timestamp),
})
export type ConnectorInstanceConfig = typeof ConnectorInstanceConfig.Type

export const ConnectorStatusSnapshot = Schema.Struct({
  descriptor: ConnectorDescriptor,
  config: ConnectorInstanceConfig,
  health: ConnectorHealth,
  toolCount: Version,
  readOnlyToolNames: Schema.Array(NonBlank),
  boundSensorIds: Schema.Array(SourceId),
})
export type ConnectorStatusSnapshot = typeof ConnectorStatusSnapshot.Type

// --- Sensor (Ears) Contracts ---

export const SensorMode = Schema.Literals(['pull', 'push', 'agent-patrol'])
export type SensorMode = typeof SensorMode.Type

export const SensorIntervalSec = Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 86_400 }))
export type SensorIntervalSec = typeof SensorIntervalSec.Type

export const SensorDescriptor = Schema.Struct({
  id: SourceId,
  name: NonBlank,
  description: Schema.String,
  mode: SensorMode,
  /** Omitted or null denotes a Standalone Sensor (e.g. OS notifications, FS watch, Webhook). */
  connectorId: Schema.optionalKey(Schema.NullOr(SourceId)),
  defaultIntervalSec: Schema.optionalKey(SensorIntervalSec),
  configSchema: Schema.Array(ConfigFieldSchema),
  builtIn: Schema.Boolean,
})
export type SensorDescriptor = typeof SensorDescriptor.Type

export const SensorInstanceConfig = Schema.Struct({
  id: SourceId,
  enabled: Schema.Boolean,
  connectorId: Schema.optionalKey(Schema.NullOr(SourceId)),
  intervalSec: Schema.optionalKey(Schema.NullOr(SensorIntervalSec)),
  config: Schema.Record(Schema.String, Schema.Json),
  secretKeys: Schema.optionalKey(Schema.Array(NonBlank)),
  hasSecrets: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  updatedAt: Schema.NullOr(Timestamp),
})
export type SensorInstanceConfig = typeof SensorInstanceConfig.Type

export const SensorRuntimeHealth = Schema.Literals([
  'idle',
  'running',
  'listening',
  'backoff',
  'error',
  'disabled',
])
export type SensorRuntimeHealth = typeof SensorRuntimeHealth.Type

export const SensorStatusSnapshot = Schema.Struct({
  descriptor: SensorDescriptor,
  config: SensorInstanceConfig,
  health: SensorRuntimeHealth,
  lastSyncAt: Schema.NullOr(Timestamp),
  lastSuccessAt: Schema.NullOr(Timestamp),
  lastError: Schema.NullOr(Schema.String),
  consecutiveFailures: Version,
  nextRetryAt: Schema.NullOr(Timestamp),
  baselineEstablished: Schema.Boolean,
  eventCount: Version,
})
export type SensorStatusSnapshot = typeof SensorStatusSnapshot.Type

export const SensorActorRole = Schema.Literals(['author', 'assignee', 'reviewer', 'requester', 'participant', 'observer'])
export type SensorActorRole = typeof SensorActorRole.Type
export const SensorCourtHint = Schema.Literals(['you', 'me', 'them', 'time'])
export const SensorProbeBinding = Schema.Struct({ kind: NonBlank, args: Schema.Record(Schema.String, Schema.Json) })
export type SensorProbeBinding = typeof SensorProbeBinding.Type
const SensorSourceDetails = Schema.Struct({
  actorRole: Schema.optionalKey(SensorActorRole),
  courtHint: Schema.optionalKey(SensorCourtHint),
  initialMisclassification: Schema.optionalKey(Schema.Boolean),
  changeSummary: Schema.optionalKey(NonBlank.check(Schema.isMaxLength(240))),
  url: Schema.optionalKey(HttpUrl),
  probe: Schema.optionalKey(SensorProbeBinding),
})

export const SensorFact = Schema.Struct({
  object: NonBlank,
  state: Schema.Literals(['open', 'progressed', 'done', 'reopened']),
  firsthand: Schema.Boolean,
  summary: NonBlank,
  actor: Schema.optionalKey(NonBlank),
  ...SensorSourceDetails.fields,
  request: Schema.optionalKey(Schema.Struct({ toSelf: Schema.Boolean, what: NonBlank })),
  startsAt: Schema.optionalKey(Timestamp),
  endsAt: Schema.optionalKey(Timestamp),
  dueAt: Schema.optionalKey(Timestamp),
})
export type SensorFact = typeof SensorFact.Type

export const SensorFragmentInput = Schema.Struct({
  source: Schema.optionalKey(SourceId),
  threadId: NonBlank,
  threadTitle: Schema.optionalKey(Schema.NullOr(Schema.String)),
  sender: NonBlank,
  timestamp: Timestamp,
  content: NonBlank,
  workspaceHint: Schema.optionalKey(Schema.NullOr(Schema.String)),
  metadata: Schema.optionalKey(Schema.Json),
  facts: Schema.optionalKey(Schema.Array(SensorFact)),
  directed: Schema.optionalKey(Schema.Boolean),
})
export type SensorFragmentInput = typeof SensorFragmentInput.Type

/**
 * Normalized signal emitted by any Pull or Push Sensor.
 * Structurally compatible with ConnectorChange and cold-index fragment ingestion.
 */
export const SensorEvent = Schema.Struct({
  objectId: NonBlank,
  observation: NonBlank,
  observedAt: Timestamp,
  source: Schema.optionalKey(SourceId),
  sender: Schema.optionalKey(NonBlank),
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The conversation channel the signal came from (e.g. Slack `#prod`). */
  channel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  threadId: Schema.optionalKey(NonBlank),
  workspaceHint: Schema.optionalKey(Schema.NullOr(Schema.String)),
  metadata: Schema.optionalKey(Schema.Json),
})
export type SensorEvent = typeof SensorEvent.Type

export const SensorPollResult = Schema.Struct({
  nextCursor: Schema.Record(Schema.String, Schema.Json),
  events: Schema.Array(SensorEvent),
  fragments: Schema.optionalKey(Schema.Array(SensorFragmentInput)),
  baselineEstablished: Schema.Boolean,
})
export type SensorPollResult = typeof SensorPollResult.Type

// --- V2 Connectors & Sensors HTTP API Contracts ---

export const ConnectorsV2ListPayload = Schema.Struct({
  items: Schema.Array(ConnectorStatusSnapshot),
})
export type ConnectorsV2ListPayload = typeof ConnectorsV2ListPayload.Type

export const UpdateConnectorV2Input = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  config: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})
export type UpdateConnectorV2Input = typeof UpdateConnectorV2Input.Type

export const SensorsListPayload = Schema.Struct({
  items: Schema.Array(SensorStatusSnapshot),
  maxFragments: Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 100_000 })),
})
export type SensorsListPayload = typeof SensorsListPayload.Type

export const UpdateSensorV2Input = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  connectorId: Schema.optionalKey(Schema.NullOr(SourceId)),
  intervalSec: Schema.optionalKey(Schema.NullOr(SensorIntervalSec)),
  config: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})
export type UpdateSensorV2Input = typeof UpdateSensorV2Input.Type

export const RunSensorV2Input = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean),
  ignoreBackoff: Schema.optionalKey(Schema.Boolean),
})
export type RunSensorV2Input = typeof RunSensorV2Input.Type

export const SensorRunSkipReason = Schema.Literals([
  'disabled',
  'connector_disabled',
  'backoff',
  'already_running',
])
export type SensorRunSkipReason = typeof SensorRunSkipReason.Type

export const SensorRunResultPayload = Schema.Struct({
  sensorId: SourceId,
  ok: Schema.Boolean,
  skipped: Schema.Boolean,
  reason: Schema.optionalKey(SensorRunSkipReason),
  baselineEstablished: Schema.Boolean,
  isBaselineRun: Schema.Boolean,
  fragmentCount: Version,
  changeCount: Version,
  insertedCount: Schema.optionalKey(Version),
  deduplicatedCount: Schema.optionalKey(Version),
  evictedCount: Schema.optionalKey(Version),
  error: Schema.NullOr(Schema.String),
  syncedAt: Timestamp,
  status: SensorStatusSnapshot,
})
export type SensorRunResultPayload = typeof SensorRunResultPayload.Type

// --- User-Directory Dynamic Plugin Loader Contracts ---

export const UserPluginKind = Schema.Literals(['connector', 'sensor'])
export type UserPluginKind = typeof UserPluginKind.Type

export const UserPluginDiagnostic = Schema.Struct({
  kind: UserPluginKind,
  fileName: NonBlank,
  filePath: NonBlank,
  pluginId: Schema.NullOr(Schema.String),
  error: NonBlank,
  detectedAt: Timestamp,
})
export type UserPluginDiagnostic = typeof UserPluginDiagnostic.Type

export const UserPluginsSnapshot = Schema.Struct({
  connectorsDir: NonBlank,
  sensorsDir: NonBlank,
  diagnostics: Schema.Array(UserPluginDiagnostic),
  loadedConnectorIds: Schema.Array(SourceId),
  loadedSensorIds: Schema.Array(SourceId),
  lastReloadedAt: Schema.NullOr(Timestamp),
})
export type UserPluginsSnapshot = typeof UserPluginsSnapshot.Type

export const UserPluginsReloadResult = Schema.Struct({
  connectorsDir: NonBlank,
  sensorsDir: NonBlank,
  connectorsLoaded: Version,
  sensorsLoaded: Version,
  loadedConnectorIds: Schema.Array(SourceId),
  loadedSensorIds: Schema.Array(SourceId),
  diagnostics: Schema.Array(UserPluginDiagnostic),
  reloadedAt: Timestamp,
})
export type UserPluginsReloadResult = typeof UserPluginsReloadResult.Type

// --- Composio & local CLI V2 contracts ---

const ToolkitSlug = NonBlank.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/))
const ComposioLabelInput = Schema.String.pipe(Schema.decodeTo(Schema.String.check(Schema.isMaxLength(64)), {
  decode: SchemaGetter.transform((value) => value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim()),
  encode: SchemaGetter.transform((value) => value),
}))
const ComposioAuthId = NonBlank.check(Schema.isPattern(/^cauth_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/))
const CheckedTimestamp = Schema.String.check(Schema.makeFilter((value) => Number.isFinite(Date.parse(value))))

export const ComposioCatalogItem = Schema.Struct({
  slug: ToolkitSlug,
  name: NonBlank,
  description: Schema.String,
  category: Schema.Literals(['mail', 'calendar', 'docs', 'issues', 'chat', 'other']),
  supportsMultiAccount: Schema.Boolean,
  supportsSensor: Schema.Boolean,
})
export type ComposioCatalogItem = typeof ComposioCatalogItem.Type

export const ComposioAccountStatus = Schema.Literals(['pending', 'active', 'failed', 'expired'])
export type ComposioAccountStatus = typeof ComposioAccountStatus.Type

export const ComposioManagedAccount = Schema.Struct({
  authId: ComposioAuthId,
  connectorId: SourceId,
  toolkit: ToolkitSlug,
  label: NonBlank,
  status: ComposioAccountStatus,
  connectedAccountId: Schema.NullOr(NonBlank),
  sessionId: Schema.NullOr(NonBlank),
  sensorId: Schema.NullOr(SourceId),
  error: Schema.NullOr(Schema.String),
  createdAt: CheckedTimestamp,
  updatedAt: CheckedTimestamp,
})
export type ComposioManagedAccount = typeof ComposioManagedAccount.Type

export const ComposioStatusSnapshot = Schema.Struct({
  hasApiKey: Schema.Boolean,
  apiKey: Schema.NullOr(Schema.Literal('********')),
  catalog: Schema.Array(ComposioCatalogItem),
  accounts: Schema.Array(ComposioManagedAccount),
})
export type ComposioStatusSnapshot = typeof ComposioStatusSnapshot.Type

export const UpdateComposioConfigInput = Schema.Struct({ apiKey: Schema.NullOr(Schema.String) })
export type UpdateComposioConfigInput = typeof UpdateComposioConfigInput.Type

export const StartComposioAuthInput = Schema.Struct({
  toolkit: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/i)).pipe(Schema.decodeTo(ToolkitSlug, {
    decode: SchemaGetter.transform((value) => value.toLowerCase()),
    encode: SchemaGetter.transform((value) => value),
  })),
  label: Schema.optionalKey(Schema.NullOr(ComposioLabelInput)),
  replaceAuthId: Schema.optionalKey(ComposioAuthId),
})
export type StartComposioAuthInput = typeof StartComposioAuthInput.Type

export const StartComposioAuthResult = Schema.Struct({
  authId: ComposioAuthId,
  connectorId: SourceId,
  toolkit: ToolkitSlug,
  label: NonBlank,
  redirectUrl: NonBlank.check(Schema.isPattern(/^https?:\/\//i)),
  status: ComposioAccountStatus,
  connectedAccountId: Schema.optionalKey(NonBlank),
})
export type StartComposioAuthResult = typeof StartComposioAuthResult.Type

export const PollComposioAuthResult = Schema.Struct({
  account: ComposioManagedAccount,
  connector: Schema.NullOr(ConnectorStatusSnapshot),
  sensor: Schema.NullOr(SensorStatusSnapshot),
})
export type PollComposioAuthResult = typeof PollComposioAuthResult.Type

export const DeleteComposioAccountResult = Schema.Struct({
  ok: Schema.Boolean,
  connectorId: SourceId,
  sensorId: Schema.NullOr(SourceId),
})
export type DeleteComposioAccountResult = typeof DeleteComposioAccountResult.Type

export const LocalCliProbeStatus = Schema.Literals(['ready', 'needs_login', 'missing', 'error', 'stopped', 'incompatible'])
export type LocalCliProbeStatus = typeof LocalCliProbeStatus.Type

export const LocalCliProbeItem = Schema.Struct({
  id: NonBlank,
  name: NonBlank,
  command: NonBlank,
  status: LocalCliProbeStatus,
  path: Schema.NullOr(NonBlank),
  version: Schema.NullOr(NonBlank),
  detail: Schema.String,
  installUrl: Schema.NullOr(NonBlank),
})
export type LocalCliProbeItem = typeof LocalCliProbeItem.Type

export const LocalCliProbesSnapshot = Schema.Struct({ items: Schema.Array(LocalCliProbeItem), checkedAt: CheckedTimestamp })
export type LocalCliProbesSnapshot = typeof LocalCliProbesSnapshot.Type
