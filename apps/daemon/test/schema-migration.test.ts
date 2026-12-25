import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import {
  Bootstrap,
  type AmbientFragmentListPayload, type Decision, type MessageResult, type ProactiveFeedPage, type ProactiveState, type ProactiveTodo,
  type SensorRunResultPayload, type ThreadPage,
} from '@damiao/contracts'
import { Effect, Layer, Schema } from 'effect'
import { HerdrObserver } from '../src/contexts/brain/herdr-observer.js'
import { activeHerdrSession, sessionWorkers } from '../src/contexts/brain/herdr-session.js'
import { AmbientContextService } from '../src/contexts/connectors/domain.js'
import { computeContentHash, evictOverflowFragmentsInTx, ingestAmbientFragmentsInTx } from '../src/contexts/connectors/sqlite.js'
import { startTestDaemon as startDaemon } from './fixtures/start-daemon.js'
import { HerdrGateway, makeHerdrGateway } from '../src/platform/herdr-gateway.js'
import { migrateProactive, repairLegacyProactiveTodos } from '../src/platform/migrate-proactive.js'
import { DaemonConfig } from '../src/platform/config.js'
import { SCHEMA_VERSION, SqliteStore, type Connection } from '../src/platform/sqlite-store.js'
import {
  migrateV16ToV17Sql, migrateV17ToV18Sql, rollbackV18ToV17Sql, rollbackV19ToV18Sql, rollbackV20ToV19Sql, rollbackV21ToV20Sql, rollbackV23ToV21Sql as historicalRollbackV23ToV21Sql,
  migrateV11ToV12Sql, migrateV12ToV13Sql, migrateV13ToV14Sql, migrateV14ToV15Sql, migrateV9ToV10Sql, rollbackV13ToV12Sql, rollbackV14ToV13Sql, rollbackV15ToV14Sql, rollbackV16ToV15Sql, rollbackV17ToV16Sql, migrateV15ToV16Sql,
} from '../src/platform/schema.js'
import { schemaV5Sql } from './fixtures/schema-v5.js'
import {
  initialSchemaBeforeV29 as initialSchema, restoreV28Decisions, withoutExecutionLedger, withoutWorldFactCandidates,
} from './fixtures/schema-v28.js'

const at = (minute: number) => `2026-11-20T08:${String(minute).padStart(2, '0')}:00.000Z`

const legacyRows = `
  INSERT INTO events (type, entity_id, version, summary_json, created_at) VALUES
    ('message.created', 'm-main', 1, '{"threadId":null,"role":"assistant"}', '${at(1)}'),
    ('message.created', 'm-side', 1, '{"threadId":"t-side","role":"user"}', '${at(2)}'),
    ('message.created', 'm-task', 1, '{"threadId":"t-task","role":"user"}', '${at(3)}'),
    ('commitment.created', 'c-1', 1, '{"stage":"running"}', '${at(4)}');
  INSERT INTO messages (id, seq, role, content, refs_json, created_at)
    VALUES ('m-main', 1, 'assistant', '计划：重构笔记导出', '[{"kind":"plan_card","decisionId":"d-plan"}]', '${at(1)}');
  INSERT INTO threads (id, anchor_message_id, title, summary, rolling_summary_json, version, updated_at) VALUES
    ('t-side', NULL, '读书笔记旁聊', '旁聊背景', '{"content":"旧滚动摘要"}', 2, '${at(2)}'),
    ('t-task', 'm-main', '重构笔记导出', NULL, NULL, 3, '${at(3)}');
  INSERT INTO messages (id, seq, thread_id, anchor_message_id, role, content, refs_json, version, created_at) VALUES
    ('m-side', 2, 't-side', NULL, 'user', '旁聊里的第一句', '[]', 1, '${at(2)}'),
    ('m-task', 3, 't-task', 'm-main', 'user', '任务线程里的追问', '[{"kind":"workspace","workspaceId":"billing"}]', 2, '${at(3)}');
  INSERT INTO commitments (id, thread_id, goal, stage, created_at, updated_at)
    VALUES ('c-1', 't-task', '重构笔记导出', 'running', '${at(4)}', '${at(4)}');
  INSERT INTO decisions (id, commitment_id, thread_id, kind, proposal_json, scope, status, expires_at, superseded_by, created_at) VALUES
    ('d-app', NULL, 't-side', 'app_enable', '{"appId":"todo","version":"v1"}', 'once', 'pending', '2099-01-01T00:00:00.000Z', NULL, '${at(5)}'),
    ('d-plan', 'c-1', 't-task', 'plan_card', '{"goal":"重构笔记导出"}', 'workspace', 'approved', NULL, NULL, '${at(5)}'),
    ('d-choice', NULL, NULL, 'product_choice', '{"options":["A","B"]}', 'once', 'pending', NULL, NULL, '${at(5)}'),
    ('d-trust', 'c-1', NULL, 'trust_prompt', '{"cwd":"/repo"}', 'global', 'rejected', NULL, NULL, '${at(5)}'),
    ('d-write', NULL, NULL, 'external_write', '{"target":"github"}', 'once', 'superseded', NULL, 'd-app', '${at(5)}');
  INSERT INTO questions (id, commitment_id, topic, asker_role, status, created_at, updated_at)
    VALUES ('q-1', 'c-1', '字段口径', 'developer', 'open', '${at(6)}', '${at(6)}');
  INSERT INTO action_outbox (id, commitment_id, decision_id, idempotency_key, plugin, payload_json, created_at, updated_at)
    VALUES ('a-1', 'c-1', 'd-plan', 'plan_card:d-plan', 'herdr.dispatch', '{}', '${at(6)}', '${at(6)}');
  INSERT INTO episodes (id, commitment_id, summary, created_at) VALUES ('e-1', 'c-1', '完成第一轮', '${at(6)}');
  UPDATE client_state
    SET user_last_seen_seq = 2, reflection_cursor_seq = 3, main_rolling_summary_json = '{"content":"旧摘要"}', version = 4;
  INSERT INTO client_requests VALUES ('req-1', 'message.create', '{}', '{}');
  INSERT INTO proactive_candidates (
    id, dedupe_key, topic_key, source, priority, status, has_deadline, attach_proactive_meta, superseded_count,
    commitment_id, thread_id, headline, content, options_json, verifier_key, decision_reason, sent_message_id,
    expires_at, created_at, updated_at, decided_at
  ) VALUES (
    'p-1', 'commitment:c-1:completed', 'commitment:c-1', 'commitment', 'high', 'sent', 1, 0, 2,
    'c-1', 't-task', '委托已完成', '笔记导出已通过验收。', '[{"id":"ok","label":"好的"}]', 'commitment-live', 'sent', 'm-main',
    '${at(30)}', '${at(7)}', '${at(8)}', '${at(8)}'
  );
  INSERT INTO ambient_fragments (id, source, thread_id, sender, timestamp, content, content_hash, search_text, ingested_at)
    VALUES ('f-1', 'manual', 'manual:notes', '速记', '${at(9)}', '标签字段先暂缓', 'hash-1', '标签字段先暂缓 速记', '${at(9)}');
  INSERT INTO jira_issue_snapshots (issue_key, summary, status, priority, updated_at, synced_at)
    VALUES ('DEMO-1', '笔记导出', 'Open', 'High', '${at(9)}', '${at(9)}');
  INSERT INTO connector_sync_state (connector, cursor_json, last_synced_at, ingested_count, updated_at)
    VALUES ('jira', '{"issues":{"DEMO-1":{"status":"Open"}}}', '${at(9)}', 1, '${at(9)}');
  INSERT INTO memory_entries (key, content) VALUES ('user:USER.md', '结论先行');
`

const droppedTables = [
  'commitments', 'questions', 'action_outbox', 'episodes', 'memory_entries', 'memory_fts',
  'proactive_candidates', 'jira_issue_snapshots', 'connector_sync_state',
]

function schemaOf(db: Connection) {
  const objects = db.prepare<[], { type: string; name: string; sql: string | null }>(
    "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
  ).all()
  return objects.map(({ type, name, sql }) => [type, name, sql?.replaceAll('"', '').replace(/\s+/g, ' ').trim() ?? null])
}

function rows(db: Connection, table: string, order: string) {
  return db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all()
}

import { legacySchemaFixtureSql } from './fixtures/schema-v24.js'

const rollbackV23ToV21Sql = legacySchemaFixtureSql + historicalRollbackV23ToV21Sql

