import type {
  AmbientConnectorKind,
  AmbientConnectorSource,
  AmbientFragment,
  ComposioStatusSnapshot,
  ConnectorStatusSnapshot,
  ConnectorsConfig,
  ConnectorsStatusSnapshot,
  ConnectorSyncRunResult,
  DeleteComposioAccountResult,
  DomainError,
  JsonValue,
  LocalCliProbesSnapshot,
  PollComposioAuthResult,
  RunSensorV2Input,
  SensorRunResultPayload,
  SensorStatusSnapshot,
  SourceId,
  StartComposioAuthInput,
  StartComposioAuthResult,
  UpdateComposioConfigInput,
  UpdateConnectorsConfig,
  UpdateConnectorV2Input,
  UpdateSensorV2Input,
  UserPluginsReloadResult,
  UserPluginsSnapshot,
} from '@damiao/contracts'
import { Context, Schema, type Effect } from 'effect'
import type { BrainTool } from '../brain/domain.js'
import type { AgentPatrolExecutor } from './agent-patrol.js'
import type { McpClientPool } from './mcp-pool.js'
import type { UserPluginLoader } from './plugin-loader.js'
import type { ConnectorRegistry, SensorReadOnlyViolationError } from './registry.js'
import type { SensorRuntime } from './sensor-runtime.js'

export type ConnectorServiceError = DomainError | SensorReadOnlyViolationError | AmbientConnectorError

export class AmbientReadOnlyViolationError extends Schema.TaggedError<AmbientReadOnlyViolationError>()(
  'AmbientReadOnlyViolationError',
  {
    connector: Schema.String,
    command: Schema.String,
    args: Schema.Array(Schema.String),
    message: Schema.String,
  },
) {}

export class AmbientConnectorError extends Schema.TaggedError<AmbientConnectorError>()(
  'AmbientConnectorError',
  {
    connector: Schema.String,
    message: Schema.String,
  },
) {}

/**
 * Uniform connector output item (Section 3.3):
 * only objectId, 1-2 sentence observation, and observedAt timestamp.
 */
export interface ConnectorChange {
  readonly objectId: string
  readonly observation: string
  readonly observedAt: string
  readonly sender?: string
  readonly title?: string | null
  /** The conversation channel the change came from (e.g. Slack `#prod`); urgent channel rules match only this. */
  readonly channel?: string | null
  readonly workspaceHint?: string | null
  readonly metadata?: JsonValue
}

export interface ConnectorPollResult {
  readonly nextCursor: Record<string, JsonValue>
  readonly changes: readonly ConnectorChange[]
  readonly fragments?: readonly NewAmbientFragmentInput[]
  readonly baselineEstablished: boolean
}

export interface NewAmbientFragmentInput {
  readonly source: AmbientConnectorSource
  readonly threadId: string
  readonly threadTitle?: string | null
  readonly sender: string
  readonly timestamp: string
  readonly content: string
  readonly workspaceHint?: string | null
  readonly metadata?: JsonValue
}

export interface AmbientSearchOptions {
  readonly query: string
  readonly sources?: readonly AmbientConnectorSource[]
  readonly limit?: number
}

export interface AmbientContextServiceShape {
  readonly connectorRegistry: ConnectorRegistry
  readonly sensorRuntime: SensorRuntime
  readonly mcpPool: McpClientPool
  readonly userPluginLoader: UserPluginLoader
  getConfig(): Effect.Effect<ConnectorsConfig, DomainError>
  updateConfig(input: UpdateConnectorsConfig): Effect.Effect<ConnectorsConfig, DomainError>
  getStatus(): Effect.Effect<ConnectorsStatusSnapshot, DomainError>
  probe(): Effect.Effect<ConnectorsStatusSnapshot, DomainError>
  search(options: AmbientSearchOptions): Effect.Effect<readonly AmbientFragment[], DomainError>
  syncConnectors(connector?: AmbientConnectorKind): Effect.Effect<ConnectorSyncRunResult, DomainError>
  listConnectorsV2(): Effect.Effect<readonly ConnectorStatusSnapshot[], ConnectorServiceError>
  updateConnectorV2(id: SourceId, patch: UpdateConnectorV2Input): Effect.Effect<ConnectorStatusSnapshot, ConnectorServiceError>
  probeConnectorV2(id: SourceId): Effect.Effect<ConnectorStatusSnapshot, ConnectorServiceError>
  listSensors(): Effect.Effect<{ readonly items: readonly SensorStatusSnapshot[]; readonly maxFragments: number }, ConnectorServiceError>
  updateSensor(id: SourceId, patch: UpdateSensorV2Input): Effect.Effect<SensorStatusSnapshot, ConnectorServiceError>
  runSensor(id: SourceId, opts?: RunSensorV2Input): Effect.Effect<SensorRunResultPayload, ConnectorServiceError>
  getUserPluginsSnapshot(): Effect.Effect<UserPluginsSnapshot, ConnectorServiceError>
  reloadUserPlugins(): Effect.Effect<UserPluginsReloadResult, ConnectorServiceError>
  getComposioStatus(): Effect.Effect<ComposioStatusSnapshot, ConnectorServiceError>
  updateComposioConfig(input: UpdateComposioConfigInput): Effect.Effect<ComposioStatusSnapshot, ConnectorServiceError>
  startComposioAuth(input: StartComposioAuthInput): Effect.Effect<StartComposioAuthResult, ConnectorServiceError>
  pollComposioAuth(authId: string): Effect.Effect<PollComposioAuthResult, ConnectorServiceError>
  deleteComposioAccount(connectorId: SourceId): Effect.Effect<DeleteComposioAccountResult, ConnectorServiceError>
  probeLocalClis(): Effect.Effect<LocalCliProbesSnapshot, ConnectorServiceError>
  bindAgentPatrol(executor: AgentPatrolExecutor): void
  listEnabledBrainTools(): Effect.Effect<readonly BrainTool[], ConnectorServiceError>
  listReadOnlyPatrolTools(
    connectorId: SourceId | null,
    allowedToolNames: readonly string[],
  ): Effect.Effect<readonly BrainTool[], ConnectorServiceError>
  syncMcpJson(): Effect.Effect<readonly SourceId[], ConnectorServiceError>
}

export class AmbientContextService extends Context.Service<AmbientContextService, AmbientContextServiceShape>()(
  '@damiao/daemon/AmbientContextService',
) {}
