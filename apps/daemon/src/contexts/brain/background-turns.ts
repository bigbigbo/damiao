import { randomUUID } from 'node:crypto'
import { EventSeq, MessageId, type Message, type ThreadId } from '@damiao/contracts'
import { agentPatrolSystemPrompt, memoryMetabolismSystemPrompt, scheduledQueryPrompt } from '@damiao/prompts'
import { Effect } from 'effect'
import { DaemonConfig } from '../../platform/config.js'
import type { SqliteStore } from '../../platform/sqlite-store.js'
import type { AssetsService } from '../assets/service.js'
import { assetTools } from '../assets/tool.js'
import { parseAgentPatrolOutput } from '../connectors/agent-patrol.js'
import type { AmbientContextService } from '../connectors/domain.js'
import type { ProactiveAgentBridge } from '../proactive/agent.js'
import type { SyncProactivePi } from '../proactive/delivery.js'
import type { ProactiveService } from '../proactive/service.js'
import type { Schedules } from '../schedules/infra.js'
import { noScheduledReply } from '../schedules/query.js'
import { startMemoryClock } from './background.js'
import { TOKEN_BUDGET_EXHAUSTED_MESSAGE, type BrainInference, type BrainTool, type InferenceError, type InferenceRequest } from './domain.js'
import { inferenceError } from './inference-errors.js'
import { runMemoryMetabolism } from './memory-metabolism.js'
import type { AgentHomeConfigLock } from '../../platform/agent-home-config-lock.js'
import { appendSpokenProactiveToPiSession } from './pi-session.js'
import { defaultSoul, readSoul } from './soul.js'
import { loadStandingMarkdownFromDir } from './standing-context.js'
import { assetGuardFor, type makeTurnAssembler } from './turn-assembly.js'
import { scopeKeyFor, type makeTurnScheduler } from './turn-scheduler.js'

type TurnInference = {
  readonly config: DaemonConfig['Service']
  readonly engine: BrainInference['Service']
}

type BudgetedInference = (request: InferenceRequest) => Effect.Effect<
  string,
  InferenceError | Effect.Error<ReturnType<SqliteStore['Service']['read']>>
>

export function syntheticBackgroundMessage(prompt: string, threadId: ThreadId | null = null): Message {
  return {
    id: MessageId.make(`background-${randomUUID().slice(0, 8)}`),
    seq: EventSeq.make(0),
    threadId,
    role: 'user',
    content: prompt,
    refs: [],
    version: 1,
    createdAt: new Date().toISOString(),
  }
}

export function bindScheduledQueries({ config, engine, schedules, assets, proactive, withScopePermit, listEnabledConnectorTools }: TurnInference & {
  readonly schedules: Schedules['Service'] | undefined
  readonly assets: AssetsService['Service'] | undefined
  readonly proactive: ProactiveService['Service'] | undefined
  readonly withScopePermit: Effect.Success<ReturnType<typeof makeTurnScheduler>>['withScopePermit']
  readonly listEnabledConnectorTools: Effect.Effect<readonly BrainTool[]>
}) {
  const { directory } = config
  schedules?.bind({
    async query(schedule, previousReport, signal, { manual } = { manual: false }) {
      let tokens = 0
      try {
        const soul = await readSoul(directory).catch(() => defaultSoul)
        const standingMd = await loadStandingMarkdownFromDir(directory, {
          scope: schedule.threadId === null ? 'main' : 'side_chat',
          proactiveIndex: schedule.threadId === null && proactive ? await Effect.runPromise(proactive.prompt(), { signal }) : null,
        })
        const instructions = scheduledQueryPrompt.render({
          reportMode: schedule.reportMode, assistantName: soul.name, sideChat: schedule.threadId !== null, standingMarkdown: standingMd,
        })
        const tools = [
          ...await Effect.runPromise(listEnabledConnectorTools, { signal }),
          ...(assets ? assetTools(assets, { threadId: schedule.threadId }, { readOnly: true }) : []),
        ]
        const text = await Effect.runPromise(engine.infer({
          cwd: directory, soul, instructions: '', sessionMode: 'ephemeral', scheduledQuery: { instructions },
          context: {
            message: syntheticBackgroundMessage(schedule.queryPrompt!, schedule.threadId), history: [],
            ...(schedule.reportMode === 'on_change' && previousReport !== null
              ? { quotedMessage: { role: 'assistant' as const, content: previousReport } } : {}),
          },
          tools, onDelta() {}, onUsage: (usage) => { tokens = usage.total }, ...assetGuardFor(assets),
        }).pipe(Effect.provideService(DaemonConfig, config)), { signal })
        const summary = text.trim()
        if (!summary || (!manual && schedule.reportMode === 'always' && summary === noScheduledReply)) throw new Error('任务未返回结果')
        return { ok: true, summary: summary === noScheduledReply ? null : summary, tokens }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error), tokens }
      }
    },
    writeSession: (message, signal) => Effect.runPromise(withScopePermit(scopeKeyFor(message.threadId), Effect.uninterruptible(Effect.promise(() =>
      appendSpokenProactiveToPiSession({ stateDir: directory, cwd: directory, threadId: message.threadId,
        content: message.content, sentAt: message.createdAt, messageId: message.id, source: 'schedule' }).then(() => undefined),
    ))), { signal }),
  })
}

