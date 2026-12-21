import { Cause, Effect, Queue, Stream } from 'effect'
import type { Connection, SqliteStore, WriteTransaction } from '../../platform/sqlite-store.js'
import { withConnectorsConfigLock } from '../connectors/config.js'
import type { AmbientContextService } from '../connectors/domain.js'
import { TOKEN_BUDGET_EXHAUSTED_MESSAGE } from '../brain/domain.js'
import type { ProactiveAgentBridge } from './agent.js'
import { dirtyVector, readProgress, setWake } from './checkpoint.js'
import { mainStatus } from './context.js'
import { buildWakeBriefing, interpretProactiveReply } from './decision.js'
import { commitDelivery, notifyDelivery, syncPendingDeliveries } from './delivery.js'
import { dailyUsage, gate, logicalDay, ringAvailable, type GatePorts } from './gate.js'
import { beginRun, diagnostics, finishRun, recordUsage } from './ledger.js'
import { readProactivePreferencesFile } from './preference-file.js'
import { fadeEligibleTodos } from './reducer.js'
import { readPreferences } from './preferences.js'
import { authorizedFeeds, type ProactiveService } from './service.js'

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
  readonly directory: string
  readonly project: ProactiveService['Service']['project']
  readonly hasStreams: () => boolean
}

export function makeProactiveWorker(ports: WorkerPorts, options: ProactiveWorkerOptions) {
  const { store, ambient, agent, directory } = ports
  const now = options.now ?? (() => new Date())
  const sleep = options.sleep ?? ((ms) => Effect.sleep(Math.max(1, ms)))
  const delay = options.debounceMs ?? 15_000
  const maxDelay = options.maxDebounceMs ?? 60_000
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
    if (await write((tx) => fadeEligibleTodos(tx, now()))) {
      await Effect.runPromise(ports.project()).catch(() => undefined)
    }
  }

  async function evaluate(patrol: boolean, attempts: number, signal: AbortSignal): Promise<number | undefined> {
    const firstMarkdown = await preferences()
    const guard = await write(({ db }) => {
      const hold = gate(db, now(), ports, firstMarkdown, options.tokenCap)
      if (hold) setWake(db, hold.wakeAt)
      return hold
    })
    if (guard) return guard.wakeAt
    const auth = await authorization(signal)
    const markdown = await preferences()
    const prepared = await write(({ db }) => {
      const time = now()
      const hold = gate(db, time, ports, markdown, options.tokenCap)
      if (hold) {
        setWake(db, hold.wakeAt)
        return { hold }
      }
      const snapshot = buildWakeBriefing(db, time, auth.sources, patrol, markdown)
      const used = dailyUsage(db, logicalDay(time).dayKey)
      const costBudgetMicroUsd = Math.floor(readPreferences(db, time).dailyUsdCap * 1_000_000) - used.microUsd
      return { snapshot, run: beginRun(db, time, snapshot), tokenBudget: options.tokenCap - used.effective, costBudgetMicroUsd }
    })
    if (prepared.hold) return prepared.hold.wakeAt
    const { snapshot, run, tokenBudget, costBudgetMicroUsd } = prepared
    let notes: string | undefined
    const finish = (db: Connection, time: Date, status: 'quiet' | 'applied' | 'sent', reason: string | null) => {
      if (notes !== undefined) db.prepare('UPDATE proactive_checkpoint SET briefing_notes = ? WHERE id = 1').run(notes)
      if (patrol) markPatrol(db, time)
      finishRun(db, run, time, status, reason)
    }
    try {
      if (!patrol && !snapshot.feedIds.length) {
        await write(({ db }) => finish(db, now(), 'quiet', 'no_new_feed'))
        return
      }
      const result = await agent.run({
        runId: run.id, prompt: snapshot.prompt, tokenBudget, costBudgetMicroUsd,
        onUsage: (value) => {
          // Commit completed responses before an abort can settle the outer turn or close the store.
          if (!signal.aborted) Effect.runSync(store.write(({ db }) => recordUsage(db, run, value)))
        },
        checkpoint: (value) => { notes = value },
      }, AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 5 * 60_000)]))
      signal.throwIfAborted()
      const reply = interpretProactiveReply(result.text)
      const commit = (tx: WriteTransaction, currentAuth: string, currentMarkdown: string) => {
        const currentTime = now()
        const reason = currentAuth !== auth.identity || dirtyVector(tx.db).preferenceRev !== snapshot.seen.preferenceRev
          || currentMarkdown !== markdown ? 'preferences_changed'
          : reply && mainStatus(tx.db).seq !== snapshot.mainSeq ? 'stale_main' : null
        const hold = reply ? gate(tx.db, currentTime, ports, currentMarkdown) : undefined
        if (reason || hold) {
          finishRun(tx.db, run, currentTime, 'obsolete', reason ?? hold!.reason)
          const wakeAt = reason ? currentTime.getTime() + Math.max(delay, 1000) : hold!.wakeAt
          setWake(tx.db, wakeAt)
          return { wakeAt }
        }
        const mode = reply?.mode === 'ring' && options.allowRing !== false && ringAvailable(tx.db, currentTime) ? 'ring' : 'quiet'
        const delivery = reply ? commitDelivery(tx, currentTime, run.id, reply.content, mode, ports.hasStreams) : null
        finish(tx.db, currentTime, delivery ? 'sent' : notes ? 'applied' : 'quiet', reply && !delivery ? 'duplicate' : null)
        return { delivery }
      }
      const settle = () => withConnectorsConfigLock(directory, async () => {
        const { identity } = await authorization(signal)
        const latest = await preferences()
        signal.throwIfAborted()
        return write((tx) => commit(tx, identity, latest))
      })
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
        finishRun(db, run, now(), 'failed', reason, attempts + 1)
        setWake(db, wakeAt)
      })
      return wakeAt
    }
  }

  return {
    runs: () => read((db) => diagnostics(db, now())),
    start: () => Effect.gen(function* () {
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
          || event.type === 'brain.failed' || event.type === 'proactive.changed') return Queue.offer(wakes, undefined)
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
          evaluate(ms >= nextPatrol, progress.attempts > retries.length ? 0 : progress.attempts, signal))) ?? 0
      }).pipe(Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause) : sleep(1000)))).pipe(Effect.forkScoped)
    }),
  }
}
