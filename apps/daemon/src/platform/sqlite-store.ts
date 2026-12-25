import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import Database from 'better-sqlite3'
import {
  AgentHomeUnavailable, ConflictError, EventSeq, NotFoundError, ValidationError, type AgentEvent, type Command,
} from '@damiao/contracts'
import { Clock, Context, Effect, Layer, Option, PubSub, Stream } from 'effect'
import { migrateLegacyFocusReminders, readLegacyFocusReminders } from '../contexts/schedules/legacy.js'
import { DaemonConfig } from './config.js'
import { AgentHomeLock } from './agent-home-lock.js'
import { EventPubSub } from './event-pubsub.js'
import { migrateProactive, migrateProactiveAgent } from './migrate-proactive.js'
import { normalizeObjectKey } from './object-key.js'
import { hasOnboardingHistory } from './onboarding-history.js'
import { safeHttpUrl } from './safe-http-url.js'
import {
  decisionExecutionsV29, rebuildDecisionsV29, replaceDecisionsV29,
  initialSchema,
  migrateV10ToV11Sql,
  migrateV11ToV12Sql,
  migrateV12ToV13Sql,
  migrateV13ToV14Sql,
  migrateV14ToV15Sql,
  migrateV15ToV16Sql,
  migrateV16ToV17Sql,
  migrateV17ToV18Sql,
  migrateV18ToV19Sql,
  backfillV20LoopSourceUrlsSql,
  migrateV20ToV21Sql,
  migrateV21ToV23Sql,
  migrateV22ToV23Sql,
  migrateV26ToV27Sql,
  migrateV27ToV28Sql,
  migrateV29ToV30Sql,
  migrateV5ToV6Sql,
  migrateV6ToV7Sql,
  migrateV7ToV8Sql,
  migrateV8ToV9Sql,
  migrateV9ToV10Sql,
} from './schema.js'

export type Connection = Database.Database
export type NewEvent = Omit<AgentEvent, 'seq' | 'createdAt'>

export interface WriteTransaction {
  db: Connection
  now: string
  appendEvent(event: NewEvent): AgentEvent
  afterCommit(run: () => void): void
  abortIcebreakerOwner(ownerId: string): void
}

export const eventColumns = `
  seq, type, entity_id AS entityId, version, summary_json AS summary, created_at AS createdAt
`
export type EventRow = Omit<AgentEvent, 'summary'> & { summary: string }

export function decodeEvent(row: EventRow): AgentEvent {
  return { ...row, summary: JSON.parse(row.summary) }
}

export const SCHEMA_VERSION = 30

