import type {
  AddLibraryFileInput,
  AssetRecord,
  AssetUpdateInput,
  AssistantSoul,
  AttentionConfig,
  AttentionLedger,
  ReactAttentionTouchInput,
  UpdateAttentionConfigInput,
  UpdateAttentionHabitInput,
  UpdateAttentionLoopInput,
  UpdateWorldFactInput,
  ConnectorsStatusSnapshot,
  ConnectorsV2ListPayload,
  Decision,
  DecisionId,
  EventSeq,
  JsonValue,
  LiveActivitySnapshot,
  MessageId,
  MessagePage,
  MessageReadReceipt,
  PageQuery,
  RunSensorV2Input,
  ScheduleAction,
  SensorsListPayload,
  SourceId,
  StartComposioAuthInput,
  Thread,
  ThreadId,
  ThreadPage,
  UpdateBrainModelConfig,
  UpdateComposioConfigInput,
  UpdateConnectorsConfig,
  UpdateConnectorV2Input,
  UpdateCapabilities,
  UpdateSensorV2Input,
  UserPluginsSnapshot,
} from '@damiao/contracts'
import {
  useInfiniteQuery,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query'
import { Effect } from 'effect'
import { useEffect, useMemo } from 'react'
import type { ApiClient } from '../services/api.js'
import { createPresenceTracker, PRESENCE_HEARTBEAT_MS } from './presence.js'
import { VersionConflictError } from '../services/errors.js'
import { extractReplyReadReceipts } from '../services/payloads.js'
import {
  queryKeys,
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
  flattenTimelinePages,
  markPendingBrainMessage,
  mergeReadReceiptRecords,
  refreshWorkspaceMeta,
  upsertDecision,
  upsertReadReceipts,
  upsertThread,
} from './sync.js'

const EMPTY_DECISIONS: ReadonlyArray<Decision> = []
const EMPTY_THREADS: ReadonlyArray<Thread> = []
const EMPTY_STREAMING: Record<string, StreamingDraft> = {}
const EMPTY_MINI_APP_UPDATES: Record<string, MiniAppUpdateNotice> = {}
const EMPTY_READ_RECEIPTS: Record<string, MessageReadReceipt> = {}
const EMPTY_BRAIN_FAILURES: Record<string, string> = {}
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

export function useAttentionConfig(api: ApiClient, enabled: boolean) {
  return useQuery<AttentionConfig>({
    queryKey: queryKeys.attentionConfig,
    queryFn: ({ signal }) => Effect.runPromise(api.getAttentionConfig(signal)),
    enabled,
    staleTime: 10_000,
  })
}

export function useUpdateAttentionConfig(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: UpdateAttentionConfigInput) => Effect.runPromise(api.updateAttentionConfig(input)),
    onSuccess: (config) => {
      queryClient.setQueryData(queryKeys.attentionConfig, config)
      void queryClient.invalidateQueries({ queryKey: queryKeys.attentionLedger })
      void queryClient.invalidateQueries({ queryKey: queryKeys.liveActivity })
    },
  })
}

export function useAttentionLedger(api: ApiClient, enabled: boolean, deskOpen = false) {
  return useQuery<AttentionLedger>({
    queryKey: queryKeys.attentionLedger,
    queryFn: ({ signal }) => Effect.runPromise(api.getAttentionLedger(signal)),
    enabled,
    staleTime: 5_000,
    refetchInterval: deskOpen ? 60_000 : false,
  })
}

/** Every ledger write answers with fresh state over SSE too; invalidating here keeps the clicking tab instant. */
export function useUpdateAttentionLoop(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (params: { readonly loopId: string; readonly input: UpdateAttentionLoopInput }) =>
      params.input.action === 'undo_close'
        ? Effect.runPromise(api.undoAttentionClose(params.loopId))
        : Effect.runPromise(api.updateAttentionLoop(params.loopId, params.input)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['attention'] }),
  })
}

