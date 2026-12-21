import type { MessageId } from '@damiao/contracts'
import { Deferred, Effect, Latch, Option, type Semaphore } from 'effect'

export const makeTurnScheduler = (foreground: Semaphore.Semaphore, background: Semaphore.Semaphore, provider: Semaphore.Semaphore) =>
  Effect.gen(function* () {
    const foregroundIdle = yield* Latch.make(true)
    const foregroundMessages = new Map<MessageId, number>()
    let pauseBackground: Deferred.Deferred<void> | undefined

    /** Runs a background turn only while no user turn is active; a new user turn interrupts and retries it later. */
    function runInBackground<A, E>(attempt: Effect.Effect<A, E>): Effect.Effect<A, E> {
      return background.withPermit(Effect.gen(function* () {
        while (true) {
          yield* foregroundIdle.await
          const result = yield* provider.withPermit(Effect.gen(function* () {
            if (foregroundMessages.size > 0) return Option.none<A>()
            const pause = yield* Deferred.make<void>()
            pauseBackground = pause
            return yield* Effect.raceFirst(
              attempt.pipe(Effect.map(Option.some)),
              Deferred.await(pause).pipe(Effect.as(Option.none<A>())),
            ).pipe(Effect.ensuring(Effect.sync(() => {
              if (pauseBackground === pause) pauseBackground = undefined
            })))
          }))
          if (Option.isSome(result)) return result.value
        }
      }))
    }

    const enterForeground = (id: MessageId) => Effect.gen(function* () {
      foregroundMessages.set(id, (foregroundMessages.get(id) ?? 0) + 1)
      Latch.closeUnsafe(foregroundIdle)
      if (pauseBackground) yield* Deferred.succeed(pauseBackground, undefined)
    })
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
      withForegroundPermit: <A, E, R>(turn: Effect.Effect<A, E, R>) => foreground.withPermit(provider.withPermit(turn)),
      activeTurns: () => [...foregroundMessages.values()].reduce((total, count) => total + count, 0),
      activeMessages: () => [...foregroundMessages.keys()],
    }
  })
