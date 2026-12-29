import type { MessageId, ThreadId } from '@damiao/contracts'
import { Deferred, Effect, Latch, Option, Semaphore } from 'effect'

export function scopeKeyFor(threadId: ThreadId | null): string {
  return threadId ?? '__main__'
}

export const makeTurnScheduler = (background: Semaphore.Semaphore) =>
  Effect.gen(function* () {
    const foregroundIdle = yield* Latch.make(true)
    const backgroundIdle = yield* Latch.make(true)
    const foregroundMessages = new Map<MessageId, number>()
    const scopes = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>()
    let pauseBackground: Deferred.Deferred<void> | undefined

    /** Serializes turns and Pi session JSONL writes within one conversation scope while allowing distinct scopes to run concurrently. */
    function withScopePermit<A, E, R>(scopeKey: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          let entry = scopes.get(scopeKey)
          if (!entry) {
            entry = { semaphore: Semaphore.makeUnsafe(1), users: 0 }
            scopes.set(scopeKey, entry)
          }
          entry.users += 1
          return entry
        }),
        ({ semaphore }) => semaphore.withPermit(effect),
        (entry) => Effect.sync(() => {
          entry.users -= 1
          if (entry.users === 0 && scopes.get(scopeKey) === entry) scopes.delete(scopeKey)
        }),
      )
    }

    /** Runs a background turn only while no user turn is active; a new user turn interrupts and retries it later. */
    function runInBackground<A, E>(attempt: Effect.Effect<A, E>): Effect.Effect<A, E> {
      return background.withPermit(Effect.gen(function* () {
        while (true) {
          yield* foregroundIdle.await
          const result = yield* Effect.acquireUseRelease(
            Effect.sync(() => {
              if (foregroundMessages.size > 0) return undefined
              const pause = Deferred.makeUnsafe<void>()
              pauseBackground = pause
              Latch.closeUnsafe(backgroundIdle)
              return pause
            }),
            (pause) => pause === undefined
              ? Effect.succeed(Option.none<A>())
              : Effect.raceFirst(
                attempt.pipe(Effect.map(Option.some)),
                Deferred.await(pause).pipe(Effect.as(Option.none<A>())),
              ),
            (pause) => Effect.sync(() => {
              if (!pause) return
              if (pauseBackground === pause) pauseBackground = undefined
              Latch.openUnsafe(backgroundIdle)
            }),
          )
          if (Option.isSome(result)) return result.value
        }
      }))
    }

    const enterForeground = (id: MessageId) => {
      foregroundMessages.set(id, (foregroundMessages.get(id) ?? 0) + 1)
      Latch.closeUnsafe(foregroundIdle)
      if (pauseBackground) Deferred.doneUnsafe(pauseBackground, Effect.void)
    }
    const leaveForeground = (id: MessageId) => {
      const count = foregroundMessages.get(id) ?? 0
      if (count > 1) foregroundMessages.set(id, count - 1)
      else foregroundMessages.delete(id)
      if (foregroundMessages.size === 0) Latch.openUnsafe(foregroundIdle)
    }

    return {
      runInBackground,
      enterForeground,
      leaveForeground,
      withScopePermit,
      withForegroundPermit: <A, E, R>(scopeKey: string, turn: Effect.Effect<A, E, R>) =>
        withScopePermit(scopeKey, backgroundIdle.await.pipe(Effect.andThen(turn))),
      activeTurns: () => [...foregroundMessages.values()].reduce((total, count) => total + count, 0),
      activeMessages: () => [...foregroundMessages.keys()],
    }
  })
