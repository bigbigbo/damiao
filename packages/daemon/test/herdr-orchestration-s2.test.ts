import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { Effect, Layer, Schema } from 'effect'
import type { HerdrCleanupResult, MessageId, ThreadId } from '@damiao/contracts'
import { BrainInference } from '../src/contexts/brain/domain.js'
import { authorizedHerdrDirectory, herdrScreenFingerprints } from '../src/contexts/brain/herdr-worker-io.js'
import { HerdrObserver } from '../src/contexts/brain/herdr-observer.js'
import { getSessionWorker } from '../src/contexts/brain/herdr-session.js'
import { HerdrOrchestration, HerdrOrchestrationService } from '../src/contexts/brain/herdr-dispatch.js'
import { AttentionService } from '../src/contexts/attention/infra.js'
import { Schedules } from '../src/contexts/schedules/infra.js'
import { herdrLifecycleBashReason } from '../src/contexts/brain/command-guards.js'
import { maxOrchestrationFileBytes } from '../src/contexts/brain/orchestration-prefs.js'
import { startDaemon } from '../src/edge/server.js'
import { CommandError, CommandRunner, type CommandRequest } from '../src/platform/command-runner.js'
import { DaemonConfig } from '../src/platform/config.js'
import { HerdrGateway, makeHerdrGateway } from '../src/platform/herdr-gateway.js'
import { initialSchema, migrateV9ToV10Sql } from '../src/platform/schema.js'
import { SCHEMA_VERSION, SqliteStore } from '../src/platform/sqlite-store.js'

const reply = (stdout: string) => Effect.succeed({ stdout, stderr: '' })
const envelope = (result: object) => reply(JSON.stringify({ result }))
const old = '2025-01-01T00:00:00.000Z'

async function fixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'orch-s2-'))
  const home = join(root, 'agent')
  const repo = join(root, 'repo')
  const checkout = join(root, 'checkout')
  await Promise.all([home, repo, checkout].map((path) => mkdir(path)))
  const calls: CommandRequest[] = []
  const agents = new Map<string, { name: string | null; pane_id: string; agent: string; agent_status: string; completion_seq: number | null; cwd: string; terminal_id?: string }>()
  const workspaces = new Map<string, { workspace_id: string; label: string; worktree?: { is_linked_worktree: boolean; checkout_path?: string } }>()
  const panes = new Map<string, string>()
  const blocked = new Set<string>()
  const reportBlockedAgent = new Set<string>()
  const startFailures = new Map<string, string>()
  let screen = 'Workspace Trust? token=private-test-value\n'
  const fast = new Set<string>()
  const withoutCompletionSeq = new Set<string>()
  const stalledPrompts = new Set<string>()
  const existingBranches = new Set<string>()
  const promptFiles: string[] = []
  let dirty = ''
  let onGitStatus: (() => void) | undefined
  let onAgentList: (() => void) | undefined
  let realGitStatus = false
  let disconnected = false
  let sequence = 0
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  context.after(async () => {
    await daemon?.stop()
    await Promise.all(promptFiles.map((file) => rm(dirname(file), { recursive: true, force: true })))
    await rm(root, { recursive: true, force: true })
  })
  const commands: CommandRunner['Service'] = {
    run(request) {
      return Effect.suspend(() => {
        calls.push(request)
        const [group, action, entity] = request.args
        const value = (flag: string) => request.args[request.args.indexOf(flag) + 1]!
        if (request.command === 'git') {
          if (request.args.includes('status')) {
            onGitStatus?.()
            if (!realGitStatus) return reply(dirty)
            const status = execFileSync('git', [...request.args], { env: request.env, encoding: 'utf8' })
            return reply(status)
          }
          if (request.args.includes('--show-current') && realGitStatus) {
            return reply(execFileSync('git', [...request.args], { env: request.env, encoding: 'utf8' }))
          }
          if (request.args.includes('log')) return reply('abc123 work in the branch\n')
          if (request.args.includes('rev-parse')) return reply('f'.repeat(40) + '\n')
          if (request.args.includes('remove')) {
            if (realGitStatus) execFileSync('git', [...request.args], { env: request.env })
            return reply('')
          }
        }
        if (group === 'status') return reply(JSON.stringify({ client: { version: '0.9.5' }, server: { running: true } }))
        if (group === 'integration') return reply('')
        if (group === '--skill') return reply('---\nname: herdr\ndescription: Terminal workflow\n---\n')
        if (group === 'workspace' && action === 'list') {
          return disconnected ? reply('no connection') : envelope({ workspaces: [...workspaces.values()] })
        }
        if (group === 'agent' && action === 'list') {
          onAgentList?.()
          return envelope({ agents: [...agents.values()] })
        }
        if (group === 'agent' && action === 'get') return envelope({ agent: agents.get(entity!) })
        if (group === 'pane' && action === 'send-keys') return envelope({ type: 'ok' })
        if (group === 'pane' && action === 'get') return envelope({ pane: { pane_id: entity, cwd: panes.get(entity!) } })
        if (group === 'pane' && action === 'list') return envelope({ panes: [...panes].map(([pane_id, cwd]) => ({ pane_id, cwd })) })
        if (action === 'create' && (group === 'workspace' || group === 'worktree' || group === 'tab')) {
          if (group === 'worktree' && existingBranches.has(value('--branch'))) {
            return Effect.fail(new CommandError({ ...request, message: 'branch exists', code: null, exitCode: 1, stdout: '',
              stderr: '{"error":{"code":"branch_exists"}}' }))
          }
          const workspaceId = group === 'tab' ? value('--workspace') : `w${++sequence}`
          const pane_id = group === 'tab' ? `${workspaceId}:p${++sequence}` : `${workspaceId}:pA`
          const workspace = group === 'tab' ? workspaces.get(workspaceId)! : {
            workspace_id: workspaceId, label: value('--label'),
            ...(group === 'worktree' ? { worktree: { is_linked_worktree: true, checkout_path: checkout } } : {}),
          }
          workspaces.set(workspaceId, workspace)
          panes.set(pane_id, group === 'worktree' ? checkout : value('--cwd'))
          return envelope({ workspace, root_pane: { pane_id },
            ...(group === 'worktree' ? { worktree: { path: checkout, branch: value('--branch') } } : {}) })
        }
        if (group === 'agent' && action === 'start') {
          const pane_id = value('--pane')
          const name = entity!
          const startFailure = startFailures.get(name)
          if (startFailure) return Effect.fail(new CommandError({ ...request, message: 'start failed', code: null, exitCode: 1,
            stdout: '', stderr: JSON.stringify({ error: { code: startFailure } }) }))
          if (blocked.has(name)) {
            if (reportBlockedAgent.has(name)) {
              agents.set(pane_id, { name, pane_id, agent: value('--kind'), agent_status: 'blocked', completion_seq: 1,
                terminal_id: 'terminal-' + pane_id, cwd: panes.get(pane_id)! })
            }
            return Effect.fail(new CommandError({ ...request, message: 'start failed', code: null, exitCode: 1, stdout: '',
              stderr: '{"error":{"code":"agent_not_ready","message":"agent not ready"}}' }))
          }
          agents.set(pane_id, { name, pane_id, agent: value('--kind'), agent_status: 'idle', completion_seq: withoutCompletionSeq.has(name) ? null : 11, cwd: panes.get(pane_id)!, terminal_id: 'terminal-' + pane_id })
          return envelope({ type: 'agent_started' })
        }
        if (group === 'agent' && action === 'prompt') {
          const agent = agents.get(entity!)!
          assert.ok(agent)
          const prompt = request.args.at(-1)!
          if (agent.name && stalledPrompts.has(agent.name)) {
            return Effect.fail(new CommandError({ ...request, message: 'prompt stalled', code: null, exitCode: 1, stdout: '',
              stderr: '{"error":{"code":"agent_prompt_stalled"}}' }))
          }
          const path = prompt.match(/Markdown file: (.*)$/)?.[1]
          if (path) promptFiles.push(path)
          if (agent.name && fast.has(agent.name)) {
            agent.agent_status = 'done'
            if (agent.completion_seq !== null) agent.completion_seq++
          } else agent.agent_status = 'working'
          return envelope({ type: 'agent_prompted' })
        }
        if (action === 'read') return reply(screen)
        if (action === 'focus') return envelope({ type: 'focused' })
        if (group === 'workspace' && action === 'close') {
          workspaces.delete(entity!)
          return envelope({ type: 'workspace_closed' })
        }
        if (group === 'worktree' && action === 'remove') {
          workspaces.delete(value('--workspace'))
          return envelope({ type: 'worktree_removed' })
        }
        return reply('')
      })
    },
  }
  const gateway = makeHerdrGateway(commands, async () => '/fixture/herdr')
  async function start(infer?: BrainInference['Service']['infer'], quick = false, clock = Date.now) {
    const previous = process.env.DAMIAO_DIR
    process.env.DAMIAO_DIR = home
    try {
      daemon = await startDaemon({ port: 0, connectors: { autoPoll: false }, scheduleClock: { now: clock, intervalMs: 60_000 }, attention: { clock: () => new Date(clock()) }, herdrPollIntervalMs: quick ? 20 : 60_000,
        herdrGateway: Layer.succeed(HerdrGateway, gateway), commandRunner: Layer.succeed(CommandRunner, commands),
        inference: infer ? Layer.succeed(BrainInference, { infer }) : undefined,
      })
    } finally {
      if (previous === undefined) delete process.env.DAMIAO_DIR
      else process.env.DAMIAO_DIR = previous
    }
    const store = await daemon.runtime.runPromise(SqliteStore)
    const orch = await daemon.runtime.runPromise(HerdrOrchestrationService)
    const { token } = await daemon.runtime.runPromise(DaemonConfig)
    const port = (daemon.server.address() as { port: number }).port
    async function http<T>(path: string, status = 200, body?: object, authorized = true) {
      const response = await fetch(`http://127.0.0.1:${port}/v1${path}`, {
        headers: { ...(authorized ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(4000),
      })
      const value = await response.json() as T
      assert.equal(response.status, status, JSON.stringify(value))
      return value
    }
    const seed = async (threadId: ThreadId | null = null, content = 'Run workers') => {
      const originMessageId = randomUUID() as MessageId
      await Effect.runPromise(store.write(({ db }) => {
        if (threadId) db.prepare('INSERT OR IGNORE INTO threads (id,title,updated_at) VALUES (?,?,?)').run(threadId, 'sidechat', old)
        const { lastInsertRowid } = db.prepare(`INSERT INTO events (type,entity_id,version,summary_json,created_at)
          VALUES ('message.created', ?, 1, '{}', ?)`).run(originMessageId, old)
        db.prepare(`INSERT INTO messages (id,seq,thread_id,role,content,refs_json,created_at)
          VALUES (?,?,?,'user',?,'[]',?)`).run(originMessageId, lastInsertRowid, threadId, content, old)
      }))
      return { originMessageId, threadId, onChange() {} }
    }
    return { store, orch, http, seed, runtime: daemon.runtime, stop: daemon.stop }
  }
  const spawn = (name: string, prompt = 'Carry out the task', placement: object = { workspace: { cwd: repo } }) => ({
    name, kind: 'codex', args: ['--model', 'value with spaces', '--dangerously-bypass-approvals-and-sandbox'], placement, prompt,
  })
  return { start, calls, agents, workspaces, panes, fast, blocked, spawn, promptFiles, gateway, commands, home, root, repo, checkout,
    withoutCompletionSeq, stalledPrompts, existingBranches, reportBlockedAgent, startFailures,
    onAgentList(callback: () => void) { onAgentList = callback },
    setScreen(value: string) { screen = value },
    dirty(value: string) { dirty = value }, disconnect(value: boolean) { disconnected = value },
    useRealGitStatus() { realGitStatus = true }, onGitStatus(callback: () => void) { onGitStatus = callback },
  }
}

const prefix = '/v2/herdr'
type TestScope = Parameters<HerdrOrchestration['tools']>[0]
const chatStatus = async (orch: HerdrOrchestration, scope: TestScope) =>
  await tool(orch, scope, 'herdr_status').execute({}) as { sessions: { id: string; workers: { name: string; state: string }[] }[] }
const tool = (orch: HerdrOrchestration, scope: Parameters<HerdrOrchestration['tools']>[0], name: string) =>
  orch.tools(scope).find((tool) => tool.name === name)!

async function waitUntil(check: () => boolean) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail('Timed out waiting for inference')
}