export function useRescueAttentionInbound(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly touchId: string; readonly itemId: string }) =>
      Effect.runPromise(api.rescueAttentionInbound(input)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['attention'] }),
  })
}

export function useEditWorldFact(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ id, input }: { readonly id: string; readonly input?: UpdateWorldFactInput }) => {
      if (input) await Effect.runPromise(api.correctWorldFact(id, input))
      else await Effect.runPromise(api.dismissWorldFact(id))
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.attentionLedger }),
  })
}

export function useReactAttentionTouch(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (params: { readonly touchId: string; readonly input: ReactAttentionTouchInput }) =>
      Effect.runPromise(api.reactAttentionTouch(params.touchId, params.input)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['attention'] }),
  })
}

/**
 * Once the daemon has the exposure, the cached ledger says so right away: a card or whisper that remounts before the
 * next refetch sees exposedAt and does not report the same view twice.
 */
export function useExposeAttentionTouch(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (touchId: string) => Effect.runPromise(api.exposeAttentionTouch(touchId)),
    onSuccess: ({ touchId, exposedAt }) => {
      queryClient.setQueryData<AttentionLedger>(queryKeys.attentionLedger, (ledger) => ledger && {
        ...ledger,
        cards: ledger.cards.map((card) => (card.touchId === touchId ? { ...card, exposedAt } : card)),
        whisper: ledger.whisper.map((line) => (line.touchId === touchId ? { ...line, exposedAt } : line)),
      })
    },
  })
}

export function useAnswerAttentionOnboarding(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (consent: boolean) => Effect.runPromise(api.answerAttentionOnboarding(consent)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['attention'] }),
  })
}

export function useConfirmAttentionOnboarding(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (candidateIds: ReadonlyArray<string>) => Effect.runPromise(api.confirmAttentionOnboarding(candidateIds)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['attention'] }),
  })
}

export function useUpdateAttentionHabit(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (params: { readonly key: string; readonly input: UpdateAttentionHabitInput }) =>
      Effect.runPromise(api.updateAttentionHabit(params.key, params.input)),
    onSuccess: ({ config }) => queryClient.setQueryData(queryKeys.attentionConfig, config),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['attention'] }),
  })
}

