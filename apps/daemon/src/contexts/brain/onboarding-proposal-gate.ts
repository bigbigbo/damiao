import {
  OnboardingDecisionKind, OrchestrationProposalDraft, ProfileProposalDraft, ValidationError,
  type DomainError, type Message, type OrchestrationSetupProposal, type ProfileUpdateProposal,
} from '@damiao/contracts'
import { onboardingProposalInstructions, onboardingProposalToolPrompt } from '@damiao/prompts'
import { Context, Effect, Layer, Schema } from 'effect'
import { AgentHomeConfigLock } from '../../platform/agent-home-config-lock.js'
import { DaemonConfig } from '../../platform/config.js'
import { HerdrGateway } from '../../platform/herdr-gateway.js'
import { CodingCliProbe } from '../connectors/cli-probes.js'
import { Conversation } from '../conversation/domain.js'
import { CapabilitySettings } from './capabilities.js'
import type { BrainTool, InferenceError, PendingDecision, TurnProposal } from './domain.js'
import { makeOnboardingProposalFiles, normalizeProfileDraft } from './onboarding-proposal-files.js'

type Details<T> = Omit<T, 'cardMessageId' | 'sourceMessageId'>
const strict = { onExcessProperty: 'error' } as const
type CommitProposal = (toolName: string, content: string, proposal: Omit<TurnProposal, 'expiresAt'>) =>
  Effect.Effect<PendingDecision, DomainError | InferenceError>

function makeGate(
  conversation: Conversation['Service'], lock: AgentHomeConfigLock['Service'],
  files: ReturnType<typeof makeOnboardingProposalFiles>, herdr: HerdrGateway['Service'],
  codingClis: CodingCliProbe['Service'],
) {
  const enabled = process.env.DAMIAO_ONBOARDING_PROPOSALS !== '0'
  return {
    instructions: conversation.pendingDecisions().pipe(Effect.map((decisions) => onboardingProposalInstructions.render({
      pending: decisions.slice(-16).flatMap(({ kind, id, version, execution, threadId }) =>
        threadId === null && Schema.is(OnboardingDecisionKind)(kind) ? [{ kind, id, version, editable: !execution }] : []),
    }))),
    tools(message: Message, isAccepting: () => boolean, commit: CommitProposal): BrainTool[] {
      if (!enabled || message.threadId !== null || message.role !== 'user') return []
      const profileTool = 'propose_profile_update'
      const orchestrationTool = 'propose_orchestration_setup'
      const save = (toolName: string, kind: 'profile' | 'orchestration', proposal: Omit<TurnProposal, 'expiresAt'>) =>
        Effect.suspend(() => isAccepting()
          ? commit(toolName, onboardingProposalToolPrompt.render({ kind, usage: 'message' }), proposal)
          : Effect.fail(new ValidationError({ message: '当前回合已结束。' })))

      return [{
        name: profileTool,
        stepLabel: '整理性格与默契草稿',
        description: onboardingProposalToolPrompt.render({ kind: 'profile', usage: 'description' }),
        parameters: ProfileProposalDraft,
        execute: (input, signal) => Effect.runPromise(lock.withLock(Effect.suspend(() => {
          const parsed = Schema.decodeUnknownOption(ProfileProposalDraft, strict)(input)
          if (parsed._tag === 'None') return Effect.fail(new ValidationError({ message: '性格与称呼草稿格式无效。' }))
          const { supersedes, ...fields } = parsed.value
          const draft = normalizeProfileDraft(fields)
          return Effect.try({ try: () => files.profile(draft), catch: () =>
            new ValidationError({ message: '无法读取或合并当前性格配置；请检查 SOUL.md 和 USER.md。' }),
          }).pipe(Effect.flatMap(({ baseline, preview }) => {
            const details: Details<ProfileUpdateProposal> = { draft, baseline, preview }
            return save(profileTool, 'profile', { kind: 'profile_update', details, ...(supersedes && { supersedes }) })
          }))
        })), { signal }),
      }, {
        name: orchestrationTool,
        stepLabel: '整理子代理编排草稿',
        description: onboardingProposalToolPrompt.render({ kind: 'orchestration', usage: 'description' }),
        parameters: OrchestrationProposalDraft,
        async execute(input, signal) {
          const parsed = Schema.decodeUnknownOption(OrchestrationProposalDraft, strict)(input)
          if (parsed._tag === 'None') throw new ValidationError({ message: '编排草稿格式无效。' })
          const { supersedes, content, enableHerdr } = parsed.value
          const [runtime, clis] = await Promise.all([herdr.probeStatus(false), codingClis.probe()])
          return Effect.runPromise(lock.withLock(Effect.try({
            try: () => files.orchestrationBaseline(),
            catch: () => new ValidationError({ message: '无法读取当前编排或技能配置。' }),
          }).pipe(Effect.flatMap((baseline) => {
            const details: Details<OrchestrationSetupProposal> = {
              content: content.trim(), enableHerdr, baseline, herdrState: runtime.state,
              codingClis: clis.map(({ id, name, path, authState }) => ({
                id, name, installed: path !== null,
                authStatus: authState === 'authenticated' ? 'ready' : authState === 'needs_login' ? 'needs_login' : 'unknown',
              })),
            }
            return save(orchestrationTool, 'orchestration', { kind: 'orchestration_setup', details, ...(supersedes && { supersedes }) })
          }))), { signal })
        },
      }]
    },
  }
}

export class OnboardingProposalGate extends Context.Service<OnboardingProposalGate, ReturnType<typeof makeGate>>()(
  '@damiao/daemon/OnboardingProposalGate',
) {
  static readonly layer = Layer.effect(this, Effect.gen(function* () {
    const { directory, home, piAgentDir } = yield* DaemonConfig
    const lock = yield* AgentHomeConfigLock
    return makeGate(yield* Conversation, lock, makeOnboardingProposalFiles(directory,
      new CapabilitySettings(directory, home, piAgentDir), lock), yield* HerdrGateway, yield* CodingCliProbe)
  }))
}
