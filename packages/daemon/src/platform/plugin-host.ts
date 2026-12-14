import { ConflictError } from '@damiao/contracts'
import { Context, Effect, Layer } from 'effect'
import { SqliteStore, type NewEvent } from './sqlite-store.js'

function makePluginHost(store: typeof SqliteStore.Service) {
  const capabilities = new Map<string, unknown>()
  return {
    register(name: string, capability: unknown) {
      return Effect.suspend(() => {
        if (capabilities.has(name)) return Effect.fail(new ConflictError({ message: `Capability already registered: ${name}` }))
        capabilities.set(name, capability)
        return Effect.void
      })
    },
    get: (name: string) => Effect.sync(() => capabilities.get(name)),
    subscribe: store.followEvents,
    broadcast: (event: NewEvent) => store.write((tx) => tx.appendEvent(event)),
  }
}

export class PluginHost extends Context.Service<PluginHost, ReturnType<typeof makePluginHost>>()(
  '@damiao/daemon/PluginHost',
) {
  static readonly layer = Layer.effect(this, Effect.map(SqliteStore, makePluginHost))
}