test('fresh and v11 databases converge on the same ledger and retire completed watches', async (t) => {
  const freshRig = await fixture(t)
  const { store: freshStore } = await freshRig.start()
  const schema = (service: typeof freshStore) => Effect.runPromise(service.read((db) =>
    db.prepare("SELECT name, sql FROM sqlite_master WHERE name LIKE 'herdr_work%' OR name = 'herdr_dispatch_counts' ORDER BY name").all()))
  const fresh = await schema(freshStore)
  assert.equal(fresh.length, 4)

  const rig = await fixture(t)
  const sqlite = new Database(join(rig.home, 'damiao.db'))
  try {
    sqlite.exec(initialSchema)
    sqlite.exec(migrateV9ToV10Sql)
    sqlite.pragma('user_version = 11')
    sqlite.prepare(`INSERT INTO events (type, entity_id, version, summary_json, created_at)
      VALUES ('message.created', 'user-v11', 1, '{}', ?)`).run(old)
    sqlite.prepare(`INSERT INTO messages (id, seq, role, content, refs_json, created_at)
      VALUES ('user-v11', 1, 'user', 'Watch my agent', '[]', ?)`).run(old)
    sqlite.prepare(`INSERT INTO herdr_watches (id, origin_message_id, goal, targets_json, status, created_at, updated_at)
      VALUES ('legacy', 'user-v11', 'legacy', '["existing-worker"]', 'done', ?, ?)`).run(old, old)
    assert.equal(sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'herdr_workers'").get(), undefined)
  } finally {
    sqlite.close()
  }
  const { store } = await rig.start()
  assert.deepEqual(await schema(store), fresh)
  assert.equal(await Effect.runPromise(store.read((db) => db.pragma('user_version', { simple: true }))), SCHEMA_VERSION)
  assert.equal(await Effect.runPromise(store.read((db) => db.prepare("SELECT id FROM herdr_sessions WHERE id = 'legacy'").get())), undefined)
})

test('dispatch uses one session for parallel workers, records fast completion and passes literal and spilled prompts', async (t) => {
  const rig = await fixture(t)
  const { orch, store, seed } = await rig.start()
  const scope = await seed()
  rig.fast.add('fast')
  const dispatch = tool(orch, scope, 'herdr_dispatch')
  assert.doesNotThrow(() => Schema.toJsonSchemaDocument(dispatch.parameters))
  const literal = 'Markdown `$HOME` \' " with\nlines'
  const long = '任务'.repeat(9000)
  const result = await dispatch.execute({ workers: [rig.spawn(' FAST ', literal), rig.spawn('second', long)], goal: 'Parallel' }) as any
  assert.equal(result.status, 'active')
  assert.equal(rig.promptFiles.length, 1)
  assert.equal(await readFile(rig.promptFiles[0]!, 'utf8'), long)
  assert.equal((await stat(rig.promptFiles[0]!)).mode & 0o777, 0o600)
  const prompt = rig.calls.find(({ args }) => args[0] === 'agent' && args[1] === 'prompt' && args.at(-1) === literal)!
  assert.deepEqual(prompt.args, ['agent', 'prompt', result.workers[0].paneId,
    '--wait', '--until', 'working', '--until', 'done', '--until', 'blocked', '--timeout', '6000', literal])
  assert.equal(rig.calls.filter(({ args }) => args[1] === 'create' && args.includes('--no-focus')).length, 2)
  assert.deepEqual(rig.calls.find(({ args }) => args[1] === 'start')?.args.slice(-4),
    ['--', '--model', 'value with spaces', '--dangerously-bypass-approvals-and-sandbox'])
  const { workers, events } = await Effect.runPromise(store.read((db) => ({
    workers: db.prepare('SELECT session_id, state, seen_completion_seq FROM herdr_workers ORDER BY agent_name').all(),
    events: db.prepare('SELECT type, detail_json FROM herdr_events').all(),
  })))
  assert.deepEqual(workers, [
    { session_id: result.sessionId, state: 'completed', seen_completion_seq: 12 },
    { session_id: result.sessionId, state: 'working', seen_completion_seq: 11 },
  ])
  assert.deepEqual(events, [{ type: 'completed', detail_json: '{"completionSeq":12,"stateChangeSeq":null}' }])
})

test('A startup blocker queues coordination and can rejoin its partial completion watch', async (t) => {
  const rig = await fixture(t)
  const { orch, seed } = await rig.start()
  const scope = await seed()
  const dispatch = tool(orch, scope, 'herdr_dispatch')
  rig.blocked.add('trust')
  const trust = rig.spawn('trust')
  const first = await dispatch.execute({ workers: [trust, rig.spawn('ready')], goal: 'Partial' }) as any
  assert.equal(first.status, 'partial_failure')
  assert.equal(first.workers[0].status, 'agent_not_ready')
  assert.equal(first.workers[0].state, 'starting')
  assert.equal(first.workers[0].terminal, undefined)
  assert.doesNotMatch(JSON.stringify(first), /private-test-value/)
  assert.ok(!rig.calls.some(({ args }) => args[1] === 'prompt' && args[2] === first.workers[0].paneId))
  rig.blocked.delete('trust')
  const resumed = await dispatch.execute({ workers: [trust], goal: 'Partial', sessionId: first.sessionId }) as any
  assert.equal(resumed.sessionId, first.sessionId)
  assert.equal(resumed.workers[0].paneId, first.workers[0].paneId)
  assert.equal(rig.calls.filter(({ args }) => args[1] === 'create').length, 2)
  assert.deepEqual((await chatStatus(orch, scope)).sessions[0]?.workers.map(({ name }) => name), ['trust', 'ready'])
})

test('Trust resumes the original pane across user messages with or without a registered agent name', async (t) => {
  const rig = await fixture(t)
  const { orch, seed, store } = await rig.start()
  const threadId = 'trust-thread' as ThreadId
  for (const registered of [true, false]) {
    const name = registered ? 'named-trust' : 'unnamed-trust'
    const spawn = rig.spawn(name)
    rig.blocked.add(name)
    const firstOrigin = await seed(threadId)
    const first = await tool(orch, firstOrigin, 'herdr_dispatch').execute({ workers: [spawn], goal: 'Trust' }) as any
    assert.equal(first.workers[0].status, 'agent_not_ready')
    const { workerId, paneId } = first.workers[0]
    rig.agents.set(paneId, { name: registered ? name : null, pane_id: paneId,
      agent: 'codex', agent_status: 'idle', completion_seq: 3, cwd: rig.repo, terminal_id: 'terminal-' + paneId })
    const next = await seed(threadId)
    const resumed = await tool(orch, next, 'herdr_dispatch').execute({ workers: [spawn], goal: 'Resume' }) as any
    assert.equal(resumed.status, 'active')
    assert.equal(resumed.workers[0].paneId, paneId)
    assert.equal(resumed.workers[0].workerId, workerId)
    const row = await Effect.runPromise(store.read((db) => db.prepare(`SELECT origin_message_id, session_id, status, last_error
      FROM herdr_workers WHERE id = ?`).get(workerId)))
    assert.deepEqual(row, { origin_message_id: firstOrigin.originMessageId, session_id: resumed.sessionId, status: 'live', last_error: null })
    assert.deepEqual((await chatStatus(orch, next)).sessions.find(({ id }) => id === resumed.sessionId)?.workers.map((row) => row.name), [name])
  }
  assert.equal(rig.calls.filter(({ args }) => args[1] === 'create').length, 2)
  assert.equal(rig.calls.filter(({ args }) => args[1] === 'start').length, 2)
})

test('placement failure leaves the successfully dispatched workers in one session', async (t) => {
  const rig = await fixture(t)
  const { orch, seed } = await rig.start()
  rig.existingBranches.add('already-present')
  const scope = await seed()
  const result = await tool(orch, scope, 'herdr_dispatch').execute({
    workers: [rig.spawn('first'), rig.spawn('failed', 'task', { worktree: { repo: rig.repo, branch: 'already-present' } }), rig.spawn('last')],
    goal: 'Partial placement',
  }) as any
  assert.equal(result.status, 'partial_failure')
  assert.deepEqual(result.workers.map(({ status }: { status: string }) => status), ['dispatched', 'branch_exists', 'dispatched'])
  const status = await chatStatus(orch, scope)
  assert.deepEqual(status.sessions.map(({ id, workers }) => ({ id, names: workers.filter(({ state }) => state !== 'exited').map(({ name }) => name) })),
    [{ id: result.sessionId, names: ['first', 'last'] }])
})

test('dispatch settles idle to done with no completion sequence, but rejects an unchanged done state', async (t) => {
  const rig = await fixture(t)
  const { orch, seed, store } = await rig.start()
  rig.fast.add('fast-no-seq')
  rig.withoutCompletionSeq.add('fast-no-seq')
  const result = await tool(orch, await seed(), 'herdr_dispatch').execute({
    workers: [rig.spawn('fast-no-seq')], goal: 'Fast completion',
  }) as any
  assert.equal(result.status, 'active')
  const live = rig.agents.get(result.workers[0].paneId)!
  assert.equal(live.completion_seq, null)
  // Focusing a done pane can make Herdr report idle again before the next poll.
  live.agent_status = 'idle'
  const event = await Effect.runPromise(store.read((db) => db.prepare('SELECT type FROM herdr_events').pluck().all()))
  assert.deepEqual(event, ['completed'])

  const noWait = new HerdrOrchestration(store, rig.gateway, rig.commands, rig.home, 0)
  live.agent_status = 'done'
  const unchanged = await tool(noWait, await seed(), 'herdr_dispatch').execute({
    workers: [{ mode: 'prompt', name: 'fast-no-seq', prompt: 'Next' }], goal: 'Unchanged done',
  }) as any
  assert.equal(unchanged.workers[0].status, 'prompt_stalled')
})

test('dispatch refusals protect checkout paths, names and cross-thread aliases, and persist the eight-worker session cap', async (t) => {
  const rig = await fixture(t)
  const { orch, store, seed, stop } = await rig.start()
  const scope = await seed()
  const dispatch = tool(orch, scope, 'herdr_dispatch')
  const linked = join(rig.root, 'alias-to-agent')
  await symlink(rig.home, linked)
  const forbidden = await dispatch.execute({ workers: [rig.spawn('bad', 'task', { workspace: { cwd: linked } })], goal: 'Guard' }) as any
  assert.equal(forbidden.status, 'forbidden_cwd')
  assert.ok(!rig.calls.some(({ args }) => args[1] === 'create'))
  const result = await dispatch.execute({ workers: [rig.spawn('one')], goal: 'First' }) as any
  const other = await seed('other' as ThreadId)
  assert.equal((await tool(orch, other, 'herdr_dispatch').execute({
    workers: [{ mode: 'adopt', name: result.workers[0].paneId }], goal: 'Alias',
  }) as any).status, 'owned_by_other_thread')
  assert.equal((await tool(orch, other, 'herdr_dispatch').execute({
    workers: [{ mode: 'prompt', name: 'one', prompt: 'redo' }], goal: 'Conflict',
  }) as any).status, 'owned_by_other_thread')
  const conflict = await dispatch.execute({ workers: [rig.spawn('one')], goal: 'Duplicate' }) as any
  assert.equal(conflict.status, 'name_conflict')
  assert.equal(conflict.suggestedName, 'one-2')
  for (let i = 2; i <= 8; i++) {
    assert.equal((await dispatch.execute({ workers: [rig.spawn(`worker-${i}`)], goal: 'Count', sessionId: result.sessionId }) as any).status, 'active')
  }
  await stop()
  const restarted = await rig.start()
  assert.equal((await tool(restarted.orch, scope, 'herdr_dispatch').execute({
    workers: [rig.spawn('ninth')], goal: 'Limited', sessionId: result.sessionId,
  }) as any).status, 'dispatch_limit_exceeded')
})

test('chat cleanup and startup reconciliation preserve ownership boundaries', async (t) => {
  const rig = await fixture(t)
  const { orch, http, store, seed, stop } = await rig.start()
  const scope = await seed()
  const dispatch = tool(orch, scope, 'herdr_dispatch')
  const cleanup = tool(orch, scope, 'herdr_cleanup')
  const result = await dispatch.execute({ workers: [rig.spawn('owned', 'task', { worktree: { repo: rig.repo, branch: 'feat/test' } })], goal: 'Worktree' }) as any
  const { workerId, paneId } = result.workers[0]
  const clean = { workerId }
  assert.ok(!rig.calls.find(({ args }) => args[1] === 'create')?.args.includes('--trust-repository'))
  assert.doesNotMatch(JSON.stringify(Schema.toJsonSchemaDocument(cleanup.parameters)), /"force"/)
  await assert.rejects(cleanup.execute({ ...clean, force: true }), /force/)
  assert.equal((await cleanup.execute({ workerId: 'external' }) as any).status, 'not_owned')
  assert.equal((await cleanup.execute(clean) as any).status, 'agent_working')
  rig.agents.get(paneId)!.agent_status = 'done'
  assert.equal((await cleanup.execute(clean) as any).status, 'active_watch_exists')
  await http(`${prefix}/focus`, 200, { target: paneId })
  assert.ok(rig.calls.some(({ args }) => args.join(' ') === `agent focus ${paneId}`))
  await cleanup.execute({ mode: 'stop', sessionId: result.sessionId })
  assert.equal(rig.agents.size, 1, 'cancelling only affects the watch')
  rig.dirty(' M src.ts\n?? untracked.txt\n')
  const dirty = await cleanup.execute(clean) as HerdrCleanupResult
  assert.equal(dirty.status, 'dirty_worktree')
  assert.deepEqual(dirty.dirtyFiles, [' M src.ts', '?? untracked.txt'])
  assert.deepEqual(dirty.commits, ['abc123 work in the branch'])
  assert.equal((await cleanup.execute(clean) as any).status, 'dirty_worktree')
  assert.equal((await tool(orch, await seed('side' as ThreadId), 'herdr_cleanup').execute(clean) as any).status, 'not_owned')
  const ledgerBefore = await Effect.runPromise(store.read((db) => db.prepare('SELECT * FROM herdr_workers').all()))
  rig.dirty('')
  assert.equal((await cleanup.execute({ dryRun: true }) as any).workspaces[0].status, 'cleanable')
  assert.deepEqual(await Effect.runPromise(store.read((db) => db.prepare('SELECT * FROM herdr_workers').all())), ledgerBefore)
  assert.ok(!rig.calls.some(({ args }) => args[1] === 'remove'))
  assert.equal((await cleanup.execute(clean) as any).status, 'cleaned')
  assert.ok(!rig.calls.find(({ args }) => args[1] === 'remove')?.args.includes('--force'))

  const gone = await dispatch.execute({ workers: [rig.spawn('gone')], goal: 'Close manually' }) as any
  await cleanup.execute({ mode: 'stop', sessionId: gone.sessionId })
  rig.workspaces.clear()
  rig.agents.clear()
  rig.disconnect(true)
  await orch.reconcileAtStartup()
  assert.equal(await Effect.runPromise(store.read((db) => db.prepare('SELECT status FROM herdr_workers WHERE id = ?')
    .pluck().get(gone.workers[0].workerId))), 'live')
  await stop()
  rig.disconnect(false)
  const restarted = await rig.start()
  const released = await Effect.runPromise(restarted.store.read((db) => db.prepare('SELECT status, released_at FROM herdr_workers').all()))
  assert.equal(released.length, 2)
  assert.ok(released.every((row: any) => row.status === 'released' && !!row.released_at))
})

async function makeLinkedWorktree(rig: Awaited<ReturnType<typeof fixture>>) {
  const git = (...args: string[]) => execFileSync('git', ['-C', rig.repo, ...args], { encoding: 'utf8' })
  git('init', '--quiet')
  await writeFile(join(rig.repo, 'tracked.txt'), 'original')
  await writeFile(join(rig.repo, '.gitignore'), 'ignored.txt\nnode_modules/\n.DS_Store\n')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '-m', 'initial')
  git('worktree', 'add', '--quiet', '-b', 'cleanup-fixture', rig.checkout)
  rig.useRealGitStatus()
  return git
}

