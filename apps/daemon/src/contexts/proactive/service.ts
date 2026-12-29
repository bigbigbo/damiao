import { Context, Effect, Layer, Semaphore } from 'effect'
import type {
  ConfirmWorldFactCandidateInput, DismissWorldFactCandidateInput,
  CreateProactiveTodo, ProactiveFeedQuery, ProactiveState, SetProactiveFocus, UpdateProactivePreferences,
  UpdateProactiveTodo, UpdateWorldFactInput, WorldFactCandidateQuery, WorldFactInput, MessageId,
} from '@damiao/contracts'
import { DaemonConfig } from '../../platform/config.js'
import { SqliteStore, type Connection, type WriteTransaction } from '../../platform/sqlite-store.js'
import { AmbientContextService } from '../connectors/domain.js'
import { appendActionReceipt, findActionReceipt, type TurnActionContext } from '../conversation/action-receipts.js'
import { dirtyVector, setWake } from './checkpoint.js'
import { confirmCandidate, dismissCandidate, expireCandidates, FactCandidateRejected, listCandidates } from './fact-candidates.js'
import { correctFact, dismissFact, listFacts, upsertFact } from './facts.js'
import { readFeedPage } from './feeds.js'
import { initializeProactivePreferencesFile, parseProactivePreferences, readProactivePreferencesFile } from './preference-file.js'
import { initializePreferences, readLegacyConfig, readPreferences, updatePreferences } from './preferences.js'
import { importLegacyTodos, preserveLegacyGoals, readLegacyFocus, writeProjection } from './projection.js'
import { createTodo, currentFocus, ensureHerdrTodo as ensureHerdrTodoRecord, focusById, listTodos, setFocus, todoById, updateTodo } from './state.js'

export function readState(db: Connection, now: Date): ProactiveState {
  return { todos: listTodos(db, now), focus: currentFocus(db), facts: listFacts(db, now), preferences: readPreferences(db, now) }
}

export function changed(tx: WriteTransaction, scope: 'todos' | 'focus' | 'facts' | 'preferences' | 'fact_candidates', version = 1, resumed = false) {
  if (scope === 'focus') tx.db.prepare('UPDATE proactive_checkpoint SET focus_rev = focus_rev + 1 WHERE id = 1').run()
  if (scope === 'facts') tx.db.prepare('UPDATE proactive_checkpoint SET facts_rev = facts_rev + 1 WHERE id = 1').run()
  if (scope === 'preferences') setWake(tx.db)
  tx.appendEvent({ type: 'proactive.changed', entityId: scope, version,
    summary: { scope, ...(resumed ? { resumed, fence: dirtyVector(tx.db) } : {}) } })
}

export const authorizedFeeds = (ambient: AmbientContextService['Service']) => Effect.gen(function* () {
  const [{ items }, connectors] = yield* Effect.all([ambient.listSensors(), ambient.listConnectorsV2()], { concurrency: 'unbounded' })
  const enabled = new Map(connectors.filter(({ config }) => config.enabled).map(({ descriptor, config }) => [descriptor.id, config]))
  const sources = items.flatMap(({ config, descriptor }) => {
    const connectorId = (config.connectorId === undefined ? descriptor.connectorId : config.connectorId) ?? null
    return config.enabled && (!connectorId || enabled.has(connectorId)) ? [{
      sensorId: descriptor.id, connectorId,
      bindingId: connectorId ? enabled.get(connectorId)?.bindingId ?? connectorId : undefined,
      generation: JSON.stringify([ambient.sensorRuntime.bindingGeneration(descriptor.id, connectorId),
        config.updatedAt, connectorId ? enabled.get(connectorId)?.updatedAt ?? null : null]),
    }] : []
  }).sort((a, b) => a.sensorId.localeCompare(b.sensorId))
  return { sources, identity: JSON.stringify(sources) }
})

