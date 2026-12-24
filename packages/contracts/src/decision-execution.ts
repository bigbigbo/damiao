import { Schema } from 'effect'
import { AssistantName, ClientRequestId, DecisionId, MessageId, NonBlank, Timestamp, Version } from './ids.js'
import { maxOrchestrationChars } from './herdr.js'

export const OnboardingDecisionKind = Schema.Literals(['profile_update', 'orchestration_setup'])
export type OnboardingDecisionKind = typeof OnboardingDecisionKind.Type
export const DecisionExecutionStepKey = Schema.Literals(['soul', 'user_md', 'orchestration_md', 'herdr_skill'])
export type DecisionExecutionStepKey = typeof DecisionExecutionStepKey.Type
export const DecisionExecutionStepSummary = Schema.Struct({
  stepKey: DecisionExecutionStepKey,
  label: NonBlank,
  status: Schema.Literals(['pending', 'applied', 'failed_io', 'failed_conflict']),
  error: Schema.NullOr(Schema.String),
  appliedAt: Schema.NullOr(Timestamp),
})
export type DecisionExecutionStepSummary = typeof DecisionExecutionStepSummary.Type
export const DecisionExecutionView = Schema.Struct({
  executionVersion: Version,
  phase: Schema.Literals(['applying', 'partially_failed', 'completed', 'resolved_manual']),
  steps: Schema.Array(DecisionExecutionStepSummary),
  lastError: Schema.NullOr(Schema.String),
  updatedAt: Timestamp,
})
export type DecisionExecutionView = typeof DecisionExecutionView.Type

export const RetryDecisionExecutionInput = Schema.Struct({
  clientRequestId: ClientRequestId,
  expectedExecutionVersion: Version,
  resolution: Schema.Literals(['resume_remaining', 'accept_partial_and_close']),
})
export type RetryDecisionExecutionInput = typeof RetryDecisionExecutionInput.Type
export const DecisionExecutionOutcome = Schema.Literals(['completed', 'partial_manual_close'])
export type DecisionExecutionOutcome = typeof DecisionExecutionOutcome.Type

const singleLine = (max: number) => NonBlank.check(
  Schema.isMaxLength(max), Schema.isPattern(/^[^\p{Cc}\u2028\u2029]+(?![\s\S])/u),
)
export const ProfileUpdateAnswer = Schema.Struct({
  assistantName: AssistantName,
  personality: NonBlank.check(Schema.isMaxLength(4000)),
  userPreferredName: Schema.NullOr(singleLine(40)),
  userPreferenceBullets: Schema.Array(singleLine(160)).check(Schema.isMaxLength(12)),
})
export type ProfileUpdateAnswer = typeof ProfileUpdateAnswer.Type
export const OrchestrationSetupAnswer = Schema.Struct({ enableHerdr: Schema.Boolean })
export type OrchestrationSetupAnswer = typeof OrchestrationSetupAnswer.Type

export const SupersedeOnboardingProposal = Schema.Struct({
  supersedesDecisionId: DecisionId,
  expectedDecisionVersion: Version,
})
export type SupersedeOnboardingProposal = typeof SupersedeOnboardingProposal.Type
const supersedes = Schema.optionalKey(SupersedeOnboardingProposal)
export const ProfileProposalDraft = ProfileUpdateAnswer.mapFields((fields) => ({ ...fields, supersedes }))
export const OrchestrationProposalDraft = Schema.Struct({
  content: NonBlank.check(Schema.isMaxLength(maxOrchestrationChars)),
  enableHerdr: Schema.Boolean,
  supersedes,
})
export type OrchestrationProposalDraft = typeof OrchestrationProposalDraft.Type
const revision = Schema.String.check(Schema.isPattern(/^(?:missing|[a-f0-9]{64})$/))
const card = { cardMessageId: MessageId, sourceMessageId: MessageId }
export const ProfileUpdateProposal = Schema.Struct({
  ...card,
  draft: ProfileUpdateAnswer,
  baseline: Schema.Struct({ soul: revision, userMd: revision }),
  preview: Schema.Struct({
    soulBefore: Schema.String, soulAfter: Schema.String,
    userManagedBefore: Schema.String, userManagedAfter: Schema.String,
  }),
})
export type ProfileUpdateProposal = typeof ProfileUpdateProposal.Type
export const OrchestrationSetupProposal = Schema.Struct({
  ...card,
  content: OrchestrationProposalDraft.fields.content,
  enableHerdr: Schema.Boolean,
  baseline: Schema.Struct({ orchestration: revision, skills: revision, skillEnabled: Schema.NullOr(Schema.Boolean) }),
  herdrState: Schema.Literals(['ready', 'stopped', 'incompatible', 'absent']),
  codingClis: Schema.Array(Schema.Struct({
    id: NonBlank, name: NonBlank, installed: Schema.Boolean,
    authStatus: Schema.Literals(['ready', 'needs_login', 'unknown']),
  })),
})
export type OrchestrationSetupProposal = typeof OrchestrationSetupProposal.Type
