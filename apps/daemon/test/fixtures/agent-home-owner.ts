import { join } from 'node:path'
import { Effect, Layer, ManagedRuntime } from 'effect'
import { BrainModelConfigStore } from '../../src/contexts/brain/model-config.js'
import { acquireAgentHomeLock, AgentHomeLock } from '../../src/platform/agent-home-lock.js'
import { DaemonConfig } from '../../src/platform/config.js'
import { EventPubSub } from '../../src/platform/event-pubsub.js'
import { SqliteStore } from '../../src/platform/sqlite-store.js'

const directory = process.argv[2]!
const lock = acquireAgentHomeLock(directory, { stale: 2000, update: 1000 })
const runtime = ManagedRuntime.make(SqliteStore.layer.pipe(Layer.provide(Layer.mergeAll(
  Layer.succeed(AgentHomeLock, lock), Layer.succeed(DaemonConfig, { directory, token: '' }), EventPubSub.layer,
))))
const store = await runtime.runPromise(Effect.service(SqliteStore))
const config = new BrainModelConfigStore(directory)
lock.signal.addEventListener('abort', () => process.send?.({ type: 'cancelled' }), { once: true })
process.on('message', async (message) => {
  if (message === 'stop') {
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