async function fixture(context: TestContext) {
  const root = resolve(`.damiao-schema-${randomUUID()}`)
  await mkdir(root, { mode: 0o700 })
  const daemons: Awaited<ReturnType<typeof startDaemon>>[] = []
  context.after(async () => {
    try {
      for (const daemon of daemons) await daemon.stop()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  async function start(directory: string, herdrGateway?: Layer.Layer<HerdrGateway>) {
    const previous = process.env.DAMIAO_DIR
    process.env.DAMIAO_DIR = directory
    const daemon = await startDaemon({ port: 0, connectors: { autoPoll: false }, ...(herdrGateway && { herdrGateway }) }).finally(() => {
      if (previous === undefined) delete process.env.DAMIAO_DIR
      else process.env.DAMIAO_DIR = previous
    })
    daemons.push(daemon)
    const store = await daemon.runtime.runPromise(SqliteStore)
    const { token } = await daemon.runtime.runPromise(DaemonConfig)
    const address = daemon.server.address()
    assert.ok(address && typeof address === 'object')
    const url = `http://127.0.0.1:${address.port}/v1`
    async function api<Result>(route: string, status: number, body?: object, method = body ? 'POST' : 'GET') {
      const response = await fetch(url + route, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(5000),
        method, ...(body && { body: JSON.stringify(body) }),
      })
      const result = await response.json() as Result
      assert.equal(response.status, status, JSON.stringify(result))
      return result
    }
    return {
      api,
      store,
      runtime: daemon.runtime,
      stop: () => daemon.stop(),
      read: <Result>(query: (db: Connection) => Result) => daemon.runtime.runPromise(store.read(query)),
      write: <Result>(run: (db: Connection) => Result) => daemon.runtime.runPromise(store.write((tx) => run(tx.db))),
    }
  }

  return { root, start }
}

test('v19 source links backfill safely, match the fresh schema and survive a rollback and upgrade', async (t) => {
  const { root, start } = await fixture(t)
  const fresh = await start(join(root, 'fresh'))
  const freshSchema = await fresh.read(schemaOf)
  const directory = join(root, 'upgrade')
  const initial = await start(directory)
  await initial.stop()
  const path = join(directory, 'damiao.db')
  const db = new Database(path)
  db.exec(rollbackV23ToV21Sql)
  db.exec(rollbackV21ToV20Sql)
  db.exec(rollbackV20ToV19Sql)
  const v19Schema = schemaOf(db)
  const loop = db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, state, created_at, updated_at)
    VALUES (?, ?, 'Tracked item', 'you', 'you', 'inferred', 'any', ?, ?, ?)`)
  loop.run('by-thread', 'sensor:external:external%3Aorg%2Fapp%231', 'open', at(1), at(1))
  loop.run('by-object', 'focus:F-2', 'someday', at(1), at(1))
  loop.run('by-legacy-key', 'focus:F-3', 'open', at(1), at(1))
  db.prepare(`INSERT INTO loops (id, title, state, closed_at, created_at, updated_at)
    VALUES ('closed', 'Closed item', 'closed', ?, ?, ?)`).run(at(1), at(1), at(1))
  db.exec("INSERT INTO loop_objects VALUES ('by-object', 'ext:abc'), ('closed', 'ext:abc'), ('by-legacy-key', 'gh:pr:org/app#42')")
  const fragment = db.prepare(`INSERT INTO ambient_fragments (id, source, thread_id, sender, timestamp, content, content_hash, search_text,
    ingested_at, metadata_json) VALUES (?, 'external', ?, 'Source', ?, 'Item', ?, 'Item', ?, ?)`)
  const add = (n: number, thread: string, meta: string) => fragment.run(`f${n}`, thread, at(n), `hash${n}`, at(n), meta)
  add(2, 'external:org/app#1', '{"url":"https://source.test/old"}')
  add(3, 'external:org/app#1', '{"url":"https://source.test/current?a=1&b=2"}')
  add(4, 'external:org/app#1', '{"url":"https://source.test/bad(escape)"}')
  add(5, 'external:org/app#1', '{"url":"https://invalid:port/"}')
  add(6, 'external:org/app#1', '{"url":"https://source.test/bad\\u0000"}')
  add(7, 'external:org/app#1', '{malformed')
  add(8, 'external:org/app#1', '{"url":"javascript:alert(1)"}')
  add(9, 'different-thread', '{"url":"http://source.test/by-object","facts":["ignored",{"object":"EXT:ABC"}]}')
  add(10, 'github:org/app#42', '{"url":"https://github.com/org/app/pull/42"}')
  const retained = (connection: Connection) => ({
    loops: connection.prepare('SELECT id, source_key, title, state FROM loops ORDER BY id').all(),
    objects: rows(connection, 'loop_objects', 'loop_id'),
    fragments: connection.prepare('SELECT rowid, id, metadata_json FROM ambient_fragments ORDER BY id').all(),
  })
  const data = retained(db)
  db.close()
  const expected = [
    { id: 'by-legacy-key', source_url: 'https://github.com/org/app/pull/42' },
    { id: 'by-object', source_url: 'http://source.test/by-object' },
    { id: 'by-thread', source_url: 'https://source.test/current?a=1&b=2' },
    { id: 'closed', source_url: null },
  ]
  const assertLatest = async () => {
    const app = await start(directory)
    await app.read((connection) => {
      assert.equal(connection.pragma('user_version', { simple: true }), SCHEMA_VERSION)
      assert.deepEqual(connection.pragma('foreign_key_check'), [])
      assert.deepEqual(schemaOf(connection), freshSchema)
      assert.deepEqual(connection.prepare('SELECT id, source_url FROM loops ORDER BY id').all(), expected)
      assert.deepEqual(retained(connection), data)
    })
    await app.stop()
  }
  await assertLatest()
  await assertLatest()
  const rolledBack = new Database(path)
  rolledBack.exec(rollbackV23ToV21Sql)
  rolledBack.exec(rollbackV21ToV20Sql)
  rolledBack.exec(rollbackV20ToV19Sql)
  rolledBack.close()
  const reopenedV19 = new Database(path)
  assert.equal(reopenedV19.pragma('user_version', { simple: true }), 19)
  assert.deepEqual(schemaOf(reopenedV19), v19Schema)
  assert.deepEqual(retained(reopenedV19), data)
  // Retry a v19 migration when a recovery tool already added the column.
  reopenedV19.exec('ALTER TABLE loops ADD COLUMN source_url TEXT')
  reopenedV19.close()
  await assertLatest()
})

test('a version 5 database migrates to the current schema, exporting connector cursors, seeding routine days, and matching fresh schema', async (context) => {
  const { root, start } = await fixture(context)
  const legacy = new Database(join(root, 'damiao.db'))
  legacy.exec(schemaV5Sql)
  legacy.exec(legacyRows)
  assert.deepEqual(legacy.pragma('foreign_key_check'), [])
  legacy.close()

  const migrated = await start(root)
  const fresh = await start(join(root, 'fresh'))
  assert.equal(await migrated.read((db) => db.prepare('SELECT status FROM onboarding_state').pluck().get()), 'completed_legacy')
  assert.equal(await fresh.read((db) => db.prepare('SELECT status FROM onboarding_state').pluck().get()), 'pending')
  assert.equal(await fresh.read((db) => db.pragma('user_version', { simple: true })), SCHEMA_VERSION)
  assert.deepEqual(await migrated.read(schemaOf), await fresh.read(schemaOf))

  const state = await migrated.read((db) => ({
    version: db.pragma('user_version', { simple: true }),
    foreignKeys: db.pragma('foreign_keys', { simple: true }),
    foreignKeyViolations: db.pragma('foreign_key_check'),
    integrity: db.pragma('integrity_check', { simple: true }),
    leftovers: db.prepare<[string], { name: string }>(
      'SELECT name FROM sqlite_master WHERE name IN (SELECT value FROM json_each(?))',
    ).all(JSON.stringify(droppedTables)),
    messages: rows(db, 'messages', 'seq'),
    threads: rows(db, 'threads', 'id'),
    decisions: rows(db, 'decisions', 'id'),
    activityDays: rows(db, 'proactive_activity_days', 'logical_date'),
    clientState: rows(db, 'client_state', 'id'),
    clientRequests: rows(db, 'client_requests', 'id'),
    events: db.prepare('SELECT COUNT(*) FROM events').pluck().get(),
  }))
  assert.deepEqual(
    [state.version, state.foreignKeys, state.foreignKeyViolations, state.integrity, state.leftovers, state.events],
    [SCHEMA_VERSION, 1, [], 'ok', [], 4],
  )
  assert.equal(state.activityDays.length, 1)
  assert.deepEqual(state.messages, [
    {
      id: 'm-main', seq: 1, thread_id: null, role: 'assistant', content: '计划：重构笔记导出',
      refs_json: '[{"kind":"plan_card","decisionId":"d-plan"}]', version: 1, created_at: at(1),
    },
    { id: 'm-side', seq: 2, thread_id: 't-side', role: 'user', content: '旁聊里的第一句', refs_json: '[]', version: 1, created_at: at(2) },
    {
      id: 'm-task', seq: 3, thread_id: 't-task', role: 'user', content: '任务线程里的追问',
      refs_json: '[{"kind":"workspace","workspaceId":"billing"}]', version: 2, created_at: at(3),
    },
  ])
  assert.deepEqual(state.threads, [
    { id: 't-side', title: '读书笔记旁聊', summary: '旁聊背景', status: 'open', version: 2, updated_at: at(2) },
    { id: 't-task', title: '重构笔记导出', summary: null, status: 'closed', version: 3, updated_at: at(3) },
  ])
  assert.deepEqual(state.decisions, [{
    id: 'd-app', thread_id: 't-side', kind: 'app_enable', proposal_json: '{"appId":"todo","version":"v1"}',
    answer_json: 'null', status: 'pending', expires_at: '2099-01-01T00:00:00.000Z', version: 1, created_at: at(5),
  }])
  assert.deepEqual(state.clientState, [{ id: 1, user_last_seen_seq: 2, version: 4 }])
  assert.deepEqual(state.clientRequests, [{ id: 'req-1', operation: 'message.create', request_json: '{}', response_json: '{}' }])

  // Exported connector cursor file exists under connectors/jira/state.json with initialized=true
  const exportedJiraState = JSON.parse(await readFile(join(root, 'connectors', 'jira', 'state.json'), 'utf8')) as {
    initialized: boolean
    ingestedCount: number
    cursor: Record<string, unknown>
  }
  assert.equal(exportedJiraState.initialized, true)
  assert.equal(exportedJiraState.ingestedCount, 1)
  assert.deepEqual(exportedJiraState.cursor, { issues: { 'DEMO-1': { status: 'Open' } } })

  const snapshot = Schema.decodeUnknownSync(Bootstrap)(await migrated.api('/bootstrap', 200))
  assert.deepEqual(
    [snapshot.messages.map(({ id }) => id), snapshot.threads?.map(({ id }) => id), snapshot.pendingDecisions.map(({ id }) => id)],
    [['m-main'], ['t-side'], ['d-app']],
  )
  assert.deepEqual([snapshot.cursorSeq, snapshot.lastSeen], [4, { userLastSeenSeq: 2, version: 4 }])
  const task = await migrated.api<ThreadPage>('/threads/t-task', 200)
  assert.deepEqual([task.thread.status, task.messages.map(({ id }) => id)], ['closed', ['m-task']])
  const proactive = await migrated.api<ProactiveState>('/proactive/state', 200)
  assert.deepEqual([proactive.todos, proactive.focus], [[], null])
  const recalled = await migrated.api<AmbientFragmentListPayload>(`/connectors/search?q=${encodeURIComponent('标签字段')}`, 200)
  assert.deepEqual(recalled.items.map(({ id }) => id), ['f-1'])

  const command = (expectedVersion: number) => ({ clientRequestId: randomUUID(), expectedVersion })
  await migrated.api('/decisions/d-plan', 404)
  await migrated.api('/threads/t-task/messages', 409, { ...command(3), content: '已关闭的线程不能再回复' })
  const reply = await migrated.api<MessageResult>('/threads/t-side/messages', 201, { ...command(2), content: '迁移后继续旁聊' })
  assert.deepEqual([reply.message.seq, reply.threadVersion], [5, 3])
  const rejected = await migrated.api<Decision>('/decisions/d-app/answer', 200, { ...command(1), status: 'rejected' })
  assert.equal(rejected.status, 'rejected')

  await migrated.stop()
  const reopened = await start(root)
  assert.equal(await reopened.read((db) => db.pragma('user_version', { simple: true })), SCHEMA_VERSION)
  assert.equal((await reopened.api<Bootstrap>('/bootstrap', 200)).cursorSeq, 6)
})

test('v27 system-only history remains eligible after direct migration and reopening is idempotent', async (context) => {
  const { root, start } = await fixture(context)
  const path = join(root, 'damiao.db')
  await (await start(root)).stop()
  const legacy = new Database(path)
  legacy.exec(restoreV28Decisions + `
    DROP TABLE turn_action_receipts;
    DROP TABLE onboarding_state;
    PRAGMA user_version = 27;
    INSERT INTO events(type, entity_id, version, summary_json, created_at)
      VALUES ('message.created', 'fixture-system', 1, '{}', '${at(1)}');
    INSERT INTO messages(id, seq, role, content, refs_json, created_at)
      VALUES ('fixture-system', 1, 'system', 'fixture system message', '[]', '${at(1)}');
  `)
  legacy.close()
  const app = await start(root)
  const state = await app.read((db) => db.prepare('SELECT * FROM onboarding_state').get())
  assert.equal((state as { status: string }).status, 'pending')
  assert.equal(await app.read((db) => db.pragma('user_version', { simple: true })), SCHEMA_VERSION)
  await app.stop()
  const directory = join(root, 'migration-backups')
  const backups = await readdir(directory)
  assert.equal(backups.length, 1)
  assert.match(backups[0]!, new RegExp(`^damiao-v27-before-v${SCHEMA_VERSION}-.*\\.db$`))
  const backup = new Database(join(directory, backups[0]!), { readonly: true })
  try { assert.equal(backup.pragma('user_version', { simple: true }), 27) } finally { backup.close() }
  const reopened = await start(root)
  assert.deepEqual(await reopened.read((db) => db.prepare('SELECT * FROM onboarding_state').get()), state)
  assert.deepEqual(await readdir(directory), backups)
})

test('upgrading from v28 preserves every decision column and adds the checked ledger only once', async (t) => {
  const { root, start } = await fixture(t)
  await (await start(root)).stop()
  const db = new Database(join(root, 'damiao.db'))
  db.exec(restoreV28Decisions + `
    PRAGMA user_version = 28;
    INSERT INTO decisions VALUES ('fixture-a', NULL, 'external_write', '{"body": [1,2]}', 'null', 'pending', NULL, 1, '${at(1)}');
    INSERT INTO decisions VALUES ('fixture-b', NULL, 'app_enable', '{}', '{"yes": true}', 'approved', '${at(9)}', 3, '${at(2)}');
  `)
  const before = rows(db, 'decisions', 'id')
  db.close()
  const upgraded = await start(root)
  const schema = await upgraded.read((conn) => {
    assert.equal(conn.pragma('user_version', { simple: true }), SCHEMA_VERSION)
    assert.deepEqual(conn.pragma('foreign_key_check'), [])
    assert.deepEqual(rows(conn, 'decisions', 'id'), before)
    assert.throws(() => conn.exec("UPDATE decisions SET answer_json = '['"), /CHECK constraint/)
    return schemaOf(conn)
  })
  await upgraded.stop()
  const reopened = await start(root)
  assert.deepEqual(await reopened.read(schemaOf), schema)
  assert.deepEqual(await reopened.read((conn) => rows(conn, 'decisions', 'id')), before)
  assert.equal((await readdir(join(root, 'migration-backups'))).length, 1)
})

test('invalid decision JSON rolls back the upgrade from v27 as one transaction', async (t) => {
  const { root, start } = await fixture(t)
  await (await start(root)).stop()
  const path = join(root, 'damiao.db')
  const before = new Database(path)
  before.exec(restoreV28Decisions + `
    DROP TABLE turn_action_receipts;
    DROP TABLE onboarding_state;
    PRAGMA user_version = 27;
    INSERT INTO decisions (id, kind, proposal_json, created_at) VALUES ('bad-proposal', 'app_enable', '{', '${at(1)}');
    INSERT INTO decisions (id, kind, proposal_json, answer_json, created_at) VALUES ('bad-answer', 'external_write', '{}', 'oops', '${at(2)}');
  `)
  const old = schemaOf(before)
  const data = rows(before, 'decisions', 'id')
  before.close()
  await assert.rejects(start(root), /Invalid decision JSON:.*bad-proposal.*bad-answer/)
  const after = new Database(path, { readonly: true })
  try {
    assert.equal(after.pragma('user_version', { simple: true }), 27)
    assert.deepEqual(schemaOf(after), old)
    assert.deepEqual(rows(after, 'decisions', 'id'), data)
  } finally { after.close() }
})

test('v29 upgrades add an empty candidate table matching a fresh v30 database and preserve historical rows', async (t) => {
  const { root, start } = await fixture(t)
  const fresh = await start(root)
  const freshSchema = await fresh.read(schemaOf)
  await fresh.stop()
  const path = join(root, 'damiao.db')
  const legacy = new Database(path)
  const historical = (db: Connection) => ['world_facts', 'messages', 'decisions'].map((table) => rows(db, table, 'id'))
  legacy.exec(withoutWorldFactCandidates + `
    PRAGMA user_version = 29;
    INSERT INTO events(type, entity_id, version, summary_json, created_at)
      VALUES ('message.created', 'fixture-message', 1, '{}', '${at(1)}');
    INSERT INTO messages(id, seq, role, content, refs_json, created_at)
      VALUES ('fixture-message', last_insert_rowid(), 'assistant', '外部通知', '[]', '${at(1)}');
    INSERT INTO decisions(id, kind, proposal_json, created_at)
      VALUES ('fixture-decision', 'app_enable', '{}', '${at(2)}');
    INSERT INTO world_facts(id, fact_key, summary, impact, expires_at, source_ref, status, observed_at, created_at, updated_at)
      VALUES ('fixture-fact', 'notice', '已有安排', 'normal', '${at(9)}', 'desk:fact', 'active', '${at(3)}', '${at(3)}', '${at(3)}');
  `)
  const before = historical(legacy)
  legacy.close()
  const upgraded = await start(root)
  await upgraded.read((db) => {
    assert.equal(db.pragma('user_version', { simple: true }), 30)
    assert.deepEqual(db.pragma('foreign_key_check'), [])
    assert.deepEqual(schemaOf(db), freshSchema)
    assert.deepEqual(historical(db), before)
    assert.deepEqual(rows(db, 'world_fact_candidates', 'id'), [])
  })
  await upgraded.stop()
  const reopened = await start(root)
  assert.deepEqual(await reopened.read(schemaOf), freshSchema)
  await reopened.stop()
  const directory = join(root, 'migration-backups')
  const backups = await readdir(directory)
  assert.equal(backups.length, 1)
  assert.match(backups[0]!, /^damiao-v29-before-v30-.*\.db$/)
  const backup = new Database(join(directory, backups[0]!), { readonly: true })
  try {
    assert.equal(backup.pragma('user_version', { simple: true }), 29)
    assert.deepEqual(historical(backup), before)
    assert.equal(backup.prepare("SELECT name FROM sqlite_master WHERE name = 'world_fact_candidates'").get(), undefined)
  } finally { backup.close() }
})

test('a foreign-key check failure rolls back the v30 table and version together', async (t) => {
  const { root, start } = await fixture(t)
  await (await start(root)).stop()
  const path = join(root, 'damiao.db')
  const legacy = new Database(path)
  legacy.exec(withoutWorldFactCandidates + `
    PRAGMA foreign_keys = OFF;
    PRAGMA user_version = 29;
    INSERT INTO messages (id, seq, role, content, refs_json, created_at)
      VALUES ('broken-message', 9999, 'assistant', '外部通知', '[]', '${at(1)}');
  `)
  const before = schemaOf(legacy)
  legacy.close()
  await assert.rejects(start(root), /Database foreign key check failed after v30 migration/)
  const after = new Database(path, { readonly: true })
  try {
    assert.equal(after.pragma('user_version', { simple: true }), 29)
    assert.deepEqual(schemaOf(after), before)
  } finally { after.close() }
})

test('a database with any unsupported schema version is rejected and left untouched', async (context) => {
  const { root, start } = await fixture(context)
  for (const version of [4, SCHEMA_VERSION + 1]) {
    const directory = join(root, `v${version}`)
    await mkdir(directory)
    const path = join(directory, 'damiao.db')
    const outdated = new Database(path)
    outdated.exec(`CREATE TABLE events (seq INTEGER PRIMARY KEY); PRAGMA user_version = ${version};`)
    const before = schemaOf(outdated)
    outdated.close()

    await assert.rejects(start(directory), new RegExp(`Unsupported database schema version: ${version}`))
    const untouched = new Database(path, { readonly: true })
    const after = [untouched.pragma('user_version', { simple: true }), schemaOf(untouched)]
    untouched.close()
    assert.deepEqual(after, [version, before])
  }
})

test('a v13 database rolls back to v12 with the documented SQL, keeping v12 data and reopening on either schema', async (context) => {
  const { root, start } = await fixture(context)
  // The parent commit's fresh-database path, i.e. exactly what v12 code creates and accepts.
  const createV12 = (path: string) => {
    const db = new Database(path)
    db.exec(initialSchema)
    db.exec(migrateV9ToV10Sql)
    db.exec(migrateV11ToV12Sql)
    db.pragma('user_version = 12')
    return db
  }
  const pristine = createV12(join(root, 'pristine-v12.db'))
  const v12Schema = schemaOf(pristine)
  pristine.close()

  const directory = join(root, 'upgraded')
  await mkdir(directory)
  const path = join(directory, 'damiao.db')
  const legacy = createV12(path)
  legacy.exec(`
    INSERT INTO proactive_decision_logs (id, kind, wake_reason, presence_state, gate_verdict, tokens_total, created_at, updated_at)
      VALUES ('log-v12', 'wakeup', 'new_facts', 'present', 'allowed', 300, '${at(1)}', '${at(1)}');
    INSERT INTO proactive_facts (id, object_id, focus_id, source, observation, has_deadline, status, observed_at, created_at, updated_at)
      VALUES ('fact-v12', 'deploy:demo', 'F-01', 'gitops', '发布完成', 0, 'pending', '${at(2)}', '${at(2)}', '${at(2)}');
    UPDATE proactive_presence SET current_state = 'away', last_interaction_at = '${at(3)}', away_since = '${at(3)}' WHERE id = 1;
  `)
  const v12Rows = (db: Connection) => ({
    logs: db.prepare("SELECT * FROM proactive_decision_logs WHERE id = 'log-v12'").all(),
    facts: db.prepare("SELECT * FROM proactive_facts WHERE id = 'fact-v12'").all(),
    presence: db.prepare('SELECT * FROM proactive_presence').all(),
  })
  const before = v12Rows(legacy)
  legacy.close()

  const upgraded = await start(directory)
  assert.equal(await upgraded.read((db) => db.pragma('user_version', { simple: true })), SCHEMA_VERSION)
  assert.equal(await upgraded.read((db) => db.prepare('SELECT SUM(tokens_total) FROM proactive_token_usage').pluck().get()), 300,
    'spend already booked in decision logs carries over to the unified ledger')
  await upgraded.write((db) => db.exec(`
    INSERT INTO proactive_token_usage (id, kind, tokens_total, created_at) VALUES ('ptu-v13', 'memory_consolidation', 50, '${at(4)}');
    INSERT INTO proactive_token_usage (id, kind, tokens_total, created_at) VALUES ('ptu-preempted', 'wakeup', 70, '${at(4)}');
    UPDATE proactive_presence SET return_pending_since = '${at(4)}' WHERE id = 1;
    INSERT INTO proactive_facts (id, object_id, focus_id, source, channel, observation, has_deadline, status, observed_at, created_at, updated_at)
      VALUES ('fact-v13', 'slack:C01:1', NULL, 'connector:slack', '#prod', '部署失败', 0, 'pending', '${at(4)}', '${at(4)}', '${at(4)}');
  `))
  await upgraded.stop()

  const rolledBack = new Database(path)
  rolledBack.exec(rollbackV23ToV21Sql)
  rolledBack.exec(rollbackV21ToV20Sql)
  rolledBack.exec(rollbackV20ToV19Sql)
  rolledBack.exec(rollbackV19ToV18Sql)
    rolledBack.exec(rollbackV18ToV17Sql)
  rolledBack.exec(rollbackV17ToV16Sql)
  rolledBack.exec(rollbackV16ToV15Sql)
  rolledBack.exec(rollbackV15ToV14Sql)
  rolledBack.exec(rollbackV14ToV13Sql)
  rolledBack.exec(rollbackV13ToV12Sql)
  assert.deepEqual(
    [rolledBack.pragma('user_version', { simple: true }), rolledBack.pragma('integrity_check', { simple: true }), rolledBack.pragma('foreign_key_check')],
    [12, 'ok', []],
  )
  assert.deepEqual(schemaOf(rolledBack), v12Schema, 'the rolled-back schema is exactly the one v12 code creates')
  const after = v12Rows(rolledBack)
  assert.deepEqual(after.logs, before.logs)
  assert.deepEqual(after.facts, before.facts)
  assert.deepEqual(rolledBack.prepare("SELECT source, observation FROM proactive_facts WHERE id = 'fact-v13'").get(),
    { source: 'connector:slack', observation: '部署失败' })
  rolledBack.prepare(`INSERT INTO proactive_decision_logs (id, kind, wake_reason, presence_state, gate_verdict, tokens_total, created_at, updated_at)
    VALUES ('log-after-rollback', 'wakeup', 'new_facts', 'present', 'allowed', 40, ?, ?)`).run(at(5), at(5))
  assert.equal(rolledBack.prepare('SELECT SUM(tokens_total) FROM proactive_decision_logs').pluck().get(), 340)
  rolledBack.close()

  const reupgraded = await start(directory)
  assert.equal(await reupgraded.read((db) => db.pragma('user_version', { simple: true })), SCHEMA_VERSION)
  assert.equal(await reupgraded.read((db) => db.prepare('SELECT SUM(tokens_total) FROM proactive_token_usage').pluck().get()), 340,
    'only decision-log usage comes back; memory consolidation and preempted wakeup spend without a log are lost')
  assert.equal((await reupgraded.api<Bootstrap>('/bootstrap', 200)).messages.length, 0)
})

test('a v13 database upgrades to the v14 attention ledger and rolls back to v13 with the documented SQL', async (context) => {
  const { root, start } = await fixture(context)
  // The parent commit's fresh-database path, i.e. exactly what v13 code creates and accepts.
  const createV13 = (path: string) => {
    const db = new Database(path)
    db.exec(initialSchema)
    db.exec(migrateV9ToV10Sql)
    db.exec(migrateV11ToV12Sql)
    db.exec(migrateV12ToV13Sql)
    db.pragma('user_version = 13')
    return db
  }
  const pristine = createV13(join(root, 'pristine-v13.db'))
  const v13Schema = schemaOf(pristine)
  pristine.close()

  const directory = join(root, 'upgraded')
  await mkdir(directory)
  const path = join(directory, 'damiao.db')
  const legacy = createV13(path)
  legacy.exec(`
    INSERT INTO proactive_token_usage (id, kind, tokens_total, created_at) VALUES ('ptu-v13', 'wakeup', 900, '${at(1)}');
    INSERT INTO proactive_notifications (id, focus_id, kind, known_summary, sent_at) VALUES ('pn-v13', 'F-05', 'say', '旧提醒', '${at(2)}');
  `)
  const v13Rows = (db: Connection) => ({
    usage: db.prepare('SELECT * FROM proactive_token_usage').all(),
    notifications: db.prepare('SELECT * FROM proactive_notifications').all(),
  })
  const before = v13Rows(legacy)
  legacy.close()

  const upgraded = await start(directory)
  const tables = await upgraded.read((db) => db.prepare<[], { name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('loops', 'loop_objects', 'evidence', 'touches', 'habits') ORDER BY name",
  ).all().map(({ name }) => name))
  assert.deepEqual(tables, ['evidence', 'habits', 'loop_objects', 'loops', 'touches'])
  assert.deepEqual(await upgraded.read(v13Rows), before, 'legacy proactive data is untouched by the additive migration')
  await upgraded.write((db) => db.exec(`
    INSERT INTO loops (id, source_key, title, created_at, updated_at) VALUES ('loop-1', 'focus:F-05', '合同续签', '${at(3)}', '${at(3)}');
    INSERT INTO loop_objects (loop_id, object_key) VALUES ('loop-1', 'gh:pr:org/repo#5');
    INSERT INTO evidence (id, object_key, loop_id, probe, level, verdict, summary, digest, observed_at)
      VALUES ('ev-1', 'gh:pr:org/repo#5', 'loop-1', 'gh_pr', 3, 'done', '#5 已合入', 'd1', '${at(4)}');
    INSERT INTO touches (id, at, loop_id, moment, lane, posture) VALUES ('t-1', '${at(5)}', 'loop-1', 'arrival', 'work', 'card');
    INSERT INTO habits (key, sentence, updated_at) VALUES ('arrival', '你通常 10 点后到岗', '${at(5)}');
  `))
  const violations = await upgraded.read((db) => {
    const attempt = (sql: string) => { try { db.exec(sql); return 'accepted' } catch (error) { return (error as Error).message } }
    return {
      shadowTokens: attempt(`INSERT INTO touches (id, at, lane, posture, tokens, shadow) VALUES ('t-2', '${at(6)}', 'work', 'card', 10, 1)`),
      shadowLlm: attempt(`INSERT INTO touches (id, at, lane, posture, rendered_by, shadow) VALUES ('t-3', '${at(6)}', 'work', 'card', 'llm', 1)`),
      upperKey: attempt("INSERT INTO loop_objects (loop_id, object_key) VALUES ('loop-1', 'GH:PR:Org/Repo#5')"),
      unknownProbe: attempt(`INSERT INTO loops (id, title, probe_kind, close_by, created_at, updated_at) VALUES ('loop-2', 'x', 'llm_judge', 'evidence', '${at(6)}', '${at(6)}')`),
      evidenceWithoutProbe: attempt(`INSERT INTO loops (id, title, close_by, created_at, updated_at) VALUES ('loop-3', 'x', 'evidence', '${at(6)}', '${at(6)}')`),
      closedWithoutTime: attempt(`INSERT INTO loops (id, title, state, created_at, updated_at) VALUES ('loop-4', 'x', 'soft_closed', '${at(6)}', '${at(6)}')`),
      habitsCap: attempt(Array.from({ length: 20 }, (_, index) =>
        `INSERT INTO habits (key, sentence, updated_at) VALUES ('h${index}', '第 ${index} 条', '${at(6)}');`).join('\n')),
      touchMetaNotJson: attempt(`INSERT INTO touches (id, at, lane, posture, meta_json) VALUES ('t-4', '${at(6)}', 'work', 'quiet', 'not json')`),
    }
  })
  assert.equal(await upgraded.read((db) => db.prepare("SELECT meta_json FROM touches WHERE id = 't-1'").pluck().get()), '{}',
    'touches written without an audit snapshot default to an empty one')
  for (const [name, outcome] of Object.entries(violations)) assert.notEqual(outcome, 'accepted', `${name} must be rejected by the schema`)
  assert.match(violations.habitsCap, /capped at 20 rows/)
  await upgraded.stop()

  const rolledBack = new Database(path)
  rolledBack.exec(rollbackV23ToV21Sql)
  rolledBack.exec(rollbackV21ToV20Sql)
  rolledBack.exec(rollbackV20ToV19Sql)
  rolledBack.exec(rollbackV19ToV18Sql)
    rolledBack.exec(rollbackV18ToV17Sql)
  rolledBack.exec(rollbackV17ToV16Sql)
  rolledBack.exec(rollbackV16ToV15Sql)
  rolledBack.exec(rollbackV15ToV14Sql)
  rolledBack.exec(rollbackV14ToV13Sql)
  assert.deepEqual(
    [rolledBack.pragma('user_version', { simple: true }), rolledBack.pragma('integrity_check', { simple: true }), rolledBack.pragma('foreign_key_check')],
    [13, 'ok', []],
  )
  assert.deepEqual(schemaOf(rolledBack), v13Schema, 'the rolled-back schema is exactly the one v13 code creates')
  assert.deepEqual(v13Rows(rolledBack), before)
  rolledBack.close()

  const reupgraded = await start(directory)
  assert.equal(await reupgraded.read((db) => db.pragma('user_version', { simple: true })), SCHEMA_VERSION)
  assert.equal(await reupgraded.read((db) => db.prepare('SELECT COUNT(*) FROM loops').pluck().get()), 0,
    'the attention ledger is rebuilt from FOCUS.md on the next shadow pass, not restored')
  assert.deepEqual(await reupgraded.read(v13Rows), before)
})


test('a v14 database retires completed watches and preserves their workers across migration and rollback', async (context) => {
  const { root, start } = await fixture(context)
  const directory = join(root, 'v14-herdr')
  await mkdir(directory)
  const legacy = new Database(join(directory, 'damiao.db'))
  legacy.exec(initialSchema)
  legacy.exec(migrateV9ToV10Sql)
  legacy.exec(migrateV11ToV12Sql)
  legacy.exec(migrateV12ToV13Sql)
  legacy.exec(migrateV13ToV14Sql)
  legacy.exec('PRAGMA user_version = 14')
  const stamp = '2026-12-09T00:00:00.000Z'
  legacy.prepare(`INSERT INTO herdr_watches (id, origin_message_id, goal, targets_json, status, created_at, updated_at)
    VALUES ('watch', 'message', 'done', '[]', 'done', ?, ?)`).run(stamp, stamp)
  legacy.prepare(`INSERT INTO herdr_workers (id, origin_message_id, watch_id, agent_name, kind, pane_id, owns_workspace, cwd, status, created_at, updated_at)
    VALUES ('worker', 'message', 'watch', 'dev', 'codex', 'w1:p1', 1, '/fixture', 'live', ?, ?)`).run(stamp, stamp)
  const worker = { ...legacy.prepare<[], Record<string, unknown>>('SELECT * FROM herdr_workers').get(), watch_id: null }
  const v14Schema = schemaOf(legacy)
  legacy.close()

  const upgraded = await start(directory)
  await upgraded.read((db) => {
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION)
    assert.deepEqual(db.prepare('SELECT * FROM herdr_sessions').all(), [])
    assert.deepEqual(db.prepare('SELECT session_id, terminal_id, agent_session_id FROM herdr_workers').get(),
      { session_id: null, terminal_id: null, agent_session_id: null })
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'herdr_incidents'").get(), undefined)
    assert.deepEqual(db.pragma('foreign_key_check'), [])
  })
  await upgraded.stop()
  const rolledBack = new Database(join(directory, 'damiao.db'))
  try {
    rolledBack.exec(rollbackV23ToV21Sql)
    rolledBack.exec(rollbackV21ToV20Sql)
    rolledBack.exec(rollbackV20ToV19Sql)
    rolledBack.exec(rollbackV19ToV18Sql)
    rolledBack.exec(rollbackV18ToV17Sql)
    rolledBack.exec(rollbackV17ToV16Sql)
    rolledBack.exec(rollbackV16ToV15Sql)
    rolledBack.exec(rollbackV15ToV14Sql)
    assert.equal(rolledBack.pragma('user_version', { simple: true }), 14)
    assert.equal(rolledBack.pragma('integrity_check', { simple: true }), 'ok')
    assert.deepEqual(rolledBack.pragma('foreign_key_check'), [])
    assert.deepEqual(schemaOf(rolledBack), v14Schema)
    assert.deepEqual(rolledBack.prepare('SELECT * FROM herdr_watches').all(), [])
    assert.deepEqual(rolledBack.prepare('SELECT * FROM herdr_workers').get(), worker)
  } finally {
    rolledBack.close()
  }
})

test('v17 to v18 migration matches a fresh database and rolls back without losing facts or orphan workers', async (t) => {
  const { root, start } = await fixture(t)
  const directory = join(root, 'herdr-v17')
  await mkdir(directory)
  const path = join(directory, 'damiao.db')
  const legacy = new Database(path)
  const { before, facts, workers } = (() => {
    try {
      for (const sql of [initialSchema, migrateV9ToV10Sql, migrateV11ToV12Sql, migrateV12ToV13Sql,
        migrateV13ToV14Sql, migrateV14ToV15Sql, migrateV15ToV16Sql, migrateV16ToV17Sql]) legacy.exec(sql)
      legacy.pragma('user_version = 17')
      legacy.prepare(`INSERT INTO world_facts (id, fact_key, summary, impact, expires_at, observed_at, created_at, updated_at)
        VALUES ('fact', 'fact', '现有态势', 'normal', '2099-01-01T00:00:00.000Z', ?, ?, ?)`).run(at(1), at(1), at(1))
      legacy.prepare(`INSERT INTO herdr_workers (id, origin_message_id, agent_name, kind, owns_workspace, cwd, status, created_at, updated_at)
        VALUES ('worker', 'orphan', 'fixture', 'fixture', 1, '/fixture', 'live', ?, ?)`).run(at(1), at(1))
      legacy.prepare(`INSERT INTO herdr_incidents (id, worker_id, agent_name, category, summary, evidence_excerpt, options_json,
        suggested_actions_json, status, created_at, updated_at)
        VALUES ('incident', 'worker', 'fixture', 'workspace_trust', '', '', '[]', '[]', 'open', ?, ?)`).run(at(1), at(1))
      return { before: schemaOf(legacy), facts: rows(legacy, 'world_facts', 'id'), workers: rows(legacy, 'herdr_workers', 'id') }
    } finally { legacy.close() }
  })()

  const fresh = await start(join(root, 'herdr-fresh'))
  const upgraded = await start(directory)
  const freshSchema = await fresh.read(schemaOf)
  await upgraded.read((db) => {
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION)
    assert.deepEqual(schemaOf(db), freshSchema)
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'herdr_incidents'").get(), undefined)
    assert.deepEqual(rows(db, 'world_facts', 'id'), facts.map((fact) => ({ ...fact as object, version: 1 })))
    assert.equal(db.prepare('SELECT origin_message_id FROM herdr_workers').pluck().get(), 'orphan')
    assert.deepEqual(db.pragma('foreign_key_check'), [])
  })
  await upgraded.stop()

  const rolledBack = new Database(path)
  try {
    rolledBack.prepare(`INSERT INTO herdr_sessions (id, origin_message_id, goal, status, created_at, updated_at)
      VALUES ('session', 'orphan', 'Legacy worker', 'active', ?, ?)`).run(at(1), at(1))
    const event = rolledBack.prepare(`INSERT INTO herdr_events (session_id, worker_id, type, dedupe_key, created_at)
      VALUES ('session', 'worker', 'needs_input', ?, ?)`)
    event.run('worker:needs_input:blocked:7:1', at(1))
    event.run('worker:needs_input:blocked:7:2', at(1))
    assert.throws(() => event.run('worker:needs_input:blocked:7:2', at(1)), { code: 'SQLITE_CONSTRAINT_UNIQUE' })
    rolledBack.prepare("UPDATE herdr_workers SET session_id = 'session', question_message_id = 'question'").run()
    assert.deepEqual(rolledBack.pragma('foreign_key_check'), [])
    rolledBack.exec(rollbackV23ToV21Sql)
    rolledBack.exec(rollbackV21ToV20Sql)
    rolledBack.exec(rollbackV20ToV19Sql)
    rolledBack.exec(rollbackV19ToV18Sql)
    rolledBack.exec(rollbackV18ToV17Sql)
    assert.equal(rolledBack.pragma('user_version', { simple: true }), 17)
    assert.deepEqual(schemaOf(rolledBack), before)
    assert.deepEqual(rows(rolledBack, 'world_facts', 'id'), facts)
    assert.deepEqual(rows(rolledBack, 'herdr_workers', 'id'), workers)
    assert.deepEqual(rows(rolledBack, 'herdr_incidents', 'id'), [])
    assert.deepEqual(rolledBack.pragma('foreign_key_check'), [])
  } finally { rolledBack.close() }

  const reopened = await start(directory)
  assert.deepEqual(await reopened.read(schemaOf), freshSchema)
  assert.deepEqual(await reopened.read((db) => rows(db, 'world_facts', 'id')), facts.map((fact) => ({ ...fact as object, version: 1 })))
  await reopened.stop()
  const interruptedRollback = new Database(path)
  try {
    interruptedRollback.exec(rollbackV23ToV21Sql)
    interruptedRollback.exec(rollbackV21ToV20Sql)
    interruptedRollback.exec(rollbackV20ToV19Sql)
    interruptedRollback.exec(rollbackV19ToV18Sql)
    interruptedRollback.exec('DROP TABLE herdr_events; DROP TABLE herdr_sessions;')
    interruptedRollback.exec(rollbackV18ToV17Sql)
    assert.equal(interruptedRollback.pragma('user_version', { simple: true }), 17)
    assert.deepEqual(schemaOf(interruptedRollback), before)
    assert.deepEqual(interruptedRollback.pragma('foreign_key_check'), [])
  } finally { interruptedRollback.close() }
})

test('a v16 database gains the world facts board and keeps historical briefing and Focus records', async (t) => {
  const { root, start } = await fixture(t)
  const directory = join(root, 'v16')
  await mkdir(directory)
  const path = join(directory, 'damiao.db')
  const legacy = new Database(path)
  const stamp = at(1)
  const legacyRuling = JSON.stringify({ ruling: { verdict: 'briefing', say: '等你确认' } })
  for (const sql of [initialSchema, migrateV9ToV10Sql, migrateV11ToV12Sql, migrateV12ToV13Sql,
    migrateV13ToV14Sql, migrateV14ToV15Sql, migrateV15ToV16Sql]) legacy.exec(sql)
  legacy.pragma('user_version = 16')
  legacy.prepare(`INSERT INTO loops (id, source_key, title, created_at, updated_at)
    VALUES ('legacy-briefing', 'sensor:inbox:old', '旧简报', ?, ?)`).run(stamp, stamp)
  legacy.exec("UPDATE loops SET trust = 'inferred' WHERE id = 'legacy-briefing'")
  const inferred = legacy.prepare(`INSERT INTO loops (id, source_key, title, trust, engaged_at, created_at, updated_at)
    VALUES (?, ?, ?, 'inferred', ?, ?, ?)`)
  inferred.run('legacy-focus', 'focus:F-03', '旧推断事项', null, stamp, stamp)
  inferred.run('legacy-engaged', 'sensor:inbox:engaged', '之前认领过的事项', stamp, stamp, stamp)
  inferred.run('legacy-candidate', 'sensor:inbox:candidate', '尚未认领的候选', null, stamp, stamp)
  legacy.prepare(`INSERT INTO touches (id, at, loop_id, lane, posture, shadow, meta_json)
    VALUES ('old-ruling', ?, 'legacy-briefing', 'work', 'tray', 0, ?)`).run(stamp, legacyRuling)
  legacy.close()

  const upgraded = await start(directory)
  await upgraded.read((db) => {
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION)
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_world_facts_active_exp'").get())
    assert.deepEqual(db.prepare('SELECT * FROM world_facts').all(), [])
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('world_facts') WHERE name = 'observed_at'").get())
    assert.deepEqual(db.prepare("SELECT meta_json FROM touches WHERE id = 'old-ruling'").get(), { meta_json: legacyRuling })
    assert.deepEqual(db.prepare("SELECT id, trust FROM loops WHERE id <> 'legacy-briefing' ORDER BY id").all(), [
      { id: 'legacy-candidate', trust: 'inferred' }, { id: 'legacy-engaged', trust: 'explicit' }, { id: 'legacy-focus', trust: 'explicit' },
    ])
  })
  const proactive = await upgraded.api<ProactiveState>('/proactive/state', 200)
  assert.deepEqual(proactive.todos.map(({ id }) => id).sort(), ['legacy-engaged', 'legacy-focus'])
  assert.equal(proactive.focus, null)
})

test('v18 to v19 migrates active legacy watches and orphan targets, keeps the queue, and restores the v18 schema', async (t) => {
  const { root, start } = await fixture(t)
  const directory = join(root, 'v18')
  await mkdir(directory)
  const path = join(directory, 'damiao.db')
  const legacy = new Database(path)
  for (const sql of [initialSchema, migrateV9ToV10Sql, migrateV11ToV12Sql, migrateV12ToV13Sql, migrateV13ToV14Sql,
    migrateV14ToV15Sql, migrateV15ToV16Sql, migrateV16ToV17Sql, migrateV17ToV18Sql]) legacy.exec(sql)
  legacy.pragma('user_version = 18')
  const before = schemaOf(legacy)
  const stamp = at(1)
  legacy.prepare(`INSERT INTO events (type, entity_id, version, summary_json, created_at)
    VALUES ('message.created', 'origin', 1, '{}', ?)`).run(stamp)
  legacy.prepare(`INSERT INTO messages (id, seq, role, content, refs_json, created_at) VALUES ('origin', 1, 'user', 'plan', '[]', ?)`).run(stamp)
  const watch = legacy.prepare(`INSERT INTO herdr_watches (id, origin_message_id, goal, follow_up_instructions, targets_json,
    status, created_at, updated_at) VALUES (?, ?, 'Plan', 'Implement', ?, ?, ?, ?)`)
  watch.run('legacy', 'origin', JSON.stringify([{ target: 'owned', paneId: 'w1:p1', sawWorking: true },
    { target: 'existing', paneId: 'w1:p2', initialStatus: 'blocked' }]), 'running', stamp, stamp)
  watch.run('orphan-attention', 'missing', '["missing-agent"]', 'needs_attention', stamp, stamp)
  watch.run('orphan-active', 'missing-2', '["w3:p1"]', 'watching', stamp, stamp)
  watch.run('finished', 'origin', '[]', 'done', stamp, stamp)
  legacy.prepare(`INSERT INTO herdr_sessions (id, origin_message_id, goal, status, created_at, updated_at)
    VALUES ('legacy', 'origin', 'Plan' || char(10, 10) || 'Implement', 'active', ?, ?)`).run(stamp, stamp)
  legacy.prepare(`INSERT INTO herdr_workers (id, origin_message_id, watch_id, session_id, agent_name, kind, owns_workspace, cwd,
    repo_root, pane_id, status, created_at, updated_at)
    VALUES ('worker', 'origin', 'legacy', 'legacy', 'owned', 'fixture', 1, '/repo/tree', '/repo', 'w1:p1', 'live', ?, ?)`).run(stamp, stamp)
  legacy.prepare(`INSERT INTO herdr_events (session_id, worker_id, type, dedupe_key, created_at)
    VALUES ('legacy', 'worker', 'needs_input', 'pending-input', ?)`).run(stamp)
  legacy.exec("INSERT INTO herdr_dispatch_counts VALUES ('origin', 3)")
  legacy.close()

  const upgraded = await start(directory)
  const fresh = await start(join(root, 'v19-fresh'))
  assert.deepEqual(await upgraded.read(schemaOf), await fresh.read(schemaOf))
  await upgraded.read((db) => {
    assert.deepEqual(db.pragma('foreign_key_check'), [])
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
    assert.deepEqual(db.prepare('SELECT id, origin_message_id, status, needs_attention FROM herdr_sessions ORDER BY id').all(), [
      { id: 'legacy', origin_message_id: 'origin', status: 'active', needs_attention: 0 },
      { id: 'orphan-active', origin_message_id: 'missing-2', status: 'active', needs_attention: 1 },
      { id: 'orphan-attention', origin_message_id: 'missing', status: 'active', needs_attention: 1 },
    ])
    assert.deepEqual(db.prepare("SELECT goal, spawn_count FROM herdr_sessions WHERE id = 'legacy'").get(), {
      goal: 'Plan\n\nImplement', spawn_count: 3,
    })
    assert.deepEqual(db.prepare('SELECT session_id, origin, control, agent_name FROM herdr_workers ORDER BY id').all(), [
      { session_id: 'legacy', origin: 'adopted', control: 'observe', agent_name: 'existing' },
      { session_id: 'orphan-active', origin: 'adopted', control: 'observe', agent_name: 'w3:p1' },
      { session_id: 'orphan-attention', origin: 'adopted', control: 'observe', agent_name: 'missing-agent' },
      { session_id: 'legacy', origin: 'damiao', control: 'drive', agent_name: 'owned' },
    ])
    assert.deepEqual(db.prepare('SELECT worker_id, type, handled_at FROM herdr_events ORDER BY seq').all(), [
      { worker_id: 'worker', type: 'needs_input', handled_at: null },
      { worker_id: null, type: 'milestone', handled_at: null },
    ])
    assert.throws(() => db.exec("UPDATE herdr_workers SET session_id = 'missing'"), { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' })
  })
  const adoptedId = await upgraded.write((db) => {
    const id = db.prepare("SELECT id FROM herdr_workers WHERE agent_name = 'existing'").pluck().get() as string
    db.prepare(`INSERT INTO herdr_events (session_id, worker_id, type, dedupe_key, created_at)
      VALUES ('legacy', ?, 'needs_input', 'external-history', ?)`).run(id, stamp)
    db.prepare(`INSERT INTO herdr_workers (id, origin_message_id, session_id, agent_name, kind, pane_id, owns_workspace,
      cwd, status, state, control, created_at, updated_at)
      VALUES ('owned-observe', 'origin', 'legacy', 'owned-observe', 'fixture', 'w1:p3', 1, '/repo', 'live', 'working', 'observe', ?, ?)`)
      .run(stamp, stamp)
    return id
  })
  await upgraded.stop()
  const rolledBack = new Database(path)
  try {
    rolledBack.exec(rollbackV23ToV21Sql)
    rolledBack.exec(rollbackV21ToV20Sql)
    rolledBack.exec(rollbackV20ToV19Sql)
    rolledBack.exec(rollbackV19ToV18Sql)
    assert.equal(rolledBack.pragma('user_version', { simple: true }), 18)
    assert.equal(rolledBack.pragma('foreign_keys', { simple: true }), 1)
    assert.deepEqual(rolledBack.pragma('foreign_key_check'), [])
    assert.deepEqual(schemaOf(rolledBack), before)
    assert.equal(rolledBack.prepare("SELECT watch_id FROM herdr_workers WHERE id = 'worker'").pluck().get(), 'legacy')
    assert.equal(rolledBack.prepare("SELECT status FROM herdr_watches WHERE id = 'orphan-attention'").pluck().get(), 'needs_attention')
    assert.equal(rolledBack.prepare("SELECT count FROM herdr_dispatch_counts WHERE origin_message_id = 'origin'").pluck().get(), 3)
    assert.equal(rolledBack.prepare("SELECT worker_id FROM herdr_events WHERE dedupe_key = 'pending-input'").pluck().get(), 'worker')
    assert.deepEqual(rolledBack.prepare("SELECT watch_id, status, control FROM herdr_workers WHERE id = ?").get(adoptedId),
      { watch_id: null, status: 'released', control: 'observe' })
    assert.equal(rolledBack.prepare("SELECT 1 FROM herdr_workers WHERE agent_name = 'missing-agent'").get(), undefined)
  } finally { rolledBack.close() }

  const reupgraded = await start(directory)
  assert.deepEqual(await reupgraded.read(schemaOf), await fresh.read(schemaOf))
  assert.deepEqual(await reupgraded.read((db) => db.pragma('foreign_key_check')), [])
  await reupgraded.read((db) => {
    assert.deepEqual(db.prepare("SELECT agent_name, origin, control FROM herdr_workers WHERE status = 'live' ORDER BY agent_name").all(), [
      { agent_name: 'existing', origin: 'adopted', control: 'observe' },
      { agent_name: 'missing-agent', origin: 'adopted', control: 'observe' },
      { agent_name: 'owned', origin: 'damiao', control: 'drive' },
      { agent_name: 'owned-observe', origin: 'damiao', control: 'observe' },
      { agent_name: 'w3:p1', origin: 'adopted', control: 'observe' },
    ])
    assert.deepEqual(db.prepare("SELECT origin, status, control FROM herdr_workers WHERE id = ?").get(adoptedId),
      { origin: 'adopted', status: 'released', control: 'observe' })
    assert.equal(db.prepare("SELECT worker_id FROM herdr_events WHERE dedupe_key = 'external-history'").pluck().get(), adoptedId)
  })
  await t.test('a worker completing cannot resume a migrated watch with a missing origin', async () => {
    const gateway = makeHerdrGateway({ run: () => Effect.die('No Herdr subprocess in this fixture') }, async () => null)
    const observer = new HerdrObserver(reupgraded.store, gateway, () => true)
    const sessionId = 'orphan-active'
    const workers = () => reupgraded.read((db) => sessionWorkers(db, sessionId))
    const worker = { name: 'migrated', paneId: 'w3:p1', agentKind: 'fixture', status: 'working', completionSeq: 1,
      stateChangeSeq: 1, cwd: directory, interactiveReady: true, launchPending: false, terminalId: 'migrated-term', agentSessionId: null }
    const now = Date.now()
    await observer.observe(await workers(), [worker], new Set(), now)
    await observer.observe(await workers(), [worker], new Set(), now + 1)
    assert.equal((await workers())[0]?.state, 'working')
    await observer.observe(await workers(), [{ ...worker, status: 'done', completionSeq: 2, stateChangeSeq: 2 }], new Set(), now + 2)
    const completed = (await workers())[0]!
    assert.equal(completed.state, 'completed')
    await reupgraded.read((db) => {
      assert.equal(activeHerdrSession(db, sessionId)?.needsAttention, 1)
      assert.deepEqual(db.prepare(`SELECT type, handled_at FROM herdr_events WHERE session_id = ? AND worker_id = ?`).get(sessionId, completed.id),
        { type: 'completed', handled_at: null })
    })
  })
})

test('v20 upgrades cleanly to v21 loop_continuations, enforces constraints, and rolls back to v20', async (t) => {
  const { root, start } = await fixture(t)
  const fresh = await start(join(root, 'v21-fresh'))
  const freshSchema = await fresh.read(schemaOf)
  const directory = join(root, 'v20-upgrade')
  const initial = await start(directory)
  await initial.stop()
  const path = join(directory, 'damiao.db')
  const legacy = new Database(path)
  legacy.exec(rollbackV23ToV21Sql)
  legacy.exec(rollbackV21ToV20Sql)
  const v20Schema = schemaOf(legacy)
  assert.equal(legacy.pragma('user_version', { simple: true }), 20)
  legacy.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, trust, lane, state, created_at, updated_at)
    VALUES ('loop-v20', 'focus:F-01', '已有跟进', 'you', 'you', 'explicit', 'work', 'open', ?, ?)`).run(at(1), at(1))
  legacy.close()

  const upgraded = await start(directory)
  await upgraded.read((db) => {
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION)
    assert.deepEqual(db.pragma('foreign_key_check'), [])
    assert.deepEqual(schemaOf(db), freshSchema)
    assert.deepEqual(db.prepare('SELECT id, title FROM loops').all(), [{ id: 'loop-v20', title: '已有跟进' }])
  })
  await upgraded.write((db) => {
    const attempt = (sql: string) => { try { db.exec(sql); return 'accepted' } catch (error) { return (error as Error).message } }
    assert.notEqual(attempt(`INSERT INTO loop_continuations (loop_id, prompt, status, max_hops, max_duration_minutes)
      VALUES ('loop-v20', 'x', 'running', 5, 120)`), 'accepted', 'running requires non-null run_id')
    assert.notEqual(attempt(`INSERT INTO loop_continuations (loop_id, prompt, status, max_hops, max_duration_minutes, run_id)
      VALUES ('loop-v20', 'x', 'armed', 5, 120, 'run-1')`), 'accepted', 'non-running forbids run_id')
    assert.notEqual(attempt(`INSERT INTO loop_continuations (loop_id, prompt, status, max_hops, max_duration_minutes)
      VALUES ('loop-v20', 'x', 'armed', 9, 120)`), 'accepted', 'max_hops above 8 must fail')
    assert.notEqual(attempt(`INSERT INTO loop_continuations (loop_id, prompt, status, max_hops, max_duration_minutes)
      VALUES ('loop-v20', 'x', 'armed', 5, 361)`), 'accepted', 'max_duration_minutes above 360 must fail')
    db.prepare(`INSERT INTO loop_continuations (loop_id, prompt, status, max_hops, max_duration_minutes)
      VALUES ('loop-v20', '核实状态', 'armed', 5, 120)`).run()
  })
  await upgraded.stop()

  const rolledBack = new Database(path)
  try {
    rolledBack.exec(rollbackV23ToV21Sql)
    rolledBack.exec(rollbackV21ToV20Sql)
    assert.equal(rolledBack.pragma('user_version', { simple: true }), 20)
    assert.equal(rolledBack.pragma('integrity_check', { simple: true }), 'ok')
    assert.deepEqual(rolledBack.pragma('foreign_key_check'), [])
    assert.deepEqual(schemaOf(rolledBack), v20Schema)
    assert.deepEqual(rolledBack.prepare('SELECT id, title FROM loops').all(), [{ id: 'loop-v20', title: '已有跟进' }])
  } finally {
    rolledBack.close()
  }

  const reupgraded = await start(directory)
  await reupgraded.read((db) => {
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION)
    assert.deepEqual(schemaOf(db), freshSchema)
    assert.deepEqual(db.prepare('SELECT * FROM loop_continuations').all(), [])
  })
})

