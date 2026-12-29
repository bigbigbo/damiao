import { ClientRequestId, DeclinableCapability, NonBlank, type JsonValue, type Message } from '@damiao/contracts'
import { parkedHerdrContextPrompt, proactiveTurnInstructions, scheduleTimeContextPrompt, sideChatRule } from '@damiao/prompts'
import { Effect, Schema } from 'effect'
import type { HerdrGateway } from '../../platform/herdr-gateway.js'
import type { SqliteStore } from '../../platform/sqlite-store.js'
import type { AssetGuardSnapshot } from '../assets/guard.js'
import type { AssetsService } from '../assets/service.js'
import { assetTools } from '../assets/tool.js'
import type { AmbientContextService } from '../connectors/domain.js'
import { searchConversationsTool } from '../conversation/ai-search.js'
import type { Conversation } from '../conversation/domain.js'
import type { MiniAppHost } from '../mini-app/domain.js'
import { proposeMiniAppTool } from '../mini-app/infra.js'
import type { ProactiveAgentRequest } from '../proactive/agent.js'
import type { ProactiveService } from '../proactive/service.js'
import { proactiveCheckpointTool, proactiveFactProposalTool, proactiveTools } from '../proactive/tools.js'
import type { Schedules } from '../schedules/infra.js'
import { scheduleTool } from '../schedules/tool.js'
import type { CapabilitySettings } from './capabilities.js'
import { capabilitySuggestionsEnabled, createCapabilitySuggestionSlot, readCapabilityReadiness } from './capability-suggestions.js'
import type { BrainMiniAppGate, BrainTool } from './domain.js'
import { herdrReplyTool } from './herdr-reply.js'
import type { HerdrOrchestrationService } from './herdr-dispatch.js'
import { awaitingHerdrReplies } from './herdr-session.js'
import { inferenceError } from './inference-errors.js'
import { readDeclinedCapabilities } from './onboarding-store.js'
import { probeHerdrEnvironment, type OrchestrationPreferences } from './orchestration-prefs.js'
import { readSoul } from './soul.js'
import { herdrReady, loadStandingMarkdownFromDir, renderCapabilityGapHint } from './standing-context.js'

const SideChatToolInput = Schema.Struct({
  title: NonBlank.check(Schema.isMaxLength(80)),
  contextSummary: NonBlank.check(Schema.isMaxLength(6000)),
  openingMessage: Schema.optionalKey(Schema.String.annotate({
    description: 'Write 2 to 4 warm, natural sentences in the user’s language as your first message in the side chat. Name the topic, briefly connect it to the main conversation, and suggest what the user can send here to continue.',
  })),
})

export function summarizeHerdrFocusLabel(goal: string): string {
  const collapsed = goal.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= 72) return collapsed
  const clause = collapsed.split(/[。！？；;\n]/)[0]?.trim() ?? collapsed
  if (clause.length >= 12 && clause.length <= 72) return clause
  const commaParts = clause.split(/[，,]/)
  let acc = ''
  for (const part of commaParts) {
    const candidate = acc ? `${acc}，${part.trim()}` : part.trim()
    if (candidate.length > 72) break
    acc = candidate
  }
  if (acc.length >= 16) return acc
  return `${collapsed.slice(0, 71).trimEnd()}…`
}

function actionEntityId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('id' in value)) return undefined
  return typeof value.id === 'string' && value.id.trim() ? value.id : undefined
}

function focusTodoId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('todoId' in value)) return undefined
  return typeof value.todoId === 'string' && value.todoId.trim() ? value.todoId : undefined
}

/** Guard and tools ship together: a turn that is told to call `asset_path` always has it. */
export function assetGuardFor(assets: AssetsService['Service'] | undefined): { assetGuard: AssetGuardSnapshot } | undefined {
  return assets ? { assetGuard: { protectedPaths: () => assets.protectedPaths() } } : undefined
}

