import {
  BrainFailureModel,
  DecisionId,
  ThreadId,
  type AgentEvent,
  type Bootstrap,
  type BrainFailure,
  type BrainModelConfig,
  type BrainModelSettings,
  type BrainQueueSnapshot,
  type Decision,
  type EffectiveBrainModel,
  type EventSeq,
  type LastSeen,
  type Message,
  type MessagePage,
  type MessageReadReceipt,
  type Thread,
  type ThreadPage,
} from '@damiao/contracts'
import type { InfiniteData, QueryClient } from '@tanstack/react-query'
import { Clock, Effect, Schema } from 'effect'
import type { ApiClient } from '../services/api.js'
import {
  extractReplyReadReceipts,
  parseBrainModelUpdatedEvent,
  parseEventSummary,
  parseReadReceiptEvent,
} from '../services/payloads.js'
import type { BrainDeltaFrame } from '../services/sse.js'
import { latestDecision } from '../tea/decision-execution.js'
import {
  applyActionReceiptEvent, applyActionReceipts, applyIcebreakerDelta, applyOnboardingEvent, applyOnboardingSummary,
  promoteIcebreaker, refreshOnboardingPreview, resetOnboarding, workspaceGeneration,
} from './onboarding.js'
import {
  queryKeys,
  type MiniAppUpdateNotice,
  type StreamingDraft,
  type WorkspaceMetaSnapshot,
} from './keys.js'
import {
  completedSource,
  hasDeltaPayload,
  projectBrainDelta,
  projectEventMeta,
  projectPendingMessage,
  projectRefreshedMeta,
  removeStreamingDraft,
} from './activityProjection.js'
import {
  appendTimelineMessage,
  mergeReadReceiptRecords,
  projectLatestThreadPage,
  projectLatestTimelinePage,
  upsertMessagesChronological,
} from './conversationProjection.js'
import {
  filterArchivedThreads, projectOpenThread, projectOpenThreadSnapshot, projectOpenThreadTouch, projectThreadRename,
  projectThreadStatus, projectThreadTouch, selectLatestThread, sortThreads,
} from './threadProjection.js'

export { flattenTimelinePages, mergeReadReceiptRecords } from './conversationProjection.js'
export { filterArchivedThreads } from './threadProjection.js'

export function upsertReadReceipts(
  queryClient: QueryClient,
  receipts: ReadonlyArray<MessageReadReceipt>,
): void {
  if (receipts.length === 0) return
  queryClient.setQueryData<Record<string, MessageReadReceipt>>(
    queryKeys.readReceipts,
    (prev = {}) => mergeReadReceiptRecords(prev, receipts),
  )
}

export function applyBrainModelUpdate(
  queryClient: QueryClient,
  update: {
    readonly brainConfig?: BrainModelConfig | null
    readonly effectiveBrainModel?: EffectiveBrainModel | null
  },
): void {
  if (update.effectiveBrainModel) {
    const effective = update.effectiveBrainModel
    queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, (prev) => {
      if (!prev) return prev
      return { ...prev, effectiveBrainModel: effective }
    })
  }
  if (update.brainConfig || update.effectiveBrainModel) {
    queryClient.setQueryData<BrainModelSettings>(queryKeys.brainModelSettings, (prev) => {
      if (!prev) return prev
      return {
        ...prev,
        ...(update.brainConfig ? { brainConfig: update.brainConfig } : {}),
        ...(update.effectiveBrainModel ? { effectiveBrainModel: update.effectiveBrainModel } : {}),
      }
    })
  }
}

function applyOpenThreadSnapshot(queryClient: QueryClient, threads: readonly Thread[]) {
  const open = queryClient.setQueryData<readonly Thread[]>(queryKeys.threads,
    (previous) => projectOpenThreadSnapshot(previous, threads))
  if (!open) return
  queryClient.setQueryData<readonly Thread[]>(queryKeys.archivedThreads, (prev) => prev && filterArchivedThreads(prev, open))
}

export function upsertThread(queryClient: QueryClient, thread: Thread): void {
  queryClient.setQueryData<readonly Thread[]>(queryKeys.threads, (prev = []) => projectOpenThread(prev, thread))
}

/**
 * Patches a side chat title in place without changing `updatedAt` or sidebar order.
 * Messages, unread lanes and notifications stay untouched, so a rename never marks
 * a conversation as having something new to read.
 */