test('v23 continuation budget migration preserves existing rows and is safe to retry', async (t) => {
  const { root, start } = await fixture(t)
  const directory = join(root, 'v23-upgrade')
  const initial = await start(directory)
  await initial.stop()
  const path = join(directory, 'damiao.db')
  const old = new Database(path)
  const rows = `SELECT * FROM loop_continuations`
  let existing
  try {
    old.exec(legacySchemaFixtureSql)
    old.exec(`
      ALTER TABLE loop_continuations DROP COLUMN budget_waived;
      PRAGMA user_version = 23;
      INSERT INTO loops (id, title, created_at, updated_at) VALUES ('v23-loop', '在跟事项', '${at(1)}', '${at(1)}');
      INSERT INTO loop_continuations (loop_id, prompt, status, max_hops, max_duration_minutes, hops_used, last_summary, tokens_used)
        VALUES ('v23-loop', '核实状态', 'waiting', 5, 120, 2, '现有进度', 456);
    `)
    existing = old.prepare(rows).all()
  } finally { old.close() }

  const upgraded = await start(directory)
  await upgraded.write((db) => {
    assert.deepEqual(db.prepare(rows).all(), [{ ...existing[0] as object, budget_waived: 0 }])
    assert.throws(() => db.prepare('UPDATE loop_continuations SET budget_waived = 2').run(), /CHECK constraint failed/)
    db.exec(`UPDATE loop_continuations SET budget_waived = 1; ${legacySchemaFixtureSql} PRAGMA user_version = 23;`)
  })
  await upgraded.stop()

  const retried = await start(directory)
  await retried.read((db) => {
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION)
    assert.deepEqual(db.prepare(rows).all(), [{ ...existing[0] as object, budget_waived: 1 }])
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
    assert.deepEqual(db.pragma('foreign_key_check'), [])
  })
})

