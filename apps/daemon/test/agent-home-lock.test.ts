import assert from 'node:assert/strict'
import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { Deferred, Effect, Layer } from 'effect'
import { acquireAgentHomeLock, AgentHomeLock, withAgentHomeWriterScope } from '../src/platform/agent-home-lock.js'
import { DaemonConfig } from '../src/platform/config.js'
import { createDaemon } from '../src/edge/server.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'
import { offlineHerdr } from './fixtures/offline-herdr.js'

async function home(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-lock-test-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function message(child: ChildProcess, type: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const exit = () => { child.off('message', received); reject(new Error(`Owner exited before ${type}`)) }
    const received = (msg: Record<string, unknown>) => {
      if (msg.type !== type) return
      child.off('message', received)
      child.off('exit', exit)
      resolve(msg)
    }
    child.on('message', received)
    child.once('exit', exit)
  })
}

async function owner(directory: string) {
  const child = fork(fileURLToPath(new URL('./fixtures/agent-home-owner.ts', import.meta.url)), [directory], {
    execArgv: ['--import', 'tsx'],
  })
  try { await message(child, 'ready') } catch (error) { child.kill('SIGKILL'); throw error }
  return child
}

async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const stopped = once(child, 'exit')
  child.kill('SIGCONT')
  child.send('stop')
  await stopped
}

test('a concurrent daemon cannot initialize config or open SQLite ahead of the owner; startup failure releases', async (context) => {
  const directory = await home(context)
  const lock = acquireAgentHomeLock(directory)
  try {
    await assert.rejects(createDaemon({
      config: Layer.succeed(DaemonConfig, { directory, token: '', piAgentDir: directory }),
    }), /写锁/)
    assert.deepEqual((await readdir(directory)).sort(), ['daemon-fence.db', 'daemon.lock'])
  } finally { lock.release() }

  const db = new Database(join(directory, 'damiao.db'))
  db.pragma('user_version = 999')
  db.close()
  await assert.rejects(createDaemon({
    config: Layer.succeed(DaemonConfig, { directory, token: '', piAgentDir: directory }),
  }), /Unsupported database schema version/)
  acquireAgentHomeLock(directory).release()
})

test('a genuinely paused owner cannot commit SQLite or config after another process takes over', { timeout: 20_000 }, async (context) => {
  const directory = await home(context)
  const child = await owner(directory)
  try {
    assert.throws(() => acquireAgentHomeLock(directory), /ELOCKED/)
    assert.ok(child.kill('SIGSTOP'))
    await sleep(3200)
    const successor = acquireAgentHomeLock(directory, { stale: 2000, update: 1000 })
    try {
      const cancelled = message(child, 'cancelled')
      const attempted = message(child, 'commit')
      child.send('commit')
      child.kill('SIGCONT')
      assert.deepEqual(await attempted, { type: 'commit', database: false, settings: false })
      await cancelled
      const db = new Database(join(directory, 'damiao.db'), { readonly: true })
      try {
        assert.equal(db.pragma('user_version', { simple: true }), 27)
        assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'stale_owner_write'").get(), undefined)
      } finally { db.close() }
      assert.equal((await readdir(directory)).includes('brain-config.json'), false)
      successor.assertOwner()
    } finally { successor.release() }
  } finally { await stopChild(child) }
})

test('a long pause without takeover does not revoke the undisputed lease', { timeout: 20_000 }, async (context) => {
  const directory = await home(context)
  const child = await owner(directory)
  try {
    child.kill('SIGSTOP')
    await sleep(3200)
    const attempted = message(child, 'commit')
    child.send('commit')
    child.kill('SIGCONT')
    assert.deepEqual(await attempted, { type: 'commit', database: true, settings: true })
  } finally { await stopChild(child) }
})

test('heartbeat compromise cancels scoped writers; daemon rejects writes without modifying files', async (context) => {
  const directory = await home(context)
  const lock = acquireAgentHomeLock(directory, { stale: 2000, update: 1000 })
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const unwound = yield* Deferred.make<void>()
      yield* withAgentHomeWriterScope(Effect.never.pipe(
        Effect.ensuring(Deferred.succeed(unwound, undefined)),
        Effect.forkScoped,
      ))
      yield* Effect.promise(() => rmdir(join(directory, 'daemon.lock')))
      yield* Deferred.await(unwound).pipe(Effect.timeout('5 seconds'))
      assert.equal(lock.signal.aborted, true)
      assert.throws(() => lock.commit(() => assert.fail('must not execute')), /写锁/)
    })).pipe(Effect.provideService(AgentHomeLock, lock)))
  } finally { lock.release() }

  const token = 'a'.repeat(64)
  const daemon = await createDaemon({
    config: Layer.succeed(DaemonConfig, { directory, token, piAgentDir: directory }), herdrGateway: offlineHerdr,
  })
  try {
    await rmdir(join(directory, 'daemon.lock'))
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    for (const [path, body] of [
      ['/v1/system/brain-model', { provider: 'fixture', modelId: 'no-write' }],
      ['/v1/system/soul', { name: 'No write', personality: 'No write' }],
      ['/v1/client-state/last-seen', { userLastSeenSeq: 0 }],
    ] as const) {
      const request = await daemon.app.request(path, { method: 'PUT', headers, body: JSON.stringify(body) })
      assert.equal(request.status, 503)
    }
    await assert.rejects(daemon.runtime.runPromise(SqliteStore.use((store) => store.write(() =>
      assert.fail('must not begin a write transaction'),
    ))), /写锁/)
    assert.equal((await readdir(directory)).includes('brain-config.json'), false)
  } finally { await daemon.stop() }
})