/** Exports any v5/v6 connector cursors into per-connector files before dropping connector_sync_state. */
function preserveConnectorCursorsToDisk(db: Connection, directory: string): void {
  const hasSyncTable = db.prepare<[], { name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'connector_sync_state'",
  ).get()
  if (!hasSyncTable) return
  const rows = db.prepare<[], {
    connector: string
    cursorJson: string
    lastSyncedAt: string | null
    lastError: string | null
    ingestedCount: number
  }>(`
    SELECT connector, cursor_json AS cursorJson, last_synced_at AS lastSyncedAt,
           last_error AS lastError, ingested_count AS ingestedCount
    FROM connector_sync_state
  `).all()
  for (const row of rows) {
    try {
      const parsedCursor = JSON.parse(row.cursorJson) as Record<string, unknown>
      const hasCursorData = Object.keys(parsedCursor).length > 0 || row.lastSyncedAt !== null
      const statePath = join(directory, 'connectors', row.connector, 'state.json')
      mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 })
      writeFileSync(statePath, `${JSON.stringify({
        initialized: hasCursorData,
        cursor: parsedCursor,
        lastSyncedAt: row.lastSyncedAt,
        lastError: row.lastError,
        ingestedCount: row.ingestedCount,
        updatedAt: new Date().toISOString(),
      }, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    } catch {
      // Existing file or malformed legacy cursor; connector will rebuild cleanly.
    }
  }
}

/** Seeds 14-day routine activity days from existing user messages during upgrade. */
function seedActivityDaysFromMessages(db: Connection): void {
  const rows = db.prepare<[], { createdAt: string }>(
    "SELECT created_at AS createdAt FROM messages WHERE role = 'user' ORDER BY created_at ASC",
  ).all()
  if (rows.length === 0) return
  const upsert = db.prepare(`
    INSERT INTO proactive_activity_days (logical_date, first_minute, last_minute, sample_count, updated_at)
    VALUES (?, ?, ?, 1, ?)
    ON CONFLICT(logical_date) DO UPDATE SET
      first_minute = MIN(proactive_activity_days.first_minute, excluded.first_minute),
      last_minute = MAX(proactive_activity_days.last_minute, excluded.last_minute),
      sample_count = proactive_activity_days.sample_count + 1,
      updated_at = excluded.updated_at
  `)
  for (const row of rows) {
    const ms = Date.parse(row.createdAt)
    if (Number.isNaN(ms)) continue
    const local = new Date(ms)
    const day = new Date(local.getFullYear(), local.getMonth(), local.getDate() - (local.getHours() < 4 ? 1 : 0), 12)
    const logicalDate = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
    const minuteOffset = (local.getHours() * 60 + local.getMinutes() - 240 + 1440) % 1440
    upsert.run(logicalDate, minuteOffset, minuteOffset, row.createdAt)
  }
}

type LegacyHerdrWatch = {
  id: string; status: string; originMessageId: string; threadId: string | null
  goal: string; followUpInstructions: string | null; targets: unknown[]; createdAt: string
}

function readLegacyHerdrWatches(directory: string): LegacyHerdrWatch[] {
  try {
    const records: unknown = JSON.parse(readFileSync(join(directory, 'schedules', 'herdr-watches.json'), 'utf8'))
    if (!Array.isArray(records)) throw new Error('Legacy Herdr watch file must contain an array')
    return records.filter((row): row is LegacyHerdrWatch => row?.status === 'watching' && typeof row.id === 'string'
      && typeof row.originMessageId === 'string' && Array.isArray(row.targets) && row.targets.length > 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function importLegacyHerdrWatches(db: Connection, watches: LegacyHerdrWatch[]) {
  const insert = db.prepare(`INSERT INTO herdr_watches
    (id, origin_message_id, thread_id, goal, follow_up_instructions, targets_json, status, last_error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
  const origin = db.prepare("SELECT 1 FROM messages WHERE id = ? AND thread_id IS ? AND role = 'user'")
  const now = new Date().toISOString()
  for (const record of watches) {
    const threadId = record.threadId ?? null
    const valid = origin.get(record.originMessageId, threadId)
    insert.run(record.id, record.originMessageId, threadId, record.goal ?? '', record.followUpInstructions ?? null,
      JSON.stringify(record.targets), valid ? 'watching' : 'needs_attention',
      valid ? null : 'Legacy watch has no matching user message', record.createdAt ?? now, now)
  }
}

async function backupBeforeUpgrade(path: string, directory: string, version: number) {
  const backups = join(directory, 'migration-backups')
  mkdirSync(backups, { recursive: true, mode: 0o700 })
  const info = lstatSync(backups)
  const uid = process.getuid?.()
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (uid !== undefined && info.uid !== uid)) {
    throw new Error('Database backup directory must be private and owned by the daemon user')
  }
  const target = join(backups, `damiao-v${version}-before-v${SCHEMA_VERSION}-${randomUUID()}.db`)
  closeSync(openSync(target, 'wx', 0o600))
  try {
    // The writer holds BEGIN IMMEDIATE; a second connection can copy its committed snapshot including WAL frames.
    const source = new Database(path, { readonly: true, fileMustExist: true })
    try {
      await source.backup(target)
    } finally {
      source.close()
    }
    // Keep recovery self-contained even when the source used WAL.
    const snapshot = new Database(target, { fileMustExist: true })
    try {
      if (snapshot.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
        throw new Error('Database backup could not be made self-contained')
      }
    } finally {
      snapshot.close()
    }
  } catch (error) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(target + suffix, { force: true })
    throw error
  }
}