test('v24 upgrades from a private WAL-inclusive backup and preserves legacy Todos without rearming work', async (t) => {
  const { root, start } = await fixture(t)
  await (await start(root)).stop()
  const file = join(root, 'damiao.db')
  const writer = new Database(file)
  t.after(() => writer.close())
  writer.pragma('wal_autocheckpoint = 0')
  writer.exec(legacySchemaFixtureSql)
  const now = new Date()
  const recent = now.toISOString()
  const stale = new Date(now.getTime() - 3 * 86_400_000).toISOString()
  const beforeAnchor = new Date(2026, 11, 17, 3).toISOString()
  const afterAnchor = new Date(2026, 11, 17, 4).toISOString()
  writer.exec(`
    INSERT INTO events (seq, type, entity_id, version, summary_json, created_at) VALUES
      (1, 'message.created', 'm1', 1, '{}', '${recent}'), (2, 'message.created', 'm2', 1, '{}', '${recent}');
    INSERT INTO messages (id, seq, role, content, refs_json, created_at) VALUES
      ('m1', 1, 'assistant', 'already sent', '[]', '${recent}'), ('m2', 2, 'assistant', 'different message', '[]', '${recent}');
    INSERT INTO loops (id, source_key, title, court, trust, state, fulfillment, due_at, surface_after, closed_at, created_at, updated_at) VALUES
      ('pending', 'focus:F-04', 'Deliver result', 'me', 'explicit', 'presumed_done', 1, '${recent}', '${recent}', NULL, '${recent}', '${recent}'),
      ('parked', 'focus:F-05', 'Parked item', 'you', 'explicit', 'someday', 0, NULL, NULL, NULL, '${recent}', '${recent}'),
      ('finished', 'focus:F-06', 'Finished item', 'you', 'explicit', 'soft_closed', 0, NULL, NULL, '${recent}', '${recent}', '${recent}'),
      ('dropped', 'focus:F-07', 'Dropped item', 'them', 'explicit', 'dropped', 0, NULL, NULL, NULL, '${recent}', '${recent}'),
      ('unclaimed', 'sensor:test:noise', 'Unclaimed candidate', 'you', 'inferred', 'open', 0, NULL, NULL, NULL, '${recent}', '${recent}');
    INSERT INTO loop_objects VALUES ('pending', 'generic:object'), ('parked', 'generic:object');
    INSERT INTO evidence (id, object_key, loop_id, probe, level, verdict, summary, digest, observed_at)
      VALUES ('e1', 'generic:object', 'pending', 'manual', 1, 'progressed', 'fixture evidence', 'proof', '${recent}');
    INSERT INTO loop_continuations (loop_id, prompt, status, max_hops, max_duration_minutes, run_id, pending_summary)
      VALUES ('pending', 'Legacy goal', 'running', 4, 60, 'old-run', 'Do not replay this draft');
    INSERT INTO touches (id, at, loop_id, lane, posture, shadow, digest, meta_json)
      VALUES ('t1', '${recent}', 'pending', 'work', 'quiet', 0, 'old-sent-key', '{"messageId":"m1"}');
    INSERT INTO touches (id, at, lane, posture, shadow, tokens, meta_json)
      VALUES ('background', '${afterAnchor}', 'work', 'quiet', 0, 3, '{"background":"agent_patrol"}');
    INSERT INTO proactive_token_usage VALUES ('usage-1', 'memory_consolidation', 4, '${beforeAnchor}'),
      ('usage-2', 'agent_patrol', 12, '${afterAnchor}'), ('usage-3', 'wakeup', 999, '${afterAnchor}');
    INSERT INTO habits (key, sentence, stats_json, pinned, updated_at) VALUES
      ('source:sensor:muted', 'Exclude muted source', '{}', 1, '${recent}'),
      ('source:sender:release-wire:ci%20bot', 'Exclude bot', '{}', 1, '${recent}'),
      ('source:sensor:kept', 'Keep this source', '{"kept":true}', 1, '${recent}'),
      ('source:sensor:unlearned', 'Not explicitly excluded', '{}', 0, '${recent}');
    INSERT INTO ambient_fragments (id, source, thread_id, sender, timestamp, content, content_hash, search_text, ingested_at) VALUES
      ('recent', 'fixture', 'group', 'test', '${recent}', 'recent body', 'recent', 'recent body', '${recent}'),
      ('late', 'fixture', 'group', 'test', '${stale}', 'late body', 'late', 'late body', '${recent}');
  `)
  assert.ok((await stat(`${file}-wal`)).size > 32)
  const legacyRows = ['loops', 'loop_objects', 'evidence', 'loop_continuations', 'touches'].map((table) =>
    writer.prepare(`SELECT * FROM ${table} ORDER BY 1`).all())

  const upgraded = await start(root)
  const state = await upgraded.api<ProactiveState>('/proactive/state', 200)
  const pendingTodo = state.todos.find(({ id }) => id === 'pending')!
  assert.equal(pendingTodo.state, 'faded')
  assert.deepEqual(state.preferences.excludedSources, ['sender:release-wire:ci%20bot', 'sensor:muted'])
  const backupDirectory = join(root, 'migration-backups')
  const backups = await readdir(backupDirectory)
  assert.equal(backups.length, 1)
  assert.equal((await stat(backupDirectory)).mode & 0o777, 0o700)
  const backupPath = join(backupDirectory, backups[0]!)
  assert.equal((await stat(backupPath)).mode & 0o777, 0o600)
  const backup = new Database(backupPath, { readonly: true })
  try {
    assert.equal(backup.pragma('user_version', { simple: true }), 24)
    assert.equal(backup.prepare("SELECT content FROM messages WHERE id = 'm1'").pluck().get(), 'already sent')
    assert.equal(backup.pragma('integrity_check', { simple: true }), 'ok')
    assert.equal(backup.prepare("SELECT 1 FROM sqlite_master WHERE name = 'todos'").get(), undefined)
  } finally { backup.close() }

  await upgraded.read((db) => {
    assert.deepEqual(['loops', 'loop_objects', 'evidence', 'loop_continuations', 'touches'].map((table) =>
      db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()), legacyRows)
    assert.deepEqual(db.prepare(`SELECT id, state, owner, closed_at AS closedAt FROM todos ORDER BY id`).all(), [
      { id: 'dropped', state: 'dismissed', owner: 'external', closedAt: recent },
      { id: 'finished', state: 'done', owner: 'user', closedAt: recent },
      { id: 'parked', state: 'open', owner: 'user', closedAt: null },
      { id: 'pending', state: 'faded', owner: 'assistant', closedAt: pendingTodo.closedAt },
    ])
    const pending = db.prepare<[], {
      legacy_ref: string; report_required: number; due_at: string; snoozed_until: string; evidence_json: string
    }>("SELECT * FROM todos WHERE id = 'pending'").get()!
    assert.deepEqual([pending.legacy_ref, pending.report_required, pending.due_at, pending.snoozed_until], ['F-04', 1, recent, recent])
    assert.equal(db.prepare("SELECT snoozed_until FROM todos WHERE id = 'parked'").pluck().get(), '9999-12-31T23:59:59.999Z')
    const evidence = JSON.parse(pending.evidence_json)
    assert.equal(evidence.observations[0].digest, 'proof')
    assert.deepEqual(evidence.deliverySeeds, [{ digest: 'old-sent-key', at: recent, messageId: 'm1' }])
    assert.equal(evidence.continuation.needsReconfirmation, true)
    assert.doesNotMatch(pending.evidence_json, /Do not replay/)
    assert.deepEqual(db.prepare('SELECT * FROM deliveries').all(), [])
    assert.deepEqual(db.prepare('SELECT * FROM focus').all(), [])
    assert.deepEqual(db.prepare('SELECT id, baseline, expires_at FROM ambient_fragments ORDER BY id').all(), [
      { id: 'late', baseline: 0, expires_at: null },
      { id: 'recent', baseline: 1, expires_at: new Date(now.getTime() + 2 * 86_400_000).toISOString() },
    ])
    assert.equal(db.prepare('SELECT feed_seq FROM proactive_checkpoint').pluck().get(), 2)
    assert.deepEqual(rows(db, 'background_token_usage', 'day_key'), [
      { day_key: '2026-12-16', tokens: 4 }, { day_key: '2026-12-17', tokens: 15 },
    ])
  })

  const confirmed = await upgraded.api<ProactiveTodo>('/proactive/todos/pending', 200,
    { version: pendingTodo.version, state: 'open', claim: true }, 'PATCH')
  assert.equal(confirmed.state, 'open')
  assert.equal(confirmed.needsReconfirmation, undefined)
  assert.equal(confirmed.version, pendingTodo.version + 1)

  await upgraded.write((db) => {
    db.exec(`
      INSERT INTO decision_runs (id, snapshot_key, day_key, engine, rubric, status, started_at)
        VALUES ('run', 'snapshot', 'fixture-day', 'generative', 'v1', 'sent', '${recent}');
      INSERT INTO deliveries (id, run_id, message_id, subject, intent_key, material_key, mode, sent_at)
        VALUES ('d1', 'run', 'm1', 'subject', 'intent', 'material', 'quiet', '${recent}');
    `)
    assert.throws(() => db.exec(`INSERT INTO deliveries (id, message_id, subject, intent_key, material_key, mode, sent_at)
      VALUES ('d2', 'm2', 'subject', 'intent', 'material', 'ring', '${recent}')`), { code: 'SQLITE_CONSTRAINT_UNIQUE' })
    db.exec("DELETE FROM decision_runs WHERE id = 'run'")
    assert.equal(db.prepare('SELECT run_id FROM deliveries').pluck().get(), null)
    db.exec("DELETE FROM messages WHERE id = 'm1'")
    assert.deepEqual(db.prepare('SELECT * FROM deliveries').all(), [])
  })
  await upgraded.stop()
  const reopened = await start(root)
  assert.equal(await reopened.read((db) => db.prepare('SELECT COUNT(*) FROM todos').pluck().get()), 4)
  assert.deepEqual(await readdir(backupDirectory), backups)
})