export function applyRenamedThread(
  queryClient: QueryClient,
  id: ThreadId,
  title: string,
  version: number,
): void {
  void queryClient.cancelQueries({ queryKey: queryKeys.threads })
  queryClient.setQueryData<ReadonlyArray<Thread>>(queryKeys.threads, (prev) => {
    const existing = prev?.find((item) => item.id === id)
    if (!prev || !existing || existing.version > version) return prev
    return prev.map((item) => item.id === id ? { ...item, title, version } : item)
  })
  const key = queryKeys.thread(id)
  void queryClient.cancelQueries({ queryKey: key })
  queryClient.setQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(key, (prev) => {
    const [latest, ...older] = prev?.pages ?? []
    if (!prev || !latest) return prev
    const thread = projectThreadRename(latest.thread, title, version)
    return thread === latest.thread ? prev : { ...prev, pages: [{ ...latest, thread }, ...older] }
  })
}

export function getCachedThread(queryClient: QueryClient, id: ThreadId): Thread | undefined {
  const open = queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.threads)?.find((item) => item.id === id)
  const archived = queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.archivedThreads)?.find((item) => item.id === id)
  const detail = queryClient.getQueryData<InfiniteData<ThreadPage>>(queryKeys.thread(id))?.pages[0]?.thread
  return selectLatestThread(open, archived, detail)
}

function applyThreadStatus(
  queryClient: QueryClient,
  id: ThreadId,
  status: Thread['status'],
  version: number,
  updatedAt: string,
  committed?: Thread,
): void {
  const cached = getCachedThread(queryClient, id)
  const projected = projectThreadStatus(cached, status, version, updatedAt, committed)
  if (!projected) return
  const { thread } = projected
  const detailKey = queryKeys.thread(id)
  const openKey = queryKeys.threads
  const archivedKey = queryKeys.archivedThreads
  const from = status === 'open' ? archivedKey : openKey
  const to = status === 'open' ? openKey : archivedKey

  for (const queryKey of [from, to, detailKey]) void queryClient.cancelQueries({ queryKey })
  queryClient.setQueryData<ReadonlyArray<Thread>>(from, (prev) => prev?.filter((item) => item.id !== id))
  if (thread) {
    queryClient.setQueryData<readonly Thread[]>(to, (prev = []) =>
      sortThreads([...prev.filter((item) => item.id !== id), thread], status),
    )
    queryClient.setQueryData<InfiniteData<ThreadPage>>(detailKey, (prev) => prev && ({
      ...prev, pages: prev.pages.map((page) => ({ ...page, thread })),
    }))
  }
  for (const queryKey of [from, to, detailKey, queryKeys.conversationSearch]) {
    void queryClient.invalidateQueries({ queryKey })
  }
}

export function applyClosedThread(
  queryClient: QueryClient, id: ThreadId, version: number, updatedAt: string, closedThread?: Thread,
): void {
  applyThreadStatus(queryClient, id, 'closed', version, updatedAt, closedThread)
}

export function applyReopenedThread(
  queryClient: QueryClient, id: ThreadId, version: number, updatedAt: string, reopenedThread?: Thread,
): void {
  applyThreadStatus(queryClient, id, 'open', version, updatedAt, reopenedThread)
}

