import { Effect } from 'effect'
import { PiModelRuntime } from '../contexts/brain/pi-model-runtime.js'
import { Pairing } from './pairing.js'

export function startupHealth(input: {
  readonly address: string
  readonly directory: string
  readonly name: string
  readonly terminal: boolean
}) {
  return Effect.gen(function* () {
    const models = yield* PiModelRuntime
    const pairing = yield* Pairing
    const status = yield* Effect.tryPromise(() => models.resolveModel()).pipe(Effect.orElseSucceed(() => undefined))
    const preview = 'http://127.0.0.1:5174'
    const lines = [
      `${input.name} listening on ${input.address} (Agent Home: ${input.directory})`,
      status
        ? `Model: ${status.effectiveBrainModel.authStatus} (${status.configuredProviders}/${status.totalProviders} providers configured)`
        : 'Model: unavailable',
    ]
    if (input.terminal && status && !status.effectiveBrainModel.modelReady) {
      const code = yield* pairing.issue(true)
      if (code) return [...lines, `Local preview (one-time, 5 minutes): ${preview}/#pair=${code.pairCode}`]
    }
    return [...lines, `Local preview: ${preview} (automatic pairing on loopback)`]
  })
}
