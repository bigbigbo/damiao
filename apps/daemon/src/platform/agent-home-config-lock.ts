import { AgentHomeUnavailable } from '@damiao/contracts'
import { Context, Effect, Layer, Semaphore } from 'effect'
import { AgentHomeLock } from './agent-home-lock.js'

function makeConfigLock(fence: AgentHomeLock['Service'], semaphore: Semaphore.Semaphore) {
  const assertOwner = Effect.try({
    try: fence.assertOwner,
    catch: (error) => {
      if (error instanceof AgentHomeUnavailable) return error
      throw error
    },
  })
  const withLock = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    semaphore.withPermit(assertOwner.pipe(Effect.andThen(work)))
  return {
    withLock, commit: fence.commit,
    withWrite: <A>(work: () => A | Promise<A>) => Effect.runPromise(withLock(Effect.tryPromise({
      try: async () => fence.withOwnership(work), catch: (error) => error,
    }))),
  }
}

export class AgentHomeConfigLock extends Context.Service<AgentHomeConfigLock, ReturnType<typeof makeConfigLock>>()(
  '@damiao/daemon/AgentHomeConfigLock',
) {
  static readonly layer = Layer.effect(this, Effect.gen(function* () {
    return makeConfigLock(yield* AgentHomeLock, yield* Semaphore.make(1))
  }))
}