export function makeTurnAssembler({
  directory, conversation, store, miniAppHost, proactive, schedules, assets,
  ambientContext, herdr, workerOrchestration, orchestration, capabilities, listEnabledConnectorTools, wakeHerdr,
}: {
  readonly directory: string
  readonly conversation: Conversation['Service']
  readonly store: SqliteStore['Service']
  readonly miniAppHost: MiniAppHost['Service'] | undefined
  readonly proactive: ProactiveService['Service'] | undefined
  readonly schedules: Schedules['Service'] | undefined
  readonly assets: AssetsService['Service'] | undefined
  readonly ambientContext: AmbientContextService['Service'] | undefined
  readonly herdr: HerdrGateway['Service']
  readonly workerOrchestration: HerdrOrchestrationService['Service']
  readonly orchestration: OrchestrationPreferences
  readonly capabilities: CapabilitySettings
  readonly listEnabledConnectorTools: Effect.Effect<readonly BrainTool[]>
  readonly wakeHerdr: () => void
}) {
  const probeHerdrForTurn = Effect.tryPromise(() => probeHerdrEnvironment(herdr, capabilities)).pipe(
    Effect.orElseSucceed(() => ({ state: 'absent' as const, skillEnabled: false, binaryPath: null })),
  )

  function assembleTurn(message: Message, {
    isAccepting, refs, sideChatRefs, miniAppGate, review,
  }: {
    isAccepting: () => boolean; refs: JsonValue[]; sideChatRefs: JsonValue[]
    miniAppGate?: BrainMiniAppGate; review?: ProactiveAgentRequest
  }) {
    return Effect.gen(function* () {
      const isMain = message.threadId === null
      const canActForUser = () => !review && isAccepting()
      const soul = yield* Effect.tryPromise({ try: () => readSoul(directory), catch: inferenceError })
      const proactiveIndex = isMain && proactive ? yield* proactive.prompt(false, Boolean(review)) : null
      const standingMd = yield* Effect.promise(() => loadStandingMarkdownFromDir(directory, {
        scope: isMain ? 'main' : 'side_chat', proactiveIndex,
      }))
      const probe = yield* probeHerdrForTurn
      const orchestrationMarkdown = !isMain && herdrReady(probe)
        ? yield* Effect.try(() => orchestration.promptContent()).pipe(Effect.orElseSucceed(() => ''))
        : undefined
      const herdrEnvironment = { ...probe, orchestration: orchestrationMarkdown }
      const tools: BrainTool[] = [searchConversationsTool(conversation.search)]
      const sessions = message.role === 'user' ? yield* store.read((db) => db.prepare<[Message['threadId']],
        { id: string; goal: string; paused: number }>(`
        SELECT id, goal, needs_attention AS paused FROM herdr_sessions
        WHERE status = 'active' AND thread_id IS ? ORDER BY updated_at DESC LIMIT 12
      `).all(message.threadId)) : []
      const parkedWorkers = sessions.length ? yield* store.read((db) => awaitingHerdrReplies(db, message.threadId)) : []
      const mayStart = probe.skillEnabled && (herdrReady(herdrEnvironment) || herdr.supportsRuntime && probe.state !== 'incompatible')
      let focusTouchedInTurn = false
      let todoSlotIdInTurn: string | undefined
      if (message.role === 'user' && (mayStart || sessions.length)) {
        const wake = () => wakeHerdr()
        tools.push(...workerOrchestration.tools({
          originMessageId: message.id,
          threadId: message.threadId,
          onChange: wake,
          onDispatched: proactive && isMain
            ? async ({ sessionId, goal }) => {
              if (!canActForUser()) return
              const label = summarizeHerdrFocusLabel(goal)
              if (!label) return
              const todoId = todoSlotIdInTurn
              todoSlotIdInTurn = undefined
              const todo = await Effect.runPromise(proactive.ensureHerdrTodo({
                sessionId, title: label, originMessageId: message.id,
                ...(todoId ? { todoId } : {}),
              })).catch(() => undefined)
              if (focusTouchedInTurn || !todo) return
              await Effect.runPromise(proactive.setFocus({ todoId: todo.id, label }, `herdr:${sessionId}`)).catch(() => undefined)
            }
            : undefined,
        }).filter(({ name }) => mayStart || name !== 'herdr_dispatch').map((tool) => !review || tool.readOnly ? tool : {
          ...tool,
          async execute() { throw new Error('更改编排状态需要用户指示。') },
        }))
        if (mayStart || probe.skillEnabled) tools.push(herdrReplyTool({
          store, gateway: herdr, directory, messageId: message.id, threadId: message.threadId, isAccepting: canActForUser, wake,
        }))
      }
      const parkedContext = !review && (sessions.some(({ paused }) => paused) || parkedWorkers.length)
        ? parkedHerdrContextPrompt.render({
          parkedWorkers, pausedSessions: sessions.filter(({ paused }) => paused),
        })
        : ''
      tools.push(...(yield* listEnabledConnectorTools))
      if (schedules) tools.push(scheduleTool(schedules, message, isAccepting, !review))
      if (assets) tools.push(...assetTools(assets, {
        threadId: message.threadId, messageId: review ? null : message.id,
      }, { canCurate: !review }))
      if (proactive && isMain && message.role === 'user') {
        tools.push(...proactiveTools(proactive, review ? `review:${review.runId}` : `message:${message.id}`,
          isAccepting, Boolean(review), review ? undefined : message.id)
          .map((item) => item.name === 'focus' ? {
            ...item,
            async execute(input: unknown, signal?: AbortSignal) {
              const result = await item.execute(input, signal)
              focusTouchedInTurn = true
              const todoId = focusTodoId(result) ?? focusTodoId(input)
              if (todoId) todoSlotIdInTurn = todoId
              return result
            },
          } : item.name === 'todo' ? {
            ...item,
            async execute(input: unknown, signal?: AbortSignal) {
              const result = await item.execute(input, signal)
              const id = actionEntityId(result) ?? actionEntityId(input)
              const state = result && typeof result === 'object' && !Array.isArray(result) && 'state' in result
                ? result.state : undefined
              const action = input && typeof input === 'object' && !Array.isArray(input) && 'action' in input
                ? input.action : undefined
              const closed = action === 'done' || action === 'fade'
                || state === 'done' || state === 'faded' || state === 'dismissed'
              if (closed) {
                if (id && todoSlotIdInTurn === id) todoSlotIdInTurn = undefined
              } else if (id) {
                todoSlotIdInTurn = id
              }
              return result
            },
          } : item))
      }
      if (isMain) {
        tools.push({
          name: 'create_side_chat',
          description: sideChatRule,
          parameters: SideChatToolInput,
          async execute(input, signal) {
            signal?.throwIfAborted()
            if (review) throw new Error('创建旁聊需要用户明确指示。')
            if (!isAccepting()) throw inferenceError()
            if (sideChatRefs.length) return sideChatRefs[0]!
            const { title, contextSummary, openingMessage } = Schema.decodeUnknownSync(SideChatToolInput)(input)
            const thread = Effect.runSync(conversation.openSideChat({
              clientRequestId: ClientRequestId.make(`side-chat:${message.id}`),
              expectedVersion: 0,
              title: title.trim(),
              contextSummary: contextSummary.trim(),
              ...(openingMessage !== undefined ? { openingMessage } : {}),
            }))
            const ref = { kind: 'thread', threadId: thread.id, title: title.trim() }
            sideChatRefs.push(ref)
            refs.push(ref)
            return ref
          },
        })
      }
      if (miniAppHost && miniAppGate && /小应用|mini[- ]?app|看板|面板|space/i.test(message.content)) {
        tools.push(proposeMiniAppTool(miniAppHost, miniAppGate))
      }
      if (review) tools.push(proactiveCheckpointTool(review.checkpoint), proactiveFactProposalTool(review, isAccepting))

      const currentTimeUtc = schedules ? schedules.currentTime() : undefined
      const scheduleContext = schedules
        ? scheduleTimeContextPrompt.render({ timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone })
        : ''
      const excludeMcpConnectorIds = ambientContext
        ? yield* Effect.promise(() => ambientContext.connectorRegistry.listEnabledMcpConnectorIds().catch(() => undefined))
        : undefined
      let gapHint = ''
      let capabilitySuggestion: ReturnType<typeof createCapabilitySuggestionSlot> | undefined
      if (isMain && message.role === 'user' && !review && capabilitySuggestionsEnabled()) {
        const initiallyDeclined = yield* store.read(readDeclinedCapabilities)
        const readReadiness = (environment: Pick<typeof probe, 'skillEnabled' | 'state'>) => readCapabilityReadiness(
          ambientContext, capabilities, environment.skillEnabled ? environment.state : 'disabled',
        )
        const readiness = DeclinableCapability.literals.every((category) => initiallyDeclined.includes(category))
          ? null : yield* Effect.promise(() => readReadiness(probe).catch(() => null))
        if (readiness) {
          const declined = yield* store.read(readDeclinedCapabilities)
          if (capabilitySuggestionsEnabled()) {
            gapHint = renderCapabilityGapHint(readiness, declined)
            if (gapHint) {
              capabilitySuggestion = createCapabilitySuggestionSlot(store, async () => {
                const [runtime, skillEnabled] = await Promise.all([
                  herdr.probeStatus(), Effect.runPromise(Effect.try(() => capabilities.herdrEnabled())),
                ])
                return readReadiness({ state: runtime.state, skillEnabled })
              }, isAccepting)
              tools.push(capabilitySuggestion.tool)
            }
          }
        }
      }
      return {
        cwd: directory, tools, soul, herdrEnvironment, ...assetGuardFor(assets),
        ...(currentTimeUtc !== undefined ? { currentTimeUtc } : {}),
        ...(excludeMcpConnectorIds?.size ? { excludeMcpConnectorIds } : {}),
        instructions: [standingMd + scheduleContext + parkedContext, gapHint, ...(review ? [proactiveTurnInstructions] : [])]
          .filter(Boolean).join('\n\n'),
        capabilitySuggestion,
      }
    })
  }

  return assembleTurn
}
