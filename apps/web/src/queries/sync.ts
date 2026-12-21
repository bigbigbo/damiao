import {
  DecisionId,
  ThreadId,
  type AgentEvent,
  type Bootstrap,
  type BrainModelConfig,
  type BrainModelSettings,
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
import { Effect, Option, Schema } from 'effect'
import type { ApiClient } from '../services/api.js'
import {
  extractReplyReadReceipts,
  parseBrainModelUpdatedEvent,
  parseEventSummary,
  parseReadReceiptEvent,
} from '../services/payloads.js'
import type { BrainDeltaFrame } from '../services/sse.js'
import {
  queryKeys,
  type MiniAppUpdateNotice,
  type StreamingActivityStep,
  type StreamingDraft,
  type WorkspaceMetaSnapshot,
} from './keys.js'

function upsertMessagesChronological(
  existing: ReadonlyArray<Message>,
  incoming: ReadonlyArray<Message>,
): ReadonlyArray<Message> {
  const byId = new Map<string, Message>()
  for (const message of existing) byId.set(message.id, message)
  for (const message of incoming) byId.set(message.id, message)
  return [...byId.values()].sort((a, b) => a.seq - b.seq)
}

export function flattenTimelinePages(
  pages: ReadonlyArray<Pick<MessagePage, 'messages'>>,
): ReadonlyArray<Message> {
  const ordered = [...pages].reverse().flatMap((page) => page.messages)
  const seen = new Set<string>()
  const unique: Message[] = []
  for (const message of ordered) {
    if (seen.has(message.id)) continue
    seen.add(message.id)
    unique.push(message)
  }
  return unique.sort((a, b) => a.seq - b.seq)
}

function choosePreferredReceipt(
  existing: MessageReadReceipt | undefined,
  incoming: MessageReadReceipt,
): MessageReadReceipt {
  if (!existing) return incoming
  if (incoming.mode === 'acknowledged') return incoming
  if (existing.mode === 'acknowledged' && !incoming.note) return existing
  if (incoming.note && !existing.note) return incoming
  return incoming.readAt >= existing.readAt ? incoming : existing
}

export function mergeReadReceiptRecords(
  base: Record<string, MessageReadReceipt>,
  incoming: ReadonlyArray<MessageReadReceipt>,
): Record<string, MessageReadReceipt> {
  if (incoming.length === 0) return base
  const next: Record<string, MessageReadReceipt> = { ...base }
  for (const receipt of incoming) {
    next[receipt.messageId] = choosePreferredReceipt(next[receipt.messageId], receipt)
  }
  return next
}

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

function sortThreadsByUpdatedAt(threads: ReadonlyArray<Thread>): ReadonlyArray<Thread> {
  return threads.filter((thread) => thread.status === 'open').sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
  )
}

function sortArchivedThreadsByUpdatedAt(threads: ReadonlyArray<Thread>): ReadonlyArray<Thread> {
  return threads.filter((thread) => thread.status === 'closed').sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
  )
}

export function filterArchivedThreads(threads: readonly Thread[], open: readonly Thread[] = []): readonly Thread[] {
  const openVersions = new Map(open.map(({ id, version }) => [id, version]))
  return threads.filter(({ id, status, version }) => status === 'closed' && version > (openVersions.get(id) ?? -1))
}

function applyOpenThreadSnapshot(queryClient: QueryClient, threads: readonly Thread[]) {
  const open = sortThreadsByUpdatedAt(threads)
  queryClient.setQueryData<readonly Thread[]>(queryKeys.threads, open)
  queryClient.setQueryData<readonly Thread[]>(queryKeys.archivedThreads, (prev) => prev && filterArchivedThreads(prev, open))
}

export function upsertThread(queryClient: QueryClient, thread: Thread): void {
  queryClient.setQueryData<ReadonlyArray<Thread>>(queryKeys.threads, (prev = []) => {
    if (prev.some((item) => item.id === thread.id && item.version >= thread.version)) return prev
    const filtered = prev.filter((item) => item.id !== thread.id)
    return sortThreadsByUpdatedAt([...filtered, thread])
  })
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
    if (!prev || !latest || latest.thread.version > version) return prev
    return { ...prev, pages: [{ ...latest, thread: { ...latest.thread, title, version } }, ...older] }
  })
}