function migrateToV24(db: Connection, directory: string, version: number) {
  const legacyReminders = [0, 5, 6, 7, 8].includes(version) ? readLegacyFocusReminders(directory) : []
  if (version === 0) {
    db.exec(initialSchema)
    db.exec(migrateV9ToV10Sql)
    importLegacyHerdrWatches(db, readLegacyHerdrWatches(directory))
    migrateLegacyFocusReminders(db, legacyReminders)
  } else if (version <= 7) {
    const watches = readLegacyHerdrWatches(directory)
    if (version < 7) preserveConnectorCursorsToDisk(db, directory)
    if (version === 5) db.exec(migrateV5ToV6Sql)
    if (version < 7) {
      db.exec(migrateV6ToV7Sql)
      seedActivityDaysFromMessages(db)
    }
    db.exec(migrateV7ToV8Sql)
    importLegacyHerdrWatches(db, watches)
    db.exec(`
      UPDATE proactive_deferred SET status = 'invalidated'
      WHERE status = 'queued' AND EXISTS (
        SELECT 1 FROM json_each(proactive_deferred.fact_ids_json) AS ids
        JOIN proactive_facts AS facts ON facts.id = ids.value
        WHERE facts.object_id LIKE 'herdr:watch:%' AND facts.source LIKE 'herdr:%'
      );
      UPDATE proactive_facts SET status = 'discarded'
      WHERE object_id LIKE 'herdr:watch:%' AND source LIKE 'herdr:%'
        AND status IN ('pending', 'coarse_held', 'waking', 'when_back', 'shelved');
    `)
    db.exec(migrateV8ToV9Sql)
    db.exec(migrateV9ToV10Sql)
    if (version === 7) db.exec(migrateV10ToV11Sql)
    migrateLegacyFocusReminders(db, legacyReminders)
  } else if (version <= 10) {
    if (version === 8) {
      db.exec(migrateV8ToV9Sql)
      migrateLegacyFocusReminders(db, legacyReminders)
    }
    if (version <= 9) db.exec(migrateV9ToV10Sql)
    db.exec(migrateV10ToV11Sql)
  }
  if (version <= 11) db.exec(migrateV11ToV12Sql)
  if (version <= 12) db.exec(migrateV12ToV13Sql)
  if (version <= 13) db.exec(migrateV13ToV14Sql)
  if (version <= 14) db.exec(migrateV14ToV15Sql)
  if (version <= 15) db.exec(migrateV15ToV16Sql)
  if (version <= 16) db.exec(migrateV16ToV17Sql)
  if (version <= 17) db.exec(migrateV17ToV18Sql)
  if (version <= 18) db.exec(migrateV18ToV19Sql)
  if (version <= 19) {
    // SQLite has no ADD COLUMN IF NOT EXISTS; keep the version step retryable.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('loops') WHERE name = 'source_url'").get()) {
      db.exec('ALTER TABLE loops ADD COLUMN source_url TEXT')
    }
    db.function('safe_http_url', { deterministic: true }, safeHttpUrl)
    db.function('source_object_key', { deterministic: true }, (value: unknown) =>
      typeof value === 'string' ? normalizeObjectKey(value) : null)
    db.function('sensor_thread_key', { deterministic: true }, (source: string, thread: string) =>
      `sensor:${encodeURIComponent(source).toLowerCase()}:${encodeURIComponent(thread)}`)
    db.exec(backfillV20LoopSourceUrlsSql)
  }
  if (version <= 20) db.exec(migrateV20ToV21Sql)
  if (version <= 22) db.exec(version === 22 ? migrateV22ToV23Sql : migrateV21ToV23Sql)
  if (version < 24 && !db.prepare("SELECT 1 FROM pragma_table_info('loop_continuations') WHERE name = 'budget_waived'").get()) {
    db.exec('ALTER TABLE loop_continuations ADD COLUMN budget_waived INTEGER NOT NULL DEFAULT 0 CHECK (budget_waived IN (0, 1))')
  }
}

