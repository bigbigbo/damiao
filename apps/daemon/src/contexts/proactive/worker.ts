import { randomUUID } from 'node:crypto'
import type { WorldFactCandidateInput, WorldFactCandidateRef } from '@damiao/contracts'
import { Cause, Effect, Queue, Result, Stream, type Context } from 'effect'
import type { Connection, SqliteStore, WriteTransaction } from '../../platform/sqlite-store.js'
import { withConnectorsConfigLock } from '../connectors/config.js'
import type { AmbientContextService } from '../connectors/domain.js'
import { TOKEN_BUDGET_EXHAUSTED_MESSAGE } from '../brain/domain.js'
import type { ProactiveAgentBridge } from './agent.js'
import { dirtyVector, readProgress, setWake } from './checkpoint.js'
import { mainStatus } from './context.js'
import { interpretProactiveReply, readWakeBatch, renderWakeBriefing } from './decision.js'
import { WAKE_THRESHOLD, type NativeDecision } from './decision-native.js'
import { buildStage1State } from './decision-state.js'
import { commitDelivery, notifyDelivery, syncPendingDeliveries } from './delivery.js'
import { expireCandidates, insertPreparedCandidates, maxCandidatesPerRun, prepareCandidates } from './fact-candidates.js'
import { dailyUsage, gate, logicalDay, ringAvailable, type GatePorts } from './gate.js'
import { beginRun, diagnostics, finishRun, recordUsage } from './ledger.js'
import { readProactivePreferencesFile } from './preference-file.js'
import { fadeEligibleTodos } from './reducer.js'
import { readPreferences } from './preferences.js'
import { authorizedFeeds, changed, type ProactiveService } from './service.js'

const PATROL = 2 * 60 * 60_000
const RETRY = [60_000, 5 * 60_000, 20 * 60_000] as const

export interface ProactiveWorkerOptions {
  readonly now?: () => Date
  readonly sleep?: (ms: number) => Effect.Effect<void>
  readonly patrolMs?: number
  readonly debounceMs?: number
  readonly maxDebounceMs?: number
  readonly retryMs?: readonly [number, number, number]
  readonly timeoutMs?: number
  readonly allowRing?: boolean
  readonly tokenCap: number
}

interface WorkerPorts extends GatePorts {
  readonly store: SqliteStore['Service']
  readonly ambient: AmbientContextService['Service']
  readonly agent: ProactiveAgentBridge
  readonly decision: NativeDecision['Service']
  readonly directory: string
  readonly piAgentDir?: string
  readonly project: ProactiveService['Service']['project']
  readonly hasStreams: () => boolean
}