test('dirty worktree cleanup requires a fresh same-chat user turn and consumes the token before force removal', async (t) => {
  const rig = await fixture(t)
  const git = await makeLinkedWorktree(rig)
  await writeFile(join(rig.checkout, 'tracked.txt'), 'modified')
  await writeFile(join(rig.checkout, 'untracked.txt'), 'new file')
  await writeFile(join(rig.checkout, 'ignored.txt'), 'ignored')

  const { orch, store, seed } = await rig.start()
  const older = await seed()
  const scope = await seed(null, 'Clean up this worktree')
  const dispatch = tool(orch, scope, 'herdr_dispatch')
  const spawned = await dispatch.execute({ workers: [
    rig.spawn('dirty', 'task', { worktree: { repo: rig.repo, branch: 'cleanup-fixture' } }),
    rig.spawn('other'),
  ], goal: 'Test cleanup' }) as { sessionId: string; workers: { workerId: string; paneId: string }[] }
  const [target, other] = spawned.workers as [typeof spawned.workers[number], typeof spawned.workers[number]]
  const workspaceId = target.paneId.split(':')[0]!
  const added = await dispatch.execute({
    sessionId: spawned.sessionId, goal: 'Add another worker in the same workspace',
    workers: [rig.spawn('same-worktree', 'task', { tab: { workspaceId, cwd: rig.checkout } })],
  }) as { status: string; workers: { workerId: string; paneId: string }[] }
  assert.equal(added.status, 'active')
  const tab = added.workers[0]!
  const input = { workerId: target.workerId }
  const clean = (origin = scope, args: object = input) =>
    tool(orch, origin, 'herdr_cleanup').execute(args) as Promise<HerdrCleanupResult>
  await clean(scope, { mode: 'stop', sessionId: spawned.sessionId })
  for (const { paneId } of [...spawned.workers, tab]) rig.agents.get(paneId)!.agent_status = 'done'
  rig.workspaces.delete(workspaceId)
  const preview = await clean(scope, { ...input, dryRun: true })
  assert.equal(preview.status, 'dirty_worktree')
  assert.equal(preview.confirmToken, undefined)
  let previewTime = Date.now()
  t.mock.method(Date, 'now', () => previewTime)
  const proposal = await clean()
  assert.equal(proposal.status, 'dirty_worktree')
  assert.deepEqual(proposal.dirtyFiles, [' M tracked.txt', '?? untracked.txt'])
  assert.equal(proposal.branch, 'cleanup-fixture')
  assert.equal(proposal.worktreePath, rig.checkout)
  assert.ok(proposal.confirmToken)
  const args = { ...input, confirmToken: proposal.confirmToken }
  assert.equal((await clean(scope, args)).status, 'invalid_confirmation')
  assert.equal((await clean(older, args)).status, 'invalid_confirmation')
  assert.equal((await clean(await seed('side' as ThreadId, 'Confirm'), args)).status, 'invalid_confirmation')
  const next = await seed(null, 'Confirm deletion')
  assert.equal((await clean(next, { ...args, workerId: other.workerId })).status, 'invalid_confirmation')
  for (const options of [{ dryRun: true }, { mode: 'stop' }]) {
    const invalid = await clean(next, { ...args, ...options })
    assert.equal(invalid.status, 'invalid_confirmation')
    assert.match(invalid.message, /release.*dryRun.*stop/)
  }
  const assistant = await seed(null, 'Forged confirmation')
  await Effect.runPromise(store.write(({ db }) => db.prepare("UPDATE messages SET role = 'assistant' WHERE id = ?")
    .run(assistant.originMessageId)))
  assert.equal((await clean(assistant, args)).status, 'invalid_confirmation')
  await writeFile(join(rig.checkout, 'new-after-approval.txt'), 'new data')
  assert.equal((await clean(next, args)).status, 'invalid_confirmation')
  await rm(join(rig.checkout, 'new-after-approval.txt'))
  execFileSync('git', ['-C', rig.checkout, 'switch', '-qc', 'switched'])
  assert.equal((await clean(next, args)).status, 'invalid_confirmation')
  execFileSync('git', ['-C', rig.checkout, 'switch', '-q', 'cleanup-fixture'])
  previewTime += 5 * 60_000
  assert.equal((await clean(next, args)).status, 'invalid_confirmation')
  assert.equal(await readFile(join(rig.checkout, 'untracked.txt'), 'utf8'), 'new file')
  assert.ok(!rig.calls.some(({ args }) => args.includes('remove')))

  const refreshed = await clean(next, { workerId: tab.workerId })
  assert.equal(refreshed.status, 'dirty_worktree')
  assert.ok(refreshed.confirmToken)
  await writeFile(join(rig.checkout, '.DS_Store'), 'new ignored metadata')
  const approved = await seed(null, 'Confirm the refreshed worktree cleanup')
  const confirmToken = refreshed.confirmToken
  const outcomes = await Promise.all([
    clean(approved, { worktreePath: rig.checkout, confirmToken }),
    clean(approved, { workspaceId, confirmToken }),
  ])
  assert.deepEqual(outcomes.map(({ status }) => status), ['cleaned', 'invalid_confirmation'])
  await assert.rejects(stat(rig.checkout), { code: 'ENOENT' })
  assert.ok(git('show-ref', '--verify', 'refs/heads/cleanup-fixture').trim())
  assert.equal(rig.calls.filter(({ args }) => args.includes('remove') && args.includes('--force')).length, 1)
})