test('v25 repairs untouched legacy sensor and presumed-done imports but preserves real open and user-edited todos', async (t) => {
  const { root, start } = await fixture(t)
  await (await start(root)).stop()
  const path = join(root, 'damiao.db')
  const old = new Database(path)
  const now = new Date()
  const iso = now.toISOString()
  old.pragma('foreign_keys = OFF')
  old.exec(legacySchemaFixtureSql)
  old.exec(`
    INSERT INTO loops (id, source_key, title, court, trust, state, engaged_at, created_at, updated_at) VALUES
      ('zombie', 'sensor:fixture:obsolete', 'Old auto-import', 'you', 'explicit', 'open', NULL, '${iso}', '${iso}'),
      ('presumed', 'focus:F-01', 'Probably resolved', 'you', 'explicit', 'presumed_done', NULL, '${iso}', '${iso}'),
      ('claimed', 'sensor:fixture:claimed', 'Claimed task', 'me', 'explicit', 'open', '${iso}', '${iso}', '${iso}'),
      ('edited', 'sensor:fixture:edited', 'Previously imported', 'you', 'explicit', 'open', NULL, '${iso}', '${iso}');
  `)
  migrateProactive(old, now)
  old.exec(`
    PRAGMA user_version = 25;
    UPDATE proactive_preferences SET config_json = '{"enabled":true,"muted":false,"engine":"auto","dailyUsdCap":0.25,
      "windowHours":48,"dailyMessages":3,"excludedSources":[],"rules":[]}' WHERE id = 1;
    UPDATE todos SET title = 'User edited this', version = 2 WHERE id = 'edited';
    INSERT INTO todos (id,title,subject,intent_key,material_key,origin,state,owner,completion,created_at,updated_at)
      VALUES ('new','New open task','manual:new','todo','initial','explicit','open','user','manual','${iso}','${iso}');
    INSERT INTO focus (id,todo_id,subject,label,source_ref,started_at)
      VALUES ('active','claimed','legacy:claimed','Claimed task','manual','${iso}');
  `)
  old.close()
  const upgraded = await start(root)
  const items = await upgraded.api<ProactiveState>('/proactive/state', 200)
  const stateById = Object.fromEntries(items.todos.map(({ id, state, origin, version, reviewNote }) => [id, { state, origin, version, reviewNote }]))
  assert.deepEqual(Object.entries(stateById).filter(([, { state }]) => state === 'open').map(([id]) => id).sort(),
    ['claimed', 'edited', 'new'])
  assert.equal(stateById.zombie?.origin, 'inferred')
  assert.equal(stateById.zombie?.state, 'faded')
  assert.equal(stateById.presumed?.state, 'faded')
  assert.match(stateById.presumed?.reviewNote ?? '', /can be reopened/)
  assert.equal(items.focus?.todoId, 'claimed')
  assert.equal(items.preferences.dailyUsdCap, 10)
  await upgraded.write((db) => {
    const before = db.prepare('SELECT * FROM todos ORDER BY id').all()
    repairLegacyProactiveTodos(db, new Date(now.getTime() + 1000))
    assert.deepEqual(db.prepare('SELECT * FROM todos ORDER BY id').all(), before)
    assert.deepEqual(db.pragma('foreign_key_check'), [])
  })
})

