import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { AgentHomeUnavailable } from '@damiao/contracts'
import Database from 'better-sqlite3'
import { Context, Effect, Exit, Layer, Option, Scope } from 'effect'

const { lockSync } = createRequire(import.meta.url)('proper-lockfile') as {
  lockSync(directory: string, options: {
    lockfilePath: string; realpath: boolean; stale: number; update: number; retries: number
    onCompromised: () => void; fs: typeof fs
  }): () => void
}

const unavailable = () => new AgentHomeUnavailable({ message: 'Agent Home 写锁不可用，请重启 Daemon。' })

interface WriteFence {
  readonly signal: AbortSignal
  readonly assertOwner: () => void
  readonly commit: <A>(write: () => A) => A
  readonly withOwnership: <A>(write: () => A) => A
  readonly initialize: <A>(write: () => Promise<A>) => Promise<A>
  readonly release: () => void
}

export function withAgentHomeWriterScope<A, E, R>(work: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const lock = Option.getOrUndefined(yield* Effect.serviceOption(AgentHomeLock))
    if (!lock) return yield* work
    const scope = yield* Scope.fork(yield* Scope.Scope)
    yield* Effect.callback<void>((resume) => {
      const lost = () => resume(Effect.void)
      if (lock.signal.aborted) lost()
      else lock.signal.addEventListener('abort', lost, { once: true })
      return Effect.sync(() => lock.signal.removeEventListener('abort', lost))
    }).pipe(Effect.andThen(Scope.close(scope, Exit.void)), Effect.forkScoped)
    return yield* Scope.provide(work, scope)
  })
}

const homes = new Map<string, WriteFence>()
const writer = new AsyncLocalStorage<{ roots: readonly string[]; fence: WriteFence }>()

const within = (home: string, path: string) => {
  const sub = relative(home, path)
  return sub !== '..' && !sub.startsWith('../') && !isAbsolute(sub)
}

export function agentHomeFence(path: string) {
  const absolute = resolve(path)
  // A suspended write must not adopt a successor's fence, or become unfenced on shutdown.
  const scoped = writer.getStore()
  if (scoped?.roots.some((root) => within(root, absolute))) return scoped.fence
  let match: [string, WriteFence] | undefined
  for (const [home, fence] of homes) {
    if (within(home, absolute) && (!match || home.length > match[0].length)) {
      match = [home, fence]
    }
  }
  return match?.[1]
}

export function commitAgentHomeWrite<A>(path: string, write: () => A): A {
  const fence = agentHomeFence(path)
  return fence ? fence.commit(write) : write()
}

export function acquireAgentHomeLock(directory: string, { stale = 15_000, update = 5_000 } = {}): WriteFence {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const home = fs.realpathSync(directory)
  const lockPath = join(home, 'daemon.lock')
  const fencePath = join(home, 'daemon-fence.db')
  fs.closeSync(fs.openSync(fencePath, 'a', 0o600))
  // SQLite's kernel-locked transaction serializes takeovers with synchronous commit points.
  // This sidecar is independent of the application database and its schema version.
  const db = new Database(fencePath, { timeout: 0 })
  const generation = randomUUID()
  const controller = new AbortController()
  let descriptor: number | undefined
  let unlock: (() => void) | undefined

  const compromise = () => controller.abort(unavailable())
  const matches = () => {
    if (descriptor === undefined) return false
    const path = fs.lstatSync(lockPath, { throwIfNoEntry: false })
    const owned = fs.fstatSync(descriptor)
    return path?.dev === owned.dev && path.ino === owned.ino
      && db.prepare<[], { generation: string }>('SELECT generation FROM owner').get()?.generation === generation
  }
  const serialized = <A>(work: () => A): A => db.inTransaction ? work() : db.transaction(work).immediate()
  const assertOwner = () => {
    controller.signal.throwIfAborted()
    if (!matches()) {
      compromise()
      controller.signal.throwIfAborted()
    }
  }
  const commit = <A>(write: () => A): A => {
    controller.signal.throwIfAborted()
    try {
      return serialized(() => { assertOwner(); return write() })
    } catch (error) {
      if ((error as { code?: string }).code === 'SQLITE_BUSY') throw unavailable()
      throw error
    }
  }

  try {
    serialized(() => {
      db.exec('CREATE TABLE IF NOT EXISTS owner (generation TEXT NOT NULL)')
      const lockFs = {
        ...fs,
        // Also fence proper-lockfile's heartbeat and its automatic exit cleanup. An old
        // heartbeat must not refresh (or unlink) the successor's directory.
        utimesSync: ((...args: Parameters<typeof fs.utimesSync>) => descriptor === undefined
          ? fs.utimesSync(...args)
          : commit(() => fs.utimesSync(...args))) as typeof fs.utimesSync,
        rmdirSync: ((...args: Parameters<typeof fs.rmdirSync>) => serialized(() => {
          if (descriptor === undefined || matches()) fs.rmdirSync(...args)
        })) as typeof fs.rmdirSync,
      }
      unlock = lockSync(home, {
        lockfilePath: lockPath, realpath: true, stale, update, retries: 0, onCompromised: compromise, fs: lockFs,
      })
      descriptor = fs.openSync(lockPath, fs.constants.O_RDONLY)
      db.exec('DELETE FROM owner')
      db.prepare('INSERT INTO owner VALUES (?)').run(generation)
    })
  } catch (error) {
    try { unlock?.() } catch { /* The lease may already have expired. */ }
    if (descriptor !== undefined) fs.closeSync(descriptor)
    db.close()
    throw new AgentHomeUnavailable({ message: `无法获取 Agent Home 写锁 (${(error as { code?: string }).code ?? 'lock_error'})。` })
  }

  const fence: WriteFence = {
    signal: controller.signal,
    assertOwner,
    commit,
    withOwnership: (write) => writer.run({ roots: [home, resolve(directory)], fence }, write),
    async initialize(write) {
      controller.signal.throwIfAborted()
      try { db.exec('BEGIN IMMEDIATE') } catch (error) {
        if ((error as { code?: string }).code === 'SQLITE_BUSY') throw unavailable()
        throw error
      }
      try {
        assertOwner()
        const result = await write()
        assertOwner()
        return result
      } finally {
        db.exec('ROLLBACK')
      }
    },
    release() {
      if (!db.open) return
      compromise()
      try { unlock?.() } catch { /* Never remove a successor's lock. */ }
      if (descriptor !== undefined) {
        fs.closeSync(descriptor)
        descriptor = undefined
      }
      db.close()
      for (const path of [home, resolve(directory)]) if (homes.get(path) === fence) homes.delete(path)
    },
  }
  homes.set(home, fence)
  homes.set(resolve(directory), fence)
  return fence
}

export class AgentHomeLock extends Context.Service<AgentHomeLock, WriteFence>()('@damiao/daemon/AgentHomeLock') {
  static forDirectory<R>(directory: Effect.Effect<string, never, R>) {
    return Layer.effect(this, Effect.flatMap(directory, (path) => Effect.acquireRelease(
      Effect.try({
        try: () => acquireAgentHomeLock(path),
        catch: (error) => error instanceof AgentHomeUnavailable ? error : unavailable(),
      }),
      (fence) => Effect.sync(fence.release),
    )))
  }
}