export function getCachedThread(queryClient: QueryClient, id: ThreadId): Thread | undefined {
  const open = queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.threads)?.find((item) => item.id === id)
  const archived = queryClient.getQueryData<ReadonlyArray<Thread>>(queryKeys.archivedThreads)?.find((item) => item.id === id)
  const detail = queryClient.getQueryData<InfiniteData<ThreadPage>>(queryKeys.thread(id))?.pages[0]?.thread
  return [open, archived, detail].reduce<Thread | undefined>(
    (latest, thread) => thread && (!latest || thread.version > latest.version) ? thread : latest, undefined,
  )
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
  // An HTTP response can arrive after a newer SSE transition (and vice versa).
  if (cached && cached.version > version && cached.status !== status) return
  const thread = cached && cached.version > version ? cached
    : committed ?? (cached && { ...cached, status, version, updatedAt })
  const detailKey = queryKeys.thread(id)
  const openKey = queryKeys.threads
  const archivedKey = queryKeys.archivedThreads
  const from = status === 'open' ? archivedKey : openKey
  const to = status === 'open' ? openKey : archivedKey

  for (const queryKey of [from, to, detailKey]) void queryClient.cancelQueries({ queryKey })
  queryClient.setQueryData<ReadonlyArray<Thread>>(from, (prev) => prev?.filter((item) => item.id !== id))
  if (thread) {
    const sort = status === 'open' ? sortThreadsByUpdatedAt : sortArchivedThreadsByUpdatedAt
    queryClient.setQueryData<ReadonlyArray<Thread>>(to, (prev = []) =>
      sort([...prev.filter((item) => item.id !== id), thread]),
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
  const meta: WorkspaceMetaSnapshot = {
    cursorSeq: snapshot.cursorSeq,
    lastSeen: snapshot.lastSeen,
    brief: snapshot.brief,
    enabledMiniApps: snapshot.enabledMiniApps,
    effectiveBrainModel: snapshot.effectiveBrainModel ?? null,
    activeBrainMessages: snapshot.activeBrainMessages,
  }

  queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, meta)
  queryClient.setQueryData<InfiniteData<MessagePage, EventSeq | undefined>>(queryKeys.timeline, {
    pages: [{ messages: snapshot.messages, nextBefore: snapshot.nextBefore }],
    pageParams: [undefined],
  })
  queryClient.setQueryData<ReadonlyArray<Decision>>(queryKeys.decisions, snapshot.pendingDecisions)
  queryClient.setQueryData<Record<string, StreamingDraft>>(queryKeys.streaming, {})

  const fallbackReceipts = extractReplyReadReceipts(snapshot.messages)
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
  void queryClient.invalidateQueries({ queryKey: queryKeys.liveActivity })
  void queryClient.invalidateQueries({ queryKey: queryKeys.schedules })
}

export function markPendingBrainMessage(
  queryClient: QueryClient,
  message: Pick<Message, 'id' | 'role' | 'seq'>,
): void {
  if (message.role !== 'user') return
  queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, (prev) => {
    if (!prev?.activeBrainMessages || message.seq <= prev.cursorSeq) return prev
    if (prev.activeBrainMessages.includes(message.id)) return prev
    return {
      ...prev,
      activeBrainMessages: [...prev.activeBrainMessages, message.id],
    }
  })
}

export function appendMainMessage(queryClient: QueryClient, message: Message): void {
  upsertReadReceipts(queryClient, extractReplyReadReceipts([message]))
  queryClient.setQueryData<InfiniteData<MessagePage, EventSeq | undefined>>(
    queryKeys.timeline,
    (prev) => {
      if (!prev || prev.pages.length === 0) {
        return {
          pages: [{ messages: [message], nextBefore: null }],
          pageParams: [undefined],
        }
      }
      const [latestPage, ...olderPages] = prev.pages
      const alreadyInOlder = olderPages.some((page) =>
        page.messages.some((existing) => existing.id === message.id),
      )
      if (alreadyInOlder) return prev
      const nextLatest: MessagePage = {
        ...latestPage!,
        messages: upsertMessagesChronological(latestPage!.messages, [message]),
      }
      return { ...prev, pages: [nextLatest, ...olderPages] }
    },
  )
}

export function mergeLatestTimelinePage(queryClient: QueryClient, page: MessagePage): void {
  upsertReadReceipts(queryClient, extractReplyReadReceipts(page.messages))
  queryClient.setQueryData<InfiniteData<MessagePage, EventSeq | undefined>>(
    queryKeys.timeline,
    (prev) => {
      if (!prev || prev.pages.length === 0) {
        return { pages: [page], pageParams: [undefined] }
      }
      const [latestPage, ...olderPages] = prev.pages
      const olderIds = new Set(olderPages.flatMap((entry) => entry.messages.map((m) => m.id)))
      const freshMessages = page.messages.filter((message) => !olderIds.has(message.id))
      const mergedMessages = upsertMessagesChronological(latestPage!.messages, freshMessages)
      const nextLatest: MessagePage = {
        messages: mergedMessages,
        nextBefore: olderPages.length > 0 ? latestPage!.nextBefore : page.nextBefore,
      }
      return { ...prev, pages: [nextLatest, ...olderPages] }
    },
  )
}

