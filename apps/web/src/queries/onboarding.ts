import {
  ActionReceiptView, OnboardingUpdatedSummary, type ActionReceiptView as Receipt, type AgentEvent,
  type AuthorizedIcebreakerTarget, type Bootstrap, type BrainDeltaFrame, type EventSeq,
  type DeclinableCapability, type MessagePage, type OnboardingBootstrapSummary, type OnboardingModelPreviewQuery,
} from '@damiao/contracts'
import { useQuery, useQueryClient, type InfiniteData, type QueryClient } from '@tanstack/react-query'
import { Effect, Schema } from 'effect'
import type { ApiClient } from '../services/api.js'
import {
  emptyOnboarding, projectActionReceipts, projectIcebreakerDelta, projectOnboardingSummary, settleIcebreakerIfCached,
  type OnboardingState,
} from '../tea/onboarding.js'
import { queryKeys } from './keys.js'

const decodeSummary = Schema.decodeUnknownOption(OnboardingUpdatedSummary, { onExcessProperty: 'error' })
const decodeReceipt = Schema.decodeUnknownOption(ActionReceiptView, { onExcessProperty: 'error' })
const empty = emptyOnboarding()

const read = (client: QueryClient) => client.getQueryData<OnboardingState>(queryKeys.onboarding) ?? empty
const write = (client: QueryClient, reduce: (state: OnboardingState) => OnboardingState) =>
  client.setQueryData<OnboardingState>(queryKeys.onboarding, (current) => reduce(current ?? empty))
export const workspaceGeneration = (client: QueryClient) => read(client).workspaceGeneration

export function suspendCapabilitySuggestions(client: QueryClient) {
  write(client, (state) => state.summary?.capabilitySuggestionsEnabled && !state.capabilitySuggestionsSuspended
    ? { ...state, capabilitySuggestionsSuspended: true } : state)
}

export function resetOnboarding(client: QueryClient, snapshot?: Bootstrap) {
  const state = emptyOnboarding(workspaceGeneration(client) + 1, snapshot?.cursorSeq)
  const next = snapshot?.onboarding
    ? projectOnboardingSummary(state, snapshot.onboarding, 'snapshot', snapshot.messages[0]?.seq) : state
  write(client, () => settleIcebreakerIfCached(projectActionReceipts(next, snapshot?.actionReceipts ?? []), snapshot?.messages ?? []))
}

export function applyIcebreakerDelta(client: QueryClient, delta: BrainDeltaFrame) {
  write(client, (state) => projectIcebreakerDelta(state, delta))
}

export function applyActionReceipts(client: QueryClient, receipts: readonly Receipt[] | undefined) {
  if (receipts?.length) write(client, (state) => projectActionReceipts(state, receipts))
}

export function applyActionReceiptEvent(client: QueryClient, event: AgentEvent) {
  if (!event.summary || typeof event.summary !== 'object' || Array.isArray(event.summary)) return
  const result = decodeReceipt({ ...event.summary, seq: event.seq, createdAt: event.createdAt })
  if (result._tag === 'Some' && result.value.id === event.entityId) {
    write(client, (state) => projectActionReceipts(state, [result.value], true))
  }
}

export function applyOnboardingSummary(client: QueryClient, summary: OnboardingBootstrapSummary,
  source: Parameters<typeof projectOnboardingSummary>[2]) {
  const pages = client.getQueryData<InfiniteData<MessagePage, EventSeq | undefined>>(queryKeys.timeline)?.pages
  write(client, (state) => settleIcebreakerIfCached(
    projectOnboardingSummary(state, summary, source, pages?.[0]?.messages[0]?.seq),
    pages?.flatMap(({ messages }) => messages) ?? [],
  ))
}

export function applyOnboardingEvent(client: QueryClient, event: AgentEvent) {
  const decoded = decodeSummary(event.summary)
  if (decoded._tag !== 'Some' || decoded.value.stateVersion !== event.version) return false
  const summary = decoded.value
  if (summary.stateVersion < (read(client).summary?.stateVersion ?? 0)) return false
  applyOnboardingSummary(client, summary, 'event')
  return (summary.status === 'pending' || summary.status === 'icebreaker_failed') && !read(client).summary?.preview
}

