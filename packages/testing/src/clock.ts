import { Clock, Effect, Random, type Duration } from 'effect'
import { TestClock } from 'effect/testing'

export const virtualTimeMillis = Clock.currentTimeMillis
export const advanceTime = (duration: Duration.Input) => TestClock.adjust(duration)

export function withTestClock<A, E, R>(effect: Effect.Effect<A, E, R>, options?: Parameters<typeof TestClock.layer>[0]) {
  return Effect.provide(effect, TestClock.layer(options))
}

export const withSeed = Random.withSeed