test('a worktree with only ignored files can be cleaned without a confirmation token', async (t) => {
  const rig = await fixture(t)
  const git = await makeLinkedWorktree(rig)
  await mkdir(join(rig.checkout, 'node_modules'))
  await writeFile(join(rig.checkout, 'node_modules', 'fixture.txt'), 'installed dependency')
  await writeFile(join(rig.checkout, '.DS_Store'), 'ignored metadata')
  const { orch, seed } = await rig.start()
  const scope = await seed()
  const spawned = await tool(orch, scope, 'herdr_dispatch').execute({
    workers: [rig.spawn('clean', 'task', { worktree: { repo: rig.repo, branch: 'cleanup-fixture' } })],
    goal: 'Test ignored files',
  }) as { sessionId: string; workers: { workerId: string; paneId: string }[] }
  const { workerId, paneId } = spawned.workers[0]!
  const cleanup = tool(orch, scope, 'herdr_cleanup')
  await cleanup.execute({ mode: 'stop', sessionId: spawned.sessionId })
  rig.agents.get(paneId)!.agent_status = 'done'
  rig.workspaces.delete(paneId.split(':')[0]!)

  const preview = await cleanup.execute({ workerId, dryRun: true }) as HerdrCleanupResult
  assert.equal(preview.status, 'cleanable')
  assert.deepEqual(preview.dirtyFiles, [])
  const cleaned = await cleanup.execute({ workerId }) as HerdrCleanupResult
  assert.equal(cleaned.status, 'cleaned')
  assert.equal(cleaned.confirmToken, undefined)
  assert.deepEqual(rig.calls.filter(({ command, args }) => command === 'git' && args.includes('remove')).map(({ args }) => args.slice(2)),
    [['worktree', 'remove', '--', rig.checkout]])
  await assert.rejects(stat(rig.checkout), { code: 'ENOENT' })
  assert.ok(git('show-ref', '--verify', 'refs/heads/cleanup-fixture').trim())
})

