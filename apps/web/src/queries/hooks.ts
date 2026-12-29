import type {
  AddLibraryFileInput,
  AssetRecord,
  AssetUpdateInput,
  AssistantSoul,
  BrainFailure,
  ColdIndexSnapshot,
  ClientRequestId,
  ConnectorsV2ListPayload,
  Decision,
  DecisionId,
  EventSeq,
  JsonValue,
  Message,
  LiveActivitySnapshot,
  MessageId,
  MessagePage,
  MessageReadReceipt,
  PageQuery,
  ProactiveState,
  RunSensorV2Input,
  RetryDecisionExecutionInput,
  ScheduleAction,
  SensorsListPayload,
  SourceId,
  StartComposioAuthInput,
  SteerBrainInput,
  Thread,
  ThreadId,
  ThreadPage,
  UpdateBrainModelConfig,
  UpdateComposioConfigInput,
  UpdateColdIndexCapacity,
  UpdateConnectorV2Input,
  UpdateProactivePreferences,
  UpdateCapabilities,
  UpdateSensorV2Input,
  UserPluginsSnapshot,
} from '@damiao/contracts'
import {
  replaceEqualDeep,
  useInfiniteQuery,
  useMutation,
  useMutationState,
  useQuery,
  useQueries,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query'
import { Effect } from 'effect'
import { useMemo, useRef } from 'react'
import { createClientRequestId, type ApiClient } from '../services/api.js'
import { DecodeError, NetworkError, VersionConflictError, WorldFactCandidateError, formatApiError } from '../services/errors.js'
import { extractFactCandidateRefs, extractReplyReadReceipts, onboardingProposalIds } from '../services/payloads.js'
import { latestDecision } from '../tea/decision-execution.js'
import {
  batchFactCandidateIds, canUseFactCandidateSnapshot, factCandidateRejection, mergeFactCandidateSnapshots, settleFactCandidateCommand,
  startFactCandidateCommand, type FactCandidateAction, type FactCandidateEntries, type FactCandidateLoad,
} from '../tea/factCandidates.js'
import {
  factCandidateBatchKey,
  queryKeys,
  threadReplyMutationKey,
  type AssetListFilters,
  type MiniAppUpdateNotice,
  type StreamingDraft,
  type WorkspaceMetaSnapshot,
} from './keys.js'
import {
  appendMainMessage,
  appendThreadMessage,
  applyClosedThread,
  applyBrainModelUpdate,
  applyRenamedThread,
  applyReopenedThread,
  filterArchivedThreads,
  getCachedThread,
  markPendingBrainMessage,
  refreshWorkspaceMeta,
  upsertDecision,
  upsertReadReceipts,
  upsertThread,
} from './sync.js'
import { reconcileStreamingDrafts } from './client.js'
import { EMPTY_READ_RECEIPTS, flattenTimelinePages, projectBookmarks, projectThreadRefetch, selectConversationPages } from './conversationProjection.js'
import { projectOpenThreadSnapshot } from './threadProjection.js'

const EMPTY_DECISIONS: ReadonlyArray<Decision> = []
const EMPTY_THREADS: ReadonlyArray<Thread> = []
const EMPTY_STREAMING: Record<string, StreamingDraft> = {}
const EMPTY_MINI_APP_UPDATES: Record<string, MiniAppUpdateNotice> = {}
const EMPTY_BRAIN_FAILURES: Record<string, BrainFailure> = {}
const EMPTY_ASSETS: ReadonlyArray<AssetRecord> = []
/** Enough to cover every artifact a visible stretch of conversation could have produced. */
const CHAT_ASSET_LIMIT = 60

export function useWorkspaceMeta() {
  return useQuery<WorkspaceMetaSnapshot | undefined>({
    queryKey: queryKeys.meta,
    queryFn: () => Promise.resolve(undefined),
    enabled: false,
    staleTime: Infinity,
  })
}

export function useAssistantSoul(api: ApiClient, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.assistantSoul,
    queryFn: ({ signal }) => Effect.runPromise(api.getAssistantSoul(signal)),
    enabled,
  })
}

export function useUpdateAssistantSoul(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: AssistantSoul) => Effect.runPromise(api.updateAssistantSoul(input)),
    onMutate: () => queryClient.cancelQueries({ queryKey: queryKeys.assistantSoul }),
    onSuccess: (soul) => queryClient.setQueryData(queryKeys.assistantSoul, soul),
  })
}

export function useSchedules(api: ApiClient, enabled = true) {
  return useQuery({
    queryKey: queryKeys.schedules,
    queryFn: ({ signal }) => Effect.runPromise(api.listSchedules(signal)),
    enabled,
  })
}

export function useChangeSchedule(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, version, action }: { id: string; version: number; action: ScheduleAction }) =>
      Effect.runPromise(api.changeSchedule(id, action, version)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.schedules }),
  })
}

export function useRunScheduleNow(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, expectedVersion }: { id: string; expectedVersion: number }) =>
      Effect.runPromise(api.runScheduleNow(id, { expectedVersion })),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.schedules }),
  })
}

