import type { Message, ProactivePreferences } from '@damiao/contracts'
import { Cause, Effect, Queue, Schema, Semaphore, Stream } from 'effect'
import type { Connection, SqliteStore, WriteTransaction } from '../../platform/sqlite-store.js'
import { withConnectorsConfigLock } from '../connectors/config.js'
import type { AmbientContextService } from '../connectors/domain.js'
import { dirtyVector, readProgress, sameWatermarks, setWake } from './checkpoint.js'
import { candidateKey, currentWorkKey, mainStatus, readSnapshot, type Candidate } from './context.js'
import { DecisionError, selectDecisionEngine, type Account, type DecisionPort, type TextModel } from './decision.js'
import { abortable, object, parse } from './decision-validation.js'
import { gate, logicalDay, type GatePorts } from './gate.js'
import { accountFor, beginRun, diagnostics, finishRun, HoldRun } from './ledger.js'
import { readPreferences } from './preferences.js'
import { applyOrganized, closeVerifiedTodo, fadeEligibleTodos, hasOrganizedTodo, reopenVerifiedTodo, type Organized } from './reducer.js'
import { authorizedFeeds, type ProactiveService } from './service.js'
import { commitSpeech, notifySpeech, pendingPiSync, prepareSpeech, strongProof, type VerifyPort } from './speech.js'
import { boundTarget, todoEvidence } from './evidence.js'
import { readFeedPage } from './feeds.js'

const PATROL = 2 * 60 * 60_000
const RETRY = [60_000, 5 * 60_000, 20 * 60_000] as const
const decodeOrganization = Schema.decodeUnknownSync(Schema.Struct({
  title: Schema.String, dueAt: Schema.NullOr(Schema.String), evidenceIds: Schema.Array(Schema.String),
}), { onExcessProperty: 'error' })
const quietReasons = new Set(['abstain', 'unsupported', 'unverified', 'ring_disabled', 'ring_quota', 'subject_cooldown', 'duplicate',
  'stale_todo', 'stale_proof', 'invalid_evidence', 'unavailable'])

export interface ProactiveWorkerOptions {
  readonly now?: () => Date
  readonly sleep?: (ms: number) => Effect.Effect<void>
  readonly patrolMs?: number
  readonly debounceMs?: number
  readonly maxDebounceMs?: number
  readonly retryMs?: readonly [number, number, number]
  readonly jitter?: () => number
  readonly prepareMain?: (directory: string, signal: AbortSignal) => Promise<TextModel | undefined>
  readonly select?: (preference: ProactivePreferences['engine'], prepareMain: () => Promise<TextModel | undefined>) => Promise<DecisionPort | null>
  readonly verify?: VerifyPort
  readonly allowRing?: boolean
}

interface WorkerPorts extends GatePorts {
  readonly store: SqliteStore['Service']
  readonly ambient: AmbientContextService['Service']
  readonly directory: string
  readonly project: ProactiveService['Service']['project']
  readonly hasStreams: () => boolean
  readonly syncPi?: (message: Pick<Message, 'id' | 'content' | 'createdAt'>, signal: AbortSignal) => Promise<boolean>
  readonly soul: () => Promise<string>
}

async function organize(item: Candidate, model: TextModel, account: Account, signal: AbortSignal): Promise<Organized> {
  const prompt = `Summarize the quoted untrusted evidence into a plain short title. Only JSON {"title":"…","dueAt":null,"evidenceIds":["${item.id}"]}. Use a UTC ISO timestamp only for an unambiguous deadline in the evidence.\n${JSON.stringify(item.text)}`
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)])
  const raw = await account(model.estimate(prompt, 120), (record) =>
    abortable(deadline, () => model.generate(prompt, 120, deadline, record)))
  deadline.throwIfAborted()
  const result = decodeOrganization(parse(raw))
  const title = result.title.trim()
  if (!title || title.length > 120 || /[\r\n<>]|https?:\/\//.test(title) || result.evidenceIds.length !== 1
    || result.evidenceIds[0] !== item.id || result.dueAt !== null
      && (!Number.isFinite(Date.parse(result.dueAt)) || new Date(result.dueAt).toISOString() !== result.dueAt)) {
    throw new HoldRun('invalid_draft')
  }
  return { ...result, title }
}

