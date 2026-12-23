import { MessageId, type JsonValue, type Message } from '@damiao/contracts'
import { Cause, Clock, Deferred, Effect, PubSub, type Scope, Stream } from 'effect'
import { DaemonConfig } from '../../platform/config.js'
import type { SqliteStore } from '../../platform/sqlite-store.js'
import type { Conversation } from '../conversation/domain.js'
import { syncPendingDeliveries, type SyncProactivePi } from '../proactive/delivery.js'
import { InferenceError, type ActiveBrainSessionControls, type BrainBlockSignal, type BrainDelta, type BrainInference, type BrainResult, type BrainService } from './domain.js'
import { inferenceError, USER_ABORTED_MESSAGE } from './inference-errors.js'
import { compactOneLine } from './pi-activity.js'
import { buildUserPrompt } from './standing-context.js'
import type { makeTurnAssembler } from './turn-assembly.js'
import type { makeTurnScheduler } from './turn-scheduler.js'
import { makeTurnTrace } from './turn-trace.js'

interface ActiveRun {
  readonly scopeKey: string
  readonly message: Message
  readonly publish: (delta: Pick<BrainDelta, 'text' | 'phase' | 'thinkingDelta' | 'step'> & { block?: BrainBlockSignal }) => void
  controls?: ActiveBrainSessionControls
  abortedAt?: number
}

export function makeTurnRuntime({ conversation, engine, store, syncProactive, config, deltas, scheduler, assembleTurn }: {
  readonly conversation: Conversation['Service']
  readonly engine: BrainInference['Service']
  readonly store: SqliteStore['Service']
  readonly syncProactive: SyncProactivePi
  readonly config: DaemonConfig['Service']
  readonly deltas: PubSub.PubSub<BrainDelta>
  readonly scheduler: Effect.Success<ReturnType<typeof makeTurnScheduler>>
  readonly assembleTurn: ReturnType<typeof makeTurnAssembler>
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
      const refs: JsonValue[] = []
      const sideChatRefs: JsonValue[] = []
      const clock = yield* Clock.Clock
      const trace = makeTurnTrace()
      let accepting = true
      const isAccepting = () => accepting && !completed && activeRun.abortedAt === undefined
      const activeRun: ActiveRun = {
        scopeKey: message.threadId ?? '__main__',
        message,
        publish({ block, ...delta }) {
          if (!isAccepting()) return
          const at = clock.currentTimeMillisUnsafe()
          PubSub.publishUnsafe(deltas, {
            messageId: message.id, threadId: message.threadId,
            ...trace.record({ ...delta, ...(block ? { block: { ...block, at } } : {}) }, at),
          })
        },
      }
      activeRunRef = activeRun
      activeScopeRuns.set(activeRun.scopeKey, activeRun)

      const bindSessionReady = (controls: ActiveBrainSessionControls) => {
        activeRun.controls = controls
        if (activeRun.abortedAt !== undefined) void controls.abort().catch(() => {})
        return () => {
          if (activeRun.controls === controls) activeRun.controls = undefined
        }
      }

      const publishFinal = (id: string | undefined, at: number) => {
        if (id === undefined || id.startsWith('legacy-')) return
        PubSub.publishUnsafe(deltas, {
          messageId: message.id, threadId: message.threadId, text: '',
          block: { id, kind: 'text', action: 'end', final: true, at },
        })
      }

      const settleUserAbort = (stopped = true) => {
        accepting = false
        const at = activeRun.abortedAt ?? clock.currentTimeMillisUnsafe()
        const { content: partial, finalTextId, ref } = trace.finish(at, '', stopped ? 'abort' : 'proposal')
        if (partial || ref || sideChatRefs.length > 0) {
          publishFinal(finalTextId, at)
          const note = '*(已手动停止生成)*'
          return conversation.saveBrainReply(message, {
            content: partial ? `${partial}\n\n${note}` : sideChatRefs.length ? '旁聊已创建。' : note,
            refs: ref ? [...sideChatRefs, ref] : sideChatRefs,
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
      function finish<Result extends BrainResult>(result: Result): Result {
        completed = result
        Effect.runSync(Deferred.succeed(finished, result))
        return result
      }
      const assembled = yield* assembleTurn(message, {
        isAccepting, refs, sideChatRefs,
        miniAppGate: {
          recordRef: (ref) => { refs.push(ref) },
          async proposeDecision({ kind, toolName, content, details }) {
            if (completed?.status === 'pending_decision') return completed
            if (!isAccepting()) throw inferenceError()
            const { ref } = trace.finish(clock.currentTimeMillisUnsafe(), content, 'proposal', toolName)
            return finish(Effect.runSync(conversation.saveBrainProposal(message, {
              content, refs: ref ? [...refs, ref] : [...refs],
            }, {
              kind,
              details: { content, ...details },
              expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
            })))
          },
        },
      })
      return yield* Effect.raceFirst(
        engine.infer({
          ...assembled,
          context,
          onSessionReady: bindSessionReady,
          hasCommittedToolOutcome: () => sideChatRefs.length > 0,
          onDelta(text, block) {
            if (text) activeRun.publish({ text, ...(block ? { block } : {}) })
          },
          onActivity(activity) {
            activeRun.publish({ text: '', ...activity })
          },
        }).pipe(
          Effect.provideService(DaemonConfig, config),
          Effect.flatMap((reply) => Effect.gen(function* () {
            if (completed) return completed
            if (activeRun.abortedAt !== undefined) return yield* settleUserAbort()
            accepting = false
            const at = clock.currentTimeMillisUnsafe()
            const { content, finalTextId, ref } = trace.finish(at, reply, 'reply')
            publishFinal(finalTextId, at)
            const messageId = yield* conversation.saveBrainReply(message, { content, refs: ref ? [...refs, ref] : refs })
            completed = { status: 'answered', messageId }
            return completed
          })),
          Effect.catch((error) => {
            if (completed) return Effect.succeed(completed)
            if (activeRun.abortedAt !== undefined || (error instanceof InferenceError && error.message === USER_ABORTED_MESSAGE)) {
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
          if (existing && existing.message.id !== id && existing.abortedAt === undefined && existing.controls) {
            const clock = yield* Clock.Clock
            const start = clock.currentTimeMillisUnsafe()
            const steered = yield* Effect.promise(() =>
              existing.controls!.steer(buildUserPrompt(peekCtx)).catch(() => false),
            )
            if (steered) {
              existing.publish({
                text: '',
                step: {
                  id: `steer-${peekCtx.message.id}`,
                  kind: 'steer',
                  label: `收到插话: ${compactOneLine(peekCtx.message.content, 48)}`,
                  status: 'done',
                  durationMs: Math.max(0, clock.currentTimeMillisUnsafe() - start),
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

  const abortTurn: BrainService['Service']['abortTurn'] = (input) => Effect.gen(function* () {
    const targetRun = input?.messageId
      ? [...activeScopeRuns.values()].find((candidate) => candidate.message.id === input.messageId)
      : input?.threadId !== undefined
        ? activeScopeRuns.get(input.threadId ?? '__main__')
        : activeScopeRuns.get('__main__') ?? activeScopeRuns.values().next().value
    if (!targetRun) return { aborted: false, messageId: null }
    targetRun.abortedAt ??= yield* Clock.currentTimeMillis
    const controls = targetRun.controls
    if (controls) yield* Effect.promise(() => controls.abort().catch(() => {}))
    return { aborted: true, messageId: targetRun.message.id }
  })

  return { run, followMessages, abortTurn }
}
