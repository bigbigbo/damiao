import type { CapabilitySuggestionRef, MessageId, OnboardingBootstrapSummary } from '@damiao/contracts'

export function visibleCapabilitySuggestion(
  summary: OnboardingBootstrapSummary | null,
  hidden: ReadonlySet<MessageId>,
  messageId: MessageId,
  suggestion?: CapabilitySuggestionRef,
) {
  return summary?.capabilitySuggestionsEnabled && suggestion && !hidden.has(messageId)
    && !summary.declinedCapabilities.includes(suggestion.category) ? suggestion : undefined
}
