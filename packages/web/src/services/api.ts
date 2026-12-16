import {
  AssetContentResponse,
  AssetListResponse,
  AssetRecord,
  AssistantSoul,
  AttentionConfig,
  AttentionExplanation,
  AttentionExposeResult,
  AttentionHabitsResult,
  AttentionLedger,
  AttentionLogs,
  AttentionLoop,
  AttentionOnboarding,
  AttentionReactResult,
  type AttentionRuleInput,
  type ReactAttentionTouchInput,
  type UpdateAttentionConfigInput,
  type UpdateAttentionHabitInput,
  type UpdateAttentionLoopInput,
  type UpdateWorldFactInput,
  WorldFact,
  Bootstrap,
  BrainModelConfig,
  BrainModelSettings,
  AIConversationSearchResult,
  ConversationSearchResult,
  type ConversationSearchInput,
  JudgeModelConfig, JudgeModelSettings, JudgeTestResults,
  ClientRequestId,
  ComposioStatusSnapshot,
  ConnectorsConfig,
  CapabilitiesSnapshot,
  type UpdateCapabilities,
  ConnectorsStatusSnapshot,
  ConnectorsV2ListPayload,
  ConnectorStatusSnapshot,
  ConnectorSyncRunResult,
  Decision,
  DeleteComposioAccountResult,
  EffectiveBrainModel,
  GenerateOrchestrationDraftResult,
  HerdrStatusSnapshot,
  OrchestrationPreferencesPayload,
  type GenerateOrchestrationDraftInput,
  type UpdateOrchestrationPreferencesInput,
  ImageAttachment,
  LastSeen,
  LiveActivitySnapshot,
  LocalCliProbesSnapshot,
  MessagePage,
  MessageBookmarkIds,
  MessageResult,
  MiniAppManifest,
  MiniAppRefreshResult,
  MiniAppRefreshStatus,
  MiniAppSummary,
  PresenceSnapshot,
  PollComposioAuthResult,
  Schedule,
  ScheduleList,
  SensorRunResultPayload,
  SensorsListPayload,
  SensorStatusSnapshot,
  StartComposioAuthResult,
  Thread,
  ThreadPage,
  UserPluginsReloadResult,
  UserPluginsSnapshot,
  type AddLibraryFileInput,
  type AgentEvent,
  type AmbientConnectorKind,
  type AssetListQuery,
  type AssetUpdateInput,
  type DecisionId,
  type EventSeq,
  type JsonValue,
  type MessageId,
  type ReportPresenceInput,
  type RunSensorV2Input,
  type SourceId,
  type StartComposioAuthInput,
  type CreateSchedule,
  type ScheduleAction,
  type ScheduleCommandInput,
  type UpdateSchedule,
  type ThreadId,
  type ThreadStatus,
  type UpdateBrainModelConfig,
  type UpdateComposioConfigInput,
  type UpdateConnectorsConfig,
  type UpdateConnectorV2Input,
  type UpdateSensorV2Input,
} from '@damiao/contracts'
import { Effect, Schema } from 'effect'
import {
  DecodeError,
  HttpError,
  NetworkError,
  UnauthorizedError,
  VersionConflictError,
  type ApiError,
} from './errors.js'
import { streamEvents, type BrainDeltaFrame, type StreamEventsError } from './sse.js'

const DecisionList = Schema.Array(Decision)
const ThreadList = Schema.Array(Thread)

export const MiniAppUiPayload = Schema.Struct({
  appId: Schema.String,
  version: Schema.String,
  enabledVersion: Schema.NullOr(Schema.String),
  previousVersion: Schema.NullOr(Schema.String),
  manifest: MiniAppManifest,
  html: Schema.String,
  csp: Schema.String,
  trustedBuiltinPopups: Schema.optionalKey(Schema.Boolean),
  refreshStatus: Schema.optionalKey(MiniAppRefreshStatus),
})
export type MiniAppUiPayload = typeof MiniAppUiPayload.Type

export const BrainModelUpdateResultPayload = Schema.Struct({
  brainConfig: BrainModelConfig,
  effectiveBrainModel: EffectiveBrainModel,
})
export type BrainModelUpdateResultPayload = typeof BrainModelUpdateResultPayload.Type