export function bindSensorPatrols(
  config: DaemonConfig['Service'],
  ambientContext: AmbientContextService['Service'] | undefined,
  inferWithinBudget: BudgetedInference,
) {
  const { directory } = config
  ambientContext?.bindAgentPatrol(async ({ sensorId, prompt, connectorId, readOnlyToolNames, previousSummary, signal }) => {
    const soul = await readSoul(directory).catch(() => defaultSoul)
    const standingMd = await loadStandingMarkdownFromDir(directory, {
      scope: 'side_chat',
    })
    const instructions = agentPatrolSystemPrompt.render({ readOnlyToolNames, assistantName: soul.name, standingMarkdown: standingMd })
    const patrolTools = await Effect.runPromise(
      ambientContext
        .listReadOnlyPatrolTools(connectorId, readOnlyToolNames)
        .pipe(Effect.catch(() => Effect.succeed([] as readonly BrainTool[]))),
    )
    const trimmedPrevious =
      typeof previousSummary === 'string' && previousSummary.trim().length > 0
        ? previousSummary.trim()
        : null
    const text = await Effect.runPromise(
      inferWithinBudget({
        cwd: directory,
        soul,
        instructions: '',
        sessionMode: 'ephemeral',
        customToolsOnly: true,
        scheduledQuery: { instructions },
        readOnlyGuard: { allowFullTools: false, allowedWritePaths: [] },
        context: {
          message: syntheticBackgroundMessage(prompt, null),
          history: [],
          ...(trimmedPrevious !== null
            ? { quotedMessage: { role: 'assistant' as const, content: trimmedPrevious } }
            : {}),
        },
        tools: patrolTools,
        onDelta() {},
      }).pipe(
        Effect.provideService(DaemonConfig, config),
        Effect.catchIf((error) => error.message === TOKEN_BUDGET_EXHAUSTED_MESSAGE, () => Effect.succeed('NO_CHANGE')),
      ),
      { signal },
    )
    return parseAgentPatrolOutput(text, {
      sensorId,
      nowIso: new Date().toISOString(),
    })
  })
}

export function startMemoryConsolidation(
  config: DaemonConfig['Service'],
  now: () => Date,
  inferWithinBudget: BudgetedInference,
  runInBackground: Effect.Success<ReturnType<typeof makeTurnScheduler>>['runInBackground'],
  configLock: AgentHomeConfigLock['Service'],
  intervalMs?: number,
) {
  const { directory } = config
  return startMemoryClock(() => runInBackground(Effect.gen(function* () {
    let task: ReturnType<typeof runMemoryMetabolism> | undefined
    return yield* Effect.tryPromise({
      try: (signal) => {
        task = runMemoryMetabolism(directory, now(), (prompt) => Effect.runPromise(inferWithinBudget({
          cwd: directory,
          instructions: memoryMetabolismSystemPrompt.render({}),
          context: { message: syntheticBackgroundMessage(prompt), history: [] },
          tools: [], sessionMode: 'ephemeral', disableAllTools: true, thinkingOverride: 'off', onDelta() {},
        }).pipe(Effect.provideService(DaemonConfig, config), Effect.timeout('120 seconds')), { signal }), signal, false, configLock)
        return task
      },
      catch: inferenceError,
    }).pipe(Effect.ensuring(Effect.promise(async () => { await task?.catch(() => undefined) })))
  })).pipe(
    Effect.flatMap((result) => result.status === 'failed' ? Effect.logWarning('Memory consolidation failed', result.error) : Effect.void),
    Effect.catch((error) => Effect.logWarning('Memory consolidation failed', error)),
  ), intervalMs)
}

export function makeProactiveAgent({ config, engine, withScopePermit, assembleTurn }: TurnInference & {
  readonly withScopePermit: Effect.Success<ReturnType<typeof makeTurnScheduler>>['withScopePermit']
  readonly assembleTurn: ReturnType<typeof makeTurnAssembler>
}) {
  const { directory } = config
  const syncProactive: SyncProactivePi = (message) =>
    appendSpokenProactiveToPiSession({ stateDir: directory, cwd: directory, threadId: null,
      content: message.content, sentAt: message.createdAt, messageId: message.id, source: 'proactive' })
  const proactiveAgent: ProactiveAgentBridge = {
    run: (review, signal) => Effect.runPromise(Effect.gen(function* () {
      const message = syntheticBackgroundMessage(review.prompt)
      let accepting = true
      const assembled = yield* assembleTurn(message, {
        isAccepting: () => accepting && !signal.aborted, refs: [], sideChatRefs: [], review,
      })
      const text = yield* engine.infer({
        ...assembled, context: { message, history: [] }, sessionMode: 'ephemeral',
        onDelta() {}, tokenBudget: review.tokenBudget, costBudgetMicroUsd: review.costBudgetMicroUsd, onUsage: review.onUsage,
      }).pipe(Effect.provideService(DaemonConfig, config), Effect.ensuring(Effect.sync(() => { accepting = false })))
      return { text, name: assembled.soul.name }
    }), { signal }),
    withMainSession: (use, signal) => Effect.runPromise(
      withScopePermit(scopeKeyFor(null), Effect.uninterruptible(Effect.tryPromise(() => use(syncProactive)))), { signal },
    ),
  }
  return { proactiveAgent, syncProactive }
}
