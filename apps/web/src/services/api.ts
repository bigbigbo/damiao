import {
  AssetContentResponse,
  AssetListResponse,
  AssetRecord,
  AssistantSoul,
  Bootstrap,
  IcebreakerDisclosedPayload, IcebreakerPreview, OnboardingStatus, OnboardingUpdatedSummary, type OnboardingModelPreviewQuery,
  type DeclineCapabilityInput, type SkipIcebreakerInput, type StartOrRetryIcebreakerInput,
  BrainModelUpdateResult,
  BrainModelSettings,
  AIConversationSearchResult,
  ConversationSearchResult,
  type ConversationSearchInput,
  ClientRequestId,
  ComposioStatusSnapshot,
  ColdIndexSnapshot,
  CapabilitiesSnapshot,
  type UpdateCapabilities,
  ConnectorsV2ListPayload,
  ConfirmWorldFactCandidateInput,
  ConfirmWorldFactCandidateResult,
  ConnectorStatusSnapshot,
  Decision,
  DismissWorldFactCandidateInput,
  DismissWorldFactCandidateResult,
  RetryDecisionExecutionInput,
  DeleteComposioAccountResult,
  CreateIsolatedRelayProviderResult,
  UpsertCustomProviderResult,
  LocalRuntimesProbeSnapshot,
  ProviderAuthSessionList,
  ProviderAuthSessionSnapshot,
  ProviderCatalogItem,
  ProviderCatalogSnapshot,
  ProviderModelsSnapshot,
  type CreateIsolatedRelayProviderInput,
  type RespondProviderAuthInput,
  type StartProviderAuthInput,
  type UpsertCustomProviderInput,
  PairExchangeResult,
  BrainModelConnectivityResult,
  type BrainModelConnectivityInput,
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
  ProactiveFeedPage,
  ProactivePreferences,
  ProactiveRunsPayload,
  ProactiveState,
  ProactiveTodo,
  PollComposioAuthResult,
  Schedule,
  ScheduleList,
  SensorRunResultPayload,
  SensorsListPayload,
  SensorStatusSnapshot,
  StartComposioAuthResult,
  SteerBrainResult,
  Thread,
  ThreadPage,
  UserPluginsReloadResult,
  UserPluginsSnapshot,
  WorldFactCandidateConflict,
  WorldFactCandidateList,
  WorldFactCandidateQuery,
  WorldFactCandidateUnprocessable,
  type AddLibraryFileInput,
  type AgentEvent,
  type AssetListQuery,
  type AssetUpdateInput,
  type BrainQueueSnapshot,
  type DecisionId,
  type EventSeq,
  type JsonValue,
  type MessageId,
  type ProactivePresenceInput,
  type RunSensorV2Input,
  type SourceId,
  type StartComposioAuthInput,
  type SteerBrainInput,
  type CreateSchedule,
  type ScheduleAction,
  type ScheduleCommandInput,
  type UpdateSchedule,
  type ThreadId,
  type ThreadStatus,
  type UpdateBrainModelConfig,
  type UpdateComposioConfigInput,
  type UpdateColdIndexCapacity,
  type UpdateConnectorV2Input,
  type UpdateProactivePreferences,
  type UpdateProactiveTodo,
  type UpdateSensorV2Input,
} from '@damiao/contracts'
import { Effect, Option, Schema } from 'effect'
import {
  DecodeError,
  HttpError,
  NetworkError,
  UnauthorizedError,
  VersionConflictError,
  WorldFactCandidateError,
  type ApiError,
} from './errors.js'
import { browserFetch, FetchTransport, streamEvents, type BrainDeltaFrame, type StreamEventsError } from './sse.js'

const DecisionList = Schema.Array(Decision)
const ThreadList = Schema.Array(Thread)
const ProactivePresenceAck = Schema.Struct({ ok: Schema.Literal(true) })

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

export const BrainModelUpdateResultPayload = BrainModelUpdateResult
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

type MessagePageQuery = { limit?: number; before?: EventSeq; after?: EventSeq; aroundSeq?: EventSeq; aroundMessageId?: MessageId }

function buildPageQuery(query?: MessagePageQuery): string {
  if (!query) return ''
  const params = new URLSearchParams()
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.before !== undefined) params.set('before', String(query.before))
  if (query.after !== undefined) params.set('after', String(query.after))
  if (query.aroundSeq !== undefined) params.set('aroundSeq', String(query.aroundSeq))
  if (query.aroundMessageId !== undefined) params.set('aroundMessageId', String(query.aroundMessageId))
  const serialized = params.toString()
  return serialized ? `?${serialized}` : ''
}

