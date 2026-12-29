import { situationContextPrompt } from '@damiao/prompts'
import { Clock, Effect, Layer, Option, PubSub, Scope, Semaphore } from 'effect'
import { DaemonConfig } from '../../platform/config.js'
import { HerdrGateway } from '../../platform/herdr-gateway.js'
import { SqliteStore } from '../../platform/sqlite-store.js'
import { withAgentHomeWriterScope } from '../../platform/agent-home-lock.js'
import { AgentHomeConfigLock } from '../../platform/agent-home-config-lock.js'
import { AssetsService } from '../assets/service.js'
import { CodingCliProbe } from '../connectors/cli-probes.js'
import { AmbientContextService } from '../connectors/domain.js'
import { aiConversationSearch } from '../conversation/ai-search.js'
import { Conversation } from '../conversation/domain.js'
import { MiniAppHost } from '../mini-app/domain.js'
import { ProactiveService } from '../proactive/service.js'
import { Schedules } from '../schedules/infra.js'
import { bindScheduledQueries, bindSensorPatrols, makeProactiveAgent, startMemoryConsolidation } from './background-turns.js'
import { makeBackgroundBudget, readBackgroundTokenCap } from './background.js'
import { CapabilitySettings } from './capabilities.js'
import { BrainInference, BrainService, type BrainDelta, type BrainTool, type InferenceRequest } from './domain.js'
import { HerdrCoordinator } from './herdr-coordinator.js'
import { HerdrOrchestrationService } from './herdr-dispatch.js'
import { HerdrObserver } from './herdr-observer.js'
import { inferenceError } from './inference-errors.js'
import { makeOrchestrationDraftGenerator } from './orchestration-draft.js'
import { OrchestrationPreferences } from './orchestration-prefs.js'
import { OnboardingProposalGate } from './onboarding-proposal-gate.js'
import { appendSpokenProactiveToPiSession } from './pi-session.js'
import { defaultSoul, readSoul } from './soul.js'
import { makeTurnAssembler } from './turn-assembly.js'
import { makeTurnRuntime } from './turn-runtime.js'
import { makeTurnScheduler, scopeKeyFor } from './turn-scheduler.js'

export { sideChatSystemPrompt, systemPrompt } from '@damiao/prompts'
export { describePiToolStep } from './pi-activity.js'
export { createFocusProjectionGuardExtension, createHerdrLifecycleGuardExtension, createOutputCapExtension, outputCapEnforceable } from './pi-guards.js'
export { PiInference, settleOnInterrupt } from './pi-inference.js'
export { appendSpokenProactiveToPiSession, openPiSession, toValidPiSessionId } from './pi-session.js'
export { watchSessionUsage } from './pi-usage.js'
export { buildSystemPrompt, buildUserPrompt, DEFAULT_TAIL_CHAR_BUDGET, loadStandingMarkdownFromDir, tailWithinBudget } from './standing-context.js'
export { summarizeHerdrFocusLabel } from './turn-assembly.js'

