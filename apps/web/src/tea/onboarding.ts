import {
  InlineWidgetRef, type ActionReceiptView, type BrainDeltaFrame, type Decision, type EventSeq,
  type Message, type MessageId, type OnboardingBootstrapSummary,
} from '@damiao/contracts'
import { Schema } from 'effect'

export interface IcebreakerSlot {
  readonly claimId: MessageId
  readonly version: number
  readonly text: string
  readonly phase: 'generating' | 'promoting'
}

export type ReceiptNavigation = 'focus' | 'schedules'
export const receiptNavigation = (kind: ActionReceiptView['actionKind']): ReceiptNavigation =>
  kind === 'schedule_created' ? 'schedules' : 'focus'

export interface OnboardingState {
  readonly workspaceGeneration: number
  readonly bootstrapCursorSeq: number
  readonly summary: OnboardingBootstrapSummary | null
  readonly capabilitySuggestionsSuspended: boolean
  readonly icebreakerSlot: IcebreakerSlot | null
  readonly earlyDeltaBuffer: readonly BrainDeltaFrame[]
  readonly f5WaitingClaims: ReadonlySet<MessageId>
  readonly settledClaims: ReadonlySet<MessageId>
  readonly actionReceipts: Readonly<Record<string, ActionReceiptView>>
  readonly navigationHighlights: Readonly<Partial<Record<ReceiptNavigation, EventSeq>>>
  readonly highlightedTurns: ReadonlySet<string>
}

export function emptyOnboarding(workspaceGeneration = 0, bootstrapCursorSeq = 0): OnboardingState {
  return {
    workspaceGeneration, bootstrapCursorSeq, summary: null, capabilitySuggestionsSuspended: false,
    icebreakerSlot: null, earlyDeltaBuffer: [],
    f5WaitingClaims: new Set(), settledClaims: new Set(), actionReceipts: {}, navigationHighlights: {}, highlightedTurns: new Set(),
  }
}

function addClaim(claims: ReadonlySet<MessageId>, claim: MessageId | null) {
  return !claim || claims.has(claim) ? claims : new Set([...claims, claim])
}

export function projectOnboardingSummary(
  state: OnboardingState, summary: OnboardingBootstrapSummary, source: 'snapshot' | 'event' | 'response',
  oldestLiveMessageSeq?: EventSeq,
): OnboardingState {
  const previous = state.summary
  const enabled = summary.capabilitySuggestionsEnabled
  const nextState = state.capabilitySuggestionsSuspended && source === 'snapshot' && enabled !== undefined
    ? { ...state, capabilitySuggestionsSuspended: false } : state
  if (previous && previous.stateVersion > summary.stateVersion) {
    return source === 'snapshot' && enabled !== undefined && previous.capabilitySuggestionsEnabled !== enabled
      ? { ...nextState, summary: { ...previous, capabilitySuggestionsEnabled: enabled } } : nextState
  }
  const { status, claimId, stateVersion } = summary
  const { preview: _preview, ...withoutPreview } = previous ?? {}
  const refreshPreview = source === 'event' && (status === 'pending' || status === 'icebreaker_failed')
    && (status !== previous?.status || (summary.error?.code === 'target_changed' && stateVersion !== previous.stateVersion))
  const next = { ...nextState, summary: { ...(refreshPreview ? withoutPreview : previous), ...summary } }
  const slot = state.icebreakerSlot?.claimId === claimId ? state.icebreakerSlot : null
  if (status === 'icebreaker_generating' && claimId && !state.settledClaims.has(claimId)) {
    const early = state.earlyDeltaBuffer.filter((delta) =>
      delta.messageId === claimId && delta.onboardingStateVersion === stateVersion)
    const waiting = state.f5WaitingClaims.has(claimId) || (source === 'snapshot' && !slot)
    return {
      ...next, earlyDeltaBuffer: [],
      f5WaitingClaims: waiting ? addClaim(state.f5WaitingClaims, claimId) : state.f5WaitingClaims,
      icebreakerSlot: { claimId, version: stateVersion,
        text: waiting ? '' : (slot?.text ?? '') + early.map(({ text }) => text).join(''), phase: 'generating' },
    }
  }
  const { messageSeq } = summary
  const sent = (status === 'icebreaker_sent' || status === 'completed') && claimId && messageSeq !== null
  const inHistory = sent && source === 'snapshot' && !slot
    && oldestLiveMessageSeq !== undefined && messageSeq < oldestLiveMessageSeq
  const promote = sent && !inHistory && !state.settledClaims.has(claimId)
  const settled = inHistory ? claimId
    : status === 'icebreaker_failed' || status === 'skipped' ? (claimId ?? slot?.claimId ?? null) : null
  return {
    ...next, earlyDeltaBuffer: [],
    settledClaims: addClaim(state.settledClaims, settled),
    icebreakerSlot: promote ? { claimId, version: stateVersion, text: slot?.text ?? '', phase: 'promoting' } : null,
  }
}