export function makeProactiveWorker(ports: WorkerPorts, options: ProactiveWorkerOptions & { readonly now: () => Date }) {
  const { store, ambient, agent, decision, directory, piAgentDir } = ports
  const { now } = options
  const sleep = options.sleep ?? ((ms) => Effect.sleep(Math.max(1, ms)))
  const delay = options.debounceMs ?? 60_000
  const maxDelay = options.maxDebounceMs ?? 180_000
  const patrolMs = options.patrolMs ?? PATROL
  const retries = options.retryMs ?? RETRY
  const read = <A>(f: (db: Connection) => A) => Effect.runPromise(store.read(f))
  const write = <A>(f: (tx: WriteTransaction) => A) => Effect.runPromise(store.write(f))
  const authorization = (signal: AbortSignal) => Effect.runPromise(authorizedFeeds(ambient), { signal })
  const preferences = async () => await readProactivePreferencesFile(directory) ?? ''

  const syncPending = (signal: AbortSignal) => agent.withMainSession((sync) => syncPendingDeliveries(store, sync), signal)
  const markPatrol = (db: Connection, time: Date) =>
    db.prepare('UPDATE proactive_checkpoint SET last_patrol_at = ? WHERE id = 1').run(time.toISOString())

  async function maintain(signal: AbortSignal) {
    if (!ports.activeTurns()) await syncPending(signal).catch(() => undefined)
    if (await write((tx) => {
      const time = now()
      if (expireCandidates(tx.db, time)) changed(tx, 'fact_candidates')
      return fadeEligibleTodos(tx, time)
    })) {
      await Effect.runPromise(ports.project()).catch(() => undefined)
    }
  }

  const remaining = (db: Connection, time: Date) => {
    const used = dailyUsage(db, logicalDay(time).dayKey)
    return {
      tokenBudget: options.tokenCap - used.effective,
      costBudgetMicroUsd: Math.floor(readPreferences(db, time).dailyUsdCap * 1_000_000) - used.microUsd,
    }
  }
  const startMain = (db: Connection, time: Date, snapshot: ReturnType<typeof readWakeBatch>, markdown: string,
    link?: Parameters<typeof beginRun>[4]) => ({
    prompt: !snapshot.patrol && !snapshot.feedIds.length ? null : renderWakeBriefing(db, time, snapshot, markdown),
    startedAt: time, run: beginRun(db, time, snapshot, 'main', link), ...remaining(db, time),
  })

  async function evaluate(patrol: boolean, attempts: number, context: Context.Context<never>, signal: AbortSignal): Promise<number | undefined> {
    const runEffect = Effect.runPromiseWith(context)
    const firstMarkdown = await preferences()
    const initial = await write(({ db }) => {
      const time = now()
      const hold = gate(db, time, ports, firstMarkdown, options.tokenCap)
      if (hold) {
        setWake(db, hold.wakeAt)
        return { hold }
      }
      return { engine: readPreferences(db, time).engine }
    })
    if (initial.hold) return initial.hold.wakeAt
    const selected = patrol || initial.engine === 'main' ? undefined
      : await runEffect(decision.select(initial.engine, directory, piAgentDir), { signal })
    const withCurrentAuth = <A>(use: (tx: WriteTransaction, auth: Awaited<ReturnType<typeof authorization>>, text: string) => A) =>
      withConnectorsConfigLock(directory, async () => {
        const auth = await authorization(signal)
        const text = await preferences()
        return write((tx) => {
          signal.throwIfAborted()
          return use(tx, auth, text)
        })
      })
    const prepared = await withCurrentAuth(({ db }, auth, markdown) => {
      const time = now()
      const hold = gate(db, time, ports, markdown, options.tokenCap)
      if (hold) {
        setWake(db, hold.wakeAt)
        return { hold }
      }
      if (!patrol && initial.engine !== readPreferences(db, time).engine) return { hold: { wakeAt: time.getTime() } }
      const snapshot = readWakeBatch(db, time, auth.sources, patrol)
      let decisionFallback: string | undefined
      if (!patrol && snapshot.feedIds.length && initial.engine !== 'main') {
        if (selected) {
          const input = buildStage1State(selected.provider, db, time, snapshot.feeds, snapshot.briefingNotes, markdown)
          const budget = remaining(db, time)
          if (input && input.upper.microUsd <= budget.costBudgetMicroUsd
            && input.upper.input + input.upper.output <= budget.tokenBudget) {
            return { snapshot, identity: auth.identity, markdown,
              screen: { input, ask: selected.ask, run: beginRun(db, time, snapshot, selected.provider) } }
          }
          decisionFallback = input ? 'decision_budget_reserve' : 'input_too_large'
        } else if (initial.engine !== 'auto') {
          decisionFallback = 'decision_credentials_missing'
        }
      }
      return { snapshot, identity: auth.identity, markdown, main: startMain(db, time, snapshot, markdown,
        decisionFallback ? { decisionFallback } : undefined) }
    })
    if (prepared.hold) return prepared.hold.wakeAt
    const { snapshot, identity, markdown } = prepared
    const preferencesChanged = (currentIdentity: string, currentMarkdown: string, preferenceRev: number) =>
      currentIdentity !== identity || currentMarkdown !== markdown || preferenceRev !== snapshot.seen.preferenceRev
    let main = prepared.main
    if (prepared.screen) {
      const { input, ask, run } = prepared.screen
      const screened = await runEffect(Effect.result(ask(input, ({ input, output, microUsd }) => {
        if (!signal.aborted) Effect.runSync(store.write(({ db }) => recordUsage(db, run, {
          input, output, cacheRead: 0, cacheWrite: 0, total: input + output, effective: input + output, costMicroUsd: microUsd,
        })))
      })), { signal })
      const outcome = await withCurrentAuth(({ db }, currentAuth, latest) => {
        const time = now()
        const vector = dirtyVector(db)
        const yes = Result.isSuccess(screened) ? screened.success : undefined
        const stale = preferencesChanged(currentAuth.identity, latest, vector.preferenceRev) ? 'preferences_changed'
          : mainStatus(db).seq !== snapshot.mainSeq || vector.focusRev !== snapshot.seen.focusRev
            || vector.todoRev !== snapshot.seen.todoRev || vector.factsRev !== snapshot.seen.factsRev ? 'stale_screen_context' : null
        if (stale) {
          finishRun(db, run, time, 'obsolete', stale, { yes })
          const wakeAt = time.getTime() + Math.max(delay, 1000)
          setWake(db, wakeAt)
          return { wakeAt }
        }
        if (yes !== undefined && yes < WAKE_THRESHOLD) {
          finishRun(db, run, time, 'quiet', 'filtered_by_decision', { yes })
          return {}
        }
        const failure = Result.isFailure(screened) ? screened.failure.reason : undefined
        finishRun(db, run, time, failure ? 'failed' : 'quiet', failure ?? 'decision_passed', { consume: false, yes })
        const hold = gate(db, time, ports, latest, options.tokenCap)
        if (hold) {
          setWake(db, hold.wakeAt)
          return { wakeAt: hold.wakeAt }
        }
        return { main: startMain(db, time, snapshot, latest, { screeningRunId: run.id }) }
      })
      if (!outcome.main) return outcome.wakeAt
      main = outcome.main
    }
    const { run, startedAt, prompt, tokenBudget, costBudgetMicroUsd } = main!
    const staged = new Map<string, WorldFactCandidateInput>()
    let notes: string | undefined
    const finish = (db: Connection, time: Date, status: 'quiet' | 'applied' | 'sent', reason: string | null) => {
      if (notes !== undefined) db.prepare('UPDATE proactive_checkpoint SET briefing_notes = ? WHERE id = 1').run(notes)
      if (patrol) markPatrol(db, time)
      finishRun(db, run, time, status, reason)
    }
    try {
      signal.throwIfAborted()
      if (prompt === null) {
        await write(({ db }) => finish(db, now(), 'quiet', 'no_new_feed'))
        return
      }
      const result = await agent.run({
        runId: run.id, startedAt, prompt, tokenBudget, costBudgetMicroUsd,
        feeds: snapshot.feeds.map(({ id, occurredAt }) => ({ id, occurredAt })),
        onUsage: (value) => {
          // Commit completed responses before an abort can settle the outer turn or close the store.
          if (!signal.aborted) Effect.runSync(store.write(({ db }) => recordUsage(db, run, value)))
        },
        checkpoint: (value) => { notes = value },
        proposeFact: (draft) => {
          if (!staged.has(draft.factKey) && staged.size >= maxCandidatesPerRun) return false
          staged.set(draft.factKey, draft)
          return true
        },
      }, AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 5 * 60_000)]))
      signal.throwIfAborted()
      const reply = interpretProactiveReply(result.text)
      const commit = (tx: WriteTransaction, currentAuth: string, currentMarkdown: string) => {
        const currentTime = now()
        const reason = preferencesChanged(currentAuth, currentMarkdown, dirtyVector(tx.db).preferenceRev) ? 'preferences_changed'
          : reply && mainStatus(tx.db).seq !== snapshot.mainSeq ? 'stale_main' : null
        const hold = reply ? gate(tx.db, currentTime, ports, currentMarkdown) : undefined
        if (reason || hold) {
          finishRun(tx.db, run, currentTime, 'obsolete', reason ?? hold!.reason)
          const wakeAt = reason ? currentTime.getTime() + Math.max(delay, 1000) : hold!.wakeAt
          setWake(tx.db, wakeAt)
          return { wakeAt }
        }
        const mode = reply?.mode === 'ring' && options.allowRing !== false && ringAvailable(tx.db, currentTime) ? 'ring' : 'quiet'
        const prepared = reply && staged.size
          ? prepareCandidates(tx.db, [...staged.values()], { runId: run.id, feeds: snapshot.feeds }, currentTime, randomUUID)
          : []
        const refs: WorldFactCandidateRef[] = prepared.map(({ id, factKey, summary, expiresAt, deadlineAt, sourceLabel }) => ({
          kind: 'world_fact_candidate', candidateId: id, factKey, summary, expiresAt, deadlineAt, sourceLabel,
        }))
        const delivery = reply ? commitDelivery(tx, currentTime, run.id, reply.content, mode, ports.hasStreams, refs) : null
        if (delivery && prepared.length) {
          insertPreparedCandidates(tx.db, delivery.message.id, prepared)
          changed(tx, 'fact_candidates')
        }
        finish(tx.db, currentTime, delivery ? 'sent' : notes ? 'applied' : 'quiet', reply && !delivery ? 'duplicate' : null)
        return { delivery }
      }
      const settle = () => withCurrentAuth((tx, auth, latest) => commit(tx, auth.identity, latest))
      const outcome = reply
        ? await agent.withMainSession(async (sync) => {
          const settled = await settle()
          if (settled.delivery) await syncPendingDeliveries(store, sync).catch(() => undefined)
          return settled
        }, signal)
        : await settle()
      if (outcome.delivery) await notifyDelivery(outcome.delivery, result.name)
      return outcome.wakeAt
    } catch (error) {
      if (signal.aborted) return
      const message = error instanceof Error ? error.message : null
      const reason = message === 'invalid_proactive_reply' ? 'invalid_reply' : message === TOKEN_BUDGET_EXHAUSTED_MESSAGE ? 'over_budget' : 'provider_failed'
      const retry = retries[attempts]
      const wakeAt = reason === 'over_budget' ? logicalDay(now()).end : retry === undefined ? undefined : now().getTime() + retry
      await write(({ db }) => {
        if (patrol && wakeAt === undefined) markPatrol(db, now())
        finishRun(db, run, now(), 'failed', reason, { attempts: attempts + 1 })
        setWake(db, wakeAt)
      })
      return wakeAt
    } finally {
      staged.clear()
    }
  }

  return {
    runs: () => read((db) => diagnostics(db, now())),
    start: () => Effect.gen(function* () {
      const context = yield* Effect.context<never>()
      const wakes = yield* Queue.sliding<void>(1)
      const bounds = yield* store.eventBounds
      yield* store.write(({ db }) => {
        db.prepare('UPDATE proactive_checkpoint SET last_patrol_at = COALESCE(last_patrol_at, ?) WHERE id = 1').run(now().toISOString())
        db.prepare("UPDATE decision_runs SET status = 'failed', reason = 'interrupted', finished_at = ? WHERE status = 'running'")
          .run(now().toISOString())
      })
      yield* Effect.promise(maintain)
      const initial = yield* store.read(readProgress)
      let holdUntil = initial.wakeAt ? Date.parse(initial.wakeAt) : 0
      let nextMaintenance = now().getTime() + patrolMs
      let lastFeed = initial.consumed.feedSeq
      let preferenceRev = initial.vector.preferenceRev
      let firstDirty: number | undefined
      let debounceUntil = 0
      const noteDirty = (ms: number) => {
        firstDirty ??= ms
        debounceUntil = Math.min(firstDirty + maxDelay, ms + delay)
      }
      yield* store.followEvents(bounds.maxSeq).pipe(Stream.runForEach((event) => {
        if (event.type === 'connectors.synced' || event.type === 'message.created' || event.type === 'message.read'
          || event.type === 'brain.failed' || (event.type === 'proactive.changed' && event.entityId !== 'fact_candidates')) {
          return Queue.offer(wakes, undefined)
        }
        return Effect.void
      }), Effect.forkScoped)
      yield* Effect.forever(Effect.gen(function* () {
        const progress = yield* store.read(readProgress)
        const ms = now().getTime()
        if (progress.vector.preferenceRev !== preferenceRev) {
          preferenceRev = progress.vector.preferenceRev
          holdUntil = 0
        }
        const dirty = progress.vector.feedSeq > progress.consumed.feedSeq
        if (!dirty) {
          firstDirty = undefined
          debounceUntil = 0
        } else if (lastFeed !== progress.vector.feedSeq) {
          noteDirty(ms)
        }
        lastFeed = progress.vector.feedSeq
        const nextPatrol = Date.parse(progress.lastPatrolAt!) + patrolMs
        const nextFeed = dirty && progress.attempts <= retries.length ? debounceUntil || ms : Infinity
        const nextRun = holdUntil || Math.min(nextFeed, nextPatrol)
        const wakeAt = Math.min(nextRun, nextMaintenance)
        yield* store.write(({ db }) => {
          if (dirtyVector(db).preferenceRev === progress.vector.preferenceRev) setWake(db, holdUntil || undefined)
        })
        if (wakeAt > ms) {
          yield* Effect.raceFirst(Queue.take(wakes), sleep(wakeAt - ms))
          return
        }
        if (ms >= nextMaintenance) {
          nextMaintenance = ms + patrolMs
          yield* Effect.promise(maintain)
        }
        if (ms < nextRun) return
        firstDirty = undefined
        debounceUntil = 0
        holdUntil = (yield* Effect.promise((signal) =>
          evaluate(ms >= nextPatrol, progress.attempts > retries.length ? 0 : progress.attempts, context, signal))) ?? 0
      }).pipe(Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause) : sleep(1000)))).pipe(Effect.forkScoped)
    }),
  }
}