export function useProactiveState(api: ApiClient, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.proactiveState,
    queryFn: ({ signal }) => Effect.runPromise(api.getProactiveState(signal)),
    enabled,
    staleTime: 5_000,
  })
}

const EMPTY_FACT_CANDIDATES: FactCandidateEntries = new Map()
const NO_HISTORY_MESSAGES: readonly Message[] = []

export function useProactiveFactCandidates(
  api: ApiClient, enabled: boolean, messages: readonly Message[], history = NO_HISTORY_MESSAGES,
) {
  const queryClient = useQueryClient()
  const key = queryKeys.proactiveFactCandidates
  // Different batch keys (live messages, history, SSE) all feed one versioned snapshot per candidate.
  const { data: entries } = useQuery({
    queryKey: key, queryFn: () => EMPTY_FACT_CANDIDATES, initialData: EMPTY_FACT_CANDIDATES, enabled: false,
  })
  const { refsByMessage, batches } = useMemo(() => {
    const refsByMessage = new Map([...messages, ...history].map((message) => [message.id, extractFactCandidateRefs(message)]))
    return { refsByMessage, batches: batchFactCandidateIds([...refsByMessage.values()].flatMap((refs) => refs.map((ref) => ref.candidateId))) }
  }, [messages, history])
  const queries = useQueries({
    queries: batches.map((ids) => ({
      queryKey: factCandidateBatchKey(ids),
      enabled,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const { candidates } = await Effect.runPromise(api.listFactCandidates({ ids }, signal))
        signal.throwIfAborted()
        const expected = new Set(ids)
        const snapshots = candidates.filter(({ id }) => expected.has(id))
        queryClient.setQueryData<FactCandidateEntries>(key, (cached = EMPTY_FACT_CANDIDATES) =>
          mergeFactCandidateSnapshots(cached, snapshots))
        return new Set(snapshots.map(({ id }) => id))
      },
    })),
  })
  const loads = new Map<string, FactCandidateLoad>()
  batches.forEach((ids, index) => {
    const query = queries[index]
    for (const id of ids) loads.set(id, !enabled ? 'loading' : query.isError ? 'failed' : !query.data ? 'loading'
      : query.data.has(id) ? 'ready' : 'missing')
  })

  type Mutation = { id: string; messageId: MessageId; command: NonNullable<ReturnType<typeof startFactCandidateCommand>['command']> }
  function settle({ id, command }: Mutation, outcome: Parameters<typeof settleFactCandidateCommand>[2]) {
    queryClient.setQueryData<FactCandidateEntries>(key, (cached) => {
      const entry = cached?.get(id)
      if (!entry) return cached
      const next = settleFactCandidateCommand(entry, command, outcome)
      return next === entry ? cached : new Map(cached).set(id, next)
    })
  }
  const { mutate } = useMutation({
    retry: false,
    mutationFn: async ({ id, messageId, command: { action, input } }: Mutation) => {
      const { candidate } = await (action === 'confirm'
        ? Effect.runPromise(api.confirmFactCandidate(id, input))
        : Effect.runPromise(api.dismissFactCandidate(id, input)))
      if (candidate.id !== id || candidate.messageId !== messageId
        || candidate.status !== (action === 'confirm' ? 'confirmed' : 'dismissed')) {
        throw new DecodeError({ message: '候选操作响应与请求不符。' })
      }
      return candidate
    },
    onSuccess: (candidate, request) => {
      settle(request, { candidate })
      if (request.command.action === 'confirm') void queryClient.invalidateQueries({ queryKey: queryKeys.proactiveState })
    },
    onError: (error, request) => {
      if (error instanceof WorldFactCandidateError && error.body.candidate.id === request.id
        && error.body.candidate.messageId === request.messageId) {
        settle(request, { candidate: error.body.candidate, feedback: factCandidateRejection(error.body) })
      } else {
        const message = error instanceof NetworkError ? '未收到操作结果，请检查连接后重试。' : formatApiError(error)
        settle(request, { feedback: { message } })
        void queryClient.invalidateQueries({ queryKey: key })
      }
    },
  })

  function dispatch(messageId: MessageId, id: string, version: number, action: FactCandidateAction) {
    const cached = queryClient.getQueryData<FactCandidateEntries>(key)
    const entry = cached?.get(id)
    if (!entry || entry.candidate.messageId !== messageId || entry.candidate.version !== version
      || !canUseFactCandidateSnapshot(loads.get(id))) return
    const next = startFactCandidateCommand(entry, action, entry.requestIds?.[action] ?? createClientRequestId())
    if (next === entry || !next.command) return
    // Reserve synchronously: the same card can receive another click before React paints disabled buttons.
    queryClient.setQueryData(key, new Map(cached).set(id, next))
    mutate({ id, messageId, command: next.command })
  }

  return { refsByMessage, entries, loads, dispatch }
}

export function useReopenProactiveTodo(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ todo: { id, version }, undoVerified }: { todo: ProactiveState['todos'][number]; undoVerified: boolean }) =>
      Effect.runPromise(undoVerified ? api.undoProactiveCompletion(id, version) : api.reopenProactiveTodo(id, version)),
    onSettled: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.proactiveState }) },
  })
}

