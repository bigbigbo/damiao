import { Context, Effect, Layer, Semaphore } from 'effect'
import type {
  CreateProactiveTodo, ProactiveFeedQuery, ProactiveState, SetProactiveFocus, UpdateProactivePreferences,
  UpdateProactiveTodo, UpdateWorldFactInput, WorldFactInput,
} from '@damiao/contracts'
import { DaemonConfig } from '../../platform/config.js'
import { SqliteStore, type Connection, type WriteTransaction } from '../../platform/sqlite-store.js'
import { AmbientContextService } from '../connectors/domain.js'
import { correctFact, dismissFact, listFacts, upsertFact } from './facts.js'
import { readFeedPage } from './feeds.js'
import { initializePreferences, readLegacyConfig, readPreferences, updatePreferences } from './preferences.js'
import { importLegacyTodos, preserveLegacyGoals, readLegacyFocus, writeProjection } from './projection.js'
import { createTodo, currentFocus, listTodos, setFocus, updateTodo } from './state.js'

function readState(db: Connection, now: Date): ProactiveState {
  return { todos: listTodos(db, now), focus: currentFocus(db), facts: listFacts(db, now), preferences: readPreferences(db, now) }
}

function changed(tx: WriteTransaction, scope: 'todos' | 'focus' | 'facts' | 'preferences', version = 1) {
  if (scope === 'focus') tx.db.prepare('UPDATE proactive_checkpoint SET focus_rev = focus_rev + 1 WHERE id = 1').run()
  if (scope === 'facts') tx.db.prepare('UPDATE proactive_checkpoint SET facts_rev = facts_rev + 1 WHERE id = 1').run()
  tx.appendEvent({ type: 'proactive.changed', entityId: scope, version, summary: { scope } })
}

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
    isMuted: () => store.read((db) => {
      const value = readPreferences(db, clock())
      return !value.enabled || value.muted
    }),
    feeds: (query: typeof ProactiveFeedQuery.Type) => Effect.gen(function* () {
      const [{ items }, connectors] = yield* Effect.all([ambient.listSensors(), ambient.listConnectorsV2()], { concurrency: 'unbounded' })
      const enabled = new Map(connectors.filter(({ config }) => config.enabled).map(({ descriptor, config }) => [descriptor.id, config.updatedAt]))
      const sources = items.flatMap(({ config, descriptor }) => {
        const connector = config.connectorId === undefined ? descriptor.connectorId : config.connectorId
        const since = [config.updatedAt, connector ? enabled.get(connector) : null].filter(Boolean).sort().at(-1) ?? null
        return config.enabled && (!connector || enabled.has(connector)) ? [{ sensorId: descriptor.id, connectorId: connector ?? null, since }] : []
      })
      return yield* store.read((db) => readFeedPage(db, clock(), sources, query))
    }),
    createTodo: (input: typeof CreateProactiveTodo.Type, sourceRef = 'desk:todo') => writeProjected((tx, now) => {
      const result = createTodo(tx.db, input, now, sourceRef)
      changed(tx, 'todos', result.version)
      return result
    }),
    updateTodo: (id: string, input: typeof UpdateProactiveTodo.Type) => writeProjected((tx, now) => {
      const previousFocus = currentFocus(tx.db)
      const result = updateTodo(tx.db, id, input, now)
      if (input.version !== result.version) changed(tx, 'todos', result.version)
      if (previousFocus && !currentFocus(tx.db)) changed(tx, 'focus', previousFocus.version + 1)
      return result
    }),
    setFocus: (input: typeof SetProactiveFocus.Type, sourceRef = 'desk:focus') => writeProjected((tx, now) => {
      const previous = currentFocus(tx.db)
      const result = setFocus(tx.db, input, now, sourceRef)
      if (result?.id !== previous?.id) changed(tx, 'focus', result?.version ?? (previous?.version ?? 0) + 1)
      return result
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
    updatePreferences: (input: UpdateProactivePreferences) => store.write((tx) => {
      const now = clock()
      const before = readPreferences(tx.db, now)
      const result = updatePreferences(tx.db, input, now)
      if (JSON.stringify(before) !== JSON.stringify(result)) changed(tx, 'preferences')
      return result
    }),
    prompt: (factsOnly = false) => state().pipe(Effect.map(({ todos, focus, facts, preferences }) => JSON.stringify({
      ...(factsOnly ? {} : {
        focus: focus?.label ?? null,
        todos: todos.filter(({ state }) => state === 'open').slice(0, 25)
          .concat(todos.filter(({ state }) => state !== 'open').slice(0, 8))
          .map(({ id, legacyRef, title, owner, state, dueAt, snoozedUntil, needsReconfirmation, version }) =>
            ({ id, legacyRef, title, owner, state, dueAt, snoozedUntil, needsReconfirmation, version })),
        preferences: { muted: preferences.muted, rules: preferences.rules },
      }),
      facts: facts.map(({ id, summary, deadlineAt, expiresAt }) => ({ id, summary, deadlineAt, expiresAt })),
    }))),
  }
})

export class ProactiveService extends Context.Service<ProactiveService, Effect.Success<ReturnType<typeof make>>>()('ProactiveService') {
  static layer(clock = () => new Date()) { return Layer.effect(this, make(clock)) }
}