export function applyBootstrapSnapshot(
  queryClient: QueryClient,
  snapshot: Bootstrap,
  activeThreadId: ThreadId | null = null,
): void {
  resetOnboarding(queryClient, snapshot)
  const meta: WorkspaceMetaSnapshot = {
    cursorSeq: snapshot.cursorSeq,
    lastSeen: snapshot.lastSeen,
    brief: snapshot.brief,
    enabledMiniApps: snapshot.enabledMiniApps,
    effectiveBrainModel: snapshot.effectiveBrainModel ?? null,
    activeBrainMessages: snapshot.activeBrainMessages,
    brainQueue: snapshot.brainQueue,
  }

  queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, meta)
  queryClient.setQueryData<InfiniteData<MessagePage, EventSeq | undefined>>(queryKeys.timeline, {
    pages: [{ messages: snapshot.messages, nextBefore: snapshot.nextBefore,
      ...(snapshot.actionReceipts && { actionReceipts: snapshot.actionReceipts }) }],
    pageParams: [undefined],
  })
  queryClient.setQueryData<ReadonlyArray<Decision>>(queryKeys.decisions, snapshot.pendingDecisions)
  queryClient.setQueryData<Record<string, StreamingDraft>>(queryKeys.streaming, {})
  queryClient.setQueryData<readonly string[]>(queryKeys.settledBrainTurns, [])

  const fallbackReceipts = extractReplyReadReceipts(snapshot.messages, snapshot.pendingDecisions)
  const initialReceipts = mergeReadReceiptRecords(
    mergeReadReceiptRecords({}, fallbackReceipts),
    snapshot.readReceipts ?? [],
  )
  queryClient.setQueryData<Record<string, MessageReadReceipt>>(queryKeys.readReceipts, initialReceipts)

  if (snapshot.threads) applyOpenThreadSnapshot(queryClient, snapshot.threads)

  if (activeThreadId !== null) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.thread(activeThreadId) })
  }
  void queryClient.invalidateQueries({ queryKey: queryKeys.archivedThreads })
  void queryClient.invalidateQueries({ queryKey: queryKeys.assistantSoul })
  void queryClient.invalidateQueries({ queryKey: queryKeys.decisionDetails })
  void queryClient.invalidateQueries({ queryKey: queryKeys.liveActivity })
  void queryClient.invalidateQueries({ queryKey: queryKeys.schedules })
  invalidateFactCandidates(queryClient)
}

export function invalidateFactCandidates(queryClient: QueryClient): void {
  const filters = { queryKey: queryKeys.proactiveFactCandidates }
  // Invalidation alone can reuse a request that started before the event if it has no cached data yet.
  void queryClient.cancelQueries(filters)
  void queryClient.invalidateQueries(filters)
}

export function applyBrainQueue(queryClient: QueryClient, brainQueue: BrainQueueSnapshot): void {
  queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, (prev) => prev && { ...prev, brainQueue })
}

export function markPendingBrainMessage(
  queryClient: QueryClient,
  message: Pick<Message, 'id' | 'role' | 'seq'>,
): void {
  if (message.role !== 'user') return
  queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, (prev) => projectPendingMessage(prev, message))
}

export function appendMainMessage(queryClient: QueryClient, message: Message): void {
  upsertReadReceipts(queryClient, extractReplyReadReceipts([message], queryClient.getQueryData<readonly Decision[]>(queryKeys.decisions)))
  queryClient.setQueryData<InfiniteData<MessagePage, EventSeq | undefined>>(
    queryKeys.timeline,
    (prev) => appendTimelineMessage(prev, message),
  )
}

export function mergeLatestTimelinePage(queryClient: QueryClient, page: MessagePage): void {
  applyActionReceipts(queryClient, page.actionReceipts)
  upsertReadReceipts(queryClient, extractReplyReadReceipts(page.messages, queryClient.getQueryData<readonly Decision[]>(queryKeys.decisions)))
  queryClient.setQueryData<InfiniteData<MessagePage, EventSeq | undefined>>(
    queryKeys.timeline,
    (prev) => projectLatestTimelinePage(prev, page),
  )
  clearDeliveredDrafts(queryClient, page.messages)
}

export function appendThreadMessage(
  queryClient: QueryClient,
  threadId: ThreadId,
  message: Message,
  threadVersion: number | null,
): void {
  upsertReadReceipts(queryClient, extractReplyReadReceipts([message], queryClient.getQueryData<readonly Decision[]>(queryKeys.decisions)))
  const derivedTitle =
    message.role === 'user'
      ? message.content.trim().split('\n')[0]?.trim().slice(0, 48) || null
      : null
  queryClient.setQueryData<readonly Thread[]>(queryKeys.threads, (prev) =>
    projectOpenThreadTouch(prev, threadId, derivedTitle, threadVersion, message.createdAt),
  )
  queryClient.setQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(
    queryKeys.thread(threadId),
    (prev) => {
      if (!prev || prev.pages.length === 0) return prev
      const [latestPage, ...olderPages] = prev.pages
      const nextLatest: ThreadPage = {
        ...latestPage!,
        thread: projectThreadTouch(latestPage!.thread, derivedTitle, threadVersion, message.createdAt),
        messages: upsertMessagesChronological(latestPage!.messages, [message]),
      }
      return { ...prev, pages: [nextLatest, ...olderPages] }
    },
  )
}