export function useUpdateProactiveTodo(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ todo: { id, version }, state }: { todo: ProactiveState['todos'][number]; state: 'done' | 'faded' }) =>
      Effect.runPromise(api.updateProactiveTodo(id, {
        version, state, ...(state === 'faded' ? { reviewNote: '用户手动搁置' } : {}),
      })),
    onSettled: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.proactiveState }) },
  })
}

export function useProactiveRuns(api: ApiClient) {
  return useQuery({
    queryKey: queryKeys.proactiveRuns,
    queryFn: ({ signal }) => Effect.runPromise(api.getProactiveRuns(signal)),
    refetchInterval: 15_000,
  })
}

export function useProactiveFeeds(api: ApiClient, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: queryKeys.proactiveFeeds,
    queryFn: ({ pageParam, signal }) => Effect.runPromise(api.getProactiveFeeds(pageParam, signal)),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (lastPage) => lastPage.nextBefore ?? undefined,
    enabled,
    staleTime: 5_000,
  })
}

export function useUpdateProactivePreferences(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: UpdateProactivePreferences) => Effect.runPromise(api.updateProactivePreferences(input)),
    onSuccess: (preferences) => {
      queryClient.setQueryData<ProactiveState>(queryKeys.proactiveState, (state) => state && { ...state, preferences })
      void queryClient.invalidateQueries({ queryKey: queryKeys.proactive })
      void queryClient.invalidateQueries({ queryKey: queryKeys.liveActivity })
    },
  })
}

export function useLiveActivity(api: ApiClient, enabled: boolean) {
  return useQuery<LiveActivitySnapshot>({
    queryKey: queryKeys.liveActivity,
    queryFn: ({ signal }) => Effect.runPromise(api.getLiveActivity(signal)),
    enabled,
    staleTime: 2_000,
    refetchInterval: enabled ? 4_000 : false,
    retry: false,
  })
}

export function useColdIndex(api: ApiClient, enabled: boolean) {
  return useQuery<ColdIndexSnapshot>({
    queryKey: queryKeys.coldIndex,
    queryFn: ({ signal }) => Effect.runPromise(api.getColdIndex(signal)),
    enabled,
    staleTime: 8_000,
  })
}

export function useCapabilities(api: ApiClient, enabled = true) {
  return useQuery({
    queryKey: queryKeys.capabilities,
    queryFn: ({ signal }) => Effect.runPromise(api.getCapabilities(signal)),
    enabled,
  })
}

export function useUpdateCapabilities(api: ApiClient) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (input: UpdateCapabilities) => Effect.runPromise(api.updateCapabilities(input)),
    onSuccess: async (snapshot, input) => {
      await client.cancelQueries({ queryKey: queryKeys.capabilities })
      client.setQueryData(queryKeys.capabilities, snapshot)
      if (input.action === 'skill' && input.name === 'herdr') {
        void client.invalidateQueries({ queryKey: queryKeys.herdrStatus })
      }
      if (input.action !== 'skill') {
        void client.invalidateQueries({ queryKey: queryKeys.v2Connectors })
        void client.invalidateQueries({ queryKey: queryKeys.v2Sensors })
        void client.invalidateQueries({ queryKey: queryKeys.coldIndex })
      }
    },
  })
}

export function useV2Connectors(api: ApiClient, enabled: boolean) {
  return useQuery<ConnectorsV2ListPayload>({
    queryKey: queryKeys.v2Connectors,
    queryFn: ({ signal }) => Effect.runPromise(api.getV2Connectors(signal)),
    enabled,
    staleTime: 8_000,
    refetchInterval: enabled ? 10_000 : false,
  })
}

export function useComposioStatus(api: ApiClient, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.composioStatus,
    queryFn: ({ signal }) => Effect.runPromise(api.getComposioStatus(signal)),
    enabled,
    staleTime: 8_000,
  })
}

export function invalidateComposioConnections(client: QueryClient) {
  for (const queryKey of [
    queryKeys.composioStatus, queryKeys.v2Connectors, queryKeys.v2Sensors,
    queryKeys.coldIndex, queryKeys.capabilities,
  ]) {
    void client.invalidateQueries({ queryKey })
  }
}

export function useUpdateComposioConfig(api: ApiClient) {
  const client = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: (input: UpdateComposioConfigInput) => Effect.runPromise(api.updateComposioConfig(input)),
    onSuccess: async (snapshot) => {
      await client.cancelQueries({ queryKey: queryKeys.composioStatus })
      client.setQueryData(queryKeys.composioStatus, snapshot)
      invalidateComposioConnections(client)
    },
  })
}

export function useStartComposioAuth(api: ApiClient) {
  const client = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: (input: StartComposioAuthInput) => Effect.runPromise(api.startComposioAuth(input)),
    onSuccess: () => { void client.invalidateQueries({ queryKey: queryKeys.composioStatus }) },
  })
}

