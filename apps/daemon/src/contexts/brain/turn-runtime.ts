import { MessageId, ThreadId, type BrainQueueSnapshot, type DomainError, type JsonValue, type Message, type SteerBrainResult } from '@damiao/contracts'
import { Cause, Clock, Deferred, Effect, PubSub, type Scope, Stream } from 'effect'
import { DaemonConfig } from '../../platform/config.js'
import type { SqliteStore } from '../../platform/sqlite-store.js'
import type { Conversation } from '../conversation/domain.js'
import { readActionReceipts } from '../conversation/action-receipts.js'
import { syncPendingDeliveries, type SyncProactivePi } from '../proactive/delivery.js'
import { InferenceError, type ActiveBrainSessionControls, type BrainBlockSignal, type BrainDelta, type BrainInference, type BrainResult, type BrainService, type TurnProposal } from './domain.js'
import { inferenceError, USER_ABORTED_MESSAGE } from './inference-errors.js'
import { compactOneLine } from './pi-activity.js'
import { appendSpokenProactiveToPiSession } from './pi-session.js'
import { syncPendingOnboardingMessages } from './onboarding-store.js'
import type { OnboardingProposalGate } from './onboarding-proposal-gate.js'
import { buildUserPrompt } from './standing-context.js'
import type { makeTurnAssembler } from './turn-assembly.js'
import { scopeKeyFor, type makeTurnScheduler } from './turn-scheduler.js'
import { makeTurnTrace } from './turn-trace.js'

interface ActiveRun {
  readonly scopeKey: string
  readonly message: Message
  readonly publish: (delta: Pick<BrainDelta, 'text' | 'phase' | 'thinkingDelta' | 'step'> & { block?: BrainBlockSignal }) => void
  readonly recordSteer: (message: Message, startedAt: number) => void
  readonly steers: Set<Deferred.Deferred<void>>
  closing: boolean
  controls?: ActiveBrainSessionControls
  abortedAt?: number
}

interface QueuedRun {
  readonly scopeKey: string
  state: 'waiting' | 'steering' | 'steered' | 'started'
  claim?: Deferred.Deferred<void>
  readonly steered: Deferred.Deferred<BrainResult>
  readonly result: Deferred.Deferred<BrainResult, DomainError | InferenceError>
}