export function projectIcebreakerDelta(state: OnboardingState, delta: BrainDeltaFrame): OnboardingState {
  const version = delta.onboardingStateVersion
  const claim = delta.messageId
  if (delta.purpose !== 'onboarding_icebreaker' || delta.threadId !== null || !delta.text || version === undefined
    || version < (state.summary?.stateVersion ?? 0) || state.settledClaims.has(claim) || state.f5WaitingClaims.has(claim)) return state
  const slot = state.icebreakerSlot
  if (slot?.claimId === claim && slot.version === version && slot.phase === 'generating') {
    return { ...state, icebreakerSlot: { ...slot, text: slot.text + delta.text } }
  }
  if (version <= (state.summary?.stateVersion ?? 0)) return state
  if (state.earlyDeltaBuffer.length < 32) return { ...state, earlyDeltaBuffer: [...state.earlyDeltaBuffer, delta] }
  return {
    ...state, f5WaitingClaims: addClaim(state.f5WaitingClaims, claim),
    earlyDeltaBuffer: state.earlyDeltaBuffer.filter(({ messageId }) => messageId !== claim),
  }
}

export function settleIcebreakerIfCached(state: OnboardingState, messages: readonly Message[]): OnboardingState {
  const claim = state.icebreakerSlot?.claimId ?? state.summary?.messageId
  if (!claim || !messages.some(({ id }) => id === claim) || state.settledClaims.has(claim)) return state
  return { ...state, icebreakerSlot: null, settledClaims: addClaim(state.settledClaims, claim) }
}

export function projectActionReceipts(state: OnboardingState, receipts: readonly ActionReceiptView[], live = false): OnboardingState {
  if (!receipts.length) return state
  const actionReceipts = { ...state.actionReceipts }
  const highlights = { ...state.navigationHighlights }
  const highlightedTurns = new Set(state.highlightedTurns)
  for (const receipt of receipts) {
    actionReceipts[receipt.id] = receipt
    if (!live || receipt.seq <= state.bootstrapCursorSeq) continue
    const destination = receiptNavigation(receipt.actionKind)
    const key = `${receipt.originMessageId}:${destination}`
    if (highlightedTurns.has(key)) continue
    highlightedTurns.add(key)
    highlights[destination] = receipt.seq
  }
  return { ...state, actionReceipts, navigationHighlights: highlights, highlightedTurns }
}

const decodeRef = Schema.decodeUnknownOption(InlineWidgetRef)
export const onboardingWidgets = (message: Message) => message.role !== 'assistant' ? []
  : message.refs.flatMap((ref) => {
    const result = decodeRef(ref)
    return result._tag === 'Some' ? [result.value] : []
  })

export function actionReceiptHosts(messages: readonly Message[], decisions: readonly Decision[], receipts: readonly ActionReceiptView[]) {
  const rows = new Set(messages.map(({ id }) => id))
  const hosts = new Map<string, string>()
  for (const message of messages) if (message.role === 'assistant') {
    for (const ref of message.refs) if (ref && typeof ref === 'object' && 'kind' in ref
      && ref.kind === 'reply_to' && 'messageId' in ref && typeof ref.messageId === 'string') {
      if (!hosts.has(ref.messageId)) hosts.set(ref.messageId, message.id)
    }
  }
  for (const decision of decisions) {
    const proposal = decision.proposal
    if (!proposal || typeof proposal !== 'object' || !('sourceMessageId' in proposal)
      || typeof proposal.sourceMessageId !== 'string' || hosts.has(proposal.sourceMessageId)) continue
    if ('cardMessageId' in proposal && typeof proposal.cardMessageId === 'string' && rows.has(proposal.cardMessageId as MessageId)) {
      hosts.set(proposal.sourceMessageId, proposal.cardMessageId)
    } else if (!('cardMessageId' in proposal)) hosts.set(proposal.sourceMessageId, decision.id)
  }
  const result = new Map<string, ActionReceiptView[]>()
  for (const receipt of [...new Map(receipts.map((item) => [item.id, item])).values()].sort((a, b) => a.seq - b.seq)) {
    const key = hosts.get(receipt.originMessageId) ?? (rows.has(receipt.originMessageId) ? receipt.originMessageId : null)
    if (key) result.set(key, [...(result.get(key) ?? []), receipt])
  }
  return result
}

export function showOnboardingRail(summary: OnboardingBootstrapSummary | null, hasInput: boolean) {
  if (!summary || hasInput || summary.status === 'completed' || summary.status === 'completed_legacy') return false
  const { brainConnected, personaConfigured, orchestrationConfigured, railDismissed } = summary.railSteps
  return !railDismissed && summary.mainTurnCount < 5 && !(brainConnected && personaConfigured && orchestrationConfigured)
}

export const prefillDraft = (draft: string, prompt: string, choice: 'replace' | 'append' | 'keep') =>
  choice === 'keep' ? draft : choice === 'append' && draft.trim() ? `${draft.trimEnd()}\n${prompt}` : prompt