async function extractErrorMessage(response: Response): Promise<string> {
  try {
    return errorMessage(response, await response.json())
  } catch {
    // Response is not JSON; fall back to HTTP status text.
  }
  return errorMessage(response, null)
}

function errorMessage(response: Response, body: unknown): string {
  const error = (body as { error?: unknown } | null)?.error
  return typeof error === 'string' && error.trim() ? error : response.statusText || `HTTP ${response.status}`
}

function decodeFactCandidateFailure(status: number, raw: unknown): WorldFactCandidateError | undefined {
  if (status !== 409 && status !== 422) return undefined
  const body = status === 409
    ? Option.getOrUndefined(Schema.decodeUnknownOption(WorldFactCandidateConflict)(raw))
    : Option.getOrUndefined(Schema.decodeUnknownOption(WorldFactCandidateUnprocessable)(raw))
  return body && new WorldFactCandidateError({ status, body, message: body.message ?? `HTTP ${status}` })
}

function encodeRequest<Value, Encoded>(schema: Schema.Codec<Value, Encoded>, input: Value) {
  return Schema.encodeEffect(schema)(input).pipe(Effect.mapError((error) => new DecodeError({ message: error.message })))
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
  readonly clientRequestId: ClientRequestId
}

export interface AdvanceLastSeenInput {
  readonly expectedVersion: number
  readonly seq: EventSeq
  readonly clientRequestId?: ClientRequestId
}

export function makeApiClient(config: Omit<ApiClientConfig, 'fetchImpl'>) {
  return FetchTransport.use(({ fetch }) => Effect.succeed(createApiClient({ ...config, fetchImpl: fetch })))
}

