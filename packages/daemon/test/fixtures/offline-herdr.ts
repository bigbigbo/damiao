import { Effect, Layer } from 'effect'
import { HerdrGateway, makeHerdrGateway } from '../../src/platform/herdr-gateway.js'

export const offlineHerdr = Layer.succeed(HerdrGateway, makeHerdrGateway({
  run: () => Effect.die('An absent Herdr should never invoke the CLI'),
}, async () => null))