export function brainLayer(options?: { herdrPollIntervalMs?: number; memoryIntervalMs?: number; now?: () => Date }) {
  return Layer.effect(BrainService, withAgentHomeWriterScope(Effect.gen(function* () {
    const conversation = yield* Conversation
    const engine = yield* BrainInference
    const herdr = yield* HerdrGateway
    const workerOrchestration = yield* HerdrOrchestrationService
    const codingClis = yield* CodingCliProbe
    const store = yield* SqliteStore
    const configLock = yield* AgentHomeConfigLock
    const proposalGate = yield* OnboardingProposalGate
    const miniAppHost = Option.getOrUndefined(yield* Effect.serviceOption(MiniAppHost))
    const proactive = Option.getOrUndefined(yield* Effect.serviceOption(ProactiveService))
    const schedules = Option.getOrUndefined(yield* Effect.serviceOption(Schedules))
    const assets = Option.getOrUndefined(yield* Effect.serviceOption(AssetsService))
    const ambientContext = Option.getOrUndefined(yield* Effect.serviceOption(AmbientContextService))
    const config = yield* DaemonConfig
    const { directory } = config
    const capabilities = new CapabilitySettings(directory, config.home, config.piAgentDir)
    const orchestration = new OrchestrationPreferences(directory)
    const scope = yield* Scope.Scope
    const deltas = yield* Effect.acquireRelease(PubSub.sliding<BrainDelta>(256), PubSub.shutdown)
    const queueChanges = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown)
    const background = yield* Semaphore.make(1)
    const scheduler = yield* makeTurnScheduler(background)
    const listEnabledConnectorTools = ambientContext
      ? ambientContext.listEnabledBrainTools().pipe(Effect.orElseSucceed(() => [] as readonly BrainTool[]))
      : Effect.succeed([] as readonly BrainTool[])
    const now = options?.now ?? (() => new Date())
    const backgroundCap = yield* Effect.promise(() => readBackgroundTokenCap(directory).catch(() => 0))
    const withBackgroundBudget = yield* makeBackgroundBudget(store, () => backgroundCap, now)
    const inferWithinBudget = (request: InferenceRequest) => withBackgroundBudget((tokenBudget, report) =>
      engine.infer({ ...request, tokenBudget, onUsage: (usage) => report(usage.effective) }))
    bindScheduledQueries({ config, engine, schedules, assets, proactive, withScopePermit: scheduler.withScopePermit, listEnabledConnectorTools })
    bindSensorPatrols(config, ambientContext, inferWithinBudget)

    const herdrEnabled = () => {
      try { return capabilities.herdrEnabled() } catch { return false }
    }
    const coordinator = new HerdrCoordinator({
      store, gateway: herdr, clock: yield* Clock.Clock, directory, enabled: herdrEnabled,
      preferences: () => orchestration.coordinationInstructions(),
      context: (session) => Effect.runPromise(conversation.coordinationContext(session.originMessageId)),
      runInBackground: (attempt, signal) => Effect.runPromise(scheduler.runInBackground(Effect.tryPromise({
        try: attempt, catch: inferenceError,
      })), { signal }),
      infer: (request, signal) => Effect.runPromise(Effect.gen(function* () {
        const soul = yield* Effect.promise(() => readSoul(directory).catch(() => defaultSoul))
        const facts = proactive ? yield* proactive.prompt(true) : ''
        return yield* engine.infer({ ...request, soul, instructions: situationContextPrompt.render({ instructions: request.instructions, facts }) })
          .pipe(Effect.provideService(DaemonConfig, config))
      }), { signal }),
      syncMessage: (message) => Effect.runPromise(scheduler.withScopePermit(scopeKeyFor(message.threadId), Effect.uninterruptible(Effect.promise(() =>
        appendSpokenProactiveToPiSession({
          stateDir: directory, cwd: directory, threadId: message.threadId, content: message.content,
          sentAt: message.createdAt, messageId: message.id,
          source: message.refs.some((ref) => ref && typeof ref === 'object' && 'kind' in ref && ref.kind === 'herdr_delivery')
            ? 'herdr-delivery' : 'herdr-question',
        }),
      )))),
      orchestration: workerOrchestration,
    })
    const observer = new HerdrObserver(store, herdr, herdrEnabled, () => coordinator.wake(), options?.herdrPollIntervalMs)
    yield* Effect.acquireRelease(Effect.succeed(coordinator), () => Effect.promise(() => coordinator.stop()))
    yield* Effect.acquireRelease(Effect.sync(() => observer.start()), () => Effect.promise(() => observer.stop()))
    if (backgroundCap > 0) {
      yield* startMemoryConsolidation(config, now, inferWithinBudget, scheduler.runInBackground, configLock, options?.memoryIntervalMs)
    }

    const assembleTurn = makeTurnAssembler({
      directory, conversation, store, miniAppHost, proactive, schedules, assets, ambientContext,
      herdr, workerOrchestration, orchestration, capabilities, listEnabledConnectorTools,
      wakeHerdr: () => { observer.refresh(); coordinator.wake() },
    })
    const { proactiveAgent, syncProactive } = makeProactiveAgent({ config, engine, withScopePermit: scheduler.withScopePermit, assembleTurn })
    const turns = makeTurnRuntime({ conversation, engine, store, syncProactive, config, deltas, queueChanges, scheduler, assembleTurn, proposalGate })
    yield* turns.followMessages(scope)

    return BrainService.of({
      run: turns.run,
      generateOrchestrationDraft: makeOrchestrationDraftGenerator({ config, engine, codingClis, orchestration }),
      searchConversations: (input, signal) => aiConversationSearch(input, conversation.search,
        (cancellation) => engine.prepareConversationSearch?.(directory, cancellation) ?? Effect.succeed(undefined), signal),
      deltas,
      activeTurns: scheduler.activeTurns,
      proactiveAgent,
      activeMessages: scheduler.activeMessages,
      queueChanges,
      queueSnapshot: turns.queueSnapshot,
      steerTurn: turns.steerTurn,
      abortTurn: turns.abortTurn,
    })
  })))
}
