import { Context, Effect, Layer, PubSub } from 'effect'

export class EventPubSub extends Context.Service<EventPubSub, PubSub.PubSub<void>>()(
  '@damiao/daemon/EventPubSub',
) {
  static readonly layer = Layer.effect(this, Effect.acquireRelease(
    PubSub.sliding<void>(1),
    PubSub.shutdown,
  ))
}