export function useDeleteComposioAccount(api: ApiClient) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (connectorId: SourceId) => Effect.runPromise(api.deleteComposioAccount(connectorId)),
    onSuccess: () => invalidateComposioConnections(client),
  })
}

export function useLocalCliProbes(api: ApiClient, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.cliProbes,
    queryFn: ({ signal }) => Effect.runPromise(api.getLocalCliProbes(signal)),
    enabled,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  })
}

export function useUpdateV2Connector(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly id: SourceId; readonly patch: UpdateConnectorV2Input }) =>
      Effect.runPromise(api.updateV2Connector(input.id, input.patch)),
    onSuccess: (updated) => {
      queryClient.setQueryData<ConnectorsV2ListPayload>(queryKeys.v2Connectors, (prev) =>
        prev
          ? {
              items: prev.items.map((item) => (item.descriptor.id === updated.descriptor.id ? updated : item)),
            }
          : prev,
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.v2Connectors })
      void queryClient.invalidateQueries({ queryKey: queryKeys.v2Sensors })
      void queryClient.invalidateQueries({ queryKey: queryKeys.coldIndex })
      void queryClient.invalidateQueries({ queryKey: queryKeys.capabilities })
    },
  })
}

export function useProbeV2Connector(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: SourceId) => Effect.runPromise(api.probeV2Connector(id)),
    onSuccess: (probed) => {
      queryClient.setQueryData<ConnectorsV2ListPayload>(queryKeys.v2Connectors, (prev) =>
        prev
          ? {
              items: prev.items.map((item) => (item.descriptor.id === probed.descriptor.id ? probed : item)),
            }
          : prev,
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.v2Connectors })
      void queryClient.invalidateQueries({ queryKey: queryKeys.coldIndex })
    },
  })
}

export function useV2Sensors(api: ApiClient, enabled: boolean) {
  return useQuery<SensorsListPayload>({
    queryKey: queryKeys.v2Sensors,
    queryFn: ({ signal }) => Effect.runPromise(api.getV2Sensors(signal)),
    enabled,
    staleTime: 8_000,
    refetchInterval: enabled ? 10_000 : false,
  })
}

export function useUpdateV2Sensor(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly id: SourceId; readonly patch: UpdateSensorV2Input }) =>
      Effect.runPromise(api.updateV2Sensor(input.id, input.patch)),
    onSuccess: (updated) => {
      queryClient.setQueryData<SensorsListPayload>(queryKeys.v2Sensors, (prev) => {
        if (!prev) return prev
        const installed = prev.items.some((item) => item.descriptor.id === updated.descriptor.id)
        const items = installed
          ? prev.items.map((item) => (item.descriptor.id === updated.descriptor.id ? updated : item))
          : [...prev.items, updated]
        return { ...prev, items }
      })
      void queryClient.invalidateQueries({ queryKey: queryKeys.v2Sensors })
      void queryClient.invalidateQueries({ queryKey: queryKeys.v2Connectors })
      void queryClient.invalidateQueries({ queryKey: queryKeys.coldIndex })
      void queryClient.invalidateQueries({ queryKey: queryKeys.proactiveFeeds })
    },
  })
}

export function useRunV2Sensor(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly id: SourceId; readonly opts?: RunSensorV2Input }) =>
      Effect.runPromise(api.runV2Sensor(input.id, input.opts)),
    onSuccess: (result) => {
      queryClient.setQueryData<SensorsListPayload>(queryKeys.v2Sensors, (prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((item) => (item.descriptor.id === result.status.descriptor.id ? result.status : item)),
            }
          : prev,
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.v2Sensors })
      void queryClient.invalidateQueries({ queryKey: queryKeys.coldIndex })
    },
  })
}

export function useV2Plugins(api: ApiClient, enabled: boolean) {
  return useQuery<UserPluginsSnapshot>({
    queryKey: queryKeys.v2Plugins,
    queryFn: ({ signal }) => Effect.runPromise(api.getV2Plugins(signal)),
    enabled,
    staleTime: 15_000,
  })
}

export function useReloadV2Plugins(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => Effect.runPromise(api.reloadV2Plugins()),
    onSuccess: (result) => {
      queryClient.setQueryData<UserPluginsSnapshot>(queryKeys.v2Plugins, {
        connectorsDir: result.connectorsDir,
        sensorsDir: result.sensorsDir,
        diagnostics: result.diagnostics,
        loadedConnectorIds: result.loadedConnectorIds,
        loadedSensorIds: result.loadedSensorIds,
        lastReloadedAt: result.reloadedAt,
      })
      void queryClient.invalidateQueries({ queryKey: queryKeys.v2Plugins })
      void queryClient.invalidateQueries({ queryKey: queryKeys.v2Connectors })
      void queryClient.invalidateQueries({ queryKey: queryKeys.v2Sensors })
      void queryClient.invalidateQueries({ queryKey: queryKeys.coldIndex })
      void queryClient.invalidateQueries({ queryKey: queryKeys.capabilities })
    },
  })
}

