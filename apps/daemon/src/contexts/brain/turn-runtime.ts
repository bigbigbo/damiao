import { MessageId, type JsonValue, type Message } from '@damiao/contracts'
import { Cause, Deferred, Effect, PubSub, type Scope, Stream } from 'effect'
import { DaemonConfig } from '../../platform/config.js'
import type { SqliteStore } from '../../platform/sqlite-store.js'
import type { Conversation } from '../conversation/domain.js'
import { readActionReceipts } from '../conversation/action-receipts.js'
import { syncPendingDeliveries, type SyncProactivePi } from '../proactive/delivery.js'
import { InferenceError, type ActiveBrainSessionControls, type BrainDelta, type BrainInference, type BrainResult, type BrainService } from './domain.js'
import { inferenceError, USER_ABORTED_MESSAGE } from './inference-errors.js'
import { compactOneLine } from './pi-activity.js'
import { appendSpokenProactiveToPiSession } from './pi-session.js'
import { syncPendingOnboardingMessages } from './onboarding-store.js'
import type { OnboardingProposalGate } from './onboarding-proposal-gate.js'
import { buildUserPrompt } from './standing-context.js'
import type { makeTurnAssembler } from './turn-assembly.js'
import type { makeTurnScheduler } from './turn-scheduler.js'

interface ActiveRun {
  readonly scopeKey: string
  readonly message: Message
  controls?: ActiveBrainSessionControls
  userAborted: boolean
  /** Text streamed so far in this turn only; a stopped turn keeps exactly what the user saw. */
  streamedText: string
}