function initializeOnboarding(db: Connection, directory: string, version: number, now: string) {
  if (db.prepare('SELECT 1 FROM onboarding_state WHERE id = 1').get()) return
  const legacy = db.prepare("SELECT 1 FROM messages WHERE role = 'user' LIMIT 1").get()
    || hasOnboardingHistory(directory, version !== 0)
  db.prepare('INSERT INTO onboarding_state (id, status, completed_at, updated_at) VALUES (1, ?, ?, ?)')
    .run(legacy ? 'completed_legacy' : 'pending', legacy ? now : null, now)
}

async function openDatabase(path: string, directory: string, now: string) {
  const db = new Database(path)
  try {
    if (db.memory) db.pragma('temp_store = MEMORY')
    if (db.pragma('user_version', { simple: true }) !== SCHEMA_VERSION) {
      db.pragma('foreign_keys = OFF')
      db.exec('BEGIN IMMEDIATE')
      const version = db.pragma('user_version', { simple: true }) as number
      if (version !== SCHEMA_VERSION) {
        if (version !== 0 && (version < 5 || version > SCHEMA_VERSION)) {
          throw new Error(`Unsupported database schema version: ${version}`)
        }
        if (version !== 0) await backupBeforeUpgrade(path, directory, version)
        if (version < 25) {
          migrateToV24(db, directory, version)
          migrateProactive(db)
        }
        if (version < 26) migrateProactiveAgent(db)
        if (version < 27) db.exec(migrateV26ToV27Sql)
        if (version > 0 && version < 28) db.exec(migrateV27ToV28Sql)
        if (version > 0 && version < 29) {
          const invalid = db.prepare<[], { id: string }>(
            'SELECT id FROM decisions WHERE NOT json_valid(proposal_json) OR NOT json_valid(answer_json) LIMIT 5',
          ).all()
          if (invalid.length) throw new Error(`Invalid decision JSON: ${invalid.map(({ id }) => id).join(', ')}`)
          db.exec(rebuildDecisionsV29)
          if (!db.prepare('SELECT 1 WHERE (SELECT COUNT(*) FROM decisions) = (SELECT COUNT(*) FROM decisions_v29)').get()) {
            throw new Error('Decision count changed during v29 migration')
          }
          db.exec(replaceDecisionsV29)
          db.exec(decisionExecutionsV29)
        }
        if (version > 0 && version < 30) db.exec(migrateV29ToV30Sql)
        initializeOnboarding(db, directory, version, now)
        if ((db.pragma('foreign_key_check') as unknown[]).length > 0) {
          throw new Error(`Database foreign key check failed after v${SCHEMA_VERSION} migration`)
        }
        db.pragma(`user_version = ${SCHEMA_VERSION}`)
      }
      db.exec('COMMIT')
    }
    if (!db.prepare('SELECT 1 FROM onboarding_state WHERE id = 1').get()) {
      db.transaction(() => initializeOnboarding(db, directory, SCHEMA_VERSION, now)).immediate()
    }
    if (!db.memory) db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    return db
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK')
    db.close()
    throw error
  }
}

function transactionEffect<Result>(run: () => Result) {
  return Effect.try({
    try: run,
    catch(error) {
      if (error instanceof ConflictError || error instanceof ValidationError || error instanceof NotFoundError
        || error instanceof AgentHomeUnavailable) return error
      throw error
    },
  })
}