export function useUpdateColdIndex(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: UpdateColdIndexCapacity) => Effect.runPromise(api.updateColdIndex(input)),
    onSuccess: async (snapshot) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.coldIndex })
      queryClient.setQueryData(queryKeys.coldIndex, snapshot)
      void queryClient.invalidateQueries({ queryKey: queryKeys.v2Sensors })
    },
  })
}

export function useTimelineMessages(api: ApiClient, enabled: boolean) {
  const queryClient = useQueryClient()
  const query = useInfiniteQuery({
    queryKey: queryKeys.timeline,
    meta: reconcileStreamingDrafts,
    initialPageParam: undefined as EventSeq | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const page = await Effect.runPromise(api.getMessages({ limit: 50, before: pageParam }, signal))
      if (page.readReceipts?.length) upsertReadReceipts(queryClient, page.readReceipts)
      return page
    },
    getNextPageParam: (lastPage) => lastPage.nextBefore ?? undefined,
    enabled,
    staleTime: Infinity,
  })

  const messages = query.data ? flattenTimelinePages(query.data.pages) : []
  return { ...query, messages, actionReceipts: query.data?.pages.flatMap((page) => page.actionReceipts ?? []) ?? [] }
}

export function useConversationHistory(api: ApiClient, threadId: ThreadId | null, aroundSeq?: EventSeq) {
  const query = useInfiniteQuery({
    queryKey: ['conversationHistory', threadId, aroundSeq],
    initialPageParam: { aroundSeq } as PageQuery,
    queryFn: ({ pageParam, signal }): Promise<MessagePage> => {
      const window = { ...pageParam, limit: 50 }
      return Effect.runPromise(threadId ? api.getThread(threadId, window, signal) : api.getMessages(window, signal))
    },
    getPreviousPageParam: (page): PageQuery | undefined => page.nextBefore != null ? { before: page.nextBefore } : undefined,
    getNextPageParam: (page): PageQuery | undefined => page.nextAfter != null ? { after: page.nextAfter } : undefined,
    enabled: aroundSeq !== undefined,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  })
  const conversation = useMemo(() => selectConversationPages(query.data?.pages, aroundSeq), [query.data, aroundSeq])
  return {
    ...query, ...conversation,
    fetchOlder: () => void query.fetchPreviousPage({ cancelRefetch: false }),
    fetchNewer: () => void query.fetchNextPage({ cancelRefetch: false }),
  }
}

export function useThreadMessages(api: ApiClient, threadId: ThreadId | null) {
  const queryClient = useQueryClient()
  const query = useInfiniteQuery({
    queryKey: threadId ? queryKeys.thread(threadId) : ['thread', 'idle'],
    meta: reconcileStreamingDrafts,
    initialPageParam: undefined as EventSeq | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const page = await Effect.runPromise(api.getThread(threadId!, { limit: 50, before: pageParam }, signal))
      const derived = extractReplyReadReceipts(page.messages, queryClient.getQueryData<readonly Decision[]>(queryKeys.decisions))
      const combined = [...derived, ...(page.readReceipts ?? [])]
      if (combined.length > 0) {
        upsertReadReceipts(queryClient, combined)
      }
      return page
    },
    getNextPageParam: (lastPage) => lastPage.nextBefore ?? undefined,
    structuralSharing: (previous, incoming) => replaceEqualDeep(previous, projectThreadRefetch(
      previous as InfiniteData<ThreadPage, EventSeq | undefined> | undefined,
      incoming as InfiniteData<ThreadPage, EventSeq | undefined>,
    )),
    enabled: threadId !== null,
    staleTime: Infinity,
  })

  const { messages, readReceipts, actionReceipts } = useMemo(() => selectConversationPages(query.data?.pages, undefined, true), [query.data])
  return { ...query, thread: query.data?.pages[0]?.thread ?? null, messages, readReceipts, actionReceipts }
}

export function useReadReceipts() {
  return useQuery<Record<string, MessageReadReceipt>>({
    queryKey: queryKeys.readReceipts,
    queryFn: () => Promise.resolve(EMPTY_READ_RECEIPTS),
    enabled: false,
    initialData: EMPTY_READ_RECEIPTS,
    staleTime: Infinity,
  })
}

export function useBrainFailures() {
  return useQuery<Record<string, BrainFailure>>({
    queryKey: queryKeys.brainFailures,
    queryFn: () => Promise.resolve(EMPTY_BRAIN_FAILURES),
    enabled: false,
    initialData: EMPTY_BRAIN_FAILURES,
    staleTime: Infinity,
  })
}

export function usePendingDecisions(api: ApiClient, enabled: boolean) {
  const query = useQuery({
    queryKey: queryKeys.decisions,
    queryFn: ({ signal }) => Effect.runPromise(api.getPendingDecisions(signal)),
    enabled,
    staleTime: Infinity,
  })
  return { ...query, decisions: query.data ?? EMPTY_DECISIONS }
}