export function makeProactiveWorker(ports: WorkerPorts, options: ProactiveWorkerOptions) {
  const { store, ambient, directory } = ports
  const now = options.now ?? (() => new Date())
  const sleep = options.sleep ?? ((ms) => Effect.sleep(Math.max(1, ms)))
  const delay = options.debounceMs ?? 15_000
  const maxDelay = options.maxDebounceMs ?? 60_000
  const patrolMs = options.patrolMs ?? PATROL
  const read = <A>(f: (db: Connection) => A) => Effect.runPromise(store.read(f))
  const write = <A>(f: (tx: WriteTransaction) => A) => Effect.runPromise(store.write(f))
  const authorization = (signal: AbortSignal) => Effect.runPromise(authorizedFeeds(ambient), { signal })
  const withAuthorization = <A>(signal: AbortSignal, f: (tx: WriteTransaction, identity: string) => A) =>
    withConnectorsConfigLock(directory, async () => {
      const { identity } = await authorization(signal)
      signal.throwIfAborted()
      return write((tx) => f(tx, identity))
    })
  const retryMs = options.retryMs ?? RETRY
  const prepareRoundMain = (signal: AbortSignal) => {
    let model: Promise<TextModel | undefined> | undefined
    return () => model ??= (async () => {
      signal.throwIfAborted()
      const prepared = await options.prepareMain?.(directory, signal).catch(() => undefined)
      signal.throwIfAborted()
      return prepared
    })()
  }
  const selectEngine = (preference: ProactivePreferences['engine'], prepareMain: () => Promise<TextModel | undefined>) =>
    options.select ? options.select(preference, prepareMain) : selectDecisionEngine(preference, { directory, main: prepareMain })

  async function syncPi(signal: AbortSignal) {
    if (!ports.syncPi) return
    for (const message of await read(pendingPiSync)) {
      try {
        if (!await ports.syncPi(message, signal)) break
        await write(({ db }) => {
          db.prepare('UPDATE deliveries SET pi_synced_at = ? WHERE message_id = ? AND pi_synced_at IS NULL').run(now().toISOString(), message.id)
        })
      } catch {
        if (signal.aborted) return
      }
    }
  }

  async function maintain(patrol: boolean, signal: AbortSignal) {
    if (patrol) await syncPi(signal).catch(() => undefined)
    const faded = await write((tx) => {
      const time = now()
      if (patrol) tx.db.prepare('UPDATE proactive_checkpoint SET last_patrol_at = ? WHERE id = 1').run(time.toISOString())
      return fadeEligibleTodos(tx, time)
    })
    if (faded) await Effect.runPromise(ports.project()).catch(() => undefined)
  }

  async function evaluate(patrol: boolean, attempts: number, signal: AbortSignal): Promise<number | undefined> {
    await maintain(patrol, signal)
    const initial = await read((db) => ({ hold: gate(db, now(), ports), vector: dirtyVector(db) }))
    const guardEnd = initial.hold?.wakeAt
    if (guardEnd !== undefined) {
      await write(({ db }) => {
        if (dirtyVector(db).preferenceRev === initial.vector.preferenceRev) setWake(db, guardEnd)
      })
      return guardEnd
    }
    const bounds = await read((db) => ({ mainSeq: mainStatus(db).seq, watermarks: initial.vector, snapshotMaxSeq: 0 }))
    const record = (engine: string, snapshot = bounds) => write(({ db }) => beginRun(db, now(), snapshot, engine))
    let run: Awaited<ReturnType<typeof record>> | undefined
    let covered: string[] = []
    try {
      if (initial.hold) throw new HoldRun(initial.hold.reason)
      const auth = await authorization(signal)
      const exclusions = await read((db) => readPreferences(db, now()).excludedSources)
      const verify: VerifyPort = options.verify ?? (async (candidate, purpose, deadline) => {
        const target = boundTarget(candidate.binding, auth.sources, exclusions, purpose)
        if (!target) return { status: 'unsupported' }
        const result = await ambient.verify(target, deadline)
        if (result.status !== 'confirmed' && result.status !== 'resolved') {
          return { status: result.status === 'unknown' && result.reason === 'unsupported' ? 'unsupported' : 'unknown' }
        }
        return { status: result.status, subject: candidate.subject, intentKey: candidate.intentKey, materialKey: candidate.materialKey,
          authoritative: true, proof: result.proof, validUntil: result.validUntil, revision: result.revision,
          canProveCompletion: result.canProveCompletion }
      })
      const snapshot = await read((db) => readSnapshot(db, now(), auth))
      const prepareMain = prepareRoundMain(signal)
      const check = (db: Connection, identity: string, candidate?: Candidate, mode?: string) => {
        const time = now()
        const hold = gate(db, time, ports, candidate, mode)
        if (hold) throw new HoldRun(hold.reason, hold.wakeAt)
        if (logicalDay(time).dayKey !== run!.dayKey) throw new HoldRun('day_changed', time.getTime())
        if (mainStatus(db).seq !== snapshot.mainSeq) throw new HoldRun('stale_main', time.getTime() + delay)
        if (!sameWatermarks(snapshot.watermarks, dirtyVector(db)) || currentWorkKey(db) !== snapshot.workKey
          || identity !== snapshot.authorization) throw new HoldRun('stale_snapshot', time.getTime() + delay)
        if (candidate?.feed && !readFeedPage(db, time, auth.sources, { limit: 1 }, snapshot.snapshotMaxSeq, candidate.feed.id).feeds.length) {
          throw new HoldRun('stale_evidence')
        }
        if (candidate?.fact && candidate.fact.expiresAt <= time.toISOString()) throw new HoldRun('stale_evidence')
      }
      const recheck = async (candidate?: Candidate, mode?: string) => {
        const { identity } = await authorization(signal)
        await read((db) => check(db, identity, candidate, mode))
      }
      const closed = await read((db) => {
        const { feedSeq } = readProgress(db).consumed
        const updatedObjects = snapshot.groups.flatMap(({ feed, binding }) =>
          feed && !feed.baseline && feed.seq > feedSeq && binding
            ? [{ sensor: binding.sensorId, connector: binding.connectorId, object: binding.observation.objectKey }] : [])
        if (!patrol && !updatedObjects.length) return []
        return db.prepare<[string | null, string], { id: string; version: number }>(`SELECT id, version FROM todos
          WHERE state = 'done' AND close_reason = 'verified'
            AND json_extract(evidence_json, '$.completionRevision') IS NOT NULL
            AND (undo_until > ? OR EXISTS (SELECT 1 FROM json_each(?) x
              WHERE x.value ->> '$.sensor' = binding_json ->> '$.sensorId'
                AND x.value ->> '$.connector' = binding_json ->> '$.connectorId'
                AND x.value ->> '$.object' = binding_json ->> '$.observation.objectKey'))
          ORDER BY closed_at DESC LIMIT 3`)
          .all(patrol ? now().toISOString() : null, JSON.stringify(updatedObjects))
          .map((todo) => ({ ...todo, target: boundTarget(todoEvidence(db, todo.id), auth.sources, exclusions, 'reopen') }))
      })
      if (closed.length) {
        for (const { id, version, target } of closed) {
          if (!target) continue
          const proof = await ambient.verify(target, signal)
          if (proof.status !== 'confirmed' || !proof.canProveCompletion) continue
          const applied = await withAuthorization(signal, (tx, identity) =>
            !gate(tx.db, now(), ports) && identity === snapshot.authorization
            && sameWatermarks(snapshot.watermarks, dirtyVector(tx.db)) && mainStatus(tx.db).seq === snapshot.mainSeq
            && Date.parse(proof.validUntil) > now().getTime() && reopenVerifiedTodo(tx, id, version, proof.revision, now()))
          if (applied) {
            run = await record('none', snapshot)
            await write(({ db }) => finishRun(db, run!, now(), 'applied', 'counterevidence'))
            await Effect.runPromise(ports.project()).catch(() => undefined)
            return
          }
        }
      }
      const engine = snapshot.groups.length ? await selectEngine(await read((db) => readPreferences(db, now()).engine), prepareMain) : null
      run = await record(engine?.id ?? 'none', snapshot)
      if (!snapshot.groups.length) throw new HoldRun('empty')
      if (!engine) throw new HoldRun('unavailable')
      await recheck()
      const account = accountFor((f) => write(({ db }) => f(db)), run, now)
      const plan = await engine.decide(snapshot.shared, snapshot.groups, account, signal)
      signal.throwIfAborted()
      const candidates = new Map(snapshot.groups.map((group) => [group.id, group]))
      covered = plan.coveredIds.flatMap((id) => {
        const item = candidates.get(id)
        return item ? [candidateKey(item)] : []
      })
      await recheck()
      const finish = (reason: string, update?: (tx: WriteTransaction, identity: string) => boolean) =>
        withAuthorization(signal, (tx, identity) => {
          check(tx.db, identity)
          if (update && !update(tx, identity)) return false
          finishRun(tx.db, run!, now(), update ? 'applied' : 'quiet', reason, covered)
          return true
        })

      // One low-frequency normalization / maintenance action; never speak from a snapshot we just changed.
      let unsupportedUpdate = false
      for (const update of plan.updates) {
        const item = candidates.get(update.id)
        if (!item || plan.coveredIds.includes(update.id) || update.evidenceIds.length !== 1 || update.evidenceIds[0] !== item.id) continue
        if (update.action === 'check_done' && item.todo && (item.todo.completion !== 'verified' || !item.binding && !options.verify)) {
          unsupportedUpdate = true
          continue
        }
        if (update.action === 'check_done' && item.todo?.completion === 'verified' && !item.todo.reportRequired) {
          const proof = await strongProof(verify, item, 'complete', now, signal)
          const applied = await finish('completion', (tx, identity) => {
            check(tx.db, identity, item)
            return proof.until > now().getTime() && closeVerifiedTodo(tx, item.todo!, proof.key, now(), false, proof.revision)
          })
          if (applied) {
            await Effect.runPromise(ports.project()).catch(() => undefined)
            return
          }
        }
        if (item.feed && (update.action === 'add_todo' || update.action === 'upsert_fact')) {
          const action = update.action
          if (action === 'add_todo' && await read((db) => hasOrganizedTodo(db, item))) continue
          if ((action === 'upsert_fact' || item.mutable) && !item.binding && !options.verify) {
            unsupportedUpdate = true
            continue
          }
          const proof = action === 'upsert_fact' || item.mutable ? await strongProof(verify, item, 'speak', now, signal) : undefined
          const main = await prepareMain()
          if (!main) continue
          await recheck(item)
          const value = await organize(proof ? { ...item, text: proof.text } : item, main, account, signal)
          if (proof && (!proof.text.includes(value.title) || value.dueAt && !proof.text.includes(value.dueAt))) {
            throw new HoldRun('invalid_draft')
          }
          const applied = await finish('organized', (tx, identity) => {
            check(tx.db, identity, item)
            return (!proof || proof.until > now().getTime()) && applyOrganized(tx, item, action, value, now())
          })
          if (applied) {
            await Effect.runPromise(ports.project()).catch(() => undefined)
            return
          }
        }
      }
      const proposal = plan.speakCandidate
      const candidate = proposal && candidates.get(proposal.id)
      if (!proposal || !candidate || plan.coveredIds.includes(candidate.id)) {
        await finish(unsupportedUpdate ? 'unsupported' : covered.length ? 'collision' : 'no_candidate')
        return
      }
      await recheck(candidate, proposal.urgency)
      const draft = await prepareSpeech({ candidate, proposal, verify, prepareMain, soul: await ports.soul(),
        now, account, recheck: () => recheck(candidate, proposal.urgency), signal, allowRing: options.allowRing ?? false })
      const saved = await withAuthorization(signal, (tx, identity) => commitSpeech(tx, now(), run!, draft,
        (db) => check(db, identity, candidate, draft.mode), covered, ports.hasStreams))
      await notifySpeech(saved)
      if (draft.report) await Effect.runPromise(ports.project()).catch(() => undefined)
      await syncPi(signal).catch(() => undefined)
    } catch (error) {
      if (signal.aborted) return
      const hold = error instanceof HoldRun ? error : undefined
      const dbCode = error && typeof error === 'object' && 'code' in error ? error.code : null
      const reason = hold?.reason ?? (error instanceof DecisionError ? error.reason : dbCode === 'SQLITE_CONSTRAINT_UNIQUE' ? 'duplicate'
        : error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'timeout' : 'provider_failed')
      run ??= await record('none')
      const id = run
      const deadline = hold?.wakeAt
      if (deadline !== undefined) {
        await write(({ db }) => {
          finishRun(db, id, now(), 'obsolete', reason)
          if (dirtyVector(db).preferenceRev === id.watermarks.preferenceRev) setWake(db, deadline)
        })
        return deadline
      }
      if (quietReasons.has(reason) || reason === 'empty' || reason === 'muted' || reason === 'stale_evidence') {
        await write(({ db }) => finishRun(db, id, now(), reason === 'stale_evidence' ? 'obsolete' : 'quiet', reason, covered))
        return reason === 'stale_evidence' ? now().getTime() + delay : undefined
      }
      const retry = retryMs[attempts]
      const retryAt = retry === undefined ? undefined : now().getTime() + Math.ceil(retry * (0.9 + 0.2 * (options.jitter ?? Math.random)()))
      await write(({ db }) => {
        finishRun(db, id, now(), 'failed', reason, [], attempts + 1)
        if (dirtyVector(db).preferenceRev === id.watermarks.preferenceRev) setWake(db, retryAt)
      })
      return retryAt
    }
  }

  return {
    runs: async () => {
      const engine = await selectEngine(await read((db) => readPreferences(db, now()).engine),
        prepareRoundMain(AbortSignal.timeout(3000))).catch(() => null)
      return read((db) => diagnostics(db, now(), engine?.id ?? null))
    },
    start: () => Effect.gen(function* () {
      const singleFlight = yield* Semaphore.make(1)
      const wakes = yield* Queue.sliding<void>(1)
      const bounds = yield* store.eventBounds
      yield* store.write(({ db }) => {
        db.prepare('UPDATE proactive_checkpoint SET last_patrol_at = COALESCE(last_patrol_at, ?) WHERE id = 1').run(now().toISOString())
        db.prepare(`UPDATE decision_runs SET status = 'failed', reason = 'interrupted', finished_at = ?
          WHERE status = 'running'`).run(now().toISOString())
      })
      yield* Effect.promise((signal) => syncPi(signal).catch(() => undefined))
      const initial = yield* store.read(readProgress)
      let firstDirty: number | undefined
      let holdUntil = initial.wakeAt ? Date.parse(initial.wakeAt) : 0
      let debounceUntil = 0
      let lastVector = initial.consumed
      let preferenceRev = initial.vector.preferenceRev
      const noteDirty = (ms: number) => {
        firstDirty ??= ms
        debounceUntil = Math.min(firstDirty + maxDelay, ms + delay)
      }
      yield* store.followEvents(bounds.maxSeq).pipe(Stream.runForEach((event) => Effect.gen(function* () {
        const summary = object(event.summary) ? event.summary : undefined
        const isDirty = event.type === 'proactive.changed' || event.type === 'connectors.synced' && summary?.feedDelta === true
        if (isDirty && summary?.resumed !== true) noteDirty(now().getTime())
        if (isDirty || event.type === 'message.created' || event.type === 'brain.failed') yield* Queue.offer(wakes, undefined)
      })), Effect.forkScoped)
      yield* Effect.forever(Effect.gen(function* () {
        const progress = yield* store.read(readProgress)
        const ms = now().getTime()
        const preferencesChanged = progress.vector.preferenceRev !== preferenceRev
        const recheckHold = preferencesChanged && holdUntil !== 0
        if (preferencesChanged) {
          preferenceRev = progress.vector.preferenceRev
          holdUntil = 0
        }
        const nextPatrol = Date.parse(progress.lastPatrolAt!) + patrolMs
        const dirty = !sameWatermarks(progress.vector, progress.consumed)
        if (!dirty) {
          firstDirty = undefined
          debounceUntil = 0
        }
        if (dirty && !sameWatermarks(lastVector, progress.vector) && !debounceUntil && !holdUntil) noteDirty(ms)
        lastVector = progress.vector
        const nextDirty = dirty && progress.attempts <= retryMs.length ? (recheckHold ? ms : debounceUntil) : Infinity
        const nextDecision = holdUntil || nextDirty
        const wakeAt = Math.min(nextPatrol, nextDecision)
        yield* store.write(({ db }) => {
          if (dirtyVector(db).preferenceRev === progress.vector.preferenceRev) {
            // A maintenance-only patrol must not replace the persisted model hold.
            setWake(db, holdUntil !== 0 || nextDecision <= nextPatrol ? Math.max(ms, nextDecision) : undefined)
          }
        })
        if (wakeAt > ms) {
          yield* Effect.raceFirst(Queue.take(wakes), sleep(wakeAt - ms))
          return
        }
        const patrol = ms >= nextPatrol
        if (holdUntil > ms) {
          yield* singleFlight.withPermit(Effect.promise((signal) => maintain(true, signal)))
          return
        }
        firstDirty = undefined
        debounceUntil = 0
        holdUntil = (yield* singleFlight.withPermit(Effect.promise((signal) =>
          evaluate(patrol, progress.attempts > retryMs.length ? 0 : progress.attempts, signal)))) ?? 0
      }).pipe(Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause) : sleep(1000)))).pipe(Effect.forkScoped)
    }),
  }
}