export function mergeLatestThreadPage(
  queryClient: QueryClient,
  threadId: ThreadId,
  page: ThreadPage,
): void {
  applyActionReceipts(queryClient, page.actionReceipts)
  const derivedReceipts = extractReplyReadReceipts(page.messages, queryClient.getQueryData<readonly Decision[]>(queryKeys.decisions))
  upsertReadReceipts(queryClient, [...derivedReceipts, ...(page.readReceipts ?? [])])
  queryClient.setQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(
    queryKeys.thread(threadId),
    (prev) => projectLatestThreadPage(prev, page),
  )
  clearDeliveredDrafts(queryClient, page.messages)
}

export function applyLastSeen(queryClient: QueryClient, lastSeen: LastSeen): void {
  queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, (prev) => {
    if (!prev) return prev
    return {
      ...prev,
      lastSeen,
      brief: prev.brief.filter((item) => item.latest.seq > lastSeen.userLastSeenSeq),
    }
  })
}

export function upsertDecision(queryClient: QueryClient, decision: Decision): void {
  queryClient.setQueryData<Decision>(queryKeys.decision(decision.id), (previous) =>
    previous ? latestDecision(previous, decision) : decision)
  queryClient.setQueryData<ReadonlyArray<Decision>>(queryKeys.decisions, (prev = []) => {
    const filtered = prev.filter((item) => item.id !== decision.id)
    const cached = queryClient.getQueryData<Decision>(queryKeys.decision(decision.id)) ?? decision
    if (cached.status !== 'pending') return filtered
    const previous = prev.find(({ id }) => id === cached.id)
    return [...filtered, previous ? latestDecision(previous, cached) : cached].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    )
  })
}

export function removeDecision(queryClient: QueryClient, decisionId: string): void {
  queryClient.setQueryData<ReadonlyArray<Decision>>(queryKeys.decisions, (prev = []) =>
    prev.filter((item) => item.id !== decisionId),
  )
}

export async function refreshWorkspaceMeta(
  queryClient: QueryClient,
  api: ApiClient,
  signal?: AbortSignal,
): Promise<void> {
  const generation = workspaceGeneration(queryClient)
  try {
    const snapshot = await Effect.runPromise(api.bootstrap({ limit: 1 }, signal))
    if (signal?.aborted || generation !== workspaceGeneration(queryClient)) return
    if (snapshot.onboarding) {
      applyOnboardingSummary(queryClient, snapshot.onboarding, 'snapshot')
      void promoteIcebreaker(queryClient, api, (page) => mergeLatestTimelinePage(queryClient, page), signal)
    }
    applyActionReceipts(queryClient, snapshot.actionReceipts)
    const previous = queryClient.getQueryData<WorkspaceMetaSnapshot>(queryKeys.meta)
    const activity = snapshot.activeBrainMessages
    if (activity && (!previous || previous.cursorSeq <= snapshot.cursorSeq)) {
      queryClient.setQueryData<Record<string, StreamingDraft>>(queryKeys.streaming, (drafts) =>
        drafts && Object.fromEntries(Object.entries(drafts).filter(([id, draft]) =>
          draft.settledBy || activity.some((active) => active === id),
        )),
      )
    }
    queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, (prev) => projectRefreshedMeta(prev, snapshot))
    if (snapshot.threads && (!previous || previous.cursorSeq <= snapshot.cursorSeq)) {
      applyOpenThreadSnapshot(queryClient, snapshot.threads)
    }
    if (snapshot.readReceipts && snapshot.readReceipts.length > 0) {
      upsertReadReceipts(queryClient, snapshot.readReceipts)
    }
  } catch {
    // Next SSE event or manual resync will recover meta state.
  }
}

function hasMessageInCache(
  data: InfiniteData<{ readonly messages: ReadonlyArray<Message> }, EventSeq | undefined> | undefined,
  messageId: string,
): boolean {
  if (!data) return false
  return data.pages.some((page) => page.messages.some((message) => message.id === messageId))
}

export function applyBrainDelta(
  queryClient: QueryClient,
  delta: BrainDeltaFrame,
): void {
  if (delta.purpose === 'onboarding_icebreaker') {
    applyIcebreakerDelta(queryClient, delta)
    return
  }
  if (!hasDeltaPayload(delta)) return
  // The live and durable streams are merged independently. Tail deltas may arrive after a reply.
  if (queryClient.getQueryData<readonly string[]>(queryKeys.settledBrainTurns)?.includes(delta.messageId)
    || queryClient.getQueryData<Record<string, MessageReadReceipt>>(queryKeys.readReceipts)?.[delta.messageId]
    || queryClient.getQueryData<Record<string, BrainFailure>>(queryKeys.brainFailures)?.[delta.messageId]) return
  const updatedAt = new Date(Effect.runSync(Clock.currentTimeMillis)).toISOString()
  queryClient.setQueryData<Record<string, StreamingDraft>>(queryKeys.streaming, (prev = {}) =>
    projectBrainDelta(prev, delta, updatedAt),
  )
}