export function useTimelineProposalCards(api: ApiClient, messages: readonly Message[], enabled: boolean) {
  const ids = useMemo(() => onboardingProposalIds(messages), [messages])
  return useQueries({
    queries: ids.map((id) => ({
      queryKey: queryKeys.decision(id), enabled, staleTime: 0, refetchOnWindowFocus: false,
      queryFn: ({ signal }: { signal: AbortSignal }) => Effect.runPromise(api.getDecision(id, signal)),
      structuralSharing: (previous: unknown, incoming: unknown) => replaceEqualDeep(previous,
        previous ? latestDecision(previous as Decision, incoming as Decision) : incoming),
    })),
    combine: (results) => results.flatMap(({ data }) => data ? [data] : []),
  })
}

export function useThreads(api: ApiClient, enabled: boolean) {
  const query = useQuery({
    queryKey: queryKeys.threads,
    queryFn: ({ signal }) => Effect.runPromise(api.listThreads(signal)),
    structuralSharing: (previous, incoming) => replaceEqualDeep(previous, projectOpenThreadSnapshot(
      previous as readonly Thread[] | undefined, incoming as readonly Thread[],
    )),
    enabled,
    staleTime: Infinity,
  })
  return { ...query, threads: query.data ?? EMPTY_THREADS }
}

export function useArchivedThreads(api: ApiClient, enabled: boolean) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: queryKeys.archivedThreads,
    queryFn: async ({ signal }) => {
      const items = await Effect.runPromise(api.listThreads(signal, 'closed'))
      return filterArchivedThreads(items, queryClient.getQueryData<readonly Thread[]>(queryKeys.threads))
    },
    enabled,
    staleTime: Infinity,
  })
  return { ...query, threads: query.data ?? EMPTY_THREADS }
}

export function useOpenThread(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: {
      readonly expectedVersion?: number
      readonly title?: string
    }) => Effect.runPromise(api.openThread(input)),
    onSuccess: (thread) => {
      upsertThread(queryClient, thread)
    },
  })
}

export function useRenameThread(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly threadId: ThreadId; readonly title: string }) =>
      Effect.runPromise(api.renameThread(input.threadId, { title: input.title })),
    onSuccess: (thread) => {
      applyRenamedThread(queryClient, thread.id, thread.title ?? '', thread.version)
    },
  })
}

export function useCloseThread(api: ApiClient, onClosed: (id: ThreadId, version: number, previous?: Thread) => void) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (thread: Thread) => {
      const expectedVersion = Math.max(thread.version, getCachedThread(queryClient, thread.id)?.version ?? 0)
      return Effect.runPromise(api.closeThread(thread.id, expectedVersion))
    },
    onSuccess: (thread) => {
      const previous = getCachedThread(queryClient, thread.id)
      applyClosedThread(queryClient, thread.id, thread.version, thread.updatedAt, thread)
      onClosed(thread.id, thread.version, previous)
    },
    onError: (_error, thread) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.threads })
      void queryClient.invalidateQueries({ queryKey: queryKeys.thread(thread.id) })
    },
  })
}

export function useReopenThread(api: ApiClient, onReopened: (id: ThreadId) => void) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (thread: Thread) => {
      const expectedVersion = Math.max(thread.version, getCachedThread(queryClient, thread.id)?.version ?? 0)
      return Effect.runPromise(api.reopenThread(thread.id, expectedVersion))
    },
    onSuccess: (thread) => {
      applyReopenedThread(queryClient, thread.id, thread.version, thread.updatedAt, thread)
      if (getCachedThread(queryClient, thread.id)?.status === 'open') onReopened(thread.id)
    },
    onError: (_error, { id }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.archivedThreads })
      void queryClient.invalidateQueries({ queryKey: queryKeys.threads })
      void queryClient.invalidateQueries({ queryKey: queryKeys.thread(id) })
    },
  })
}

export function useStreamingDrafts() {
  return useQuery<Record<string, StreamingDraft>>({
    queryKey: queryKeys.streaming,
    queryFn: () => Promise.resolve(EMPTY_STREAMING),
    enabled: false,
    initialData: EMPTY_STREAMING,
    staleTime: Infinity,
  })
}

export function useMiniAppUi(api: ApiClient, appId: string | null) {
  return useQuery({
    queryKey: appId ? queryKeys.miniAppUi(appId) : ['miniAppUi', 'idle'],
    queryFn: ({ signal }) => Effect.runPromise(api.getMiniAppUi(appId!, signal)),
    enabled: appId !== null,
    staleTime: Infinity,
  })
}

export function useMiniAppUpdates() {
  return useQuery<Record<string, MiniAppUpdateNotice>>({
    queryKey: queryKeys.miniAppUpdates,
    queryFn: () => Promise.resolve(EMPTY_MINI_APP_UPDATES),
    enabled: false,
    initialData: EMPTY_MINI_APP_UPDATES,
    staleTime: Infinity,
  })
}

export function useRollbackMiniApp(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (appId: string) => Effect.runPromise(api.rollbackMiniApp(appId)),
    onSuccess: (_summary, appId) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.miniAppUi(appId) })
      void refreshWorkspaceMeta(queryClient, api)
    },
  })
}