test('cleanup lists untracked files even when Git configuration hides them', async (t) => {
  const rig = await fixture(t)
  const git = (...args: string[]) => execFileSync('git', ['-C', rig.checkout, ...args], { encoding: 'utf8' })
  git('init', '--quiet')
  git('config', 'status.showUntrackedFiles', 'no')
  await writeFile(join(rig.checkout, 'untracked.txt'), 'Keep this file')
  assert.equal(git('status', '--porcelain=v1'), '')
  rig.useRealGitStatus()
  const { orch, seed } = await rig.start()
  const scope = await seed()
  const result = await tool(orch, scope, 'herdr_dispatch').execute({
    workers: [rig.spawn('inspect', 'task', { worktree: { repo: rig.repo, branch: 'inspect' } })], goal: 'Check dirty files',
  }) as any
  const { paneId, workerId } = result.workers[0]
  rig.agents.get(paneId)!.agent_status = 'done'
  await tool(orch, scope, 'herdr_cleanup').execute({ mode: 'stop', sessionId: result.sessionId })
  const cleanup = await tool(orch, scope, 'herdr_cleanup').execute({ workerId }) as HerdrCleanupResult
  assert.equal(cleanup.status, 'dirty_worktree')
  assert.deepEqual(cleanup.dirtyFiles, ['?? untracked.txt'])
  assert.ok(rig.calls.find(({ args }) => args.includes('status') && args.includes('--ignore-submodules=none')))
})

test('cleanup detects working agents when checkout metadata is missing, including on its final check', async (t) => {
  const rig = await fixture(t)
  const { orch, seed, store } = await rig.start()
  const scope = await seed()
  const result = await tool(orch, scope, 'herdr_dispatch').execute({
    workers: [rig.spawn('inspect', 'task', { worktree: { repo: rig.repo, branch: 'inspect' } })], goal: 'Check membership',
  }) as any
  const { paneId, workerId } = result.workers[0]
  const workspace = [...rig.workspaces.values()][0]!
  delete workspace.worktree!.checkout_path
  const cleanup = tool(orch, scope, 'herdr_cleanup')
  assert.equal((await cleanup.execute({ workerId }) as any).status, 'agent_working')
  workspace.label = 'User renamed workspace'
  assert.equal((await cleanup.execute({ workerId }) as any).status, 'agent_working')
  await cleanup.execute({ mode: 'stop', sessionId: result.sessionId })
  const agent = rig.agents.get(paneId)!
  const moved = 'wOther:pA'
  rig.agents.delete(paneId)
  const relocated = { ...agent, pane_id: moved, agent_status: 'idle' }
  rig.agents.set(moved, relocated)
  await Effect.runPromise(store.write(({ db }) => db.prepare('UPDATE herdr_workers SET pane_id = ? WHERE id = ?').run(moved, workerId)))
  rig.onGitStatus(() => { relocated.agent_status = 'working' })
  assert.equal((await cleanup.execute({ workerId }) as HerdrCleanupResult).status, 'agent_working')
  assert.ok(rig.calls.every(({ args }) => !args.includes('remove')))
})

test('adoption defaults to observation, keeps context files and supports read-only progress', async (t) => {
  const rig = await fixture(t)
  const { orch, seed, store } = await rig.start()
  const scope = await seed()
  const external = { name: 'external', pane_id: 'wUser:pA', agent: 'fixture', agent_status: 'working',
    completion_seq: 0, cwd: rig.repo, terminal_id: 'term-external' }
  rig.workspaces.set('wUser', { workspace_id: 'wUser', label: 'My workspace' })
  rig.agents.set(external.pane_id, external)
  const plan = join(rig.repo, 'plan.md')
  await writeFile(plan, '计划内容')
  const result = await tool(orch, scope, 'herdr_dispatch').execute({
    workers: [{ mode: 'adopt', name: external.pane_id }], goal: 'Observe', contextFiles: [plan],
  }) as any
  assert.equal(result.status, 'active')
  const workerId = result.workers[0].workerId
  assert.deepEqual(await Effect.runPromise(store.read((db) => db.prepare(`
    SELECT w.origin, w.control, w.owns_workspace, s.context_files_json
    FROM herdr_workers w JOIN herdr_sessions s ON s.id = w.session_id WHERE w.id = ?`).get(workerId))),
  { origin: 'adopted', control: 'observe', owns_workspace: 0, context_files_json: JSON.stringify([plan]) })
  await Effect.runPromise(store.write(({ db }) => {
    db.prepare("UPDATE messages SET content = ? WHERE id = ?").run('请确认范围。' + '甲'.repeat(500), scope.originMessageId)
    db.prepare('UPDATE herdr_workers SET question_message_id = ? WHERE id = ?').run(scope.originMessageId, workerId)
  }))
  const watch = tool(orch, scope, 'herdr_status')
  rig.setScreen('进展：正在整理资料')
  const status = await watch.execute({ sessionId: result.sessionId }) as any
  assert.deepEqual(status.sessions[0].workers.map(({ name, state, screen }: any) => ({ name, state, screen })),
    [{ name: 'external', state: 'working', screen: '进展：正在整理资料' }])
  assert.match(status.sessions[0].workers[0].question, /^请确认范围。/)
  assert.equal(status.sessions[0].workers[0].question.length, 400)
  assert.deepEqual(await tool(orch, await seed('other-thread' as ThreadId), 'herdr_status').execute({ sessionId: result.sessionId }), { sessions: [] })
  assert.ok(!rig.calls.some(({ args }) => ['prompt', 'start'].includes(args[1] ?? '')))
  assert.equal((await tool(orch, scope, 'herdr_cleanup').execute({ workerId }) as any).status, 'not_owned')
  await tool(orch, scope, 'herdr_cleanup').execute({ mode: 'stop', sessionId: result.sessionId })
  external.agent_status = 'idle'
  const resumed = await tool(orch, await seed(), 'herdr_dispatch').execute({
    workers: [{ mode: 'prompt', name: external.name, prompt: 'Continue' }], goal: 'Resume',
  }) as any
  assert.notEqual(resumed.sessionId, result.sessionId)
  assert.equal(resumed.workers[0].workerId, workerId)
  assert.equal((await Effect.runPromise(store.read((db) => db.prepare('SELECT count(*) FROM herdr_workers').pluck().get()))), 1)
})

