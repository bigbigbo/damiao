import { mkdir, realpath, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MiniAppId, type MiniAppManifest } from '@damiao/contracts'
import { Effect, Layer, ManagedRuntime } from 'effect'
import { BrainModelConfigStore } from '../../src/contexts/brain/model-config.js'
import { makeWorkerRuntime } from '../../src/contexts/mini-app/worker-runtime.js'
import { acquireAgentHomeLock, AgentHomeLock } from '../../src/platform/agent-home-lock.js'
import { DaemonConfig } from '../../src/platform/config.js'
import { EventPubSub } from '../../src/platform/event-pubsub.js'
import type { PluginHost } from '../../src/platform/plugin-host.js'
import { SqliteStore } from '../../src/platform/sqlite-store.js'

const directory = await realpath(process.argv[2]!)
const lock = acquireAgentHomeLock(directory, { stale: 2000, update: 1000 })
const runtime = ManagedRuntime.make(SqliteStore.layer.pipe(Layer.provide(Layer.mergeAll(
  Layer.succeed(AgentHomeLock, lock), Layer.succeed(DaemonConfig, { directory, token: '' }), EventPubSub.layer,
))))
const store = await runtime.runPromise(Effect.service(SqliteStore))
const config = new BrainModelConfigStore(directory)
const workers = process.argv[3] === 'worker'
  ? makeWorkerRuntime({} as PluginHost['Service'], async () => { throw new Error('Unexpected proposal') },
    lock, directory, { requestTimeoutMs: 15_000 })
  : undefined
if (workers) {
  const appId = MiniAppId.make('lease-fixture')
  const appDir = join(directory, 'apps', appId)
  const versionDir = join(appDir, 'versions', 'v1')
  const dataDir = join(appDir, 'data')
  const entry = join(versionDir, 'server.mjs')
  await mkdir(versionDir, { recursive: true })
  await writeFile(entry, `
    import { existsSync } from 'node:fs'
    import { join } from 'node:path'
    import { setTimeout as sleep } from 'node:timers/promises'
    export default async function (_req, ctx) {
      process.send({ type: 'request_waiting', writable: process.permission.has('fs.write', join(ctx.dataDir, 'owned.json')) })
      while (!existsSync(join(ctx.dataDir, 'continue.json'))) await sleep(10)
      await ctx.files.writeJson('owned.json', { owner: 'old' })
      return { status: 200, body: null }
    }
  `)
  const manifest: MiniAppManifest = {
    id: appId, name: 'Lease fixture', version: 'v1', uiEntry: 'index.html',
    serverEntry: 'server.mjs', permissions: [], endpoints: [],
  }
  const spawn = () => workers.getOrSpawnWorker(appId, appDir, 'v1', 0, manifest, entry, dataDir, versionDir)
  const worker = await spawn()
  worker.child.on('message', (message: { type: string; writable?: boolean }) => {
    if (message.type === 'request_waiting') process.send?.(message)
    if (message.type === 'storage_call') process.send?.({ type: 'storage_attempt' })
  })
  const send = () => workers.sendRequest(worker, 0, {
    appId, method: 'GET', path: '/', query: {}, body: null, source: 'http',
  }, '/', {})
  process.on('message', async (message) => {
    if (message === 'worker-request') {
      const committed = await send().then(() => true, () => false)
      process.send?.({ type: 'worker-result', committed })
    } else if (message === 'worker-shutdown') {
      workers.shutdown()
      // Remove the old data directory to detect an illicit recreate attempt.
      await rmdir(dataDir)
      const spawned = await spawn().then(() => true, () => false)
      let sent = false
      try { await send(); sent = true } catch { /* Runtime is closed. */ }
      process.send?.({ type: 'worker-shutdown', spawned, sent, count: workers.activeWorkerCount() })
    }
  })
}
lock.signal.addEventListener('abort', () => process.send?.({ type: 'cancelled' }), { once: true })
process.on('message', async (message) => {
  if (message === 'stop') {
    workers?.shutdown()
    await runtime.dispose()
    lock.release()
    process.disconnect()
  } else if (message === 'commit') {
    const database = await runtime.runPromise(store.write(({ db }) =>
      db.prepare('CREATE TABLE stale_owner_write (value TEXT)').run(),
    )).then(() => true, () => false)
    const settings = await config.setConfig({ provider: 'fixture', modelId: 'stale-owner' }).then(() => true, () => false)
    process.send?.({ type: 'commit', database, settings })
  }
})
process.send?.({ type: 'ready', databasePath: join(directory, 'damiao.db') })