export function useRefreshMiniApp(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly appId: string; readonly reason?: string }) =>
      Effect.runPromise(api.refreshMiniApp(input.appId, input.reason)),
    onSuccess: (_result, input) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.miniAppUi(input.appId) })
      void refreshWorkspaceMeta(queryClient, api)
    },
  })
}

export function usePostMainMessage(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { content: string; refs?: ReadonlyArray<JsonValue> }) =>
      Effect.runPromise(api.postMessage(input)),
    onSuccess: (result) => {
      appendMainMessage(queryClient, result.message)
      markPendingBrainMessage(queryClient, result.message)
    },
  })
}

export function useReplyThread(api: ApiClient, threadId: ThreadId) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: threadReplyMutationKey(threadId),
    mutationFn: (input: { content: string; expectedVersion: number; refs?: ReadonlyArray<JsonValue> }) =>
      Effect.runPromise(api.replyToThread(threadId, input)),
    onSuccess: (result) => {
      appendThreadMessage(queryClient, threadId, result.message, result.threadVersion)
      markPendingBrainMessage(queryClient, result.message)
    },
    onError: (error) => {
      if (error instanceof VersionConflictError) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.thread(threadId) })
      }
    },
  })
}

export function useAnswerDecision(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: {
      decisionId: DecisionId
      clientRequestId: ClientRequestId
      expectedVersion: number
      status: 'approved' | 'rejected'
      answer?: JsonValue
    }) =>
      Effect.runPromise(
        api.answerDecision(input.decisionId, {
          clientRequestId: input.clientRequestId,
          expectedVersion: input.expectedVersion,
          status: input.status,
          answer: input.answer,
        }),
      ),
    onSuccess: (decision) => {
      upsertDecision(queryClient, decision)
      void queryClient.invalidateQueries({ queryKey: queryKeys.liveActivity })
      if (decision.kind === 'app_enable' && decision.status === 'approved') {
        void refreshWorkspaceMeta(queryClient, api)
        if (
          typeof decision.proposal === 'object'
          && decision.proposal !== null
          && !Array.isArray(decision.proposal)
          && 'appId' in decision.proposal
          && typeof decision.proposal.appId === 'string'
        ) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.miniAppUi(decision.proposal.appId) })
        }
      }
    },
    onError: (error) => {
      if (error instanceof VersionConflictError) {
        if (error.decision) upsertDecision(queryClient, error.decision)
        void queryClient.invalidateQueries({ queryKey: queryKeys.decisions })
      }
    },
  })
}

export function useRetryDecisionExecution(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ decisionId, ...input }: RetryDecisionExecutionInput & { decisionId: DecisionId }) =>
      Effect.runPromise(api.retryDecisionExecution(decisionId, input)),
    onSuccess: (decision) => upsertDecision(queryClient, decision),
    onError: (error, { decisionId }) => {
      if (error instanceof VersionConflictError) {
        if (error.decision) upsertDecision(queryClient, error.decision)
        else void queryClient.invalidateQueries({ queryKey: queryKeys.decision(decisionId) })
      }
    },
  })
}

export function useProposalHerdrRuntime(api: ApiClient, enabled: boolean) {
  const client = useQueryClient()
  const status = useQuery({
    queryKey: queryKeys.herdrStatus,
    queryFn: ({ signal }) => Effect.runPromise(api.getHerdrStatus(false, signal)),
    enabled,
  })
  const action = useMutation({
    mutationFn: (action: 'refresh' | 'start' | 'install') => Effect.runPromise(action === 'refresh'
      ? api.getHerdrStatus(true) : api.ensureHerdrRuntime(action === 'install')),
    onMutate: () => client.cancelQueries({ queryKey: queryKeys.herdrStatus }),
    onSuccess: (next) => client.setQueryData(queryKeys.herdrStatus, next),
  })
  return {
    status: status.data,
    busy: action.isPending || status.isFetching,
    error: action.error ?? status.error,
    refresh: () => action.mutate('refresh'),
    ensure: (install: boolean) => action.mutate(install ? 'install' : 'start'),
  }
}

export function useBrainModelSettings(api: ApiClient, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.brainModelSettings,
    queryFn: ({ signal }) => Effect.runPromise(api.getBrainModelSettings(signal)),
    enabled,
    staleTime: 30_000,
  })
}

// All model editors share these caches, including mutations that outlive their component.
const latestBrainModelSave = new WeakMap<QueryClient, symbol>()

export function useUpdateBrainModel(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: UpdateBrainModelConfig) => Effect.runPromise(api.updateBrainModel(input)),
    onMutate: () => {
      const request = Symbol()
      latestBrainModelSave.set(queryClient, request)
      return request
    },
    onSuccess: async (result, _input, request) => {
      if (latestBrainModelSave.get(queryClient) !== request) return
      await queryClient.cancelQueries({ queryKey: queryKeys.brainModelSettings })
      if (latestBrainModelSave.get(queryClient) === request) applyBrainModelUpdate(queryClient, result)
    },
  })
}

