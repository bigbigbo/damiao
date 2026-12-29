import type { AssistantMessage } from '@earendil-works/pi-ai'
import { brainPacingNudgePrompt } from '@damiao/prompts'
import { Clock, Effect, Layer } from 'effect'
import { BrainInference, InferenceError, TOKEN_BUDGET_EXHAUSTED_MESSAGE } from './domain.js'
import { inferenceError, USER_ABORTED_MESSAGE } from './inference-errors.js'
import { describeModelFailure, trackModelResult } from './model-request-errors.js'
import { PiModelRuntime } from './pi-model-runtime.js'
import { describePiToolStep } from './pi-activity.js'
import { outputCapEnforceable } from './pi-guards.js'
import { trackPiMessageBlocks } from './pi-message-blocks.js'
import { openPiSession } from './pi-session.js'
import { watchSessionUsage } from './pi-usage.js'
import { buildUserPrompt } from './standing-context.js'

/**
 * `Effect.tryPromise` for a model run. When `awaitAbort` is set (sessions that abort on `signal`), an
 * interrupted run is awaited until it settles, so the usage it reports on the way out is booked first.
 */
export function settleOnInterrupt<A>(awaitAbort: boolean, run: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, InferenceError> {
  return Effect.callback<A, InferenceError>((resume, signal) => {
    const settled = run(signal).then(
      (value) => resume(Effect.succeed(value)),
      (error) => resume(Effect.fail(inferenceError(error))),
    )
    if (awaitAbort) return Effect.promise(() => settled)
  })
}

const FOREGROUND_SOFT_TOOL_BUDGET = 10

function isCompactionNoop(message: string): boolean {
  return message === 'Nothing to compact (session too small)' || message === 'Already compacted'
}

async function providerFailure(result: AssistantMessage, label: string) {
  return new InferenceError({
    message: `${label}: ${await describeModelFailure(result)}`,
    model: { provider: result.provider, modelId: result.model },
  })
}

export const PiInference = Layer.effect(BrainInference, Effect.map(PiModelRuntime, (models): BrainInference['Service'] => ({
  prepareConversationSearch: (cwd, signal) => Effect.tryPromise({
    try: async () => {
      signal.throwIfAborted()
      const { effectiveBrainModel: effective } = await models.resolveModel(cwd)
      if (!effective.modelReady || !effective.provider || !effective.modelId) return undefined
      const runtime = await models.getRuntime()
      signal.throwIfAborted()
      // A virtual model may route each call to a different provider.
      const model = runtime.getPhysicalModel(effective.provider, effective.modelId)
      if (!model) return undefined

      return (instructions, prompt, signal) => Clock.currentTimeMillis.pipe(Effect.flatMap((timestamp) => Effect.tryPromise({
        try: async () => {
          signal.throwIfAborted()
          try {
            const result = await runtime.completeSimple(model, {
              systemPrompt: instructions,
              messages: [{ role: 'user', content: prompt, timestamp }],
            }, {
              signal, maxRetries: 0, disableContinuation: true,
              // Credential resolution may finish after cancellation, before the provider stream starts.
              transformHeaders: (headers) => { signal.throwIfAborted(); return headers },
            })
            if (result.stopReason === 'error') throw await providerFailure(result, 'Conversation search inference failed')
            if (result.stopReason === 'aborted') throw new InferenceError({ message: USER_ABORTED_MESSAGE })
            return result.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('')
          } finally {
            await runtime.settleCredentialWrites()
          }
        },
        catch: inferenceError,
      })))
    },
    catch: inferenceError,
  }),
  infer: (request) => Effect.acquireUseRelease(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock
      const session = yield* Effect.tryPromise({
        try: async () => {
          models.signal.throwIfAborted()
          return openPiSession(request, {
            configStore: models.configStore, modelRuntime: await models.getRuntime(),
            stateDir: models.directory, agentDir: models.agentDir, deviceId: models.deviceId, homeSignal: models.signal,
          })
        },
        catch: inferenceError,
      })
      return { session, clock }
    }),
    ({ session, clock }) => settleOnInterrupt(Boolean(request.scheduledQuery) || request.sessionMode === 'ephemeral', async (signal) => {
        let manualAbortRequested = false
        let completedToolCalls = 0
        let pacingNudgeSent = false
        let outputBytes = 0
        let outputCapped = false
        let hasStreamedText = false
        let lastAssistant: Extract<(typeof session.messages)[number], { role: 'assistant' }> | undefined
        let text = ''
        let lastNonemptyText = ''
        let compactionNumber = 0
        let activeCompaction: string | undefined
        let retryNumber = 0
        let activeRetry: { id: string; startedAt: number } | undefined
        let toolNumber = 0
        const blocks = trackPiMessageBlocks(request)
        const toolRuns = new Map<string, { id: string; label: string }>()
        const toolStepLabels = new Map(request.tools.map(({ name, stepLabel }) => [name, stepLabel]))

        type SteerDelivery = {
          message: Parameters<typeof session.agent.steer>[0]
          resolve(accepted: boolean): void
        }
        const pendingSteers: SteerDelivery[] = []
        let injectedSteer: SteerDelivery | undefined
        const declineUndelivered = () => {
          for (const delivery of pendingSteers.splice(0)) delivery.resolve(false)
        }
        const cleanupControls = request.onSessionReady?.({
          async steer(text: string) {
            const trimmed = text.trim()
            if (!trimmed || !session.isStreaming || session.agent.signal?.aborted || manualAbortRequested) return false
            // Track the exact queued object: identical text can be submitted by two different messages.
            const message = {
              role: 'user' as const, content: [{ type: 'text' as const, text: trimmed }],
              timestamp: clock.currentTimeMillisUnsafe(),
            }
            return new Promise<boolean>((resolve) => pendingSteers.push({ message, resolve }))
          },
          stopUndeliveredSteers: declineUndelivered,
          async abort() {
            manualAbortRequested = true
            await session.abort()
          },
        })

        const unsubscribe = session.subscribe((event) => {
          if (event.type === 'turn_end' && event.message.role === 'assistant'
            && !injectedSteer && !manualAbortRequested && !session.agent.signal?.aborted
            && event.message.stopReason !== 'error' && event.message.stopReason !== 'aborted'
            && !session.agent.hasQueuedMessages()) {
            // Inject at most one at a tool-safe boundary, without displacing Pi's internal queue.
            injectedSteer = pendingSteers.shift()
            if (injectedSteer) session.agent.steer(injectedSteer.message)
          }
          if (event.type === 'message_start' && injectedSteer && event.message === injectedSteer.message) {
            injectedSteer.resolve(true)
            injectedSteer = undefined
          }
          if (event.type === 'message_start' && event.message.role === 'assistant') {
            blocks.startMessage()
            return
          }
          if (event.type === 'message_end' && event.message.role === 'assistant') {
            lastAssistant = event.message
            text = event.message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('').trim()
            if (text) lastNonemptyText = text
            blocks.endMessage(event.message)
            return
          }
          if (event.type === 'agent_start' || event.type === 'turn_start') {
            request.onActivity?.({ phase: 'thinking' })
            return
          }
          if (event.type === 'message_update') {
            const msgEvt = event.assistantMessageEvent
            blocks.update(msgEvt)
            if (msgEvt.type === 'text_delta') {
              if (msgEvt.delta.trim()) hasStreamedText = true
              outputBytes += Buffer.byteLength(msgEvt.delta)
              if (request.maxOutputTokens !== undefined && outputBytes > request.maxOutputTokens && !outputCapped) {
                outputCapped = true
                void session.abort().catch(() => {})
              }
            }
            return
          }
          if (event.type === 'tool_execution_start') {
            const label = toolStepLabels.get(event.toolName) ?? describePiToolStep(event.toolName, event.args)
            const id = `pi-tool-${++toolNumber}`
            toolRuns.set(event.toolCallId, { id, label })
            request.onActivity?.({
              phase: 'tool',
              step: { id, kind: 'tool', toolName: event.toolName, label, status: 'running' },
            })
            return
          }
          if (event.type === 'tool_execution_end') {
            completedToolCalls += 1
            const run = toolRuns.get(event.toolCallId)
            const label = run?.label ?? toolStepLabels.get(event.toolName) ?? describePiToolStep(event.toolName, undefined)
            toolRuns.delete(event.toolCallId)
            request.onActivity?.({
              phase: 'thinking',
              step: {
                id: run?.id ?? `pi-tool-${++toolNumber}`,
                kind: 'tool',
                toolName: event.toolName,
                label,
                status: event.isError ? 'error' : 'done',
                ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
              },
            })
            if (request.sessionMode !== 'ephemeral' && !pacingNudgeSent && completedToolCalls >= FOREGROUND_SOFT_TOOL_BUDGET) {
              pacingNudgeSent = true
              void session.sendCustomMessage(
                {
                  customType: 'pacing-nudge',
                  content: brainPacingNudgePrompt.render({ completedToolCalls }),
                  display: false,
                },
                { deliverAs: 'steer' },
              ).catch(() => {})
            }
            return
          }
          if (event.type === 'compaction_start') {
            activeCompaction = `compaction-${++compactionNumber}`
            request.onActivity?.({
              phase: 'compacting',
              step: { id: activeCompaction, kind: 'compaction', label: '正在压缩长对话上下文...', status: 'running' },
            })
            return
          }
          if (event.type === 'compaction_end') {
            const id = activeCompaction ?? `compaction-${++compactionNumber}`
            activeCompaction = undefined
            const noOp = event.reason === 'manual' && isCompactionNoop(event.errorMessage?.replace(/^Compaction failed: /, '') ?? '')
            const failed = event.aborted || (Boolean(event.errorMessage) && !noOp)
            request.onActivity?.({
              phase: 'thinking',
              step: {
                id,
                kind: 'compaction',
                label: noOp ? '已跳过上下文压缩' : failed ? '上下文压缩失败' : '上下文压缩完成',
                status: failed ? 'error' : 'done',
              },
            })
            return
          }
          if (event.type === 'auto_retry_start') {
            const id = `retry-${++retryNumber}`
            activeRetry = { id, startedAt: clock.currentTimeMillisUnsafe() }
            request.onActivity?.({
              phase: 'thinking',
              step: {
                id,
                kind: 'retry',
                label: `模型请求异常，正在重试 (${event.attempt}/${event.maxAttempts})...`,
                status: 'running',
              },
            })
            return
          }
          if (event.type === 'auto_retry_end') {
            const current = activeRetry
            activeRetry = undefined
            const id = current?.id ?? `retry-${++retryNumber}`
            const durationMs = current ? Math.max(0, clock.currentTimeMillisUnsafe() - current.startedAt) : undefined
            request.onActivity?.({
              phase: 'thinking',
              step: {
                id,
                kind: 'retry',
                label: event.success ? '模型重试成功' : '模型重试失败',
                status: event.success ? 'done' : 'error',
                ...(durationMs !== undefined ? { durationMs } : {}),
              },
            })
          }
        })

        const abortEphemeral = () => { void session.abort().catch(() => {}) }
        const interruptibleSession = request.scheduledQuery || request.sessionMode === 'ephemeral'
        if (interruptibleSession) signal.addEventListener('abort', abortEphemeral, { once: true })
        const usageWatch = watchSessionUsage(session, request.tokenBudget, request.onUsage, request.costBudgetMicroUsd)
        const { sessionManager, model } = session
        let preTurnLeafId: string | null | undefined
        try {
          if (interruptibleSession) signal.throwIfAborted()
          if ((request.tokenBudget ?? Infinity) <= 0 || (request.costBudgetMicroUsd ?? Infinity) <= 0) {
            throw new InferenceError({ message: TOKEN_BUDGET_EXHAUSTED_MESSAGE })
          }
          if (request.maxOutputTokens !== undefined && !outputCapEnforceable(session.model)) {
            throw new InferenceError({ message: `Model API ${session.model?.api ?? 'unknown'} cannot cap the reply; the request was not sent.` })
          }
          request.onActivity?.({ phase: 'thinking' })
          const prompt = request.coordinationPrompt?.prompt ?? buildUserPrompt(request.context, request.currentTimeUtc)
          const compaction = session.settingsManager.getCompactionSettings(model)
          if (compaction.enabled) {
            const { shouldCompact } = await import('@earendil-works/pi-coding-agent')
            signal.throwIfAborted()
            if (manualAbortRequested) throw new InferenceError({ message: USER_ABORTED_MESSAGE })
            const usage = session.getContextUsage()
            // Compact before the checkpoint so the summary survives a failed reply.
            if (usage && usage.tokens !== null && shouldCompact(usage.tokens, usage.contextWindow, compaction)) {
              const result = trackModelResult()
              try {
                await result.run(() => session.compact())
              } catch (error) {
                if (!manualAbortRequested && !(error instanceof Error && isCompactionNoop(error.message))) {
                  const failure = result.failure()
                  if (failure) throw await providerFailure(failure, 'Compaction failed')
                  throw error
                }
              }
            }
          }
          signal.throwIfAborted()
          if (manualAbortRequested) throw new InferenceError({ message: USER_ABORTED_MESSAGE })
          if (sessionManager.isPersisted()) preTurnLeafId = sessionManager.getLeafId()
          await session.prompt(prompt, { expandPromptTemplates: false })
          // A committed decision settles the caller's turn independently of the assistant text.
          if (signal.aborted || session.endedWithDecision()) return text
          if (usageWatch.exhausted() || outputCapped) {
            throw new InferenceError({ message: TOKEN_BUDGET_EXHAUSTED_MESSAGE })
          }
          if (manualAbortRequested || lastAssistant?.stopReason === 'aborted') {
            throw new InferenceError({ message: USER_ABORTED_MESSAGE })
          }
          if (lastAssistant?.stopReason === 'error') {
            throw await providerFailure(lastAssistant, 'Model error')
          }
          // Herdr settles from tool outcomes, not assistant text (including a successful empty response).
          if (request.coordinationPrompt) return text
          const reply = text || (request.onActivity ? lastNonemptyText : '')
          if (!reply) throw new InferenceError({ message: 'Inference returned an empty response.' })
          return reply
        } catch (error) {
          const keptPartialReply = manualAbortRequested && hasStreamedText && !outputCapped && !usageWatch.exhausted()
          const keepBranch = signal.aborted || session.endedWithDecision() || keptPartialReply || request.hasCommittedToolOutcome?.()
          if (!keepBranch && preTurnLeafId !== undefined && sessionManager.getLeafId() !== preTurnLeafId) {
            if (preTurnLeafId === null) sessionManager.resetLeaf()
            else sessionManager.branch(preTurnLeafId)
            // Pi restores the last JSONL entry on reopen; a custom entry pins the branch without entering model context.
            sessionManager.appendCustomEntry('damiao-turn-rollback')
          }
          throw error
        } finally {
          if (interruptibleSession) signal.removeEventListener('abort', abortEphemeral)
          request.onUsage?.(usageWatch.usage())
          usageWatch.dispose()
          cleanupControls?.()
          declineUndelivered()
          injectedSteer?.resolve(false)
          unsubscribe()
        }
      }),
    ({ session }) => Effect.promise(async () => { await session.dispose() }),
  ),
})))