export const AbortBrainResultPayload = Schema.Struct({
  aborted: Schema.Boolean,
  messageId: Schema.NullOr(Schema.String),
})
export type AbortBrainResultPayload = typeof AbortBrainResultPayload.Type

export const AssetRevealResult = Schema.Struct({
  revealed: Schema.Boolean,
  path: Schema.String,
})
export type AssetRevealResult = typeof AssetRevealResult.Type

export const AssetReindexResult = Schema.Struct({
  indexed: Schema.Int,
  rootDir: Schema.String,
})
export type AssetReindexResult = typeof AssetReindexResult.Type

function buildAssetQuery(query: AssetListQuery): string {
  const params = new URLSearchParams()
  if (query.q?.trim()) params.set('q', query.q.trim())
  if (query.scope) params.set('scope', query.scope)
  if (query.zone) params.set('zone', query.zone)
  if (query.kind) params.set('kind', query.kind)
  if (query.threadId) params.set('threadId', query.threadId)
  if (query.focusId) params.set('focusId', query.focusId)
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  const serialized = params.toString()
  return serialized ? `?${serialized}` : ''
}

export interface MiniAppApiResponse {
  readonly status: number
  readonly ok: boolean
  readonly body: JsonValue
  readonly code?: string
  readonly error?: string
}

