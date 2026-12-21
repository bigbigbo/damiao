import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { Server, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { ClientRequestId, type AgentEvent, type Bootstrap, type MessagePage } from '@damiao/contracts'
import { makeInProcessFetch } from '@damiao/testing'
import { QueryClient, type InfiniteData } from '@tanstack/react-query'
import { Effect, Layer } from 'effect'
import { createDaemon, type DaemonOptions } from '../../apps/daemon/src/edge/server.js'
import { CommandRunner } from '../../apps/daemon/src/platform/command-runner.js'
import { DaemonConfig } from '../../apps/daemon/src/platform/config.js'
import { SqliteStore } from '../../apps/daemon/src/platform/sqlite-store.js'
import { offlineHerdr } from '../../apps/daemon/test/fixtures/offline-herdr.js'
import { queryKeys } from '../../apps/web/src/queries/keys.js'
import { applyBootstrapSnapshot, applySseEvent } from '../../apps/web/src/queries/sync.js'
import { makeApiClient, type ApiClient } from '../../apps/web/src/services/api.js'
import { createConversationUnread } from '../../apps/web/src/services/conversationUnread.js'
import { FetchTransport } from '../../apps/web/src/services/sse.js'

export function forbidSockets(t: TestContext) {
  t.mock.method(Server.prototype, 'listen', () => assert.fail('Unexpected server socket'))
  t.mock.method(Socket.prototype, 'connect', () => assert.fail('Unexpected client socket'))
}

export async function makeFixture(options: Pick<DaemonOptions, 'clock' | 'scheduleClock' | 'inference'> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-in-process-'))
  const environment = {
    HOME: directory, DAMIAO_DIR: directory,
    PI_CODING_AGENT_DIR: join(directory, 'pi'), DAMIAO_ASSETS_DIR: join(directory, 'assets'),
  }
  const original = Object.keys(environment).map((key) => [key, process.env[key]] as const)
  Object.assign(process.env, environment)

  let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined
  const stop = async () => {
    try {
      await daemon?.stop()
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(directory, { recursive: true, force: true })
    }
  }
  try {
    const token = 'ab'.repeat(32)
    const active = daemon = await createDaemon({
      config: Layer.succeed(DaemonConfig, { directory, token }),
      herdrGateway: offlineHerdr,
      commandRunner: Layer.succeed(CommandRunner, { run: () => Effect.die('Unexpected external command') }),
      connectors: { autoPoll: false },
      ...options,
    })
    const store = await active.runtime.runPromise(SqliteStore)
    return {
      token, runtime: active.runtime, store, stop,
      fetch: makeInProcessFetch((request) => active.app.fetch(request)),
      persistedMessages: () => active.runtime.runPromise(store.read((db) =>
        db.prepare<[], { id: string; seq: number; content: string }>('SELECT id, seq, content FROM messages ORDER BY seq').all())),
    }
  } catch (error) {
    await stop()
    throw error
  }
}

export function webClient(fetch: typeof globalThis.fetch, getToken: () => string | null) {
  let next = 0
  return Effect.runSync(makeApiClient({
    getToken,
    generateRequestId: () => ClientRequestId.make(`fixture-${++next}`),
  }).pipe(Effect.provide(Layer.succeed(FetchTransport, { fetch }))))
}

export function webProjection(api: ApiClient) {
  const queryClient = new QueryClient()
  const unread = createConversationUnread()
  const updates = new EventEmitter()
  const projected: AgentEvent[] = []
  let pending = Promise.resolve()
  return {
    unread,
    projected,
    timeline: () => queryClient.getQueryData<InfiniteData<MessagePage>>(queryKeys.timeline)?.pages.flatMap((page) => page.messages) ?? [],
    bootstrap(snapshot: Bootstrap) {
      applyBootstrapSnapshot(queryClient, snapshot)
      return unread.bootstrap(snapshot, api)
    },
    receive(event: AgentEvent) {
      pending = pending.then(async () => {
        unread.receive(event)
        await applySseEvent(queryClient, api, event)
        projected.push(event)
      })
      void pending.then(() => updates.emit('projection'), () => updates.emit('projection'))
    },
    async waitForEvent(matches: (event: AgentEvent) => boolean, signal: AbortSignal) {
      const notifications = on(updates, 'projection', { signal })
      try {
        for (;;) {
          await pending
          const event = projected.find(matches)
          if (event) return event
          await notifications.next()
        }
      } finally {
        await notifications.return?.()
      }
    },
    drain: () => pending,
    dispose() {
      unread.dispose()
      queryClient.clear()
    },
  }
}