export function clearDeliveredDrafts(queryClient: QueryClient, messages: readonly { readonly id: string }[]) {
  const delivered = new Set(messages.map(({ id }) => id))
  queryClient.setQueryData<Record<string, StreamingDraft>>(queryKeys.streaming, (prev) => {
    let remaining = prev
    for (const draft of Object.values(prev ?? {})) {
      if (draft.settledBy && delivered.has(draft.settledBy)) remaining = removeStreamingDraft(remaining, draft.id)
    }
    return remaining
  })
}

// Only daemon-emitted event prefixes invalidate live-activity immediately;
// Herdr watch state changes do not emit SSE events and are refreshed by the 4s live-activity poll.
export function shouldInvalidateLiveActivity(eventType: string): boolean {
  return (
    eventType === 'proactive.changed'
    || eventType.startsWith('decision.')
    || eventType.startsWith('schedule.')
  )
}

export async function applySseEvent(
  queryClient: QueryClient,
  api: ApiClient,
  event: AgentEvent,
  activeThreadId: ThreadId | null = null,
): Promise<void> {
  const generation = workspaceGeneration(queryClient)
  if (shouldInvalidateLiveActivity(event.type) && !(event.type === 'proactive.changed' && event.entityId === 'fact_candidates')) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.liveActivity })
  }
  const summary = parseEventSummary(event)
  const completedMessageId = completedSource(event, summary)
  queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, (prev) => projectEventMeta(prev, event, summary))
  if (event.type === 'onboarding.updated') {
    if (applyOnboardingEvent(queryClient, event)) {
      await refreshOnboardingPreview(queryClient, api, generation).catch(() => {})
      if (generation !== workspaceGeneration(queryClient)) return
    }
    await promoteIcebreaker(queryClient, api, (page) => mergeLatestTimelinePage(queryClient, page))
    return
  }
  if (event.type === 'soul.updated') {
    void queryClient.invalidateQueries({ queryKey: queryKeys.assistantSoul })
    return
  }
  if (event.type === 'action.receipt_created') {
    applyActionReceiptEvent(queryClient, event)
    return
  }

  if (completedMessageId) {
    queryClient.setQueryData<readonly string[]>(queryKeys.settledBrainTurns, (prev = []) =>
      [...prev.filter((id) => id !== completedMessageId), completedMessageId].slice(-256),
    )
    queryClient.setQueryData<Record<string, StreamingDraft>>(queryKeys.streaming, (prev) => {
      if (event.type !== 'message.created') return removeStreamingDraft(prev, completedMessageId)
      const draft = prev?.[completedMessageId]
      return draft ? { ...prev, [completedMessageId]: { ...draft, settledBy: event.entityId } } : prev
    })
  }

  if (event.type === 'brain.failed') {
    const summaryObj =
      typeof event.summary === 'object' && event.summary !== null && !Array.isArray(event.summary)
        ? (event.summary as { readonly [key: string]: unknown })
        : null
    const rawReason =
      typeof summaryObj?.reason === 'string' && summaryObj.reason.trim().length > 0
        ? summaryObj.reason.trim()
        : '推理请求失败'
    const model = summaryObj?.model
    queryClient.setQueryData<Record<string, BrainFailure>>(queryKeys.brainFailures, (prev = {}) => ({
      ...prev,
      [event.entityId]: { reason: rawReason, ...(Schema.is(BrainFailureModel)(model) ? { model } : {}) },
    }))
    return
  }

  if (event.type === 'message.read') {
    const parsed = parseReadReceiptEvent(event)
    if (parsed) {
      upsertReadReceipts(queryClient, [parsed.receipt])
      if (parsed.markBriefingRead) {
        queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, (prev) => {
          if (!prev) return prev
          return {
            ...prev,
            lastSeen: {
              ...prev.lastSeen,
              userLastSeenSeq: prev.lastSeen.userLastSeenSeq > event.seq ? prev.lastSeen.userLastSeenSeq : event.seq,
            },
            brief: prev.brief.filter((item) => item.latest.seq > event.seq),
          }
        })
      }
    }
    return
  }

  if (event.type === 'brain.model_updated') {
    const parsed = parseBrainModelUpdatedEvent(event)
    applyBrainModelUpdate(queryClient, parsed)
    void queryClient.invalidateQueries({ queryKey: queryKeys.brainModelSettings })
    void queryClient.invalidateQueries({ queryKey: queryKeys.providers })
    if (queryClient.getQueryData(queryKeys.onboarding) || !parsed.effectiveBrainModel) {
      await refreshWorkspaceMeta(queryClient, api)
    }
    return
  }

  if (event.type === 'message.created') {
    if (event.summary && typeof event.summary === 'object' && 'purpose' in event.summary
      && event.summary.purpose === 'onboarding_icebreaker') return
    // A reply is the first moment an artifact written during that turn can be shown to the user.
    if (summary.role === 'assistant') {
      void queryClient.invalidateQueries({ queryKey: queryKeys.assets })
    }
    if (summary.threadId === null) {
      const timeline = queryClient.getQueryData<InfiniteData<MessagePage, EventSeq | undefined>>(
        queryKeys.timeline,
      )
      if (!hasMessageInCache(timeline, event.entityId)) {
        try {
          const latestPage = await Effect.runPromise(api.getMessages({ limit: 50 }))
          if (generation === workspaceGeneration(queryClient)) mergeLatestTimelinePage(queryClient, latestPage)
        } catch {
          if (generation === workspaceGeneration(queryClient)) await queryClient.invalidateQueries({ queryKey: queryKeys.timeline })
        }
      }
      if (generation !== workspaceGeneration(queryClient)) return
      if (completedMessageId && hasMessageInCache(queryClient.getQueryData<InfiniteData<MessagePage, EventSeq | undefined>>(queryKeys.timeline), event.entityId)) {
        clearDeliveredDrafts(queryClient, [{ id: event.entityId }])
      }
    } else {
      const threadId = summary.threadId
      const { threadVersion, threadTitle } = summary
      queryClient.setQueryData<readonly Thread[]>(queryKeys.threads, (prev) =>
        projectOpenThreadTouch(prev, threadId, threadTitle ?? null, threadVersion, event.createdAt),
      )
      if (summary.threadVersion !== null) {
        queryClient.setQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(
          queryKeys.thread(threadId),
          (prev) => {
            if (!prev || prev.pages.length === 0) return prev
            const [first, ...rest] = prev.pages
            return {
              ...prev,
              pages: [
                {
                  ...first!,
                  thread: projectThreadTouch(first!.thread, threadTitle ?? null, threadVersion),
                },
                ...rest,
              ],
            }
          },
        )
      }

      const cachedThread = queryClient.getQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(
        queryKeys.thread(threadId),
      )
      const shouldFetch = (cachedThread !== undefined || activeThreadId === threadId)
        && !hasMessageInCache(cachedThread, event.entityId)
      if (shouldFetch) {
        try {
          const latestThreadPage = await Effect.runPromise(api.getThread(threadId, { limit: 50 }))
          if (generation === workspaceGeneration(queryClient)) mergeLatestThreadPage(queryClient, threadId, latestThreadPage)
        } catch {
          if (generation === workspaceGeneration(queryClient)) await queryClient.invalidateQueries({ queryKey: queryKeys.thread(threadId) })
        }
      }
      if (generation !== workspaceGeneration(queryClient)) return
      if (completedMessageId && (!shouldFetch || hasMessageInCache(
        queryClient.getQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(queryKeys.thread(threadId)), event.entityId,
      ))) {
        clearDeliveredDrafts(queryClient, [{ id: event.entityId }])
      }
    }
    return
  }

  if (event.type === 'thread.created') {
    const createdId = ThreadId.make(event.entityId)
    const rawSummary =
      typeof event.summary === 'object' && event.summary !== null && !Array.isArray(event.summary)
        ? (event.summary as Record<string, unknown>)
        : null
    const title = typeof rawSummary?.title === 'string' && rawSummary.title.trim().length > 0
      ? rawSummary.title.trim()
      : null
    upsertThread(queryClient, {
      id: createdId,
      title,
      summary: null,
      status: 'open',
      version: event.version,
      updatedAt: event.createdAt,
    })
    return
  }

  if (event.type === 'thread.updated') {
    const renamed = typeof event.summary === 'object' && event.summary !== null && !Array.isArray(event.summary)
      ? (event.summary as Record<string, unknown>).title
      : null
    if (typeof renamed === 'string' && renamed.trim().length > 0) {
      applyRenamedThread(queryClient, ThreadId.make(event.entityId), renamed.trim(), event.version)
    }
    return
  }

  if (event.type === 'thread.closed') {
    applyClosedThread(queryClient, ThreadId.make(event.entityId), event.version, event.createdAt)
    return
  }

  if (event.type === 'thread.reopened') {
    applyReopenedThread(queryClient, ThreadId.make(event.entityId), event.version, event.createdAt)
    return
  }

  if (event.type === 'decision.created' || event.type === 'decision.execution_updated'
    || (event.type === 'decision.answered' && (summary.kind === 'profile_update' || summary.kind === 'orchestration_setup'))) {
    try {
      const decision = await Effect.runPromise(api.getDecision(DecisionId.make(event.entityId)))
      if (generation !== workspaceGeneration(queryClient)) return
      upsertDecision(queryClient, decision)
    } catch {
      if (generation !== workspaceGeneration(queryClient)) return
      void queryClient.invalidateQueries({ queryKey: queryKeys.decisions })
      void queryClient.invalidateQueries({ queryKey: queryKeys.decision(event.entityId) })
    }
    if (event.type === 'decision.answered' && summary.kind === 'orchestration_setup') {
      void queryClient.invalidateQueries({ queryKey: queryKeys.herdrStatus })
      void queryClient.invalidateQueries({ queryKey: queryKeys.orchestration })
    }
    return
  }

  if (event.type === 'decision.answered') {
    removeDecision(queryClient, event.entityId)
    void queryClient.invalidateQueries({ queryKey: queryKeys.decisions })
    if (summary.kind === 'app_enable' && summary.status === 'approved') {
      await refreshWorkspaceMeta(queryClient, api)
    }
    return
  }

  if (event.type === 'app.updated' || event.type.startsWith('app.')) {
    const rawSummary =
      typeof event.summary === 'object' && event.summary !== null && !Array.isArray(event.summary)
        ? (event.summary as Record<string, unknown>)
        : null
    const action = typeof rawSummary?.action === 'string' ? rawSummary.action : null
    const version = typeof rawSummary?.version === 'string' ? rawSummary.version : null
    const appId = typeof rawSummary?.appId === 'string' ? rawSummary.appId : event.entityId

    queryClient.setQueryData<Record<string, MiniAppUpdateNotice>>(
      queryKeys.miniAppUpdates,
      (prev = {}) => ({
        ...prev,
        [appId]: {
          appId,
          seq: event.seq,
          action,
          version,
          updatedAt: event.createdAt,
        },
      }),
    )

    if (
      action === 'enabled'
      || action === 'rolled_back'
      || action === 'refreshed'
      || action === 'refresh_failed'
    ) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.miniAppUi(appId) })
    }
    await refreshWorkspaceMeta(queryClient, api)
    return
  }

  if (event.type === 'proactive.changed') {
    if (event.entityId === 'fact_candidates') {
      invalidateFactCandidates(queryClient)
    } else if (event.entityId === 'todos' || event.entityId === 'focus' || event.entityId === 'facts') {
      void queryClient.invalidateQueries({ queryKey: queryKeys.proactiveState })
    } else {
      void queryClient.invalidateQueries({ queryKey: queryKeys.proactive })
    }
    return
  }

  if (event.type.startsWith('connectors.')) {
    if (event.type === 'connectors.synced' || event.type === 'connectors.config_updated') {
      void queryClient.invalidateQueries({ queryKey: queryKeys.proactiveFeeds })
    }
    void queryClient.invalidateQueries({ queryKey: queryKeys.coldIndex })
    void queryClient.invalidateQueries({ queryKey: queryKeys.v2Connectors })
    void queryClient.invalidateQueries({ queryKey: queryKeys.v2Sensors })
    void queryClient.invalidateQueries({ queryKey: queryKeys.composioStatus })
    return
  }

  if (event.type === 'schedule.updated') {
    void queryClient.invalidateQueries({ queryKey: queryKeys.schedules })
    return
  }
}