export function makeTurnRuntime({ conversation, engine, store, syncProactive, config, deltas, queueChanges, scheduler, assembleTurn, proposalGate }: {
  readonly conversation: Conversation['Service']
  readonly engine: BrainInference['Service']
  readonly store: SqliteStore['Service']
  readonly syncProactive: SyncProactivePi
  readonly config: DaemonConfig['Service']
  readonly deltas: PubSub.PubSub<BrainDelta>
  readonly queueChanges: PubSub.PubSub<void>
  readonly scheduler: Effect.Success<ReturnType<typeof makeTurnScheduler>>
  readonly assembleTurn: ReturnType<typeof makeTurnAssembler>
  readonly proposalGate: OnboardingProposalGate['Service']
}) {
  const activeScopeRuns = new Map<string, ActiveRun>()
  const pendingRuns = new Map<MessageId, QueuedRun>()
  const queueChanged = () => { PubSub.publishUnsafe(queueChanges, undefined) }
  const canSteer = (run: ActiveRun) => !run.closing && run.abortedAt === undefined && run.controls !== undefined

  function queueSnapshot(): BrainQueueSnapshot {
    return {
      queuedMessageIds: [...pendingRuns].flatMap(([id, run]) =>
        run.state === 'waiting' || run.state === 'steering' ? [id] : []),
      running: [...activeScopeRuns.values()].map((active) => ({
        messageId: active.message.id,
        threadId: active.message.threadId,
        canSteer: canSteer(active),
      })),
    }
  }

  function runTurn(id: MessageId, queued: QueuedRun) {
    let completed: BrainResult | undefined
    let activeRunRef: ActiveRun | undefined
    const turn = Effect.gen(function* () {
      // The permit alone is not a claim. Never wait for a steer while holding it.
      if (queued.state !== 'waiting') return null
      queued.state = 'started'
      queueChanged()
      const context = yield* conversation.brainContext(id)
      const { message } = context
      if (context.acknowledged) return { status: 'acknowledged', messageId: id } as const
      const isMain = message.threadId === null
      const refs: JsonValue[] = []
      const sideChatRefs: JsonValue[] = []
      const clock = yield* Clock.Clock
      const trace = makeTurnTrace()
      let accepting = true
      const isAccepting = () => accepting && !completed && activeRun.abortedAt === undefined
      const activeRun: ActiveRun = {
        scopeKey: scopeKeyFor(message.threadId),
        message,
        closing: false,
        steers: new Set(),
        publish({ block, ...delta }) {
          if (!isAccepting()) return
          record(delta, block)
        },
        recordSteer(source, startedAt) {
          record({ text: '', step: {
            id: `steer-${source.id}`, kind: 'steer',
            label: `收到插话: ${compactOneLine(source.content, 48)}`, status: 'done',
            durationMs: Math.max(0, clock.currentTimeMillisUnsafe() - startedAt),
          } })
        },
      }
      function record(delta: Pick<BrainDelta, 'text' | 'phase' | 'thinkingDelta' | 'step'>, block?: BrainBlockSignal) {
        const at = clock.currentTimeMillisUnsafe()
        PubSub.publishUnsafe(deltas, {
          messageId: message.id, threadId: message.threadId,
          ...trace.record({ ...delta, ...(block ? { block: { ...block, at } } : {}) }, at),
        })
      }
      activeRunRef = activeRun
      activeScopeRuns.set(activeRun.scopeKey, activeRun)
      queueChanged()
      if (isMain) {
        yield* Effect.tryPromise(() => syncPendingDeliveries(store, syncProactive)).pipe(Effect.ignore)
        yield* syncPendingOnboardingMessages(store, (message) => appendSpokenProactiveToPiSession({
          stateDir: config.directory, cwd: config.directory, threadId: null, source: 'onboarding',
          content: message.content, sentAt: message.createdAt, messageId: message.id,
        })).pipe(Effect.ignore)
      }

      const bindSessionReady = (controls: ActiveBrainSessionControls) => {
        activeRun.controls = controls
        queueChanged()
        if (activeRun.abortedAt !== undefined) void controls.abort().catch(() => {})
        return () => {
          if (activeRun.controls === controls) {
            activeRun.controls = undefined
            queueChanged()
          }
        }
      }

      const closeSteering = () => {
        activeRun.closing = true
        queueChanged()
        return Effect.forEach([...activeRun.steers], Deferred.await, { discard: true })
      }

      const publishFinal = (id: string | undefined, at: number) => {
        if (id === undefined || id.startsWith('legacy-')) return
        PubSub.publishUnsafe(deltas, {
          messageId: message.id, threadId: message.threadId, text: '',
          block: { id, kind: 'text', action: 'end', final: true, at },
        })
      }

      const hasActionReceipts = () => Effect.runSync(store.read((db) => readActionReceipts(db, [message.id]))).length > 0
      const settleUserAbort = (stopped = true) => {
        accepting = false
        const at = activeRun.abortedAt ?? clock.currentTimeMillisUnsafe()
        const { content: partial, finalTextId, ref } = trace.finish(at, '', stopped ? 'abort' : 'proposal')
        // A receipt already surfaces a committed action, even if the turn never produced a reply.
        if (partial || sideChatRefs.length > 0 || (ref && !(stopped && hasActionReceipts()))) {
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
      const currentProposal = () => completed?.status === 'pending_decision' ? completed : undefined
      const commitProposal = Effect.fnUntraced(function* (toolName: string, content: string, proposal: Omit<TurnProposal, 'expiresAt'>) {
        const existing = currentProposal()
        if (existing) return existing
        if (!isAccepting()) return yield* inferenceError()
        const drain = closeSteering()
        activeRun.controls?.stopUndeliveredSteers?.()
        yield* drain
        const committed = currentProposal()
        if (committed) return committed
        if (!isAccepting()) return yield* inferenceError()
        const at = clock.currentTimeMillisUnsafe()
        const { ref } = trace.finish(at, content, 'proposal', toolName)
        return yield* conversation.saveBrainProposal(message, {
          content, refs: ref ? [...refs, ref] : [...refs],
        }, {
          ...proposal,
          expiresAt: new Date(at + 24 * 60 * 60 * 1000).toISOString(),
        }).pipe(Effect.map(finish))
      })

      const { capabilitySuggestion, ...assembled } = yield* assembleTurn(message, {
        isAccepting, refs, sideChatRefs,
        miniAppGate: {
          recordRef: (ref) => { refs.push(ref) },
          proposeDecision({ kind, toolName, content, details }) {
            return Effect.runPromise(commitProposal(toolName, content, { kind, details: { content, ...details } }))
          },
        },
      })
      const proposalTools = proposalGate.tools(message, isAccepting, commitProposal)
      const proposalInstructions = proposalTools.length ? yield* proposalGate.instructions : ''
      return yield* Effect.raceFirst(
        engine.infer({
          ...assembled,
          tools: [...assembled.tools, ...proposalTools],
          instructions: [assembled.instructions, proposalInstructions].filter(Boolean).join('\n\n'),
          context,
          onSessionReady: bindSessionReady,
          hasCommittedToolOutcome: () => sideChatRefs.length > 0 || hasActionReceipts(),
          onDelta(text, block) {
            if (text || block) activeRun.publish({ text, ...(block ? { block } : {}) })
          },
          onActivity(activity) {
            activeRun.publish({ text: '', ...activity })
          },
        }).pipe(
          Effect.provideService(DaemonConfig, config),
          Effect.flatMap((reply) => Effect.gen(function* () {
            yield* closeSteering()
            if (completed) return completed
            if (activeRun.abortedAt !== undefined) return yield* settleUserAbort()
            accepting = false
            const suggestion = capabilitySuggestion ? yield* Effect.promise(capabilitySuggestion.forReply) : undefined
            if (activeRun.abortedAt !== undefined) return yield* settleUserAbort()
            const at = clock.currentTimeMillisUnsafe()
            const { content, finalTextId, ref } = trace.finish(at, reply, 'reply')
            publishFinal(finalTextId, at)
            const messageId = yield* conversation.saveBrainReply(message, { content, refs: ref ? [...refs, ref] : refs }, {
              countOnboardingTurn: true, capabilitySuggestion: suggestion,
            })
            completed = { status: 'answered', messageId }
            return completed
          })),
          Effect.catch(Effect.fnUntraced(function* (error) {
            yield* closeSteering()
            if (completed) return completed
            if (activeRun.abortedAt !== undefined || (error instanceof InferenceError && error.message === USER_ABORTED_MESSAGE)) {
              return yield* settleUserAbort()
            }
            if (sideChatRefs.length) return yield* settleUserAbort(false)
            return yield* Effect.fail(error)
          })),
        ),
        Deferred.await(finished),
      ).pipe(Effect.ensuring(Effect.sync(() => { accepting = false })))
    })

    const attempt = scheduler.withForegroundPermit(queued.scopeKey, turn.pipe(
      Effect.ensuring(Effect.suspend(() => {
        if (activeRunRef && activeScopeRuns.get(activeRunRef.scopeKey) === activeRunRef) {
          const active = activeRunRef
          active.closing = true
          activeScopeRuns.delete(activeRunRef.scopeKey)
          queueChanged()
          return Effect.forEach([...active.steers], Deferred.await, { discard: true })
        }
        return Effect.void
      })),
    ))
    return Effect.gen(function* () {
      while (true) {
        const result = yield* attempt
        if (result) return result
        if (queued.state === 'steered') return yield* Deferred.await(queued.steered)
        if (queued.claim) yield* Deferred.await(queued.claim)
      }
    })
  }

  const resolveScopeKey = (id: MessageId, threadIdHint?: ThreadId | null) =>
    threadIdHint !== undefined
      ? Effect.succeed(scopeKeyFor(threadIdHint))
      : store.read((db) => db.prepare<[string], { threadId: ThreadId | null }>(
        'SELECT thread_id AS threadId FROM messages WHERE id = ?',
      ).get(id)?.threadId ?? null).pipe(
        Effect.map(scopeKeyFor),
        Effect.orElseSucceed(() => scopeKeyFor(null)),
      )

  const run = (id: MessageId, threadIdHint?: ThreadId | null) => resolveScopeKey(id, threadIdHint).pipe(
    Effect.flatMap((scopeKey) => Effect.acquireUseRelease(
      Effect.sync(() => {
        const existing = pendingRuns.get(id)
        if (existing) return { queued: existing, owner: false }
        const queued: QueuedRun = { scopeKey, state: 'waiting', steered: Deferred.makeUnsafe(), result: Deferred.makeUnsafe() }
        pendingRuns.set(id, queued)
        scheduler.enterForeground(id)
        queueChanged()
        return { queued, owner: true }
      }),
      ({ queued, owner }) => owner ? Effect.raceFirst(runTurn(id, queued), Deferred.await(queued.steered)) : Deferred.await(queued.result),
      ({ queued, owner }, exit) => owner ? Effect.sync(() => {
        pendingRuns.delete(id)
        scheduler.leaveForeground(id)
        queueChanged()
      }).pipe(Effect.andThen(Deferred.done(queued.result, exit))) : Effect.void,
    )),
  )

  const steerTurn: BrainService['Service']['steerTurn'] = Effect.fnUntraced(function* ({ messageId, threadId }) {
    const declined = (reason: NonNullable<SteerBrainResult['reason']>, targetMessageId: MessageId | null = null): SteerBrainResult =>
      ({ steered: false, messageId, targetMessageId, reason })
    const queued = pendingRuns.get(messageId)
    if (queued?.state !== 'waiting') return declined('not_waiting')
    const context = yield* conversation.brainContext(messageId)
    const { message } = context
    if (threadId !== undefined && threadId !== message.threadId) return declined('scope_mismatch')
    const target = activeScopeRuns.get(scopeKeyFor(message.threadId))
    if (!target || !canSteer(target)) return declined('no_active_turn')
    const clock = yield* Clock.Clock
    const prompt = buildUserPrompt(context)
    const settled = Deferred.makeUnsafe<void>()

    // Keep the claim and SDK outcome together even if the HTTP caller disconnects.
    return yield* Effect.uninterruptible(Effect.gen(function* () {
      if (pendingRuns.get(messageId) !== queued || queued.state !== 'waiting') return declined('not_waiting')
      const controls = target.controls
      if (target.message.threadId !== message.threadId) return declined('scope_mismatch')
      if (activeScopeRuns.get(target.scopeKey) !== target || target.message.id === messageId
        || !canSteer(target) || !controls) return declined('no_active_turn')
      const startedAt = clock.currentTimeMillisUnsafe()
      queued.state = 'steering'
      queued.claim = settled
      target.steers.add(settled)
      return yield* Effect.gen(function* () {
        const accepted = yield* Effect.tryPromise(() => controls.steer(prompt)).pipe(Effect.orElseSucceed(() => false))
        if (!accepted) return declined('not_accepted', target.message.id)
        queued.state = 'steered'
        queueChanged()
        target.recordSteer(message, startedAt)
        yield* conversation.acknowledgeMessage(message, { note: '已手动插队并入当前推理回合' })
        return { steered: true, messageId, targetMessageId: target.message.id }
      }).pipe(Effect.ensuring(Effect.sync(() => {
        if (queued.state === 'steered') {
          Deferred.doneUnsafe(queued.steered, Effect.succeed({ status: 'acknowledged', messageId }))
        } else {
          queued.state = 'waiting'
        }
        queued.claim = undefined
        target.steers.delete(settled)
        Deferred.doneUnsafe(settled, Effect.void)
      })))
    }))
  })

  const followMessages = (scope: Scope.Scope) => Effect.gen(function* () {
    const { maxSeq } = yield* store.eventBounds
    yield* store.followEvents(maxSeq).pipe(
      Stream.runForEach((event) => {
        const summary = event.summary
        const isUserMessage = event.type === 'message.created' && summary && typeof summary === 'object'
          && 'role' in summary && summary.role === 'user'
        if (!isUserMessage) return Effect.void
        const threadIdHint = 'threadId' in summary
          ? summary.threadId === null ? null
            : typeof summary.threadId === 'string' ? ThreadId.make(summary.threadId) : undefined
          : undefined
        return Effect.forkIn(run(MessageId.make(event.entityId), threadIdHint).pipe(Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.void
          const squashed = Cause.squash(cause)
          const reason = squashed instanceof Error && squashed.message
            ? squashed.message
            : 'Brain could not complete this turn'
          return store.write((tx) => tx.appendEvent({
            type: 'brain.failed', entityId: event.entityId, version: 1,
            summary: { messageId: event.entityId, reason,
              ...(squashed instanceof InferenceError && squashed.model ? { model: squashed.model } : {}) },
          })).pipe(Effect.ignore)
        })), scope, { startImmediately: true }).pipe(Effect.asVoid)
      }),
      Effect.forkScoped,
    )
  })

  const abortTurn: BrainService['Service']['abortTurn'] = (input) => Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const targetRun = input?.messageId
      ? [...activeScopeRuns.values()].find((candidate) => candidate.message.id === input.messageId)
      : input?.threadId !== undefined
        ? activeScopeRuns.get(input.threadId ?? '__main__')
        : activeScopeRuns.get('__main__') ?? activeScopeRuns.values().next().value
    if (!targetRun) return { aborted: false, messageId: null }
    targetRun.abortedAt ??= clock.currentTimeMillisUnsafe()
    queueChanged()
    const controls = targetRun.controls
    if (controls) yield* Effect.promise(() => controls.abort().catch(() => {}))
    return { aborted: true, messageId: targetRun.message.id }
  })

  return { run, followMessages, abortTurn, steerTurn, queueSnapshot }
}
