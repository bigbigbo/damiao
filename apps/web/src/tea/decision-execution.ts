import type { ClientRequestId, Decision, RetryDecisionExecutionInput } from '@damiao/contracts'

export type ProposalAction = 'profile' | 'rules' | 'rules_and_skill' | 'reject' | RetryDecisionExecutionInput['resolution']
export type FrozenProposalRequests = Readonly<Record<string, ClientRequestId>>

export const latestDecision = (previous: Decision, incoming: Decision) =>
  previous.version > incoming.version || (previous.version === incoming.version
    && (previous.execution?.executionVersion ?? 0) > (incoming.execution?.executionVersion ?? 0)) ? previous : incoming

export function freezeProposalRequest(
  previous: FrozenProposalRequests, decision: Decision, action: ProposalAction, requestId: () => ClientRequestId,
) {
  const key = `${decision.id}:${decision.version}:${decision.execution?.executionVersion ?? 0}:${action}`
  const existing = previous[key]
  if (existing) return { clientRequestId: existing, requests: previous }
  const clientRequestId = requestId()
  return { clientRequestId, requests: { ...previous, [key]: clientRequestId } }
}

export function proposalPhase(decision: Decision) {
  const { answer } = decision
  if (answer && typeof answer === 'object' && 'outcome' in answer) {
    if (answer.outcome === 'partial_manual_close') return 'resolved_manual'
    if (answer.outcome === 'superseded') return 'superseded'
  }
  if (decision.execution) return decision.execution.phase
  return decision.status
}
