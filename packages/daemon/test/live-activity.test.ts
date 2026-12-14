import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  ClientRequestId,
  LiveActivitySnapshot,
  type MessageResult,
} from '@damiao/contracts'
import { Effect, Schema } from 'effect'
import { closeHerdrSession } from '../src/contexts/brain/herdr-session.js'
import { collectLiveActivitySnapshot } from '../src/edge/live-activity.js'
import { startTestDaemon as startDaemon } from './fixtures/start-daemon.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'

async function startFixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'damiao-live-activity-'))
  const directory = join(root, 'state')
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  context.after(async () => {
    try {
      await daemon?.stop()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  try {
    daemon = await startDaemon({ port: 0 })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }

  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://${address.address}:${address.port}/v1`
  const token = (await readFile(join(directory, 'token'), 'utf8')).trim()
  const headers = { Authorization: `Bearer ${token}` }

  return {
    url,
    headers,
    run: daemon.runtime.runPromise,
    store: daemon.runtime.runSync(SqliteStore),
  }
}

test('GET /v1/live-activity requires auth and returns a valid LiveActivitySnapshot for empty and populated state', async (context) => {
  const { url, headers, run, store } = await startFixture(context)

  // Unauthenticated request rejected with 401
  const unauth = await fetch(`${url}/live-activity`, { signal: AbortSignal.timeout(5_000) })
  assert.equal(unauth.status, 401)

  // Initial empty state decodes cleanly against LiveActivitySnapshot schema
  const emptyResp = await fetch(`${url}/live-activity`, { headers, signal: AbortSignal.timeout(5_000) })
  assert.equal(emptyResp.status, 200)
  const emptySnapshot = Schema.decodeUnknownSync(LiveActivitySnapshot)(await emptyResp.json())
  assert.deepEqual(emptySnapshot.activeWatches, [])
  assert.equal(emptySnapshot.recentPatrol, null)
  assert.deepEqual(emptySnapshot.runningSchedules, [])
  assert.equal(emptySnapshot.proactivePaused, false)
  assert.equal(emptySnapshot.pendingAttentionCount, 0)
  assert.equal(emptySnapshot.needsAttentionCount, 0)
  assert.equal(emptySnapshot.activeWatchTargetCount, 0)
  assert.ok(!Number.isNaN(Date.parse(emptySnapshot.generatedAt)))

  // Seed a real user message so schedule/decision foreign keys are valid
  const msgResp = await fetch(`${url}/messages`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientRequestId: ClientRequestId.make(randomUUID()),
      expectedVersion: 0,
      content: '帮我盯一下后台任务',
    }),
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(msgResp.status, 201)
  const { message } = (await msgResp.json()) as MessageResult

  const t1 = '2026-12-04T07:59:00.000Z'
  const t2 = '2026-12-04T07:59:30.000Z'
  const t3 = '2026-12-04T07:59:50.000Z'

  const recentAttention = new Date().toISOString()
  const expiredAttention = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
  await run(store.write(({ db }) => {
    const session = db.prepare(`INSERT INTO herdr_sessions
      (id, origin_message_id, goal, status, needs_attention, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    session.run('session-active', message.id, '盯紧 PR 审查代理', 'active', 0, t1, t2)
    session.run('session-done', message.id, '已完成的旧任务', 'delivered', 0, t1, t1)
    session.run('session-attention', message.id, '失败的协调', 'active', 1, t1, recentAttention)
    session.run('session-quiet', message.id, '没有停靠工位的求助', 'active', 1, t1, recentAttention)
    session.run('session-history', message.id, '过期告警', 'active', 1, t1, expiredAttention)
    const worker = db.prepare(`INSERT INTO herdr_workers
      (id, origin_message_id, session_id, agent_name, kind, owns_workspace, cwd, status, state, question_message_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'fixture', 0, '/fixture', ?, ?, ?, ?, ?)`)
    for (const [name, status, state, parked] of [
      ['reviewer', 'live', 'working', null], ['second-reviewer', 'live', 'needs_input', 'q'],
      ['released', 'released', 'working', 'q'], ['exited', 'live', 'exited', 'q'], ['starting', 'starting', 'starting', 'q'],
    ] as const) worker.run(name, message.id, 'session-active', name, status, state, parked, t1, t1)
    worker.run('attention-a', message.id, 'session-attention', 'first', 'live', 'needs_input', 'session-question', t1, t1)
    worker.run('attention-b', message.id, 'session-attention', 'second', 'live', 'needs_input', 'session-question', t1, t1)
    worker.run('completed-session', message.id, 'session-done', 'other', 'live', 'needs_input', 'q', t1, t1)

    db.exec("INSERT INTO loops (id, title, court, close_by, created_at, updated_at) VALUES ('loop-live', '版本验收', 'you', 'you', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')")
    const touch = db.prepare(`INSERT INTO touches (id, at, loop_id, lane, posture, shadow, meta_json) VALUES (?, ?, ?, 'work', ?, 0, ?)`)
    touch.run('log-older', t1, 'loop-live', 'tray', '{}')
    touch.run('log-newer', t2, 'loop-live', 'card', '{}')
    touch.run('touch_triage_state', t3, null, 'quiet', '{"triage":{}}')

    // Schedule with one running run and one completed run
    db.prepare(`
      INSERT INTO schedules (
        id, kind, title, query_prompt, report_mode, origin_message_id, timezone,
        rule_kind, rule_json, next_fire_at, status, created_at, updated_at
      ) VALUES (?, 'readonly_query', ?, ?, 'on_change', ?, 'UTC', 'daily', '{"kind":"daily","hour":9,"minute":0}', ?, 'active', ?, ?)
    `).run('sched-1', '晨间仓库巡检', '检查未合并 PR', message.id, t3, t1, t1)

    db.prepare(`
      INSERT INTO schedule_runs (id, schedule_id, scheduled_at, actual_started_at, status)
      VALUES (?, ?, ?, ?, 'running')
    `).run('run-1', 'sched-1', t2, t2)
    db.prepare(`
      INSERT INTO schedule_runs (id, schedule_id, scheduled_at, actual_started_at, finished_at, status)
      VALUES (?, ?, ?, ?, ?, 'delivered')
    `).run('run-0', 'sched-1', t1, t1, t1)

    // Pending decision + approved decision (only pending should count)
    db.prepare(`
      INSERT INTO decisions (id, thread_id, kind, proposal_json, status, created_at)
      VALUES ('dec-pending', NULL, 'external_write', '{}', 'pending', ?)
    `).run(t2)
    db.prepare(`
      INSERT INTO decisions (id, thread_id, kind, proposal_json, status, created_at)
      VALUES ('dec-done', NULL, 'external_write', '{}', 'approved', ?)
    `).run(t1)
  }))

  // Pause proactive notifications via API
  const pauseResp = await fetch(`${url}/attention/config`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mutedUntil: '2099-01-01T00:00:00Z' }),
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(pauseResp.status, 200)

  const populatedResp = await fetch(`${url}/live-activity`, { headers, signal: AbortSignal.timeout(5_000) })
  assert.equal(populatedResp.status, 200)
  const snapshot = Schema.decodeUnknownSync(LiveActivitySnapshot)(await populatedResp.json())

  assert.deepEqual(new Set(snapshot.activeWatches.map(({ watchId }) => watchId)),
    new Set(['session-active', 'session-attention', 'session-history', 'session-quiet']))
  assert.deepEqual(snapshot.activeWatches.find(({ watchId }) => watchId === 'session-active'), {
    watchId: 'session-active', goal: '盯紧 PR 审查代理', targets: ['reviewer', 'second-reviewer', 'starting'], updatedAt: t2,
  })
  assert.deepEqual(snapshot.recentPatrol, {
    id: 'log-newer',
    decision: 'deliver',
    summary: '版本验收：这件事有进展，已发出提醒。',
    createdAt: t2,
  })
  assert.deepEqual(snapshot.runningSchedules, [
    {
      id: 'sched-1',
      title: '晨间仓库巡检',
      startedAt: t2,
    },
  ])
  assert.equal(snapshot.proactivePaused, true)
  assert.equal(snapshot.pendingAttentionCount, 1)
  assert.equal(snapshot.needsAttentionCount, 3)
  assert.equal(snapshot.activeWatchTargetCount, 5)

  await run(store.write(({ db }) => {
    closeHerdrSession(db, 'session-attention', 'cancelled', recentAttention)
    closeHerdrSession(db, 'session-quiet', 'cancelled', recentAttention)
    closeHerdrSession(db, 'session-active', 'cancelled', recentAttention)
  }))
  const afterCancellation = await fetch(`${url}/live-activity`, { headers, signal: AbortSignal.timeout(5_000) })
  assert.equal(Schema.decodeUnknownSync(LiveActivitySnapshot)(await afterCancellation.json()).needsAttentionCount, 0)

  // Degraded fallback when a bounded-context reader fails
  const degraded = await run(collectLiveActivitySnapshot({
    schedules: {
      listRunningRuns: () => Effect.fail(new Error('simulated read failure')),
    } as never,
  }))
  assert.deepEqual(degraded.runningSchedules, [])
  assert.equal(degraded.activeWatches.length, 1)
  assert.equal(degraded.pendingAttentionCount, 1)

  // Multiline & overly long session goals are collapsed to a single concise line
  await run(store.write(({ db }) => {
    const longFirstLine = 'DEMO-15 示例笔记应用的多设备同步功能需要独立评审，检查离线编辑和冲突恢复的所有步骤 ' + '很长'.repeat(40)
    db.prepare(`
      INSERT INTO herdr_sessions (id, origin_message_id, goal, status, needs_attention, created_at, updated_at)
      VALUES (?, ?, ?, 'active', 0, ?, ?)
    `).run('session-multiline', message.id, `\n  ${longFirstLine}\n1) 第二行详细交接指令不应透传给气泡`, t2, t2)
  }))
  const summarizedResp = await fetch(`${url}/live-activity`, { headers, signal: AbortSignal.timeout(5_000) })
  const summarized = Schema.decodeUnknownSync(LiveActivitySnapshot)(await summarizedResp.json())
  const multilineWatch = summarized.activeWatches.find(({ watchId }) => watchId === 'session-multiline')
  assert.ok(multilineWatch)
  assert.ok(!multilineWatch.goal.includes('\n'))
  assert.ok(!multilineWatch.goal.includes('第二行'))
  assert.equal(multilineWatch.goal.length, 80)
  assert.ok(multilineWatch.goal.endsWith('…'))
})