export async function promoteIcebreaker(client: QueryClient, api: ApiClient, merge: (page: MessagePage) => void, signal?: AbortSignal) {
  const state = read(client)
  const { summary, icebreakerSlot, workspaceGeneration: generation } = state
  const messageSeq = summary?.messageSeq
  if (icebreakerSlot?.phase !== 'promoting' || messageSeq == null) return
  const claim = icebreakerSlot.claimId
  const stillCurrent = () => {
    const current = read(client)
    return !signal?.aborted && generation === current.workspaceGeneration
      && current.icebreakerSlot?.phase === 'promoting' && current.icebreakerSlot.claimId === claim
      && current.summary?.messageSeq === messageSeq
  }
  const matches = (page: MessagePage) => page.messages.find((message) => message.id === claim && message.seq === messageSeq)
  try {
    const latest = await Effect.runPromise(api.getMessages({ limit: 50 }, signal))
    if (!stillCurrent()) return
    if (matches(latest)) {
      merge(latest)
      write(client, (current) => settleIcebreakerIfCached(current, latest.messages))
      return
    }
    const anchored = await Effect.runPromise(api.getMessages({ aroundSeq: messageSeq }, signal))
    if (!stillCurrent() || !matches(anchored)) return
    // The greeting is now on a history page; do not graft a disjoint page onto the live head.
    write(client, (current) => settleIcebreakerIfCached(current, anchored.messages))
  } catch {
    // Retain the slot until the next catch-up or an authoritative summary.
  }
}

export function useOnboarding() {
  return useQuery({
    queryKey: queryKeys.onboarding, queryFn: async () => empty, enabled: false, gcTime: Infinity,
  }).data ?? empty
}

export function useOnboardingActions(api: ApiClient) {
  const client = useQueryClient()
  return {
    async decline(capability: DeclinableCapability, generation: number) {
      if (generation !== workspaceGeneration(client)) return
      const next = await Effect.runPromise(api.declineCapability({ capability }))
      if (generation === workspaceGeneration(client)) applyOnboardingSummary(client, next, 'response')
    },
    async execute(action: 'start' | 'retry' | 'skip' | 'dismiss', rendered = read(client)) {
      const { summary, workspaceGeneration: generation } = rendered
      if (generation !== workspaceGeneration(client)) return
      if (!summary) return
      const target = summary.preview?.authorizedTarget
      const request = action === 'dismiss' ? api.dismissOnboardingRail()
        : action === 'skip' ? api.skipIcebreaker({ expectedStateVersion: summary.stateVersion, claimId: summary.claimId })
          : target && summary.preview?.fetchBindable ? api.startIcebreaker({
            expectedStateVersion: summary.stateVersion, authorizedTarget: target,
          }, action === 'retry') : null
      if (!request) return
      try {
        const next = await Effect.runPromise(request)
        if (generation === workspaceGeneration(client)) applyOnboardingSummary(client, next, 'response')
      } catch (error) {
        if (generation !== workspaceGeneration(client)) return
        await refreshOnboardingPreview(client, api, generation).catch(() => {})
        if (generation === workspaceGeneration(client)) throw error
      }
    },
  }
}

export type WakeAfterConnection = {
  canWake: () => boolean
  reportError: (error: unknown) => void
  workspaceGeneration: number
}

export function useWakeAfterConnection(api: ApiClient) {
  const client = useQueryClient()
  return async (target: OnboardingModelPreviewQuery, consent: WakeAfterConnection, approved: AuthorizedIcebreakerTarget) => {
    const generation = consent.workspaceGeneration
    const current = () => generation === workspaceGeneration(client) && consent.canWake()
    if (!current()) return
    const status = await Effect.runPromise(api.onboardingStatus())
    if (!current()) return
    applyOnboardingSummary(client, status, 'snapshot')
    const live = status.preview.authorizedTarget
    if (status.status !== 'pending' || !live || !status.preview.fetchBindable) return
    if (live.provider !== target.provider || live.modelId !== target.modelId
      || live.targetOriginAndPath !== approved.targetOriginAndPath
      || JSON.stringify(live.disclosedPayload) !== JSON.stringify(approved.disclosedPayload)
      || approved.modelConfigRevision !== live.modelConfigRevision) {
      throw new Error('配置已保存，外发目标或摘要已变化，请查看最新摘要后再唤醒。')
    }
    const summary = await Effect.runPromise(api.startIcebreaker({ expectedStateVersion: status.stateVersion, authorizedTarget: live }))
    if (generation === workspaceGeneration(client)) applyOnboardingSummary(client, summary, 'response')
  }
}

export function useIcebreakerCandidate(api: ApiClient, target: OnboardingModelPreviewQuery | null, enabled: boolean) {
  return useQuery({
    queryKey: ['icebreakerCandidate', target], enabled: Boolean(target && enabled), retry: false,
    queryFn: ({ signal }) => Effect.runPromise(api.icebreakerPreview(target!, signal)),
  }).data
}

export function useRelayDisclosure(api: ApiClient, enabled: boolean) {
  return useQuery({
    queryKey: ['icebreakerRelayDisclosure'], enabled, retry: false,
    queryFn: ({ signal }) => Effect.runPromise(api.icebreakerRelayDisclosure(signal)),
  }).data
}

export async function refreshOnboardingPreview(client: QueryClient, api: ApiClient, generation: number) {
  if (generation !== workspaceGeneration(client)) return
  const summary = await Effect.runPromise(api.onboardingStatus())
  if (generation === workspaceGeneration(client)) applyOnboardingSummary(client, summary, 'snapshot')
}