export function useAttentionLogs(api: ApiClient, enabled: boolean, limit = 50) {
  return useQuery({
    queryKey: [...queryKeys.attentionLogs, limit],
    queryFn: ({ signal }) => Effect.runPromise(api.getAttentionLogs(limit, signal)),
    enabled,
    staleTime: 10_000,
    refetchInterval: enabled ? 10_000 : false,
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

export function usePresenceReporter(api: ApiClient, enabled: boolean): void {
  useEffect(() => {
    if (!enabled || typeof window === 'undefined' || typeof document === 'undefined') return

    const tracker = createPresenceTracker({
      isVisible: () => document.visibilityState !== 'hidden',
      send: (report) => { void Effect.runPromise(api.reportPresence(report)).catch(() => {}) },
    })
    const onActivity = () => tracker.interaction()
    const onVisibilityChange = () => tracker.visibility()

    tracker.visibility()
    window.addEventListener('pointerdown', onActivity, { passive: true })
    window.addEventListener('keydown', onActivity, { passive: true })
    window.addEventListener('input', onActivity, { passive: true })
    window.addEventListener('compositionstart', onActivity, { passive: true })
    window.addEventListener('compositionupdate', onActivity, { passive: true })
    window.addEventListener('focus', onVisibilityChange)
    document.addEventListener('visibilitychange', onVisibilityChange)
    const timer = window.setInterval(() => tracker.heartbeat(), PRESENCE_HEARTBEAT_MS)

    return () => {
      window.removeEventListener('pointerdown', onActivity)
      window.removeEventListener('keydown', onActivity)
      window.removeEventListener('input', onActivity)
      window.removeEventListener('compositionstart', onActivity)
      window.removeEventListener('compositionupdate', onActivity)
      window.removeEventListener('focus', onVisibilityChange)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.clearInterval(timer)
    }
  }, [api, enabled])
}

export function useConnectorsStatus(api: ApiClient, enabled: boolean) {
  return useQuery<ConnectorsStatusSnapshot>({
    queryKey: queryKeys.connectorsStatus,
    queryFn: ({ signal }) => Effect.runPromise(api.getConnectorsStatus(signal)),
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
        void client.invalidateQueries({ queryKey: queryKeys.connectorsStatus })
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
    queryKeys.connectorsStatus, queryKeys.capabilities,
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
      void queryClient.invalidateQueries({ queryKey: queryKeys.connectorsStatus })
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
      void queryClient.invalidateQueries({ queryKey: queryKeys.connectorsStatus })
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
      queryClient.setQueryData<SensorsListPayload>(queryKeys.v2Sensors, (prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((item) => (item.descriptor.id === updated.descriptor.id ? updated : item)),
            }
          : prev,
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.v2Sensors })
      void queryClient.invalidateQueries({ queryKey: queryKeys.v2Connectors })
      void queryClient.invalidateQueries({ queryKey: queryKeys.connectorsStatus })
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
      void queryClient.invalidateQueries({ queryKey: queryKeys.connectorsStatus })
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
      void queryClient.invalidateQueries({ queryKey: queryKeys.connectorsStatus })
      void queryClient.invalidateQueries({ queryKey: queryKeys.capabilities })
    },
  })
}

export function useUpdateConnectorsConfig(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: UpdateConnectorsConfig) =>
      Effect.runPromise(api.updateConnectorsConfig(input)),
    onSuccess: (savedConfig) => {
      queryClient.setQueryData<ConnectorsStatusSnapshot>(queryKeys.connectorsStatus, (prev) =>
        prev ? { ...prev, config: savedConfig, probes: [] } : prev,
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.connectorsStatus })
      void queryClient.invalidateQueries({ queryKey: queryKeys.v2Sensors })
    },
  })
}