test('v26 budget migration preserves raw usage and backfills the previous token charge', async (t) => {
  const { root, start } = await fixture(t)
  await (await start(root)).stop()
  const old = new Database(join(root, 'damiao.db'))
  try {
    old.exec(withoutWorldFactCandidates + withoutExecutionLedger + `
      ALTER TABLE decision_runs DROP COLUMN effective_tokens;
      PRAGMA user_version = 26;
      INSERT INTO decision_runs (id,snapshot_key,day_key,engine,rubric,status,input_tokens,output_tokens,cost_micro_usd,started_at)
      VALUES ('old','snapshot','2026-11-20','main','two-stage-v1','failed',120,5,20,'${at(0)}');
    `)
  } finally { old.close() }
  const upgraded = await start(root)
  assert.deepEqual(await upgraded.read((db) => db.prepare(`SELECT input_tokens, output_tokens, effective_tokens, cost_micro_usd
    FROM decision_runs WHERE id = 'old'`).get()), { input_tokens: 120, output_tokens: 5, effective_tokens: 125, cost_micro_usd: 20 })
})

test('a sensor replay claims a v24 Feed in place without renewing it or advancing the checkpoint', async (t) => {
  const { root, start } = await fixture(t)
  await (await start(root)).stop()
  const timestamp = new Date(Date.now() - 6 * 3_600_000).toISOString()
  const content = 'release replay fixture'
  const old = new Database(join(root, 'damiao.db'))
  try {
    old.exec(legacySchemaFixtureSql)
    old.prepare(`INSERT INTO ambient_fragments (id, source, thread_id, sender, timestamp, content, content_hash, search_text, ingested_at)
      VALUES ('old-feed', 'release-wire', 'updates', 'CI', ?, ?, ?, ?, ?)`)
      .run(timestamp, content, computeContentHash(content), content, timestamp)
  } finally { old.close() }

  const app = await start(root)
  const { sensorRuntime, connectorRegistry } = await app.runtime.runPromise(AmbientContextService)
  connectorRegistry.register({
    id: 'release-wire', kind: 'local-plugin', name: 'Release Wire', description: 'fixture', configSchema: [],
    async probe() { return { status: 'ready', detail: 'ok' } },
  })
  let runs = 0
  sensorRuntime.register({
    id: 'release-feed', connectorId: 'release-wire', mode: 'pull', name: 'Release Feed', description: 'fixture', configSchema: [],
    async poll() {
      return {
        events: ++runs === 1 ? [] : [{
          objectId: 'old-event', threadId: 'updates', sender: 'CI', observedAt: timestamp, observation: content,
        }],
        nextCursor: { runs }, baselineEstablished: true,
      }
    },
  })
  await app.api('/v2/connectors/release-wire', 200, { enabled: true }, 'PATCH')
  await app.api('/sensors/release-feed', 200, { enabled: true }, 'PATCH')
  await app.api('/proactive/preferences', 200, { windowHours: 72 }, 'PUT')
  const feeds = () => app.api<ProactiveFeedPage>('/proactive/feeds', 200)
  const checkpoint = () => app.read((db) => db.prepare('SELECT feed_seq FROM proactive_checkpoint').pluck().get())
  const expiry = new Date(Date.parse(timestamp) + 48 * 3_600_000).toISOString()
  assert.deepEqual((await feeds()).feeds, [])
  const before = await checkpoint()
  const baseline = await app.api<SensorRunResultPayload>('/sensors/release-feed/run', 200, {})
  assert.equal(baseline.ok, true, baseline.error ?? undefined)
  const replay = await app.api<SensorRunResultPayload>('/sensors/release-feed/run', 200, {})
  assert.equal(replay.ok, true, replay.error ?? undefined)
  assert.deepEqual([replay.isBaselineRun, replay.insertedCount, replay.deduplicatedCount], [false, 0, 1])
  const visible = (await feeds()).feeds
  assert.deepEqual(visible.map(({ id, sensorId, connectorId, expiresAt, baseline }) => [id, sensorId, connectorId, expiresAt, baseline]),
    [['old-feed', 'release-feed', 'release-wire', expiry, true]])
  assert.equal(await checkpoint(), before)
  const indexed = await app.api<AmbientFragmentListPayload>('/connectors/search?q=release', 200)
  assert.deepEqual(indexed.items.map(({ id }) => id), ['old-feed'])
})