export function useSteerBrain(steerBrain: ApiClient['steerBrain'] | undefined) {
  const locked = useRef(false)
  const mutation = useMutation({
    mutationFn: steerBrain ? (input: SteerBrainInput) => Effect.runPromise(steerBrain(input)) : undefined,
  })
  return {
    pending: mutation.isPending,
    accepted: mutation.data?.steered === true,
    notice: mutation.isError ? '插队请求失败，请重试。'
      : mutation.data?.steered === false ? '未能插队，消息会继续处理。' : null,
    steer(input: SteerBrainInput) {
      if (!steerBrain || locked.current) return
      locked.current = true
      void mutation.mutateAsync(input).then(
        ({ steered }) => { locked.current = steered },
        () => { locked.current = false },
      )
    },
  }
}

export function useAbortBrain(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input?: {
      readonly threadId?: ThreadId | null
      readonly messageId?: MessageId | null
    }) => Effect.runPromise(api.abortBrain(input)),
    onSuccess: ({ aborted, messageId }) => {
      if (aborted && messageId) {
        queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, (prev) =>
          prev
            ? {
                ...prev,
                activeBrainMessages: prev.activeBrainMessages?.filter((id) => id !== messageId),
              }
            : prev,
        )
      }
    },
  })
}

export function useAssetList(api: ApiClient, enabled: boolean, filters: AssetListFilters) {
  const query = useQuery({
    queryKey: queryKeys.assetList(filters),
    queryFn: ({ signal }) => Effect.runPromise(api.listAssets(filters, signal)),
    enabled,
    staleTime: 5_000,
    placeholderData: (previous) => previous,
  })
  return { ...query, items: query.data?.items ?? EMPTY_ASSETS, total: query.data?.total ?? 0 }
}

export function useAssetContent(api: ApiClient, assetId: string | null) {
  return useQuery({
    queryKey: queryKeys.assetContent(assetId ?? 'idle'),
    queryFn: ({ signal }) => Effect.runPromise(api.getAssetContent(assetId!, signal)),
    enabled: assetId !== null,
    staleTime: 5_000,
  })
}

export interface MessageBookmarks {
  readonly ids: ReadonlySet<MessageId> | undefined
  readonly pending: ReadonlySet<MessageId>
  readonly toggle: (messageId: MessageId) => void
}

export function useMessageBookmarks(api: ApiClient, enabled: boolean, onError: (error: Error) => void): MessageBookmarks {
  const queryClient = useQueryClient()
  const key = queryKeys.messageBookmarks
  const { data } = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => Effect.runPromise(api.listMessageBookmarks(signal)),
    enabled,
  })
  const mutation = useMutation({
    mutationKey: key,
    mutationFn: async (messageId: MessageId) => {
      const ids = queryClient.getQueryData<readonly MessageId[]>(key)
      if (ids?.includes(messageId)) {
        await Effect.runPromise(api.removeMessageBookmark(messageId))
        return false
      }
      const asset = await Effect.runPromise(api.bookmarkMessage(messageId))
      return asset.inLibrary && asset.status === 'active'
    },
    onSuccess: (active, messageId) => queryClient.setQueryData<readonly MessageId[]>(key, (ids = []) =>
      projectBookmarks(ids, messageId, active),
    ),
    onError,
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.assets }),
  })
  const pending = useMutationState({
    filters: { mutationKey: key, status: 'pending' },
    select: (item) => item.state.variables as MessageId,
  })
  return {
    ids: useMemo(() => data && new Set(data), [data]),
    pending: useMemo(() => new Set(pending), [pending]),
    toggle(messageId) {
      if (!enabled || !data || queryClient.isMutating({
        mutationKey: key, predicate: (item) => item.state.variables === messageId,
      })) return
      mutation.mutate(messageId)
    },
  }
}

/**
 * Artifacts a conversation produced, keyed by the turn that produced them. Main-lane assets carry
 * no thread id, which the list route cannot express as a filter, so they are separated here.
 */
export function useChatAssets(api: ApiClient, enabled: boolean, threadId: ThreadId | null) {
  const query = useQuery({
    queryKey: queryKeys.chatAssets(threadId),
    queryFn: async ({ signal }) => {
      const page = await Effect.runPromise(api.listAssets(
        { zone: 'artifact', limit: CHAT_ASSET_LIMIT, ...(threadId ? { threadId } : {}) },
        signal,
      ))
      return threadId ? page.items : page.items.filter((asset) => asset.threadId === null)
    },
    enabled,
    staleTime: 5_000,
  })
  return query.data ?? EMPTY_ASSETS
}

export function useUpdateAsset(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly id: string; readonly patch: AssetUpdateInput }) =>
      Effect.runPromise(api.updateAsset(input.id, input.patch)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.assets }),
  })
}

export function useRevealAsset(api: ApiClient) {
  return useMutation({
    mutationFn: (id: string) => Effect.runPromise(api.revealAsset(id)),
  })
}

export function useReindexAssets(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => Effect.runPromise(api.reindexAssets()),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.assets }),
  })
}

export function useUploadLibraryFile(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: AddLibraryFileInput) => Effect.runPromise(api.addLibraryFile(input)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.assets }),
  })
}