test('existing panes and tabs can be dispatched and prompted without granting cleanup ownership', async (t) => {
  const rig = await fixture(t)
  const { orch, seed, store } = await rig.start()
  const scope = await seed()
  const dispatch = tool(orch, scope, 'herdr_dispatch')
  rig.workspaces.set('wManual', { workspace_id: 'wManual', label: 'Manual workspace' })
  rig.panes.set('wManual:pA', rig.repo)
  const result = await dispatch.execute({ workers: [
    rig.spawn('pane-task', 'run in the existing pane', { pane: { paneId: 'wManual:pA' } }),
    rig.spawn('tab-task', 'run in a new tab', { tab: { workspaceId: 'wManual', cwd: rig.repo } }),
  ], goal: 'Borrow the workspace' }) as any
  assert.equal(result.status, 'active')
  assert.ok(rig.calls.some(({ args }) => args[0] === 'tab' && args.includes('--no-focus')))
  assert.equal((await tool(orch, scope, 'herdr_cleanup').execute({ workspaceId: 'wManual' }) as any).status, 'not_owned')
  assert.deepEqual(await Effect.runPromise(store.read((db) => db.prepare('SELECT DISTINCT owns_workspace FROM herdr_workers').pluck().all())), [0])
  await tool(orch, scope, 'herdr_cleanup').execute({ mode: 'stop', sessionId: result.sessionId })
  rig.agents.get('wManual:pA')!.agent_status = 'blocked'
  const before = rig.calls.filter(({ args }) => args[1] === 'prompt').length
  const blocked = await dispatch.execute({ workers: [{ mode: 'prompt', name: 'pane-task', prompt: 'Retry' }], goal: 'Blocked' }) as any
  assert.equal(blocked.status, 'agent_blocked')
  assert.equal(rig.calls.filter(({ args }) => args[1] === 'prompt').length, before)
  rig.agents.get('wManual:pA')!.agent_status = 'idle'
  const resumed = await dispatch.execute({ workers: [{ mode: 'prompt', name: 'pane-task', prompt: 'Retry' }], goal: 'Resume' }) as any
  assert.equal(resumed.status, 'active')
  assert.equal(rig.calls.filter(({ args }) => args[1] === 'start').length, 2)
  const tab = result.workers.find(({ name }: { name: string }) => name === 'tab-task')
  rig.agents.delete(tab.paneId)
  await orch.reconcileAtStartup()
  assert.deepEqual(await Effect.runPromise(store.read((db) => db.prepare('SELECT status FROM herdr_workers WHERE id = ?').get(tab.workerId))),
    { status: 'released' })
})

test('status warns on invalid skill preferences and the orchestration file has a bounded raw read', async (t) => {
  const rig = await fixture(t)
  const { http } = await rig.start()
  await writeFile(join(rig.home, 'skills.json'), '{broken')
  const status = await http<{ skillEnabled: boolean; integrationWarnings: string[] }>(`${prefix}/status`)
  assert.equal(status.skillEnabled, false)
  assert.match(status.integrationWarnings.join(' '), /skills\.json/)
  const file = join(rig.home, 'memory/ORCHESTRATION.md')
  await writeFile(file, 'a'.repeat(maxOrchestrationFileBytes + 1))
  assert.match((await http<{ error: string }>(`${prefix}/orchestration`, 400)).error, /64 KiB/)
})

test('HerdrLifecycleGuard blocks wrapped force and group forms while allowing normal cleanup commands', () => {
  assert.match(herdrLifecycleBashReason('env herdr agent prompt worker next') ?? '', /herdr_reply/)
  assert.match(herdrLifecycleBashReason('command herdr agent start worker') ?? '', /herdr_dispatch/)
  const blocked = [
    'herdr worktree remove --force', 'git worktree remove -f /tmp/repo', 'herdr workspace close --group w1',
    'git -C "/tmp/my repo" worktree remove /tmp/wt -ff', 'true && /opt/homebrew/bin/herdr worktree remove --force',
    "env HERDR_SOCKET_PATH=/tmp/sock herdr workspace close '--group' w1",
    "bash -lc 'git worktree remove --force /tmp/wt'", 'if herdr worktree remove --force; then true; fi',
    'sudo -E -H -n -u me -g team git worktree remove -f /tmp/wt',
    'sudo -Eu me git worktree remove --forc /tmp/wt',
    'env -i -u GIT_DIR HOME=/tmp nohup git worktree remove --forc /tmp/wt',
    'nice -n 10 git worktree remove --for /tmp/wt',
    'timeout -k 3s --signal TERM 10s git worktree remove --f /tmp/wt',
    'xargs -I {} -n 1 git worktree remove --fo {} < list',
    'command exec time -p nohup herdr workspace close --group w1',
    'eval "git worktree remove --force /tmp/wt"',
    'eval -- "git worktree remove --force /tmp/wt"',
  ]
  for (const command of blocked) assert.ok(herdrLifecycleBashReason(command), command)
  const allowed = [
    'herdr worktree remove --workspace w1', 'git worktree remove /tmp/wt',
    'herdr workspace close w1', 'git worktree remove -- --force', 'echo "git worktree remove --force"', 'herdr agent list',
    'sudo -u me git worktree remove /tmp/wt', 'timeout 5s xargs git worktree remove -- --force',
    'eval "git worktree remove /tmp/wt"', 'command -v git', 'herdr worktree remove --forc',
  ]
  for (const command of allowed) assert.equal(herdrLifecycleBashReason(command), undefined, command)
})

test('ready Herdr dispatch is absent from scheduled queries and memory consolidation', async (t) => {
  const rig = await fixture(t)
  const calls = new Map<string, readonly string[]>()
  let clock = Date.now()
  const startedAt = new Date(clock).toISOString()
  const { http, runtime } = await rig.start((request) => Effect.promise(async () => {
    const kind = request.scheduledQuery ? 'scheduled' : request.disableAllTools ? 'metabolism' : 'foreground'
    calls.set(kind, request.tools.map(({ name }) => name))
    if (kind === 'metabolism') return '{"promotions":[],"archives":[]}'
    return '已收到。'
  }), false, () => clock)
  const { message } = await http<{ message: { id: string } }>('/messages', 201, {
    content: '记录一次联调', clientRequestId: randomUUID(), expectedVersion: 0,
  })
  await waitUntil(() => calls.has('foreground'))
  assert.ok(calls.get('foreground')?.includes('herdr_dispatch'))
  assert.ok(calls.get('foreground')?.includes('herdr_cleanup'))
  assert.ok(calls.get('foreground')?.includes('herdr_reply'))

  const scheduleAt = new Date(clock + 60_000).toISOString()
  await http('/schedules', 201, {
    clientRequestId: randomUUID(), expectedVersion: 0, originMessageId: message.id, kind: 'readonly_query',
    title: '查询状态', queryPrompt: '汇报状态', timezone: 'UTC', rule: { kind: 'once', at: scheduleAt },
  })
  const schedules = await runtime.runPromise(Schedules)
  clock += 60_000
  await schedules.tick()
  await waitUntil(() => calls.has('scheduled'))

  const now = new Date(Date.parse(startedAt) + 360_000)
  await mkdir(join(rig.home, 'memory/journal'), { recursive: true })
  await writeFile(join(rig.home, 'memory/journal', `${startedAt.slice(0, 10)}.md`), '### 联调记录\n> 短期测试信息\n')
  clock = now.getTime()
  const attention = await runtime.runPromise(AttentionService)
  await runtime.runPromise(attention.maintainMemory(now))
  await waitUntil(() => calls.has('metabolism'))

  for (const kind of ['scheduled', 'metabolism']) {
    const names = calls.get(kind)
    assert.ok(names, `Missing ${kind} inference`)
    assert.ok(!names.includes('herdr_dispatch') && !names.includes('herdr_cleanup') && !names.includes('herdr_reply'), kind)
  }
})