test('a failed integrity check rolls back both historical and new migration steps', async (t) => {
  const { root, start } = await fixture(t)
  await (await start(root)).stop()
  const path = join(root, 'damiao.db')
  const old = new Database(path)
  old.pragma('foreign_keys = OFF')
  old.exec(legacySchemaFixtureSql)
  old.exec(`ALTER TABLE loop_continuations DROP COLUMN budget_waived; PRAGMA user_version = 23;
    INSERT INTO loop_objects VALUES ('orphan', 'fixture:object');`)
  const before = schemaOf(old)
  old.close()
  await assert.rejects(start(root), new RegExp(`Database foreign key check failed after v${SCHEMA_VERSION} migration`))
  const failed = new Database(path, { readonly: true })
  try {
    assert.equal(failed.pragma('user_version', { simple: true }), 23)
    assert.deepEqual(schemaOf(failed), before)
    assert.deepEqual(failed.prepare('SELECT * FROM loop_objects').all(), [{ loop_id: 'orphan', object_key: 'fixture:object' }])
  } finally { failed.close() }
  assert.equal((await readdir(join(root, 'migration-backups'))).length, 1)
})

test('cold overflow cannot evict visible feeds or renew expiry on replay', async (t) => {
  const { root, start } = await fixture(t)
  const app = await start(root)
  const now = new Date('2026-12-17T00:00:00.000Z')
  const future = { source: 'fixture', threadId: 'group', sender: 'someone', timestamp: '2026-12-27T00:00:00Z', content: 'future' }
  const recent = { ...future, timestamp: '2026-12-16T00:00:00Z', content: 'recent' }
  const stale = { ...future, timestamp: '2026-12-10T00:00:00Z', content: 'stale' }
  await app.write((db) => {
    const tx = {
      db, now: now.toISOString(), afterCommit: () => {}, abortIcebreakerOwner: () => {},
      appendEvent: () => { throw new Error('unexpected event') },
    }
    const first = ingestAmbientFragmentsInTx(tx, [future, recent, stale], 1, now,
      { sensorId: 's1', connectorId: 'c1', baseline: true })
    assert.deepEqual([first.totalFragments, first.evictedCount], [2, 1])
    const replay = ingestAmbientFragmentsInTx(tx, [recent], 1, new Date('2026-12-17T12:00:00.000Z'),
      { sensorId: 's2', connectorId: null, baseline: false, windowHours: 72 })
    assert.deepEqual([replay.inserted.length, replay.deduplicatedCount], [0, 1])
    assert.deepEqual(db.prepare('SELECT content, expires_at, sensor_id, connector_id, baseline FROM ambient_fragments ORDER BY content').all(), [
      { content: 'future', expires_at: '2026-12-19T00:00:00.000Z', sensor_id: 's1', connector_id: 'c1', baseline: 1 },
      { content: 'recent', expires_at: '2026-12-18T00:00:00.000Z', sensor_id: 's1', connector_id: 'c1', baseline: 1 },
    ])
    assert.equal(evictOverflowFragmentsInTx(tx, 1, new Date('2026-12-18T00:00:00.000Z')), 1)
    assert.deepEqual(db.prepare("SELECT rowid FROM ambient_fragments_fts WHERE ambient_fragments_fts MATCH 'recent'").all(), [])
  })
})