const make = (clock: () => Date) => Effect.gen(function* () {
  const { directory } = yield* DaemonConfig
  const store = yield* SqliteStore
  const ambient = yield* AmbientContextService
  const projection = yield* Semaphore.make(1)
  const state = () => store.read((db) => readState(db, clock()))
  const project = state().pipe(Effect.flatMap((snapshot) => Effect.tryPromise(() => writeProjection(directory, snapshot))))
  const writeProjected = <A>(write: (tx: WriteTransaction, now: Date) => A) =>
    projection.withPermit(Effect.uninterruptible(store.write((tx) => write(tx, clock())).pipe(
      Effect.tap(() => project.pipe(Effect.catch((error) => Effect.logWarning('FOCUS.md projection failed', error)))),
    )))

  return {
    initialize: () => projection.withPermit(Effect.gen(function* () {
      yield* Effect.tryPromise(() => initializeProactivePreferencesFile(directory))
      const { legacy, document } = yield* Effect.tryPromise(async () => ({
        legacy: await readLegacyConfig(directory, 'attention-config.json'),
        document: await readLegacyFocus(directory),
      }))
      if (document) yield* Effect.tryPromise(() => preserveLegacyGoals(directory, document))
      yield* store.write(({ db }) => {
        initializePreferences(db, legacy)
        if (document) importLegacyTodos(db, document, clock())
      })
      yield* project
    })),
    state,
    project: () => projection.withPermit(project),
    isMuted: () => Effect.gen(function* () {
      const text = yield* Effect.tryPromise(() => readProactivePreferencesFile(directory))
      const now = clock()
      return yield* store.read((db) => {
        const value = readPreferences(db, now)
        return !value.enabled || value.muted || parseProactivePreferences(text ?? '', now).paused
      })
    }),
    feeds: (query: typeof ProactiveFeedQuery.Type) => authorizedFeeds(ambient).pipe(
      Effect.flatMap(({ sources }) => store.read((db) => readFeedPage(db, clock(), sources, query))),
    ),
    createTodo: (input: typeof CreateProactiveTodo.Type, sourceRef = 'desk:todo', context?: TurnActionContext) => {
      const create = (sources: Effect.Success<ReturnType<typeof authorizedFeeds>>['sources']) => writeProjected((tx, now) => {
        const saved = context && findActionReceipt(tx.db, context, 'todo_created')
        if (saved) return { ...todoById(tx.db, saved.entityId), receipt: saved }
        const result = createTodo(tx.db, input, now, sourceRef, sources)
        changed(tx, 'todos', result.version)
        return context ? { ...result, receipt: appendActionReceipt(tx, context, {
          actionKind: 'todo_created', entityId: result.id, title: result.title, nextFireAt: null,
        }) } : result
      })
      return input.completionFeedId ? authorizedFeeds(ambient).pipe(Effect.flatMap(({ sources }) => create(sources))) : create([])
    },
    ensureHerdrTodo: (input: { sessionId: string; title: string; originMessageId: MessageId; todoId?: string }) => writeProjected((tx, now) => {
      const result = ensureHerdrTodoRecord(tx.db, input, now)
      if (result.changed) changed(tx, 'todos', result.todo.version)
      return result.todo
    }),
    updateTodo: (id: string, input: typeof UpdateProactiveTodo.Type) => writeProjected((tx, now) => {
      const previousFocus = currentFocus(tx.db)
      const result = updateTodo(tx.db, id, input, now)
      if (input.version !== result.version) changed(tx, 'todos', result.version)
      if (previousFocus && !currentFocus(tx.db)) changed(tx, 'focus', previousFocus.version + 1)
      return result
    }),
    setFocus: (input: typeof SetProactiveFocus.Type, sourceRef = 'desk:focus', context?: TurnActionContext) => writeProjected((tx, now) => {
      const saved = context && findActionReceipt(tx.db, context, 'focus_set')
      if (saved) return { ...focusById(tx.db, saved.entityId)!, receipt: saved }
      const previous = currentFocus(tx.db)
      const result = setFocus(tx.db, input, now, sourceRef)
      if (result?.id !== previous?.id) changed(tx, 'focus', result?.version ?? (previous?.version ?? 0) + 1)
      return context && result ? { ...result, receipt: appendActionReceipt(tx, context, {
        actionKind: 'focus_set', entityId: result.id, title: result.label, nextFireAt: null,
      }) } : result
    }),
    upsertFact: (input: WorldFactInput, sourceRef = 'desk:fact') => store.write((tx) => {
      const { fact, changed: didChange } = upsertFact(tx.db, input, clock(), sourceRef)
      if (didChange) changed(tx, 'facts', fact.version)
      return fact
    }),
    correctFact: (id: string, input: UpdateWorldFactInput, sourceRef = 'desk:fact') => store.write((tx) => {
      const { fact, changed: didChange } = correctFact(tx.db, id, input, clock(), sourceRef)
      if (didChange) changed(tx, 'facts', fact.version)
      return fact
    }),
    dismissFact: (id: string) => store.write((tx) => {
      const factId = dismissFact(tx.db, id, clock())
      changed(tx, 'facts')
      return { id: factId, status: 'dismissed' as const }
    }),
    factCandidates: {
      list: (query: WorldFactCandidateQuery) => store.write((tx) => {
        const now = new Date(tx.now)
        if (expireCandidates(tx.db, now)) changed(tx, 'fact_candidates')
        return listCandidates(tx.db, query, now)
      }),
      confirm: (id: string, input: ConfirmWorldFactCandidateInput) => store.command(`fact-candidate.confirm:${id}`, input, (tx) => {
        const { response, changed: didChange } = confirmCandidate(tx.db, id, input.expectedVersion, new Date(tx.now))
        if ('fact' in response) changed(tx, 'facts', response.fact.version)
        if (didChange) changed(tx, 'fact_candidates', response.candidate.version)
        return response
      }).pipe(Effect.catchIf(
        (error): error is FactCandidateRejected => error instanceof FactCandidateRejected,
        (error) => Effect.succeed(error.response),
      )),
      dismiss: (id: string, input: DismissWorldFactCandidateInput) => store.command(`fact-candidate.dismiss:${id}`, input, (tx) => {
        const { response, changed: didChange } = dismissCandidate(tx.db, id, input.expectedVersion, new Date(tx.now))
        if (didChange) changed(tx, 'fact_candidates', response.candidate.version)
        return response
      }),
    },
    updatePreferences: (input: UpdateProactivePreferences) => store.write((tx) => {
      const now = clock()
      const before = readPreferences(tx.db, now)
      const result = updatePreferences(tx.db, input, now)
      if (JSON.stringify(before) !== JSON.stringify(result)) {
        changed(tx, 'preferences', 1, (!before.enabled || before.muted) && result.enabled && !result.muted)
      }
      return result
    }),
    prompt: (factsOnly = false, review = false) => state().pipe(Effect.map(({ todos, focus, facts, preferences }) => JSON.stringify({
      ...(factsOnly ? {} : {
        focus: focus?.label ?? null,
        todos: [
          ...todos.filter(({ state }) => state === 'open').slice(0, 25)
            .map(({ id, legacyRef, title, owner, state, dueAt, snoozedUntil, needsReconfirmation, reviewNote, version }) =>
              ({ id, legacyRef, title, owner, state, dueAt, snoozedUntil, needsReconfirmation, reviewNote, version })),
          // Reopen needs an id and optimistic version, not the previous review notes.
          ...todos.filter(({ state }) => state !== 'open').slice(0, 3)
            .map(({ id, title, state, version }) => ({ id, title: title.slice(0, 140), state, version })),
        ],
        preferences: { muted: preferences.muted, rules: preferences.rules },
      }),
      facts: facts.filter(({ sourceRef }) => !review || !sourceRef?.startsWith('feed:'))
        .map(({ id, summary, deadlineAt, expiresAt }) => ({ id, summary, deadlineAt, expiresAt })),
    }))),
  }
})

export class ProactiveService extends Context.Service<ProactiveService, Effect.Success<ReturnType<typeof make>>>()('ProactiveService') {
  static layer(clock = () => new Date()) { return Layer.effect(this, make(clock)) }
}