export function makeTurnRuntime({ conversation, engine, store, syncProactive, config, deltas, scheduler, assembleTurn, proposalGate }: {
  readonly conversation: Conversation['Service']
  readonly engine: BrainInference['Service']
  readonly store: SqliteStore['Service']
  readonly syncProactive: SyncProactivePi
  readonly config: DaemonConfig['Service']
  readonly deltas: PubSub.PubSub<BrainDelta>
  readonly scheduler: Effect.Success<ReturnType<typeof makeTurnScheduler>>
  readonly assembleTurn: ReturnType<typeof makeTurnAssembler>
  readonly proposalGate: OnboardingProposalGate['Service']
}) {
  const activeScopeRuns = new Map<string, ActiveRun>()

  function run(id: MessageId) {
    let completed: BrainResult | undefined
    let activeRunRef: ActiveRun | undefined
    const turn = Effect.gen(function* () {
      if (completed) return completed
      const context = yield* conversation.brainContext(id)
      const { message } = context
      const isMain = message.threadId === null
      if (isMain) yield* Effect.tryPromise(() => syncPendingDeliveries(store, syncProactive)).pipe(Effect.catch(() => Effect.void))
      if (isMain) yield* syncPendingOnboardingMessages(store, (message) => appendSpokenProactiveToPiSession({
        stateDir: config.directory, cwd: config.directory, threadId: null, source: 'onboarding',
        content: message.content, sentAt: message.createdAt, messageId: message.id,
      })).pipe(Effect.ignore)
      const refs: JsonValue[] = []
      const sideChatRefs: JsonValue[] = []
      const activeRun: ActiveRun = {
        scopeKey: message.threadId ?? '__main__',
        message,
        userAborted: false,
        streamedText: '',
      }
      activeRunRef = activeRun
      activeScopeRuns.set(activeRun.scopeKey, activeRun)

      const bindSessionReady = (controls: ActiveBrainSessionControls) => {
        activeRun.controls = controls
        if (activeRun.userAborted) void controls.abort().catch(() => {})
        return () => {
          if (activeRun.controls === controls) activeRun.controls = undefined
        }
      }

      const settleUserAbort = (stopped = true) => {
        const partial = activeRun.streamedText.trim()
        if (partial.length > 0 || sideChatRefs.length > 0) {
          return conversation.saveBrainReply(message, {
            content: stopped && partial ? `${partial}\n\n*(已手动停止生成)*` : '旁聊已创建。',
            refs: sideChatRefs,
          }).pipe(
            Effect.map((messageId) => {
              completed = { status: 'answered', messageId }
              return completed
            }),
          )
        }
        return conversation.acknowledgeMessage(message, { note: '已手动停止当前回合' }).pipe(
          Effect.map(() => {
            completed = { status: 'acknowledged', messageId: message.id }
            return completed
          }),
        )
      }

      const finished = yield* Deferred.make<BrainResult>()
      let accepting = true
      function finish<Result extends BrainResult>(result: Result): Result {
        completed = result
        Effect.runSync(Deferred.succeed(finished, result))
        return result
      }
      const isAccepting = () => accepting && !completed && !activeRun.userAborted

      const { capabilitySuggestion, ...assembled } = yield* assembleTurn(message, {
        isAccepting, refs, sideChatRefs,
        miniAppGate: {
          recordRef: (ref) => { refs.push(ref) },
          async proposeDecision({ kind, content, details }) {
            if (completed?.status === 'pending_decision') return completed
            if (!accepting || completed) throw inferenceError()
            return finish(Effect.runSync(conversation.saveBrainProposal(message, {
              content, refs: [...refs],
            }, {
              kind,
              details: { content, ...details },
              expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
            })))
          },
        },
      })
      const proposalTools = proposalGate.tools(message, refs, isAccepting, finish)
      const proposalInstructions = proposalTools.length ? yield* proposalGate.instructions : ''
      return yield* Effect.raceFirst(
        engine.infer({
          ...assembled,
          tools: [...assembled.tools, ...proposalTools],
          instructions: [assembled.instructions, proposalInstructions].filter(Boolean).join('\n\n'),
          context,
          onSessionReady: bindSessionReady,
          hasCommittedToolOutcome: () => {
            const committedReceipts = Effect.runSync(store.read((db) => readActionReceipts(db, [message.id])))
            return sideChatRefs.length > 0 || committedReceipts.length > 0
          },
          onDelta(text) {
            if (accepting && !completed && text) {
              activeRun.streamedText += text
              PubSub.publishUnsafe(deltas, { messageId: message.id, threadId: message.threadId, text })
            }
          },
          onActivity(activity) {
            if (accepting && !completed) {
              PubSub.publishUnsafe(deltas, {
                messageId: message.id, threadId: message.threadId, text: '', ...activity,
              })
            }
          },
        }).pipe(
          Effect.provideService(DaemonConfig, config),
          Effect.flatMap((content) => Effect.gen(function* () {
            if (completed) return completed
            if (activeRun.userAborted) return yield* settleUserAbort()
            accepting = false
            const suggestion = capabilitySuggestion ? yield* Effect.promise(capabilitySuggestion.forReply) : undefined
            if (activeRun.userAborted) return yield* settleUserAbort()
            const messageId = yield* conversation.saveBrainReply(message, { content, refs }, {
              countOnboardingTurn: true, capabilitySuggestion: suggestion,
            })
            completed = { status: 'answered', messageId }
            return completed
          })),
          Effect.catch((error) => {
            if (completed) return Effect.succeed(completed)
            if (activeRun.userAborted || (error instanceof InferenceError && error.message === USER_ABORTED_MESSAGE)) {
              return settleUserAbort()
            }
            if (sideChatRefs.length) return settleUserAbort(false)
            return Effect.fail(error)
          }),
        ),
        Deferred.await(finished),
      ).pipe(Effect.ensuring(Effect.sync(() => { accepting = false })))
    })

    return Effect.acquireUseRelease(
      scheduler.enterForeground(id),
      () => Effect.gen(function* () {
        // A message that arrives while a turn is streaming in the same conversation steers that turn.
        const peekCtx = yield* conversation.brainContext(id).pipe(Effect.catch(() => Effect.succeed(null)))
        if (peekCtx) {
          const existing = activeScopeRuns.get(peekCtx.message.threadId ?? '__main__')
          if (existing && existing.message.id !== id && !existing.userAborted && existing.controls) {
            const steered = yield* Effect.promise(() =>
              existing.controls!.steer(buildUserPrompt(peekCtx)).catch(() => false),
            )
            if (steered) {
              PubSub.publishUnsafe(deltas, {
                messageId: existing.message.id,
                threadId: existing.message.threadId,
                text: '',
                step: {
                  id: `steer-${peekCtx.message.id}`,
                  kind: 'steer',
                  label: `收到插话: ${compactOneLine(peekCtx.message.content, 48)}`,
                  status: 'done',
                },
              })
              yield* conversation.acknowledgeMessage(peekCtx.message, {
                note: '已实时插话并入当前推理回合',
              }).pipe(Effect.ignore)
              completed = { status: 'acknowledged', messageId: peekCtx.message.id }
              return completed
            }
          }
        }
        return yield* scheduler.withForegroundPermit(turn)
      }),
      () => Effect.sync(() => {
        if (activeRunRef && activeScopeRuns.get(activeRunRef.scopeKey) === activeRunRef) {
          activeScopeRuns.delete(activeRunRef.scopeKey)
        }
        scheduler.leaveForeground(id)
      }),
    )
  }

  const followMessages = (scope: Scope.Scope) => Effect.gen(function* () {
    const { maxSeq } = yield* store.eventBounds
    yield* store.followEvents(maxSeq).pipe(
      Stream.runForEach((event) => {
        const summary = event.summary
        const isUserMessage = event.type === 'message.created' && summary && typeof summary === 'object'
          && 'role' in summary && summary.role === 'user'
        if (!isUserMessage) return Effect.void
        return Effect.forkIn(run(MessageId.make(event.entityId)).pipe(Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.void
          const squashed = Cause.squash(cause)
          const reason = squashed instanceof Error && squashed.message
            ? squashed.message
            : 'Brain could not complete this turn'
          return store.write((tx) => tx.appendEvent({
            type: 'brain.failed', entityId: event.entityId, version: 1,
            summary: { messageId: event.entityId, reason },
          })).pipe(Effect.ignore)
        })), scope).pipe(Effect.asVoid)
      }),
      Effect.forkScoped,
    )
  })

  const abortTurn: BrainService['Service']['abortTurn'] = (input) => Effect.promise(async () => {
    const targetRun = input?.messageId
      ? [...activeScopeRuns.values()].find((candidate) => candidate.message.id === input.messageId)
      : input?.threadId !== undefined
        ? activeScopeRuns.get(input.threadId ?? '__main__')
        : activeScopeRuns.get('__main__') ?? activeScopeRuns.values().next().value
    if (!targetRun) return { aborted: false, messageId: null }
    targetRun.userAborted = true
    await targetRun.controls?.abort().catch(() => {})
    return { aborted: true, messageId: targetRun.message.id }
  })

  return { run, followMessages, abortTurn }
}