export function createApiClient(config: ApiClientConfig) {
  const fetchFn = config.fetchImpl ?? browserFetch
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
    options?: {
      method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown; signal?: AbortSignal; unauthenticated?: boolean
      decodeFailure?: (status: number, raw: unknown) => ApiError | undefined
    },
  ): Effect.Effect<Value, ApiError> {
    return Effect.gen(function* () {
      const headers: Record<string, string> = {
        Accept: 'application/json',
      }
      if (!options?.unauthenticated) headers.Authorization = `Bearer ${yield* requireToken()}`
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
          ...(options?.unauthenticated ? { redirect: 'error', credentials: 'omit', cache: 'no-store' } as const : {}),
        }),
        catch: (cause) => new NetworkError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
      })

      if (response.status === 401) {
        const message = yield* Effect.promise(() => extractErrorMessage(response))
        return yield* Effect.fail(new UnauthorizedError({ message }))
      }
      if (!response.ok && options?.decodeFailure) {
        const raw = yield* Effect.promise(() => response.json().catch(() => null))
        return yield* Effect.fail(options.decodeFailure(response.status, raw)
          ?? new HttpError({ status: response.status, message: errorMessage(response, raw) }))
      }
      if (response.status === 409) {
        const conflict = yield* Effect.promise(() => response.json().catch(() => null))
        const parsed = Schema.decodeUnknownOption(Schema.Struct({
          error: Schema.optionalKey(Schema.String), code: Schema.optionalKey(Schema.String),
          decision: Schema.optionalKey(Decision),
        }))(conflict)
        const { error, code, decision } = Option.getOrUndefined(parsed) ?? {}
        return yield* Effect.fail(new VersionConflictError({
          message: error || response.statusText || 'HTTP 409', ...(code && { code }), ...(decision && { decision }),
        }))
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
    exchangePairCode(pairCode: string, signal?: AbortSignal) {
      return requestJson('/v1/auth/pair/exchange', PairExchangeResult, {
        method: 'POST', body: { code: pairCode }, signal, unauthenticated: true,
      })
    },
    testBrainModel(input: BrainModelConnectivityInput, signal?: AbortSignal) {
      return requestJson('/v1/system/brain-model/test', BrainModelConnectivityResult, {
        method: 'POST', body: input, signal,
      })
    },
    getProviders(options?: { readonly refresh?: boolean }, signal?: AbortSignal) {
      return requestJson(`/v1/system/providers${options?.refresh ? '?refresh=1' : ''}`, ProviderCatalogSnapshot, { signal })
    },
    getProviderModels(providerId: string, signal?: AbortSignal) {
      return requestJson(`/v1/system/providers/${encodeURIComponent(providerId)}/models`, ProviderModelsSnapshot, { signal })
    },
    listProviderAuthSessions(signal?: AbortSignal) {
      return requestJson('/v1/system/provider-auth/sessions', ProviderAuthSessionList, { signal })
    },
    getProviderAuthSession(id: string, signal?: AbortSignal) {
      return requestJson(`/v1/system/provider-auth/sessions/${encodeURIComponent(id)}`, ProviderAuthSessionSnapshot, { signal })
    },
    startProviderAuthSession(input: StartProviderAuthInput) {
      return requestJson('/v1/system/provider-auth/sessions', ProviderAuthSessionSnapshot, { method: 'POST', body: input })
    },
    respondProviderAuthSession(id: string, input: RespondProviderAuthInput) {
      return requestJson(`/v1/system/provider-auth/sessions/${encodeURIComponent(id)}/respond`, ProviderAuthSessionSnapshot, { method: 'POST', body: input })
    },
    cancelProviderAuthSession(id: string) {
      return requestJson(`/v1/system/provider-auth/sessions/${encodeURIComponent(id)}/cancel`, ProviderAuthSessionSnapshot, { method: 'POST' })
    },
    logoutProviderAuth(providerId: string, confirmShared: boolean) {
      return requestJson(`/v1/system/providers/${encodeURIComponent(providerId)}/auth${confirmShared ? '?confirmShared=1' : ''}`, BrainModelUpdateResult, { method: 'DELETE' })
    },
    createRelayProvider(input: CreateIsolatedRelayProviderInput, previewIcebreaker = false) {
      return requestJson(`/v1/system/relay-providers${previewIcebreaker ? '?previewIcebreaker=1' : ''}`,
        CreateIsolatedRelayProviderResult, { method: 'POST', body: input })
    },
    upsertCustomProvider(providerId: string, input: UpsertCustomProviderInput, previewIcebreaker = false) {
      return requestJson(`/v1/system/custom-providers/${encodeURIComponent(providerId)}${previewIcebreaker ? '?previewIcebreaker=1' : ''}`,
        UpsertCustomProviderResult, { method: 'PUT', body: input })
    },
    deleteCustomProvider(providerId: string) {
      return requestJson(`/v1/system/custom-providers/${encodeURIComponent(providerId)}`, BrainModelUpdateResult, { method: 'DELETE' })
    },
    probeLocalRuntimes(signal?: AbortSignal) {
      return requestJson('/v1/system/local-runtimes/probe', LocalRuntimesProbeSnapshot, { signal })
    },
    bootstrap(query?: { limit?: number; before?: EventSeq }, signal?: AbortSignal) {
      return requestJson(`/v1/bootstrap${buildPageQuery(query)}`, Bootstrap, { signal })
    },

    onboardingStatus(signal?: AbortSignal) {
      return requestJson('/v1/onboarding/status', OnboardingStatus, { signal })
    },
    icebreakerPreview(target: OnboardingModelPreviewQuery, signal?: AbortSignal) {
      return requestJson(`/v1/onboarding/icebreaker/preview?${new URLSearchParams(target)}`, IcebreakerPreview, { signal })
    },
    icebreakerRelayDisclosure(signal?: AbortSignal) {
      return requestJson('/v1/onboarding/icebreaker/relay-disclosure', Schema.NullOr(IcebreakerDisclosedPayload), { signal })
    },
    startIcebreaker(input: StartOrRetryIcebreakerInput, retry = false, signal?: AbortSignal) {
      return requestJson(`/v1/onboarding/icebreaker/${retry ? 'retry' : 'start'}`, OnboardingUpdatedSummary,
        { method: 'POST', body: input, signal })
    },
    skipIcebreaker(input: SkipIcebreakerInput, signal?: AbortSignal) {
      return requestJson('/v1/onboarding/icebreaker/skip', OnboardingUpdatedSummary, { method: 'POST', body: input, signal })
    },
    dismissOnboardingRail(signal?: AbortSignal) {
      return requestJson('/v1/onboarding/rail/dismiss', OnboardingUpdatedSummary, { method: 'POST', body: {}, signal })
    },
    declineCapability(input: DeclineCapabilityInput, signal?: AbortSignal) {
      return requestJson('/v1/onboarding/decline', OnboardingUpdatedSummary, { method: 'POST', body: input, signal })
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

    reopenThread(id: ThreadId, expectedVersion: number, clientRequestId = nextRequestId()) {
      return requestJson(`/v1/threads/${encodeURIComponent(id)}/reopen`, Thread, {
        method: 'POST', body: { clientRequestId, expectedVersion },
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
          clientRequestId: input.clientRequestId,
          expectedVersion: input.expectedVersion,
          status: input.status,
          ...(input.answer !== undefined ? { answer: input.answer } : {}),
        },
      })
    },

    retryDecisionExecution(id: DecisionId, input: RetryDecisionExecutionInput) {
      return requestJson(`/v1/decisions/${encodeURIComponent(id)}/execution/retry`, Decision, { method: 'POST', body: input })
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

    getLiveActivity(signal?: AbortSignal) {
      return requestJson('/v1/live-activity', LiveActivitySnapshot, { signal })
    },

    getProactiveState(signal?: AbortSignal) {
      return requestJson('/v1/proactive/state', ProactiveState, { signal })
    },

    listFactCandidates(query: { readonly ids: readonly string[] }, signal?: AbortSignal) {
      return encodeRequest(WorldFactCandidateQuery, query).pipe(Effect.flatMap((params) =>
        requestJson(`/v1/proactive/fact-candidates?${new URLSearchParams(Object.entries(params))}`, WorldFactCandidateList, { signal })))
    },

    confirmFactCandidate(id: string, input: ConfirmWorldFactCandidateInput) {
      return encodeRequest(ConfirmWorldFactCandidateInput, input).pipe(Effect.flatMap((body) =>
        requestJson(`/v1/proactive/fact-candidates/${encodeURIComponent(id)}/confirm`, ConfirmWorldFactCandidateResult, {
          method: 'POST', body, decodeFailure: decodeFactCandidateFailure,
        })))
    },

    dismissFactCandidate(id: string, input: DismissWorldFactCandidateInput) {
      return encodeRequest(DismissWorldFactCandidateInput, input).pipe(Effect.flatMap((body) =>
        requestJson(`/v1/proactive/fact-candidates/${encodeURIComponent(id)}/dismiss`, DismissWorldFactCandidateResult, {
          method: 'POST', body, decodeFailure: decodeFactCandidateFailure,
        })))
    },

    undoProactiveCompletion(id: string, version: number) {
      return requestJson(`/v1/proactive/todos/${encodeURIComponent(id)}`, ProactiveTodo, {
        method: 'PATCH', body: { version, undoVerified: true },
      })
    },

    updateProactiveTodo(id: string, input: typeof UpdateProactiveTodo.Type) {
      return requestJson(`/v1/proactive/todos/${encodeURIComponent(id)}`, ProactiveTodo, {
        method: 'PATCH', body: input,
      })
    },

    reopenProactiveTodo(id: string, version: number) {
      return requestJson(`/v1/proactive/todos/${encodeURIComponent(id)}`, ProactiveTodo, {
        method: 'PATCH', body: { version, state: 'open' },
      })
    },

    getProactiveRuns(signal?: AbortSignal) {
      return requestJson('/v1/proactive/runs', ProactiveRunsPayload, { signal })
    },

    reportProactivePresence(input: ProactivePresenceInput, signal?: AbortSignal) {
      return requestJson('/v1/proactive/presence', ProactivePresenceAck, { method: 'POST', body: input, signal })
    },

    getProactiveFeeds(before: number | undefined, signal?: AbortSignal) {
      const search = before === undefined ? '' : `?before=${before}`
      return requestJson(`/v1/proactive/feeds${search}`, ProactiveFeedPage, { signal })
    },

    updateProactivePreferences(input: UpdateProactivePreferences) {
      return requestJson('/v1/proactive/preferences', ProactivePreferences, { method: 'PUT', body: input })
    },

    updateColdIndex(input: UpdateColdIndexCapacity) {
      return requestJson('/v1/v2/cold-index', ColdIndexSnapshot, { method: 'PATCH', body: input })
    },

    getColdIndex(signal?: AbortSignal) {
      return requestJson('/v1/v2/cold-index', ColdIndexSnapshot, { signal })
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
      onBrainQueue?: (snapshot: BrainQueueSnapshot) => void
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
            onBrainQueue: options.onBrainQueue,
          }),
        ),
      )
    },

    steerBrain(input: SteerBrainInput) {
      return requestJson('/v1/brain/steer', SteerBrainResult, { method: 'POST', body: input })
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