export function useTimelineMessages(api: ApiClient, enabled: boolean) {
  const queryClient = useQueryClient()
  const query = useInfiniteQuery({
    queryKey: queryKeys.timeline,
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
  return { ...query, messages }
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
  const messages = useMemo(() => query.data ? flattenTimelinePages(query.data.pages) : [], [query.data])
  const readReceipts = useMemo(() => query.data?.pages.reduce<Record<string, MessageReadReceipt>>(
    (acc, page) => mergeReadReceiptRecords(acc, page.readReceipts ?? []), {},
  ) ?? EMPTY_READ_RECEIPTS, [query.data])
  return {
    ...query, messages, readReceipts,
    anchorId: messages.find(({ seq }) => seq === aroundSeq)?.id,
    fetchOlder: () => void query.fetchPreviousPage({ cancelRefetch: false }),
    fetchNewer: () => void query.fetchNextPage({ cancelRefetch: false }),
  }
}

export function useThreadMessages(api: ApiClient, threadId: ThreadId | null) {
  const queryClient = useQueryClient()
  const query = useInfiniteQuery({
    queryKey: threadId ? queryKeys.thread(threadId) : ['thread', 'idle'],
    initialPageParam: undefined as EventSeq | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const page = await Effect.runPromise(api.getThread(threadId!, { limit: 50, before: pageParam }, signal))
      const derived = extractReplyReadReceipts(page.messages)
      const combined = [...derived, ...(page.readReceipts ?? [])]
      if (combined.length > 0) {
        upsertReadReceipts(queryClient, combined)
      }
      return page
    },
    getNextPageParam: (lastPage) => lastPage.nextBefore ?? undefined,
    enabled: threadId !== null,
    staleTime: Infinity,
  })

  const head = query.data?.pages[0]
  const messages = query.data ? flattenTimelinePages(query.data.pages) : []
  const pageReceipts = query.data
    ? query.data.pages.reduce<Record<string, MessageReadReceipt>>(
      (acc, page) => mergeReadReceiptRecords(
        mergeReadReceiptRecords(acc, extractReplyReadReceipts(page.messages)),
        page.readReceipts ?? [],
      ),
      {},
    )
    : EMPTY_READ_RECEIPTS
  return {
    ...query,
    thread: head?.thread ?? null,
    messages,
    readReceipts: pageReceipts,
  }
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
  return useQuery<Record<string, string>>({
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

export function useThreads(api: ApiClient, enabled: boolean) {
  const query = useQuery({
    queryKey: queryKeys.threads,
    queryFn: ({ signal }) => Effect.runPromise(api.listThreads(signal)),
    enabled,
    staleTime: Infinity,
  })
  return { ...query, threads: query.data ?? EMPTY_THREADS }
}

export function useArchivedThreads(api: ApiClient, enabled: boolean) {
  const query = useQuery({
    queryKey: queryKeys.archivedThreads,
    queryFn: async ({ signal }) => {
      const items = await Effect.runPromise(api.listThreads(signal, 'closed'))
      return items.filter((thread) => thread.status === 'closed')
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

export function useCloseThread(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (thread: Thread) => {
      const latestFromList = queryClient
        .getQueryData<ReadonlyArray<Thread>>(queryKeys.threads)
        ?.find((item) => item.id === thread.id)
      const latestFromDetail = queryClient
        .getQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(queryKeys.thread(thread.id))
        ?.pages[0]?.thread
      const expectedVersion = Math.max(
        thread.version,
        latestFromList?.version ?? 0,
        latestFromDetail?.version ?? 0,
      )
      return Effect.runPromise(api.closeThread(thread.id, expectedVersion))
    },
    onSuccess: (thread) => applyClosedThread(queryClient, thread.id, thread.version, thread.updatedAt, thread),
    onError: (_error, thread) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.threads })
      void queryClient.invalidateQueries({ queryKey: queryKeys.thread(thread.id) })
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
      expectedVersion: number
      status: 'approved' | 'rejected'
      answer?: JsonValue
    }) =>
      Effect.runPromise(
        api.answerDecision(input.decisionId, {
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
        void queryClient.invalidateQueries({ queryKey: queryKeys.decisions })
      }
    },
  })
}

export function useBrainModelSettings(api: ApiClient, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.brainModelSettings,
    queryFn: ({ signal }) => Effect.runPromise(api.getBrainModelSettings(signal)),
    enabled,
    staleTime: 30_000,
  })
}

export function useUpdateBrainModel(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: UpdateBrainModelConfig) => Effect.runPromise(api.updateBrainModel(input)),
    onSuccess: (result) => {
      applyBrainModelUpdate(queryClient, {
        brainConfig: result.brainConfig,
        effectiveBrainModel: result.effectiveBrainModel,
      })
    },
  })
}

export function useAbortBrain(api: ApiClient) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input?: {
      readonly threadId?: ThreadId | null
      readonly messageId?: MessageId | null
    }) => Effect.runPromise(api.abortBrain(input)),
    onSuccess: (result) => {
      if (result.aborted && result.messageId) {
        queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, (prev) =>
          prev
            ? {
                ...prev,
                activeBrainMessages: prev.activeBrainMessages?.filter((id) => id !== result.messageId),
              }
            : prev,
        )
        queryClient.setQueryData<Record<string, StreamingDraft>>(queryKeys.streaming, (prev) => {
          if (!prev?.[result.messageId!]) return prev
          const next = { ...prev }
          delete next[result.messageId!]
          return next
        })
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
    onSuccess: (active, messageId) => queryClient.setQueryData<readonly MessageId[]>(key, (ids = []) => {
      if (!active) return ids.filter((id) => id !== messageId)
      return ids.includes(messageId) ? ids : [...ids, messageId]
    }),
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