export function appendThreadMessage(
  queryClient: QueryClient,
  threadId: ThreadId,
  message: Message,
  threadVersion: number | null,
): void {
  upsertReadReceipts(queryClient, extractReplyReadReceipts([message]))
  const derivedTitle =
    message.role === 'user'
      ? message.content.trim().split('\n')[0]?.trim().slice(0, 48) || null
      : null
  queryClient.setQueryData<ReadonlyArray<Thread>>(queryKeys.threads, (prev) => {
    if (!prev) return prev
    const existing = prev.find((item) => item.id === threadId)
    if (!existing) return prev
    const nextThread: Thread = {
      ...existing,
      title: existing.title ?? derivedTitle,
      version: threadVersion !== null ? Math.max(existing.version, threadVersion) : existing.version,
      updatedAt: message.createdAt,
    }
    return sortThreadsByUpdatedAt([...prev.filter((item) => item.id !== threadId), nextThread])
  })
  queryClient.setQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(
    queryKeys.thread(threadId),
    (prev) => {
      if (!prev || prev.pages.length === 0) return prev
      const [latestPage, ...olderPages] = prev.pages
      const nextThread = {
        ...latestPage!.thread,
        title: latestPage!.thread.title ?? derivedTitle,
        version: threadVersion !== null ? Math.max(latestPage!.thread.version, threadVersion) : latestPage!.thread.version,
        updatedAt: message.createdAt,
      }
      const nextLatest: ThreadPage = {
        ...latestPage!,
        thread: nextThread,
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
  const derivedReceipts = extractReplyReadReceipts(page.messages)
  upsertReadReceipts(queryClient, [...derivedReceipts, ...(page.readReceipts ?? [])])
  queryClient.setQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(
    queryKeys.thread(threadId),
    (prev) => {
      if (!prev || prev.pages.length === 0) {
        return { pages: [page], pageParams: [undefined] }
      }
      const [latestPage, ...olderPages] = prev.pages
      const olderIds = new Set(olderPages.flatMap((entry) => entry.messages.map((m) => m.id)))
      const freshMessages = page.messages.filter((message) => !olderIds.has(message.id))
      const nextLatest: ThreadPage = {
        ...latestPage!,
        thread: latestPage!.thread.version > page.thread.version ? latestPage!.thread : page.thread,
        messages: upsertMessagesChronological(latestPage!.messages, freshMessages),
        nextBefore: olderPages.length > 0 ? latestPage!.nextBefore : page.nextBefore,
        ...(page.readReceipts ? { readReceipts: page.readReceipts } : {}),
      }
      return { ...prev, pages: [nextLatest, ...olderPages] }
    },
  )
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
  queryClient.setQueryData<ReadonlyArray<Decision>>(queryKeys.decisions, (prev = []) => {
    const filtered = prev.filter((item) => item.id !== decision.id)
    if (decision.status !== 'pending') return filtered
    return [...filtered, decision].sort((a, b) =>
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
  try {
    const snapshot = await Effect.runPromise(api.bootstrap({ limit: 1 }, signal))
    const previous = queryClient.getQueryData<WorkspaceMetaSnapshot>(queryKeys.meta)
    const activity = snapshot.activeBrainMessages
    if (activity && (!previous || previous.cursorSeq <= snapshot.cursorSeq)) {
      queryClient.setQueryData<Record<string, StreamingDraft>>(queryKeys.streaming, (drafts) =>
        drafts && Object.fromEntries(Object.entries(drafts).filter(([id]) => activity.some((active) => active === id))),
      )
    }
    queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, (prev) => ({
      cursorSeq: prev && prev.cursorSeq > snapshot.cursorSeq ? prev.cursorSeq : snapshot.cursorSeq,
      lastSeen: snapshot.lastSeen,
      brief: prev ? prev.brief.filter((item) => item.latest.seq > snapshot.lastSeen.userLastSeenSeq) : snapshot.brief,
      enabledMiniApps: snapshot.enabledMiniApps,
      effectiveBrainModel: snapshot.effectiveBrainModel ?? prev?.effectiveBrainModel ?? null,
      activeBrainMessages: prev && prev.cursorSeq > snapshot.cursorSeq
        ? prev.activeBrainMessages
        : snapshot.activeBrainMessages,
    }))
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
  const hasPayload =
    Boolean(delta.text)
    || Boolean(delta.thinkingDelta)
    || delta.phase !== undefined
    || delta.step !== undefined
  if (!hasPayload) return

  queryClient.setQueryData<Record<string, StreamingDraft>>(queryKeys.streaming, (prev = {}) => {
    const current = prev[delta.messageId]
    const nextContent = `${current?.content ?? ''}${delta.text}`
    const nextThinkingRaw = delta.thinkingDelta
      ? `${current?.thinking ?? ''}${delta.thinkingDelta}`
      : current?.thinking
    const nextThinking = nextThinkingRaw && nextThinkingRaw.length > 1_600
      ? nextThinkingRaw.slice(-1_600)
      : nextThinkingRaw
    const nextPhase = delta.phase ?? current?.phase
    let nextSteps: ReadonlyArray<StreamingActivityStep> | undefined = current?.steps
    if (delta.step) {
      const existingSteps = current?.steps ? [...current.steps] : []
      const idx = existingSteps.findIndex((item) => item.id === delta.step!.id)
      if (idx >= 0) {
        existingSteps[idx] = delta.step
      } else {
        existingSteps.push(delta.step)
      }
      nextSteps = existingSteps.slice(-40)
    }

    const updatedDraft: StreamingDraft = {
      id: delta.messageId,
      threadId: delta.threadId,
      content: nextContent,
      ...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
      ...(nextPhase !== undefined ? { phase: nextPhase } : {}),
      ...(nextSteps !== undefined ? { steps: nextSteps } : {}),
      updatedAt: new Date().toISOString(),
    }

    return {
      ...prev,
      [delta.messageId]: updatedDraft,
    }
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
  if (shouldInvalidateLiveActivity(event.type)) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.liveActivity })
  }
  const summary = parseEventSummary(event)
  const completedMessageId = event.type === 'message.read' || event.type === 'brain.failed'
    ? event.entityId
    : event.type === 'message.created' ? summary.replyToMessageId : null
  queryClient.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, (prev) => {
    if (!prev || event.seq <= prev.cursorSeq) return prev
    let activeBrainMessages = prev.activeBrainMessages
    if (completedMessageId) {
      activeBrainMessages = activeBrainMessages?.filter((id) => id !== completedMessageId)
    } else if (event.type === 'message.created' && summary.role === 'user'
      && activeBrainMessages && !activeBrainMessages.includes(event.entityId)) {
      activeBrainMessages = [...activeBrainMessages, event.entityId]
    }
    return {
      ...prev,
      cursorSeq: prev.cursorSeq > event.seq ? prev.cursorSeq : event.seq,
      activeBrainMessages,
    }
  })

  if (completedMessageId) {
    queryClient.setQueryData<Record<string, StreamingDraft>>(queryKeys.streaming, (prev) => {
      if (!prev?.[completedMessageId]) return prev
      const next = { ...prev }
      delete next[completedMessageId]
      return next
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
    queryClient.setQueryData<Record<string, string>>(queryKeys.brainFailures, (prev = {}) => ({
      ...prev,
      [event.entityId]: rawReason,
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
    if (!parsed.effectiveBrainModel) {
      await refreshWorkspaceMeta(queryClient, api)
    }
    return
  }

  if (event.type === 'message.created') {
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
          mergeLatestTimelinePage(queryClient, latestPage)
        } catch {
          void queryClient.invalidateQueries({ queryKey: queryKeys.timeline })
        }
      }
    } else {
      const threadId = summary.threadId
      queryClient.setQueryData<ReadonlyArray<Thread>>(queryKeys.threads, (prev) => {
        if (!prev) return prev
        const existing = prev.find((item) => item.id === threadId)
        if (!existing) return prev
        const nextThread: Thread = {
          ...existing,
          title: existing.title ?? summary.threadTitle ?? null,
          version: summary.threadVersion !== null ? Math.max(existing.version, summary.threadVersion) : existing.version,
          updatedAt: event.createdAt,
        }
        return sortThreadsByUpdatedAt([...prev.filter((item) => item.id !== threadId), nextThread])
      })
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
                  thread: {
                    ...first!.thread,
                    title: first!.thread.title ?? summary.threadTitle ?? null,
                    version: Math.max(first!.thread.version, summary.threadVersion!),
                  },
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
          mergeLatestThreadPage(queryClient, threadId, latestThreadPage)
        } catch {
          void queryClient.invalidateQueries({ queryKey: queryKeys.thread(threadId) })
        }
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

  if (event.type === 'decision.created') {
    try {
      const decision = await Effect.runPromise(api.getDecision(DecisionId.make(event.entityId)))
      upsertDecision(queryClient, decision)
    } catch {
      void queryClient.invalidateQueries({ queryKey: queryKeys.decisions })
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
    if (event.entityId === 'todos' || event.entityId === 'focus' || event.entityId === 'facts') {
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