function makeStore(db: Connection, notifications: PubSub.PubSub<void>, fence: AgentHomeLock['Service']) {
  const icebreakerOwners = new Map<string, AbortController>()
  const abortIcebreakerOwner = (id: string) => icebreakerOwners.get(id)?.abort()
  const bounds = db.prepare<[], { minSeq: EventSeq | null; maxSeq: EventSeq }>(`
    SELECT (SELECT MIN(seq) FROM events) AS minSeq,
           COALESCE((SELECT MAX(seq) FROM events), 0) AS maxSeq
  `)
  const eventBatch = db.prepare<[EventSeq], EventRow>(`
    SELECT ${eventColumns} FROM events WHERE seq > ? ORDER BY seq LIMIT 100
  `)
  const insertEvent = db.prepare(`
    INSERT INTO events (type, entity_id, version, summary_json, created_at) VALUES (?, ?, ?, ?, ?)
  `)
  const findRequest = db.prepare<[string], { operation: string; request: string; response: string }>(`
    SELECT operation, request_json AS request, response_json AS response FROM client_requests WHERE id = ?
  `)
  const insertRequest = db.prepare('INSERT INTO client_requests VALUES (?, ?, ?, ?)')

  function write<Result>(run: (transaction: WriteTransaction) => Result) {
    return Clock.currentTimeMillis.pipe(Effect.flatMap((ms) => transactionEffect(() => fence.commit(() => {
      if (db.inTransaction) throw new Error('A write transaction must start at the store boundary')
      let hasEvents = false
      const afterCommit: Array<() => void> = []
      const now = new Date(ms).toISOString()
      const result = db.transaction(() => run({
        db, now, abortIcebreakerOwner,
        afterCommit: (callback) => { afterCommit.push(callback) },
        appendEvent(event) {
          const { lastInsertRowid } = insertEvent.run(
            event.type, event.entityId, event.version, JSON.stringify(event.summary), now,
          )
          hasEvents = true
          return { ...event, createdAt: now, seq: EventSeq.make(Number(lastInsertRowid)) }
        },
      })).immediate()
      if (hasEvents) PubSub.publishUnsafe(notifications, undefined)
      for (const callback of afterCommit) callback()
      return result
    }))))
  }

  function command<Result>(operation: string, input: Command, run: (tx: WriteTransaction) => Result) {
    return write((transaction) => {
      const request = JSON.stringify(input)
      const saved = findRequest.get(input.clientRequestId)
      if (saved) {
        if (saved.operation !== operation || !isDeepStrictEqual(JSON.parse(saved.request), JSON.parse(request))) {
          throw new ConflictError({ message: 'clientRequestId already belongs to another command' })
        }
        return JSON.parse(saved.response) as Result
      }
      const response = run(transaction)
      insertRequest.run(input.clientRequestId, operation, request, JSON.stringify(response))
      return response
    })
  }

  const eventsAfter = (seq: EventSeq) => eventBatch.all(seq).map(decodeEvent)

  function followEvents(after?: EventSeq): Stream.Stream<AgentEvent> {
    return Stream.unwrap(Effect.gen(function* () {
      const changes = yield* PubSub.subscribe(notifications)
      const start = after ?? bounds.get()!.maxSeq
      return Stream.paginate(start, (cursor) => {
        const waitForBatch: Effect.Effect<readonly [AgentEvent[], Option.Option<EventSeq>]> = Effect.suspend(() => {
          const events = eventsAfter(cursor)
          const last = events.at(-1)
          return last
            ? Effect.succeed([events, Option.some(last.seq)] as const)
            : PubSub.take(changes).pipe(Effect.andThen(waitForBatch))
        })
        return waitForBatch
      })
    }))
  }

  return {
    read: <Result>(run: (connection: Connection) => Result) => transactionEffect(() => db.transaction(run)(db)),
    write,
    command,
    eventBounds: Effect.sync(() => bounds.get()!),
    eventsAfter: (seq: EventSeq) => Effect.sync(() => eventsAfter(seq)),
    followEvents,
    icebreakerOwners,
  }
}

export class SqliteStore extends Context.Service<SqliteStore, ReturnType<typeof makeStore>>()(
  '@damiao/daemon/SqliteStore',
) {
  static readonly layer = Layer.effect(this, Effect.gen(function* () {
    const config = yield* DaemonConfig
    const notifications = yield* EventPubSub
    const fence = yield* AgentHomeLock
    const now = new Date(yield* Clock.currentTimeMillis).toISOString()
    const db = yield* Effect.acquireRelease(
      Effect.promise(() => fence.initialize(() =>
        openDatabase(config.sqliteInMemory ? ':memory:' : join(config.directory, 'damiao.db'), config.directory, now))),
      (connection) => Effect.sync(() => connection.close()),
    )
    return makeStore(db, notifications, fence)
  }))

  static readonly withConfigLock = this.layer.pipe(Layer.provideMerge(
    AgentHomeLock.forDirectory(DaemonConfig.use((config) => Effect.succeed(config.directory))),
  ))
}