test('the live Brain yields to foreground chat, resumes startup and delivers via the same coordinator', async (t) => {
  const rig = await fixture(t)
  const initialScreen = '> 1. Continue\n  2. Stop'
  rig.setScreen(initialScreen)
  rig.blocked.add('startup')
  rig.reportBlockedAgent.add('startup')
  let firstInput = false
  let activated = false
  let reported = false
  let attempts = 0
  let runId = ''
  const { http, store } = await rig.start((request) => Effect.promise(async (signal) => {
    if (request.coordinationPrompt) {
      const attempt = ++attempts
      const invoke = (name: string, input: object) => request.tools.find((tool) => tool.name === name)!.execute(input, signal)
      const answer = () => invoke('answer_worker', { worker: 'startup', keys: ['Enter'], basis: { kind: 'startup_guard' },
        screenToken: herdrScreenFingerprints(initialScreen).screenToken })
      if (attempt === 1) {
        assert.deepEqual(await answer(), { status: 'sent' })
        firstInput = true
        if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      } else if (!activated) {
        assert.match(request.coordinationPrompt.prompt, /最新用户补充/)
        assert.match(request.coordinationPrompt.prompt, /本轮调整目标/)
        assert.match(JSON.stringify(await answer()), /可能已经送达/)
        rig.setScreen('可以接收任务')
        rig.agents.values().next().value!.agent_status = 'idle'
        assert.deepEqual(await invoke('prompt_worker', { worker: 'startup' }), { status: 'working' })
        activated = true
      } else if (request.coordinationPrompt.prompt.includes('"type":"completed"')) {
        assert.equal((await invoke('deliver_final', { message: '原工位已完成。' }) as { status: string }).status, 'delivered')
        reported = true
      }
      return '这个自由回复会被丢弃'
    }
    if (request.context.message.content === '最新用户补充') {
      await Effect.runPromise(store.write(({ db }) => db.prepare(`
        UPDATE herdr_sessions SET epoch = epoch + 1, goal = '本轮调整目标' WHERE id = ?
      `).run(runId)))
      return '收到。'
    }
    const result = await request.tools.find(({ name }) => name === 'herdr_dispatch')!.execute({
      workers: [rig.spawn('startup')], goal: '派工目标',
    }) as { sessionId: string; status: string }
    assert.equal(result.status, 'waiting_for_worker')
    runId = result.sessionId
    return '已派出。'
  }), true)
  await http('/messages', 201, { content: '派工', clientRequestId: randomUUID(), expectedVersion: 0 })
  await waitUntil(() => firstInput)
  await http('/messages', 201, { content: '最新用户补充', clientRequestId: randomUUID(), expectedVersion: 0 })
  await waitUntil(() => activated)
  const agent = rig.agents.values().next().value!
  agent.agent_status = 'done'
  agent.completion_seq = 2
  await waitUntil(() => reported && Effect.runSync(store.read((db) =>
    db.prepare('SELECT status FROM herdr_sessions WHERE id = ?').pluck().get(runId))) === 'delivered')
  agent.agent_status = 'blocked'
  const observer = new HerdrObserver(store, rig.gateway, () => true)
  const ended = await Effect.runPromise(store.read((db) => {
    const id = db.prepare('SELECT id FROM herdr_workers WHERE session_id = ?').pluck().get(runId) as string
    return getSessionWorker(db, id)!
  }))
  const countEvents = () => Effect.runPromise(store.read((db) => db.prepare('SELECT count(*) FROM herdr_events').pluck().get()))
  const before = await countEvents()
  await observer.observe([ended], await rig.gateway.listAgents(), new Set(), Date.now())
  assert.equal(await countEvents(), before, 'the delivered worker no longer reacts to later blocked screens')
  assert.equal(rig.calls.filter(({ args }) => args[0] === 'pane' && args[1] === 'send-keys').length, 1)
  const output = await Effect.runPromise(store.read((db) => db.prepare("SELECT content FROM messages WHERE role = 'assistant'").pluck().all()))
  assert.ok(!output.some((content) => String(content).includes('自由回复')))
})

test('prompt refusals preserve the working worker and its original session before and after launch', async (t) => {
  const r = await fixture(t)
  const { orch, seed, store } = await r.start()
  const first = await tool(orch, await seed(), 'herdr_dispatch').execute({ workers: [r.spawn('watched')], goal: 'Track first task' }) as any
  const workerId = first.workers[0].workerId
  const agent = r.agents.get(first.workers[0].paneId)!
  const ledger = () => Effect.runSync(store.read((db) => db.prepare(`
    SELECT status, state, session_id, last_prompt, origin_message_id FROM herdr_workers WHERE id = ?
  `).get(workerId)))
  const before = ledger()
  const dispatch = async () => tool(orch, await seed(), 'herdr_dispatch').execute({
    workers: [{ mode: 'prompt', name: agent.name, prompt: 'A different task' }], goal: 'Do something else',
  }) as Promise<{ status: string; sessionId?: string | null; workers?: { status: string }[] }>
  for (const status of ['working', 'blocked']) {
    agent.agent_status = status
    const refused = await dispatch()
    assert.equal(refused.status, `agent_${status}`)
    assert.deepEqual(ledger(), before)
    assert.equal(refused.sessionId, undefined)
  }
  const priorPromptCount = r.calls.filter(({ args }) => args[1] === 'prompt').length
  for (const sessionStatus of ['active', 'delivered']) {
    await Effect.runPromise(store.write(({ db }) => db.prepare('UPDATE herdr_sessions SET status = ? WHERE id = ?')
      .run(sessionStatus, first.sessionId)))
    const originalWorker = ledger()
    for (const status of ['working', 'blocked']) {
      agent.agent_status = 'idle'
      let reads = 0
      r.onAgentList(() => { if (++reads === 2) agent.agent_status = status })
      const refused = await dispatch()
      assert.ok(reads >= 2)
      assert.equal(refused.workers?.[0]?.status, `agent_${status}`)
      assert.equal(refused.sessionId, null)
      assert.deepEqual(ledger(), originalWorker)
      assert.deepEqual(await Effect.runPromise(store.read((db) => db.prepare('SELECT id, goal, status FROM herdr_sessions').all())),
        [{ id: first.sessionId, goal: 'Track first task', status: sessionStatus }])
    }
  }
  assert.equal(r.calls.filter(({ args }) => args[1] === 'prompt').length, priorPromptCount)
})

test('startup without terminal identity waits for the observer, including CLI startup failure', async (t) => {
  const r = await fixture(t)
  const { orch, seed, store } = await r.start()
  r.blocked.add('starting')
  r.startFailures.set('unknown-start', 'cli_failed')
  const result = await tool(orch, await seed(), 'herdr_dispatch').execute({
    workers: [r.spawn('starting'), r.spawn('unknown-start')], goal: 'Retain both panes',
  }) as any
  assert.deepEqual(result.workers.map(({ status }: { status: string }) => status), ['agent_not_ready', 'cli_failed'])
  const workers = await Effect.runPromise(store.read((db) =>
    db.prepare<[], { state: string; terminal_id: string | null; last_prompt: string }>(
      'SELECT state, terminal_id, last_prompt FROM herdr_workers ORDER BY agent_name',
    ).all()))
  assert.deepEqual(workers, Array.from({ length: 2 }, () => ({ state: 'starting', terminal_id: null, last_prompt: 'Carry out the task' })))
  assert.equal(await Effect.runPromise(store.read((db) => db.prepare('SELECT count(*) FROM herdr_events').pluck().get())), 0)
})

test('checkout and source repository are available as authorized roots after worktree launch', async (t) => {
  const r = await fixture(t)
  const { orch, seed, store } = await r.start()
  const result = await tool(orch, await seed(), 'herdr_dispatch').execute({
    workers: [r.spawn('worktree', 'task', { worktree: { repo: r.repo, branch: 'worktree' } })], goal: 'Worktree',
  }) as any
  const roots = await Effect.runPromise(store.read((db) => JSON.parse(db.prepare('SELECT roots_json FROM herdr_sessions WHERE id = ?')
    .pluck().get(result.sessionId) as string))) as string[]
  assert.deepEqual(roots, [await realpath(r.repo), r.checkout])
  assert.equal(await authorizedHerdrDirectory(r.home, roots, r.checkout), true)
})

test('re-prompting a delivered worker creates a fresh session before activation can stall', async (t) => {
  const rig = await fixture(t)
  const { orch, seed, store } = await rig.start()
  const first = await tool(orch, await seed(), 'herdr_dispatch').execute({ workers: [rig.spawn('former')], goal: 'Old goal' }) as any
  await Effect.runPromise(store.write(({ db }) => {
    db.prepare("UPDATE herdr_sessions SET status = 'delivered' WHERE id = ?").run(first.sessionId)
    db.prepare("UPDATE herdr_workers SET state = 'completed' WHERE session_id = ?").run(first.sessionId)
  }))
  rig.agents.get(first.workers[0].paneId)!.agent_status = 'idle'
  rig.stalledPrompts.add('former')
  const next = await tool(orch, await seed(), 'herdr_dispatch').execute({
    workers: [{ mode: 'prompt', name: 'former', prompt: 'New task' }], goal: 'New goal',
  }) as any
  assert.equal(next.workers[0].status, 'agent_prompt_stalled')
  assert.notEqual(next.sessionId, first.sessionId)
  assert.equal(next.workers[0].workerId, first.workers[0].workerId)
  assert.deepEqual(await Effect.runPromise(store.read((db) => db.prepare(
    'SELECT session_id, type FROM herdr_events WHERE type = ? ORDER BY seq',
  ).all('needs_input'))), [{ session_id: next.sessionId, type: 'needs_input' }])
})

