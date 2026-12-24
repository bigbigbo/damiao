import { brainPacingNudgePrompt, brainPersonaPrompt, brainSystemPrompt, brainUserPrompt } from './brain.js'
import {
  conversationHistoryPrompt, deliveredMessagePrompt, sideChatSeedPrompt, situationContextPrompt, standingContextPrompt,
} from './brain-context.js'
import {
  herdrCoordinatorSystemPrompt, herdrCoordinatorUserPrompt, herdrFileEvidencePrompt, herdrTerminalEvidencePrompt,
  herdrWorkerFilePrompt, orchestrationDraftSystemPrompt, orchestrationDraftUserPrompt, parkedHerdrContextPrompt,
} from './brain-herdr.js'
import { memoryMetabolismSystemPrompt, memoryMetabolismUserPrompt } from './brain-memory.js'
import { agentPatrolSystemPrompt, agentPatrolUserPrompt } from './connectors.js'
import { proactiveBriefingPrompt, proactiveReviewPrompt, proactiveScreenPrompt } from './proactive.js'
import { scheduledQueryPrompt, scheduleTimeContextPrompt } from './schedules.js'
import { searchRerankSystemPrompt, searchRerankUserPrompt, searchRewriteSystemPrompt, searchRewriteUserPrompt } from './search.js'
import { modelConnectivityPrompt } from './model-connectivity.js'
import { onboardingIcebreakerSystemPrompt, onboardingIcebreakerUserPrompt } from './onboarding-icebreaker.js'
import { onboardingProposalInstructions, onboardingProposalToolPrompt } from './onboarding-proposals.js'
import { capabilityGapHintPrompt } from './capability-gap.js'

export * from './define.js'
export * from './brain.js'
export * from './brain-context.js'
export * from './brain-herdr.js'
export * from './brain-memory.js'
export * from './connectors.js'
export * from './proactive.js'
export * from './schedules.js'
export * from './search.js'
export * from './model-connectivity.js'
export * from './onboarding-icebreaker.js'
export * from './onboarding-proposals.js'
export * from './capability-gap.js'

export const PROMPT_REGISTRY = [
  brainSystemPrompt, brainPersonaPrompt, brainUserPrompt, brainPacingNudgePrompt, standingContextPrompt, sideChatSeedPrompt,
  conversationHistoryPrompt, deliveredMessagePrompt, situationContextPrompt,
  herdrCoordinatorSystemPrompt, herdrCoordinatorUserPrompt, herdrTerminalEvidencePrompt, herdrFileEvidencePrompt,
  parkedHerdrContextPrompt, herdrWorkerFilePrompt, orchestrationDraftSystemPrompt, orchestrationDraftUserPrompt,
  memoryMetabolismSystemPrompt, memoryMetabolismUserPrompt,
  proactiveScreenPrompt, proactiveBriefingPrompt, proactiveReviewPrompt,
  scheduledQueryPrompt, scheduleTimeContextPrompt,
  searchRewriteSystemPrompt, searchRewriteUserPrompt, searchRerankSystemPrompt, searchRerankUserPrompt,
  agentPatrolSystemPrompt, agentPatrolUserPrompt,
  modelConnectivityPrompt,
  onboardingIcebreakerSystemPrompt, onboardingIcebreakerUserPrompt,
  onboardingProposalInstructions, onboardingProposalToolPrompt,
  capabilityGapHintPrompt,
] as const