export function createClientRequestId(): ClientRequestId {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return ClientRequestId.make(globalThis.crypto.randomUUID())
  }
  const fallback = `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return ClientRequestId.make(fallback)
}

type MessagePageQuery = { limit?: number; before?: EventSeq; after?: EventSeq; aroundSeq?: EventSeq }

function buildPageQuery(query?: MessagePageQuery): string {
  if (!query) return ''
  const params = new URLSearchParams()
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.before !== undefined) params.set('before', String(query.before))
  if (query.after !== undefined) params.set('after', String(query.after))
  if (query.aroundSeq !== undefined) params.set('aroundSeq', String(query.aroundSeq))
  const serialized = params.toString()
  return serialized ? `?${serialized}` : ''
}

async function extractErrorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown }
    if (typeof body?.error === 'string' && body.error.trim().length > 0) {
      return body.error
    }
  } catch {
    // Response is not JSON; fall back to HTTP status text.
  }
  return response.statusText || `HTTP ${response.status}`
}

export interface ApiClientConfig {
  readonly baseUrl?: string
  readonly getToken: () => string | null
  readonly fetchImpl?: typeof fetch
  readonly generateRequestId?: () => ClientRequestId
}

export function resolveDaemonBaseUrl(override?: string): string {
  return override?.trim().replace(/\/+$/, '') ?? ''
}

export interface PostMessageInput {
  readonly content: string
  readonly role?: 'user' | 'assistant' | 'system'
  readonly refs?: ReadonlyArray<JsonValue>
  readonly clientRequestId?: ClientRequestId
}

export interface OpenThreadInput {
  readonly expectedVersion?: number
  readonly title?: string
  readonly clientRequestId?: ClientRequestId
}

export interface RenameThreadInput {
  readonly title: string
  readonly clientRequestId?: ClientRequestId
}

export interface ReplyThreadInput {
  readonly content: string
  readonly expectedVersion: number
  readonly refs?: ReadonlyArray<JsonValue>
  readonly clientRequestId?: ClientRequestId
}

export interface AnswerDecisionInput {
  readonly expectedVersion: number
  readonly status: 'approved' | 'rejected'
  readonly answer?: JsonValue
  readonly clientRequestId?: ClientRequestId
}

export interface AdvanceLastSeenInput {
  readonly expectedVersion: number
  readonly seq: EventSeq
  readonly clientRequestId?: ClientRequestId
}

export function createApiClient(config: ApiClientConfig) {
  const fetchFn = config.fetchImpl ?? fetch
  const baseUrl = resolveDaemonBaseUrl(config.baseUrl)
  const nextRequestId = config.generateRequestId ?? createClientRequestId

  function requireToken(): Effect.Effect<string, UnauthorizedError> {
    const token = config.getToken()?.trim()
    if (!token) {
      return Effect.fail(new UnauthorizedError({ message: 'Missing Bearer token' }))
    }
    return Effect.succeed(token)
  }

  function requestJson<Value>(
    path: string,
    schema: Schema.Decoder<Value>,
    options?: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown; signal?: AbortSignal },
  ): Effect.Effect<Value, ApiError> {
    return Effect.gen(function* () {
      const token = yield* requireToken()
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      }
      const body = options?.body
      const isFormData = body instanceof FormData
      if (body !== undefined && !isFormData) {
        headers['Content-Type'] = 'application/json'
      }

      const response = yield* Effect.tryPromise({
        try: () => fetchFn(`${baseUrl}${path}`, {
          method: options?.method ?? 'GET',
          headers,
          body: isFormData ? body : body === undefined ? undefined : JSON.stringify(body),
          signal: options?.signal,
        }),
        catch: (cause) => new NetworkError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
      })

      if (response.status === 401) {
        const message = yield* Effect.promise(() => extractErrorMessage(response))
        return yield* Effect.fail(new UnauthorizedError({ message }))
      }
      if (response.status === 409) {
        const message = yield* Effect.promise(() => extractErrorMessage(response))
        return yield* Effect.fail(new VersionConflictError({ message }))
      }
      if (!response.ok) {
        const message = yield* Effect.promise(() => extractErrorMessage(response))
        return yield* Effect.fail(new HttpError({ status: response.status, message }))
      }

      const raw = yield* Effect.tryPromise({
        try: () => response.json() as Promise<unknown>,
        catch: (cause) => new DecodeError({
          message: `Invalid JSON body: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
      })

      return yield* Schema.decodeUnknownEffect(schema)(raw).pipe(
        Effect.mapError((error) => new DecodeError({ message: error.message })),
      )
    })
  }

  return {
    bootstrap(query?: { limit?: number; before?: EventSeq }, signal?: AbortSignal) {
      return requestJson(`/v1/bootstrap${buildPageQuery(query)}`, Bootstrap, { signal })
    },

    getMessages(query?: MessagePageQuery, signal?: AbortSignal) {
      return requestJson(`/v1/messages${buildPageQuery(query)}`, MessagePage, { signal })
    },

    searchConversations(input: ConversationSearchInput, signal?: AbortSignal) {
      return requestJson('/v1/conversations/search', ConversationSearchResult, { method: 'POST', body: input, signal })
    },

    searchConversationsWithAI(input: ConversationSearchInput, signal?: AbortSignal) {
      return requestJson('/v1/conversations/search/ai', AIConversationSearchResult, { method: 'POST', body: input, signal })
    },

    uploadImage(file: File, signal?: AbortSignal) {
      const body = new FormData()
      body.append('file', file)
      return requestJson('/v1/attachments/images', ImageAttachment, { method: 'POST', body, signal })
    },

    postMessage(input: PostMessageInput) {
      return requestJson('/v1/messages', MessageResult, {
        method: 'POST',
        body: {
          clientRequestId: input.clientRequestId ?? nextRequestId(),
          expectedVersion: 0,
          content: input.content,
          ...(input.role ? { role: input.role } : {}),
          ...(input.refs && input.refs.length > 0 ? { refs: input.refs } : {}),
        },
      })
    },

    listThreads(signal?: AbortSignal, status?: ThreadStatus) {
      const qs = status ? `?status=${encodeURIComponent(status)}` : ''
      return requestJson(`/v1/threads${qs}`, ThreadList, { signal })
    },

    openThread(input: OpenThreadInput) {
      return requestJson('/v1/threads', Thread, {
        method: 'POST',
        body: {
          clientRequestId: input.clientRequestId ?? nextRequestId(),
          expectedVersion: input.expectedVersion ?? 0,
          ...(input.title?.trim() ? { title: input.title.trim() } : {}),
        },
      })
    },

    getThread(id: ThreadId, query?: MessagePageQuery, signal?: AbortSignal) {
      return requestJson(
        `/v1/threads/${encodeURIComponent(id)}${buildPageQuery(query)}`,
        ThreadPage,
        { signal },
      )
    },

    renameThread(id: ThreadId, input: RenameThreadInput) {
      return requestJson(`/v1/threads/${encodeURIComponent(id)}`, Thread, {
        method: 'PATCH',
        body: { clientRequestId: input.clientRequestId ?? nextRequestId(), title: input.title },
      })
    },

    closeThread(id: ThreadId, expectedVersion: number) {
      return requestJson(`/v1/threads/${encodeURIComponent(id)}/close`, Thread, {
        method: 'POST', body: { clientRequestId: nextRequestId(), expectedVersion },
      })
    },

    replyToThread(id: ThreadId, input: ReplyThreadInput) {
      return requestJson(`/v1/threads/${encodeURIComponent(id)}/messages`, MessageResult, {
        method: 'POST',
        body: {
          clientRequestId: input.clientRequestId ?? nextRequestId(),
          expectedVersion: input.expectedVersion,
          content: input.content,
          ...(input.refs && input.refs.length > 0 ? { refs: input.refs } : {}),
        },
      })
    },

    getPendingDecisions(signal?: AbortSignal) {
      return requestJson('/v1/decisions', DecisionList, { signal })
    },

    getDecision(id: DecisionId, signal?: AbortSignal) {
      return requestJson(`/v1/decisions/${encodeURIComponent(id)}`, Decision, { signal })
    },

    answerDecision(id: DecisionId, input: AnswerDecisionInput) {
      return requestJson(`/v1/decisions/${encodeURIComponent(id)}/answer`, Decision, {
        method: 'POST',
        body: {
          clientRequestId: input.clientRequestId ?? nextRequestId(),
          expectedVersion: input.expectedVersion,
          status: input.status,
          ...(input.answer !== undefined ? { answer: input.answer } : {}),
        },
      })
    },

    advanceLastSeen(input: AdvanceLastSeenInput) {
      return requestJson('/v1/client-state/last-seen', LastSeen, {
        method: 'POST',
        body: {
          clientRequestId: input.clientRequestId ?? nextRequestId(),
          expectedVersion: input.expectedVersion,
          seq: input.seq,
        },
      })
    },

    listAssets(query: AssetListQuery = {}, signal?: AbortSignal) {
      return requestJson(`/v1/assets${buildAssetQuery(query)}`, AssetListResponse, { signal })
    },

    listMessageBookmarks(signal?: AbortSignal) {
      return requestJson('/v1/assets/message-bookmarks', MessageBookmarkIds, { signal })
    },

    bookmarkMessage(messageId: MessageId) {
      return requestJson(`/v1/assets/message-bookmarks/${encodeURIComponent(messageId)}`, AssetRecord, { method: 'PUT' })
    },

    removeMessageBookmark(messageId: MessageId) {
      return requestJson(`/v1/assets/message-bookmarks/${encodeURIComponent(messageId)}`, Schema.Null, { method: 'DELETE' })
    },

    getAsset(id: string, signal?: AbortSignal) {
      return requestJson(`/v1/assets/${encodeURIComponent(id)}`, AssetRecord, { signal })
    },

    getAssetContent(id: string, signal?: AbortSignal) {
      return requestJson(`/v1/assets/${encodeURIComponent(id)}/content`, AssetContentResponse, { signal })
    },

    updateAsset(id: string, patch: AssetUpdateInput) {
      return requestJson(`/v1/assets/${encodeURIComponent(id)}`, AssetRecord, { method: 'PATCH', body: patch })
    },

    revealAsset(id: string) {
      return requestJson(`/v1/assets/${encodeURIComponent(id)}/reveal`, AssetRevealResult, { method: 'POST' })
    },

    reindexAssets() {
      return requestJson('/v1/assets/reindex', AssetReindexResult, { method: 'POST' })
    },

    addLibraryFile(input: AddLibraryFileInput) {
      return requestJson('/v1/assets/library', AssetRecord, { method: 'POST', body: input })
    },

    /**
     * Bearer auth forbids a plain `<img src>`, so the bytes are fetched here and handed to the
     * caller as a Blob; the caller owns the object URL and must revoke it.
     */
    fetchAssetBlob(id: string, signal?: AbortSignal, entry?: string): Effect.Effect<Blob, ApiError> {
      const suffix = entry ? `?entry=${encodeURIComponent(entry)}` : ''
      return Effect.gen(function* () {
        const token = yield* requireToken()
        const response = yield* Effect.tryPromise({
          try: () => fetchFn(`${baseUrl}/v1/assets/${encodeURIComponent(id)}/raw${suffix}`, {
            headers: { Authorization: `Bearer ${token}` },
            signal,
          }),
          catch: (cause) => new NetworkError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
        })
        if (response.status === 401) {
          const message = yield* Effect.promise(() => extractErrorMessage(response))
          return yield* Effect.fail(new UnauthorizedError({ message }))
        }
        if (!response.ok) {
          const message = yield* Effect.promise(() => extractErrorMessage(response))
          return yield* Effect.fail(new HttpError({ status: response.status, message }))
        }
        return yield* Effect.tryPromise({
          try: () => response.blob(),
          catch: (cause) => new DecodeError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
        })
      })
    },

    getMiniAppUi(appId: string, signal?: AbortSignal) {
      return requestJson(`/v1/apps/${encodeURIComponent(appId)}/ui`, MiniAppUiPayload, { signal })
    },

    previewMiniApp(appId: string, version?: string, signal?: AbortSignal) {
      const suffix = version ? `/${encodeURIComponent(version)}` : ''
      return requestJson(`/v1/apps/${encodeURIComponent(appId)}/preview${suffix}`, MiniAppUiPayload, { signal })
    },

    rollbackMiniApp(appId: string) {
      return requestJson(`/v1/apps/${encodeURIComponent(appId)}/rollback`, MiniAppSummary, {
        method: 'POST',
      })
    },

    refreshMiniApp(appId: string, reason?: string) {
      return requestJson(`/v1/apps/${encodeURIComponent(appId)}/refresh`, MiniAppRefreshResult, {
        method: 'POST',
        body: reason ? { reason } : {},
      })
    },

    getAssistantSoul(signal?: AbortSignal) {
      return requestJson('/v1/system/soul', AssistantSoul, { signal })
    },

    updateAssistantSoul(input: AssistantSoul) {
      return requestJson('/v1/system/soul', AssistantSoul, { method: 'PUT', body: input })
    },

    getPresence(signal?: AbortSignal) {
      return requestJson('/v1/attention/presence', PresenceSnapshot, { signal })
    },

    reportPresence(input: ReportPresenceInput) {
      return requestJson('/v1/attention/presence', PresenceSnapshot, {
        method: 'POST',
        body: input,
      })
    },

    listSchedules(signal?: AbortSignal) {
      return requestJson('/v1/schedules', ScheduleList, { signal })
    },

    createSchedule(input: typeof CreateSchedule.Type) {
      return requestJson('/v1/schedules', Schedule, { method: 'POST', body: input })
    },

    updateSchedule(id: string, input: typeof UpdateSchedule.Type) {
      return requestJson(`/v1/schedules/${encodeURIComponent(id)}`, Schedule, { method: 'PATCH', body: input })
    },

    changeSchedule(id: string, action: ScheduleAction, expectedVersion: number) {
      return requestJson(`/v1/schedules/${encodeURIComponent(id)}/${action}`, Schedule, {
        method: 'POST', body: { clientRequestId: nextRequestId(), expectedVersion },
      })
    },

    runScheduleNow(id: string, input: Omit<ScheduleCommandInput, 'clientRequestId'> & Partial<Pick<ScheduleCommandInput, 'clientRequestId'>>) {
      return requestJson(`/v1/schedules/${encodeURIComponent(id)}/run-now`, Schedule, {
        method: 'POST', body: { ...input, clientRequestId: input.clientRequestId ?? nextRequestId() },
      })
    },

    getAttentionLogs(limit: number, signal?: AbortSignal) {
      return requestJson(`/v1/attention/logs?limit=${limit}`, AttentionLogs, { signal })
    },

    getLiveActivity(signal?: AbortSignal) {
      return requestJson('/v1/live-activity', LiveActivitySnapshot, { signal })
    },

    getAttentionConfig(signal?: AbortSignal) {
      return requestJson('/v1/attention/config', AttentionConfig, { signal })
    },

    updateAttentionConfig(input: UpdateAttentionConfigInput) {
      return requestJson('/v1/attention/config', AttentionConfig, { method: 'PUT', body: input })
    },

    getAttentionLedger(signal?: AbortSignal) {
      return requestJson('/v1/attention/ledger', AttentionLedger, { signal })
    },

    correctWorldFact(id: string, input: UpdateWorldFactInput) {
      return requestJson(`/v1/attention/facts/${encodeURIComponent(id)}`, WorldFact, { method: 'PATCH', body: input })
    },

    dismissWorldFact(id: string) {
      return requestJson(`/v1/attention/facts/${encodeURIComponent(id)}/dismiss`, Schema.Struct({ dismissed: Schema.Boolean }), { method: 'POST' })
    },

    rescueAttentionInbound(input: { readonly touchId: string; readonly itemId: string }) {
      return requestJson('/v1/attention/inbound/rescue', AttentionLoop, { method: 'POST', body: input })
    },

    updateAttentionLoop(loopId: string, input: UpdateAttentionLoopInput) {
      return requestJson(`/v1/attention/loops/${encodeURIComponent(loopId)}`, AttentionLoop, { method: 'PATCH', body: input })
    },

    undoAttentionClose(loopId: string) {
      return requestJson(`/v1/attention/loops/${encodeURIComponent(loopId)}/undo-close`, AttentionLoop, { method: 'POST' })
    },

    exposeAttentionTouch(touchId: string) {
      return requestJson(`/v1/attention/touches/${encodeURIComponent(touchId)}/expose`, AttentionExposeResult, { method: 'POST' })
    },

    reactAttentionTouch(touchId: string, input: ReactAttentionTouchInput) {
      return requestJson(`/v1/attention/touches/${encodeURIComponent(touchId)}/react`, AttentionReactResult, { method: 'POST', body: input })
    },

    explainAttentionLoop(loopId: string, signal?: AbortSignal) {
      return requestJson(`/v1/attention/explain/${encodeURIComponent(loopId)}`, AttentionExplanation, { signal })
    },

    /** Day-1: the user's yes (one read-only local scan) or no (remembered, nothing is read). */
    answerAttentionOnboarding(consent: boolean) {
      return requestJson('/v1/attention/onboarding', AttentionOnboarding, { method: 'POST', body: { consent } })
    },

    confirmAttentionOnboarding(candidateIds: ReadonlyArray<string>) {
      return requestJson('/v1/attention/onboarding/confirm', AttentionOnboarding, { method: 'POST', body: { candidateIds } })
    },

    updateAttentionHabit(key: string, input: UpdateAttentionHabitInput) {
      return requestJson(`/v1/attention/habits/${encodeURIComponent(key)}`, AttentionHabitsResult, { method: 'PATCH', body: input })
    },

    addAttentionRule(input: AttentionRuleInput) {
      return requestJson('/v1/attention/rules', AttentionHabitsResult, { method: 'POST', body: input })
    },

    updateConnectorsConfig(input: UpdateConnectorsConfig) {
      return requestJson('/v1/connectors/config', ConnectorsConfig, {
        method: 'PUT',
        body: input,
      })
    },

    getConnectorsStatus(signal?: AbortSignal) {
      return requestJson('/v1/connectors/status', ConnectorsStatusSnapshot, { signal })
    },

    probeConnectors() {
      return requestJson('/v1/connectors/probe', ConnectorsStatusSnapshot, { method: 'POST' })
    },

    getHerdrStatus(refresh = false, signal?: AbortSignal) {
      return requestJson(`/v1/v2/herdr/status${refresh ? '?refresh=1' : ''}`, HerdrStatusSnapshot, { signal })
    },

    ensureHerdrRuntime(installManaged: boolean) {
      return requestJson('/v1/v2/herdr/runtime/ensure', HerdrStatusSnapshot, { method: 'POST', body: { installManaged } })
    },

    installHerdrIntegration(target: string) {
      return requestJson('/v1/v2/herdr/integrations/install', HerdrStatusSnapshot, { method: 'POST', body: { target } })
    },

    setHerdrEnabled(enabled: boolean) {
      return requestJson('/v1/v2/herdr/enabled', Schema.Struct({ skillEnabled: Schema.Boolean }), {
        method: 'PUT', body: { enabled },
      })
    },

    getOrchestrationPreferences(signal?: AbortSignal) {
      return requestJson('/v1/v2/herdr/orchestration', OrchestrationPreferencesPayload, { signal })
    },

    saveOrchestrationPreferences(input: UpdateOrchestrationPreferencesInput) {
      return requestJson('/v1/v2/herdr/orchestration', OrchestrationPreferencesPayload, { method: 'PUT', body: input })
    },

    generateOrchestrationDraft(input: GenerateOrchestrationDraftInput) {
      return requestJson('/v1/v2/herdr/orchestration/generate', GenerateOrchestrationDraftResult, { method: 'POST', body: input })
    },

    getCapabilities(signal?: AbortSignal) {
      return requestJson('/v1/capabilities', CapabilitiesSnapshot, { signal })
    },

    updateCapabilities(input: UpdateCapabilities) {
      return requestJson('/v1/capabilities', CapabilitiesSnapshot, { method: 'POST', body: input })
    },

    syncConnectors(connector?: AmbientConnectorKind) {
      return requestJson('/v1/connectors/sync', ConnectorSyncRunResult, {
        method: 'POST',
        body: connector ? { connector } : {},
      })
    },

    getV2Connectors(signal?: AbortSignal) {
      return requestJson('/v1/v2/connectors', ConnectorsV2ListPayload, { signal })
    },

    updateV2Connector(id: SourceId, patch: UpdateConnectorV2Input) {
      return requestJson(`/v1/v2/connectors/${encodeURIComponent(id)}`, ConnectorStatusSnapshot, {
        method: 'PATCH',
        body: patch,
      })
    },

    probeV2Connector(id: SourceId) {
      return requestJson(`/v1/v2/connectors/${encodeURIComponent(id)}/probe`, ConnectorStatusSnapshot, {
        method: 'POST',
      })
    },

    getComposioStatus(signal?: AbortSignal) {
      return requestJson('/v1/v2/composio/status', ComposioStatusSnapshot, { signal })
    },

    updateComposioConfig(input: UpdateComposioConfigInput) {
      return requestJson('/v1/v2/composio/config', ComposioStatusSnapshot, { method: 'PATCH', body: input })
    },

    startComposioAuth(input: StartComposioAuthInput) {
      return requestJson('/v1/v2/composio/authorize', StartComposioAuthResult, { method: 'POST', body: input })
    },

    pollComposioAuth(authId: string, signal?: AbortSignal) {
      return requestJson(`/v1/v2/composio/authorize/${encodeURIComponent(authId)}`, PollComposioAuthResult, { signal })
    },

    deleteComposioAccount(connectorId: SourceId) {
      return requestJson(`/v1/v2/composio/accounts/${encodeURIComponent(connectorId)}`, DeleteComposioAccountResult, { method: 'DELETE' })
    },

    getLocalCliProbes(signal?: AbortSignal) {
      return requestJson('/v1/v2/cli-probes', LocalCliProbesSnapshot, { signal })
    },

    getV2Sensors(signal?: AbortSignal) {
      return requestJson('/v1/sensors', SensorsListPayload, { signal })
    },

    updateV2Sensor(id: SourceId, patch: UpdateSensorV2Input) {
      return requestJson(`/v1/sensors/${encodeURIComponent(id)}`, SensorStatusSnapshot, {
        method: 'PATCH',
        body: patch,
      })
    },

    runV2Sensor(id: SourceId, opts?: RunSensorV2Input) {
      return requestJson(`/v1/sensors/${encodeURIComponent(id)}/run`, SensorRunResultPayload, {
        method: 'POST',
        body: opts ?? {},
      })
    },

    getV2Plugins(signal?: AbortSignal) {
      return requestJson('/v1/v2/plugins', UserPluginsSnapshot, { signal })
    },

    reloadV2Plugins() {
      return requestJson('/v1/v2/plugins/reload', UserPluginsReloadResult, {
        method: 'POST',
      })
    },

    getBrainModelSettings(signal?: AbortSignal) {
      return requestJson('/v1/system/brain-model', BrainModelSettings, { signal })
    },
    getJudgeModelSettings(signal?: AbortSignal) {
      return requestJson('/v1/system/judge-model', JudgeModelSettings, { signal })
    },
    updateJudgeModel(input: typeof JudgeModelConfig.Type) {
      return requestJson('/v1/system/judge-model', JudgeModelConfig, { method: 'PUT', body: input })
    },
    testJudge(mode: 'samples' | 'recent' = 'samples') {
      return requestJson('/v1/attention/judge/test', JudgeTestResults, { method: 'POST', body: { mode } })
    },

    updateBrainModel(input: UpdateBrainModelConfig) {
      return requestJson('/v1/system/brain-model', BrainModelUpdateResultPayload, {
        method: 'PUT',
        body: {
          provider: input.provider,
          modelId: input.modelId,
          ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
        },
      })
    },

    invokeMiniAppApi(
      appId: string,
      input: {
        readonly method: string
        readonly path: string
        readonly query?: Readonly<Record<string, string>>
        readonly body?: JsonValue
      },
    ): Effect.Effect<MiniAppApiResponse, UnauthorizedError | NetworkError> {
      return Effect.gen(function* () {
        const token = yield* requireToken()
        const method = input.method.toUpperCase()
        const normalizedPath = input.path.startsWith('/') ? input.path : `/${input.path}`
        const search = input.query && Object.keys(input.query).length > 0
          ? `?${new URLSearchParams(input.query).toString()}`
          : ''
        const url = `${baseUrl}/v1/apps/${encodeURIComponent(appId)}/api${normalizedPath}${search}`
        const headers: Record<string, string> = {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        }
        const hasBody = method !== 'GET' && input.body !== undefined
        if (hasBody) {
          headers['Content-Type'] = 'application/json'
        }

        const response = yield* Effect.tryPromise({
          try: () => fetchFn(url, {
            method,
            headers,
            body: hasBody ? JSON.stringify(input.body) : undefined,
          }),
          catch: (cause) => new NetworkError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
        })

        if (response.status === 401) {
          const message = yield* Effect.promise(() => extractErrorMessage(response))
          return yield* Effect.fail(new UnauthorizedError({ message }))
        }

        const parsedBody = yield* Effect.promise(async (): Promise<JsonValue> => {
          try {
            return (await response.json()) as JsonValue
          } catch {
            return null
          }
        })

        const errorObj =
          typeof parsedBody === 'object' && parsedBody !== null && !Array.isArray(parsedBody)
            ? (parsedBody as Record<string, JsonValue>)
            : null

        return {
          status: response.status,
          ok: response.ok,
          body: parsedBody,
          ...(typeof errorObj?.code === 'string' ? { code: errorObj.code } : {}),
          ...(typeof errorObj?.error === 'string' ? { error: errorObj.error } : {}),
        }
      })
    },

    streamEvents(options: {
      after?: EventSeq
      signal: AbortSignal
      onOpen?: () => void
      onEvent: (event: AgentEvent) => void
      onDelta?: (delta: BrainDeltaFrame) => void
    }): Effect.Effect<void, StreamEventsError> {
      return requireToken().pipe(
        Effect.flatMap((token) =>
          streamEvents({
            baseUrl,
            token,
            after: options.after,
            signal: options.signal,
            fetchImpl: fetchFn,
            onOpen: options.onOpen,
            onEvent: options.onEvent,
            onDelta: options.onDelta,
          }),
        ),
      )
    },

    abortBrain(input?: {
      readonly threadId?: ThreadId | null
      readonly messageId?: MessageId | null
    }) {
      return requestJson('/v1/brain/abort', AbortBrainResultPayload, {
        method: 'POST',
        body: {
          ...(input?.threadId !== undefined ? { threadId: input.threadId } : {}),
          ...(input?.messageId !== undefined ? { messageId: input.messageId } : {}),
        },
      })
    },
  }
}

export type ApiClient = ReturnType<typeof createApiClient>