test('replacing a worktree worker in a tab transfers cleanup rights, including without checkout metadata', async (t) => {
  const r = await fixture(t)
  const { orch, seed, store } = await r.start()
  const scope = await seed()
  const result = await tool(orch, scope, 'herdr_dispatch').execute({
    workers: [r.spawn('owned', 'Original', { worktree: { repo: r.repo, branch: 'owned-branch', trustRepository: true } })], goal: 'Worktree',
  }) as any
  const oldWorker = result.workers[0]
  const workspace = [...r.workspaces.values()][0]!
  const state = (value: string) => Effect.runPromise(store.write(({ db }) => db.prepare('UPDATE herdr_workers SET state = ? WHERE id = ?')
    .run(value, oldWorker.workerId)))
  const live = r.agents.get(oldWorker.paneId)!
  const input = { name: 'fallback', kind: 'fixture', placement: { tab: { workspaceId: workspace.workspace_id, cwd: r.checkout } },
    prompt: 'Pick up the task', replaces: oldWorker.workerId }
  const spawn = () => orch.spawnForCoordination(input, result.sessionId, '', () => {}, new AbortController().signal)
  // Each input is sufficient on its own to reject a replacement.
  live.agent_status = 'done'
  await assert.rejects(spawn(), { code: 'invalid_replacement' })
  await state('completed')
  live.agent_status = 'working'
  await assert.rejects(spawn(), { code: 'invalid_replacement' })
  assert.ok(!r.calls.some(({ args }) => args[0] === 'tab' && args[1] === 'create'))
  live.agent_status = 'done'

  const launched = await spawn() as any
  assert.equal(launched.status, 'dispatched')
  const facts = await Effect.runPromise(store.read((db) => db.prepare(`
    SELECT status, owns_workspace, repo_root, worktree_path, branch, base_ref, trusted_repository FROM herdr_workers WHERE id = ?
  `).get(launched.workerId)))
  assert.deepEqual(facts, { status: 'live', owns_workspace: 1, repo_root: await realpath(r.repo), worktree_path: r.checkout,
    branch: 'owned-branch', base_ref: 'f'.repeat(40), trusted_repository: 1 })
  assert.equal(await Effect.runPromise(store.read((db) => db.prepare('SELECT status FROM herdr_workers WHERE id = ?')
    .pluck().get(oldWorker.workerId))), 'released')

  r.agents.get(launched.paneId)!.agent_status = 'done'
  delete workspace.worktree!.checkout_path
  const cleanup = tool(orch, scope, 'herdr_cleanup')
  assert.equal((await cleanup.execute({ mode: 'stop', sessionId: result.sessionId }) as any).status, 'stopped')
  assert.equal((await cleanup.execute({ mode: 'release', workerId: launched.workerId }) as any).status, 'cleaned')
  assert.ok(r.calls.some(({ args }) => args.slice(0, 4).join(' ') === `worktree remove --workspace ${workspace.workspace_id}`))
})

test('cross-workspace replacement detaches the old worktree and preserves cleanup access', async (t) => {
  const r = await fixture(t)
  const { orch, seed, store } = await r.start()
  const scope = await seed()
  const result = await tool(orch, scope, 'herdr_dispatch').execute({
    workers: [r.spawn('previous', 'Original', { worktree: { repo: r.repo, branch: 'work' } })], goal: 'Worker',
  }) as any
  const oldWorker = result.workers[0]
  r.agents.get(oldWorker.paneId)!.agent_status = 'done'
  await Effect.runPromise(store.write(({ db }) => db.prepare("UPDATE herdr_workers SET state = 'completed' WHERE id = ?")
    .run(oldWorker.workerId)))
  const placement = { workspace: { cwd: r.repo } }
  const replacement = await orch.spawnForCoordination({
    name: 'elsewhere', kind: 'fixture', placement, prompt: 'Resume', replaces: oldWorker.workerId,
  }, result.sessionId, '', () => {}, new AbortController().signal) as any
  assert.equal(replacement.status, 'dispatched')
  assert.deepEqual(await Effect.runPromise(store.read((db) => db.prepare('SELECT session_id, state, status, owns_workspace FROM herdr_workers WHERE id = ?')
    .get(oldWorker.workerId))), { session_id: null, state: 'exited', status: 'live', owns_workspace: 1 })
  assert.equal((await tool(orch, scope, 'herdr_cleanup').execute({ mode: 'release', workerId: oldWorker.workerId }) as any).status, 'cleaned')
})

test('background launch inherits only scoped frontend flags and exact nonnegative preference tokens', async (t) => {
  const r = await fixture(t)
  const { orch, seed, store } = await r.start()
  const scope = await seed()
  const front = await tool(orch, scope, 'herdr_dispatch').execute({
    workers: [{ ...r.spawn('front'), args: ['--yolo', '--mcp-config=local.json'] }], goal: 'Scope flags',
  }) as any
  const outside = await tool(orch, scope, 'herdr_dispatch').execute({ workers: [{ ...r.spawn('outside'), args: [] }], goal: 'Separate session' }) as any
  const spawn = (name: string, args: string[], preferences = '', sessionId = front.sessionId) => orch.spawnForCoordination({
    name, kind: 'fixture', placement: { workspace: { cwd: r.repo } }, prompt: 'Work', args,
  }, sessionId, preferences, () => {}, new AbortController().signal)
  await assert.rejects(spawn('blocked', ['--mcp-config=local.json']), /配置注入/)
  await assert.rejects(spawn('cross-session', ['--yolo'], '', outside.sessionId), /未明确授权/)
  for (const flag of ['--ask-for-approval=never', '--auto-approve', '--allow-tool=Tool']) {
    await assert.rejects(spawn('unspecified', [flag]), /未明确授权/)
    await assert.rejects(spawn('negative', [flag], `不要使用 ${flag}`), /未明确授权/)
  }
  await assert.rejects(spawn('negative', ['--auto-approve'], 'No --auto-approve'), /未明确授权/)
  for (const [flag, preference] of [
    ['--auto-approve', "Don't use --auto-approve"],
    ['--yolo', "Please don't pass --yolo"],
    ['--auto-approve', "This doesn't allow --auto-approve"],
    ['--auto-approve', "You can't pass --auto-approve"],
    ['--auto-approve', "We won't use --auto-approve"],
    ['--auto-approve', "You shouldn't use --auto-approve"],
  ] as const) {
    await assert.rejects(spawn('contracted-negative', [flag], preference, outside.sessionId), /未明确授权/)
    await assert.rejects(spawn('curly-negative', [flag], preference.replaceAll("'", '’'), outside.sessionId), /未明确授权/)
  }
  await assert.rejects(spawn('adjacent-negative', ['--auto-approve'], "(--auto-approve)don't use it", outside.sessionId), /未明确授权/)
  await assert.rejects(spawn('partial-token', ['--auto-approve'], 'recorded: prefix--auto-approve'), /未明确授权/)
  await assert.rejects(spawn('ambiguous', ['--ask-for-approval', 'never']), /--flag=value/)
  await assert.rejects(spawn('ambiguous', ['--allow-tool', 'Tool']), /--flag=value/)
  assert.equal((await spawn('inherited', ['--yolo']) as any).status, 'dispatched')
  assert.equal((await spawn('preferred', ['--ask-for-approval=never', '--auto-approve', '--allow-tool=Tool'],
    '首选：fixture (--ask-for-approval=never, --auto-approve, --allow-tool=Tool)') as any).status, 'dispatched')
  await assert.rejects(spawn('from-background', ['--auto-approve']), /未明确授权/)
  assert.ok(!r.calls.some(({ args }) => args[1] === 'start' && args[2] === 'from-background'))
  await tool(orch, scope, 'herdr_cleanup').execute({ mode: 'stop', sessionId: front.sessionId })
  r.agents.get(front.workers[0].paneId)!.agent_status = 'idle'
  const moved = await tool(orch, await seed(), 'herdr_dispatch').execute({
    workers: [{ mode: 'prompt', name: 'front', prompt: 'New direction' }], goal: 'New session',
  }) as any
  assert.equal(moved.status, 'active')
  assert.equal(moved.workers[0].workerId, front.workers[0].workerId)
  await Effect.runPromise(store.write(({ db }) => db.prepare("UPDATE herdr_workers SET created_at = '2099-01-01T00:00:00.000Z' WHERE id = ?")
    .run(moved.workers[0].workerId)))
  await assert.rejects(spawn('moved-worker', ['--yolo'], '', moved.sessionId), /未明确授权/)
})
